import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AtomicDeviceConnectResult,
  AtomicDeviceConnectUpdate,
  AtomicDeviceDisconnectResult,
  AtomicDeviceRevocationRequest,
  AtomicDeviceRevocationResult,
  AtomicDeviceRevokeResult,
  AtomicPairingApprovalRequest,
  AtomicPairingApprovalResult,
  AtomicPairingDecisionRequest,
  AtomicPairingDecisionResult,
  CompanionCapability,
  CompanionDeviceRecord,
  CompanionStore,
  DeviceConnectionRecord,
  DeviceMetadataUpdate,
  PairingCodeRecord,
  PairingEventRecord,
  PairingRequestRecord,
  PendingSocketStatus,
  RateLimitConsumeRequest,
  RateLimitRecord,
  RateLimitResult,
  RateLimitScope,
  RegisterDeviceConnectionRequest,
  RegisterDeviceConnectionResult,
  ReleaseDeviceConnectionAndMarkDisconnectedRequest,
  RelayInstanceRecord,
  RenewDeviceConnectionLeaseRequest,
  RenewDeviceConnectionLeaseResult,
  ReplayIdRecord,
  RevocationEventCursor,
  RevocationEventRecord,
  RevokedSessionRecord,
  StaleInstanceCursor,
  StorageBackendMode,
  VersionedRecord,
} from './types.ts';
import {
  ALLOWED_COMPANION_CAPABILITIES,
  CONNECTION_TTL_RETENTION_MS,
  EVENT_POLL_QUERY_LIMIT,
  FIRESTORE_REQUEST_TIMEOUT_MS,
  FIRESTORE_TTL_SAFETY_BUFFER_MS,
  INSTANCE_LEASE_SAFETY_BUFFER_MS,
  INSTANCE_TTL_RETENTION_MS,
  MAX_FIRESTORE_REQUEST_TIMEOUT_MS,
  MAX_METADATA_REQUEST_TIMEOUT_MS,
  MAX_OAUTH_TOKEN_REQUEST_TIMEOUT_MS,
  METADATA_REQUEST_TIMEOUT_MS,
  MIN_HTTP_REQUEST_TIMEOUT_MS,
  OAUTH_TOKEN_REQUEST_TIMEOUT_MS,
  STALE_INSTANCE_CLEANUP_LIMIT,
  sanitizeCapabilities,
} from './types.ts';

export interface CompanionStorageUnavailableOptions {
  code?: string;
  isTimeout?: boolean;
  isAmbiguousOutcome?: boolean;
}

export class CompanionStorageUnavailableError extends Error {
  public readonly code: string;
  public readonly isTimeout: boolean;
  public readonly isAmbiguousOutcome: boolean;

  constructor(message: string, options: CompanionStorageUnavailableOptions = {}) {
    super(message);
    this.name = 'CompanionStorageUnavailableError';
    this.code = options.code ?? 'STORAGE_UNAVAILABLE';
    this.isTimeout = Boolean(options.isTimeout);
    this.isAmbiguousOutcome = Boolean(options.isAmbiguousOutcome);
  }
}

// ============================================================================
// Firestore v1 REST Encoding / Decoding Helpers
// ============================================================================

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { timestampValue: string }
  | { referenceValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
  createTime?: string;
  updateTime?: string;
}

class FirestoreTimestampValue {
  public readonly iso: string;
  constructor(iso: string) {
    this.iso = iso;
  }
}

function toFirestoreTimestamp(msOrIso: number | string): FirestoreTimestampValue {
  const parsed = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(parsed)) {
    throw new CompanionStorageUnavailableError('Invalid Firestore TTL timestamp value.');
  }
  return new FirestoreTimestampValue(new Date(parsed).toISOString());
}

function encodeFirestoreValue(value: unknown): FirestoreValue {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }
  if (value instanceof FirestoreTimestampValue) {
    return { timestampValue: value.iso };
  }
  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item) => encodeFirestoreValue(item)),
      },
    };
  }
  if (typeof value === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function encodeFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = encodeFirestoreValue(v);
    }
  }
  return fields;
}

function decodeFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return val.doubleValue;
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('referenceValue' in val) return val.referenceValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values ?? []).map((item) => decodeFirestoreValue(item));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

function decodeFirestoreDoc<T>(doc: FirestoreDocument): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    out[k] = decodeFirestoreValue(v);
  }
  return out as T;
}

async function parseFirestoreError(
  resp: Response,
): Promise<{ grpcStatus: string | null; message: string }> {
  try {
    const text = await resp.text();
    if (!text) return { grpcStatus: null, message: '' };
    const parsed = JSON.parse(text) as {
      error?: { status?: unknown; message?: unknown };
    };
    const grpcStatus =
      typeof parsed?.error?.status === 'string' ? parsed.error.status.toUpperCase() : null;
    const message = typeof parsed?.error?.message === 'string' ? parsed.error.message : '';
    return { grpcStatus, message };
  } catch {
    return { grpcStatus: null, message: '' };
  }
}

/**
 * Strictly classifies Firestore REST v1 concurrency/precondition conflicts.
 * Never treats generic HTTP 400 (e.g. INVALID_ARGUMENT) as a concurrency conflict.
 */
function isFirestoreConcurrencyConflict(
  httpStatus: number,
  grpcStatus: string | null,
): boolean {
  if (httpStatus === 400 && grpcStatus === 'FAILED_PRECONDITION') {
    return true;
  }
  if (
    httpStatus === 409 &&
    (grpcStatus === 'ABORTED' ||
      grpcStatus === 'ALREADY_EXISTS' ||
      grpcStatus === 'FAILED_PRECONDITION')
  ) {
    return true;
  }
  return false;
}

const SESSION_HASH_REGEX = /^[a-f0-9]{64}$/;
const RATE_LIMIT_KEY_REGEX = /^(admin_login|pair_request|device_auth)_[a-f0-9]{64}$/;
const REPLAY_KEY_REGEX = /^replay_v\d+_[a-f0-9]{64}$/;
const IDENTIFIER_REGEX = /^[A-Za-z0-9._:-]{4,128}$/;
const CREDENTIAL_VERIFIER_PREFIX = 'scrypt$';
const RAW_CREDENTIAL_PREFIX = 'evo_dev_';
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 12;
const DEFAULT_RETRY_BACKOFF_BASE_MS = 8;
const MAX_DEV_PRUNE_PER_WRITE = 50;

type ValidatedAtomicPairingApproval =
  | {
      ok: true;
      expireAtMs: number;
      sanitizedRequest: PairingRequestRecord;
      sanitizedDevice: CompanionDeviceRecord;
      sanitizedEvent: PairingEventRecord;
    }
  | {
      ok: false;
      reason: 'INVALID_INPUT' | 'EXPIRED';
    };

function containsRawDeviceCredential(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.includes(RAW_CREDENTIAL_PREFIX);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsRawDeviceCredential(item));
  }
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) =>
      containsRawDeviceCredential(v),
    );
  }
  return false;
}

