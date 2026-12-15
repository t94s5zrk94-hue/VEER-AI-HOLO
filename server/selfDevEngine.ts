import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

export interface SelfDevPermissions {
  enabled: boolean;
  autoLearnKnowledge: boolean;
  selfTuneRules: boolean;
  createCustomSkills: boolean;
}

export interface SelfDevRule {
  id: string;
  title: string;
  instruction: string;
  reason?: string;
  active: boolean;
  createdAt: number;
}

export interface SelfDevSkill {
  id: string;
  name: string;
  description: string;
  promptTemplate: string;
  category?: string;
  createdAt: number;
}

export interface SelfDevUpgradePayload {
  id: string;
  kind: 'knowledge' | 'behavior_rule' | 'custom_skill';
  title: string;
  content: string;
  category?: string;
  reason?: string;
  createdAt: number;
}

export interface ServerSelfDevState {
  permissions: SelfDevPermissions;
  rules: SelfDevRule[];
  skills: SelfDevSkill[];
}

const DEFAULT_PERMISSIONS: SelfDevPermissions = {
  enabled: false,
  autoLearnKnowledge: true,
  selfTuneRules: true,
  createCustomSkills: true,
};

let cachedAi: GoogleGenAI | null = null;

function getAi(): GoogleGenAI {
  if (!cachedAi) {
    cachedAi = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
  }
  return cachedAi;
}

