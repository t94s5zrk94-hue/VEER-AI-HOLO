import React, { useEffect, useState } from 'react';
import {
  Box,
  ChevronDown,
  ChevronUp,
  Crosshair,
  FolderDown,
  Globe,
  Grid2x2,
  ImagePlus,
  Layers,
  Loader2,
  MessageSquare,
  Mic,
  MicOff,
  Play,
  SlidersHorizontal,
  Trash2,
  UserCheck,
} from 'lucide-react';
import {
  AppLanguage,
  AssistantState,
  CustomHoloImage,
  CustomVoiceProfile,
  HOLOGRAM_PALETTES,
  HologramForm,
  HologramPaletteId,
  ProjectionMode,
  VOICE_OPTIONS,
  VoiceName,
} from '../types';
import { UIStrings } from '../i18n';
import type { AudioTelemetry } from './HologramCanvas';

interface ControlDockProps {
  strings: UIStrings;
  language: AppLanguage;
  assistantState: AssistantState;
  isLiveActive: boolean;
  form: HologramForm;
  paletteId: HologramPaletteId;
  projectionMode: ProjectionMode;
  voice: VoiceName;
  customVoice: CustomVoiceProfile | null;
  customHoloImage: CustomHoloImage | null;
  isAnalyzingFace: boolean;
  showPyramidGuide: boolean;
  controlsHidden: boolean;
  customizeOpen: boolean;
  getAudioTelemetry?: () => AudioTelemetry;
  onToggleControlsHidden: () => void;
  onToggleCustomize: () => void;
  onToggleVoice: () => void;
  onOpenChat: () => void;
  onOpenMyVoice: () => void;
  onOpenKnowledgeHub: () => void;
  onOpenVisualStudio: () => void;
  onOpenFileStudio: () => void;
  hasActiveVisual?: boolean;
  hasGeneratedFiles?: boolean;
  onChangeForm: (form: HologramForm) => void;
  onChangePalette: (palette: HologramPaletteId) => void;
  onChangeProjection: (mode: ProjectionMode) => void;
  onChangeVoice: (voice: VoiceName) => void;
  onTriggerHoloPhotoUpload: () => void;
  onChangeHoloPhotoEffect: (effect: 'natural' | 'holo') => void;
  onToggleTalkingFace: () => void;
  onOpenFaceAlign: () => void;
  onTestFaceDemo: () => void;
  onRemoveHoloPhoto: () => void;
  onTogglePyramidGuide: () => void;
}

const DEFAULT_BARS = [0.22, 0.35, 0.48, 0.35, 0.22];

