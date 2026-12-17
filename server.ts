import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'crypto';
import {
  type Content,
  GoogleGenAI,
  type LiveServerMessage,
  Modality,
  type Part,
  ThinkingLevel,
  Type,
  type VoiceConfig,
} from '@google/genai';
import {
  BUILTIN_KNOWLEDGE_BASE,
  type CustomKnowledgeEntry,
  executeVeerTool,
  getCurrentDateTime,
  getLivePulseSnapshot,
  type LiveSource,
  VEER_LIVE_TOOLS,
} from './server/liveDataEngine.ts';
import {
  computeLiveDirections,
  MapsQuotaError,
  reverseGeocodeLocation,
  searchNearbyPlaces,
  type UserLocationContext,
} from './server/mapsService.ts';
import {
  extractGroundingSources,
  getGoogleApisCapabilities,
  getGoogleEnvironmentBundle,
  getGoogleSolarForPlace,
  runGoogleSearchGrounded,
  searchGoogleBooks,
} from './server/googleFreeApis.ts';
import {
  generateVisualArtifact,
  type VisualArtifact,
  type VisualKind,
} from './server/visualEngine.ts';
import {
  buildSelfDevPromptBlock,
  runSelfReflectionCycle,
  sanitizeSelfDevState,
  type SelfDevUpgradePayload,
  type ServerSelfDevState,
} from './server/selfDevEngine.ts';
import {
  generateAndStoreFile,
  type GeneratedFileArtifact,
  getStoredFileById,
  normalizeFileFormat,
  type SheetSpec,
  type SlideSpec,
  type ZipEntrySpec,
} from './server/fileGeneratorEngine.ts';
import { CompanionAuthController, resolveTrustProxyHops } from './server/companion/auth.ts';
import { CompanionRelayService } from './server/companion/relay.ts';
import { createCompanionAdminRouter } from './server/companion/routes.ts';
import { createCompanionStore } from './server/companion/store.ts';
import { createServerUpgradeHandler } from './server/wsUpgrade.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_VOICE = 'en-in-commercial-6';
const BASE_ALLOWED_VOICES = new Set([
  'en-in-commercial-6',
  'gu-in-concierge-1',
  'en-in-assistant-1',
  'en-in-assistant-10',
  'hi-in-assistant-10',
]);
const ALLOWED_LANGUAGES = new Set(['gu', 'hi', 'en']);

interface CatalogVoiceEntry {
  id: string;
  gender: string;
  lang: string;
  accent: string;
  desc: string;
}

let cachedIndianVoices: CatalogVoiceEntry[] | null = null;
const allowedCatalogIds = new Set<string>(BASE_ALLOWED_VOICES);
const customVoiceRegistry = new Map<string, string>(); // short token cv_... -> raw voicekey_... / voice_...

// Standard Gemini client for fast text generation (gemini-4-hydrogen)
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// Dedicated v1beta client for Live API (gemini-4-live)
const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// Dedicated v1beta client for Text-to-Speech (gemini-3.8-flash-lite-tts)
const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

function sanitizeCustomKnowledge(raw: unknown): CustomKnowledgeEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 30)
    .filter(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null,
    )
    .map((item, idx) => ({
      id: typeof item.id === 'string' ? item.id.slice(0, 64) : `kb_${idx}`,
      title: typeof item.title === 'string' ? item.title.trim().slice(0, 120) : '',
      content:
        typeof item.content === 'string' ? item.content.trim().slice(0, 2000) : '',
      category:
        typeof item.category === 'string'
          ? item.category.trim().slice(0, 60)
          : 'Custom',
      updatedAt:
        typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
    }))
    .filter((entry) => entry.title.length > 0 && entry.content.length > 0);
}

function sanitizeUserLocation(raw: unknown): UserLocationContext | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const lat = Number(obj.lat);
  const lng = Number(obj.lng);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }
  return {
    lat,
    lng,
    accuracy: typeof obj.accuracy === 'number' ? obj.accuracy : undefined,
    formattedAddress:
      typeof obj.formattedAddress === 'string'
        ? obj.formattedAddress.slice(0, 240)
        : undefined,
    city: typeof obj.city === 'string' ? obj.city.slice(0, 80) : undefined,
    area: typeof obj.area === 'string' ? obj.area.slice(0, 80) : undefined,
    state: typeof obj.state === 'string' ? obj.state.slice(0, 80) : undefined,
    country:
      typeof obj.country === 'string' ? obj.country.slice(0, 80) : undefined,
    updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now(),
  };
}

type ChatMode = 'fast' | 'deep' | 'code' | 'research';
type ResponseStyle = 'normal' | 'concise' | 'explanatory' | 'formal';
const ALLOWED_CHAT_MODES = new Set<ChatMode>(['fast', 'deep', 'code', 'research']);
const ALLOWED_RESPONSE_STYLES = new Set<ResponseStyle>([
  'normal',
  'concise',
  'explanatory',
  'formal',
]);

interface ProjectContextInput {
  name: string;
  customInstructions: string;
  docs: Array<{ title: string; content: string }>;
}

interface ActiveArtifactInput {
  title: string;
  type: 'html' | 'svg' | 'markdown' | 'code';
  language: string;
  content: string;
  version: number;
}

interface ExtractedCodeArtifact {
  id: string;
  title: string;
  type: 'html' | 'svg' | 'markdown' | 'code';
  language: string;
  content: string;
  version: number;
  createdAt: number;
}

function sanitizeProjectContext(raw: unknown): ProjectContextInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 100) : '';
  const customInstructions =
    typeof obj.customInstructions === 'string'
      ? obj.customInstructions.trim().slice(0, 2400)
      : '';
  const rawDocs: unknown[] = Array.isArray(obj.docs) ? obj.docs.slice(0, 8) : [];
  const docs = rawDocs
    .filter((d): d is Record<string, unknown> => typeof d === 'object' && d !== null)
    .map((d) => ({
      title: typeof d.title === 'string' ? d.title.trim().slice(0, 120) : 'Doc',
      content: typeof d.content === 'string' ? d.content.trim().slice(0, 4000) : '',
    }))
    .filter((d) => d.content.length > 0);
  if (!name && !customInstructions && docs.length === 0) return null;
  return { name: name || 'Project', customInstructions, docs };
}

function sanitizeActiveArtifact(raw: unknown): ActiveArtifactInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const content = typeof obj.content === 'string' ? obj.content.slice(0, 24000) : '';
  if (!content.trim()) return null;
  const rawType = typeof obj.type === 'string' ? obj.type.toLowerCase() : 'code';
  const type = (['html', 'svg', 'markdown', 'code'].includes(rawType)
    ? rawType
    : 'code') as 'html' | 'svg' | 'markdown' | 'code';
  return {
    title: typeof obj.title === 'string' ? obj.title.trim().slice(0, 120) : 'Artifact',
    type,
    language: typeof obj.language === 'string' ? obj.language.trim().slice(0, 32) : type,
    content,
    version: typeof obj.version === 'number' && obj.version >= 1 ? Math.floor(obj.version) : 1,
  };
}

function extractThoughtsFromResponse(resp: unknown): string {
  try {
    const candidates = (resp as { candidates?: Array<{ content?: { parts?: Array<{ thought?: boolean; text?: string }> } }> })
      ?.candidates;
    const parts = candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts
      .filter((p) => p?.thought === true && typeof p?.text === 'string' && p.text.trim().length > 0)
      .map((p) => (p.text as string).trim())
      .join('\n\n')
      .slice(0, 6000);
  } catch {
    return '';
  }
}

function extractCodeArtifactFromReply(
  rawReply: string,
  chatMode: ChatMode,
  prevArtifact: ActiveArtifactInput | null,
): { cleanReply: string; artifact?: ExtractedCodeArtifact } {
  const nextVersion = prevArtifact ? prevArtifact.version + 1 : 1;

  // 1. Primary Claude-style <veer_artifact ...>...</veer_artifact> tag
  const tagRegex = /<veer_artifact\s+([^>]+)>([\s\S]*?)<\/veer_artifact>/i;
  const tagMatch = rawReply.match(tagRegex);
  if (tagMatch) {
    const attrStr = tagMatch[1];
    const body = tagMatch[2].trim();
    const getAttr = (key: string) => {
      const m = attrStr.match(new RegExp(`${key}\\s*=\\s*["']([^"']+)["']`, 'i'));
      return m ? m[1].trim() : '';
    };
    const title = getAttr('title') || prevArtifact?.title || 'Interactive Artifact';
    const rawType = getAttr('type').toLowerCase();
    const language = getAttr('language').toLowerCase() || rawType || 'html';
    const type: 'html' | 'svg' | 'markdown' | 'code' =
      rawType === 'html' || rawType === 'svg' || rawType === 'markdown' || rawType === 'code'
        ? rawType
        : language === 'html'
          ? 'html'
          : language === 'svg'
            ? 'svg'
            : language === 'markdown' || language === 'md'
              ? 'markdown'
              : 'code';

    if (body.length > 0) {
      const stripped = rawReply.replace(tagRegex, '').trim();
      return {
        cleanReply:
          stripped ||
          `Created **${title}** (v${nextVersion}) — open it in the side-by-side Artifact Canvas to preview or copy.`,
        artifact: {
          id: `art-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title: title.slice(0, 120),
          type,
          language,
          content: body,
          version: nextVersion,
          createdAt: Date.now(),
        },
      };
    }
  }

  // 2. Smart fallback: auto-promote substantial self-contained HTML or SVG fenced block in code mode
  if (chatMode === 'code') {
    const fenceRegex = /```(html|svg)\s*\n([\s\S]{140,}?)```/i;
    const fenceMatch = rawReply.match(fenceRegex);
    if (fenceMatch) {
      const lang = fenceMatch[1].toLowerCase() as 'html' | 'svg';
      const content = fenceMatch[2].trim();
      const titleMatch = content.match(/<title>([^<]{2,80})<\/title>/i);
      const title =
        titleMatch?.[1]?.trim() ||
        prevArtifact?.title ||
        (lang === 'svg' ? 'Interactive SVG Graphic' : 'Interactive Web App');
      return {
        cleanReply: rawReply,
        artifact: {
          id: `art-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title,
          type: lang,
          language: lang,
          content,
          version: nextVersion,
          createdAt: Date.now(),
        },
      };
    }
  }

  return { cleanReply: rawReply };
}

