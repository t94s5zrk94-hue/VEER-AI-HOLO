import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

export type VisualKind =
  | 'chart'
  | 'diagram'
  | 'illustration'
  | 'comparison'
  | 'infographic';

export interface VisualChartSeriesPoint {
  label: string;
  value: number;
  secondaryValue?: number;
  note?: string;
}

export interface VisualDiagramNode {
  id: string;
  label: string;
  subtitle?: string;
  group?: string;
  detail?: string;
}

export interface VisualDiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export interface VisualComparisonRow {
  metric: string;
  leftValue: string;
  rightValue: string;
  leftScore: number; // 0-100
  rightScore: number; // 0-100
}

export interface VisualInfographicStep {
  title: string;
  detail: string;
  metric?: string;
  icon?: string;
}

export interface VisualHeroMetric {
  value: string;
  label: string;
  highlight?: string;
}

export interface VisualBreakdownBar {
  label: string;
  valueText: string;
  percent: number;
  note?: string;
}

export interface VisualKpiItem {
  label: string;
  value: string;
  note?: string;
  trend?: 'up' | 'down' | 'neutral';
  percent?: number;
}

export interface VisualArtifact {
  id: string;
  kind: VisualKind;
  title: string;
  subtitle?: string;
  summary?: string;
  createdAt: number;
  prompt?: string;
  // Kind: 'chart'
  chartType?: 'bar' | 'line' | 'donut';
  unit?: string;
  seriesLabel?: string;
  secondarySeriesLabel?: string;
  dataPoints?: VisualChartSeriesPoint[];
  // Kind: 'diagram'
  diagramLayout?: 'flow' | 'architecture' | 'cycle';
  nodes?: VisualDiagramNode[];
  edges?: VisualDiagramEdge[];
  // Kind: 'illustration'
  svgMarkup?: string;
  caption?: string;
  // Kind: 'comparison'
  leftTitle?: string;
  rightTitle?: string;
  comparisonRows?: VisualComparisonRow[];
  verdict?: string;
  // Kind: 'infographic'
  heroMetric?: VisualHeroMetric;
  kpis?: VisualKpiItem[];
  breakdownBars?: VisualBreakdownBar[];
  steps?: VisualInfographicStep[];
  keyTakeaways?: string[];
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'defs',
  'lineargradient',
  'radialgradient',
  'stop',
  'filter',
  'fegaussianblur',
  'femerge',
  'femergenode',
  'fedropshadow',
  'clippath',
  'mask',
  'pattern',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'path',
  'text',
  'tspan',
  'title',
  'desc',
  'animate',
  'animatetransform',
]);

/**
 * Strictly sanitizes AI-generated SVG markup to guarantee zero XSS/script/external-resource risk
 * and consistent 800x500 viewBox framing.
 */
