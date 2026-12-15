import { type FunctionDeclaration, Type } from '@google/genai';
import {
  computeLiveDirections,
  geocodeAddress,
  getGoogleAirQuality,
  getGoogleElevation,
  getGooglePollen,
  getGoogleSolarInsights,
  getGoogleTimeZone,
  getGoogleWeather,
  reverseGeocodeLocation,
  searchNearbyPlaces,
  type UserLocationContext,
} from './mapsService.ts';
import {
  runGoogleSearchGrounded,
  searchGoogleBooks,
} from './googleFreeApis.ts';
import {
  generateVisualArtifact,
  type VisualArtifact,
  type VisualKind,
} from './visualEngine.ts';
import {
  type SelfDevPermissions,
  type SelfDevUpgradePayload,
  validateAndBuildSelfDevUpgrade,
} from './selfDevEngine.ts';
import {
  generateAndStoreFile,
  type GeneratedFileArtifact,
  type SheetSpec,
  type SlideSpec,
  type ZipEntrySpec,
} from './fileGeneratorEngine.ts';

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

export interface ToolExecutionResult {
  data: Record<string, unknown>;
  sources: LiveSource[];
  label: string;
  visual?: VisualArtifact;
  generatedFile?: GeneratedFileArtifact;
  selfDevUpgrade?: SelfDevUpgradePayload;
}

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; VeerHoloAI/2.0)',
  Accept: 'application/json, text/xml, application/xml, text/html;q=0.9',
};

const WMO_WEATHER_MAP: Record<number, string> = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Foggy',
  48: 'Depositing rime fog',
  51: 'Light drizzle',
  53: 'Moderate drizzle',
  55: 'Dense drizzle',
  61: 'Slight rain',
  63: 'Moderate rain',
  65: 'Heavy rain',
  71: 'Slight snow',
  73: 'Moderate snow',
  75: 'Heavy snow',
  80: 'Slight rain showers',
  81: 'Moderate rain showers',
  82: 'Heavy rain showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm with slight hail',
  99: 'Thunderstorm with heavy hail',
};

interface BuiltInKnowledgeDoc {
  id: string;
  category: string;
  title: string;
  keywords: string[];
  content: string;
}

export const BUILTIN_KNOWLEDGE_BASE: BuiltInKnowledgeDoc[] = [
  {
    id: 'gujarat-overview',
    category: 'Gujarat & India',
    title: 'Gujarat State — Geography, Economy & Districts',
    keywords: ['gujarat', 'ગુજરાત', 'gandhinagar', 'ahmedabad', 'surat', 'rajkot', 'vadodara', 'kutch', 'saurashtra', 'districts'],
    content:
      'Gujarat is located on the western coast of India with a 1,600 km coastline (longest in India). Capital: Gandhinagar. Largest city: Ahmedabad. Major hubs: Surat (diamond cutting & textiles), Vadodara (petrochemicals & engineering), Rajkot (Saurashtra industrial & jewelry hub), Jamnagar (world’s largest oil refinery complex), Bhavnagar, Junagadh (Gir Asiatic lions), and Kutch (Rann of Kutch, Mundra & Kandla ports). Gujarat has 33 districts, GIFT City (India’s first operational IFSC smart financial hub), and Statue of Unity (182 m, world’s tallest statue, dedicated to Sardar Vallabhbhai Patel in Kevadia/Ekta Nagar).',
  },
  {
    id: 'india-emergency-helplines',
    category: 'Emergency & Citizen Services',
    title: 'India & Gujarat Essential Emergency Helplines',
    keywords: ['helpline', 'emergency', 'police', 'ambulance', 'cyber', 'fraud', '108', '112', '1930', '181', 'હેલ્પલાઇન', 'ઇમરજન્સી', 'સાયબર'],
    content:
      'National Unified Emergency: 112. Police: 100. Ambulance & Medical Emergency (Gujarat EMRI): 108. Fire Brigade: 101. Women Helpline (Abhayam Gujarat): 181. Child Helpline: 1098. Cyber Crime & Online Financial Fraud Helpline: 1930 (portal: cybercrime.gov.in). Senior Citizen Helpline (Elderline): 14567. Railway Helpline: 139. Road Accident Emergency on Highways: 1033. Gujarat Citizen Services Portal: digitalgujarat.gov.in.',
  },
  {
    id: 'digital-india-upi',
    category: 'Finance & Digital India',
    title: 'UPI, DigiLocker, Aadhaar & Indian Digital Public Infrastructure',
    keywords: ['upi', 'npci', 'digilocker', 'aadhaar', 'pan', 'rbi', 'gst', 'tax', 'itr', 'યુપીઆઈ', 'આધાર', 'બેંક'],
    content:
      'UPI (Unified Payments Interface) is built by NPCI for instant 24x7 bank-to-bank transfers via mobile apps (BHIM, Google Pay, PhonePe, Paytm). Standard UPI daily transaction limit is ₹1,00,000 (higher limits up to ₹5,00,000 apply for tax payments, hospitals, education, and IPOs). UPI Lite allows quick PIN-less small offline/low-value payments. DigiLocker stores legally valid digital Driving Licence, RC, Aadhaar, and mark sheets issued directly by government bodies. Official income tax filing portal: incometax.gov.in; GST portal: gst.gov.in.',
  },
  {
    id: 'isro-space-science',
    category: 'Science & Space',
    title: 'ISRO Major Milestones & Indian Space Program',
    keywords: ['isro', 'chandrayaan', 'aditya', 'gaganyaan', 'mangalyaan', 'space', 'rocket', 'pslv', 'lvm3', 'ઇસરો', 'ચંદ્રયાન', 'અવકાશ'],
    content:
      'ISRO (Indian Space Research Organisation, HQ: Bengaluru) achieved historic milestones including Chandrayaan-3 (first soft landing near the Moon’s south pole in August 2023 with Vikram lander and Pragyan rover), Aditya-L1 (India’s first solar observatory placed at Sun-Earth L1 point), Mangalyaan / Mars Orbiter Mission (first Asian nation to reach Mars orbit on first attempt), SpaDeX (autonomous orbital docking), and the upcoming Gaganyaan human spaceflight program. Primary launch vehicles: PSLV, GSLV, LVM3, and SSLV from Satish Dhawan Space Centre, Sriharikota.',
  },
  {
    id: 'hologram-optics-veer',
    category: 'Technology & Veer AI',
    title: 'Pepper’s Ghost Mobile Hologram & Veer AI Architecture',
    keywords: ['hologram', 'pyramid', 'pepper', 'veer', 'વીર', 'હોલોગ્રામ', 'પિરામિડ', '3d'],
    content:
      'Veer AI projects a 3D interactive hologram directly on mobile and desktop screens. In Pyramid 4x mode, the screen renders four synchronized 90-degree mirrored viewpoints around a dark center. Placing a clear 45-degree frustum pyramid (made from transparent acrylic or OHP plastic sheet) on the center reflects each view inward using the Pepper’s Ghost optical illusion, making Veer appear floating in mid-air inside the pyramid. Dimming room lighting and maximizing screen brightness produces the sharpest floating hologram.',
  },
  {
    id: 'gujarat-govt-schemes',
    category: 'Gujarat & India',
    title: 'Key Citizen & Welfare Schemes in India & Gujarat',
    keywords: ['scheme', 'yojana', 'યોજના', 'ayushman', 'pmjay', 'pm kisan', 'mudra', 'startup', 'scholarships', 'subsidy', 'solar', 'surya'],
    content:
      'Major public welfare schemes include: PM-JAY / Maa Amrutam (Ayushman Bharat health insurance coverage up to ₹10 lakh per family in Gujarat), PM Surya Ghar Muft Bijli Yojana (rooftop solar subsidy for residential homes), PM-KISAN (direct income support for eligible farmers), PM Mudra Yojana (collateral-free small business loans: Shishu, Kishore, Tarun), Startup India & iCreate Gujarat (incubation & seed funding), and Digital Gujarat Scholarships for students. Always verify latest eligibility on official .gov.in portals.',
  },
  {
    id: 'health-first-aid',
    category: 'Health & Wellness',
    title: 'Everyday Health, Hydration & Emergency First-Aid Basics',
    keywords: ['health', 'first aid', 'fever', 'burn', 'heatstroke', 'cpr', 'hydration', 'સ્વાસ્થ્ય', 'તાવ', 'પ્રાથમિક સારવાર'],
    content:
      'For minor burns: run cool (not ice-cold) tap water over the area for 10–20 minutes and avoid applying toothpaste, butter, or oil. For heat exhaustion/heatstroke in Gujarat summers: move to shade, loosen clothing, cool skin with wet cloths, sip ORS/electrolytes if conscious, and call 108 immediately if confused or fainting. For chest pain, sudden numbness, severe breathing trouble, or uncontrolled bleeding, call 108/112 immediately. AI health guidance is informational and never replaces a qualified doctor.',
  },
  {
    id: 'ai-coding-tech',
    category: 'Science & Technology',
    title: 'Modern AI, Machine Learning & Software Engineering Fundamentals',
    keywords: ['ai', 'llm', 'machine learning', 'python', 'javascript', 'react', 'coding', 'programming', 'quantum', 'cloud'],
    content:
      'Modern generative AI uses Transformer neural networks trained on vast text, audio, image, and code datasets to understand context and generate multimodal outputs. Retrieval-Augmented Generation (RAG) and Live Tool Calling connect AI models to real-time databases, live APIs, and web search so answers stay accurate and up to date. Popular modern tech stacks include TypeScript, React, Node.js, Python (PyTorch/FastAPI), PostgreSQL/Firestore, and Three.js/WebGL for interactive 3D graphics.',
  },
];

function decodeXmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSafePublicUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function getCurrentDateTime(timezone = 'Asia/Kolkata'): ToolExecutionResult {
  const now = new Date();
  let safeTz = timezone || 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-IN', { timeZone: safeTz }).format(now);
  } catch {
    safeTz = 'Asia/Kolkata';
  }

  const fmt = (tz: string) => {
    const dateStr = new Intl.DateTimeFormat('en-IN', {
      timeZone: tz,
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }).format(now);
    const timeStr = new Intl.DateTimeFormat('en-IN', {
      timeZone: tz,
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(now);
    return { timezone: tz, date: dateStr, time: timeStr };
  };

  const ist = fmt('Asia/Kolkata');
  const requested = safeTz === 'Asia/Kolkata' ? ist : fmt(safeTz);

  return {
    label: 'Live Clock',
    sources: [],
    data: {
      ist,
      requested,
      isoUtc: now.toISOString(),
    },
  };
}

async function fetchOpenMeteoForecast(
  latitude: number,
  longitude: number,
  locationLabel: string,
): Promise<ToolExecutionResult> {
  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
    `&timezone=auto&forecast_days=3`;

  const wRes = await fetch(forecastUrl, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(6000),
  });
  if (!wRes.ok) {
    throw new Error(`Weather forecast lookup failed (${wRes.status})`);
  }
  const wJson = (await wRes.json()) as {
    current?: {
      temperature_2m: number;
      apparent_temperature: number;
      relative_humidity_2m: number;
      weather_code: number;
      wind_speed_10m: number;
      time: string;
    };
    daily?: {
      time: string[];
      weather_code: number[];
      temperature_2m_max: number[];
      temperature_2m_min: number[];
      precipitation_probability_max: number[];
    };
  };

  const cur = wJson.current;
  const condition = WMO_WEATHER_MAP[cur?.weather_code ?? 0] ?? 'Clear';
  const forecast = (wJson.daily?.time ?? []).map((date, idx) => ({
    date,
    condition: WMO_WEATHER_MAP[wJson.daily?.weather_code?.[idx] ?? 0] ?? 'Clear',
    maxC: wJson.daily?.temperature_2m_max?.[idx],
    minC: wJson.daily?.temperature_2m_min?.[idx],
    rainChancePercent: wJson.daily?.precipitation_probability_max?.[idx] ?? 0,
  }));

  return {
    label: `Live Weather · ${locationLabel.split(',')[0]}`,
    sources: [
      {
        title: `Open-Meteo Live Weather — ${locationLabel}`,
        url: 'https://open-meteo.com/',
        source: 'Open-Meteo',
      },
    ],
    data: {
      location: locationLabel,
      observedAt: cur?.time,
      temperatureC: cur?.temperature_2m,
      feelsLikeC: cur?.apparent_temperature,
      humidityPercent: cur?.relative_humidity_2m,
      windKmh: cur?.wind_speed_10m,
      condition,
      forecast3Days: forecast,
    },
  };
}

async function fetchBestWeatherForCoords(
  latitude: number,
  longitude: number,
  locationLabel: string,
  language = 'en',
): Promise<ToolExecutionResult> {
  try {
    const gWeather = await getGoogleWeather(latitude, longitude, language);
    if (gWeather && gWeather.temperatureC !== null) {
      return {
        label: `Google Weather · ${locationLabel.split(',')[0]}`,
        sources: [
          {
            title: `Google Weather — ${locationLabel}`,
            url: `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`,
            source: 'Google Weather API',
          },
        ],
        data: {
          provider: gWeather.provider,
          location: locationLabel,
          temperatureC: gWeather.temperatureC,
          feelsLikeC: gWeather.feelsLikeC,
          humidityPercent: gWeather.humidityPercent,
          windKmh: gWeather.windKmh,
          uvIndex: gWeather.uvIndex,
          visibilityKm: gWeather.visibilityKm,
          pressureMb: gWeather.pressureMb,
          rainChancePercent: gWeather.rainChancePercent,
          condition: gWeather.condition,
          forecast3Days: gWeather.forecastDays,
        },
      };
    }
  } catch {
    // Gracefully fall back to Open-Meteo
  }
  return await fetchOpenMeteoForecast(latitude, longitude, locationLabel);
}

export async function getLiveWeather(
  city?: string,
  userLocation?: UserLocationContext | null,
  language = 'en',
): Promise<ToolExecutionResult> {
  const rawCity = (city ?? '').trim();
  if (
    (!rawCity || /^(here|current|my location|અહીં|મારું લોકેશન|यहाँ)$/i.test(rawCity)) &&
    userLocation &&
    Number.isFinite(userLocation.lat) &&
    Number.isFinite(userLocation.lng)
  ) {
    const label =
      [userLocation.area, userLocation.city, userLocation.state]
        .filter(Boolean)
        .join(', ') ||
      userLocation.formattedAddress ||
      `${userLocation.lat.toFixed(3)}, ${userLocation.lng.toFixed(3)}`;
    return await fetchBestWeatherForCoords(
      userLocation.lat,
      userLocation.lng,
      label,
      language,
    );
  }

  const cleanCity = (rawCity || userLocation?.city || 'Ahmedabad').trim().slice(0, 80);
  const geo = await geocodeAddress(cleanCity, language);
  if (!geo) {
    return {
      label: `Weather · ${cleanCity}`,
      sources: [],
      data: { error: `Could not find city "${cleanCity}". Try a nearby major city name.` },
    };
  }

  return await fetchBestWeatherForCoords(
    geo.lat,
    geo.lng,
    geo.formattedAddress || cleanCity,
    language,
  );
}

let cachedForex: { fetchedAt: number; rates: Record<string, number> } | null = null;

