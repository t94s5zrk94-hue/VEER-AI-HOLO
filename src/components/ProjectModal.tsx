import React, { useRef, useState } from 'react';
import {
  Check,
  FileText,
  FolderKanban,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  VeerProject,
  VeerProjectDoc,
} from '../types';
import { UIStrings } from '../i18n';

interface ProjectModalProps {
  open: boolean;
  strings: UIStrings;
  paletteId: HologramPaletteId;
  projects: VeerProject[];
  activeProjectId: string | null;
  onSelectProject: (projectId: string | null) => void;
  onSaveProject: (project: VeerProject) => void;
  onDeleteProject: (projectId: string) => void;
  onClose: () => void;
}

export const ProjectModal: React.FC<ProjectModalProps> = ({
  open,
  strings,
  paletteId,
  projects,
  activeProjectId,
  onSelectProject,
  onSaveProject,
  onDeleteProject,
  onClose,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [customInstructions, setCustomInstructions] = useState('');
  const [docs, setDocs] = useState<VeerProjectDoc[]>([]);
  const [docTitle, setDocTitle] = useState('');
  const [docContent, setDocContent] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const startNew = () => {
    setEditingId('__new__');
    setName('');
    setDescription('');
    setCustomInstructions('');
    setDocs([]);
    setDocTitle('');
    setDocContent('');
  };

  const startEdit = (p: VeerProject) => {
    setEditingId(p.id);
    setName(p.name);
    setDescription(p.description);
    setCustomInstructions(p.customInstructions);
    setDocs(p.docs);
    setDocTitle('');
    setDocContent('');
  };

  const handleAddTextDoc = () => {
    if (!docTitle.trim() || !docContent.trim()) return;
    setDocs((prev) => [
      ...prev,
      {
        id: `pdoc-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        title: docTitle.trim().slice(0, 100),
        content: docContent.trim().slice(0, 5000),
      },
    ]);
    setDocTitle('');
    setDocContent('');
  };

  const handleUploadDocFiles = async (fileList: FileList | null) => {
    if (!fileList) return;
    const added: VeerProjectDoc[] = [];
    for (const f of Array.from(fileList).slice(0, 4)) {
      if (f.size > 200 * 1024) continue;
      try {
        const text = await f.text();
        added.push({
          id: `pdoc-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          title: f.name.slice(0, 100),
          content: text.slice(0, 5000),
        });
      } catch {
        // Ignore unreadable file
      }
    }
    if (added.length > 0) {
      setDocs((prev) => [...prev, ...added].slice(0, 8));
    }
    if (fileRef.current) fileRef.current.value = '';
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const id =
      editingId && editingId !== '__new__'
        ? editingId
        : `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const saved: VeerProject = {
      id,
      name: name.trim().slice(0, 80),
      description: description.trim().slice(0, 180),
      customInstructions: customInstructions.trim().slice(0, 2400),
      docs,
      updatedAt: Date.now(),
    };
    onSaveProject(saved);
    onSelectProject(saved.id);
    setEditingId(null);
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-black/75 p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-[700px] max-h-[88dvh] flex flex-col rounded-t-3xl sm:rounded-2xl bg-[#090e18] border border-white/12 shadow-2xl overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-label={strings.projectsTitle}
      >
        <div className="px-5 py-3.5 border-b border-white/10 bg-[#070b13] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <FolderKanban
              className="w-4 h-4 shrink-0"
              style={{ color: palette.accentCss }}
            />
            <h2 className="font-display text-base font-semibold text-white truncate">
              {strings.projectsTitle}
            </h2>
          </div>
          <div className="flex items-center gap-1.5">
            {!editingId && (
              <button
                type="button"
                onClick={startNew}
                style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                className="min-h-[36px] px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{strings.newProjectBtn}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[36px] min-w-[36px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 flex items-center justify-center cursor-pointer"
              aria-label={strings.close}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto holo-scroll p-5 space-y-4">
          {editingId ? (
            <form onSubmit={handleSave} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-slate-300">
                  {strings.projectNameLabel}
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Solar Business, Python Architect, UPSC Prep..."
                  className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#101828] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-slate-300">
                  {strings.projectInstructionsLabel}
                </label>
                <textarea
                  rows={4}
                  value={customInstructions}
                  onChange={(e) => setCustomInstructions(e.target.value)}
                  placeholder={strings.projectInstructionsPlaceholder}
                  className="w-full p-3.5 rounded-xl bg-[#101828] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30 resize-y"
                />
              </div>

              {/* Project Knowledge Docs */}
              <div className="space-y-2.5 pt-1 border-t border-white/8">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-200">
                    {strings.projectDocsLabel} ({docs.length}/8)
                  </span>
                  <input
                    ref={fileRef}
                    type="file"
                    multiple
                    accept=".txt,.md,.csv,.json,.js,.ts,.py,.html,.css"
                    className="hidden"
                    onChange={(e) => void handleUploadDocFiles(e.target.files)}
                  />
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="min-h-[34px] px-2.5 rounded-lg bg-white/8 hover:bg-white/14 text-xs font-medium text-slate-200 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>{strings.uploadDocBtn}</span>
                  </button>
                </div>

                {docs.length > 0 && (
                  <div className="space-y-1.5">
                    {docs.map((doc) => (
                      <div
                        key={doc.id}
                        className="px-3 py-2 rounded-xl bg-[#0e1626] border border-white/8 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span className="text-xs text-slate-200 truncate">
                            {doc.title}
                          </span>
                          <span className="text-[10px] text-slate-500 shrink-0">
                            {doc.content.length} chars
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setDocs((prev) => prev.filter((d) => d.id !== doc.id))
                          }
                          className="p-1 text-slate-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="p-3 rounded-xl bg-[#0c1322] border border-white/8 space-y-2">
                  <input
                    type="text"
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                    placeholder={strings.kbTitlePlaceholder}
                    className="w-full min-h-[38px] px-3 rounded-lg bg-[#11192a] border border-white/8 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                  />
                  <textarea
                    rows={2}
                    value={docContent}
                    onChange={(e) => setDocContent(e.target.value)}
                    placeholder={strings.kbContentPlaceholder}
                    className="w-full p-3 rounded-lg bg-[#11192a] border border-white/8 text-xs text-white placeholder:text-slate-500 focus:outline-none resize-none"
                  />
                  <button
                    type="button"
                    onClick={handleAddTextDoc}
                    disabled={!docTitle.trim() || !docContent.trim()}
                    className="min-h-[34px] px-3 rounded-lg bg-white/10 hover:bg-white/16 text-xs font-medium text-white disabled:opacity-40 cursor-pointer"
                  >
                    + {strings.addDocBtn}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingId(null)}
                  className="min-h-[40px] px-4 rounded-xl text-xs font-medium text-slate-300 hover:bg-white/8 cursor-pointer"
                >
                  {strings.close}
                </button>
                <button
                  type="submit"
                  style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                  className="min-h-[40px] px-5 rounded-xl text-xs font-semibold cursor-pointer"
                >
                  {strings.saveProjectBtn}
                </button>
              </div>
            </form>
          ) : (
            <>
              <p className="text-xs text-slate-400 leading-relaxed">
                {strings.projectsDesc}
              </p>

              {/* Default General Workspace Option */}
              <button
                type="button"
                onClick={() => {
                  onSelectProject(null);
                  onClose();
                }}
                className={`w-full p-3.5 rounded-xl border text-left flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                  activeProjectId === null
                    ? 'bg-white/8 border-white/25 text-white'
                    : 'bg-[#0e1626] border-white/8 text-slate-300 hover:border-white/20'
                }`}
              >
                <div>
                  <p className="text-sm font-semibold">{strings.generalWorkspace}</p>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Standard Veer AI workspace without project-specific overrides
                  </p>
                </div>
                {activeProjectId === null && (
                  <Check className="w-4 h-4 shrink-0" style={{ color: palette.accentCss }} />
                )}
              </button>

              {projects.length === 0 ? (
                <div className="p-6 rounded-xl bg-[#0c1322] border border-white/8 text-center space-y-2">
                  <p className="text-xs text-slate-400">{strings.noProjectsYet}</p>
                  <button
                    type="button"
                    onClick={startNew}
                    style={{ color: palette.accentCss }}
                    className="text-xs font-semibold hover:underline cursor-pointer"
                  >
                    + {strings.newProjectBtn}
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  {projects.map((proj) => {
                    const isActive = activeProjectId === proj.id;
                    return (
                      <div
                        key={proj.id}
                        className={`p-3.5 rounded-xl border transition-colors ${
                          isActive
                            ? 'bg-white/8 border-white/25'
                            : 'bg-[#0e1626] border-white/8 hover:border-white/20'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <button
                            type="button"
                            onClick={() => {
                              onSelectProject(proj.id);
                              onClose();
                            }}
                            className="flex-1 text-left min-w-0 cursor-pointer"
                          >
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-semibold text-white truncate">
                                {proj.name}
                              </span>
                              {isActive && (
                                <Check
                                  className="w-4 h-4 shrink-0"
                                  style={{ color: palette.accentCss }}
                                />
                              )}
                            </div>
                            <p className="text-xs text-slate-400 mt-1 line-clamp-2">
                              {proj.customInstructions || proj.description || 'Custom workspace'}
                            </p>
                            <p className="text-[11px] text-slate-500 mt-1">
                              {proj.docs.length} {strings.projectDocsLabel}
                            </p>
                          </button>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => startEdit(proj)}
                              className="min-h-[32px] px-2.5 rounded-lg text-xs text-slate-300 hover:text-white hover:bg-white/8 cursor-pointer"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeleteProject(proj.id)}
                              className="min-h-[32px] min-w-[32px] rounded-lg text-slate-400 hover:text-rose-300 hover:bg-white/8 flex items-center justify-center cursor-pointer"
                              aria-label="Delete project"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