export const ControlDock: React.FC<ControlDockProps> = ({
  strings,
  language,
  assistantState,
  isLiveActive,
  form,
  paletteId,
  projectionMode,
  voice,
  customVoice,
  customHoloImage,
  isAnalyzingFace,
  showPyramidGuide,
  controlsHidden,
  customizeOpen,
  getAudioTelemetry,
  onToggleControlsHidden,
  onToggleCustomize,
  onToggleVoice,
  onOpenChat,
  onOpenMyVoice,
  onOpenKnowledgeHub,
  onOpenVisualStudio,
  onOpenFileStudio,
  hasActiveVisual = false,
  hasGeneratedFiles = false,
  onChangeForm,
  onChangePalette,
  onChangeProjection,
  onChangeVoice,
  onTriggerHoloPhotoUpload,
  onChangeHoloPhotoEffect,
  onToggleTalkingFace,
  onOpenFaceAlign,
  onTestFaceDemo,
  onRemoveHoloPhoto,
  onTogglePyramidGuide,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const isConnecting = assistantState === 'connecting';
  const isListening = isLiveActive && assistantState === 'listening';
  const isThinking = assistantState === 'thinking';
  const isSpeaking = assistantState === 'speaking';

  // Sample real audio telemetry ONLY while speaking (zero idle loop overhead)
  const [waveBars, setWaveBars] = useState<number[]>(DEFAULT_BARS);

  useEffect(() => {
    if (!isSpeaking || !getAudioTelemetry) {
      setWaveBars(DEFAULT_BARS);
      return;
    }

    let rafId = 0;
    let lastSample = 0;

    const sample = (now: number) => {
      if (now - lastSample >= 55) {
        lastSample = now;
        const telemetry = getAudioTelemetry();
        if (telemetry && telemetry.bands && telemetry.bands.length >= 5) {
          const b = telemetry.bands;
          const next = [
            Math.max(0.18, Math.min(1, b[1] ?? telemetry.level)),
            Math.max(0.22, Math.min(1, b[2] ?? telemetry.level)),
            Math.max(0.26, Math.min(1, b[4] ?? telemetry.level)),
            Math.max(0.22, Math.min(1, b[6] ?? telemetry.level)),
            Math.max(0.18, Math.min(1, b[7] ?? telemetry.level)),
          ];
          setWaveBars(next);
        }
      }
      rafId = requestAnimationFrame(sample);
    };

    rafId = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(rafId);
  }, [isSpeaking, getAudioTelemetry]);

  if (controlsHidden) {
    return (
      <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30">
        <button
          type="button"
          onClick={onToggleControlsHidden}
          title={strings.showControls}
          className="min-h-[42px] px-4 py-2 rounded-xl bg-[#0A1324]/82 backdrop-blur-md border border-[#38D9FF]/22 text-xs font-medium text-[#EAF4FF] hover:border-[#38D9FF]/45 hover:bg-[#0F1D36]/90 shadow-[0_12px_32px_rgba(2,6,18,0.65)] transition-all duration-150 flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
        >
          <ChevronUp className="w-4 h-4 text-[#38D9FF]" />
          <span>{strings.showControls}</span>
        </button>
      </div>
    );
  }

  const micLabel = isConnecting
    ? strings.connecting
    : isThinking
      ? strings.thinking
      : isSpeaking
        ? strings.speaking
        : isListening
          ? strings.listening
          : isLiveActive
            ? strings.listening
            : strings.startVoice;

  const micStateHint = isConnecting
    ? strings.connecting
    : isThinking
      ? strings.thinking
      : isSpeaking
        ? strings.speaking
        : isLiveActive
          ? strings.muteMic
          : strings.startVoice;

  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 w-[min(760px,95vw)] flex flex-col items-center">
      {/* Subtle Zen / Hide Controls Tab */}
      <button
        type="button"
        onClick={onToggleControlsHidden}
        className="mb-1.5 px-3 py-1 min-h-[28px] rounded-full bg-[#0A1324]/72 backdrop-blur-md border border-[#38D9FF]/15 text-[11px] font-medium text-[#94A8C6] hover:text-[#EAF4FF] hover:border-[#38D9FF]/35 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
        title={`${strings.hideControls} (H)`}
      >
        <ChevronDown className="w-3.5 h-3.5" />
        <span>{strings.hideControls}</span>
      </button>

      {/* Main Glassmorphism Dock Surface */}
      <div className="w-full rounded-2xl bg-[#0A1324]/82 backdrop-blur-md border border-[#38D9FF]/20 shadow-[0_24px_60px_rgba(2,6,18,0.78),0_0_0_1px_rgba(56,217,255,0.06)_inset] overflow-hidden">
        {/* Expandable Inline Customization Panel */}
        {customizeOpen && (
          <div className="px-4 py-3.5 border-b border-[#38D9FF]/14 space-y-3.5 bg-[#060C1A]/90 max-h-[52dvh] overflow-y-auto holo-scroll">
            {/* Row 1: Hologram Form + Light Color */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <p className="text-xs font-medium text-[#94A8C6] mb-2">
                  {strings.hologramForm}
                </p>
                <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[#0A1324] border border-white/8">
                  {(
                    [
                      { id: 'aura', label: strings.formAura },
                      { id: 'prism', label: strings.formPrism },
                      { id: 'lotus', label: strings.formLotus },
                      { id: 'photo', label: strings.formPhoto },
                    ] as const
                  ).map((item) => {
                    const active = form === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          if (item.id === 'photo' && !customHoloImage) {
                            onTriggerHoloPhotoUpload();
                          } else {
                            onChangeForm(item.id);
                          }
                        }}
                        className={`min-h-[38px] px-2 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          active
                            ? 'bg-[#38D9FF] text-[#050914] font-semibold'
                            : 'text-[#C6D8F0] hover:text-[#EAF4FF] hover:bg-white/6'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="text-xs font-medium text-[#94A8C6] mb-2">
                  {strings.lightColor}
                </p>
                <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-[#0A1324] border border-white/8">
                  {(Object.keys(HOLOGRAM_PALETTES) as HologramPaletteId[]).map(
                    (pid) => {
                      const p = HOLOGRAM_PALETTES[pid];
                      const active = paletteId === pid;
                      return (
                        <button
                          key={pid}
                          type="button"
                          onClick={() => onChangePalette(pid)}
                          className={`min-h-[38px] px-2 py-1.5 rounded-lg text-xs font-medium transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                            active
                              ? 'bg-[#EAF4FF] text-[#050914] font-semibold'
                              : 'text-[#C6D8F0] hover:text-[#EAF4FF] hover:bg-white/6'
                          }`}
                        >
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: p.accentCss }}
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            {language === 'gu'
                              ? p.labelGu.split(' ')[0]
                              : p.labelEn.split(' ')[0]}
                          </span>
                        </button>
                      );
                    },
                  )}
                </div>
              </div>
            </div>

            {/* Row 1B: Custom Hologram Picture Uploader & Effect Mode */}
            <div className="p-2.5 rounded-xl bg-[#0A1324]/90 border border-[#38D9FF]/12 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                {customHoloImage ? (
                  <img
                    src={customHoloImage.dataUrl}
                    alt="Custom hologram"
                    className="w-10 h-10 rounded-full object-cover border border-[#38D9FF]/35 shrink-0"
                  />
                ) : (
                  <div className="w-10 h-10 rounded-full bg-[#101D34] border border-[#38D9FF]/20 flex items-center justify-center text-[#94A8C6] shrink-0">
                    <ImagePlus className="w-4 h-4" />
                  </div>
                )}
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#EAF4FF] truncate">
                    {strings.changeHoloPhoto}
                  </p>
                  {customHoloImage ? (
                    <p className="text-[11px] text-[#B8CBE4] truncate max-w-[260px] sm:max-w-[320px] flex items-center gap-1.5">
                      {isAnalyzingFace ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin shrink-0 text-[#38D9FF]" />
                          <span>{strings.calibratingFace}</span>
                        </>
                      ) : customHoloImage.faceRig?.hasFace === false ? (
                        <span className="text-[#94A8C6]">{strings.noFaceDetected}</span>
                      ) : (
                        <span
                          style={{
                            color:
                              customHoloImage.talkingEnabled !== false
                                ? palette.accentCss
                                : '#94A8C6',
                          }}
                        >
                          {customHoloImage.talkingEnabled !== false
                            ? strings.faceRigReady
                            : strings.talkingFaceOff}
                        </span>
                      )}
                    </p>
                  ) : (
                    <p className="text-[11px] text-[#94A8C6] truncate max-w-[260px] sm:max-w-[320px]">
                      {strings.holoPhotoHint}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {customHoloImage && (
                  <button
                    type="button"
                    onClick={onToggleTalkingFace}
                    className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                      customHoloImage.talkingEnabled !== false
                        ? 'bg-[#EAF4FF] text-[#050914] border-[#EAF4FF]'
                        : 'bg-[#060C1A] text-[#C6D8F0] border-white/15 hover:text-white'
                    }`}
                  >
                    {customHoloImage.talkingEnabled !== false
                      ? strings.talkingFaceOn
                      : strings.talkingFaceOff}
                  </button>
                )}

                {customHoloImage && (
                  <button
                    type="button"
                    onClick={onTestFaceDemo}
                    className="min-h-[34px] px-2.5 rounded-lg text-[11px] font-medium bg-[#101D34] text-[#EAF4FF] border border-white/15 hover:border-[#38D9FF]/40 flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Play className="w-3 h-3 fill-current" />
                    <span>{strings.testTalkFaceBtn}</span>
                  </button>
                )}

                {customHoloImage && (
                  <button
                    type="button"
                    onClick={onOpenFaceAlign}
                    className="min-h-[34px] px-2.5 rounded-lg text-[11px] font-medium bg-[#101D34] text-[#EAF4FF] border border-white/15 hover:border-[#38D9FF]/40 flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Crosshair className="w-3.5 h-3.5" />
                    <span>{strings.alignFaceBtn}</span>
                  </button>
                )}

                {customHoloImage && (
                  <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-[#060C1A] border border-white/10">
                    <button
                      type="button"
                      onClick={() => onChangeHoloPhotoEffect('natural')}
                      className={`min-h-[32px] px-2 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                        customHoloImage.effect === 'natural'
                          ? 'bg-[#EAF4FF] text-[#050914]'
                          : 'text-[#C6D8F0] hover:text-white'
                      }`}
                    >
                      {strings.holoEffectNatural}
                    </button>
                    <button
                      type="button"
                      onClick={() => onChangeHoloPhotoEffect('holo')}
                      className={`min-h-[32px] px-2 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                        customHoloImage.effect === 'holo'
                          ? 'bg-[#EAF4FF] text-[#050914]'
                          : 'text-[#C6D8F0] hover:text-white'
                      }`}
                    >
                      {strings.holoEffectSciFi}
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={onTriggerHoloPhotoUpload}
                  style={{ backgroundColor: palette.accentCss, color: '#050914' }}
                  className="min-h-[34px] px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer hover:brightness-110 transition-all"
                >
                  <ImagePlus className="w-3.5 h-3.5" />
                  <span>
                    {customHoloImage
                      ? strings.changeHoloPhoto
                      : strings.uploadHoloPhoto}
                  </span>
                </button>

                {customHoloImage && (
                  <button
                    type="button"
                    onClick={onRemoveHoloPhoto}
                    className="min-h-[34px] min-w-[34px] rounded-lg bg-white/6 hover:bg-rose-500/20 text-[#C6D8F0] hover:text-rose-200 flex items-center justify-center cursor-pointer"
                    aria-label={strings.removeHoloPhoto}
                    title={strings.removeHoloPhoto}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Row 2: Voice Selector + Record My Voice */}
            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <p className="text-xs font-medium text-[#94A8C6]">
                  {strings.voiceLabel}
                </p>
                <button
                  type="button"
                  onClick={onOpenMyVoice}
                  className={`min-h-[32px] px-2.5 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer border transition-colors ${
                    customVoice
                      ? 'bg-[#38D9FF] text-[#050914] border-[#38D9FF] font-semibold'
                      : 'bg-[#101D34] text-[#EAF4FF] border-white/15 hover:border-[#38D9FF]/40'
                  }`}
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>{strings.myVoice}</span>
                </button>
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 holo-scroll">
                {customVoice && (
                  <button
                    type="button"
                    onClick={onOpenMyVoice}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer border bg-[#38D9FF] text-[#050914] border-[#38D9FF]"
                  >
                    {customVoice.label}
                  </button>
                )}
                {VOICE_OPTIONS.map((v) => {
                  const active = !customVoice && voice === v.id;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => onChangeVoice(v.id)}
                      className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer border ${
                        active
                          ? 'bg-[#EAF4FF] text-[#050914] border-[#EAF4FF] font-semibold'
                          : 'bg-[#0A1324] text-[#C6D8F0] border-white/10 hover:border-[#38D9FF]/35 hover:text-[#EAF4FF]'
                      }`}
                    >
                      {v.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Pyramid Mode Guide Toggle */}
            {projectionMode === 'pyramid' && (
              <div className="flex items-center justify-between gap-3 pt-2 border-t border-white/10">
                <p className="text-xs text-[#C6D8F0] leading-relaxed">
                  {strings.pyramidHint}
                </p>
                <button
                  type="button"
                  onClick={onTogglePyramidGuide}
                  className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer border transition-colors ${
                    showPyramidGuide
                      ? 'bg-[#38D9FF] text-[#050914] border-[#38D9FF] font-semibold'
                      : 'bg-[#0A1324] text-[#C6D8F0] border-white/12 hover:text-white'
                  }`}
                >
                  <Crosshair className="w-3.5 h-3.5" />
                  <span>{strings.pyramidGuide}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Primary Floating Action Bar (Balanced 3-Group Layout, >= 44px Hitboxes) */}
        <div className="px-2.5 py-2 sm:px-3.5 sm:py-2.5 flex items-center justify-between gap-2 sm:gap-3">
          {/* Left Control: 3D View / Pyramid Projection Switch */}
          <button
            type="button"
            onClick={() =>
              onChangeProjection(
                projectionMode === 'stage' ? 'pyramid' : 'stage',
              )
            }
            title={
              projectionMode === 'pyramid'
                ? strings.pyramidMode
                : strings.stageMode
            }
            className={`min-h-[44px] px-3 sm:px-3.5 rounded-xl border text-xs sm:text-[13px] font-medium transition-all duration-150 flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF] ${
              projectionMode === 'pyramid'
                ? 'bg-[#38D9FF]/16 text-[#38D9FF] border-[#38D9FF]/45 shadow-[0_0_18px_rgba(56,217,255,0.16)]'
                : 'bg-[#0F1B31]/80 text-[#DCE9FA] border-white/10 hover:border-[#38D9FF]/35 hover:text-white hover:bg-[#132340]'
            }`}
          >
            {projectionMode === 'pyramid' ? (
              <Grid2x2 className="w-4 h-4 shrink-0 text-[#38D9FF]" />
            ) : (
              <Box className="w-4 h-4 shrink-0 text-[#38D9FF]" />
            )}
            <span className="hidden xs:inline sm:inline">
              {projectionMode === 'pyramid'
                ? strings.pyramidMode
                : strings.stageMode}
            </span>
          </button>

          {/* Center Focal Control: Prominent Real-State Voice / Microphone Button */}
          <div className="relative flex-1 max-w-[236px] flex items-center justify-center">
            {isListening && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-xl border border-[#38D9FF]/55 evo-voice-pulse-ring"
              />
            )}
            <button
              type="button"
              onClick={onToggleVoice}
              disabled={isConnecting}
              title={micStateHint}
              aria-label={micStateHint}
              aria-pressed={isLiveActive}
              className={`relative w-full min-h-[46px] px-4 sm:px-5 rounded-xl text-xs sm:text-sm font-semibold transition-all duration-150 active:scale-[0.98] flex items-center justify-center gap-2.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#EAF4FF] disabled:opacity-75 ${
                isLiveActive
                  ? isSpeaking
                    ? 'bg-gradient-to-r from-[#38D9FF] to-[#168BFF] text-[#050914] shadow-[0_0_26px_rgba(56,217,255,0.34)] hover:brightness-105'
                    : isThinking
                      ? 'bg-[#122645] text-[#EAF4FF] border border-[#38D9FF]/45 shadow-[0_0_20px_rgba(22,139,255,0.22)]'
                      : 'bg-[#38D9FF] text-[#050914] shadow-[0_0_24px_rgba(56,217,255,0.32)] hover:brightness-105'
                  : 'bg-[#101F38] text-[#EAF4FF] border border-[#38D9FF]/30 hover:border-[#38D9FF]/60 hover:bg-[#15294A] shadow-[0_0_16px_rgba(22,139,255,0.14)]'
              }`}
            >
              {isConnecting || isThinking ? (
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              ) : isSpeaking ? (
                <span
                  className="flex items-end gap-[2.5px] h-4 shrink-0"
                  aria-hidden="true"
                >
                  {waveBars.map((level, idx) => (
                    <span
                      key={idx}
                      className="w-[2.5px] rounded-full bg-[#050914] transition-transform duration-75 origin-bottom"
                      style={{
                        height: '14px',
                        transform: `scaleY(${Math.max(0.2, Math.min(1, level))})`,
                      }}
                    />
                  ))}
                </span>
              ) : isLiveActive ? (
                <Mic className="w-4 h-4 shrink-0" />
              ) : (
                <MicOff className="w-4 h-4 shrink-0 text-[#38D9FF]" />
              )}
              <span>{micLabel}</span>
            </button>
          </div>

          {/* Right Utility Controls: Visuals, Files, Knowledge Hub, Chat, Customize */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onOpenVisualStudio}
              className={`min-h-[44px] min-w-[44px] px-2.5 sm:px-3 rounded-xl border transition-all duration-150 flex items-center justify-center gap-1.5 text-xs sm:text-[13px] font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF] ${
                hasActiveVisual
                  ? 'bg-[#38D9FF]/12 border-[#38D9FF]/35 text-[#EAF4FF]'
                  : 'bg-[#0F1B31]/80 border-white/10 text-[#DCE9FA] hover:border-[#38D9FF]/35 hover:text-white hover:bg-[#132340]'
              }`}
              aria-label={strings.visualStudio}
              title={strings.visualStudioTitle}
            >
              <Layers
                className={`w-4 h-4 shrink-0 ${
                  hasActiveVisual ? 'text-[#38D9FF]' : 'text-[#94A8C6]'
                }`}
              />
              <span className="hidden md:inline">{strings.visualStudio}</span>
            </button>

            <button
              type="button"
              onClick={onOpenFileStudio}
              className={`min-h-[44px] min-w-[44px] px-2.5 sm:px-3 rounded-xl border transition-all duration-150 flex items-center justify-center gap-1.5 text-xs sm:text-[13px] font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF] ${
                hasGeneratedFiles
                  ? 'bg-[#38D9FF]/12 border-[#38D9FF]/35 text-[#EAF4FF]'
                  : 'bg-[#0F1B31]/80 border-white/10 text-[#DCE9FA] hover:border-[#38D9FF]/35 hover:text-white hover:bg-[#132340]'
              }`}
              aria-label={strings.fileStudio}
              title={strings.fileStudioTitle}
            >
              <FolderDown
                className={`w-4 h-4 shrink-0 ${
                  hasGeneratedFiles ? 'text-[#38D9FF]' : 'text-[#94A8C6]'
                }`}
              />
              <span className="hidden lg:inline">{strings.fileStudio}</span>
            </button>

            <button
              type="button"
              onClick={onOpenKnowledgeHub}
              className="min-h-[44px] min-w-[44px] px-2.5 sm:px-3 rounded-xl bg-[#0F1B31]/80 border border-white/10 text-[#DCE9FA] hover:border-[#38D9FF]/35 hover:text-white hover:bg-[#132340] transition-all duration-150 flex items-center justify-center gap-1.5 text-xs sm:text-[13px] font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
              aria-label={strings.liveHub}
              title={strings.liveHubTitle}
            >
              <Globe className="w-4 h-4 shrink-0 text-[#94A8C6]" />
              <span className="hidden lg:inline">{strings.liveHub}</span>
            </button>

            <button
              type="button"
              onClick={onOpenChat}
              className="min-h-[44px] min-w-[44px] px-2.5 sm:px-3 rounded-xl bg-[#0F1B31]/80 border border-white/10 text-[#DCE9FA] hover:border-[#38D9FF]/35 hover:text-white hover:bg-[#132340] transition-all duration-150 flex items-center justify-center gap-1.5 text-xs sm:text-[13px] font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF]"
              aria-label={strings.chat}
              title={strings.chat}
            >
              <MessageSquare className="w-4 h-4 shrink-0 text-[#38D9FF]" />
              <span className="hidden sm:inline">{strings.chat}</span>
            </button>

            <button
              type="button"
              onClick={onToggleCustomize}
              className={`min-h-[44px] min-w-[44px] px-2.5 sm:px-3 rounded-xl border text-xs sm:text-[13px] font-medium transition-all duration-150 flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF] ${
                customizeOpen
                  ? 'bg-[#38D9FF] text-[#050914] border-[#38D9FF] font-semibold'
                  : 'bg-[#0F1B31]/80 text-[#DCE9FA] border-white/10 hover:border-[#38D9FF]/35 hover:text-white hover:bg-[#132340]'
              }`}
              aria-label={strings.customize}
              title={strings.customize}
              aria-expanded={customizeOpen}
            >
              <SlidersHorizontal className="w-4 h-4 shrink-0" />
              <span className="hidden md:inline">{strings.customize}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
