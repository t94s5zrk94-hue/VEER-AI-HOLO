import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Brain,
  Check,
  Clock,
  Coins,
  Cpu,
  Download,
  Droplets,
  Flame,
  GitBranch,
  Globe,
  HeartPulse,
  Layers,
  Leaf,
  Maximize2,
  Palette,
  Pill,
  Rocket,
  Scale,
  Shield,
  Sun,
  TrendingDown,
  TrendingUp,
  Volume2,
  Zap,
} from 'lucide-react';
import {
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  VisualArtifact,
  VisualDiagramEdge,
  VisualKind,
} from '../types';
import { UIStrings } from '../i18n';

interface VisualRendererProps {
  artifact: VisualArtifact;
  paletteId: HologramPaletteId;
  strings: UIStrings;
  compact?: boolean;
  onExpand?: (artifact: VisualArtifact) => void;
  onExplain?: (artifact: VisualArtifact) => void;
}

const CHART_COLORS = [
  '#38bdf8',
  '#f59e0b',
  '#10b981',
  '#818cf8',
  '#fb7185',
  '#22d3ee',
  '#a78bfa',
];

function kindLabel(kind: VisualKind, strings: UIStrings): string {
  switch (kind) {
    case 'illustration':
      return strings.visualModeIllustration;
    case 'diagram':
      return strings.visualModeDiagram;
    case 'chart':
      return strings.visualModeChart;
    case 'comparison':
      return strings.visualModeComparison;
    case 'infographic':
      return strings.visualModeInfographic;
  }
}

function KindIcon({ kind, color }: { kind: VisualKind; color: string }) {
  const cls = 'w-3.5 h-3.5 shrink-0';
  if (kind === 'illustration') return <Palette className={cls} style={{ color }} />;
  if (kind === 'diagram') return <GitBranch className={cls} style={{ color }} />;
  if (kind === 'chart') return <BarChart3 className={cls} style={{ color }} />;
  if (kind === 'comparison') return <Scale className={cls} style={{ color }} />;
  return <Layers className={cls} style={{ color }} />;
}

function StepSemanticIcon({ icon, color }: { icon?: string; color: string }) {
  const cls = 'w-4 h-4 shrink-0';
  const key = (icon || '').toLowerCase();
  if (key.includes('pill') || key.includes('med')) return <Pill className={cls} style={{ color }} />;
  if (key.includes('heart') || key.includes('blood')) return <HeartPulse className={cls} style={{ color }} />;
  if (key.includes('brain') || key.includes('mind')) return <Brain className={cls} style={{ color }} />;
  if (key.includes('body') || key.includes('organ') || key.includes('health')) return <Activity className={cls} style={{ color }} />;
  if (key.includes('sun') || key.includes('solar')) return <Sun className={cls} style={{ color }} />;
  if (key.includes('bolt') || key.includes('power') || key.includes('energy')) return <Zap className={cls} style={{ color }} />;
  if (key.includes('shield') || key.includes('safe')) return <Shield className={cls} style={{ color }} />;
  if (key.includes('rocket') || key.includes('space')) return <Rocket className={cls} style={{ color }} />;
  if (key.includes('coin') || key.includes('money') || key.includes('rupee')) return <Coins className={cls} style={{ color }} />;
  if (key.includes('leaf') || key.includes('eco') || key.includes('green')) return <Leaf className={cls} style={{ color }} />;
  if (key.includes('water') || key.includes('drop') || key.includes('kidney')) return <Droplets className={cls} style={{ color }} />;
  if (key.includes('flame') || key.includes('heat') || key.includes('fire')) return <Flame className={cls} style={{ color }} />;
  if (key.includes('clock') || key.includes('time')) return <Clock className={cls} style={{ color }} />;
  if (key.includes('chart') || key.includes('trend')) return <BarChart3 className={cls} style={{ color }} />;
  if (key.includes('globe') || key.includes('world')) return <Globe className={cls} style={{ color }} />;
  if (key.includes('cpu') || key.includes('tech') || key.includes('ai')) return <Cpu className={cls} style={{ color }} />;
  return <Check className={cls} style={{ color }} />;
}

function inferPercentFromValue(value: string, explicitPercent?: number): number {
  if (typeof explicitPercent === 'number' && Number.isFinite(explicitPercent)) {
    return Math.max(8, Math.min(100, Math.round(explicitPercent)));
  }
  const normalized = value.replace(/[૦-૯]/g, (d) => String('૦૧૨૩૪૫૬૭૮૯'.indexOf(d)));
  const pctMatch = normalized.match(/(\d+(?:\.\d+)?)\s*%/);
  if (pctMatch) {
    return Math.max(8, Math.min(100, Math.round(Number(pctMatch[1]))));
  }
  return 68;
}

const MiniRadialGauge: React.FC<{
  percent: number;
  color: string;
}> = ({ percent, color }) => {
  const clamped = Math.max(8, Math.min(100, percent));
  const r = 14;
  const c = 2 * Math.PI * r;
  const dash = (clamped / 100) * c;
  return (
    <svg viewBox="0 0 36 36" className="w-8 h-8 shrink-0" aria-hidden="true">
      <circle cx="18" cy="18" r={r} fill="none" stroke="#1e293b" strokeWidth="3.5" />
      <circle
        cx="18"
        cy="18"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeDasharray={`${dash} ${c - dash}`}
        transform="rotate(-90 18 18)"
      />
      <text
        x="18"
        y="21"
        textAnchor="middle"
        fill="#cbd5e1"
        fontSize="8.5"
        fontWeight="700"
        fontFamily="Plus Jakarta Sans, sans-serif"
      >
        {clamped}%
      </text>
    </svg>
  );
};

/**
 * Safely renders sanitized SVG artwork inside an isolated image Blob URL
 * (browser blocks all script execution inside <img src="blob:image/svg+xml">).
 */
