import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Clock,
  ExternalLink,
  Flower2,
  Loader2,
  Mountain,
  Search,
  Sparkles,
  Sun,
  Wind,
} from 'lucide-react';
import {
  AppLanguage,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  UserLocation,
} from '../types';
import { UIStrings } from '../i18n';

interface EnvironmentBundle {
  locationLabel: string;
  lat: number;
  lng: number;
  airQuality: {
    provider: string;
    aqi: number | null;
    aqiScale: string;
    category: string;
    dominantPollutant?: string;
    pollutants: {
      pm25?: number;
      pm10?: number;
      o3?: number;
      no2?: number;
    };
    healthAdvice?: {
      general?: string;
    };
  } | null;
  pollen: {
    available: boolean;
    types: Array<{
      code: string;
      displayName: string;
      inSeason: boolean;
      indexValue?: number;
      category?: string;
    }>;
    healthRecommendations: string[];
    note?: string;
  } | null;
  elevation: {
    provider: string;
    elevationMeters: number;
    elevationFeet: number;
  } | null;
  timeZone: {
    provider: string;
    timeZoneId: string;
    timeZoneName: string;
    utcOffsetLabel: string;
    localDate: string;
    localTime: string;
  } | null;
}

interface SolarResponse {
  locationLabel: string;
  solar: {
    available: boolean;
    maxArrayPanelsCount?: number;
    maxArrayAreaMeters2?: number;
    maxSunshineHoursPerYear?: number;
    estimatedAnnualKwh?: number;
    carbonOffsetFactorKgPerMwh?: number;
    note?: string;
  };
}

interface BookItem {
  id: string;
  title: string;
  authors: string[];
  publishedDate?: string;
  description?: string;
  previewLink?: string;
  infoLink?: string;
}

interface SearchGroundedResponse {
  query: string;
  answer: string;
  sources: Array<{ title: string; url: string; source?: string }>;
}

interface GoogleApisPanelProps {
  strings: UIStrings;
  language: AppLanguage;
  paletteId: HologramPaletteId;
  userLocation: UserLocation | null;
  onCloseModal: () => void;
  onAskVeer: (question: string) => void;
}

const FIELD_QUICK_PROMPTS: Record<
  AppLanguage,
  Array<{ label: string; prompt: string }>
> = {
  gu: [
    {
      label: 'AQI & હવા',
      prompt: 'અમદાવાદનો આજનો લાઈવ AQI (એર ક્વોલિટી), PM2.5 અને પરાગરજ (Pollen) રિપોર્ટ જણાવો',
    },
    {
      label: 'સોલાર ક્ષમતા',
      prompt: 'મારા વિસ્તાર અથવા અમદાવાદમાં રૂફટોપ સોલાર પેનલ માટે સૂર્યપ્રકાશ અને ક્ષમતાની માહિતી આપો',
    },
    {
      label: 'ઊંચાઈ & સમય',
      prompt: 'ગિરનાર પર્વત અને માઉન્ટ આબુની સમુદ્ર સપાટીથી ઊંચાઈ (Elevation) અને સમય ક્ષેત્ર જણાવો',
    },
    {
      label: 'પુસ્તકો (Books)',
      prompt: 'Google Books પર ગુજરાતી સાહિત્ય અને વિજ્ઞાનના શ્રેષ્ઠ 5 પુસ્તકો શોધીને જણાવો',
    },
    {
      label: 'કૃષિ & વિજ્ઞાન',
      prompt: 'ગુજરાતમાં આધુનિક ખેતી અને ISRO ના નવીનતમ મિશન વિશે Google Search થી તાજી માહિતી આપો',
    },
    {
      label: 'આરોગ્ય & કાયદો',
      prompt: 'ભારતમાં PM-JAY આયુષ્માન કાર્ડના નવા નિયમો અને ફાયદા Google Search પરથી જણાવો',
    },
  ],
  hi: [
    {
      label: 'AQI & हवा',
      prompt: 'आज का लाइव AQI (एयर क्वालिटी), PM2.5 और पोलन एलर्जी रिपोर्ट बताएं',
    },
    {
      label: 'सोलर क्षमता',
      prompt: 'मेरे शहर में रूफटॉप सोलर पैनल की क्षमता और सालाना धूप के घंटे बताएं',
    },
    {
      label: 'ऊँचाई & समय',
      prompt: 'माउंट आबू और शिमला की ऊँचाई (Elevation) और टाइम ज़ोन बताएं',
    },
    {
      label: 'किताबें (Books)',
      prompt: 'Google Books से विज्ञान और UPSC तैयारी की 5 बेहतरीन किताबें बताएं',
    },
    {
      label: 'कृषि & टेक',
      prompt: 'Google Search से भारत के नए AI और कृषि योजनाओं की ताज़ा जानकारी बताएं',
    },
    {
      label: 'स्वास्थ्य',
      prompt: 'आयुष्मान भारत योजना के नए नियम और लाभ Google Search से बताएं',
    },
  ],
  en: [
    {
      label: 'AQI & Pollen',
      prompt: 'Check live Air Quality Index (AQI), PM2.5, and pollen allergy forecast for Ahmedabad',
    },
    {
      label: 'Solar Roof',
      prompt: 'Analyze rooftop solar panel potential and annual sunshine hours for my area',
    },
    {
      label: 'Elevation & TZ',
      prompt: 'What is the exact elevation of Mount Abu and current live time zone in Tokyo?',
    },
    {
      label: 'Google Books',
      prompt: 'Search Google Books for top 5 books on Artificial Intelligence and Space Science',
    },
    {
      label: 'Science & Tech',
      prompt: 'Use Google Search to summarize the latest ISRO and global AI breakthroughs',
    },
    {
      label: 'Health & Law',
      prompt: 'Use Google Search to explain PM-JAY Ayushman Bharat benefits and eligibility',
    },
  ],
};