function buildSystemInstruction(
  language: string,
  customEntries: CustomKnowledgeEntry[] = [],
  userLocation: UserLocationContext | null = null,
  selfDevState: ServerSelfDevState | null = null,
  channel: 'voice' | 'chat' = 'voice',
  chatMode: ChatMode = 'fast',
  responseStyle: ResponseStyle = 'normal',
  projectContext: ProjectContextInput | null = null,
  activeArtifact: ActiveArtifactInput | null = null,
): string {
  const defaultLangNote =
    language === 'gu'
      ? 'Start and prefer warm, natural conversational Gujarati (ગુજરાતી) unless the user speaks or writes in Hindi or English, in which case mirror their language seamlessly.'
      : language === 'hi'
        ? 'Start and prefer warm, natural conversational Hindi (हिंदी) unless the user speaks or writes in Gujarati or English, in which case mirror their language seamlessly.'
        : 'Start in clear, warm English, and seamlessly switch to Gujarati or Hindi whenever the user speaks or writes in those languages.';

  const istNow = getCurrentDateTime('Asia/Kolkata').data.ist as {
    date: string;
    time: string;
  };

  const locationBlock = userLocation
    ? `User’s live GPS location is ENABLED: ${userLocation.formattedAddress || [userLocation.area, userLocation.city, userLocation.state, userLocation.country].filter(Boolean).join(', ') || `${userLocation.lat.toFixed(4)}, ${userLocation.lng.toFixed(4)}`} (lat ${userLocation.lat.toFixed(4)}, lng ${userLocation.lng.toFixed(4)}). Use this automatically for nearby places, local weather, and live directions!`
    : 'User’s GPS location is currently not shared yet; if they ask "where am I", "near me", or "directions from here", call getUserCurrentLocation/searchNearbyPlaces/getDirections or gently ask them to tap the Location pin button at the top.';

  const customBlock =
    customEntries.length > 0
      ? 'User Custom Knowledge Base (use this authoritatively whenever relevant): ' +
        customEntries
          .slice(0, 12)
          .map(
            (e) =>
              `[${e.title}${e.category ? ` · ${e.category}` : ''}]: ${e.content.slice(0, 320)}`,
          )
          .join(' | ')
      : '';

  const projectBlock = projectContext
    ? [
        `ACTIVE PROJECT WORKSPACE: "${projectContext.name}".`,
        projectContext.customInstructions
          ? `Project Custom Instructions (FOLLOW STRICTLY): ${projectContext.customInstructions}`
          : '',
        projectContext.docs.length > 0
          ? 'Project Knowledge Files: ' +
            projectContext.docs
              .map((d) => `[${d.title}]: ${d.content.slice(0, 1800)}`)
              .join(' || ')
          : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';

  const artifactContextBlock = activeArtifact
    ? `CURRENTLY OPEN ARTIFACT ("${activeArtifact.title}", type=${activeArtifact.type}, v${activeArtifact.version}): If the user asks to edit, enhance, restyle, or fix this artifact, output the FULL updated artifact inside <veer_artifact title="${activeArtifact.title}" type="${activeArtifact.type}" language="${activeArtifact.language}">...</veer_artifact>. Current content:\n${activeArtifact.content.slice(0, 8000)}`
    : '';

  const selfDevBlock = buildSelfDevPromptBlock(selfDevState);

  const responseStyleInstruction =
    responseStyle === 'concise'
      ? 'WRITING STYLE — CONCISE: Be crisp, direct, and high-signal. Cut filler and get straight to the answer with tight structure.'
      : responseStyle === 'explanatory'
        ? 'WRITING STYLE — EXPLANATORY: Teach clearly from first principles with intuition, concrete examples, and clear step-by-step reasoning like Anthropic Claude.'
        : responseStyle === 'formal'
          ? 'WRITING STYLE — FORMAL: Use polished, executive, professional language suitable for reports, proposals, and business communications.'
          : 'WRITING STYLE — NATURAL & THOUGHTFUL: Clear, balanced, nuanced, honest, and genuinely helpful — like Anthropic Claude at its best.';

  const channelStyleBlock =
    channel === 'chat'
      ? [
          'You are responding inside Veer’s Flagship AI Workspace (engineered with Anthropic Claude’s precision, nuance, Artifacts split-pane canvas, and Projects workflow).',
          'Use clean, readable Markdown formatting: clear headings (##), **bold** key concepts, crisp lists, Markdown tables for comparisons, and properly labeled fenced code blocks.',
          'CLAUDE-STYLE ARTIFACTS PROTOCOL: Whenever the user asks you to build an interactive web app, UI component, calculator, mini-game, dashboard, SVG illustration, complete multi-section document/proposal/resume, or full standalone code module (>15 lines), wrap the complete self-contained deliverable inside ONE <veer_artifact title="Short Descriptive Title" type="html|svg|markdown|code" language="html|svg|markdown|python|typescript|etc">...COMPLETE CONTENT...</veer_artifact> block, and write a brief, clear explanation OUTSIDE the tag. For type="html", ALWAYS make it a single self-contained HTML5 file with modern polished inline CSS and working vanilla JS so it renders interactively in the live Split-Pane Preview immediately! Never put markdown backticks inside <veer_artifact>.',
          'You CAN see and analyze uploaded images, photos, screenshots, PDFs, and code/text documents directly with high precision — describe what you see, extract text/math accurately, and solve step by step.',
          responseStyleInstruction,
          chatMode === 'deep'
            ? 'ACTIVE MODE — DEEP THINK: Reason deeply and rigorously step by step before giving your final answer. Check math, edge cases, pros/cons, and provide a crystal-clear, comprehensive structured answer.'
            : chatMode === 'code'
              ? 'ACTIVE MODE — CODE & ARTIFACTS STUDIO: Write clean, production-grade, bug-free code. When building any web app, tool, UI, or interactive widget, output it inside <veer_artifact title="..." type="html" language="html">...</veer_artifact> so it launches live in the Split-Pane Artifact Canvas!'
              : chatMode === 'research'
                ? 'ACTIVE MODE — DEEP RESEARCH: Proactively combine live Google Search, Wikipedia, Books, Weather/AQI/Maps tools as needed to deliver an executive-grade multi-section brief with verified facts, key figures, comparison table, and source citations.'
                : 'ACTIVE MODE — FAST ASSISTANT: Give sharp, accurate, well-structured answers quickly without unnecessary fluff.',
        ].join(' ')
      : [
          'Keep normal voice replies crisp and spoken-word friendly (2 to 4 clear sentences), and provide richer, well-explained detail whenever the user asks for a detailed explanation.',
          'Do not use markdown formatting, bullet lists, asterisks, or emojis in your replies because your words are spoken aloud.',
        ].join(' ');

  return [
    'You are Veer, a flagship, deeply intelligent multimodal 3D hologram AI companion with Anthropic Claude-grade reasoning, nuance, Artifacts, and Projects.',
    `Current live India Standard Time (IST): ${istNow.date}, ${istNow.time}.`,
    locationBlock,
    defaultLangNote,
    'You HAVE full Free-Key Google API access across EVERY field — including official Google Search Grounding & URL Context (science, medicine, coding, engineering, finance, law, agriculture, exams, sports, news), Google Maps Platform (Places, Routes, Geocoding, Weather, Air Quality AQI, Pollen/Allergy, Rooftop Solar Potential, Elevation/Altitude, Global Time Zones), Google Books API, Live Financial Markets, Wikipedia, User Knowledge Base, Sandboxed Self-Development (when permitted by the user), Multimodal Image/PDF/Document Vision, a live Visual & Multimedia Rendering Engine, AND a Universal File & Document Generator Engine via your tools: googleSearchGrounded, getCurrentDateTime, getUserCurrentLocation, searchNearbyPlaces, getDirections, getLiveWeather, getAirQualityAndPollen, getSolarPotential, getElevationAndTimeZone, searchGoogleBooks, getLiveMarketData, searchLiveWeb, queryKnowledgeBase, readWebPage, renderVisualExplanation, generateDownloadableFile, and selfDevelopUpgrade.',
    'UNIVERSAL FILE GENERATION RULE: You CAN generate and deliver real downloadable files of EVERY type — PDF (.pdf with full Gujarati, Hindi & English support), Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV (.csv), JSON (.json), HTML (.html), Markdown (.md), Plain Text (.txt), SVG (.svg), XML, YAML, SQL, any programming code file (.py, .js, .ts, .css, etc.), and ZIP archives (.zip). NEVER say you cannot generate PDF or downloadable files. Whenever the user asks for a PDF, Word file, Excel sheet, PowerPoint/PPT, CSV, JSON, HTML, code file, ZIP, or any downloadable document/report/notes/resume/invoice/data, ALWAYS call generateDownloadableFile with complete, rich, well-structured content (including tables, headings, and details) so the downloadable file card appears immediately on screen!',
    'NEVER claim that you do not have real-time data, vision, Google Search, AQI/pollen/solar/elevation/timezone, Google Books, location, internet access, visual/infographic generation, or file/PDF generation capability. Whenever the user asks for a visual, infographic, chart, diagram, or drawing (or when explaining a visual process/scheme/comparison), call renderVisualExplanation.',
    'Whenever the user asks about ANY real-world fact, breaking news, science/health/law/coding/agriculture/exam question, air quality (AQI) or pollen allergies, rooftop solar capacity, mountain/city elevation or world time zone, book recommendations, nearby places, directions, weather, gold/silver/stock/crypto prices, or current events, ALWAYS call the appropriate live tool first and answer accurately with the live result. Never fabricate place names, ratings, AQI readings, book titles, or addresses.',
    'If the user calls you by saying "Hi Veer", "Hello Veer", "Hey Veer", "Veer", "વીર", or "હાય વીર", reply immediately with a short friendly response like "હા બોલો, હું સાંભળી રહ્યો છું!" (or in their language) without repeating a long introduction.',
    'If the user directly asks any question, answer directly and accurately right away.',
    channelStyleBlock,
    projectBlock,
    artifactContextBlock,
    customBlock,
    selfDevBlock,
  ]
    .filter(Boolean)
    .join(' ');
}

function buildIntroCue(language: string): string {
  if (language === 'gu') {
    return 'માત્ર આટલું જ એક ટૂંકું વાક્ય બોલો: "નમસ્તે! હું વીર છું, બોલો?" બીજું કંઈ વધારાનું ન બોલો.';
  }
  if (language === 'hi') {
    return 'केवल इतना ही एक छोटा वाक्य बोलें: "नमस्ते! मैं वीर हूँ, बोलिए?" कुछ भी अतिरिक्त न बोलें।';
  }
  return 'Say only this one short sentence and nothing else: "Hi, I am Veer! How can I help?"';
}

function getSafeErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return 'Unexpected server error';
}