const SafeSvgArtwork: React.FC<{
  svgMarkup: string;
  title: string;
  compact?: boolean;
  aspectClass?: string;
}> = ({ svgMarkup, title, compact, aspectClass }) => {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!svgMarkup) {
      setBlobUrl(null);
      return;
    }
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [svgMarkup]);

  if (!blobUrl) {
    return (
      <div className={`w-full ${aspectClass || 'aspect-[16/10]'} rounded-xl bg-[#070b14] border border-white/10 flex items-center justify-center text-xs text-slate-400`}>
        {title}
      </div>
    );
  }

  return (
    <div
      className={`w-full overflow-hidden rounded-xl bg-[#060a12] border border-white/10 ${
        compact ? 'max-h-[250px]' : aspectClass || 'aspect-[16/10]'
      }`}
    >
      <img
        src={blobUrl}
        alt={title}
        referrerPolicy="no-referrer"
        className="w-full h-full object-contain block"
      />
    </div>
  );
};

const InfographicDonutAndBars: React.FC<{
  bars: NonNullable<VisualArtifact['breakdownBars']>;
  accentHex: string;
  compact?: boolean;
}> = ({ bars, accentHex, compact }) => {
  const [activeIdx, setActiveIdx] = useState(0);
  const safeIdx = Math.min(activeIdx, Math.max(0, bars.length - 1));
  const activeBar = bars[safeIdx];
  const total = bars.reduce((acc, b) => acc + Math.max(1, b.percent), 0) || 1;
  const r = 56;
  const circ = 2 * Math.PI * r;
  let offsetAccum = 0;

  return (
    <div className="p-3.5 rounded-xl bg-[#0d1424] border border-white/8 grid grid-cols-1 sm:grid-cols-[164px_1fr] gap-4 items-center">
      {/* Visual Multi-Segment Donut Ring */}
      <div className="flex flex-col items-center justify-center">
        <svg viewBox="0 0 156 156" className="w-[144px] h-[144px] shrink-0">
          <circle cx="78" cy="78" r={r} fill="none" stroke="#1e293b" strokeWidth="18" />
          {bars.map((bar, idx) => {
            const frac = Math.max(1, bar.percent) / total;
            const seg = frac * circ;
            const dashOffset = -offsetAccum;
            offsetAccum += seg;
            const segColor =
              idx === 0 ? accentHex : CHART_COLORS[idx % CHART_COLORS.length];
            const isSelected = idx === safeIdx;
            return (
              <circle
                key={`${bar.label}-${idx}`}
                cx="78"
                cy="78"
                r={r}
                fill="none"
                stroke={segColor}
                strokeWidth={isSelected ? 22 : 17}
                strokeDasharray={`${Math.max(2, seg - 2)} ${circ - Math.max(2, seg - 2)}`}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 78 78)"
                className="cursor-pointer transition-all"
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => setActiveIdx(idx)}
              />
            );
          })}
          {activeBar && (
            <>
              <text
                x="78"
                y="76"
                textAnchor="middle"
                fill="#f8fafc"
                fontSize="14"
                fontWeight="700"
                fontFamily="Plus Jakarta Sans, sans-serif"
              >
                {activeBar.valueText.slice(0, 12)}
              </text>
              <text
                x="78"
                y="94"
                textAnchor="middle"
                fill="#94a3b8"
                fontSize="9.5"
                fontFamily="Plus Jakarta Sans, sans-serif"
              >
                {activeBar.label.slice(0, 14)}
              </text>
            </>
          )}
        </svg>
      </div>

      {/* Color-Coded Proportional Visual Bars */}
      <div className="space-y-2.5 min-w-0">
        {bars.map((bar, idx) => {
          const barColor =
            idx === 0 ? accentHex : CHART_COLORS[idx % CHART_COLORS.length];
          const isSelected = idx === safeIdx;
          return (
            <button
              key={`${bar.label}-${idx}`}
              type="button"
              onMouseEnter={() => setActiveIdx(idx)}
              onClick={() => setActiveIdx(idx)}
              className={`w-full text-left space-y-1 rounded-lg px-2 py-1 transition-colors cursor-pointer ${
                isSelected ? 'bg-white/6' : 'hover:bg-white/4'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2.5 h-2.5 rounded-sm shrink-0"
                    style={{ backgroundColor: barColor }}
                  />
                  <span className="text-slate-200 font-medium truncate">
                    {bar.label}
                  </span>
                </span>
                <span className="font-semibold text-white tabular-nums shrink-0">
                  {bar.valueText}
                </span>
              </div>
              <div className="h-2 rounded-full bg-slate-800/90 overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${Math.max(8, Math.min(100, bar.percent))}%`,
                    backgroundColor: barColor,
                  }}
                />
              </div>
              {bar.note && !compact && (
                <p className="text-[11px] text-slate-400 leading-snug">{bar.note}</p>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

/**
 * Interactive SVG Chart Renderer (Bar / Line / Donut) with hover inspection.
 */
const InteractiveChartView: React.FC<{
  artifact: VisualArtifact;
  accentHex: string;
  svgRef: React.RefObject<SVGSVGElement | null>;
}> = ({ artifact, accentHex, svgRef }) => {
  const points = useMemo(
    () => (artifact.dataPoints ?? []).slice(0, 8),
    [artifact.dataPoints],
  );
  const [activeIndex, setActiveIndex] = useState<number>(0);

  if (points.length === 0) return null;

  const chartType = artifact.chartType ?? 'bar';
  const unit = artifact.unit ? ` ${artifact.unit}` : '';
  const maxVal = Math.max(
    1,
    ...points.map((p) => Math.max(p.value, p.secondaryValue ?? 0)),
  );
  const activePoint = points[Math.min(activeIndex, points.length - 1)];

  if (chartType === 'donut') {
    const total = points.reduce((sum, p) => sum + Math.max(0, p.value), 0) || 1;
    const radius = 84;
    const circumference = 2 * Math.PI * radius;
    let offsetAccum = 0;

    return (
      <div className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center p-3 rounded-xl bg-[#070b14] border border-white/8">
          <svg
            ref={svgRef}
            viewBox="0 0 240 240"
            className="w-full max-w-[210px] mx-auto"
            xmlns="http://www.w3.org/2000/svg"
          >
            <circle
              cx="120"
              cy="120"
              r={radius}
              fill="none"
              stroke="#1e293b"
              strokeWidth="26"
            />
            {points.map((p, idx) => {
              const frac = Math.max(0, p.value) / total;
              const segLen = frac * circumference;
              const dashArray = `${segLen} ${circumference - segLen}`;
              const dashOffset = -offsetAccum;
              offsetAccum += segLen;
              const color = idx === 0 ? accentHex : CHART_COLORS[idx % CHART_COLORS.length];
              const isSelected = idx === activeIndex;
              return (
                <circle
                  key={`${p.label}-${idx}`}
                  cx="120"
                  cy="120"
                  r={radius}
                  fill="none"
                  stroke={color}
                  strokeWidth={isSelected ? 30 : 25}
                  strokeDasharray={dashArray}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 120 120)"
                  className="cursor-pointer transition-all"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => setActiveIndex(idx)}
                />
              );
            })}
            <text
              x="120"
              y="114"
              textAnchor="middle"
              fill="#f8fafc"
              fontSize="20"
              fontWeight="700"
              fontFamily="Plus Jakarta Sans, sans-serif"
            >
              {activePoint.value}
              {unit}
            </text>
            <text
              x="120"
              y="136"
              textAnchor="middle"
              fill="#94a3b8"
              fontSize="11"
              fontFamily="Plus Jakarta Sans, sans-serif"
            >
              {activePoint.label.slice(0, 18)}
            </text>
          </svg>

          <div className="space-y-1.5">
            {points.map((p, idx) => {
              const color = idx === 0 ? accentHex : CHART_COLORS[idx % CHART_COLORS.length];
              const pct = ((Math.max(0, p.value) / total) * 100).toFixed(1);
              return (
                <button
                  key={`${p.label}-${idx}`}
                  type="button"
                  onClick={() => setActiveIndex(idx)}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-left flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer ${
                    idx === activeIndex
                      ? 'bg-white/10 text-white'
                      : 'text-slate-300 hover:bg-white/5'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-sm shrink-0"
                      style={{ backgroundColor: color }}
                    />
                    <span className="truncate">{p.label}</span>
                  </span>
                  <span className="tabular-nums font-semibold shrink-0">
                    {p.value}
                    {unit} ({pct}%)
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  const W = 680;
  const H = 260;
  const padL = 48;
  const padR = 24;
  const padT = 26;
  const padB = 44;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const stepX = plotW / Math.max(1, points.length);

  return (
    <div className="space-y-2.5">
      <div className="rounded-xl bg-[#070b14] border border-white/8 p-2.5">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto block"
          xmlns="http://www.w3.org/2000/svg"
        >
          <defs>
            <linearGradient id={`barGrad-${artifact.id}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={accentHex} stopOpacity="0.95" />
              <stop offset="100%" stopColor={accentHex} stopOpacity="0.28" />
            </linearGradient>
            <linearGradient id={`areaGrad-${artifact.id}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={accentHex} stopOpacity="0.35" />
              <stop offset="100%" stopColor={accentHex} stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Horizontal reference gridlines */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const y = padT + plotH * (1 - t);
            const gridVal = Math.round(maxVal * t * 10) / 10;
            return (
              <g key={t}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke="#1e293b"
                  strokeDasharray={t === 0 ? undefined : '3 4'}
                  strokeWidth="1"
                />
                <text
                  x={padL - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="#64748b"
                  fontSize="10"
                  fontFamily="Plus Jakarta Sans, sans-serif"
                >
                  {gridVal}
                </text>
              </g>
            );
          })}

          {chartType === 'line' ? (
            <>
              {/* Area fill */}
              <polygon
                points={[
                  `${padL + stepX * 0.5},${padT + plotH}`,
                  ...points.map((p, idx) => {
                    const cx = padL + idx * stepX + stepX * 0.5;
                    const cy = padT + plotH - (Math.max(0, p.value) / maxVal) * plotH;
                    return `${cx},${cy}`;
                  }),
                  `${padL + (points.length - 1) * stepX + stepX * 0.5},${padT + plotH}`,
                ].join(' ')}
                fill={`url(#areaGrad-${artifact.id})`}
              />
              {/* Line stroke */}
              <polyline
                fill="none"
                stroke={accentHex}
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={points
                  .map((p, idx) => {
                    const cx = padL + idx * stepX + stepX * 0.5;
                    const cy = padT + plotH - (Math.max(0, p.value) / maxVal) * plotH;
                    return `${cx},${cy}`;
                  })
                  .join(' ')}
              />
              {points.map((p, idx) => {
                const cx = padL + idx * stepX + stepX * 0.5;
                const cy = padT + plotH - (Math.max(0, p.value) / maxVal) * plotH;
                const isSelected = idx === activeIndex;
                return (
                  <g
                    key={`${p.label}-${idx}`}
                    className="cursor-pointer"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => setActiveIndex(idx)}
                  >
                    <circle
                      cx={cx}
                      cy={cy}
                      r={isSelected ? 7 : 5}
                      fill={isSelected ? '#f8fafc' : accentHex}
                      stroke={accentHex}
                      strokeWidth="2.5"
                    />
                    <text
                      x={cx}
                      y={cy - 12}
                      textAnchor="middle"
                      fill="#e2e8f0"
                      fontSize="11"
                      fontWeight="600"
                      fontFamily="Plus Jakarta Sans, sans-serif"
                    >
                      {p.value}
                      {unit}
                    </text>
                    <text
                      x={cx}
                      y={H - 14}
                      textAnchor="middle"
                      fill={isSelected ? '#f8fafc' : '#94a3b8'}
                      fontSize="11"
                      fontFamily="Plus Jakarta Sans, sans-serif"
                    >
                      {p.label.slice(0, 14)}
                    </text>
                  </g>
                );
              })}
            </>
          ) : (
            points.map((p, idx) => {
              const barW = Math.min(54, stepX * 0.58);
              const bx = padL + idx * stepX + (stepX - barW) / 2;
              const bh = Math.max(4, (Math.max(0, p.value) / maxVal) * plotH);
              const by = padT + plotH - bh;
              const isSelected = idx === activeIndex;
              return (
                <g
                  key={`${p.label}-${idx}`}
                  className="cursor-pointer"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => setActiveIndex(idx)}
                >
                  <rect
                    x={bx}
                    y={by}
                    width={barW}
                    height={bh}
                    rx="6"
                    fill={`url(#barGrad-${artifact.id})`}
                    stroke={isSelected ? '#f8fafc' : accentHex}
                    strokeWidth={isSelected ? 1.5 : 0.75}
                  />
                  <text
                    x={bx + barW / 2}
                    y={by - 7}
                    textAnchor="middle"
                    fill="#f8fafc"
                    fontSize="11"
                    fontWeight="600"
                    fontFamily="Plus Jakarta Sans, sans-serif"
                  >
                    {p.value}
                    {unit}
                  </text>
                  <text
                    x={bx + barW / 2}
                    y={H - 14}
                    textAnchor="middle"
                    fill={isSelected ? '#f8fafc' : '#94a3b8'}
                    fontSize="11"
                    fontFamily="Plus Jakarta Sans, sans-serif"
                  >
                    {p.label.slice(0, 14)}
                  </text>
                </g>
              );
            })
          )}
        </svg>
      </div>

      {activePoint && (
        <div className="px-3 py-2 rounded-lg bg-[#0d1424] border border-white/8 flex items-center justify-between gap-3 text-xs">
          <span className="text-slate-200 font-medium truncate">
            {activePoint.label}
            {activePoint.note ? ` · ${activePoint.note}` : ''}
          </span>
          <span
            className="font-semibold tabular-nums shrink-0"
            style={{ color: accentHex }}
          >
            {activePoint.value}
            {unit}
          </span>
        </div>
      )}
    </div>
  );
};

/**
 * Interactive Vector Engineering & Flowchart Diagram Renderer
 */
const InteractiveDiagramView: React.FC<{
  artifact: VisualArtifact;
  accentHex: string;
  svgRef: React.RefObject<SVGSVGElement | null>;
}> = ({ artifact, accentHex, svgRef }) => {
  const nodes = useMemo(() => (artifact.nodes ?? []).slice(0, 7), [artifact.nodes]);
  const edges = useMemo(() => artifact.edges ?? [], [artifact.edges]);
  const [selectedId, setSelectedId] = useState<string | null>(nodes[0]?.id ?? null);

  if (nodes.length === 0) return null;

  const isCycle = artifact.diagramLayout === 'cycle';
  const W = 720;
  const H = isCycle ? 340 : nodes.length > 3 ? 320 : 200;

  // Compute deterministic non-overlapping node centers
  const positions = new Map<string, { x: number; y: number }>();
  if (isCycle) {
    const cx = W / 2;
    const cy = H / 2;
    const rx = 220;
    const ry = 105;
    nodes.forEach((node, idx) => {
      const angle = (idx / nodes.length) * Math.PI * 2 - Math.PI / 2;
      positions.set(node.id, {
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry,
      });
    });
  } else {
    const topCount = nodes.length <= 3 ? nodes.length : Math.ceil(nodes.length / 2);
    const botCount = nodes.length - topCount;
    nodes.forEach((node, idx) => {
      if (idx < topCount) {
        const spacing = W / (topCount + 1);
        positions.set(node.id, {
          x: spacing * (idx + 1),
          y: botCount > 0 ? 86 : H / 2,
        });
      } else {
        const bIdx = idx - topCount;
        const spacing = W / (botCount + 1);
        positions.set(node.id, {
          x: spacing * (bIdx + 1),
          y: 232,
        });
      }
    });
  }

  const effectiveEdges: VisualDiagramEdge[] =
    edges.length > 0
      ? edges
      : nodes.slice(0, -1).map((n, idx) => ({
          from: n.id,
          to: nodes[idx + 1].id,
        }));

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? nodes[0];

  return (
    <div className="space-y-2.5">
      <div className="rounded-xl bg-[#070b14] border border-white/8 p-2">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto block"
          xmlns="http://www.w3.org/2000/svg"
        >
          <defs>
            <marker
              id={`arrow-${artifact.id}`}
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill={accentHex} />
            </marker>
          </defs>

          {/* Subtle blueprint dot grid */}
          <pattern
            id={`grid-${artifact.id}`}
            width="24"
            height="24"
            patternUnits="userSpaceOnUse"
          >
            <circle cx="2" cy="2" r="0.8" fill="#1e293b" />
          </pattern>
          <rect width={W} height={H} fill={`url(#grid-${artifact.id})`} rx="10" />

          {/* Edges */}
          {effectiveEdges.map((edge, idx) => {
            const p1 = positions.get(edge.from);
            const p2 = positions.get(edge.to);
            if (!p1 || !p2) return null;
            const mx = (p1.x + p2.x) / 2;
            const my = (p1.y + p2.y) / 2 - (Math.abs(p1.y - p2.y) < 20 ? 18 : 0);
            const d = `M ${p1.x} ${p1.y} Q ${mx} ${my} ${p2.x} ${p2.y}`;
            return (
              <g key={`${edge.from}-${edge.to}-${idx}`}>
                <path
                  d={d}
                  fill="none"
                  stroke={accentHex}
                  strokeOpacity="0.65"
                  strokeWidth="2"
                  markerEnd={`url(#arrow-${artifact.id})`}
                />
                {edge.label && (
                  <text
                    x={mx}
                    y={my - 5}
                    textAnchor="middle"
                    fill="#94a3b8"
                    fontSize="10"
                    fontFamily="Plus Jakarta Sans, sans-serif"
                  >
                    {edge.label.slice(0, 20)}
                  </text>
                )}
              </g>
            );
          })}

          {/* Interactive Nodes */}
          {nodes.map((node, idx) => {
            const pos = positions.get(node.id);
            if (!pos) return null;
            const isSelected = selectedNode?.id === node.id;
            const boxW = 166;
            const boxH = 62;
            return (
              <g
                key={node.id}
                transform={`translate(${pos.x - boxW / 2}, ${pos.y - boxH / 2})`}
                className="cursor-pointer"
                onClick={() => setSelectedId(node.id)}
              >
                <rect
                  width={boxW}
                  height={boxH}
                  rx="12"
                  fill={isSelected ? '#132038' : '#0c1322'}
                  stroke={isSelected ? accentHex : '#334155'}
                  strokeWidth={isSelected ? 2 : 1.2}
                />
                <text
                  x="12"
                  y="24"
                  fill={accentHex}
                  fontSize="10"
                  fontWeight="700"
                  fontFamily="Plus Jakarta Sans, sans-serif"
                >
                  0{idx + 1}
                  {node.group ? ` · ${node.group.slice(0, 14)}` : ''}
                </text>
                <text
                  x="12"
                  y="44"
                  fill="#f8fafc"
                  fontSize="12.5"
                  fontWeight="600"
                  fontFamily="Plus Jakarta Sans, sans-serif"
                >
                  {node.label.slice(0, 20)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {selectedNode && (
        <div className="px-3.5 py-2.5 rounded-xl bg-[#0d1424] border border-white/10 space-y-1">
          <p className="text-xs font-semibold text-white">
            {selectedNode.label}
            {selectedNode.subtitle ? (
              <span className="font-normal text-slate-400">
                {' '}
                · {selectedNode.subtitle}
              </span>
            ) : null}
          </p>
          {selectedNode.detail && (
            <p className="text-xs text-slate-300 leading-relaxed">
              {selectedNode.detail}
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export const VisualRenderer: React.FC<VisualRendererProps> = ({
  artifact,
  paletteId,
  strings,
  compact = false,
  onExpand,
  onExplain,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const svgRef = useRef<SVGSVGElement | null>(null);

  const drawWrappedText = (
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    maxWidth: number,
    lineHeight: number,
    maxLines: number,
  ): number => {
    const words = text.trim().split(/\s+/);
    const lines: string[] = [];
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
        if (lines.length >= maxLines - 1) {
          break;
        }
      }
    }
    if (current && lines.length < maxLines) {
      lines.push(current);
    }

    lines.forEach((line, idx) => {
      let out = line;
      if (idx === maxLines - 1 && ctx.measureText(out).width > maxWidth) {
        while (out.length > 4 && ctx.measureText(`${out}…`).width > maxWidth) {
          out = out.slice(0, -1);
        }
        out = `${out}…`;
      }
      ctx.fillText(out, x, y + idx * lineHeight);
    });

    return y + lines.length * lineHeight;
  };

  const loadSvgImage = (svgMarkup: string): Promise<HTMLImageElement | null> =>
    new Promise((resolve) => {
      const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });

  const renderInfographicPosterPng = async (fileBase: string) => {
    const hasArtwork = Boolean(artifact.svgMarkup);
    const canvas = document.createElement('canvas');
    canvas.width = 1400;
    canvas.height = hasArtwork ? 1720 : 1220;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Dark obsidian studio background
    const bg = ctx.createLinearGradient(0, 0, 1400, canvas.height);
    bg.addColorStop(0, '#060a13');
    bg.addColorStop(1, '#0e1629');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 1400, canvas.height);

    // Subtle top accent line
    ctx.fillStyle = palette.accentCss;
    ctx.fillRect(64, 48, 72, 5);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 17px "Plus Jakarta Sans", sans-serif';
    ctx.fillText('VEER VISUAL INFOGRAPHIC', 64, 84);

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 38px "Plus Jakarta Sans", sans-serif';
    let curY = drawWrappedText(ctx, artifact.title, 64, 134, 1272, 46, 2);

    if (artifact.subtitle) {
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '400 20px "Plus Jakarta Sans", sans-serif';
      curY = drawWrappedText(ctx, artifact.subtitle, 64, curY + 4, 1272, 28, 2);
    }

    curY += 18;

    // 1. Embed Bespoke SVG Visual Artwork at the top of the poster!
    if (artifact.svgMarkup) {
      const artH = 520;
      ctx.fillStyle = '#070c18';
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(64, curY, 1272, artH, 20);
      ctx.fill();
      ctx.stroke();

      const img = await loadSvgImage(artifact.svgMarkup);
      if (img) {
        const pad = 16;
        const maxW = 1272 - pad * 2;
        const maxH = artH - pad * 2;
        const scale = Math.min(maxW / Math.max(1, img.width), maxH / Math.max(1, img.height));
        const dw = img.width * scale;
        const dh = img.height * scale;
        ctx.drawImage(
          img,
          64 + (1272 - dw) / 2,
          curY + (artH - dh) / 2,
          dw,
          dh,
        );
      }
      curY += artH + 24;
    }

    // 2. Hero Metric Spotlight Banner (word-wrapped — zero cut-off words!)
    if (artifact.heroMetric) {
      ctx.fillStyle = '#101a2e';
      ctx.strokeStyle = palette.accentCss;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(64, curY, 1272, 118, 18);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = palette.accentCss;
      ctx.font = '700 40px "Plus Jakarta Sans", sans-serif';
      ctx.fillText(artifact.heroMetric.value, 96, curY + 58);

      ctx.fillStyle = '#f8fafc';
      ctx.font = '600 20px "Plus Jakarta Sans", sans-serif';
      drawWrappedText(ctx, artifact.heroMetric.label, 96, curY + 90, 500, 26, 1);

      if (artifact.heroMetric.highlight) {
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '400 19px "Plus Jakarta Sans", sans-serif';
        drawWrappedText(ctx, artifact.heroMetric.highlight, 620, curY + 48, 684, 28, 3);
      }
      curY += 140;
    }

    // 3. KPI Cards with Mini Canvas Radial Gauges
    const kpis = artifact.kpis ?? [];
    if (kpis.length > 0) {
      const gap = 18;
      const cardW = (1272 - gap * (kpis.length - 1)) / kpis.length;
      kpis.forEach((kpi, idx) => {
        const x = 64 + idx * (cardW + gap);
        const kColor = idx === 0 ? palette.accentCss : CHART_COLORS[idx % CHART_COLORS.length];
        ctx.fillStyle = '#0d1526';
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(x, curY, cardW, 126, 16);
        ctx.fill();
        ctx.stroke();

        // Radial gauge ring in top-right of each KPI card
        const pct = inferPercentFromValue(kpi.value, kpi.percent);
        const gx = x + cardW - 42;
        const gy = curY + 46;
        ctx.beginPath();
        ctx.arc(gx, gy, 22, 0, Math.PI * 2);
        ctx.strokeStyle = '#1e293b';
        ctx.lineWidth = 5;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(gx, gy, 22, -Math.PI / 2, -Math.PI / 2 + (pct / 100) * Math.PI * 2);
        ctx.strokeStyle = kColor;
        ctx.lineWidth = 5;
        ctx.stroke();

        ctx.fillStyle = '#94a3b8';
        ctx.font = '500 16px "Plus Jakarta Sans", sans-serif';
        drawWrappedText(ctx, kpi.label, x + 20, curY + 32, cardW - 92, 22, 1);

        ctx.fillStyle = idx === 0 ? palette.accentCss : '#f8fafc';
        ctx.font = '700 28px "Plus Jakarta Sans", sans-serif';
        drawWrappedText(ctx, kpi.value, x + 20, curY + 72, cardW - 92, 30, 1);

        if (kpi.note) {
          ctx.fillStyle = '#94a3b8';
          ctx.font = '400 15px "Plus Jakarta Sans", sans-serif';
          drawWrappedText(ctx, kpi.note, x + 20, curY + 104, cardW - 40, 20, 1);
        }
      });
      curY += 148;
    }

    // 4. Left column: Donut Chart + Breakdown Bars | Right column: Wrapped Timeline Steps
    const bars = artifact.breakdownBars ?? [];
    const steps = artifact.steps ?? [];
    const leftW = bars.length > 0 && steps.length > 0 ? 580 : 1272;

    if (bars.length > 0) {
      // Draw real Donut Ring above bars
      const donutTotal = bars.reduce((s, b) => s + Math.max(1, b.percent), 0) || 1;
      const dcx = 64 + 92;
      const dcy = curY + 92;
      let startAng = -Math.PI / 2;
      bars.slice(0, 5).forEach((bar, idx) => {
        const sweep = (Math.max(1, bar.percent) / donutTotal) * Math.PI * 2;
        ctx.beginPath();
        ctx.arc(dcx, dcy, 68, startAng, startAng + Math.max(0.08, sweep - 0.04));
        ctx.strokeStyle = idx === 0 ? palette.accentCss : CHART_COLORS[idx % CHART_COLORS.length];
        ctx.lineWidth = 22;
        ctx.stroke();
        startAng += sweep;
      });
      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 22px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(bars[0].valueText.slice(0, 10), dcx, dcy + 6);
      ctx.textAlign = 'left';

      // Proportional bars beside/below donut
      let barY = curY + 8;
      const barStartX = 64 + 196;
      const barMaxW = leftW - 196;
      bars.slice(0, 5).forEach((bar, idx) => {
        const barColor = idx === 0 ? palette.accentCss : CHART_COLORS[idx % CHART_COLORS.length];
        ctx.fillStyle = '#e2e8f0';
        ctx.font = '600 17px "Plus Jakarta Sans", sans-serif';
        drawWrappedText(ctx, bar.label, barStartX, barY + 18, barMaxW - 110, 20, 1);

        ctx.fillStyle = barColor;
        ctx.font = '700 17px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(bar.valueText.slice(0, 16), barStartX + barMaxW, barY + 18);
        ctx.textAlign = 'left';

        ctx.fillStyle = '#1e293b';
        ctx.beginPath();
        ctx.roundRect(barStartX, barY + 28, barMaxW, 13, 6);
        ctx.fill();

        const fillW = Math.max(16, (bar.percent / 100) * barMaxW);
        ctx.fillStyle = barColor;
        ctx.beginPath();
        ctx.roundRect(barStartX, barY + 28, fillW, 13, 6);
        ctx.fill();

        barY += 62;
      });
    }

    if (steps.length > 0) {
      const startX = bars.length > 0 ? 684 : 64;
      const stepW = bars.length > 0 ? 652 : 1272;
      let stepY = curY;
      steps.slice(0, 5).forEach((step, idx) => {
        const cardH = 84;
        ctx.fillStyle = '#0d1526';
        ctx.strokeStyle = 'rgba(255,255,255,0.1)';
        ctx.beginPath();
        ctx.roundRect(startX, stepY, stepW, cardH, 12);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = palette.accentCss;
        ctx.font = '700 18px "Plus Jakarta Sans", sans-serif';
        ctx.fillText(`0${idx + 1}`, startX + 18, stepY + 32);

        ctx.fillStyle = '#f8fafc';
        ctx.font = '600 18px "Plus Jakarta Sans", sans-serif';
        drawWrappedText(ctx, step.title, startX + 56, stepY + 29, stepW - 76, 22, 1);

        ctx.fillStyle = '#cbd5e1';
        ctx.font = '400 15px "Plus Jakarta Sans", sans-serif';
        drawWrappedText(ctx, step.detail, startX + 56, stepY + 52, stepW - 76, 20, 2);

        stepY += cardH + 12;
      });
    }

    // 5. Bottom Key Takeaways (fully word-wrapped)
    const takeaways = artifact.keyTakeaways ?? [];
    if (takeaways.length > 0) {
      let ty = canvas.height - 154;
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 16px "Plus Jakarta Sans", sans-serif';
      ctx.fillText('KEY TAKEAWAYS', 64, ty);
      ty += 30;
      takeaways.slice(0, 3).forEach((t) => {
        ctx.fillStyle = '#e2e8f0';
        ctx.font = '400 17px "Plus Jakarta Sans", sans-serif';
        ty = drawWrappedText(ctx, `• ${t}`, 64, ty, 1272, 24, 2) + 6;
      });
    }

    const pngUrl = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = pngUrl;
    a.download = `${fileBase}-infographic.png`;
    a.click();
  };

  const handleDownloadPng = () => {
    const fileBase = artifact.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'veer-visual';

    if (artifact.kind === 'infographic') {
      renderInfographicPosterPng(fileBase);
      return;
    }

    // Rasterize either the AI SVG illustration or the interactive SVG chart/diagram
    let svgString = artifact.svgMarkup || '';
    if (!svgString && svgRef.current) {
      const serializer = new XMLSerializer();
      svgString = serializer.serializeToString(svgRef.current);
      if (!svgString.includes('xmlns=')) {
        svgString = svgString.replace(
          '<svg',
          '<svg xmlns="http://www.w3.org/2000/svg"',
        );
      }
    }

    if (!svgString) {
      const blob = new Blob([JSON.stringify(artifact, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${fileBase}.json`;
      a.click();
      URL.revokeObjectURL(url);
      return;
    }

    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1600;
      canvas.height = 1000;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#070b14';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const scale = Math.min(
          canvas.width / Math.max(1, img.width),
          canvas.height / Math.max(1, img.height),
        );
        const dw = img.width * scale;
        const dh = img.height * scale;
        ctx.drawImage(
          img,
          (canvas.width - dw) / 2,
          (canvas.height - dh) / 2,
          dw,
          dh,
        );
        const pngUrl = canvas.toDataURL('image/png');
        const a = document.createElement('a');
        a.href = pngUrl;
        a.download = `${fileBase}.png`;
        a.click();
      }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
  };

  return (
    <div className="rounded-2xl bg-[#0a101d] border border-white/12 overflow-hidden">
      {/* Quiet Unboxed Visual Header */}
      <div className="px-4 py-3 border-b border-white/8 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
            <KindIcon kind={artifact.kind} color={palette.accentCss} />
            <span>{kindLabel(artifact.kind, strings)}</span>
            {artifact.seriesLabel && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{artifact.seriesLabel}</span>
              </>
            )}
          </div>
          <h4 className="font-display text-sm sm:text-base font-semibold text-white leading-snug mt-0.5">
            {artifact.title}
          </h4>
          {artifact.subtitle && !compact && (
            <p className="text-xs text-slate-400 mt-0.5 leading-snug">
              {artifact.subtitle}
            </p>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {(artifact.kind === 'illustration' ||
            artifact.kind === 'chart' ||
            artifact.kind === 'diagram' ||
            artifact.kind === 'infographic') && (
            <button
              type="button"
              onClick={handleDownloadPng}
              className="min-h-[34px] min-w-[34px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 transition-colors flex items-center justify-center cursor-pointer"
              title={strings.downloadPng}
              aria-label={strings.downloadPng}
            >
              <Download className="w-3.5 h-3.5" />
            </button>
          )}
          {onExpand && (
            <button
              type="button"
              onClick={() => onExpand(artifact)}
              className="min-h-[34px] min-w-[34px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 transition-colors flex items-center justify-center cursor-pointer"
              title={strings.expandVisual}
              aria-label={strings.expandVisual}
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Rendered Visual Payload */}
      <div className="p-3.5 space-y-3">
        {artifact.kind === 'illustration' && artifact.svgMarkup && (
          <SafeSvgArtwork
            svgMarkup={artifact.svgMarkup}
            title={artifact.title}
            compact={compact}
          />
        )}

        {artifact.kind === 'chart' && (
          <InteractiveChartView
            artifact={artifact}
            accentHex={palette.accentCss}
            svgRef={svgRef}
          />
        )}

        {artifact.kind === 'diagram' && (
          <InteractiveDiagramView
            artifact={artifact}
            accentHex={palette.accentCss}
            svgRef={svgRef}
          />
        )}

        {artifact.kind === 'comparison' && artifact.comparisonRows && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2 text-xs font-semibold">
              <div className="px-3 py-2 rounded-lg bg-[#111b2e] border border-white/10 text-white truncate">
                {artifact.leftTitle || 'Option A'}
              </div>
              <div className="px-3 py-2 rounded-lg bg-[#161a26] border border-white/10 text-amber-200 truncate">
                {artifact.rightTitle || 'Option B'}
              </div>
            </div>
            <div className="space-y-2.5">
              {artifact.comparisonRows.map((row, idx) => (
                <div
                  key={`${row.metric}-${idx}`}
                  className="p-3 rounded-xl bg-[#0d1424] border border-white/8 space-y-2"
                >
                  <p className="text-xs font-medium text-slate-300">{row.metric}</p>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div className="space-y-1">
                      <p className="text-slate-100 font-medium tabular-nums">
                        {row.leftValue}
                      </p>
                      <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${row.leftScore}%`,
                            backgroundColor: palette.accentCss,
                          }}
                        />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <p className="text-slate-100 font-medium tabular-nums">
                        {row.rightValue}
                      </p>
                      <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-amber-400"
                          style={{ width: `${row.rightScore}%` }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
            {artifact.verdict && (
              <p className="text-xs text-slate-300 leading-relaxed px-1">
                {artifact.verdict}
              </p>
            )}
          </div>
        )}

        {artifact.kind === 'infographic' && (
          <div className="space-y-4">
            {/* 1. Bespoke Illustrated SVG Visual Centerpiece */}
            {artifact.svgMarkup && (
              <SafeSvgArtwork
                svgMarkup={artifact.svgMarkup}
                title={artifact.title}
                compact={compact}
                aspectClass="aspect-[800/420]"
              />
            )}

            {/* 2. Hero Metric Spotlight */}
            {artifact.heroMetric && (
              <div
                className="p-4 rounded-xl border border-white/12 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5"
                style={{
                  background: `linear-gradient(135deg, ${palette.secondaryHex}24 0%, #0b1222 72%)`,
                }}
              >
                <div className="min-w-0">
                  <p className="text-xs font-medium text-slate-300">
                    {artifact.heroMetric.label}
                  </p>
                  <p
                    className="font-display text-2xl sm:text-3xl font-bold tabular-nums tracking-tight mt-0.5"
                    style={{ color: palette.accentCss }}
                  >
                    {artifact.heroMetric.value}
                  </p>
                </div>
                {artifact.heroMetric.highlight && (
                  <p className="text-xs text-slate-200 leading-relaxed sm:max-w-[54%] sm:text-right">
                    {artifact.heroMetric.highlight}
                  </p>
                )}
              </div>
            )}

            {/* 3. Visual KPI Cards with Circular Radial Gauges */}
            {artifact.kpis && artifact.kpis.length > 0 && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {artifact.kpis.map((kpi, idx) => {
                  const kColor =
                    idx === 0
                      ? palette.accentCss
                      : CHART_COLORS[idx % CHART_COLORS.length];
                  const gaugePct = inferPercentFromValue(kpi.value, kpi.percent);
                  return (
                    <div
                      key={`${kpi.label}-${idx}`}
                      className="p-3 rounded-xl bg-[#0d1424] border border-white/8 flex flex-col justify-between gap-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1">
                            <p className="text-[11px] text-slate-400 truncate">
                              {kpi.label}
                            </p>
                            {kpi.trend === 'up' && (
                              <TrendingUp className="w-3 h-3 text-emerald-400 shrink-0" />
                            )}
                            {kpi.trend === 'down' && (
                              <TrendingDown className="w-3 h-3 text-rose-400 shrink-0" />
                            )}
                          </div>
                          <p
                            className="font-display text-base sm:text-lg font-bold tabular-nums mt-0.5 leading-tight"
                            style={{ color: idx === 0 ? palette.accentCss : '#f8fafc' }}
                          >
                            {kpi.value}
                          </p>
                        </div>
                        <MiniRadialGauge percent={gaugePct} color={kColor} />
                      </div>
                      {kpi.note && (
                        <p className="text-[11px] text-slate-400 line-clamp-1">
                          {kpi.note}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* 4. Interactive Multi-Segment Donut Chart + Visual Breakdown Bars */}
            {artifact.breakdownBars && artifact.breakdownBars.length > 0 && (
              <InfographicDonutAndBars
                bars={artifact.breakdownBars}
                accentHex={palette.accentCss}
                compact={compact}
              />
            )}

            {/* 5. Icon-Anchored Connected Visual Journey */}
            {artifact.steps && artifact.steps.length > 0 && (
              <div className="relative space-y-2.5">
                {artifact.steps.map((step, idx) => {
                  const isLast = idx === (artifact.steps?.length ?? 0) - 1;
                  const stepColor =
                    idx === 0
                      ? palette.accentCss
                      : CHART_COLORS[idx % CHART_COLORS.length];
                  return (
                    <div
                      key={`${step.title}-${idx}`}
                      className="relative flex items-stretch gap-3"
                    >
                      {/* Semantic Icon Node + Connecting Rail */}
                      <div className="flex flex-col items-center shrink-0 pt-1">
                        <div
                          className="w-8 h-8 rounded-xl flex items-center justify-center border"
                          style={{
                            borderColor: `${stepColor}66`,
                            backgroundColor: '#0c1528',
                          }}
                        >
                          <StepSemanticIcon icon={step.icon} color={stepColor} />
                        </div>
                        {!isLast && (
                          <div className="w-px flex-1 bg-white/12 mt-1.5" />
                        )}
                      </div>

                      <div className="flex-1 min-w-0 p-3 rounded-xl bg-[#0d1424] border border-white/8">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs sm:text-sm font-semibold text-white">
                            <span
                              className="tabular-nums mr-1.5"
                              style={{ color: stepColor }}
                            >
                              0{idx + 1}.
                            </span>
                            {step.title}
                          </p>
                          {step.metric && (
                            <span
                              className="text-[11px] font-semibold tabular-nums shrink-0"
                              style={{ color: stepColor }}
                            >
                              {step.metric}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-300 leading-relaxed mt-1">
                          {step.detail}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* 6. Editorial Key Takeaways */}
            {artifact.keyTakeaways && artifact.keyTakeaways.length > 0 && (
              <div className="pt-2.5 border-t border-white/10 space-y-1.5">
                {artifact.keyTakeaways.map((point, idx) => (
                  <div
                    key={idx}
                    className="flex items-start gap-2 text-xs text-slate-200 leading-relaxed"
                  >
                    <Check
                      className="w-3.5 h-3.5 shrink-0 mt-0.5"
                      style={{ color: palette.accentCss }}
                    />
                    <span>{point}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Caption & Optional Ask Veer Action */}
        {(artifact.summary || onExplain) && (
          <div className="pt-2 border-t border-white/8 flex items-center justify-between gap-3">
            {artifact.summary ? (
              <p className="text-xs text-slate-400 leading-relaxed line-clamp-2 flex-1">
                {artifact.summary}
              </p>
            ) : (
              <span />
            )}
            {onExplain && (
              <button
                type="button"
                onClick={() => onExplain(artifact)}
                className="min-h-[34px] px-2.5 rounded-lg bg-[#141f35] border border-white/12 text-xs font-medium text-slate-200 hover:text-white hover:border-white/25 flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Volume2 className="w-3.5 h-3.5" />
                <span>{strings.explainVisual}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
