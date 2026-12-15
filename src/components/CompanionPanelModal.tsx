import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  LogOut,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Wifi,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import { HOLOGRAM_PALETTES, HologramPaletteId } from '../types';

interface StorageStatusInfo {
  mode: 'firestore' | 'dev_file' | 'unconfigured';
  isProductionReady: boolean;
  healthy: boolean;
  message: string | null;
}

interface SessionResponse {
  configured: boolean;
  missingConfig: string[];
  authenticated: boolean;
  ownerId: string | null;
  csrfToken: string | null;
  protocolVersion: number;
  wsPath: string;
  allowedCapabilities: string[];
  storage: StorageStatusInfo;
}

interface PairingCodeSummary {
  id: string;
  createdAt: string;
  expiresAt: string;
  status: 'active' | 'consumed' | 'expired';
}

interface IssuedPairingCode {
  id: string;
  pairingCode: string;
  createdAt: string;
  expiresAt: string;
}

interface PendingPairingRequest {
  id: string;
  deviceId: string;
  deviceName: string;
  clientVersion: string;
  platform: string;
  requestedCapabilities: string[];
  status: string;
  requestedAt: string;
  expiresAt: string;
  isLiveSocketWaiting: boolean;
}

interface CompanionDeviceItem {
  deviceId: string;
  deviceName: string;
  clientVersion: string;
  platform: string;
  capabilities: string[];
  pairingStatus: 'authorized' | 'revoked';
  connectionStatus: 'connected' | 'disconnected';
  pairedAt: string;
  lastConnectedAt?: string;
  lastSeenAt?: string;
  lastDisconnectedAt?: string;
  revokedAt?: string;
}

interface CompanionStatusPayload {
  protocolVersion: number;
  wsPath: string;
  allowedCapabilities: string[];
  storage: StorageStatusInfo;
  activePairingCodes: PairingCodeSummary[];
  pendingRequests: PendingPairingRequest[];
  devices: CompanionDeviceItem[];
}

interface CompanionPanelModalProps {
  open: boolean;
  paletteId: HologramPaletteId;
  onClose: () => void;
}

function formatDateTime(iso: string | undefined): string {
  if (!iso) return 'Never';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return iso;
  }
}