function validateAtomicPairingApprovalRequest(
  request: AtomicPairingApprovalRequest,
): ValidatedAtomicPairingApproval {
  if (
    !request ||
    !IDENTIFIER_REGEX.test(request.requestId) ||
    !IDENTIFIER_REGEX.test(request.deviceId) ||
    typeof request.ownerId !== 'string' ||
    !request.ownerId.trim() ||
    typeof request.expectedRequestUpdateTime !== 'string' ||
    !request.expectedRequestUpdateTime.trim() ||
    typeof request.approvedAt !== 'string' ||
    !Number.isFinite(Date.parse(request.approvedAt)) ||
    !Number.isFinite(request.nowMs) ||
    !request.devicePrecondition ||
    (request.devicePrecondition.mode !== 'create' &&
      (request.devicePrecondition.mode !== 'update' ||
        typeof request.devicePrecondition.expectedUpdateTime !== 'string' ||
        !request.devicePrecondition.expectedUpdateTime.trim()))
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const reqRec = request.updatedRequest;
  const devRec = request.deviceRecord;
  const evRec = request.pairingEvent;
  if (!reqRec || !devRec || !evRec) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const reqExpiresAtMs = Date.parse(reqRec.expiresAt);
  if (!Number.isFinite(reqExpiresAtMs)) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }
  if (request.nowMs >= reqExpiresAtMs) {
    return { ok: false, reason: 'EXPIRED' };
  }

  if (
    reqRec.id !== request.requestId ||
    reqRec.deviceId !== request.deviceId ||
    reqRec.ownerId !== request.ownerId ||
    reqRec.status !== 'approved' ||
    reqRec.decidedAt !== request.approvedAt ||
    reqRec.decidedBy !== request.ownerId ||
    reqRec.socketStatus !== 'connected' ||
    typeof reqRec.holderInstanceId !== 'string' ||
    !IDENTIFIER_REGEX.test(reqRec.holderInstanceId) ||
    typeof reqRec.pendingConnectionId !== 'string' ||
    !IDENTIFIER_REGEX.test(reqRec.pendingConnectionId) ||
    typeof reqRec.deliveryPublicKey !== 'string' ||
    reqRec.deliveryPublicKey.trim().length === 0
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  if (
    devRec.deviceId !== request.deviceId ||
    devRec.ownerId !== request.ownerId ||
    devRec.pairingStatus !== 'authorized' ||
    devRec.pairedAt !== request.approvedAt ||
    typeof devRec.credentialVerifier !== 'string' ||
    !devRec.credentialVerifier.startsWith(CREDENTIAL_VERIFIER_PREFIX) ||
    devRec.credentialVerifier.includes(RAW_CREDENTIAL_PREFIX)
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const sealed = evRec.sealedCredential;
  const evExpireAtMs = Date.parse(evRec.expireAt);
  if (
    !IDENTIFIER_REGEX.test(evRec.eventId) ||
    evRec.requestId !== request.requestId ||
    evRec.deviceId !== request.deviceId ||
    evRec.ownerId !== request.ownerId ||
    evRec.targetInstanceId !== reqRec.holderInstanceId ||
    evRec.targetConnectionId !== reqRec.pendingConnectionId ||
    evRec.eventType !== 'approved' ||
    evRec.decidedAt !== request.approvedAt ||
    evRec.consumed !== false ||
    !Number.isFinite(evRec.createdAtMs) ||
    !Number.isFinite(evRec.expiresAtMs) ||
    !Number.isFinite(evExpireAtMs) ||
    evExpireAtMs < evRec.expiresAtMs ||
    !sealed ||
    sealed.algorithm !== 'X25519-HKDF-SHA256-AES-256-GCM' ||
    !sealed.senderPublicKey ||
    !sealed.salt ||
    !sealed.iv ||
    !sealed.ciphertext ||
    !sealed.authTag
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  if (
    containsRawDeviceCredential(reqRec) ||
    containsRawDeviceCredential(devRec) ||
    containsRawDeviceCredential(evRec)
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const sanitizedRequest: PairingRequestRecord = {
    ...reqRec,
    requestedCapabilities: sanitizeCapabilities(reqRec.requestedCapabilities),
  };
  const sanitizedDevice: CompanionDeviceRecord = {
    ...devRec,
    capabilities: sanitizeCapabilities(devRec.capabilities),
  };
  const sanitizedEvent: PairingEventRecord = {
    ...evRec,
    capabilities: sanitizeCapabilities(evRec.capabilities),
    sealedCredential: { ...sealed },
  };

  return {
    ok: true,
    expireAtMs: evExpireAtMs,
    sanitizedRequest,
    sanitizedDevice,
    sanitizedEvent,
  };
}

type ValidatedAtomicDeviceRevocation =
  | {
      ok: true;
      eventExpireAtMs: number;
      connectionExpireAtMs: number | null;
      sanitizedDevice: CompanionDeviceRecord;
      sanitizedConnection: DeviceConnectionRecord | null;
      sanitizedEvent: RevocationEventRecord;
    }
  | {
      ok: false;
      reason: 'INVALID_INPUT';
    };

function validateAtomicDeviceRevocationRequest(
  request: AtomicDeviceRevocationRequest,
): ValidatedAtomicDeviceRevocation {
  if (
    !request ||
    !IDENTIFIER_REGEX.test(request.deviceId) ||
    typeof request.ownerId !== 'string' ||
    !request.ownerId.trim() ||
    typeof request.expectedDeviceUpdateTime !== 'string' ||
    !request.expectedDeviceUpdateTime.trim() ||
    typeof request.revokedAt !== 'string' ||
    !Number.isFinite(Date.parse(request.revokedAt)) ||
    !Number.isFinite(request.nowMs)
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const devRec = request.updatedDevice;
  const evRec = request.revocationEvent;
  if (!devRec || !evRec) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  if (
    devRec.deviceId !== request.deviceId ||
    devRec.ownerId !== request.ownerId ||
    devRec.pairingStatus !== 'revoked' ||
    devRec.connectionStatus !== 'disconnected' ||
    typeof devRec.revokedAt !== 'string' ||
    !Number.isFinite(Date.parse(devRec.revokedAt)) ||
    devRec.revokedBy !== request.ownerId ||
    devRec.revocationEventId !== evRec.eventId ||
    typeof devRec.credentialVerifier !== 'string' ||
    !devRec.credentialVerifier.startsWith(CREDENTIAL_VERIFIER_PREFIX) ||
    devRec.credentialVerifier.includes(RAW_CREDENTIAL_PREFIX)
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const eventExpireAtMs = Date.parse(evRec.expireAt);
  if (
    !IDENTIFIER_REGEX.test(evRec.eventId) ||
    evRec.deviceId !== request.deviceId ||
    evRec.ownerId !== request.ownerId ||
    evRec.revokedBy !== request.ownerId ||
    evRec.revokedAt !== devRec.revokedAt ||
    typeof evRec.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(evRec.createdAt)) ||
    !Number.isSafeInteger(evRec.createdAtMs) ||
    evRec.createdAtMs < 0 ||
    !Number.isFinite(eventExpireAtMs) ||
    eventExpireAtMs <= evRec.createdAtMs
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  let sanitizedConnection: DeviceConnectionRecord | null = null;
  let connectionExpireAtMs: number | null = null;
  if (request.connectionUpdate !== null) {
    const cu = request.connectionUpdate;
    const connRec = cu?.updatedConnection;
    if (
      !cu ||
      !connRec ||
      typeof cu.expectedUpdateTime !== 'string' ||
      !cu.expectedUpdateTime.trim() ||
      !IDENTIFIER_REGEX.test(cu.expectedConnectionId) ||
      !Number.isInteger(cu.expectedFencingToken) ||
      cu.expectedFencingToken < 1 ||
      connRec.deviceId !== request.deviceId ||
      connRec.ownerId !== request.ownerId ||
      !IDENTIFIER_REGEX.test(connRec.instanceId) ||
      connRec.connectionId !== cu.expectedConnectionId ||
      connRec.fencingToken !== cu.expectedFencingToken + 1 ||
      connRec.status !== 'revoked' ||
      connRec.authorizationStatus !== 'revoked' ||
      connRec.revokedAt !== devRec.revokedAt ||
      connRec.revocationEventId !== evRec.eventId ||
      !Number.isFinite(connRec.leaseExpiresAtMs)
    ) {
      return { ok: false, reason: 'INVALID_INPUT' };
    }
    const parsedConnExpireMs = Date.parse(connRec.expireAt);
    if (!Number.isFinite(parsedConnExpireMs) || parsedConnExpireMs < connRec.leaseExpiresAtMs) {
      return { ok: false, reason: 'INVALID_INPUT' };
    }
    if (
      evRec.targetInstanceId !== connRec.instanceId ||
      evRec.targetConnectionId !== connRec.connectionId
    ) {
      return { ok: false, reason: 'INVALID_INPUT' };
    }
    connectionExpireAtMs = parsedConnExpireMs;
    sanitizedConnection = { ...connRec };
  }

  if (
    containsRawDeviceCredential(devRec) ||
    containsRawDeviceCredential(evRec) ||
    (sanitizedConnection && containsRawDeviceCredential(sanitizedConnection))
  ) {
    return { ok: false, reason: 'INVALID_INPUT' };
  }

  const sanitizedDevice: CompanionDeviceRecord = {
    ...devRec,
    capabilities: sanitizeCapabilities(devRec.capabilities),
  };
  const sanitizedEvent: RevocationEventRecord = { ...evRec };

  return {
    ok: true,
    eventExpireAtMs,
    connectionExpireAtMs,
    sanitizedDevice,
    sanitizedConnection,
    sanitizedEvent,
  };
}

function pruneWindowTimestamps(
  timestamps: unknown,
  windowMs: number,
  nowMs: number,
): number[] {
  if (!Array.isArray(timestamps) || timestamps.length === 0) return [];
  const cutoff = nowMs - windowMs;
  return timestamps
    .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff)
    .sort((a, b) => a - b);
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// Bounded HTTP Request Timeout Helper (F-AUD-03)
// ============================================================================

export type BoundedHttpTimeoutKind = 'firestore' | 'metadata' | 'oauth';

export interface BoundedFetchOptions {
  timeoutMs: number;
  errorContext: string;
  abortSignalTimeoutFn?: ((ms: number) => AbortSignal) | null;
  abortSignalAnyFn?: ((signals: AbortSignal[]) => AbortSignal) | null;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

function normalizeHttpTimeoutMs(
  value: unknown,
  defaultMs: number,
  minMs: number,
  maxMs: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return defaultMs;
  }
  return Math.min(maxMs, Math.max(minMs, Math.floor(value)));
}

function parseTimeoutEnvVar(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return (
    candidate.name === 'TimeoutError' ||
    candidate.code === 'ABORT_ERR_TIMEOUT' ||
    candidate.code === 23
  );
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return (
    candidate.name === 'AbortError' ||
    candidate.code === 'ABORT_ERR' ||
    candidate.code === 20
  );
}

/**
 * Centralized bounded-fetch helper guaranteeing a finite HTTP timeout across
 * Firestore REST v1, GCP Metadata, and OAuth token requests.
 *
 * Uses AbortSignal.timeout() / AbortSignal.any() where supported by the Node.js
 * runtime, with a safe AbortController + setTimeout fallback that preserves caller
 * AbortSignal cancellation and always clears manual timers/listeners in finally.
 */
export async function boundedFetchWithTimeout<T = Response>(
  fetchFn: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit,
  options: BoundedFetchOptions,
  consume?: (resp: Response) => Promise<T>,
): Promise<T> {
  const timeoutMs = normalizeHttpTimeoutMs(
    options.timeoutMs,
    FIRESTORE_REQUEST_TIMEOUT_MS,
    MIN_HTTP_REQUEST_TIMEOUT_MS,
    MAX_FIRESTORE_REQUEST_TIMEOUT_MS,
  );
  const errorContext = options.errorContext;
  const callerSignal = init.signal ?? undefined;

  if (callerSignal?.aborted) {
    throw new CompanionStorageUnavailableError(`${errorContext} was aborted.`);
  }

  const abortSignalTimeoutFn =
    options.abortSignalTimeoutFn !== undefined
      ? options.abortSignalTimeoutFn
      : typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? (ms: number) => AbortSignal.timeout(ms)
        : null;

  const abortSignalAnyFn =
    options.abortSignalAnyFn !== undefined
      ? options.abortSignalAnyFn
      : typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function'
        ? (signals: AbortSignal[]) => AbortSignal.any(signals)
        : null;

  const setTimeoutFn = options.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn ?? globalThis.clearTimeout;

  let effectiveSignal: AbortSignal;
  let timeoutSignal: AbortSignal | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onCallerAbort: (() => void) | null = null;
  let timedOut = false;
  let callerAborted = false;

  if (abortSignalTimeoutFn && !callerSignal) {
    timeoutSignal = abortSignalTimeoutFn(timeoutMs);
    effectiveSignal = timeoutSignal;
  } else if (abortSignalTimeoutFn && callerSignal && abortSignalAnyFn) {
    timeoutSignal = abortSignalTimeoutFn(timeoutMs);
    effectiveSignal = abortSignalAnyFn([callerSignal, timeoutSignal]);
  } else {
    const controller = new AbortController();
    if (callerSignal) {
      onCallerAbort = () => {
        callerAborted = true;
        if (!controller.signal.aborted) {
          controller.abort(callerSignal.reason ?? new Error('Request aborted by caller'));
        }
      };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    timer = setTimeoutFn(() => {
      timedOut = true;
      if (!controller.signal.aborted) {
        const timeoutErr = new Error(`${errorContext} timed out after ${timeoutMs}ms`);
        timeoutErr.name = 'TimeoutError';
        controller.abort(timeoutErr);
      }
    }, timeoutMs);
    effectiveSignal = controller.signal;
  }

  try {
    const resp = await fetchFn(input, {
      ...init,
      signal: effectiveSignal,
    });
    if (!consume) {
      return resp as T;
    }
    return await consume(resp);
  } catch (err) {
    if (err instanceof CompanionStorageUnavailableError) {
      throw err;
    }
    if (timedOut || (timeoutSignal?.aborted ?? false) || isTimeoutError(err)) {
      throw new CompanionStorageUnavailableError(
        `${errorContext} timed out after ${timeoutMs}ms.`,
        { isTimeout: true, isAmbiguousOutcome: true },
      );
    }
    if (callerAborted || (callerSignal?.aborted ?? false) || isAbortError(err)) {
      throw new CompanionStorageUnavailableError(`${errorContext} was aborted.`, {
        isAmbiguousOutcome: false,
      });
    }
    throw new CompanionStorageUnavailableError(`${errorContext} connectivity error.`, {
      isAmbiguousOutcome: true,
    });
  } finally {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
      onCallerAbort = null;
    }
  }
}

// ============================================================================
// Service Account / ADC Access Token Provider
// ============================================================================

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

function parseServiceAccountFromEnv(env: NodeJS.ProcessEnv): ServiceAccountKey | null {
  const inline = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (inline) {
    try {
      const jsonStr = inline.startsWith('{')
        ? inline
        : Buffer.from(inline, 'base64').toString('utf-8');
      const parsed = JSON.parse(jsonStr) as Partial<ServiceAccountKey>;
      if (parsed.client_email && parsed.private_key) {
        return {
          client_email: parsed.client_email,
          private_key: parsed.private_key,
          project_id: parsed.project_id,
          token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
        };
      }
    } catch {
      throw new CompanionStorageUnavailableError(
        'Invalid FIREBASE_SERVICE_ACCOUNT_JSON configuration.',
      );
    }
  }

  const keyFile = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (keyFile) {
    try {
      const raw = fs.readFileSync(keyFile, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<ServiceAccountKey>;
      if (parsed.client_email && parsed.private_key) {
        return {
          client_email: parsed.client_email,
          private_key: parsed.private_key,
          project_id: parsed.project_id,
          token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
        };
      }
    } catch {
      throw new CompanionStorageUnavailableError(
        'Unable to load GOOGLE_APPLICATION_CREDENTIALS service account file.',
      );
    }
  }

  return null;
}

function createServiceAccountJwt(sa: ServiceAccountKey, nowMs = Date.now()): string {
  const nowSec = Math.floor(nowMs / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claimSet = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString('base64url');
  const unsigned = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const sig = signer.sign(sa.private_key).toString('base64url');
  return `${unsigned}.${sig}`;
}

// ============================================================================
// Google Cloud Firestore Persistent Store (Production-Grade)
// ============================================================================

export const COL_PAIRING_CODES = 'evo_companion_pairing_codes';
export const COL_PAIRING_REQUESTS = 'evo_companion_pairing_requests';
export const COL_DEVICES = 'evo_companion_devices';
export const COL_REVOKED_SESSIONS = 'evo_companion_revoked_sessions';
export const COL_RATE_LIMITS = 'evo_companion_rate_limits';
export const COL_CONNECTIONS = 'evo_companion_connections';
export const COL_REVOCATION_EVENTS = 'evo_companion_revocation_events';
export const COL_PAIRING_EVENTS = 'evo_companion_pairing_events';
export const COL_REPLAY_IDS = 'evo_companion_replay_ids';
export const COL_INSTANCES = 'evo_companion_instances';

export interface FirestoreStoreConfig {
  projectId: string;
  databaseId?: string;
  serviceAccount: ServiceAccountKey | null;
  fetchFn?: typeof fetch;
  maxRateLimitRetries?: number;
  retryBackoffBaseMs?: number;
  firestoreRequestTimeoutMs?: number;
  metadataRequestTimeoutMs?: number;
  oauthTokenRequestTimeoutMs?: number;
  instanceLeaseSafetyMarginMs?: number;
  nowFn?: () => number;
}

function normalizeLeaseSafetyMarginMs(
  configured: number | undefined,
  defaultMarginMs: number,
): number {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
    return Math.floor(configured);
  }
  return Math.max(0, Math.floor(defaultMarginMs));
}

export class FirestoreCompanionStore implements CompanionStore {
  public readonly backendMode: StorageBackendMode = 'firestore';
  public readonly isProductionReady = true;
  public readonly firestoreRequestTimeoutMs: number;
  public readonly metadataRequestTimeoutMs: number;
  public readonly oauthTokenRequestTimeoutMs: number;
  public readonly instanceLeaseSafetyMarginMs: number;

  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly serviceAccount: ServiceAccountKey | null;
  private readonly fetchFn: typeof fetch;
  private readonly maxRateLimitRetries: number;
  private readonly retryBackoffBaseMs: number;
  private readonly nowFn: () => number;
  private cachedToken: { token: string; expiresAtMs: number; generation: number } | null = null;
  private inFlightTokenRefresh: { promise: Promise<string>; generation: number } | null = null;
  private tokenGeneration = 0;

  constructor(config: FirestoreStoreConfig) {
    this.projectId = config.projectId;
    this.databaseId = config.databaseId?.trim() || '(default)';
    this.serviceAccount = config.serviceAccount;
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init));
    this.nowFn = config.nowFn ?? (() => Date.now());
    this.maxRateLimitRetries = Math.min(
      30,
      Math.max(1, Math.floor(config.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES)),
    );
    this.retryBackoffBaseMs = Math.min(
      200,
      Math.max(0, Math.floor(config.retryBackoffBaseMs ?? DEFAULT_RETRY_BACKOFF_BASE_MS)),
    );
    this.firestoreRequestTimeoutMs = normalizeHttpTimeoutMs(
      config.firestoreRequestTimeoutMs,
      FIRESTORE_REQUEST_TIMEOUT_MS,
      MIN_HTTP_REQUEST_TIMEOUT_MS,
      MAX_FIRESTORE_REQUEST_TIMEOUT_MS,
    );
    this.metadataRequestTimeoutMs = normalizeHttpTimeoutMs(
      config.metadataRequestTimeoutMs,
      METADATA_REQUEST_TIMEOUT_MS,
      MIN_HTTP_REQUEST_TIMEOUT_MS,
      MAX_METADATA_REQUEST_TIMEOUT_MS,
    );
    this.oauthTokenRequestTimeoutMs = normalizeHttpTimeoutMs(
      config.oauthTokenRequestTimeoutMs,
      OAUTH_TOKEN_REQUEST_TIMEOUT_MS,
      MIN_HTTP_REQUEST_TIMEOUT_MS,
      MAX_OAUTH_TOKEN_REQUEST_TIMEOUT_MS,
    );
    this.instanceLeaseSafetyMarginMs = normalizeLeaseSafetyMarginMs(
      config.instanceLeaseSafetyMarginMs,
      this.firestoreRequestTimeoutMs + INSTANCE_LEASE_SAFETY_BUFFER_MS,
    );
  }

  private get documentsBaseUrl(): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`;
  }

  private get databaseDocPrefix(): string {
    return `projects/${this.projectId}/databases/${this.databaseId}/documents`;
  }

  private resolveTimeoutMs(kind: BoundedHttpTimeoutKind): number {
    if (kind === 'metadata') return this.metadataRequestTimeoutMs;
    if (kind === 'oauth') return this.oauthTokenRequestTimeoutMs;
    return this.firestoreRequestTimeoutMs;
  }

  private boundedFetch<T = Response>(
    input: RequestInfo | URL,
    init: RequestInit,
    kind: BoundedHttpTimeoutKind,
    errorContext: string,
    consume?: (resp: Response) => Promise<T>,
  ): Promise<T> {
    return boundedFetchWithTimeout(
      this.fetchFn,
      input,
      init,
      {
        timeoutMs: this.resolveTimeoutMs(kind),
        errorContext,
      },
      consume,
    );
  }

  private isCachedTokenValid(
    cached: { token: string; expiresAtMs: number; generation: number } | null,
  ): cached is { token: string; expiresAtMs: number; generation: number } {
    return cached !== null && this.nowFn() < cached.expiresAtMs - 60_000;
  }

  private async performTokenRefresh(refreshGeneration: number): Promise<string> {
    const requestStartedMs = this.nowFn();
    let token: string;
    let expiresAtMs: number;

    if (this.serviceAccount) {
      const assertion = createServiceAccountJwt(this.serviceAccount, requestStartedMs);
      const tokenUri = this.serviceAccount.token_uri || 'https://oauth2.googleapis.com/token';
      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      });
      const data = await this.boundedFetch<{ access_token?: unknown; expires_in?: unknown }>(
        tokenUri,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        },
        'oauth',
        'Firestore OAuth token request',
        async (resp) => {
          if (!resp.ok) {
            throw new CompanionStorageUnavailableError(
              `Firestore authentication failed (HTTP ${resp.status}).`,
              { code: 'OAUTH_TOKEN_ERROR', isAmbiguousOutcome: false },
            );
          }
          try {
            return (await resp.json()) as { access_token?: unknown; expires_in?: unknown };
          } catch {
            throw new CompanionStorageUnavailableError(
              'Firestore OAuth token exchange returned malformed JSON.',
              { code: 'OAUTH_TOKEN_ERROR', isAmbiguousOutcome: false },
            );
          }
        },
      );
      if (!data || typeof data !== 'object' || typeof data.access_token !== 'string' || !data.access_token) {
        throw new CompanionStorageUnavailableError('Firestore token exchange returned no token.', {
          code: 'OAUTH_TOKEN_ERROR',
          isAmbiguousOutcome: false,
        });
      }
      const expiresInSec =
        typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
          ? Math.max(0, data.expires_in)
          : 3600;
      token = data.access_token;
      expiresAtMs = this.nowFn() + expiresInSec * 1000;
    } else {
      // Fall back to Cloud Run / GCE Metadata Server ADC
      const data = await this.boundedFetch<{ access_token?: unknown; expires_in?: unknown }>(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        { headers: { 'Metadata-Flavor': 'Google' } },
        'metadata',
        'GCP metadata token request',
        async (resp) => {
          if (!resp.ok) {
            throw new CompanionStorageUnavailableError(
              `GCP metadata token unavailable (HTTP ${resp.status}).`,
              { code: 'OAUTH_TOKEN_ERROR', isAmbiguousOutcome: false },
            );
          }
          try {
            return (await resp.json()) as { access_token?: unknown; expires_in?: unknown };
          } catch {
            throw new CompanionStorageUnavailableError(
              'GCP metadata token endpoint returned malformed JSON.',
              { code: 'OAUTH_TOKEN_ERROR', isAmbiguousOutcome: false },
            );
          }
        },
      );
      if (!data || typeof data !== 'object' || typeof data.access_token !== 'string' || !data.access_token) {
        throw new CompanionStorageUnavailableError('GCP metadata returned no access token.', {
          code: 'OAUTH_TOKEN_ERROR',
          isAmbiguousOutcome: false,
        });
      }
      const expiresInSec =
        typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
          ? Math.max(0, data.expires_in)
          : 1800;
      token = data.access_token;
      expiresAtMs = this.nowFn() + expiresInSec * 1000;
    }

    // Never overwrite a newer token or supersede an invalidation that happened while refreshing
    if (
      this.tokenGeneration === refreshGeneration &&
      (!this.cachedToken || refreshGeneration >= this.cachedToken.generation)
    ) {
      this.cachedToken = {
        token,
        expiresAtMs,
        generation: refreshGeneration,
      };
      return token;
    }

    if (this.isCachedTokenValid(this.cachedToken) && this.cachedToken.generation > refreshGeneration) {
      return this.cachedToken.token;
    }

    return token;
  }

  private async getAccessToken(options?: { forceRefresh?: boolean }): Promise<string> {
    if (!options?.forceRefresh && this.isCachedTokenValid(this.cachedToken)) {
      return this.cachedToken.token;
    }

    if (
      this.inFlightTokenRefresh &&
      this.inFlightTokenRefresh.generation === this.tokenGeneration
    ) {
      return this.inFlightTokenRefresh.promise;
    }

    const refreshGeneration = this.tokenGeneration;
    const refreshPromise = this.performTokenRefresh(refreshGeneration).finally(() => {
      if (this.inFlightTokenRefresh?.promise === refreshPromise) {
        this.inFlightTokenRefresh = null;
      }
    });
    this.inFlightTokenRefresh = {
      promise: refreshPromise,
      generation: refreshGeneration,
    };
    return refreshPromise;
  }

  private buildAuthorizedInit(init: RequestInit, token: string): RequestInit {
    const mergedHeaders: Record<string, string> = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((value, key) => {
          mergedHeaders[key] = value;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [key, value] of init.headers) {
          mergedHeaders[key] = value;
        }
      } else {
        Object.assign(mergedHeaders, init.headers);
      }
    }
    for (const key of Object.keys(mergedHeaders)) {
      if (key.toLowerCase() === 'authorization') {
        delete mergedHeaders[key];
      }
    }
    mergedHeaders.Authorization = `Bearer ${token}`;
    return {
      ...init,
      headers: mergedHeaders,
    };
  }

  private invalidateCachedTokenIfMatching(token: string): void {
    if (this.cachedToken && this.cachedToken.token === token) {
      this.cachedToken = null;
      this.tokenGeneration += 1;
      if (this.inFlightTokenRefresh && this.inFlightTokenRefresh.generation < this.tokenGeneration) {
        this.inFlightTokenRefresh = null;
      }
    }
  }

  private async refreshAccessTokenAfterUnauthorized(failedToken: string): Promise<string> {
    this.invalidateCachedTokenIfMatching(failedToken);

    // If another concurrent request already refreshed to a different valid token, reuse it
    if (this.isCachedTokenValid(this.cachedToken) && this.cachedToken.token !== failedToken) {
      return this.cachedToken.token;
    }

    return this.getAccessToken({ forceRefresh: true });
  }

  private async firestoreFetchWithAuthRetry<T>(
    input: RequestInfo | URL,
    init: RequestInit,
    errorContext: string,
    consume: (resp: Response) => Promise<T>,
  ): Promise<T> {
    const initialToken = await this.getAccessToken();

    const firstAttempt = await this.boundedFetch<
      { kind: 'unauthorized' } | { kind: 'handled'; value: T }
    >(
      input,
      this.buildAuthorizedInit(init, initialToken),
      'firestore',
      errorContext,
      async (resp) => {
        if (resp.status === 401) {
          await resp.body?.cancel().catch(() => undefined);
          return { kind: 'unauthorized' };
        }
        return { kind: 'handled', value: await consume(resp) };
      },
    );

    if (firstAttempt.kind === 'handled') {
      return firstAttempt.value;
    }

    if (init.signal?.aborted) {
      throw new CompanionStorageUnavailableError(`${errorContext} was aborted.`, {
        isAmbiguousOutcome: false,
      });
    }

    const refreshedToken = await this.refreshAccessTokenAfterUnauthorized(initialToken);

    if (init.signal?.aborted) {
      throw new CompanionStorageUnavailableError(`${errorContext} was aborted.`, {
        isAmbiguousOutcome: false,
      });
    }

    // Controlled single retry: never recursive and never loops
    return this.boundedFetch<T>(
      input,
      this.buildAuthorizedInit(init, refreshedToken),
      'firestore',
      errorContext,
      async (resp) => {
        if (resp.status === 401) {
          this.invalidateCachedTokenIfMatching(refreshedToken);
        }
        return consume(resp);
      },
    );
  }

  private async request<T>(url: string, init: RequestInit = {}): Promise<T> {
    return this.firestoreFetchWithAuthRetry<T>(
      url,
      {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
      },
      'Firestore request',
      async (resp) => {
        if (!resp.ok) {
          throw new CompanionStorageUnavailableError(
            `Firestore request failed with status ${resp.status}.`,
            {
              code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
              isAmbiguousOutcome: false,
            },
          );
        }
        return (await resp.json()) as T;
      },
    );
  }

  private async getDocRaw(
    collection: string,
    docId: string,
  ): Promise<FirestoreDocument | null> {
    const url = `${this.documentsBaseUrl}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
    return this.firestoreFetchWithAuthRetry<FirestoreDocument | null>(
      url,
      {
        method: 'GET',
      },
      'Firestore read',
      async (resp) => {
        if (resp.status === 404) return null;
        if (!resp.ok) {
          throw new CompanionStorageUnavailableError(
            `Firestore read failed with status ${resp.status}.`,
            {
              code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
              isAmbiguousOutcome: false,
            },
          );
        }
        return (await resp.json()) as FirestoreDocument;
      },
    );
  }

  private async setDoc(
    collection: string,
    docId: string,
    record: Record<string, unknown>,
  ): Promise<void> {
    const url = `${this.documentsBaseUrl}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
    await this.request<FirestoreDocument>(url, {
      method: 'PATCH',
      body: JSON.stringify({ fields: encodeFirestoreFields(record) }),
    });
  }

  private async executeRunQuery(
    structuredQuery: Record<string, unknown>,
  ): Promise<FirestoreDocument[]> {
    const url = `${this.documentsBaseUrl}:runQuery`;
    return this.firestoreFetchWithAuthRetry<FirestoreDocument[]>(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ structuredQuery }),
      },
      'Firestore :runQuery',
      async (resp) => {
        if (!resp.ok) {
          const { grpcStatus } = await parseFirestoreError(resp);
          throw new CompanionStorageUnavailableError(
            `Firestore :runQuery failed with status ${resp.status}${grpcStatus ? ` (${grpcStatus})` : ''}.`,
            {
              code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
              isAmbiguousOutcome: false,
            },
          );
        }

        const rawBody = await resp.text();
        if (!rawBody || !rawBody.trim()) {
          throw new CompanionStorageUnavailableError(
            'Firestore :runQuery returned empty response body.',
            { code: 'MALFORMED_FIRESTORE_RESPONSE', isAmbiguousOutcome: false },
          );
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          throw new CompanionStorageUnavailableError(
            'Firestore :runQuery returned malformed JSON response.',
            { code: 'MALFORMED_FIRESTORE_RESPONSE', isAmbiguousOutcome: false },
          );
        }

        if (!Array.isArray(parsed)) {
          throw new CompanionStorageUnavailableError(
            'Firestore :runQuery returned invalid non-array response.',
            { code: 'MALFORMED_FIRESTORE_RESPONSE', isAmbiguousOutcome: false },
          );
        }

        const docs: FirestoreDocument[] = [];
        for (const row of parsed) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) {
            throw new CompanionStorageUnavailableError(
              'Firestore :runQuery returned malformed row entry.',
              { code: 'MALFORMED_FIRESTORE_RESPONSE', isAmbiguousOutcome: false },
            );
          }
          const entry = row as { document?: unknown };
          if (entry.document !== undefined) {
            if (
              !entry.document ||
              typeof entry.document !== 'object' ||
              Array.isArray(entry.document)
            ) {
              throw new CompanionStorageUnavailableError(
                'Firestore :runQuery returned malformed document entry.',
                { code: 'MALFORMED_FIRESTORE_RESPONSE', isAmbiguousOutcome: false },
              );
            }
            const doc = entry.document as FirestoreDocument;
            if (
              doc.fields !== undefined &&
              (!doc.fields || typeof doc.fields !== 'object' || Array.isArray(doc.fields))
            ) {
              throw new CompanionStorageUnavailableError(
                'Firestore :runQuery returned malformed document fields.',
                { code: 'MALFORMED_FIRESTORE_RESPONSE', isAmbiguousOutcome: false },
              );
            }
            docs.push(doc);
          }
        }
        return docs;
      },
    );
  }

  private async runEqualQuery<T>(
    collection: string,
    fieldPath: string,
    value: string,
    limit?: number,
  ): Promise<T[]> {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: collection }],
      where: {
        fieldFilter: {
          field: { fieldPath },
          op: 'EQUAL',
          value: { stringValue: value },
        },
      },
    };
    if (typeof limit === 'number' && limit > 0) {
      structuredQuery.limit = Math.floor(limit);
    }
    const docs = await this.executeRunQuery(structuredQuery);
    return docs.map((doc) => decodeFirestoreDoc<T>(doc));
  }

  private async runStructuredQueryRaw(
    structuredQuery: Record<string, unknown>,
  ): Promise<FirestoreDocument[]> {
    return this.executeRunQuery(structuredQuery);
  }

  private async commitMultiWriteWithPreconditions(
    writes: Record<string, unknown>[],
    errorContext: string,
  ): Promise<{ status: 'ok' } | { status: 'conflict'; grpcStatus: string | null }> {
    const commitUrl = `${this.documentsBaseUrl}:commit`;
    return this.firestoreFetchWithAuthRetry<
      { status: 'ok' } | { status: 'conflict'; grpcStatus: string | null }
    >(
      commitUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ writes }),
      },
      `Firestore ${errorContext}`,
      async (resp) => {
        if (resp.ok) {
          return { status: 'ok' };
        }
        const { grpcStatus } = await parseFirestoreError(resp);
        if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
          return { status: 'conflict', grpcStatus };
        }
        if (resp.status === 504 || grpcStatus === 'DEADLINE_EXCEEDED') {
          throw new CompanionStorageUnavailableError(
            `Firestore ${errorContext} timed out (HTTP ${resp.status}${grpcStatus ? ` ${grpcStatus}` : ''}).`,
            { isTimeout: true, isAmbiguousOutcome: true },
          );
        }
        throw new CompanionStorageUnavailableError(
          `Firestore ${errorContext} failed (HTTP ${resp.status}${grpcStatus ? ` ${grpcStatus}` : ''}).`,
          {
            code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
            isAmbiguousOutcome: false,
          },
        );
      },
    );
  }

  private async commitWriteWithPrecondition(
    write: Record<string, unknown>,
    errorContext: string,
  ): Promise<'ok' | 'conflict'> {
    const result = await this.commitMultiWriteWithPreconditions([write], errorContext);
    return result.status;
  }

  private async backoffRetry(attempt: number): Promise<void> {
    if (this.retryBackoffBaseMs <= 0) return;
    const backoff =
      Math.min(80, this.retryBackoffBaseMs * (attempt + 1)) +
      Math.floor(Math.random() * this.retryBackoffBaseMs);
    await sleepMs(backoff);
  }

  public async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    try {
      const url = `${this.documentsBaseUrl}/${COL_DEVICES}?pageSize=1`;
      return await this.firestoreFetchWithAuthRetry<{ ok: boolean; error?: string }>(
        url,
        {
          method: 'GET',
        },
        'Firestore health check',
        async (resp) => {
          if (!resp.ok) {
            return { ok: false, error: `Firestore health check returned HTTP ${resp.status}.` };
          }
          return { ok: true };
        },
      );
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Firestore health check failed.',
      };
    }
  }

  public async createPairingCode(record: PairingCodeRecord): Promise<void> {
    await this.setDoc(COL_PAIRING_CODES, record.id, { ...record });
  }

  public async findPairingCodeByHash(codeHash: string): Promise<PairingCodeRecord | null> {
    const matches = await this.runEqualQuery<PairingCodeRecord>(
      COL_PAIRING_CODES,
      'codeHash',
      codeHash,
    );
    return matches[0] ?? null;
  }

  public async consumePairingCodeAtomically(
    codeId: string,
    deviceId: string,
    consumedAt: string,
  ): Promise<boolean> {
    const existingDoc = await this.getDocRaw(COL_PAIRING_CODES, codeId);
    if (!existingDoc || !existingDoc.updateTime) {
      return false;
    }
    const record = decodeFirestoreDoc<PairingCodeRecord>(existingDoc);
    if (record.status !== 'active') {
      return false;
    }

    const updated: PairingCodeRecord = {
      ...record,
      status: 'consumed',
      consumedAt,
      consumedByDeviceId: deviceId,
    };

    const commitUrl = `${this.documentsBaseUrl}:commit`;
    return this.firestoreFetchWithAuthRetry<boolean>(
      commitUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          writes: [
            {
              update: {
                name: `${this.databaseDocPrefix}/${COL_PAIRING_CODES}/${codeId}`,
                fields: encodeFirestoreFields({ ...updated }),
              },
              currentDocument: {
                updateTime: existingDoc.updateTime,
              },
            },
          ],
        }),
      },
      'Firestore atomic pairing commit',
      async (resp) => {
        if (!resp.ok) {
          const { grpcStatus } = await parseFirestoreError(resp);
          if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
            return false;
          }
          throw new CompanionStorageUnavailableError(
            `Firestore atomic pairing commit failed (HTTP ${resp.status}).`,
            {
              code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
              isAmbiguousOutcome: false,
            },
          );
        }
        return true;
      },
    );
  }

  public async listPairingCodesByOwner(ownerId: string): Promise<PairingCodeRecord[]> {
    return this.runEqualQuery<PairingCodeRecord>(COL_PAIRING_CODES, 'ownerId', ownerId);
  }

  public async createPairingRequest(record: PairingRequestRecord): Promise<void> {
    await this.setDoc(COL_PAIRING_REQUESTS, record.id, { ...record });
  }

  public async getPairingRequest(requestId: string): Promise<PairingRequestRecord | null> {
    const doc = await this.getDocRaw(COL_PAIRING_REQUESTS, requestId);
    if (!doc) return null;
    const parsed = decodeFirestoreDoc<PairingRequestRecord>(doc);
    parsed.requestedCapabilities = sanitizeCapabilities(parsed.requestedCapabilities);
    return parsed;
  }

  public async getPairingRequestWithVersion(
    requestId: string,
  ): Promise<VersionedRecord<PairingRequestRecord> | null> {
    if (!IDENTIFIER_REGEX.test(requestId)) {
      return null;
    }
    const doc = await this.getDocRaw(COL_PAIRING_REQUESTS, requestId);
    if (!doc) return null;
    if (!doc.updateTime) {
      throw new CompanionStorageUnavailableError(
        'Firestore pairing request document missing authoritative updateTime token.',
      );
    }
    const parsed = decodeFirestoreDoc<PairingRequestRecord>(doc);
    parsed.requestedCapabilities = sanitizeCapabilities(parsed.requestedCapabilities);
    return { record: parsed, updateTime: doc.updateTime };
  }

  public async updatePairingRequest(record: PairingRequestRecord): Promise<void> {
    await this.setDoc(COL_PAIRING_REQUESTS, record.id, { ...record });
  }

  public async approvePairingAtomically(
    request: AtomicPairingApprovalRequest,
  ): Promise<AtomicPairingApprovalResult> {
    const validated = validateAtomicPairingApprovalRequest(request);
    if (!validated.ok) {
      return { ok: false, reason: validated.reason };
    }

    const { expireAtMs, sanitizedRequest, sanitizedDevice, sanitizedEvent } = validated;

    const devicePreconditionDoc =
      request.devicePrecondition.mode === 'create'
        ? { exists: false }
        : { updateTime: request.devicePrecondition.expectedUpdateTime };

    // Single atomic Firestore REST v1 :commit combining all 3 writes:
    //   Write A: Pairing request pending_approval -> approved (guarded by authoritative updateTime)
    //   Write B: Device authorization record (guarded by exists:false or authoritative updateTime)
    //   Write C: Sealed encrypted pairing event (guarded by exists:false)
    const writes: Record<string, unknown>[] = [
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_PAIRING_REQUESTS}/${request.requestId}`,
          fields: encodeFirestoreFields({ ...sanitizedRequest }),
        },
        currentDocument: { updateTime: request.expectedRequestUpdateTime },
      },
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_DEVICES}/${request.deviceId}`,
          fields: encodeFirestoreFields({ ...sanitizedDevice }),
        },
        currentDocument: devicePreconditionDoc,
      },
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_PAIRING_EVENTS}/${sanitizedEvent.eventId}`,
          fields: encodeFirestoreFields({
            ...sanitizedEvent,
            expireAt: toFirestoreTimestamp(expireAtMs),
          }),
        },
        currentDocument: { exists: false },
      },
    ];

    const outcome = await this.commitMultiWriteWithPreconditions(
      writes,
      'atomic pairing approval commit',
    );
    if (outcome.status === 'conflict') {
      return {
        ok: false,
        reason: 'PRECONDITION_CONFLICT',
        grpcStatus: outcome.grpcStatus,
      };
    }

    return {
      ok: true,
      request: sanitizedRequest,
      device: sanitizedDevice,
      pairingEvent: sanitizedEvent,
    };
  }

  public async transitionPairingRequestAtomically(
    request: AtomicPairingDecisionRequest,
  ): Promise<AtomicPairingDecisionResult> {
    if (
      !request ||
      typeof request.requestId !== 'string' ||
      !IDENTIFIER_REGEX.test(request.requestId) ||
      typeof request.ownerId !== 'string' ||
      !request.ownerId.trim() ||
      (request.nextStatus !== 'approved' &&
        request.nextStatus !== 'rejected' &&
        request.nextStatus !== 'expired') ||
      typeof request.decidedAt !== 'string' ||
      !Number.isFinite(Date.parse(request.decidedAt)) ||
      !Number.isFinite(request.nowMs) ||
      (request.decidedBy !== undefined &&
        (typeof request.decidedBy !== 'string' || request.decidedBy !== request.ownerId))
    ) {
      return { ok: false, reason: 'NOT_FOUND' };
    }

    const requiresHolderValidation =
      request.nextStatus === 'approved' || request.requireConnectedSocket === true;

    if (
      request.expectedHolderInstanceId !== undefined &&
      (typeof request.expectedHolderInstanceId !== 'string' ||
        !IDENTIFIER_REGEX.test(request.expectedHolderInstanceId))
    ) {
      return { ok: false, reason: 'SOCKET_DISCONNECTED' };
    }
    if (
      request.minHolderInstanceEpoch !== undefined &&
      (!Number.isInteger(request.minHolderInstanceEpoch) || request.minHolderInstanceEpoch < 1)
    ) {
      return { ok: false, reason: 'SOCKET_DISCONNECTED' };
    }
    if (
      request.instanceLeaseSafetyMarginMs !== undefined &&
      (!Number.isFinite(request.instanceLeaseSafetyMarginMs) ||
        request.instanceLeaseSafetyMarginMs < 0)
    ) {
      return { ok: false, reason: 'SOCKET_DISCONNECTED' };
    }

    const safetyMarginMs = normalizeLeaseSafetyMarginMs(
      request.instanceLeaseSafetyMarginMs,
      0,
    );
    const callStartClockMs = this.nowFn();
    const callStartSteadyMs = Date.now();
    const currentEffectiveNowMs = (): number => {
      const elapsedMs = Math.max(
        0,
        this.nowFn() - callStartClockMs,
        Date.now() - callStartSteadyMs,
      );
      return request.nowMs + elapsedMs;
    };

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_PAIRING_REQUESTS, request.requestId);
      if (!existingDoc || !existingDoc.updateTime) {
        return { ok: false, reason: 'NOT_FOUND' };
      }

      const existing = decodeFirestoreDoc<PairingRequestRecord>(existingDoc);
      existing.requestedCapabilities = sanitizeCapabilities(existing.requestedCapabilities);

      if (existing.ownerId !== request.ownerId) {
        return { ok: false, reason: 'NOT_FOUND' };
      }

      if (existing.status !== 'pending_approval') {
        return { ok: false, reason: 'ALREADY_DECIDED', existing };
      }

      const reqExpiresAtMs = Date.parse(existing.expiresAt);
      if (request.nextStatus === 'approved') {
        const checkNowMs = currentEffectiveNowMs();
        if (!Number.isFinite(reqExpiresAtMs) || checkNowMs >= reqExpiresAtMs) {
          return { ok: false, reason: 'EXPIRED', existing };
        }
      }

      let holderInstDoc: FirestoreDocument | null = null;
      let holderInstanceId: string | undefined;

      if (requiresHolderValidation) {
        const preCheckNowMs = currentEffectiveNowMs();
        holderInstanceId = existing.holderInstanceId;
        const leaseFieldsValid =
          existing.socketStatus === 'connected' &&
          typeof holderInstanceId === 'string' &&
          IDENTIFIER_REGEX.test(holderInstanceId) &&
          (request.expectedHolderInstanceId === undefined ||
            holderInstanceId === request.expectedHolderInstanceId) &&
          typeof existing.pendingConnectionId === 'string' &&
          IDENTIFIER_REGEX.test(existing.pendingConnectionId) &&
          typeof existing.deliveryPublicKey === 'string' &&
          existing.deliveryPublicKey.trim().length > 0 &&
          typeof existing.socketLeaseExpiresAtMs === 'number' &&
          Number.isFinite(existing.socketLeaseExpiresAtMs) &&
          preCheckNowMs < existing.socketLeaseExpiresAtMs;

        if (!leaseFieldsValid || !holderInstanceId) {
          return { ok: false, reason: 'SOCKET_DISCONNECTED', existing };
        }

        // Authoritatively read holder instance with updateTime token; fail closed if missing
        holderInstDoc = await this.getDocRaw(COL_INSTANCES, holderInstanceId);
        if (!holderInstDoc) {
          return { ok: false, reason: 'SOCKET_DISCONNECTED', existing };
        }
        if (!holderInstDoc.updateTime) {
          throw new CompanionStorageUnavailableError(
            'Firestore holder instance document missing updateTime token.',
          );
        }

        const holderInstance = decodeFirestoreDoc<RelayInstanceRecord>(holderInstDoc);
        if (
          holderInstance.instanceId !== holderInstanceId ||
          holderInstance.status !== 'active' ||
          !Number.isInteger(holderInstance.leaseEpoch) ||
          holderInstance.leaseEpoch < 1 ||
          (request.minHolderInstanceEpoch !== undefined &&
            holderInstance.leaseEpoch < request.minHolderInstanceEpoch) ||
          !Number.isFinite(holderInstance.leaseExpiresAtMs)
        ) {
          return { ok: false, reason: 'SOCKET_DISCONNECTED', existing };
        }

        // Warm auth token before pre-commit clock check so token exchange latency
        // cannot push the commit past holder instance or socket lease expiration.
        await this.getAccessToken();

        const preCommitNowMs = currentEffectiveNowMs();
        if (
          request.nextStatus === 'approved' &&
          (!Number.isFinite(reqExpiresAtMs) || preCommitNowMs >= reqExpiresAtMs)
        ) {
          return { ok: false, reason: 'EXPIRED', existing };
        }
        const remainingHolderLeaseMs = holderInstance.leaseExpiresAtMs - preCommitNowMs;
        if (
          preCommitNowMs >= existing.socketLeaseExpiresAtMs! ||
          remainingHolderLeaseMs <= safetyMarginMs
        ) {
          return { ok: false, reason: 'SOCKET_DISCONNECTED', existing };
        }
      }

      const updated: PairingRequestRecord = {
        ...existing,
        status: request.nextStatus,
        decidedAt: request.decidedAt,
        ...(request.decidedBy ? { decidedBy: request.decidedBy } : {}),
        ...(request.rejectionReason ? { rejectionReason: request.rejectionReason } : {}),
      };

      const writes: Record<string, unknown>[] = [];
      if (requiresHolderValidation && holderInstDoc && holderInstDoc.updateTime && holderInstanceId) {
        writes.push({
          update: {
            name: `${this.databaseDocPrefix}/${COL_INSTANCES}/${holderInstanceId}`,
            fields: structuredClone(holderInstDoc.fields ?? {}),
          },
          currentDocument: { updateTime: holderInstDoc.updateTime },
        });
      }
      writes.push({
        update: {
          name: `${this.databaseDocPrefix}/${COL_PAIRING_REQUESTS}/${request.requestId}`,
          fields: encodeFirestoreFields({ ...updated }),
        },
        currentDocument: { updateTime: existingDoc.updateTime },
      });

      const outcome = await this.commitMultiWriteWithPreconditions(
        writes,
        'pairing request decision commit',
      );

      if (outcome.status === 'ok') {
        return { ok: true, record: updated };
      }

      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Pairing request decision exceeded bounded retry limit.',
    );
  }

  public async updatePendingPairingSocketState(
    requestId: string,
    holderInstanceId: string,
    pendingConnectionId: string,
    socketStatus: PendingSocketStatus,
    leaseExpiresAtMs?: number,
  ): Promise<boolean> {
    if (
      !IDENTIFIER_REGEX.test(requestId) ||
      !IDENTIFIER_REGEX.test(holderInstanceId) ||
      !IDENTIFIER_REGEX.test(pendingConnectionId)
    ) {
      return false;
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_PAIRING_REQUESTS, requestId);
      if (!existingDoc || !existingDoc.updateTime) {
        return false;
      }

      const existing = decodeFirestoreDoc<PairingRequestRecord>(existingDoc);
      if (
        existing.status !== 'pending_approval' ||
        existing.holderInstanceId !== holderInstanceId ||
        existing.pendingConnectionId !== pendingConnectionId
      ) {
        return false;
      }

      const nextLeaseMs =
        socketStatus === 'connected' && typeof leaseExpiresAtMs === 'number'
          ? leaseExpiresAtMs
          : existing.socketLeaseExpiresAtMs;

      const updated: PairingRequestRecord = {
        ...existing,
        socketStatus,
        ...(typeof nextLeaseMs === 'number'
          ? {
              socketLeaseExpiresAtMs: nextLeaseMs,
              socketLeaseExpiresAt: new Date(nextLeaseMs).toISOString(),
            }
          : {}),
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_PAIRING_REQUESTS}/${requestId}`,
            fields: encodeFirestoreFields({ ...updated }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'pending pairing socket update',
      );

      if (outcome === 'ok') {
        return true;
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    return false;
  }

  public async listPairingRequestsByOwner(ownerId: string): Promise<PairingRequestRecord[]> {
    const rows = await this.runEqualQuery<PairingRequestRecord>(
      COL_PAIRING_REQUESTS,
      'ownerId',
      ownerId,
    );
    return rows.map((row) => ({
      ...row,
      requestedCapabilities: sanitizeCapabilities(row.requestedCapabilities),
    }));
  }

  public async upsertDevice(record: CompanionDeviceRecord): Promise<void> {
    const safeRecord: CompanionDeviceRecord = {
      ...record,
      capabilities: sanitizeCapabilities(record.capabilities),
    };
    await this.setDoc(COL_DEVICES, record.deviceId, { ...safeRecord });
  }

  public async markDeviceConnectedAtomically(
    update: AtomicDeviceConnectUpdate,
  ): Promise<AtomicDeviceConnectResult> {
    if (!IDENTIFIER_REGEX.test(update.deviceId) || !update.ownerId?.trim()) {
      return { ok: false, reason: 'NOT_FOUND' };
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_DEVICES, update.deviceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      const existing = decodeFirestoreDoc<CompanionDeviceRecord>(existingDoc);
      if (existing.ownerId !== update.ownerId) {
        return { ok: false, reason: 'OWNER_MISMATCH' };
      }
      if (existing.pairingStatus !== 'authorized') {
        return { ok: false, reason: 'REVOKED' };
      }

      const nextDevice: CompanionDeviceRecord = {
        ...existing,
        deviceName: update.deviceName,
        clientVersion: update.clientVersion,
        platform: update.platform,
        capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
        connectionStatus: 'connected',
        lastConnectedAt: update.nowIso,
        lastSeenAt: update.nowIso,
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_DEVICES}/${update.deviceId}`,
            fields: encodeFirestoreFields({ ...nextDevice }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'device connect commit',
      );

      if (outcome === 'ok') {
        return { ok: true, device: nextDevice };
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Device connection update exceeded bounded retry limit.',
    );
  }

  /** @deprecated Prefer releaseDeviceConnectionAndMarkDisconnectedAtomically for disconnect paths. */
  public async markDeviceDisconnectedAtomically(
    deviceId: string,
    ownerId: string,
    disconnectedAt: string,
    fencing?: {
      instanceId: string;
      connectionId: string;
      fencingToken: number;
    },
  ): Promise<boolean> {
    if (!IDENTIFIER_REGEX.test(deviceId) || !ownerId?.trim()) {
      return false;
    }
    if (
      fencing &&
      (!IDENTIFIER_REGEX.test(fencing.instanceId) ||
        !IDENTIFIER_REGEX.test(fencing.connectionId) ||
        !Number.isInteger(fencing.fencingToken) ||
        fencing.fencingToken < 1)
    ) {
      return false;
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_DEVICES, deviceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return false;
      }
      const existing = decodeFirestoreDoc<CompanionDeviceRecord>(existingDoc);
      if (existing.ownerId !== ownerId || existing.pairingStatus !== 'authorized') {
        return false;
      }

      const existingConnDoc = await this.getDocRaw(COL_CONNECTIONS, deviceId);
      if (existingConnDoc) {
        if (!existingConnDoc.updateTime) {
          throw new CompanionStorageUnavailableError(
            'Firestore connection document missing updateTime token.',
          );
        }
        const existingConn = decodeFirestoreDoc<DeviceConnectionRecord>(existingConnDoc);
        if (existingConn.ownerId !== ownerId) {
          return false;
        }
        if (fencing) {
          if (
            existingConn.instanceId !== fencing.instanceId ||
            existingConn.connectionId !== fencing.connectionId ||
            existingConn.fencingToken !== fencing.fencingToken
          ) {
            return false;
          }
        } else if (existingConn.status === 'active') {
          // Never allow unfenced disconnect metadata write to overwrite an active connection
          return false;
        }
      } else if (fencing) {
        return false;
      }

      const nextDevice: CompanionDeviceRecord = {
        ...existing,
        connectionStatus: 'disconnected',
        lastDisconnectedAt: disconnectedAt,
      };

      const writes: Record<string, unknown>[] = [
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_DEVICES}/${deviceId}`,
            fields: encodeFirestoreFields({ ...nextDevice }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
      ];
      if (existingConnDoc?.updateTime) {
        writes.push({
          update: {
            name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${deviceId}`,
            fields: structuredClone(existingConnDoc.fields ?? {}),
          },
          currentDocument: { updateTime: existingConnDoc.updateTime },
        });
      }

      const outcome = await this.commitMultiWriteWithPreconditions(
        writes,
        'device disconnect commit',
      );

      if (outcome.status === 'ok') {
        return true;
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    return false;
  }

  public async revokeDeviceAtomically(
    deviceId: string,
    ownerId: string,
    revokedAt: string,
  ): Promise<AtomicDeviceRevokeResult> {
    if (!IDENTIFIER_REGEX.test(deviceId) || !ownerId?.trim()) {
      return { ok: false, reason: 'NOT_FOUND' };
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_DEVICES, deviceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      const existing = decodeFirestoreDoc<CompanionDeviceRecord>(existingDoc);
      if (existing.ownerId !== ownerId) {
        return { ok: false, reason: 'OWNER_MISMATCH' };
      }

      const updated: CompanionDeviceRecord = {
        ...existing,
        capabilities: sanitizeCapabilities(existing.capabilities),
        pairingStatus: 'revoked',
        connectionStatus: 'disconnected',
        revokedAt: existing.revokedAt ?? revokedAt,
        revokedBy: existing.revokedBy ?? ownerId,
        lastDisconnectedAt: revokedAt,
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_DEVICES}/${deviceId}`,
            fields: encodeFirestoreFields({ ...updated }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'device revocation commit',
      );

      if (outcome === 'ok') {
        return { ok: true, device: updated };
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Device revocation exceeded bounded retry limit.',
    );
  }

  public async revokeDeviceAtomicallyWithEvent(
    request: AtomicDeviceRevocationRequest,
  ): Promise<AtomicDeviceRevocationResult> {
    const validated = validateAtomicDeviceRevocationRequest(request);
    if (!validated.ok) {
      return { ok: false, reason: validated.reason };
    }

    const {
      eventExpireAtMs,
      connectionExpireAtMs,
      sanitizedDevice,
      sanitizedConnection,
      sanitizedEvent,
    } = validated;

    // Single atomic Firestore REST v1 :commit combining all applicable revocation writes:
    //   Write A: Authoritative device revocation (guarded by exact device updateTime)
    //   Write B: Existing connection revocation when present (guarded by exact connection updateTime)
    //   Write C: Durable cross-instance revocation event (guarded by exists:false)
    const writes: Record<string, unknown>[] = [
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_DEVICES}/${request.deviceId}`,
          fields: encodeFirestoreFields({ ...sanitizedDevice }),
        },
        currentDocument: { updateTime: request.expectedDeviceUpdateTime },
      },
    ];

    if (request.connectionUpdate !== null && sanitizedConnection && connectionExpireAtMs !== null) {
      writes.push({
        update: {
          name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${request.deviceId}`,
          fields: encodeFirestoreFields({
            ...sanitizedConnection,
            expireAt: toFirestoreTimestamp(connectionExpireAtMs),
          }),
        },
        currentDocument: { updateTime: request.connectionUpdate.expectedUpdateTime },
      });
    }

    writes.push({
      update: {
        name: `${this.databaseDocPrefix}/${COL_REVOCATION_EVENTS}/${sanitizedEvent.eventId}`,
        fields: encodeFirestoreFields({
          ...sanitizedEvent,
          expireAt: toFirestoreTimestamp(eventExpireAtMs),
        }),
      },
      currentDocument: { exists: false },
    });

    const outcome = await this.commitMultiWriteWithPreconditions(
      writes,
      'atomic device revocation commit',
    );
    if (outcome.status === 'conflict') {
      return {
        ok: false,
        reason: 'PRECONDITION_CONFLICT',
        grpcStatus: outcome.grpcStatus,
      };
    }

    return {
      ok: true,
      device: sanitizedDevice,
      connection: sanitizedConnection,
      revocationEvent: sanitizedEvent,
    };
  }

  public async updateDeviceHeartbeat(
    deviceId: string,
    ownerId: string,
    lastSeenAt: string,
  ): Promise<boolean> {
    if (!deviceId || !ownerId || !lastSeenAt) {
      return false;
    }

    const doc = await this.getDocRaw(COL_DEVICES, deviceId);
    if (!doc) {
      return false;
    }
    const existing = decodeFirestoreDoc<CompanionDeviceRecord>(doc);
    if (existing.ownerId !== ownerId || existing.pairingStatus !== 'authorized') {
      return false;
    }

    const url =
      `${this.documentsBaseUrl}/${encodeURIComponent(COL_DEVICES)}/${encodeURIComponent(deviceId)}` +
      '?updateMask.fieldPaths=lastSeenAt&currentDocument.exists=true';

    return this.firestoreFetchWithAuthRetry<boolean>(
      url,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            lastSeenAt: encodeFirestoreValue(lastSeenAt),
          },
        }),
      },
      'Firestore heartbeat patch',
      async (resp) => {
        if (resp.status === 404) {
          return false;
        }
        if (!resp.ok) {
          const { grpcStatus } = await parseFirestoreError(resp);
          if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
            return false;
          }
          throw new CompanionStorageUnavailableError(
            `Firestore heartbeat patch failed with status ${resp.status}.`,
            {
              code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
              isAmbiguousOutcome: false,
            },
          );
        }

        const patchedDoc = (await resp.json()) as FirestoreDocument;
        if (patchedDoc?.fields) {
          const current = decodeFirestoreDoc<CompanionDeviceRecord>(patchedDoc);
          if (current.ownerId !== ownerId || current.pairingStatus !== 'authorized') {
            return false;
          }
        }
        return true;
      },
    );
  }

  public async updateDeviceMetadata(
    deviceId: string,
    ownerId: string,
    metadata: DeviceMetadataUpdate,
  ): Promise<boolean> {
    if (!deviceId || !ownerId) {
      return false;
    }

    const doc = await this.getDocRaw(COL_DEVICES, deviceId);
    if (!doc) {
      return false;
    }
    const existing = decodeFirestoreDoc<CompanionDeviceRecord>(doc);
    if (existing.ownerId !== ownerId || existing.pairingStatus !== 'authorized') {
      return false;
    }

    const patchFields: Record<string, unknown> = {
      capabilities: sanitizeCapabilities(['connection_status']),
    };
    if (typeof metadata.deviceName === 'string' && metadata.deviceName.trim().length > 0) {
      patchFields.deviceName = metadata.deviceName.trim().slice(0, 128);
    }
    if (typeof metadata.clientVersion === 'string' && metadata.clientVersion.trim().length > 0) {
      patchFields.clientVersion = metadata.clientVersion.trim().slice(0, 64);
    }
    if (typeof metadata.platform === 'string' && metadata.platform.trim().length > 0) {
      patchFields.platform = metadata.platform.trim().slice(0, 64);
    }

    const maskParams = Object.keys(patchFields)
      .map((field) => `updateMask.fieldPaths=${encodeURIComponent(field)}`)
      .join('&');
    const url =
      `${this.documentsBaseUrl}/${encodeURIComponent(COL_DEVICES)}/${encodeURIComponent(deviceId)}` +
      `?${maskParams}&currentDocument.exists=true`;

    return this.firestoreFetchWithAuthRetry<boolean>(
      url,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: encodeFirestoreFields(patchFields),
        }),
      },
      'Firestore metadata patch',
      async (resp) => {
        if (resp.status === 404) {
          return false;
        }
        if (!resp.ok) {
          const { grpcStatus } = await parseFirestoreError(resp);
          if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
            return false;
          }
          throw new CompanionStorageUnavailableError(
            `Firestore metadata patch failed with status ${resp.status}.`,
            {
              code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
              isAmbiguousOutcome: false,
            },
          );
        }

        const patchedDoc = (await resp.json()) as FirestoreDocument;
        if (patchedDoc?.fields) {
          const current = decodeFirestoreDoc<CompanionDeviceRecord>(patchedDoc);
          if (current.ownerId !== ownerId || current.pairingStatus !== 'authorized') {
            return false;
          }
        }
        return true;
      },
    );
  }

  public async getDevice(deviceId: string): Promise<CompanionDeviceRecord | null> {
    const doc = await this.getDocRaw(COL_DEVICES, deviceId);
    if (!doc) return null;
    const parsed = decodeFirestoreDoc<CompanionDeviceRecord>(doc);
    parsed.capabilities = sanitizeCapabilities(parsed.capabilities);
    return parsed;
  }

  public async getDeviceWithVersion(
    deviceId: string,
  ): Promise<VersionedRecord<CompanionDeviceRecord> | null> {
    if (!IDENTIFIER_REGEX.test(deviceId)) {
      return null;
    }
    const doc = await this.getDocRaw(COL_DEVICES, deviceId);
    if (!doc) return null;
    if (!doc.updateTime) {
      throw new CompanionStorageUnavailableError(
        'Firestore device document missing authoritative updateTime token.',
      );
    }
    const parsed = decodeFirestoreDoc<CompanionDeviceRecord>(doc);
    parsed.capabilities = sanitizeCapabilities(parsed.capabilities);
    return { record: parsed, updateTime: doc.updateTime };
  }

  public async listDevicesByOwner(ownerId: string): Promise<CompanionDeviceRecord[]> {
    const rows = await this.runEqualQuery<CompanionDeviceRecord>(COL_DEVICES, 'ownerId', ownerId);
    return rows.map((row) => ({
      ...row,
      capabilities: sanitizeCapabilities(row.capabilities),
    }));
  }

  public async revokeSession(record: RevokedSessionRecord): Promise<void> {
    if (
      !SESSION_HASH_REGEX.test(record.sessionIdHash) ||
      !record.ownerId ||
      !record.ownerId.trim() ||
      !Number.isFinite(record.revokedAtMs) ||
      !Number.isFinite(record.expiresAtMs)
    ) {
      throw new CompanionStorageUnavailableError('Invalid session revocation record.');
    }

    const expireAtMs = Date.parse(record.expireAt);
    if (!Number.isFinite(expireAtMs) || expireAtMs < record.expiresAtMs) {
      throw new CompanionStorageUnavailableError(
        'Session revocation TTL expireAt must not precede session expiration.',
      );
    }

    const encodedFields = encodeFirestoreFields({
      sessionIdHash: record.sessionIdHash,
      ownerId: record.ownerId,
      revokedAt: record.revokedAt,
      revokedAtMs: record.revokedAtMs,
      expiresAt: record.expiresAt,
      expiresAtMs: record.expiresAtMs,
      expireAt: toFirestoreTimestamp(expireAtMs),
    });

    const commitUrl = `${this.documentsBaseUrl}:commit`;
    const outcome = await this.firestoreFetchWithAuthRetry<'ok' | 'conflict'>(
      commitUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          writes: [
            {
              update: {
                name: `${this.databaseDocPrefix}/${COL_REVOKED_SESSIONS}/${record.sessionIdHash}`,
                fields: encodedFields,
              },
              currentDocument: {
                exists: false,
              },
            },
          ],
        }),
      },
      'Firestore session revocation',
      async (resp) => {
        if (resp.ok) {
          return 'ok';
        }
        const { grpcStatus } = await parseFirestoreError(resp);
        if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
          return 'conflict';
        }
        throw new CompanionStorageUnavailableError(
          `Firestore session revocation write failed (HTTP ${resp.status}${grpcStatus ? ` ${grpcStatus}` : ''}).`,
          {
            code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
            isAmbiguousOutcome: false,
          },
        );
      },
    );

    if (outcome === 'ok') {
      return;
    }

    // Concurrent/duplicate logout: verify existing revocation belongs to the same owner
    const existingDoc = await this.getDocRaw(COL_REVOKED_SESSIONS, record.sessionIdHash);
    if (existingDoc) {
      const existing = decodeFirestoreDoc<RevokedSessionRecord>(existingDoc);
      if (
        existing.sessionIdHash === record.sessionIdHash &&
        existing.ownerId === record.ownerId
      ) {
        return;
      }
    }
    throw new CompanionStorageUnavailableError(
      'Session revocation precondition conflict failed ownership verification.',
    );
  }

  public async isSessionRevoked(sessionIdHash: string, ownerId: string): Promise<boolean> {
    if (!SESSION_HASH_REGEX.test(sessionIdHash) || !ownerId || !ownerId.trim()) {
      // Fail closed on malformed lookup parameters
      return true;
    }

    const doc = await this.getDocRaw(COL_REVOKED_SESSIONS, sessionIdHash);
    if (!doc) {
      return false;
    }

    // Any existing revocation document for this keyed sessionIdHash rejects the session.
    // Even if ownerId somehow mismatched, fail closed and treat as revoked.
    return true;
  }

  public async consumeRateLimitAtomically(
    request: RateLimitConsumeRequest,
  ): Promise<RateLimitResult> {
    if (
      !RATE_LIMIT_KEY_REGEX.test(request.keyHash) ||
      !request.keyHash.startsWith(`${request.scope}_`) ||
      !Number.isInteger(request.maxAttempts) ||
      request.maxAttempts < 1 ||
      !Number.isFinite(request.windowMs) ||
      request.windowMs < 1000 ||
      !Number.isFinite(request.nowMs)
    ) {
      throw new CompanionStorageUnavailableError('Invalid distributed rate-limit request.');
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_RATE_LIMITS, request.keyHash);
      let freshTimestamps: number[] = [];

      if (existingDoc) {
        if (!existingDoc.updateTime) {
          throw new CompanionStorageUnavailableError(
            'Firestore rate-limit document is missing updateTime precondition token.',
          );
        }
        const decoded = decodeFirestoreDoc<RateLimitRecord>(existingDoc);
        if (decoded.scope !== request.scope || decoded.keyHash !== request.keyHash) {
          throw new CompanionStorageUnavailableError(
            'Firestore rate-limit document failed scope ownership validation.',
          );
        }
        freshTimestamps = pruneWindowTimestamps(
          decoded.timestamps,
          request.windowMs,
          request.nowMs,
        );
      }

      if (freshTimestamps.length >= request.maxAttempts) {
        const oldest = freshTimestamps[0] ?? request.nowMs;
        return {
          allowed: false,
          remaining: 0,
          retryAfterMs: Math.max(1000, request.windowMs - (request.nowMs - oldest)),
          count: freshTimestamps.length,
        };
      }

      const nextTimestamps = [...freshTimestamps, request.nowMs].sort((a, b) => a - b);
      const newest = nextTimestamps[nextTimestamps.length - 1] ?? request.nowMs;
      const expiresAtMs = newest + request.windowMs;
      const expireAtMs = expiresAtMs + FIRESTORE_TTL_SAFETY_BUFFER_MS;
      const nowIso = new Date(request.nowMs).toISOString();

      const encodedFields = encodeFirestoreFields({
        keyHash: request.keyHash,
        scope: request.scope,
        timestamps: nextTimestamps,
        maxAttempts: request.maxAttempts,
        windowMs: request.windowMs,
        updatedAt: nowIso,
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresAtMs,
        expireAt: toFirestoreTimestamp(expireAtMs),
      });

      const currentDocument = existingDoc
        ? { updateTime: existingDoc.updateTime }
        : { exists: false };

      const commitUrl = `${this.documentsBaseUrl}:commit`;
      const outcome = await this.firestoreFetchWithAuthRetry<'ok' | 'conflict'>(
        commitUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            writes: [
              {
                update: {
                  name: `${this.databaseDocPrefix}/${COL_RATE_LIMITS}/${request.keyHash}`,
                  fields: encodedFields,
                },
                currentDocument,
              },
            ],
          }),
        },
        'Firestore rate-limit commit',
        async (resp) => {
          if (resp.ok) {
            return 'ok';
          }
          const { grpcStatus } = await parseFirestoreError(resp);
          if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
            return 'conflict';
          }
          throw new CompanionStorageUnavailableError(
            `Firestore rate-limit commit failed (HTTP ${resp.status}${grpcStatus ? ` ${grpcStatus}` : ''}).`,
            {
              code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
              isAmbiguousOutcome: false,
            },
          );
        },
      );

      if (outcome === 'ok') {
        const remaining = Math.max(0, request.maxAttempts - nextTimestamps.length);
        const oldest = nextTimestamps[0] ?? request.nowMs;
        const retryAfterMs =
          remaining === 0
            ? Math.max(1000, request.windowMs - (request.nowMs - oldest))
            : 0;
        return {
          allowed: true,
          remaining,
          retryAfterMs,
          count: nextTimestamps.length,
        };
      }

      if (attempt + 1 < this.maxRateLimitRetries) {
        const backoff =
          this.retryBackoffBaseMs > 0
            ? Math.min(80, this.retryBackoffBaseMs * (attempt + 1)) +
              Math.floor(Math.random() * this.retryBackoffBaseMs)
            : 0;
        await sleepMs(backoff);
        continue;
      }
      throw new CompanionStorageUnavailableError(
        'Distributed rate-limit contention exceeded bounded retry limit.',
      );
    }

    throw new CompanionStorageUnavailableError(
      'Distributed rate-limit contention exceeded bounded retry limit.',
    );
  }

  public async getRateLimitState(
    keyHash: string,
    scope: RateLimitScope,
    maxAttempts: number,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitResult> {
    if (!RATE_LIMIT_KEY_REGEX.test(keyHash) || !keyHash.startsWith(`${scope}_`)) {
      throw new CompanionStorageUnavailableError('Invalid distributed rate-limit key.');
    }

    const doc = await this.getDocRaw(COL_RATE_LIMITS, keyHash);
    if (!doc) {
      return {
        allowed: true,
        remaining: maxAttempts,
        retryAfterMs: 0,
        count: 0,
      };
    }

    const decoded = decodeFirestoreDoc<RateLimitRecord>(doc);
    if (decoded.scope !== scope || decoded.keyHash !== keyHash) {
      throw new CompanionStorageUnavailableError(
        'Firestore rate-limit document failed scope ownership validation.',
      );
    }

    const fresh = pruneWindowTimestamps(decoded.timestamps, windowMs, nowMs);
    if (fresh.length >= maxAttempts) {
      const oldest = fresh[0] ?? nowMs;
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(1000, windowMs - (nowMs - oldest)),
        count: fresh.length,
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, maxAttempts - fresh.length),
      retryAfterMs: 0,
      count: fresh.length,
    };
  }

  public async resetRateLimit(keyHash: string): Promise<void> {
    if (!RATE_LIMIT_KEY_REGEX.test(keyHash)) {
      throw new CompanionStorageUnavailableError('Invalid distributed rate-limit key.');
    }
    const url = `${this.documentsBaseUrl}/${encodeURIComponent(COL_RATE_LIMITS)}/${encodeURIComponent(keyHash)}`;
    await this.firestoreFetchWithAuthRetry<void>(
      url,
      {
        method: 'DELETE',
      },
      'Firestore rate-limit reset',
      async (resp) => {
        if (resp.status === 404 || resp.ok) {
          return;
        }
        throw new CompanionStorageUnavailableError(
          `Firestore rate-limit reset failed with status ${resp.status}.`,
          {
            code: resp.status === 401 ? 'FIRESTORE_UNAUTHENTICATED' : 'STORAGE_UNAVAILABLE',
            isAmbiguousOutcome: false,
          },
        );
      },
    );
  }

  // ==========================================================================
  // Distributed Relay Instances & Lease Management (HIGH-4)
  // ==========================================================================

  public async registerInstance(record: RelayInstanceRecord): Promise<void> {
    if (
      !IDENTIFIER_REGEX.test(record.instanceId) ||
      !Number.isInteger(record.leaseEpoch) ||
      record.leaseEpoch < 1 ||
      !Number.isFinite(record.leaseExpiresAtMs)
    ) {
      throw new CompanionStorageUnavailableError('Invalid relay instance registration record.');
    }

    const expireAtMs = Date.parse(record.expireAt);
    if (!Number.isFinite(expireAtMs) || expireAtMs < record.leaseExpiresAtMs) {
      throw new CompanionStorageUnavailableError(
        'Instance TTL expireAt must not precede lease expiration.',
      );
    }

    const outcome = await this.commitWriteWithPrecondition(
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_INSTANCES}/${record.instanceId}`,
          fields: encodeFirestoreFields({
            ...record,
            expireAt: toFirestoreTimestamp(expireAtMs),
          }),
        },
        currentDocument: { exists: false },
      },
      'instance registration commit',
    );

    if (outcome === 'conflict') {
      throw new CompanionStorageUnavailableError(
        'Instance ID already exists; restarted instances must use a unique instanceId.',
        { code: 'INSTANCE_ID_ALREADY_EXISTS', isAmbiguousOutcome: false },
      );
    }
  }

  public async renewInstanceLease(
    instanceId: string,
    expectedEpoch: number,
    nowMs: number,
    leaseTtlMs: number,
  ): Promise<RelayInstanceRecord | null> {
    if (
      !IDENTIFIER_REGEX.test(instanceId) ||
      !Number.isInteger(expectedEpoch) ||
      expectedEpoch < 1 ||
      !Number.isFinite(nowMs) ||
      !Number.isFinite(leaseTtlMs) ||
      leaseTtlMs < 1000
    ) {
      return null;
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_INSTANCES, instanceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return null;
      }

      const existing = decodeFirestoreDoc<RelayInstanceRecord>(existingDoc);
      if (existing.status !== 'active' || existing.leaseEpoch !== expectedEpoch) {
        return null;
      }

      const nextEpoch = existing.leaseEpoch + 1;
      const leaseExpiresAtMs = nowMs + leaseTtlMs;
      const expireAtMs = leaseExpiresAtMs + INSTANCE_TTL_RETENTION_MS;
      const updated: RelayInstanceRecord = {
        ...existing,
        leaseEpoch: nextEpoch,
        lastHeartbeatAt: new Date(nowMs).toISOString(),
        lastHeartbeatAtMs: nowMs,
        leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
        leaseExpiresAtMs,
        expireAt: new Date(expireAtMs).toISOString(),
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_INSTANCES}/${instanceId}`,
            fields: encodeFirestoreFields({
              ...updated,
              expireAt: toFirestoreTimestamp(expireAtMs),
            }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'instance lease renewal commit',
      );

      if (outcome === 'ok') {
        return updated;
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Instance lease renewal exceeded bounded retry limit.',
    );
  }

  public async markInstanceStopped(
    instanceId: string,
    expectedEpoch: number,
    nowMs: number,
  ): Promise<boolean> {
    if (!IDENTIFIER_REGEX.test(instanceId) || !Number.isFinite(nowMs)) {
      return false;
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_INSTANCES, instanceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return false;
      }

      const existing = decodeFirestoreDoc<RelayInstanceRecord>(existingDoc);
      if (existing.status === 'stopped') {
        return true;
      }
      if (expectedEpoch > 0 && existing.leaseEpoch < expectedEpoch) {
        return false;
      }

      const nowIso = new Date(nowMs).toISOString();
      const expireAtMs = nowMs + INSTANCE_TTL_RETENTION_MS;
      const updated: RelayInstanceRecord = {
        ...existing,
        status: 'stopped',
        leaseEpoch: existing.leaseEpoch + 1,
        leaseExpiresAt: nowIso,
        leaseExpiresAtMs: nowMs,
        stoppedAt: nowIso,
        expireAt: new Date(expireAtMs).toISOString(),
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_INSTANCES}/${instanceId}`,
            fields: encodeFirestoreFields({
              ...updated,
              expireAt: toFirestoreTimestamp(expireAtMs),
            }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'instance stop commit',
      );

      if (outcome === 'ok') {
        return true;
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    return false;
  }

  public async getInstance(instanceId: string): Promise<RelayInstanceRecord | null> {
    if (!IDENTIFIER_REGEX.test(instanceId)) {
      return null;
    }
    const doc = await this.getDocRaw(COL_INSTANCES, instanceId);
    if (!doc) return null;
    return decodeFirestoreDoc<RelayInstanceRecord>(doc);
  }

  /**
   * Lists expired ACTIVE relay instances in deterministic (leaseExpiresAtMs ASC, __name__ ASC)
   * order with Firestore REST v1 startAfter pagination.
   *
   * F-AUD-06: Filters status == 'active' at query time so previously stopped instances
   * retained for their TTL window never consume the bounded result limit or starve cleanup
   * of newly crashed active instances.
   *
   * REQUIRED FIRESTORE COMPOSITE INDEX (cannot be satisfied by automatic single-field indexes):
   * - Collection: evo_companion_instances (queryScope: COLLECTION)
   * - Fields:
   *     1. status (ASCENDING)
   *     2. leaseExpiresAtMs (ASCENDING)
   *     (Firestore implicitly appends __name__ ASCENDING to match the last explicit ASC field)
   * - Defined in repo-root firestore.indexes.json (not live-verified against GCP).
   */
  public async listStaleInstances(
    nowMs: number,
    limit = STALE_INSTANCE_CLEANUP_LIMIT,
    afterCursor?: StaleInstanceCursor | null,
  ): Promise<VersionedRecord<RelayInstanceRecord>[]> {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new CompanionStorageUnavailableError('Invalid stale instance cleanup timestamp.');
    }

    let validatedCursor: StaleInstanceCursor | null = null;
    if (afterCursor !== undefined && afterCursor !== null) {
      if (
        typeof afterCursor !== 'object' ||
        typeof afterCursor.leaseExpiresAtMs !== 'number' ||
        !Number.isSafeInteger(afterCursor.leaseExpiresAtMs) ||
        afterCursor.leaseExpiresAtMs < 0 ||
        typeof afterCursor.instanceId !== 'string' ||
        !IDENTIFIER_REGEX.test(afterCursor.instanceId)
      ) {
        throw new CompanionStorageUnavailableError('Invalid stale instance pagination cursor.');
      }
      validatedCursor = {
        leaseExpiresAtMs: afterCursor.leaseExpiresAtMs,
        instanceId: afterCursor.instanceId,
      };
    }

    const boundedNowMs = Math.floor(nowMs);
    const boundedLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: COL_INSTANCES }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            {
              fieldFilter: {
                field: { fieldPath: 'status' },
                op: 'EQUAL',
                value: { stringValue: 'active' },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: 'leaseExpiresAtMs' },
                op: 'LESS_THAN_OR_EQUAL',
                value: { integerValue: String(boundedNowMs) },
              },
            },
          ],
        },
      },
      orderBy: [
        { field: { fieldPath: 'leaseExpiresAtMs' }, direction: 'ASCENDING' },
        { field: { fieldPath: '__name__' }, direction: 'ASCENDING' },
      ],
      limit: boundedLimit,
    };

    if (validatedCursor) {
      // Firestore REST v1 startAfter semantics: startAt with before=false
      // matching the exact (leaseExpiresAtMs ASC, __name__ ASC) ordering tuple.
      structuredQuery.startAt = {
        values: [
          { integerValue: String(validatedCursor.leaseExpiresAtMs) },
          {
            referenceValue: `${this.databaseDocPrefix}/${COL_INSTANCES}/${validatedCursor.instanceId}`,
          },
        ],
        before: false,
      };
    }

    const docs = await this.runStructuredQueryRaw(structuredQuery);
    const out: VersionedRecord<RelayInstanceRecord>[] = [];
    for (const doc of docs) {
      if (!doc.updateTime) continue;
      out.push({
        record: decodeFirestoreDoc<RelayInstanceRecord>(doc),
        updateTime: doc.updateTime,
      });
    }
    return out;
  }

  /**
   * Atomically transitions a single expired ACTIVE instance to status === 'stopped'
   * using an authoritative pre-read and Firestore currentDocument.updateTime precondition.
   *
   * Guarantees:
   * - Never uses unconditional PATCH.
   * - Never overwrites a concurrent heartbeat renewal or freshly registered instance.
   * - Rejects stale updates when updateTime changed after the cleanup query.
   * - Preserves stopped-record TTL retention metadata (expireAt >= max(existing, nowMs + INSTANCE_TTL_RETENTION_MS)).
   * - Never deletes stopped records.
   */
  public async markInstanceStoppedAtomically(
    instanceId: string,
    nowMs: number,
    options?: {
      expectedUpdateTime?: string;
      expectedEpoch?: number;
    },
  ): Promise<boolean> {
    if (!IDENTIFIER_REGEX.test(instanceId) || !Number.isFinite(nowMs) || nowMs < 0) {
      return false;
    }

    const expectedUpdateTime =
      typeof options?.expectedUpdateTime === 'string' && options.expectedUpdateTime.trim()
        ? options.expectedUpdateTime.trim()
        : undefined;
    const expectedEpoch =
      typeof options?.expectedEpoch === 'number' &&
      Number.isInteger(options.expectedEpoch) &&
      options.expectedEpoch >= 1
        ? options.expectedEpoch
        : undefined;

    // When expectedUpdateTime is provided from a cleanup query, do not retry past a mutated
    // updateTime — reject stale transitions cleanly without infinite retry.
    const maxAttempts = expectedUpdateTime ? 1 : 3;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const existingDoc = await this.getDocRaw(COL_INSTANCES, instanceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return false;
      }

      if (expectedUpdateTime && existingDoc.updateTime !== expectedUpdateTime) {
        return false;
      }

      const existing = decodeFirestoreDoc<RelayInstanceRecord>(existingDoc);
      if (existing.status !== 'active') {
        return false;
      }
      if (expectedEpoch !== undefined && existing.leaseEpoch !== expectedEpoch) {
        return false;
      }
      if (!Number.isFinite(existing.leaseExpiresAtMs) || existing.leaseExpiresAtMs > nowMs) {
        return false;
      }

      const nowIso = new Date(nowMs).toISOString();
      const existingExpireAtMs = Date.parse(existing.expireAt);
      const minRetentionExpireAtMs = nowMs + INSTANCE_TTL_RETENTION_MS;
      const expireAtMs = Number.isFinite(existingExpireAtMs)
        ? Math.max(existingExpireAtMs, minRetentionExpireAtMs)
        : minRetentionExpireAtMs;

      const updated: RelayInstanceRecord = {
        ...existing,
        status: 'stopped',
        leaseEpoch: existing.leaseEpoch + 1,
        stoppedAt: existing.stoppedAt ?? nowIso,
        expireAt: new Date(expireAtMs).toISOString(),
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_INSTANCES}/${instanceId}`,
            fields: encodeFirestoreFields({
              ...updated,
              expireAt: toFirestoreTimestamp(expireAtMs),
            }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'stale instance cleanup commit',
      );

      if (outcome === 'ok') {
        return true;
      }

      // Conflict between read and commit: safely re-read to inspect latest authoritative state
      // without overwriting renewed/already-stopped records or retrying infinitely.
      const reReadDoc = await this.getDocRaw(COL_INSTANCES, instanceId).catch(() => null);
      if (!reReadDoc || !reReadDoc.updateTime) {
        return false;
      }
      const reRead = decodeFirestoreDoc<RelayInstanceRecord>(reReadDoc);
      if (reRead.status !== 'active' || reRead.leaseExpiresAtMs > nowMs) {
        return false;
      }
      if (expectedUpdateTime && reReadDoc.updateTime !== expectedUpdateTime) {
        return false;
      }
      if (attempt + 1 < maxAttempts) {
        await this.backoffRetry(attempt);
      }
    }

    return false;
  }

  public async cleanupStaleInstances(
    nowMs: number,
    limit = STALE_INSTANCE_CLEANUP_LIMIT,
  ): Promise<number> {
    const candidates = await this.listStaleInstances(nowMs, limit, null);
    let cleaned = 0;
    for (const candidate of candidates) {
      const stopped = await this.markInstanceStoppedAtomically(
        candidate.record.instanceId,
        nowMs,
        {
          expectedUpdateTime: candidate.updateTime,
          expectedEpoch: candidate.record.leaseEpoch,
        },
      );
      if (stopped) {
        cleaned += 1;
      }
    }
    return cleaned;
  }

  // ==========================================================================
  // Distributed Device Connection Registry (HIGH-4)
  // ==========================================================================

  public async registerDeviceConnectionAtomically(
    request: RegisterDeviceConnectionRequest,
  ): Promise<RegisterDeviceConnectionResult> {
    if (
      !IDENTIFIER_REGEX.test(request.deviceId) ||
      !request.ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(request.instanceId) ||
      !IDENTIFIER_REGEX.test(request.connectionId) ||
      !Number.isFinite(request.nowMs) ||
      !Number.isFinite(request.leaseTtlMs) ||
      request.leaseTtlMs < 1000
    ) {
      throw new CompanionStorageUnavailableError('Invalid device connection registration request.');
    }

    const precondition = request.precondition;
    if (precondition) {
      if (precondition.mode === 'takeover') {
        if (
          !IDENTIFIER_REGEX.test(precondition.expectedConnectionId) ||
          !Number.isInteger(precondition.expectedFencingToken) ||
          precondition.expectedFencingToken < 1
        ) {
          throw new CompanionStorageUnavailableError(
            'Invalid device connection takeover precondition.',
          );
        }
      } else if (precondition.mode !== 'create') {
        throw new CompanionStorageUnavailableError('Invalid device connection precondition mode.');
      }
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      // Authoritative authorization check before claiming connection lease
      const device = await this.getDevice(request.deviceId);
      if (!device) {
        return { ok: false, reason: 'DEVICE_NOT_FOUND' };
      }
      if (device.ownerId !== request.ownerId) {
        return { ok: false, reason: 'OWNER_MISMATCH' };
      }
      if (device.pairingStatus !== 'authorized') {
        return { ok: false, reason: 'DEVICE_REVOKED' };
      }

      const existingDoc = await this.getDocRaw(COL_CONNECTIONS, request.deviceId);
      let existing: DeviceConnectionRecord | null = null;
      if (existingDoc) {
        if (!existingDoc.updateTime) {
          throw new CompanionStorageUnavailableError(
            'Firestore connection document missing updateTime token.',
          );
        }
        existing = decodeFirestoreDoc<DeviceConnectionRecord>(existingDoc);
      }

      // Causal handshake ordering via captured precondition (zero cross-instance wall-clock check)
      if (precondition) {
        if (precondition.mode === 'create') {
          if (existing) {
            return {
              ok: false,
              reason: existing.status === 'revoked' ? 'DEVICE_REVOKED' : 'STALE_CONNECTION',
            };
          }
        } else {
          if (!existing) {
            return { ok: false, reason: 'STALE_CONNECTION' };
          }
          if (existing.status === 'revoked') {
            return { ok: false, reason: 'DEVICE_REVOKED' };
          }
          if (
            existing.connectionId !== precondition.expectedConnectionId ||
            existing.fencingToken !== precondition.expectedFencingToken
          ) {
            return { ok: false, reason: 'STALE_CONNECTION' };
          }
        }
      }

      const nextFencingToken = existing ? Math.max(1, existing.fencingToken + 1) : 1;
      const nowIso = new Date(request.nowMs).toISOString();
      const leaseExpiresAtMs = request.nowMs + request.leaseTtlMs;
      const expireAtMs = leaseExpiresAtMs + CONNECTION_TTL_RETENTION_MS;

      const record: DeviceConnectionRecord = {
        deviceId: request.deviceId,
        ownerId: request.ownerId,
        instanceId: request.instanceId,
        connectionId: request.connectionId,
        fencingToken: nextFencingToken,
        status: 'active',
        authorizationStatus: 'authorized',
        connectedAt: nowIso,
        connectedAtMs: request.nowMs,
        lastHeartbeatAt: nowIso,
        lastHeartbeatAtMs: request.nowMs,
        leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
        leaseExpiresAtMs,
        expireAt: new Date(expireAtMs).toISOString(),
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${request.deviceId}`,
            fields: encodeFirestoreFields({
              ...record,
              expireAt: toFirestoreTimestamp(expireAtMs),
            }),
          },
          currentDocument: existingDoc
            ? { updateTime: existingDoc.updateTime }
            : { exists: false },
        },
        'device connection registration commit',
      );

      if (outcome === 'ok') {
        // Post-commit authoritative authorization check when creating a brand-new connection
        // document (where no prior connection updateTime existed to conflict with a racing
        // revocation commit): guarantee a concurrently revoked device never retains an active slot.
        if (!existingDoc) {
          const verifiedDevice = await this.getDevice(request.deviceId);
          if (
            !verifiedDevice ||
            verifiedDevice.ownerId !== request.ownerId ||
            verifiedDevice.pairingStatus !== 'authorized'
          ) {
            await this.revokeExactConnectionIfMatching(
              request.deviceId,
              request.ownerId,
              request.instanceId,
              request.connectionId,
              record.fencingToken,
              verifiedDevice?.revokedAt ?? nowIso,
              request.nowMs,
              verifiedDevice?.revocationEventId,
            ).catch(() => undefined);
            if (!verifiedDevice) {
              return { ok: false, reason: 'DEVICE_NOT_FOUND' };
            }
            if (verifiedDevice.ownerId !== request.ownerId) {
              return { ok: false, reason: 'OWNER_MISMATCH' };
            }
            return { ok: false, reason: 'DEVICE_REVOKED' };
          }
        }
        return {
          ok: true,
          connection: record,
          replacedConnection: existing,
        };
      }

      // If create-mode lost a race, do not silently overwrite the newer registration
      if (precondition?.mode === 'create') {
        const reReadAfterCreateConflict = await this.getDocRaw(COL_CONNECTIONS, request.deviceId);
        if (reReadAfterCreateConflict) {
          const reReadConn = decodeFirestoreDoc<DeviceConnectionRecord>(reReadAfterCreateConflict);
          return {
            ok: false,
            reason: reReadConn.status === 'revoked' ? 'DEVICE_REVOKED' : 'STALE_CONNECTION',
          };
        }
      }

      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Device connection registration exceeded bounded retry limit.',
    );
  }

  private async revokeExactConnectionIfMatching(
    deviceId: string,
    ownerId: string,
    instanceId: string,
    connectionId: string,
    fencingToken: number,
    revokedAt: string,
    nowMs: number,
    revocationEventId?: string,
  ): Promise<boolean> {
    const existingDoc = await this.getDocRaw(COL_CONNECTIONS, deviceId);
    if (!existingDoc || !existingDoc.updateTime) {
      return false;
    }
    const existing = decodeFirestoreDoc<DeviceConnectionRecord>(existingDoc);
    if (
      existing.ownerId !== ownerId ||
      existing.instanceId !== instanceId ||
      existing.connectionId !== connectionId ||
      existing.fencingToken !== fencingToken ||
      existing.status !== 'active'
    ) {
      return false;
    }

    const revokedAtMs = Date.parse(revokedAt);
    const effectiveNowMs = Number.isFinite(revokedAtMs) ? revokedAtMs : nowMs;
    const expireAtMs = effectiveNowMs + CONNECTION_TTL_RETENTION_MS;
    const updated: DeviceConnectionRecord = {
      ...existing,
      fencingToken: existing.fencingToken + 1,
      status: 'revoked',
      authorizationStatus: 'revoked',
      leaseExpiresAt: revokedAt,
      leaseExpiresAtMs: effectiveNowMs,
      revokedAt,
      disconnectedAt: existing.disconnectedAt ?? revokedAt,
      ...(revocationEventId ? { revocationEventId } : {}),
      expireAt: new Date(expireAtMs).toISOString(),
    };

    const outcome = await this.commitWriteWithPrecondition(
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${deviceId}`,
          fields: encodeFirestoreFields({
            ...updated,
            expireAt: toFirestoreTimestamp(expireAtMs),
          }),
        },
        currentDocument: { updateTime: existingDoc.updateTime },
      },
      'post-registration revoked connection cleanup commit',
    );
    return outcome === 'ok';
  }

  public async renewDeviceConnectionLeaseAtomically(
    request: RenewDeviceConnectionLeaseRequest,
  ): Promise<RenewDeviceConnectionLeaseResult> {
    if (
      !IDENTIFIER_REGEX.test(request.deviceId) ||
      !request.ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(request.instanceId) ||
      !IDENTIFIER_REGEX.test(request.connectionId) ||
      !Number.isInteger(request.fencingToken) ||
      request.fencingToken < 1 ||
      !Number.isFinite(request.nowMs) ||
      !Number.isFinite(request.leaseTtlMs) ||
      request.leaseTtlMs < 1000
    ) {
      return { ok: false, reason: 'CONNECTION_NOT_FOUND' };
    }
    if (
      request.minInstanceEpoch !== undefined &&
      (!Number.isInteger(request.minInstanceEpoch) || request.minInstanceEpoch < 1)
    ) {
      return { ok: false, reason: 'INSTANCE_NOT_ACTIVE' };
    }
    if (
      request.instanceLeaseSafetyMarginMs !== undefined &&
      (!Number.isFinite(request.instanceLeaseSafetyMarginMs) ||
        request.instanceLeaseSafetyMarginMs < 0)
    ) {
      return { ok: false, reason: 'INSTANCE_LEASE_EXPIRED' };
    }

    const safetyMarginMs = normalizeLeaseSafetyMarginMs(
      request.instanceLeaseSafetyMarginMs,
      this.instanceLeaseSafetyMarginMs,
    );
    const callStartClockMs = this.nowFn();
    const callStartSteadyMs = Date.now();
    const currentEffectiveNowMs = (): number => {
      const elapsedMs = Math.max(
        0,
        this.nowFn() - callStartClockMs,
        Date.now() - callStartSteadyMs,
      );
      return request.nowMs + elapsedMs;
    };

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      // Never treat connection lease as proof of authorization — check authoritative device first
      const device = await this.getDevice(request.deviceId);
      if (!device) {
        return { ok: false, reason: 'DEVICE_NOT_FOUND' };
      }
      if (device.ownerId !== request.ownerId) {
        return { ok: false, reason: 'OWNER_MISMATCH' };
      }
      if (device.pairingStatus !== 'authorized') {
        return { ok: false, reason: 'DEVICE_REVOKED' };
      }

      // Validate connection existence, revocation, and fencing identity BEFORE
      // instance liveness so superseded connection attempts report CONNECTION_SUPERSEDED
      // while current-owner connections still fail closed on instance invalidity.
      const existingDoc = await this.getDocRaw(COL_CONNECTIONS, request.deviceId);
      if (!existingDoc) {
        return { ok: false, reason: 'CONNECTION_NOT_FOUND' };
      }
      if (!existingDoc.updateTime) {
        throw new CompanionStorageUnavailableError(
          'Firestore connection document missing updateTime token.',
        );
      }
      const existing = decodeFirestoreDoc<DeviceConnectionRecord>(existingDoc);
      if (existing.status === 'revoked') {
        return { ok: false, reason: 'CONNECTION_REVOKED' };
      }
      if (
        existing.status !== 'active' ||
        existing.ownerId !== request.ownerId ||
        existing.instanceId !== request.instanceId ||
        existing.connectionId !== request.connectionId ||
        existing.fencingToken !== request.fencingToken
      ) {
        return { ok: false, reason: 'CONNECTION_SUPERSEDED' };
      }

      // Authoritatively validate owning relay instance existence, status, epoch, and lease
      const instDoc = await this.getDocRaw(COL_INSTANCES, request.instanceId);
      if (!instDoc) {
        return { ok: false, reason: 'INSTANCE_NOT_FOUND' };
      }
      if (!instDoc.updateTime) {
        throw new CompanionStorageUnavailableError(
          'Firestore instance document missing updateTime token.',
        );
      }
      const inst = decodeFirestoreDoc<RelayInstanceRecord>(instDoc);
      if (
        inst.status !== 'active' ||
        !Number.isInteger(inst.leaseEpoch) ||
        inst.leaseEpoch < 1 ||
        (request.minInstanceEpoch !== undefined && inst.leaseEpoch < request.minInstanceEpoch)
      ) {
        return { ok: false, reason: 'INSTANCE_NOT_ACTIVE' };
      }

      // Ensure auth token is warm before measuring remaining instance lease so token exchange
      // latency cannot push the upcoming :commit past inst.leaseExpiresAtMs unchecked.
      await this.getAccessToken();

      // Re-sample effective clock right before commit so async reads/retries never renew past
      // the conservative safety margin before Firestore :commit lands.
      const preCommitNowMs = currentEffectiveNowMs();
      if (preCommitNowMs >= existing.leaseExpiresAtMs) {
        return { ok: false, reason: 'LEASE_EXPIRED' };
      }
      const remainingInstanceLeaseMs = inst.leaseExpiresAtMs - preCommitNowMs;
      if (
        !Number.isFinite(inst.leaseExpiresAtMs) ||
        remainingInstanceLeaseMs <= safetyMarginMs
      ) {
        return { ok: false, reason: 'INSTANCE_LEASE_EXPIRED' };
      }

      const nowIso = new Date(preCommitNowMs).toISOString();
      const leaseExpiresAtMs = preCommitNowMs + request.leaseTtlMs;
      const expireAtMs = leaseExpiresAtMs + CONNECTION_TTL_RETENTION_MS;
      const updated: DeviceConnectionRecord = {
        ...existing,
        lastHeartbeatAt: nowIso,
        lastHeartbeatAtMs: preCommitNowMs,
        leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
        leaseExpiresAtMs,
        expireAt: new Date(expireAtMs).toISOString(),
      };

      // Atomic two-document :commit validating BOTH evo_companion_instances and
      // evo_companion_connections via currentDocument.updateTime preconditions.
      const outcome = await this.commitMultiWriteWithPreconditions(
        [
          {
            update: {
              name: `${this.databaseDocPrefix}/${COL_INSTANCES}/${request.instanceId}`,
              fields: structuredClone(instDoc.fields ?? {}),
            },
            currentDocument: { updateTime: instDoc.updateTime },
          },
          {
            update: {
              name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${request.deviceId}`,
              fields: encodeFirestoreFields({
                ...updated,
                expireAt: toFirestoreTimestamp(expireAtMs),
              }),
            },
            currentDocument: { updateTime: existingDoc.updateTime },
          },
        ],
        'device connection lease renewal commit',
      );

      if (outcome.status === 'ok') {
        // Because currentDocument.updateTime succeeded on instDoc, instDoc was NOT renewed before
        // our commit landed. If an RPC stall carried past inst.leaseExpiresAtMs, fail closed
        // and perform fenced cleanup so the expired instance never leaves an extended lease.
        const postCommitNowMs = currentEffectiveNowMs();
        if (postCommitNowMs >= inst.leaseExpiresAtMs) {
          await this.releaseDeviceConnectionAndMarkDisconnectedAtomically({
            deviceId: request.deviceId,
            ownerId: request.ownerId,
            instanceId: request.instanceId,
            connectionId: request.connectionId,
            fencingToken: request.fencingToken,
            nowMs: postCommitNowMs,
          }).catch(() => undefined);
          return { ok: false, reason: 'INSTANCE_LEASE_EXPIRED' };
        }
        return { ok: true, connection: updated };
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Device connection lease renewal exceeded bounded retry limit.',
    );
  }

  public async releaseDeviceConnectionAtomically(
    deviceId: string,
    ownerId: string,
    instanceId: string,
    connectionId: string,
    fencingToken: number,
    nowMs: number,
  ): Promise<boolean> {
    if (
      !IDENTIFIER_REGEX.test(deviceId) ||
      !ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(instanceId) ||
      !IDENTIFIER_REGEX.test(connectionId)
    ) {
      return false;
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_CONNECTIONS, deviceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return false;
      }
      const existing = decodeFirestoreDoc<DeviceConnectionRecord>(existingDoc);
      // Only release if this exact fenced connection still owns the registry slot
      if (
        existing.ownerId !== ownerId ||
        existing.instanceId !== instanceId ||
        existing.connectionId !== connectionId ||
        existing.fencingToken !== fencingToken ||
        existing.status !== 'active'
      ) {
        return false;
      }

      const nowIso = new Date(nowMs).toISOString();
      const expireAtMs = nowMs + CONNECTION_TTL_RETENTION_MS;
      const updated: DeviceConnectionRecord = {
        ...existing,
        status: 'disconnected',
        leaseExpiresAt: nowIso,
        leaseExpiresAtMs: nowMs,
        disconnectedAt: nowIso,
        expireAt: new Date(expireAtMs).toISOString(),
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${deviceId}`,
            fields: encodeFirestoreFields({
              ...updated,
              expireAt: toFirestoreTimestamp(expireAtMs),
            }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'device connection release commit',
      );

      if (outcome === 'ok') {
        return true;
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    return false;
  }

  public async releaseDeviceConnectionAndMarkDisconnectedAtomically(
    request: ReleaseDeviceConnectionAndMarkDisconnectedRequest,
  ): Promise<AtomicDeviceDisconnectResult> {
    if (
      !IDENTIFIER_REGEX.test(request.deviceId) ||
      !request.ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(request.instanceId) ||
      !IDENTIFIER_REGEX.test(request.connectionId) ||
      !Number.isInteger(request.fencingToken) ||
      request.fencingToken < 1 ||
      !Number.isFinite(request.nowMs) ||
      request.nowMs < 0
    ) {
      return { ok: false, reason: 'INVALID_INPUT' };
    }

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const [connDoc, devDoc] = await Promise.all([
        this.getDocRaw(COL_CONNECTIONS, request.deviceId),
        this.getDocRaw(COL_DEVICES, request.deviceId),
      ]);

      if (!connDoc) {
        return { ok: false, reason: 'CONNECTION_NOT_FOUND' };
      }
      if (!connDoc.updateTime) {
        throw new CompanionStorageUnavailableError(
          'Firestore connection document missing updateTime token.',
        );
      }
      if (!devDoc) {
        return { ok: false, reason: 'DEVICE_NOT_FOUND' };
      }
      if (!devDoc.updateTime) {
        throw new CompanionStorageUnavailableError(
          'Firestore device document missing updateTime token.',
        );
      }

      const existingConn = decodeFirestoreDoc<DeviceConnectionRecord>(connDoc);
      const existingDev = decodeFirestoreDoc<CompanionDeviceRecord>(devDoc);

      if (
        existingConn.ownerId !== request.ownerId ||
        existingDev.ownerId !== request.ownerId
      ) {
        return { ok: false, reason: 'OWNER_MISMATCH' };
      }
      if (existingConn.status === 'revoked') {
        return { ok: false, reason: 'CONNECTION_REVOKED' };
      }
      if (existingDev.pairingStatus !== 'authorized') {
        return { ok: false, reason: 'DEVICE_REVOKED' };
      }
      if (
        existingConn.status !== 'active' ||
        existingConn.instanceId !== request.instanceId ||
        existingConn.connectionId !== request.connectionId ||
        existingConn.fencingToken !== request.fencingToken
      ) {
        return { ok: false, reason: 'CONNECTION_SUPERSEDED' };
      }

      const nowIso = new Date(request.nowMs).toISOString();
      const expireAtMs = request.nowMs + CONNECTION_TTL_RETENTION_MS;
      const nextConn: DeviceConnectionRecord = {
        ...existingConn,
        status: 'disconnected',
        leaseExpiresAt: nowIso,
        leaseExpiresAtMs: request.nowMs,
        disconnectedAt: nowIso,
        expireAt: new Date(expireAtMs).toISOString(),
      };
      const nextDev: CompanionDeviceRecord = {
        ...existingDev,
        capabilities: sanitizeCapabilities(existingDev.capabilities),
        connectionStatus: 'disconnected',
        lastDisconnectedAt: nowIso,
      };

      const outcome = await this.commitMultiWriteWithPreconditions(
        [
          {
            update: {
              name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${request.deviceId}`,
              fields: encodeFirestoreFields({
                ...nextConn,
                expireAt: toFirestoreTimestamp(expireAtMs),
              }),
            },
            currentDocument: { updateTime: connDoc.updateTime },
          },
          {
            update: {
              name: `${this.databaseDocPrefix}/${COL_DEVICES}/${request.deviceId}`,
              fields: encodeFirestoreFields({ ...nextDev }),
            },
            currentDocument: { updateTime: devDoc.updateTime },
          },
        ],
        'atomic device connection release and disconnect commit',
      );

      if (outcome.status === 'ok') {
        return { ok: true, connection: nextConn, device: nextDev };
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Atomic device disconnect exceeded bounded retry limit.',
    );
  }

  public async markDeviceConnectionRevoked(
    deviceId: string,
    ownerId: string,
    revokedAt: string,
  ): Promise<DeviceConnectionRecord | null> {
    if (!IDENTIFIER_REGEX.test(deviceId) || !ownerId?.trim()) {
      return null;
    }

    const revokedAtMs = Date.parse(revokedAt);
    const effectiveNowMs = Number.isFinite(revokedAtMs) ? revokedAtMs : Date.now();

    for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
      const existingDoc = await this.getDocRaw(COL_CONNECTIONS, deviceId);
      if (!existingDoc || !existingDoc.updateTime) {
        return null;
      }
      const existing = decodeFirestoreDoc<DeviceConnectionRecord>(existingDoc);
      if (existing.ownerId !== ownerId) {
        return null;
      }

      const expireAtMs = effectiveNowMs + CONNECTION_TTL_RETENTION_MS;
      const updated: DeviceConnectionRecord = {
        ...existing,
        fencingToken: existing.fencingToken + 1,
        status: 'revoked',
        authorizationStatus: 'revoked',
        leaseExpiresAt: revokedAt,
        leaseExpiresAtMs: effectiveNowMs,
        revokedAt,
        disconnectedAt: existing.disconnectedAt ?? revokedAt,
        expireAt: new Date(expireAtMs).toISOString(),
      };

      const outcome = await this.commitWriteWithPrecondition(
        {
          update: {
            name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${deviceId}`,
            fields: encodeFirestoreFields({
              ...updated,
              expireAt: toFirestoreTimestamp(expireAtMs),
            }),
          },
          currentDocument: { updateTime: existingDoc.updateTime },
        },
        'device connection revoke commit',
      );

      if (outcome === 'ok') {
        return updated;
      }
      if (attempt + 1 < this.maxRateLimitRetries) {
        await this.backoffRetry(attempt);
      }
    }

    throw new CompanionStorageUnavailableError(
      'Marking device connection revoked exceeded bounded retry limit.',
    );
  }

  public async getDeviceConnection(deviceId: string): Promise<DeviceConnectionRecord | null> {
    if (!IDENTIFIER_REGEX.test(deviceId)) {
      return null;
    }
    const doc = await this.getDocRaw(COL_CONNECTIONS, deviceId);
    if (!doc) return null;
    return decodeFirestoreDoc<DeviceConnectionRecord>(doc);
  }

  public async getDeviceConnectionWithVersion(
    deviceId: string,
  ): Promise<VersionedRecord<DeviceConnectionRecord> | null> {
    if (!IDENTIFIER_REGEX.test(deviceId)) {
      return null;
    }
    const doc = await this.getDocRaw(COL_CONNECTIONS, deviceId);
    if (!doc) return null;
    if (!doc.updateTime) {
      throw new CompanionStorageUnavailableError(
        'Firestore connection document missing authoritative updateTime token.',
      );
    }
    return {
      record: decodeFirestoreDoc<DeviceConnectionRecord>(doc),
      updateTime: doc.updateTime,
    };
  }

  public async listDeviceConnectionsByOwner(ownerId: string): Promise<DeviceConnectionRecord[]> {
    return this.runEqualQuery<DeviceConnectionRecord>(COL_CONNECTIONS, 'ownerId', ownerId);
  }

  // ==========================================================================
  // Distributed Revocation Events (HIGH-4)
  // ==========================================================================

  public async createRevocationEvent(event: RevocationEventRecord): Promise<void> {
    if (
      !IDENTIFIER_REGEX.test(event.eventId) ||
      !IDENTIFIER_REGEX.test(event.deviceId) ||
      !event.ownerId?.trim() ||
      !Number.isSafeInteger(event.createdAtMs) ||
      event.createdAtMs < 0
    ) {
      throw new CompanionStorageUnavailableError('Invalid revocation event record.');
    }

    const expireAtMs = Date.parse(event.expireAt);
    if (!Number.isFinite(expireAtMs) || expireAtMs <= event.createdAtMs) {
      throw new CompanionStorageUnavailableError('Invalid revocation event expireAt timestamp.');
    }

    const outcome = await this.commitWriteWithPrecondition(
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_REVOCATION_EVENTS}/${event.eventId}`,
          fields: encodeFirestoreFields({
            ...event,
            expireAt: toFirestoreTimestamp(expireAtMs),
          }),
        },
        currentDocument: { exists: false },
      },
      'revocation event commit',
    );

    if (outcome === 'conflict') {
      // Idempotent duplicate event ID check
      const existingDoc = await this.getDocRaw(COL_REVOCATION_EVENTS, event.eventId);
      if (existingDoc) {
        const existing = decodeFirestoreDoc<RevocationEventRecord>(existingDoc);
        if (existing.deviceId === event.deviceId && existing.ownerId === event.ownerId) {
          return;
        }
      }
      throw new CompanionStorageUnavailableError('Revocation event ID conflict.');
    }
  }

  public async getRevocationEvent(eventId: string): Promise<RevocationEventRecord | null> {
    if (!IDENTIFIER_REGEX.test(eventId)) {
      return null;
    }
    const doc = await this.getDocRaw(COL_REVOCATION_EVENTS, eventId);
    if (!doc) return null;
    return decodeFirestoreDoc<RevocationEventRecord>(doc);
  }

  public async listRevocationEventsSince(
    sinceCreatedAtMs: number,
    limit = EVENT_POLL_QUERY_LIMIT,
    afterCursor?: RevocationEventCursor | null,
  ): Promise<RevocationEventRecord[]> {
    if (!Number.isFinite(sinceCreatedAtMs) || sinceCreatedAtMs < 0) {
      throw new CompanionStorageUnavailableError('Invalid revocation event query timestamp.');
    }

    let validatedCursor: RevocationEventCursor | null = null;
    if (afterCursor !== undefined && afterCursor !== null) {
      if (
        typeof afterCursor !== 'object' ||
        typeof afterCursor.createdAtMs !== 'number' ||
        !Number.isSafeInteger(afterCursor.createdAtMs) ||
        afterCursor.createdAtMs < 0 ||
        typeof afterCursor.eventId !== 'string' ||
        !IDENTIFIER_REGEX.test(afterCursor.eventId)
      ) {
        throw new CompanionStorageUnavailableError('Invalid revocation event pagination cursor.');
      }
      validatedCursor = {
        createdAtMs: afterCursor.createdAtMs,
        eventId: afterCursor.eventId,
      };
    }

    const boundedSinceMs = Math.floor(sinceCreatedAtMs);
    const boundedLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: COL_REVOCATION_EVENTS }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'createdAtMs' },
          op: 'GREATER_THAN_OR_EQUAL',
          value: { integerValue: String(boundedSinceMs) },
        },
      },
      orderBy: [
        { field: { fieldPath: 'createdAtMs' }, direction: 'ASCENDING' },
        { field: { fieldPath: '__name__' }, direction: 'ASCENDING' },
      ],
      limit: boundedLimit,
    };

    if (validatedCursor) {
      // Firestore REST v1 startAfter semantics: startAt with before=false
      // matching the exact (createdAtMs ASC, __name__ ASC) ordering tuple.
      structuredQuery.startAt = {
        values: [
          { integerValue: String(validatedCursor.createdAtMs) },
          {
            referenceValue: `${this.databaseDocPrefix}/${COL_REVOCATION_EVENTS}/${validatedCursor.eventId}`,
          },
        ],
        before: false,
      };
    }

    const docs = await this.runStructuredQueryRaw(structuredQuery);
    return docs.map((doc) => decodeFirestoreDoc<RevocationEventRecord>(doc));
  }

  // ==========================================================================
  // Distributed Pairing Events (HIGH-4)
  // ==========================================================================

  public async createPairingEvent(event: PairingEventRecord): Promise<void> {
    if (
      !IDENTIFIER_REGEX.test(event.eventId) ||
      !IDENTIFIER_REGEX.test(event.requestId) ||
      !IDENTIFIER_REGEX.test(event.deviceId) ||
      !event.ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(event.targetInstanceId) ||
      !IDENTIFIER_REGEX.test(event.targetConnectionId)
    ) {
      throw new CompanionStorageUnavailableError('Invalid pairing event record.');
    }

    if (event.eventType === 'approved') {
      const sealed = event.sealedCredential;
      if (
        !sealed ||
        sealed.algorithm !== 'X25519-HKDF-SHA256-AES-256-GCM' ||
        !sealed.senderPublicKey ||
        !sealed.salt ||
        !sealed.iv ||
        !sealed.ciphertext ||
        !sealed.authTag
      ) {
        throw new CompanionStorageUnavailableError(
          'Approved pairing event requires a valid X25519 sealed credential envelope.',
        );
      }
    }

    const expireAtMs = Date.parse(event.expireAt);
    if (!Number.isFinite(expireAtMs) || expireAtMs < event.expiresAtMs) {
      throw new CompanionStorageUnavailableError('Invalid pairing event TTL timestamp.');
    }

    const outcome = await this.commitWriteWithPrecondition(
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_PAIRING_EVENTS}/${event.eventId}`,
          fields: encodeFirestoreFields({
            ...event,
            ...(event.capabilities
              ? { capabilities: sanitizeCapabilities(event.capabilities) }
              : {}),
            expireAt: toFirestoreTimestamp(expireAtMs),
          }),
        },
        currentDocument: { exists: false },
      },
      'pairing event commit',
    );

    if (outcome === 'conflict') {
      throw new CompanionStorageUnavailableError('Pairing event ID conflict.');
    }
  }

  public async getPairingEvent(eventId: string): Promise<PairingEventRecord | null> {
    if (!IDENTIFIER_REGEX.test(eventId)) {
      return null;
    }
    const doc = await this.getDocRaw(COL_PAIRING_EVENTS, eventId);
    if (!doc) return null;
    const parsed = decodeFirestoreDoc<PairingEventRecord>(doc);
    if (parsed.capabilities) {
      parsed.capabilities = sanitizeCapabilities(parsed.capabilities);
    }
    return parsed;
  }

  public async listPairingEventsForInstance(
    targetInstanceId: string,
    limit = EVENT_POLL_QUERY_LIMIT,
  ): Promise<PairingEventRecord[]> {
    if (!IDENTIFIER_REGEX.test(targetInstanceId)) {
      return [];
    }
    const boundedLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = await this.runEqualQuery<PairingEventRecord>(
      COL_PAIRING_EVENTS,
      'targetInstanceId',
      targetInstanceId,
      boundedLimit,
    );
    return rows
      .filter((r) => !r.consumed)
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
  }

  public async consumeAndDeletePairingEvent(
    eventId: string,
    targetInstanceId: string,
    targetConnectionId: string,
  ): Promise<boolean> {
    if (
      !IDENTIFIER_REGEX.test(eventId) ||
      !IDENTIFIER_REGEX.test(targetInstanceId) ||
      !IDENTIFIER_REGEX.test(targetConnectionId)
    ) {
      return false;
    }

    const existingDoc = await this.getDocRaw(COL_PAIRING_EVENTS, eventId);
    if (!existingDoc || !existingDoc.updateTime) {
      return false;
    }
    const existing = decodeFirestoreDoc<PairingEventRecord>(existingDoc);
    if (
      existing.consumed ||
      existing.targetInstanceId !== targetInstanceId ||
      existing.targetConnectionId !== targetConnectionId
    ) {
      return false;
    }

    const outcome = await this.commitWriteWithPrecondition(
      {
        delete: `${this.databaseDocPrefix}/${COL_PAIRING_EVENTS}/${eventId}`,
        currentDocument: { updateTime: existingDoc.updateTime },
      },
      'pairing event consume/delete commit',
    );
    return outcome === 'ok';
  }

  // ==========================================================================
  // Distributed Message Replay Protection (HIGH-4)
  // ==========================================================================

  public async registerMessageReplayAtomically(record: ReplayIdRecord): Promise<boolean> {
    if (
      !REPLAY_KEY_REGEX.test(record.replayKey) ||
      !Number.isInteger(record.protocolVersion) ||
      record.protocolVersion < 1 ||
      !Number.isFinite(record.recordedAtMs) ||
      !Number.isFinite(record.expiresAtMs)
    ) {
      throw new CompanionStorageUnavailableError('Invalid distributed replay ID record.');
    }

    const expireAtMs = Date.parse(record.expireAt);
    if (!Number.isFinite(expireAtMs) || expireAtMs < record.expiresAtMs) {
      throw new CompanionStorageUnavailableError(
        'Replay ID TTL expireAt must not precede logical expiration.',
      );
    }

    const outcome = await this.commitWriteWithPrecondition(
      {
        update: {
          name: `${this.databaseDocPrefix}/${COL_REPLAY_IDS}/${record.replayKey}`,
          fields: encodeFirestoreFields({
            ...record,
            expireAt: toFirestoreTimestamp(expireAtMs),
          }),
        },
        currentDocument: { exists: false },
      },
      'message replay registration commit',
    );

    return outcome === 'ok';
  }
}

// ============================================================================
// Fail-Closed Production Unconfigured Store (No In-Memory Production Registry)
// ============================================================================

export class UnconfiguredCompanionStore implements CompanionStore {
  public readonly backendMode: StorageBackendMode = 'unconfigured';
  public readonly isProductionReady = false;
  private readonly reason: string;

  constructor(
    reason = 'Persistent Firestore storage is required in production. Configure EVO_COMPANION_FIRESTORE_PROJECT_ID and server-side Google Cloud credentials (FIREBASE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS).',
  ) {
    this.reason = reason;
  }

  private fail(): never {
    throw new CompanionStorageUnavailableError(this.reason);
  }

  public async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    return { ok: false, error: this.reason };
  }

  public async createPairingCode(): Promise<void> {
    this.fail();
  }
  public async findPairingCodeByHash(): Promise<PairingCodeRecord | null> {
    this.fail();
  }
  public async consumePairingCodeAtomically(): Promise<boolean> {
    this.fail();
  }
  public async listPairingCodesByOwner(): Promise<PairingCodeRecord[]> {
    this.fail();
  }
  public async createPairingRequest(): Promise<void> {
    this.fail();
  }
  public async getPairingRequest(): Promise<PairingRequestRecord | null> {
    this.fail();
  }
  public async getPairingRequestWithVersion(): Promise<VersionedRecord<PairingRequestRecord> | null> {
    this.fail();
  }
  public async updatePairingRequest(): Promise<void> {
    this.fail();
  }
  public async approvePairingAtomically(
    _request: AtomicPairingApprovalRequest,
  ): Promise<AtomicPairingApprovalResult> {
    this.fail();
  }
  public async listPairingRequestsByOwner(): Promise<PairingRequestRecord[]> {
    this.fail();
  }
  public async upsertDevice(): Promise<void> {
    this.fail();
  }
  public async updateDeviceHeartbeat(): Promise<boolean> {
    this.fail();
  }
  public async updateDeviceMetadata(): Promise<boolean> {
    this.fail();
  }
  public async getDevice(): Promise<CompanionDeviceRecord | null> {
    this.fail();
  }
  public async getDeviceWithVersion(): Promise<VersionedRecord<CompanionDeviceRecord> | null> {
    this.fail();
  }
  public async listDevicesByOwner(): Promise<CompanionDeviceRecord[]> {
    this.fail();
  }
  public async revokeSession(_record: RevokedSessionRecord): Promise<void> {
    this.fail();
  }
  public async isSessionRevoked(_sessionIdHash: string, _ownerId: string): Promise<boolean> {
    this.fail();
  }
  public async consumeRateLimitAtomically(
    _request: RateLimitConsumeRequest,
  ): Promise<RateLimitResult> {
    this.fail();
  }
  public async getRateLimitState(
    _keyHash: string,
    _scope: RateLimitScope,
    _maxAttempts: number,
    _windowMs: number,
    _nowMs: number,
  ): Promise<RateLimitResult> {
    this.fail();
  }
  public async resetRateLimit(_keyHash: string): Promise<void> {
    this.fail();
  }
  public async transitionPairingRequestAtomically(
    _request: AtomicPairingDecisionRequest,
  ): Promise<AtomicPairingDecisionResult> {
    this.fail();
  }
  public async updatePendingPairingSocketState(
    _requestId: string,
    _holderInstanceId: string,
    _pendingConnectionId: string,
    _socketStatus: PendingSocketStatus,
    _leaseExpiresAtMs?: number,
  ): Promise<boolean> {
    this.fail();
  }
  public async markDeviceConnectedAtomically(
    _update: AtomicDeviceConnectUpdate,
  ): Promise<AtomicDeviceConnectResult> {
    this.fail();
  }
  public async markDeviceDisconnectedAtomically(
    _deviceId: string,
    _ownerId: string,
    _disconnectedAt: string,
    _fencing?: {
      instanceId: string;
      connectionId: string;
      fencingToken: number;
    },
  ): Promise<boolean> {
    this.fail();
  }
  public async revokeDeviceAtomically(
    _deviceId: string,
    _ownerId: string,
    _revokedAt: string,
  ): Promise<AtomicDeviceRevokeResult> {
    this.fail();
  }
  public async revokeDeviceAtomicallyWithEvent(
    _request: AtomicDeviceRevocationRequest,
  ): Promise<AtomicDeviceRevocationResult> {
    this.fail();
  }
  public async registerInstance(_record: RelayInstanceRecord): Promise<void> {
    this.fail();
  }
  public async renewInstanceLease(
    _instanceId: string,
    _expectedEpoch: number,
    _nowMs: number,
    _leaseTtlMs: number,
  ): Promise<RelayInstanceRecord | null> {
    this.fail();
  }
  public async markInstanceStopped(
    _instanceId: string,
    _expectedEpoch: number,
    _nowMs: number,
  ): Promise<boolean> {
    this.fail();
  }
  public async getInstance(_instanceId: string): Promise<RelayInstanceRecord | null> {
    this.fail();
  }
  public async listStaleInstances(
    _nowMs: number,
    _limit?: number,
    _afterCursor?: StaleInstanceCursor | null,
  ): Promise<VersionedRecord<RelayInstanceRecord>[]> {
    this.fail();
  }
  public async markInstanceStoppedAtomically(
    _instanceId: string,
    _nowMs: number,
    _options?: {
      expectedUpdateTime?: string;
      expectedEpoch?: number;
    },
  ): Promise<boolean> {
    this.fail();
  }
  public async cleanupStaleInstances(_nowMs: number, _limit?: number): Promise<number> {
    this.fail();
  }
  public async registerDeviceConnectionAtomically(
    _request: RegisterDeviceConnectionRequest,
  ): Promise<RegisterDeviceConnectionResult> {
    this.fail();
  }
  public async renewDeviceConnectionLeaseAtomically(
    _request: RenewDeviceConnectionLeaseRequest,
  ): Promise<RenewDeviceConnectionLeaseResult> {
    this.fail();
  }
  public async releaseDeviceConnectionAtomically(
    _deviceId: string,
    _ownerId: string,
    _instanceId: string,
    _connectionId: string,
    _fencingToken: number,
    _nowMs: number,
  ): Promise<boolean> {
    this.fail();
  }
  public async releaseDeviceConnectionAndMarkDisconnectedAtomically(
    _request: ReleaseDeviceConnectionAndMarkDisconnectedRequest,
  ): Promise<AtomicDeviceDisconnectResult> {
    this.fail();
  }
  public async markDeviceConnectionRevoked(
    _deviceId: string,
    _ownerId: string,
    _revokedAt: string,
  ): Promise<DeviceConnectionRecord | null> {
    this.fail();
  }
  public async getDeviceConnection(_deviceId: string): Promise<DeviceConnectionRecord | null> {
    this.fail();
  }
  public async getDeviceConnectionWithVersion(
    _deviceId: string,
  ): Promise<VersionedRecord<DeviceConnectionRecord> | null> {
    this.fail();
  }
  public async listDeviceConnectionsByOwner(_ownerId: string): Promise<DeviceConnectionRecord[]> {
    this.fail();
  }
  public async createRevocationEvent(_event: RevocationEventRecord): Promise<void> {
    this.fail();
  }
  public async getRevocationEvent(_eventId: string): Promise<RevocationEventRecord | null> {
    this.fail();
  }
  public async listRevocationEventsSince(
    _sinceCreatedAtMs: number,
    _limit?: number,
    _afterCursor?: RevocationEventCursor | null,
  ): Promise<RevocationEventRecord[]> {
    this.fail();
  }
  public async createPairingEvent(_event: PairingEventRecord): Promise<void> {
    this.fail();
  }
  public async getPairingEvent(_eventId: string): Promise<PairingEventRecord | null> {
    this.fail();
  }
  public async listPairingEventsForInstance(
    _targetInstanceId: string,
    _limit?: number,
  ): Promise<PairingEventRecord[]> {
    this.fail();
  }
  public async consumeAndDeletePairingEvent(
    _eventId: string,
    _targetInstanceId: string,
    _targetConnectionId: string,
  ): Promise<boolean> {
    this.fail();
  }
  public async registerMessageReplayAtomically(_record: ReplayIdRecord): Promise<boolean> {
    this.fail();
  }
}

// ============================================================================
// Local File-Backed Development / Test Store (Non-Production ONLY)
// ============================================================================

interface DevStoreSnapshot {
  pairingCodes: Record<string, PairingCodeRecord>;
  pairingRequests: Record<string, PairingRequestRecord>;
  devices: Record<string, CompanionDeviceRecord>;
  revokedSessions: Record<string, RevokedSessionRecord>;
  rateLimits: Record<string, RateLimitRecord>;
  instances: Record<string, RelayInstanceRecord>;
  connections: Record<string, DeviceConnectionRecord>;
  revocationEvents: Record<string, RevocationEventRecord>;
  pairingEvents: Record<string, PairingEventRecord>;
  replayIds: Record<string, ReplayIdRecord>;
}

export interface FileBackedDevCompanionStoreOptions {
  instanceLeaseSafetyMarginMs?: number;
  nowFn?: () => number;
}

export class FileBackedDevCompanionStore implements CompanionStore {
  public readonly backendMode: StorageBackendMode = 'dev_file';
  public readonly isProductionReady = false;
  public readonly instanceLeaseSafetyMarginMs: number;

  private readonly filePath: string;
  private readonly nowFn: () => number;
  private state: DevStoreSnapshot;
  private writeChain: Promise<void> = Promise.resolve();
  private versionSeq = 0;
  private readonly pairingRequestVersions = new Map<string, string>();
  private readonly deviceVersions = new Map<string, string>();
  private readonly connectionVersions = new Map<string, string>();
  private readonly instanceVersions = new Map<string, string>();

  constructor(filePath: string, options: FileBackedDevCompanionStoreOptions = {}) {
    this.filePath = filePath;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.instanceLeaseSafetyMarginMs = normalizeLeaseSafetyMarginMs(
      options.instanceLeaseSafetyMarginMs,
      FIRESTORE_REQUEST_TIMEOUT_MS + INSTANCE_LEASE_SAFETY_BUFFER_MS,
    );
    this.state = this.loadFromDisk();
    for (const id of Object.keys(this.state.pairingRequests)) {
      this.pairingRequestVersions.set(id, this.nextVersionToken());
    }
    for (const id of Object.keys(this.state.devices)) {
      this.deviceVersions.set(id, this.nextVersionToken());
    }
    for (const id of Object.keys(this.state.connections)) {
      this.connectionVersions.set(id, this.nextVersionToken());
    }
    for (const id of Object.keys(this.state.instances)) {
      this.instanceVersions.set(id, this.nextVersionToken());
    }
  }

  private nextVersionToken(): string {
    this.versionSeq += 1;
    return `dev-v-${this.versionSeq}-${Date.now()}`;
  }

  private ensurePairingRequestVersion(requestId: string): string {
    let v = this.pairingRequestVersions.get(requestId);
    if (!v) {
      v = this.nextVersionToken();
      this.pairingRequestVersions.set(requestId, v);
    }
    return v;
  }

  private ensureDeviceVersion(deviceId: string): string {
    let v = this.deviceVersions.get(deviceId);
    if (!v) {
      v = this.nextVersionToken();
      this.deviceVersions.set(deviceId, v);
    }
    return v;
  }

  private ensureConnectionVersion(deviceId: string): string {
    let v = this.connectionVersions.get(deviceId);
    if (!v) {
      v = this.nextVersionToken();
      this.connectionVersions.set(deviceId, v);
    }
    return v;
  }

  private ensureInstanceVersion(instanceId: string): string {
    let v = this.instanceVersions.get(instanceId);
    if (!v) {
      v = this.nextVersionToken();
      this.instanceVersions.set(instanceId, v);
    }
    return v;
  }

  private loadFromDisk(): DevStoreSnapshot {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<DevStoreSnapshot>;
        return {
          pairingCodes: parsed.pairingCodes ?? {},
          pairingRequests: parsed.pairingRequests ?? {},
          devices: parsed.devices ?? {},
          revokedSessions: parsed.revokedSessions ?? {},
          rateLimits: parsed.rateLimits ?? {},
          instances: parsed.instances ?? {},
          connections: parsed.connections ?? {},
          revocationEvents: parsed.revocationEvents ?? {},
          pairingEvents: parsed.pairingEvents ?? {},
          replayIds: parsed.replayIds ?? {},
        };
      }
    } catch {
      // Ignore corrupt/empty dev file and reinitialize cleanly
    }
    return {
      pairingCodes: {},
      pairingRequests: {},
      devices: {},
      revokedSessions: {},
      rateLimits: {},
      instances: {},
      connections: {},
      revocationEvents: {},
      pairingEvents: {},
      replayIds: {},
    };
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2);
    const next = this.writeChain.then(() => {
      try {
        const dir = path.dirname(this.filePath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        const tmp = `${this.filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, snapshot, { encoding: 'utf-8', mode: 0o600 });
        fs.renameSync(tmp, this.filePath);
      } catch {
        throw new CompanionStorageUnavailableError('Failed to persist local dev companion store.');
      }
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  public async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    return {
      ok: true,
      error:
        'Using local development file store (NOT production-ready; configure Firestore for deployment).',
    };
  }

  public async createPairingCode(record: PairingCodeRecord): Promise<void> {
    this.state.pairingCodes[record.id] = { ...record };
    await this.persist();
  }

  public async findPairingCodeByHash(codeHash: string): Promise<PairingCodeRecord | null> {
    for (const rec of Object.values(this.state.pairingCodes)) {
      if (rec.codeHash === codeHash) {
        return { ...rec };
      }
    }
    return null;
  }

  public async consumePairingCodeAtomically(
    codeId: string,
    deviceId: string,
    consumedAt: string,
  ): Promise<boolean> {
    const rec = this.state.pairingCodes[codeId];
    if (!rec || rec.status !== 'active') {
      return false;
    }
    // Mutate synchronously before awaiting disk persist so concurrent ticks cannot double-consume
    rec.status = 'consumed';
    rec.consumedAt = consumedAt;
    rec.consumedByDeviceId = deviceId;
    await this.persist();
    return true;
  }

  public async listPairingCodesByOwner(ownerId: string): Promise<PairingCodeRecord[]> {
    return Object.values(this.state.pairingCodes)
      .filter((r) => r.ownerId === ownerId)
      .map((r) => ({ ...r }));
  }

  public async createPairingRequest(record: PairingRequestRecord): Promise<void> {
    this.state.pairingRequests[record.id] = {
      ...record,
      requestedCapabilities: sanitizeCapabilities(record.requestedCapabilities),
    };
    this.pairingRequestVersions.set(record.id, this.nextVersionToken());
    await this.persist();
  }

  public async getPairingRequest(requestId: string): Promise<PairingRequestRecord | null> {
    const rec = this.state.pairingRequests[requestId];
    return rec
      ? { ...rec, requestedCapabilities: [...rec.requestedCapabilities] as CompanionCapability[] }
      : null;
  }

  public async getPairingRequestWithVersion(
    requestId: string,
  ): Promise<VersionedRecord<PairingRequestRecord> | null> {
    const rec = this.state.pairingRequests[requestId];
    if (!rec) return null;
    return {
      record: {
        ...rec,
        requestedCapabilities: [...rec.requestedCapabilities] as CompanionCapability[],
      },
      updateTime: this.ensurePairingRequestVersion(requestId),
    };
  }

  public async updatePairingRequest(record: PairingRequestRecord): Promise<void> {
    this.state.pairingRequests[record.id] = {
      ...record,
      requestedCapabilities: sanitizeCapabilities(record.requestedCapabilities),
    };
    this.pairingRequestVersions.set(record.id, this.nextVersionToken());
    await this.persist();
  }

  public async approvePairingAtomically(
    request: AtomicPairingApprovalRequest,
  ): Promise<AtomicPairingApprovalResult> {
    const validated = validateAtomicPairingApprovalRequest(request);
    if (!validated.ok) {
      return { ok: false, reason: validated.reason };
    }

    const { sanitizedRequest, sanitizedDevice, sanitizedEvent } = validated;

    // Phase 1: Validate ALL preconditions synchronously before mutating any state.
    const existingReq = this.state.pairingRequests[request.requestId];
    if (!existingReq) {
      return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'FAILED_PRECONDITION' };
    }
    const existingReqVersion = this.ensurePairingRequestVersion(request.requestId);
    if (
      existingReqVersion !== request.expectedRequestUpdateTime ||
      existingReq.ownerId !== request.ownerId ||
      existingReq.status !== 'pending_approval' ||
      existingReq.deviceId !== request.deviceId ||
      existingReq.holderInstanceId !== sanitizedRequest.holderInstanceId ||
      existingReq.pendingConnectionId !== sanitizedRequest.pendingConnectionId ||
      existingReq.deliveryPublicKey !== sanitizedRequest.deliveryPublicKey ||
      existingReq.socketStatus !== 'connected'
    ) {
      return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'FAILED_PRECONDITION' };
    }
    if (request.nowMs >= Date.parse(existingReq.expiresAt)) {
      return { ok: false, reason: 'EXPIRED' };
    }

    const existingDev = this.state.devices[request.deviceId];
    const prevDevVersion = this.deviceVersions.get(request.deviceId);
    if (request.devicePrecondition.mode === 'create') {
      if (existingDev) {
        return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'ALREADY_EXISTS' };
      }
    } else {
      if (!existingDev) {
        return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'FAILED_PRECONDITION' };
      }
      if (existingDev.ownerId !== request.ownerId) {
        return { ok: false, reason: 'DEVICE_OWNER_MISMATCH' };
      }
      if (existingDev.pairingStatus !== 'authorized') {
        return { ok: false, reason: 'DEVICE_REVOKED' };
      }
      const existingDevVersion = this.ensureDeviceVersion(request.deviceId);
      if (existingDevVersion !== request.devicePrecondition.expectedUpdateTime) {
        return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'FAILED_PRECONDITION' };
      }
    }

    if (sanitizedEvent.eventId in this.state.pairingEvents) {
      return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'ALREADY_EXISTS' };
    }

    // Phase 2: Apply all 3 writes synchronously together; rollback all 3 if disk persist fails.
    const prevReqSnapshot: PairingRequestRecord = {
      ...existingReq,
      requestedCapabilities: [...existingReq.requestedCapabilities],
    };
    const prevDevSnapshot: CompanionDeviceRecord | undefined = existingDev
      ? { ...existingDev, capabilities: [...existingDev.capabilities] }
      : undefined;

    this.state.pairingRequests[request.requestId] = {
      ...sanitizedRequest,
      requestedCapabilities: [...sanitizedRequest.requestedCapabilities],
    };
    this.pairingRequestVersions.set(request.requestId, this.nextVersionToken());

    this.state.devices[request.deviceId] = {
      ...sanitizedDevice,
      capabilities: [...sanitizedDevice.capabilities],
    };
    this.deviceVersions.set(request.deviceId, this.nextVersionToken());

    this.state.pairingEvents[sanitizedEvent.eventId] = {
      ...sanitizedEvent,
      ...(sanitizedEvent.capabilities ? { capabilities: [...sanitizedEvent.capabilities] } : {}),
      ...(sanitizedEvent.sealedCredential
        ? { sealedCredential: { ...sanitizedEvent.sealedCredential } }
        : {}),
    };
    this.pruneExpiredSecurityRecords(sanitizedEvent.createdAtMs);

    try {
      await this.persist();
    } catch (err) {
      // Roll back all 3 in-memory mutations on persistence failure
      this.state.pairingRequests[request.requestId] = prevReqSnapshot;
      this.pairingRequestVersions.set(request.requestId, existingReqVersion);
      if (prevDevSnapshot) {
        this.state.devices[request.deviceId] = prevDevSnapshot;
        if (prevDevVersion) {
          this.deviceVersions.set(request.deviceId, prevDevVersion);
        }
      } else {
        delete this.state.devices[request.deviceId];
        this.deviceVersions.delete(request.deviceId);
      }
      delete this.state.pairingEvents[sanitizedEvent.eventId];
      throw err;
    }

    return {
      ok: true,
      request: { ...sanitizedRequest, requestedCapabilities: [...sanitizedRequest.requestedCapabilities] },
      device: { ...sanitizedDevice, capabilities: [...sanitizedDevice.capabilities] },
      pairingEvent: {
        ...sanitizedEvent,
        ...(sanitizedEvent.capabilities ? { capabilities: [...sanitizedEvent.capabilities] } : {}),
        ...(sanitizedEvent.sealedCredential
          ? { sealedCredential: { ...sanitizedEvent.sealedCredential } }
          : {}),
      },
    };
  }

  public async transitionPairingRequestAtomically(
    request: AtomicPairingDecisionRequest,
  ): Promise<AtomicPairingDecisionResult> {
    if (
      !request ||
      typeof request.requestId !== 'string' ||
      !IDENTIFIER_REGEX.test(request.requestId) ||
      typeof request.ownerId !== 'string' ||
      !request.ownerId.trim() ||
      (request.nextStatus !== 'approved' &&
        request.nextStatus !== 'rejected' &&
        request.nextStatus !== 'expired') ||
      typeof request.decidedAt !== 'string' ||
      !Number.isFinite(Date.parse(request.decidedAt)) ||
      !Number.isFinite(request.nowMs) ||
      (request.decidedBy !== undefined &&
        (typeof request.decidedBy !== 'string' || request.decidedBy !== request.ownerId))
    ) {
      return { ok: false, reason: 'NOT_FOUND' };
    }

    const requiresHolderValidation =
      request.nextStatus === 'approved' || request.requireConnectedSocket === true;

    if (
      request.expectedHolderInstanceId !== undefined &&
      (typeof request.expectedHolderInstanceId !== 'string' ||
        !IDENTIFIER_REGEX.test(request.expectedHolderInstanceId))
    ) {
      return { ok: false, reason: 'SOCKET_DISCONNECTED' };
    }
    if (
      request.minHolderInstanceEpoch !== undefined &&
      (!Number.isInteger(request.minHolderInstanceEpoch) || request.minHolderInstanceEpoch < 1)
    ) {
      return { ok: false, reason: 'SOCKET_DISCONNECTED' };
    }
    if (
      request.instanceLeaseSafetyMarginMs !== undefined &&
      (!Number.isFinite(request.instanceLeaseSafetyMarginMs) ||
        request.instanceLeaseSafetyMarginMs < 0)
    ) {
      return { ok: false, reason: 'SOCKET_DISCONNECTED' };
    }

    const safetyMarginMs = normalizeLeaseSafetyMarginMs(
      request.instanceLeaseSafetyMarginMs,
      0,
    );
    const callStartClockMs = this.nowFn();
    const callStartSteadyMs = Date.now();
    const currentEffectiveNowMs = (): number => {
      const elapsedMs = Math.max(
        0,
        this.nowFn() - callStartClockMs,
        Date.now() - callStartSteadyMs,
      );
      return request.nowMs + elapsedMs;
    };

    const existing = this.state.pairingRequests[request.requestId];
    if (!existing || existing.ownerId !== request.ownerId) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    const existingClone: PairingRequestRecord = {
      ...existing,
      requestedCapabilities: sanitizeCapabilities(existing.requestedCapabilities),
    };
    if (existing.status !== 'pending_approval') {
      return { ok: false, reason: 'ALREADY_DECIDED', existing: existingClone };
    }

    const reqExpiresAtMs = Date.parse(existing.expiresAt);
    if (request.nextStatus === 'approved') {
      const checkNowMs = currentEffectiveNowMs();
      if (!Number.isFinite(reqExpiresAtMs) || checkNowMs >= reqExpiresAtMs) {
        return { ok: false, reason: 'EXPIRED', existing: existingClone };
      }
    }

    if (requiresHolderValidation) {
      const prePersistNowMs = currentEffectiveNowMs();
      const holderInstanceId = existing.holderInstanceId;
      const leaseFieldsValid =
        existing.socketStatus === 'connected' &&
        typeof holderInstanceId === 'string' &&
        IDENTIFIER_REGEX.test(holderInstanceId) &&
        (request.expectedHolderInstanceId === undefined ||
          holderInstanceId === request.expectedHolderInstanceId) &&
        typeof existing.pendingConnectionId === 'string' &&
        IDENTIFIER_REGEX.test(existing.pendingConnectionId) &&
        typeof existing.deliveryPublicKey === 'string' &&
        existing.deliveryPublicKey.trim().length > 0 &&
        typeof existing.socketLeaseExpiresAtMs === 'number' &&
        Number.isFinite(existing.socketLeaseExpiresAtMs) &&
        prePersistNowMs < existing.socketLeaseExpiresAtMs;

      if (!leaseFieldsValid || !holderInstanceId) {
        return { ok: false, reason: 'SOCKET_DISCONNECTED', existing: existingClone };
      }

      const holderInst = this.state.instances[holderInstanceId];
      if (
        !holderInst ||
        holderInst.instanceId !== holderInstanceId ||
        holderInst.status !== 'active' ||
        !Number.isInteger(holderInst.leaseEpoch) ||
        holderInst.leaseEpoch < 1 ||
        (request.minHolderInstanceEpoch !== undefined &&
          holderInst.leaseEpoch < request.minHolderInstanceEpoch) ||
        !Number.isFinite(holderInst.leaseExpiresAtMs) ||
        holderInst.leaseExpiresAtMs - prePersistNowMs <= safetyMarginMs
      ) {
        return { ok: false, reason: 'SOCKET_DISCONNECTED', existing: existingClone };
      }
    }

    // Mutate synchronously before awaiting disk persist so concurrent ticks cannot double-approve
    const prevSnapshot: PairingRequestRecord = {
      ...existing,
      requestedCapabilities: [...existing.requestedCapabilities],
    };
    const prevVersion = this.pairingRequestVersions.get(request.requestId);
    const updated: PairingRequestRecord = {
      ...existing,
      status: request.nextStatus,
      decidedAt: request.decidedAt,
      ...(request.decidedBy ? { decidedBy: request.decidedBy } : {}),
      ...(request.rejectionReason ? { rejectionReason: request.rejectionReason } : {}),
      requestedCapabilities: sanitizeCapabilities(existing.requestedCapabilities),
    };
    this.state.pairingRequests[request.requestId] = updated;
    this.pairingRequestVersions.set(request.requestId, this.nextVersionToken());
    try {
      await this.persist();
    } catch (err) {
      this.state.pairingRequests[request.requestId] = prevSnapshot;
      if (prevVersion) {
        this.pairingRequestVersions.set(request.requestId, prevVersion);
      } else {
        this.pairingRequestVersions.delete(request.requestId);
      }
      throw err;
    }

    if (requiresHolderValidation && existing.holderInstanceId) {
      const postPersistNowMs = currentEffectiveNowMs();
      const latestInst = this.state.instances[existing.holderInstanceId];
      if (
        !latestInst ||
        latestInst.instanceId !== existing.holderInstanceId ||
        latestInst.status !== 'active' ||
        !Number.isInteger(latestInst.leaseEpoch) ||
        latestInst.leaseEpoch < 1 ||
        (request.minHolderInstanceEpoch !== undefined &&
          latestInst.leaseEpoch < request.minHolderInstanceEpoch) ||
        !Number.isFinite(latestInst.leaseExpiresAtMs) ||
        latestInst.leaseExpiresAtMs - postPersistNowMs <= safetyMarginMs
      ) {
        if (this.state.pairingRequests[request.requestId] === updated) {
          this.state.pairingRequests[request.requestId] = prevSnapshot;
          if (prevVersion) {
            this.pairingRequestVersions.set(request.requestId, prevVersion);
          } else {
            this.pairingRequestVersions.delete(request.requestId);
          }
          await this.persist();
        }
        return { ok: false, reason: 'SOCKET_DISCONNECTED', existing: prevSnapshot };
      }
    }

    return {
      ok: true,
      record: { ...updated, requestedCapabilities: [...updated.requestedCapabilities] },
    };
  }

  public async updatePendingPairingSocketState(
    requestId: string,
    holderInstanceId: string,
    pendingConnectionId: string,
    socketStatus: PendingSocketStatus,
    leaseExpiresAtMs?: number,
  ): Promise<boolean> {
    const existing = this.state.pairingRequests[requestId];
    if (
      !existing ||
      existing.status !== 'pending_approval' ||
      existing.holderInstanceId !== holderInstanceId ||
      existing.pendingConnectionId !== pendingConnectionId
    ) {
      return false;
    }
    existing.socketStatus = socketStatus;
    if (socketStatus === 'connected' && typeof leaseExpiresAtMs === 'number') {
      existing.socketLeaseExpiresAtMs = leaseExpiresAtMs;
      existing.socketLeaseExpiresAt = new Date(leaseExpiresAtMs).toISOString();
    }
    this.pairingRequestVersions.set(requestId, this.nextVersionToken());
    await this.persist();
    return true;
  }

  public async listPairingRequestsByOwner(ownerId: string): Promise<PairingRequestRecord[]> {
    return Object.values(this.state.pairingRequests)
      .filter((r) => r.ownerId === ownerId)
      .map((r) => ({
        ...r,
        requestedCapabilities: [...r.requestedCapabilities] as CompanionCapability[],
      }));
  }

  public async upsertDevice(record: CompanionDeviceRecord): Promise<void> {
    this.state.devices[record.deviceId] = {
      ...record,
      capabilities: sanitizeCapabilities(record.capabilities),
    };
    this.deviceVersions.set(record.deviceId, this.nextVersionToken());
    await this.persist();
  }

  public async markDeviceConnectedAtomically(
    update: AtomicDeviceConnectUpdate,
  ): Promise<AtomicDeviceConnectResult> {
    const existing = this.state.devices[update.deviceId];
    if (!existing) return { ok: false, reason: 'NOT_FOUND' };
    if (existing.ownerId !== update.ownerId) return { ok: false, reason: 'OWNER_MISMATCH' };
    if (existing.pairingStatus !== 'authorized') return { ok: false, reason: 'REVOKED' };

    existing.deviceName = update.deviceName;
    existing.clientVersion = update.clientVersion;
    existing.platform = update.platform;
    existing.capabilities = [...ALLOWED_COMPANION_CAPABILITIES];
    existing.connectionStatus = 'connected';
    existing.lastConnectedAt = update.nowIso;
    existing.lastSeenAt = update.nowIso;
    this.deviceVersions.set(update.deviceId, this.nextVersionToken());
    await this.persist();
    return { ok: true, device: { ...existing, capabilities: [...existing.capabilities] } };
  }

  /** @deprecated Prefer releaseDeviceConnectionAndMarkDisconnectedAtomically for disconnect paths. */
  public async markDeviceDisconnectedAtomically(
    deviceId: string,
    ownerId: string,
    disconnectedAt: string,
    fencing?: {
      instanceId: string;
      connectionId: string;
      fencingToken: number;
    },
  ): Promise<boolean> {
    const existing = this.state.devices[deviceId];
    if (!existing || existing.ownerId !== ownerId || existing.pairingStatus !== 'authorized') {
      return false;
    }
    const existingConn = this.state.connections[deviceId];
    if (existingConn) {
      if (existingConn.ownerId !== ownerId) {
        return false;
      }
      if (fencing) {
        if (
          existingConn.instanceId !== fencing.instanceId ||
          existingConn.connectionId !== fencing.connectionId ||
          existingConn.fencingToken !== fencing.fencingToken
        ) {
          return false;
        }
      } else if (existingConn.status === 'active') {
        return false;
      }
    } else if (fencing) {
      return false;
    }

    const prevSnapshot: CompanionDeviceRecord = {
      ...existing,
      capabilities: [...existing.capabilities],
    };
    const prevVersion = this.deviceVersions.get(deviceId);
    existing.connectionStatus = 'disconnected';
    existing.lastDisconnectedAt = disconnectedAt;
    this.deviceVersions.set(deviceId, this.nextVersionToken());
    try {
      await this.persist();
    } catch (err) {
      this.state.devices[deviceId] = prevSnapshot;
      if (prevVersion) {
        this.deviceVersions.set(deviceId, prevVersion);
      } else {
        this.deviceVersions.delete(deviceId);
      }
      throw err;
    }
    return true;
  }

  public async revokeDeviceAtomically(
    deviceId: string,
    ownerId: string,
    revokedAt: string,
  ): Promise<AtomicDeviceRevokeResult> {
    const existing = this.state.devices[deviceId];
    if (!existing) return { ok: false, reason: 'NOT_FOUND' };
    if (existing.ownerId !== ownerId) return { ok: false, reason: 'OWNER_MISMATCH' };

    existing.pairingStatus = 'revoked';
    existing.connectionStatus = 'disconnected';
    existing.revokedAt = existing.revokedAt ?? revokedAt;
    existing.revokedBy = existing.revokedBy ?? ownerId;
    existing.lastDisconnectedAt = revokedAt;
    this.deviceVersions.set(deviceId, this.nextVersionToken());
    await this.persist();
    return { ok: true, device: { ...existing, capabilities: [...existing.capabilities] } };
  }

  public async revokeDeviceAtomicallyWithEvent(
    request: AtomicDeviceRevocationRequest,
  ): Promise<AtomicDeviceRevocationResult> {
    const validated = validateAtomicDeviceRevocationRequest(request);
    if (!validated.ok) {
      return { ok: false, reason: validated.reason };
    }

    const { sanitizedDevice, sanitizedConnection, sanitizedEvent } = validated;

    // Phase 1: Validate ALL preconditions synchronously before mutating any state.
    const existingDev = this.state.devices[request.deviceId];
    if (!existingDev) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (existingDev.ownerId !== request.ownerId) {
      return { ok: false, reason: 'OWNER_MISMATCH' };
    }
    const existingDevVersion = this.ensureDeviceVersion(request.deviceId);
    if (existingDevVersion !== request.expectedDeviceUpdateTime) {
      return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'FAILED_PRECONDITION' };
    }

    const existingConn = this.state.connections[request.deviceId];
    const existingConnVersion = existingConn ? this.ensureConnectionVersion(request.deviceId) : undefined;
    if (request.connectionUpdate !== null) {
      if (
        !existingConn ||
        existingConn.ownerId !== request.ownerId ||
        existingConnVersion !== request.connectionUpdate.expectedUpdateTime ||
        existingConn.connectionId !== request.connectionUpdate.expectedConnectionId ||
        existingConn.fencingToken !== request.connectionUpdate.expectedFencingToken
      ) {
        return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'FAILED_PRECONDITION' };
      }
    }

    if (sanitizedEvent.eventId in this.state.revocationEvents) {
      return { ok: false, reason: 'PRECONDITION_CONFLICT', grpcStatus: 'ALREADY_EXISTS' };
    }

    // Phase 2: Apply all writes synchronously together; rollback all if disk persist fails.
    const prevDevSnapshot: CompanionDeviceRecord = {
      ...existingDev,
      capabilities: [...existingDev.capabilities],
    };
    const prevConnSnapshot: DeviceConnectionRecord | undefined = existingConn
      ? { ...existingConn }
      : undefined;

    this.state.devices[request.deviceId] = {
      ...sanitizedDevice,
      capabilities: [...sanitizedDevice.capabilities],
    };
    this.deviceVersions.set(request.deviceId, this.nextVersionToken());

    if (request.connectionUpdate !== null && sanitizedConnection) {
      this.state.connections[request.deviceId] = { ...sanitizedConnection };
      this.connectionVersions.set(request.deviceId, this.nextVersionToken());
    }

    this.state.revocationEvents[sanitizedEvent.eventId] = { ...sanitizedEvent };
    this.pruneExpiredSecurityRecords(sanitizedEvent.createdAtMs);

    try {
      await this.persist();
    } catch (err) {
      this.state.devices[request.deviceId] = prevDevSnapshot;
      this.deviceVersions.set(request.deviceId, existingDevVersion);
      if (request.connectionUpdate !== null && prevConnSnapshot && existingConnVersion) {
        this.state.connections[request.deviceId] = prevConnSnapshot;
        this.connectionVersions.set(request.deviceId, existingConnVersion);
      }
      delete this.state.revocationEvents[sanitizedEvent.eventId];
      throw err;
    }

    return {
      ok: true,
      device: { ...sanitizedDevice, capabilities: [...sanitizedDevice.capabilities] },
      connection: sanitizedConnection ? { ...sanitizedConnection } : null,
      revocationEvent: { ...sanitizedEvent },
    };
  }

  public async updateDeviceHeartbeat(
    deviceId: string,
    ownerId: string,
    lastSeenAt: string,
  ): Promise<boolean> {
    if (!deviceId || !ownerId || !lastSeenAt) {
      return false;
    }
    const rec = this.state.devices[deviceId];
    if (!rec || rec.ownerId !== ownerId || rec.pairingStatus !== 'authorized') {
      return false;
    }
    // Safe field-only update on the authoritative in-memory record: never touch
    // pairingStatus, credentialVerifier, ownerId, or revocation metadata.
    rec.lastSeenAt = lastSeenAt;
    this.deviceVersions.set(deviceId, this.nextVersionToken());
    await this.persist();
    return true;
  }

  public async updateDeviceMetadata(
    deviceId: string,
    ownerId: string,
    metadata: DeviceMetadataUpdate,
  ): Promise<boolean> {
    if (!deviceId || !ownerId) {
      return false;
    }
    const rec = this.state.devices[deviceId];
    if (!rec || rec.ownerId !== ownerId || rec.pairingStatus !== 'authorized') {
      return false;
    }
    if (typeof metadata.deviceName === 'string' && metadata.deviceName.trim().length > 0) {
      rec.deviceName = metadata.deviceName.trim().slice(0, 128);
    }
    if (typeof metadata.clientVersion === 'string' && metadata.clientVersion.trim().length > 0) {
      rec.clientVersion = metadata.clientVersion.trim().slice(0, 64);
    }
    if (typeof metadata.platform === 'string' && metadata.platform.trim().length > 0) {
      rec.platform = metadata.platform.trim().slice(0, 64);
    }
    rec.capabilities = sanitizeCapabilities(['connection_status']);
    this.deviceVersions.set(deviceId, this.nextVersionToken());
    await this.persist();
    return true;
  }

  public async getDevice(deviceId: string): Promise<CompanionDeviceRecord | null> {
    const rec = this.state.devices[deviceId];
    return rec ? { ...rec, capabilities: [...rec.capabilities] as CompanionCapability[] } : null;
  }

  public async getDeviceWithVersion(
    deviceId: string,
  ): Promise<VersionedRecord<CompanionDeviceRecord> | null> {
    const rec = this.state.devices[deviceId];
    if (!rec) return null;
    return {
      record: { ...rec, capabilities: [...rec.capabilities] as CompanionCapability[] },
      updateTime: this.ensureDeviceVersion(deviceId),
    };
  }

  public async listDevicesByOwner(ownerId: string): Promise<CompanionDeviceRecord[]> {
    return Object.values(this.state.devices)
      .filter((d) => d.ownerId === ownerId)
      .map((d) => ({ ...d, capabilities: [...d.capabilities] as CompanionCapability[] }));
  }

  private pruneExpiredSecurityRecords(nowMs: number): void {
    let pruned = 0;
    for (const [hash, rec] of Object.entries(this.state.revokedSessions)) {
      if (pruned >= MAX_DEV_PRUNE_PER_WRITE) break;
      const ttlMs = Date.parse(rec.expireAt);
      if (Number.isFinite(ttlMs) && nowMs >= ttlMs && nowMs >= rec.expiresAtMs) {
        delete this.state.revokedSessions[hash];
        pruned += 1;
      }
    }
    for (const [keyHash, rec] of Object.entries(this.state.rateLimits)) {
      if (pruned >= MAX_DEV_PRUNE_PER_WRITE) break;
      const ttlMs = Date.parse(rec.expireAt);
      if (Number.isFinite(ttlMs) && nowMs >= ttlMs && nowMs >= rec.expiresAtMs) {
        delete this.state.rateLimits[keyHash];
        pruned += 1;
      }
    }
    for (const [eventId, rec] of Object.entries(this.state.revocationEvents)) {
      if (pruned >= MAX_DEV_PRUNE_PER_WRITE) break;
      const ttlMs = Date.parse(rec.expireAt);
      if (Number.isFinite(ttlMs) && nowMs >= ttlMs) {
        delete this.state.revocationEvents[eventId];
        pruned += 1;
      }
    }
    for (const [eventId, rec] of Object.entries(this.state.pairingEvents)) {
      if (pruned >= MAX_DEV_PRUNE_PER_WRITE) break;
      const ttlMs = Date.parse(rec.expireAt);
      if (Number.isFinite(ttlMs) && nowMs >= ttlMs) {
        delete this.state.pairingEvents[eventId];
        pruned += 1;
      }
    }
    // Prune all expired replay records without sharing the 50-item cap so flood bursts cannot linger
    for (const [replayKey, rec] of Object.entries(this.state.replayIds)) {
      const ttlMs = Date.parse(rec.expireAt);
      if (Number.isFinite(ttlMs) && nowMs >= ttlMs && nowMs >= rec.expiresAtMs) {
        delete this.state.replayIds[replayKey];
      }
    }
  }

  public async revokeSession(record: RevokedSessionRecord): Promise<void> {
    if (
      !SESSION_HASH_REGEX.test(record.sessionIdHash) ||
      !record.ownerId ||
      !record.ownerId.trim()
    ) {
      throw new CompanionStorageUnavailableError('Invalid session revocation record.');
    }
    const existing = this.state.revokedSessions[record.sessionIdHash];
    if (existing) {
      if (existing.ownerId !== record.ownerId) {
        throw new CompanionStorageUnavailableError('Session revocation ownership mismatch.');
      }
      return;
    }
    this.state.revokedSessions[record.sessionIdHash] = { ...record };
    this.pruneExpiredSecurityRecords(record.revokedAtMs);
    await this.persist();
  }

  public async isSessionRevoked(sessionIdHash: string, ownerId: string): Promise<boolean> {
    if (!SESSION_HASH_REGEX.test(sessionIdHash) || !ownerId || !ownerId.trim()) {
      return true;
    }
    return Boolean(this.state.revokedSessions[sessionIdHash]);
  }

  public async consumeRateLimitAtomically(
    request: RateLimitConsumeRequest,
  ): Promise<RateLimitResult> {
    if (
      !RATE_LIMIT_KEY_REGEX.test(request.keyHash) ||
      !request.keyHash.startsWith(`${request.scope}_`) ||
      !Number.isInteger(request.maxAttempts) ||
      request.maxAttempts < 1 ||
      !Number.isFinite(request.windowMs) ||
      request.windowMs < 1000 ||
      !Number.isFinite(request.nowMs)
    ) {
      throw new CompanionStorageUnavailableError('Invalid distributed rate-limit request.');
    }

    const existing = this.state.rateLimits[request.keyHash];
    if (existing && existing.scope !== request.scope) {
      throw new CompanionStorageUnavailableError('Rate-limit bucket scope mismatch.');
    }

    const fresh = existing
      ? pruneWindowTimestamps(existing.timestamps, request.windowMs, request.nowMs)
      : [];

    if (fresh.length >= request.maxAttempts) {
      const oldest = fresh[0] ?? request.nowMs;
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(1000, request.windowMs - (request.nowMs - oldest)),
        count: fresh.length,
      };
    }

    // Mutate synchronously before awaiting disk persist so concurrent ticks cannot bypass limit
    const nextTimestamps = [...fresh, request.nowMs].sort((a, b) => a - b);
    const newest = nextTimestamps[nextTimestamps.length - 1] ?? request.nowMs;
    const expiresAtMs = newest + request.windowMs;
    const expireAtMs = expiresAtMs + FIRESTORE_TTL_SAFETY_BUFFER_MS;

    this.state.rateLimits[request.keyHash] = {
      keyHash: request.keyHash,
      scope: request.scope,
      timestamps: nextTimestamps,
      maxAttempts: request.maxAttempts,
      windowMs: request.windowMs,
      updatedAt: new Date(request.nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      expireAt: new Date(expireAtMs).toISOString(),
    };
    this.pruneExpiredSecurityRecords(request.nowMs);
    await this.persist();

    const remaining = Math.max(0, request.maxAttempts - nextTimestamps.length);
    const oldest = nextTimestamps[0] ?? request.nowMs;
    const retryAfterMs =
      remaining === 0 ? Math.max(1000, request.windowMs - (request.nowMs - oldest)) : 0;

    return {
      allowed: true,
      remaining,
      retryAfterMs,
      count: nextTimestamps.length,
    };
  }

  public async getRateLimitState(
    keyHash: string,
    scope: RateLimitScope,
    maxAttempts: number,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitResult> {
    if (!RATE_LIMIT_KEY_REGEX.test(keyHash) || !keyHash.startsWith(`${scope}_`)) {
      throw new CompanionStorageUnavailableError('Invalid distributed rate-limit key.');
    }
    const existing = this.state.rateLimits[keyHash];
    if (!existing) {
      return { allowed: true, remaining: maxAttempts, retryAfterMs: 0, count: 0 };
    }
    if (existing.scope !== scope) {
      throw new CompanionStorageUnavailableError('Rate-limit bucket scope mismatch.');
    }
    const fresh = pruneWindowTimestamps(existing.timestamps, windowMs, nowMs);
    if (fresh.length >= maxAttempts) {
      const oldest = fresh[0] ?? nowMs;
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(1000, windowMs - (nowMs - oldest)),
        count: fresh.length,
      };
    }
    return {
      allowed: true,
      remaining: Math.max(0, maxAttempts - fresh.length),
      retryAfterMs: 0,
      count: fresh.length,
    };
  }

  public async resetRateLimit(keyHash: string): Promise<void> {
    if (!RATE_LIMIT_KEY_REGEX.test(keyHash)) {
      throw new CompanionStorageUnavailableError('Invalid distributed rate-limit key.');
    }
    if (keyHash in this.state.rateLimits) {
      delete this.state.rateLimits[keyHash];
      await this.persist();
    }
  }

  public async registerInstance(record: RelayInstanceRecord): Promise<void> {
    if (!IDENTIFIER_REGEX.test(record.instanceId)) {
      throw new CompanionStorageUnavailableError('Invalid relay instance ID.');
    }
    if (record.instanceId in this.state.instances) {
      throw new CompanionStorageUnavailableError('Instance ID already exists.', {
        code: 'INSTANCE_ID_ALREADY_EXISTS',
        isAmbiguousOutcome: false,
      });
    }
    this.state.instances[record.instanceId] = { ...record };
    this.instanceVersions.set(record.instanceId, this.nextVersionToken());
    await this.persist();
  }

  public async renewInstanceLease(
    instanceId: string,
    expectedEpoch: number,
    nowMs: number,
    leaseTtlMs: number,
  ): Promise<RelayInstanceRecord | null> {
    const existing = this.state.instances[instanceId];
    if (!existing || existing.status !== 'active' || existing.leaseEpoch !== expectedEpoch) {
      return null;
    }
    const leaseExpiresAtMs = nowMs + leaseTtlMs;
    const expireAtMs = leaseExpiresAtMs + INSTANCE_TTL_RETENTION_MS;
    const updated: RelayInstanceRecord = {
      ...existing,
      leaseEpoch: existing.leaseEpoch + 1,
      lastHeartbeatAt: new Date(nowMs).toISOString(),
      lastHeartbeatAtMs: nowMs,
      leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
      leaseExpiresAtMs,
      expireAt: new Date(expireAtMs).toISOString(),
    };
    this.state.instances[instanceId] = updated;
    this.instanceVersions.set(instanceId, this.nextVersionToken());
    await this.persist();
    return { ...updated };
  }

  public async markInstanceStopped(
    instanceId: string,
    expectedEpoch: number,
    nowMs: number,
  ): Promise<boolean> {
    const existing = this.state.instances[instanceId];
    if (!existing) return false;
    if (existing.status === 'stopped') return true;
    if (expectedEpoch > 0 && existing.leaseEpoch < expectedEpoch) return false;
    const nowIso = new Date(nowMs).toISOString();
    const expireAtMs = nowMs + INSTANCE_TTL_RETENTION_MS;
    existing.status = 'stopped';
    existing.leaseEpoch += 1;
    existing.leaseExpiresAt = nowIso;
    existing.leaseExpiresAtMs = nowMs;
    existing.stoppedAt = nowIso;
    existing.expireAt = new Date(expireAtMs).toISOString();
    this.instanceVersions.set(instanceId, this.nextVersionToken());
    await this.persist();
    return true;
  }

  public async getInstance(instanceId: string): Promise<RelayInstanceRecord | null> {
    const rec = this.state.instances[instanceId];
    return rec ? { ...rec } : null;
  }

  public async listStaleInstances(
    nowMs: number,
    limit = STALE_INSTANCE_CLEANUP_LIMIT,
    afterCursor?: StaleInstanceCursor | null,
  ): Promise<VersionedRecord<RelayInstanceRecord>[]> {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new CompanionStorageUnavailableError('Invalid stale instance cleanup timestamp.');
    }

    let validatedCursor: StaleInstanceCursor | null = null;
    if (afterCursor !== undefined && afterCursor !== null) {
      if (
        typeof afterCursor !== 'object' ||
        typeof afterCursor.leaseExpiresAtMs !== 'number' ||
        !Number.isSafeInteger(afterCursor.leaseExpiresAtMs) ||
        afterCursor.leaseExpiresAtMs < 0 ||
        typeof afterCursor.instanceId !== 'string' ||
        !IDENTIFIER_REGEX.test(afterCursor.instanceId)
      ) {
        throw new CompanionStorageUnavailableError('Invalid stale instance pagination cursor.');
      }
      validatedCursor = {
        leaseExpiresAtMs: afterCursor.leaseExpiresAtMs,
        instanceId: afterCursor.instanceId,
      };
    }

    const boundedNowMs = Math.floor(nowMs);
    const boundedLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    return Object.values(this.state.instances)
      .filter((rec) => {
        if (rec.status !== 'active' || rec.leaseExpiresAtMs > boundedNowMs) return false;
        if (!validatedCursor) return true;
        if (rec.leaseExpiresAtMs !== validatedCursor.leaseExpiresAtMs) {
          return rec.leaseExpiresAtMs > validatedCursor.leaseExpiresAtMs;
        }
        return (
          Buffer.compare(
            Buffer.from(rec.instanceId, 'utf8'),
            Buffer.from(validatedCursor.instanceId, 'utf8'),
          ) > 0
        );
      })
      .sort((a, b) => {
        if (a.leaseExpiresAtMs !== b.leaseExpiresAtMs) {
          return a.leaseExpiresAtMs - b.leaseExpiresAtMs;
        }
        return Buffer.compare(
          Buffer.from(a.instanceId, 'utf8'),
          Buffer.from(b.instanceId, 'utf8'),
        );
      })
      .slice(0, boundedLimit)
      .map((rec) => ({
        record: { ...rec },
        updateTime: this.ensureInstanceVersion(rec.instanceId),
      }));
  }

  public async markInstanceStoppedAtomically(
    instanceId: string,
    nowMs: number,
    options?: {
      expectedUpdateTime?: string;
      expectedEpoch?: number;
    },
  ): Promise<boolean> {
    if (!IDENTIFIER_REGEX.test(instanceId) || !Number.isFinite(nowMs) || nowMs < 0) {
      return false;
    }
    const existing = this.state.instances[instanceId];
    if (!existing) return false;

    const currentVersion = this.ensureInstanceVersion(instanceId);
    if (options?.expectedUpdateTime && currentVersion !== options.expectedUpdateTime) {
      return false;
    }
    if (existing.status !== 'active') return false;
    if (
      options?.expectedEpoch !== undefined &&
      existing.leaseEpoch !== options.expectedEpoch
    ) {
      return false;
    }
    if (!Number.isFinite(existing.leaseExpiresAtMs) || existing.leaseExpiresAtMs > nowMs) {
      return false;
    }

    const nowIso = new Date(nowMs).toISOString();
    const existingExpireAtMs = Date.parse(existing.expireAt);
    const minRetentionExpireAtMs = nowMs + INSTANCE_TTL_RETENTION_MS;
    const expireAtMs = Number.isFinite(existingExpireAtMs)
      ? Math.max(existingExpireAtMs, minRetentionExpireAtMs)
      : minRetentionExpireAtMs;

    existing.status = 'stopped';
    existing.leaseEpoch += 1;
    existing.stoppedAt = existing.stoppedAt ?? nowIso;
    existing.expireAt = new Date(expireAtMs).toISOString();
    this.instanceVersions.set(instanceId, this.nextVersionToken());
    await this.persist();
    return true;
  }

  public async cleanupStaleInstances(
    nowMs: number,
    limit = STALE_INSTANCE_CLEANUP_LIMIT,
  ): Promise<number> {
    const candidates = await this.listStaleInstances(nowMs, limit, null);
    let cleaned = 0;
    for (const candidate of candidates) {
      const stopped = await this.markInstanceStoppedAtomically(
        candidate.record.instanceId,
        nowMs,
        {
          expectedUpdateTime: candidate.updateTime,
          expectedEpoch: candidate.record.leaseEpoch,
        },
      );
      if (stopped) {
        cleaned += 1;
      }
    }
    return cleaned;
  }

  public async registerDeviceConnectionAtomically(
    request: RegisterDeviceConnectionRequest,
  ): Promise<RegisterDeviceConnectionResult> {
    if (
      !IDENTIFIER_REGEX.test(request.deviceId) ||
      !request.ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(request.instanceId) ||
      !IDENTIFIER_REGEX.test(request.connectionId) ||
      !Number.isFinite(request.nowMs) ||
      !Number.isFinite(request.leaseTtlMs) ||
      request.leaseTtlMs < 1000
    ) {
      throw new CompanionStorageUnavailableError('Invalid device connection registration request.');
    }

    const precondition = request.precondition;
    if (precondition) {
      if (precondition.mode === 'takeover') {
        if (
          !IDENTIFIER_REGEX.test(precondition.expectedConnectionId) ||
          !Number.isInteger(precondition.expectedFencingToken) ||
          precondition.expectedFencingToken < 1
        ) {
          throw new CompanionStorageUnavailableError(
            'Invalid device connection takeover precondition.',
          );
        }
      } else if (precondition.mode !== 'create') {
        throw new CompanionStorageUnavailableError('Invalid device connection precondition mode.');
      }
    }

    // Phase 1: Synchronous atomic validation before mutating state
    const device = this.state.devices[request.deviceId];
    if (!device) return { ok: false, reason: 'DEVICE_NOT_FOUND' };
    if (device.ownerId !== request.ownerId) return { ok: false, reason: 'OWNER_MISMATCH' };
    if (device.pairingStatus !== 'authorized') return { ok: false, reason: 'DEVICE_REVOKED' };

    const existing = this.state.connections[request.deviceId] ?? null;
    if (precondition) {
      if (precondition.mode === 'create') {
        if (existing) {
          return {
            ok: false,
            reason: existing.status === 'revoked' ? 'DEVICE_REVOKED' : 'STALE_CONNECTION',
          };
        }
      } else {
        if (!existing) {
          return { ok: false, reason: 'STALE_CONNECTION' };
        }
        if (existing.status === 'revoked') {
          return { ok: false, reason: 'DEVICE_REVOKED' };
        }
        if (
          existing.connectionId !== precondition.expectedConnectionId ||
          existing.fencingToken !== precondition.expectedFencingToken
        ) {
          return { ok: false, reason: 'STALE_CONNECTION' };
        }
      }
    }

    const nextFencingToken = existing ? Math.max(1, existing.fencingToken + 1) : 1;
    const nowIso = new Date(request.nowMs).toISOString();
    const leaseExpiresAtMs = request.nowMs + request.leaseTtlMs;
    const expireAtMs = leaseExpiresAtMs + CONNECTION_TTL_RETENTION_MS;
    const record: DeviceConnectionRecord = {
      deviceId: request.deviceId,
      ownerId: request.ownerId,
      instanceId: request.instanceId,
      connectionId: request.connectionId,
      fencingToken: nextFencingToken,
      status: 'active',
      authorizationStatus: 'authorized',
      connectedAt: nowIso,
      connectedAtMs: request.nowMs,
      lastHeartbeatAt: nowIso,
      lastHeartbeatAtMs: request.nowMs,
      leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
      leaseExpiresAtMs,
      expireAt: new Date(expireAtMs).toISOString(),
    };

    const prevSnapshot = existing ? { ...existing } : undefined;
    const prevVersion = this.connectionVersions.get(request.deviceId);

    // Phase 2: Mutate synchronously and roll back if persist() fails
    this.state.connections[request.deviceId] = record;
    this.connectionVersions.set(request.deviceId, this.nextVersionToken());
    try {
      await this.persist();
    } catch (err) {
      if (prevSnapshot) {
        this.state.connections[request.deviceId] = prevSnapshot;
      } else {
        delete this.state.connections[request.deviceId];
      }
      if (prevVersion) {
        this.connectionVersions.set(request.deviceId, prevVersion);
      } else {
        this.connectionVersions.delete(request.deviceId);
      }
      throw err;
    }

    return {
      ok: true,
      connection: { ...record },
      replacedConnection: existing ? { ...existing } : null,
    };
  }

  public async renewDeviceConnectionLeaseAtomically(
    request: RenewDeviceConnectionLeaseRequest,
  ): Promise<RenewDeviceConnectionLeaseResult> {
    if (
      !IDENTIFIER_REGEX.test(request.deviceId) ||
      !request.ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(request.instanceId) ||
      !IDENTIFIER_REGEX.test(request.connectionId) ||
      !Number.isInteger(request.fencingToken) ||
      request.fencingToken < 1 ||
      !Number.isFinite(request.nowMs) ||
      !Number.isFinite(request.leaseTtlMs) ||
      request.leaseTtlMs < 1000
    ) {
      return { ok: false, reason: 'CONNECTION_NOT_FOUND' };
    }
    if (
      request.minInstanceEpoch !== undefined &&
      (!Number.isInteger(request.minInstanceEpoch) || request.minInstanceEpoch < 1)
    ) {
      return { ok: false, reason: 'INSTANCE_NOT_ACTIVE' };
    }
    if (
      request.instanceLeaseSafetyMarginMs !== undefined &&
      (!Number.isFinite(request.instanceLeaseSafetyMarginMs) ||
        request.instanceLeaseSafetyMarginMs < 0)
    ) {
      return { ok: false, reason: 'INSTANCE_LEASE_EXPIRED' };
    }

    const safetyMarginMs = normalizeLeaseSafetyMarginMs(
      request.instanceLeaseSafetyMarginMs,
      this.instanceLeaseSafetyMarginMs,
    );
    const callStartClockMs = this.nowFn();
    const callStartSteadyMs = Date.now();
    const currentEffectiveNowMs = (): number => {
      const elapsedMs = Math.max(
        0,
        this.nowFn() - callStartClockMs,
        Date.now() - callStartSteadyMs,
      );
      return request.nowMs + elapsedMs;
    };

    // Phase 1: Synchronous atomic validation across device, owning instance, and connection
    const device = this.state.devices[request.deviceId];
    if (!device) return { ok: false, reason: 'DEVICE_NOT_FOUND' };
    if (device.ownerId !== request.ownerId) return { ok: false, reason: 'OWNER_MISMATCH' };
    if (device.pairingStatus !== 'authorized') return { ok: false, reason: 'DEVICE_REVOKED' };

    const existing = this.state.connections[request.deviceId];
    if (!existing) return { ok: false, reason: 'CONNECTION_NOT_FOUND' };
    if (existing.status === 'revoked') return { ok: false, reason: 'CONNECTION_REVOKED' };
    if (
      existing.status !== 'active' ||
      existing.ownerId !== request.ownerId ||
      existing.instanceId !== request.instanceId ||
      existing.connectionId !== request.connectionId ||
      existing.fencingToken !== request.fencingToken
    ) {
      return { ok: false, reason: 'CONNECTION_SUPERSEDED' };
    }

    const instance = this.state.instances[request.instanceId];
    if (!instance) return { ok: false, reason: 'INSTANCE_NOT_FOUND' };
    if (
      instance.status !== 'active' ||
      !Number.isInteger(instance.leaseEpoch) ||
      instance.leaseEpoch < 1 ||
      (request.minInstanceEpoch !== undefined && instance.leaseEpoch < request.minInstanceEpoch)
    ) {
      return { ok: false, reason: 'INSTANCE_NOT_ACTIVE' };
    }

    const prePersistNowMs = currentEffectiveNowMs();
    if (prePersistNowMs >= existing.leaseExpiresAtMs) {
      return { ok: false, reason: 'LEASE_EXPIRED' };
    }
    const remainingInstanceLeaseMs = instance.leaseExpiresAtMs - prePersistNowMs;
    if (
      !Number.isFinite(instance.leaseExpiresAtMs) ||
      remainingInstanceLeaseMs <= safetyMarginMs
    ) {
      return { ok: false, reason: 'INSTANCE_LEASE_EXPIRED' };
    }

    // Phase 2: Synchronous mutation + rollback on persist() failure
    const prevSnapshot: DeviceConnectionRecord = { ...existing };
    const prevVersion = this.connectionVersions.get(request.deviceId);
    const nowIso = new Date(prePersistNowMs).toISOString();
    const leaseExpiresAtMs = prePersistNowMs + request.leaseTtlMs;
    const expireAtMs = leaseExpiresAtMs + CONNECTION_TTL_RETENTION_MS;
    const updated: DeviceConnectionRecord = {
      ...existing,
      lastHeartbeatAt: nowIso,
      lastHeartbeatAtMs: prePersistNowMs,
      leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
      leaseExpiresAtMs,
      expireAt: new Date(expireAtMs).toISOString(),
    };
    this.state.connections[request.deviceId] = updated;
    this.connectionVersions.set(request.deviceId, this.nextVersionToken());
    try {
      await this.persist();
    } catch (err) {
      this.state.connections[request.deviceId] = prevSnapshot;
      if (prevVersion) {
        this.connectionVersions.set(request.deviceId, prevVersion);
      } else {
        this.connectionVersions.delete(request.deviceId);
      }
      throw err;
    }

    const postPersistNowMs = currentEffectiveNowMs();
    const latestInstance = this.state.instances[request.instanceId];
    if (
      !latestInstance ||
      latestInstance.status !== 'active' ||
      !Number.isFinite(latestInstance.leaseExpiresAtMs) ||
      postPersistNowMs >= latestInstance.leaseExpiresAtMs
    ) {
      await this.releaseDeviceConnectionAndMarkDisconnectedAtomically({
        deviceId: request.deviceId,
        ownerId: request.ownerId,
        instanceId: request.instanceId,
        connectionId: request.connectionId,
        fencingToken: request.fencingToken,
        nowMs: postPersistNowMs,
      }).catch(() => undefined);
      if (!latestInstance) {
        return { ok: false, reason: 'INSTANCE_NOT_FOUND' };
      }
      if (latestInstance.status !== 'active') {
        return { ok: false, reason: 'INSTANCE_NOT_ACTIVE' };
      }
      return { ok: false, reason: 'INSTANCE_LEASE_EXPIRED' };
    }

    return { ok: true, connection: { ...updated } };
  }

  public async releaseDeviceConnectionAtomically(
    deviceId: string,
    ownerId: string,
    instanceId: string,
    connectionId: string,
    fencingToken: number,
    nowMs: number,
  ): Promise<boolean> {
    const existing = this.state.connections[deviceId];
    if (
      !existing ||
      existing.ownerId !== ownerId ||
      existing.instanceId !== instanceId ||
      existing.connectionId !== connectionId ||
      existing.fencingToken !== fencingToken ||
      existing.status !== 'active'
    ) {
      return false;
    }
    const prevSnapshot: DeviceConnectionRecord = { ...existing };
    const prevVersion = this.connectionVersions.get(deviceId);
    const nowIso = new Date(nowMs).toISOString();
    const expireAtMs = nowMs + CONNECTION_TTL_RETENTION_MS;
    existing.status = 'disconnected';
    existing.leaseExpiresAt = nowIso;
    existing.leaseExpiresAtMs = nowMs;
    existing.disconnectedAt = nowIso;
    existing.expireAt = new Date(expireAtMs).toISOString();
    this.connectionVersions.set(deviceId, this.nextVersionToken());
    try {
      await this.persist();
    } catch (err) {
      this.state.connections[deviceId] = prevSnapshot;
      if (prevVersion) {
        this.connectionVersions.set(deviceId, prevVersion);
      } else {
        this.connectionVersions.delete(deviceId);
      }
      throw err;
    }
    return true;
  }

  public async releaseDeviceConnectionAndMarkDisconnectedAtomically(
    request: ReleaseDeviceConnectionAndMarkDisconnectedRequest,
  ): Promise<AtomicDeviceDisconnectResult> {
    if (
      !IDENTIFIER_REGEX.test(request.deviceId) ||
      !request.ownerId?.trim() ||
      !IDENTIFIER_REGEX.test(request.instanceId) ||
      !IDENTIFIER_REGEX.test(request.connectionId) ||
      !Number.isInteger(request.fencingToken) ||
      request.fencingToken < 1 ||
      !Number.isFinite(request.nowMs) ||
      request.nowMs < 0
    ) {
      return { ok: false, reason: 'INVALID_INPUT' };
    }

    // Phase 1: Synchronous atomic validation of BOTH connection and device before mutation
    const existingConn = this.state.connections[request.deviceId];
    if (!existingConn) {
      return { ok: false, reason: 'CONNECTION_NOT_FOUND' };
    }
    const existingDev = this.state.devices[request.deviceId];
    if (!existingDev) {
      return { ok: false, reason: 'DEVICE_NOT_FOUND' };
    }

    if (
      existingConn.ownerId !== request.ownerId ||
      existingDev.ownerId !== request.ownerId
    ) {
      return { ok: false, reason: 'OWNER_MISMATCH' };
    }
    if (existingConn.status === 'revoked') {
      return { ok: false, reason: 'CONNECTION_REVOKED' };
    }
    if (existingDev.pairingStatus !== 'authorized') {
      return { ok: false, reason: 'DEVICE_REVOKED' };
    }
    if (
      existingConn.status !== 'active' ||
      existingConn.instanceId !== request.instanceId ||
      existingConn.connectionId !== request.connectionId ||
      existingConn.fencingToken !== request.fencingToken
    ) {
      return { ok: false, reason: 'CONNECTION_SUPERSEDED' };
    }

    // Phase 2: Mutate both atomically and roll back both if persist() fails
    const prevConnSnapshot: DeviceConnectionRecord = { ...existingConn };
    const prevDevSnapshot: CompanionDeviceRecord = {
      ...existingDev,
      capabilities: [...existingDev.capabilities],
    };
    const prevConnVersion = this.connectionVersions.get(request.deviceId);
    const prevDevVersion = this.deviceVersions.get(request.deviceId);

    const nowIso = new Date(request.nowMs).toISOString();
    const expireAtMs = request.nowMs + CONNECTION_TTL_RETENTION_MS;

    const nextConn: DeviceConnectionRecord = {
      ...existingConn,
      status: 'disconnected',
      leaseExpiresAt: nowIso,
      leaseExpiresAtMs: request.nowMs,
      disconnectedAt: nowIso,
      expireAt: new Date(expireAtMs).toISOString(),
    };
    const nextDev: CompanionDeviceRecord = {
      ...existingDev,
      capabilities: sanitizeCapabilities(existingDev.capabilities),
      connectionStatus: 'disconnected',
      lastDisconnectedAt: nowIso,
    };

    this.state.connections[request.deviceId] = nextConn;
    this.state.devices[request.deviceId] = nextDev;
    this.connectionVersions.set(request.deviceId, this.nextVersionToken());
    this.deviceVersions.set(request.deviceId, this.nextVersionToken());

    try {
      await this.persist();
    } catch (err) {
      this.state.connections[request.deviceId] = prevConnSnapshot;
      this.state.devices[request.deviceId] = prevDevSnapshot;
      if (prevConnVersion) {
        this.connectionVersions.set(request.deviceId, prevConnVersion);
      } else {
        this.connectionVersions.delete(request.deviceId);
      }
      if (prevDevVersion) {
        this.deviceVersions.set(request.deviceId, prevDevVersion);
      } else {
        this.deviceVersions.delete(request.deviceId);
      }
      throw err;
    }

    return {
      ok: true,
      connection: { ...nextConn },
      device: { ...nextDev, capabilities: [...nextDev.capabilities] },
    };
  }

  public async markDeviceConnectionRevoked(
    deviceId: string,
    ownerId: string,
    revokedAt: string,
  ): Promise<DeviceConnectionRecord | null> {
    const existing = this.state.connections[deviceId];
    if (!existing || existing.ownerId !== ownerId) {
      return null;
    }
    const revokedAtMs = Date.parse(revokedAt);
    const effectiveNowMs = Number.isFinite(revokedAtMs) ? revokedAtMs : Date.now();
    existing.fencingToken += 1;
    existing.status = 'revoked';
    existing.authorizationStatus = 'revoked';
    existing.leaseExpiresAt = revokedAt;
    existing.leaseExpiresAtMs = effectiveNowMs;
    existing.revokedAt = revokedAt;
    existing.disconnectedAt = existing.disconnectedAt ?? revokedAt;
    existing.expireAt = new Date(effectiveNowMs + CONNECTION_TTL_RETENTION_MS).toISOString();
    this.connectionVersions.set(deviceId, this.nextVersionToken());
    await this.persist();
    return { ...existing };
  }

  public async getDeviceConnection(deviceId: string): Promise<DeviceConnectionRecord | null> {
    const rec = this.state.connections[deviceId];
    return rec ? { ...rec } : null;
  }

  public async getDeviceConnectionWithVersion(
    deviceId: string,
  ): Promise<VersionedRecord<DeviceConnectionRecord> | null> {
    const rec = this.state.connections[deviceId];
    if (!rec) return null;
    return {
      record: { ...rec },
      updateTime: this.ensureConnectionVersion(deviceId),
    };
  }

  public async listDeviceConnectionsByOwner(ownerId: string): Promise<DeviceConnectionRecord[]> {
    return Object.values(this.state.connections)
      .filter((c) => c.ownerId === ownerId)
      .map((c) => ({ ...c }));
  }

  public async createRevocationEvent(event: RevocationEventRecord): Promise<void> {
    if (!(event.eventId in this.state.revocationEvents)) {
      this.state.revocationEvents[event.eventId] = { ...event };
      this.pruneExpiredSecurityRecords(event.createdAtMs);
      await this.persist();
    }
  }

  public async getRevocationEvent(eventId: string): Promise<RevocationEventRecord | null> {
    const rec = this.state.revocationEvents[eventId];
    return rec ? { ...rec } : null;
  }

  public async listRevocationEventsSince(
    sinceCreatedAtMs: number,
    limit = EVENT_POLL_QUERY_LIMIT,
    afterCursor?: RevocationEventCursor | null,
  ): Promise<RevocationEventRecord[]> {
    if (!Number.isFinite(sinceCreatedAtMs) || sinceCreatedAtMs < 0) {
      throw new CompanionStorageUnavailableError('Invalid revocation event query timestamp.');
    }

    let validatedCursor: RevocationEventCursor | null = null;
    if (afterCursor !== undefined && afterCursor !== null) {
      if (
        typeof afterCursor !== 'object' ||
        typeof afterCursor.createdAtMs !== 'number' ||
        !Number.isSafeInteger(afterCursor.createdAtMs) ||
        afterCursor.createdAtMs < 0 ||
        typeof afterCursor.eventId !== 'string' ||
        !IDENTIFIER_REGEX.test(afterCursor.eventId)
      ) {
        throw new CompanionStorageUnavailableError('Invalid revocation event pagination cursor.');
      }
      validatedCursor = {
        createdAtMs: afterCursor.createdAtMs,
        eventId: afterCursor.eventId,
      };
    }

    const boundedSinceMs = Math.floor(sinceCreatedAtMs);
    const boundedLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    return Object.values(this.state.revocationEvents)
      .filter((e) => {
        if (e.createdAtMs < boundedSinceMs) return false;
        if (!validatedCursor) return true;
        if (e.createdAtMs !== validatedCursor.createdAtMs) {
          return e.createdAtMs > validatedCursor.createdAtMs;
        }
        return (
          Buffer.compare(
            Buffer.from(e.eventId, 'utf8'),
            Buffer.from(validatedCursor.eventId, 'utf8'),
          ) > 0
        );
      })
      .sort((a, b) => {
        if (a.createdAtMs !== b.createdAtMs) {
          return a.createdAtMs - b.createdAtMs;
        }
        return Buffer.compare(Buffer.from(a.eventId, 'utf8'), Buffer.from(b.eventId, 'utf8'));
      })
      .slice(0, boundedLimit)
      .map((e) => ({ ...e }));
  }

  public async createPairingEvent(event: PairingEventRecord): Promise<void> {
    if (event.eventId in this.state.pairingEvents) {
      throw new CompanionStorageUnavailableError('Pairing event ID conflict.');
    }
    this.state.pairingEvents[event.eventId] = { ...event };
    this.pruneExpiredSecurityRecords(event.createdAtMs);
    await this.persist();
  }

  public async getPairingEvent(eventId: string): Promise<PairingEventRecord | null> {
    const rec = this.state.pairingEvents[eventId];
    if (!rec) return null;
    return {
      ...rec,
      ...(rec.capabilities ? { capabilities: [...rec.capabilities] } : {}),
      ...(rec.sealedCredential ? { sealedCredential: { ...rec.sealedCredential } } : {}),
    };
  }

  public async listPairingEventsForInstance(
    targetInstanceId: string,
    limit = EVENT_POLL_QUERY_LIMIT,
  ): Promise<PairingEventRecord[]> {
    return Object.values(this.state.pairingEvents)
      .filter((e) => e.targetInstanceId === targetInstanceId && !e.consumed)
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  public async consumeAndDeletePairingEvent(
    eventId: string,
    targetInstanceId: string,
    targetConnectionId: string,
  ): Promise<boolean> {
    const existing = this.state.pairingEvents[eventId];
    if (
      !existing ||
      existing.consumed ||
      existing.targetInstanceId !== targetInstanceId ||
      existing.targetConnectionId !== targetConnectionId
    ) {
      return false;
    }
    delete this.state.pairingEvents[eventId];
    await this.persist();
    return true;
  }

  public async registerMessageReplayAtomically(record: ReplayIdRecord): Promise<boolean> {
    if (!REPLAY_KEY_REGEX.test(record.replayKey)) {
      throw new CompanionStorageUnavailableError('Invalid distributed replay ID record.');
    }
    this.pruneExpiredSecurityRecords(record.recordedAtMs);
    if (record.replayKey in this.state.replayIds) {
      return false;
    }
    // Mutate synchronously before awaiting disk persist so concurrent ticks cannot bypass replay protection
    this.state.replayIds[record.replayKey] = { ...record };
    await this.persist();
    return true;
  }
}