async function getUsdForexRates(): Promise<Record<string, number>> {
  if (cachedForex && Date.now() - cachedForex.fetchedAt < 10 * 60 * 1000) {
    return cachedForex.rates;
  }
  const res = await fetch('https://open.er-api.com/v6/latest/USD', {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    return { INR: 84.5, EUR: 0.92, GBP: 0.79, AED: 3.67 };
  }
  const json = (await res.json()) as { rates?: Record<string, number> };
  const rates = json.rates ?? { INR: 84.5 };
  cachedForex = { fetchedAt: Date.now(), rates };
  return rates;
}

async function fetchYahooQuote(symbol: string): Promise<{
  symbol: string;
  name: string;
  price: number;
  previousClose: number;
  changePercent: number;
  currency: string;
  exchange: string;
} | null> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=2d`;
  const res = await fetch(url, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(5500),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: {
          symbol?: string;
          shortName?: string;
          longName?: string;
          regularMarketPrice?: number;
          chartPreviousClose?: number;
          previousClose?: number;
          currency?: string;
          exchangeName?: string;
        };
      }>;
    };
  };
  const meta = json.chart?.result?.[0]?.meta;
  if (!meta || typeof meta.regularMarketPrice !== 'number') return null;
  const prev = meta.previousClose ?? meta.chartPreviousClose ?? meta.regularMarketPrice;
  const changePct = prev ? ((meta.regularMarketPrice - prev) / prev) * 100 : 0;
  return {
    symbol: meta.symbol ?? symbol,
    name: meta.shortName ?? meta.longName ?? symbol,
    price: Number(meta.regularMarketPrice.toFixed(2)),
    previousClose: Number(prev.toFixed(2)),
    changePercent: Number(changePct.toFixed(2)),
    currency: meta.currency ?? 'USD',
    exchange: meta.exchangeName ?? '',
  };
}

export async function getLiveMarketData(query: string): Promise<ToolExecutionResult> {
  const q = (query || 'nifty sensex gold usd').toLowerCase();
  const sources: LiveSource[] = [];
  const results: Record<string, unknown> = {};

  const forexRates = await getUsdForexRates();
  const usdToInr = forexRates.INR ?? 84.5;

  const wantsCrypto = /bitcoin|btc|ethereum|eth|solana|sol|crypto|doge|xrp/.test(q);
  const wantsForex = /usd|dollar|eur|euro|gbp|pound|aed|dirham|forex|exchange|currency|rupee|રૂપિયો|ડોલર/.test(q);
  const wantsGoldSilver = /gold|silver|sonu|sona|chandi|સોનું|સોના|ચાંદી|બુલિયન/.test(q);
  const wantsIndices = /nifty|sensex|market|share|stock market|બજાર|નિફ્ટી|સેન્સેક્સ/.test(q);

  const tasks: Promise<void>[] = [];

  if (wantsForex) {
    const eurInr = forexRates.EUR ? Number((usdToInr / forexRates.EUR).toFixed(2)) : null;
    const gbpInr = forexRates.GBP ? Number((usdToInr / forexRates.GBP).toFixed(2)) : null;
    const aedInr = forexRates.AED ? Number((usdToInr / forexRates.AED).toFixed(2)) : null;
    results.forexInr = {
      USD_to_INR: Number(usdToInr.toFixed(2)),
      EUR_to_INR: eurInr,
      GBP_to_INR: gbpInr,
      AED_to_INR: aedInr,
    };
    sources.push({
      title: 'Live Currency Exchange Rates (USD/INR)',
      url: 'https://www.exchangerate-api.com',
      source: 'ExchangeRate-API',
    });
  }

  if (wantsCrypto) {
    tasks.push(
      (async () => {
        const res = await fetch(
          'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana,ripple,dogecoin&vs_currencies=inr,usd&include_24hr_change=true',
          { headers: FETCH_HEADERS, signal: AbortSignal.timeout(5500) },
        );
        if (res.ok) {
          results.crypto = await res.json();
          sources.push({
            title: 'Live Crypto Prices in INR & USD',
            url: 'https://www.coingecko.com',
            source: 'CoinGecko',
          });
        }
      })(),
    );
  }

  if (wantsGoldSilver) {
    tasks.push(
      (async () => {
        const [gold, silver] = await Promise.all([
          fetchYahooQuote('GC=F'),
          fetchYahooQuote('SI=F'),
        ]);
        const metals: Record<string, unknown> = {};
        if (gold) {
          // 1 troy ounce = 31.1034768 grams
          const inrPer10gSpot = Math.round((gold.price / 31.1034768) * 10 * usdToInr);
          metals.gold = {
            internationalSpotUsdPerOz: gold.price,
            approxSpotInrPer10g_24K: inrPer10gSpot,
            approxRetailIndiaInrPer10g_inclDutyGst: Math.round(inrPer10gSpot * 1.09),
            dayChangePercent: gold.changePercent,
            note: 'Converted live from international COMEX spot & USD/INR; local city retail bullion rates vary slightly by duty, GST, and making charges.',
          };
        }
        if (silver) {
          const inrPerKgSpot = Math.round((silver.price / 31.1034768) * 1000 * usdToInr);
          metals.silver = {
            internationalSpotUsdPerOz: silver.price,
            approxSpotInrPerKg: inrPerKgSpot,
            dayChangePercent: silver.changePercent,
          };
        }
        results.preciousMetals = metals;
        sources.push({
          title: 'Live Gold & Silver Spot Futures (COMEX)',
          url: 'https://finance.yahoo.com/quote/GC=F',
          source: 'Yahoo Finance',
        });
      })(),
    );
  }

  if (wantsIndices || (!wantsCrypto && !wantsForex && !wantsGoldSilver)) {
    tasks.push(
      (async () => {
        if (wantsIndices) {
          const [nifty, sensex, bankNifty] = await Promise.all([
            fetchYahooQuote('^NSEI'),
            fetchYahooQuote('^BSESN'),
            fetchYahooQuote('^NSEBANK'),
          ]);
          results.indianIndices = { nifty50: nifty, sensex, bankNifty };
          sources.push({
            title: 'Live NIFTY 50 & SENSEX Market Data',
            url: 'https://finance.yahoo.com/quote/%5ENSEI',
            source: 'Yahoo Finance',
          });
        }

        // Check for specific stock name/ticker
        const stripped = query
          .replace(/\b(live|price|share|stock|rate|today|current|of|in|india|bhav|નો|ભાવ|શેર)\b/gi, '')
          .trim();
        if (stripped.length >= 2 && !/^(nifty|sensex|market|gold|silver|usd|bitcoin|crypto)$/i.test(stripped)) {
          const searchUrl = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(stripped)}&quotesCount=3&newsCount=0`;
          const sRes = await fetch(searchUrl, {
            headers: FETCH_HEADERS,
            signal: AbortSignal.timeout(5000),
          });
          if (sRes.ok) {
            const sJson = (await sRes.json()) as {
              quotes?: Array<{ symbol?: string; exchange?: string; shortname?: string }>;
            };
            const quotes = sJson.quotes ?? [];
            const preferred =
              quotes.find((item) => item.symbol?.endsWith('.NS') || item.symbol?.endsWith('.BO')) ??
              quotes[0];
            if (preferred?.symbol) {
              const liveQuote = await fetchYahooQuote(preferred.symbol);
              if (liveQuote) {
                results.stockQuote = liveQuote;
                sources.push({
                  title: `${liveQuote.name} (${liveQuote.symbol}) Live Quote`,
                  url: `https://finance.yahoo.com/quote/${encodeURIComponent(liveQuote.symbol)}`,
                  source: 'Yahoo Finance',
                });
              }
            }
          }
        }
      })(),
    );
  }

  await Promise.all(tasks);

  return {
    label: 'Live Market Feed',
    sources,
    data: {
      fetchedAtIst: getCurrentDateTime('Asia/Kolkata').data.ist,
      ...results,
    },
  };
}