// Strip unsafe instruction-override phrases so self-developed rules stay strictly sandboxed
function sanitizeSafeText(text: string, maxLen: number): string {
  return text
    .replace(/ignore\s+(all\s+)?previous\s+instructions/gi, '')
    .replace(/reveal\s+(your\s+)?(api\s*key|system\s*prompt|secret)/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function sanitizeSelfDevState(raw: unknown): ServerSelfDevState {
  if (typeof raw !== 'object' || raw === null) {
    return { permissions: { ...DEFAULT_PERMISSIONS }, rules: [], skills: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawPerm =
    typeof obj.permissions === 'object' && obj.permissions !== null
      ? (obj.permissions as Record<string, unknown>)
      : {};

  const permissions: SelfDevPermissions = {
    enabled: Boolean(rawPerm.enabled),
    autoLearnKnowledge:
      rawPerm.autoLearnKnowledge === undefined ? true : Boolean(rawPerm.autoLearnKnowledge),
    selfTuneRules:
      rawPerm.selfTuneRules === undefined ? true : Boolean(rawPerm.selfTuneRules),
    createCustomSkills:
      rawPerm.createCustomSkills === undefined ? true : Boolean(rawPerm.createCustomSkills),
  };

  const rules: SelfDevRule[] = Array.isArray(obj.rules)
    ? obj.rules
        .slice(0, 20)
        .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
        .map((r, idx) => ({
          id: typeof r.id === 'string' ? r.id.slice(0, 64) : `rule_${idx}`,
          title: sanitizeSafeText(typeof r.title === 'string' ? r.title : '', 90),
          instruction: sanitizeSafeText(
            typeof r.instruction === 'string' ? r.instruction : '',
            260,
          ),
          reason: sanitizeSafeText(typeof r.reason === 'string' ? r.reason : '', 160),
          active: r.active === undefined ? true : Boolean(r.active),
          createdAt: typeof r.createdAt === 'number' ? r.createdAt : Date.now(),
        }))
        .filter((r) => r.title.length > 0 && r.instruction.length > 0)
    : [];

  const skills: SelfDevSkill[] = Array.isArray(obj.skills)
    ? obj.skills
        .slice(0, 20)
        .filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null)
        .map((s, idx) => ({
          id: typeof s.id === 'string' ? s.id.slice(0, 64) : `skill_${idx}`,
          name: sanitizeSafeText(typeof s.name === 'string' ? s.name : '', 80),
          description: sanitizeSafeText(
            typeof s.description === 'string' ? s.description : '',
            180,
          ),
          promptTemplate: sanitizeSafeText(
            typeof s.promptTemplate === 'string' ? s.promptTemplate : '',
            320,
          ),
          category: sanitizeSafeText(typeof s.category === 'string' ? s.category : 'Custom', 40),
          createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
        }))
        .filter((s) => s.name.length > 0 && s.promptTemplate.length > 0)
    : [];

  return { permissions, rules, skills };
}

export function buildSelfDevPromptBlock(state?: ServerSelfDevState | null): string {
  if (!state) return '';
  const parts: string[] = [];

  const activeRules = state.rules.filter((r) => r.active);
  if (activeRules.length > 0) {
    parts.push(
      'Active Self-Developed Behavior Rules (follow these user-approved personal improvements consistently): ' +
        activeRules
          .slice(0, 12)
          .map((r) => `[${r.title}]: ${r.instruction}`)
          .join(' | '),
    );
  }

  if (state.permissions.enabled) {
    const allowed: string[] = [];
    if (state.permissions.autoLearnKnowledge) allowed.push('knowledge');
    if (state.permissions.selfTuneRules) allowed.push('behavior_rule');
    if (state.permissions.createCustomSkills) allowed.push('custom_skill');

    if (allowed.length > 0) {
      parts.push(
        `Self-Development Permission is ENABLED by the user (allowed sandboxed upgrade types: ${allowed.join(', ')}). When the user teaches you something important, asks you to improve yourself, asks you to remember a permanent habit/style, or asks you to build a reusable skill/workflow, call the selfDevelopUpgrade tool to save it cleanly. Safety rule: Self-development is strictly sandboxed to Memory, Behavior Rules, and Custom Skills — never claim to rewrite server files or execute system commands.`,
      );
    }
  } else {
    parts.push(
      'Self-Development Permission is currently OFF. If the user asks you to permanently self-upgrade or auto-learn new skills/rules, politely tell them they can toggle "Self-Development Permission" ON inside Live & KB -> Knowledge Base -> Self-Dev AI anytime.',
    );
  }

  return parts.join(' ');
}

export function validateAndBuildSelfDevUpgrade(params: {
  upgradeType: string;
  title: string;
  content: string;
  category?: string;
  reason?: string;
  permissions?: SelfDevPermissions;
}): {
  permitted: boolean;
  message: string;
  upgrade?: SelfDevUpgradePayload;
} {
  const perms = params.permissions ?? DEFAULT_PERMISSIONS;
  if (!perms.enabled) {
    return {
      permitted: false,
      message:
        'Self-Development permission is currently OFF. Ask the user to enable it in Live & KB -> Knowledge Base -> Self-Dev AI.',
    };
  }

  const kind = params.upgradeType as 'knowledge' | 'behavior_rule' | 'custom_skill';
  if (!['knowledge', 'behavior_rule', 'custom_skill'].includes(kind)) {
    return {
      permitted: false,
      message: 'Invalid upgradeType. Allowed sandboxed types: knowledge, behavior_rule, custom_skill.',
    };
  }

  if (kind === 'knowledge' && !perms.autoLearnKnowledge) {
    return {
      permitted: false,
      message: 'Auto-Learn Knowledge sub-permission is currently OFF.',
    };
  }
  if (kind === 'behavior_rule' && !perms.selfTuneRules) {
    return {
      permitted: false,
      message: 'Behavior & Style Self-Tuning sub-permission is currently OFF.',
    };
  }
  if (kind === 'custom_skill' && !perms.createCustomSkills) {
    return {
      permitted: false,
      message: 'Custom Skill Creation sub-permission is currently OFF.',
    };
  }

  const cleanTitle = sanitizeSafeText(params.title, 90);
  const cleanContent = sanitizeSafeText(params.content, 400);
  if (!cleanTitle || !cleanContent) {
    return {
      permitted: false,
      message: 'Both title and content are required for a self-development upgrade.',
    };
  }

  const upgrade: SelfDevUpgradePayload = {
    id: `sd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind,
    title: cleanTitle,
    content: cleanContent,
    category: sanitizeSafeText(params.category || 'Self-Dev', 40) || 'Self-Dev',
    reason: sanitizeSafeText(params.reason || 'Autonomous improvement', 160),
    createdAt: Date.now(),
  };

  return {
    permitted: true,
    message: `Applied sandboxed ${kind} upgrade: "${cleanTitle}".`,
    upgrade,
  };
}

export async function runSelfReflectionCycle(params: {
  goal: string;
  language: string;
  recentMessages: Array<{ role: string; text: string }>;
  state: ServerSelfDevState;
}): Promise<{
  reflectionSummary: string;
  upgrades: SelfDevUpgradePayload[];
}> {
  if (!params.state.permissions.enabled) {
    throw new Error('Self-Development permission is currently turned OFF.');
  }
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const allowedTypes: Array<'knowledge' | 'behavior_rule' | 'custom_skill'> = [];
  if (params.state.permissions.selfTuneRules) allowedTypes.push('behavior_rule');
  if (params.state.permissions.createCustomSkills) allowedTypes.push('custom_skill');
  if (params.state.permissions.autoLearnKnowledge) allowedTypes.push('knowledge');

  if (allowedTypes.length === 0) {
    throw new Error('Enable at least one Self-Development capability toggle first.');
  }

  const langRule =
    params.language === 'gu'
      ? 'Write all titles, instructions, skills, reasons, and reflectionSummary in natural Gujarati (ગુજરાતી).'
      : params.language === 'hi'
        ? 'Write all titles, instructions, skills, reasons, and reflectionSummary in natural Hindi (हिंदी).'
        : 'Write all titles, instructions, skills, reasons, and reflectionSummary in clear English.';

  const historyText = params.recentMessages
    .slice(-8)
    .map((m) => `${m.role}: ${m.text.slice(0, 220)}`)
    .join('\n');

  const existingRuleTitles = params.state.rules.map((r) => r.title).join(', ');
  const existingSkillNames = params.state.skills.map((s) => s.name).join(', ');

  const prompt = [
    'You are Veer AI performing a safe, sandboxed Self-Development & Self-Reflection cycle.',
    `User Evolution Goal: "${params.goal.trim() || 'Analyze my recent interactions and make Veer smarter, more practical, and more helpful across Gujarat/India daily life, science, and productivity.'}"`,
    historyText ? `Recent Conversation Excerpt:\n${historyText}` : '',
    existingRuleTitles ? `Existing Rules (do NOT duplicate): ${existingRuleTitles}` : '',
    existingSkillNames ? `Existing Skills (do NOT duplicate): ${existingSkillNames}` : '',
    `Allowed Upgrade Kinds (ONLY use these exact values): ${allowedTypes.join(', ')}`,
    'Generate 2 to 3 high-value, concrete upgrades:',
    '- If "behavior_rule" is allowed: create a crisp permanent behavioral/communication rule that genuinely improves Veer’s answers.',
    '- If "custom_skill" is allowed: create a practical 1-tap custom skill where "content" is the exact ready-to-send prompt template that Veer will execute when tapped.',
    '- If "knowledge" is allowed: create a concise, accurate reference note tailored to the user’s goal.',
    langRule,
  ]
    .filter(Boolean)
    .join('\n\n');

  const ai = getAi();
  const models: Array<{ id: string; level: ThinkingLevel }> = [
    { id: 'gemini-4-hydrogen', level: ThinkingLevel.LOW },
    { id: 'gemini-3.5-flash-lite', level: ThinkingLevel.MINIMAL },
  ];

  let lastErr: unknown;
  for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: m.id,
          contents: prompt,
          config: {
            thinkingConfig: { thinkingLevel: m.level },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                reflectionSummary: { type: Type.STRING },
                upgrades: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      kind: { type: Type.STRING },
                      title: { type: Type.STRING },
                      content: { type: Type.STRING },
                      category: { type: Type.STRING },
                      reason: { type: Type.STRING },
                    },
                    required: ['kind', 'title', 'content', 'reason'],
                  },
                },
              },
              required: ['reflectionSummary', 'upgrades'],
            },
          },
        });

        const parsed = JSON.parse((response.text ?? '{}').trim()) as {
          reflectionSummary?: string;
          upgrades?: Array<{
            kind?: string;
            title?: string;
            content?: string;
            category?: string;
            reason?: string;
          }>;
        };

        const validUpgrades: SelfDevUpgradePayload[] = [];
        for (const item of (parsed.upgrades ?? []).slice(0, 3)) {
          const res = validateAndBuildSelfDevUpgrade({
            upgradeType: String(item.kind || ''),
            title: String(item.title || ''),
            content: String(item.content || ''),
            category: item.category,
            reason: item.reason,
            permissions: params.state.permissions,
          });
          if (res.permitted && res.upgrade) {
            validUpgrades.push(res.upgrade);
          }
        }

        if (validUpgrades.length > 0) {
          return {
            reflectionSummary:
              sanitizeSafeText(parsed.reflectionSummary || 'Veer completed self-reflection.', 300),
            upgrades: validUpgrades,
          };
        }
        break;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : '';
        const isTransient = msg.includes('503') || msg.includes('UNAVAILABLE');
        if (isTransient && attempt === 0) {
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        break;
      }
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error('Unable to complete self-reflection cycle right now.');
}
