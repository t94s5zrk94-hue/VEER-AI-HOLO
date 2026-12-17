import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  EyeOff,
  ImagePlus,
  Laptop,
  Loader2,
  MapPin,
  MessageSquare,
  MoreHorizontal,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  AppLanguage,
  AssistantState,
  ChatMessage,
  CustomHoloImage,
  CustomVoiceProfile,
  GeneratedFileArtifact,
  HOLOGRAM_PALETTES,
  HologramForm,
  HologramPaletteId,
  LocationStatus,
  ProjectionMode,
  UserLocation,
  VisualArtifact,
  VoiceName,
} from '../types';
import { UIStrings } from '../i18n';
import { AudioTelemetry, HologramCanvas } from './HologramCanvas';
import { ControlDock } from './ControlDock';
import { PWAInstallButton } from './PWAInstallButton';
import { VisualRenderer } from './VisualRenderer';
import { GeneratedFileCard } from './GeneratedFileCard';
import { stripMarkdownForSpeech } from './MarkdownMessage';

interface HologramWorkspaceProps {
  strings: UIStrings;
  language: AppLanguage;
  form: HologramForm;
  paletteId: HologramPaletteId;
  projectionMode: ProjectionMode;
  assistantState: AssistantState;
  isLiveActive: boolean;
  audioSuspended: boolean;
  liveSubtitle: string;
  toolActivityLabel: string | null;
  messages: ChatMessage[];
  errorBanner: string | null;
  statusText: string;
  displayedSubtitle: string;
  voice: VoiceName;
  customVoice: CustomVoiceProfile | null;
  customHoloImage: CustomHoloImage | null;
  isAnalyzingFace: boolean;
  faceDemoTrigger: number;
  showPyramidGuide: boolean;
  controlsHidden: boolean;
  customizeOpen: boolean;
  userLocation: UserLocation | null;
  locationStatus: LocationStatus;
  floatingVisual: VisualArtifact | null;
  floatingFile: GeneratedFileArtifact | null;
  hasActiveVisual: boolean;
  hasGeneratedFiles: boolean;
  visualStudioOpen: boolean;
  fileStudioOpen: boolean;
  knowledgeHubOpen: boolean;
  myVoiceOpen: boolean;
  getAudioTelemetry: () => AudioTelemetry;
  onOpenChat: () => void;
  onOpenCompanion: () => void;
  onTriggerHoloPhotoUpload: () => void;
  onOpenLocation: () => void;
  onChangeLanguage: (lang: AppLanguage) => void;
  onDismissError: () => void;
  onDismissFloatingVisual: () => void;
  onExpandFloatingVisual: (art: VisualArtifact) => void;
  onDismissFloatingFile: () => void;
  onPreviewFile: (file: GeneratedFileArtifact) => void;
  onToggleControlsHidden: () => void;
  onToggleCustomize: () => void;
  onToggleVoice: () => void;
  onOpenMyVoice: () => void;
  onOpenKnowledgeHub: () => void;
  onOpenVisualStudio: () => void;
  onOpenFileStudio: () => void;
  onChangeForm: (form: HologramForm) => void;
  onChangePalette: (palette: HologramPaletteId) => void;
  onChangeProjection: (mode: ProjectionMode) => void;
  onChangeVoice: (voice: VoiceName) => void;
  onChangeHoloPhotoEffect: (effect: 'natural' | 'holo') => void;
  onToggleTalkingFace: () => void;
  onOpenFaceAlign: () => void;
  onTestFaceDemo: () => void;
  onRemoveHoloPhoto: () => void;
  onTogglePyramidGuide: () => void;
}

// Restrained ambient micro-particles (pure CSS transform/opacity, zero JS loop)
const AMBIENT_PARTICLES = [
  { left: '16%', top: '26%', size: 2.5, delay: '0s', duration: '7.5s' },
  { left: '24%', top: '62%', size: 2, delay: '1.8s', duration: '8.2s' },
  { left: '36%', top: '20%', size: 2, delay: '3.1s', duration: '6.8s' },
  { left: '64%', top: '22%', size: 2.5, delay: '0.9s', duration: '7.9s' },
  { left: '74%', top: '54%', size: 2, delay: '2.4s', duration: '8.6s' },
  { left: '84%', top: '30%', size: 2, delay: '4.0s', duration: '7.2s' },
  { left: '42%', top: '72%', size: 2, delay: '1.2s', duration: '8.8s' },
  { left: '58%', top: '70%', size: 2.5, delay: '2.9s', duration: '7.4s' },
] as const;

