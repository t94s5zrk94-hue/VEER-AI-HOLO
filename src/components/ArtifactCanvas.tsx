import React, { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  Loader2,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { triggerFileDownload } from './GeneratedFileCard';
import {
  CodeArtifact,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
} from '../types';
import { UIStrings } from '../i18n';
import { MarkdownMessage } from './MarkdownMessage';

interface ArtifactCanvasProps {
  artifact: CodeArtifact;
  allArtifacts: CodeArtifact[];
  paletteId: HologramPaletteId;
  strings: UIStrings;
  isBusy: boolean;
  onSelectArtifact: (art: CodeArtifact) => void;
  onIterateArtifact: (instruction: string) => void;
  onClose: () => void;
}

function getFileExtension(art: CodeArtifact): string {
  if (art.type === 'html') return 'html';
  if (art.type === 'svg') return 'svg';
  if (art.type === 'markdown') return 'md';
  const lang = art.language.toLowerCase();
  if (lang === 'python' || lang === 'py') return 'py';
  if (lang === 'typescript' || lang === 'ts') return 'ts';
  if (lang === 'tsx') return 'tsx';
  if (lang === 'javascript' || lang === 'js') return 'js';
  if (lang === 'css') return 'css';
  if (lang === 'json') return 'json';
  if (lang === 'sql') return 'sql';
  return 'txt';
}

export const ArtifactCanvas: React.FC<ArtifactCanvasProps> = ({
  artifact,
  allArtifacts,
  paletteId,
  strings,
  isBusy,
  onSelectArtifact,
  onIterateArtifact,
  onClose,
}) => {
  const canRenderPreview =
    artifact.type === 'html' ||
    artifact.type === 'svg' ||
    artifact.type === 'markdown';

  const [tab, setTab] = useState<'preview' | 'code'>(
    canRenderPreview ? 'preview' : 'code',
  );
  const [copied, setCopied] = useState(false);
  const [editPrompt, setEditPrompt] = useState('');
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);

  const palette = HOLOGRAM_PALETTES[paletteId];

  const effectiveTab = canRenderPreview ? tab : 'code';

  const srcDoc = useMemo(() => {
    if (artifact.type === 'html') return artifact.content;
    if (artifact.type === 'svg') {
      return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;background:#0b1220;overflow:auto;padding:16px;box-sizing:border-box}svg{max-width:100%;max-height:100%;height:auto}</style></head><body>${artifact.content}</body></html>`;
    }
    return '';
  }, [artifact]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(artifact.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownload = () => {
    setExportMenuOpen(false);
    const ext = getFileExtension(artifact);
    const safeName =
      artifact.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'veer-artifact';
    const blob = new Blob([artifact.content], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}-v${artifact.version}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportFormat = async (format: string) => {
    setExportMenuOpen(false);
    setExportingFormat(format);
    try {
      const res = await fetch('/api/files/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: artifact.title,
          format,
          content: artifact.content,
        }),
      });
      const data = (await res.json()) as { file?: Parameters<typeof triggerFileDownload>[0] };
      if (res.ok && data.file) {
        await triggerFileDownload(data.file);
      }
    } finally {
      setExportingFormat(null);
    }
  };

  const handleIterateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = editPrompt.trim();
    if (!cleaned || isBusy) return;
    setEditPrompt('');
    onIterateArtifact(cleaned);
  };

  const codeLines = useMemo(() => artifact.content.split('\n'), [artifact.content]);

  return (
    <section
      className="flex flex-col h-full bg-[#060a12] border-l border-white/10 overflow-hidden"
      aria-label={artifact.title}
    >
      {/* Artifact Top Bar */}
      <div className="px-4 py-2.5 border-b border-white/10 bg-[#080d17] flex items-center justify-between gap-2">
        <div className="min-w-0 flex items-center gap-2">
          <div
            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-white/6"
            style={{ color: palette.accentCss }}
          >
            {artifact.type === 'markdown' ? (
              <FileText className="w-4 h-4" />
            ) : (
              <Sparkles className="w-4 h-4" />
            )}
          </div>
          <div className="min-w-0">
            <h3 className="text-xs sm:text-sm font-semibold text-white truncate">
              {artifact.title}
            </h3>
            <p className="text-[11px] text-slate-400 truncate">
              {strings.artifactCanvasLabel} · {artifact.language.toUpperCase()} · v
              {artifact.version}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {canRenderPreview && (
            <div
              className="inline-flex items-center p-0.5 rounded-lg bg-[#0d1424] border border-white/10 mr-1"
              role="group"
            >
              <button
                type="button"
                onClick={() => setTab('preview')}
                style={
                  effectiveTab === 'preview'
                    ? { backgroundColor: palette.accentCss, color: '#030712' }
                    : undefined
                }
                className={`min-h-[30px] px-2.5 rounded-md text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                  effectiveTab === 'preview'
                    ? ''
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                <span>{strings.artifactPreview}</span>
              </button>
              <button
                type="button"
                onClick={() => setTab('code')}
                style={
                  effectiveTab === 'code'
                    ? { backgroundColor: palette.accentCss, color: '#030712' }
                    : undefined
                }
                className={`min-h-[30px] px-2.5 rounded-md text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                  effectiveTab === 'code'
                    ? ''
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                <span>{strings.artifactCode}</span>
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleCopy()}
            className="min-h-[34px] min-w-[34px] rounded-lg text-slate-300 hover:text-white hover:bg-white/8 flex items-center justify-center cursor-pointer"
            aria-label={strings.copyReply}
            title={copied ? strings.copiedLabel : strings.copyReply}
          >
            {copied ? (
              <Check className="w-4 h-4 text-emerald-400" />
            ) : (
              <Copy className="w-4 h-4" />
            )}
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setExportMenuOpen((p) => !p)}
              disabled={Boolean(exportingFormat)}
              className="min-h-[34px] px-2 rounded-lg text-slate-300 hover:text-white hover:bg-white/8 flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
              aria-label="Download artifact"
              title="Download / Export"
            >
              {exportingFormat ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <ChevronDown className="w-3 h-3" />
            </button>

            {exportMenuOpen && (
              <div className="absolute right-0 mt-1.5 w-44 rounded-xl bg-[#0c1424] border border-white/15 shadow-2xl py-1 z-30">
                <button
                  type="button"
                  onClick={handleDownload}
                  className="w-full px-3 py-2 text-left text-xs text-slate-100 hover:bg-white/10 cursor-pointer flex items-center justify-between"
                >
                  <span>Original (.{getFileExtension(artifact)})</span>
                </button>
                <div className="my-1 border-t border-white/10" />
                {[
                  { id: 'pdf', label: 'PDF (.pdf)' },
                  { id: 'docx', label: 'Word (.docx)' },
                  { id: 'xlsx', label: 'Excel (.xlsx)' },
                  { id: 'pptx', label: 'PowerPoint (.pptx)' },
                  { id: 'html', label: 'HTML (.html)' },
                  { id: 'txt', label: 'Text (.txt)' },
                  { id: 'zip', label: 'ZIP (.zip)' },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => void handleExportFormat(opt.id)}
                    className="w-full px-3 py-1.5 text-left text-xs text-slate-200 hover:bg-white/10 cursor-pointer"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            className="min-h-[34px] min-w-[34px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 flex items-center justify-center cursor-pointer"
            aria-label={strings.close}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Version Strip (when multiple artifacts exist in thread) */}
      {allArtifacts.length > 1 && (
        <div className="px-4 py-1.5 border-b border-white/8 bg-[#070c15] flex items-center gap-1.5 overflow-x-auto holo-scroll">
          {allArtifacts.map((item) => {
            const active = item.id === artifact.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectArtifact(item)}
                className={`min-h-[28px] px-2.5 rounded-md text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? 'bg-white/14 text-white'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-white/6'
                }`}
              >
                v{item.version} · {item.title}
              </button>
            );
          })}
        </div>
      )}

      {/* Artifact Viewport Body */}
      <div className="flex-1 min-h-0 overflow-hidden bg-[#050810]">
        {effectiveTab === 'preview' && (artifact.type === 'html' || artifact.type === 'svg') ? (
          <iframe
            key={`${artifact.id}-v${artifact.version}`}
            title={artifact.title}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            className="w-full h-full border-0 bg-white"
          />
        ) : effectiveTab === 'preview' && artifact.type === 'markdown' ? (
          <div className="h-full overflow-y-auto holo-scroll p-6 sm:p-8 bg-[#0a101d]">
            <div className="max-w-2xl mx-auto">
              <MarkdownMessage
                text={artifact.content}
                accentCss={palette.accentCss}
              />
            </div>
          </div>
        ) : (
          <div className="h-full overflow-auto holo-scroll p-4 font-mono text-xs leading-relaxed text-slate-100">
            <table className="w-full border-collapse">
              <tbody>
                {codeLines.map((line, i) => (
                  <tr key={i} className="hover:bg-white/[0.03]">
                    <td className="pr-4 text-right select-none text-slate-600 align-top w-10">
                      {i + 1}
                    </td>
                    <td className="whitespace-pre text-slate-100">{line}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Claude-Style Direct Artifact Iteration Bar */}
      <form
        onSubmit={handleIterateSubmit}
        className="px-3.5 py-2.5 border-t border-white/10 bg-[#080d17] flex items-center gap-2"
      >
        <input
          type="text"
          value={editPrompt}
          onChange={(e) => setEditPrompt(e.target.value)}
          disabled={isBusy}
          placeholder={strings.artifactIteratePlaceholder}
          className="flex-1 min-h-[40px] px-3.5 rounded-xl bg-[#0e1626] border border-white/10 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30 disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={!editPrompt.trim() || isBusy}
          style={{ backgroundColor: palette.accentCss, color: '#030712' }}
          className="min-h-[40px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-40"
        >
          <Send className="w-3.5 h-3.5" />
          <span>{strings.artifactUpdateBtn}</span>
        </button>
      </form>
    </section>
  );
};
