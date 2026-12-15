import React, { useState } from 'react';
import {
  Archive,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  FolderDown,
  Globe,
  Loader2,
  Presentation,
  Sparkles,
  X,
} from 'lucide-react';
import {
  AppLanguage,
  GeneratedFileArtifact,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
} from '../types';
import { UIStrings } from '../i18n';
import { GeneratedFileCard, triggerFileDownload } from './GeneratedFileCard';

interface FileStudioModalProps {
  open: boolean;
  language: AppLanguage;
  paletteId: HologramPaletteId;
  strings: UIStrings;
  recentFiles: GeneratedFileArtifact[];
  onFileCreated: (file: GeneratedFileArtifact) => void;
  onPreviewFile: (file: GeneratedFileArtifact) => void;
  onClose: () => void;
}

const FORMAT_OPTIONS = [
  { id: 'pdf', label: 'PDF', sub: '.pdf', color: '#fb7185', Icon: FileText },
  { id: 'docx', label: 'Word', sub: '.docx', color: '#60a5fa', Icon: FileText },
  { id: 'xlsx', label: 'Excel', sub: '.xlsx', color: '#34d399', Icon: FileSpreadsheet },
  { id: 'pptx', label: 'PowerPoint', sub: '.pptx', color: '#fbbf24', Icon: Presentation },
  { id: 'csv', label: 'CSV', sub: '.csv', color: '#2dd4bf', Icon: FileSpreadsheet },
  { id: 'html', label: 'Web HTML', sub: '.html', color: '#38bdf8', Icon: Globe },
  { id: 'json', label: 'JSON', sub: '.json', color: '#22d3ee', Icon: FileJson },
  { id: 'md', label: 'Markdown', sub: '.md', color: '#cbd5e1', Icon: FileText },
  { id: 'txt', label: 'Plain Text', sub: '.txt', color: '#94a3b8', Icon: FileText },
  { id: 'svg', label: 'Vector SVG', sub: '.svg', color: '#a78bfa', Icon: Globe },
  { id: 'py', label: 'Python', sub: '.py', color: '#facc15', Icon: FileCode2 },
  { id: 'zip', label: 'ZIP Bundle', sub: '.zip', color: '#c084fc', Icon: Archive },
] as const;

const QUICK_TEMPLATES: Record<
  AppLanguage,
  Array<{ label: string; format: string; prompt: string }>
> = {
  gu: [
    {
      label: 'ગુજરાત જિલ્લા ગાઇડ (PDF)',
      format: 'pdf',
      prompt: 'ગુજરાતના મુખ્ય જિલ્લાઓ, તેમની વિશેષતા, ઉદ્યોગો અને પ્રવાસન સ્થળોની સંપૂર્ણ વિગતવાર PDF રિપોર્ટ બનાવો.',
    },
    {
      label: 'માસિક બજેટ શીટ (Excel)',
      format: 'xlsx',
      prompt: 'એક મધ્યમવર્ગીય પરિવાર માટે માસિક આવક, ખર્ચ, બચત અને રોકાણની સંપૂર્ણ Excel શીટ બનાવો.',
    },
    {
      label: 'સોલાર એનર્જી પ્રેઝન્ટેશન (PPT)',
      format: 'pptx',
      prompt: 'PM સૂર્ય ઘર યોજના અને રૂફટોપ સોલાર સિસ્ટમના ફાયદા, સબસિડી અને પ્રક્રિયા પર 7 સ્લાઇડનું પ્રેઝન્ટેશન બનાવો.',
    },
    {
      label: 'પ્રોફેશનલ રિઝ્યુમે (Word)',
      format: 'docx',
      prompt: 'એક સોફ્ટવેર ડેવલપર માટે આધુનિક પ્રોફેશનલ Resume / CV બનાવો જેમાં Skills, Experience અને Projects હોય.',
    },
  ],
  hi: [
    {
      label: 'भारत सामान्य ज्ञान (PDF)',
      format: 'pdf',
      prompt: 'भारत के प्रमुख राज्यों, राजधानियों, अर्थव्यवस्था और पर्यटन स्थलों की विस्तृत PDF रिपोर्ट बनाएं।',
    },
    {
      label: 'मासिक बजट शीट (Excel)',
      format: 'xlsx',
      prompt: 'मासिक आय, खर्च, बचत और निवेश ट्रैकर के लिए विस्तृत Excel शीट बनाएं।',
    },
    {
      label: 'AI भविष्य प्रेजेंटेशन (PPT)',
      format: 'pptx',
      prompt: 'आर्टिफिशियल इंटेलिजेंस के उपयोग, फायदे और करियर अवसरों पर 7 स्लाइड की PPT बनाएं।',
    },
    {
      label: 'प्रोफेशनल बायोडाटा (Word)',
      format: 'docx',
      prompt: 'एक प्रोफेशनल जॉब Resume / CV Word डॉक्यूमेंट बनाएं जिसमें शिक्षा, अनुभव और कौशल शामिल हों।',
    },
  ],
  en: [
    {
      label: 'Executive Report (PDF)',
      format: 'pdf',
      prompt: 'Create a detailed executive guide on Gujarat’s top districts, industries, GIFT City, and tourism highlights with a summary table.',
    },
    {
      label: 'Monthly Budget (Excel)',
      format: 'xlsx',
      prompt: 'Create a complete personal monthly budget tracker spreadsheet with income, expense categories, planned vs actual amounts, and savings.',
    },
    {
      label: 'Solar Energy Deck (PPTX)',
      format: 'pptx',
      prompt: 'Create a 7-slide presentation on rooftop solar energy benefits, cost breakdown, ROI, and government subsidy steps.',
    },
    {
      label: 'Modern Resume (Word)',
      format: 'docx',
      prompt: 'Create a clean, ATS-friendly software engineer resume with summary, technical skills table, experience, and projects.',
    },
  ],
};

