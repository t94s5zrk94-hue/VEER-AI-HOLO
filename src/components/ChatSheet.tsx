import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Box,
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
  Laptop,
  Layers,
  Loader2,
  MapPin,
  MessageSquare,
  Mic,
  MicOff,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  Paperclip,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Square,
  SquarePen,
  Sun,
  Trash2,
  UserCheck,
  Volume2,
  X,
  Zap,
} from 'lucide-react';
import {
  AppLanguage,
  AssistantState,
  ChatAttachment,
  ChatMessage,
  ChatMode,
  ChatThread,
  CodeArtifact,
  CustomVoiceProfile,
  GeneratedFileArtifact,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  ResponseStyle,
  UserLocation,
  VeerProject,
  VisualArtifact,
} from '../types';
import { UIStrings } from '../i18n';
import { VisualRenderer } from './VisualRenderer';
import { MarkdownMessage } from './MarkdownMessage';
import { ArtifactCanvas } from './ArtifactCanvas';
import { GeneratedFileCard } from './GeneratedFileCard';

export interface ChatSheetProps {
  open: boolean;
  strings: UIStrings;
  language: AppLanguage;
  theme: 'light' | 'dark';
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
  assistantState: AssistantState;
  isLiveActive: boolean;
  audioSuspended: boolean;
  liveSubtitle: string;
  toolActivityLabel: string | null;
  errorBanner: string | null;
  isBusy: boolean;
  replayingId: string | null;
  exportingMsgId: string | null;
  customVoice: CustomVoiceProfile | null;
  userLocation: UserLocation | null;
  onToggleTheme: () => void;
  onChangeLanguage: (lang: AppLanguage) => void;
  onDismissError: () => void;
  onToggleVoice: () => void;
  onSwitchToHologram: () => void;
  onOpenMyVoice: () => void;
  onOpenKnowledgeHub: () => void;
  onOpenVisualStudio: () => void;
  onOpenLocation: () => void;
  onOpenCompanion: () => void;
  onStopGeneration: () => void;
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

function resizeImageToJpeg(
  file: File,
): Promise<{ dataBase64: string; previewUrl: string; sizeBytes: number }> {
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

const EvoMark: React.FC<{ size?: 'sm' | 'md' | 'lg' }> = ({ size = 'md' }) => {
  const dims =
    size === 'sm'
      ? 'w-7 h-7 rounded-full'
      : size === 'lg'
        ? 'w-11 h-11 rounded-2xl'
        : 'w-7 h-7 rounded-lg';
  const iconSize = size === 'lg' ? 22 : 15;
  return (
    <span
      className={`${dims} inline-flex items-center justify-center bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 shrink-0 select-none`}
      aria-hidden="true"
    >
      <svg
        width={iconSize}
        height={iconSize}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 3L4.5 7.5v9L12 21l7.5-4.5v-9L12 3z" />
        <path d="M12 12l7.5-4.5" />
        <path d="M12 12v9" />
        <path d="M12 12L4.5 7.5" />
      </svg>
    </span>
  );
};

const ThinkingDisclosure: React.FC<{ thinking: string; label: string }> = ({
  thinking,
  label,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div className="mb-3 rounded-xl bg-neutral-50 dark:bg-white/[0.04] border border-neutral-200/80 dark:border-white/[0.08] overflow-hidden">
      <button
        type="button"
        onClick={() => setIsOpen((p) => !p)}
        className="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-xs font-medium text-neutral-600 dark:text-neutral-300 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100/70 dark:hover:bg-white/[0.04] transition-colors cursor-pointer"
      >
        <span className="flex items-center gap-2">
          <Brain className="w-3.5 h-3.5 text-neutral-500 dark:text-neutral-400" />
          <span>{label}</span>
        </span>
        {isOpen ? (
          <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-neutral-400" />
        )}
      </button>
      {isOpen && (
        <div className="px-3.5 pb-3 pt-2 border-t border-neutral-200/70 dark:border-white/[0.06] text-xs leading-relaxed text-neutral-600 dark:text-neutral-400 whitespace-pre-wrap max-h-60 overflow-y-auto holo-scroll">
          {thinking}
        </div>
      )}
    </div>
  );
};

export const ChatSheet: React.FC<ChatSheetProps> = ({
  open,
  strings,
  language,
  theme,
  messages,
  threads,
  activeThreadId,
  chatMode,
  responseStyle,
  activeProject,
  activeArtifact,
  threadArtifacts,
  paletteId,
  assistantState,
  isLiveActive,
  audioSuspended,
  liveSubtitle,
  toolActivityLabel,
  errorBanner,
  isBusy,
  replayingId,
  exportingMsgId,
  customVoice,
  userLocation,
  onToggleTheme,
  onChangeLanguage,
  onDismissError,
  onToggleVoice,
  onSwitchToHologram,
  onOpenMyVoice,
  onOpenKnowledgeHub,
  onOpenVisualStudio,
  onOpenLocation,
  onOpenCompanion,
  onStopGeneration,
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
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [openExportMenuMsgId, setOpenExportMenuMsgId] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const settingsMenuRef = useRef<HTMLDivElement | null>(null);

  const palette = HOLOGRAM_PALETTES[paletteId];

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [open, messages, isBusy, toolActivityLabel]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 180)}px`;
    }
  }, [draft]);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  // Close popovers on outside click or Escape
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (
        modeMenuOpen &&
        modeMenuRef.current &&
        !modeMenuRef.current.contains(e.target as Node)
      ) {
        setModeMenuOpen(false);
      }
      if (
        settingsMenuOpen &&
        settingsMenuRef.current &&
        !settingsMenuRef.current.contains(e.target as Node)
      ) {
        setSettingsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModeMenuOpen(false);
        setSettingsMenuOpen(false);
        setOpenExportMenuMsgId(null);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modeMenuOpen, settingsMenuOpen]);

  const filteredThreads = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter((t) => {
      if (t.title.toLowerCase().includes(q)) return true;
      return t.messages.some((m) => m.text.toLowerCase().includes(q));
    });
  }, [threads, searchQuery]);

  if (!open) return null;

  const activeThread = threads.find((t) => t.id === activeThreadId);
  const lastModelMsgIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'model') return i;
    }
    return -1;
  })();
  const hasUserMessage = messages.some((m) => m.role === 'user');
  const isEmptyConversation = messages.length === 0;
  const isSplitPaneOpen = Boolean(activeArtifact);
  const isVoiceConnecting = assistantState === 'connecting';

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
    const title = activeThread?.title || 'EVO Conversation';
    const md = [
      `# ${title}`,
      '',
      ...messages.map(
        (m) => `## ${m.role === 'user' ? 'You' : 'EVO'}\n\n${m.text}\n`,
      ),
    ].join('\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `evo-chat-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const modeOptions: Array<{
    id: ChatMode;
    label: string;
    description: string;
    icon: React.ReactNode;
  }> = [
    {
      id: 'fast',
      label: strings.modeFast,
      description: 'Everyday questions and fast replies',
      icon: <Zap className="w-4 h-4" />,
    },
    {
      id: 'deep',
      label: strings.modeDeep,
      description: 'Extended reasoning for complex problems',
      icon: <Brain className="w-4 h-4" />,
    },
    {
      id: 'code',
      label: strings.modeCode,
      description: 'Software engineering and live code artifacts',
      icon: <Code2 className="w-4 h-4" />,
    },
    {
      id: 'research',
      label: strings.modeResearch,
      description: 'Web-grounded synthesis with verified sources',
      icon: <Globe className="w-4 h-4" />,
    },
  ];

