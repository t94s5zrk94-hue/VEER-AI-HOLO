export const COMPANION_PROTOCOL_VERSION = 1 as const;
export const COMPANION_WS_PATH = '/ws/companion' as const;
export const MAX_COMPANION_MESSAGE_BYTES = 16 * 1024; // 16 KiB strict upper bound
export const PAIRING_CODE_MAX_TTL_MS = 5 * 60 * 1000; // 5 minutes maximum
export const HEARTBEAT_INTERVAL_MS = 30 * 1000;
export const HEARTBEAT_TIMEOUT_MS = 90 * 1000;
export const MESSAGE_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;
export const FIRESTORE_TTL_SAFETY_BUFFER_MS = 5 * 60 * 1000; // 5-minute safety buffer past logical expiration

// Task 9.5.0R strict capability boundary — ONLY connection_status is permitted.
export const ALLOWED_COMPANION_CAPABILITIES = ['connection_status'] as const;
export type CompanionCapability = (typeof ALLOWED_COMPANION_CAPABILITIES)[number];

export type CompanionIncomingType =
  | 'PAIR_REQUEST'
  | 'DEVICE_HELLO'
  | 'HEARTBEAT'
  | 'HEARTBEAT_ACK'
  | 'DEVICE_STATUS';

export type CompanionOutgoingType =
  | 'PAIR_APPROVED'
  | 'PAIR_REJECTED'
  | 'DEVICE_AUTHENTICATED'
  | 'HEARTBEAT'
  | 'HEARTBEAT_ACK'
  | 'DISCONNECT'
  | 'ERROR';

export interface CompanionEnvelope<
  TType extends string = string,
  TPayload extends Record<string, unknown> = Record<string, unknown>,
> {
  protocolVersion: typeof COMPANION_PROTOCOL_VERSION;
  type: TType;
  messageId: string;
  sentAt: string;
  payload: TPayload;
}

export type PairingCodeStatus = 'active' | 'consumed' | 'expired';

export interface PairingCodeRecord {
  id: string;
  ownerId: string;
  codeHash: string;
  createdAt: string;
  expiresAt: string;
  status: PairingCodeStatus;
  consumedAt?: string;
  consumedByDeviceId?: string;
}

export type PairingRequestStatus =
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'expired';

export interface PairingRequestRecord {
  id: string;
  ownerId: string;
  pairingCodeId: string;
  deviceId: string;
  deviceName: string;
  clientVersion: string;
  platform: string;
  requestedCapabilities: CompanionCapability[];
  status: PairingRequestStatus;
  requestedAt: string;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: string;
  rejectionReason?: string;
}

export type DevicePairingStatus = 'authorized' | 'revoked';
export type DeviceConnectionStatus = 'connected' | 'disconnected';

export interface CompanionDeviceRecord {
  deviceId: string;
  ownerId: string;
  deviceName: string;
  clientVersion: string;
  platform: string;
  capabilities: CompanionCapability[];
  credentialVerifier: string; // Salted scrypt verifier — NEVER raw credential
  pairingStatus: DevicePairingStatus;
  connectionStatus: DeviceConnectionStatus;
  pairedAt: string;
  lastConnectedAt?: string;
  lastSeenAt?: string;
  lastDisconnectedAt?: string;
  revokedAt?: string;
  revokedBy?: string;
}

/** Public-safe view of a device for the admin UI (strictly omits credentialVerifier). */
export interface PublicCompanionDevice {
  deviceId: string;
  deviceName: string;
  clientVersion: string;
  platform: string;
  capabilities: CompanionCapability[];
  pairingStatus: DevicePairingStatus;
  connectionStatus: DeviceConnectionStatus;
  pairedAt: string;
  lastConnectedAt?: string;
  lastSeenAt?: string;
  lastDisconnectedAt?: string;
  revokedAt?: string;
}

export interface PublicPairingRequest {
  id: string;
  deviceId: string;
  deviceName: string;
  clientVersion: string;
  platform: string;
  requestedCapabilities: CompanionCapability[];
  status: PairingRequestStatus;
  requestedAt: string;
  expiresAt: string;
  isLiveSocketWaiting: boolean;
}

export interface PublicPairingCodeInfo {
  id: string;
  createdAt: string;
  expiresAt: string;
  status: PairingCodeStatus;
}

