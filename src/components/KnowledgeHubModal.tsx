import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Brain,
  CloudSun,
  ExternalLink,
  Globe,
  Loader2,
  MapPin,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import {
  AppLanguage,
  ChatMessage,
  CustomKnowledgeEntry,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  LocationStatus,
  SelfDevPermissions,
  SelfDevState,
  SelfDevUpgradePayload,
  UserLocation,
} from '../types';
import { UIStrings } from '../i18n';
import { LocationMapPanel } from './LocationMapPanel';
import { GoogleApisPanel } from './GoogleApisPanel';
import { SelfDevPanel } from './SelfDevPanel';

interface LivePulseData {
  updatedAt: string;
  istDate: string;
  istTime: string;
  weather: {
    location: string;
    temperatureC: number | null;
    feelsLikeC: number | null;
    humidityPercent: number | null;
    windKmh: number | null;
    condition: string;
  } | null;
  markets: {
    nifty50: { price: number; changePercent: number } | null;
    sensex: { price: number; changePercent: number } | null;
    goldInr10g: { price: number; changePercent: number } | null;
    usdInr: number | null;
    bitcoinInr: { price: number; changePercent: number } | null;
  };
  headlines: Array<{
    title: string;
    source: string;
    url: string;
    publishedAt: string;
  }>;
}

interface BuiltInDoc {
  id: string;
  category: string;
  title: string;
  content: string;
}

interface KnowledgeHubModalProps {
  open: boolean;
  initialTab?: 'feeds' | 'map' | 'google' | 'kb';
  strings: UIStrings;
  language: AppLanguage;
  paletteId: HologramPaletteId;
  customEntries: CustomKnowledgeEntry[];
  userLocation: UserLocation | null;
  locationStatus: LocationStatus;
  locationError: string | null;
  selfDevState: SelfDevState;
  recentMessages: ChatMessage[];
  onUpdateSelfDevPermissions: (next: SelfDevPermissions) => void;
  onApplySelfDevUpgrades: (upgrades: SelfDevUpgradePayload[]) => void;
  onToggleSelfDevRule: (id: string) => void;
  onDeleteSelfDevRule: (id: string) => void;
  onDeleteSelfDevSkill: (id: string) => void;
  onResetSelfDev: () => void;
  onRequestLocation: () => void;
  onRevokeLocation: () => void;
  onClose: () => void;
  onAddEntry: (entry: CustomKnowledgeEntry) => void;
  onDeleteEntry: (id: string) => void;
  onAskVeer: (question: string) => void;
}

const QUICK_CITIES = ['Ahmedabad', 'Surat', 'Rajkot', 'Vadodara', 'Mumbai'];

function formatInr(value: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(value);
}