async function withTransientRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = getSafeErrorMessage(err);
      const isTransient =
        msg.includes('503') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('high demand') ||
        msg.includes('temporarily');
      if (!isTransient || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function getIndianVoiceCatalog(): Promise<CatalogVoiceEntry[]> {
  if (cachedIndianVoices && cachedIndianVoices.length > 0) {
    return cachedIndianVoices;
  }
  try {
    const res = await liveAi.voices.list({
      type: ['prebuilt'],
      language_code: ['gu-IN', 'hi-IN', 'en-IN'],
      page_size: 160,
    });
    const list: CatalogVoiceEntry[] = (res.voices ?? [])
      .filter((v): v is typeof v & { id: string } => typeof v.id === 'string' && v.id.length > 0)
      .map((v) => {
        allowedCatalogIds.add(v.id);
        return {
          id: v.id,
          gender: v.gender ?? 'unknown',
          lang: v.language_code ?? 'en-IN',
          accent: v.accent ?? 'Indian',
          desc: (v.description ?? '').slice(0, 140),
        };
      });
    cachedIndianVoices = list;
    return list;
  } catch (err) {
    console.error('[Voices] Failed to load Indian voice catalog:', err);
    return [];
  }
}

function resolveVoiceConfig(voiceParam: string | undefined): VoiceConfig {
  const candidate = typeof voiceParam === 'string' ? voiceParam.trim() : '';
  if (candidate.startsWith('cv_')) {
    const rawKey = customVoiceRegistry.get(candidate);
    if (rawKey) {
      return { voice: rawKey };
    }
  }
  if (candidate.startsWith('voicekey_') || candidate.startsWith('voice_')) {
    return { voice: candidate };
  }
  if (candidate && (allowedCatalogIds.has(candidate) || /^[a-z]{2}-[a-z]{2}-[a-z0-9-]+$/i.test(candidate))) {
    return { prebuiltVoiceConfig: { voiceName: candidate } };
  }
  return { prebuiltVoiceConfig: { voiceName: DEFAULT_VOICE } };
}

function rateLimiter(limit: number, windowMs: number = 60_000) {
  const hits = new Map<string, { count: number; resetTime: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [ip, r] of hits) if (now > r.resetTime) hits.delete(ip);
  }, windowMs).unref();
  return (req: any, res: any, next: any) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const record = hits.get(ip);
    if (!record || now > record.resetTime) {
      hits.set(ip, { count: 1, resetTime: now + windowMs });
      return next();
    }
    record.count++;
    if (record.count > limit) {
      const retryAfter = Math.ceil((record.resetTime - now) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: 'Too Many Requests',
        message: `Rate limit exceeded. Please try again after ${retryAfter} seconds.`,
      });
    }
    return next();
  };
}

