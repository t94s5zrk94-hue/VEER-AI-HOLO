import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  CompanionCapability,
  CompanionDeviceRecord,
  CompanionStore,
  DeviceMetadataUpdate,
  PairingCodeRecord,
  PairingRequestRecord,
  RateLimitConsumeRequest,
  RateLimitRecord,
  RateLimitResult,
  RateLimitScope,
  RevokedSessionRecord,
  StorageBackendMode,
} from './types.ts';
import { FIRESTORE_TTL_SAFETY_BUFFER_MS, sanitizeCapabilities } from './types.ts';

export class CompanionStorageUnavailableError extends Error {
  public readonly code = 'STORAGE_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'CompanionStorageUnavailableError';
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
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 12;
const DEFAULT_RETRY_BACKOFF_BASE_MS = 8;
const MAX_DEV_PRUNE_PER_WRITE = 50;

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

function createServiceAccountJwt(sa: ServiceAccountKey): string {
  const nowSec = Math.floor(Date.now() / 1000);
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

export interface FirestoreStoreConfig {
  projectId: string;
  databaseId?: string;
  serviceAccount: ServiceAccountKey | null;
  fetchFn?: typeof fetch;
  maxRateLimitRetries?: number;
  retryBackoffBaseMs?: number;
}

export class FirestoreCompanionStore implements CompanionStore {
  public readonly backendMode: StorageBackendMode = 'firestore';
  public readonly isProductionReady = true;

  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly serviceAccount: ServiceAccountKey | null;
  private readonly fetchFn: typeof fetch;
  private readonly maxRateLimitRetries: number;
  private readonly retryBackoffBaseMs: number;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;

  constructor(config: FirestoreStoreConfig) {
    this.projectId = config.projectId;
    this.databaseId = config.databaseId?.trim() || '(default)';
    this.serviceAccount = config.serviceAccount;
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init));
    this.maxRateLimitRetries = Math.min(
      30,
      Math.max(1, Math.floor(config.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES)),
    );
    this.retryBackoffBaseMs = Math.min(
      200,
      Math.max(0, Math.floor(config.retryBackoffBaseMs ?? DEFAULT_RETRY_BACKOFF_BASE_MS)),
    );
  }

