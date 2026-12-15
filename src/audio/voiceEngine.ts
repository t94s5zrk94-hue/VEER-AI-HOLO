import {
  AppLanguage,
  CustomKnowledgeEntry,
  GeneratedFileArtifact,
  LiveSource,
  SelfDevState,
  SelfDevUpgradePayload,
  UserLocation,
  VisualArtifact,
  VoiceName,
} from '../types';
import { AudioTelemetry } from '../components/HologramCanvas';

function downsampleFloat32ToInt16Pcm(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = 16000,
): Int16Array {
  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i * ratio;
    const idx0 = Math.floor(srcIndex);
    const idx1 = Math.min(idx0 + 1, input.length - 1);
    const frac = srcIndex - idx0;
    const sample = input[idx0] * (1 - frac) + input[idx1] * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function int16ToBase64(int16: Int16Array): string {
  const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface LiveVoiceCallbacks {
  onReady: () => void;
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onTurnComplete: () => void;
  onSpeakingChange: (speaking: boolean) => void;
  onAudioSuspendedChange?: (suspended: boolean) => void;
  onToolActivity?: (label: string) => void;
  onToolSources?: (sources: LiveSource[]) => void;
  onVisualArtifact?: (artifact: VisualArtifact) => void;
  onGeneratedFile?: (file: GeneratedFileArtifact) => void;
  onSelfDevUpgrade?: (upgrade: SelfDevUpgradePayload) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export class HoloVoiceEngine {
  private ws: WebSocket | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private micStream: MediaStream | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private silentGainNode: GainNode | null = null;

  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private pitchFactor = 1.0;
  private isLiveConnected = false;
  private isOutputPlaying = false;
  private sessionId = 0;
  private speakingNotify: ((speaking: boolean) => void) | null = null;

  private freqBuffer = new Uint8Array(64);
  private timeBuffer = new Uint8Array(64);
  private cachedBands = new Array<number>(9).fill(0);

  private ensureOutputAudio(): { ctx: AudioContext; analyser: AnalyserNode } {
    if (!this.outputCtx || this.outputCtx.state === 'closed') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      this.outputCtx = new AudioCtx({ sampleRate: 24000 });
      this.outputAnalyser = this.outputCtx.createAnalyser();
      this.outputAnalyser.fftSize = 128;
      this.outputAnalyser.smoothingTimeConstant = 0.72;
      this.outputAnalyser.connect(this.outputCtx.destination);
    }
    if (this.outputCtx.state === 'suspended') {
      void this.outputCtx.resume();
    }
    return { ctx: this.outputCtx, analyser: this.outputAnalyser! };
  }

  public setPitchFactor(factor: number): void {
    this.pitchFactor = Math.max(0.88, Math.min(1.12, factor));
  }

  public unlockAudio(): void {
    if (this.outputCtx && this.outputCtx.state === 'suspended') {
      void this.outputCtx.resume();
    }
    if (this.inputCtx && this.inputCtx.state === 'suspended') {
      void this.inputCtx.resume();
    }
  }

  public isAudioSuspended(): boolean {
    return (
      this.outputCtx?.state === 'suspended' ||
      this.inputCtx?.state === 'suspended'
    );
  }

  public playOpticalChime(frequency = 520): void {
    try {
      const { ctx } = this.ensureOutputAudio();
      if (ctx.state === 'suspended') return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(frequency, now);
      osc.frequency.exponentialRampToValueAtTime(frequency * 1.45, now + 0.16);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.055, now + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.24);
    } catch {
      // Audio playback blocked before user gesture
    }
  }

  public async startLiveSession(
    voice: VoiceName,
    language: AppLanguage,
    callbacks: LiveVoiceCallbacks,
    speakIntro = false,
    silentStart = false,
  ): Promise<void> {
    this.stopLiveSession();
    const currentSession = ++this.sessionId;
    this.speakingNotify = callbacks.onSpeakingChange;

    const { ctx: outCtx } = this.ensureOutputAudio();
    // Never await resume() here — browsers keep the promise pending until a user gesture.
    if (outCtx.state === 'suspended') {
      void outCtx.resume();
    }
    this.nextStartTime = outCtx.currentTime;

    const notifySuspendState = () => {
      callbacks.onAudioSuspendedChange?.(this.isAudioSuspended());
    };
    outCtx.onstatechange = notifySuspendState;

    // Request microphone access immediately
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch {
      if (currentSession === this.sessionId) {
        callbacks.onError('MIC_DENIED');
      }
      return;
    }

    if (currentSession !== this.sessionId) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.micStream = stream;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;

    this.inputCtx = new AudioCtx({ sampleRate: 16000 });
    this.inputCtx.onstatechange = notifySuspendState;
    if (this.inputCtx.state === 'suspended') {
      void this.inputCtx.resume();
    }
    notifySuspendState();

    this.inputAnalyser = this.inputCtx.createAnalyser();
    this.inputAnalyser.fftSize = 128;
    this.inputAnalyser.smoothingTimeConstant = 0.75;

    this.sourceNode = this.inputCtx.createMediaStreamSource(this.micStream);
    // 2048 samples @ 16kHz = 128ms chunks for fast, direct voice responsiveness
    this.processorNode = this.inputCtx.createScriptProcessor(2048, 1, 1);

    this.sourceNode.connect(this.inputAnalyser);
    this.inputAnalyser.connect(this.processorNode);
    // Keep a class reference on silentGainNode so Web Audio never garbage-collects onaudioprocess
    this.silentGainNode = this.inputCtx.createGain();
    this.silentGainNode.gain.value = 0;
    this.processorNode.connect(this.silentGainNode);
    this.silentGainNode.connect(this.inputCtx.destination);

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/live?voice=${encodeURIComponent(voice)}&lang=${encodeURIComponent(language)}&intro=${speakIntro ? '1' : '0'}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    this.processorNode.onaudioprocess = (event) => {
      if (!this.isLiveConnected || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const channelData = event.inputBuffer.getChannelData(0);
      const pcm16 = downsampleFloat32ToInt16Pcm(
        channelData,
        this.inputCtx?.sampleRate ?? 16000,
        16000,
      );
      const base64 = int16ToBase64(pcm16);
      ws.send(JSON.stringify({ type: 'audio', data: base64 }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          data?: string;
          text?: string;
          message?: string;
          label?: string;
          sources?: LiveSource[];
          artifact?: VisualArtifact;
          file?: GeneratedFileArtifact;
          upgrade?: SelfDevUpgradePayload;
        };

        if (msg.type === 'ready') {
          this.isLiveConnected = true;
          if (!silentStart) {
            this.playOpticalChime(540);
          }
          notifySuspendState();
          callbacks.onReady();
        } else if (msg.type === 'audio' && msg.data) {
          this.enqueuePcm24kChunk(msg.data);
        } else if (msg.type === 'interrupted') {
          this.clearPlaybackQueue();
        } else if (msg.type === 'inputTranscript' && msg.text) {
          callbacks.onInputTranscript(msg.text);
        } else if (msg.type === 'outputTranscript' && msg.text) {
          callbacks.onOutputTranscript(msg.text);
        } else if (msg.type === 'toolActivity' && msg.label) {
          callbacks.onToolActivity?.(msg.label);
        } else if (msg.type === 'toolSources' && Array.isArray(msg.sources)) {
          callbacks.onToolSources?.(msg.sources);
        } else if (msg.type === 'visualArtifact' && msg.artifact) {
          callbacks.onVisualArtifact?.(msg.artifact);
        } else if (msg.type === 'generatedFile' && msg.file) {
          callbacks.onGeneratedFile?.(msg.file);
        } else if (msg.type === 'selfDevUpgrade' && msg.upgrade) {
          callbacks.onSelfDevUpgrade?.(msg.upgrade);
        } else if (msg.type === 'turnComplete') {
          callbacks.onTurnComplete();
        } else if (msg.type === 'error') {
          callbacks.onError(msg.message ?? 'Live voice error');
        }
      } catch {
        // Ignore malformed server frame
      }
    };

    ws.onerror = () => {
      callbacks.onError('CONNECTION_LOST');
    };

    ws.onclose = () => {
      const wasConnected = this.isLiveConnected;
      this.cleanupLiveResources();
      if (wasConnected) {
        callbacks.onClose();
      }
    };
  }

  public sendLiveText(text: string): boolean {
    if (this.isLiveConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'text', text }));
      return true;
    }
    return false;
  }

  public syncKnowledge(entries: CustomKnowledgeEntry[]): void {
    if (this.isLiveConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'knowledgeUpdate', entries }));
    }
  }

  public syncLocation(location: UserLocation | null): void {
    if (this.isLiveConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'locationUpdate', location }));
    }
  }

  public syncSelfDev(selfDev: SelfDevState): void {
    if (this.isLiveConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'selfDevUpdate', selfDev }));
    }
  }

  private enqueuePcm24kChunk(base64Pcm: string): void {
    const { ctx, analyser } = this.ensureOutputAudio();
    const bytes = base64ToUint8Array(base64Pcm);
    const sampleCount = Math.floor(bytes.byteLength / 2);
    if (sampleCount === 0) return;

    const float32 = new Float32Array(sampleCount);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < sampleCount; i++) {
      float32[i] = view.getInt16(i * 2, true) / 32768;
    }

    const buffer = ctx.createBuffer(1, sampleCount, 24000);
    buffer.copyToChannel(float32, 0);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const rate = this.pitchFactor;
    src.playbackRate.value = rate;
    src.connect(analyser);

    const startAt = Math.max(ctx.currentTime + 0.015, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration / rate;

    this.activeSources.add(src);
    if (!this.isOutputPlaying) {
      this.isOutputPlaying = true;
      this.speakingNotify?.(true);
    }

    src.onended = () => {
      this.activeSources.delete(src);
      if (this.activeSources.size === 0) {
        this.isOutputPlaying = false;
        this.speakingNotify?.(false);
      }
    };

    src.start(startAt);
  }

  public async playWavBase64(
    base64Wav: string,
    onSpeakingChange?: (speaking: boolean) => void,
  ): Promise<void> {
    this.clearPlaybackQueue();
    const { ctx, analyser } = this.ensureOutputAudio();
    const bytes = base64ToUint8Array(base64Wav);
    const arrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;

    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.playbackRate.value = this.pitchFactor;
    src.connect(analyser);

    this.activeSources.add(src);
    this.isOutputPlaying = true;
    onSpeakingChange?.(true);

    return new Promise((resolve) => {
      src.onended = () => {
        this.activeSources.delete(src);
        if (this.activeSources.size === 0) {
          this.isOutputPlaying = false;
          onSpeakingChange?.(false);
        }
        resolve();
      };
      src.start();
    });
  }

  public clearPlaybackQueue(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // Already stopped
      }
    }
    this.activeSources.clear();
    if (this.outputCtx) {
      this.nextStartTime = this.outputCtx.currentTime;
    }
    if (this.isOutputPlaying) {
      this.isOutputPlaying = false;
      this.speakingNotify?.(false);
    }
  }

  private cleanupLiveResources(): void {
    this.isLiveConnected = false;
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      this.processorNode.disconnect();
      this.processorNode = null;
    }
    if (this.silentGainNode) {
      this.silentGainNode.disconnect();
      this.silentGainNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.inputAnalyser) {
      this.inputAnalyser.disconnect();
      this.inputAnalyser = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => track.stop());
      this.micStream = null;
    }
    if (this.inputCtx) {
      void this.inputCtx.close();
      this.inputCtx = null;
    }
    this.ws = null;
  }

  public stopLiveSession(): void {
    this.sessionId++;
    this.clearPlaybackQueue();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
    }
    this.cleanupLiveResources();
  }

  public getTelemetry(): AudioTelemetry {
    const activeAnalyser = this.isOutputPlaying
      ? this.outputAnalyser
      : this.isLiveConnected
        ? this.inputAnalyser
        : null;

    if (!activeAnalyser) {
      for (let i = 0; i < 9; i++) this.cachedBands[i] = 0;
      return { level: 0, bands: this.cachedBands, isOutputActive: false };
    }

    activeAnalyser.getByteTimeDomainData(this.timeBuffer);
    activeAnalyser.getByteFrequencyData(this.freqBuffer);

    let sumSq = 0;
    for (let i = 0; i < this.timeBuffer.length; i++) {
      const norm = (this.timeBuffer[i] - 128) / 128;
      sumSq += norm * norm;
    }
    const rms = Math.sqrt(sumSq / this.timeBuffer.length);
    const level = Math.min(1, rms * (this.isOutputPlaying ? 4.2 : 3.2));

    // Sample 9 symmetric frequency bins for the holographic vocal aperture
    const binStep = Math.max(1, Math.floor(24 / 9));
    for (let i = 0; i < 9; i++) {
      const raw = this.freqBuffer[2 + i * binStep] / 255;
      this.cachedBands[i] = Math.min(1, raw * 1.25);
    }

    return {
      level,
      bands: this.cachedBands,
      isOutputActive: this.isOutputPlaying,
    };
  }

  public dispose(): void {
    this.stopLiveSession();
    if (this.outputCtx) {
      void this.outputCtx.close();
      this.outputCtx = null;
    }
  }
}