export const KnowledgeHubModal: React.FC<KnowledgeHubModalProps> = ({
  open,
  initialTab = 'feeds',
  strings,
  language,
  paletteId,
  customEntries,
  userLocation,
  locationStatus,
  locationError,
  selfDevState,
  recentMessages,
  onUpdateSelfDevPermissions,
  onApplySelfDevUpgrades,
  onToggleSelfDevRule,
  onDeleteSelfDevRule,
  onDeleteSelfDevSkill,
  onResetSelfDev,
  onRequestLocation,
  onRevokeLocation,
  onClose,
  onAddEntry,
  onDeleteEntry,
  onAskVeer,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const [activeTab, setActiveTab] = useState<'feeds' | 'map' | 'google' | 'kb'>(initialTab);
  const [kbSubTab, setKbSubTab] = useState<'selfdev' | 'notes'>('selfdev');
  const [city, setCity] = useState(userLocation?.city || 'Ahmedabad');
  const [cityInput, setCityInput] = useState('');
  const [pulse, setPulse] = useState<LivePulseData | null>(null);
  const [loadingPulse, setLoadingPulse] = useState(false);
  const [pulseError, setPulseError] = useState<string | null>(null);

  const [builtinDocs, setBuiltinDocs] = useState<BuiltInDoc[]>([]);
  const [expandedDocId, setExpandedDocId] = useState<string | null>(null);

  const [kbTitle, setKbTitle] = useState('');
  const [kbCategory, setKbCategory] = useState('');
  const [kbContent, setKbContent] = useState('');

  const loadPulse = useCallback(
    async (targetCity: string) => {
      setLoadingPulse(true);
      setPulseError(null);
      try {
        const res = await fetch(
          `/api/live-pulse?city=${encodeURIComponent(targetCity)}&lang=${encodeURIComponent(language)}`,
        );
        const data = (await res.json()) as LivePulseData & { error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? 'Failed to load live feeds');
        }
        setPulse(data);
      } catch (err) {
        setPulseError(
          err instanceof Error ? err.message : 'Unable to fetch live feeds.',
        );
      } finally {
        setLoadingPulse(false);
      }
    },
    [language],
  );

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (userLocation?.city) {
      setCity(userLocation.city);
    }
  }, [userLocation?.city]);

  useEffect(() => {
    if (!open) return;
    void loadPulse(city);
  }, [open, city, loadPulse]);

  useEffect(() => {
    if (!open || builtinDocs.length > 0) return;
    fetch('/api/knowledge/builtin')
      .then((r) => r.json())
      .then((d: { items?: BuiltInDoc[] }) => {
        if (Array.isArray(d.items)) setBuiltinDocs(d.items);
      })
      .catch(() => {
        // Non-fatal
      });
  }, [open, builtinDocs.length]);

  if (!open) return null;

  const handleCitySearch = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = cityInput.trim();
    if (!cleaned) return;
    setCity(cleaned);
    setCityInput('');
  };

  const handleAddKnowledge = (e: React.FormEvent) => {
    e.preventDefault();
    const title = kbTitle.trim();
    const content = kbContent.trim();
    if (!title || !content) return;
    onAddEntry({
      id: `kb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title,
      category: kbCategory.trim() || 'Personal',
      content,
      updatedAt: Date.now(),
    });
    setKbTitle('');
    setKbCategory('');
    setKbContent('');
  };

  const renderChange = (pct: number) => {
    const positive = pct >= 0;
    return (
      <span
        className={`inline-flex items-center gap-0.5 text-[11px] font-medium tabular-nums ${
          positive ? 'text-emerald-400' : 'text-rose-400'
        }`}
      >
        {positive ? (
          <TrendingUp className="w-3 h-3" />
        ) : (
          <TrendingDown className="w-3 h-3" />
        )}
        {positive ? '+' : ''}
        {pct.toFixed(2)}%
      </span>
    );
  };

  return (
    <div
      className="fixed inset-0 z-30 flex items-end justify-center bg-black/65"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-[680px] max-h-[86dvh] flex flex-col rounded-t-3xl bg-[#090e18] border-t border-x border-white/12 shadow-2xl shadow-black"
        role="dialog"
        aria-modal="true"
        aria-label={strings.liveHubTitle}
      >
        {/* Drag handle */}
        <div className="pt-2.5 pb-1 flex justify-center">
          <div className="w-10 h-1 rounded-full bg-slate-700" />
        </div>

        {/* Header */}
        <div className="px-5 py-3 border-b border-white/10 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-base font-semibold text-white truncate">
              {strings.liveHubTitle}
            </h2>
            {pulse && (
              <p className="text-[11px] text-slate-400 truncate mt-0.5 tabular-nums">
                {pulse.istDate} · {pulse.istTime} IST
              </p>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {activeTab === 'feeds' && (
              <button
                type="button"
                onClick={() => void loadPulse(city)}
                disabled={loadingPulse}
                className="min-h-[40px] px-3 rounded-lg text-xs font-medium text-slate-300 hover:text-white hover:bg-white/8 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loadingPulse ? 'animate-spin' : ''}`}
                />
                <span>{strings.refreshFeeds}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[40px] min-w-[40px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 transition-colors flex items-center justify-center cursor-pointer"
              aria-label={strings.close}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tab Switcher */}
        <div className="px-5 pt-3 pb-2 bg-[#070b13] border-b border-white/8">
          <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[#0f1626] border border-white/8">
            <button
              type="button"
              onClick={() => setActiveTab('feeds')}
              className={`min-h-[40px] px-1.5 rounded-lg text-[11px] sm:text-xs font-medium transition-colors flex items-center justify-center gap-1 cursor-pointer ${
                activeTab === 'feeds'
                  ? 'bg-slate-100 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Globe className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{strings.liveFeedsTab}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('google')}
              className={`min-h-[40px] px-1.5 rounded-lg text-[11px] sm:text-xs font-medium transition-colors flex items-center justify-center gap-1 cursor-pointer ${
                activeTab === 'google'
                  ? 'bg-slate-100 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{strings.googleApisTab}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('map')}
              className={`min-h-[40px] px-1.5 rounded-lg text-[11px] sm:text-xs font-medium transition-colors flex items-center justify-center gap-1 cursor-pointer ${
                activeTab === 'map'
                  ? 'bg-slate-100 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <MapPin className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{strings.locationMapTab}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('kb')}
              className={`min-h-[40px] px-1.5 rounded-lg text-[11px] sm:text-xs font-medium transition-colors flex items-center justify-center gap-1 cursor-pointer ${
                activeTab === 'kb'
                  ? 'bg-slate-100 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {strings.knowledgeBaseTab}
                {customEntries.length > 0 ? ` (${customEntries.length})` : ''}
              </span>
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto holo-scroll px-5 py-4 space-y-5">
          {activeTab === 'google' ? (
            <GoogleApisPanel
              strings={strings}
              language={language}
              paletteId={paletteId}
              userLocation={userLocation}
              onCloseModal={onClose}
              onAskVeer={onAskVeer}
            />
          ) : activeTab === 'map' ? (
            <LocationMapPanel
              strings={strings}
              language={language}
              paletteId={paletteId}
              userLocation={userLocation}
              locationStatus={locationStatus}
              locationError={locationError}
              onRequestLocation={onRequestLocation}
              onRevokeLocation={onRevokeLocation}
              onCloseModal={onClose}
              onAskVeer={onAskVeer}
            />
          ) : activeTab === 'feeds' ? (
            <>
              {pulseError && (
                <div className="p-3 rounded-xl bg-[#1f1016] border border-rose-500/35 text-xs text-rose-100">
                  {pulseError}
                </div>
              )}

              {loadingPulse && !pulse ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2.5 text-slate-400 text-sm">
                  <Loader2 className="w-5 h-5 animate-spin" />
                  <span>{strings.loadingLiveFeeds}</span>
                </div>
              ) : (
                <>
                  {/* Section 1: Live Weather */}
                  <section className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                        <CloudSun className="w-4 h-4" style={{ color: palette.accentCss }} />
                        <span>{strings.liveWeatherTitle}</span>
                      </h3>
                      {pulse?.weather && (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onAskVeer(
                              language === 'gu'
                                ? `${city} નું આજનું લાઈવ હવામાન અને આવતા 3 દિવસની આગાહી જણાવો`
                                : language === 'hi'
                                  ? `${city} का आज का लाइव मौसम और अगले 3 दिन का पूर्वानुमान बताओ`
                                  : `Give me the live weather and 3-day forecast for ${city}`,
                            );
                          }}
                          className="min-h-[34px] px-2.5 rounded-lg bg-[#11192a] border border-white/12 text-xs font-medium text-slate-200 hover:text-white hover:border-white/25 transition-colors cursor-pointer"
                        >
                          {strings.askVeer}
                        </button>
                      )}
                    </div>

                    <div className="p-4 rounded-2xl bg-[#0e1524] border border-white/8 space-y-3">
                      {pulse?.weather && (
                        <div className="flex items-center justify-between gap-4">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-white truncate">
                              {pulse.weather.location}
                            </p>
                            <p className="text-xs text-slate-400 mt-0.5">
                              {pulse.weather.condition}
                              {pulse.weather.feelsLikeC !== null
                                ? ` · Feels ${pulse.weather.feelsLikeC}°C`
                                : ''}
                            </p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="font-display text-2xl font-bold text-white tabular-nums">
                              {pulse.weather.temperatureC}°C
                            </p>
                            <p className="text-[11px] text-slate-400 tabular-nums">
                              RH {pulse.weather.humidityPercent ?? '--'}% · Wind{' '}
                              {pulse.weather.windKmh ?? '--'} km/h
                            </p>
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5">
                        {QUICK_CITIES.map((c) => {
                          const selected =
                            city.toLowerCase() === c.toLowerCase();
                          return (
                            <button
                              key={c}
                              type="button"
                              onClick={() => setCity(c)}
                              className={`min-h-[34px] px-2.5 rounded-lg text-xs font-medium transition-colors cursor-pointer border ${
                                selected
                                  ? 'bg-slate-100 text-slate-950 border-slate-100'
                                  : 'bg-[#121b2e] text-slate-300 border-white/8 hover:text-white'
                              }`}
                            >
                              {c}
                            </button>
                          );
                        })}
                      </div>

                      <form onSubmit={handleCitySearch} className="flex gap-2">
                        <input
                          type="text"
                          value={cityInput}
                          onChange={(e) => setCityInput(e.target.value)}
                          placeholder={strings.cityPlaceholder}
                          className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
                        />
                        <button
                          type="submit"
                          disabled={!cityInput.trim()}
                          className="min-h-[40px] min-w-[40px] px-3 rounded-xl bg-[#162036] border border-white/12 text-slate-200 hover:text-white transition-colors flex items-center justify-center cursor-pointer disabled:opacity-40"
                          aria-label="Search city"
                        >
                          <Search className="w-4 h-4" />
                        </button>
                      </form>
                    </div>
                  </section>

                  {/* Section 2: Live Markets & Rates */}
                  {pulse && (
                    <section className="space-y-2.5">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                        {strings.liveMarketsTitle}
                      </h3>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                        {pulse.markets.nifty50 && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onAskVeer(
                                language === 'gu'
                                  ? 'આજે નિફ્ટી 50 અને સેન્સેક્સ માર્કેટ કેવું ચાલી રહ્યું છે?'
                                  : 'Give me the live NIFTY 50 and SENSEX update today',
                              );
                            }}
                            className="p-3 rounded-xl bg-[#0e1524] border border-white/8 hover:border-white/25 text-left transition-colors cursor-pointer"
                          >
                            <p className="text-[11px] text-slate-400">NIFTY 50</p>
                            <p className="text-sm font-semibold text-white tabular-nums mt-0.5">
                              {formatInr(pulse.markets.nifty50.price)}
                            </p>
                            {renderChange(pulse.markets.nifty50.changePercent)}
                          </button>
                        )}

                        {pulse.markets.sensex && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onAskVeer(
                                language === 'gu'
                                  ? 'સેન્સેક્સ અને ભારતીય શેરબજારનો આજનો લાઈવ રિપોર્ટ જણાવો'
                                  : 'Give me today’s live SENSEX and Indian stock market update',
                              );
                            }}
                            className="p-3 rounded-xl bg-[#0e1524] border border-white/8 hover:border-white/25 text-left transition-colors cursor-pointer"
                          >
                            <p className="text-[11px] text-slate-400">SENSEX</p>
                            <p className="text-sm font-semibold text-white tabular-nums mt-0.5">
                              {formatInr(pulse.markets.sensex.price)}
                            </p>
                            {renderChange(pulse.markets.sensex.changePercent)}
                          </button>
                        )}

                        {pulse.markets.goldInr10g && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onAskVeer(
                                language === 'gu'
                                  ? 'આજે ભારતમાં સોના અને ચાંદીનો લાઈવ ભાવ શું છે?'
                                  : 'What is the live Gold and Silver price in India today?',
                              );
                            }}
                            className="p-3 rounded-xl bg-[#0e1524] border border-white/8 hover:border-white/25 text-left transition-colors cursor-pointer"
                          >
                            <p className="text-[11px] text-slate-400">Gold 24K / 10g</p>
                            <p className="text-sm font-semibold text-white tabular-nums mt-0.5">
                              ₹{formatInr(pulse.markets.goldInr10g.price)}
                            </p>
                            {renderChange(pulse.markets.goldInr10g.changePercent)}
                          </button>
                        )}

                        {pulse.markets.usdInr && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onAskVeer(
                                language === 'gu'
                                  ? 'આજે USD, EUR અને AED નો રૂપિયા સામે લાઈવ એક્સચેન્જ રેટ શું છે?'
                                  : 'What are the live USD, EUR, and AED to INR exchange rates today?',
                              );
                            }}
                            className="p-3 rounded-xl bg-[#0e1524] border border-white/8 hover:border-white/25 text-left transition-colors cursor-pointer"
                          >
                            <p className="text-[11px] text-slate-400">USD / INR</p>
                            <p className="text-sm font-semibold text-white tabular-nums mt-0.5">
                              ₹{pulse.markets.usdInr.toFixed(2)}
                            </p>
                            <span className="text-[11px] text-slate-400">Live Forex</span>
                          </button>
                        )}

                        {pulse.markets.bitcoinInr && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onAskVeer(
                                language === 'gu'
                                  ? 'આજે Bitcoin અને Ethereum નો લાઈવ ભાવ જણાવો'
                                  : 'What are the live Bitcoin and Ethereum prices in INR today?',
                              );
                            }}
                            className="p-3 rounded-xl bg-[#0e1524] border border-white/8 hover:border-white/25 text-left transition-colors cursor-pointer"
                          >
                            <p className="text-[11px] text-slate-400">Bitcoin (INR)</p>
                            <p className="text-sm font-semibold text-white tabular-nums mt-0.5">
                              ₹{formatInr(pulse.markets.bitcoinInr.price)}
                            </p>
                            {renderChange(pulse.markets.bitcoinInr.changePercent)}
                          </button>
                        )}
                      </div>
                    </section>
                  )}

                  {/* Section 3: Live Breaking Headlines */}
                  {pulse && pulse.headlines.length > 0 && (
                    <section className="space-y-2.5">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                        {strings.liveNewsTitle}
                      </h3>
                      <div className="space-y-2">
                        {pulse.headlines.map((item, idx) => (
                          <div
                            key={`${item.url}-${idx}`}
                            className="p-3.5 rounded-xl bg-[#0e1524] border border-white/8 flex items-start justify-between gap-3"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="text-xs sm:text-sm text-slate-100 leading-snug">
                                {item.title}
                              </p>
                              <p className="text-[11px] text-slate-400 mt-1">
                                {item.source}
                              </p>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => {
                                  onClose();
                                  onAskVeer(
                                    language === 'gu'
                                      ? `આ સમાચાર વિશે વિગતવાર જણાવો: ${item.title}`
                                      : `Explain this news headline in detail: ${item.title}`,
                                  );
                                }}
                                className="min-h-[36px] px-2.5 rounded-lg bg-[#162036] border border-white/10 text-[11px] font-medium text-slate-200 hover:text-white hover:border-white/25 transition-colors cursor-pointer whitespace-nowrap"
                              >
                                {strings.askVeer}
                              </button>
                              <a
                                href={item.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="min-h-[36px] min-w-[36px] rounded-lg bg-[#121b2e] border border-white/8 text-slate-400 hover:text-white transition-colors flex items-center justify-center"
                                aria-label="Open source"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </a>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}
                </>
              )}
            </>
          ) : (
            <div className="space-y-4">
              {/* Sub-mode switcher: Self-Dev AI vs Knowledge Notes */}
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#0c1322] border border-white/8">
                <button
                  type="button"
                  onClick={() => setKbSubTab('selfdev')}
                  className={`min-h-[38px] px-3 rounded-lg text-xs font-medium transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
                    kbSubTab === 'selfdev'
                      ? 'bg-[#17233b] text-white border border-white/15'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Brain className="w-3.5 h-3.5 shrink-0" />
                  <span>{strings.selfDevSubTab}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setKbSubTab('notes')}
                  className={`min-h-[38px] px-3 rounded-lg text-xs font-medium transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
                    kbSubTab === 'notes'
                      ? 'bg-[#17233b] text-white border border-white/15'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <BookOpen className="w-3.5 h-3.5 shrink-0" />
                  <span>{strings.kbNotesSubTab}</span>
                </button>
              </div>

              {kbSubTab === 'selfdev' ? (
                <SelfDevPanel
                  strings={strings}
                  language={language}
                  paletteId={paletteId}
                  selfDevState={selfDevState}
                  recentMessages={recentMessages}
                  onUpdatePermissions={onUpdateSelfDevPermissions}
                  onApplyUpgrades={onApplySelfDevUpgrades}
                  onToggleRule={onToggleSelfDevRule}
                  onDeleteRule={onDeleteSelfDevRule}
                  onDeleteSkill={onDeleteSelfDevSkill}
                  onResetAll={onResetSelfDev}
                  onCloseModal={onClose}
                  onAskVeer={onAskVeer}
                />
              ) : (
                <>
              {/* Custom User Knowledge Base */}
              <section className="space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    {strings.customKnowledgeTitle}
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                    {strings.customKnowledgeDesc}
                  </p>
                </div>

                <form
                  onSubmit={handleAddKnowledge}
                  className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-2.5"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={kbTitle}
                      onChange={(e) => setKbTitle(e.target.value)}
                      placeholder={strings.kbTitlePlaceholder}
                      maxLength={120}
                      className="sm:col-span-2 min-h-[42px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
                    />
                    <input
                      type="text"
                      value={kbCategory}
                      onChange={(e) => setKbCategory(e.target.value)}
                      placeholder={strings.kbCategoryPlaceholder}
                      maxLength={40}
                      className="min-h-[42px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
                    />
                  </div>
                  <textarea
                    value={kbContent}
                    onChange={(e) => setKbContent(e.target.value)}
                    placeholder={strings.kbContentPlaceholder}
                    rows={3}
                    maxLength={2000}
                    className="w-full p-3 rounded-xl bg-[#080d17] border border-white/10 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30 resize-none"
                  />
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={!kbTitle.trim() || !kbContent.trim()}
                      style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                      className="min-h-[42px] px-4 rounded-xl text-xs sm:text-sm font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                    >
                      <Plus className="w-4 h-4" />
                      <span>{strings.addKnowledgeBtn}</span>
                    </button>
                  </div>
                </form>

                {customEntries.length === 0 ? (
                  <p className="text-xs text-slate-500 px-1">
                    {strings.noCustomKnowledge}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {customEntries.map((entry) => (
                      <div
                        key={entry.id}
                        className="p-3.5 rounded-xl bg-[#11192a] border border-white/10 space-y-1.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white">
                              {entry.title}
                            </p>
                            {entry.category && (
                              <p className="text-[11px] text-slate-400">
                                {entry.category}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onAskVeer(
                                  language === 'gu'
                                    ? `"${entry.title}" વિશે મારા જ્ઞાન ભંડાર મુજબ જણાવો`
                                    : `Tell me about "${entry.title}" from my knowledge base`,
                                );
                              }}
                              className="min-h-[34px] px-2.5 rounded-lg bg-[#182238] border border-white/10 text-[11px] font-medium text-slate-200 hover:text-white cursor-pointer"
                            >
                              {strings.askVeer}
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeleteEntry(entry.id)}
                              className="min-h-[34px] min-w-[34px] rounded-lg text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 flex items-center justify-center cursor-pointer"
                              aria-label={strings.deleteNote}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                        <p className="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap">
                          {entry.content}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Built-in Detailed Knowledge Database */}
              <section className="space-y-2.5 pt-2 border-t border-white/8">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  {strings.builtinKnowledgeTitle}
                </h3>
                <div className="space-y-2">
                  {builtinDocs.map((doc) => {
                    const expanded = expandedDocId === doc.id;
                    return (
                      <div
                        key={doc.id}
                        className="rounded-xl bg-[#0e1524] border border-white/8 overflow-hidden"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedDocId(expanded ? null : doc.id)
                          }
                          className="w-full px-3.5 py-3 text-left flex items-center justify-between gap-3 cursor-pointer hover:bg-white/4 transition-colors"
                        >
                          <div className="min-w-0">
                            <p className="text-xs sm:text-sm font-medium text-slate-100 truncate">
                              {doc.title}
                            </p>
                            <p className="text-[11px] text-slate-400 mt-0.5">
                              {doc.category}
                            </p>
                          </div>
                          <span className="text-[11px] text-slate-400 shrink-0">
                            {expanded ? '−' : '+'}
                          </span>
                        </button>
                        {expanded && (
                          <div className="px-3.5 pb-3.5 pt-1 border-t border-white/6 space-y-2.5">
                            <p className="text-xs text-slate-300 leading-relaxed">
                              {doc.content}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onAskVeer(
                                  language === 'gu'
                                    ? `${doc.title} વિશે વિગતવાર સમજાવો`
                                    : `Explain ${doc.title} in detail`,
                                );
                              }}
                              className="min-h-[34px] px-3 rounded-lg bg-[#162036] border border-white/12 text-xs font-medium text-slate-100 hover:border-white/30 cursor-pointer"
                            >
                              {strings.askVeer}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