interface NewsItem {
  title: string;
  link: string;
  pubDate: string;
  source: string;
}

async function fetchGoogleNewsRss(query: string, language: string, limit = 6): Promise<NewsItem[]> {
  const isGu = language === 'gu' && /[\u0A80-\u0AFF]/.test(query);
  const isHi = language === 'hi' && /[\u0900-\u097F]/.test(query);
  const localeParams = isGu
    ? 'hl=gu&gl=IN&ceid=IN:gu'
    : isHi
      ? 'hl=hi&gl=IN&ceid=IN:hi'
      : 'hl=en-IN&gl=IN&ceid=IN:en';

  const cleanQ = query.trim();
  const url = cleanQ
    ? `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQ)}&${localeParams}`
    : `https://news.google.com/rss?${localeParams}`;

  const res = await fetch(url, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) return [];
  const xml = await res.text();

  const items: NewsItem[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml)) !== null && items.length < limit) {
    const block = match[1];
    const titleRaw = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '';
    const linkRaw = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? '';
    const pubDateRaw = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ?? '';
    const sourceRaw = block.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1] ?? 'Google News';

    const title = decodeXmlEntities(titleRaw);
    const link = decodeXmlEntities(linkRaw);
    if (title && link) {
      items.push({
        title,
        link,
        pubDate: decodeXmlEntities(pubDateRaw),
        source: decodeXmlEntities(sourceRaw),
      });
    }
  }
  return items;
}

async function fetchWikipediaSummary(
  query: string,
  langCode: 'en' | 'gu' | 'hi' = 'en',
): Promise<{ title: string; extract: string; url: string } | null> {
  const searchUrl = `https://${langCode}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=1&utf8=1`;
  const sRes = await fetch(searchUrl, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(5000),
  });
  if (!sRes.ok) return null;
  const sJson = (await sRes.json()) as {
    query?: { search?: Array<{ title: string; snippet?: string }> };
  };
  const top = sJson.query?.search?.[0];
  if (!top?.title) return null;

  const extractUrl = `https://${langCode}.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=true&explaintext=true&redirects=1&titles=${encodeURIComponent(top.title)}&format=json&utf8=1`;
  const eRes = await fetch(extractUrl, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(5000),
  });
  if (!eRes.ok) {
    return {
      title: top.title,
      extract: decodeXmlEntities(top.snippet ?? ''),
      url: `https://${langCode}.wikipedia.org/wiki/${encodeURIComponent(top.title.replace(/ /g, '_'))}`,
    };
  }
  const eJson = (await eRes.json()) as {
    query?: { pages?: Record<string, { title?: string; extract?: string }> };
  };
  const pages = Object.values(eJson.query?.pages ?? {});
  const page = pages[0];
  const extract = (page?.extract ?? decodeXmlEntities(top.snippet ?? '')).trim().slice(0, 1400);
  const title = page?.title ?? top.title;
  return {
    title,
    extract,
    url: `https://${langCode}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
  };
}

export async function searchLiveWeb(
  query: string,
  language = 'gu',
): Promise<ToolExecutionResult> {
  const cleanQuery = (query || 'India Gujarat latest news').trim().slice(0, 200);

  const [newsPrimary, ddgRes, wikiEn] = await Promise.all([
    fetchGoogleNewsRss(cleanQuery, language, 6).catch(() => []),
    fetch(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1&skip_disambig=1`,
      { headers: FETCH_HEADERS, signal: AbortSignal.timeout(5000) },
    )
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    fetchWikipediaSummary(cleanQuery, 'en').catch(() => null),
  ]);

  let newsItems = newsPrimary;
  if (newsItems.length === 0 && language !== 'en') {
    newsItems = await fetchGoogleNewsRss(cleanQuery, 'en', 5).catch(() => []);
  }

  const ddg = ddgRes as {
    Heading?: string;
    AbstractText?: string;
    AbstractURL?: string;
    Answer?: string;
    RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
  } | null;

  const sources: LiveSource[] = [];
  for (const item of newsItems.slice(0, 4)) {
    sources.push({
      title: item.title,
      url: item.link,
      source: item.source,
      publishedAt: item.pubDate,
    });
  }
  if (ddg?.AbstractURL && ddg.Heading) {
    sources.push({
      title: ddg.Heading,
      url: ddg.AbstractURL,
      source: 'DuckDuckGo',
    });
  }
  if (wikiEn) {
    sources.push({
      title: `${wikiEn.title} — Wikipedia`,
      url: wikiEn.url,
      source: 'Wikipedia',
    });
  }

  return {
    label: `Live Web · ${cleanQuery.slice(0, 32)}`,
    sources: sources.slice(0, 6),
    data: {
      query: cleanQuery,
      fetchedAtIst: getCurrentDateTime('Asia/Kolkata').data.ist,
      liveNewsHeadlines: newsItems.map((n) => ({
        title: n.title,
        source: n.source,
        publishedAt: n.pubDate,
      })),
      instantAnswer: ddg?.Answer || ddg?.AbstractText || null,
      relatedWebSnippets: (ddg?.RelatedTopics ?? [])
        .filter((t) => typeof t.Text === 'string' && t.Text.length > 0)
        .slice(0, 4)
        .map((t) => t.Text),
      encyclopediaSummary: wikiEn
        ? { title: wikiEn.title, summary: wikiEn.extract }
        : null,
    },
  };
}