// ============================================================================
// Store Factory
// ============================================================================

export interface CreateCompanionStoreOptions {
  env?: NodeJS.ProcessEnv;
  devFilePath?: string;
}

export function createCompanionStore(options: CreateCompanionStoreOptions = {}): CompanionStore {
  const env = options.env ?? process.env;
  const isProduction = env.NODE_ENV === 'production';

  let serviceAccount: ServiceAccountKey | null = null;
  try {
    serviceAccount = parseServiceAccountFromEnv(env);
  } catch (err) {
    return new UnconfiguredCompanionStore(
      err instanceof Error ? err.message : 'Invalid Firestore service account configuration.',
    );
  }

  const projectId =
    env.EVO_COMPANION_FIRESTORE_PROJECT_ID?.trim() ||
    serviceAccount?.project_id?.trim() ||
    '';

  if (projectId) {
    return new FirestoreCompanionStore({
      projectId,
      databaseId: env.EVO_COMPANION_FIRESTORE_DATABASE_ID,
      serviceAccount,
      firestoreRequestTimeoutMs: parseTimeoutEnvVar(env.EVO_COMPANION_FIRESTORE_TIMEOUT_MS),
      metadataRequestTimeoutMs: parseTimeoutEnvVar(env.EVO_COMPANION_METADATA_TIMEOUT_MS),
      oauthTokenRequestTimeoutMs: parseTimeoutEnvVar(env.EVO_COMPANION_OAUTH_TIMEOUT_MS),
    });
  }

  if (isProduction) {
    return new UnconfiguredCompanionStore();
  }

  const devFile =
    options.devFilePath ||
    path.join(process.cwd(), '.evo-companion-dev-store.json');
  return new FileBackedDevCompanionStore(devFile);
}