export function sanitizeSvgMarkup(rawSvg: string): string {
  if (!rawSvg || typeof rawSvg !== 'string') return '';

  // Extract the first <svg ...>...</svg> block if wrapped in markdown fences or prose
  const match = rawSvg.match(/<svg[\s\S]*?<\/svg>/i);
  if (!match) return '';

  let svg = match[0];

  // Strip dangerous elements completely including their contents
  svg = svg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[\s\S]*?>/gi, '')
    .replace(/<image[\s\S]*?>/gi, '')
    .replace(/<use[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  // Remove any disallowed tags while preserving safe SVG primitives
  svg = svg.replace(/<\/?([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g, (full, tagName, attrs) => {
    const lower = String(tagName).toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(lower)) {
      return '';
    }
    if (full.startsWith('</')) {
      return `</${tagName}>`;
    }
    // Strip event handlers, javascript: URIs, external url(http...) references, and href attributes
    const cleanAttrs = String(attrs)
      .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/\s(xlink:)?href\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/javascript:/gi, '')
      .replace(/url\(\s*['"]?https?:[^)]+\)/gi, 'none');
    return `<${tagName}${cleanAttrs}>`;
  });

  // Ensure viewBox and responsive dimensions on root <svg>
  svg = svg.replace(/<svg([^>]*)>/i, (_full, attrs) => {
    let nextAttrs = String(attrs)
      .replace(/\swidth\s*=\s*("[^"]*"|'[^']*')/gi, '')
      .replace(/\sheight\s*=\s*("[^"]*"|'[^']*')/gi, '');
    if (!/viewBox\s*=/i.test(nextAttrs)) {
      nextAttrs += ' viewBox="0 0 800 500"';
    }
    if (!/xmlns\s*=/i.test(nextAttrs)) {
      nextAttrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    return `<svg${nextAttrs} width="100%" height="100%" preserveAspectRatio="xMidYMid meet">`;
  });

  return svg.trim();
}

function getLangInstruction(language: string): string {
  if (language === 'gu') {
    return 'Write all titles, labels, subtitles, KPIs, and annotations in clear, natural Gujarati (ગુજરાતી) with concise technical terms where helpful.';
  }
  if (language === 'hi') {
    return 'Write all titles, labels, subtitles, KPIs, and annotations in clear, natural Hindi (हिन्दी) with concise technical terms where helpful.';
  }
  return 'Write all titles, labels, subtitles, KPIs, and annotations in crisp, natural English.';
}

async function generateJsonWithResilience(
  prompt: string,
  responseSchema: Record<string, unknown>,
): Promise<string> {
  const models: Array<{ model: string; level: ThinkingLevel; timeoutMs: number }> = [
    { model: 'gemini-4-hydrogen', level: ThinkingLevel.LOW, timeoutMs: 14000 },
    { model: 'gemini-3.5-flash-lite', level: ThinkingLevel.MINIMAL, timeoutMs: 14000 },
  ];

  const withTimeout = async <T,>(p: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('MODEL_TIMEOUT')), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let lastErr: unknown;
  for (let i = 0; i < models.length; i++) {
    const { model, level, timeoutMs } = models[i];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await withTimeout(
          ai.models.generateContent({
            model,
            contents: prompt,
            config: {
              thinkingConfig: { thinkingLevel: level },
              responseMimeType: 'application/json',
              responseSchema,
            },
          }),
          timeoutMs,
        );
        const txt = (res.text ?? '').trim();
        if (txt) return txt;
        throw new Error('Empty JSON output from visual renderer.');
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('MODEL_TIMEOUT')) {
          break; // Immediately move to faster fallback model
        }
        const isTransient =
          msg.includes('503') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('high demand') ||
          msg.includes('temporarily');
        if (!isTransient) {
          break;
        }
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Visual rendering failed.');
}

async function generateVectorIllustration(
  topic: string,
  language: string,
  accentHex: string,
  contextNote?: string,
): Promise<VisualArtifact> {
  const langRule = getLangInstruction(language);

  const prompt = [
    `Create a rich, clean, museum-grade vector illustration / visual blueprint in pure SVG for: "${topic}".`,
    contextNote ? `Additional context / facts to reflect accurately: ${contextNote}` : '',
    langRule,
    `Design system requirements:`,
    `- Exact canvas: viewBox="0 0 800 500".`,
    `- Dark obsidian studio backdrop (#070b14 to #0f172a radial/linear gradient) with subtle technical grid or atmospheric depth.`,
    `- Primary accent glow: ${accentHex}, paired with harmonious highlights (#f8fafc, #94a3b8, #fbbf24, #34d399 as appropriate for the subject).`,
    `- Use rich layered <defs> gradients, soft glow filters (<feGaussianBlur>), crisp paths, geometric/organic illustrations, callout leader lines, and legible typography (font-family="Plus Jakarta Sans, sans-serif", font-size 13px to 24px, high contrast #f8fafc / #cbd5e1).`,
    `- Include 1-3 subtle <animate> or <animateTransform> touches (e.g., gentle glow pulse, orbit, or flow dash) so the visual feels alive.`,
    `- Ensure NO text clips outside the 800x500 canvas and NO overlapping text labels.`,
    `- NEVER use <script>, <foreignObject>, <image>, or external URLs.`,
    `Return valid JSON matching the schema with title, subtitle, caption, and svgMarkup.`,
  ]
    .filter(Boolean)
    .join('\n');

  const rawJson = await generateJsonWithResilience(prompt, {
    type: Type.OBJECT,
    properties: {
      title: { type: Type.STRING },
      subtitle: { type: Type.STRING },
      caption: { type: Type.STRING },
      svgMarkup: {
        type: Type.STRING,
        description: 'Complete self-contained <svg viewBox="0 0 800 500" ...>...</svg> artwork.',
      },
    },
    required: ['title', 'subtitle', 'caption', 'svgMarkup'],
  });

  const parsed = JSON.parse(rawJson) as {
    title?: string;
    subtitle?: string;
    caption?: string;
    svgMarkup?: string;
  };

  const cleanSvg = sanitizeSvgMarkup(parsed.svgMarkup ?? '');
  if (!cleanSvg) {
    throw new Error('Vector illustration rendering returned empty artwork.');
  }

  return {
    id: `vis-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'illustration',
    title: (parsed.title || topic).slice(0, 100),
    subtitle: (parsed.subtitle || '').slice(0, 140),
    summary: (parsed.caption || '').slice(0, 260),
    caption: (parsed.caption || '').slice(0, 260),
    svgMarkup: cleanSvg,
    prompt: topic,
    createdAt: Date.now(),
  };
}

async function generateInfographicSceneSvg(
  topic: string,
  language: string,
  accentHex: string,
  contextNote?: string,
): Promise<string> {
  const langRule = getLangInstruction(language);

  const prompt = [
    `Output ONLY a single clean, self-contained <svg viewBox="0 0 800 420" xmlns="http://www.w3.org/2000/svg">...</svg> visual infographic illustration for: "${topic}".`,
    contextNote ? `Factual context: ${contextNote}` : '',
    langRule,
    `VISUAL-FIRST RULES (NO text-only boxes! Draw REAL recognizable vector artwork):`,
    `- 80% of the canvas MUST be bold, clear vector graphics depicting the subject:`,
    `  * Medical/body (e.g. Paracetamol): stylized human torso silhouette, pill/capsule, stomach, liver, kidneys, glowing blood pathway with curved flow arrows and short organ callouts.`,
    `  * Solar/energy: glowing sun, angled solar panels on roof, inverter, energy flow cables, home silhouette, battery gauge.`,
    `  * Space/ISRO: curved Earth, rocket + flame, orbital trajectory arc, Moon surface & lander.`,
    `  * Finance/schemes: coin stacks, rising growth chart curve, vault/shield icon, visual flow arrows.`,
    `  * General: iconic vector objects, cross-sections, silhouettes, and directional flow arrows.`,
    `- Dark obsidian studio background (#060b16 to #0f172a gradient) + subtle grid.`,
    `- Colors: primary ${accentHex}, emerald #34d399, amber #fbbf24, coral #fb7185, crisp white #f8fafc.`,
    `- Use clean <defs> gradients, simple crisp <path>/<circle>/<rect>/<polygon> artwork, curved arrows, and 1-2 gentle <animate> pulses.`,
    `- Keep text minimal: ONLY 4-6 short 1-3 word callout labels inside safe bounds (x:35..765, y:35..390).`,
    `- Keep total SVG concise (~60-110 lines). NEVER include <script>, <foreignObject>, <image>, or markdown commentary outside <svg>...</svg>.`,
  ]
    .filter(Boolean)
    .join('\n');

  const runWithTimeout = async <T,>(p: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('SVG_TIMEOUT')), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const models: Array<{ id: string; level: ThinkingLevel }> = [
    { id: 'gemini-4-hydrogen', level: ThinkingLevel.LOW },
    { id: 'gemini-3.5-flash-lite', level: ThinkingLevel.MINIMAL },
  ];
  for (const model of models) {
    try {
      const res = await runWithTimeout(
        ai.models.generateContent({
          model: model.id,
          contents: prompt,
          config: {
            thinkingConfig: { thinkingLevel: model.level },
            maxOutputTokens: 3200,
          },
        }),
        16000,
      );
      const clean = sanitizeSvgMarkup(res.text ?? '');
      if (clean && clean.length > 200) {
        return clean;
      }
    } catch {
      // Try fallback model or gracefully return empty
    }
  }
  return '';
}

async function generateRichInfographic(
  topic: string,
  language: string,
  accentHex: string,
  contextNote?: string,
): Promise<VisualArtifact> {
  const langRule = getLangInstruction(language);

  const prompt = [
    `You are Veer AI's Editorial Infographic Rendering Engine.`,
    `Create a deeply informative, visually scannable, publication-grade infographic specification for: "${topic}".`,
    contextNote ? `Real-time / factual context to incorporate accurately: ${contextNote}` : '',
    langRule,
    `STRICT REQUIREMENTS — populate ALL 5 visual infographic layers completely with accurate, concrete facts & numbers:`,
    `1) heroMetric: { value (big headline stat/number/metric, e.g. "₹78,000" or "30-60 મિનિટ"), label (short headline label), highlight (1 crisp concise sentence under 10 words) }.`,
    `2) kpis: 3 to 4 crisp KPI stat cards ({ label, value, note, trend: "up" | "down" | "neutral", percent (integer 10..100 representing visual gauge fill for this metric) }).`,
    `3) breakdownBars: 3 to 5 proportional visual ratio bars ({ label, valueText, percent (10 to 100), note }) comparing key tiers, shares, components, costs, or impacts (should feel meaningful in a donut chart + bar breakdown).`,
    `4) steps: 4 to 5 numbered sequential visual stages ({ title, detail (concise 1 short sentence), metric, icon (one of: pill, heart, brain, body, sun, bolt, shield, rocket, coins, leaf, water, flame, clock, chart, globe, cpu, check) }).`,
    `5) keyTakeaways: 3 crisp, concise, actionable takeaways.`,
    `Keep every label concise and punchy so visuals shine without dense walls of text.`,
  ]
    .filter(Boolean)
    .join('\n');

  const structuredSchema = {
    type: Type.OBJECT,
    properties: {
      title: { type: Type.STRING },
      subtitle: { type: Type.STRING },
      summary: { type: Type.STRING },
      heroMetric: {
        type: Type.OBJECT,
        properties: {
          value: { type: Type.STRING },
          label: { type: Type.STRING },
          highlight: { type: Type.STRING },
        },
        required: ['value', 'label', 'highlight'],
      },
      kpis: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            label: { type: Type.STRING },
            value: { type: Type.STRING },
            note: { type: Type.STRING },
            trend: { type: Type.STRING },
            percent: { type: Type.NUMBER },
          },
          required: ['label', 'value', 'trend', 'percent'],
        },
      },
      breakdownBars: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            label: { type: Type.STRING },
            valueText: { type: Type.STRING },
            percent: { type: Type.NUMBER },
            note: { type: Type.STRING },
          },
          required: ['label', 'valueText', 'percent'],
        },
      },
      steps: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            detail: { type: Type.STRING },
            metric: { type: Type.STRING },
            icon: { type: Type.STRING },
          },
          required: ['title', 'detail', 'icon'],
        },
      },
      keyTakeaways: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
      },
    },
    required: [
      'title',
      'subtitle',
      'summary',
      'heroMetric',
      'kpis',
      'breakdownBars',
      'steps',
      'keyTakeaways',
    ],
  };

  // Run structured data + bespoke visual SVG illustration IN PARALLEL so total latency stays fast
  const [structuredRes, svgRes] = await Promise.allSettled([
    generateJsonWithResilience(prompt, structuredSchema),
    generateInfographicSceneSvg(topic, language, accentHex, contextNote),
  ]);

  if (structuredRes.status === 'rejected') {
    throw structuredRes.reason;
  }

  const parsed = JSON.parse(structuredRes.value) as Partial<VisualArtifact>;
  const sceneSvg =
    svgRes.status === 'fulfilled' && svgRes.value ? svgRes.value : undefined;

  return {
    id: `vis-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'infographic',
    title: (parsed.title || topic).slice(0, 100),
    subtitle: parsed.subtitle?.slice(0, 140),
    summary: parsed.summary?.slice(0, 280),
    createdAt: Date.now(),
    prompt: topic,
    svgMarkup: sceneSvg,
    heroMetric:
      parsed.heroMetric && parsed.heroMetric.value && parsed.heroMetric.label
        ? {
            value: String(parsed.heroMetric.value).slice(0, 48),
            label: String(parsed.heroMetric.label).slice(0, 80),
            highlight: parsed.heroMetric.highlight
              ? String(parsed.heroMetric.highlight).slice(0, 140)
              : undefined,
          }
        : undefined,
    kpis: Array.isArray(parsed.kpis)
      ? parsed.kpis.slice(0, 4).map((k) => ({
          label: String(k.label || '').slice(0, 60),
          value: String(k.value || '').slice(0, 40),
          note: k.note ? String(k.note).slice(0, 80) : undefined,
          trend:
            k.trend === 'up' || k.trend === 'down' || k.trend === 'neutral'
              ? k.trend
              : 'neutral',
          percent:
            typeof k.percent === 'number' && Number.isFinite(k.percent)
              ? Math.max(8, Math.min(100, Math.round(k.percent)))
              : undefined,
        }))
      : undefined,
    breakdownBars: Array.isArray(parsed.breakdownBars)
      ? parsed.breakdownBars.slice(0, 5).map((b) => ({
          label: String(b.label || '').slice(0, 64),
          valueText: String(b.valueText || '').slice(0, 32),
          percent: Math.max(8, Math.min(100, Number(b.percent) || 50)),
          note: b.note ? String(b.note).slice(0, 90) : undefined,
        }))
      : undefined,
    steps: Array.isArray(parsed.steps)
      ? parsed.steps.slice(0, 6).map((s) => ({
          title: String(s.title || '').slice(0, 72),
          detail: String(s.detail || '').slice(0, 180),
          metric: s.metric ? String(s.metric).slice(0, 36) : undefined,
          icon: s.icon ? String(s.icon).toLowerCase().slice(0, 24) : undefined,
        }))
      : undefined,
    keyTakeaways: Array.isArray(parsed.keyTakeaways)
      ? parsed.keyTakeaways
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .slice(0, 4)
      : undefined,
  };
}

export async function generateVisualArtifact(options: {
  topic: string;
  requestedKind?: VisualKind | 'auto';
  language?: string;
  accentHex?: string;
  contextNote?: string;
}): Promise<VisualArtifact> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const topic = options.topic.trim().slice(0, 400);
  if (!topic) {
    throw new Error('Visual topic is required.');
  }
  const language = options.language || 'gu';
  const accentHex = options.accentHex || '#38bdf8';
  const requestedKind = options.requestedKind || 'auto';

  // Fast-path when user explicitly requests an infographic — guarantees bespoke SVG artwork + all 5 visual layers
  if (requestedKind === 'infographic') {
    return await generateRichInfographic(
      topic,
      language,
      accentHex,
      options.contextNote,
    );
  }

  // Fast-path when user explicitly requests an illustration / scene / artwork / blueprint drawing
  if (requestedKind === 'illustration') {
    return await generateVectorIllustration(
      topic,
      language,
      accentHex,
      options.contextNote,
    );
  }

  // Decide the best structured visual kind (preferring rich infographics for clarity)
  const langRule = getLangInstruction(language);
  const kindInstruction =
    requestedKind === 'auto'
      ? `Choose the SINGLE best visual kind for this topic (PREFER "infographic" for most educational, business, news, finance, science, scheme, or general explanations because it delivers rich visual stats, breakdown bars, timeline stages, and takeaways all together):
- "infographic" (PREFERRED DEFAULT): rich visual poster with a Hero Metric, 3-4 KPI cards, 3-5 visual breakdown ratio bars, 4-5 numbered timeline stages, and 2-3 key takeaways.
- "chart": ONLY when the user specifically wants a pure numeric graph/plot/trend line.
- "diagram": ONLY when the user specifically wants a connected architecture or process flowchart.
- "comparison": when comparing 2 specific items/options side-by-side (A vs B).
- "illustration": ONLY when the user specifically asks to draw/paint a picture, scene, logo, or visual sketch.`
      : `You MUST use kind="${requestedKind}".`;

  const plannerPrompt = [
    `You are Veer AI's Visual & Infographic Rendering Engine.`,
    `Generate a clean, accurate, high-impact visual infographic specification for: "${topic}".`,
    options.contextNote ? `Real-time / factual context to incorporate accurately: ${options.contextNote}` : '',
    kindInstruction,
    langRule,
    `Rules:`,
    `- For "infographic": ALWAYS populate ALL of these rich visual layers:`,
    `  1) heroMetric: { value (big headline stat/number/fact), label (short title), highlight (1-line insight) }.`,
    `  2) kpis: 3 to 4 crisp stat cards ({ label, value, note, trend: "up"|"down"|"neutral" }).`,
    `  3) breakdownBars: 3 to 5 proportional visual bars ({ label, valueText, percent (10..100), note }) showing relative share, impact, score, or contribution.`,
    `  4) steps: 4 to 5 structured visual timeline stages ({ title, detail, metric }).`,
    `  5) keyTakeaways: 2 to 3 crisp, memorable bullet takeaways.`,
    `- For "chart": provide chartType ("bar" | "line" | "donut"), unit, seriesLabel, and 4 to 7 realistic accurate dataPoints.`,
    `- For "diagram": provide diagramLayout ("flow" | "architecture" | "cycle"), 4 to 6 concise nodes (with short id n1..n6, label, subtitle, group, and helpful detail), and directed edges connecting them.`,
    `- For "comparison": provide leftTitle, rightTitle, 4 to 5 comparisonRows (with leftScore & rightScore 0..100), and a concise verdict.`,
    `- For "illustration": set kind="illustration" and provide title, subtitle, and summary.`,
  ]
    .filter(Boolean)
    .join('\n');

  const rawJson = await generateJsonWithResilience(plannerPrompt, {
    type: Type.OBJECT,
    properties: {
      kind: {
        type: Type.STRING,
        description: 'One of: infographic, chart, diagram, illustration, comparison',
      },
      title: { type: Type.STRING },
      subtitle: { type: Type.STRING },
      summary: { type: Type.STRING },
      heroMetric: {
        type: Type.OBJECT,
        properties: {
          value: { type: Type.STRING },
          label: { type: Type.STRING },
          highlight: { type: Type.STRING },
        },
        required: ['value', 'label'],
      },
      kpis: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            label: { type: Type.STRING },
            value: { type: Type.STRING },
            note: { type: Type.STRING },
            trend: { type: Type.STRING },
          },
          required: ['label', 'value'],
        },
      },
      breakdownBars: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            label: { type: Type.STRING },
            valueText: { type: Type.STRING },
            percent: { type: Type.NUMBER },
            note: { type: Type.STRING },
          },
          required: ['label', 'valueText', 'percent'],
        },
      },
      steps: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            detail: { type: Type.STRING },
            metric: { type: Type.STRING },
          },
          required: ['title', 'detail'],
        },
      },
      keyTakeaways: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
      },
      chartType: { type: Type.STRING },
      unit: { type: Type.STRING },
      seriesLabel: { type: Type.STRING },
      secondarySeriesLabel: { type: Type.STRING },
      dataPoints: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            label: { type: Type.STRING },
            value: { type: Type.NUMBER },
            secondaryValue: { type: Type.NUMBER },
            note: { type: Type.STRING },
          },
          required: ['label', 'value'],
        },
      },
      diagramLayout: { type: Type.STRING },
      nodes: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            id: { type: Type.STRING },
            label: { type: Type.STRING },
            subtitle: { type: Type.STRING },
            group: { type: Type.STRING },
            detail: { type: Type.STRING },
          },
          required: ['id', 'label'],
        },
      },
      edges: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            from: { type: Type.STRING },
            to: { type: Type.STRING },
            label: { type: Type.STRING },
          },
          required: ['from', 'to'],
        },
      },
      leftTitle: { type: Type.STRING },
      rightTitle: { type: Type.STRING },
      comparisonRows: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            metric: { type: Type.STRING },
            leftValue: { type: Type.STRING },
            rightValue: { type: Type.STRING },
            leftScore: { type: Type.NUMBER },
            rightScore: { type: Type.NUMBER },
          },
          required: ['metric', 'leftValue', 'rightValue', 'leftScore', 'rightScore'],
        },
      },
      verdict: { type: Type.STRING },
    },
    required: ['kind', 'title', 'summary'],
  });

  const parsed = JSON.parse(rawJson) as Partial<VisualArtifact>;
  const validKinds: VisualKind[] = [
    'chart',
    'diagram',
    'illustration',
    'comparison',
    'infographic',
  ];
  const chosenKind: VisualKind = validKinds.includes(parsed.kind as VisualKind)
    ? (parsed.kind as VisualKind)
    : requestedKind !== 'auto'
      ? requestedKind
      : 'infographic';

  // If planner selected illustration, call our dedicated SVG vector renderer
  if (chosenKind === 'illustration') {
    return await generateVectorIllustration(
      topic,
      language,
      accentHex,
      options.contextNote || parsed.summary,
    );
  }

  // If planner selected infographic in auto mode, guarantee bespoke SVG artwork + all 5 layers
  if (chosenKind === 'infographic') {
    const hasFullLayers =
      Boolean(parsed.heroMetric?.value) &&
      Array.isArray(parsed.kpis) &&
      parsed.kpis.length > 0 &&
      Array.isArray(parsed.breakdownBars) &&
      parsed.breakdownBars.length > 0 &&
      Array.isArray(parsed.steps) &&
      parsed.steps.length > 0 &&
      Array.isArray(parsed.keyTakeaways) &&
      parsed.keyTakeaways.length > 0;

    if (!hasFullLayers) {
      return await generateRichInfographic(
        topic,
        language,
        accentHex,
        options.contextNote || parsed.summary,
      );
    }

    try {
      const sceneSvg = await generateInfographicSceneSvg(
        topic,
        language,
        accentHex,
        options.contextNote || parsed.summary,
      );
      if (sceneSvg) {
        parsed.svgMarkup = sceneSvg;
      }
    } catch {
      // Proceed gracefully with structured infographic charts if SVG generation fails transiently
    }
  }

  return {
    id: `vis-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: chosenKind,
    title: (parsed.title || topic).slice(0, 100),
    subtitle: parsed.subtitle?.slice(0, 140),
    summary: parsed.summary?.slice(0, 280),
    createdAt: Date.now(),
    prompt: topic,
    svgMarkup: parsed.svgMarkup,
    chartType:
      parsed.chartType === 'line' || parsed.chartType === 'donut'
        ? parsed.chartType
        : 'bar',
    unit: parsed.unit,
    seriesLabel: parsed.seriesLabel,
    secondarySeriesLabel: parsed.secondarySeriesLabel,
    dataPoints: Array.isArray(parsed.dataPoints)
      ? parsed.dataPoints.slice(0, 8)
      : undefined,
    diagramLayout:
      parsed.diagramLayout === 'architecture' || parsed.diagramLayout === 'cycle'
        ? parsed.diagramLayout
        : 'flow',
    nodes: Array.isArray(parsed.nodes) ? parsed.nodes.slice(0, 7) : undefined,
    edges: Array.isArray(parsed.edges) ? parsed.edges.slice(0, 10) : undefined,
    leftTitle: parsed.leftTitle,
    rightTitle: parsed.rightTitle,
    comparisonRows: Array.isArray(parsed.comparisonRows)
      ? parsed.comparisonRows.slice(0, 6).map((row) => ({
          ...row,
          leftScore: Math.max(0, Math.min(100, Number(row.leftScore) || 50)),
          rightScore: Math.max(0, Math.min(100, Number(row.rightScore) || 50)),
        }))
      : undefined,
    verdict: parsed.verdict,
    heroMetric:
      parsed.heroMetric && parsed.heroMetric.value && parsed.heroMetric.label
        ? {
            value: String(parsed.heroMetric.value).slice(0, 48),
            label: String(parsed.heroMetric.label).slice(0, 80),
            highlight: parsed.heroMetric.highlight
              ? String(parsed.heroMetric.highlight).slice(0, 140)
              : undefined,
          }
        : undefined,
    kpis: Array.isArray(parsed.kpis)
      ? parsed.kpis.slice(0, 4).map((k) => ({
          label: String(k.label || '').slice(0, 60),
          value: String(k.value || '').slice(0, 40),
          note: k.note ? String(k.note).slice(0, 80) : undefined,
          trend:
            k.trend === 'up' || k.trend === 'down' || k.trend === 'neutral'
              ? k.trend
              : 'neutral',
        }))
      : undefined,
    breakdownBars: Array.isArray(parsed.breakdownBars)
      ? parsed.breakdownBars.slice(0, 5).map((b) => ({
          label: String(b.label || '').slice(0, 64),
          valueText: String(b.valueText || '').slice(0, 32),
          percent: Math.max(6, Math.min(100, Number(b.percent) || 50)),
          note: b.note ? String(b.note).slice(0, 90) : undefined,
        }))
      : undefined,
    steps: Array.isArray(parsed.steps) ? parsed.steps.slice(0, 6) : undefined,
    keyTakeaways: Array.isArray(parsed.keyTakeaways)
      ? parsed.keyTakeaways
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .slice(0, 4)
      : undefined,
  };
}
