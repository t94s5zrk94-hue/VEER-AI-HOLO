import crypto from 'crypto';
import type { SealedCredentialEnvelope } from './types.ts';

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

// ============================================================================
// Distributed Replay Key Hashing & Ephemeral Cross-Instance Credential Sealing
// ============================================================================

/**
 * Deterministic keyed HMAC-SHA256 document ID for distributed message replay
 * deduplication, scoped strictly to protocol version and device/client identity.
 */
export function hashReplayId(
  protocolVersion: number,
  scope: string,
  messageId: string,
  serverSecret: string,
): string {
  const normalizedScope = scope.trim();
  const normalizedMessageId = messageId.trim();
  const digest = crypto
    .createHmac('sha256', `evo-companion-replay-v${protocolVersion}:${serverSecret}`)
    .update(`${normalizedScope}\0${normalizedMessageId}`)
    .digest('hex');
  return `replay_v${protocolVersion}_${digest}`;
}

export interface EphemeralPairingKeyPair {
  publicKeySpkiB64: string;
  privateKey: crypto.KeyObject;
}

/**
 * Generates an ephemeral, single-use X25519 key pair held strictly in the
 * holding instance's volatile memory for the lifetime of a single pending
 * pairing WebSocket connection. Never persisted.
 */
export function generateEphemeralPairingKeyPair(): EphemeralPairingKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  return {
    publicKeySpkiB64: Buffer.from(spkiDer).toString('base64url'),
    privateKey,
  };
}

export interface PairingSealContext {
  requestId: string;
  deviceId: string;
  ownerId: string;
  targetInstanceId: string;
  targetConnectionId: string;
}

function buildPairingSealAad(context: PairingSealContext): Buffer {
  return Buffer.from(
    [
      'evo-companion-pair-seal-v1',
      context.requestId,
      context.deviceId,
      context.ownerId,
      context.targetInstanceId,
      context.targetConnectionId,
    ].join('|'),
    'utf-8',
  );
}

function deriveSealAesKey(
  sharedSecret: Buffer,
  salt: Buffer,
  aad: Buffer,
  serverSecret: string,
): Buffer {
  const domainBinding = crypto
    .createHmac('sha256', `evo-companion-pair-seal-key-v1:${serverSecret}`)
    .update(aad)
    .digest();
  const ikm = Buffer.concat([sharedSecret, domainBinding]);
  const derived = crypto.hkdfSync('sha256', ikm, salt, aad, 32);
  return Buffer.from(derived);
}

/**
 * Seals a freshly generated raw device credential for cross-instance delivery
 * to the exact pending WebSocket connection holding the recipient X25519
 * private key. Plaintext credentials are NEVER written to Firestore.
 */
export function sealDeviceCredential(
  rawCredential: string,
  recipientPublicKeySpkiB64: string,
  context: PairingSealContext,
  serverSecret: string,
): SealedCredentialEnvelope {
  if (!rawCredential || !recipientPublicKeySpkiB64 || !serverSecret) {
    throw new Error('Missing required parameters for credential sealing.');
  }

  const recipientPubDer = Buffer.from(recipientPublicKeySpkiB64, 'base64url');
  const recipientPublicKey = crypto.createPublicKey({
    key: recipientPubDer,
    type: 'spki',
    format: 'der',
  });
  if (recipientPublicKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Recipient pairing delivery key must be X25519.');
  }

  const sender = crypto.generateKeyPairSync('x25519');
  const senderPublicKeySpkiB64 = Buffer.from(
    sender.publicKey.export({ type: 'spki', format: 'der' }),
  ).toString('base64url');

  const sharedSecret = crypto.diffieHellman({
    privateKey: sender.privateKey,
    publicKey: recipientPublicKey,
  });

  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const aad = buildPairingSealAad(context);
  const aesKey = deriveSealAesKey(sharedSecret, salt, aad, serverSecret);

  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify({ deviceCredential: rawCredential }), 'utf-8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Zero sensitive ephemeral buffers after sealing
  sharedSecret.fill(0);
  aesKey.fill(0);
  plaintext.fill(0);

  return {
    algorithm: 'X25519-HKDF-SHA256-AES-256-GCM',
    senderPublicKey: senderPublicKeySpkiB64,
    salt: salt.toString('base64url'),
    iv: iv.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    authTag: authTag.toString('base64url'),
  };
}

/**
 * Unseals a cross-instance credential envelope using the holding socket's
 * ephemeral X25519 private key. Returns null on any integrity, context, or
 * key verification failure (fail closed).
 */
export function unsealDeviceCredential(
  envelope: SealedCredentialEnvelope,
  recipientPrivateKey: crypto.KeyObject,
  context: PairingSealContext,
  serverSecret: string,
): string | null {
  if (
    !envelope ||
    envelope.algorithm !== 'X25519-HKDF-SHA256-AES-256-GCM' ||
    !envelope.senderPublicKey ||
    !envelope.salt ||
    !envelope.iv ||
    !envelope.ciphertext ||
    !envelope.authTag ||
    !serverSecret
  ) {
    return null;
  }

  try {
    if (recipientPrivateKey.asymmetricKeyType !== 'x25519') {
      return null;
    }
    const senderPublicKey = crypto.createPublicKey({
      key: Buffer.from(envelope.senderPublicKey, 'base64url'),
      type: 'spki',
      format: 'der',
    });
    if (senderPublicKey.asymmetricKeyType !== 'x25519') {
      return null;
    }

    const salt = Buffer.from(envelope.salt, 'base64url');
    const iv = Buffer.from(envelope.iv, 'base64url');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
    const authTag = Buffer.from(envelope.authTag, 'base64url');
    if (salt.length !== 32 || iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
      return null;
    }

    const sharedSecret = crypto.diffieHellman({
      privateKey: recipientPrivateKey,
      publicKey: senderPublicKey,
    });
    const aad = buildPairingSealAad(context);
    const aesKey = deriveSealAesKey(sharedSecret, salt, aad, serverSecret);

    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    sharedSecret.fill(0);
    aesKey.fill(0);

    const parsed = JSON.parse(plaintext.toString('utf-8')) as { deviceCredential?: unknown };
    plaintext.fill(0);

    if (
      typeof parsed.deviceCredential !== 'string' ||
      !parsed.deviceCredential.startsWith('evo_dev_') ||
      parsed.deviceCredential.length < 32
    ) {
      return null;
    }
    return parsed.deviceCredential;
  } catch {
    return null;
  }
}