  const styleOptions: Array<{ id: ResponseStyle; label: string }> = [
    { id: 'normal', label: strings.styleNormal },
    { id: 'concise', label: strings.styleConcise },
    { id: 'explanatory', label: strings.styleExplanatory },
    { id: 'formal', label: strings.styleFormal },
  ];

  const workingStatusText = (() => {
    if (toolActivityLabel) {
      const lower = toolActivityLabel.toLowerCase();
      if (lower.includes('search') || lower.includes('web')) {
        return `Searching (${toolActivityLabel})...`;
      }
      return `Using tool: ${toolActivityLabel}...`;
    }
    if (isBusy) {
      if (chatMode === 'research') return 'Searching...';
      if (chatMode === 'deep') return 'EVO is thinking...';
      return 'EVO is thinking...';
    }
    if (assistantState === 'connecting') return 'Connecting voice...';
    if (assistantState === 'speaking') return 'EVO is speaking...';
    if (assistantState === 'listening') return 'Listening...';
    return null;
  })();

  const headerStatusText = (() => {
    if (toolActivityLabel) return `Using ${toolActivityLabel}`;
    if (isBusy) return 'Thinking';
    if (assistantState === 'connecting') return 'Connecting voice';
    if (assistantState === 'listening') return 'Voice listening';
    if (assistantState === 'speaking') return 'Voice speaking';
    if (assistantState === 'error') return 'Attention needed';
    return 'Ready';
  })();

  const isStatusLive =
    isBusy ||
    Boolean(toolActivityLabel) ||
    isLiveActive ||
    assistantState === 'connecting' ||
    assistantState === 'speaking';

  const suggestionCards = [
    {
      id: 'ask',
      title: 'Ask a Question',
      subtitle: 'Get clear answers with real-world examples',
      icon: <MessageSquare className="w-4 h-4" />,
      action: () => {
        onChangeMode('fast');
        onSendMessage(
          strings.starterPrompts[0] ||
            'Explain how modern AI systems combine reasoning with real-time tools.',
          undefined,
          'fast',
        );
      },
    },
    {
      id: 'code',
      title: 'Write or Develop Code',
      subtitle: 'Generate clean code and interactive artifacts',
      icon: <Code2 className="w-4 h-4" />,
      action: () => {
        onChangeMode('code');
        onSendMessage(
          'Design a clean TypeScript helper with clear types, edge-case handling, and usage examples.',
          undefined,
          'code',
        );
      },
    },
    {
      id: 'project',
      title: 'Analyze a Project',
      subtitle: activeProject
        ? `Continue working in ${activeProject.name}`
        : 'Attach project instructions and reference docs',
      icon: <FolderKanban className="w-4 h-4" />,
      action: () => {
        if (activeProject) {
          onSendMessage(
            `Review the current project "${activeProject.name}" and summarize key next steps.`,
            undefined,
            chatMode,
          );
        } else {
          onOpenProjects();
        }
      },
    },
    {
      id: 'voice',
      title: 'Use Voice Assistant',
      subtitle: isLiveActive
        ? 'Voice session is currently active'
        : 'Start real-time voice conversation with EVO',
      icon: <Mic className="w-4 h-4" />,
      action: () => {
        onToggleVoice();
      },
    },
  ];

