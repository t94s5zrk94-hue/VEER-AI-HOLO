export const COMPANION_PROTOCOL_VERSION = 1 as const;
export const COMPANION_WS_PATH = '/ws/companion' as const;
export const MAX_COMPANION_MESSAGE_BYTES = 16 * 1024; // 16 KiB strict upper bound
export const PAIRING_CODE_MAX_TTL_MS = 5 * 60 * 1000; // 5 minutes maximum
export const HEARTBEAT_INTERVAL_MS = 30 * 1000;
export const HEARTBEAT_TIMEOUT_MS = 90 * 1000;
export const MESSAGE_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;
export const FIRESTORE_TTL_SAFETY_BUFFER_MS = 5 * 60 * 1000; // 5-minute safety buffer past logical expiration
export const DEVICE_CONNECTION_LEASE_TTL_MS = 90 * 1000; // 90s lease (3x 30s heartbeat)
export const PENDING_PAIRING_LEASE_TTL_MS = 60 * 1000; // 60s lease for waiting pair socket
export const INSTANCE_HEARTBEAT_INTERVAL_MS = 15 * 1000; // 15s instance lease renewal
export const INSTANCE_LEASE_TTL_MS = 45 * 1000; // 45s instance lease expiration
export const EVENT_POLL_INTERVAL_MS = 1000; // 1s bounded cross-instance event poll interval
export const EVENT_POLL_MAX_BACKOFF_MS = 15 * 1000; // Max 15s exponential backoff on storage errors
export const EVENT_POLL_QUERY_LIMIT = 50;
export const EVENT_POLL_MAX_PAGES_PER_CYCLE = 10;
export const REVOCATION_CURSOR_OVERLAP_MS = 5 * 1000;
export const REVOCATION_EVENT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const REPLAY_ID_TTL_MS = MESSAGE_TIMESTAMP_SKEW_MS * 2 + 60 * 1000; // 11 minutes (> 2 * skew window)
export const AUTH_MESSAGE_RATE_LIMIT_MAX_ATTEMPTS = 20; // Per-device burst cap per minute
export const AUTH_MESSAGE_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const UNAUTH_WS_IDLE_TIMEOUT_MS = 15 * 1000; // Close idle unauthenticated sockets
export const MAX_WS_CONNECTIONS_GLOBAL = 256;
export const MAX_WS_CONNECTIONS_PER_IP = 32;
export const MAX_SOCKET_ABUSE_STRIKES = 8;
export const CONNECTION_TTL_RETENTION_MS = 60 * 60 * 1000; // 1 hour past lease expiration
export const INSTANCE_TTL_RETENTION_MS = 60 * 60 * 1000; // 1 hour past lease expiration
export const STALE_INSTANCE_CLEANUP_LIMIT = 25;
export const STALE_INSTANCE_CLEANUP_MAX_PAGES_PER_CYCLE = 4;
export const FIRESTORE_REQUEST_TIMEOUT_MS = 8 * 1000; // 8s bounded Firestore REST v1 timeout
export const METADATA_REQUEST_TIMEOUT_MS = 4 * 1000; // 4s bounded GCP Metadata server timeout
export const OAUTH_TOKEN_REQUEST_TIMEOUT_MS = 8 * 1000; // 8s bounded OAuth token exchange timeout
export const MIN_HTTP_REQUEST_TIMEOUT_MS = 10;
export const MAX_FIRESTORE_REQUEST_TIMEOUT_MS = 60 * 1000;
export const MAX_METADATA_REQUEST_TIMEOUT_MS = 30 * 1000;
export const MAX_OAUTH_TOKEN_REQUEST_TIMEOUT_MS = 60 * 1000;
export const INSTANCE_LEASE_SAFETY_BUFFER_MS = 2 * 1000; // Extra safety margin above Firestore request timeout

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