  private get documentsBaseUrl(): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`;
  }

  private get databaseDocPrefix(): string {
    return `projects/${this.projectId}/databases/${this.databaseId}/documents`;
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAtMs - 60_000) {
      return this.cachedToken.token;
    }

    if (this.serviceAccount) {
      const assertion = createServiceAccountJwt(this.serviceAccount);
      const tokenUri = this.serviceAccount.token_uri || 'https://oauth2.googleapis.com/token';
      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      });
      const resp = await this.fetchFn(tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      if (!resp.ok) {
        throw new CompanionStorageUnavailableError(
          `Firestore authentication failed (HTTP ${resp.status}).`,
        );
      }
      const data = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new CompanionStorageUnavailableError('Firestore token exchange returned no token.');
      }
      this.cachedToken = {
        token: data.access_token,
        expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
      };
      return this.cachedToken.token;
    }

    // Fall back to Cloud Run / GCE Metadata Server ADC
    try {
      const resp = await this.fetchFn(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        { headers: { 'Metadata-Flavor': 'Google' } },
      );
      if (!resp.ok) {
        throw new CompanionStorageUnavailableError(
          `GCP metadata token unavailable (HTTP ${resp.status}).`,
        );
      }
      const data = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new CompanionStorageUnavailableError('GCP metadata returned no access token.');
      }
      this.cachedToken = {
        token: data.access_token,
        expiresAtMs: Date.now() + (data.expires_in ?? 1800) * 1000,
      };
      return this.cachedToken.token;
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError(
        'Unable to obtain Google Cloud credentials for Firestore.',
      );
    }
  }

  private async request<T>(url: string, init: RequestInit = {}): Promise<T> {
    try {
      const token = await this.getAccessToken();
      const resp = await this.fetchFn(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
      });
      if (!resp.ok) {
        throw new CompanionStorageUnavailableError(
          `Firestore request failed with status ${resp.status}.`,
        );
      }
      return (await resp.json()) as T;
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError('Firestore connectivity error.');
    }
  }

  private async getDocRaw(
    collection: string,
    docId: string,
  ): Promise<FirestoreDocument | null> {
    try {
      const token = await this.getAccessToken();
      const url = `${this.documentsBaseUrl}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
      const resp = await this.fetchFn(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.status === 404) return null;
      if (!resp.ok) {
        throw new CompanionStorageUnavailableError(
          `Firestore read failed with status ${resp.status}.`,
        );
      }
      return (await resp.json()) as FirestoreDocument;
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError('Firestore read connectivity error.');
    }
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

  private async runEqualQuery<T>(
    collection: string,
    fieldPath: string,
    value: string,
  ): Promise<T[]> {
    const url = `${this.documentsBaseUrl}:runQuery`;
    const rows = await this.request<Array<{ document?: FirestoreDocument }>>(url, {
      method: 'POST',
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: collection }],
          where: {
            fieldFilter: {
              field: { fieldPath },
              op: 'EQUAL',
              value: { stringValue: value },
            },
          },
        },
      }),
    });
    const out: T[] = [];
    for (const row of rows) {
      if (row.document) {
        out.push(decodeFirestoreDoc<T>(row.document));
      }
    }
    return out;
  }

  public async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    try {
      const token = await this.getAccessToken();
      const url = `${this.documentsBaseUrl}/${COL_DEVICES}?pageSize=1`;
      const resp = await this.fetchFn(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        return { ok: false, error: `Firestore health check returned HTTP ${resp.status}.` };
      }
      return { ok: true };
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

    try {
      const token = await this.getAccessToken();
      const commitUrl = `${this.documentsBaseUrl}:commit`;
      const resp = await this.fetchFn(commitUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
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
      });
      if (!resp.ok) {
        const { grpcStatus } = await parseFirestoreError(resp);
        if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
          return false;
        }
        throw new CompanionStorageUnavailableError(
          `Firestore atomic pairing commit failed (HTTP ${resp.status}).`,
        );
      }
      return true;
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError('Firestore atomic commit connectivity error.');
    }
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

  public async updatePairingRequest(record: PairingRequestRecord): Promise<void> {
    await this.setDoc(COL_PAIRING_REQUESTS, record.id, { ...record });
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

    try {
      const token = await this.getAccessToken();
      const resp = await this.fetchFn(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            lastSeenAt: encodeFirestoreValue(lastSeenAt),
          },
        }),
      });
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
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError('Firestore heartbeat patch connectivity error.');
    }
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

    try {
      const token = await this.getAccessToken();
      const resp = await this.fetchFn(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: encodeFirestoreFields(patchFields),
        }),
      });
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
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError('Firestore metadata patch connectivity error.');
    }
  }

  public async getDevice(deviceId: string): Promise<CompanionDeviceRecord | null> {
    const doc = await this.getDocRaw(COL_DEVICES, deviceId);
    if (!doc) return null;
    const parsed = decodeFirestoreDoc<CompanionDeviceRecord>(doc);
    parsed.capabilities = sanitizeCapabilities(parsed.capabilities);
    return parsed;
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

    try {
      const token = await this.getAccessToken();
      const commitUrl = `${this.documentsBaseUrl}:commit`;
      const resp = await this.fetchFn(commitUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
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
      });

      if (resp.ok) {
        return;
      }

      const { grpcStatus } = await parseFirestoreError(resp);
      if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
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

      throw new CompanionStorageUnavailableError(
        `Firestore session revocation write failed (HTTP ${resp.status}${grpcStatus ? ` ${grpcStatus}` : ''}).`,
      );
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError('Firestore session revocation connectivity error.');
    }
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

      try {
        const token = await this.getAccessToken();
        const commitUrl = `${this.documentsBaseUrl}:commit`;
        const resp = await this.fetchFn(commitUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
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
        });

        if (resp.ok) {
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

        const { grpcStatus } = await parseFirestoreError(resp);
        if (isFirestoreConcurrencyConflict(resp.status, grpcStatus)) {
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
          `Firestore rate-limit commit failed (HTTP ${resp.status}${grpcStatus ? ` ${grpcStatus}` : ''}).`,
        );
      } catch (err) {
        if (err instanceof CompanionStorageUnavailableError) throw err;
        throw new CompanionStorageUnavailableError('Firestore rate-limit commit connectivity error.');
      }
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
    try {
      const token = await this.getAccessToken();
      const url = `${this.documentsBaseUrl}/${encodeURIComponent(COL_RATE_LIMITS)}/${encodeURIComponent(keyHash)}`;
      const resp = await this.fetchFn(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.status === 404 || resp.ok) {
        return;
      }
      throw new CompanionStorageUnavailableError(
        `Firestore rate-limit reset failed with status ${resp.status}.`,
      );
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) throw err;
      throw new CompanionStorageUnavailableError('Firestore rate-limit reset connectivity error.');
    }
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
  public async updatePairingRequest(): Promise<void> {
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
}

export class FileBackedDevCompanionStore implements CompanionStore {
  public readonly backendMode: StorageBackendMode = 'dev_file';
  public readonly isProductionReady = false;

  private readonly filePath: string;
  private state: DevStoreSnapshot;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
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
    await this.persist();
  }

  public async getPairingRequest(requestId: string): Promise<PairingRequestRecord | null> {
    const rec = this.state.pairingRequests[requestId];
    return rec
      ? { ...rec, requestedCapabilities: [...rec.requestedCapabilities] as CompanionCapability[] }
      : null;
  }

  public async updatePairingRequest(record: PairingRequestRecord): Promise<void> {
    this.state.pairingRequests[record.id] = {
      ...record,
      requestedCapabilities: sanitizeCapabilities(record.requestedCapabilities),
    };
    await this.persist();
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
    await this.persist();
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
    await this.persist();
    return true;
  }

  public async getDevice(deviceId: string): Promise<CompanionDeviceRecord | null> {
    const rec = this.state.devices[deviceId];
    return rec ? { ...rec, capabilities: [...rec.capabilities] as CompanionCapability[] } : null;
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
