import crypto from 'crypto';
import type { IncomingMessage } from 'http';
import net from 'net';
import type { NextFunction, Request, Response } from 'express';
import {
  computeCsrfToken,
  hashSessionId,
  signSessionToken,
  verifyAdminPassword,
  verifyCsrfToken,
  verifySessionToken,
  type AdminSessionClaims,
} from './crypto.ts';
import { DistributedRateLimiter, type RateLimitPolicy } from './rateLimiter.ts';
import { CompanionStorageUnavailableError } from './store.ts';
import {
  FIRESTORE_TTL_SAFETY_BUFFER_MS,
  type CompanionStore,
  type RevokedSessionRecord,
} from './types.ts';

export const COMPANION_SESSION_COOKIE = 'evo_companion_session';
export const COMPANION_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
export const MIN_SESSION_SECRET_LENGTH = 32;

export type TrustProxyFn = (addr: string, hopIndex: number) => boolean;
export type TrustProxyConfig = number | boolean | TrustProxyFn;

export interface CompanionAuthConfig {
  configured: boolean;
  missingVars: string[];
  adminPassword: string;
  sessionSecret: string;
  ownerId: string;
  isProduction: boolean;
}

export function getCompanionAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): CompanionAuthConfig {
  const adminPassword = env.EVO_COMPANION_ADMIN_PASSWORD ?? '';
  const sessionSecret = env.EVO_COMPANION_SESSION_SECRET ?? '';
  const ownerId = env.EVO_COMPANION_OWNER_ID?.trim() || 'owner';
  const isProduction = env.NODE_ENV === 'production';

  const missingVars: string[] = [];
  if (!adminPassword || adminPassword.trim().length === 0) {
    missingVars.push('EVO_COMPANION_ADMIN_PASSWORD');
  }
  if (!sessionSecret || sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    missingVars.push('EVO_COMPANION_SESSION_SECRET (min 32 chars)');
  }

  return {
    configured: missingVars.length === 0,
    missingVars,
    adminPassword,
    sessionSecret,
    ownerId,
    isProduction,
  };
}

/**
 * Determine the trusted proxy hop count from validated deployment assumptions:
 * - Explicit EVO_COMPANION_TRUST_PROXY_HOPS overrides (0..10; invalid fails closed to 0).
 * - Google Cloud Run (K_SERVICE set or NODE_ENV=production) places exactly 1 trusted
 *   reverse proxy hop (Google Front End) in front of the container.
 * - Direct local HTTP development has 0 trusted proxies so client forwarded headers are ignored.
 */
export function resolveTrustProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.EVO_COMPANION_TRUST_PROXY_HOPS?.trim();
  if (raw !== undefined && raw !== '') {
    if (raw === 'false' || raw === '0') return 0;
    if (/^\d+$/.test(raw)) {
      const parsed = Number.parseInt(raw, 10);
      if (parsed >= 0 && parsed <= 10) {
        return parsed;
      }
    }
    return 0;
  }

  if (env.NODE_ENV === 'production' || Boolean(env.K_SERVICE?.trim())) {
    return 1;
  }
  return 0;
}

export function compileTrustProxyFn(config: TrustProxyConfig): TrustProxyFn {
  if (typeof config === 'function') {
    return config;
  }
  if (typeof config === 'boolean') {
    return () => config;
  }
  if (typeof config === 'number' && Number.isInteger(config) && config > 0) {
    return (_addr: string, hopIndex: number) => hopIndex < config;
  }
  return () => false;
}

export function normalizeIpAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (net.isIP(trimmed) === 0) return null;

  // Normalize IPv4-mapped IPv6 addresses (e.g. ::ffff:203.0.113.5 -> 203.0.113.5)
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) {
      return mapped;
    }
  }
  return lower;
}