export const HologramWorkspace: React.FC<HologramWorkspaceProps> = ({
  strings,
  language,
  form,
  paletteId,
  projectionMode,
  assistantState,
  isLiveActive,
  audioSuspended,
  liveSubtitle,
  toolActivityLabel,
  messages,
  errorBanner,
  statusText,
  displayedSubtitle,
  voice,
  customVoice,
  customHoloImage,
  isAnalyzingFace,
  faceDemoTrigger,
  showPyramidGuide,
  controlsHidden,
  customizeOpen,
  userLocation,
  locationStatus,
  floatingVisual,
  floatingFile,
  hasActiveVisual,
  hasGeneratedFiles,
  visualStudioOpen,
  fileStudioOpen,
  knowledgeHubOpen,
  myVoiceOpen,
  getAudioTelemetry,
  onOpenChat,
  onOpenCompanion,
  onTriggerHoloPhotoUpload,
  onOpenLocation,
  onChangeLanguage,
  onDismissError,
  onDismissFloatingVisual,
  onExpandFloatingVisual,
  onDismissFloatingFile,
  onPreviewFile,
  onToggleControlsHidden,
  onToggleCustomize,
  onToggleVoice,
  onOpenMyVoice,
  onOpenKnowledgeHub,
  onOpenVisualStudio,
  onOpenFileStudio,
  onChangeForm,
  onChangePalette,
  onChangeProjection,
  onChangeVoice,
  onChangeHoloPhotoEffect,
  onToggleTalkingFace,
  onOpenFaceAlign,
  onTestFaceDemo,
  onRemoveHoloPhoto,
  onTogglePyramidGuide,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const [responseExpanded, setResponseExpanded] = useState(false);
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Close header overflow menu on outside click / Escape
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKey);
    };
  }, [menuOpen]);

  // Extract latest actual assistant message from real conversation state
  const latestAssistantMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'model' && messages[i].text.trim().length > 0) {
        return messages[i];
      }
    }
    return null;
  }, [messages]);

  const latestResponseClean = useMemo(() => {
    if (!latestAssistantMessage) return '';
    return stripMarkdownForSpeech(latestAssistantMessage.text);
  }, [latestAssistantMessage]);

  const isWorking =
    assistantState === 'connecting' ||
    assistantState === 'thinking' ||
    Boolean(toolActivityLabel);
  const isVoiceSessionLive =
    isLiveActive ||
    assistantState === 'listening' ||
    assistantState === 'speaking';

  const hasLiveTranscript = Boolean(
    liveSubtitle.trim() || toolActivityLabel || audioSuspended,
  );

  // Determine real content to display in the Response / Transcript panel
  const primaryPanelText = hasLiveTranscript
    ? displayedSubtitle
    : latestResponseClean || strings.welcomeSubtitle;

  const panelHeading = toolActivityLabel
    ? strings.checkingLiveFeed
    : liveSubtitle.trim()
      ? isLiveActive
        ? strings.listening
        : 'EVO Transcript'
      : latestAssistantMessage
        ? 'EVO Response'
        : 'EVO Assistant';

  const showStageAtmosphere = projectionMode === 'stage';

  return (
    <div className="relative w-full h-[100dvh] overflow-hidden bg-[#050914] text-[#EAF4FF] select-none">
      {/* Untouched Existing 3D WebGL Hologram Stage */}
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

      {/* Cinematic Atmospheric Framing & Holographic Stage Platform (Stage Mode Only, pointer-events-none) */}
      {showStageAtmosphere && (
        <div
          className="pointer-events-none fixed inset-0 z-[5] overflow-hidden"
          aria-hidden="true"
        >
          {/* Midnight Navy radial depth vignette & restrained top ambient canopy */}
          <div
            className="absolute inset-0"
            style={{
              background:
                'radial-gradient(circle at 50% 44%, rgba(56,217,255,0.065) 0%, rgba(22,139,255,0.04) 28%, rgba(5,9,20,0.48) 70%, rgba(5,9,20,0.88) 100%)',
            }}
          />

          {/* Soft vertical optical projection column behind/around the 3D center */}
          <div
            className="absolute left-1/2 top-[12%] bottom-[18%] w-[min(460px,78vw)] -translate-x-1/2"
            style={{
              background:
                'radial-gradient(ellipse at 50% 58%, rgba(56,217,255,0.09) 0%, rgba(22,139,255,0.035) 45%, transparent 74%)',
            }}
          />

          {/* Subtle Holographic Floor Platform & Concentric Perspective Rings */}
          <div
            className="evo-holo-ring absolute left-1/2 bottom-[14.5%] sm:bottom-[15.5%] w-[min(460px,80vw)] h-[min(460px,80vw)] rounded-full border border-[#38D9FF]/22"
            style={{
              boxShadow:
                '0 0 36px rgba(56,217,255,0.14), inset 0 0 32px rgba(22,139,255,0.10)',
            }}
          />
          <div
            className="absolute left-1/2 bottom-[16.5%] sm:bottom-[17.5%] w-[min(320px,56vw)] h-[min(320px,56vw)] rounded-full border border-[#168BFF]/26"
            style={{
              transform: 'translate(-50%, 0) perspective(640px) rotateX(74deg)',
              boxShadow: '0 0 24px rgba(22,139,255,0.14)',
            }}
          />
          <div
            className="absolute left-1/2 bottom-[18.2%] sm:bottom-[19.2%] w-[min(190px,36vw)] h-[min(190px,36vw)] rounded-full border border-[#38D9FF]/30"
            style={{
              transform: 'translate(-50%, 0) perspective(640px) rotateX(74deg)',
            }}
          />

          {/* Subtle floor cyan wash */}
          <div
            className="absolute left-1/2 bottom-[11%] -translate-x-1/2 w-[min(560px,90vw)] h-[120px] rounded-full"
            style={{
              background:
                'radial-gradient(ellipse at center, rgba(56,217,255,0.12) 0%, rgba(22,139,255,0.04) 48%, transparent 75%)',
            }}
          />

          {/* Restrained Floating Ambient Particles (8 lightweight CSS points) */}
          {AMBIENT_PARTICLES.map((p, idx) => (
            <span
              key={idx}
              className="evo-holo-particle absolute rounded-full bg-[#38D9FF]"
              style={{
                left: p.left,
                top: p.top,
                width: `${p.size}px`,
                height: `${p.size}px`,
                animationDelay: p.delay,
                animationDuration: p.duration,
                boxShadow: '0 0 8px rgba(56,217,255,0.45)',
              }}
            />
          ))}
        </div>
      )}

      {/* Top Navigation Bar (Auto-hides in Zen / Fullscreen Projection Mode) */}
      {!controlsHidden && (
        <header className="fixed top-0 left-0 right-0 z-30 px-3 sm:px-6 pt-3 pointer-events-none">
          <div className="mx-auto max-w-[1440px] flex items-center justify-between gap-3">
            {/* Left Section: Back to Chat + EVO Branding + Hologram Mode */}
            <div className="pointer-events-auto flex items-center gap-2.5 sm:gap-3.5 min-w-0">
              <button
                type="button"
                onClick={onOpenChat}
                title="Back to Chat"
                className="min-h-[38px] px-3 sm:px-3.5 rounded-xl bg-[#0A1324]/82 backdrop-blur-md border border-[#38D9FF]/22 hover:border-[#38D9FF]/50 hover:bg-[#101F38]/90 text-xs font-medium text-[#EAF4FF] transition-all duration-150 flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
              >
                <ArrowLeft className="w-3.5 h-3.5 text-[#38D9FF] shrink-0" />
                <span>Back to Chat</span>
              </button>

              <span
                className="hidden sm:block h-4 w-px bg-[#38D9FF]/20 shrink-0"
                aria-hidden="true"
              />

              <div className="flex items-center gap-2 min-w-0">
                <span
                  aria-hidden="true"
                  className="w-7 h-7 rounded-lg bg-[#0A1324]/90 border border-[#38D9FF]/30 flex items-center justify-center shrink-0 shadow-[0_0_14px_rgba(56,217,255,0.16)]"
                >
                  <svg
                    viewBox="0 0 24 24"
                    className="w-4 h-4 text-[#38D9FF]"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <circle cx="12" cy="12" r="8" strokeOpacity="0.45" />
                    <polygon points="12,5 18,12 12,19 6,12" />
                  </svg>
                </span>
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="font-display text-sm sm:text-base font-semibold tracking-tight text-[#EAF4FF] whitespace-nowrap shrink-0">
                    EVO
                  </span>
                  <span className="hidden sm:inline text-xs text-[#94A8C6] whitespace-nowrap shrink-0">
                    Hologram Mode
                  </span>
                </div>
              </div>
            </div>

            {/* Right Section: Balanced Glassmorphic Toolbar */}
            <div className="pointer-events-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
              {/* Real-Time System / Voice Status Readout (Clean unboxed metadata) */}
              <div className="hidden lg:flex items-center gap-2 px-3 min-h-[38px] rounded-xl bg-[#0A1324]/68 backdrop-blur-md border border-white/10 text-xs whitespace-nowrap shrink-0">
                {(isVoiceSessionLive || isWorking) && (
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      isWorking
                        ? 'bg-[#168BFF] animate-pulse'
                        : 'bg-[#38D9FF]'
                    }`}
                    aria-hidden="true"
                  />
                )}
                <span
                  className="font-medium"
                  style={{
                    color:
                      isVoiceSessionLive || isWorking
                        ? '#38D9FF'
                        : '#EAF4FF',
                  }}
                >
                  {isAnalyzingFace ? strings.calibratingFace : statusText}
                </span>
                <span className="text-[#4B6180]" aria-hidden="true">
                  ·
                </span>
                <span className="text-[#94A8C6]">
                  {projectionMode === 'pyramid'
                    ? strings.pyramidMode
                    : strings.stageMode}
                </span>
              </div>

              {/* Companion */}
              <button
                type="button"
                onClick={onOpenCompanion}
                className="hidden sm:flex min-h-[38px] px-2.5 sm:px-3 rounded-xl bg-[#0A1324]/78 backdrop-blur-md border border-[#38D9FF]/15 hover:border-[#38D9FF]/40 hover:bg-[#0F1D36]/85 text-xs font-medium text-[#EAF4FF]/90 hover:text-[#EAF4FF] transition-all duration-150 items-center gap-1.5 cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
                aria-label="Local Companion"
                title="EVO Local Companion Relay"
              >
                <Laptop className="w-3.5 h-3.5 shrink-0 text-[#38D9FF]" />
                <span className="hidden xl:inline">Companion</span>
              </button>

              {/* App / APK (Desktop / Tablet inline) */}
              <div className="hidden md:block shrink-0">
                <PWAInstallButton
                  language={language}
                  paletteId={paletteId}
                  compact
                />
              </div>

              {/* Screen Control: Custom Holo Photo (Desktop inline) */}
              <button
                type="button"
                onClick={onTriggerHoloPhotoUpload}
                className="hidden xl:flex min-h-[38px] px-3 rounded-xl bg-[#0A1324]/78 backdrop-blur-md border border-[#38D9FF]/15 hover:border-[#38D9FF]/40 hover:bg-[#0F1D36]/85 text-xs font-medium text-[#EAF4FF]/90 hover:text-[#EAF4FF] transition-all duration-150 items-center gap-1.5 cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
                aria-label={strings.changeHoloPhoto}
                title={strings.changeHoloPhoto}
              >
                <ImagePlus
                  className="w-3.5 h-3.5 shrink-0"
                  style={{
                    color:
                      form === 'photo' && customHoloImage
                        ? palette.accentCss
                        : '#94A8C6',
                  }}
                />
                <span>{strings.changeHoloPhoto}</span>
              </button>

              {/* Location */}
              <button
                type="button"
                onClick={onOpenLocation}
                title={
                  userLocation?.city ||
                  userLocation?.area ||
                  strings.locationMapTab
                }
                className="hidden sm:flex min-h-[38px] max-w-[148px] px-2.5 sm:px-3 rounded-xl bg-[#0A1324]/78 backdrop-blur-md border border-[#38D9FF]/15 hover:border-[#38D9FF]/40 hover:bg-[#0F1D36]/85 text-xs font-medium text-[#EAF4FF]/90 hover:text-[#EAF4FF] transition-all duration-150 items-center gap-1.5 cursor-pointer shrink-0 focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
                aria-label={strings.locationMapTab}
              >
                {locationStatus === 'requesting' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-[#38D9FF]" />
                ) : (
                  <MapPin
                    className="w-3.5 h-3.5 shrink-0"
                    style={{
                      color: userLocation ? '#38D9FF' : '#94A8C6',
                    }}
                  />
                )}
                <span className="truncate hidden md:inline">
                  {userLocation?.city ||
                    userLocation?.area ||
                    strings.locationLabel}
                </span>
              </button>

              {/* Language Selector (Preserves EN, Hindi, Gujarati) */}
              <div
                className="flex items-center gap-0.5 p-0.5 rounded-xl bg-[#0A1324]/82 backdrop-blur-md border border-[#38D9FF]/18 shrink-0"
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
                      onClick={() => onChangeLanguage(item.code)}
                      title={`Language: ${item.label}`}
                      className={`min-h-[32px] min-w-[34px] px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF] ${
                        active
                          ? 'bg-[#38D9FF] text-[#050914] font-semibold'
                          : 'text-[#B8CBE4] hover:text-[#EAF4FF]'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>

              {/* Screen Controls Overflow Menu (Clean grouping for secondary & small-screen controls) */}
              <div ref={menuRef} className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => setMenuOpen((prev) => !prev)}
                  aria-label="Screen Controls"
                  title="Screen Controls"
                  aria-expanded={menuOpen}
                  className={`min-h-[38px] min-w-[38px] px-2 rounded-xl backdrop-blur-md border transition-all duration-150 flex items-center justify-center cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF] ${
                    menuOpen
                      ? 'bg-[#38D9FF]/20 border-[#38D9FF]/50 text-[#38D9FF]'
                      : 'bg-[#0A1324]/78 border-[#38D9FF]/15 hover:border-[#38D9FF]/40 text-[#EAF4FF]/90 hover:text-[#EAF4FF]'
                  }`}
                >
                  <MoreHorizontal className="w-4 h-4" />
                </button>

                {menuOpen && (
                  <div className="absolute right-0 mt-2 w-56 rounded-2xl bg-[#0A1324]/94 backdrop-blur-md border border-[#38D9FF]/22 shadow-[0_20px_50px_rgba(2,6,18,0.8)] p-1.5 space-y-1 z-40">
                    {/* Mobile-visible Status Summary */}
                    <div className="lg:hidden px-3 py-2 border-b border-white/10 text-[11px] text-[#94A8C6] flex items-center justify-between gap-2">
                      <span className="text-[#38D9FF] font-medium">
                        {isAnalyzingFace ? strings.calibratingFace : statusText}
                      </span>
                      <span>
                        {projectionMode === 'pyramid'
                          ? strings.pyramidMode
                          : strings.stageMode}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onTriggerHoloPhotoUpload();
                      }}
                      className="w-full min-h-[40px] px-3 rounded-xl text-xs font-medium text-[#EAF4FF] hover:bg-[#38D9FF]/12 transition-colors flex items-center gap-2.5 whitespace-nowrap cursor-pointer"
                    >
                      <ImagePlus className="w-3.5 h-3.5 text-[#38D9FF] shrink-0" />
                      <span className="truncate">{strings.changeHoloPhoto}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onToggleCustomize();
                      }}
                      className="w-full min-h-[40px] px-3 rounded-xl text-xs font-medium text-[#EAF4FF] hover:bg-[#38D9FF]/12 transition-colors flex items-center gap-2.5 whitespace-nowrap cursor-pointer"
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5 text-[#38D9FF] shrink-0" />
                      <span>{strings.customize}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onToggleControlsHidden();
                      }}
                      className="w-full min-h-[40px] px-3 rounded-xl text-xs font-medium text-[#EAF4FF] hover:bg-[#38D9FF]/12 transition-colors flex items-center gap-2.5 whitespace-nowrap cursor-pointer"
                    >
                      <EyeOff className="w-3.5 h-3.5 text-[#94A8C6] shrink-0" />
                      <span>{strings.hideControls}</span>
                    </button>

                    {/* Compact-screen access to Companion, App/APK, Location */}
                    <div className="sm:hidden pt-1 mt-1 border-t border-white/10 space-y-1">
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          onOpenCompanion();
                        }}
                        className="w-full min-h-[40px] px-3 rounded-xl text-xs font-medium text-[#EAF4FF] hover:bg-[#38D9FF]/12 transition-colors flex items-center gap-2.5 whitespace-nowrap cursor-pointer"
                      >
                        <Laptop className="w-3.5 h-3.5 text-[#38D9FF] shrink-0" />
                        <span>Companion</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          onOpenLocation();
                        }}
                        className="w-full min-h-[40px] px-3 rounded-xl text-xs font-medium text-[#EAF4FF] hover:bg-[#38D9FF]/12 transition-colors flex items-center gap-2.5 whitespace-nowrap cursor-pointer"
                      >
                        <MapPin className="w-3.5 h-3.5 text-[#38D9FF] shrink-0" />
                        <span className="truncate">
                          {userLocation?.city ||
                            userLocation?.area ||
                            strings.locationLabel}
                        </span>
                      </button>
                    </div>

                    <div className="md:hidden pt-1 border-t border-white/10">
                      <PWAInstallButton
                        language={language}
                        paletteId={paletteId}
                        fullWidthMenu
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>
      )}

      {/* Real Error Notice */}
      {errorBanner && !controlsHidden && (
        <div className="fixed top-[66px] left-1/2 -translate-x-1/2 z-30 w-[min(540px,92vw)] px-4 py-2.5 rounded-xl bg-[#22101A]/92 backdrop-blur-md border border-rose-400/35 text-xs sm:text-sm text-rose-100 flex items-center justify-between gap-3 shadow-xl">
          <span className="leading-snug">{errorBanner}</span>
          <button
            type="button"
            onClick={onDismissError}
            className="px-2 py-1 text-xs font-medium text-rose-200 hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            {strings.close}
          </button>
        </div>
      )}

      {/* Floating Visual Preview Card (Stage Mode Only, Top-Right Above Response Panel) */}
      {!controlsHidden &&
        projectionMode === 'stage' &&
        floatingVisual &&
        !visualStudioOpen &&
        !knowledgeHubOpen &&
        !myVoiceOpen && (
          <div className="fixed top-[68px] left-1/2 -translate-x-1/2 sm:left-auto sm:translate-x-0 sm:right-6 z-25 w-[min(400px,92vw)] max-h-[42dvh] overflow-y-auto holo-scroll rounded-2xl bg-[#0A1324]/90 backdrop-blur-md border border-[#38D9FF]/22 shadow-[0_20px_50px_rgba(2,6,18,0.8)]">
            <div className="px-3.5 py-2 border-b border-white/10 flex items-center justify-between gap-2 bg-[#060C1A]/80">
              <span className="text-xs font-medium text-[#EAF4FF] truncate">
                {strings.visualStudioTitle}
              </span>
              <button
                type="button"
                onClick={onDismissFloatingVisual}
                className="min-h-[30px] min-w-[30px] rounded-lg text-[#94A8C6] hover:text-white hover:bg-white/10 flex items-center justify-center cursor-pointer"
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
                onExpand={onExpandFloatingVisual}
              />
            </div>
          </div>
        )}

      {/* Floating Generated File Card (Stage Mode Only, Top-Left) */}
      {!controlsHidden &&
        projectionMode === 'stage' &&
        floatingFile &&
        !fileStudioOpen &&
        !visualStudioOpen &&
        !knowledgeHubOpen &&
        !myVoiceOpen && (
          <div className="fixed top-[68px] left-1/2 -translate-x-1/2 sm:left-6 sm:translate-x-0 z-25 w-[min(380px,92vw)] rounded-2xl bg-[#0A1324]/90 backdrop-blur-md border border-[#38D9FF]/22 shadow-[0_20px_50px_rgba(2,6,18,0.8)] overflow-hidden">
            <div className="px-3.5 py-2 border-b border-white/10 flex items-center justify-between gap-2 bg-[#060C1A]/80">
              <span className="text-xs font-medium text-[#38D9FF] truncate">
                {strings.fileReadyLabel}
              </span>
              <button
                type="button"
                onClick={onDismissFloatingFile}
                className="min-h-[30px] min-w-[30px] rounded-lg text-[#94A8C6] hover:text-white hover:bg-white/10 flex items-center justify-center cursor-pointer"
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
                onPreview={onPreviewFile}
              />
            </div>
          </div>
        )}

      {/* AI Response & Voice Transcript Panel — Desktop Side Glass Panel (Never Overlaps Hologram Center) */}
      {!controlsHidden && projectionMode === 'stage' && !customizeOpen && (
        <>
          {/* Desktop Panel (lg and wider): Positioned neatly to the right of the central hologram */}
          <aside
            aria-label="EVO Response and Transcript"
            className="hidden lg:flex fixed right-6 bottom-[126px] z-20 w-[340px] xl:w-[376px] max-w-[33vw] flex-col rounded-2xl bg-[#0A1324]/78 backdrop-blur-md border border-[#38D9FF]/20 shadow-[0_20px_48px_rgba(2,6,18,0.68)] overflow-hidden transition-all duration-200"
          >
            <div className="px-4 py-2.5 border-b border-[#38D9FF]/12 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                {(isWorking || isVoiceSessionLive) && (
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      isWorking
                        ? 'bg-[#168BFF] animate-pulse'
                        : 'bg-[#38D9FF]'
                    }`}
                    aria-hidden="true"
                  />
                )}
                <span className="text-xs font-semibold text-[#EAF4FF] truncate">
                  {panelHeading}
                </span>
                <span className="text-[#4B6180]" aria-hidden="true">
                  ·
                </span>
                <span className="text-[11px] text-[#38D9FF] truncate">
                  {statusText}
                </span>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {latestAssistantMessage && (
                  <button
                    type="button"
                    onClick={onOpenChat}
                    title="Open full response in Chat"
                    aria-label="Open full response in Chat"
                    className="min-h-[28px] min-w-[28px] rounded-lg text-[#94A8C6] hover:text-[#38D9FF] hover:bg-white/8 flex items-center justify-center transition-colors cursor-pointer"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setResponseExpanded((prev) => !prev)}
                  title={responseExpanded ? 'Collapse response' : 'Expand response'}
                  aria-label={
                    responseExpanded ? 'Collapse response' : 'Expand response'
                  }
                  aria-expanded={responseExpanded}
                  className="min-h-[28px] min-w-[28px] rounded-lg text-[#94A8C6] hover:text-[#EAF4FF] hover:bg-white/8 flex items-center justify-center transition-colors cursor-pointer"
                >
                  {responseExpanded ? (
                    <ChevronDown className="w-4 h-4" />
                  ) : (
                    <ChevronUp className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            <div
              className={`px-4 py-3 text-[13.5px] leading-relaxed text-[#E3EFFC] break-words ${
                responseExpanded
                  ? 'max-h-[42dvh] overflow-y-auto holo-scroll'
                  : 'max-h-[120px] overflow-hidden'
              }`}
            >
              {isWorking && (
                <div className="mb-2 flex items-center gap-2 text-xs text-[#38D9FF]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span className="truncate">
                    {toolActivityLabel
                      ? `${strings.checkingLiveFeed} (${toolActivityLabel})`
                      : statusText}
                  </span>
                </div>
              )}

              <p
                className={
                  responseExpanded
                    ? 'whitespace-pre-wrap'
                    : 'line-clamp-4 whitespace-pre-wrap'
                }
              >
                {primaryPanelText}
              </p>

              {/* Show latest assistant response below live transcript if both exist & expanded */}
              {hasLiveTranscript &&
                latestResponseClean &&
                latestResponseClean !== primaryPanelText &&
                responseExpanded && (
                  <div className="mt-3 pt-2.5 border-t border-white/10">
                    <p className="text-[11px] font-medium text-[#94A8C6] mb-1">
                      Latest Response
                    </p>
                    <p className="text-xs text-[#C6D8F0] leading-relaxed whitespace-pre-wrap">
                      {latestResponseClean}
                    </p>
                  </div>
                )}
            </div>
          </aside>

          {/* Responsive Compact Collapsible Drawer (< lg): Never blocks hologram face */}
          <div className="lg:hidden fixed bottom-[114px] left-1/2 -translate-x-1/2 z-20 w-[min(560px,92vw)]">
            <div className="rounded-2xl bg-[#0A1324]/82 backdrop-blur-md border border-[#38D9FF]/20 shadow-[0_14px_36px_rgba(2,6,18,0.68)] overflow-hidden">
              <button
                type="button"
                onClick={() => setMobilePanelOpen((prev) => !prev)}
                aria-expanded={mobilePanelOpen}
                className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2.5 text-left cursor-pointer"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-[11px] text-[#94A8C6] mb-0.5">
                    <span className="font-semibold text-[#38D9FF]">
                      {panelHeading}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{statusText}</span>
                  </div>
                  <p
                    className={`text-xs sm:text-[13px] text-[#EAF4FF] leading-snug ${
                      mobilePanelOpen ? 'hidden' : 'line-clamp-1'
                    }`}
                  >
                    {primaryPanelText}
                  </p>
                </div>
                <span className="text-[#94A8C6] shrink-0">
                  {mobilePanelOpen ? (
                    <ChevronDown className="w-4 h-4" />
                  ) : (
                    <ChevronUp className="w-4 h-4" />
                  )}
                </span>
              </button>

              {mobilePanelOpen && (
                <div className="px-3.5 pb-3 pt-1 border-t border-white/10 max-h-[30dvh] overflow-y-auto holo-scroll space-y-2">
                  <p className="text-xs sm:text-[13px] text-[#E3EFFC] leading-relaxed whitespace-pre-wrap break-words">
                    {primaryPanelText}
                  </p>
                  {latestAssistantMessage && (
                    <button
                      type="button"
                      onClick={onOpenChat}
                      className="text-xs font-medium text-[#38D9FF] hover:underline inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Open in Chat</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* Redesigned Floating Bottom Control Dock */}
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
        getAudioTelemetry={getAudioTelemetry}
        onToggleControlsHidden={onToggleControlsHidden}
        onToggleCustomize={onToggleCustomize}
        onToggleVoice={onToggleVoice}
        onOpenChat={onOpenChat}
        onOpenMyVoice={onOpenMyVoice}
        onOpenKnowledgeHub={onOpenKnowledgeHub}
        onOpenVisualStudio={onOpenVisualStudio}
        onOpenFileStudio={onOpenFileStudio}
        hasActiveVisual={hasActiveVisual}
        hasGeneratedFiles={hasGeneratedFiles}
        onChangeForm={onChangeForm}
        onChangePalette={onChangePalette}
        onChangeProjection={onChangeProjection}
        onChangeVoice={onChangeVoice}
        onTriggerHoloPhotoUpload={onTriggerHoloPhotoUpload}
        onChangeHoloPhotoEffect={onChangeHoloPhotoEffect}
        onToggleTalkingFace={onToggleTalkingFace}
        onOpenFaceAlign={onOpenFaceAlign}
        onTestFaceDemo={onTestFaceDemo}
        onRemoveHoloPhoto={onRemoveHoloPhoto}
        onTogglePyramidGuide={onTogglePyramidGuide}
      />
    </div>
  );
};
