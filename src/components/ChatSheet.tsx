import React, { useEffect, useRef, useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  FolderDown,
  FolderKanban,
  Globe,
  Loader2,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelRightOpen,
  Paperclip,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Volume2,
  X,
  Zap,
} from 'lucide-react';
import {
  ChatAttachment,
  ChatMessage,
  ChatMode,
  ChatThread,
  CodeArtifact,
  GeneratedFileArtifact,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  ResponseStyle,
  VeerProject,
  VisualArtifact,
} from '../types';
import { UIStrings } from '../i18n';
import { VisualRenderer } from './VisualRenderer';
import { MarkdownMessage } from './MarkdownMessage';
import { ArtifactCanvas } from './ArtifactCanvas';
import { GeneratedFileCard } from './GeneratedFileCard';

interface ChatSheetProps {
  open: boolean;
  strings: UIStrings;
  messages: ChatMessage[];
  threads: ChatThread[];
  activeThreadId: string;
  chatMode: ChatMode;
  responseStyle: ResponseStyle;
  projects: VeerProject[];
  activeProject: VeerProject | null;
  activeArtifact: CodeArtifact | null;
  threadArtifacts: CodeArtifact[];
  paletteId: HologramPaletteId;
  isBusy: boolean;
  replayingId: string | null;
  exportingMsgId: string | null;
  onClose: () => void;
  onChangeMode: (mode: ChatMode) => void;
  onChangeResponseStyle: (style: ResponseStyle) => void;
  onOpenProjects: () => void;
  onOpenFileStudio: () => void;
  onOpenArtifact: (artifact: CodeArtifact | null) => void;
  onPromoteCodeToArtifact: (lang: string, code: string) => void;
  onSendMessage: (
    text: string,
    attachments?: ChatAttachment[],
    overrideMode?: ChatMode,
  ) => void;
  onReplayMessage: (msg: ChatMessage) => void;
  onRegenerateLast: () => void;
  onMakeVisualFromMessage: (msg: ChatMessage) => void;
  onExportMessageAsFile: (msg: ChatMessage, format: string) => void;
  onPreviewFile: (file: GeneratedFileArtifact) => void;
  onExpandVisual: (artifact: VisualArtifact) => void;
  onNewThread: () => void;
  onSelectThread: (threadId: string) => void;
  onDeleteThread: (threadId: string) => void;
  onClearMessages: () => void;
}

const MAX_ATTACHMENTS = 3;
const MAX_PDF_BYTES = 6 * 1024 * 1024;
const MAX_TEXT_BYTES = 180 * 1024;

