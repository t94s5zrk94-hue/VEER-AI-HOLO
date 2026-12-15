import React from 'react';
import {
  ChevronDown,
  ChevronUp,
  ImagePlus,
  MessageSquare,
  Mic,
  MicOff,
  SlidersHorizontal,
  Box,
  Grid2x2,
  Crosshair,
  FolderDown,
  Globe,
  Layers,
  Loader2,
  Play,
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

  if (controlsHidden) {
    return (
      <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20">
        <button
          type="button"
          onClick={onToggleControlsHidden}
          className="min-h-[44px] px-4 py-2 rounded-xl bg-[#0a0f1a]/90 border border-white/15 text-xs font-medium text-slate-200 hover:text-white hover:border-white/25 transition-colors flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400"
        >
          <ChevronUp className="w-4 h-4" />
          <span>{strings.showControls}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20 w-[min(680px,94vw)] flex flex-col items-center">
      {/* Collapse handle */}
      <button
        type="button"
        onClick={onToggleControlsHidden}
        className="mb-1.5 px-3 py-1 min-h-[32px] rounded-t-lg bg-[#0a0f1a]/88 border border-b-0 border-white/10 text-[11px] font-medium text-slate-400 hover:text-slate-100 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400"
        title="H"
      >
        <ChevronDown className="w-3.5 h-3.5" />
        <span>{strings.hideControls}</span>
      </button>

      {/* Main Dock Surface (Solid dark surface — zero backdrop-filter over WebGL) */}
      <div className="w-full rounded-2xl bg-[#090e18]/94 border border-white/12 shadow-2xl shadow-black/70 overflow-hidden">
        {/* Expandable Inline Customization Panel */}
        {customizeOpen && (
          <div className="px-4 py-3.5 border-b border-white/10 space-y-3.5 bg-[#070b13]">
            {/* Row 1: Hologram Form + Light Color */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <p className="text-xs font-medium text-slate-400 mb-2">
                  {strings.hologramForm}
                </p>
                <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[#0f1626] border border-white/6">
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
                            ? 'bg-slate-100 text-slate-950'
                            : 'text-slate-300 hover:text-white hover:bg-white/5'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="text-xs font-medium text-slate-400 mb-2">
                  {strings.lightColor}
                </p>
                <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-[#0f1626] border border-white/6">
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
                              ? 'bg-slate-100 text-slate-950'
                              : 'text-slate-300 hover:text-white hover:bg-white/5'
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
            <div className="p-2.5 rounded-xl bg-[#0c1322] border border-white/8 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                {customHoloImage ? (
                  <img
                    src={customHoloImage.dataUrl}
                    alt="Custom hologram"
                    className="w-10 h-10 rounded-full object-cover border border-white/20 shrink-0"
                  />
                ) : (
                  <div className="w-10 h-10 rounded-full bg-[#131d33] border border-white/10 flex items-center justify-center text-slate-400 shrink-0">
                    <ImagePlus className="w-4 h-4" />
                  </div>
                )}
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white truncate">
                    {strings.changeHoloPhoto}
                  </p>
                  {customHoloImage ? (
                    <p className="text-[11px] text-slate-300 truncate max-w-[260px] sm:max-w-[320px] flex items-center gap-1.5">
                      {isAnalyzingFace ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin shrink-0 text-slate-300" />
                          <span>{strings.calibratingFace}</span>
                        </>
                      ) : customHoloImage.faceRig?.hasFace === false ? (
                        <span className="text-slate-400">{strings.noFaceDetected}</span>
                      ) : (
                        <span style={{ color: customHoloImage.talkingEnabled !== false ? palette.accentCss : '#94a3b8' }}>
                          {customHoloImage.talkingEnabled !== false
                            ? strings.faceRigReady
                            : strings.talkingFaceOff}
                        </span>
                      )}
                    </p>
                  ) : (
                    <p className="text-[11px] text-slate-400 truncate max-w-[260px] sm:max-w-[320px]">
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
                        ? 'bg-slate-100 text-slate-950 border-slate-100'
                        : 'bg-[#070b13] text-slate-300 border-white/15 hover:text-white'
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
                    className="min-h-[34px] px-2.5 rounded-lg text-[11px] font-medium bg-[#131d33] text-slate-100 border border-white/15 hover:border-white/30 flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Play className="w-3 h-3 fill-current" />
                    <span>{strings.testTalkFaceBtn}</span>
                  </button>
                )}

                {customHoloImage && (
                  <button
                    type="button"
                    onClick={onOpenFaceAlign}
                    className="min-h-[34px] px-2.5 rounded-lg text-[11px] font-medium bg-[#131d33] text-slate-100 border border-white/15 hover:border-white/30 flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Crosshair className="w-3.5 h-3.5" />
                    <span>{strings.alignFaceBtn}</span>
                  </button>
                )}

                {customHoloImage && (
                  <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-[#070b13] border border-white/10">
                    <button
                      type="button"
                      onClick={() => onChangeHoloPhotoEffect('natural')}
                      className={`min-h-[32px] px-2 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                        customHoloImage.effect === 'natural'
                          ? 'bg-slate-100 text-slate-950'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      {strings.holoEffectNatural}
                    </button>
                    <button
                      type="button"
                      onClick={() => onChangeHoloPhotoEffect('holo')}
                      className={`min-h-[32px] px-2 rounded-md text-[11px] font-medium cursor-pointer transition-colors ${
                        customHoloImage.effect === 'holo'
                          ? 'bg-slate-100 text-slate-950'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      {strings.holoEffectSciFi}
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={onTriggerHoloPhotoUpload}
                  style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                  className="min-h-[34px] px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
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
                    className="min-h-[34px] min-w-[34px] rounded-lg bg-white/6 hover:bg-rose-500/20 text-slate-300 hover:text-rose-200 flex items-center justify-center cursor-pointer"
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
                <p className="text-xs font-medium text-slate-400">
                  {strings.voiceLabel}
                </p>
                <button
                  type="button"
                  onClick={onOpenMyVoice}
                  className={`min-h-[32px] px-2.5 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer border transition-colors ${
                    customVoice
                      ? 'bg-slate-100 text-slate-950 border-slate-100'
                      : 'bg-[#11192a] text-slate-200 border-white/15 hover:border-white/30 hover:text-white'
                  }`}
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>{strings.myVoice}</span>
                </button>
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                {customVoice && (
                  <button
                    type="button"
                    onClick={onOpenMyVoice}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer border bg-slate-100 text-slate-950 border-slate-100"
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
                          ? 'bg-slate-100 text-slate-950 border-slate-100'
                          : 'bg-[#0f1626] text-slate-300 border-white/8 hover:border-white/20 hover:text-white'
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
              <div className="flex items-center justify-between gap-3 pt-2 border-t border-white/8">
                <p className="text-xs text-slate-300 leading-relaxed">
                  {strings.pyramidHint}
                </p>
                <button
                  type="button"
                  onClick={onTogglePyramidGuide}
                  className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer border transition-colors ${
                    showPyramidGuide
                      ? 'bg-slate-100 text-slate-950 border-slate-100'
                      : 'bg-[#0f1626] text-slate-300 border-white/10 hover:text-white'
                  }`}
                >
                  <Crosshair className="w-3.5 h-3.5" />
                  <span>{strings.pyramidGuide}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Primary Action Row (Thumb-Zone Friendly >= 44px Hitboxes) */}
        <div className="p-2.5 sm:p-3 flex items-center justify-between gap-2">
          {/* Projection Mode Switch (3D Stage vs Real Mobile Pyramid 4x) */}
          <button
            type="button"
            onClick={() =>
              onChangeProjection(
                projectionMode === 'stage' ? 'pyramid' : 'stage',
              )
            }
            className={`min-h-[46px] px-3 sm:px-4 rounded-xl border text-xs sm:text-sm font-medium transition-colors flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400 ${
              projectionMode === 'pyramid'
                ? 'bg-slate-100 text-slate-950 border-slate-100'
                : 'bg-[#101726] text-slate-200 border-white/10 hover:border-white/25 hover:text-white'
            }`}
          >
            {projectionMode === 'pyramid' ? (
              <Grid2x2 className="w-4 h-4 shrink-0" />
            ) : (
              <Box className="w-4 h-4 shrink-0" />
            )}
            <span>
              {projectionMode === 'pyramid'
                ? strings.pyramidMode
                : strings.stageMode}
            </span>
          </button>

          {/* Primary Always-On Mic Status / Mute Toggle */}
          <button
            type="button"
            onClick={onToggleVoice}
            disabled={isConnecting}
            style={
              isLiveActive
                ? {
                    backgroundColor: palette.accentCss,
                    color: '#030712',
                  }
                : undefined
            }
            className={`flex-1 max-w-[230px] min-h-[48px] px-4 sm:px-5 rounded-xl text-sm font-semibold transition-transform active:scale-[0.98] flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-white disabled:opacity-75 ${
              isLiveActive
                ? 'hover:brightness-110'
                : 'bg-[#161e2e] text-slate-100 border border-white/15 hover:border-white/30'
            }`}
          >
            {isConnecting ? (
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            ) : isLiveActive ? (
              <Mic className="w-4 h-4 shrink-0" />
            ) : (
              <MicOff className="w-4 h-4 shrink-0" />
            )}
            <span>
              {isConnecting
                ? strings.connecting
                : isLiveActive
                  ? assistantState === 'speaking'
                    ? strings.speaking
                    : strings.listening
                  : strings.startVoice}
            </span>
          </button>

          {/* Right Utility Actions: Visuals + Live & KB + Chat + Style */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onOpenVisualStudio}
              className="min-h-[46px] min-w-[44px] px-2.5 sm:px-3 rounded-xl bg-[#101726] border border-white/10 text-slate-200 hover:border-white/25 hover:text-white transition-colors flex items-center justify-center gap-1.5 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400"
              aria-label={strings.visualStudio}
              title={strings.visualStudioTitle}
            >
              <Layers
                className="w-4 h-4 shrink-0"
                style={hasActiveVisual ? { color: palette.accentCss } : undefined}
              />
              <span className="hidden md:inline">{strings.visualStudio}</span>
            </button>

            <button
              type="button"
              onClick={onOpenFileStudio}
              className="min-h-[46px] min-w-[44px] px-2.5 sm:px-3 rounded-xl bg-[#101726] border border-white/10 text-slate-200 hover:border-white/25 hover:text-white transition-colors flex items-center justify-center gap-1.5 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400"
              aria-label={strings.fileStudio}
              title={strings.fileStudioTitle}
            >
              <FolderDown
                className="w-4 h-4 shrink-0"
                style={hasGeneratedFiles ? { color: palette.accentCss } : undefined}
              />
              <span className="hidden lg:inline">{strings.fileStudio}</span>
            </button>

            <button
              type="button"
              onClick={onOpenKnowledgeHub}
              className="min-h-[46px] min-w-[44px] px-2.5 sm:px-3 rounded-xl bg-[#101726] border border-white/10 text-slate-200 hover:border-white/25 hover:text-white transition-colors flex items-center justify-center gap-1.5 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400"
              aria-label={strings.liveHub}
              title={strings.liveHubTitle}
            >
              <Globe className="w-4 h-4 shrink-0" />
              <span className="hidden lg:inline">{strings.liveHub}</span>
            </button>

            <button
              type="button"
              onClick={onOpenChat}
              className="min-h-[46px] min-w-[46px] px-3 rounded-xl bg-[#101726] border border-white/10 text-slate-200 hover:border-white/25 hover:text-white transition-colors flex items-center justify-center gap-1.5 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400"
              aria-label={strings.chat}
            >
              <MessageSquare className="w-4 h-4 shrink-0" />
              <span className="hidden sm:inline">{strings.chat}</span>
            </button>

            <button
              type="button"
              onClick={onToggleCustomize}
              className={`min-h-[46px] min-w-[46px] px-3 rounded-xl border text-xs sm:text-sm font-medium transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400 ${
                customizeOpen
                  ? 'bg-slate-100 text-slate-950 border-slate-100'
                  : 'bg-[#101726] text-slate-200 border-white/10 hover:border-white/25 hover:text-white'
              }`}
              aria-label={strings.customize}
            >
              <SlidersHorizontal className="w-4 h-4 shrink-0" />
              <span className="hidden sm:inline">{strings.customize}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
