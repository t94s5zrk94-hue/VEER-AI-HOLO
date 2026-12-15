import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import {
  geocodeAddress,
  getGoogleAirQuality,
  getGoogleElevation,
  getGooglePollen,
  getGoogleSolarInsights,
  getGoogleTimeZone,
  getGoogleWeather,
  type GoogleAirQualityResult,
  type GoogleElevationResult,
  type GooglePollenResult,
  type GoogleSolarResult,
  type GoogleTimeZoneResult,
  type GoogleWeatherResult,
} from './mapsService.ts';

export interface GroundedSource {
  title: string;
  url: string;
  source?: string;
}

export interface GoogleSearchGroundedResult {
  query: string;
  answer: string;
  sources: GroundedSource[];
  searchQueries: string[];
  modelUsed: string;
}

export interface GoogleBookItem {
  id: string;
  title: string;
  authors: string[];
  publisher?: string;
  publishedDate?: string;
  description?: string;
  categories?: string[];
  averageRating?: number;
  pageCount?: number;
  previewLink?: string;
  infoLink?: string;
}

export interface GoogleEnvironmentBundle {
  locationLabel: string;
  lat: number;
  lng: number;
  weather: GoogleWeatherResult | null;
  airQuality: GoogleAirQualityResult | null;
  pollen: GooglePollenResult | null;
  elevation: GoogleElevationResult | null;
  timeZone: GoogleTimeZoneResult | null;
}

export interface GoogleApiCapability {
  id: string;
  field: string;
  apiName: string;
  freeKeySource: 'GEMINI_API_KEY' | 'GOOGLE_MAPS_KEY' | 'PUBLIC_GOOGLE_API';
  active: boolean;
  description: string;
}

let cachedAiClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  if (!cachedAiClient) {
    cachedAiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedAiClient;
}

export function extractGroundingSources(response: unknown): {
  sources: GroundedSource[];
  searchQueries: string[];
} {
  const sources: GroundedSource[] = [];
  const searchQueries: string[] = [];

  const candidate = (
    response as {
      candidates?: Array<{
        groundingMetadata?: {
          webSearchQueries?: string[];
          groundingChunks?: Array<{
            web?: { uri?: string; title?: string };
            maps?: { uri?: string; title?: string };
          }>;
        };
      }>;
    }
  )?.candidates?.[0];

  const meta = candidate?.groundingMetadata;
  if (!meta) return { sources, searchQueries };

  for (const q of meta.webSearchQueries ?? []) {
    if (typeof q === 'string' && q.trim()) {
      searchQueries.push(q.trim());
    }
  }

  for (const chunk of meta.groundingChunks ?? []) {
    if (chunk.web?.uri) {
      const url = chunk.web.uri;
      if (!sources.some((s) => s.url === url)) {
        sources.push({
          title: chunk.web.title || new URL(url).hostname,
          url,
          source: 'Google Search',
        });
      }
    } else if (chunk.maps?.uri) {
      const url = chunk.maps.uri;
      if (!sources.some((s) => s.url === url)) {
        sources.push({
          title: chunk.maps.title || 'Google Maps',
          url,
          source: 'Google Maps',
        });
      }
    }
  }

  return { sources: sources.slice(0, 8), searchQueries: searchQueries.slice(0, 5) };
}