export type PendingSocketStatus = 'connected' | 'disconnected';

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
  // Distributed pending socket coordination fields (no plaintext credentials)
  holderInstanceId?: string;
  pendingConnectionId?: string;
  deliveryPublicKey?: string; // Ephemeral X25519 SPKI DER base64url public key
  socketStatus?: PendingSocketStatus;
  socketLeaseExpiresAt?: string;
  socketLeaseExpiresAtMs?: number;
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
  revocationEventId?: string;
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

// ============================================================================
// Distributed WebSocket State Coordination Types (Task 9.5.0R-B3 / HIGH-4)
// ============================================================================

export type RelayInstanceStatus = 'active' | 'shutting_down' | 'stopped';

export interface RelayInstanceRecord {
  instanceId: string;
  status: RelayInstanceStatus;
  leaseEpoch: number;
  startedAt: string;
  startedAtMs: number;
  lastHeartbeatAt: string;
  lastHeartbeatAtMs: number;
  leaseExpiresAt: string;
  leaseExpiresAtMs: number;
  stoppedAt?: string;
  expireAt: string; // Firestore TTL Timestamp
}

export interface StaleInstanceCursor {
  leaseExpiresAtMs: number;
  instanceId: string;
}

export type DistributedConnectionStatus = 'active' | 'disconnected' | 'revoked';

export interface DeviceConnectionRecord {
  deviceId: string;
  ownerId: string;
  instanceId: string;
  connectionId: string;
  fencingToken: number; // Monotonic ownership fencing token
  status: DistributedConnectionStatus;
  authorizationStatus: DevicePairingStatus; // Informational mirror; never authoritative alone
  connectedAt: string;
  connectedAtMs: number;
  lastHeartbeatAt: string;
  lastHeartbeatAtMs: number;
  leaseExpiresAt: string;
  leaseExpiresAtMs: number;
  disconnectedAt?: string;
  revokedAt?: string;
  revocationEventId?: string;
  expireAt: string; // Firestore TTL Timestamp
}

export type DeviceConnectionRegistrationPrecondition =
  | { mode: 'create' }
  | {
      mode: 'takeover';
      expectedConnectionId: string;
      expectedFencingToken: number;
    };

export interface RegisterDeviceConnectionRequest {
  deviceId: string;
  ownerId: string;
  instanceId: string;
  connectionId: string;
  nowMs: number;
  leaseTtlMs: number;
  precondition?: DeviceConnectionRegistrationPrecondition;
}

export type RegisterDeviceConnectionResult =
  | {
      ok: true;
      connection: DeviceConnectionRecord;
      replacedConnection: DeviceConnectionRecord | null;
    }
  | {
      ok: false;
      reason: 'DEVICE_NOT_FOUND' | 'DEVICE_REVOKED' | 'OWNER_MISMATCH' | 'STALE_CONNECTION';
    };

export interface RenewDeviceConnectionLeaseRequest {
  deviceId: string;
  ownerId: string;
  instanceId: string;
  connectionId: string;
  fencingToken: number;
  nowMs: number;
  leaseTtlMs: number;
  minInstanceEpoch?: number;
  instanceLeaseSafetyMarginMs?: number;
}

export type RenewDeviceConnectionLeaseResult =
  | { ok: true; connection: DeviceConnectionRecord }
  | {
      ok: false;
      reason:
        | 'DEVICE_NOT_FOUND'
        | 'DEVICE_REVOKED'
        | 'OWNER_MISMATCH'
        | 'INSTANCE_NOT_FOUND'
        | 'INSTANCE_NOT_ACTIVE'
        | 'INSTANCE_LEASE_EXPIRED'
        | 'CONNECTION_NOT_FOUND'
        | 'CONNECTION_SUPERSEDED'
        | 'CONNECTION_REVOKED'
        | 'LEASE_EXPIRED';
    };

export interface ReleaseDeviceConnectionAndMarkDisconnectedRequest {
  deviceId: string;
  ownerId: string;
  instanceId: string;
  connectionId: string;
  fencingToken: number;
  nowMs: number;
}

