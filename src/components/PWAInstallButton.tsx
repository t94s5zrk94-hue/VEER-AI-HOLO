import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Smartphone,
  WifiOff,
  X,
} from 'lucide-react';
import { AppLanguage, HOLOGRAM_PALETTES, HologramPaletteId } from '../types';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  language: AppLanguage;
  paletteId: HologramPaletteId;
  compact?: boolean;
  fullWidthMenu?: boolean;
}

const COPY = {
  gu: {
    btn: 'એપ / APK',
    title: 'Veer AI મોબાઇલ એપ ઇન્સ્ટોલ કરો',
    directInstall: 'હમણાં સીધું ઇન્સ્ટોલ કરો',
    directDesc:
      'એક જ ક્લિકમાં Veer AI તમારા ફોનના Home Screen પર ફુલ-સ્ક્રીન એપની જેમ ઇન્સ્ટોલ થઈ જશે.',
    androidTitle: '1. Android ફોનમાં તરત જ એપ ઇન્સ્ટોલ કરો',
    androidStep:
      'તમારા Android ફોનમાં Chrome બ્રાઉઝરમાં આ URL ખોલો → ઉપર જમણે ⋮ મેનૂ દબાવો → "Install app" અથવા "Add to Home screen" પસંદ કરો.',
    iosTitle: '1. iPhone / iPad માં ઇન્સ્ટોલ કરો',
    iosStep:
      'Safari માં નીચે Share બટન દબાવો → નીચે સ્ક્રોલ કરીને "Add to Home Screen" પર ટૅપ કરો.',
    apkTitle: '2. Android .APK ફાઇલ બનાવવી છે?',
    apkDesc:
      'Veer AI હવે સંપૂર્ણ PWA છે. પહેલા નીચેથી App URL કોપી કરો, પછી PWABuilder વેબસાઇટ પર પેસ્ટ કરીને "Package for Android" દબાવો — તમને સીધી Android .APK ફાઇલ ડાઉનલોડ મળી જશે.',
    copyUrl: 'App URL કોપી કરો',
    copied: 'કોપી થઈ ગયું!',
    openPwaBuilder: 'PWABuilder ખોલો (.APK બનાવો)',
    close: 'બંધ કરો',
    offline: 'ઓફલાઇન મોડ — કેશ્ડ એપ ચાલુ છે',
  },
  hi: {
    btn: 'ऐप / APK',
    title: 'Veer AI मोबाइल ऐप इंस्टॉल करें',
    directInstall: 'अभी सीधे इंस्टॉल करें',
    directDesc:
      'एक क्लिक में Veer AI आपके फ़ोन के Home Screen पर फुल-स्क्रीन ऐप की तरह इंस्टॉल हो जाएगा।',
    androidTitle: '1. Android फ़ोन में तुरंत ऐप इंस्टॉल करें',
    androidStep:
      'अपने Android फ़ोन में Chrome में यह URL खोलें → ऊपर दाईं ओर ⋮ मेनू दबाएं → "Install app" या "Add to Home screen" चुनें।',
    iosTitle: '1. iPhone / iPad में इंस्टॉल करें',
    iosStep:
      'Safari में Share बटन दबाएं → नीचे स्क्रॉल करके "Add to Home Screen" चुनें।',
    apkTitle: '2. Android .APK फ़ाइल डाउनलोड करनी है?',
    apkDesc:
      'Veer AI अब पूर्ण PWA है। नीचे से App URL कॉपी करें, फिर PWABuilder पर पेस्ट करके "Package for Android" चुनें — आपकी Android .APK फ़ाइल तुरंत तैयार हो जाएगी।',
    copyUrl: 'App URL कॉपी करें',
    copied: 'कॉपी हो गया!',
    openPwaBuilder: 'PWABuilder खोलें (.APK बनाएं)',
    close: 'बंद करें',
    offline: 'ऑफ़लाइन मोड — कैश्ड ऐप चालू है',
  },
  en: {
    btn: 'App / APK',
    title: 'Install Veer AI Mobile App',
    directInstall: 'Install App Now',
    directDesc:
      'Install Veer AI straight to your home screen as a full-screen standalone app in one tap.',
    androidTitle: '1. Instant Install on Android (No APK needed)',
    androidStep:
      'Open this URL in Chrome on Android → tap the ⋮ menu → select "Install app" or "Add to Home screen".',
    iosTitle: '1. Install on iPhone / iPad',
    iosStep:
      'Tap the Share button in Safari → scroll down and tap "Add to Home Screen".',
    apkTitle: '2. Need a downloadable Android .APK file?',
    apkDesc:
      'Veer AI is now a full installable PWA. Copy the app URL below, paste it into PWABuilder, and choose "Package for Android" to generate a signed .APK file.',
    copyUrl: 'Copy App URL',
    copied: 'Copied!',
    openPwaBuilder: 'Open PWABuilder (Build .APK)',
    close: 'Close',
    offline: 'Offline Mode — Cached shell active',
  },
};

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({
  language,
  paletteId,
  compact = false,
  fullWidthMenu = false,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [modalOpen, setModalOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  if (isInstalled) {
    return null;
  }

  const t = COPY[language];
  const palette = HOLOGRAM_PALETTES[paletteId];
  const appUrl =
    typeof window !== 'undefined' ? window.location.origin : '';

  const handleTrigger = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setModalOpen(true);
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(appUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void handleTrigger()}
        title={t.title}
        className={
          fullWidthMenu
            ? 'w-full min-h-[40px] px-3 rounded-xl text-xs font-medium text-[#EAF4FF] hover:bg-[#38D9FF]/12 transition-colors flex items-center gap-2.5 whitespace-nowrap cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF]'
            : 'min-h-[38px] px-2.5 sm:px-3 rounded-xl bg-[#0A1324]/78 backdrop-blur-md border border-[#38D9FF]/15 hover:border-[#38D9FF]/40 hover:bg-[#0F1D36]/85 text-xs font-medium text-[#EAF4FF]/90 hover:text-[#EAF4FF] transition-all duration-150 flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38D9FF]'
        }
        aria-label={t.title}
      >
        <Download className="w-3.5 h-3.5 shrink-0 text-[#38D9FF]" />
        <span className={compact ? 'hidden xl:inline' : fullWidthMenu ? 'inline' : 'hidden sm:inline'}>
          {t.btn}
        </span>
      </button>

      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t.title}
        >
          <div className="w-full max-w-md rounded-2xl bg-[#0a101d] border border-white/15 shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <Smartphone
                  className="w-4 h-4 shrink-0"
                  style={{ color: palette.accentCss }}
                />
                <h2 className="font-display text-base font-semibold text-white truncate">
                  {t.title}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="min-h-[36px] min-w-[36px] rounded-lg text-slate-400 hover:text-white hover:bg-white/10 flex items-center justify-center cursor-pointer"
                aria-label={t.close}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs sm:text-sm text-slate-300 leading-relaxed">
              {isInstallable && (
                <div className="p-3.5 rounded-xl bg-[#0f192d] border border-white/12 space-y-2.5">
                  <p className="text-slate-200">{t.directDesc}</p>
                  <button
                    type="button"
                    onClick={() => void install()}
                    className="w-full min-h-[42px] px-4 rounded-xl font-semibold text-slate-950 transition-opacity hover:opacity-90 flex items-center justify-center gap-2 cursor-pointer"
                    style={{ backgroundColor: palette.accentCss }}
                  >
                    <Download className="w-4 h-4" />
                    <span>{t.directInstall}</span>
                  </button>
                </div>
              )}

              <div className="p-3.5 rounded-xl bg-[#0d1424] border border-white/8 space-y-1.5">
                <p className="font-semibold text-white">
                  {isIOS ? t.iosTitle : t.androidTitle}
                </p>
                <p className="text-xs text-slate-300">
                  {isIOS ? t.iosStep : t.androidStep}
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-[#0d1424] border border-white/8 space-y-3">
                <div className="space-y-1">
                  <p className="font-semibold text-white">{t.apkTitle}</p>
                  <p className="text-xs text-slate-300">{t.apkDesc}</p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl()}
                    className="flex-1 min-h-[40px] px-3 rounded-xl bg-white/8 hover:bg-white/14 border border-white/12 text-xs font-medium text-white flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    {copied ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        <span>{t.copied}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>{t.copyUrl}</span>
                      </>
                    )}
                  </button>
                  <a
                    href={`https://www.pwabuilder.com/?url=${encodeURIComponent(appUrl)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-1 min-h-[40px] px-3 rounded-xl text-xs font-semibold text-slate-950 flex items-center justify-center gap-1.5 whitespace-nowrap"
                    style={{ backgroundColor: palette.accentCss }}
                  >
                    <span>{t.openPwaBuilder}</span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export const OfflineIndicator: React.FC<{ language: AppLanguage }> = ({
  language,
}) => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-xl bg-amber-600/95 border border-amber-400/40 px-3 py-2 text-xs font-medium text-white shadow-lg"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>{COPY[language].offline}</span>
    </div>
  );
};