export async function runGoogleSearchGrounded(
  query: string,
  language = 'gu',
  urlToAnalyze?: string,
): Promise<GoogleSearchGroundedResult> {
  const cleanQuery = query.trim().slice(0, 400);
  if (!cleanQuery) {
    return {
      query: '',
      answer: 'Query is required.',
      sources: [],
      searchQueries: [],
      modelUsed: 'none',
    };
  }

  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured.');
  }

  const langHint =
    language === 'gu'
      ? 'Respond clearly in natural Gujarati (ગુજરાતી) with exact verified facts, numbers, and dates.'
      : language === 'hi'
        ? 'Respond clearly in natural Hindi (हिंदी) with exact verified facts, numbers, and dates.'
        : 'Respond clearly in concise English with exact verified facts, numbers, and dates.';

  const safeUrl =
    urlToAnalyze && /^https?:\/\/[^ ]+$/i.test(urlToAnalyze.trim())
      ? urlToAnalyze.trim()
      : undefined;

  const prompt = safeUrl
    ? `Analyze this webpage (${safeUrl}) and answer: ${cleanQuery}. ${langHint}`
    : `${cleanQuery}\n\n${langHint} Use live Google Search for up-to-date facts across any field (science, health, finance, law, tech, sports, agriculture, news, education). Do not use markdown asterisks.`;

  const tools = safeUrl
    ? [{ googleSearch: {} }, { urlContext: {} }]
    : [{ googleSearch: {} }];

  const ai = getAiClient();
  const models: Array<{ id: string; level: ThinkingLevel }> = [
    { id: 'gemini-4-hydrogen', level: ThinkingLevel.LOW },
    { id: 'gemini-3.5-flash-lite', level: ThinkingLevel.MINIMAL },
  ];

  let lastError: unknown;
  for (const m of models) {
    try {
      const response = await ai.models.generateContent({
        model: m.id,
        contents: prompt,
        config: {
          tools,
          thinkingConfig: { thinkingLevel: m.level },
        },
      });
      const answer = (response.text ?? '').trim();
      const { sources, searchQueries } = extractGroundingSources(response);
      if (answer) {
        return {
          query: cleanQuery,
          answer,
          sources,
          searchQueries,
          modelUsed: m.id,
        };
      }
    } catch (err) {
      lastError = err;
    }
  }

  // Fallback when Search Grounding hits free-tier 429: gather real live Google News RSS + Wikipedia + DuckDuckGo and synthesize cleanly
  try {
    const fallbackSources: GroundedSource[] = [];
    const snippets: string[] = [];

    const [wikiRes, ddgRes, newsRes] = await Promise.all([
      fetch(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanQuery)}&format=json&srlimit=2&utf8=1`,
        { signal: AbortSignal.timeout(5000) },
      )
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&skip_disambig=1`,
        { signal: AbortSignal.timeout(5000) },
      )
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(
        `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery)}&hl=en-IN&gl=IN&ceid=IN:en`,
        { signal: AbortSignal.timeout(5000) },
      )
        .then((r) => (r.ok ? r.text() : ''))
        .catch(() => ''),
    ]);

    const wiki = wikiRes as {
      query?: { search?: Array<{ title?: string; snippet?: string }> };
    } | null;
    for (const item of wiki?.query?.search ?? []) {
      if (item.title) {
        const cleanSnippet = (item.snippet ?? '').replace(/<[^>]+>/g, '').trim();
        snippets.push(`Wikipedia (${item.title}): ${cleanSnippet}`);
        fallbackSources.push({
          title: `${item.title} — Wikipedia`,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
          source: 'Wikipedia',
        });
      }
    }

    const ddg = ddgRes as {
      Heading?: string;
      AbstractText?: string;
      AbstractURL?: string;
      Answer?: string;
    } | null;
    if (ddg?.Answer || ddg?.AbstractText) {
      snippets.push(`Web Instant Fact: ${ddg.Answer || ddg.AbstractText}`);
      if (ddg.AbstractURL) {
        fallbackSources.push({
          title: ddg.Heading || cleanQuery,
          url: ddg.AbstractURL,
          source: 'Web Reference',
        });
      }
    }

    if (newsRes) {
      const itemRegex = /<item>([\s\S]*?)<\/item>/g;
      let match: RegExpExecArray | null;
      let count = 0;
      while ((match = itemRegex.exec(newsRes)) !== null && count < 3) {
        const title = (match[1].match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '')
          .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
          .replace(/<[^>]+>/g, '')
          .trim();
        const link = (match[1].match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? '').trim();
        if (title && link) {
          snippets.push(`Google News: ${title}`);
          fallbackSources.push({ title, url: link, source: 'Google News' });
          count++;
        }
      }
    }

    const synthPrompt = [
      `Question: ${cleanQuery}`,
      snippets.length > 0 ? `Live Web Context:\n${snippets.join('\n')}` : '',
      langHint,
      'Give a clear, accurate, direct answer without markdown asterisks.',
    ]
      .filter(Boolean)
      .join('\n\n');

    for (const m of models) {
      try {
        const synth = await ai.models.generateContent({
          model: m.id,
          contents: synthPrompt,
          config: {
            thinkingConfig: { thinkingLevel: m.level },
          },
        });
        const text = (synth.text ?? '').trim();
        if (text) {
          return {
            query: cleanQuery,
            answer: text,
            sources: fallbackSources.slice(0, 6),
            searchQueries: [cleanQuery],
            modelUsed: m.id,
          };
        }
      } catch {
        // Try next free-tier model
      }
    }
  } catch {
    // Fall through to throwing original error
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Google Search Grounding temporarily unavailable.');
}

