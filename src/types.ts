export type HologramForm = 'aura' | 'prism' | 'lotus' | 'photo';
export type HologramPaletteId = 'ice' | 'amber' | 'jade';
export type ProjectionMode = 'stage' | 'pyramid';
export type VoiceName = string;
export type AppLanguage = 'gu' | 'hi' | 'en';

export interface FaceRigLandmarks {
  hasFace: boolean;
  leftEye: { x: number; y: number }; // WebGL UV (0..1, bottom-up)
  rightEye: { x: number; y: number };
  eyeRadius: number;
  mouthCenter: { x: number; y: number };
  mouthWidth: number;
  mouthHeight: number;
  chinY: number;
  headCenter: { x: number; y: number };
}

export interface CustomHoloImage {
  dataUrl: string;
  effect: 'natural' | 'holo';
  talkingEnabled?: boolean;
  faceRig?: FaceRigLandmarks;
  rigVersion?: number;
}

export type AssistantState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

export interface LiveSource {
  title: string;
  url: string;
  source?: string;
  publishedAt?: string;
}

export interface CustomKnowledgeEntry {
  id: string;
  title: string;
  content: string;
  category?: string;
  updatedAt: number;
}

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

export interface SelfDevLogItem {
  id: string;
  kind: 'knowledge' | 'behavior_rule' | 'custom_skill';
  title: string;
  detail: string;
  reason?: string;
  timestamp: number;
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

export interface SelfDevState {
  permissions: SelfDevPermissions;
  rules: SelfDevRule[];
  skills: SelfDevSkill[];
  log: SelfDevLogItem[];
}

export const DEFAULT_SELF_DEV_STATE: SelfDevState = {
  permissions: {
    enabled: false,
    autoLearnKnowledge: true,
    selfTuneRules: true,
    createCustomSkills: true,
  },
  rules: [],
  skills: [],
  log: [],
};

export type LocationStatus =
  | 'idle'
  | 'requesting'
  | 'granted'
  | 'denied'
  | 'unsupported';

export interface UserLocation {
  lat: number;
  lng: number;
  accuracy?: number;
  formattedAddress?: string;
  city?: string;
  area?: string;
  state?: string;
  country?: string;
  updatedAt: number;
}

export interface NearbyPlaceItem {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  rating?: number;
  ratingCount?: number;
  openNow?: boolean;
  typeLabel?: string;
  mapsUri?: string;
}

export interface DirectionsResult {
  distanceMeters: number;
  distanceText: string;
  durationSeconds: number;
  durationText: string;
  summary: string;
  travelMode: string;
  steps: string[];
  mapsUrl: string;
}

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
  leftScore: number;
  rightScore: number;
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
  chartType?: 'bar' | 'line' | 'donut';
  unit?: string;
  seriesLabel?: string;
  secondarySeriesLabel?: string;
  dataPoints?: VisualChartSeriesPoint[];
  diagramLayout?: 'flow' | 'architecture' | 'cycle';
  nodes?: VisualDiagramNode[];
  edges?: VisualDiagramEdge[];
  svgMarkup?: string;
  caption?: string;
  leftTitle?: string;
  rightTitle?: string;
  comparisonRows?: VisualComparisonRow[];
  verdict?: string;
  heroMetric?: VisualHeroMetric;
  kpis?: VisualKpiItem[];
  breakdownBars?: VisualBreakdownBar[];
  steps?: VisualInfographicStep[];
  keyTakeaways?: string[];
}

export type ChatMode = 'fast' | 'deep' | 'code' | 'research';
export type ResponseStyle = 'normal' | 'concise' | 'explanatory' | 'formal';

export interface CodeArtifact {
  id: string;
  title: string;
  type: 'html' | 'svg' | 'markdown' | 'code';
  language: string;
  content: string;
  version: number;
  createdAt: number;
}

export interface VeerProjectDoc {
  id: string;
  title: string;
  content: string;
}

export interface VeerProject {
  id: string;
  name: string;
  description: string;
  customInstructions: string;
  docs: VeerProjectDoc[];
  updatedAt: number;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  kind: 'image' | 'pdf' | 'text';
  dataBase64?: string; // raw base64 (without data:... prefix) for image/pdf
  previewUrl?: string; // data URL for thumbnail preview (images only)
  textContent?: string; // extracted text for .txt/.md/.csv/.json/code files
  sizeBytes: number;
}