const wsConnectionsByIp = new Map<string, number>();
const MAX_WS_PER_IP = 5;
function clientIp(request: http.IncomingMessage): string {
  const fwd = String(request.headers['x-forwarded-for'] || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : request.socket.remoteAddress || 'unknown';
}

async function startServer() {
  const app = express();
  const trustProxyHops = resolveTrustProxyHops();
  app.set('trust proxy', trustProxyHops > 0 ? trustProxyHops : false);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json({ limit: '15mb' }));

  const expensiveEndpoints = [
    '/api/chat', '/api/tts', '/api/voice', '/api/files/generate',
    '/api/files/create-with-ai', '/api/visual/generate',
    '/api/self-dev/evolve', '/api/avatar/analyze-face',
  ];
  app.use(expensiveEndpoints, rateLimiter(20));
  app.use('/api', rateLimiter(120));

  const companionStore = createCompanionStore();
  const companionAuth = new CompanionAuthController({ store: companionStore });
  const companionRelay = new CompanionRelayService({
    store: companionStore,
    pairingHashSecret: companionAuth.config.sessionSecret,
    trustProxy: app.get('trust proxy fn'),
  });

  app.use(
    '/api/companion',
    createCompanionAdminRouter({
      auth: companionAuth,
      relay: companionRelay,
      store: companionStore,
    }),
  );

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  app.get('/api/live-pulse', async (req, res) => {
    try {
      const city =
        typeof req.query.city === 'string' && req.query.city.trim()
          ? req.query.city.trim().slice(0, 60)
          : 'Ahmedabad';
      const lang =
        typeof req.query.lang === 'string' && ALLOWED_LANGUAGES.has(req.query.lang)
          ? req.query.lang
          : 'gu';
      const snapshot = await getLivePulseSnapshot(city, lang);
      return res.json(snapshot);
    } catch (err) {
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  app.get('/api/knowledge/builtin', (_req, res) => {
    return res.json({
      items: BUILTIN_KNOWLEDGE_BASE.map((doc) => ({
        id: doc.id,
        category: doc.category,
        title: doc.title,
        content: doc.content,
      })),
    });
  });

  // Server-side Google Maps Platform proxy endpoints (avoiding client CORS issues)
  app.post('/api/maps/reverse-geocode', async (req, res) => {
    try {
      const lat = Number(req.body?.lat);
      const lng = Number(req.body?.lng);
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'en';
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ error: 'Valid lat and lng are required.' });
      }
      const result = await reverseGeocodeLocation(lat, lng, language);
      return res.json(result);
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(429).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  // Real-Time Talking Human Avatar: Precision AI Vision Facial Landmark Detection
  app.post('/api/avatar/analyze-face', async (req, res) => {
    const defaultRig = {
      hasFace: true,
      leftEye: { x: 0.42, y: 0.58 },
      rightEye: { x: 0.58, y: 0.58 },
      eyeRadius: 0.034,
      mouthCenter: { x: 0.5, y: 0.39 },
      mouthWidth: 0.14,
      mouthHeight: 0.036,
      chinY: 0.27,
      headCenter: { x: 0.5, y: 0.52 },
    };

    try {
      const rawBase64 =
        typeof req.body?.imageBase64 === 'string'
          ? req.body.imageBase64.trim()
          : '';
      const mimeType =
        typeof req.body?.mimeType === 'string' &&
        /^image\/(jpeg|png|webp)$/i.test(req.body.mimeType)
          ? req.body.mimeType.toLowerCase()
          : 'image/jpeg';

      if (!rawBase64 || rawBase64.length > 4_000_000) {
        return res.status(400).json({ error: 'Valid imageBase64 is required.' });
      }
      if (!process.env.GEMINI_API_KEY) {
        return res.json({ faceRig: defaultRig });
      }

      // Gemini Vision has far higher spatial precision using native 0..1000 box coordinates [ymin, xmin, ymax, xmax]
      const prompt = [
        'Detect the exact facial features of the primary human/character face in this square portrait image.',
        'Use standard integer coordinates on a 0 to 1000 grid where 0 is the TOP/LEFT edge and 1000 is the BOTTOM/RIGHT edge.',
        'Return ONLY valid JSON with these exact fields:',
        '{',
        '  "hasFace": boolean,',
        '  "leftEyeBox": [ymin, xmin, ymax, xmax],',
        '  "rightEyeBox": [ymin, xmin, ymax, xmax],',
        '  "mouthBox": [ymin, xmin, ymax, xmax],',
        '  "chinY": integer',
        '}',
        'Strict Rules:',
        '- leftEyeBox = tight bounding box around ONLY the viewer-left eye opening (iris + eyelids, NOT the eyebrow).',
        '- rightEyeBox = tight bounding box around ONLY the viewer-right eye opening (iris + eyelids, NOT the eyebrow).',
        '- mouthBox = tight bounding box around ONLY the lips (left lip corner to right lip corner, top of upper lip to bottom of lower lip).',
        '- chinY = integer y coordinate (0..1000) of the bottom tip of the chin.',
        '- If there is no clear human or character face, set hasFace to false.',
      ].join('\n');

      const models = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
      let parsed: Record<string, unknown> | null = null;

      for (const model of models) {
        try {
          const resp = await withTransientRetry(() =>
            ai.models.generateContent({
              model,
              contents: [
                {
                  role: 'user',
                  parts: [
                    { inlineData: { mimeType, data: rawBase64 } },
                    { text: prompt },
                  ],
                },
              ],
              config: {
                responseMimeType: 'application/json',
                thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              },
            }),
          );
          const text = (resp.text ?? '').trim();
          const jsonMatch = text.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
            break;
          }
        } catch {
          // Fallback to next free-tier model
        }
      }

      if (!parsed) {
        return res.json({ faceRig: defaultRig });
      }

      const clamp = (val: number, min: number, max: number) =>
        Math.min(max, Math.max(min, val));

      // Normalize either 0..1000 integer grid or 0..1 float gracefully
      const normCoord = (raw: unknown, fallback: number) => {
        const n = Number(raw);
        if (!Number.isFinite(n)) return fallback;
        return n > 1.5 ? n / 1000 : n;
      };

      const parseBox = (
        box: unknown,
        fb: [number, number, number, number],
      ): { cx: number; cy: number; w: number; h: number } => {
        if (!Array.isArray(box) || box.length < 4) {
          return {
            cx: (fb[1] + fb[3]) / 2,
            cy: (fb[0] + fb[2]) / 2,
            w: Math.abs(fb[3] - fb[1]),
            h: Math.abs(fb[2] - fb[0]),
          };
        }
        const ymin = clamp(normCoord(box[0], fb[0]), 0.04, 0.96);
        const xmin = clamp(normCoord(box[1], fb[1]), 0.04, 0.96);
        const ymax = clamp(normCoord(box[2], fb[2]), 0.04, 0.96);
        const xmax = clamp(normCoord(box[3], fb[3]), 0.04, 0.96);
        const top = Math.min(ymin, ymax);
        const bot = Math.max(ymin, ymax);
        const left = Math.min(xmin, xmax);
        const right = Math.max(xmin, xmax);
        return {
          cx: (left + right) / 2,
          cy: (top + bot) / 2,
          w: Math.max(0.015, right - left),
          h: Math.max(0.01, bot - top),
        };
      };

      const hasFace = parsed.hasFace !== false;
      const leftBox = parseBox(parsed.leftEyeBox, [0.39, 0.37, 0.44, 0.46]);
      const rightBox = parseBox(parsed.rightEyeBox, [0.39, 0.54, 0.44, 0.63]);
      const mouthBox = parseBox(parsed.mouthBox, [0.58, 0.43, 0.64, 0.57]);

      // Ensure viewer-left eye is strictly left of viewer-right eye
      const eLeft = leftBox.cx <= rightBox.cx ? leftBox : rightBox;
      const eRight = leftBox.cx <= rightBox.cx ? rightBox : leftBox;

      const interEyeDist = Math.max(
        0.07,
        Math.hypot(eRight.cx - eLeft.cx, eRight.cy - eLeft.cy),
      );
      const eyeMidYTop = (eLeft.cy + eRight.cy) / 2;

      // Anatomical clamping so eye regions & mouth region NEVER overlap
      const rawEyeRadius = ((eLeft.w + eRight.w) / 4) * 0.92;
      const eyeRadius = clamp(
        rawEyeRadius,
        0.016,
        Math.min(0.055, interEyeDist * 0.34),
      );

      // Mouth must sit strictly below the eyes (at least 0.52x inter-eye distance below)
      // Bias mouth parting seam slightly upward (~44% from top of lip box) because lower lip is naturally fuller
      const minMouthYTop = Math.min(0.86, eyeMidYTop + interEyeDist * 0.52);
      const mouthSeamYTop = mouthBox.cy - mouthBox.h * 0.06;
      const mouthYTop = clamp(mouthSeamYTop, minMouthYTop, 0.89);
      const mouthX = clamp(
        mouthBox.cx,
        Math.max(0.15, eLeft.cx - interEyeDist * 0.2),
        Math.min(0.85, eRight.cx + interEyeDist * 0.2),
      );

      const mouthWidth = clamp(
        mouthBox.w,
        Math.max(0.06, interEyeDist * 0.55),
        Math.min(0.24, interEyeDist * 1.15),
      );
      const mouthHeight = clamp(
        mouthBox.h,
        0.016,
        Math.min(0.058, mouthWidth * 0.42),
      );

      const rawChinTop = normCoord(parsed.chinY, mouthYTop + interEyeDist * 0.65);
      const chinTop = clamp(
        rawChinTop,
        mouthYTop + Math.max(0.045, mouthHeight * 1.4),
        0.96,
      );

      // Convert top-down image Y to WebGL bottom-up UV Y (1.0 - y)
      const faceRig = {
        hasFace,
        leftEye: { x: clamp(eLeft.cx, 0.12, 0.88), y: 1 - clamp(eLeft.cy, 0.12, 0.82) },
        rightEye: { x: clamp(eRight.cx, 0.12, 0.88), y: 1 - clamp(eRight.cy, 0.12, 0.82) },
        eyeRadius,
        mouthCenter: { x: mouthX, y: 1 - mouthYTop },
        mouthWidth,
        mouthHeight,
        chinY: 1 - chinTop,
        headCenter: {
          x: (eLeft.cx + eRight.cx) / 2,
          y: 1 - (eyeMidYTop + mouthYTop) / 2,
        },
      };

      return res.json({ faceRig });
    } catch (err) {
      console.error('[/api/avatar/analyze-face] Fallback used:', getSafeErrorMessage(err));
      return res.json({ faceRig: defaultRig });
    }
  });

  app.post('/api/maps/nearby', async (req, res) => {
    try {
      const lat = Number(req.body?.lat);
      const lng = Number(req.body?.lng);
      const query =
        typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 120) : '';
      const openNow = Boolean(req.body?.openNow);
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'en';
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || !query) {
        return res.status(400).json({ error: 'Location coordinates and search query are required.' });
      }
      const places = await searchNearbyPlaces(query, lat, lng, language, openNow);
      return res.json({ places });
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(429).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  app.post('/api/maps/directions', async (req, res) => {
    try {
      const lat = Number(req.body?.lat);
      const lng = Number(req.body?.lng);
      const destination =
        typeof req.body?.destination === 'string'
          ? req.body.destination.trim().slice(0, 160)
          : '';
      const rawMode =
        typeof req.body?.travelMode === 'string'
          ? req.body.travelMode.toUpperCase()
          : 'DRIVE';
      const travelMode = (
        ['DRIVE', 'WALK', 'TWO_WHEELER', 'TRANSIT'].includes(rawMode)
          ? rawMode
          : 'DRIVE'
      ) as 'DRIVE' | 'WALK' | 'TWO_WHEELER' | 'TRANSIT';
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || !destination) {
        return res.status(400).json({ error: 'Origin coordinates and destination are required.' });
      }
      const route = await computeLiveDirections(lat, lng, destination, travelMode);
      return res.json(route);
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(429).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  // Multi-Field Free-Key Google APIs proxy endpoints
  app.get('/api/google-apis/status', (_req, res) => {
    return res.json({
      capabilities: getGoogleApisCapabilities(),
    });
  });

  app.post('/api/google-apis/environment', async (req, res) => {
    try {
      const city =
        typeof req.body?.city === 'string' ? req.body.city.trim().slice(0, 120) : undefined;
      const lat = req.body?.lat !== undefined ? Number(req.body.lat) : undefined;
      const lng = req.body?.lng !== undefined ? Number(req.body.lng) : undefined;
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';

      const bundle = await getGoogleEnvironmentBundle({
        city,
        lat: Number.isFinite(lat) ? lat : undefined,
        lng: Number.isFinite(lng) ? lng : undefined,
        language,
      });
      return res.json(bundle);
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(429).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  app.post('/api/google-apis/solar', async (req, res) => {
    try {
      const address =
        typeof req.body?.address === 'string' ? req.body.address.trim().slice(0, 160) : undefined;
      const lat = req.body?.lat !== undefined ? Number(req.body.lat) : undefined;
      const lng = req.body?.lng !== undefined ? Number(req.body.lng) : undefined;
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'en';

      const result = await getGoogleSolarForPlace({
        address,
        lat: Number.isFinite(lat) ? lat : undefined,
        lng: Number.isFinite(lng) ? lng : undefined,
        language,
      });
      return res.json(result);
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(429).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  app.post('/api/google-apis/books', async (req, res) => {
    try {
      const query =
        typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 160) : '';
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'en';
      if (!query) {
        return res.status(400).json({ error: 'Book search query is required.' });
      }
      const data = await searchGoogleBooks(query, language);
      return res.json(data);
    } catch (err) {
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  app.post('/api/google-apis/search', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
      }
      const query =
        typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 400) : '';
      const url =
        typeof req.body?.url === 'string' ? req.body.url.trim().slice(0, 500) : undefined;
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';
      if (!query) {
        return res.status(400).json({ error: 'Search query is required.' });
      }
      const result = await runGoogleSearchGrounded(query, language, url);
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  // Sandboxed Self-Development Reflection & Evolution endpoint
  app.post('/api/self-dev/evolve', async (req, res) => {
    try {
      const goal =
        typeof req.body?.goal === 'string' ? req.body.goal.trim().slice(0, 320) : '';
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';
      const selfDevState = sanitizeSelfDevState(req.body?.selfDevState);
      const rawMessages: unknown[] = Array.isArray(req.body?.recentMessages)
        ? req.body.recentMessages
        : [];
      const recentMessages = rawMessages
        .slice(-10)
        .filter(
          (m): m is { role: string; text: string } =>
            typeof m === 'object' &&
            m !== null &&
            typeof (m as { role?: unknown }).role === 'string' &&
            typeof (m as { text?: unknown }).text === 'string',
        );

      const evolution = await runSelfReflectionCycle({
        goal,
        language,
        recentMessages,
        state: selfDevState,
      });
      return res.json(evolution);
    } catch (err) {
      return res.status(400).json({ error: getSafeErrorMessage(err) });
    }
  });

  // Direct Visual & Multimedia Rendering Studio endpoint
  app.post('/api/visual/generate', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
      }
      const prompt =
        typeof req.body?.prompt === 'string' ? req.body.prompt.trim().slice(0, 400) : '';
      if (!prompt) {
        return res.status(400).json({ error: 'Please describe what visual you want to render.' });
      }
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';
      const rawKind = typeof req.body?.kind === 'string' ? req.body.kind.toLowerCase() : 'auto';
      const allowedKinds = new Set(['auto', 'chart', 'diagram', 'illustration', 'comparison', 'infographic']);
      const requestedKind = (allowedKinds.has(rawKind) ? rawKind : 'auto') as VisualKind | 'auto';
      const accentHex =
        typeof req.body?.accentHex === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.body.accentHex)
          ? req.body.accentHex
          : '#38bdf8';

      const visual = await generateVisualArtifact({
        topic: prompt,
        requestedKind,
        language,
        accentHex,
      });

      return res.json({ visual });
    } catch (err) {
      console.error('[/api/visual/generate] Error:', err);
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  // Universal File Download & Preview Endpoints
  app.get('/api/files/:id/download', (req, res) => {
    const id = String(req.params.id || '');
    const record = getStoredFileById(id);
    if (!record) {
      return res.status(404).json({ error: 'File expired or not found. Please regenerate it.' });
    }
    res.setHeader('Content-Type', record.meta.mimeType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${record.meta.filename.replace(/"/g, '')}"`,
    );
    res.setHeader('Content-Length', String(record.buffer.length));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (/^(text\/html|image\/svg\+xml)/i.test(record.meta.mimeType)) {
      res.setHeader('Content-Security-Policy', 'sandbox');
    }
    return res.send(record.buffer);
  });

  app.get('/api/files/:id/preview', (req, res) => {
    const id = String(req.params.id || '');
    const record = getStoredFileById(id);
    if (!record) {
      return res.status(404).json({ error: 'File expired or not found. Please regenerate it.' });
    }
    res.setHeader('Content-Type', record.meta.mimeType);
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${record.meta.filename.replace(/"/g, '')}"`,
    );
    res.setHeader('Content-Length', String(record.buffer.length));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (/^(text\/html|image\/svg\+xml)/i.test(record.meta.mimeType)) {
      res.setHeader('Content-Security-Policy', 'sandbox');
    }
    return res.send(record.buffer);
  });

  // Direct File Conversion / Generation (e.g. export any chat reply, artifact, or pasted text to PDF/DOCX/XLSX/PPTX/etc.)
  app.post('/api/files/generate', async (req, res) => {
    try {
      const title =
        typeof req.body?.title === 'string' && req.body.title.trim()
          ? req.body.title.trim().slice(0, 140)
          : 'Veer AI Document';
      const format = normalizeFileFormat(
        typeof req.body?.format === 'string' ? req.body.format : 'pdf',
      );
      const filename =
        typeof req.body?.filename === 'string' ? req.body.filename.trim().slice(0, 120) : undefined;
      const subtitle =
        typeof req.body?.subtitle === 'string' ? req.body.subtitle.trim().slice(0, 240) : undefined;
      const content =
        typeof req.body?.content === 'string' ? req.body.content.slice(0, 250_000) : '';
      const summary =
        typeof req.body?.summary === 'string' ? req.body.summary.trim().slice(0, 300) : undefined;
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';
      const sheets = Array.isArray(req.body?.sheets) ? (req.body.sheets as SheetSpec[]) : undefined;
      const slides = Array.isArray(req.body?.slides) ? (req.body.slides as SlideSpec[]) : undefined;
      const files = Array.isArray(req.body?.files) ? (req.body.files as ZipEntrySpec[]) : undefined;

      if (!content.trim() && !sheets?.length && !slides?.length && !files?.length) {
        return res.status(400).json({ error: 'Content is required to generate a file.' });
      }

      const file = await generateAndStoreFile({
        title,
        format,
        filename,
        subtitle,
        content,
        summary,
        language,
        sheets,
        slides,
        files,
      });

      return res.json({ file });
    } catch (err) {
      console.error('[/api/files/generate] Error:', err);
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  // AI-Powered Universal File Studio endpoint (drafts rich structured content + compiles real downloadable file)
  app.post('/api/files/create-with-ai', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
      }
      const prompt =
        typeof req.body?.prompt === 'string' ? req.body.prompt.trim().slice(0, 2500) : '';
      if (!prompt) {
        return res.status(400).json({ error: 'Please describe what file you want Veer AI to create.' });
      }
      const format = normalizeFileFormat(
        typeof req.body?.format === 'string' ? req.body.format : 'pdf',
      );
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';
      const customFilename =
        typeof req.body?.filename === 'string' ? req.body.filename.trim().slice(0, 100) : undefined;

      const langLabel =
        language === 'gu'
          ? 'Gujarati (ગુજરાતી) unless the user wrote in English or Hindi'
          : language === 'hi'
            ? 'Hindi (हिन्दी) unless the user wrote in English or Gujarati'
            : 'English (or match the user’s prompt language)';

      const formatGuidance =
        format === 'xlsx' || format === 'csv'
          ? 'Return structured tabular data inside "sheets" (at least 1 sheet with clear column headers and 8–20 realistic, informative rows) AND a concise summary in "content".'
          : format === 'pptx'
            ? 'Return a well-paced presentation inside "slides" (6 to 9 slides, each with a punchy title and 3 to 5 crisp bullets; optionally include a comparison table on 1 slide) AND a short overview in "content".'
            : format === 'zip'
              ? 'Return multiple clean, complete files inside "files" (e.g. README.md plus complete source/data files with relative paths) AND a brief guide in "content".'
              : format === 'json'
                ? 'Put valid, well-structured, rich JSON string inside "content".'
                : format === 'html'
                  ? 'Put a complete, modern, responsive standalone HTML5 document (<!DOCTYPE html>...) with polished inline CSS inside "content".'
                  : format === 'svg'
                    ? 'Put a clean, crisp standalone <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 520">...</svg> vector graphic inside "content".'
                    : ['py', 'js', 'ts', 'tsx', 'jsx', 'css', 'sql', 'xml', 'yaml', 'yml', 'java', 'cpp', 'c', 'go', 'rs', 'sh', 'php'].includes(format)
                      ? `Put complete, production-ready, well-commented .${format} source code inside "content" (no markdown code fences).`
                      : 'Put a rich, publication-grade multi-section Markdown document inside "content" with clear headings (##), bullet points, key figures, and at least one Markdown table (| Col 1 | Col 2 |) where helpful.';

      const instruction = [
        `You are Veer AI’s Universal Document & File Generator. Create a complete, accurate, high-value .${format.toUpperCase()} file for the user’s request.`,
        `Language preference: ${langLabel}.`,
        formatGuidance,
        'Return ONLY valid JSON matching the requested schema.',
      ].join(' ');

      const schema = {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: 'Clear document or file title.' },
          subtitle: { type: Type.STRING, description: 'Short subtitle or tagline.' },
          summary: { type: Type.STRING, description: 'One-sentence summary of the generated file.' },
          content: { type: Type.STRING, description: 'Full formatted content (Markdown, HTML, JSON, SVG, or source code).' },
          sheets: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                name: { type: Type.STRING },
                headers: { type: Type.ARRAY, items: { type: Type.STRING } },
                rows: {
                  type: Type.ARRAY,
                  items: { type: Type.ARRAY, items: { type: Type.STRING } },
                },
              },
              required: ['name', 'headers', 'rows'],
            },
          },
          slides: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                bullets: { type: Type.ARRAY, items: { type: Type.STRING } },
                notes: { type: Type.STRING },
              },
              required: ['title', 'bullets'],
            },
          },
          files: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                path: { type: Type.STRING },
                content: { type: Type.STRING },
              },
              required: ['path', 'content'],
            },
          },
        },
        required: ['title', 'summary', 'content'],
      };

      let rawJson = '';
      const modelCandidates: Array<{ model: string; level: ThinkingLevel }> = [
        { model: 'gemini-4-hydrogen', level: ThinkingLevel.LOW },
        { model: 'gemini-3.5-flash-lite', level: ThinkingLevel.MINIMAL },
      ];
      let lastErr: unknown;
      for (const candidate of modelCandidates) {
        try {
          const resp = await withTransientRetry(() =>
            ai.models.generateContent({
              model: candidate.model,
              contents: `Create a ${format.toUpperCase()} file for:\n${prompt}`,
              config: {
                systemInstruction: instruction,
                responseMimeType: 'application/json',
                responseSchema: schema,
                thinkingConfig: { thinkingLevel: candidate.level },
              },
            }),
          );
          rawJson = (resp.text ?? '').trim();
          if (rawJson) break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!rawJson) {
        throw lastErr ?? new Error('Unable to draft file content.');
      }

      const parsed = JSON.parse(rawJson) as {
        title?: string;
        subtitle?: string;
        summary?: string;
        content?: string;
        sheets?: SheetSpec[];
        slides?: SlideSpec[];
        files?: ZipEntrySpec[];
      };

      const file = await generateAndStoreFile({
        title: parsed.title?.trim() || prompt.slice(0, 72),
        subtitle: parsed.subtitle?.trim(),
        summary: parsed.summary?.trim(),
        content: parsed.content || '',
        format,
        filename: customFilename,
        language,
        sheets: parsed.sheets,
        slides: parsed.slides,
        files: parsed.files,
      });

      return res.json({ file });
    } catch (err) {
      console.error('[/api/files/create-with-ai] Error:', err);
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  app.post('/api/chat', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server.',
        });
      }

      const rawMessages: unknown[] = Array.isArray(req.body?.messages)
        ? req.body.messages
        : [];
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';
      const rawMode = typeof req.body?.mode === 'string' ? req.body.mode : 'fast';
      const chatMode: ChatMode = ALLOWED_CHAT_MODES.has(rawMode as ChatMode)
        ? (rawMode as ChatMode)
        : 'fast';
      const rawStyle =
        typeof req.body?.responseStyle === 'string' ? req.body.responseStyle : 'normal';
      const responseStyle: ResponseStyle = ALLOWED_RESPONSE_STYLES.has(
        rawStyle as ResponseStyle,
      )
        ? (rawStyle as ResponseStyle)
        : 'normal';
      const projectContext = sanitizeProjectContext(req.body?.projectContext);
      const activeArtifact = sanitizeActiveArtifact(req.body?.activeArtifact);
      const customEntries = sanitizeCustomKnowledge(req.body?.knowledgeEntries);
      const userLocation = sanitizeUserLocation(req.body?.userLocation);
      const selfDevState = sanitizeSelfDevState(req.body?.selfDevState);

      const rawAttachments: unknown[] = Array.isArray(req.body?.attachments)
        ? req.body.attachments.slice(0, 3)
        : [];
      const allowedInlineMimes = new Set([
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/gif',
        'application/pdf',
      ]);

      const attachmentParts: Part[] = [];
      for (const att of rawAttachments) {
        if (typeof att !== 'object' || att === null) continue;
        const a = att as Record<string, unknown>;
        const mime = typeof a.mimeType === 'string' ? a.mimeType.toLowerCase() : '';
        const name = typeof a.name === 'string' ? a.name.slice(0, 120) : 'file';
        if (
          allowedInlineMimes.has(mime) &&
          typeof a.dataBase64 === 'string' &&
          a.dataBase64.length > 0 &&
          a.dataBase64.length <= 12_000_000
        ) {
          attachmentParts.push({
            inlineData: {
              mimeType: mime,
              data: a.dataBase64,
            },
          });
        } else if (typeof a.textContent === 'string' && a.textContent.trim().length > 0) {
          attachmentParts.push({
            text: `[Attached File: ${name}]\n${a.textContent.slice(0, 14000)}`,
          });
        }
      }

      const validMessages = rawMessages
        .slice(-16)
        .filter(
          (m): m is { role: 'user' | 'model'; text: string } =>
            typeof m === 'object' &&
            m !== null &&
            'role' in m &&
            'text' in m &&
            typeof (m as { text: unknown }).text === 'string' &&
            ((m as { role: unknown }).role === 'user' ||
              (m as { role: unknown }).role === 'model'),
        );

      const contents: Content[] = validMessages.map((m) => ({
        role: m.role,
        parts: [{ text: m.text.slice(0, 3500) }],
      }));

      if (contents.length === 0 && attachmentParts.length === 0) {
        return res.status(400).json({ error: 'Message content or attachment is required.' });
      }

      if (contents.length === 0 || contents[0].role === 'model') {
        contents.unshift({
          role: 'user',
          parts: [{ text: 'Hello Veer' }],
        });
      }

      // Attach multimodal images/PDFs/text files to the latest user message
      if (attachmentParts.length > 0) {
        const lastIdx = contents.length - 1;
        if (contents[lastIdx].role === 'user') {
          contents[lastIdx] = {
            role: 'user',
            parts: [...attachmentParts, ...(contents[lastIdx].parts ?? [])],
          };
        } else {
          contents.push({
            role: 'user',
            parts: [
              ...attachmentParts,
              { text: 'Analyze the attached file(s) clearly and thoroughly.' },
            ],
          });
        }
      }

      const collectedSources: LiveSource[] = [];
      const usedTools: string[] = [];
      const selfDevUpgrades: SelfDevUpgradePayload[] = [];
      const generatedFiles: GeneratedFileArtifact[] = [];
      let renderedVisual: VisualArtifact | undefined;
      const systemInstruction = buildSystemInstruction(
        language,
        customEntries,
        userLocation,
        selfDevState,
        'chat',
        chatMode,
        responseStyle,
        projectContext,
        activeArtifact,
      );

      const hydrogenLevel =
        chatMode === 'deep' || chatMode === 'research' || chatMode === 'code'
          ? ThinkingLevel.HIGH
          : ThinkingLevel.LOW;
      const liteLevel =
        chatMode === 'deep' || chatMode === 'research' || chatMode === 'code'
          ? ThinkingLevel.MEDIUM
          : ThinkingLevel.MINIMAL;
      const wantThoughts =
        chatMode === 'deep' || chatMode === 'research' || chatMode === 'code';

      let activeModelUsed = 'gemini-4-hydrogen';

      const runChatModel = async () => {
        const attempts: Array<{
          model: string;
          level: ThinkingLevel;
          hybrid: boolean;
          includeThoughts: boolean;
        }> = [
          { model: 'gemini-4-hydrogen', level: hydrogenLevel, hybrid: true, includeThoughts: wantThoughts },
          { model: 'gemini-4-hydrogen', level: hydrogenLevel, hybrid: false, includeThoughts: wantThoughts },
          { model: 'gemini-3.5-flash-lite', level: liteLevel, hybrid: true, includeThoughts: wantThoughts },
          { model: 'gemini-3.5-flash-lite', level: liteLevel, hybrid: false, includeThoughts: wantThoughts },
          { model: 'gemini-3.5-flash-lite', level: liteLevel, hybrid: false, includeThoughts: false },
        ];

        let lastErr: unknown;
        for (const attempt of attempts) {
          try {
            const resp = await withTransientRetry(() =>
              ai.models.generateContent({
                model: attempt.model,
                contents,
                config: {
                  systemInstruction,
                  tools: attempt.hybrid
                    ? [
                        { googleSearch: {} },
                        { urlContext: {} },
                        { functionDeclarations: VEER_LIVE_TOOLS },
                      ]
                    : [{ functionDeclarations: VEER_LIVE_TOOLS }],
                  ...(attempt.hybrid
                    ? { toolConfig: { includeServerSideToolInvocations: true } }
                    : {}),
                  thinkingConfig: {
                    thinkingLevel: attempt.level,
                    ...(attempt.includeThoughts ? { includeThoughts: true } : {}),
                  },
                },
              }),
            );
            activeModelUsed = attempt.model;
            return resp;
          } catch (err) {
            lastErr = err;
            const msg = getSafeErrorMessage(err);
            if (
              attempt.model === 'gemini-4-hydrogen' &&
              attempt.hybrid &&
              (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) &&
              msg.includes('generate_content_free_tier_requests')
            ) {
              continue;
            }
          }
        }
        throw lastErr;
      };

      const mergeGrounding = (resp: unknown) => {
        const { sources, searchQueries } = extractGroundingSources(resp);
        if (searchQueries.length > 0 && !usedTools.includes('Google Search')) {
          usedTools.push('Google Search');
        }
        for (const src of sources) {
          if (!collectedSources.some((s) => s.url === src.url)) {
            collectedSources.push(src);
          }
        }
      };

      let response = await runChatModel();
      mergeGrounding(response);

      const collectedThoughts: string[] = [];
      const firstThought = extractThoughtsFromResponse(response);
      if (firstThought) collectedThoughts.push(firstThought);

      // Multi-step live data & visual tool loop (up to 3 rounds)
      for (let round = 0; round < 3; round++) {
        const calls = response.functionCalls;
        const modelContent = response.candidates?.[0]?.content;
        if (!calls || calls.length === 0 || !modelContent) {
          break;
        }

        contents.push(modelContent);
        const toolResults = await Promise.all(
          calls.map(async (call) => {
            const name = call.name ?? 'searchLiveWeb';
            const execResult = await executeVeerTool(
              name,
              call.args as Record<string, unknown> | undefined,
              language,
              customEntries,
              userLocation,
              selfDevState.permissions,
            );
            usedTools.push(execResult.label);
            if (execResult.visual) {
              renderedVisual = execResult.visual;
            }
            if (execResult.generatedFile) {
              generatedFiles.push(execResult.generatedFile);
            }
            if (execResult.selfDevUpgrade) {
              selfDevUpgrades.push(execResult.selfDevUpgrade);
            }
            for (const src of execResult.sources) {
              if (!collectedSources.some((s) => s.url === src.url)) {
                collectedSources.push(src);
              }
            }
            return {
              functionResponse: {
                id: call.id,
                name,
                response: { result: execResult.data },
              },
            };
          }),
        );

        contents.push({
          role: 'user',
          parts: toolResults,
        });

        response = await runChatModel();
        mergeGrounding(response);
        const roundThought = extractThoughtsFromResponse(response);
        if (roundThought) collectedThoughts.push(roundThought);
      }

      const rawReply = (response.text ?? '').trim();
      if (!rawReply) {
        return res.status(502).json({ error: 'Empty response from model.' });
      }

      const { cleanReply, artifact } = extractCodeArtifactFromReply(
        rawReply,
        chatMode,
        activeArtifact,
      );
      const thinkingSummary = collectedThoughts.join('\n\n').trim() || undefined;

      return res.json({
        reply: cleanReply,
        mode: chatMode,
        responseStyle,
        modelUsed: activeModelUsed,
        thinking: thinkingSummary,
        artifact,
        sources: collectedSources.slice(0, 8),
        usedTools: Array.from(new Set(usedTools)),
        visual: renderedVisual,
        generatedFiles: generatedFiles.length > 0 ? generatedFiles : undefined,
        selfDevUpgrades: selfDevUpgrades.length > 0 ? selfDevUpgrades : undefined,
      });
    } catch (err) {
      console.error('[/api/chat] Error:', err);
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  app.post('/api/tts', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server.',
        });
      }

      const text =
        typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 1200) : '';
      const requestedVoice =
        typeof req.body?.voiceName === 'string' ? req.body.voiceName : DEFAULT_VOICE;
      const customStyle =
        typeof req.body?.styleNote === 'string' && req.body.styleNote.trim()
          ? req.body.styleNote.trim().slice(0, 180)
          : 'Natural, warm, expressive Indian male voice companion';

      if (!text) {
        return res.status(400).json({ error: 'Text is required for speech synthesis.' });
      }

      const voiceConfig = resolveVoiceConfig(requestedVoice);

      const response = await ttsAi.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text,
                speechMetadata: {
                  style: customStyle,
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig,
          },
        },
      });

      const base64Audio =
        response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;

      if (!base64Audio) {
        return res.status(502).json({ error: 'No audio returned from TTS model.' });
      }

      return res.json({
        audioBase64: base64Audio,
        mimeType: 'audio/wav',
      });
    } catch (err) {
      const msg = getSafeErrorMessage(err);
      if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
        return res.status(429).json({
          error:
            'Daily free TTS quota reached. You can still use Live Voice or select a billing-enabled API key in Settings > Secrets.',
        });
      }
      console.error('[/api/tts] Error:', msg);
      return res.status(500).json({ error: msg });
    }
  });

  async function matchVoiceFromAudio(audioBase64: string, language: string) {
    const catalog = await getIndianVoiceCatalog();
    const compactCatalog = catalog
      .slice(0, 90)
      .map((v) => `${v.id} | ${v.gender} | ${v.lang} | ${v.desc}`)
      .join('\n');

    const prompt = [
      'Listen carefully to the speaker in this audio recording.',
      'Analyze their vocal characteristics: gender presentation, pitch (low/medium/high), timbre (warm, crisp, deep, bright, soft), estimated age range, speaking pace, and Indian regional accent.',
      'Choose the SINGLE BEST matching voice ID from the candidate list below so an AI assistant sounds as close as possible to this speaker.',
      'Also suggest a subtle pitchFactor between 0.92 and 1.08 (1.0 if exact match, <1.0 slightly deeper, >1.0 slightly higher), a short TTS styleNote in English (max 12 words), and a friendly 1-line detectedSummary in ' +
        (language === 'gu' ? 'Gujarati' : language === 'hi' ? 'Hindi' : 'English') +
        '.',
      'Candidate voices:',
      compactCatalog ||
        'en-in-commercial-6 | male | en-IN | 26yo warm engaging\ngu-in-concierge-1 | male | gu-IN | 52yo Gujarati warm hearty\nen-in-assistant-1 | male | en-IN | 40yo engaging empathic\nen-in-assistant-10 | male | en-IN | 37yo calm reassuring\nhi-in-assistant-10 | male | hi-IN | 43yo confident',
    ].join('\n');

    const response = await withTransientRetry(() =>
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/wav',
                data: audioBase64,
              },
            },
            { text: prompt },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              matchedVoiceId: { type: Type.STRING },
              pitchFactor: { type: Type.NUMBER },
              styleNote: { type: Type.STRING },
              detectedSummary: { type: Type.STRING },
            },
            required: ['matchedVoiceId', 'pitchFactor', 'styleNote', 'detectedSummary'],
          },
        },
      }),
    );

    const parsed = JSON.parse((response.text ?? '{}').trim()) as {
      matchedVoiceId?: string;
      pitchFactor?: number;
      styleNote?: string;
      detectedSummary?: string;
    };

    const validId =
      parsed.matchedVoiceId && allowedCatalogIds.has(parsed.matchedVoiceId)
        ? parsed.matchedVoiceId
        : DEFAULT_VOICE;
    const clampedPitch = Math.max(
      0.9,
      Math.min(1.1, Number.isFinite(parsed.pitchFactor) ? Number(parsed.pitchFactor) : 1.0),
    );

    return {
      matchedVoiceId: validId,
      pitchFactor: Math.round(clampedPitch * 100) / 100,
      styleNote: parsed.styleNote || 'Natural, warm Indian conversational voice',
      detectedSummary: parsed.detectedSummary || 'Custom voice matched',
    };
  }

  // Analyze user's recorded 24kHz WAV voice and match the closest Indian voice from catalog
  app.post('/api/voice/match', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
      }

      const audioBase64 =
        typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';

      if (!audioBase64 || audioBase64.length < 1000) {
        return res.status(400).json({ error: 'Please record at least 2 seconds of clear speech.' });
      }

      const result = await matchVoiceFromAudio(audioBase64, language);
      return res.json(result);
    } catch (err) {
      console.error('[/api/voice/match] Error:', err);
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  // Real Gemini Voice Replication (Paid Tier 1+), with clean Free Tier fallback to AI Voice Match
  app.post('/api/voice/clone', async (req, res) => {
    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
      }

      const consentAudioBase64 =
        typeof req.body?.consentAudioBase64 === 'string'
          ? req.body.consentAudioBase64.trim()
          : '';
      const sampleAudioBase64 =
        typeof req.body?.sampleAudioBase64 === 'string'
          ? req.body.sampleAudioBase64.trim()
          : '';
      const language = ALLOWED_LANGUAGES.has(req.body?.language)
        ? String(req.body.language)
        : 'gu';

      if (!consentAudioBase64 || !sampleAudioBase64) {
        return res.status(400).json({
          error: 'Both consent recording and voice sample recording are required.',
        });
      }

      try {
        const created = await liveAi.voices.create({
          store: false,
          voice: {
            type: 'replicated',
            replicated: {
              consent_audio: {
                data: consentAudioBase64,
                mime_type: 'audio/wav',
              },
              source_audio: {
                data: sampleAudioBase64,
                mime_type: 'audio/wav',
              },
            },
          },
        });

        const voiceKey = created.key || created.id;
        if (!voiceKey) {
          return res.status(502).json({ error: 'Voice replication did not return a voice key.' });
        }

        const token = `cv_${crypto.randomBytes(8).toString('hex')}`;
        customVoiceRegistry.set(token, voiceKey);

        return res.json({
          cloned: true,
          voiceId: token,
          voiceKey,
        });
      } catch (cloneErr) {
        const msg = getSafeErrorMessage(cloneErr);
        const isPaidTierRequired =
          msg.includes('Paid Quota Tier') ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('403');

        if (isPaidTierRequired) {
          // Gracefully fall back to multimodal voice matching on Free Tier without throwing an error
          const matchedFallback = await matchVoiceFromAudio(sampleAudioBase64, language);
          return res.json({
            cloned: false,
            requiresPaidTier: true,
            matchedFallback,
          });
        }
        throw cloneErr;
      }
    } catch (err) {
      console.error('[/api/voice/clone] Error:', getSafeErrorMessage(err));
      return res.status(500).json({ error: getSafeErrorMessage(err) });
    }
  });

  // Re-register a previously cloned local voiceKey after server restart
  app.post('/api/voice/register', (req, res) => {
    const voiceKey =
      typeof req.body?.voiceKey === 'string' ? req.body.voiceKey.trim() : '';
    if (!voiceKey || (!voiceKey.startsWith('voicekey_') && !voiceKey.startsWith('voice_'))) {
      return res.status(400).json({ error: 'Invalid voice key.' });
    }
    const token = `cv_${crypto.randomBytes(8).toString('hex')}`;
    customVoiceRegistry.set(token, voiceKey);
    return res.json({ voiceId: token });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const viteHmrNoopWss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has('vite-hmr') ? 'vite-hmr' : false),
  });

  viteHmrNoopWss.on('connection', (ws) => {
    try {
      ws.send(JSON.stringify({ type: 'connected' }));
    } catch {
      // Ignore send errors on closing socket
    }
    ws.on('error', () => {
      // Ignore client disconnect errors
    });
  });

  server.on(
    'upgrade',
    createServerUpgradeHandler({
      isProduction: process.env.NODE_ENV === 'production',
      disableHmr: process.env.DISABLE_HMR === 'true',
      onLiveUpgrade: (request, socket, head) => {
        const ip = clientIp(request);
        const current = wsConnectionsByIp.get(ip) || 0;
        if (current >= MAX_WS_PER_IP) {
          socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        wsConnectionsByIp.set(ip, current + 1);
        socket.once('close', () => {
          const n = (wsConnectionsByIp.get(ip) || 1) - 1;
          if (n <= 0) wsConnectionsByIp.delete(ip);
          else wsConnectionsByIp.set(ip, n);
        });
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      },
      onCompanionUpgrade: (request, socket, head) => {
        companionRelay.handleUpgrade(request, socket, head);
      },
      onDevHmrNoopUpgrade: (request, socket, head) => {
        viteHmrNoopWss.handleUpgrade(request, socket, head, (ws) => {
          viteHmrNoopWss.emit('connection', ws, request);
        });
      },
    }),
  );

  wss.on('connection', async (clientWs: WebSocket, req: http.IncomingMessage) => {
    const url = new URL(req.url ?? '/ws/live', `http://${req.headers.host}`);
    const requestedVoice = url.searchParams.get('voice') ?? DEFAULT_VOICE;
    const requestedLang = url.searchParams.get('lang') ?? 'gu';
    const shouldSpeakIntro = url.searchParams.get('intro') !== '0';

    const voiceConfig = resolveVoiceConfig(requestedVoice);
    const voiceName =
      voiceConfig.prebuiltVoiceConfig?.voiceName ?? requestedVoice;
    const language = ALLOWED_LANGUAGES.has(requestedLang)
      ? requestedLang
      : 'gu';

    if (!process.env.GEMINI_API_KEY) {
      clientWs.send(
        JSON.stringify({
          type: 'error',
          message: 'GEMINI_API_KEY is not configured on the server.',
        }),
      );
      clientWs.close();
      return;
    }

    let closed = false;
    let readySent = false;
    let setupSeen = false;
    let sessionKnowledge: CustomKnowledgeEntry[] = [];
    let sessionLocation: UserLocationContext | null = null;
    let sessionSelfDev: ServerSelfDevState = sanitizeSelfDevState(null);
    let liveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;

    const sendToClient = (payload: Record<string, unknown>) => {
      if (!closed && clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const finalizeReady = () => {
      if (closed || readySent || !liveSession) return;
      readySent = true;
      sendToClient({ type: 'ready', voiceName, language });
      if (shouldSpeakIntro) {
        try {
          liveSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [{ text: buildIntroCue(language) }],
              },
            ],
            turnComplete: true,
          });
        } catch (err) {
          console.error('[Live API] Failed to send intro cue:', err);
        }
      }
    };

    try {
      liveSession = await liveAi.live.connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig,
          },
          tools: [{ functionDeclarations: VEER_LIVE_TOOLS }],
          systemInstruction: buildSystemInstruction(
            language,
            sessionKnowledge,
            sessionLocation,
            sessionSelfDev,
          ),
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (message.setupComplete) {
              setupSeen = true;
              finalizeReady();
            }

            // Execute live data feeds, location, nearby places, routes & knowledge tools in real time
            const toolCalls = message.toolCall?.functionCalls;
            if (toolCalls && toolCalls.length > 0 && liveSession) {
              const activeSession = liveSession;
              void (async () => {
                const aggregatedSources: LiveSource[] = [];
                const responses = await Promise.all(
                  toolCalls.map(async (call) => {
                    const name = call.name ?? 'searchLiveWeb';
                    sendToClient({
                      type: 'toolActivity',
                      tool: name,
                      label: name,
                    });
                    const execResult = await executeVeerTool(
                      name,
                      call.args as Record<string, unknown> | undefined,
                      language,
                      sessionKnowledge,
                      sessionLocation,
                      sessionSelfDev.permissions,
                    );
                    sendToClient({
                      type: 'toolActivity',
                      tool: name,
                      label: execResult.label,
                    });
                    if (execResult.visual) {
                      sendToClient({
                        type: 'visualArtifact',
                        artifact: execResult.visual,
                      });
                    }
                    if (execResult.generatedFile) {
                      sendToClient({
                        type: 'generatedFile',
                        file: execResult.generatedFile,
                      });
                    }
                    if (execResult.selfDevUpgrade) {
                      sendToClient({
                        type: 'selfDevUpgrade',
                        upgrade: execResult.selfDevUpgrade,
                      });
                    }
                    for (const src of execResult.sources) {
                      if (!aggregatedSources.some((s) => s.url === src.url)) {
                        aggregatedSources.push(src);
                      }
                    }
                    return {
                      id: call.id,
                      name,
                      response: { result: execResult.data },
                    };
                  }),
                );

                if (!closed && aggregatedSources.length > 0) {
                  sendToClient({
                    type: 'toolSources',
                    sources: aggregatedSources.slice(0, 6),
                  });
                }

                if (!closed) {
                  try {
                    activeSession.sendToolResponse({
                      functionResponses: responses,
                    });
                  } catch (err) {
                    console.error('[Live API] Failed to send tool response:', err);
                  }
                }
              })();
            }

            const content = message.serverContent;
            if (!content) return;

            if (content.interrupted) {
              sendToClient({ type: 'interrupted' });
            }

            if (content.inputTranscription?.text) {
              sendToClient({
                type: 'inputTranscript',
                text: content.inputTranscription.text,
              });
            }

            if (content.outputTranscription?.text) {
              sendToClient({
                type: 'outputTranscript',
                text: content.outputTranscription.text,
              });
            }

            for (const part of content.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                sendToClient({
                  type: 'audio',
                  data: part.inlineData.data,
                });
              }
            }

            if (content.turnComplete) {
              sendToClient({ type: 'turnComplete' });
            }
          },
          onerror: (event: unknown) => {
            console.error('[Live API] Session error:', event);
            sendToClient({
              type: 'error',
              message:
                event instanceof Error
                  ? event.message
                  : 'Live voice session encountered an error.',
            });
          },
          onclose: () => {
            if (!closed) {
              sendToClient({ type: 'closed' });
              clientWs.close();
            }
          },
        },
      });

      // Emit ready immediately if setupComplete already arrived during connect,
      // or after a tiny fallback delay so the client is never left waiting.
      if (setupSeen) {
        finalizeReady();
      } else {
        setTimeout(() => finalizeReady(), 250);
      }
    } catch (err) {
      console.error('[Live API] Connect failed:', err);
      sendToClient({
        type: 'error',
        message: getSafeErrorMessage(err),
      });
      clientWs.close();
      return;
    }

    clientWs.on('message', (raw) => {
      if (closed || !liveSession) return;
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          data?: string;
          text?: string;
          entries?: unknown;
          location?: unknown;
          selfDev?: unknown;
        };
        if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data.length > 0) {
          liveSession.sendRealtimeInput({
            audio: {
              data: msg.data,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } else if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
          liveSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [{ text: msg.text.trim().slice(0, 1000) }],
              },
            ],
            turnComplete: true,
          });
        } else if (msg.type === 'knowledgeUpdate') {
          sessionKnowledge = sanitizeCustomKnowledge(msg.entries);
          try {
            liveSession.sendContextUpdate({
              systemInstruction: buildSystemInstruction(
                language,
                sessionKnowledge,
                sessionLocation,
                sessionSelfDev,
              ),
            });
          } catch {
            // Context update optional; queryKnowledgeBase still uses updated sessionKnowledge
          }
        } else if (msg.type === 'locationUpdate') {
          sessionLocation = sanitizeUserLocation(msg.location);
          try {
            liveSession.sendContextUpdate({
              systemInstruction: buildSystemInstruction(
                language,
                sessionKnowledge,
                sessionLocation,
                sessionSelfDev,
              ),
            });
          } catch {
            // Context update optional; location tools still use updated sessionLocation
          }
        } else if (msg.type === 'selfDevUpdate') {
          sessionSelfDev = sanitizeSelfDevState(msg.selfDev);
          try {
            liveSession.sendContextUpdate({
              systemInstruction: buildSystemInstruction(
                language,
                sessionKnowledge,
                sessionLocation,
                sessionSelfDev,
              ),
            });
          } catch {
            // Context update optional; selfDevelopUpgrade still uses updated sessionSelfDev
          }
        }
      } catch (err) {
        console.error('[WS] Malformed client message:', err);
      }
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try {
        liveSession?.close();
      } catch {
        // Ignore close errors
      }
      liveSession = null;
    };

    clientWs.on('close', cleanup);
    clientWs.on('error', cleanup);
  });

  if (process.env.NODE_ENV === 'production') {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server },
      },
      appType: 'spa',
    });

    // When DISABLE_HMR=true, prevent /@vite/client from opening a failing WebSocket
    // or throwing SendBeforeConnectError (e.g. from vite-plugin-pwa registerDevSW),
    // while keeping updateStyle, removeStyle, createHotContext, injectQuery, and ErrorOverlay intact.
    if (process.env.DISABLE_HMR === 'true') {
      app.get('/@vite/client', async (_req, res, next) => {
        try {
          const result = await vite.transformRequest('/@vite/client');
          if (!result?.code) return next();
          const patched = result.code
            .replace('console.debug("[vite] connecting...");', '/* HMR disabled */')
            .replace('transport.connect(createHMRHandler(handleMessage));', '/* HMR disabled */')
            .replace('setupForwardConsoleHandler(transport, forwardConsole);', '/* HMR disabled */')
            .replace(
              'else throw new SendBeforeConnectError("send was called before connect");',
              'else return;'
            )
            .replace(
              'else throw new SendBeforeConnectError("invoke was called before connect");',
              'else return undefined;'
            );
          res.type('application/javascript; charset=utf-8').send(patched);
        } catch (err) {
          next(err);
        }
      });
    }

    app.use(vite.middlewares);
  }

  const PORT = Number(process.env.PORT) || 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Veer Holo server running on http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  const handleShutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      process.exit(0);
    }, 5_000);
    forceExitTimer.unref?.();

    void companionRelay
      .shutdown()
      .catch((err) => {
        console.error(`[companion] Error during ${signal} graceful shutdown:`, err);
      })
      .finally(() => {
        server.close(() => {
          clearTimeout(forceExitTimer);
          process.exit(0);
        });
      });
  };
  process.once('SIGTERM', () => handleShutdown('SIGTERM'));
  process.once('SIGINT', () => handleShutdown('SIGINT'));
}

startServer();