export async function searchGoogleBooks(
  query: string,
  language = 'en',
): Promise<{ books: GoogleBookItem[]; sources: GroundedSource[] }> {
  const cleanQuery = query.trim().slice(0, 160);
  if (!cleanQuery) {
    return { books: [], sources: [] };
  }

  const url = new URL('https://www.googleapis.com/books/v1/volumes');
  url.searchParams.set('q', cleanQuery);
  url.searchParams.set('maxResults', '5');
  url.searchParams.set('printType', 'books');
  if (language === 'gu' || language === 'hi') {
    url.searchParams.set('orderBy', 'relevance');
  }

  const res = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6500),
  }).catch(() => null);

  if (res && res.ok) {
    const json = (await res.json()) as {
      items?: Array<{
        id?: string;
        volumeInfo?: {
          title?: string;
          authors?: string[];
          publisher?: string;
          publishedDate?: string;
          description?: string;
          categories?: string[];
          averageRating?: number;
          pageCount?: number;
          previewLink?: string;
          infoLink?: string;
        };
      }>;
    };

    const books: GoogleBookItem[] = (json.items ?? [])
      .filter((item) => Boolean(item.volumeInfo?.title))
      .slice(0, 5)
      .map((item, idx) => {
        const v = item.volumeInfo!;
        return {
          id: item.id || `book-${idx}`,
          title: v.title!,
          authors: v.authors ?? [],
          publisher: v.publisher,
          publishedDate: v.publishedDate,
          description: v.description ? v.description.replace(/\s+/g, ' ').slice(0, 260) : undefined,
          categories: v.categories?.slice(0, 2),
          averageRating: v.averageRating,
          pageCount: v.pageCount,
          previewLink: v.previewLink,
          infoLink: v.infoLink,
        };
      });

    const sources: GroundedSource[] = books
      .filter((b) => b.previewLink || b.infoLink)
      .map((b) => ({
        title: `${b.title}${b.authors[0] ? ` — ${b.authors[0]}` : ''}`,
        url: (b.previewLink || b.infoLink)!,
        source: 'Google Books',
      }));

    if (books.length > 0) {
      return { books, sources };
    }
  }

  // Resilient fallback when Google Books shared-IP rate-limits (HTTP 429): Open Library API
  const olUrl = `https://openlibrary.org/search.json?q=${encodeURIComponent(cleanQuery)}&limit=5`;
  const olRes = await fetch(olUrl, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6500),
  });
  if (!olRes.ok) {
    throw new Error(`Books search temporarily rate-limited (${res?.status ?? olRes.status}).`);
  }
  const olJson = (await olRes.json()) as {
    docs?: Array<{
      key?: string;
      title?: string;
      author_name?: string[];
      first_publish_year?: number;
      publisher?: string[];
      subject?: string[];
    }>;
  };
  const books: GoogleBookItem[] = (olJson.docs ?? [])
    .filter((d) => Boolean(d.title))
    .slice(0, 5)
    .map((d, idx) => {
      const workUrl = d.key ? `https://openlibrary.org${d.key}` : undefined;
      return {
        id: d.key || `ol-${idx}`,
        title: d.title!,
        authors: d.author_name?.slice(0, 2) ?? [],
        publisher: d.publisher?.[0],
        publishedDate: d.first_publish_year ? String(d.first_publish_year) : undefined,
        categories: d.subject?.slice(0, 2),
        previewLink: workUrl,
        infoLink: workUrl,
      };
    });

  const sources: GroundedSource[] = books
    .filter((b) => b.infoLink)
    .map((b) => ({
      title: `${b.title}${b.authors[0] ? ` — ${b.authors[0]}` : ''}`,
      url: b.infoLink!,
      source: 'Open Library',
    }));

  return { books, sources };
}