  const closeSidebarOnMobile = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setSidebarOpen(false);
    }
  };

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-white dark:bg-[#212121] text-neutral-900 dark:text-[#ececec]">
      {/* Mobile Sidebar Backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/45 lg:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* =================================================================== */}
      {/* LEFT SIDEBAR (~260px expanded, smoothly collapsible)                 */}
      {/* =================================================================== */}
      <aside
        className={`fixed lg:static inset-y-0 left-0 z-40 flex flex-col shrink-0 bg-[#f9f9f9] dark:bg-[#171717] border-r border-neutral-200/80 dark:border-white/[0.08] transition-[transform,width] duration-200 ease-out overflow-hidden ${
          sidebarOpen
            ? 'w-[260px] translate-x-0'
            : 'w-[260px] -translate-x-full lg:w-0 lg:translate-x-0 lg:border-r-0'
        }`}
        aria-label="Conversation sidebar"
      >
        <div className="w-[260px] h-full flex flex-col">
          {/* Sidebar TOP: Brand + Collapse + New Chat + Search Conversations */}
          <div className="p-3 space-y-1.5 shrink-0">
            <div className="flex items-center justify-between gap-2 px-1.5 py-1">
              <div className="flex items-center gap-2.5 min-w-0">
                <EvoMark size="md" />
                <span className="font-display text-[15px] font-semibold tracking-tight text-neutral-950 dark:text-white whitespace-nowrap">
                  EVO
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSidebarOpen(false)}
                className="min-h-[36px] min-w-[36px] rounded-lg text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-200/70 dark:hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer"
                aria-label="Collapse sidebar"
                title="Collapse sidebar"
              >
                <PanelLeftClose className="w-4 h-4" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                onNewThread();
                closeSidebarOnMobile();
              }}
              className="w-full min-h-[40px] px-3 rounded-lg text-sm font-medium text-neutral-800 dark:text-neutral-100 hover:bg-neutral-200/75 dark:hover:bg-white/[0.08] flex items-center gap-2.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              <SquarePen className="w-4 h-4 text-neutral-600 dark:text-neutral-300 shrink-0" />
              <span>{strings.newChat || 'New Chat'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setSearchOpen((prev) => {
                  const next = !prev;
                  if (!next) setSearchQuery('');
                  return next;
                });
              }}
              className={`w-full min-h-[40px] px-3 rounded-lg text-sm font-medium flex items-center gap-2.5 transition-colors cursor-pointer whitespace-nowrap ${
                searchOpen
                  ? 'bg-neutral-200/80 dark:bg-white/[0.1] text-neutral-950 dark:text-white'
                  : 'text-neutral-700 dark:text-neutral-200 hover:bg-neutral-200/75 dark:hover:bg-white/[0.08]'
              }`}
            >
              <Search className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />
              <span>Search Conversations</span>
            </button>

            {searchOpen && (
              <div className="pt-1">
                <div className="relative flex items-center">
                  <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 pointer-events-none" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter chats..."
                    className="w-full h-9 pl-8 pr-8 rounded-lg bg-white dark:bg-[#212121] border border-neutral-200 dark:border-white/10 text-xs text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-400 focus:outline-none focus:border-neutral-400 dark:focus:border-white/25"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2 p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-white cursor-pointer"
                      aria-label="Clear search"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Sidebar MIDDLE: Conversation History + Workspace Tools */}
          <div className="flex-1 min-h-0 overflow-y-auto holo-scroll px-3 py-1 space-y-5">
            {/* Recent Conversations */}
            <div>
              <p className="px-2.5 pb-1.5 text-xs font-medium text-neutral-500 dark:text-neutral-400">
                Recent
              </p>
              <div className="space-y-0.5">
                {filteredThreads.length === 0 ? (
                  <p className="px-2.5 py-3 text-xs text-neutral-500 dark:text-neutral-400">
                    {searchQuery ? 'No matching conversations.' : strings.noThreadsYet}
                  </p>
                ) : (
                  filteredThreads.map((thread) => {
                    const isActive = thread.id === activeThreadId;
                    return (
                      <div
                        key={thread.id}
                        className={`group flex items-center gap-1 rounded-lg transition-colors ${
                          isActive
                            ? 'bg-neutral-200/85 dark:bg-white/[0.1] text-neutral-950 dark:text-white'
                            : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-white'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onSelectThread(thread.id);
                            closeSidebarOnMobile();
                          }}
                          className="flex-1 min-w-0 text-left px-2.5 py-2 cursor-pointer"
                        >
                          <p className="text-[13px] font-medium truncate leading-snug">
                            {thread.title}
                          </p>
                        </button>
                        {threads.length > 1 && (
                          <button
                            type="button"
                            onClick={() => onDeleteThread(thread.id)}
                            aria-label={strings.deleteThread}
                            title={strings.deleteThread}
                            className="opacity-0 group-hover:opacity-100 focus:opacity-100 min-h-[30px] min-w-[30px] mr-1 rounded-md text-neutral-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-neutral-300/50 dark:hover:bg-white/[0.08] flex items-center justify-center transition-opacity cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Existing EVO Workspace Capabilities */}
            <div>
              <p className="px-2.5 pb-1.5 text-xs font-medium text-neutral-500 dark:text-neutral-400">
                Workspace
              </p>
              <div className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => {
                    onOpenProjects();
                    closeSidebarOnMobile();
                  }}
                  className="w-full min-h-[38px] px-2.5 rounded-lg text-[13px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-white flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <FolderKanban className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />
                  <span className="truncate">
                    {activeProject ? activeProject.name : 'Projects'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onOpenFileStudio();
                    closeSidebarOnMobile();
                  }}
                  className="w-full min-h-[38px] px-2.5 rounded-lg text-[13px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-white flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <FolderDown className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />
                  <span className="truncate">{strings.fileStudio}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onOpenVisualStudio();
                    closeSidebarOnMobile();
                  }}
                  className="w-full min-h-[38px] px-2.5 rounded-lg text-[13px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-white flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <Layers className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />
                  <span className="truncate">{strings.visualStudio}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onOpenKnowledgeHub();
                    closeSidebarOnMobile();
                  }}
                  className="w-full min-h-[38px] px-2.5 rounded-lg text-[13px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-white flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <Globe className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />
                  <span className="truncate">{strings.liveHub}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onOpenCompanion();
                    closeSidebarOnMobile();
                  }}
                  className="w-full min-h-[38px] px-2.5 rounded-lg text-[13px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-white flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <Laptop className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />
                  <span className="truncate">Local Companion</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onSwitchToHologram();
                    closeSidebarOnMobile();
                  }}
                  className="w-full min-h-[38px] px-2.5 rounded-lg text-[13px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-white/[0.06] hover:text-neutral-950 dark:hover:text-white flex items-center gap-2.5 transition-colors cursor-pointer"
                >
                  <Box className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />
                  <span className="truncate">3D Hologram Mode</span>
                </button>
              </div>
            </div>
          </div>

          {/* Sidebar BOTTOM: Theme Toggle + User/Settings Popover */}
          <div
            ref={settingsMenuRef}
            className="relative p-3 border-t border-neutral-200/80 dark:border-white/[0.08] shrink-0 space-y-1"
          >
            {settingsMenuOpen && (
              <div className="absolute bottom-full left-3 right-3 mb-2 rounded-xl bg-white dark:bg-[#2a2a2a] border border-neutral-200 dark:border-white/12 shadow-xl p-2 space-y-2 z-50">
                {/* Language Switcher */}
                <div className="px-2 py-1">
                  <p className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400 mb-1.5">
                    Language
                  </p>
                  <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg bg-neutral-100 dark:bg-[#1f1f1f]">
                    {(
                      [
                        { code: 'en', label: 'EN' },
                        { code: 'hi', label: 'हिं' },
                        { code: 'gu', label: 'ગુજ' },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.code}
                        type="button"
                        onClick={() => onChangeLanguage(item.code)}
                        className={`min-h-[30px] rounded-md text-xs font-medium transition-colors cursor-pointer ${
                          language === item.code
                            ? 'bg-white dark:bg-[#383838] text-neutral-950 dark:text-white shadow-xs'
                            : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Writing Style */}
                <div className="px-2 py-1">
                  <p className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400 mb-1.5">
                    Response Style
                  </p>
                  <div className="grid grid-cols-2 gap-1">
                    {styleOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangeResponseStyle(opt.id)}
                        className={`min-h-[30px] px-2 rounded-md text-xs font-medium text-left transition-colors cursor-pointer ${
                          responseStyle === opt.id
                            ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
                            : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-white/[0.08]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="border-t border-neutral-200/80 dark:border-white/10 pt-1 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsMenuOpen(false);
                      onOpenMyVoice();
                    }}
                    className="w-full min-h-[34px] px-2.5 rounded-lg text-xs text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center gap-2 cursor-pointer"
                  >
                    <UserCheck className="w-3.5 h-3.5 text-neutral-500 dark:text-neutral-400 shrink-0" />
                    <span className="truncate">
                      {customVoice ? customVoice.label : strings.myVoice}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setSettingsMenuOpen(false);
                      onOpenLocation();
                    }}
                    className="w-full min-h-[34px] px-2.5 rounded-lg text-xs text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center gap-2 cursor-pointer"
                  >
                    <MapPin className="w-3.5 h-3.5 text-neutral-500 dark:text-neutral-400 shrink-0" />
                    <span className="truncate">
                      {userLocation?.city || userLocation?.area || strings.locationLabel}
                    </span>
                  </button>

                  {messages.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setSettingsMenuOpen(false);
                          handleExportMarkdown();
                        }}
                        className="w-full min-h-[34px] px-2.5 rounded-lg text-xs text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center gap-2 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-neutral-500 dark:text-neutral-400 shrink-0" />
                        <span>{strings.exportChat}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setSettingsMenuOpen(false);
                          onClearMessages();
                        }}
                        className="w-full min-h-[34px] px-2.5 rounded-lg text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 flex items-center gap-2 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>{strings.clearChat}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-1">
              <button
                type="button"
                onClick={() => setSettingsMenuOpen((p) => !p)}
                className="flex-1 min-w-0 min-h-[42px] px-2.5 rounded-lg hover:bg-neutral-200/75 dark:hover:bg-white/[0.08] flex items-center gap-2.5 transition-colors cursor-pointer"
              >
                <span className="w-7 h-7 rounded-full bg-neutral-200 dark:bg-white/12 text-neutral-800 dark:text-neutral-100 text-xs font-semibold flex items-center justify-center shrink-0">
                  E
                </span>
                <div className="min-w-0 text-left flex-1">
                  <p className="text-[13px] font-medium text-neutral-900 dark:text-neutral-100 truncate">
                    EVO Workspace
                  </p>
                  <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                    Settings · {language.toUpperCase()}
                  </p>
                </div>
                <Settings className="w-4 h-4 text-neutral-400 shrink-0" />
              </button>

              <button
                type="button"
                onClick={onToggleTheme}
                className="min-h-[42px] min-w-[42px] rounded-lg text-neutral-600 dark:text-neutral-300 hover:text-neutral-950 dark:hover:text-white hover:bg-neutral-200/75 dark:hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0"
                aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
              >
                {theme === 'dark' ? (
                  <Sun className="w-4 h-4" />
                ) : (
                  <Moon className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* =================================================================== */}
      {/* MAIN CHAT WORKSPACE                                                  */}
      {/* =================================================================== */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0 relative">
        {/* Lightweight Top Header */}
        <header className="h-14 px-3 sm:px-4 flex items-center justify-between gap-3 border-b border-neutral-200/70 dark:border-white/[0.06] bg-white/95 dark:bg-[#212121]/95 shrink-0">
          {/* Left: Sidebar expand + Model/Mode Selector + Conversation title */}
          <div className="flex items-center gap-1.5 min-w-0">
            {!sidebarOpen && (
              <>
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  className="min-h-[38px] min-w-[38px] rounded-lg text-neutral-600 dark:text-neutral-300 hover:text-neutral-950 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0"
                  aria-label="Open sidebar"
                  title="Open sidebar"
                >
                  <PanelLeftOpen className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={onNewThread}
                  className="min-h-[38px] min-w-[38px] rounded-lg text-neutral-600 dark:text-neutral-300 hover:text-neutral-950 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0"
                  aria-label={strings.newChat || 'New Chat'}
                  title={strings.newChat || 'New Chat'}
                >
                  <SquarePen className="w-4 h-4" />
                </button>
              </>
            )}

            {/* Model / Mode Selector Dropdown */}
            <div ref={modeMenuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setModeMenuOpen((p) => !p)}
                className="min-h-[38px] px-2.5 rounded-lg hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                aria-expanded={modeMenuOpen}
                aria-haspopup="menu"
              >
                <span className="font-display text-[15px] font-semibold text-neutral-950 dark:text-white">
                  EVO
                </span>
                <span className="text-sm text-neutral-500 dark:text-neutral-400">
                  {formatModeLabel(chatMode, strings)}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
              </button>

              {modeMenuOpen && (
                <div
                  role="menu"
                  className="absolute left-0 top-full mt-1.5 w-72 rounded-xl bg-white dark:bg-[#2a2a2a] border border-neutral-200 dark:border-white/12 shadow-xl p-1.5 z-50"
                >
                  {modeOptions.map((opt) => {
                    const active = chatMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onChangeMode(opt.id);
                          setModeMenuOpen(false);
                        }}
                        className={`w-full px-3 py-2.5 rounded-lg text-left flex items-start justify-between gap-2.5 transition-colors cursor-pointer ${
                          active
                            ? 'bg-neutral-100 dark:bg-white/[0.08]'
                            : 'hover:bg-neutral-50 dark:hover:bg-white/[0.05]'
                        }`}
                      >
                        <div className="flex items-start gap-2.5 min-w-0">
                          <span className="mt-0.5 text-neutral-600 dark:text-neutral-300 shrink-0">
                            {opt.icon}
                          </span>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-neutral-900 dark:text-white">
                              {opt.label}
                            </p>
                            <p className="text-xs text-neutral-500 dark:text-neutral-400 leading-snug">
                              {opt.description}
                            </p>
                          </div>
                        </div>
                        {active && (
                          <Check className="w-4 h-4 text-neutral-900 dark:text-white mt-0.5 shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {!isEmptyConversation && activeThread?.title && (
              <div className="hidden md:flex items-center gap-2 min-w-0 ml-1">
                <span className="text-neutral-300 dark:text-neutral-600" aria-hidden="true">
                  /
                </span>
                <span className="text-sm text-neutral-600 dark:text-neutral-300 truncate max-w-[260px]">
                  {activeThread.title}
                </span>
              </div>
            )}
          </div>

          {/* Right: Real Status Indicator + Artifact / Hologram Controls */}
          <div className="flex items-center gap-2 shrink-0">
            {/* Real Connection / Working Status */}
            <div className="hidden sm:flex items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400 whitespace-nowrap">
              {isStatusLive && (
                <span
                  className={`w-2 h-2 rounded-full ${
                    assistantState === 'error'
                      ? 'bg-rose-500'
                      : isLiveActive
                        ? 'bg-emerald-500'
                        : 'bg-sky-500'
                  }`}
                  aria-hidden="true"
                />
              )}
              <span>{headerStatusText}</span>
            </div>

            {threadArtifacts.length > 0 && !activeArtifact && (
              <button
                type="button"
                onClick={() =>
                  onOpenArtifact(threadArtifacts[threadArtifacts.length - 1])
                }
                className="min-h-[36px] px-2.5 rounded-lg border border-neutral-200 dark:border-white/12 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              >
                <PanelRightOpen className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{strings.artifactOpenBtn}</span>
              </button>
            )}

            <button
              type="button"
              onClick={onSwitchToHologram}
              className="min-h-[36px] px-2.5 rounded-lg border border-neutral-200 dark:border-white/12 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/[0.08] flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              title="Open 3D Hologram Stage"
            >
              <Box className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Hologram</span>
            </button>
          </div>
        </header>

        {/* Workspace Content + Optional Split-Pane Artifact Canvas */}
        <div className="flex-1 min-h-0 flex relative overflow-hidden">
          <div
            className={`flex-1 min-w-0 flex flex-col min-h-0 ${
              isSplitPaneOpen ? 'lg:w-[54%]' : 'w-full'
            }`}
          >
            {/* Error Banner (Real API / Mic Errors Only) */}
            {errorBanner && (
              <div className="w-full max-w-[850px] mx-auto px-4 pt-3 shrink-0">
                <div
                  role="alert"
                  className="px-4 py-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-500/30 text-xs sm:text-sm text-rose-800 dark:text-rose-100 flex items-center justify-between gap-3"
                >
                  <span className="leading-snug">Task failed: {errorBanner}</span>
                  <button
                    type="button"
                    onClick={onDismissError}
                    className="px-2 py-1 text-xs font-medium text-rose-700 dark:text-rose-200 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {strings.close}
                  </button>
                </div>
              </div>
            )}

            {/* Main Scroll Area: Empty Welcome State OR Conversational Messages */}
            <div
              ref={listRef}
              className="flex-1 min-h-0 overflow-y-auto holo-scroll"
            >
              {isEmptyConversation && !isBusy ? (
                /* ========================================================= */
                /* CHAT EMPTY STATE                                          */
                /* ========================================================= */
                <div className="min-h-full flex flex-col items-center justify-center px-4 py-10">
                  <div className="w-full max-w-[720px] flex flex-col items-center text-center">
                    <div className="mb-5">
                      <EvoMark size="lg" />
                    </div>
                    <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-neutral-950 dark:text-white text-balance">
                      How can I help you today?
                    </h1>
                    <p className="mt-2.5 text-sm sm:text-[15px] text-neutral-500 dark:text-neutral-400 max-w-lg leading-relaxed">
                      Ask EVO anything. Explore ideas, solve problems, and build
                      something great.
                    </p>

                    <div className="mt-8 w-full grid grid-cols-1 sm:grid-cols-2 gap-3 text-left">
                      {suggestionCards.map((card) => (
                        <button
                          key={card.id}
                          type="button"
                          onClick={card.action}
                          disabled={isBusy}
                          className="group p-4 rounded-2xl bg-neutral-50/80 dark:bg-[#2a2a2a]/70 hover:bg-neutral-100 dark:hover:bg-[#323232] border border-neutral-200/80 dark:border-white/[0.08] transition-colors text-left flex items-start gap-3 cursor-pointer disabled:opacity-50"
                        >
                          <span className="mt-0.5 w-8 h-8 rounded-lg bg-white dark:bg-[#212121] border border-neutral-200/80 dark:border-white/10 text-neutral-700 dark:text-neutral-200 flex items-center justify-center shrink-0">
                            {card.icon}
                          </span>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-neutral-900 dark:text-white">
                              {card.title}
                            </p>
                            <p className="mt-0.5 text-xs text-neutral-500 dark:text-neutral-400 leading-relaxed">
                              {card.subtitle}
                            </p>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                /* ========================================================= */
                /* CONVERSATION MESSAGE STREAM                               */
                /* ========================================================= */
                <div className="w-full max-w-[780px] mx-auto px-4 sm:px-6 py-6 space-y-6">
                  {messages.map((msg, idx) => {
                    const isUser = msg.role === 'user';
                    const isLatestModel =
                      !isUser && idx === lastModelMsgIndex && hasUserMessage;

                    if (isUser) {
                      return (
                        <div key={msg.id} className="flex justify-end">
                          <div className="max-w-[85%] sm:max-w-[74%] rounded-3xl px-4 py-2.5 bg-neutral-100 dark:bg-[#2f2f2f] text-neutral-900 dark:text-[#ececec]">
                            {msg.attachments && msg.attachments.length > 0 && (
                              <div className="mb-2.5 flex flex-wrap gap-2">
                                {msg.attachments.map((att) =>
                                  att.kind === 'image' && att.previewUrl ? (
                                    <img
                                      key={att.id}
                                      src={att.previewUrl}
                                      alt={att.name}
                                      referrerPolicy="no-referrer"
                                      className="w-28 h-24 object-cover rounded-xl border border-neutral-200 dark:border-white/10"
                                    />
                                  ) : (
                                    <div
                                      key={att.id}
                                      className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#212121] border border-neutral-200 dark:border-white/10 text-xs font-medium text-neutral-800 dark:text-neutral-200 flex items-center gap-1.5"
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
                            <p className="text-[15px] leading-relaxed whitespace-pre-wrap break-words">
                              {msg.text}
                            </p>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div key={msg.id} className="flex items-start gap-3.5">
                        <div className="pt-0.5 shrink-0">
                          <EvoMark size="sm" />
                        </div>

                        <div className="flex-1 min-w-0 overflow-hidden">
                          {/* Quiet unboxed attribution metadata */}
                          {(msg.mode ||
                            (msg.usedTools && msg.usedTools.length > 0)) && (
                            <div className="mb-1.5 text-xs text-neutral-500 dark:text-neutral-400 flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-neutral-700 dark:text-neutral-300">
                                EVO
                              </span>
                              {msg.mode && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>{formatModeLabel(msg.mode, strings)}</span>
                                </>
                              )}
                              {msg.usedTools && msg.usedTools.length > 0 && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="truncate">
                                    {msg.usedTools.slice(0, 3).join(', ')}
                                  </span>
                                </>
                              )}
                            </div>
                          )}

                          {/* Collapsible Extended Thinking */}
                          {msg.thinking && (
                            <ThinkingDisclosure
                              thinking={msg.thinking}
                              label={strings.thoughtProcessLabel}
                            />
                          )}

                          {/* Clean Editorial Markdown Output */}
                          <MarkdownMessage
                            text={msg.text}
                            accentCss={palette.accentCss}
                            onOpenAsArtifact={onPromoteCodeToArtifact}
                          />

                          {/* Inline Artifact Card */}
                          {msg.artifact && (
                            <button
                              type="button"
                              onClick={() => onOpenArtifact(msg.artifact!)}
                              className={`mt-3.5 w-full p-3.5 rounded-xl border text-left flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                                activeArtifact?.id === msg.artifact.id
                                  ? 'bg-neutral-100 dark:bg-white/[0.08] border-neutral-300 dark:border-white/25'
                                  : 'bg-neutral-50 dark:bg-white/[0.03] border-neutral-200 dark:border-white/10 hover:bg-neutral-100/80 dark:hover:bg-white/[0.06]'
                              }`}
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                <div className="w-9 h-9 rounded-lg bg-white dark:bg-[#171717] border border-neutral-200 dark:border-white/10 flex items-center justify-center text-neutral-700 dark:text-neutral-200 shrink-0">
                                  {msg.artifact.type === 'markdown' ? (
                                    <FileText className="w-4 h-4" />
                                  ) : (
                                    <Code2 className="w-4 h-4" />
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <p className="text-sm font-medium text-neutral-900 dark:text-white truncate">
                                    {msg.artifact.title}
                                  </p>
                                  <p className="text-xs text-neutral-500 dark:text-neutral-400 truncate">
                                    {strings.artifactCanvasLabel} ·{' '}
                                    {msg.artifact.language.toUpperCase()} · v
                                    {msg.artifact.version}
                                  </p>
                                </div>
                              </div>
                              <span className="text-xs font-medium text-neutral-700 dark:text-neutral-200 flex items-center gap-1 shrink-0">
                                <PanelRightOpen className="w-3.5 h-3.5" />
                                <span>{strings.artifactOpenBtn}</span>
                              </span>
                            </button>
                          )}

                          {/* Generated Downloadable Files */}
                          {msg.generatedFiles && msg.generatedFiles.length > 0 && (
                            <div className="mt-3.5 space-y-2">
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

                          {/* Inline Rendered Visual */}
                          {msg.visual && (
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

                          {/* Verified Sources */}
                          {msg.sources && msg.sources.length > 0 && (
                            <div className="mt-3.5 pt-2.5 border-t border-neutral-200/70 dark:border-white/[0.08] space-y-1.5">
                              <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                                {strings.sourcesLabel}
                              </p>
                              <div className="flex flex-wrap gap-x-4 gap-y-1">
                                {msg.sources.slice(0, 5).map((src, sIdx) => (
                                  <a
                                    key={`${src.url}-${sIdx}`}
                                    href={src.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 text-xs text-sky-700 dark:text-sky-300 hover:underline max-w-full"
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

                          {/* Assistant Message Actions */}
                          <div className="mt-2.5 flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleCopyMessage(msg)}
                              className="min-h-[30px] px-2 rounded-lg text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/[0.08] transition-colors flex items-center gap-1.5 cursor-pointer"
                              title={strings.copyReply}
                            >
                              {copiedMsgId === msg.id ? (
                                <Check className="w-3.5 h-3.5 text-emerald-500" />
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
                              className="min-h-[30px] px-2 rounded-lg text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/[0.08] transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              title={strings.replayAudio}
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
                                className="min-h-[30px] px-2 rounded-lg text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/[0.08] transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              >
                                <Sparkles className="w-3.5 h-3.5" />
                                <span>{strings.makeVisual}</span>
                              </button>
                            )}

                            {/* Export Menu */}
                            <div className="relative">
                              <button
                                type="button"
                                onClick={() =>
                                  setOpenExportMenuMsgId((prev) =>
                                    prev === msg.id ? null : msg.id,
                                  )
                                }
                                disabled={exportingMsgId === msg.id}
                                className="min-h-[30px] px-2 rounded-lg text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/[0.08] transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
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
                                <div className="absolute left-0 bottom-full mb-1.5 w-44 rounded-xl bg-white dark:bg-[#2a2a2a] border border-neutral-200 dark:border-white/12 shadow-xl py-1 z-30">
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
                                      className="w-full px-3 py-1.5 text-left text-xs text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-white/[0.08] cursor-pointer"
                                    >
                                      {opt.label}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>

                            {isLatestModel && (
                              <button
                                type="button"
                                onClick={onRegenerateLast}
                                disabled={isBusy}
                                className="min-h-[30px] px-2 rounded-lg text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/[0.08] transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              >
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>{strings.regenerate}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {/* Conversational AI Working / Tool Activity Indicator */}
                  {(isBusy || toolActivityLabel) && (
                    <div className="flex items-start gap-3.5">
                      <div className="pt-0.5 shrink-0">
                        <EvoMark size="sm" />
                      </div>
                      <div className="flex items-center gap-2.5 py-1.5 text-sm text-neutral-600 dark:text-neutral-300">
                        <Loader2 className="w-4 h-4 animate-spin text-neutral-500 dark:text-neutral-400 shrink-0" />
                        <span>{workingStatusText || 'EVO is thinking...'}</span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* ============================================================= */}
            {/* BOTTOM-CENTERED CHATGPT-STYLE COMPOSER (max-w ~850px)          */}
            {/* ============================================================= */}
            <div className="w-full max-w-[850px] mx-auto px-3 sm:px-4 pb-3 sm:pb-4 pt-2 shrink-0">
              {/* Live Voice Session Strip (only when voice WebSocket is active/connecting) */}
              {(isLiveActive || isVoiceConnecting) && (
                <div className="mb-2 px-3.5 py-2 rounded-2xl bg-neutral-100 dark:bg-[#2a2a2a] border border-neutral-200/80 dark:border-white/[0.08] flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {isVoiceConnecting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-500 shrink-0" />
                    ) : (
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          assistantState === 'speaking'
                            ? 'bg-sky-500'
                            : 'bg-emerald-500'
                        }`}
                        aria-hidden="true"
                      />
                    )}
                    <p className="text-xs text-neutral-700 dark:text-neutral-200 truncate">
                      {audioSuspended
                        ? strings.tapToEnableAudio
                        : liveSubtitle
                          ? liveSubtitle
                          : workingStatusText || 'Voice active — speak to EVO'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onToggleVoice}
                    className="px-2.5 py-1 rounded-lg text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-200 dark:hover:bg-white/10 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Stop voice
                  </button>
                </div>
              )}

              {attachError && (
                <p className="mb-1.5 px-2 text-xs text-rose-600 dark:text-rose-400">
                  {attachError}
                </p>
              )}

              <form
                onSubmit={handleSubmit}
                className="rounded-[26px] bg-neutral-100/95 dark:bg-[#2f2f2f] border border-neutral-200/90 dark:border-white/[0.08] shadow-xs focus-within:border-neutral-300 dark:focus-within:border-white/20 transition-colors px-3 py-2"
              >
                {/* Staged Attachment Previews */}
                {attachments.length > 0 && (
                  <div className="mb-2 px-1 flex flex-wrap gap-2">
                    {attachments.map((att) => (
                      <div
                        key={att.id}
                        className="flex items-center gap-2 pl-2 pr-1.5 py-1.5 rounded-xl bg-white dark:bg-[#212121] border border-neutral-200 dark:border-white/10 text-xs text-neutral-800 dark:text-neutral-200"
                      >
                        {att.kind === 'image' && att.previewUrl ? (
                          <img
                            src={att.previewUrl}
                            alt={att.name}
                            referrerPolicy="no-referrer"
                            className="w-8 h-8 rounded-lg object-cover shrink-0"
                          />
                        ) : att.kind === 'pdf' ? (
                          <FileText className="w-4 h-4 text-amber-500 shrink-0" />
                        ) : (
                          <FileCode2 className="w-4 h-4 text-sky-500 shrink-0" />
                        )}
                        <div className="min-w-0 max-w-[140px]">
                          <p className="truncate font-medium">{att.name}</p>
                          <p className="text-[10px] text-neutral-500 dark:text-neutral-400 tabular-nums">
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
                          className="min-h-[26px] min-w-[26px] rounded-md text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-white/10 flex items-center justify-center cursor-pointer"
                          aria-label="Remove attachment"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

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
                  placeholder="Message EVO..."
                  disabled={isBusy}
                  className="w-full min-h-[42px] max-h-[180px] px-2.5 pt-1.5 pb-1 bg-transparent text-[15px] text-neutral-900 dark:text-white placeholder:text-neutral-500 dark:placeholder:text-neutral-400 focus:outline-none disabled:opacity-60 resize-none leading-relaxed"
                />

                <div className="mt-1 flex items-center justify-between gap-2">
                  {/* Left Composer Actions */}
                  <div className="flex items-center gap-1 min-w-0">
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
                      className="min-h-[36px] min-w-[36px] rounded-full text-neutral-600 dark:text-neutral-300 hover:text-neutral-950 dark:hover:text-white hover:bg-neutral-200/75 dark:hover:bg-white/10 flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40"
                      aria-label={strings.attachFile}
                      title={strings.attachFile}
                    >
                      <Paperclip className="w-4 h-4" />
                    </button>

                    {activeProject && (
                      <button
                        type="button"
                        onClick={onOpenProjects}
                        className="min-h-[32px] px-2.5 rounded-full text-xs font-medium text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/75 dark:hover:bg-white/10 flex items-center gap-1.5 max-w-[180px] transition-colors cursor-pointer"
                        title="Active project context"
                      >
                        <FolderKanban className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{activeProject.name}</span>
                      </button>
                    )}
                  </div>

                  {/* Right Composer Actions: Voice + Send / Stop */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={onToggleVoice}
                      disabled={isVoiceConnecting}
                      className={`min-h-[36px] min-w-[36px] rounded-full flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 ${
                        isLiveActive
                          ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                          : 'text-neutral-600 dark:text-neutral-300 hover:text-neutral-950 dark:hover:text-white hover:bg-neutral-200/75 dark:hover:bg-white/10'
                      }`}
                      aria-label={
                        isLiveActive ? strings.stopVoice : strings.startVoice
                      }
                      title={isLiveActive ? strings.stopVoice : strings.startVoice}
                    >
                      {isVoiceConnecting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : isLiveActive ? (
                        <MicOff className="w-4 h-4" />
                      ) : (
                        <Mic className="w-4 h-4" />
                      )}
                    </button>

                    {isBusy ? (
                      <button
                        type="button"
                        onClick={onStopGeneration}
                        className="min-h-[36px] min-w-[36px] rounded-full bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 hover:opacity-90 flex items-center justify-center transition-opacity cursor-pointer"
                        aria-label="Stop generation"
                        title="Stop generation"
                      >
                        <Square className="w-3.5 h-3.5 fill-current" />
                      </button>
                    ) : (
                      <button
                        type="submit"
                        disabled={!draft.trim() && attachments.length === 0}
                        className="min-h-[36px] min-w-[36px] rounded-full bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-30 flex items-center justify-center transition-opacity cursor-pointer"
                        aria-label={strings.send}
                        title={strings.send}
                      >
                        <ArrowUp className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              </form>
            </div>
          </div>

          {/* Right Split-Pane: Live Artifacts Canvas */}
          {activeArtifact && (
            <div className="absolute inset-0 z-20 lg:static lg:z-auto lg:w-[46%] lg:min-w-[420px] h-full border-l border-neutral-200 dark:border-white/10">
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