export type AtomicDeviceDisconnectFailureReason =
  | 'INVALID_INPUT'
  | 'CONNECTION_NOT_FOUND'
  | 'DEVICE_NOT_FOUND'
  | 'OWNER_MISMATCH'
  | 'DEVICE_REVOKED'
  | 'CONNECTION_REVOKED'
  | 'CONNECTION_SUPERSEDED';

export type AtomicDeviceDisconnectResult =
  | {
      ok: true;
      connection: DeviceConnectionRecord;
      device: CompanionDeviceRecord;
    }
  | {
      ok: false;
      reason: AtomicDeviceDisconnectFailureReason;
    };

export interface RevocationEventRecord {
  eventId: string;
  deviceId: string;
  ownerId: string;
  revokedBy: string;
  revokedAt: string;
  createdAt: string;
  createdAtMs: number;
  targetInstanceId?: string;
  targetConnectionId?: string;
  expireAt: string; // Firestore TTL Timestamp
}

export interface RevocationEventCursor {
  createdAtMs: number;
  eventId: string;
}

export interface SealedCredentialEnvelope {
  algorithm: 'X25519-HKDF-SHA256-AES-256-GCM';
  senderPublicKey: string; // Ephemeral sender X25519 SPKI DER base64url
  salt: string; // Base64url 32-byte HKDF salt
  iv: string; // Base64url 12-byte AES-GCM IV
  ciphertext: string; // Base64url ciphertext (never plaintext credential)
  authTag: string; // Base64url 16-byte GCM authentication tag
}

export type PairingEventType = 'approved' | 'rejected' | 'expired';

export interface PairingEventRecord {
  eventId: string;
  requestId: string;
  deviceId: string;
  ownerId: string;
  targetInstanceId: string;
  targetConnectionId: string;
  eventType: PairingEventType;
  deviceName?: string;
  capabilities?: CompanionCapability[];
  reason?: string;
  sealedCredential?: SealedCredentialEnvelope;
  decidedAt: string;
  createdAt: string;
  createdAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  consumed: boolean;
  consumedAt?: string;
  expireAt: string; // Firestore TTL Timestamp
}

export type ReplayScopeType = 'device' | 'preauth' | 'unauth';

export interface ReplayIdRecord {
  replayKey: string; // Deterministic keyed HMAC identifier
  protocolVersion: number;
  scopeType: ReplayScopeType;
  deviceId?: string;
  recordedAt: string;
  recordedAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  expireAt: string; // Firestore TTL Timestamp
}

export interface AtomicPairingDecisionRequest {
  requestId: string;
  ownerId: string;
  nextStatus: 'approved' | 'rejected' | 'expired';
  decidedAt: string;
  decidedBy?: string;
  rejectionReason?: string;
  requireConnectedSocket?: boolean;
  expectedHolderInstanceId?: string;
  minHolderInstanceEpoch?: number;
  instanceLeaseSafetyMarginMs?: number;
  nowMs: number;
}

export type AtomicPairingDecisionResult =
  | { ok: true; record: PairingRequestRecord }
  | {
      ok: false;
      reason:
        | 'NOT_FOUND'
        | 'ALREADY_DECIDED'
        | 'EXPIRED'
        | 'SOCKET_DISCONNECTED';
      existing?: PairingRequestRecord;
    };

export interface AtomicDeviceConnectUpdate {
  deviceId: string;
  ownerId: string;
  deviceName: string;
  clientVersion: string;
  platform: string;
  nowIso: string;
}

export type AtomicDeviceConnectResult =
  | { ok: true; device: CompanionDeviceRecord }
  | { ok: false; reason: 'NOT_FOUND' | 'REVOKED' | 'OWNER_MISMATCH' };

export type AtomicDeviceRevokeResult =
  | { ok: true; device: CompanionDeviceRecord }
  | { ok: false; reason: 'NOT_FOUND' | 'OWNER_MISMATCH' };