export async function getGoogleEnvironmentBundle(params: {
  city?: string;
  lat?: number;
  lng?: number;
  language?: string;
}): Promise<GoogleEnvironmentBundle> {
  const language = params.language || 'gu';
  let lat = params.lat;
  let lng = params.lng;
  let locationLabel = params.city?.trim() || '';

  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    const queryCity = locationLabel || 'Ahmedabad, India';
    const geo = await geocodeAddress(queryCity, language);
    if (!geo) {
      throw new Error(`Could not locate "${queryCity}".`);
    }
    lat = geo.lat;
    lng = geo.lng;
    locationLabel = geo.formattedAddress;
  } else if (!locationLabel) {
    locationLabel = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  }

  const [weather, airQuality, pollen, elevation, timeZone] = await Promise.all([
    getGoogleWeather(lat, lng, language).catch(() => null),
    getGoogleAirQuality(lat, lng, language).catch(() => null),
    getGooglePollen(lat, lng, language).catch(() => null),
    getGoogleElevation(lat, lng).catch(() => null),
    getGoogleTimeZone(lat, lng, language).catch(() => null),
  ]);

  return {
    locationLabel,
    lat,
    lng,
    weather,
    airQuality,
    pollen,
    elevation,
    timeZone,
  };
}

export async function getGoogleSolarForPlace(params: {
  address?: string;
  lat?: number;
  lng?: number;
  language?: string;
}): Promise<{
  locationLabel: string;
  lat: number;
  lng: number;
  solar: GoogleSolarResult;
}> {
  let lat = params.lat;
  let lng = params.lng;
  let locationLabel = params.address?.trim() || '';

  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    const target = locationLabel || 'Ahmedabad, Gujarat';
    const geo = await geocodeAddress(target, params.language || 'en');
    if (!geo) {
      throw new Error(`Could not locate "${target}".`);
    }
    lat = geo.lat;
    lng = geo.lng;
    locationLabel = geo.formattedAddress;
  } else if (!locationLabel) {
    locationLabel = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  }

  const solar = await getGoogleSolarInsights(lat, lng);
  return { locationLabel, lat, lng, solar };
}

export function getGoogleApisCapabilities(): GoogleApiCapability[] {
  const hasGemini = Boolean(process.env.GEMINI_API_KEY);
  const hasMaps = Boolean(
    (process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '').trim(),
  );

  return [
    {
      id: 'google-search',
      field: 'All Fields & Web',
      apiName: 'Google Search Grounding + URL Context',
      freeKeySource: 'GEMINI_API_KEY',
      active: hasGemini,
      description:
        'Live Google Search citations & webpage analysis across science, health, coding, finance, law, agriculture, exams, sports & news.',
    },
    {
      id: 'gemini-multimodal',
      field: 'Voice, Chat & Visuals',
      apiName: 'Gemini Live Audio, Text & Visual Engine',
      freeKeySource: 'GEMINI_API_KEY',
      active: hasGemini,
      description:
        'Real-time Gujarati/Hindi/English hologram voice, TTS, voice matching, and interactive infographic/diagram/chart generation.',
    },
    {
      id: 'google-places-routes',
      field: 'Navigation & Local',
      apiName: 'Google Places (New), Routes & Geocoding',
      freeKeySource: 'GOOGLE_MAPS_KEY',
      active: hasMaps,
      description:
        'Nearby hospitals, restaurants, ATMs, forward/reverse geocoding, and live traffic-aware routes.',
    },
    {
      id: 'google-weather',
      field: 'Meteorology',
      apiName: 'Google Weather API',
      freeKeySource: 'GOOGLE_MAPS_KEY',
      active: hasMaps,
      description: 'Real-time temperature, UV index, humidity, pressure, visibility & multi-day forecast.',
    },
    {
      id: 'google-air-quality',
      field: 'Environment & Health',
      apiName: 'Google Air Quality (AQI) & Pollen APIs',
      freeKeySource: 'GOOGLE_MAPS_KEY',
      active: hasMaps,
      description: 'Live AQI index, PM2.5/PM10/O3 pollutants, health advice, and Grass/Tree/Weed allergy forecast.',
    },
    {
      id: 'google-solar',
      field: 'Clean Energy',
      apiName: 'Google Solar API',
      freeKeySource: 'GOOGLE_MAPS_KEY',
      active: hasMaps,
      description: 'Rooftop solar panel count, annual sunshine hours, kWh capacity, and CO2 offset.',
    },
    {
      id: 'google-geo-time',
      field: 'Geography & World Time',
      apiName: 'Google Elevation & Time Zone APIs',
      freeKeySource: 'GOOGLE_MAPS_KEY',
      active: hasMaps,
      description: 'Exact altitude above sea level (m/ft), global IANA time zones, DST & local clocks.',
    },
    {
      id: 'google-books',
      field: 'Education & Research',
      apiName: 'Google Books API',
      freeKeySource: 'PUBLIC_GOOGLE_API',
      active: true,
      description: 'Search textbooks, literature, science, medicine, coding & exam reference books with previews.',
    },
  ];
}
