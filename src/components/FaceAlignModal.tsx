import React, { useEffect, useRef, useState } from 'react';
import { Check, Loader2, RefreshCw, X } from 'lucide-react';
import {
  CustomHoloImage,
  FaceRigLandmarks,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
} from '../types';
import { UIStrings } from '../i18n';

interface FaceAlignModalProps {
  open: boolean;
  strings: UIStrings;
  paletteId: HologramPaletteId;
  customHoloImage: CustomHoloImage | null;
  isAnalyzingFace: boolean;
  onAutoDetect: () => void;
  onSaveRig: (rig: FaceRigLandmarks) => void;
  onClose: () => void;
}

type DragTarget = 'leftEye' | 'rightEye' | 'mouth' | null;

const FALLBACK_RIG: FaceRigLandmarks = {
  hasFace: true,
  leftEye: { x: 0.42, y: 0.58 },
  rightEye: { x: 0.58, y: 0.58 },
  eyeRadius: 0.034,
  mouthCenter: { x: 0.5, y: 0.39 },
  mouthWidth: 0.14,
  mouthHeight: 0.036,
  chinY: 0.27,
  headCenter: { x: 0.5, y: 0.52 },
};

export const FaceAlignModal: React.FC<FaceAlignModalProps> = ({
  open,
  strings,
  paletteId,
  customHoloImage,
  isAnalyzingFace,
  onAutoDetect,
  onSaveRig,
  onClose,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<FaceRigLandmarks>(
    customHoloImage?.faceRig ?? FALLBACK_RIG,
  );
  const [dragging, setDragging] = useState<DragTarget>(null);

  // Sync draft when modal opens or auto-detect finishes
  useEffect(() => {
    if (open) {
      setDraft(customHoloImage?.faceRig ?? FALLBACK_RIG);
    }
  }, [open, customHoloImage?.faceRig]);

  if (!open || !customHoloImage) return null;

  const updatePointFromPointer = (
    target: Exclude<DragTarget, null>,
    clientX: number,
    clientY: number,
  ) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = Math.min(0.92, Math.max(0.08, (clientX - rect.left) / rect.width));
    const nyTop = Math.min(0.92, Math.max(0.08, (clientY - rect.top) / rect.height));
    // Convert top-down screen Y to WebGL bottom-up UV Y
    const uvY = 1 - nyTop;

    setDraft((prev) => {
      const next: FaceRigLandmarks = {
        ...prev,
        hasFace: true,
      };
      if (target === 'leftEye') {
        next.leftEye = { x: nx, y: uvY };
      } else if (target === 'rightEye') {
        next.rightEye = { x: nx, y: uvY };
      } else {
        next.mouthCenter = { x: nx, y: uvY };
        next.chinY = Math.max(0.04, uvY - Math.max(0.08, prev.mouthHeight * 2.8));
      }
      next.headCenter = {
        x: (next.leftEye.x + next.rightEye.x) / 2,
        y: ((next.leftEye.y + next.rightEye.y) / 2 + next.mouthCenter.y) / 2,
      };
      return next;
    });
  };

  const handlePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    target: Exclude<DragTarget, null>,
  ) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(target);
    updatePointFromPointer(target, e.clientX, e.clientY);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.stopPropagation();
    updatePointFromPointer(dragging, e.clientX, e.clientY);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.stopPropagation();
    setDragging(null);
  };

  // Convert WebGL bottom-up UV Y to CSS top percentage
  const toTopPct = (uvY: number) => `${(1 - uvY) * 100}%`;
  const toLeftPct = (uvX: number) => `${uvX * 100}%`;

  const eyeWPercent = draft.eyeRadius * 2.16 * 100;
  const eyeHPercent = draft.eyeRadius * 0.88 * 100;
  const mouthWPercent = draft.mouthWidth * 100;
  const mouthHPercent = draft.mouthHeight * 100;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/82 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[440px] rounded-2xl bg-[#090e18] border border-white/15 shadow-2xl shadow-black/80 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between gap-2 bg-[#070b13]">
          <div>
            <h2 className="text-sm font-semibold text-white">
              {strings.alignFaceTitle}
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              {strings.alignFaceHint}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[36px] min-w-[36px] rounded-lg text-slate-400 hover:text-white hover:bg-white/10 flex items-center justify-center cursor-pointer shrink-0"
            aria-label={strings.close}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Interactive Square Photo Calibration Stage */}
        <div className="p-4 space-y-4">
          <div className="flex justify-center">
            <div
              ref={stageRef}
              className="relative w-full max-w-[320px] aspect-square rounded-full overflow-hidden border-2 border-white/20 bg-black select-none touch-none"
            >
              <img
                src={customHoloImage.dataUrl}
                alt="Face alignment"
                draggable={false}
                className="w-full h-full object-cover pointer-events-none select-none"
              />

              {/* Left Eye Draggable Almond Marker */}
              <div
                onPointerDown={(e) => handlePointerDown(e, 'leftEye')}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                style={{
                  left: toLeftPct(draft.leftEye.x),
                  top: toTopPct(draft.leftEye.y),
                  width: `${Math.max(12, eyeWPercent)}%`,
                  height: `${Math.max(7, eyeHPercent)}%`,
                }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 cursor-grab active:cursor-grabbing flex items-center justify-center transition-shadow ${
                  dragging === 'leftEye'
                    ? 'border-emerald-300 bg-emerald-400/30 shadow-[0_0_16px_rgba(52,211,153,0.85)]'
                    : 'border-emerald-400 bg-emerald-500/20'
                }`}
              >
                <span className="w-2 h-2 rounded-full bg-emerald-300 shadow" />
                <span className="absolute -top-5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded bg-black/85 text-[9px] font-semibold text-emerald-300 whitespace-nowrap pointer-events-none">
                  L
                </span>
              </div>

              {/* Right Eye Draggable Almond Marker */}
              <div
                onPointerDown={(e) => handlePointerDown(e, 'rightEye')}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                style={{
                  left: toLeftPct(draft.rightEye.x),
                  top: toTopPct(draft.rightEye.y),
                  width: `${Math.max(12, eyeWPercent)}%`,
                  height: `${Math.max(7, eyeHPercent)}%`,
                }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 cursor-grab active:cursor-grabbing flex items-center justify-center transition-shadow ${
                  dragging === 'rightEye'
                    ? 'border-emerald-300 bg-emerald-400/30 shadow-[0_0_16px_rgba(52,211,153,0.85)]'
                    : 'border-emerald-400 bg-emerald-500/20'
                }`}
              >
                <span className="w-2 h-2 rounded-full bg-emerald-300 shadow" />
                <span className="absolute -top-5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded bg-black/85 text-[9px] font-semibold text-emerald-300 whitespace-nowrap pointer-events-none">
                  R
                </span>
              </div>

              {/* Mouth Draggable Lip Marker */}
              <div
                onPointerDown={(e) => handlePointerDown(e, 'mouth')}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                style={{
                  left: toLeftPct(draft.mouthCenter.x),
                  top: toTopPct(draft.mouthCenter.y),
                  width: `${Math.max(14, mouthWPercent)}%`,
                  height: `${Math.max(8, mouthHPercent * 1.4)}%`,
                }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 cursor-grab active:cursor-grabbing flex items-center justify-center transition-shadow ${
                  dragging === 'mouth'
                    ? 'border-sky-300 bg-sky-400/30 shadow-[0_0_16px_rgba(56,189,248,0.85)]'
                    : 'border-sky-400 bg-sky-500/20'
                }`}
              >
                <span className="w-full h-[1.5px] bg-sky-300/90 pointer-events-none" />
                <span className="absolute -bottom-5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded bg-black/85 text-[9px] font-semibold text-sky-300 whitespace-nowrap pointer-events-none">
                  {strings.mouthPinLabel}
                </span>
              </div>
            </div>
          </div>

          {/* Fine Size Sliders */}
          <div className="grid grid-cols-2 gap-3 bg-[#0c1322] border border-white/8 rounded-xl p-3">
            <label className="block space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-slate-300">
                <span>{strings.eyeSizeLabel}</span>
                <span className="text-slate-400 font-mono">
                  {Math.round(draft.eyeRadius * 1000)}
                </span>
              </div>
              <input
                type="range"
                min={0.018}
                max={0.052}
                step={0.002}
                value={draft.eyeRadius}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    eyeRadius: parseFloat(e.target.value),
                  }))
                }
                className="w-full accent-emerald-400 cursor-pointer"
              />
            </label>

            <label className="block space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-slate-300">
                <span>{strings.mouthSizeLabel}</span>
                <span className="text-slate-400 font-mono">
                  {Math.round(draft.mouthWidth * 1000)}
                </span>
              </div>
              <input
                type="range"
                min={0.07}
                max={0.23}
                step={0.005}
                value={draft.mouthWidth}
                onChange={(e) => {
                  const mw = parseFloat(e.target.value);
                  setDraft((prev) => ({
                    ...prev,
                    mouthWidth: mw,
                    mouthHeight: Math.min(0.05, Math.max(0.02, mw * 0.25)),
                  }));
                }}
                className="w-full accent-sky-400 cursor-pointer"
              />
            </label>
          </div>

          {/* Footer Actions */}
          <div className="flex items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={onAutoDetect}
              disabled={isAnalyzingFace}
              className="min-h-[42px] px-3.5 rounded-xl bg-[#11192b] border border-white/15 text-xs font-medium text-slate-200 hover:text-white hover:border-white/30 flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              {isAnalyzingFace ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>{strings.autoDetectFaceBtn}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                // Ensure viewer-left eye is strictly left of viewer-right eye on save
                const eL =
                  draft.leftEye.x <= draft.rightEye.x
                    ? draft.leftEye
                    : draft.rightEye;
                const eR =
                  draft.leftEye.x <= draft.rightEye.x
                    ? draft.rightEye
                    : draft.leftEye;
                onSaveRig({
                  ...draft,
                  hasFace: true,
                  leftEye: eL,
                  rightEye: eR,
                });
                onClose();
              }}
              style={{ backgroundColor: palette.accentCss, color: '#030712' }}
              className="min-h-[42px] px-5 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <Check className="w-4 h-4" />
              <span>{strings.saveFaceAlignBtn}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