export const FileStudioModal: React.FC<FileStudioModalProps> = ({
  open,
  language,
  paletteId,
  strings,
  recentFiles,
  onFileCreated,
  onPreviewFile,
  onClose,
}) => {
  const [mode, setMode] = useState<'ai' | 'convert'>('ai');
  const [selectedFormat, setSelectedFormat] = useState<string>('pdf');
  const [customExt, setCustomExt] = useState<string>('');
  const [titleInput, setTitleInput] = useState<string>('');
  const [bodyInput, setBodyInput] = useState<string>('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [latestCreated, setLatestCreated] = useState<GeneratedFileArtifact | null>(null);

  if (!open) return null;

  const palette = HOLOGRAM_PALETTES[paletteId];
  const effectiveFormat = customExt.trim().replace(/^\.+/, '') || selectedFormat;

  const handleGenerate = async (overridePrompt?: string, overrideFormat?: string) => {
    const promptText = (overridePrompt ?? bodyInput).trim();
    const fmt = (overrideFormat ?? effectiveFormat).trim() || 'pdf';
    if (!promptText || isGenerating) return;

    setErrorMsg(null);
    setIsGenerating(true);

    try {
      const endpoint =
        mode === 'ai' || overridePrompt ? '/api/files/create-with-ai' : '/api/files/generate';
      const payload =
        mode === 'ai' || overridePrompt
          ? {
              prompt: promptText,
              format: fmt,
              language,
              filename: titleInput.trim() || undefined,
            }
          : {
              title: titleInput.trim() || 'Veer AI Document',
              format: fmt,
              content: promptText,
              language,
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        file?: GeneratedFileArtifact;
        error?: string;
      };
      if (!res.ok || !data.file) {
        throw new Error(data.error || 'File generation failed.');
      }

      setLatestCreated(data.file);
      onFileCreated(data.file);
      // Automatically trigger download right after creation for smooth UX
      void triggerFileDownload(data.file);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to generate file.');
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/75 p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label={strings.fileStudioTitle}
    >
      <div className="w-full max-w-3xl max-h-[90vh] rounded-2xl bg-[#070c16] border border-white/15 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/10 bg-[#0a101d] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
              style={{
                backgroundColor: `${palette.accentCss}22`,
                color: palette.accentCss,
              }}
            >
              <FolderDown className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-white truncate">
                {strings.fileStudioTitle}
              </h2>
              <p className="text-xs text-slate-400 truncate">
                {strings.fileStudioSubtitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] min-w-[38px] rounded-xl bg-white/6 hover:bg-white/12 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer"
            aria-label={strings.close}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto holo-scroll p-5 space-y-5">
          {/* Mode Switch */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="inline-flex p-1 rounded-xl bg-[#0d1526] border border-white/10">
              <button
                type="button"
                onClick={() => setMode('ai')}
                style={
                  mode === 'ai'
                    ? { backgroundColor: palette.accentCss, color: '#030712' }
                    : undefined
                }
                className={`min-h-[36px] px-3.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
                  mode === 'ai' ? '' : 'text-slate-300 hover:text-white'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{strings.fileModeAi}</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('convert')}
                style={
                  mode === 'convert'
                    ? { backgroundColor: palette.accentCss, color: '#030712' }
                    : undefined
                }
                className={`min-h-[36px] px-3.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
                  mode === 'convert' ? '' : 'text-slate-300 hover:text-white'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                <span>{strings.fileModeConvert}</span>
              </button>
            </div>

            <input
              type="text"
              value={customExt}
              onChange={(e) => setCustomExt(e.target.value)}
              placeholder={strings.customExtLabel}
              className="min-h-[38px] w-full sm:w-56 px-3 rounded-xl bg-[#0d1526] border border-white/10 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
            />
          </div>

          {/* Format Grid */}
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
            {FORMAT_OPTIONS.map((opt) => {
              const Icon = opt.Icon;
              const active = !customExt.trim() && selectedFormat === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setSelectedFormat(opt.id);
                    setCustomExt('');
                  }}
                  className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col gap-1 ${
                    active
                      ? 'bg-[#142038] border-white/35 shadow-lg'
                      : 'bg-[#0b1220] border-white/8 hover:border-white/20'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <Icon className="w-4 h-4" style={{ color: opt.color }} />
                    <span className="text-[10px] font-mono text-slate-400">
                      {opt.sub}
                    </span>
                  </div>
                  <span className="text-xs font-semibold text-white truncate">
                    {opt.label}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Title + Prompt / Content Input */}
          <div className="space-y-2.5">
            <input
              type="text"
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
              placeholder={`File name / Title (optional — e.g. my-report.${effectiveFormat})`}
              className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#0d1526] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
            />

            <textarea
              rows={4}
              value={bodyInput}
              onChange={(e) => setBodyInput(e.target.value)}
              placeholder={
                mode === 'ai'
                  ? strings.fileTopicPlaceholder
                  : strings.filePastePlaceholder
              }
              className="w-full p-3.5 rounded-xl bg-[#0d1526] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30 resize-y"
            />

            {errorMsg && (
              <p className="text-xs text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-lg px-3 py-2">
                {errorMsg}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-slate-400">
                Output:{' '}
                <span className="font-mono font-semibold text-white">
                  .{effectiveFormat.toLowerCase()}
                </span>
              </p>
              <button
                type="button"
                onClick={() => void handleGenerate()}
                disabled={!bodyInput.trim() || isGenerating}
                style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                className="min-h-[42px] px-5 rounded-xl text-sm font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-45 hover:brightness-110 transition-all"
              >
                {isGenerating ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <FolderDown className="w-4 h-4" />
                )}
                <span>
                  {isGenerating ? strings.generatingFile : strings.generateFileBtn}
                </span>
              </button>
            </div>
          </div>

          {/* Latest Created Highlight */}
          {latestCreated && (
            <div className="space-y-1.5">
              <p
                className="text-xs font-semibold"
                style={{ color: palette.accentCss }}
              >
                {strings.fileReadyLabel}
              </p>
              <GeneratedFileCard
                file={latestCreated}
                paletteId={paletteId}
                strings={strings}
                onPreview={onPreviewFile}
              />
            </div>
          )}

          {/* Quick 1-Tap Presets */}
          {mode === 'ai' && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-400">Quick Templates</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {QUICK_TEMPLATES[language].map((tpl) => (
                  <button
                    key={tpl.label}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => {
                      setSelectedFormat(tpl.format);
                      setCustomExt('');
                      setBodyInput(tpl.prompt);
                      void handleGenerate(tpl.prompt, tpl.format);
                    }}
                    className="p-3 rounded-xl bg-[#0c1424] border border-white/8 hover:border-white/25 text-left transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <p className="text-xs font-semibold text-white">{tpl.label}</p>
                    <p className="text-[11px] text-slate-400 line-clamp-2 mt-0.5">
                      {tpl.prompt}
                    </p>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Session Generated Files History */}
          <div className="space-y-2 pt-2 border-t border-white/10">
            <p className="text-xs font-semibold text-slate-300">
              {strings.recentFilesTitle} ({recentFiles.length})
            </p>
            {recentFiles.length === 0 ? (
              <p className="text-xs text-slate-500 py-3">{strings.noFilesYet}</p>
            ) : (
              <div className="space-y-2">
                {recentFiles.map((file) => (
                  <GeneratedFileCard
                    key={file.id}
                    file={file}
                    paletteId={paletteId}
                    strings={strings}
                    compact
                    onPreview={onPreviewFile}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
