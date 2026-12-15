import crypto from 'crypto';

// Unambiguous uppercase alphanumeric alphabet (32 symbols = 5 bits/char)
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LENGTH = 12; // 60 bits of cryptographic entropy

export function generatePairingCode(): string {
  const bytes = crypto.randomBytes(PAIRING_CODE_LENGTH);
  let raw = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    raw += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length];
  }
  // Format as XXXX-XXXX-XXXX for readable manual entry on Windows
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizePairingCode(input: string): string {
  return input.trim().toUpperCase().replace(/[\s-]+/g, '');
}

/**
 * Deterministic keyed HMAC-SHA256 hash for pairing code lookup.
 * Uses server-side secret so raw pairing codes are never stored in the database.
 */
export function hashPairingCode(rawCode: string, serverSecret: string): string {
  const normalized = normalizePairingCode(rawCode);
  return crypto
    .createHmac('sha256', `evo-companion-pairing-v1:${serverSecret}`)
    .update(normalized)
    .digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  try {
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length !== bufB.length || bufA.length === 0) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function generateDeviceCredential(): string {
  // 256 bits of cryptographic entropy
  return `evo_dev_${crypto.randomBytes(32).toString('base64url')}`;
}

export function createCredentialVerifier(rawCredential: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(rawCredential, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyCredential(rawCredential: string, storedVerifier: string): boolean {
  if (!rawCredential || !storedVerifier) return false;
  const parts = storedVerifier.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derivedHex = crypto.scryptSync(rawCredential, salt, 64).toString('hex');
    return timingSafeEqualHex(derivedHex, expectedHex);
  } catch {
    return false;
  }
}

/**
 * Constant-time verification of the owner password against configured server secret.
 * Uses scrypt derivation with a fixed domain salt so timing does not leak length or prefix.
 */
export function verifyAdminPassword(candidate: string, configuredSecret: string): boolean {
  if (!candidate || !configuredSecret) return false;
  const domainSalt = 'evo-companion-admin-password-v1';
  const a = crypto.scryptSync(candidate, domainSalt, 32);
  const b = crypto.scryptSync(configuredSecret, domainSalt, 32);
  return crypto.timingSafeEqual(a, b);
}

export interface AdminSessionClaims {
  sid: string;
  ownerId: string;
  iat: number;
  exp: number;
}

export function signSessionToken(
  claims: AdminSessionClaims,
  sessionSecret: string,
): string {
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', `evo-companion-session-v1:${sessionSecret}`)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(
  token: string,
  sessionSecret: string,
  nowMs = Date.now(),
): AdminSessionClaims | null {
  if (!token || !sessionSecret) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);

  const expectedSig = crypto
    .createHmac('sha256', `evo-companion-session-v1:${sessionSecret}`)
    .update(payloadB64)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(actualSig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf-8'),
    ) as Partial<AdminSessionClaims>;
    if (
      typeof parsed.sid !== 'string' ||
      parsed.sid.trim().length === 0 ||
      typeof parsed.ownerId !== 'string' ||
      parsed.ownerId.trim().length === 0 ||
      typeof parsed.iat !== 'number' ||
      !Number.isFinite(parsed.iat) ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= parsed.iat
    ) {
      return null;
    }
    if (nowMs >= parsed.exp) {
      return null;
    }
    return parsed as AdminSessionClaims;
  } catch {
    return null;
  }
}

/**
 * Deterministic keyed HMAC-SHA256 hash of an admin session identifier (sid/jti)
 * so raw session identifiers are never stored in durable revocation records.
 */
export function hashSessionId(sessionId: string, sessionSecret: string): string {
  return crypto
    .createHmac('sha256', `evo-companion-session-revocation-v1:${sessionSecret}`)
    .update(sessionId)
    .digest('hex');
}

/**
 * Deterministic keyed HMAC-SHA256 identifier for distributed rate-limit buckets
 * so raw IP addresses or credential-derived keys are never persisted in Firestore.
 */
export function hashRateLimitKey(
  scope: string,
  identifier: string,
  serverSecret: string,
): string {
  const normalizedScope = scope.trim().toLowerCase();
  const normalizedId = identifier.trim().toLowerCase() || 'unknown';
  const digest = crypto
    .createHmac('sha256', `evo-companion-ratelimit-v1:${serverSecret}`)
    .update(`${normalizedScope}:${normalizedId}`)
    .digest('hex');
  return `${normalizedScope}_${digest}`;
}

export function computeCsrfToken(sessionId: string, sessionSecret: string): string {
  return crypto
    .createHmac('sha256', `evo-companion-csrf-v1:${sessionSecret}`)
    .update(sessionId)
    .digest('base64url');
}

export function verifyCsrfToken(
  candidate: string,
  sessionId: string,
  sessionSecret: string,
): boolean {
  if (!candidate || !sessionId || !sessionSecret) return false;
  const expected = computeCsrfToken(sessionId, sessionSecret);
  const bufA = Buffer.from(candidate, 'utf-8');
  const bufB = Buffer.from(expected, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
