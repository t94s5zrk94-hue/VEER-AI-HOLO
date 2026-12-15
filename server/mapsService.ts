export interface UserLocationContext {
  lat: number;
  lng: number;
  accuracy?: number;
  formattedAddress?: string;
  city?: string;
  area?: string;
  state?: string;
  country?: string;
  updatedAt?: number;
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

export class MapsQuotaError extends Error {
  public readonly statusCode: number;
  constructor(message: string, statusCode = 429) {
    super(message);
    this.name = 'MapsQuotaError';
    this.statusCode = statusCode;
  }
}

const ATTRIBUTION_ID = 'gmp_mcp_codeassist_v1_aistudio';

function getMapsApiKey(): string {
  return (
    process.env.VITE_GOOGLE_MAPS_API_KEY ||
    process.env.GOOGLE_MAPS_API_KEY ||
    ''
  ).trim();
}

function checkQuotaStatus(status: number, bodyText: string): void {
  if (
    status === 429 ||
    bodyText.includes('RESOURCE_EXHAUSTED') ||
    bodyText.includes('OVER_QUERY_LIMIT')
  ) {
    throw new MapsQuotaError('Google Maps Platform quota reached.', 429);
  }
}

function formatDistance(meters: number): string {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(1)} km`;
  }
  return `${Math.round(meters)} m`;
}

function formatDuration(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs} hr ${rem} min` : `${hrs} hr`;
  }
  return `${mins} min`;
}