export const GoogleApisPanel: React.FC<GoogleApisPanelProps> = ({
  strings,
  language,
  paletteId,
  userLocation,
  onCloseModal,
  onAskVeer,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];

  const [envPlace, setEnvPlace] = useState(userLocation?.city || 'Ahmedabad');
  const [envData, setEnvData] = useState<EnvironmentBundle | null>(null);
  const [loadingEnv, setLoadingEnv] = useState(false);
  const [envError, setEnvError] = useState<string | null>(null);

  const [solarData, setSolarData] = useState<SolarResponse | null>(null);
  const [loadingSolar, setLoadingSolar] = useState(false);

  const [bookQuery, setBookQuery] = useState('');
  const [books, setBooks] = useState<BookItem[]>([]);
  const [loadingBooks, setLoadingBooks] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<SearchGroundedResponse | null>(null);
  const [loadingSearch, setLoadingSearch] = useState(false);

  const loadEnvironment = useCallback(
    async (opts?: { city?: string; useGps?: boolean }) => {
      setLoadingEnv(true);
      setEnvError(null);
      try {
        const body: Record<string, unknown> = { language };
        if (opts?.useGps && userLocation) {
          body.lat = userLocation.lat;
          body.lng = userLocation.lng;
          body.city =
            userLocation.formattedAddress || userLocation.city || undefined;
        } else {
          body.city = (opts?.city ?? envPlace).trim() || 'Ahmedabad';
        }
        const res = await fetch('/api/google-apis/environment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = (await res.json()) as EnvironmentBundle & { error?: string };
        if (!res.ok) throw new Error(data.error || 'Unable to load Google Environment APIs');
        setEnvData(data);
      } catch (err) {
        setEnvError(err instanceof Error ? err.message : 'Request failed');
      } finally {
        setLoadingEnv(false);
      }
    },
    [envPlace, language, userLocation],
  );

  useEffect(() => {
    void loadEnvironment(userLocation ? { useGps: true } : { city: envPlace });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCheckSolar = async () => {
    setLoadingSolar(true);
    try {
      const body: Record<string, unknown> = { language };
      if (envData) {
        body.lat = envData.lat;
        body.lng = envData.lng;
        body.address = envData.locationLabel;
      } else {
        body.address = envPlace.trim() || 'Ahmedabad';
      }
      const res = await fetch('/api/google-apis/solar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as SolarResponse;
      if (res.ok) setSolarData(data);
    } finally {
      setLoadingSolar(false);
    }
  };

  const handleBookSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = bookQuery.trim();
    if (!q) return;
    setLoadingBooks(true);
    try {
      const res = await fetch('/api/google-apis/books', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, language }),
      });
      const data = (await res.json()) as { books?: BookItem[] };
      if (res.ok && Array.isArray(data.books)) {
        setBooks(data.books);
      }
    } finally {
      setLoadingBooks(false);
    }
  };

  const handleGroundedSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) return;
    setLoadingSearch(true);
    try {
      const res = await fetch('/api/google-apis/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, language }),
      });
      const data = (await res.json()) as SearchGroundedResponse;
      if (res.ok && data.answer) {
        setSearchResult(data);
      }
    } finally {
      setLoadingSearch(false);
    }
  };

  const quickPrompts = FIELD_QUICK_PROMPTS[language];

  return (
    <div className="space-y-5">
      {/* Intro & Quick Field Launchers */}
      <section className="space-y-2.5">
        <div>
          <h3 className="text-sm font-semibold text-white">
            {strings.googleApisTitle}
          </h3>
          <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
            {strings.googleApisSubtitle}
          </p>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {quickPrompts.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                onCloseModal();
                onAskVeer(item.prompt);
              }}
              className="min-h-[42px] px-3 py-2 rounded-xl bg-[#0e1524] border border-white/10 hover:border-white/28 text-left transition-colors cursor-pointer flex items-center justify-between gap-2"
            >
              <span className="text-xs font-medium text-slate-100 truncate">
                {item.label}
              </span>
              <Sparkles
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: palette.accentCss }}
              />
            </button>
          ))}
        </div>
      </section>

      {/* Google Search Grounding (All Fields) */}
      <section className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
            <Search className="w-3.5 h-3.5" style={{ color: palette.accentCss }} />
            <span>{strings.googleSearchTitle}</span>
          </h4>
        </div>

        <form onSubmit={handleGroundedSearch} className="flex gap-2">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={strings.googleSearchPlaceholder}
            className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
          />
          <button
            type="submit"
            disabled={loadingSearch || !searchQuery.trim()}
            style={{ backgroundColor: palette.accentCss, color: '#030712' }}
            className="min-h-[40px] px-3.5 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-40 flex items-center gap-1.5"
          >
            {loadingSearch ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Search className="w-3.5 h-3.5" />
            )}
            <span>{strings.searchBtn}</span>
          </button>
        </form>

        {searchResult && (
          <div className="p-3 rounded-xl bg-[#080d17] border border-white/8 space-y-2">
            <p className="text-xs text-slate-200 leading-relaxed whitespace-pre-wrap">
              {searchResult.answer}
            </p>
            {searchResult.sources.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {searchResult.sources.slice(0, 4).map((src) => (
                  <a
                    key={src.url}
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#121b2e] border border-white/10 text-[11px] text-slate-300 hover:text-white max-w-[200px]"
                  >
                    <span className="truncate">{src.title}</span>
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </a>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Google Environment & Geo Intelligence (AQI + Pollen + Elevation + TimeZone + Solar) */}
      <section className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
            <Wind className="w-3.5 h-3.5" style={{ color: palette.accentCss }} />
            <span>{strings.googleEnvTitle}</span>
          </h4>
          {envData && (
            <button
              type="button"
              onClick={() => void handleCheckSolar()}
              disabled={loadingSolar}
              className="min-h-[32px] px-2.5 rounded-lg bg-[#162036] border border-white/12 text-[11px] font-medium text-amber-200 hover:text-white transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {loadingSolar ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Sun className="w-3.5 h-3.5 text-amber-300" />
              )}
              <span>{strings.checkSolarBtn}</span>
            </button>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void loadEnvironment({ city: envPlace });
          }}
          className="flex gap-2"
        >
          <input
            type="text"
            value={envPlace}
            onChange={(e) => setEnvPlace(e.target.value)}
            placeholder={strings.cityPlaceholder}
            className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
          />
          <button
            type="submit"
            disabled={loadingEnv}
            className="min-h-[40px] px-3 rounded-xl bg-[#162036] border border-white/12 text-xs font-medium text-slate-200 hover:text-white cursor-pointer disabled:opacity-40 flex items-center gap-1.5"
          >
            {loadingEnv ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
          </button>
        </form>

        {envError && (
          <p className="text-xs text-rose-300">{envError}</p>
        )}

        {envData && (
          <div className="space-y-2.5">
            <p className="text-xs text-slate-400 truncate">
              {envData.locationLabel}
            </p>
            <div className="grid grid-cols-2 gap-2">
              {/* Air Quality Card */}
              <div className="p-3 rounded-xl bg-[#080d17] border border-white/8 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>AQI</span>
                  <Wind className="w-3.5 h-3.5 text-sky-400" />
                </div>
                <p className="font-display text-lg font-bold text-white tabular-nums">
                  {envData.airQuality?.aqi ?? '--'}
                </p>
                <p className="text-[11px] text-slate-300 truncate">
                  {envData.airQuality?.category || 'N/A'}
                  {envData.airQuality?.pollutants?.pm25 !== undefined
                    ? ` · PM2.5 ${envData.airQuality.pollutants.pm25}`
                    : ''}
                </p>
              </div>

              {/* Elevation Card */}
              <div className="p-3 rounded-xl bg-[#080d17] border border-white/8 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Elevation</span>
                  <Mountain className="w-3.5 h-3.5 text-emerald-400" />
                </div>
                <p className="font-display text-lg font-bold text-white tabular-nums">
                  {envData.elevation ? `${envData.elevation.elevationMeters} m` : '--'}
                </p>
                <p className="text-[11px] text-slate-400 tabular-nums">
                  {envData.elevation ? `${envData.elevation.elevationFeet} ft ASL` : 'N/A'}
                </p>
              </div>

              {/* Time Zone Card */}
              <div className="p-3 rounded-xl bg-[#080d17] border border-white/8 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Time Zone</span>
                  <Clock className="w-3.5 h-3.5 text-indigo-400" />
                </div>
                <p className="text-sm font-semibold text-white tabular-nums">
                  {envData.timeZone?.localTime || '--'}
                </p>
                <p className="text-[11px] text-slate-400 truncate">
                  {envData.timeZone
                    ? `${envData.timeZone.timeZoneId} (${envData.timeZone.utcOffsetLabel})`
                    : 'N/A'}
                </p>
              </div>

              {/* Pollen Card */}
              <div className="p-3 rounded-xl bg-[#080d17] border border-white/8 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Pollen</span>
                  <Flower2 className="w-3.5 h-3.5 text-amber-400" />
                </div>
                {envData.pollen?.available && envData.pollen.types.length > 0 ? (
                  <>
                    <p className="text-sm font-semibold text-white truncate">
                      {envData.pollen.types
                        .slice(0, 2)
                        .map((t) => `${t.displayName}: ${t.category || (t.inSeason ? 'Active' : 'Low')}`)
                        .join(' · ')}
                    </p>
                    <p className="text-[11px] text-slate-400 truncate">
                      Google Pollen API
                    </p>
                  </>
                ) : (
                  <>
                    <p className="text-xs font-medium text-slate-300">Low / N/A</p>
                    <p className="text-[11px] text-slate-500 truncate">
                      {envData.pollen?.note || 'No active alert'}
                    </p>
                  </>
                )}
              </div>
            </div>

            {solarData && (
              <div className="p-3 rounded-xl bg-[#101829] border border-amber-400/25 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-amber-200 flex items-center gap-1.5">
                    <Sun className="w-3.5 h-3.5" />
                    Google Solar API
                  </span>
                  <span className="text-[11px] text-slate-400 truncate max-w-[180px]">
                    {solarData.locationLabel}
                  </span>
                </div>
                {solarData.solar.available ? (
                  <p className="text-xs text-slate-200 tabular-nums">
                    Max Panels: {solarData.solar.maxArrayPanelsCount ?? '--'} · Sunshine:{' '}
                    {solarData.solar.maxSunshineHoursPerYear ?? '--'} hrs/yr · Est:{' '}
                    {solarData.solar.estimatedAnnualKwh ?? '--'} kWh/yr
                  </p>
                ) : (
                  <p className="text-xs text-slate-400">
                    {solarData.solar.note || 'Building lidar data unavailable for this coordinate.'}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Google Books Explorer */}
      <section className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
          <BookOpen className="w-3.5 h-3.5" style={{ color: palette.accentCss }} />
          <span>{strings.googleBooksTitle}</span>
        </h4>

        <form onSubmit={handleBookSearch} className="flex gap-2">
          <input
            type="text"
            value={bookQuery}
            onChange={(e) => setBookQuery(e.target.value)}
            placeholder={strings.googleBooksPlaceholder}
            className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
          />
          <button
            type="submit"
            disabled={loadingBooks || !bookQuery.trim()}
            className="min-h-[40px] px-3.5 rounded-xl bg-[#162036] border border-white/12 text-xs font-medium text-slate-100 hover:text-white cursor-pointer disabled:opacity-40 flex items-center gap-1.5"
          >
            {loadingBooks ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Search className="w-3.5 h-3.5" />
            )}
            <span>{strings.searchBtn}</span>
          </button>
        </form>

        {books.length > 0 && (
          <div className="space-y-2">
            {books.map((book) => (
              <div
                key={book.id}
                className="p-3 rounded-xl bg-[#080d17] border border-white/8 flex items-start justify-between gap-2.5"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-white truncate">
                    {book.title}
                  </p>
                  <p className="text-[11px] text-slate-400 truncate mt-0.5">
                    {book.authors.join(', ') || 'Unknown Author'}
                    {book.publishedDate ? ` · ${book.publishedDate}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      onCloseModal();
                      onAskVeer(
                        language === 'gu'
                          ? `"${book.title}" પુસ્તકનો ટૂંકો સારાંશ અને મુખ્ય મુદ્દાઓ સમજાવો`
                          : `Summarize the key insights of the book "${book.title}"`,
                      );
                    }}
                    className="min-h-[32px] px-2.5 rounded-lg bg-[#162036] border border-white/10 text-[11px] font-medium text-slate-200 hover:text-white cursor-pointer"
                  >
                    {strings.askVeer}
                  </button>
                  {(book.previewLink || book.infoLink) && (
                    <a
                      href={book.previewLink || book.infoLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-h-[32px] min-w-[32px] rounded-lg bg-[#121b2e] border border-white/8 text-slate-400 hover:text-white flex items-center justify-center"
                      aria-label="Open in Google Books"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