export type StorageBackendMode = 'firestore' | 'dev_file' | 'unconfigured';

export interface DeviceMetadataUpdate {
  deviceName?: string;
  clientVersion?: string;
  platform?: string;
}

export interface RevokedSessionRecord {
  sessionIdHash: string; // Keyed HMAC-SHA256 hash of session sid (never raw sid)
  ownerId: string;
  revokedAt: string;
  revokedAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  expireAt: string; // Firestore TTL Timestamp (>= expiresAt + safety buffer)
}

export type RateLimitScope = 'admin_login' | 'pair_request' | 'device_auth';

export interface RateLimitPolicy {
  maxAttempts: number;
  windowMs: number;
}

export interface RateLimitRecord {
  keyHash: string; // Deterministic keyed HMAC identifier (never raw IP or credential)
  scope: RateLimitScope;
  timestamps: number[];
  maxAttempts: number;
  windowMs: number;
  updatedAt: string;
  expiresAt: string;
  expiresAtMs: number;
  expireAt: string; // Firestore TTL Timestamp (>= expiresAt + safety buffer)
}

export interface RateLimitConsumeRequest {
  keyHash: string;
  scope: RateLimitScope;
  maxAttempts: number;
  windowMs: number;
  nowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  count: number;
}

export interface CompanionStore {
  readonly backendMode: StorageBackendMode;
  readonly isProductionReady: boolean;
  healthCheck(): Promise<{ ok: boolean; error?: string }>;

  // Pairing codes
  createPairingCode(record: PairingCodeRecord): Promise<void>;
  findPairingCodeByHash(codeHash: string): Promise<PairingCodeRecord | null>;
  consumePairingCodeAtomically(
    codeId: string,
    deviceId: string,
    consumedAt: string,
  ): Promise<boolean>;
  listPairingCodesByOwner(ownerId: string): Promise<PairingCodeRecord[]>;

  // Pairing requests
  createPairingRequest(record: PairingRequestRecord): Promise<void>;
  getPairingRequest(requestId: string): Promise<PairingRequestRecord | null>;
  updatePairingRequest(record: PairingRequestRecord): Promise<void>;
  listPairingRequestsByOwner(ownerId: string): Promise<PairingRequestRecord[]>;

  // Devices
  upsertDevice(record: CompanionDeviceRecord): Promise<void>;
  updateDeviceHeartbeat(
    deviceId: string,
    ownerId: string,
    lastSeenAt: string,
  ): Promise<boolean>;
  updateDeviceMetadata(
    deviceId: string,
    ownerId: string,
    metadata: DeviceMetadataUpdate,
  ): Promise<boolean>;
  getDevice(deviceId: string): Promise<CompanionDeviceRecord | null>;
  listDevicesByOwner(ownerId: string): Promise<CompanionDeviceRecord[]>;

  // Persistent admin session revocations
  revokeSession(record: RevokedSessionRecord): Promise<void>;
  isSessionRevoked(sessionIdHash: string, ownerId: string): Promise<boolean>;

  // Distributed rate limiting
  consumeRateLimitAtomically(request: RateLimitConsumeRequest): Promise<RateLimitResult>;
  getRateLimitState(
    keyHash: string,
    scope: RateLimitScope,
    maxAttempts: number,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitResult>;
  resetRateLimit(keyHash: string): Promise<void>;
}

export function toPublicDevice(device: CompanionDeviceRecord): PublicCompanionDevice {
  return {
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    clientVersion: device.clientVersion,
    platform: device.platform,
    capabilities: [...device.capabilities],
    pairingStatus: device.pairingStatus,
    connectionStatus: device.connectionStatus,
    pairedAt: device.pairedAt,
    lastConnectedAt: device.lastConnectedAt,
    lastSeenAt: device.lastSeenAt,
    lastDisconnectedAt: device.lastDisconnectedAt,
    revokedAt: device.revokedAt,
  };
}

export function sanitizeCapabilities(input: unknown): CompanionCapability[] {
  if (!Array.isArray(input)) {
    return ['connection_status'];
  }
  const filtered = input.filter(
    (cap): cap is CompanionCapability => cap === 'connection_status',
  );
  return filtered.length > 0 ? ['connection_status'] : ['connection_status'];
}