export async function reverseGeocodeLocation(
  lat: number,
  lng: number,
  language = 'en',
): Promise<{
  formattedAddress: string;
  city?: string;
  area?: string;
  state?: string;
  country?: string;
  placeId?: string;
}> {
  const apiKey = getMapsApiKey();
  if (!apiKey) {
    throw new Error('Google Maps API key is not configured.');
  }

  const langCode = language === 'gu' ? 'gu' : language === 'hi' ? 'hi' : 'en';

  // Primary: Modern Geocoding REST v4 endpoint
  const v4Url = new URL('https://geocode.googleapis.com/v4/geocode/location');
  v4Url.searchParams.set('location.latitude', String(lat));
  v4Url.searchParams.set('location.longitude', String(lng));
  v4Url.searchParams.set('languageCode', langCode);

  const v4Res = await fetch(v4Url.toString(), {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask':
        'results.placeId,results.formattedAddress,results.addressComponents',
      'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID,
    },
    signal: AbortSignal.timeout(7000),
  });

  const v4Text = await v4Res.text();
  checkQuotaStatus(v4Res.status, v4Text);

  if (v4Res.ok) {
    const data = JSON.parse(v4Text) as {
      results?: Array<{
        placeId?: string;
        formattedAddress?: string;
        addressComponents?: Array<{
          longText?: string;
          shortText?: string;
          types?: string[];
        }>;
      }>;
    };
    const first = data.results?.[0];
    if (first?.formattedAddress) {
      const comps = first.addressComponents ?? [];
      const findComp = (typeList: string[]) =>
        comps.find((c) => c.types?.some((t) => typeList.includes(t)))?.longText;
      return {
        formattedAddress: first.formattedAddress,
        area: findComp(['sublocality_level_1', 'sublocality', 'neighborhood']),
        city: findComp(['locality', 'administrative_area_level_2']),
        state: findComp(['administrative_area_level_1']),
        country: findComp(['country']),
        placeId: first.placeId,
      };
    }
  }

  // Fallback: Standard Geocoding REST JSON endpoint (required per skill doc for reverse geocoding)
  const restUrl = new URL('https://maps.googleapis.com/maps/api/geocode/json');
  restUrl.searchParams.set('latlng', `${lat},${lng}`);
  restUrl.searchParams.set('language', langCode);
  restUrl.searchParams.set('key', apiKey);

  const restRes = await fetch(restUrl.toString(), {
    headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
    signal: AbortSignal.timeout(7000),
  });
  const restText = await restRes.text();
  checkQuotaStatus(restRes.status, restText);

  const restData = JSON.parse(restText) as {
    status?: string;
    results?: Array<{
      place_id?: string;
      formatted_address?: string;
      address_components?: Array<{
        long_name?: string;
        types?: string[];
      }>;
    }>;
  };
  if (restData.status === 'OVER_QUERY_LIMIT') {
    throw new MapsQuotaError('Google Maps Platform quota reached.', 429);
  }
  const first = restData.results?.[0];
  if (!first?.formatted_address) {
    return {
      formattedAddress: `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
    };
  }
  const comps = first.address_components ?? [];
  const findComp = (typeList: string[]) =>
    comps.find((c) => c.types?.some((t) => typeList.includes(t)))?.long_name;
  return {
    formattedAddress: first.formatted_address,
    area: findComp(['sublocality_level_1', 'sublocality', 'neighborhood']),
    city: findComp(['locality', 'administrative_area_level_2']),
    state: findComp(['administrative_area_level_1']),
    country: findComp(['country']),
    placeId: first.place_id,
  };
}

export async function searchNearbyPlaces(
  query: string,
  lat: number,
  lng: number,
  language = 'en',
  openNow = false,
): Promise<NearbyPlaceItem[]> {
  const apiKey = getMapsApiKey();
  if (!apiKey) {
    throw new Error('Google Maps API key is not configured.');
  }

  const langCode = language === 'gu' ? 'gu' : language === 'hi' ? 'hi' : 'en';
  const body: Record<string, unknown> = {
    textQuery: query.trim() || 'popular places nearby',
    pageSize: 6,
    languageCode: langCode,
    locationBias: {
      circle: {
        center: { latitude: lat, longitude: lng },
        radius: 5000.0,
      },
    },
  };
  if (openNow) {
    body.openNow = true;
  }

  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask':
        'places.id,places.displayName,places.formattedAddress,places.location,places.rating,places.userRatingCount,places.googleMapsUri,places.currentOpeningHours.openNow,places.primaryTypeDisplayName',
      'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(7000),
  });

  const text = await res.text();
  checkQuotaStatus(res.status, text);

  if (!res.ok) {
    throw new Error(`Places search failed (${res.status})`);
  }

  const json = JSON.parse(text) as {
    places?: Array<{
      id?: string;
      displayName?: { text?: string };
      formattedAddress?: string;
      location?: { latitude?: number; longitude?: number };
      rating?: number;
      userRatingCount?: number;
      googleMapsUri?: string;
      currentOpeningHours?: { openNow?: boolean };
      primaryTypeDisplayName?: { text?: string };
    }>;
  };

  return (json.places ?? [])
    .filter(
      (p) =>
        p.displayName?.text &&
        typeof p.location?.latitude === 'number' &&
        typeof p.location?.longitude === 'number',
    )
    .map((p, idx) => ({
      id: p.id ?? `place-${idx}`,
      name: p.displayName!.text!,
      address: p.formattedAddress ?? '',
      lat: p.location!.latitude!,
      lng: p.location!.longitude!,
      rating: p.rating,
      ratingCount: p.userRatingCount,
      openNow: p.currentOpeningHours?.openNow,
      typeLabel: p.primaryTypeDisplayName?.text,
      mapsUri: p.googleMapsUri,
    }));
}

export async function computeLiveDirections(
  originLat: number,
  originLng: number,
  destination: string,
  travelMode: 'DRIVE' | 'WALK' | 'TWO_WHEELER' | 'TRANSIT' = 'DRIVE',
): Promise<DirectionsResult> {
  const apiKey = getMapsApiKey();
  if (!apiKey) {
    throw new Error('Google Maps API key is not configured.');
  }

  const mode = ['DRIVE', 'WALK', 'TWO_WHEELER', 'TRANSIT'].includes(travelMode)
    ? travelMode
    : 'DRIVE';

  const body: Record<string, unknown> = {
    origin: {
      location: {
        latLng: { latitude: originLat, longitude: originLng },
      },
    },
    destination: {
      address: destination.trim(),
    },
    travelMode: mode,
    regionCode: 'in',
  };
  if (mode === 'DRIVE' || mode === 'TWO_WHEELER') {
    body.routingPreference = 'TRAFFIC_AWARE';
  }

  const res = await fetch(
    'https://routes.googleapis.com/directions/v2:computeRoutes',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask':
          'routes.duration,routes.distanceMeters,routes.description,routes.legs.steps.navigationInstruction,routes.legs.steps.distanceMeters',
        'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(7000),
    },
  );

  const text = await res.text();
  checkQuotaStatus(res.status, text);

  if (!res.ok) {
    throw new Error(`Routes computation failed (${res.status})`);
  }

  const json = JSON.parse(text) as {
    routes?: Array<{
      duration?: string;
      distanceMeters?: number;
      description?: string;
      legs?: Array<{
        steps?: Array<{
          distanceMeters?: number;
          navigationInstruction?: { instructions?: string };
        }>;
      }>;
    }>;
  };

  const route = json.routes?.[0];
  if (!route) {
    throw new Error(`No route found to "${destination}".`);
  }

  const durationSeconds = parseInt((route.duration ?? '0s').replace('s', ''), 10) || 0;
  const distanceMeters = route.distanceMeters ?? 0;
  const steps = (route.legs?.[0]?.steps ?? [])
    .map((s) => s.navigationInstruction?.instructions)
    .filter((ins): ins is string => Boolean(ins))
    .slice(0, 6);

  const mapsMode =
    mode === 'WALK'
      ? 'walking'
      : mode === 'TRANSIT'
        ? 'transit'
        : 'driving';
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&origin=${originLat},${originLng}&destination=${encodeURIComponent(destination.trim())}&travelmode=${mapsMode}`;

  return {
    distanceMeters,
    distanceText: formatDistance(distanceMeters),
    durationSeconds,
    durationText: formatDuration(durationSeconds),
    summary: route.description || destination.trim(),
    travelMode: mode,
    steps,
    mapsUrl,
  };
}

export interface GeocodedPlace {
  lat: number;
  lng: number;
  formattedAddress: string;
  city?: string;
  state?: string;
  country?: string;
}

export interface GoogleWeatherResult {
  provider: 'Google Weather API';
  temperatureC: number | null;
  feelsLikeC: number | null;
  humidityPercent: number | null;
  windKmh: number | null;
  uvIndex: number | null;
  visibilityKm: number | null;
  cloudCoverPercent: number | null;
  pressureMb: number | null;
  condition: string;
  rainChancePercent: number | null;
  isDaytime?: boolean;
  forecastDays: Array<{
    date: string;
    condition: string;
    maxC: number | null;
    minC: number | null;
    rainChancePercent: number | null;
  }>;
}

export interface GoogleAirQualityResult {
  provider: 'Google Air Quality API' | 'Open-Meteo Air Quality';
  aqi: number | null;
  aqiScale: string;
  category: string;
  dominantPollutant?: string;
  pollutants: {
    pm25?: number;
    pm10?: number;
    o3?: number;
    no2?: number;
    co?: number;
    so2?: number;
  };
  healthAdvice?: {
    general?: string;
    sensitive?: string;
    athletes?: string;
    children?: string;
  };
}

export interface GooglePollenResult {
  provider: 'Google Pollen API';
  available: boolean;
  date?: string;
  types: Array<{
    code: string;
    displayName: string;
    inSeason: boolean;
    indexValue?: number;
    category?: string;
    description?: string;
  }>;
  healthRecommendations: string[];
  note?: string;
}

export interface GoogleSolarResult {
  provider: 'Google Solar API';
  available: boolean;
  imageryQuality?: string;
  maxArrayPanelsCount?: number;
  maxArrayAreaMeters2?: number;
  maxSunshineHoursPerYear?: number;
  carbonOffsetFactorKgPerMwh?: number;
  estimatedAnnualKwh?: number;
  panelCapacityWatts?: number;
  note?: string;
}

export interface GoogleElevationResult {
  provider: 'Google Elevation API' | 'Open-Meteo Elevation';
  elevationMeters: number;
  elevationFeet: number;
  resolutionMeters?: number;
}

export interface GoogleTimeZoneResult {
  provider: 'Google Time Zone API' | 'System IANA';
  timeZoneId: string;
  timeZoneName: string;
  rawOffsetSeconds: number;
  dstOffsetSeconds: number;
  utcOffsetLabel: string;
  localDate: string;
  localTime: string;
}

export async function geocodeAddress(
  address: string,
  language = 'en',
): Promise<GeocodedPlace | null> {
  const clean = address.trim();
  if (!clean) return null;
  const apiKey = getMapsApiKey();
  const langCode = language === 'gu' ? 'gu' : language === 'hi' ? 'hi' : 'en';

  if (apiKey) {
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
      url.searchParams.set('address', clean);
      url.searchParams.set('language', langCode);
      url.searchParams.set('key', apiKey);

      const res = await fetch(url.toString(), {
        headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
        signal: AbortSignal.timeout(6500),
      });
      const text = await res.text();
      checkQuotaStatus(res.status, text);

      if (res.ok) {
        const json = JSON.parse(text) as {
          status?: string;
          results?: Array<{
            formatted_address?: string;
            geometry?: { location?: { lat?: number; lng?: number } };
            address_components?: Array<{ long_name?: string; types?: string[] }>;
          }>;
        };
        if (json.status === 'OVER_QUERY_LIMIT') {
          throw new MapsQuotaError('Google Maps Platform quota reached.', 429);
        }
        const first = json.results?.[0];
        const loc = first?.geometry?.location;
        if (first && typeof loc?.lat === 'number' && typeof loc?.lng === 'number') {
          const comps = first.address_components ?? [];
          const findComp = (typeList: string[]) =>
            comps.find((c) => c.types?.some((t) => typeList.includes(t)))?.long_name;
          return {
            lat: loc.lat,
            lng: loc.lng,
            formattedAddress: first.formatted_address || clean,
            city: findComp(['locality', 'administrative_area_level_2']),
            state: findComp(['administrative_area_level_1']),
            country: findComp(['country']),
          };
        }
      }
    } catch (err) {
      if (err instanceof MapsQuotaError) throw err;
    }
  }

  // Graceful fallback to Open-Meteo Geocoding
  try {
    const omUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(clean)}&count=1&language=en&format=json`;
    const omRes = await fetch(omUrl, { signal: AbortSignal.timeout(5500) });
    if (!omRes.ok) return null;
    const omJson = (await omRes.json()) as {
      results?: Array<{
        name: string;
        admin1?: string;
        country?: string;
        latitude: number;
        longitude: number;
      }>;
    };
    const top = omJson.results?.[0];
    if (!top) return null;
    return {
      lat: top.latitude,
      lng: top.longitude,
      formattedAddress: [top.name, top.admin1, top.country].filter(Boolean).join(', '),
      city: top.name,
      state: top.admin1,
      country: top.country,
    };
  } catch {
    return null;
  }
}

export async function getGoogleWeather(
  lat: number,
  lng: number,
  language = 'en',
): Promise<GoogleWeatherResult | null> {
  const apiKey = getMapsApiKey();
  if (!apiKey) return null;

  const langCode = language === 'gu' ? 'gu' : language === 'hi' ? 'hi' : 'en';
  const curUrl = new URL('https://weather.googleapis.com/v1/currentConditions:lookup');
  curUrl.searchParams.set('key', apiKey);
  curUrl.searchParams.set('location.latitude', String(lat));
  curUrl.searchParams.set('location.longitude', String(lng));
  curUrl.searchParams.set('unitsSystem', 'METRIC');
  curUrl.searchParams.set('languageCode', langCode);

  const forecastUrl = new URL('https://weather.googleapis.com/v1/forecast/days:lookup');
  forecastUrl.searchParams.set('key', apiKey);
  forecastUrl.searchParams.set('location.latitude', String(lat));
  forecastUrl.searchParams.set('location.longitude', String(lng));
  forecastUrl.searchParams.set('days', '3');
  forecastUrl.searchParams.set('unitsSystem', 'METRIC');
  forecastUrl.searchParams.set('languageCode', langCode);

  const curRes = await fetch(curUrl.toString(), {
    method: 'GET',
    headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
    signal: AbortSignal.timeout(6500),
  });
  const curText = await curRes.text();
  checkQuotaStatus(curRes.status, curText);

  if (!curRes.ok) {
    return null;
  }

  const cur = JSON.parse(curText) as {
    isDaytime?: boolean;
    weatherCondition?: { description?: { text?: string }; type?: string };
    temperature?: { degrees?: number };
    feelsLikeTemperature?: { degrees?: number };
    relativeHumidity?: number;
    uvIndex?: number;
    precipitation?: { probability?: { percent?: number } };
    airPressure?: { meanSeaLevelMillibars?: number };
    wind?: { speed?: { value?: number } };
    visibility?: { distance?: number };
    cloudCover?: number;
  };

  let forecastDays: GoogleWeatherResult['forecastDays'] = [];
  try {
    const fRes = await fetch(forecastUrl.toString(), {
      method: 'GET',
      headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
      signal: AbortSignal.timeout(6000),
    });
    const fText = await fRes.text();
    checkQuotaStatus(fRes.status, fText);
    if (fRes.ok) {
      const fJson = JSON.parse(fText) as {
        forecastDays?: Array<{
          displayDate?: { year?: number; month?: number; day?: number };
          daytimeForecast?: {
            weatherCondition?: { description?: { text?: string }; type?: string };
            precipitation?: { probability?: { percent?: number } };
          };
          maxTemperature?: { degrees?: number };
          minTemperature?: { degrees?: number };
        }>;
      };
      forecastDays = (fJson.forecastDays ?? []).slice(0, 3).map((d) => {
        const dt = d.displayDate;
        const dateStr =
          dt?.year && dt?.month && dt?.day
            ? `${dt.year}-${String(dt.month).padStart(2, '0')}-${String(dt.day).padStart(2, '0')}`
            : '';
        return {
          date: dateStr,
          condition:
            d.daytimeForecast?.weatherCondition?.description?.text ||
            d.daytimeForecast?.weatherCondition?.type ||
            'Clear',
          maxC:
            typeof d.maxTemperature?.degrees === 'number'
              ? Math.round(d.maxTemperature.degrees * 10) / 10
              : null,
          minC:
            typeof d.minTemperature?.degrees === 'number'
              ? Math.round(d.minTemperature.degrees * 10) / 10
              : null,
          rainChancePercent: d.daytimeForecast?.precipitation?.probability?.percent ?? null,
        };
      });
    }
  } catch (err) {
    if (err instanceof MapsQuotaError) throw err;
  }

  return {
    provider: 'Google Weather API',
    temperatureC:
      typeof cur.temperature?.degrees === 'number'
        ? Math.round(cur.temperature.degrees * 10) / 10
        : null,
    feelsLikeC:
      typeof cur.feelsLikeTemperature?.degrees === 'number'
        ? Math.round(cur.feelsLikeTemperature.degrees * 10) / 10
        : null,
    humidityPercent: cur.relativeHumidity ?? null,
    windKmh:
      typeof cur.wind?.speed?.value === 'number'
        ? Math.round(cur.wind.speed.value * 10) / 10
        : null,
    uvIndex: cur.uvIndex ?? null,
    visibilityKm: cur.visibility?.distance ?? null,
    cloudCoverPercent: cur.cloudCover ?? null,
    pressureMb:
      typeof cur.airPressure?.meanSeaLevelMillibars === 'number'
        ? Math.round(cur.airPressure.meanSeaLevelMillibars)
        : null,
    condition:
      cur.weatherCondition?.description?.text ||
      cur.weatherCondition?.type ||
      'Clear',
    rainChancePercent: cur.precipitation?.probability?.percent ?? null,
    isDaytime: cur.isDaytime,
    forecastDays,
  };
}

export async function getGoogleAirQuality(
  lat: number,
  lng: number,
  language = 'en',
): Promise<GoogleAirQualityResult> {
  const apiKey = getMapsApiKey();
  const langCode = language === 'gu' ? 'gu' : language === 'hi' ? 'hi' : 'en';

  if (apiKey) {
    try {
      const res = await fetch(
        `https://airquality.googleapis.com/v1/currentConditions:lookup?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID,
          },
          body: JSON.stringify({
            location: { latitude: lat, longitude: lng },
            universalAqi: true,
            extraComputations: [
              'LOCAL_AQI',
              'HEALTH_RECOMMENDATIONS',
              'POLLUTANT_CONCENTRATION',
            ],
            languageCode: langCode,
          }),
          signal: AbortSignal.timeout(6500),
        },
      );
      const text = await res.text();
      checkQuotaStatus(res.status, text);

      if (res.ok) {
        const json = JSON.parse(text) as {
          indexes?: Array<{
            code?: string;
            displayName?: string;
            aqi?: number;
            category?: string;
            dominantPollutant?: string;
          }>;
          pollutants?: Array<{
            code?: string;
            concentration?: { value?: number };
          }>;
          healthRecommendations?: {
            generalPopulation?: string;
            elderly?: string;
            lungDiseasePopulation?: string;
            athletes?: string;
            children?: string;
          };
        };

        const localIdx = json.indexes?.find((i) => i.code && i.code !== 'uaqi');
        const uaqi = json.indexes?.find((i) => i.code === 'uaqi');
        const primary = localIdx ?? uaqi ?? json.indexes?.[0];
        const pollutants: GoogleAirQualityResult['pollutants'] = {};
        for (const p of json.pollutants ?? []) {
          const val = p.concentration?.value;
          if (typeof val !== 'number') continue;
          const rounded = Math.round(val * 10) / 10;
          if (p.code === 'pm25') pollutants.pm25 = rounded;
          if (p.code === 'pm10') pollutants.pm10 = rounded;
          if (p.code === 'o3') pollutants.o3 = rounded;
          if (p.code === 'no2') pollutants.no2 = rounded;
          if (p.code === 'co') pollutants.co = rounded;
          if (p.code === 'so2') pollutants.so2 = rounded;
        }

        return {
          provider: 'Google Air Quality API',
          aqi: primary?.aqi ?? null,
          aqiScale: primary?.displayName || 'Universal AQI',
          category: primary?.category || 'Unknown',
          dominantPollutant: primary?.dominantPollutant?.toUpperCase(),
          pollutants,
          healthAdvice: json.healthRecommendations
            ? {
                general: json.healthRecommendations.generalPopulation,
                sensitive:
                  json.healthRecommendations.lungDiseasePopulation ||
                  json.healthRecommendations.elderly,
                athletes: json.healthRecommendations.athletes,
                children: json.healthRecommendations.children,
              }
            : undefined,
        };
      }
    } catch (err) {
      if (err instanceof MapsQuotaError) throw err;
    }
  }

  // Fallback to Open-Meteo Air Quality API if Google AQ API is not enabled on key
  const omUrl =
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lng}` +
    `&current=us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide`;
  const omRes = await fetch(omUrl, { signal: AbortSignal.timeout(6000) });
  if (!omRes.ok) {
    return {
      provider: 'Open-Meteo Air Quality',
      aqi: null,
      aqiScale: 'US AQI',
      category: 'Unavailable',
      pollutants: {},
    };
  }
  const omJson = (await omRes.json()) as {
    current?: {
      us_aqi?: number;
      pm2_5?: number;
      pm10?: number;
      ozone?: number;
      nitrogen_dioxide?: number;
      sulphur_dioxide?: number;
      carbon_monoxide?: number;
    };
  };
  const cur = omJson.current;
  const aqiVal = typeof cur?.us_aqi === 'number' ? Math.round(cur.us_aqi) : null;
  const category =
    aqiVal === null
      ? 'Unknown'
      : aqiVal <= 50
        ? 'Good'
        : aqiVal <= 100
          ? 'Moderate'
          : aqiVal <= 150
            ? 'Unhealthy for Sensitive Groups'
            : aqiVal <= 200
              ? 'Unhealthy'
              : aqiVal <= 300
                ? 'Very Unhealthy'
                : 'Hazardous';

  return {
    provider: 'Open-Meteo Air Quality',
    aqi: aqiVal,
    aqiScale: 'US AQI',
    category,
    dominantPollutant: (cur?.pm2_5 ?? 0) > (cur?.pm10 ?? 0) * 0.5 ? 'PM2.5' : 'PM10',
    pollutants: {
      pm25: cur?.pm2_5,
      pm10: cur?.pm10,
      o3: cur?.ozone,
      no2: cur?.nitrogen_dioxide,
      so2: cur?.sulphur_dioxide,
      co: cur?.carbon_monoxide,
    },
  };
}

export async function getGooglePollen(
  lat: number,
  lng: number,
  language = 'en',
): Promise<GooglePollenResult> {
  const apiKey = getMapsApiKey();
  if (!apiKey) {
    return {
      provider: 'Google Pollen API',
      available: false,
      types: [],
      healthRecommendations: [],
      note: 'Google Maps API key not configured.',
    };
  }

  const langCode = language === 'gu' ? 'gu' : language === 'hi' ? 'hi' : 'en';
  const url = new URL('https://pollen.googleapis.com/v1/forecast:lookup');
  url.searchParams.set('key', apiKey);
  url.searchParams.set('location.latitude', String(lat));
  url.searchParams.set('location.longitude', String(lng));
  url.searchParams.set('days', '2');
  url.searchParams.set('plantsDescription', 'false');
  url.searchParams.set('languageCode', langCode);

  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
      signal: AbortSignal.timeout(6500),
    });
    const text = await res.text();
    checkQuotaStatus(res.status, text);

    if (!res.ok) {
      return {
        provider: 'Google Pollen API',
        available: false,
        types: [],
        healthRecommendations: [],
        note: 'Pollen forecast data is not available for this coordinate or API tier.',
      };
    }

    const json = JSON.parse(text) as {
      dailyInfo?: Array<{
        date?: { year?: number; month?: number; day?: number };
        pollenTypeInfo?: Array<{
          code?: string;
          displayName?: string;
          inSeason?: boolean;
          indexInfo?: {
            value?: number;
            category?: string;
            indexDescription?: string;
          };
          healthRecommendations?: string[];
        }>;
      }>;
    };

    const today = json.dailyInfo?.[0];
    if (!today) {
      return {
        provider: 'Google Pollen API',
        available: false,
        types: [],
        healthRecommendations: [],
        note: 'No daily pollen data returned for this location.',
      };
    }

    const dt = today.date;
    const dateStr =
      dt?.year && dt?.month && dt?.day
        ? `${dt.year}-${String(dt.month).padStart(2, '0')}-${String(dt.day).padStart(2, '0')}`
        : undefined;

    const recs: string[] = [];
    const types = (today.pollenTypeInfo ?? []).map((p) => {
      for (const r of p.healthRecommendations ?? []) {
        if (!recs.includes(r)) recs.push(r);
      }
      return {
        code: p.code || 'UNKNOWN',
        displayName: p.displayName || p.code || 'Pollen',
        inSeason: Boolean(p.inSeason),
        indexValue: p.indexInfo?.value,
        category: p.indexInfo?.category,
        description: p.indexInfo?.indexDescription,
      };
    });

    return {
      provider: 'Google Pollen API',
      available: true,
      date: dateStr,
      types,
      healthRecommendations: recs.slice(0, 4),
    };
  } catch (err) {
    if (err instanceof MapsQuotaError) throw err;
    return {
      provider: 'Google Pollen API',
      available: false,
      types: [],
      healthRecommendations: [],
      note: 'Unable to fetch live pollen forecast right now.',
    };
  }
}

export async function getGoogleSolarInsights(
  lat: number,
  lng: number,
): Promise<GoogleSolarResult> {
  const apiKey = getMapsApiKey();
  if (!apiKey) {
    return {
      provider: 'Google Solar API',
      available: false,
      note: 'Google Maps API key is not configured.',
    };
  }

  const url = new URL('https://solar.googleapis.com/v1/buildingInsights:findClosest');
  url.searchParams.set('location.latitude', String(lat));
  url.searchParams.set('location.longitude', String(lng));
  url.searchParams.set('requiredQuality', 'BASE');
  url.searchParams.set('key', apiKey);

  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
      signal: AbortSignal.timeout(7000),
    });
    const text = await res.text();
    checkQuotaStatus(res.status, text);

    if (!res.ok) {
      return {
        provider: 'Google Solar API',
        available: false,
        note:
          res.status === 404
            ? 'High-resolution rooftop solar lidar coverage is not yet mapped for this exact coordinate.'
            : `Solar API returned HTTP ${res.status}.`,
      };
    }

    const json = JSON.parse(text) as {
      imageryQuality?: string;
      solarPotential?: {
        maxArrayPanelsCount?: number;
        maxArrayAreaMeters2?: number;
        maxSunshineHoursPerYear?: number;
        carbonOffsetFactorKgPerMwh?: number;
        panelCapacityWatts?: number;
        solarPanelConfigs?: Array<{
          panelsCount?: number;
          yearlyEnergyDcKwh?: number;
        }>;
      };
    };

    const sp = json.solarPotential;
    if (!sp) {
      return {
        provider: 'Google Solar API',
        available: false,
        note: 'No rooftop solar potential data found for this building.',
      };
    }

    const configs = sp.solarPanelConfigs ?? [];
    const maxConfig = configs[configs.length - 1];

    return {
      provider: 'Google Solar API',
      available: true,
      imageryQuality: json.imageryQuality,
      maxArrayPanelsCount: sp.maxArrayPanelsCount,
      maxArrayAreaMeters2:
        typeof sp.maxArrayAreaMeters2 === 'number'
          ? Math.round(sp.maxArrayAreaMeters2 * 10) / 10
          : undefined,
      maxSunshineHoursPerYear:
        typeof sp.maxSunshineHoursPerYear === 'number'
          ? Math.round(sp.maxSunshineHoursPerYear)
          : undefined,
      carbonOffsetFactorKgPerMwh:
        typeof sp.carbonOffsetFactorKgPerMwh === 'number'
          ? Math.round(sp.carbonOffsetFactorKgPerMwh)
          : undefined,
      panelCapacityWatts: sp.panelCapacityWatts,
      estimatedAnnualKwh:
        typeof maxConfig?.yearlyEnergyDcKwh === 'number'
          ? Math.round(maxConfig.yearlyEnergyDcKwh)
          : undefined,
    };
  } catch (err) {
    if (err instanceof MapsQuotaError) throw err;
    return {
      provider: 'Google Solar API',
      available: false,
      note: 'Unable to fetch rooftop solar data right now.',
    };
  }
}

export async function getGoogleElevation(
  lat: number,
  lng: number,
): Promise<GoogleElevationResult | null> {
  const apiKey = getMapsApiKey();

  if (apiKey) {
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/elevation/json');
      url.searchParams.set('locations', `${lat},${lng}`);
      url.searchParams.set('key', apiKey);

      const res = await fetch(url.toString(), {
        headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
        signal: AbortSignal.timeout(6000),
      });
      const text = await res.text();
      checkQuotaStatus(res.status, text);

      if (res.ok) {
        const json = JSON.parse(text) as {
          status?: string;
          results?: Array<{ elevation?: number; resolution?: number }>;
        };
        if (json.status === 'OVER_QUERY_LIMIT') {
          throw new MapsQuotaError('Google Maps Platform quota reached.', 429);
        }
        const elev = json.results?.[0]?.elevation;
        if (typeof elev === 'number') {
          return {
            provider: 'Google Elevation API',
            elevationMeters: Math.round(elev * 10) / 10,
            elevationFeet: Math.round(elev * 3.28084),
            resolutionMeters:
              typeof json.results?.[0]?.resolution === 'number'
                ? Math.round(json.results[0].resolution * 10) / 10
                : undefined,
          };
        }
      }
    } catch (err) {
      if (err instanceof MapsQuotaError) throw err;
    }
  }

  // Fallback: Open-Meteo Elevation API
  try {
    const omRes = await fetch(
      `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lng}`,
      { signal: AbortSignal.timeout(5500) },
    );
    if (!omRes.ok) return null;
    const omJson = (await omRes.json()) as { elevation?: number[] };
    const elev = omJson.elevation?.[0];
    if (typeof elev !== 'number') return null;
    return {
      provider: 'Open-Meteo Elevation',
      elevationMeters: Math.round(elev * 10) / 10,
      elevationFeet: Math.round(elev * 3.28084),
    };
  } catch {
    return null;
  }
}

function formatUtcOffset(totalSeconds: number): string {
  const sign = totalSeconds >= 0 ? '+' : '-';
  const abs = Math.abs(totalSeconds);
  const hrs = Math.floor(abs / 3600);
  const mins = Math.floor((abs % 3600) / 60);
  return `UTC${sign}${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

export async function getGoogleTimeZone(
  lat: number,
  lng: number,
  language = 'en',
): Promise<GoogleTimeZoneResult | null> {
  const apiKey = getMapsApiKey();
  const now = new Date();
  const timestamp = Math.floor(now.getTime() / 1000);
  const langCode = language === 'gu' ? 'gu' : language === 'hi' ? 'hi' : 'en';

  if (apiKey) {
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/timezone/json');
      url.searchParams.set('location', `${lat},${lng}`);
      url.searchParams.set('timestamp', String(timestamp));
      url.searchParams.set('language', langCode);
      url.searchParams.set('key', apiKey);

      const res = await fetch(url.toString(), {
        headers: { 'X-Goog-Maps-Solution-ID': ATTRIBUTION_ID },
        signal: AbortSignal.timeout(6000),
      });
      const text = await res.text();
      checkQuotaStatus(res.status, text);

      if (res.ok) {
        const json = JSON.parse(text) as {
          status?: string;
          timeZoneId?: string;
          timeZoneName?: string;
          rawOffset?: number;
          dstOffset?: number;
        };
        if (json.status === 'OVER_QUERY_LIMIT') {
          throw new MapsQuotaError('Google Maps Platform quota reached.', 429);
        }
        if (json.status === 'OK' && json.timeZoneId) {
          const rawOffset = json.rawOffset ?? 0;
          const dstOffset = json.dstOffset ?? 0;
          const localDate = new Intl.DateTimeFormat('en-IN', {
            timeZone: json.timeZoneId,
            weekday: 'short',
            year: 'numeric',
            month: 'short',
            day: 'numeric',
          }).format(now);
          const localTime = new Intl.DateTimeFormat('en-IN', {
            timeZone: json.timeZoneId,
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
            hour12: true,
          }).format(now);

          return {
            provider: 'Google Time Zone API',
            timeZoneId: json.timeZoneId,
            timeZoneName: json.timeZoneName || json.timeZoneId,
            rawOffsetSeconds: rawOffset,
            dstOffsetSeconds: dstOffset,
            utcOffsetLabel: formatUtcOffset(rawOffset + dstOffset),
            localDate,
            localTime,
          };
        }
      }
    } catch (err) {
      if (err instanceof MapsQuotaError) throw err;
    }
  }

  return null;
}