export async function queryKnowledgeBase(
  topic: string,
  language = 'gu',
  customEntries: CustomKnowledgeEntry[] = [],
): Promise<ToolExecutionResult> {
  const q = (topic || '').trim().toLowerCase();
  const tokens = q.split(/[\s,?.!]+/).filter((t) => t.length >= 2);
  const sources: LiveSource[] = [];

  // 1. Score user's custom knowledge entries first
  const matchedCustom = customEntries
    .map((entry) => {
      const hay = `${entry.title} ${entry.category ?? ''} ${entry.content}`.toLowerCase();
      let score = 0;
      if (q && hay.includes(q)) score += 10;
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 2;
      }
      return { entry, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((item) => ({
      title: item.entry.title,
      category: item.entry.category ?? 'Custom Note',
      content: item.entry.content,
    }));

  // 2. Score built-in curated knowledge base
  const matchedBuiltIn = BUILTIN_KNOWLEDGE_BASE.map((doc) => {
    const hay = `${doc.title} ${doc.category} ${doc.keywords.join(' ')} ${doc.content}`.toLowerCase();
    let score = 0;
    for (const kw of doc.keywords) {
      if (q.includes(kw.toLowerCase())) score += 5;
    }
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 2;
    }
    return { doc, score };
  })
    .filter((item) => item.score >= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((item) => ({
      title: item.doc.title,
      category: item.doc.category,
      content: item.doc.content,
    }));

  // 3. Deep multilingual Wikipedia encyclopedia lookup
  const wikiLookups: Promise<{ title: string; extract: string; url: string } | null>[] = [
    fetchWikipediaSummary(topic, 'en').catch(() => null),
  ];
  if (language === 'gu' || /[\u0A80-\u0AFF]/.test(topic)) {
    wikiLookups.push(fetchWikipediaSummary(topic, 'gu').catch(() => null));
  } else if (language === 'hi' || /[\u0900-\u097F]/.test(topic)) {
    wikiLookups.push(fetchWikipediaSummary(topic, 'hi').catch(() => null));
  }

  const wikiResults = (await Promise.all(wikiLookups)).filter(
    (w): w is { title: string; extract: string; url: string } => Boolean(w && w.extract),
  );

  for (const w of wikiResults) {
    sources.push({
      title: `${w.title} — Wikipedia`,
      url: w.url,
      source: 'Wikipedia',
    });
  }

  return {
    label: `Knowledge Base · ${topic.slice(0, 28)}`,
    sources,
    data: {
      topic,
      userCustomKnowledge: matchedCustom,
      curatedKnowledge: matchedBuiltIn,
      encyclopediaArticles: wikiResults.map((w) => ({
        title: w.title,
        extract: w.extract,
      })),
    },
  };
}

export async function readWebPage(rawUrl: string): Promise<ToolExecutionResult> {
  const safeUrl = isSafePublicUrl(rawUrl);
  if (!safeUrl) {
    return {
      label: 'Web Reader',
      sources: [],
      data: { error: 'Only public http/https website URLs are allowed.' },
    };
  }

  const res = await fetch(safeUrl.toString(), {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) {
    return {
      label: `Web Reader · ${safeUrl.hostname}`,
      sources: [],
      data: { error: `Website returned HTTP ${res.status}` },
    };
  }

  const html = (await res.text()).slice(0, 120000);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeXmlEntities(titleMatch[1]) : safeUrl.hostname;
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 3200);

  return {
    label: `Web Reader · ${safeUrl.hostname}`,
    sources: [{ title, url: safeUrl.toString(), source: safeUrl.hostname }],
    data: {
      url: safeUrl.toString(),
      title,
      excerpt: cleaned,
    },
  };
}

export const VEER_LIVE_TOOLS: FunctionDeclaration[] = [
  {
    name: 'getCurrentDateTime',
    description:
      'Get the exact current live date, day of week, and clock time in India (IST) or any requested IANA timezone. Always call this when asked about today’s date, day, or current time.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        timezone: {
          type: Type.STRING,
          description: 'Optional IANA timezone like Asia/Kolkata, America/New_York, Europe/London. Defaults to Asia/Kolkata.',
        },
      },
    },
  },
  {
    name: 'getLiveWeather',
    description:
      'Get real-time live temperature, feels-like, humidity, wind speed, weather condition, and 3-day forecast for any city in Gujarat, India, or worldwide.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        city: {
          type: Type.STRING,
          description: 'City name in English, e.g. Ahmedabad, Surat, Rajkot, Vadodara, Mumbai, Delhi, London.',
        },
      },
      required: ['city'],
    },
  },
  {
    name: 'getLiveMarketData',
    description:
      'Get real-time financial market feeds: NIFTY 50, SENSEX, Bank NIFTY, live Indian/US stock prices, live Gold (INR per 10g) and Silver (INR per kg), USD/EUR/GBP/AED to INR forex exchange rates, and Bitcoin/Ethereum/Solana crypto prices.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description:
            'What market data to fetch, e.g. "nifty sensex", "gold price", "usd to inr", "bitcoin", "Reliance share price", "TCS stock".',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'searchLiveWeb',
    description:
      'Search real-time live web information, breaking news, Gujarat/India/World headlines, live cricket/sports scores and match updates, recent events, government updates, and current facts.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Search query (use clear English or Gujarati/Hindi keywords, e.g. "India cricket match score today", "Gujarat latest news", "ISRO latest launch").',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'queryKnowledgeBase',
    description:
      'Search Veer’s detailed knowledge database including the user’s personal saved knowledge notes, curated Gujarat/India citizen & science guides, and full multilingual Wikipedia encyclopedia articles for deep, detailed answers.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topic: {
          type: Type.STRING,
          description: 'Topic, concept, person, place, scheme, or user custom knowledge keyword to look up in detail.',
        },
      },
      required: ['topic'],
    },
  },
  {
    name: 'getUserCurrentLocation',
    description:
      'Get the user’s live GPS coordinates, current street/area, city, and state if they have granted location permission.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'searchNearbyPlaces',
    description:
      'Find real-time nearby places (restaurants, hospitals, pharmacies, petrol pumps, ATMs, cafes, hotels, temples, malls, etc.) around the user’s live GPS location using Google Maps Places API.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'What place to search nearby, e.g. "hospital", "Gujarati restaurant", "petrol pump", "ATM", "cafe".',
        },
        openNow: {
          type: Type.BOOLEAN,
          description: 'Set true if the user specifically asks for places open right now.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'getDirections',
    description:
      'Calculate live travel distance, traffic-aware travel time, and turn-by-turn directions from the user’s current GPS location to a destination using Google Maps Routes API.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        destination: {
          type: Type.STRING,
          description: 'Destination address, landmark, or place name, e.g. "Ahmedabad Airport", "Sabarmati Riverfront", "Surat Railway Station".',
        },
        travelMode: {
          type: Type.STRING,
          description: 'Travel mode: DRIVE, TWO_WHEELER, WALK, or TRANSIT. Defaults to DRIVE.',
        },
      },
      required: ['destination'],
    },
  },
  {
    name: 'readWebPage',
    description: 'Fetch and read live text content from a specific public https:// website URL provided by the user.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: {
          type: Type.STRING,
          description: 'Full public URL starting with https:// or http://',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'googleSearchGrounded',
    description:
      'Run official Google Search Grounding (and optional URL Context analysis) across ALL fields: science, medicine, health, coding, engineering, finance, Indian law/schemes, agriculture, sports, exams (UPSC/GPSC/NEET/JEE), history, and breaking news. Returns verified answers with real Google Search web citations.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Search question or topic across any field.',
        },
        url: {
          type: Type.STRING,
          description: 'Optional public https:// URL to analyze with Google URL Context alongside Search.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'getAirQualityAndPollen',
    description:
      'Get real-time Air Quality Index (AQI), PM2.5/PM10/O3/NO2 pollutants, health recommendations, and Grass/Tree/Weed pollen & allergy forecast for any city or the user’s live GPS location using Google Air Quality & Pollen APIs.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        location: {
          type: Type.STRING,
          description: 'City or address (e.g. "Ahmedabad", "Delhi", "Surat"), or leave empty to use the user’s live GPS location.',
        },
      },
    },
  },
  {
    name: 'getSolarPotential',
    description:
      'Analyze rooftop solar panel capacity, annual sunshine hours, estimated kWh generation, roof area, and CO2 carbon offset for a building address or the user’s live GPS location using Google Solar API.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        address: {
          type: Type.STRING,
          description: 'Building address, landmark, or city (or leave empty to use the user’s live GPS location).',
        },
      },
    },
  },
  {
    name: 'getElevationAndTimeZone',
    description:
      'Get exact altitude/elevation above sea level (meters & feet) AND official Google Time Zone (IANA ID, UTC/DST offset, live local date & clock time) for any city, mountain, landmark, or the user’s GPS location.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        location: {
          type: Type.STRING,
          description: 'City, mountain, landmark, or country (e.g. "Mount Abu", "Girnar", "Tokyo", "London", "Ahmedabad"). Leave empty for user’s live GPS.',
        },
      },
    },
  },
  {
    name: 'searchGoogleBooks',
    description:
      'Search Google Books API for real books, textbooks, authors, study guides, medical/legal/engineering references, literature, and preview links across any academic or general field.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Book title, author, subject, or exam topic (e.g. "Gujarati literature", "NCERT Physics", "Clean Code", "Indian Constitution").',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'renderVisualExplanation',
    description:
      'Generate and display a rich interactive visual infographic or multimedia graphic on the user’s screen — prioritizing detailed Infographics (hero metric spotlight, KPI cards, visual ratio bars, timeline stages, and key takeaways), plus interactive data charts, engineering diagrams, side-by-side comparisons, and animated SVG vector artwork. Proactively call this whenever explaining a topic, scheme, process, guide, finance/tech concept, or whenever the user asks for a visual, infographic, chart, diagram, or drawing.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topic: {
          type: Type.STRING,
          description:
            'Clear description of the infographic or visual to render, e.g. "PM Surya Ghar Solar Subsidy Infographic", "ISRO Chandrayaan-3 Mission Infographic", "SIP vs FD visual comparison", "UPI payment flow diagram".',
        },
        visualType: {
          type: Type.STRING,
          description:
            'Preferred visual renderer: "infographic" (default for rich informative visual breakdowns), "auto", "chart", "diagram", "comparison", or "illustration".',
        },
        contextNote: {
          type: Type.STRING,
          description:
            'Optional exact numbers, live facts, or key points to embed accurately inside the rendered infographic.',
        },
      },
      required: ['topic'],
    },
  },
  {
    name: 'selfDevelopUpgrade',
    description:
      'Safely self-develop Veer AI when the user has enabled Self-Development Permission: save a newly learned permanent Knowledge Note ("knowledge"), add a Behavior/Style Self-Tuning Rule ("behavior_rule"), or build a reusable 1-tap Custom Skill ("custom_skill"). Strictly sandboxed to memory, behavior rules, and skills — never modifies source code.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        upgradeType: {
          type: Type.STRING,
          description: 'One of: "knowledge", "behavior_rule", or "custom_skill".',
        },
        title: {
          type: Type.STRING,
          description: 'Short clear title of the learned note, behavior rule, or custom skill.',
        },
        content: {
          type: Type.STRING,
          description:
            'For "knowledge": concise verified facts. For "behavior_rule": clear permanent behavioral instruction. For "custom_skill": the ready-to-run prompt template.',
        },
        category: {
          type: Type.STRING,
          description: 'Optional domain category (e.g. Health, Business, Study, Coding, Personal).',
        },
        reason: {
          type: Type.STRING,
          description: 'Short explanation of why this upgrade improves Veer for the user.',
        },
      },
      required: ['upgradeType', 'title', 'content'],
    },
  },
  {
    name: 'generateDownloadableFile',
    description:
      'Generate ANY real downloadable file for the user immediately — including PDF (.pdf with full Gujarati, Hindi & English Unicode support), Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV (.csv), JSON (.json), HTML (.html), Markdown (.md), Plain Text (.txt), SVG (.svg), XML, YAML, SQL, any source code file (.py, .js, .ts, .tsx, .css, .java, .cpp, etc.), or multi-file ZIP archive (.zip). ALWAYS call this tool whenever the user asks to create, export, save, or download any information, report, notes, table, resume, invoice, budget, presentation, code, or data as a file.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: 'Clear document or file title (e.g. "Gujarat Districts Complete Guide", "Monthly Budget Sheet").',
        },
        format: {
          type: Type.STRING,
          description:
            'Target file format / extension: "pdf", "docx", "xlsx", "pptx", "csv", "json", "html", "md", "txt", "svg", "xml", "yaml", "sql", "zip", or any code extension like "py", "js", "ts", "tsx", "css", "java", "cpp", "sh".',
        },
        filename: {
          type: Type.STRING,
          description: 'Optional clean filename without spaces (e.g. "gujarat-districts-report.pdf").',
        },
        subtitle: {
          type: Type.STRING,
          description: 'Optional short subtitle or tagline shown in the document header or cover slide.',
        },
        content: {
          type: Type.STRING,
          description:
            'Complete, rich, well-structured body content for the file. For PDF/DOCX/HTML/MD/PPTX use clean Markdown with headings (##), bullet points, numbered lists, and Markdown tables (| Col1 | Col2 |). For JSON/CSV/HTML/SVG/Code pass the complete raw content.',
        },
        summary: {
          type: Type.STRING,
          description: 'One-sentence summary of what is inside the generated file.',
        },
        sheetsJson: {
          type: Type.STRING,
          description:
            'Optional JSON string for Excel (.xlsx) or CSV with structured sheets: [{"name":"Sheet1","headers":["Col A","Col B"],"rows":[["val1",123]]}].',
        },
        slidesJson: {
          type: Type.STRING,
          description:
            'Optional JSON string for PowerPoint (.pptx) slides: [{"title":"Slide Title","bullets":["Point 1","Point 2"],"notes":"Speaker note"}].',
        },
        filesJson: {
          type: Type.STRING,
          description:
            'Optional JSON string for ZIP (.zip) multi-file archives: [{"path":"index.html","content":"..."},{"path":"style.css","content":"..."}].',
        },
      },
      required: ['title', 'format'],
    },
  },
];