export interface VersionedRecord<T> {
  record: T;
  updateTime: string;
}

export type DeviceWritePrecondition =
  | { mode: 'create' }
  | { mode: 'update'; expectedUpdateTime: string };

export interface AtomicPairingApprovalRequest {
  requestId: string;
  expectedRequestUpdateTime: string;
  deviceId: string;
  ownerId: string;
  devicePrecondition: DeviceWritePrecondition;
  updatedRequest: PairingRequestRecord;
  deviceRecord: CompanionDeviceRecord;
  pairingEvent: PairingEventRecord;
  approvedAt: string;
  nowMs: number;
}

export type AtomicPairingApprovalFailureReason =
  | 'INVALID_INPUT'
  | 'EXPIRED'
  | 'PRECONDITION_CONFLICT'
  | 'DEVICE_OWNER_MISMATCH'
  | 'DEVICE_REVOKED'
  | 'DEVICE_CONFLICT'
  | 'EVENT_CONFLICT';

export type AtomicPairingApprovalResult =
  | {
      ok: true;
      request: PairingRequestRecord;
      device: CompanionDeviceRecord;
      pairingEvent: PairingEventRecord;
    }
  | {
      ok: false;
      reason: AtomicPairingApprovalFailureReason;
      grpcStatus?: string | null;
    };

export interface AtomicDeviceRevocationConnectionUpdate {
  expectedUpdateTime: string;
  expectedConnectionId: string;
  expectedFencingToken: number;
  updatedConnection: DeviceConnectionRecord;
}

export interface AtomicDeviceRevocationRequest {
  deviceId: string;
  ownerId: string;
  expectedDeviceUpdateTime: string;
  updatedDevice: CompanionDeviceRecord;
  connectionUpdate: AtomicDeviceRevocationConnectionUpdate | null;
  revocationEvent: RevocationEventRecord;
  revokedAt: string;
  nowMs: number;
}

export type AtomicDeviceRevocationFailureReason =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'OWNER_MISMATCH'
  | 'PRECONDITION_CONFLICT';