function parseHeaderTokens(header: string | string[] | undefined): string[] {
  if (typeof header === 'string') {
    return header
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  if (Array.isArray(header)) {
    return header
      .flatMap((entry) => (typeof entry === 'string' ? entry.split(',') : []))
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return [];
}

/**
 * Resolve client IP from a raw HTTP/WebSocket IncomingMessage using the exact same
 * right-to-left trusted-proxy hop resolution model as Express's `trust proxy`.
 * Never trusts leftmost client-supplied X-Forwarded-For values, and rejects malformed IPs.
 */
export function resolveClientIpFromIncomingMessage(
  req: IncomingMessage,
  trustProxy: TrustProxyConfig = resolveTrustProxyHops(),
): string {
  const rawSocketAddr = req.socket?.remoteAddress;
  const normalizedSocketAddr = normalizeIpAddress(rawSocketAddr);
  if (!normalizedSocketAddr || !rawSocketAddr) {
    return 'unknown';
  }

  const trustFn = compileTrustProxyFn(trustProxy);
  if (!trustFn(rawSocketAddr, 0)) {
    return normalizedSocketAddr;
  }

  const xffTokens = parseHeaderTokens(req.headers['x-forwarded-for']);
  if (xffTokens.length === 0) {
    return normalizedSocketAddr;
  }

  // Build right-to-left chain: [socketPeer, rightmostXff, ..., leftmostXff]
  // Matching Express/proxy-addr semantics while rejecting malformed hops safely.
  let currentIp = normalizedSocketAddr;
  let hopIndex = 0;

  for (let i = xffTokens.length - 1; i >= 0; i--) {
    const nextToken = xffTokens[i];
    const normalizedNext = normalizeIpAddress(nextToken);
    if (!normalizedNext) {
      // Malformed header at a trusted hop boundary: fail closed to the last verified IP
      // (or socket address) without walking into attacker-controlled entries.
      return normalizedSocketAddr;
    }

    currentIp = normalizedNext;
    hopIndex += 1;

    if (!trustFn(nextToken, hopIndex)) {
      break;
    }
  }

  return currentIp;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

function isRemoteProxyTrusted(req: Request): boolean {
  const trustFn = req.app?.get?.('trust proxy fn') as TrustProxyFn | undefined;
  const remoteAddress = req.socket?.remoteAddress;
  if (typeof trustFn !== 'function' || !remoteAddress) {
    return false;
  }
  return Boolean(trustFn(remoteAddress, 0));
}

/**
 * Determine whether the request arrived over HTTPS using Express's trusted-proxy-aware
 * `req.secure` signal. Never blindly trusts an arbitrary X-Forwarded-Proto header.
 */
export function isHttpsRequest(req: Request): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) {
    return true;
  }
  if (!req.secure) {
    return false;
  }
  // Defense-in-depth: if X-Forwarded-Proto contains multiple comma-separated values
  // (e.g. client spoofed "https" and proxy appended ", http"), verify the rightmost
  // token supplied by the closest trusted proxy is strictly "https".
  const protoTokens = parseHeaderTokens(req.headers['x-forwarded-proto']);
  if (protoTokens.length > 0) {
    const proxyProto = protoTokens[protoTokens.length - 1]?.toLowerCase();
    return proxyProto === 'https';
  }
  return true;
}

/**
 * Resolve the client IP for an Express request using Express's trusted proxy-aware
 * `req.ip`, validating IP syntax and falling back safely to the socket address.
 */
export function getClientIp(req: Request): string {
  const expressIp = normalizeIpAddress(req.ip);
  if (expressIp) {
    return expressIp;
  }
  return normalizeIpAddress(req.socket?.remoteAddress) ?? 'unknown';
}

function isSameOriginOrAllowed(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    // Non-browser clients (e.g. curl/tests) or same-origin requests without Origin header
    return true;
  }
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const trustedForwardedHosts = isRemoteProxyTrusted(req)
      ? parseHeaderTokens(req.headers['x-forwarded-host'])
      : [];
    const forwardedHost =
      trustedForwardedHosts.length > 0
        ? trustedForwardedHosts[trustedForwardedHosts.length - 1]
        : '';
    const requestHost = (forwardedHost || req.headers.host || '').toLowerCase();
    if (requestHost && originHost === requestHost) {
      return true;
    }
    const appUrl = process.env.APP_URL?.trim();
    if (appUrl) {
      const configuredHost = new URL(appUrl).host.toLowerCase();
      if (originHost === configuredHost) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export interface CompanionAdminRequest extends Request {
  companionSession?: AdminSessionClaims;
}

export interface CompanionAuthControllerOptions {
  store: CompanionStore;
  authConfig?: CompanionAuthConfig;
  loginLimiter?: DistributedRateLimiter;
  loginRateLimit?: RateLimitPolicy;
  nowFn?: () => number;
}

export class CompanionAuthController {
  public readonly config: CompanionAuthConfig;
  public readonly loginLimiter: DistributedRateLimiter;
  private readonly store: CompanionStore;
  private readonly nowFn: () => number;

  constructor(options: CompanionAuthControllerOptions) {
    if (!options || !options.store) {
      throw new Error(
        'CompanionAuthController requires a persistent CompanionStore for session revocation and rate limiting.',
      );
    }
    this.store = options.store;
    this.config = options.authConfig ?? getCompanionAuthConfig();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.loginLimiter =
      options.loginLimiter ??
      new DistributedRateLimiter({
        store: this.store,
        scope: 'admin_login',
        maxAttempts: options.loginRateLimit?.maxAttempts ?? 5,
        windowMs: options.loginRateLimit?.windowMs ?? 15 * 60 * 1000,
        keySecret: this.config.sessionSecret,
        nowFn: this.nowFn,
      });
  }

  public async isSessionRevoked(
    claims: Pick<AdminSessionClaims, 'sid' | 'ownerId'>,
  ): Promise<boolean> {
    if (!this.config.configured || !claims.sid || !claims.ownerId) {
      return true;
    }
    const sessionIdHash = hashSessionId(claims.sid, this.config.sessionSecret);
    return this.store.isSessionRevoked(sessionIdHash, claims.ownerId);
  }

  public async revokeSession(claims: AdminSessionClaims): Promise<void> {
    if (!this.config.configured) {
      throw new CompanionStorageUnavailableError(
        'Companion admin authentication is not configured; cannot persist session revocation.',
      );
    }
    if (!claims.sid || claims.ownerId !== this.config.ownerId) {
      throw new CompanionStorageUnavailableError(
        'Session revocation failed owner validation.',
      );
    }
    const nowMs = this.nowFn();
    const sessionIdHash = hashSessionId(claims.sid, this.config.sessionSecret);
    const expireAtMs = Math.max(claims.exp, nowMs) + FIRESTORE_TTL_SAFETY_BUFFER_MS;
    const record: RevokedSessionRecord = {
      sessionIdHash,
      ownerId: claims.ownerId,
      revokedAt: new Date(nowMs).toISOString(),
      revokedAtMs: nowMs,
      expiresAt: new Date(claims.exp).toISOString(),
      expiresAtMs: claims.exp,
      expireAt: new Date(expireAtMs).toISOString(),
    };
    await this.store.revokeSession(record);
  }

  public async extractValidSession(req: Request): Promise<AdminSessionClaims | null> {
    if (!this.config.configured) return null;
    const cookies = parseCookieHeader(req.headers.cookie);
    const token = cookies[COMPANION_SESSION_COOKIE];
    if (!token) return null;
    const claims = verifySessionToken(token, this.config.sessionSecret, this.nowFn());
    if (!claims) return null;
    if (claims.ownerId !== this.config.ownerId) return null;
    const revoked = await this.isSessionRevoked(claims);
    if (revoked) return null;
    return claims;
  }

  public buildSessionCookieHeader(token: string, req: Request): string {
    const maxAgeSec = Math.floor(COMPANION_SESSION_TTL_MS / 1000);
    const secure = this.config.isProduction || isHttpsRequest(req);
    const directives = [
      `${COMPANION_SESSION_COOKIE}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'Path=/api/companion',
      `Max-Age=${maxAgeSec}`,
    ];
    if (secure) {
      directives.push('SameSite=None', 'Secure', 'Partitioned');
    } else {
      directives.push('SameSite=Lax');
    }
    return directives.join('; ');
  }

  public buildClearCookieHeader(req: Request): string {
    const secure = this.config.isProduction || isHttpsRequest(req);
    const directives = [
      `${COMPANION_SESSION_COOKIE}=`,
      'HttpOnly',
      'Path=/api/companion',
      'Max-Age=0',
    ];
    if (secure) {
      directives.push('SameSite=None', 'Secure', 'Partitioned');
    } else {
      directives.push('SameSite=Lax');
    }
    return directives.join('; ');
  }

  public issueSession(req: Request, res: Response): { claims: AdminSessionClaims; csrfToken: string } {
    const now = this.nowFn();
    const claims: AdminSessionClaims = {
      sid: crypto.randomUUID(),
      ownerId: this.config.ownerId,
      iat: now,
      exp: now + COMPANION_SESSION_TTL_MS,
    };
    const token = signSessionToken(claims, this.config.sessionSecret);
    res.setHeader('Set-Cookie', this.buildSessionCookieHeader(token, req));
    const csrfToken = computeCsrfToken(claims.sid, this.config.sessionSecret);
    return { claims, csrfToken };
  }

  public verifyPasswordAttempt(password: string): boolean {
    if (!this.config.configured) return false;
    return verifyAdminPassword(password, this.config.adminPassword);
  }

  public getCsrfTokenForSession(claims: AdminSessionClaims): string {
    return computeCsrfToken(claims.sid, this.config.sessionSecret);
  }

  public requireAdmin = async (
    req: CompanionAdminRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    if (!this.config.configured) {
      res.status(503).json({
        error:
          'Companion admin authentication is not configured on the server. Set EVO_COMPANION_ADMIN_PASSWORD and EVO_COMPANION_SESSION_SECRET (min 32 chars).',
        code: 'CONFIGURATION_REQUIRED',
        missingConfig: this.config.missingVars,
      });
      return;
    }

    if (this.config.isProduction && !isHttpsRequest(req)) {
      res.status(403).json({
        error: 'HTTPS is required for Companion administrative requests in production.',
        code: 'HTTPS_REQUIRED',
      });
      return;
    }

    let claims: AdminSessionClaims | null;
    try {
      claims = await this.extractValidSession(req);
    } catch (err) {
      const message =
        err instanceof CompanionStorageUnavailableError
          ? err.message
          : 'Persistent session revocation storage is unavailable.';
      res.status(503).json({
        error: message,
        code: 'STORAGE_UNAVAILABLE',
      });
      return;
    }

    if (!claims) {
      res.status(401).json({
        error: 'Owner authentication required.',
        code: 'UNAUTHORIZED',
      });
      return;
    }

    // Mutating requests require both Origin validation and session-bound CSRF token
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      if (!isSameOriginOrAllowed(req)) {
        res.status(403).json({
          error: 'Cross-origin request rejected.',
          code: 'INVALID_ORIGIN',
        });
        return;
      }
      const csrfHeader = req.headers['x-csrf-token'];
      const csrfValue = typeof csrfHeader === 'string' ? csrfHeader.trim() : '';
      if (!verifyCsrfToken(csrfValue, claims.sid, this.config.sessionSecret)) {
        res.status(403).json({
          error: 'Invalid or missing CSRF token.',
          code: 'INVALID_CSRF_TOKEN',
        });
        return;
      }
    }

    req.companionSession = claims;
    next();
  };
}
