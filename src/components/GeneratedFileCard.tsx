import React, { useState } from 'react';
import {
  Archive,
  Check,
  Download,
  Eye,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Globe,
  Loader2,
  Presentation,
  X,
} from 'lucide-react';
import {
  GeneratedFileArtifact,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
} from '../types';
import { UIStrings } from '../i18n';

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function triggerFileDownload(file: GeneratedFileArtifact): Promise<boolean> {
  try {
    const res = await fetch(file.downloadUrl);
    if (!res.ok) {
      // Fallback for text-based files if server restarted
      if (file.textPreview) {
        const blob = new Blob([file.textPreview], {
          type: file.mimeType || 'text/plain;charset=utf-8',
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = file.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        return true;
      }
      return false;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return true;
  } catch {
    return false;
  }
}

export function getFormatMeta(format: string): {
  label: string;
  color: string;
  bg: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  const f = format.toLowerCase();
  if (f === 'pdf') {
    return { label: 'PDF', color: '#fb7185', bg: 'rgba(244,63,94,0.14)', Icon: FileText };
  }
  if (f === 'docx' || f === 'doc') {
    return { label: 'DOCX', color: '#60a5fa', bg: 'rgba(59,130,246,0.14)', Icon: FileText };
  }
  if (f === 'xlsx' || f === 'xls' || f === 'csv') {
    return {
      label: f.toUpperCase(),
      color: '#34d399',
      bg: 'rgba(16,185,129,0.14)',
      Icon: FileSpreadsheet,
    };
  }
  if (f === 'pptx' || f === 'ppt') {
    return { label: 'PPTX', color: '#fbbf24', bg: 'rgba(245,158,11,0.14)', Icon: Presentation };
  }
  if (f === 'zip') {
    return { label: 'ZIP', color: '#c084fc', bg: 'rgba(168,85,247,0.14)', Icon: Archive };
  }
  if (f === 'json') {
    return { label: 'JSON', color: '#22d3ee', bg: 'rgba(6,182,212,0.14)', Icon: FileJson };
  }
  if (f === 'html' || f === 'svg') {
    return {
      label: f.toUpperCase(),
      color: '#38bdf8',
      bg: 'rgba(56,189,248,0.14)',
      Icon: Globe,
    };
  }
  if (['md', 'txt'].includes(f)) {
    return {
      label: f.toUpperCase(),
      color: '#cbd5e1',
      bg: 'rgba(148,163,184,0.14)',
      Icon: FileText,
    };
  }
  return {
    label: f.toUpperCase(),
    color: '#38bdf8',
    bg: 'rgba(56,189,248,0.14)',
    Icon: FileCode2,
  };
}

interface GeneratedFileCardProps {
  file: GeneratedFileArtifact;
  paletteId: HologramPaletteId;
  strings: UIStrings;
  compact?: boolean;
  onPreview?: (file: GeneratedFileArtifact) => void;
}

export const GeneratedFileCard: React.FC<GeneratedFileCardProps> = ({
  file,
  paletteId,
  strings,
  compact = false,
  onPreview,
}) => {
  const [downloading, setDownloading] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const palette = HOLOGRAM_PALETTES[paletteId];
  const { label, color, bg, Icon } = getFormatMeta(file.format);

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    const ok = await triggerFileDownload(file);
    setDownloading(false);
    if (ok) {
      setDownloaded(true);
      setTimeout(() => setDownloaded(false), 2000);
    }
  };

  return (
    <div
      className={`rounded-xl bg-[#0b1220] border border-white/12 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 ${
        compact ? 'p-2.5' : 'p-3.5'
      }`}
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <div
          className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border border-white/10"
          style={{ backgroundColor: bg, color }}
        >
          <Icon className="w-5 h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="text-sm font-semibold text-white truncate">{file.filename}</p>
            <span
              className="px-1.5 py-0.5 rounded text-[10px] font-bold tracking-wide shrink-0"
              style={{ backgroundColor: bg, color }}
            >
              {label}
            </span>
          </div>
          <p className="text-[11px] text-slate-400 truncate mt-0.5">
            {formatFileSize(file.sizeBytes)}
            {file.summary ? ` · ${file.summary}` : ` · ${file.title}`}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0 w-full sm:w-auto justify-end">
        {file.previewable && onPreview && (
          <button
            type="button"
            onClick={() => onPreview(file)}
            className="min-h-[36px] px-3 rounded-lg bg-white/6 hover:bg-white/12 border border-white/10 text-xs font-medium text-slate-200 hover:text-white flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Eye className="w-3.5 h-3.5" />
            <span>{strings.previewFileBtn}</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => void handleDownload()}
          disabled={downloading}
          style={{ backgroundColor: palette.accentCss, color: '#030712' }}
          className="min-h-[36px] px-3.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer hover:brightness-110 transition-all disabled:opacity-60"
        >
          {downloading ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : downloaded ? (
            <Check className="w-3.5 h-3.5" />
          ) : (
            <Download className="w-3.5 h-3.5" />
          )}
          <span>{downloaded ? strings.copiedLabel.replace(/Copied/i, 'Saved') : strings.downloadFileBtn}</span>
        </button>
      </div>
    </div>
  );
};

interface FilePreviewModalProps {
  file: GeneratedFileArtifact | null;
  paletteId: HologramPaletteId;
  strings: UIStrings;
  onClose: () => void;
}

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  file,
  paletteId,
  strings,
  onClose,
}) => {
  const [downloading, setDownloading] = useState(false);
  if (!file) return null;

  const palette = HOLOGRAM_PALETTES[paletteId];
  const fmt = file.format.toLowerCase();
  const isIframeDoc = fmt === 'pdf' || fmt === 'html' || fmt === 'svg';

  const handleDownload = async () => {
    setDownloading(true);
    await triggerFileDownload(file);
    setDownloading(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={file.filename}
    >
      <div className="w-full max-w-4xl h-[86vh] rounded-2xl bg-[#070c16] border border-white/15 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-white/10 bg-[#0a101d] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm sm:text-base font-semibold text-white truncate">
              {file.filename}
            </h3>
            <p className="text-xs text-slate-400 truncate">
              {file.format.toUpperCase()} · {formatFileSize(file.sizeBytes)}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleDownload()}
              disabled={downloading}
              style={{ backgroundColor: palette.accentCss, color: '#030712' }}
              className="min-h-[38px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              {downloading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              <span>{strings.downloadFileBtn}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="min-h-[38px] min-w-[38px] rounded-xl bg-white/6 hover:bg-white/12 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer"
              aria-label={strings.close}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 bg-[#050810] overflow-hidden">
          {isIframeDoc ? (
            <iframe
              src={file.previewUrl}
              title={file.filename}
              className="w-full h-full border-0 bg-white"
            />
          ) : (
            <pre className="h-full overflow-auto holo-scroll p-5 text-xs sm:text-sm font-mono text-slate-100 whitespace-pre-wrap break-words leading-relaxed">
              {file.textPreview || 'Preview unavailable for this binary file — click Download above to open it.'}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};
