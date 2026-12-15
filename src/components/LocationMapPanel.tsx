import React, { useEffect, useState } from 'react';
import {
  APIProvider,
  AdvancedMarker,
  InfoWindow,
  Map as GoogleMap,
  Pin,
  useAdvancedMarkerRef,
  useMap,
} from '@vis.gl/react-google-maps';
import {
  Bike,
  Car,
  Compass,
  ExternalLink,
  Footprints,
  Loader2,
  MapPin,
  MapPinOff,
  Navigation,
  RefreshCw,
  Search,
  Star,
} from 'lucide-react';
import {
  AppLanguage,
  DirectionsResult,
  HOLOGRAM_PALETTES,
  HologramPaletteId,
  LocationStatus,
  NearbyPlaceItem,
  UserLocation,
} from '../types';
import { UIStrings } from '../i18n';

const MAPS_API_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
const DEFAULT_CENTER = { lat: 23.0225, lng: 72.5714 }; // Ahmedabad, India fallback view

const QUICK_CATEGORIES: Array<{
  id: string;
  query: string;
  labelGu: string;
  labelHi: string;
  labelEn: string;
}> = [
  {
    id: 'restaurants',
    query: 'restaurants',
    labelGu: 'રેસ્ટોરન્ટ',
    labelHi: 'रेस्टोरेंट',
    labelEn: 'Restaurants',
  },
  {
    id: 'hospital',
    query: 'hospital',
    labelGu: 'હોસ્પિટલ',
    labelHi: 'अस्पताल',
    labelEn: 'Hospital',
  },
  {
    id: 'petrol',
    query: 'petrol pump',
    labelGu: 'પેટ્રોલ પંપ',
    labelHi: 'पेट्रोल पंप',
    labelEn: 'Petrol Pump',
  },
  {
    id: 'pharmacy',
    query: 'pharmacy medical store',
    labelGu: 'મેડિકલ',
    labelHi: 'मेडिकल',
    labelEn: 'Pharmacy',
  },
  {
    id: 'atm',
    query: 'ATM bank',
    labelGu: 'ATM',
    labelHi: 'ATM',
    labelEn: 'ATM',
  },
  {
    id: 'cafe',
    query: 'cafe coffee',
    labelGu: 'કાફે',
    labelHi: 'कैफे',
    labelEn: 'Cafe',
  },
];

interface MapCameraSyncProps {
  target: { lat: number; lng: number } | null;
}

const MapCameraSync: React.FC<MapCameraSyncProps> = ({ target }) => {
  const map = useMap();
  useEffect(() => {
    if (!map || !target) return;
    map.panTo(target);
  }, [map, target]);
  return null;
};

interface PlaceMarkerProps {
  place: NearbyPlaceItem;
  isSelected: boolean;
  onSelect: () => void;
  onClose: () => void;
  onAskVeer: (place: NearbyPlaceItem) => void;
  strings: UIStrings;
}

