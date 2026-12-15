import React, { useState } from 'react';
import {
  Brain,
  Check,
  Loader2,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import {
  AppLanguage,
  ChatMessage,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  SelfDevPermissions,
  SelfDevState,
  SelfDevUpgradePayload,
} from '../types';
import { UIStrings } from '../i18n';

interface SelfDevPanelProps {
  strings: UIStrings;
  language: AppLanguage;
  paletteId: HologramPaletteId;
  selfDevState: SelfDevState;
  recentMessages: ChatMessage[];
  onUpdatePermissions: (next: SelfDevPermissions) => void;
  onApplyUpgrades: (upgrades: SelfDevUpgradePayload[]) => void;
  onToggleRule: (id: string) => void;
  onDeleteRule: (id: string) => void;
  onDeleteSkill: (id: string) => void;
  onResetAll: () => void;
  onCloseModal: () => void;
  onAskVeer: (question: string) => void;
}

export const SelfDevPanel: React.FC<SelfDevPanelProps> = ({
  strings,
  language,
  paletteId,
  selfDevState,
  recentMessages,
  onUpdatePermissions,
  onApplyUpgrades,
  onToggleRule,
  onDeleteRule,
  onDeleteSkill,
  onResetAll,
  onCloseModal,
  onAskVeer,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const { permissions, rules, skills, log } = selfDevState;

  const [goalInput, setGoalInput] = useState('');
  const [evolving, setEvolving] = useState(false);
  const [evolveSummary, setEvolveSummary] = useState<string | null>(null);
  const [evolveError, setEvolveError] = useState<string | null>(null);

  const toggleMaster = () => {
    onUpdatePermissions({
      ...permissions,
      enabled: !permissions.enabled,
    });
    setEvolveError(null);
  };

  const toggleSubPerm = (
    key: 'autoLearnKnowledge' | 'selfTuneRules' | 'createCustomSkills',
  ) => {
    onUpdatePermissions({
      ...permissions,
      [key]: !permissions[key],
    });
  };

  const handleRunEvolution = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!permissions.enabled) return;
    setEvolving(true);
    setEvolveError(null);
    setEvolveSummary(null);
    try {
      const res = await fetch('/api/self-dev/evolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: goalInput.trim(),
          language,
          selfDevState,
          recentMessages: recentMessages.slice(-8).map((m) => ({
            role: m.role,
            text: m.text,
          })),
        }),
      });
      const data = (await res.json()) as {
        reflectionSummary?: string;
        upgrades?: SelfDevUpgradePayload[];
        error?: string;
      };
      if (!res.ok || !Array.isArray(data.upgrades)) {
        throw new Error(data.error || 'Self-evolution cycle failed.');
      }
      onApplyUpgrades(data.upgrades);
      setEvolveSummary(data.reflectionSummary || null);
      setGoalInput('');
    } catch (err) {
      setEvolveError(
        err instanceof Error ? err.message : 'Unable to complete self-evolution.',
      );
    } finally {
      setEvolving(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Master Permission Card */}
      <section className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <Brain className="w-4 h-4 shrink-0" style={{ color: palette.accentCss }} />
              <span>{strings.selfDevTitle}</span>
            </h3>
            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              {strings.selfDevDesc}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={permissions.enabled}
            onClick={toggleMaster}
            style={
              permissions.enabled
                ? { backgroundColor: palette.accentCss }
                : undefined
            }
            className={`relative shrink-0 w-12 h-7 rounded-full transition-colors cursor-pointer ${
              permissions.enabled ? '' : 'bg-slate-700'
            }`}
            aria-label={strings.selfDevTitle}
          >
            <span
              className={`block w-5 h-5 rounded-full bg-white shadow transition-transform ${
                permissions.enabled ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>

        {/* Granular Sub-Permissions */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
          {(
            [
              {
                key: 'autoLearnKnowledge',
                label: strings.selfDevPermMemory,
              },
              {
                key: 'selfTuneRules',
                label: strings.selfDevPermRules,
              },
              {
                key: 'createCustomSkills',
                label: strings.selfDevPermSkills,
              },
            ] as const
          ).map((item) => {
            const active = permissions[item.key];
            return (
              <button
                key={item.key}
                type="button"
                disabled={!permissions.enabled}
                onClick={() => toggleSubPerm(item.key)}
                className={`min-h-[42px] px-3 py-2 rounded-xl border text-left text-xs font-medium transition-colors flex items-center justify-between gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  active && permissions.enabled
                    ? 'bg-[#132038] border-white/25 text-white'
                    : 'bg-[#080d17] border-white/8 text-slate-400'
                }`}
              >
                <span className="leading-snug">{item.label}</span>
                <span
                  className={`w-4 h-4 rounded flex items-center justify-center shrink-0 border ${
                    active && permissions.enabled
                      ? 'bg-emerald-400 border-emerald-400 text-slate-950'
                      : 'border-slate-600'
                  }`}
                >
                  {active && <Check className="w-3 h-3" />}
                </span>
              </button>
            );
          })}
        </div>

        {/* Sandboxed Safety Guardrail Note */}
        <div className="p-2.5 rounded-xl bg-[#080d17] border border-emerald-500/20 flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <p className="text-[11px] text-slate-300 leading-relaxed">
            {strings.selfDevSafetyNote}
          </p>
        </div>
      </section>

      {/* Run Self-Reflection & Evolution Cycle */}
      <section className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
          <Wand2 className="w-3.5 h-3.5" style={{ color: palette.accentCss }} />
          <span>{strings.selfDevEvolveTitle}</span>
        </h4>
        <form onSubmit={handleRunEvolution} className="space-y-2.5">
          <input
            type="text"
            value={goalInput}
            onChange={(e) => setGoalInput(e.target.value)}
            disabled={!permissions.enabled || evolving}
            placeholder={strings.selfDevGoalPlaceholder}
            className="w-full min-h-[42px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30 disabled:opacity-45"
          />
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] text-slate-400">
              {permissions.enabled
                ? strings.selfDevReadyHint
                : strings.selfDevTurnOnHint}
            </span>
            <button
              type="submit"
              disabled={!permissions.enabled || evolving}
              style={{ backgroundColor: palette.accentCss, color: '#030712' }}
              className="min-h-[40px] px-4 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {evolving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>{evolving ? strings.selfDevEvolving : strings.selfDevRunBtn}</span>
            </button>
          </div>
        </form>

        {evolveError && (
          <p className="text-xs text-rose-300">{evolveError}</p>
        )}
        {evolveSummary && (
          <div className="p-3 rounded-xl bg-[#080d17] border border-white/10 text-xs text-slate-200 leading-relaxed">
            {evolveSummary}
          </div>
        )}
      </section>

      {/* Self-Created Custom Skills */}
      <section className="space-y-2.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          {strings.selfDevSkillsTitle} ({skills.length})
        </h4>
        {skills.length === 0 ? (
          <p className="text-xs text-slate-500 px-1">{strings.selfDevNoSkills}</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {skills.map((skill) => (
              <div
                key={skill.id}
                className="p-3 rounded-xl bg-[#0e1524] border border-white/10 flex flex-col justify-between gap-2.5"
              >
                <div>
                  <p className="text-xs font-semibold text-white">{skill.name}</p>
                  <p className="text-[11px] text-slate-400 mt-0.5 line-clamp-2">
                    {skill.description || skill.promptTemplate}
                  </p>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      onCloseModal();
                      onAskVeer(skill.promptTemplate);
                    }}
                    className="min-h-[34px] px-3 rounded-lg bg-[#162036] border border-white/12 text-[11px] font-medium text-slate-100 hover:border-white/30 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Play className="w-3 h-3" />
                    <span>{strings.selfDevRunSkill}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteSkill(skill.id)}
                    className="min-h-[34px] min-w-[34px] rounded-lg text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 flex items-center justify-center cursor-pointer"
                    aria-label={strings.deleteNote}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Active Self-Developed Behavior Rules */}
      <section className="space-y-2.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          {strings.selfDevRulesTitle} ({rules.length})
        </h4>
        {rules.length === 0 ? (
          <p className="text-xs text-slate-500 px-1">{strings.selfDevNoRules}</p>
        ) : (
          <div className="space-y-2">
            {rules.map((rule) => (
              <div
                key={rule.id}
                className="p-3 rounded-xl bg-[#0e1524] border border-white/10 flex items-start justify-between gap-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-white">{rule.title}</p>
                  <p className="text-xs text-slate-300 mt-0.5 leading-relaxed">
                    {rule.instruction}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => onToggleRule(rule.id)}
                    className={`min-h-[32px] px-2.5 rounded-lg text-[11px] font-medium border cursor-pointer ${
                      rule.active
                        ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200'
                        : 'bg-[#080d17] border-white/10 text-slate-400'
                    }`}
                  >
                    {rule.active ? 'ON' : 'OFF'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteRule(rule.id)}
                    className="min-h-[32px] min-w-[32px] rounded-lg text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 flex items-center justify-center cursor-pointer"
                    aria-label={strings.deleteNote}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Evolution Audit Log & Reset */}
      {log.length > 0 && (
        <section className="pt-2 border-t border-white/8 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              {strings.selfDevLogTitle} ({log.length})
            </h4>
            <button
              type="button"
              onClick={onResetAll}
              className="min-h-[32px] px-2.5 rounded-lg bg-[#1b1116] border border-rose-500/25 text-[11px] font-medium text-rose-200 hover:text-white flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{strings.selfDevResetAll}</span>
            </button>
          </div>
          <div className="space-y-1.5">
            {log.slice(0, 6).map((item) => (
              <div
                key={item.id}
                className="px-3 py-2 rounded-lg bg-[#080d17] border border-white/6 flex items-center justify-between gap-2 text-[11px]"
              >
                <span className="text-slate-200 truncate">{item.title}</span>
                <span className="text-slate-500 shrink-0 uppercase">
                  {item.kind.replace('_', ' ')}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