export type AtomicDeviceRevocationResult =
  | {
      ok: true;
      device: CompanionDeviceRecord;
      connection: DeviceConnectionRecord | null;
      revocationEvent: RevocationEventRecord;
    }
  | {
      ok: false;
      reason: AtomicDeviceRevocationFailureReason;
      grpcStatus?: string | null;
    };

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
  getPairingRequestWithVersion(
    requestId: string,
  ): Promise<VersionedRecord<PairingRequestRecord> | null>;
  updatePairingRequest(record: PairingRequestRecord): Promise<void>;
  transitionPairingRequestAtomically(
    request: AtomicPairingDecisionRequest,
  ): Promise<AtomicPairingDecisionResult>;
  approvePairingAtomically(
    request: AtomicPairingApprovalRequest,
  ): Promise<AtomicPairingApprovalResult>;
  updatePendingPairingSocketState(
    requestId: string,
    holderInstanceId: string,
    pendingConnectionId: string,
    socketStatus: PendingSocketStatus,
    leaseExpiresAtMs?: number,
  ): Promise<boolean>;
  listPairingRequestsByOwner(ownerId: string): Promise<PairingRequestRecord[]>;

  // Devices
  upsertDevice(record: CompanionDeviceRecord): Promise<void>;
  markDeviceConnectedAtomically(
    update: AtomicDeviceConnectUpdate,
  ): Promise<AtomicDeviceConnectResult>;
  /** @deprecated Prefer releaseDeviceConnectionAndMarkDisconnectedAtomically for disconnect paths. */
  markDeviceDisconnectedAtomically(
    deviceId: string,
    ownerId: string,
    disconnectedAt: string,
    fencing?: {
      instanceId: string;
      connectionId: string;
      fencingToken: number;
    },
  ): Promise<boolean>;
  revokeDeviceAtomically(
    deviceId: string,
    ownerId: string,
    revokedAt: string,
  ): Promise<AtomicDeviceRevokeResult>;
  revokeDeviceAtomicallyWithEvent(
    request: AtomicDeviceRevocationRequest,
  ): Promise<AtomicDeviceRevocationResult>;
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
  getDeviceWithVersion(
    deviceId: string,
  ): Promise<VersionedRecord<CompanionDeviceRecord> | null>;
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

  // Distributed relay instances & leases (HIGH-4)
  registerInstance(record: RelayInstanceRecord): Promise<void>;
  renewInstanceLease(
    instanceId: string,
    expectedEpoch: number,
    nowMs: number,
    leaseTtlMs: number,
  ): Promise<RelayInstanceRecord | null>;
  markInstanceStopped(
    instanceId: string,
    expectedEpoch: number,
    nowMs: number,
  ): Promise<boolean>;
  getInstance(instanceId: string): Promise<RelayInstanceRecord | null>;
  listStaleInstances(
    nowMs: number,
    limit?: number,
    afterCursor?: StaleInstanceCursor | null,
  ): Promise<VersionedRecord<RelayInstanceRecord>[]>;
  markInstanceStoppedAtomically(
    instanceId: string,
    nowMs: number,
    options?: {
      expectedUpdateTime?: string;
      expectedEpoch?: number;
    },
  ): Promise<boolean>;
  cleanupStaleInstances(nowMs: number, limit?: number): Promise<number>;

  // Distributed device connection registry (HIGH-4)
  registerDeviceConnectionAtomically(
    request: RegisterDeviceConnectionRequest,
  ): Promise<RegisterDeviceConnectionResult>;
  renewDeviceConnectionLeaseAtomically(
    request: RenewDeviceConnectionLeaseRequest,
  ): Promise<RenewDeviceConnectionLeaseResult>;
  releaseDeviceConnectionAtomically(
    deviceId: string,
    ownerId: string,
    instanceId: string,
    connectionId: string,
    fencingToken: number,
    nowMs: number,
  ): Promise<boolean>;
  releaseDeviceConnectionAndMarkDisconnectedAtomically(
    request: ReleaseDeviceConnectionAndMarkDisconnectedRequest,
  ): Promise<AtomicDeviceDisconnectResult>;
  markDeviceConnectionRevoked(
    deviceId: string,
    ownerId: string,
    revokedAt: string,
  ): Promise<DeviceConnectionRecord | null>;
  getDeviceConnection(deviceId: string): Promise<DeviceConnectionRecord | null>;
  getDeviceConnectionWithVersion(
    deviceId: string,
  ): Promise<VersionedRecord<DeviceConnectionRecord> | null>;
  listDeviceConnectionsByOwner(ownerId: string): Promise<DeviceConnectionRecord[]>;

  // Distributed revocation events (HIGH-4)
  createRevocationEvent(event: RevocationEventRecord): Promise<void>;
  getRevocationEvent(eventId: string): Promise<RevocationEventRecord | null>;
  listRevocationEventsSince(
    sinceCreatedAtMs: number,
    limit?: number,
    afterCursor?: RevocationEventCursor | null,
  ): Promise<RevocationEventRecord[]>;

  // Distributed pairing events (HIGH-4)
  createPairingEvent(event: PairingEventRecord): Promise<void>;
  getPairingEvent(eventId: string): Promise<PairingEventRecord | null>;
  listPairingEventsForInstance(
    targetInstanceId: string,
    limit?: number,
  ): Promise<PairingEventRecord[]>;
  consumeAndDeletePairingEvent(
    eventId: string,
    targetInstanceId: string,
    targetConnectionId: string,
  ): Promise<boolean>;

  // Distributed message replay protection (HIGH-4)
  registerMessageReplayAtomically(record: ReplayIdRecord): Promise<boolean>;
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
