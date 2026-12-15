import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Loader2,
  Mic,
  Play,
  RotateCcw,
  Square,
  X,
} from 'lucide-react';
import {
  AppLanguage,
  CustomVoiceProfile,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
} from '../types';
import { UIStrings } from '../i18n';
import { RecordedWavResult, WavVoiceRecorder } from '../audio/wavRecorder';

interface MyVoiceModalProps {
  open: boolean;
  strings: UIStrings;
  language: AppLanguage;
  paletteId: HologramPaletteId;
  activeCustomVoice: CustomVoiceProfile | null;
  onClose: () => void;
  onApplyCustomVoice: (profile: CustomVoiceProfile) => void;
  onUpdatePitch: (pitchFactor: number) => void;
  onResetVoice: () => void;
}

type StudioTab = 'match' | 'clone';
type RecordTarget = 'sample' | 'consent' | null;

export const MyVoiceModal: React.FC<MyVoiceModalProps> = ({
  open,
  strings,
  language,
  paletteId,
  activeCustomVoice,
  onClose,
  onApplyCustomVoice,
  onUpdatePitch,
  onResetVoice,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const [tab, setTab] = useState<StudioTab>('match');
  const [recordingTarget, setRecordingTarget] = useState<RecordTarget>(null);
  const [recordLevel, setRecordLevel] = useState(0);
  const [recordSec, setRecordSec] = useState(0);

  const [sampleRec, setSampleRec] = useState<RecordedWavResult | null>(null);
  const [consentRec, setConsentRec] = useState<RecordedWavResult | null>(null);

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [paidTierNeeded, setPaidTierNeeded] = useState(false);

  const recorderRef = useRef<WavVoiceRecorder | null>(null);
  const timerRef = useRef<number | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    if (!open) {
      stopActiveRecording(false);
      setErrorMsg(null);
      setPaidTierNeeded(false);
    }
    return () => {
      stopActiveRecording(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const stopActiveRecording = (saveResult: boolean) => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const rec = recorderRef.current;
    if (!rec) {
      setRecordingTarget(null);
      setRecordLevel(0);
      return;
    }
    if (saveResult) {
      const result = rec.stop();
      if (recordingTarget === 'consent') {
        if (consentRec?.blobUrl) URL.revokeObjectURL(consentRec.blobUrl);
        setConsentRec(result);
      } else {
        if (sampleRec?.blobUrl) URL.revokeObjectURL(sampleRec.blobUrl);
        setSampleRec(result);
      }
    } else {
      rec.cleanup();
    }
    recorderRef.current = null;
    setRecordingTarget(null);
    setRecordLevel(0);
  };

  const handleToggleRecord = async (target: 'sample' | 'consent') => {
    setErrorMsg(null);
    setPaidTierNeeded(false);

    if (recordingTarget === target) {
      stopActiveRecording(true);
      return;
    }

    if (recordingTarget) {
      stopActiveRecording(false);
    }

    try {
      const recorder = new WavVoiceRecorder();
      recorderRef.current = recorder;
      setRecordSec(0);
      setRecordingTarget(target);
      await recorder.start((lvl) => setRecordLevel(lvl));

      const started = performance.now();
      timerRef.current = window.setInterval(() => {
        const elapsed = (performance.now() - started) / 1000;
        setRecordSec(elapsed);
        if (elapsed >= 12) {
          stopActiveRecording(true);
        }
      }, 100);
    } catch {
      recorderRef.current = null;
      setRecordingTarget(null);
      setErrorMsg(strings.micPermissionDenied);
    }
  };

  const handlePlayPreview = (rec: RecordedWavResult | null) => {
    if (!rec) return;
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    const audio = new Audio(rec.blobUrl);
    previewAudioRef.current = audio;
    void audio.play();
  };

  const handleAnalyzeAndMatch = async () => {
    if (!sampleRec || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/voice/match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: sampleRec.wavBase64,
          language,
        }),
      });
      const data = (await res.json()) as {
        matchedVoiceId?: string;
        pitchFactor?: number;
        styleNote?: string;
        detectedSummary?: string;
        error?: string;
      };
      if (!res.ok || !data.matchedVoiceId) {
        throw new Error(data.error ?? 'Voice matching failed.');
      }
      onApplyCustomVoice({
        mode: 'matched',
        label: strings.myVoiceActive,
        voiceId: data.matchedVoiceId,
        pitchFactor: data.pitchFactor ?? 1.0,
        styleNote: data.styleNote ?? 'Natural Indian voice',
        detectedSummary: data.detectedSummary ?? '',
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to match voice.');
    } finally {
      setBusy(false);
    }
  };

  const handleExactClone = async () => {
    if (!consentRec || !sampleRec || busy) return;
    setBusy(true);
    setErrorMsg(null);
    setPaidTierNeeded(false);
    try {
      const res = await fetch('/api/voice/clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consentAudioBase64: consentRec.wavBase64,
          sampleAudioBase64: sampleRec.wavBase64,
          language,
        }),
      });
      const data = (await res.json()) as {
        cloned?: boolean;
        voiceId?: string;
        voiceKey?: string;
        error?: string;
        requiresPaidTier?: boolean;
        matchedFallback?: {
          matchedVoiceId: string;
          pitchFactor: number;
          styleNote: string;
          detectedSummary: string;
        };
      };
      if (!res.ok) {
        setErrorMsg(data.error ?? 'Voice cloning failed.');
        return;
      }
      if (data.requiresPaidTier && data.matchedFallback) {
        onApplyCustomVoice({
          mode: 'matched',
          label: strings.myVoiceActive,
          voiceId: data.matchedFallback.matchedVoiceId,
          pitchFactor: data.matchedFallback.pitchFactor,
          styleNote: data.matchedFallback.styleNote,
          detectedSummary: data.matchedFallback.detectedSummary,
        });
        return;
      }
      if (!data.voiceId) {
        setPaidTierNeeded(true);
        return;
      }
      onApplyCustomVoice({
        mode: 'cloned',
        label: strings.myVoiceActive,
        voiceId: data.voiceId,
        voiceKey: data.voiceKey,
        pitchFactor: 1.0,
        styleNote: 'Cloned personal voice',
        detectedSummary: strings.cloneTab,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to clone voice.');
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-black/70 p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !recordingTarget && !busy) onClose();
      }}
    >
      <div
        className="w-full max-w-[540px] max-h-[88dvh] flex flex-col rounded-t-3xl sm:rounded-2xl bg-[#090e18] border border-white/12 shadow-2xl shadow-black overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-label={strings.myVoiceTitle}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-4">
          <h2 className="font-display text-base font-semibold text-white truncate">
            {strings.myVoiceTitle}
          </h2>
          <button
            type="button"
            onClick={() => {
              stopActiveRecording(false);
              onClose();
            }}
            className="min-h-[40px] min-w-[40px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 transition-colors flex items-center justify-center cursor-pointer"
            aria-label={strings.close}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto holo-scroll px-5 py-4 space-y-4">
          {/* Active Custom Voice Status & Fine Pitch Adjustment */}
          {activeCustomVoice && (
            <div className="p-3.5 rounded-xl bg-[#0f172a] border border-white/10 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white flex items-center gap-1.5">
                    <Check
                      className="w-4 h-4 shrink-0"
                      style={{ color: palette.accentCss }}
                    />
                    <span>{activeCustomVoice.label}</span>
                  </p>
                  {activeCustomVoice.detectedSummary && (
                    <p className="mt-1 text-xs text-slate-300 leading-relaxed">
                      {activeCustomVoice.detectedSummary}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={onResetVoice}
                  className="min-h-[34px] px-2.5 rounded-lg bg-[#182235] border border-white/10 text-xs font-medium text-slate-200 hover:text-white whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{strings.resetVoice}</span>
                </button>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>{strings.pitchAdjust}</span>
                  <span className="font-mono tabular-nums text-slate-200">
                    {activeCustomVoice.pitchFactor >= 1 ? '+' : ''}
                    {Math.round((activeCustomVoice.pitchFactor - 1) * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0.9}
                  max={1.1}
                  step={0.01}
                  value={activeCustomVoice.pitchFactor}
                  onChange={(e) => onUpdatePitch(parseFloat(e.target.value))}
                  className="w-full accent-sky-400 cursor-pointer"
                />
              </div>
            </div>
          )}

          {/* Mode Tabs */}
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#0f1626] border border-white/8">
            <button
              type="button"
              onClick={() => {
                setTab('match');
                setPaidTierNeeded(false);
                setErrorMsg(null);
              }}
              className={`min-h-[42px] px-3 rounded-lg text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === 'match'
                  ? 'bg-slate-100 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {strings.matchTab}
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('clone');
                setErrorMsg(null);
              }}
              className={`min-h-[42px] px-3 rounded-lg text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === 'clone'
                  ? 'bg-slate-100 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {strings.cloneTab}
            </button>
          </div>

          {tab === 'match' ? (
            <div className="space-y-4">
              <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                {strings.matchDesc}
              </p>

              <div className="p-3.5 rounded-xl bg-[#0d1424] border border-white/8 text-sm text-slate-100 leading-relaxed">
                {strings.samplePrompt}
              </div>

              {/* Recorder Bar */}
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleRecord('sample')}
                  className={`flex-1 min-h-[48px] px-4 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    recordingTarget === 'sample'
                      ? 'bg-rose-500 text-white hover:bg-rose-400'
                      : 'bg-[#152036] text-white border border-white/12 hover:border-white/25'
                  }`}
                >
                  {recordingTarget === 'sample' ? (
                    <>
                      <Square className="w-4 h-4 fill-current" />
                      <span>
                        {strings.stopRecording} ({recordSec.toFixed(1)}s)
                      </span>
                    </>
                  ) : (
                    <>
                      <Mic className="w-4 h-4" />
                      <span>
                        {sampleRec ? strings.reRecord : strings.recordSample}
                      </span>
                    </>
                  )}
                </button>

                {sampleRec && recordingTarget !== 'sample' && (
                  <button
                    type="button"
                    onClick={() => handlePlayPreview(sampleRec)}
                    className="min-h-[48px] px-4 rounded-xl bg-[#11192b] border border-white/12 text-xs sm:text-sm font-medium text-slate-200 hover:text-white flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Play className="w-4 h-4" />
                    <span>
                      {strings.playSample} ({sampleRec.durationSec.toFixed(1)}s)
                    </span>
                  </button>
                )}
              </div>

              {/* Real-time Audio Level Bar while Recording */}
              {recordingTarget === 'sample' && (
                <div className="h-2 w-full rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full transition-transform duration-75 origin-left"
                    style={{
                      backgroundColor: palette.accentCss,
                      transform: `scaleX(${Math.max(0.05, recordLevel)})`,
                    }}
                  />
                </div>
              )}

              <button
                type="button"
                disabled={!sampleRec || Boolean(recordingTarget) || busy}
                onClick={() => void handleAnalyzeAndMatch()}
                style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                className="w-full min-h-[48px] px-4 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-40 transition-opacity"
              >
                {busy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{strings.analyzingVoice}</span>
                  </>
                ) : (
                  <span>{strings.applyMyVoice}</span>
                )}
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                {strings.cloneDesc}
              </p>

              {/* Step 1: Consent Audio */}
              <div className="p-3.5 rounded-xl bg-[#0d1424] border border-white/8 space-y-2.5">
                <p className="text-xs font-medium text-slate-400">
                  {strings.consentStep}
                </p>
                <p className="text-xs sm:text-sm text-slate-100 leading-relaxed">
                  &ldquo;{strings.consentScript}&rdquo;
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleToggleRecord('consent')}
                    className={`flex-1 min-h-[44px] px-3 rounded-xl text-xs sm:text-sm font-medium flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer ${
                      recordingTarget === 'consent'
                        ? 'bg-rose-500 text-white'
                        : 'bg-[#152036] text-white border border-white/12 hover:border-white/25'
                    }`}
                  >
                    {recordingTarget === 'consent' ? (
                      <>
                        <Square className="w-3.5 h-3.5 fill-current" />
                        <span>
                          {strings.stopRecording} ({recordSec.toFixed(1)}s)
                        </span>
                      </>
                    ) : (
                      <>
                        <Mic className="w-3.5 h-3.5" />
                        <span>
                          {consentRec ? strings.reRecord : strings.recordSample}
                        </span>
                      </>
                    )}
                  </button>
                  {consentRec && recordingTarget !== 'consent' && (
                    <button
                      type="button"
                      onClick={() => handlePlayPreview(consentRec)}
                      className="min-h-[44px] px-3 rounded-xl bg-[#11192b] border border-white/12 text-xs text-slate-200 hover:text-white flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>{consentRec.durationSec.toFixed(1)}s</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Step 2: Sample Audio */}
              <div className="p-3.5 rounded-xl bg-[#0d1424] border border-white/8 space-y-2.5">
                <p className="text-xs font-medium text-slate-400">
                  {strings.sampleStep}
                </p>
                <p className="text-xs sm:text-sm text-slate-100 leading-relaxed">
                  {strings.samplePrompt}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleToggleRecord('sample')}
                    className={`flex-1 min-h-[44px] px-3 rounded-xl text-xs sm:text-sm font-medium flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer ${
                      recordingTarget === 'sample'
                        ? 'bg-rose-500 text-white'
                        : 'bg-[#152036] text-white border border-white/12 hover:border-white/25'
                    }`}
                  >
                    {recordingTarget === 'sample' ? (
                      <>
                        <Square className="w-3.5 h-3.5 fill-current" />
                        <span>
                          {strings.stopRecording} ({recordSec.toFixed(1)}s)
                        </span>
                      </>
                    ) : (
                      <>
                        <Mic className="w-3.5 h-3.5" />
                        <span>
                          {sampleRec ? strings.reRecord : strings.recordSample}
                        </span>
                      </>
                    )}
                  </button>
                  {sampleRec && recordingTarget !== 'sample' && (
                    <button
                      type="button"
                      onClick={() => handlePlayPreview(sampleRec)}
                      className="min-h-[44px] px-3 rounded-xl bg-[#11192b] border border-white/12 text-xs text-slate-200 hover:text-white flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>{sampleRec.durationSec.toFixed(1)}s</span>
                    </button>
                  )}
                </div>
              </div>

              {recordingTarget && (
                <div className="h-2 w-full rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full transition-transform duration-75 origin-left"
                    style={{
                      backgroundColor: palette.accentCss,
                      transform: `scaleX(${Math.max(0.05, recordLevel)})`,
                    }}
                  />
                </div>
              )}

              <button
                type="button"
                disabled={
                  !consentRec || !sampleRec || Boolean(recordingTarget) || busy
                }
                onClick={() => void handleExactClone()}
                style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                className="w-full min-h-[48px] px-4 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-40 transition-opacity"
              >
                {busy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{strings.cloningVoice}</span>
                  </>
                ) : (
                  <span>{strings.cloneExactVoice}</span>
                )}
              </button>
            </div>
          )}

          {/* Paid Tier Notice with Instant Fallback Action */}
          {paidTierNeeded && (
            <div className="p-3.5 rounded-xl bg-[#1b160c] border border-amber-500/35 space-y-2.5">
              <p className="text-xs sm:text-sm text-amber-100 leading-relaxed">
                {strings.paidKeyNote}
              </p>
              <button
                type="button"
                onClick={() => {
                  setPaidTierNeeded(false);
                  setTab('match');
                }}
                className="min-h-[38px] px-3.5 rounded-lg bg-amber-400 text-slate-950 text-xs font-semibold cursor-pointer whitespace-nowrap"
              >
                {strings.switchToMatch}
              </button>
            </div>
          )}

          {errorMsg && (
            <div className="p-3 rounded-xl bg-[#1f1016] border border-rose-500/35 text-xs sm:text-sm text-rose-100">
              {errorMsg}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
