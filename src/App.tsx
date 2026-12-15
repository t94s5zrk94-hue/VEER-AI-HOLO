import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ImagePlus, Laptop, Loader2, MapPin, X } from 'lucide-react';
import {
  AppLanguage,
  AssistantState,
  ChatAttachment,
  ChatMessage,
  ChatMode,
  ChatThread,
  CodeArtifact,
  CustomHoloImage,
  CustomKnowledgeEntry,
  CustomVoiceProfile,
  DEFAULT_SELF_DEV_STATE,
  DEFAULT_VOICE,
  FaceRigLandmarks,
  GeneratedFileArtifact,
  HOLOGRAM_PALETTES,
  HologramForm,
  HologramPaletteId,
  LiveSource,
  LocationStatus,
  ProjectionMode,
  ResponseStyle,
  SelfDevPermissions,
  SelfDevState,
  SelfDevUpgradePayload,
  UserLocation,
  VeerProject,
  VisualArtifact,
  VOICE_OPTIONS,
  VoiceName,
} from './types';
import { UI_STRINGS } from './i18n';
import { HologramCanvas } from './components/HologramCanvas';
import { ControlDock } from './components/ControlDock';
import { ChatSheet } from './components/ChatSheet';
import { ProjectModal } from './components/ProjectModal';
import { stripMarkdownForSpeech } from './components/MarkdownMessage';
import { MyVoiceModal } from './components/MyVoiceModal';
import { KnowledgeHubModal } from './components/KnowledgeHubModal';
import { VisualRenderer } from './components/VisualRenderer';
import { VisualStudioModal } from './components/VisualStudioModal';
import { FaceAlignModal } from './components/FaceAlignModal';
import { FileStudioModal } from './components/FileStudioModal';
import {
  FilePreviewModal,
  GeneratedFileCard,
  triggerFileDownload,
} from './components/GeneratedFileCard';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { CompanionPanelModal } from './components/CompanionPanelModal';
import { HoloVoiceEngine } from './audio/voiceEngine';

const FACE_RIG_VERSION = 2;

const STORAGE_KEY = 'kiran_holo_prefs_v1';
const THREADS_STORAGE_KEY = 'veer_chat_threads_v1';
const PROJECTS_STORAGE_KEY = 'veer_projects_v1';
const HOLO_PHOTO_STORAGE_KEY = 'veer_holo_photo_v1';

interface SavedPrefs {
  language?: AppLanguage;
  form?: HologramForm;
  paletteId?: HologramPaletteId;
  voice?: VoiceName;
  customVoice?: CustomVoiceProfile | null;
  knowledgeEntries?: CustomKnowledgeEntry[];
  selfDevState?: SelfDevState;
  chatMode?: ChatMode;
  responseStyle?: ResponseStyle;
  activeProjectId?: string | null;
}

function loadSavedHoloImage(): CustomHoloImage | null {
  try {
    const raw = localStorage.getItem(HOLO_PHOTO_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CustomHoloImage>;
    if (typeof parsed.dataUrl === 'string' && parsed.dataUrl.startsWith('data:image/')) {
      return {
        dataUrl: parsed.dataUrl,
        effect: parsed.effect === 'holo' ? 'holo' : 'natural',
        talkingEnabled: parsed.talkingEnabled !== false,
        faceRig: parsed.faceRig,
        rigVersion: typeof parsed.rigVersion === 'number' ? parsed.rigVersion : 1,
      };
    }
  } catch {
    // Ignore storage corruption
  }
  return null;
}

function cropImageFileToSquareDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Unable to read image file.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Unsupported image format.'));
      img.onload = () => {
        const size = 768;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas unavailable.'));
          return;
        }
        // Center-crop square so portrait & landscape photos look clean inside the circular hologram
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = Math.max(0, (img.height - minSide) * 0.32); // slightly upper-center for faces
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', 0.86));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function loadSavedProjects(): VeerProject[] {
  try {
    const raw = localStorage.getItem(PROJECTS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.slice(0, 20) as VeerProject[];
    }
  } catch {
    // Ignore storage corruption
  }
  return [];
}