const PlaceMarker: React.FC<PlaceMarkerProps> = ({
  place,
  isSelected,
  onSelect,
  onClose,
  onAskVeer,
  strings,
}) => {
  const [markerRef, marker] = useAdvancedMarkerRef();

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: place.lat, lng: place.lng }}
        title={place.name}
        onClick={onSelect}
      >
        <Pin
          background="#f59e0b"
          borderColor="#fef3c7"
          glyphColor="#090e18"
          scale={isSelected ? 1.15 : 0.95}
        />
      </AdvancedMarker>
      {isSelected && marker && (
        <InfoWindow anchor={marker} onCloseClick={onClose}>
          <div className="max-w-[220px] text-slate-900 p-0.5 space-y-1.5">
            <p className="font-semibold text-xs leading-snug text-slate-950">
              {place.name}
            </p>
            {place.typeLabel && (
              <p className="text-[11px] text-slate-600">{place.typeLabel}</p>
            )}
            <div className="flex items-center gap-2 text-[11px]">
              {typeof place.rating === 'number' && (
                <span className="font-medium text-amber-700">
                  ★ {place.rating.toFixed(1)}
                  {place.ratingCount ? ` (${place.ratingCount})` : ''}
                </span>
              )}
              {typeof place.openNow === 'boolean' && (
                <span
                  className={
                    place.openNow
                      ? 'text-emerald-700 font-medium'
                      : 'text-rose-700 font-medium'
                  }
                >
                  {place.openNow ? strings.openNowBadge : strings.closedBadge}
                </span>
              )}
            </div>
            {place.address && (
              <p className="text-[11px] text-slate-600 leading-snug">
                {place.address}
              </p>
            )}
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => onAskVeer(place)}
                className="px-2 py-1 rounded bg-slate-900 text-white text-[11px] font-medium cursor-pointer"
              >
                {strings.askVeer}
              </button>
              <a
                href={
                  place.mapsUri ||
                  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
                    `${place.name} ${place.address}`,
                  )}`
                }
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] font-medium text-sky-700 underline"
              >
                Maps
              </a>
            </div>
          </div>
        </InfoWindow>
      )}
    </>
  );
};

interface LocationMapPanelProps {
  strings: UIStrings;
  language: AppLanguage;
  paletteId: HologramPaletteId;
  userLocation: UserLocation | null;
  locationStatus: LocationStatus;
  locationError: string | null;
  onRequestLocation: () => void;
  onRevokeLocation: () => void;
  onCloseModal: () => void;
  onAskVeer: (question: string) => void;
}

export const LocationMapPanel: React.FC<LocationMapPanelProps> = ({
  strings,
  language,
  paletteId,
  userLocation,
  locationStatus,
  locationError,
  onRequestLocation,
  onRevokeLocation,
  onCloseModal,
  onAskVeer,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];
  const [nearbyQuery, setNearbyQuery] = useState('');
  const [openNowOnly, setOpenNowOnly] = useState(false);
  const [nearbyPlaces, setNearbyPlaces] = useState<NearbyPlaceItem[]>([]);
  const [loadingNearby, setLoadingNearby] = useState(false);
  const [nearbyError, setNearbyError] = useState<string | null>(null);
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [cameraTarget, setCameraTarget] = useState<{ lat: number; lng: number } | null>(
    userLocation ? { lat: userLocation.lat, lng: userLocation.lng } : null,
  );

  const [destination, setDestination] = useState('');
  const [travelMode, setTravelMode] = useState<'DRIVE' | 'TWO_WHEELER' | 'WALK'>(
    'DRIVE',
  );
  const [routeResult, setRouteResult] = useState<DirectionsResult | null>(null);
  const [loadingRoute, setLoadingRoute] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);

  useEffect(() => {
    if (userLocation) {
      setCameraTarget({ lat: userLocation.lat, lng: userLocation.lng });
    }
  }, [userLocation]);

  const activeCoords = userLocation
    ? { lat: userLocation.lat, lng: userLocation.lng }
    : DEFAULT_CENTER;

  const runNearbySearch = async (queryText: string) => {
    const trimmed = queryText.trim();
    if (!trimmed) return;
    setLoadingNearby(true);
    setNearbyError(null);
    setSelectedPlaceId(null);

    try {
      const res = await fetch('/api/maps/nearby', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lat: activeCoords.lat,
          lng: activeCoords.lng,
          query: trimmed,
          openNow: openNowOnly,
          language,
        }),
      });
      const data = (await res.json()) as {
        places?: NearbyPlaceItem[];
        error?: string;
        quotaExceeded?: boolean;
      };

      if (res.status === 429 || data.quotaExceeded) {
        window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        setNearbyError(data.error || 'Google Maps quota reached.');
        return;
      }
      if (!res.ok) {
        setNearbyError(data.error || 'Unable to search nearby places.');
        return;
      }

      const list = Array.isArray(data.places) ? data.places : [];
      setNearbyPlaces(list);
      if (list.length > 0) {
        setCameraTarget({ lat: list[0].lat, lng: list[0].lng });
        setSelectedPlaceId(list[0].id);
      } else {
        setNearbyError(strings.noPlacesFound);
      }
    } catch {
      setNearbyError('Unable to reach nearby places service.');
    } finally {
      setLoadingNearby(false);
    }
  };

  const handleNearbySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runNearbySearch(nearbyQuery);
  };

  const handleComputeRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    const dest = destination.trim();
    if (!dest) return;
    setLoadingRoute(true);
    setRouteError(null);
    setRouteResult(null);

    try {
      const res = await fetch('/api/maps/directions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lat: activeCoords.lat,
          lng: activeCoords.lng,
          destination: dest,
          travelMode,
        }),
      });
      const data = (await res.json()) as DirectionsResult & {
        error?: string;
        quotaExceeded?: boolean;
      };

      if (res.status === 429 || data.quotaExceeded) {
        window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        setRouteError(data.error || 'Google Maps quota reached.');
        return;
      }
      if (!res.ok) {
        setRouteError(data.error || 'Could not compute route.');
        return;
      }
      setRouteResult(data);
    } catch {
      setRouteError('Unable to reach directions service.');
    } finally {
      setLoadingRoute(false);
    }
  };

  const askVeerAboutPlace = (place: NearbyPlaceItem) => {
    onCloseModal();
    const prompt =
      language === 'gu'
        ? `${place.name} (${place.address}) વિશે જણાવો અને ત્યાં જવાનો લાઈવ રસ્તો અને સમય બતાવો.`
        : language === 'hi'
          ? `${place.name} (${place.address}) के बारे में बताओ और वहाँ जाने का लाइव रास्ता और समय बताओ।`
          : `Tell me about ${place.name} (${place.address}) and give me live directions there.`;
    onAskVeer(prompt);
  };

  return (
    <div className="space-y-5">
      {/* Live GPS Consent & Address Status Card */}
      <section className="p-4 rounded-2xl bg-[#0e1524] border border-white/10 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <MapPin
                className="w-4 h-4 shrink-0"
                style={{ color: userLocation ? palette.accentCss : '#94a3b8' }}
              />
              <h3 className="text-sm font-semibold text-white">
                {userLocation
                  ? userLocation.city ||
                    userLocation.area ||
                    strings.locationActiveLabel
                  : strings.locationLabel}
              </h3>
            </div>
            {userLocation ? (
              <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                {userLocation.formattedAddress ||
                  `${userLocation.lat.toFixed(4)}, ${userLocation.lng.toFixed(4)}`}
              </p>
            ) : (
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                {strings.locationOffDesc}
              </p>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {userLocation ? (
              <>
                <button
                  type="button"
                  onClick={onRequestLocation}
                  disabled={locationStatus === 'requesting'}
                  className="min-h-[38px] px-2.5 rounded-xl bg-[#162036] border border-white/12 text-xs font-medium text-slate-200 hover:text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      locationStatus === 'requesting' ? 'animate-spin' : ''
                    }`}
                  />
                  <span>{strings.refreshLocationBtn}</span>
                </button>
                <button
                  type="button"
                  onClick={onRevokeLocation}
                  className="min-h-[38px] px-2.5 rounded-xl bg-[#1d1218] border border-rose-500/30 text-xs font-medium text-rose-200 hover:text-white flex items-center gap-1.5 cursor-pointer"
                >
                  <MapPinOff className="w-3.5 h-3.5" />
                  <span>{strings.turnOffLocationBtn}</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={onRequestLocation}
                disabled={locationStatus === 'requesting'}
                style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                className="min-h-[40px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-60 whitespace-nowrap"
              >
                {locationStatus === 'requesting' ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{strings.locatingLabel}</span>
                  </>
                ) : (
                  <>
                    <Compass className="w-4 h-4" />
                    <span>{strings.enableLocationBtn}</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {locationError && (
          <div className="p-2.5 rounded-xl bg-[#1f1016] border border-rose-500/35 text-xs text-rose-100">
            {locationError}
          </div>
        )}

        {userLocation && (
          <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/8 text-[11px] text-slate-400">
            <span className="tabular-nums">
              GPS: {userLocation.lat.toFixed(4)}, {userLocation.lng.toFixed(4)}
              {userLocation.accuracy ? ` (±${Math.round(userLocation.accuracy)}m)` : ''}
            </span>
            <button
              type="button"
              onClick={() => {
                onCloseModal();
                onAskVeer(
                  language === 'gu'
                    ? 'મારા હાલના લોકેશનનું સરનામું, લાઈવ હવામાન અને આસપાસની ખાસ જગ્યાઓ જણાવો.'
                    : language === 'hi'
                      ? 'मेरी वर्तमान लोकेशन का पता, लाइव मौसम और आस-पास की खास जगहें बताओ।'
                      : 'Tell me my exact current location, live local weather, and top places nearby.',
                );
              }}
              className="text-xs font-medium hover:underline cursor-pointer"
              style={{ color: palette.accentCss }}
            >
              {strings.askVeer} →
            </button>
          </div>
        )}
      </section>

      {/* Interactive Google Map with Advanced Markers */}
      <section className="space-y-2">
        <div className="w-full h-[260px] sm:h-[300px] rounded-2xl overflow-hidden border border-white/12 bg-[#080d17] relative">
          {MAPS_API_KEY ? (
            <APIProvider
              apiKey={MAPS_API_KEY}
              libraries={['marker']}
              language={language}
              region="IN"
            >
              <GoogleMap
                defaultCenter={activeCoords}
                defaultZoom={userLocation ? 14 : 12}
                mapId="DEMO_MAP_ID"
                internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
                gestureHandling="greedy"
                mapTypeControl={false}
                streetViewControl={false}
                className="w-full h-full"
              >
                <MapCameraSync target={cameraTarget} />

                {userLocation && (
                  <AdvancedMarker
                    position={{ lat: userLocation.lat, lng: userLocation.lng }}
                    title={userLocation.formattedAddress || 'Your Location'}
                  >
                    <Pin
                      background={palette.primaryHex}
                      borderColor="#ffffff"
                      glyphColor="#030712"
                      scale={1.1}
                    />
                  </AdvancedMarker>
                )}

                {nearbyPlaces.map((place) => (
                  <PlaceMarker
                    key={place.id}
                    place={place}
                    isSelected={selectedPlaceId === place.id}
                    onSelect={() => {
                      setSelectedPlaceId(place.id);
                      setCameraTarget({ lat: place.lat, lng: place.lng });
                    }}
                    onClose={() => setSelectedPlaceId(null)}
                    onAskVeer={askVeerAboutPlace}
                    strings={strings}
                  />
                ))}
              </GoogleMap>
            </APIProvider>
          ) : (
            <div className="w-full h-full flex items-center justify-center text-xs text-slate-400 px-4 text-center">
              {strings.mapsKeyMissing}
            </div>
          )}
        </div>
      </section>

      {/* Nearby Places Search */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            {strings.nearbyTitle}
          </h3>
          <label className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={openNowOnly}
              onChange={(e) => setOpenNowOnly(e.target.checked)}
              className="rounded border-white/20 bg-[#080d17] accent-sky-400"
            />
            <span>{strings.openNowOnly}</span>
          </label>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {QUICK_CATEGORIES.map((cat) => {
            const label =
              language === 'gu'
                ? cat.labelGu
                : language === 'hi'
                  ? cat.labelHi
                  : cat.labelEn;
            return (
              <button
                key={cat.id}
                type="button"
                disabled={loadingNearby}
                onClick={() => {
                  setNearbyQuery(label);
                  void runNearbySearch(cat.query);
                }}
                className="min-h-[36px] px-3 rounded-xl bg-[#11192a] border border-white/10 text-xs font-medium text-slate-200 hover:text-white hover:border-white/25 transition-colors cursor-pointer disabled:opacity-50"
              >
                {label}
              </button>
            );
          })}
        </div>

        <form onSubmit={handleNearbySubmit} className="flex gap-2">
          <input
            type="text"
            value={nearbyQuery}
            onChange={(e) => setNearbyQuery(e.target.value)}
            placeholder={strings.nearbyPlaceholder}
            className="flex-1 min-h-[42px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
          />
          <button
            type="submit"
            disabled={loadingNearby || !nearbyQuery.trim()}
            className="min-h-[42px] min-w-[44px] px-3.5 rounded-xl bg-[#162036] border border-white/12 text-slate-100 hover:border-white/30 flex items-center justify-center cursor-pointer disabled:opacity-40"
            aria-label="Search nearby"
          >
            {loadingNearby ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Search className="w-4 h-4" />
            )}
          </button>
        </form>

        {nearbyError && (
          <p className="text-xs text-rose-300 px-1">{nearbyError}</p>
        )}

        {nearbyPlaces.length > 0 && (
          <div className="space-y-2">
            {nearbyPlaces.map((place) => {
              const selected = selectedPlaceId === place.id;
              return (
                <div
                  key={place.id}
                  onClick={() => {
                    setSelectedPlaceId(place.id);
                    setCameraTarget({ lat: place.lat, lng: place.lng });
                  }}
                  className={`p-3 rounded-xl border transition-colors cursor-pointer flex items-start justify-between gap-3 ${
                    selected
                      ? 'bg-[#142038] border-white/30'
                      : 'bg-[#0e1524] border-white/8 hover:border-white/20'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-xs sm:text-sm font-medium text-white truncate">
                        {place.name}
                      </p>
                      {typeof place.rating === 'number' && (
                        <span className="inline-flex items-center gap-0.5 text-[11px] font-medium text-amber-300 tabular-nums">
                          <Star className="w-3 h-3 fill-amber-300 text-amber-300" />
                          {place.rating.toFixed(1)}
                        </span>
                      )}
                      {typeof place.openNow === 'boolean' && (
                        <span
                          className={`text-[11px] font-medium ${
                            place.openNow ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {place.openNow
                            ? strings.openNowBadge
                            : strings.closedBadge}
                        </span>
                      )}
                    </div>
                    {place.address && (
                      <p className="text-[11px] text-slate-400 line-clamp-2">
                        {place.address}
                      </p>
                    )}
                  </div>
                  <div
                    className="flex items-center gap-1.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => askVeerAboutPlace(place)}
                      className="min-h-[34px] px-2.5 rounded-lg bg-[#162036] border border-white/10 text-[11px] font-medium text-slate-200 hover:text-white cursor-pointer"
                    >
                      {strings.askVeer}
                    </button>
                    <a
                      href={
                        place.mapsUri ||
                        `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
                          `${place.name} ${place.address}`,
                        )}`
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-h-[34px] min-w-[34px] rounded-lg bg-[#121b2e] border border-white/8 text-slate-400 hover:text-white flex items-center justify-center"
                      aria-label={strings.openInMaps}
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Live Directions & Traffic ETA */}
      <section className="space-y-3 pt-2 border-t border-white/8">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
          <Navigation className="w-3.5 h-3.5" style={{ color: palette.accentCss }} />
          <span>{strings.directionsTitle}</span>
        </h3>

        <form
          onSubmit={handleComputeRoute}
          className="p-3.5 rounded-2xl bg-[#0e1524] border border-white/8 space-y-2.5"
        >
          <div className="flex gap-1.5">
            {(
              [
                { id: 'DRIVE', label: strings.travelDrive, Icon: Car },
                { id: 'TWO_WHEELER', label: strings.travelTwoWheeler, Icon: Bike },
                { id: 'WALK', label: strings.travelWalk, Icon: Footprints },
              ] as const
            ).map(({ id, label, Icon }) => {
              const active = travelMode === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTravelMode(id)}
                  className={`flex-1 min-h-[36px] px-2.5 rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 border transition-colors cursor-pointer ${
                    active
                      ? 'bg-slate-100 text-slate-950 border-slate-100'
                      : 'bg-[#121b2e] text-slate-300 border-white/8 hover:text-white'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              value={destination}
              onChange={(e) => setDestination(e.target.value)}
              placeholder={strings.destinationPlaceholder}
              className="flex-1 min-h-[42px] px-3 rounded-xl bg-[#080d17] border border-white/10 text-xs sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
            />
            <button
              type="submit"
              disabled={loadingRoute || !destination.trim()}
              style={{ backgroundColor: palette.accentCss, color: '#030712' }}
              className="min-h-[42px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-40 whitespace-nowrap"
            >
              {loadingRoute ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <span>{strings.getDirectionsBtn}</span>
              )}
            </button>
          </div>
        </form>

        {routeError && (
          <p className="text-xs text-rose-300 px-1">{routeError}</p>
        )}

        {routeResult && (
          <div className="p-4 rounded-2xl bg-[#11192a] border border-white/12 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="font-display text-lg font-bold text-white tabular-nums">
                  {routeResult.durationText}{' '}
                  <span className="text-sm font-normal text-slate-400">
                    ({routeResult.distanceText})
                  </span>
                </p>
                {routeResult.summary && (
                  <p className="text-xs text-slate-400 mt-0.5">
                    via {routeResult.summary}
                  </p>
                )}
              </div>
              <a
                href={routeResult.mapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="min-h-[38px] px-3 rounded-xl bg-[#18243c] border border-white/15 text-xs font-medium text-white hover:border-white/35 flex items-center gap-1.5 shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>{strings.openInMaps}</span>
              </a>
            </div>

            {routeResult.steps.length > 0 && (
              <ol className="space-y-1.5 border-t border-white/8 pt-2.5 text-xs text-slate-300 list-decimal list-inside">
                {routeResult.steps.map((step, i) => (
                  <li key={i} className="leading-snug">
                    {step}
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
