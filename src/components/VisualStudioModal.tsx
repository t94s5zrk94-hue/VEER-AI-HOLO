import React, { useState } from 'react';
import { Loader2, Sparkles, X } from 'lucide-react';
import {
  AppLanguage,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  VisualArtifact,
  VisualKind,
} from '../types';
import { UIStrings } from '../i18n';
import { VisualRenderer } from './VisualRenderer';

interface VisualStudioModalProps {
  open: boolean;
  strings: UIStrings;
  language: AppLanguage;
  paletteId: HologramPaletteId;
  visualHistory: VisualArtifact[];
  activeVisual: VisualArtifact | null;
  onSelectVisual: (artifact: VisualArtifact) => void;
  onVisualCreated: (artifact: VisualArtifact) => void;
  onClose: () => void;
  onExplainWithVeer: (artifact: VisualArtifact) => void;
}

export const VisualStudioModal: React.FC<VisualStudioModalProps> = ({
  open,
  strings,
  language,
  paletteId,
  visualHistory,
  activeVisual,
  onSelectVisual,
  onVisualCreated,
  onClose,
  onExplainWithVeer,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<VisualKind | 'auto'>('infographic');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const generateNow = async (
    targetPrompt: string,
    targetMode: VisualKind | 'auto',
  ) => {
    const cleaned = targetPrompt.trim();
    if (!cleaned || loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/visual/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: cleaned,
          kind: targetMode,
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
      onVisualCreated(data.visual);
      setPrompt('');
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to render visual right now.',
      );
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void generateNow(prompt, mode);
  };

  const modeOptions: Array<{ id: VisualKind | 'auto'; label: string }> = [
    { id: 'infographic', label: strings.visualModeInfographic },
    { id: 'auto', label: strings.visualModeAuto },
    { id: 'chart', label: strings.visualModeChart },
    { id: 'diagram', label: strings.visualModeDiagram },
    { id: 'comparison', label: strings.visualModeComparison },
    { id: 'illustration', label: strings.visualModeIllustration },
  ];

  return (
    <div
      className="fixed inset-0 z-30 flex items-end justify-center bg-black/68"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-[740px] max-h-[88dvh] flex flex-col rounded-t-3xl bg-[#090e18] border-t border-x border-white/12 shadow-2xl shadow-black"
        role="dialog"
        aria-modal="true"
        aria-label={strings.visualStudioTitle}
      >
        <div className="pt-2.5 pb-1 flex justify-center">
          <div className="w-10 h-1 rounded-full bg-slate-700" />
        </div>

        {/* Header */}
        <div className="px-5 py-3 border-b border-white/10 flex items-center justify-between gap-3">
          <h2 className="font-display text-base font-semibold text-white truncate">
            {strings.visualStudioTitle}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] min-w-[40px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 transition-colors flex items-center justify-center cursor-pointer"
            aria-label={strings.close}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto holo-scroll px-5 py-4 space-y-5">
          {/* Prompt & Renderer Mode Selector */}
          <form
            onSubmit={handleSubmit}
            className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-3"
          >
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {modeOptions.map((opt) => {
                const active = mode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setMode(opt.id)}
                    className={`min-h-[36px] px-3 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer border ${
                      active
                        ? 'bg-slate-100 text-slate-950 border-slate-100'
                        : 'bg-[#121b2e] text-slate-300 border-white/8 hover:text-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={strings.visualPromptPlaceholder}
                disabled={loading}
                className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-[#070b14] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
              />
              <button
                type="submit"
                disabled={loading || !prompt.trim()}
                style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                className="min-h-[44px] px-4 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45"
              >
                {loading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{strings.renderingVisual}</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    <span>{strings.renderVisualBtn}</span>
                  </>
                )}
              </button>
            </div>

            {/* 1-Click Visual Presets */}
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {strings.visualPresets.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setMode(preset.kind);
                    void generateNow(preset.prompt, preset.kind);
                  }}
                  className="min-h-[34px] px-2.5 rounded-lg bg-[#121b2e] border border-white/8 text-xs text-slate-300 hover:text-white hover:border-white/25 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </form>

          {error && (
            <div className="p-3 rounded-xl bg-[#1f1016] border border-rose-500/35 text-xs text-rose-100">
              {error}
            </div>
          )}

          {/* Active Rendered Stage */}
          {activeVisual ? (
            <VisualRenderer
              artifact={activeVisual}
              paletteId={paletteId}
              strings={strings}
              onExplain={(art) => {
                onClose();
                onExplainWithVeer(art);
              }}
            />
          ) : (
            <div className="p-6 rounded-2xl bg-[#0c1220] border border-white/8 text-center">
              <p className="text-xs sm:text-sm text-slate-400 leading-relaxed max-w-md mx-auto">
                {strings.visualEmptyHint}
              </p>
            </div>
          )}

          {/* Recent Visual Gallery */}
          {visualHistory.length > 1 && (
            <section className="space-y-2.5 pt-2 border-t border-white/8">
              <h3 className="text-xs font-semibold text-slate-400">
                {strings.visualHistoryTitle} ({visualHistory.length})
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {visualHistory.map((item) => {
                  const isSelected = activeVisual?.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectVisual(item)}
                      className={`p-3 rounded-xl text-left border transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-[#142038] border-white/30 text-white'
                          : 'bg-[#0e1524] border-white/8 text-slate-300 hover:border-white/20 hover:text-white'
                      }`}
                    >
                      <p className="text-xs font-semibold truncate">
                        {item.title}
                      </p>
                      <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                        {item.kind} · {item.subtitle || item.summary || ''}
                      </p>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
};