export interface GeneratedFileArtifact {
  id: string;
  filename: string;
  title: string;
  format: string;
  mimeType: string;
  sizeBytes: number;
  downloadUrl: string;
  previewUrl: string;
  previewable: boolean;
  summary?: string;
  createdAt: number;
  textPreview?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  timestamp: number;
  mode?: ChatMode;
  responseStyle?: ResponseStyle;
  thinking?: string;
  artifact?: CodeArtifact;
  attachments?: ChatAttachment[];
  sources?: LiveSource[];
  usedTools?: string[];
  visual?: VisualArtifact;
  generatedFiles?: GeneratedFileArtifact[];
}

export interface ChatThread {
  id: string;
  title: string;
  mode: ChatMode;
  projectId?: string | null;
  messages: ChatMessage[];
  artifacts?: CodeArtifact[];
  updatedAt: number;
}

export interface CustomVoiceProfile {
  mode: 'matched' | 'cloned';
  label: string;
  voiceId: string; // Catalog voice ID (matched) or server voice token/key (cloned)
  voiceKey?: string; // Raw voicekey_... persisted locally for re-registration after server restart
  pitchFactor: number; // 0.90 to 1.10
  styleNote: string;
  detectedSummary: string;
}

export interface HologramPalette {
  id: HologramPaletteId;
  labelEn: string;
  labelGu: string;
  primaryHex: string;
  secondaryHex: string;
  coreHex: string;
  accentCss: string;
}

export const HOLOGRAM_PALETTES: Record<HologramPaletteId, HologramPalette> = {
  ice: {
    id: 'ice',
    labelEn: 'Ice Blue',
    labelGu: 'આઇસ બ્લુ',
    primaryHex: '#38bdf8',
    secondaryHex: '#0284c7',
    coreHex: '#e0f2fe',
    accentCss: '#38bdf8',
  },
  amber: {
    id: 'amber',
    labelEn: 'Solar Amber',
    labelGu: 'ગોલ્ડન એમ્બર',
    primaryHex: '#f59e0b',
    secondaryHex: '#d97706',
    coreHex: '#fef3c7',
    accentCss: '#f59e0b',
  },
  jade: {
    id: 'jade',
    labelEn: 'Emerald Jade',
    labelGu: 'એમરાલ્ડ ગ્રીન',
    primaryHex: '#10b981',
    secondaryHex: '#047857',
    coreHex: '#d1fae5',
    accentCss: '#10b981',
  },
};

export interface VoiceOption {
  id: VoiceName;
  label: string;
  toneEn: string;
  toneGu: string;
}

export const DEFAULT_VOICE: VoiceName = 'en-in-commercial-6';

export const VOICE_OPTIONS: VoiceOption[] = [
  {
    id: 'en-in-commercial-6',
    label: 'Veer · Warm',
    toneEn: 'Young Indian male, warm & engaging',
    toneGu: 'યુવાન ભારતીય પુરુષ, સ્પષ્ટ અને આકર્ષક',
  },
  {
    id: 'gu-in-concierge-1',
    label: 'Gujarat · Classic',
    toneEn: 'Gujarati Indian male, warm & hearty',
    toneGu: 'ગુજરાતી પુરુષ અવાજ, હૂંફાળો',
  },
  {
    id: 'en-in-assistant-1',
    label: 'Aarav · Friendly',
    toneEn: 'Indian male, engaging & empathic',
    toneGu: 'ભારતીય પુરુષ, મિલનસાર',
  },
  {
    id: 'en-in-assistant-10',
    label: 'Rohan · Calm',
    toneEn: 'Indian male, calm & reassuring',
    toneGu: 'ભારતીય પુરુષ, શાંત અને સ્થિર',
  },
  {
    id: 'hi-in-assistant-10',
    label: 'Kabir · Bold',
    toneEn: 'Indian male, cool & confident',
    toneGu: 'ભારતીય પુરુષ, આત્મવિશ્વાસી',
  },
];