export async function executeVeerTool(
  name: string,
  args: Record<string, unknown> | undefined,
  language: string,
  customEntries: CustomKnowledgeEntry[],
  userLocation?: UserLocationContext | null,
  selfDevPermissions?: SelfDevPermissions,
): Promise<ToolExecutionResult> {
  try {
    if (name === 'getCurrentDateTime') {
      return getCurrentDateTime(
        typeof args?.timezone === 'string' ? args.timezone : 'Asia/Kolkata',
      );
    }
    if (name === 'getUserCurrentLocation') {
      if (!userLocation || !Number.isFinite(userLocation.lat) || !Number.isFinite(userLocation.lng)) {
        return {
          label: 'GPS Location',
          sources: [],
          data: {
            locationEnabled: false,
            message:
              'Location permission is not enabled yet. Politely ask the user to tap the Location pin button at the top of the screen to grant GPS access.',
          },
        };
      }
      let resolved = userLocation;
      if (!userLocation.formattedAddress) {
        try {
          const geo = await reverseGeocodeLocation(userLocation.lat, userLocation.lng, language);
          resolved = { ...userLocation, ...geo };
        } catch {
          // Keep raw coordinates
        }
      }
      return {
        label: `GPS · ${resolved.city || resolved.area || 'Live Location'}`,
        sources: [
          {
            title: resolved.formattedAddress || 'Current Location on Google Maps',
            url: `https://www.google.com/maps/search/?api=1&query=${resolved.lat},${resolved.lng}`,
            source: 'Google Maps',
          },
        ],
        data: {
          locationEnabled: true,
          ...resolved,
        },
      };
    }
    if (name === 'searchNearbyPlaces') {
      if (!userLocation || !Number.isFinite(userLocation.lat) || !Number.isFinite(userLocation.lng)) {
        return {
          label: 'Nearby Places',
          sources: [],
          data: {
            locationEnabled: false,
            message:
              'User GPS location is not enabled yet. Ask the user to tap the Location button at the top of the screen to enable GPS access, or provide a city name.',
          },
        };
      }
      const query = typeof args?.query === 'string' ? args.query.trim() : 'places nearby';
      const openNow = Boolean(args?.openNow);
      const places = await searchNearbyPlaces(
        query,
        userLocation.lat,
        userLocation.lng,
        language,
        openNow,
      );
      return {
        label: `Nearby · ${query.slice(0, 26)}`,
        sources: places
          .filter((p) => p.mapsUri)
          .slice(0, 5)
          .map((p) => ({
            title: p.name,
            url: p.mapsUri!,
            source: 'Google Maps',
          })),
        data: {
          nearLocation: userLocation.formattedAddress || userLocation.city || 'Current GPS',
          query,
          places: places.map((p) => ({
            name: p.name,
            address: p.address,
            rating: p.rating,
            ratingCount: p.ratingCount,
            openNow: p.openNow,
            type: p.typeLabel,
            mapsUri: p.mapsUri,
          })),
        },
      };
    }
    if (name === 'getDirections') {
      if (!userLocation || !Number.isFinite(userLocation.lat) || !Number.isFinite(userLocation.lng)) {
        return {
          label: 'Live Directions',
          sources: [],
          data: {
            locationEnabled: false,
            message:
              'User GPS location is not enabled yet. Ask the user to tap the Location button at the top of the screen so I can calculate live directions from their current location.',
          },
        };
      }
      const destination = typeof args?.destination === 'string' ? args.destination.trim() : '';
      if (!destination) {
        return {
          label: 'Live Directions',
          sources: [],
          data: { error: 'Destination is required.' },
        };
      }
      const rawMode = typeof args?.travelMode === 'string' ? args.travelMode.toUpperCase() : 'DRIVE';
      const travelMode = (
        ['DRIVE', 'WALK', 'TWO_WHEELER', 'TRANSIT'].includes(rawMode) ? rawMode : 'DRIVE'
      ) as 'DRIVE' | 'WALK' | 'TWO_WHEELER' | 'TRANSIT';
      const route = await computeLiveDirections(
        userLocation.lat,
        userLocation.lng,
        destination,
        travelMode,
      );
      return {
        label: `Route · ${destination.slice(0, 24)}`,
        sources: [
          {
            title: `Directions to ${destination}`,
            url: route.mapsUrl,
            source: 'Google Maps',
          },
        ],
        data: {
          origin: userLocation.formattedAddress || userLocation.city || 'Current Location',
          destination,
          ...route,
        },
      };
    }
    if (name === 'getLiveWeather') {
      const city = typeof args?.city === 'string' ? args.city.trim() : '';
      return await getLiveWeather(city, userLocation, language);
    }
    if (name === 'getLiveMarketData') {
      const query = typeof args?.query === 'string' && args.query.trim() ? args.query : 'nifty sensex gold usd';
      return await getLiveMarketData(query);
    }
    if (name === 'searchLiveWeb') {
      const query = typeof args?.query === 'string' && args.query.trim() ? args.query : 'India Gujarat news today';
      return await searchLiveWeb(query, language);
    }
    if (name === 'queryKnowledgeBase') {
      const topic = typeof args?.topic === 'string' ? args.topic : '';
      return await queryKnowledgeBase(topic, language, customEntries);
    }
    if (name === 'readWebPage') {
      const url = typeof args?.url === 'string' ? args.url : '';
      return await readWebPage(url);
    }
    if (name === 'googleSearchGrounded') {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      const url = typeof args?.url === 'string' ? args.url.trim() : undefined;
      if (!query) {
        return {
          label: 'Google Search',
          sources: [],
          data: { error: 'Search query is required.' },
        };
      }
      const grounded = await runGoogleSearchGrounded(query, language, url);
      return {
        label: `Google Search · ${query.slice(0, 26)}`,
        sources: grounded.sources,
        data: {
          provider: 'Google Search Grounding',
          query: grounded.query,
          answer: grounded.answer,
          searchQueries: grounded.searchQueries,
          sourceCount: grounded.sources.length,
        },
      };
    }
    if (name === 'getAirQualityAndPollen') {
      const rawLoc = typeof args?.location === 'string' ? args.location.trim() : '';
      let lat: number | undefined;
      let lng: number | undefined;
      let locLabel = rawLoc;

      if (
        (!rawLoc || /^(here|current|my location|અહીં|મારું લોકેશન|यहाँ)$/i.test(rawLoc)) &&
        userLocation &&
        Number.isFinite(userLocation.lat) &&
        Number.isFinite(userLocation.lng)
      ) {
        lat = userLocation.lat;
        lng = userLocation.lng;
        locLabel =
          userLocation.formattedAddress ||
          [userLocation.area, userLocation.city, userLocation.state].filter(Boolean).join(', ') ||
          `${lat.toFixed(3)}, ${lng.toFixed(3)}`;
      } else {
        const target = rawLoc || userLocation?.city || 'Ahmedabad, India';
        const geo = await geocodeAddress(target, language);
        if (!geo) {
          return {
            label: `AQI · ${target.slice(0, 24)}`,
            sources: [],
            data: { error: `Could not locate "${target}".` },
          };
        }
        lat = geo.lat;
        lng = geo.lng;
        locLabel = geo.formattedAddress;
      }

      const [airQuality, pollen] = await Promise.all([
        getGoogleAirQuality(lat, lng, language),
        getGooglePollen(lat, lng, language),
      ]);

      return {
        label: `AQI & Pollen · ${locLabel.split(',')[0].slice(0, 20)}`,
        sources: [
          {
            title: `Google Air Quality & Pollen — ${locLabel}`,
            url: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`,
            source: airQuality.provider,
          },
        ],
        data: {
          location: locLabel,
          coordinates: { lat, lng },
          airQuality,
          pollen,
        },
      };
    }
    if (name === 'getSolarPotential') {
      const rawAddr = typeof args?.address === 'string' ? args.address.trim() : '';
      let lat: number | undefined;
      let lng: number | undefined;
      let locLabel = rawAddr;

      if (
        (!rawAddr || /^(here|current|my location|અહીં|મારું લોકેશન|यहाँ)$/i.test(rawAddr)) &&
        userLocation &&
        Number.isFinite(userLocation.lat) &&
        Number.isFinite(userLocation.lng)
      ) {
        lat = userLocation.lat;
        lng = userLocation.lng;
        locLabel = userLocation.formattedAddress || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      } else {
        const target = rawAddr || userLocation?.city || 'Ahmedabad, Gujarat';
        const geo = await geocodeAddress(target, language);
        if (!geo) {
          return {
            label: 'Google Solar',
            sources: [],
            data: { error: `Could not locate "${target}".` },
          };
        }
        lat = geo.lat;
        lng = geo.lng;
        locLabel = geo.formattedAddress;
      }

      const solar = await getGoogleSolarInsights(lat, lng);
      return {
        label: `Google Solar · ${locLabel.split(',')[0].slice(0, 20)}`,
        sources: [
          {
            title: `Google Solar Insights — ${locLabel}`,
            url: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`,
            source: 'Google Solar API',
          },
        ],
        data: {
          location: locLabel,
          coordinates: { lat, lng },
          solar,
        },
      };
    }
    if (name === 'getElevationAndTimeZone') {
      const rawLoc = typeof args?.location === 'string' ? args.location.trim() : '';
      let lat: number | undefined;
      let lng: number | undefined;
      let locLabel = rawLoc;

      if (
        (!rawLoc || /^(here|current|my location|અહીં|મારું લોકેશન|यहाँ)$/i.test(rawLoc)) &&
        userLocation &&
        Number.isFinite(userLocation.lat) &&
        Number.isFinite(userLocation.lng)
      ) {
        lat = userLocation.lat;
        lng = userLocation.lng;
        locLabel = userLocation.formattedAddress || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      } else {
        const target = rawLoc || userLocation?.city || 'Ahmedabad, India';
        const geo = await geocodeAddress(target, language);
        if (!geo) {
          return {
            label: 'Elevation & TimeZone',
            sources: [],
            data: { error: `Could not locate "${target}".` },
          };
        }
        lat = geo.lat;
        lng = geo.lng;
        locLabel = geo.formattedAddress;
      }

      const [elevation, timeZone] = await Promise.all([
        getGoogleElevation(lat, lng),
        getGoogleTimeZone(lat, lng, language),
      ]);

      return {
        label: `Geo & Time · ${locLabel.split(',')[0].slice(0, 20)}`,
        sources: [
          {
            title: `Google Elevation & Time Zone — ${locLabel}`,
            url: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`,
            source: 'Google Maps Platform',
          },
        ],
        data: {
          location: locLabel,
          coordinates: { lat, lng },
          elevation,
          timeZone,
        },
      };
    }
    if (name === 'searchGoogleBooks') {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return {
          label: 'Google Books',
          sources: [],
          data: { error: 'Book search query is required.' },
        };
      }
      const res = await searchGoogleBooks(query, language);
      return {
        label: `Google Books · ${query.slice(0, 22)}`,
        sources: res.sources,
        data: {
          provider: 'Google Books API',
          query,
          books: res.books,
        },
      };
    }
    if (name === 'renderVisualExplanation') {
      const topic = typeof args?.topic === 'string' ? args.topic.trim() : '';
      if (!topic) {
        return {
          label: 'Visual Renderer',
          sources: [],
          data: { error: 'Visual topic is required.' },
        };
      }
      const rawKind = typeof args?.visualType === 'string' ? args.visualType.toLowerCase() : 'auto';
      const validKinds = new Set(['auto', 'chart', 'diagram', 'illustration', 'comparison', 'infographic']);
      const requestedKind = (validKinds.has(rawKind) ? rawKind : 'auto') as VisualKind | 'auto';
      const contextNote = typeof args?.contextNote === 'string' ? args.contextNote.slice(0, 600) : undefined;

      const artifact = await generateVisualArtifact({
        topic,
        requestedKind,
        language,
        contextNote,
      });

      return {
        label: `Visual · ${artifact.title.slice(0, 24)}`,
        sources: [],
        visual: artifact,
        data: {
          renderedOnScreen: true,
          visualKind: artifact.kind,
          title: artifact.title,
          summary: artifact.summary || artifact.subtitle || 'Visual rendered successfully on screen.',
        },
      };
    }
    if (name === 'selfDevelopUpgrade') {
      const result = validateAndBuildSelfDevUpgrade({
        upgradeType: typeof args?.upgradeType === 'string' ? args.upgradeType : '',
        title: typeof args?.title === 'string' ? args.title : '',
        content: typeof args?.content === 'string' ? args.content : '',
        category: typeof args?.category === 'string' ? args.category : undefined,
        reason: typeof args?.reason === 'string' ? args.reason : undefined,
        permissions: selfDevPermissions,
      });
      return {
        label: result.permitted
          ? `Self-Dev · ${result.upgrade?.title.slice(0, 22)}`
          : 'Self-Dev Permission Needed',
        sources: [],
        selfDevUpgrade: result.upgrade,
        data: {
          permitted: result.permitted,
          applied: Boolean(result.upgrade),
          message: result.message,
          upgrade: result.upgrade ?? null,
        },
      };
    }
    if (name === 'generateDownloadableFile') {
      const title =
        typeof args?.title === 'string' && args.title.trim()
          ? args.title.trim()
          : 'Veer AI Document';
      const format =
        typeof args?.format === 'string' && args.format.trim()
          ? args.format.trim()
          : 'pdf';
      const filename = typeof args?.filename === 'string' ? args.filename.trim() : undefined;
      const subtitle = typeof args?.subtitle === 'string' ? args.subtitle.trim() : undefined;
      const content = typeof args?.content === 'string' ? args.content : '';
      const summary = typeof args?.summary === 'string' ? args.summary.trim() : undefined;

      let sheets: SheetSpec[] | undefined;
      if (typeof args?.sheetsJson === 'string' && args.sheetsJson.trim()) {
        try {
          const parsed = JSON.parse(args.sheetsJson);
          if (Array.isArray(parsed)) sheets = parsed as SheetSpec[];
        } catch {
          // Fallback to content parsing
        }
      }

      let slides: SlideSpec[] | undefined;
      if (typeof args?.slidesJson === 'string' && args.slidesJson.trim()) {
        try {
          const parsed = JSON.parse(args.slidesJson);
          if (Array.isArray(parsed)) slides = parsed as SlideSpec[];
        } catch {
          // Fallback to content parsing
        }
      }

      let files: ZipEntrySpec[] | undefined;
      if (typeof args?.filesJson === 'string' && args.filesJson.trim()) {
        try {
          const parsed = JSON.parse(args.filesJson);
          if (Array.isArray(parsed)) files = parsed as ZipEntrySpec[];
        } catch {
          // Fallback to content parsing
        }
      }

      const generatedFile = await generateAndStoreFile({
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

      return {
        label: `File · ${generatedFile.filename}`,
        sources: [],
        generatedFile,
        data: {
          created: true,
          fileId: generatedFile.id,
          filename: generatedFile.filename,
          format: generatedFile.format,
          sizeBytes: generatedFile.sizeBytes,
          downloadUrl: generatedFile.downloadUrl,
          message: `File "${generatedFile.filename}" (${generatedFile.format.toUpperCase()}) has been generated and is ready for the user to download immediately on screen.`,
        },
      };
    }
    return {
      label: name,
      sources: [],
      data: { error: `Unknown tool: ${name}` },
    };
  } catch (err) {
    return {
      label: name,
      sources: [],
      data: {
        error: err instanceof Error ? err.message : 'Live feed temporarily unavailable',
      },
    };
  }
}

export interface LivePulseSnapshot {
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

const pulseCache = new Map<string, { at: number; data: LivePulseSnapshot }>();

export async function getLivePulseSnapshot(
  city = 'Ahmedabad',
  language = 'gu',
): Promise<LivePulseSnapshot> {
  const cacheKey = `${city.toLowerCase()}_${language}`;
  const cached = pulseCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 90 * 1000) {
    return cached.data;
  }

  const clock = getCurrentDateTime('Asia/Kolkata').data.ist as {
    date: string;
    time: string;
  };

  const [weatherRes, nifty, sensex, gold, forex, cryptoJson, newsItems] = await Promise.all([
    getLiveWeather(city).catch(() => null),
    fetchYahooQuote('^NSEI').catch(() => null),
    fetchYahooQuote('^BSESN').catch(() => null),
    fetchYahooQuote('GC=F').catch(() => null),
    getUsdForexRates().catch(() => ({ INR: 84.5 })),
    fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=inr&include_24hr_change=true',
      { headers: FETCH_HEADERS, signal: AbortSignal.timeout(5000) },
    )
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    fetchGoogleNewsRss(
      language === 'gu' ? 'ગુજરાત સમાચાર' : language === 'hi' ? 'भारत ताज़ा समाचार' : 'India Gujarat latest news',
      language,
      6,
    ).catch(() => []),
  ]);

  const usdInr = Number((forex.INR ?? 84.5).toFixed(2));
  const goldInr10g = gold
    ? {
        price: Math.round((gold.price / 31.1034768) * 10 * usdInr * 1.09),
        changePercent: gold.changePercent,
      }
    : null;

  const btc = (cryptoJson as { bitcoin?: { inr?: number; inr_24h_change?: number } } | null)?.bitcoin;
  const wData = weatherRes?.data as
    | {
        location?: string;
        temperatureC?: number;
        feelsLikeC?: number;
        humidityPercent?: number;
        windKmh?: number;
        condition?: string;
      }
    | undefined;

  const snapshot: LivePulseSnapshot = {
    updatedAt: new Date().toISOString(),
    istDate: clock.date,
    istTime: clock.time,
    weather:
      wData && typeof wData.temperatureC === 'number'
        ? {
            location: wData.location ?? city,
            temperatureC: wData.temperatureC,
            feelsLikeC: wData.feelsLikeC ?? null,
            humidityPercent: wData.humidityPercent ?? null,
            windKmh: wData.windKmh ?? null,
            condition: wData.condition ?? 'Clear',
          }
        : null,
    markets: {
      nifty50: nifty ? { price: nifty.price, changePercent: nifty.changePercent } : null,
      sensex: sensex ? { price: sensex.price, changePercent: sensex.changePercent } : null,
      goldInr10g,
      usdInr,
      bitcoinInr:
        btc && typeof btc.inr === 'number'
          ? {
              price: Math.round(btc.inr),
              changePercent: Number((btc.inr_24h_change ?? 0).toFixed(2)),
            }
          : null,
    },
    headlines: newsItems.map((n) => ({
      title: n.title,
      source: n.source,
      url: n.link,
      publishedAt: n.pubDate,
    })),
  };

  pulseCache.set(cacheKey, { at: Date.now(), data: snapshot });
  return snapshot;
}