function formatRemaining(expiresAt: string, nowMs: number): string {
  const diffMs = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'Expired';
  const totalSec = Math.ceil(diffMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export const CompanionPanelModal: React.FC<CompanionPanelModalProps> = ({
  open,
  paletteId,
  onClose,
}) => {
  const palette = HOLOGRAM_PALETTES[paletteId];

  const [loadingSession, setLoadingSession] = useState(false);
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [csrfToken, setCsrfToken] = useState<string | null>(null);

  const [passwordInput, setPasswordInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [statusData, setStatusData] = useState<CompanionStatusPayload | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [generatingCode, setGeneratingCode] = useState(false);
  const [issuedCode, setIssuedCode] = useState<IssuedPairingCode | null>(null);
  const [copiedKey, setCopiedKey] = useState<'code' | 'ws' | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const wsEndpointUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/ws/companion';
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsPath = statusData?.wsPath || session?.wsPath || '/ws/companion';
    return `${proto}//${window.location.host}${wsPath}`;
  }, [session?.wsPath, statusData?.wsPath]);

  const fetchStatus = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch('/api/companion/status', {
        method: 'GET',
        credentials: 'include',
      });
      const data = (await res.json()) as CompanionStatusPayload & {
        error?: string;
        code?: string;
      };
      if (res.status === 401) {
        setSession((prev) => (prev ? { ...prev, authenticated: false, csrfToken: null } : prev));
        setCsrfToken(null);
        setStatusData(null);
        return;
      }
      if (!res.ok) {
        setErrorMsg(data.error || 'Failed to load Local Companion status.');
        return;
      }
      setStatusData(data);
    } catch {
      setErrorMsg('Unable to reach Companion relay status endpoint.');
    } finally {
      setRefreshing(false);
    }
  }, []);

  const loadSession = useCallback(async () => {
    setLoadingSession(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/companion/auth/session', {
        method: 'GET',
        credentials: 'include',
      });
      const data = (await res.json()) as SessionResponse;
      setSession(data);
      setCsrfToken(data.csrfToken ?? null);
      if (data.authenticated) {
        await fetchStatus();
      } else {
        setStatusData(null);
      }
    } catch {
      setErrorMsg('Unable to check Companion authentication session.');
    } finally {
      setLoadingSession(false);
    }
  }, [fetchStatus]);

  useEffect(() => {
    if (!open) return;
    setSuccessMsg(null);
    void loadSession();
  }, [open, loadSession]);

  // Live countdown ticker while modal is open
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  // Clear issued one-time code once it expires
  useEffect(() => {
    if (!issuedCode) return;
    if (nowMs >= Date.parse(issuedCode.expiresAt)) {
      setIssuedCode(null);
    }
  }, [issuedCode, nowMs]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput.trim() || authBusy) return;
    setAuthBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/companion/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passwordInput }),
      });
      const data = (await res.json()) as {
        authenticated?: boolean;
        ownerId?: string;
        csrfToken?: string;
        error?: string;
      };
      if (!res.ok || !data.authenticated) {
        setErrorMsg(data.error || 'Authentication failed.');
        return;
      }
      setPasswordInput('');
      setCsrfToken(data.csrfToken ?? null);
      setSession((prev) =>
        prev
          ? {
              ...prev,
              authenticated: true,
              ownerId: data.ownerId ?? prev.ownerId,
              csrfToken: data.csrfToken ?? null,
            }
          : prev,
      );
      await fetchStatus();
    } catch {
      setErrorMsg('Network error during owner sign-in.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    if (!csrfToken || authBusy) return;
    setAuthBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await fetch('/api/companion/auth/logout', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-CSRF-Token': csrfToken },
      });
    } catch {
      // Clear local session state even if network fails
    } finally {
      setCsrfToken(null);
      setIssuedCode(null);
      setStatusData(null);
      setSession((prev) => (prev ? { ...prev, authenticated: false, csrfToken: null } : prev));
      setAuthBusy(false);
    }
  };

  const handleGeneratePairingCode = async () => {
    if (!csrfToken || generatingCode) return;
    setGeneratingCode(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/companion/pairing-codes', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({}),
      });
      const data = (await res.json()) as IssuedPairingCode & { error?: string };
      if (!res.ok || !data.pairingCode) {
        setErrorMsg(data.error || 'Could not generate pairing code.');
        return;
      }
      setIssuedCode(data);
      setSuccessMsg('One-time pairing code generated (valid for 5 minutes).');
      await fetchStatus();
    } catch {
      setErrorMsg('Network error generating pairing code.');
    } finally {
      setGeneratingCode(false);
    }
  };

  const handleApproveRequest = async (requestId: string) => {
    if (!csrfToken || actionBusyId) return;
    setActionBusyId(requestId);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(
        `/api/companion/requests/${encodeURIComponent(requestId)}/approve`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken,
          },
          body: JSON.stringify({}),
        },
      );
      const data = (await res.json()) as { device?: CompanionDeviceItem; error?: string };
      if (!res.ok) {
        setErrorMsg(data.error || 'Failed to approve Companion device.');
        return;
      }
      setSuccessMsg(
        `Approved ${data.device?.deviceName || 'Companion device'}. Credential delivered directly over WSS.`,
      );
      await fetchStatus();
    } catch {
      setErrorMsg('Network error while approving device.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleRejectRequest = async (requestId: string) => {
    if (!csrfToken || actionBusyId) return;
    setActionBusyId(requestId);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(
        `/api/companion/requests/${encodeURIComponent(requestId)}/reject`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken,
          },
          body: JSON.stringify({ reason: 'REJECTED_BY_OWNER' }),
        },
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error || 'Failed to reject pairing request.');
        return;
      }
      setSuccessMsg('Pairing request rejected.');
      await fetchStatus();
    } catch {
      setErrorMsg('Network error while rejecting pairing request.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleRevokeDevice = async (deviceId: string, deviceName: string) => {
    if (!csrfToken || actionBusyId) return;
    setActionBusyId(deviceId);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(
        `/api/companion/devices/${encodeURIComponent(deviceId)}/revoke`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken,
          },
          body: JSON.stringify({}),
        },
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error || 'Failed to revoke device.');
        return;
      }
      setSuccessMsg(`Revoked ${deviceName}. Any active session has been disconnected.`);
      await fetchStatus();
    } catch {
      setErrorMsg('Network error while revoking device.');
    } finally {
      setActionBusyId(null);
    }
  };

  const copyText = async (value: string, key: 'code' | 'ws') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setErrorMsg('Clipboard copy was blocked by the browser.');
    }
  };

  if (!open) return null;

  const storageInfo = statusData?.storage ?? session?.storage ?? null;
  const authorizedDevices = (statusData?.devices ?? []).filter(
    (d) => d.pairingStatus === 'authorized',
  );
  const revokedDevices = (statusData?.devices ?? []).filter(
    (d) => d.pairingStatus === 'revoked',
  );
  const connectedCount = authorizedDevices.filter(
    (d) => d.connectionStatus === 'connected',
  ).length;
  const pendingRequests = statusData?.pendingRequests ?? [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/80"
      role="dialog"
      aria-modal="true"
      aria-label="EVO Local Companion Management"
    >
      <div className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-2xl bg-[#070c16] border border-white/12 shadow-2xl shadow-black/90 overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/10 bg-[#0a101d] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border border-white/12"
              style={{ backgroundColor: `${palette.accentCss}1c`, color: palette.accentCss }}
            >
              <Laptop className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-white truncate">
                EVO Local Companion Relay
              </h2>
              <p className="text-xs text-slate-400 truncate">
                Protocol v{session?.protocolVersion ?? 1} · Outbound WSS Pairing &amp; Connection Status
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {session?.authenticated && (
              <>
                <button
                  type="button"
                  onClick={() => void fetchStatus()}
                  disabled={refreshing}
                  className="min-h-[36px] px-3 rounded-lg bg-[#11192a] border border-white/12 hover:border-white/25 text-xs font-medium text-slate-200 hover:text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                  <span>Refresh Status</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  disabled={authBusy}
                  className="min-h-[36px] px-3 rounded-lg bg-[#11192a] border border-white/12 hover:border-rose-400/40 text-xs font-medium text-slate-300 hover:text-rose-200 flex items-center gap-1.5 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Sign Out</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[36px] min-w-[36px] rounded-lg text-slate-400 hover:text-white hover:bg-white/8 flex items-center justify-center cursor-pointer"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* Storage & Deployment Readiness Notice */}
          {storageInfo && !storageInfo.isProductionReady && (
            <div className="p-3.5 rounded-xl bg-amber-950/35 border border-amber-500/35 flex items-start gap-2.5 text-xs text-amber-100">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold text-amber-200">
                  Storage Backend: {storageInfo.mode === 'unconfigured' ? 'Unconfigured (Blocked)' : 'Local Dev File (Non-Production)'}
                </p>
                <p className="text-amber-100/85 leading-relaxed">
                  {storageInfo.message ||
                    'Configure EVO_COMPANION_FIRESTORE_PROJECT_ID and server-side Google Cloud credentials for durable Firestore storage in production.'}
                </p>
              </div>
            </div>
          )}

          {/* Error / Success Banners */}
          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/35 text-xs text-rose-100 flex items-center justify-between gap-2">
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                className="text-rose-300 hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {successMsg && (
            <div className="p-3 rounded-xl bg-emerald-950/45 border border-emerald-500/35 text-xs text-emerald-100 flex items-center justify-between gap-2">
              <span className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                {successMsg}
              </span>
              <button
                type="button"
                onClick={() => setSuccessMsg(null)}
                className="text-emerald-300 hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {loadingSession && !session ? (
            <div className="py-12 flex flex-col items-center justify-center gap-3 text-slate-400 text-sm">
              <Loader2 className="w-6 h-6 animate-spin" />
              <span>Checking Companion Relay security configuration...</span>
            </div>
          ) : session && !session.configured ? (
            /* Fail-Closed Unconfigured State */
            <div className="p-5 rounded-xl bg-[#0c1322] border border-rose-500/35 space-y-3">
              <div className="flex items-center gap-2.5 text-rose-200">
                <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0" />
                <h3 className="text-sm font-semibold">
                  Owner Authentication Secrets Not Configured
                </h3>
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                Companion pairing and device administration are locked fail-closed until the
                required server-side environment secrets are configured. No bypass or default
                password is permitted.
              </p>
              <div className="p-3 rounded-lg bg-[#070b13] border border-white/10 font-mono text-xs text-slate-200 space-y-1">
                {session.missingConfig.map((item) => (
                  <div key={item} className="flex items-center gap-2">
                    <span className="text-rose-400">MISSING</span>
                    <span>{item}</span>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-slate-400">
                Set these secrets in your Cloud Run / server environment and reload this panel.
              </p>
            </div>
          ) : !session?.authenticated ? (
            /* Owner Sign-In Form */
            <form
              onSubmit={(e) => void handleLogin(e)}
              className="p-5 rounded-xl bg-[#0c1322] border border-white/10 space-y-4 max-w-md mx-auto my-4"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-[#131d33] border border-white/12 flex items-center justify-center text-slate-200">
                  <Lock className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-white">Owner Authentication</h3>
                  <p className="text-xs text-slate-400">
                    Sign in to issue pairing codes and approve Windows Local Companions.
                  </p>
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="evo-companion-password"
                  className="block text-xs font-medium text-slate-300"
                >
                  Owner Password
                </label>
                <input
                  id="evo-companion-password"
                  type="password"
                  autoComplete="current-password"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="Enter configured server owner password"
                  className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#070b13] border border-white/15 focus:border-white/35 focus:outline-none text-sm text-white placeholder:text-slate-500"
                  required
                />
              </div>

              <button
                type="submit"
                disabled={authBusy || !passwordInput.trim()}
                style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                className="w-full min-h-[42px] rounded-xl text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                {authBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <ShieldCheck className="w-4 h-4" />
                )}
                <span>{authBusy ? 'Verifying...' : 'Sign In as Owner'}</span>
              </button>
            </form>
          ) : (
            /* Authenticated Owner Management Dashboard */
            <div className="space-y-5">
              {/* Overview Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3.5 rounded-xl bg-[#0c1322] border border-white/10">
                  <p className="text-[11px] font-medium text-slate-400">Companion Status</p>
                  <div className="mt-1.5 flex items-center gap-2">
                    {connectedCount > 0 ? (
                      <Wifi className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <WifiOff className="w-4 h-4 text-slate-400 shrink-0" />
                    )}
                    <span className="text-sm font-semibold text-white">
                      {connectedCount > 0
                        ? `${connectedCount} Connected`
                        : 'No Active Connection'}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl bg-[#0c1322] border border-white/10">
                  <p className="text-[11px] font-medium text-slate-400">Authorized Devices</p>
                  <p className="mt-1.5 text-sm font-semibold text-white">
                    {authorizedDevices.length} Authorized · {pendingRequests.length} Pending
                  </p>
                </div>

                <div className="p-3.5 rounded-xl bg-[#0c1322] border border-white/10">
                  <p className="text-[11px] font-medium text-slate-400">Relay Capability Scope</p>
                  <p className="mt-1.5 text-xs font-mono text-slate-200">
                    {(statusData?.allowedCapabilities ?? ['connection_status']).join(', ')}
                  </p>
                </div>
              </div>

              {/* Relay Endpoint + One-Time Pairing Code Generator */}
              <div className="p-4 rounded-xl bg-[#0c1322] border border-white/10 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-white">
                      Pair a Windows Local Companion
                    </h3>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Single-use pairing codes expire in 5 minutes and always require manual
                      approval below.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleGeneratePairingCode()}
                    disabled={generatingCode}
                    style={{ backgroundColor: palette.accentCss, color: '#030712' }}
                    className="min-h-[38px] px-4 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-60 shrink-0"
                  >
                    {generatingCode ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <KeyRound className="w-3.5 h-3.5" />
                    )}
                    <span>Generate Pairing Code</span>
                  </button>
                </div>

                {/* WSS Endpoint URL */}
                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#070b13] border border-white/10">
                  <div className="min-w-0">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400 block">
                      Cloud Relay Endpoint
                    </span>
                    <code className="text-xs text-slate-200 break-all">{wsEndpointUrl}</code>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyText(wsEndpointUrl, 'ws')}
                    className="min-h-[32px] px-2.5 rounded-lg bg-[#11192a] border border-white/12 text-xs text-slate-200 hover:text-white flex items-center gap-1.5 shrink-0 cursor-pointer"
                  >
                    {copiedKey === 'ws' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedKey === 'ws' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>

                {/* Newly Issued Pairing Code Reveal */}
                {issuedCode && (
                  <div className="p-3.5 rounded-xl bg-[#081223] border border-sky-400/35 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-[11px] font-medium text-sky-300">
                        One-Time Pairing Code (shown once)
                      </p>
                      <p className="mt-1 font-mono text-xl font-bold tracking-widest text-white">
                        {issuedCode.pairingCode}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-300 flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-sky-300" />
                        <span>
                          Expires in {formatRemaining(issuedCode.expiresAt, nowMs)} (at{' '}
                          {formatDateTime(issuedCode.expiresAt)})
                        </span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyText(issuedCode.pairingCode, 'code')}
                      className="min-h-[36px] px-3 rounded-lg bg-slate-100 text-slate-950 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      {copiedKey === 'code' ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === 'code' ? 'Copied Code' : 'Copy Code'}</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Pending Pairing Requests (Manual Approval Gate) */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    Pending Pairing Requests ({pendingRequests.length})
                  </h3>
                </div>

                {pendingRequests.length === 0 ? (
                  <div className="p-4 rounded-xl bg-[#0b111e] border border-white/8 text-xs text-slate-400">
                    No incoming pairing requests waiting for approval.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {pendingRequests.map((reqItem) => {
                      const busy = actionBusyId === reqItem.id;
                      return (
                        <div
                          key={reqItem.id}
                          className="p-4 rounded-xl bg-[#0e172a] border border-sky-400/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="space-y-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-white">
                                {reqItem.deviceName}
                              </span>
                              <span className="px-2 py-0.5 rounded-md bg-sky-500/15 border border-sky-400/30 text-[11px] text-sky-200">
                                Pending Manual Approval
                              </span>
                              {reqItem.isLiveSocketWaiting && (
                                <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-400/30 text-[11px] text-emerald-200">
                                  Live WSS Waiting
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-300 font-mono truncate">
                              ID: {reqItem.deviceId}
                            </p>
                            <p className="text-[11px] text-slate-400">
                              Client v{reqItem.clientVersion} · {reqItem.platform} · Expires in{' '}
                              {formatRemaining(reqItem.expiresAt, nowMs)}
                            </p>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleApproveRequest(reqItem.id)}
                              disabled={busy}
                              className="min-h-[36px] px-3.5 rounded-lg bg-emerald-400 hover:bg-emerald-300 text-slate-950 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                            >
                              {busy ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <CheckCircle2 className="w-3.5 h-3.5" />
                              )}
                              <span>Approve Device</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRejectRequest(reqItem.id)}
                              disabled={busy}
                              className="min-h-[36px] px-3 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-200 text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              <span>Reject Device</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Authorized Companion Devices */}
              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Authorized Devices ({authorizedDevices.length})
                </h3>

                {authorizedDevices.length === 0 ? (
                  <div className="p-4 rounded-xl bg-[#0b111e] border border-white/8 text-xs text-slate-400">
                    No authorized Companion devices yet. Generate a pairing code and connect from
                    EVO Local Companion on Windows.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {authorizedDevices.map((dev) => {
                      const online = dev.connectionStatus === 'connected';
                      const busy = actionBusyId === dev.deviceId;
                      return (
                        <div
                          key={dev.deviceId}
                          className="p-4 rounded-xl bg-[#0c1322] border border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="space-y-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span
                                className={`w-2 h-2 rounded-full shrink-0 ${
                                  online ? 'bg-emerald-400' : 'bg-slate-500'
                                }`}
                              />
                              <span className="text-sm font-semibold text-white">
                                {dev.deviceName}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-md text-[11px] font-medium border ${
                                  online
                                    ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200'
                                    : 'bg-slate-800 border-white/10 text-slate-300'
                                }`}
                              >
                                {online ? 'Connected' : 'Disconnected'}
                              </span>
                              <span className="px-2 py-0.5 rounded-md bg-white/5 border border-white/10 text-[11px] text-slate-300">
                                Pairing: {dev.pairingStatus}
                              </span>
                            </div>

                            <p className="text-xs font-mono text-slate-300 truncate">
                              Device ID: {dev.deviceId}
                            </p>
                            <p className="text-[11px] text-slate-400">
                              Client v{dev.clientVersion} · {dev.platform} · Capabilities:{' '}
                              <span className="font-mono text-slate-300">
                                {dev.capabilities.join(', ')}
                              </span>
                            </p>
                            <p className="text-[11px] text-slate-400">
                              Last connected: {formatDateTime(dev.lastConnectedAt)} · Last seen:{' '}
                              {formatDateTime(dev.lastSeenAt)}
                            </p>
                          </div>

                          <button
                            type="button"
                            onClick={() => void handleRevokeDevice(dev.deviceId, dev.deviceName)}
                            disabled={busy}
                            className="min-h-[36px] px-3.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-200 text-xs font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-60"
                          >
                            {busy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <ShieldOff className="w-3.5 h-3.5" />
                            )}
                            <span>Revoke Device</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Revoked Devices Audit List */}
              {revokedDevices.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Revoked Devices ({revokedDevices.length})
                  </h3>
                  <div className="space-y-2">
                    {revokedDevices.map((dev) => (
                      <div
                        key={dev.deviceId}
                        className="p-3 rounded-xl bg-[#090e19] border border-white/8 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400"
                      >
                        <div className="min-w-0">
                          <span className="font-medium text-slate-300">{dev.deviceName}</span>{' '}
                          <span className="font-mono text-[11px]">({dev.deviceId})</span>
                        </div>
                        <div className="text-[11px] text-rose-300/80">
                          Revoked {formatDateTime(dev.revokedAt)}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