function resizeImageToJpeg(file: File): Promise<{ dataBase64: string; previewUrl: string; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file'));
      img.onload = () => {
        const maxDim = 1400;
        let width = img.width;
        let height = img.height;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        const base64 = dataUrl.split(',')[1] || '';
        resolve({
          dataBase64: base64,
          previewUrl: dataUrl,
          sizeBytes: Math.round((base64.length * 3) / 4),
        });
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatModeLabel(mode: ChatMode, strings: UIStrings): string {
  if (mode === 'deep') return strings.modeDeep;
  if (mode === 'code') return strings.modeCode;
  if (mode === 'research') return strings.modeResearch;
  return strings.modeFast;
}

const ThinkingDisclosure: React.FC<{ thinking: string; label: string }> = ({
  thinking,
  label,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div className="mb-3 rounded-xl bg-[#0b1220] border border-white/8 overflow-hidden">
      <button
        type="button"
        onClick={() => setIsOpen((p) => !p)}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-xs font-medium text-slate-300 hover:text-white hover:bg-white/[0.03] transition-colors cursor-pointer"
      >
        <span className="flex items-center gap-1.5">
          <Brain className="w-3.5 h-3.5 text-amber-300/90" />
          <span>{label}</span>
        </span>
        {isOpen ? (
          <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
        )}
      </button>
      {isOpen && (
        <div className="px-3.5 pb-3 pt-1 border-t border-white/6 text-xs leading-relaxed text-slate-400 whitespace-pre-wrap max-h-60 overflow-y-auto holo-scroll">
          {thinking}
        </div>
      )}
    </div>
  );
};

export const ChatSheet: React.FC<ChatSheetProps> = ({
  open,
  strings,
  messages,
  threads,
  activeThreadId,
  chatMode,
  responseStyle,
  activeProject,
  activeArtifact,
  threadArtifacts,
  paletteId,
  isBusy,
  replayingId,
  exportingMsgId,
  onClose,
  onChangeMode,
  onChangeResponseStyle,
  onOpenProjects,
  onOpenFileStudio,
  onOpenArtifact,
  onPromoteCodeToArtifact,
  onSendMessage,
  onReplayMessage,
  onRegenerateLast,
  onMakeVisualFromMessage,
  onExportMessageAsFile,
  onPreviewFile,
  onExpandVisual,
  onNewThread,
  onSelectThread,
  onDeleteThread,
  onClearMessages,
}) => {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [openExportMenuMsgId, setOpenExportMenuMsgId] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const palette = HOLOGRAM_PALETTES[paletteId];

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [open, messages, isBusy]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 140)}px`;
    }
  }, [draft]);

  if (!open) return null;

  const activeThread = threads.find((t) => t.id === activeThreadId);
  const lastModelMsgIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'model') return i;
    }
    return -1;
  })();
  const hasUserMessage = messages.some((m) => m.role === 'user');
  const isSplitPaneOpen = Boolean(activeArtifact);

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setAttachError(null);

    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setAttachError(strings.maxAttachmentsMsg);
      return;
    }

    const picked = Array.from(fileList).slice(0, remaining);
    const added: ChatAttachment[] = [];

    for (const file of picked) {
      try {
        if (file.type.startsWith('image/')) {
          const resized = await resizeImageToJpeg(file);
          added.push({
            id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: file.name || 'photo.jpg',
            mimeType: 'image/jpeg',
            kind: 'image',
            dataBase64: resized.dataBase64,
            previewUrl: resized.previewUrl,
            sizeBytes: resized.sizeBytes,
          });
        } else if (
          file.type === 'application/pdf' ||
          file.name.toLowerCase().endsWith('.pdf')
        ) {
          if (file.size > MAX_PDF_BYTES) {
            setAttachError(strings.fileTooLargeMsg);
            continue;
          }
          const base64 = await readFileAsBase64(file);
          added.push({
            id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: file.name,
            mimeType: 'application/pdf',
            kind: 'pdf',
            dataBase64: base64,
            sizeBytes: file.size,
          });
        } else {
          if (file.size > MAX_TEXT_BYTES) {
            setAttachError(strings.fileTooLargeMsg);
            continue;
          }
          const textContent = await file.text();
          added.push({
            id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: file.name,
            mimeType: file.type || 'text/plain',
            kind: 'text',
            textContent: textContent.slice(0, 60000),
            sizeBytes: file.size,
          });
        }
      } catch {
        setAttachError(strings.fileTooLargeMsg);
      }
    }

    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added].slice(0, MAX_ATTACHMENTS));
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleaned = draft.trim();
    if ((!cleaned && attachments.length === 0) || isBusy) return;
    const promptText =
      cleaned ||
      (attachments[0]?.kind === 'image'
        ? 'Analyze this image in detail and explain everything important.'
        : 'Read and analyze the attached file clearly.');
    const toSend = [...attachments];
    setDraft('');
    setAttachments([]);
    setAttachError(null);
    onSendMessage(promptText, toSend.length > 0 ? toSend : undefined, chatMode);
  };

  const handleCopyMessage = async (msg: ChatMessage) => {
    try {
      await navigator.clipboard.writeText(msg.text);
      setCopiedMsgId(msg.id);
      setTimeout(() => {
        setCopiedMsgId((prev) => (prev === msg.id ? null : prev));
      }, 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleExportMarkdown = () => {
    if (messages.length === 0) return;
    const title = activeThread?.title || strings.chatTitle;
    const md = [
      `# ${title}`,
      '',
      ...messages.map(
        (m) =>
          `## ${m.role === 'user' ? 'You' : 'Veer AI'}\n\n${m.text}\n`,
      ),
    ].join('\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `veer-chat-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const modeButtons: Array<{
    id: ChatMode;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: 'fast', label: strings.modeFast, icon: <Zap className="w-3.5 h-3.5" /> },
    { id: 'deep', label: strings.modeDeep, icon: <Brain className="w-3.5 h-3.5" /> },
    { id: 'code', label: strings.modeCode, icon: <Code2 className="w-3.5 h-3.5" /> },
    { id: 'research', label: strings.modeResearch, icon: <Globe className="w-3.5 h-3.5" /> },
  ];

  const styleOptions: Array<{ id: ResponseStyle; label: string }> = [
    { id: 'normal', label: strings.styleNormal },
    { id: 'concise', label: strings.styleConcise },
    { id: 'explanatory', label: strings.styleExplanatory },
    { id: 'formal', label: strings.styleFormal },
  ];

  return (
    <div
      className="fixed inset-0 z-30 flex items-end sm:items-center justify-center bg-black/75"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`w-full flex flex-col bg-[#080d16] border border-white/12 shadow-2xl shadow-black overflow-hidden transition-all duration-150 ${
          expanded
            ? 'h-[100dvh] max-w-none rounded-none border-0'
            : isSplitPaneOpen
              ? 'h-[92dvh] sm:h-[90dvh] max-w-[1380px] rounded-t-3xl sm:rounded-2xl'
              : 'h-[88dvh] sm:h-[86dvh] max-w-[960px] rounded-t-3xl sm:rounded-2xl'
        }`}
        role="dialog"
        aria-modal="true"
        aria-label={strings.chatTitle}
      >
        {/* Top Workspace Header */}
        <div className="px-3.5 sm:px-5 py-2.5 border-b border-white/10 flex items-center justify-between gap-2 bg-[#070b13]">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen((p) => !p)}
              className={`min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center transition-colors cursor-pointer shrink-0 ${
                sidebarOpen
                  ? 'bg-white/12 text-white'
                  : 'text-slate-300 hover:text-white hover:bg-white/8'
              }`}
              aria-label={strings.chatHistory}
              title={strings.chatHistory}
            >
              <PanelLeft className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <h2 className="font-display text-sm sm:text-base font-semibold text-white truncate">
                {activeThread?.title || strings.chatTitle}
              </h2>
              <p className="text-[11px] text-slate-400 truncate">
                Veer AI · {formatModeLabel(chatMode, strings)}
                {activeProject ? ` · ${activeProject.name}` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* Universal File Studio Trigger */}
            <button
              type="button"
              onClick={onOpenFileStudio}
              className="min-h-[40px] px-2.5 sm:px-3 rounded-xl text-xs font-medium bg-white/5 border border-white/10 text-slate-200 hover:bg-white/10 hover:text-white transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              title={strings.fileStudioTitle}
            >
              <FolderDown
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: palette.accentCss }}
              />
              <span className="hidden md:inline">{strings.fileStudio}</span>
            </button>

            {/* Claude-Style Projects Trigger */}
            <button
              type="button"
              onClick={onOpenProjects}
              className={`min-h-[40px] px-2.5 sm:px-3 rounded-xl text-xs font-medium transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer border ${
                activeProject
                  ? 'bg-white/10 border-white/25 text-white'
                  : 'bg-white/5 border-white/10 text-slate-200 hover:bg-white/10'
              }`}
            >
              <FolderKanban
                className="w-3.5 h-3.5 shrink-0"
                style={activeProject ? { color: palette.accentCss } : undefined}
              />
              <span className="max-w-[110px] truncate hidden sm:inline">
                {activeProject ? activeProject.name : strings.generalWorkspace}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                onNewThread();
                setSidebarOpen(false);
              }}
              className="min-h-[40px] px-2.5 sm:px-3 rounded-xl text-xs font-medium text-slate-100 bg-white/8 hover:bg-white/14 transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="hidden md:inline">{strings.newChat}</span>
            </button>

            {threadArtifacts.length > 0 && !activeArtifact && (
              <button
                type="button"
                onClick={() => onOpenArtifact(threadArtifacts[threadArtifacts.length - 1])}
                style={{ color: palette.accentCss }}
                className="min-h-[40px] px-2.5 rounded-xl bg-white/6 hover:bg-white/12 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <PanelRightOpen className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{strings.artifactOpenBtn}</span>
              </button>
            )}

            {messages.length > 0 && (
              <button
                type="button"
                onClick={handleExportMarkdown}
                className="min-h-[40px] min-w-[40px] rounded-xl text-slate-400 hover:text-white hover:bg-white/8 transition-colors flex items-center justify-center cursor-pointer"
                aria-label={strings.exportChat}
                title={strings.exportChat}
              >
                <Download className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={() => setExpanded((p) => !p)}
              className="hidden sm:flex min-h-[40px] min-w-[40px] rounded-xl text-slate-400 hover:text-white hover:bg-white/8 transition-colors items-center justify-center cursor-pointer"
              aria-label={expanded ? strings.compactChat : strings.expandChat}
              title={expanded ? strings.compactChat : strings.expandChat}
            >
              {expanded ? (
                <Minimize2 className="w-4 h-4" />
              ) : (
                <Maximize2 className="w-4 h-4" />
              )}
            </button>

            <button
              type="button"
              onClick={onClose}
              className="min-h-[40px] min-w-[40px] rounded-xl text-slate-400 hover:text-white hover:bg-white/8 transition-colors flex items-center justify-center cursor-pointer"
              aria-label={strings.close}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Intelligence Mode Switcher + Writing Style Bar */}
        <div className="px-3.5 sm:px-5 py-2 border-b border-white/8 bg-[#090f1b] flex flex-wrap items-center justify-between gap-2">
          <div
            className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#060a12] border border-white/8 overflow-x-auto holo-scroll max-w-full"
            role="group"
            aria-label="Intelligence Mode"
          >
            {modeButtons.map((btn) => {
              const active = chatMode === btn.id;
              return (
                <button
                  key={btn.id}
                  type="button"
                  onClick={() => onChangeMode(btn.id)}
                  style={
                    active
                      ? { backgroundColor: palette.accentCss, color: '#030712' }
                      : undefined
                  }
                  className={`min-h-[32px] px-2.5 sm:px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? ''
                      : 'text-slate-300 hover:text-white hover:bg-white/6'
                  }`}
                >
                  {btn.icon}
                  <span>{btn.label}</span>
                </button>
              );
            })}
          </div>

          {/* Claude Response Style Selector */}
          <div className="flex items-center gap-1.5">
            <div
              className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-[#060a12] border border-white/8"
              role="group"
              aria-label="Writing Style"
            >
              {styleOptions.map((opt) => {
                const active = responseStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onChangeResponseStyle(opt.id)}
                    className={`min-h-[30px] px-2 rounded-md text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                      active
                        ? 'bg-white/14 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {messages.length > 0 && (
              <button
                type="button"
                onClick={onClearMessages}
                className="min-h-[32px] px-2 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-100 hover:bg-white/6 transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                title={strings.clearChat}
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span className="hidden md:inline">{strings.clearChat}</span>
              </button>
            )}
          </div>
        </div>

        {/* Workspace Body: Thread Sidebar + Conversation Stream + Split-Pane Artifact Canvas */}
        <div className="flex-1 min-h-0 flex relative overflow-hidden">
          {sidebarOpen && (
            <aside className="absolute sm:static inset-y-0 left-0 z-20 w-[250px] bg-[#070b13] border-r border-white/10 flex flex-col shrink-0 shadow-2xl sm:shadow-none">
              <div className="px-3.5 py-2.5 border-b border-white/8 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-300">
                  {strings.chatHistory} ({threads.length})
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onNewThread();
                    setSidebarOpen(false);
                  }}
                  style={{ color: palette.accentCss }}
                  className="text-xs font-medium hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{strings.newChat}</span>
                </button>
              </div>
              <div className="flex-1 overflow-y-auto holo-scroll p-2 space-y-1">
                {threads.length === 0 ? (
                  <p className="text-xs text-slate-500 px-2 py-4">
                    {strings.noThreadsYet}
                  </p>
                ) : (
                  threads.map((thread) => {
                    const isActive = thread.id === activeThreadId;
                    return (
                      <div
                        key={thread.id}
                        className={`group flex items-center gap-1 rounded-xl transition-colors ${
                          isActive
                            ? 'bg-white/10 text-white'
                            : 'text-slate-300 hover:bg-white/6 hover:text-white'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onSelectThread(thread.id);
                            if (window.innerWidth < 640) setSidebarOpen(false);
                          }}
                          className="flex-1 min-w-0 text-left px-3 py-2.5 cursor-pointer"
                        >
                          <p className="text-xs font-medium truncate">
                            {thread.title}
                          </p>
                          <p className="text-[10px] text-slate-400 mt-0.5 truncate">
                            {formatModeLabel(thread.mode, strings)} ·{' '}
                            {thread.messages.length} msgs
                          </p>
                        </button>
                        {threads.length > 1 && (
                          <button
                            type="button"
                            onClick={() => onDeleteThread(thread.id)}
                            aria-label={strings.deleteThread}
                            className="min-h-[34px] min-w-[34px] mr-1 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-white/6 flex items-center justify-center cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </aside>
          )}

          {/* Left Pane: Conversation Stream + Composer */}
          <div
            className={`flex-1 min-w-0 flex flex-col min-h-0 ${
              isSplitPaneOpen ? 'lg:w-1/2' : 'w-full'
            }`}
          >
            <div
              ref={listRef}
              className="flex-1 overflow-y-auto holo-scroll px-4 sm:px-6 py-4 space-y-4"
            >
              {messages.map((msg, idx) => {
                const isUser = msg.role === 'user';
                const isLatestModel =
                  !isUser && idx === lastModelMsgIndex && hasUserMessage;
                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`${
                        isUser
                          ? 'max-w-[88%] sm:max-w-[80%] bg-slate-100 text-slate-950 rounded-2xl rounded-br-md px-4 py-3'
                          : 'w-full sm:max-w-[95%] bg-[#101828] text-slate-100 border border-white/8 rounded-2xl rounded-bl-md px-4 sm:px-5 py-3.5'
                      }`}
                    >
                      {/* User Attachments */}
                      {isUser && msg.attachments && msg.attachments.length > 0 && (
                        <div className="mb-2.5 flex flex-wrap gap-2">
                          {msg.attachments.map((att) =>
                            att.kind === 'image' && att.previewUrl ? (
                              <img
                                key={att.id}
                                src={att.previewUrl}
                                alt={att.name}
                                className="w-28 h-24 object-cover rounded-xl border border-slate-300"
                              />
                            ) : (
                              <div
                                key={att.id}
                                className="px-2.5 py-1.5 rounded-lg bg-slate-200 text-slate-800 text-xs font-medium flex items-center gap-1.5"
                              >
                                {att.kind === 'pdf' ? (
                                  <FileText className="w-3.5 h-3.5 shrink-0" />
                                ) : (
                                  <FileCode2 className="w-3.5 h-3.5 shrink-0" />
                                )}
                                <span className="truncate max-w-[160px]">
                                  {att.name}
                                </span>
                              </div>
                            ),
                          )}
                        </div>
                      )}

                      {isUser ? (
                        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
                          {msg.text}
                        </p>
                      ) : (
                        <>
                          {/* Quiet inline mode/tool attribution */}
                          {(msg.mode || (msg.usedTools && msg.usedTools.length > 0)) && (
                            <div className="mb-2 text-[11px] text-slate-400 flex flex-wrap items-center gap-1.5">
                              {msg.mode && (
                                <span
                                  style={{ color: palette.accentCss }}
                                  className="font-medium"
                                >
                                  {formatModeLabel(msg.mode, strings)}
                                </span>
                              )}
                              {msg.usedTools && msg.usedTools.length > 0 && (
                                <>
                                  {msg.mode && <span aria-hidden="true">·</span>}
                                  <span className="truncate">
                                    {msg.usedTools.slice(0, 3).join(', ')}
                                  </span>
                                </>
                              )}
                            </div>
                          )}

                          {/* Claude-Style Collapsible Extended Thinking */}
                          {msg.thinking && (
                            <ThinkingDisclosure
                              thinking={msg.thinking}
                              label={strings.thoughtProcessLabel}
                            />
                          )}

                          <MarkdownMessage
                            text={msg.text}
                            accentCss={palette.accentCss}
                            onOpenAsArtifact={onPromoteCodeToArtifact}
                          />

                          {/* Claude-Style Inline Clickable Artifact Card */}
                          {msg.artifact && (
                            <button
                              type="button"
                              onClick={() => onOpenArtifact(msg.artifact!)}
                              className={`mt-3 w-full p-3 rounded-xl border text-left flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                                activeArtifact?.id === msg.artifact.id
                                  ? 'bg-[#162238] border-white/25'
                                  : 'bg-[#0b1220] border-white/10 hover:border-white/25 hover:bg-[#111c30]'
                              }`}
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                <div
                                  className="w-9 h-9 rounded-lg bg-white/8 flex items-center justify-center shrink-0"
                                  style={{ color: palette.accentCss }}
                                >
                                  {msg.artifact.type === 'markdown' ? (
                                    <FileText className="w-4 h-4" />
                                  ) : (
                                    <Code2 className="w-4 h-4" />
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <p className="text-sm font-semibold text-white truncate">
                                    {msg.artifact.title}
                                  </p>
                                  <p className="text-[11px] text-slate-400 truncate">
                                    {strings.artifactCanvasLabel} ·{' '}
                                    {msg.artifact.language.toUpperCase()} · v
                                    {msg.artifact.version}
                                  </p>
                                </div>
                              </div>
                              <span
                                style={{ color: palette.accentCss }}
                                className="text-xs font-semibold flex items-center gap-1 shrink-0"
                              >
                                <PanelRightOpen className="w-3.5 h-3.5" />
                                <span>{strings.artifactOpenBtn}</span>
                              </span>
                            </button>
                          )}

                          {/* Generated Downloadable Files (PDF, DOCX, XLSX, PPTX, ZIP, Code, etc.) */}
                          {msg.generatedFiles && msg.generatedFiles.length > 0 && (
                            <div className="mt-3 space-y-2">
                              {msg.generatedFiles.map((file) => (
                                <GeneratedFileCard
                                  key={file.id}
                                  file={file}
                                  paletteId={paletteId}
                                  strings={strings}
                                  onPreview={onPreviewFile}
                                />
                              ))}
                            </div>
                          )}
                        </>
                      )}

                      {/* Inline Rendered Visual */}
                      {!isUser && msg.visual && (
                        <div className="mt-3.5">
                          <VisualRenderer
                            artifact={msg.visual}
                            paletteId={paletteId}
                            strings={strings}
                            compact
                            onExpand={onExpandVisual}
                          />
                        </div>
                      )}

                      {/* Live Verified Sources */}
                      {!isUser && msg.sources && msg.sources.length > 0 && (
                        <div className="mt-3 pt-2.5 border-t border-white/8 space-y-1.5">
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                            {strings.sourcesLabel}
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {msg.sources.slice(0, 5).map((src, sIdx) => (
                              <a
                                key={`${src.url}-${sIdx}`}
                                href={src.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 max-w-full px-2.5 py-1 rounded-lg bg-[#090f1b] border border-white/10 text-[11px] text-slate-300 hover:text-white hover:border-white/25 transition-colors"
                              >
                                <ExternalLink className="w-3 h-3 shrink-0" />
                                <span className="truncate max-w-[220px]">
                                  {src.source || src.title}
                                </span>
                              </a>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Flagship Message Action Toolbar */}
                      {!isUser && (
                        <div className="mt-3 pt-2 border-t border-white/8 flex flex-wrap items-center justify-between gap-1">
                          <div className="flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleCopyMessage(msg)}
                              className="min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/8 transition-colors flex items-center gap-1.5 cursor-pointer"
                            >
                              {copiedMsgId === msg.id ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                              <span>
                                {copiedMsgId === msg.id
                                  ? strings.copiedLabel
                                  : strings.copyReply}
                              </span>
                            </button>

                            <button
                              type="button"
                              onClick={() => onReplayMessage(msg)}
                              disabled={replayingId === msg.id}
                              className="min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/8 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                            >
                              {replayingId === msg.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Volume2 className="w-3.5 h-3.5" />
                              )}
                              <span>{strings.replayAudio}</span>
                            </button>

                            {!msg.visual && hasUserMessage && (
                              <button
                                type="button"
                                onClick={() => onMakeVisualFromMessage(msg)}
                                disabled={isBusy}
                                className="min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/8 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              >
                                <Sparkles className="w-3.5 h-3.5" />
                                <span>{strings.makeVisual}</span>
                              </button>
                            )}

                            {/* 1-Click Export Any Message to PDF / Word / Excel / PPT / HTML / CSV / JSON / TXT */}
                            <div className="relative">
                              <button
                                type="button"
                                onClick={() =>
                                  setOpenExportMenuMsgId((prev) =>
                                    prev === msg.id ? null : msg.id,
                                  )
                                }
                                disabled={exportingMsgId === msg.id}
                                className="min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/8 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              >
                                {exportingMsgId === msg.id ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Download className="w-3.5 h-3.5" />
                                )}
                                <span>{strings.exportAsBtn}</span>
                                <ChevronDown className="w-3 h-3 opacity-70" />
                              </button>

                              {openExportMenuMsgId === msg.id && (
                                <div className="absolute left-0 bottom-full mb-1.5 w-44 rounded-xl bg-[#0c1424] border border-white/15 shadow-2xl py-1 z-30">
                                  {[
                                    { id: 'pdf', label: 'PDF (.pdf)' },
                                    { id: 'docx', label: 'Word (.docx)' },
                                    { id: 'xlsx', label: 'Excel (.xlsx)' },
                                    { id: 'pptx', label: 'PowerPoint (.pptx)' },
                                    { id: 'html', label: 'HTML (.html)' },
                                    { id: 'csv', label: 'CSV (.csv)' },
                                    { id: 'json', label: 'JSON (.json)' },
                                    { id: 'md', label: 'Markdown (.md)' },
                                    { id: 'txt', label: 'Plain Text (.txt)' },
                                  ].map((opt) => (
                                    <button
                                      key={opt.id}
                                      type="button"
                                      onClick={() => {
                                        setOpenExportMenuMsgId(null);
                                        onExportMessageAsFile(msg, opt.id);
                                      }}
                                      className="w-full px-3 py-1.5 text-left text-xs text-slate-200 hover:bg-white/10 cursor-pointer flex items-center justify-between"
                                    >
                                      <span>{opt.label}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>

                          {isLatestModel && (
                            <button
                              type="button"
                              onClick={onRegenerateLast}
                              disabled={isBusy}
                              className="min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/8 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>{strings.regenerate}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {!hasUserMessage && !isBusy && (
                <div className="pt-1 space-y-2.5">
                  <p className="text-xs text-slate-400 px-0.5">
                    {strings.attachmentsHint}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {strings.starterPrompts.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        disabled={isBusy}
                        onClick={() => onSendMessage(prompt, undefined, chatMode)}
                        className="min-h-[48px] px-4 py-3 text-left rounded-xl bg-[#0e1626] border border-white/10 text-sm text-slate-200 hover:border-white/25 hover:text-white transition-colors cursor-pointer disabled:opacity-60"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {isBusy && (
                <div className="flex items-start">
                  <div className="rounded-2xl rounded-bl-md px-4 py-3 bg-[#101828] border border-white/8 text-sm text-slate-300 flex items-center gap-2.5">
                    <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
                    <span>
                      {formatModeLabel(chatMode, strings)} · {strings.thinking}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Multimodal Composer Footer */}
            <form
              onSubmit={handleSubmit}
              className="px-3.5 sm:px-5 py-3 border-t border-white/10 bg-[#070b13] space-y-2"
            >
              {attachError && (
                <p className="text-xs text-rose-300 px-1">{attachError}</p>
              )}

              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="flex items-center gap-2 pl-2 pr-1.5 py-1.5 rounded-xl bg-[#11192a] border border-white/12 text-xs text-slate-200"
                    >
                      {att.kind === 'image' && att.previewUrl ? (
                        <img
                          src={att.previewUrl}
                          alt={att.name}
                          className="w-8 h-8 rounded-lg object-cover shrink-0"
                        />
                      ) : att.kind === 'pdf' ? (
                        <FileText className="w-4 h-4 text-amber-300 shrink-0" />
                      ) : (
                        <FileCode2 className="w-4 h-4 text-sky-300 shrink-0" />
                      )}
                      <div className="min-w-0 max-w-[140px]">
                        <p className="truncate font-medium">{att.name}</p>
                        <p className="text-[10px] text-slate-400">
                          {formatBytes(att.sizeBytes)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setAttachments((prev) =>
                            prev.filter((item) => item.id !== att.id),
                          )
                        }
                        className="min-h-[28px] min-w-[28px] rounded-lg text-slate-400 hover:text-white hover:bg-white/10 flex items-center justify-center cursor-pointer"
                        aria-label="Remove attachment"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-end gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/*,.pdf,.txt,.md,.csv,.json,.js,.ts,.tsx,.jsx,.py,.html,.css,.sql,.xml"
                  className="hidden"
                  onChange={(e) => void handleFilesSelected(e.target.files)}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isBusy || attachments.length >= MAX_ATTACHMENTS}
                  className="min-h-[46px] min-w-[46px] rounded-xl bg-[#111827] border border-white/10 text-slate-300 hover:text-white hover:border-white/25 flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 transition-colors"
                  aria-label={strings.attachFile}
                  title={strings.attachFile}
                >
                  <Paperclip className="w-4 h-4" />
                </button>

                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSubmit();
                    }
                  }}
                  placeholder={strings.chatPlaceholder}
                  disabled={isBusy}
                  className="flex-1 min-h-[46px] max-h-[140px] py-3 px-4 rounded-xl bg-[#111827] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30 disabled:opacity-60 resize-none leading-snug"
                />

                <button
                  type="submit"
                  disabled={(!draft.trim() && attachments.length === 0) || isBusy}
                  style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                  className="min-h-[46px] px-4 rounded-xl text-sm font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 transition-opacity"
                >
                  <Send className="w-4 h-4" />
                  <span className="hidden sm:inline">{strings.send}</span>
                </button>
              </div>
            </form>
          </div>

          {/* Right Split-Pane: Claude Live Artifacts Canvas (side-by-side on desktop, full overlay on mobile) */}
          {activeArtifact && (
            <div className="absolute inset-0 z-20 lg:static lg:z-auto lg:w-1/2 lg:min-w-[440px] h-full">
              <ArtifactCanvas
                artifact={activeArtifact}
                allArtifacts={threadArtifacts}
                paletteId={paletteId}
                strings={strings}
                isBusy={isBusy}
                onSelectArtifact={(art) => onOpenArtifact(art)}
                onIterateArtifact={(instruction) =>
                  onSendMessage(instruction, undefined, 'code')
                }
                onClose={() => onOpenArtifact(null)}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