function createEmptyThread(
  title: string,
  mode: ChatMode = 'fast',
  projectId: string | null = null,
): ChatThread {
  return {
    id: `th-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    mode,
    projectId,
    messages: [],
    artifacts: [],
    updatedAt: Date.now(),
  };
}

function loadSavedThreads(fallbackTitle: string): ChatThread[] {
  try {
    const raw = localStorage.getItem(THREADS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.slice(0, 20) as ChatThread[];
      }
    }
  } catch {
    // Ignore storage corruption
  }
  return [createEmptyThread(fallbackTitle, 'fast')];
}

function sanitizeThreadsForStorage(threads: ChatThread[]): ChatThread[] {
  return threads.slice(0, 20).map((t) => ({
    ...t,
    messages: t.messages.slice(-40).map((m) => ({
      ...m,
      attachments: m.attachments?.map((a) => ({
        id: a.id,
        name: a.name,
        mimeType: a.mimeType,
        kind: a.kind,
        sizeBytes: a.sizeBytes,
      })),
    })),
  }));
}

function loadPrefs(): SavedPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as SavedPrefs) : {};
  } catch {
    return {};
  }
}

export default function App() {
  const initialPrefs = useMemo(() => loadPrefs(), []);

  const [language, setLanguage] = useState<AppLanguage>(
    initialPrefs.language ?? 'gu',
  );
  const [form, setForm] = useState<HologramForm>(initialPrefs.form ?? 'aura');
  const [customHoloImage, setCustomHoloImage] = useState<CustomHoloImage | null>(
    () => loadSavedHoloImage(),
  );
  const [isAnalyzingFace, setIsAnalyzingFace] = useState(false);
  const [faceAlignOpen, setFaceAlignOpen] = useState(false);
  const [faceDemoTrigger, setFaceDemoTrigger] = useState(0);
  const holoPhotoInputRef = useRef<HTMLInputElement | null>(null);
  const [paletteId, setPaletteId] = useState<HologramPaletteId>(
    initialPrefs.paletteId ?? 'ice',
  );
  const [customVoice, setCustomVoice] = useState<CustomVoiceProfile | null>(
    initialPrefs.customVoice ?? null,
  );
  const validSavedVoice =
    initialPrefs.customVoice?.voiceId ||
    (VOICE_OPTIONS.some((v) => v.id === initialPrefs.voice)
      ? (initialPrefs.voice as VoiceName)
      : DEFAULT_VOICE);
  const [voice, setVoice] = useState<VoiceName>(validSavedVoice);
  const [projectionMode, setProjectionMode] = useState<ProjectionMode>('stage');
  const [showPyramidGuide, setShowPyramidGuide] = useState<boolean>(true);

  const [assistantState, setAssistantState] = useState<AssistantState>('idle');
  const [isLiveActive, setIsLiveActive] = useState(false);
  const [controlsHidden, setControlsHidden] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [myVoiceOpen, setMyVoiceOpen] = useState(false);
  const [knowledgeHubOpen, setKnowledgeHubOpen] = useState(false);
  const [visualStudioOpen, setVisualStudioOpen] = useState(false);
  const [fileStudioOpen, setFileStudioOpen] = useState(false);
  const [companionModalOpen, setCompanionModalOpen] = useState(false);
  const [hubInitialTab, setHubInitialTab] = useState<'feeds' | 'map' | 'google' | 'kb'>('feeds');

  const [visualHistory, setVisualHistory] = useState<VisualArtifact[]>([]);
  const [activeVisual, setActiveVisual] = useState<VisualArtifact | null>(null);
  const [floatingVisual, setFloatingVisual] = useState<VisualArtifact | null>(null);

  const [generatedFilesHistory, setGeneratedFilesHistory] = useState<GeneratedFileArtifact[]>([]);
  const [floatingFile, setFloatingFile] = useState<GeneratedFileArtifact | null>(null);
  const [previewFile, setPreviewFile] = useState<GeneratedFileArtifact | null>(null);
  const [exportingMsgId, setExportingMsgId] = useState<string | null>(null);

  const [userLocation, setUserLocation] = useState<UserLocation | null>(null);
  const [locationStatus, setLocationStatus] = useState<LocationStatus>('idle');
  const [locationError, setLocationError] = useState<string | null>(null);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);

  const [knowledgeEntries, setKnowledgeEntries] = useState<CustomKnowledgeEntry[]>(
    Array.isArray(initialPrefs.knowledgeEntries)
      ? initialPrefs.knowledgeEntries
      : [],
  );
  const [selfDevState, setSelfDevState] = useState<SelfDevState>(() => {
    const saved = initialPrefs.selfDevState;
    if (!saved || typeof saved !== 'object') return DEFAULT_SELF_DEV_STATE;
    return {
      permissions: {
        ...DEFAULT_SELF_DEV_STATE.permissions,
        ...(saved.permissions ?? {}),
      },
      rules: Array.isArray(saved.rules) ? saved.rules : [],
      skills: Array.isArray(saved.skills) ? saved.skills : [],
      log: Array.isArray(saved.log) ? saved.log : [],
    };
  });
  const [chatMode, setChatMode] = useState<ChatMode>(
    initialPrefs.chatMode ?? 'fast',
  );
  const [responseStyle, setResponseStyle] = useState<ResponseStyle>(
    initialPrefs.responseStyle ?? 'normal',
  );
  const [projects, setProjects] = useState<VeerProject[]>(() =>
    loadSavedProjects(),
  );
  const [activeProjectId, setActiveProjectId] = useState<string | null>(
    initialPrefs.activeProjectId ?? null,
  );
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [activeArtifact, setActiveArtifact] = useState<CodeArtifact | null>(
    null,
  );

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  const initialThreads = useMemo(
    () => loadSavedThreads(UI_STRINGS[initialPrefs.language ?? 'gu'].newChat),
    [initialPrefs.language],
  );
  const [threads, setThreads] = useState<ChatThread[]>(initialThreads);
  const [activeThreadId, setActiveThreadId] = useState<string>(
    initialThreads[0].id,
  );
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? threads[0],
    [threads, activeThreadId],
  );
  const messages = useMemo(
    () => activeThread?.messages ?? [],
    [activeThread],
  );
  const threadArtifacts = useMemo(() => {
    const collected: CodeArtifact[] = [];
    for (const m of messages) {
      if (m.artifact) collected.push(m.artifact);
    }
    if (activeArtifact && !collected.some((a) => a.id === activeArtifact.id)) {
      collected.push(activeArtifact);
    }
    return collected;
  }, [messages, activeArtifact]);

  const [liveSubtitle, setLiveSubtitle] = useState<string>('');
  const [toolActivityLabel, setToolActivityLabel] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [isChatBusy, setIsChatBusy] = useState(false);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [audioSuspended, setAudioSuspended] = useState(false);

  const engineRef = useRef<HoloVoiceEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new HoloVoiceEngine();
  }

  // Buffers for streaming live voice transcription chunks, live sources & visuals
  const inputTranscriptBufRef = useRef('');
  const outputTranscriptBufRef = useRef('');
  const pendingSourcesRef = useRef<LiveSource[]>([]);
  const pendingVisualRef = useRef<VisualArtifact | undefined>(undefined);
  const pendingFilesRef = useRef<GeneratedFileArtifact[]>([]);
  const knowledgeRef = useRef<CustomKnowledgeEntry[]>(knowledgeEntries);
  const selfDevRef = useRef<SelfDevState>(selfDevState);
  const userLocationRef = useRef<UserLocation | null>(userLocation);
  const isLiveRef = useRef(false);
  const isConnectingRef = useRef(false);
  const userMutedRef = useRef(false);
  const reconnectTimerRef = useRef<number | null>(null);

  const strings = UI_STRINGS[language];
  const palette = HOLOGRAM_PALETTES[paletteId];

  // Persist lightweight UI preferences, custom knowledge & self-dev state locally + sync to Live Voice
  useEffect(() => {
    knowledgeRef.current = knowledgeEntries;
    selfDevRef.current = selfDevState;
    engineRef.current?.setPitchFactor(customVoice?.pitchFactor ?? 1.0);
    engineRef.current?.syncKnowledge(knowledgeEntries);
    engineRef.current?.syncSelfDev(selfDevState);
    try {
      const payload: SavedPrefs = {
        language,
        form,
        paletteId,
        voice,
        customVoice,
        knowledgeEntries,
        selfDevState,
        chatMode,
        responseStyle,
        activeProjectId,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage errors
    }
  }, [
    language,
    form,
    paletteId,
    voice,
    customVoice,
    knowledgeEntries,
    selfDevState,
    chatMode,
    responseStyle,
    activeProjectId,
  ]);

  // Persist Claude-style Projects locally
  useEffect(() => {
    try {
      localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(projects.slice(0, 20)));
    } catch {
      // Ignore storage errors
    }
  }, [projects]);

  // Persist custom hologram photo locally
  useEffect(() => {
    try {
      if (customHoloImage) {
        localStorage.setItem(HOLO_PHOTO_STORAGE_KEY, JSON.stringify(customHoloImage));
      } else {
        localStorage.removeItem(HOLO_PHOTO_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }, [customHoloImage]);

  const analyzeHoloFace = useCallback(async (dataUrl: string) => {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
    if (!match) return;
    setIsAnalyzingFace(true);
    try {
      const res = await fetch('/api/avatar/analyze-face', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: match[2],
          mimeType: match[1],
        }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { faceRig?: FaceRigLandmarks };
      if (data.faceRig) {
        setCustomHoloImage((prev) =>
          prev && prev.dataUrl === dataUrl
            ? { ...prev, faceRig: data.faceRig, rigVersion: FACE_RIG_VERSION }
            : prev,
        );
        if (data.faceRig.hasFace) {
          setFaceDemoTrigger(Date.now());
        }
      }
    } catch {
      // Fall back smoothly
    } finally {
      setIsAnalyzingFace(false);
    }
  }, []);

  // Upgrade any previously saved custom hologram photo with v2 precision AI face landmarks on load
  useEffect(() => {
    if (
      customHoloImage?.dataUrl &&
      (!customHoloImage.faceRig || customHoloImage.rigVersion !== FACE_RIG_VERSION)
    ) {
      void analyzeHoloFace(customHoloImage.dataUrl);
    }
    // Run once on initial mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSelectHoloPhotoFile = useCallback(
    async (file: File | null) => {
      if (!file) return;
      try {
        const dataUrl = await cropImageFileToSquareDataUrl(file);
        setCustomHoloImage((prev) => ({
          dataUrl,
          effect: prev?.effect ?? 'natural',
          talkingEnabled: true,
        }));
        setForm('photo');
        engineRef.current?.playOpticalChime(600);
        void analyzeHoloFace(dataUrl);
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : 'Unable to load image.',
        );
      } finally {
        if (holoPhotoInputRef.current) {
          holoPhotoInputRef.current.value = '';
        }
      }
    },
    [analyzeHoloFace],
  );

  const handleToggleTalkingFace = useCallback(() => {
    setCustomHoloImage((prev) =>
      prev
        ? { ...prev, talkingEnabled: !(prev.talkingEnabled !== false) }
        : prev,
    );
    engineRef.current?.playOpticalChime(520);
  }, []);

  const handleRemoveHoloPhoto = useCallback(() => {
    setCustomHoloImage(null);
    setIsAnalyzingFace(false);
    setForm((prev) => (prev === 'photo' ? 'aura' : prev));
    engineRef.current?.playOpticalChime(440);
  }, []);

  // Persist multi-thread conversation history cleanly without overflowing storage
  useEffect(() => {
    try {
      const sanitized = sanitizeThreadsForStorage(threads);
      localStorage.setItem(THREADS_STORAGE_KEY, JSON.stringify(sanitized));
    } catch {
      // Ignore storage quota errors
    }
  }, [threads]);

  // Ensure activeThreadId always points to a valid thread
  useEffect(() => {
    if (threads.length > 0 && !threads.some((t) => t.id === activeThreadId)) {
      setActiveThreadId(threads[0].id);
    }
  }, [threads, activeThreadId]);

  const updateActiveThreadMessages = useCallback(
    (updater: (prev: ChatMessage[]) => ChatMessage[], nextMode?: ChatMode) => {
      setThreads((prevThreads) => {
        const targetId = activeThreadIdRef.current;
        const idx = prevThreads.findIndex((t) => t.id === targetId);
        const now = Date.now();
        if (idx === -1) {
          const fresh = createEmptyThread(UI_STRINGS[language].newChat, nextMode ?? chatMode);
          fresh.messages = updater([]);
          const firstUser = fresh.messages.find((m) => m.role === 'user');
          if (firstUser) {
            fresh.title = firstUser.text.trim().slice(0, 46) || fresh.title;
          }
          activeThreadIdRef.current = fresh.id;
          setActiveThreadId(fresh.id);
          return [fresh, ...prevThreads].slice(0, 20);
        }
        const current = prevThreads[idx];
        const nextMsgs = updater(current.messages);
        let nextTitle = current.title;
        const hadUser = current.messages.some((m) => m.role === 'user');
        if (!hadUser) {
          const firstUser = nextMsgs.find((m) => m.role === 'user');
          if (firstUser && firstUser.text.trim()) {
            nextTitle = firstUser.text.trim().slice(0, 46);
          }
        }
        const updated: ChatThread = {
          ...current,
          title: nextTitle,
          mode: nextMode ?? current.mode,
          messages: nextMsgs,
          updatedAt: now,
        };
        const rest = prevThreads.filter((t) => t.id !== current.id);
        return [updated, ...rest].slice(0, 20);
      });
    },
    [language, chatMode],
  );

  // Listen for Google Maps Platform Demo Key quota exhaustion events
  useEffect(() => {
    const onQuotaExceeded = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () =>
      window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
  }, []);

  // Keep userLocationRef and live voice WebSocket session synchronized
  useEffect(() => {
    userLocationRef.current = userLocation;
    engineRef.current?.syncLocation(userLocation);
  }, [userLocation]);

  const requestUserLocation = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setLocationStatus('unsupported');
      setLocationError(UI_STRINGS[language].locationUnsupportedMsg);
      return;
    }

    setLocationStatus('requesting');
    setLocationError(null);

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const accuracy = pos.coords.accuracy;
        const baseLoc: UserLocation = {
          lat,
          lng,
          accuracy,
          updatedAt: Date.now(),
        };
        setUserLocation(baseLoc);
        setLocationStatus('granted');

        try {
          const res = await fetch('/api/maps/reverse-geocode', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lat, lng, language }),
          });
          const data = (await res.json()) as {
            formattedAddress?: string;
            city?: string;
            area?: string;
            state?: string;
            country?: string;
            quotaExceeded?: boolean;
          };
          if (res.status === 429 || data.quotaExceeded) {
            window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
            return;
          }
          if (res.ok && data.formattedAddress) {
            setUserLocation({
              ...baseLoc,
              formattedAddress: data.formattedAddress,
              city: data.city,
              area: data.area,
              state: data.state,
              country: data.country,
            });
          }
        } catch {
          // Keep raw GPS coordinates even if reverse geocode fails
        }
      },
      () => {
        setLocationStatus('denied');
        setLocationError(UI_STRINGS[language].locationDeniedMsg);
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 60000,
      },
    );
  }, [language]);

  const revokeUserLocation = useCallback(() => {
    setUserLocation(null);
    setLocationStatus('idle');
    setLocationError(null);
  }, []);

  const handleOpenLocationPanel = useCallback(() => {
    setHubInitialTab('map');
    setKnowledgeHubOpen(true);
    if (!userLocationRef.current && locationStatus !== 'requesting') {
      requestUserLocation();
    }
  }, [locationStatus, requestUserLocation]);

  // Re-register any persisted cloned voice key with the server on load
  useEffect(() => {
    const savedKey = initialPrefs.customVoice?.voiceKey;
    if (!savedKey) return;
    fetch('/api/voice/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voiceKey: savedKey }),
    })
      .then((r) => r.json())
      .then((data: { voiceId?: string }) => {
        if (data.voiceId) {
          setVoice(data.voiceId);
          setCustomVoice((prev) =>
            prev ? { ...prev, voiceId: data.voiceId! } : prev,
          );
        }
      })
      .catch(() => {
        // Ignore re-registration error
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Clean up audio engine and reconnect timer on unmount
  useEffect(() => {
    const engine = engineRef.current;
    return () => {
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
      }
      engine?.dispose();
    };
  }, []);

  // Keyboard shortcut 'H' to toggle Zen / Fullscreen Projection mode
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        chatOpen ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (e.key === 'h' || e.key === 'H') {
        setControlsHidden((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chatOpen]);

  const getAudioTelemetry = useCallback(() => {
    return engineRef.current!.getTelemetry();
  }, []);

  const registerVisualArtifact = useCallback((artifact: VisualArtifact, showFloating = true) => {
    setActiveVisual(artifact);
    setVisualHistory((prev) => [artifact, ...prev.filter((v) => v.id !== artifact.id)].slice(0, 15));
    if (showFloating) {
      setFloatingVisual(artifact);
    }
  }, []);

  const registerGeneratedFile = useCallback((file: GeneratedFileArtifact, showFloating = false) => {
    setGeneratedFilesHistory((prev) => [file, ...prev.filter((f) => f.id !== file.id)].slice(0, 25));
    if (showFloating) {
      setFloatingFile(file);
    }
  }, []);

  const applySelfDevUpgrades = useCallback((upgrades: SelfDevUpgradePayload[]) => {
    if (!Array.isArray(upgrades) || upgrades.length === 0) return;

    const knowledgeAdditions: CustomKnowledgeEntry[] = [];
    for (const up of upgrades) {
      if (up.kind === 'knowledge') {
        knowledgeAdditions.push({
          id: up.id,
          title: up.title,
          category: up.category || 'Self-Learned',
          content: up.content,
          updatedAt: up.createdAt,
        });
      }
    }
    if (knowledgeAdditions.length > 0) {
      setKnowledgeEntries((prev) => [...knowledgeAdditions, ...prev].slice(0, 30));
    }

    setSelfDevState((prev) => {
      const nextRules = [...prev.rules];
      const nextSkills = [...prev.skills];
      const nextLog = [...prev.log];

      for (const up of upgrades) {
        if (up.kind === 'behavior_rule') {
          if (!nextRules.some((r) => r.title.toLowerCase() === up.title.toLowerCase())) {
            nextRules.unshift({
              id: up.id,
              title: up.title,
              instruction: up.content,
              reason: up.reason,
              active: true,
              createdAt: up.createdAt,
            });
          }
        } else if (up.kind === 'custom_skill') {
          if (!nextSkills.some((s) => s.name.toLowerCase() === up.title.toLowerCase())) {
            nextSkills.unshift({
              id: up.id,
              name: up.title,
              description: up.reason || up.content,
              promptTemplate: up.content,
              category: up.category || 'Self-Dev',
              createdAt: up.createdAt,
            });
          }
        }
        nextLog.unshift({
          id: `${up.id}-log`,
          kind: up.kind,
          title: up.title,
          detail: up.content,
          reason: up.reason,
          timestamp: up.createdAt,
        });
      }

      return {
        ...prev,
        rules: nextRules.slice(0, 20),
        skills: nextSkills.slice(0, 20),
        log: nextLog.slice(0, 40),
      };
    });
    engineRef.current?.playOpticalChime(660);
  }, []);

  const flushTranscriptBuffers = useCallback(() => {
    const userText = inputTranscriptBufRef.current.trim();
    const modelText = outputTranscriptBufRef.current.trim();
    const attachedSources = pendingSourcesRef.current;
    const attachedVisual = pendingVisualRef.current;
    const attachedFiles = pendingFilesRef.current;
    inputTranscriptBufRef.current = '';
    outputTranscriptBufRef.current = '';
    pendingSourcesRef.current = [];
    pendingVisualRef.current = undefined;
    pendingFilesRef.current = [];
    setToolActivityLabel(null);

    if (userText || modelText || attachedVisual || attachedFiles.length > 0) {
      updateActiveThreadMessages((prev) => {
        const next = [...prev];
        const now = Date.now();
        if (userText) {
          next.push({
            id: `u-${now}-${Math.random().toString(36).slice(2, 6)}`,
            role: 'user',
            text: userText,
            timestamp: now,
          });
        }
        if (modelText || attachedVisual || attachedFiles.length > 0) {
          next.push({
            id: `m-${now + 1}-${Math.random().toString(36).slice(2, 6)}`,
            role: 'model',
            text:
              modelText ||
              attachedVisual?.title ||
              attachedFiles[0]?.title ||
              '',
            timestamp: now + 1,
            sources: attachedSources.length > 0 ? attachedSources : undefined,
            visual: attachedVisual,
            generatedFiles: attachedFiles.length > 0 ? attachedFiles : undefined,
          });
        }
        return next;
      });
    }
  }, [updateActiveThreadMessages]);

  const stopLiveVoice = useCallback((byUser = false) => {
    if (byUser) {
      userMutedRef.current = true;
    }
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    flushTranscriptBuffers();
    engineRef.current?.stopLiveSession();
    isLiveRef.current = false;
    isConnectingRef.current = false;
    setIsLiveActive(false);
    setAudioSuspended(false);
    setAssistantState('idle');
  }, [flushTranscriptBuffers]);

  const startLiveVoice = useCallback(
    async (
      overrideVoice?: VoiceName,
      overrideLang?: AppLanguage,
      speakIntro = false,
      silentStart = false,
    ) => {
      userMutedRef.current = false;
      isConnectingRef.current = true;
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      setErrorBanner(null);
      setAssistantState('connecting');
      inputTranscriptBufRef.current = '';
      outputTranscriptBufRef.current = '';

      const targetVoice = overrideVoice ?? voice;
      const targetLang = overrideLang ?? language;

      await engineRef.current!.startLiveSession(
        targetVoice,
        targetLang,
        {
          onReady: () => {
            isConnectingRef.current = false;
            isLiveRef.current = true;
            setIsLiveActive(true);
            setAssistantState(speakIntro ? 'thinking' : 'listening');
            if (knowledgeRef.current.length > 0) {
              engineRef.current?.syncKnowledge(knowledgeRef.current);
            }
            engineRef.current?.syncSelfDev(selfDevRef.current);
            if (userLocationRef.current) {
              engineRef.current?.syncLocation(userLocationRef.current);
            }
          },
          onInputTranscript: (chunk) => {
            inputTranscriptBufRef.current += chunk;
            setLiveSubtitle(inputTranscriptBufRef.current.trim());
          },
          onOutputTranscript: (chunk) => {
            setToolActivityLabel(null);
            outputTranscriptBufRef.current += chunk;
            setLiveSubtitle(outputTranscriptBufRef.current.trim());
          },
          onToolActivity: (label) => {
            setToolActivityLabel(label);
            if (isLiveRef.current) {
              setAssistantState('thinking');
            }
          },
          onToolSources: (sources) => {
            pendingSourcesRef.current = sources;
          },
          onVisualArtifact: (artifact) => {
            pendingVisualRef.current = artifact;
            registerVisualArtifact(artifact, true);
            engineRef.current?.playOpticalChime(620);
          },
          onGeneratedFile: (file) => {
            pendingFilesRef.current = [...pendingFilesRef.current, file];
            registerGeneratedFile(file, true);
            engineRef.current?.playOpticalChime(680);
          },
          onSelfDevUpgrade: (upgrade) => {
            applySelfDevUpgrades([upgrade]);
          },
          onTurnComplete: () => {
            flushTranscriptBuffers();
          },
          onSpeakingChange: (speaking) => {
            if (speaking) {
              setToolActivityLabel(null);
            }
            if (isLiveRef.current) {
              setAssistantState(speaking ? 'speaking' : 'listening');
            }
          },
          onAudioSuspendedChange: (suspended) => {
            setAudioSuspended(suspended);
          },
          onError: (codeOrMsg) => {
            isConnectingRef.current = false;
            isLiveRef.current = false;
            setIsLiveActive(false);
            setAssistantState('error');
            if (codeOrMsg === 'MIC_DENIED') {
              userMutedRef.current = true;
              setErrorBanner(UI_STRINGS[targetLang].micPermissionDenied);
            } else if (codeOrMsg === 'CONNECTION_LOST') {
              if (!userMutedRef.current) {
                reconnectTimerRef.current = window.setTimeout(() => {
                  if (!userMutedRef.current && !isLiveRef.current && !isConnectingRef.current) {
                    void startLiveVoice(targetVoice, targetLang, false, true);
                  }
                }, 2000);
              } else {
                setErrorBanner(UI_STRINGS[targetLang].connectionLost);
              }
            } else {
              setErrorBanner(codeOrMsg);
            }
          },
          onClose: () => {
            flushTranscriptBuffers();
            isConnectingRef.current = false;
            isLiveRef.current = false;
            setIsLiveActive(false);
            setAssistantState('idle');
            // Auto-reconnect seamlessly so Veer stays always ready for direct questions
            if (!userMutedRef.current) {
              reconnectTimerRef.current = window.setTimeout(() => {
                if (!userMutedRef.current && !isLiveRef.current && !isConnectingRef.current) {
                  void startLiveVoice(targetVoice, targetLang, false, true);
                }
              }, 1500);
            }
          },
        },
        speakIntro,
        silentStart,
      );
    },
    [voice, language, flushTranscriptBuffers],
  );

  const handleToggleVoice = useCallback(() => {
    engineRef.current?.unlockAudio();
    if (isLiveActive || assistantState === 'connecting') {
      stopLiveVoice(true);
    } else {
      void startLiveVoice(undefined, undefined, false, false);
    }
  }, [isLiveActive, assistantState, stopLiveVoice, startLiveVoice]);

  // Always-on direct voice: connect immediately on open & unlock browser audio on first touch anywhere
  useEffect(() => {
    const unlock = () => {
      engineRef.current?.unlockAudio();
      if (!isLiveRef.current && !isConnectingRef.current && !userMutedRef.current) {
        void startLiveVoice(undefined, undefined, false, true);
      }
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });

    // Start listening immediately on screen open without requiring any button click
    void startLiveVoice(undefined, undefined, false, true);

    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
    // Run once on initial mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const speakTextViaTts = useCallback(
    async (
      text: string,
      msgId?: string,
      overrideVoiceId?: string,
      overrideStyleNote?: string,
    ) => {
      const spokenText = stripMarkdownForSpeech(text).slice(0, 900);
      if (!spokenText) return;
      if (msgId) setReplayingId(msgId);
      try {
        const res = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: spokenText,
            voiceName: overrideVoiceId ?? voice,
            styleNote: overrideStyleNote ?? customVoice?.styleNote,
            language,
          }),
        });
        const data = (await res.json()) as {
          audioBase64?: string;
          error?: string;
        };
        if (!res.ok || !data.audioBase64) {
          throw new Error(data.error ?? 'Speech generation failed');
        }
        await engineRef.current!.playWavBase64(data.audioBase64, (speaking) => {
          if (!isLiveRef.current) {
            setAssistantState(speaking ? 'speaking' : 'idle');
          }
        });
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : 'Unable to play voice audio.',
        );
        if (!isLiveRef.current) {
          setAssistantState('idle');
        }
      } finally {
        if (msgId) setReplayingId(null);
      }
    },
    [voice, customVoice?.styleNote, language],
  );

  const runChatRequest = useCallback(
    async (
      historyForApi: ChatMessage[],
      effectiveMode: ChatMode,
      attachments?: ChatAttachment[],
      autoSpeak = false,
    ) => {
      setIsChatBusy(true);
      setAssistantState('thinking');
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: historyForApi.map((m) => ({
              role: m.role,
              text: m.text,
            })),
            mode: effectiveMode,
            responseStyle,
            projectContext: activeProject
              ? {
                  name: activeProject.name,
                  customInstructions: activeProject.customInstructions,
                  docs: activeProject.docs.map((d) => ({
                    title: d.title,
                    content: d.content,
                  })),
                }
              : undefined,
            activeArtifact: activeArtifact
              ? {
                  title: activeArtifact.title,
                  type: activeArtifact.type,
                  language: activeArtifact.language,
                  content: activeArtifact.content,
                  version: activeArtifact.version,
                }
              : undefined,
            attachments: attachments?.map((a) => ({
              name: a.name,
              mimeType: a.mimeType,
              kind: a.kind,
              dataBase64: a.dataBase64,
              textContent: a.textContent,
            })),
            language,
            voiceName: voice,
            knowledgeEntries: knowledgeRef.current,
            userLocation: userLocationRef.current,
            selfDevState: selfDevRef.current,
          }),
        });

        const data = (await res.json()) as {
          reply?: string;
          mode?: ChatMode;
          responseStyle?: ResponseStyle;
          thinking?: string;
          artifact?: CodeArtifact;
          sources?: LiveSource[];
          usedTools?: string[];
          visual?: VisualArtifact;
          generatedFiles?: GeneratedFileArtifact[];
          selfDevUpgrades?: SelfDevUpgradePayload[];
          error?: string;
        };
        if (!res.ok || !data.reply) {
          throw new Error(data.error ?? 'Model returned an error.');
        }

        if (data.visual) {
          registerVisualArtifact(data.visual, !chatOpen);
        }
        if (Array.isArray(data.generatedFiles) && data.generatedFiles.length > 0) {
          data.generatedFiles.forEach((f) => registerGeneratedFile(f, !chatOpen));
          engineRef.current?.playOpticalChime(680);
        }
        if (data.artifact) {
          setActiveArtifact(data.artifact);
          engineRef.current?.playOpticalChime(640);
        }
        if (Array.isArray(data.selfDevUpgrades) && data.selfDevUpgrades.length > 0) {
          applySelfDevUpgrades(data.selfDevUpgrades);
        }

        const modelMsg: ChatMessage = {
          id: `m-${Date.now()}`,
          role: 'model',
          text: data.reply,
          timestamp: Date.now(),
          mode: data.mode ?? effectiveMode,
          responseStyle: data.responseStyle ?? responseStyle,
          thinking: data.thinking,
          artifact: data.artifact,
          sources: Array.isArray(data.sources) ? data.sources : undefined,
          usedTools: Array.isArray(data.usedTools) ? data.usedTools : undefined,
          visual: data.visual,
          generatedFiles:
            Array.isArray(data.generatedFiles) && data.generatedFiles.length > 0
              ? data.generatedFiles
              : undefined,
        };
        updateActiveThreadMessages((prev) => [...prev, modelMsg], effectiveMode);
        setLiveSubtitle(stripMarkdownForSpeech(data.reply));
        setIsChatBusy(false);

        if (autoSpeak) {
          await speakTextViaTts(data.reply);
        } else if (!isLiveRef.current) {
          setAssistantState('idle');
        }
      } catch (err) {
        setIsChatBusy(false);
        setAssistantState('error');
        setErrorBanner(
          err instanceof Error ? err.message : 'Unable to reach Veer.',
        );
      }
    },
    [
      language,
      voice,
      chatOpen,
      responseStyle,
      activeProject,
      activeArtifact,
      registerVisualArtifact,
      registerGeneratedFile,
      applySelfDevUpgrades,
      updateActiveThreadMessages,
      speakTextViaTts,
    ],
  );

  const handleSendMessage = useCallback(
    async (
      text: string,
      attachments?: ChatAttachment[],
      overrideMode?: ChatMode,
    ) => {
      setErrorBanner(null);
      const effectiveMode = overrideMode ?? chatMode;
      const hasAttachments = Boolean(attachments && attachments.length > 0);

      // Forward quick voice-surface prompts to live voice ONLY when ChatSheet is closed, no files, and fast mode
      if (
        !chatOpen &&
        !hasAttachments &&
        effectiveMode === 'fast' &&
        isLiveRef.current &&
        engineRef.current?.sendLiveText(text)
      ) {
        const now = Date.now();
        updateActiveThreadMessages(
          (prev) => [
            ...prev,
            { id: `u-${now}`, role: 'user', text, timestamp: now },
          ],
          effectiveMode,
        );
        setLiveSubtitle(text);
        return;
      }

      const now = Date.now();
      const userMsg: ChatMessage = {
        id: `u-${now}`,
        role: 'user',
        text,
        timestamp: now,
        mode: effectiveMode,
        attachments,
      };
      const updatedHistory = [...messages, userMsg];
      updateActiveThreadMessages(() => updatedHistory, effectiveMode);
      setLiveSubtitle(text);

      await runChatRequest(
        updatedHistory,
        effectiveMode,
        attachments,
        !chatOpen,
      );
    },
    [chatMode, chatOpen, messages, updateActiveThreadMessages, runChatRequest],
  );

  const handleRegenerateLast = useCallback(async () => {
    if (isChatBusy) return;
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) return;

    const trimmedHistory = messages.slice(0, lastUserIdx + 1);
    const lastUserMsg = trimmedHistory[lastUserIdx];
    updateActiveThreadMessages(() => trimmedHistory, chatMode);
    await runChatRequest(
      trimmedHistory,
      chatMode,
      lastUserMsg.attachments,
      false,
    );
  }, [isChatBusy, messages, chatMode, updateActiveThreadMessages, runChatRequest]);

  const handleMakeVisualFromMessage = useCallback(
    async (msg: ChatMessage) => {
      if (isChatBusy) return;
      setErrorBanner(null);
      setIsChatBusy(true);
      try {
        const summaryPrompt = stripMarkdownForSpeech(msg.text).slice(0, 700);
        const res = await fetch('/api/visual/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: summaryPrompt,
            kind: 'infographic',
            language,
            accentHex: palette.primaryHex,
          }),
        });
        const data = (await res.json()) as {
          visual?: VisualArtifact;
          error?: string;
        };
        if (!res.ok || !data.visual) {
          throw new Error(data.error || 'Visual rendering failed.');
        }
        registerVisualArtifact(data.visual, false);
        updateActiveThreadMessages((prev) =>
          prev.map((m) => (m.id === msg.id ? { ...m, visual: data.visual } : m)),
        );
        engineRef.current?.playOpticalChime(620);
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : 'Unable to generate visual.',
        );
      } finally {
        setIsChatBusy(false);
      }
    },
    [
      isChatBusy,
      language,
      palette.primaryHex,
      registerVisualArtifact,
      updateActiveThreadMessages,
    ],
  );

  const handleExportMessageAsFile = useCallback(
    async (msg: ChatMessage, format: string) => {
      if (exportingMsgId) return;
      setErrorBanner(null);
      setExportingMsgId(msg.id);
      try {
        const firstLine =
          msg.text
            .split('\n')
            .map((l) => l.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim())
            .find((l) => l.length > 2) || 'Veer AI Report';
        const title = firstLine.slice(0, 72);
        const res = await fetch('/api/files/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            format,
            content: msg.text,
            language,
          }),
        });
        const data = (await res.json()) as {
          file?: GeneratedFileArtifact;
          error?: string;
        };
        if (!res.ok || !data.file) {
          throw new Error(data.error || 'File export failed.');
        }
        registerGeneratedFile(data.file, false);
        await triggerFileDownload(data.file);
        engineRef.current?.playOpticalChime(660);
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : 'Unable to export file.',
        );
      } finally {
        setExportingMsgId(null);
      }
    },
    [exportingMsgId, language, registerGeneratedFile],
  );

  const handleNewThread = useCallback(() => {
    const fresh = createEmptyThread(UI_STRINGS[language].newChat, chatMode);
    setThreads((prev) => [fresh, ...prev].slice(0, 20));
    activeThreadIdRef.current = fresh.id;
    setActiveThreadId(fresh.id);
    setLiveSubtitle('');
  }, [language, chatMode]);

  const handleSelectThread = useCallback(
    (threadId: string) => {
      const target = threads.find((t) => t.id === threadId);
      if (!target) return;
      activeThreadIdRef.current = target.id;
      setActiveThreadId(target.id);
      setChatMode(target.mode);
    },
    [threads],
  );

  const handleDeleteThread = useCallback(
    (threadId: string) => {
      setThreads((prev) => {
        const remaining = prev.filter((t) => t.id !== threadId);
        if (remaining.length === 0) {
          const fresh = createEmptyThread(UI_STRINGS[language].newChat, chatMode);
          activeThreadIdRef.current = fresh.id;
          setActiveThreadId(fresh.id);
          return [fresh];
        }
        if (activeThreadIdRef.current === threadId) {
          activeThreadIdRef.current = remaining[0].id;
          setActiveThreadId(remaining[0].id);
        }
        return remaining;
      });
    },
    [language, chatMode],
  );

  const handleChangeForm = useCallback((nextForm: HologramForm) => {
    setForm(nextForm);
    engineRef.current?.playOpticalChime(460);
  }, []);

  const handleChangePalette = useCallback((nextPalette: HologramPaletteId) => {
    setPaletteId(nextPalette);
    engineRef.current?.playOpticalChime(580);
  }, []);

  const handleChangeProjection = useCallback((nextMode: ProjectionMode) => {
    setProjectionMode(nextMode);
    engineRef.current?.playOpticalChime(nextMode === 'pyramid' ? 660 : 480);
  }, []);

  const handleOpenChat = useCallback(() => {
    setChatOpen(true);
    if (messages.length === 0) {
      const introText = UI_STRINGS[language].introGreeting;
      const introMsg: ChatMessage = {
        id: `intro-${Date.now()}`,
        role: 'model',
        text: introText,
        timestamp: Date.now(),
      };
      updateActiveThreadMessages(() => [introMsg]);
      setLiveSubtitle(introText);
    }
  }, [messages.length, language, updateActiveThreadMessages]);

  const handleChangeVoice = useCallback(
    (nextVoice: VoiceName) => {
      setCustomVoice(null);
      setVoice(nextVoice);
      engineRef.current?.setPitchFactor(1.0);
      if (isLiveRef.current) {
        void startLiveVoice(nextVoice, language, false);
      }
    },
    [language, startLiveVoice],
  );

  const handleOpenMyVoice = useCallback(() => {
    if (isLiveRef.current) {
      stopLiveVoice(true);
    }
    setMyVoiceOpen(true);
  }, [stopLiveVoice]);

  const handleApplyCustomVoice = useCallback(
    (profile: CustomVoiceProfile) => {
      setCustomVoice(profile);
      setVoice(profile.voiceId);
      engineRef.current?.setPitchFactor(profile.pitchFactor);
      setMyVoiceOpen(false);
      // Reconnect always-on live voice with the user's new custom voice and say hello
      void startLiveVoice(profile.voiceId, language, true, false);
    },
    [language, startLiveVoice],
  );

  const handleUpdateCustomPitch = useCallback((nextPitch: number) => {
    engineRef.current?.setPitchFactor(nextPitch);
    setCustomVoice((prev) =>
      prev ? { ...prev, pitchFactor: nextPitch } : prev,
    );
  }, []);

  const handleResetCustomVoice = useCallback(() => {
    setCustomVoice(null);
    setVoice(DEFAULT_VOICE);
    engineRef.current?.setPitchFactor(1.0);
  }, []);

  const handleChangeLanguage = useCallback(
    (nextLang: AppLanguage) => {
      setLanguage(nextLang);
      if (isLiveRef.current) {
        void startLiveVoice(voice, nextLang, false);
      }
    },
    [voice, startLiveVoice],
  );

  const statusText =
    assistantState === 'connecting'
      ? strings.connecting
      : assistantState === 'listening'
        ? strings.listening
        : assistantState === 'thinking'
          ? strings.thinking
          : assistantState === 'speaking'
            ? strings.speaking
            : strings.ready;

  const displayedSubtitle = audioSuspended
    ? strings.tapToEnableAudio
    : toolActivityLabel
      ? `${strings.checkingLiveFeed} (${toolActivityLabel})`
      : liveSubtitle || strings.welcomeSubtitle;

  return (
    <div className="relative w-full h-[100dvh] overflow-hidden bg-[#030508] select-none">
      {/* Google Maps Platform Demo Key Quota Banner */}
      {gmpQuotaExceeded && (
        <div
          role="alert"
          className="sticky top-0 z-50 w-full bg-amber-50 border-b border-amber-300 px-4 py-3 text-sm text-amber-950 flex flex-wrap items-center justify-between gap-3"
        >
          <span>
            <strong>Google Maps daily demo quota reached.</strong> Maps
            features will resume after the daily reset, or switch to your own
            Google Cloud API key in AI Studio.
          </span>
          <a
            href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium underline whitespace-nowrap"
          >
            How to fix →
          </a>
        </div>
      )}

      {/* Hidden Device Photo Picker for Custom Hologram Picture */}
      <input
        ref={holoPhotoInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void handleSelectHoloPhotoFile(e.target.files?.[0] ?? null)}
      />

      {/* Full-Viewport 3D Hologram & 4-Way Pyramid WebGL Projection Canvas */}
      <HologramCanvas
        form={form}
        paletteId={paletteId}
        projectionMode={projectionMode}
        assistantState={assistantState}
        showPyramidGuide={showPyramidGuide}
        customHoloImage={customHoloImage}
        faceDemoTrigger={faceDemoTrigger}
        getAudioTelemetry={getAudioTelemetry}
      />

      {/* Minimal Top Bar (Auto-hides in Zen / Fullscreen Projection Mode) */}
      {!controlsHidden && (
        <header className="fixed top-0 left-0 right-0 z-20 h-13 px-4 sm:px-6 flex items-center justify-between gap-3 pointer-events-none">
          {/* Brand Wordmark (Single text element) */}
          <span className="pointer-events-auto font-display text-base sm:text-lg font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
            Veer
          </span>

          {/* Quiet Unboxed Live State Text (No pulsing dots, no pill capsule) */}
          <div className="hidden md:flex items-center gap-2 text-xs font-medium text-slate-300 whitespace-nowrap shrink-0">
            <span style={{ color: palette.accentCss }}>{statusText}</span>
            <span className="text-slate-600" aria-hidden="true">
              ·
            </span>
            <span className="text-slate-400">
              {isAnalyzingFace
                ? strings.calibratingFace
                : projectionMode === 'pyramid'
                  ? strings.pyramidMode
                  : strings.stageMode}
            </span>
          </div>

          <div className="pointer-events-auto flex items-center gap-2 shrink-0">
            {/* Local Companion Relay Management Trigger */}
            <button
              type="button"
              onClick={() => setCompanionModalOpen(true)}
              className="min-h-[40px] px-2.5 sm:px-3 rounded-xl bg-[#090e18]/92 border border-white/10 hover:border-white/25 text-xs font-medium text-slate-200 hover:text-white transition-colors flex items-center gap-1.5 cursor-pointer shrink-0"
              aria-label="Local Companion"
              title="EVO Local Companion Relay"
            >
              <Laptop className="w-3.5 h-3.5 shrink-0 text-slate-300" />
              <span className="hidden md:inline">Companion</span>
            </button>

            {/* In-App PWA Install & Android APK Packaging Trigger */}
            <PWAInstallButton language={language} paletteId={paletteId} />

            {/* 1-Tap Change Hologram Photo Button right on Voice Chat Screen */}
            <button
              type="button"
              onClick={() => holoPhotoInputRef.current?.click()}
              className="min-h-[40px] px-2.5 sm:px-3 rounded-xl bg-[#090e18]/92 border border-white/10 hover:border-white/25 text-xs font-medium text-slate-200 hover:text-white transition-colors flex items-center gap-1.5 cursor-pointer shrink-0"
              aria-label={strings.changeHoloPhoto}
              title={strings.changeHoloPhoto}
            >
              <ImagePlus
                className="w-3.5 h-3.5 shrink-0"
                style={{
                  color:
                    form === 'photo' && customHoloImage
                      ? palette.accentCss
                      : '#94a3b8',
                }}
              />
              <span className="hidden sm:inline">{strings.changeHoloPhoto}</span>
            </button>

            {/* Live GPS Location & Map Trigger */}
            <button
              type="button"
              onClick={handleOpenLocationPanel}
              className="min-h-[40px] max-w-[140px] sm:max-w-[180px] px-2.5 sm:px-3 rounded-xl bg-[#090e18]/92 border border-white/10 hover:border-white/25 text-xs font-medium text-slate-200 hover:text-white transition-colors flex items-center gap-1.5 cursor-pointer shrink-0"
              aria-label={strings.locationMapTab}
            >
              {locationStatus === 'requesting' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-slate-300" />
              ) : (
                <MapPin
                  className="w-3.5 h-3.5 shrink-0"
                  style={{ color: userLocation ? palette.accentCss : '#94a3b8' }}
                />
              )}
              <span className="truncate">
                {userLocation?.city || userLocation?.area || strings.locationLabel}
              </span>
            </button>

            {/* Interactive Language Switcher */}
            <div
              className="flex items-center gap-0.5 p-1 rounded-xl bg-[#090e18]/92 border border-white/10 shrink-0"
              role="group"
              aria-label="Language"
            >
              {(
                [
                  { code: 'gu', label: 'ગુજ' },
                  { code: 'hi', label: 'हिं' },
                  { code: 'en', label: 'EN' },
                ] as const
              ).map((item) => {
                const active = language === item.code;
                return (
                  <button
                    key={item.code}
                    type="button"
                    onClick={() => handleChangeLanguage(item.code)}
                    className={`min-h-[34px] min-w-[36px] px-2 sm:px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? 'bg-slate-100 text-slate-950'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        </header>
      )}

      {/* Error Notice Banner (if microphone blocked or API failure) */}
      {errorBanner && !controlsHidden && (
        <div className="fixed top-15 left-1/2 -translate-x-1/2 z-20 w-[min(560px,92vw)] px-4 py-2.5 rounded-xl bg-[#1f1016] border border-rose-500/35 text-xs sm:text-sm text-rose-100 flex items-center justify-between gap-3">
          <span className="leading-snug">{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="px-2 py-1 text-xs font-medium text-rose-200 hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            {strings.close}
          </button>
        </div>
      )}

      {/* Floating Live Holographic Visual Stage Card (When Veer renders a diagram/chart/artwork live) */}
      {!controlsHidden &&
        projectionMode === 'stage' &&
        floatingVisual &&
        !chatOpen &&
        !visualStudioOpen &&
        !knowledgeHubOpen &&
        !myVoiceOpen && (
          <div className="fixed top-16 left-1/2 -translate-x-1/2 sm:left-auto sm:translate-x-0 sm:right-5 sm:top-16 z-20 w-[min(430px,92vw)] max-h-[58dvh] overflow-y-auto holo-scroll rounded-2xl bg-[#090e18]/96 border border-white/15 shadow-2xl shadow-black/80">
            <div className="px-3.5 py-2 border-b border-white/10 flex items-center justify-between gap-2 bg-[#070b13]">
              <span className="text-[11px] font-semibold text-slate-300 truncate">
                {strings.visualStudioTitle}
              </span>
              <button
                type="button"
                onClick={() => setFloatingVisual(null)}
                className="min-h-[32px] min-w-[32px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 flex items-center justify-center cursor-pointer"
                aria-label={strings.close}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-2.5">
              <VisualRenderer
                artifact={floatingVisual}
                paletteId={paletteId}
                strings={strings}
                compact
                onExpand={(art) => {
                  setActiveVisual(art);
                  setFloatingVisual(null);
                  setVisualStudioOpen(true);
                }}
              />
            </div>
          </div>
        )}

      {/* Floating Generated File Download Card (When Veer creates a PDF/Excel/Word/PPT/ZIP via Voice) */}
      {!controlsHidden &&
        projectionMode === 'stage' &&
        floatingFile &&
        !chatOpen &&
        !fileStudioOpen &&
        !visualStudioOpen &&
        !knowledgeHubOpen &&
        !myVoiceOpen && (
          <div className="fixed top-16 left-1/2 -translate-x-1/2 sm:left-5 sm:translate-x-0 z-20 w-[min(430px,92vw)] rounded-2xl bg-[#090e18]/96 border border-white/15 shadow-2xl shadow-black/80 overflow-hidden">
            <div className="px-3.5 py-2 border-b border-white/10 flex items-center justify-between gap-2 bg-[#070b13]">
              <span
                className="text-[11px] font-semibold truncate"
                style={{ color: palette.accentCss }}
              >
                {strings.fileReadyLabel}
              </span>
              <button
                type="button"
                onClick={() => setFloatingFile(null)}
                className="min-h-[30px] min-w-[30px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 flex items-center justify-center cursor-pointer"
                aria-label={strings.close}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-2.5">
              <GeneratedFileCard
                file={floatingFile}
                paletteId={paletteId}
                strings={strings}
                compact
                onPreview={(f) => setPreviewFile(f)}
              />
            </div>
          </div>
        )}

      {/* Clean Subtitle Ribbon (Hidden in Pyramid 4x & Zen mode so projection stays pure) */}
      {!controlsHidden && projectionMode === 'stage' && !customizeOpen && (
        <div className="fixed bottom-[108px] sm:bottom-[114px] left-1/2 -translate-x-1/2 z-10 w-[min(600px,90vw)] pointer-events-none text-center">
          <div className="inline-block px-4 py-2.5 rounded-2xl bg-[#070b13]/84 border border-white/8">
            <p className="text-xs sm:text-sm text-slate-100 leading-relaxed line-clamp-2">
              {displayedSubtitle}
            </p>
          </div>
        </div>
      )}

      {/* Collapsible Unified Bottom Control Dock */}
      <ControlDock
        strings={strings}
        language={language}
        assistantState={assistantState}
        isLiveActive={isLiveActive}
        form={form}
        paletteId={paletteId}
        projectionMode={projectionMode}
        voice={voice}
        customVoice={customVoice}
        customHoloImage={customHoloImage}
        isAnalyzingFace={isAnalyzingFace}
        showPyramidGuide={showPyramidGuide}
        controlsHidden={controlsHidden}
        customizeOpen={customizeOpen}
        onToggleControlsHidden={() => setControlsHidden((prev) => !prev)}
        onToggleCustomize={() => setCustomizeOpen((prev) => !prev)}
        onToggleVoice={handleToggleVoice}
        onOpenChat={handleOpenChat}
        onOpenMyVoice={handleOpenMyVoice}
        onOpenKnowledgeHub={() => {
          setHubInitialTab('feeds');
          setKnowledgeHubOpen(true);
        }}
        onOpenVisualStudio={() => {
          setFloatingVisual(null);
          setVisualStudioOpen(true);
        }}
        onOpenFileStudio={() => {
          setFloatingFile(null);
          setFileStudioOpen(true);
        }}
        hasActiveVisual={Boolean(activeVisual)}
        hasGeneratedFiles={generatedFilesHistory.length > 0}
        onChangeForm={handleChangeForm}
        onChangePalette={handleChangePalette}
        onChangeProjection={handleChangeProjection}
        onChangeVoice={handleChangeVoice}
        onTriggerHoloPhotoUpload={() => holoPhotoInputRef.current?.click()}
        onChangeHoloPhotoEffect={(effect) =>
          setCustomHoloImage((prev) => (prev ? { ...prev, effect } : prev))
        }
        onToggleTalkingFace={handleToggleTalkingFace}
        onOpenFaceAlign={() => setFaceAlignOpen(true)}
        onTestFaceDemo={() => {
          setForm('photo');
          setCustomizeOpen(false);
          setFaceDemoTrigger(Date.now());
          engineRef.current?.playOpticalChime(580);
        }}
        onRemoveHoloPhoto={handleRemoveHoloPhoto}
        onTogglePyramidGuide={() => setShowPyramidGuide((prev) => !prev)}
      />

      {/* Anthropic Claude-Style Split-Pane AI Chat & Artifacts Workspace */}
      <ChatSheet
        open={chatOpen}
        strings={strings}
        messages={messages}
        threads={threads}
        activeThreadId={activeThread?.id ?? activeThreadId}
        chatMode={chatMode}
        responseStyle={responseStyle}
        projects={projects}
        activeProject={activeProject}
        activeArtifact={activeArtifact}
        threadArtifacts={threadArtifacts}
        paletteId={paletteId}
        isBusy={isChatBusy}
        replayingId={replayingId}
        exportingMsgId={exportingMsgId}
        onClose={() => setChatOpen(false)}
        onChangeMode={(mode) => setChatMode(mode)}
        onChangeResponseStyle={(style) => setResponseStyle(style)}
        onOpenProjects={() => setProjectModalOpen(true)}
        onOpenFileStudio={() => setFileStudioOpen(true)}
        onOpenArtifact={(art) => setActiveArtifact(art)}
        onPromoteCodeToArtifact={(lang, code) => {
          const normalized = lang.toLowerCase();
          const type: CodeArtifact['type'] =
            normalized === 'html'
              ? 'html'
              : normalized === 'svg'
                ? 'svg'
                : normalized === 'md' || normalized === 'markdown'
                  ? 'markdown'
                  : 'code';
          setActiveArtifact({
            id: `art-inline-${Date.now()}`,
            title:
              type === 'html'
                ? 'Interactive Preview'
                : type === 'svg'
                  ? 'SVG Graphic'
                  : `${lang.toUpperCase()} Snippet`,
            type,
            language: lang || 'code',
            content: code,
            version: 1,
            createdAt: Date.now(),
          });
        }}
        onSendMessage={(text, attachments, mode) =>
          void handleSendMessage(text, attachments, mode)
        }
        onReplayMessage={(msg) => void speakTextViaTts(msg.text, msg.id)}
        onRegenerateLast={() => void handleRegenerateLast()}
        onMakeVisualFromMessage={(msg) => void handleMakeVisualFromMessage(msg)}
        onExportMessageAsFile={(msg, fmt) => void handleExportMessageAsFile(msg, fmt)}
        onPreviewFile={(file) => setPreviewFile(file)}
        onExpandVisual={(art) => {
          setActiveVisual(art);
          setChatOpen(false);
          setVisualStudioOpen(true);
        }}
        onNewThread={() => {
          setActiveArtifact(null);
          handleNewThread();
        }}
        onSelectThread={(id) => {
          setActiveArtifact(null);
          handleSelectThread(id);
        }}
        onDeleteThread={handleDeleteThread}
        onClearMessages={() => {
          setActiveArtifact(null);
          updateActiveThreadMessages(() => []);
          setLiveSubtitle('');
        }}
      />

      {/* Claude-Style Projects Workspace Manager */}
      <ProjectModal
        open={projectModalOpen}
        strings={strings}
        paletteId={paletteId}
        projects={projects}
        activeProjectId={activeProjectId}
        onSelectProject={(projectId) => setActiveProjectId(projectId)}
        onSaveProject={(proj) => {
          setProjects((prev) => {
            const exists = prev.some((p) => p.id === proj.id);
            if (exists) {
              return prev.map((p) => (p.id === proj.id ? proj : p));
            }
            return [proj, ...prev].slice(0, 20);
          });
        }}
        onDeleteProject={(projectId) => {
          setProjects((prev) => prev.filter((p) => p.id !== projectId));
          if (activeProjectId === projectId) {
            setActiveProjectId(null);
          }
        }}
        onClose={() => setProjectModalOpen(false)}
      />

      {/* Universal File & Document Generator Studio */}
      <FileStudioModal
        open={fileStudioOpen}
        language={language}
        paletteId={paletteId}
        strings={strings}
        recentFiles={generatedFilesHistory}
        onFileCreated={(file) => {
          registerGeneratedFile(file, false);
          engineRef.current?.playOpticalChime(680);
        }}
        onPreviewFile={(file) => setPreviewFile(file)}
        onClose={() => setFileStudioOpen(false)}
      />

      {/* Inline File Preview Modal (PDF, HTML, SVG, JSON, CSV, Code, Text) */}
      <FilePreviewModal
        file={previewFile}
        paletteId={paletteId}
        strings={strings}
        onClose={() => setPreviewFile(null)}
      />

      {/* Visual & Multimedia Rendering Studio */}
      <VisualStudioModal
        open={visualStudioOpen}
        strings={strings}
        language={language}
        paletteId={paletteId}
        visualHistory={visualHistory}
        activeVisual={activeVisual}
        onSelectVisual={(art) => setActiveVisual(art)}
        onVisualCreated={(art) => {
          registerVisualArtifact(art, false);
          engineRef.current?.playOpticalChime(620);
        }}
        onClose={() => setVisualStudioOpen(false)}
        onExplainWithVeer={(art) => {
          const prompt =
            language === 'gu'
              ? `આ વિઝ્યુઅલ "${art.title}" (${art.summary || art.subtitle || ''}) સરળ ગુજરાતીમાં સમજાવો.`
              : language === 'hi'
                ? `इस विजुअल "${art.title}" (${art.summary || art.subtitle || ''}) को सरल हिंदी में समझाओ।`
                : `Explain this visual "${art.title}" (${art.summary || art.subtitle || ''}) clearly.`;
          void handleSendMessage(prompt);
        }}
      />

      {/* Live Data Feeds, Interactive Location Map, Google APIs & Self-Dev Knowledge Hub */}
      <KnowledgeHubModal
        open={knowledgeHubOpen}
        initialTab={hubInitialTab}
        strings={strings}
        language={language}
        paletteId={paletteId}
        customEntries={knowledgeEntries}
        userLocation={userLocation}
        locationStatus={locationStatus}
        locationError={locationError}
        selfDevState={selfDevState}
        recentMessages={messages}
        onUpdateSelfDevPermissions={(nextPerm: SelfDevPermissions) =>
          setSelfDevState((prev) => ({ ...prev, permissions: nextPerm }))
        }
        onApplySelfDevUpgrades={applySelfDevUpgrades}
        onToggleSelfDevRule={(id) =>
          setSelfDevState((prev) => ({
            ...prev,
            rules: prev.rules.map((r) =>
              r.id === id ? { ...r, active: !r.active } : r,
            ),
          }))
        }
        onDeleteSelfDevRule={(id) =>
          setSelfDevState((prev) => ({
            ...prev,
            rules: prev.rules.filter((r) => r.id !== id),
          }))
        }
        onDeleteSelfDevSkill={(id) =>
          setSelfDevState((prev) => ({
            ...prev,
            skills: prev.skills.filter((s) => s.id !== id),
          }))
        }
        onResetSelfDev={() =>
          setSelfDevState((prev) => ({
            ...DEFAULT_SELF_DEV_STATE,
            permissions: prev.permissions,
          }))
        }
        onRequestLocation={requestUserLocation}
        onRevokeLocation={revokeUserLocation}
        onClose={() => setKnowledgeHubOpen(false)}
        onAddEntry={(entry) =>
          setKnowledgeEntries((prev) => [entry, ...prev].slice(0, 30))
        }
        onDeleteEntry={(id) =>
          setKnowledgeEntries((prev) => prev.filter((item) => item.id !== id))
        }
        onAskVeer={(question) => void handleSendMessage(question)}
      />

      {/* My Voice Recording & Cloning Studio */}
      <MyVoiceModal
        open={myVoiceOpen}
        strings={strings}
        language={language}
        paletteId={paletteId}
        activeCustomVoice={customVoice}
        onClose={() => {
          setMyVoiceOpen(false);
          if (!isLiveRef.current) {
            void startLiveVoice(voice, language, false, true);
          }
        }}
        onApplyCustomVoice={handleApplyCustomVoice}
        onUpdatePitch={handleUpdateCustomPitch}
        onResetVoice={handleResetCustomVoice}
      />

      {/* Interactive Drag-to-Align Eyes & Lips Calibration Modal */}
      <FaceAlignModal
        open={faceAlignOpen}
        strings={strings}
        paletteId={paletteId}
        customHoloImage={customHoloImage}
        isAnalyzingFace={isAnalyzingFace}
        onAutoDetect={() => {
          if (customHoloImage?.dataUrl) {
            void analyzeHoloFace(customHoloImage.dataUrl);
          }
        }}
        onSaveRig={(nextRig) => {
          setCustomHoloImage((prev) =>
            prev
              ? {
                  ...prev,
                  faceRig: nextRig,
                  talkingEnabled: true,
                  rigVersion: FACE_RIG_VERSION,
                }
              : prev,
          );
          engineRef.current?.playOpticalChime(640);
          setFaceDemoTrigger(Date.now());
        }}
        onClose={() => setFaceAlignOpen(false)}
      />

      {/* EVO Local Companion Cloud Relay Management Panel */}
      <CompanionPanelModal
        open={companionModalOpen}
        paletteId={paletteId}
        onClose={() => setCompanionModalOpen(false)}
      />

      {/* Offline Mode Connectivity Banner */}
      <OfflineIndicator language={language} />
    </div>
  );
}
