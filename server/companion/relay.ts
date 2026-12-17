import crypto from 'crypto';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  resolveClientIpFromIncomingMessage,
  resolveTrustProxyHops,
  type TrustProxyConfig,
} from './auth.ts';
import {
  createCredentialVerifier,
  generateDeviceCredential,
  generateEphemeralPairingKeyPair,
  generatePairingCode,
  hashPairingCode,
  hashReplayId,
  sealDeviceCredential,
  unsealDeviceCredential,
  verifyCredential,
} from './crypto.ts';
import { DistributedRateLimiter, type RateLimitPolicy } from './rateLimiter.ts';
import { CompanionStorageUnavailableError } from './store.ts';
import {
  ALLOWED_COMPANION_CAPABILITIES,
  AUTH_MESSAGE_RATE_LIMIT_MAX_ATTEMPTS,
  AUTH_MESSAGE_RATE_LIMIT_WINDOW_MS,
  COMPANION_PROTOCOL_VERSION,
  CONNECTION_TTL_RETENTION_MS,
  DEVICE_CONNECTION_LEASE_TTL_MS,
  EVENT_POLL_INTERVAL_MS,
  EVENT_POLL_MAX_BACKOFF_MS,
  EVENT_POLL_MAX_PAGES_PER_CYCLE,
  EVENT_POLL_QUERY_LIMIT,
  FIRESTORE_TTL_SAFETY_BUFFER_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  INSTANCE_HEARTBEAT_INTERVAL_MS,
  INSTANCE_LEASE_TTL_MS,
  INSTANCE_TTL_RETENTION_MS,
  MAX_COMPANION_MESSAGE_BYTES,
  MAX_SOCKET_ABUSE_STRIKES,
  MAX_WS_CONNECTIONS_GLOBAL,
  MAX_WS_CONNECTIONS_PER_IP,
  MESSAGE_TIMESTAMP_SKEW_MS,
  PAIRING_CODE_MAX_TTL_MS,
  PENDING_PAIRING_LEASE_TTL_MS,
  REPLAY_ID_TTL_MS,
  REVOCATION_CURSOR_OVERLAP_MS,
  REVOCATION_EVENT_TTL_MS,
  STALE_INSTANCE_CLEANUP_LIMIT,
  STALE_INSTANCE_CLEANUP_MAX_PAGES_PER_CYCLE,
  UNAUTH_WS_IDLE_TIMEOUT_MS,
  sanitizeCapabilities,
  toPublicDevice,
  type AtomicDeviceRevocationConnectionUpdate,
  type AtomicDeviceRevocationRequest,
  type CompanionDeviceRecord,
  type CompanionEnvelope,
  type CompanionIncomingType,
  type CompanionOutgoingType,
  type CompanionStore,
  type DeviceConnectionRecord,
  type DeviceConnectionRegistrationPrecondition,
  type DeviceWritePrecondition,
  type PairingCodeRecord,
  type PairingEventRecord,
  type PairingRequestRecord,
  type PublicCompanionDevice,
  type PublicPairingCodeInfo,
  type PublicPairingRequest,
  type RelayInstanceRecord,
  type ReplayScopeType,
  type RevocationEventCursor,
  type RevocationEventRecord,
  type SealedCredentialEnvelope,
  type StaleInstanceCursor,
  type VersionedRecord,
} from './types.ts';

const INCOMING_TYPES = new Set<string>([
  'PAIR_REQUEST',
  'DEVICE_HELLO',
  'HEARTBEAT',
  'HEARTBEAT_ACK',
  'DEVICE_STATUS',
]);

const DEVICE_ID_REGEX = /^[A-Za-z0-9._:-]{4,128}$/;
const MESSAGE_ID_REGEX = /^[\x21-\x7E]{8,128}$/;
const MAX_PROCESSED_EVENT_IDS = 5000;

interface SocketState {
  ip: string;
  authenticated: boolean;
  connectedAt: number;
  abuseStrikes: number;
  unauthIdleTimer?: ReturnType<typeof setTimeout>;
  instanceId?: string;
  registrationGeneration?: number;
  deviceId?: string;
  ownerId?: string;
  connectionId?: string;
  fencingToken?: number;
  leaseExpiresAtMs?: number;
  pendingRequestId?: string;
  pendingConnectionId?: string;
  lastActivityAt: number;
}

interface LocalDeviceSocketHandle {
  ws: WebSocket;
  instanceId: string;
  registrationGeneration: number;
  deviceId: string;
  ownerId: string;
  connectionId: string;
  fencingToken: number;
}

interface LocalPendingPairHandle {
  ws: WebSocket;
  instanceId: string;
  registrationGeneration: number;
  requestId: string;
  pendingConnectionId: string;
  ownerId: string;
  deviceId: string;
  expiresAtMs: number;
  socketLeaseExpiresAtMs: number;
  // Ephemeral X25519 private key held ONLY in volatile memory for this socket
  ephemeralPrivateKey: crypto.KeyObject | null;
}

interface ActiveRevocationScanState {
  sinceCreatedAtMs: number;
  scanStartedAtMs: number;
  afterCursor: RevocationEventCursor | null;
}

interface ActiveStaleInstanceSweepState {
  sweepCutoffMs: number;
  afterCursor: StaleInstanceCursor | null;
}

export class CompanionActionError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'CompanionActionError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CompanionRelayOptions {
  store: CompanionStore;
  pairingHashSecret: string;
  instanceId?: string;
  trustProxy?: TrustProxyConfig;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  pairingCodeTtlMs?: number;
  connectionLeaseTtlMs?: number;
  pendingPairingLeaseTtlMs?: number;
  instanceHeartbeatIntervalMs?: number;
  instanceLeaseTtlMs?: number;
  eventPollIntervalMs?: number;
  eventPollMaxBackoffMs?: number;
  eventPollQueryLimit?: number;
  eventPollMaxPagesPerCycle?: number;
  staleInstanceCleanupLimit?: number;
  staleInstanceCleanupMaxPagesPerCycle?: number;
  pairRateLimiter?: DistributedRateLimiter;
  authRateLimiter?: DistributedRateLimiter;
  pairRateLimit?: RateLimitPolicy;
  authRateLimit?: RateLimitPolicy;
  authMessageRateLimit?: RateLimitPolicy;
  unauthenticatedIdleTimeoutMs?: number;
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  maxSocketAbuseStrikes?: number;
  nowFn?: () => number;
}

export interface DistributedDeviceStatusView {
  deviceId: string;
  pairingStatus: 'authorized' | 'revoked';
  connectionStatus: 'connected' | 'disconnected';
  connection: DeviceConnectionRecord | null;
}

export class CompanionRelayService {
  private activeInstanceId: string;

  private readonly wss: WebSocketServer;
  private readonly store: CompanionStore;
  private readonly pairingHashSecret: string;
  private readonly trustProxy: TrustProxyConfig;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly pairingCodeTtlMs: number;
  private readonly connectionLeaseTtlMs: number;
  private readonly pendingPairingLeaseTtlMs: number;
  private readonly instanceHeartbeatIntervalMs: number;
  private readonly instanceLeaseTtlMs: number;
  private readonly eventPollIntervalMs: number;
  private readonly eventPollMaxBackoffMs: number;
  private readonly eventPollQueryLimit: number;
  private readonly eventPollMaxPagesPerCycle: number;
  private readonly staleInstanceCleanupLimit: number;
  private readonly staleInstanceCleanupMaxPagesPerCycle: number;
  private readonly pairRateLimiter: DistributedRateLimiter;
  private readonly authRateLimiter: DistributedRateLimiter;
  private readonly authMessageMaxAttempts: number;
  private readonly authMessageWindowMs: number;
  private readonly unauthenticatedIdleTimeoutMs: number;
  private readonly maxConnections: number;
  private readonly maxConnectionsPerIp: number;
  private readonly maxSocketAbuseStrikes: number;
  private readonly nowFn: () => number;

  // Strictly local OS socket handles — NEVER treated as authoritative cross-instance security state
  private readonly socketStates = new WeakMap<WebSocket, SocketState>();
  private readonly localDeviceSockets = new Map<string, LocalDeviceSocketHandle>();
  private readonly localPendingPairSockets = new Map<string, LocalPendingPairHandle>();
  private readonly activeConnectionsByIp = new Map<string, Set<WebSocket>>();
  private readonly unauthenticatedSockets = new Set<WebSocket>();
  private readonly authDeviceMessageWindows = new Map<string, number[]>();

  // Bounded idempotency tracker for overlapping revocation polls
  private readonly processedRevocationEventIds = new Set<string>();
  // Separated timestamp watermark (completed-scan boundary) and explicit page cursor (in-progress scan)
  private revocationWatermarkMs: number;
  private activeRevocationScan: ActiveRevocationScanState | null = null;
  private revocationScanGeneration = 0;
  private pendingPairingScrubNeeded = false;

  // Bounded multi-page stale-instance cleanup sweep cursor & concurrency guard (F-AUD-06)
  private activeStaleInstanceSweep: ActiveStaleInstanceSweepState | null = null;
  private activeStaleInstanceCleanupToken: symbol | null = null;

  // Instance lease, monotonic fencing generation & background scheduler state (F-AUD-05)
  private instanceRegistered = false;
  private instanceEpoch = 0;
  private registrationGeneration = 0;
  private requiresFreshInstanceId = false;
  private confirmedLeaseExpiresAtMs: number | null = null;
  private instanceRegistrationPromise: Promise<void> | null = null;
  private inFlightHeartbeatGeneration: number | null = null;
  private instanceHeartbeatCount = 0;
  private consecutiveInstanceHeartbeatErrors = 0;
  private lastInstanceHeartbeatErrorAtMs: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private instanceHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private eventPollTimer: ReturnType<typeof setTimeout> | null = null;
  private eventPollInFlight = false;
  private consecutivePollErrors = 0;
  private stopped = false;

  constructor(options: CompanionRelayOptions) {
    this.store = options.store;
    this.pairingHashSecret = options.pairingHashSecret;
    this.activeInstanceId = options.instanceId?.trim() || this.generateFreshInstanceId();
    this.trustProxy = options.trustProxy ?? resolveTrustProxyHops();
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.pairingCodeTtlMs = Math.min(
      options.pairingCodeTtlMs ?? PAIRING_CODE_MAX_TTL_MS,
      PAIRING_CODE_MAX_TTL_MS,
    );
    this.connectionLeaseTtlMs = Math.max(
      1000,
      options.connectionLeaseTtlMs ?? DEVICE_CONNECTION_LEASE_TTL_MS,
    );
    this.pendingPairingLeaseTtlMs = Math.max(
      1000,
      options.pendingPairingLeaseTtlMs ?? PENDING_PAIRING_LEASE_TTL_MS,
    );
    this.instanceHeartbeatIntervalMs = Math.max(
      50,
      options.instanceHeartbeatIntervalMs ?? INSTANCE_HEARTBEAT_INTERVAL_MS,
    );
    this.instanceLeaseTtlMs = Math.max(
      1000,
      options.instanceLeaseTtlMs ?? INSTANCE_LEASE_TTL_MS,
    );
    this.eventPollIntervalMs = Math.max(
      10,
      options.eventPollIntervalMs ?? EVENT_POLL_INTERVAL_MS,
    );
    this.eventPollMaxBackoffMs = Math.max(
      this.eventPollIntervalMs,
      options.eventPollMaxBackoffMs ?? EVENT_POLL_MAX_BACKOFF_MS,
    );
    this.eventPollQueryLimit = Math.min(
      200,
      Math.max(1, Math.floor(options.eventPollQueryLimit ?? EVENT_POLL_QUERY_LIMIT)),
    );
    this.eventPollMaxPagesPerCycle = Math.min(
      100,
      Math.max(
        1,
        Math.floor(options.eventPollMaxPagesPerCycle ?? EVENT_POLL_MAX_PAGES_PER_CYCLE),
      ),
    );
    this.staleInstanceCleanupLimit = Math.min(
      100,
      Math.max(
        1,
        Math.floor(options.staleInstanceCleanupLimit ?? STALE_INSTANCE_CLEANUP_LIMIT),
      ),
    );
    this.staleInstanceCleanupMaxPagesPerCycle = Math.min(
      50,
      Math.max(
        1,
        Math.floor(
          options.staleInstanceCleanupMaxPagesPerCycle ??
            STALE_INSTANCE_CLEANUP_MAX_PAGES_PER_CYCLE,
        ),
      ),
    );
    this.authMessageMaxAttempts = Math.max(
      1,
      Math.floor(
        options.authMessageRateLimit?.maxAttempts ?? AUTH_MESSAGE_RATE_LIMIT_MAX_ATTEMPTS,
      ),
    );
    this.authMessageWindowMs = Math.max(
      1000,
      Math.floor(options.authMessageRateLimit?.windowMs ?? AUTH_MESSAGE_RATE_LIMIT_WINDOW_MS),
    );
    this.unauthenticatedIdleTimeoutMs = Math.max(
      20,
      Math.floor(options.unauthenticatedIdleTimeoutMs ?? UNAUTH_WS_IDLE_TIMEOUT_MS),
    );
    this.maxConnections = Math.max(
      1,
      Math.floor(options.maxConnections ?? MAX_WS_CONNECTIONS_GLOBAL),
    );
    this.maxConnectionsPerIp = Math.max(
      1,
      Math.floor(options.maxConnectionsPerIp ?? MAX_WS_CONNECTIONS_PER_IP),
    );
    this.maxSocketAbuseStrikes = Math.max(
      1,
      Math.floor(options.maxSocketAbuseStrikes ?? MAX_SOCKET_ABUSE_STRIKES),
    );
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.revocationWatermarkMs = Math.max(0, this.nowFn());

    this.pairRateLimiter =
      options.pairRateLimiter ??
      new DistributedRateLimiter({
        store: this.store,
        scope: 'pair_request',
        maxAttempts: options.pairRateLimit?.maxAttempts ?? 10,
        windowMs: options.pairRateLimit?.windowMs ?? 10 * 60 * 1000,
        keySecret: this.pairingHashSecret,
        nowFn: this.nowFn,
      });
    this.authRateLimiter =
      options.authRateLimiter ??
      new DistributedRateLimiter({
        store: this.store,
        scope: 'device_auth',
        maxAttempts: options.authRateLimit?.maxAttempts ?? 15,
        windowMs: options.authRateLimit?.windowMs ?? 10 * 60 * 1000,
        keySecret: this.pairingHashSecret,
        nowFn: this.nowFn,
      });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_COMPANION_MESSAGE_BYTES,
    });

    this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.onConnection(ws, req);
    });

    this.startHeartbeatMonitor();
  }

  public get instanceId(): string {
    return this.activeInstanceId;
  }

  private generateFreshInstanceId(): string {
    return `inst_${crypto.randomUUID()}`;
  }

  public isInstanceRegistered(): boolean {
    return this.instanceRegistered && !this.stopped;
  }

  public getPendingPairingCount(): number {
    return this.localPendingPairSockets.size;
  }

  public getConfirmedInstanceLeaseExpiresAtMs(): number | null {
    return this.confirmedLeaseExpiresAtMs;
  }

  public getInstanceRegistrationGeneration(): number {
    return this.registrationGeneration;
  }

  public getConsecutiveInstanceHeartbeatErrors(): number {
    return this.consecutiveInstanceHeartbeatErrors;
  }

  public getActiveStaleInstanceSweepCursor(): StaleInstanceCursor | null {
    return this.activeStaleInstanceSweep?.afterCursor
      ? { ...this.activeStaleInstanceSweep.afterCursor }
      : null;
  }

  public getActiveConnectionCount(): number {
    return this.wss.clients.size;
  }

  public getUnauthenticatedSocketCount(): number {
    return this.unauthenticatedSockets.size;
  }

  public handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.stopped) {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  /** Local socket count on this process instance. */
  public getConnectedDeviceCount(): number {
    return this.localDeviceSockets.size;
  }

  /** Local process socket liveness check (use isDeviceConnectedDistributed for multi-instance truth). */
  public isDeviceConnected(deviceId: string): boolean {
    const handle = this.localDeviceSockets.get(deviceId);
    return Boolean(
      this.instanceRegistered &&
        !this.stopped &&
        handle &&
        handle.registrationGeneration === this.registrationGeneration &&
        handle.ws.readyState === WebSocket.OPEN,
    );
  }

  /**
   * Authoritative multi-instance device connection status check backed by
   * evo_companion_devices, evo_companion_connections, and evo_companion_instances.
   */
  public async getDeviceConnectionState(
    deviceId: string,
  ): Promise<DistributedDeviceStatusView | null> {
    const nowMs = this.nowFn();
    const [device, conn] = await Promise.all([
      this.store.getDevice(deviceId),
      this.store.getDeviceConnection(deviceId),
    ]);
    if (!device) {
      return null;
    }
    const active = await this.isConnectionRecordLive(device, conn, nowMs);
    return {
      deviceId: device.deviceId,
      pairingStatus: device.pairingStatus,
      connectionStatus: active ? 'connected' : 'disconnected',
      connection: conn,
    };
  }

  public async isDeviceConnectedDistributed(deviceId: string): Promise<boolean> {
    const view = await this.getDeviceConnectionState(deviceId);
    return view?.connectionStatus === 'connected';
  }

  /**
   * Explicitly registers this relay instance in evo_companion_instances.
   * Also invoked automatically before establishing any device or pairing lease.
   *
   * F-AUD-05 guarantees:
   * - Concurrent callers share one in-flight registration promise.
   * - Promise is ALWAYS cleared in finally with an identity check so stale
   *   resolved/rejected promises are never reused and cannot clear a newer attempt.
   * - Monotonic local registrationGeneration prevents stale async completions
   *   (after lease loss or shutdown) from reactivating or overwriting newer state.
   * - After fencing/lease-loss or encountering a stopped/expired instance document,
   *   allocates a fresh unique instanceId matching the existing exists:false store contract.
   */
  public ensureInstanceRegistered(): Promise<void> {
    if (this.stopped) {
      return Promise.reject(
        new CompanionStorageUnavailableError('Companion relay instance is shutting down.'),
      );
    }
    if (this.instanceRegistered) {
      const nowMs = this.nowFn();
      if (
        this.consecutiveInstanceHeartbeatErrors > 0 &&
        this.confirmedLeaseExpiresAtMs !== null &&
        nowMs >= this.confirmedLeaseExpiresAtMs
      ) {
        this.fenceLocalInstance(
          'INSTANCE_LEASE_EXPIRED',
          'Relay instance lease expired during storage outage.',
          4008,
          false,
        );
      } else {
        return Promise.resolve();
      }
    }
    if (this.instanceRegistrationPromise) {
      return this.instanceRegistrationPromise;
    }

    const attemptGeneration = ++this.registrationGeneration;
    let registration!: Promise<void>;

    const runRegistration = async (): Promise<void> => {
      try {
        const MAX_ID_COLLISION_ATTEMPTS = 2;
        for (let attempt = 0; attempt < MAX_ID_COLLISION_ATTEMPTS; attempt += 1) {
          if (this.stopped) {
            throw new CompanionStorageUnavailableError(
              'Companion relay instance is shutting down.',
            );
          }
          if (attemptGeneration !== this.registrationGeneration) {
            throw new CompanionStorageUnavailableError(
              'Relay instance registration was superseded by a newer generation.',
            );
          }

          const candidateInstanceId =
            this.requiresFreshInstanceId || attempt > 0
              ? this.generateFreshInstanceId()
              : this.activeInstanceId;

          const nowMs = this.nowFn();
          const nowIso = new Date(nowMs).toISOString();
          const leaseExpiresAtMs = nowMs + this.instanceLeaseTtlMs;
          const expireAtMs = leaseExpiresAtMs + INSTANCE_TTL_RETENTION_MS;
          const record: RelayInstanceRecord = {
            instanceId: candidateInstanceId,
            status: 'active',
            leaseEpoch: 1,
            startedAt: nowIso,
            startedAtMs: nowMs,
            lastHeartbeatAt: nowIso,
            lastHeartbeatAtMs: nowMs,
            leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
            leaseExpiresAtMs,
            expireAt: new Date(expireAtMs).toISOString(),
          };

          try {
            await this.store.registerInstance(record);
          } catch (err) {
            // Race #8: If a stopped/expired instance document exists for candidateInstanceId,
            // never revive or reuse it — rotate once to a fresh unique instanceId.
            if (
              err instanceof CompanionStorageUnavailableError &&
              err.code === 'INSTANCE_ID_ALREADY_EXISTS' &&
              attempt + 1 < MAX_ID_COLLISION_ATTEMPTS
            ) {
              const existing = await this.store.getInstance(candidateInstanceId).catch(() => null);
              if (
                !existing ||
                existing.status === 'stopped' ||
                this.nowFn() >= existing.leaseExpiresAtMs
              ) {
                this.requiresFreshInstanceId = true;
                continue;
              }
            }
            throw err;
          }

          // Race #1 & Race #3: Re-validate after await that shutdown has NOT run
          // and no lease-loss or newer generation superseded this attempt.
          if (this.stopped) {
            await this.store
              .markInstanceStopped(candidateInstanceId, 1, this.nowFn())
              .catch(() => undefined);
            throw new CompanionStorageUnavailableError(
              'Companion relay instance is shutting down.',
            );
          }
          if (attemptGeneration !== this.registrationGeneration) {
            await this.store
              .markInstanceStopped(candidateInstanceId, 1, this.nowFn())
              .catch(() => undefined);
            throw new CompanionStorageUnavailableError(
              'Relay instance registration was superseded by a newer generation.',
            );
          }

          this.activeInstanceId = candidateInstanceId;
          this.instanceRegistered = true;
          this.instanceEpoch = 1;
          this.confirmedLeaseExpiresAtMs = leaseExpiresAtMs;
          this.requiresFreshInstanceId = false;
          this.consecutiveInstanceHeartbeatErrors = 0;
          this.lastInstanceHeartbeatErrorAtMs = null;
          this.startInstanceHeartbeatLoop();
          return;
        }
      } finally {
        // Identity check ensures an older settled promise can NEVER clear a newer registration attempt
        if (this.instanceRegistrationPromise === registration) {
          this.instanceRegistrationPromise = null;
        }
      }
    };

    // Defer execution to microtask so `this.instanceRegistrationPromise` is guaranteed to be
    // assigned before `runRegistration` can ever enter its `finally` block.
    registration = Promise.resolve().then(runRegistration);
    this.instanceRegistrationPromise = registration;
    return registration;
  }

  /**
   * Manually triggers one bounded pass of instance lease renewal and pending
   * socket lease renewal. Useful for deterministic tests.
   *
   * Distinguishes:
   *  A. Explicit lease loss / fencing (renewInstanceLease returns null) -> immediate fail-closed fence.
   *  B/C. Temporary Firestore outage or R2 bounded HTTP timeout -> record failure, preserve last
   *       authoritatively confirmed lease expiry without extending it, and fail closed as soon as
   *       local clock reaches or passes the confirmed lease expiry.
   */
  public async renewInstanceHeartbeatOnce(): Promise<boolean> {
    if (this.stopped || !this.instanceRegistered) {
      return false;
    }

    const heartbeatGen = this.registrationGeneration;
    if (this.inFlightHeartbeatGeneration === heartbeatGen) {
      return false;
    }

    const heartbeatInstanceId = this.activeInstanceId;
    const heartbeatEpoch = this.instanceEpoch;
    const nowMs = this.nowFn();

    this.inFlightHeartbeatGeneration = heartbeatGen;
    try {
      let updated: RelayInstanceRecord | null;
      try {
        updated = await this.store.renewInstanceLease(
          heartbeatInstanceId,
          heartbeatEpoch,
          nowMs,
          this.instanceLeaseTtlMs,
        );
      } catch {
        // Race #2: Discard stale heartbeat failure if generation changed or shutdown occurred
        if (
          this.stopped ||
          !this.instanceRegistered ||
          this.registrationGeneration !== heartbeatGen ||
          this.activeInstanceId !== heartbeatInstanceId
        ) {
          return false;
        }

        const failureNowMs = this.nowFn();
        this.consecutiveInstanceHeartbeatErrors += 1;
        this.lastInstanceHeartbeatErrorAtMs = failureNowMs;

        // NEVER extend confirmedLeaseExpiresAtMs without authoritative Firestore confirmation.
        if (
          this.confirmedLeaseExpiresAtMs !== null &&
          failureNowMs >= this.confirmedLeaseExpiresAtMs
        ) {
          this.fenceLocalInstance(
            'INSTANCE_LEASE_EXPIRED',
            'Relay instance lease expired during storage outage.',
            4008,
            false,
          );
          return false;
        }

        // Last confirmed instance lease is still valid; enforce individual socket lease expirations
        this.enforceLocalLeaseExpirationOnOutage(failureNowMs);
        return false;
      }

      // Race #2: Validate AFTER await that this heartbeat still belongs to active generation
      if (
        this.stopped ||
        !this.instanceRegistered ||
        this.registrationGeneration !== heartbeatGen ||
        this.activeInstanceId !== heartbeatInstanceId
      ) {
        return false;
      }

      if (!updated) {
        // Explicit lease loss / fencing from authoritative store; fail closed across ALL local sockets
        this.fenceLocalInstance(
          'INSTANCE_LEASE_LOST',
          'Relay instance lease lost.',
          4008,
          true,
        );
        return false;
      }

      // Authoritative renewal confirmed by Firestore
      this.instanceEpoch = updated.leaseEpoch;
      this.confirmedLeaseExpiresAtMs = updated.leaseExpiresAtMs;
      this.consecutiveInstanceHeartbeatErrors = 0;
      this.lastInstanceHeartbeatErrorAtMs = null;

      // Renew leases for any active local pending pairing sockets belonging to this generation
      const pendingEntries = Array.from(this.localPendingPairSockets.entries());
      for (const [requestId, handle] of pendingEntries) {
        if (
          this.stopped ||
          !this.instanceRegistered ||
          this.registrationGeneration !== heartbeatGen
        ) {
          return false;
        }
        if (
          handle.registrationGeneration !== heartbeatGen ||
          handle.ws.readyState !== WebSocket.OPEN ||
          nowMs >= handle.expiresAtMs
        ) {
          continue;
        }
        const nextPendingLeaseMs = nowMs + this.pendingPairingLeaseTtlMs;
        const renewedPending = await this.store
          .updatePendingPairingSocketState(
            requestId,
            heartbeatInstanceId,
            handle.pendingConnectionId,
            'connected',
            nextPendingLeaseMs,
          )
          .catch(() => false);
        if (
          renewedPending &&
          this.registrationGeneration === heartbeatGen &&
          this.localPendingPairSockets.get(requestId) === handle
        ) {
          handle.socketLeaseExpiresAtMs = nextPendingLeaseMs;
        }
      }

      return true;
    } finally {
      if (this.inFlightHeartbeatGeneration === heartbeatGen) {
        this.inFlightHeartbeatGeneration = null;
      }
    }
  }

  /**
   * Runs one bounded pass of cross-instance revocation & pairing event polling.
   */
  public async pollDistributedEventsOnce(): Promise<void> {
    if (this.stopped || !this.instanceRegistered || this.eventPollInFlight) {
      return;
    }
    const hasDevices = this.localDeviceSockets.size > 0;
    const hasPendingPairs = this.localPendingPairSockets.size > 0;
    const needsPairingScrub = this.pendingPairingScrubNeeded;
    if (!hasDevices && !hasPendingPairs && !needsPairingScrub) {
      return;
    }

    const pollGen = this.registrationGeneration;
    this.eventPollInFlight = true;
    const willScrub = !hasPendingPairs && needsPairingScrub;
    if (willScrub) {
      this.pendingPairingScrubNeeded = false;
    }
    try {
      if (hasDevices && this.instanceRegistered && this.registrationGeneration === pollGen) {
        await this.pollRevocationEvents();
      }
      if (
        (hasPendingPairs || needsPairingScrub) &&
        this.instanceRegistered &&
        this.registrationGeneration === pollGen
      ) {
        await this.pollPairingEvents();
      }
      if (this.instanceRegistered && this.registrationGeneration === pollGen) {
        this.consecutivePollErrors = 0;
      }
    } catch {
      if (willScrub && this.instanceRegistered && this.registrationGeneration === pollGen) {
        this.pendingPairingScrubNeeded = true;
      }
      if (this.instanceRegistered && this.registrationGeneration === pollGen) {
        this.consecutivePollErrors += 1;
        // Fail closed if any active socket's lease (or confirmed instance lease during outage) has expired
        this.enforceLocalLeaseExpirationOnOutage(this.nowFn());
      }
    } finally {
      this.eventPollInFlight = false;
    }
  }

  /**
   * Reconciles all locally connected devices against authoritative device
   * authorization and connection ownership in Firestore.
   */
  public async reconcileLocalConnectionsOnce(): Promise<void> {
    if (this.stopped || !this.instanceRegistered) return;
    const nowMs = this.nowFn();
    const entries = Array.from(this.localDeviceSockets.entries());
    for (const [deviceId, handle] of entries) {
      if (this.stopped || !this.instanceRegistered) return;
      if (handle.ws.readyState !== WebSocket.OPEN) {
        this.localDeviceSockets.delete(deviceId);
        continue;
      }
      const st = this.socketStates.get(handle.ws);
      if (!st || !st.authenticated) continue;
      await this.reconcileSingleDeviceConnection(handle, st, nowMs);
    }
  }

  /**
   * Executes one bounded, concurrency-safe stale-instance cleanup cycle (F-AUD-06).
   *
   * - Queries ONLY status == 'active' AND leaseExpiresAtMs <= sweepCutoffMs in
   *   deterministic (leaseExpiresAtMs ASC, __name__ ASC) order so previously stopped
   *   instances retained for their TTL window never starve active cleanup candidates.
   * - Processes up to staleInstanceCleanupMaxPagesPerCycle bounded pages per cycle,
   *   preserving an explicit startAfter continuation cursor across cycles until the
   *   sweep completes, then resets the cursor so newly eligible instances are discovered.
   * - Performs authoritative pre-read + conditional updateTime transition per candidate.
   * - Respects registrationGeneration fencing and recovers cleanly after storage outages
   *   without corrupting cursor state or leaving cleanup permanently blocked.
   */
  public async cleanupStaleInstancesOnce(): Promise<number> {
    if (this.stopped || this.activeStaleInstanceCleanupToken !== null) {
      return 0;
    }

    const cleanupGen = this.registrationGeneration;
    const token = Symbol('stale-instance-cleanup');
    this.activeStaleInstanceCleanupToken = token;

    try {
      let sweep = this.activeStaleInstanceSweep;
      if (!sweep) {
        const sweepCutoffMs = Math.max(0, Math.floor(this.nowFn()));
        sweep = {
          sweepCutoffMs,
          afterCursor: null,
        };
        this.activeStaleInstanceSweep = sweep;
      }

      let cleaned = 0;
      let pagesFetched = 0;

      while (pagesFetched < this.staleInstanceCleanupMaxPagesPerCycle) {
        if (this.stopped || this.registrationGeneration !== cleanupGen) {
          return cleaned;
        }

        const cursorSnapshot: StaleInstanceCursor | null = sweep.afterCursor
          ? { ...sweep.afterCursor }
          : null;

        const candidates = await this.store.listStaleInstances(
          sweep.sweepCutoffMs,
          this.staleInstanceCleanupLimit,
          cursorSnapshot,
        );
        pagesFetched += 1;

        if (this.stopped || this.registrationGeneration !== cleanupGen) {
          return cleaned;
        }

        for (const candidate of candidates) {
          if (this.stopped || this.registrationGeneration !== cleanupGen) {
            return cleaned;
          }

          const currentNowMs = Math.floor(this.nowFn());
          // Never stop this relay's own active instance while its confirmed lease is still valid
          if (
            this.instanceRegistered &&
            candidate.record.instanceId === this.activeInstanceId &&
            this.confirmedLeaseExpiresAtMs !== null &&
            currentNowMs < this.confirmedLeaseExpiresAtMs
          ) {
            sweep.afterCursor = {
              leaseExpiresAtMs: candidate.record.leaseExpiresAtMs,
              instanceId: candidate.record.instanceId,
            };
            continue;
          }

          const stopped = await this.store.markInstanceStoppedAtomically(
            candidate.record.instanceId,
            currentNowMs,
            {
              expectedUpdateTime: candidate.updateTime,
              expectedEpoch: candidate.record.leaseEpoch,
            },
          );

          if (stopped) {
            cleaned += 1;
          }

          // Advance cursor ONLY after this candidate was cleanly handled (stopped or
          // safely rejected). If a storage error/timeout occurs mid-page, the cursor
          // remains at the last completed candidate for safe next-cycle recovery.
          sweep.afterCursor = {
            leaseExpiresAtMs: candidate.record.leaseExpiresAtMs,
            instanceId: candidate.record.instanceId,
          };
        }

        if (candidates.length < this.staleInstanceCleanupLimit) {
          // Reached the end of the active expired sweep cleanly; reset cursor so the
          // next cleanup cycle begins a fresh sweep and discovers newly eligible instances.
          if (this.activeStaleInstanceSweep === sweep) {
            this.activeStaleInstanceSweep = null;
          }
          return cleaned;
        }
      }

      // Bounded page budget exhausted with potential backlog remaining: retain sweep
      // cursor so the next cycle resumes cleanly without restarting at page 1.
      return cleaned;
    } finally {
      if (this.activeStaleInstanceCleanupToken === token) {
        this.activeStaleInstanceCleanupToken = null;
      }
    }
  }

  // ==========================================================================
  // Owner Administrative Operations
  // ==========================================================================

  public async generatePairingCode(ownerId: string): Promise<{
    id: string;
    pairingCode: string;
    createdAt: string;
    expiresAt: string;
  }> {
    if (!this.pairingHashSecret) {
      throw new CompanionActionError(
        503,
        'CONFIGURATION_REQUIRED',
        'Server session secret is required to issue pairing codes.',
      );
    }

    const nowMs = this.nowFn();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.pairingCodeTtlMs).toISOString();
    const pairingCode = generatePairingCode();
    const codeHash = hashPairingCode(pairingCode, this.pairingHashSecret);
    const id = crypto.randomUUID();

    const record: PairingCodeRecord = {
      id,
      ownerId,
      codeHash,
      createdAt,
      expiresAt,
      status: 'active',
    };

    await this.store.createPairingCode(record);

    // Raw pairing code is returned ONLY once to the authenticated owner and never persisted
    return { id, pairingCode, createdAt, expiresAt };
  }

  private async assertPendingPairingSocketActive(
    reqRecord: PairingRequestRecord,
    nowMs: number,
  ): Promise<void> {
    const leaseValid =
      reqRecord.socketStatus === 'connected' &&
      typeof reqRecord.holderInstanceId === 'string' &&
      reqRecord.holderInstanceId.length > 0 &&
      typeof reqRecord.pendingConnectionId === 'string' &&
      reqRecord.pendingConnectionId.length > 0 &&
      typeof reqRecord.deliveryPublicKey === 'string' &&
      reqRecord.deliveryPublicKey.length > 0 &&
      typeof reqRecord.socketLeaseExpiresAtMs === 'number' &&
      nowMs < reqRecord.socketLeaseExpiresAtMs;

    if (!leaseValid) {
      throw new CompanionActionError(
        409,
        'PENDING_SOCKET_DISCONNECTED',
        'Original pending Companion connection is no longer active.',
      );
    }

    if (reqRecord.holderInstanceId === this.instanceId) {
      const localHandle = this.localPendingPairSockets.get(reqRecord.id);
      if (
        this.stopped ||
        !this.instanceRegistered ||
        !localHandle ||
        localHandle.registrationGeneration !== this.registrationGeneration ||
        localHandle.ws.readyState !== WebSocket.OPEN ||
        localHandle.pendingConnectionId !== reqRecord.pendingConnectionId ||
        localHandle.ownerId !== reqRecord.ownerId ||
        localHandle.deviceId !== reqRecord.deviceId ||
        !localHandle.ephemeralPrivateKey ||
        nowMs >= localHandle.expiresAtMs
      ) {
        if (reqRecord.pendingConnectionId) {
          await this.store
            .updatePendingPairingSocketState(
              reqRecord.id,
              this.instanceId,
              reqRecord.pendingConnectionId,
              'disconnected',
            )
            .catch(() => undefined);
        }
        throw new CompanionActionError(
          409,
          'PENDING_SOCKET_DISCONNECTED',
          'Original pending Companion connection is no longer active.',
        );
      }
    } else if (reqRecord.holderInstanceId) {
      const holderInst = await this.store.getInstance(reqRecord.holderInstanceId);
      if (!holderInst || holderInst.status !== 'active' || nowMs >= holderInst.leaseExpiresAtMs) {
        throw new CompanionActionError(
          409,
          'PENDING_SOCKET_DISCONNECTED',
          'Relay instance holding the pending Companion connection is no longer active.',
        );
      }
    }
  }

  private async expireAndNotifyPendingRequest(
    reqRecord: PairingRequestRecord,
    ownerId: string,
    nowMs: number,
    nowIso: string,
  ): Promise<never> {
    await this.store
      .transitionPairingRequestAtomically({
        requestId: reqRecord.id,
        ownerId,
        nextStatus: 'expired',
        decidedAt: nowIso,
        nowMs,
      })
      .catch(() => undefined);
    await this.notifyPendingPairingRejection(
      reqRecord,
      'expired',
      'PAIRING_EXPIRED',
      nowMs,
      nowIso,
    );
    throw new CompanionActionError(410, 'PAIRING_EXPIRED', 'Pairing request has expired.');
  }

  private sealedEnvelopesMatch(
    a: SealedCredentialEnvelope | undefined,
    b: SealedCredentialEnvelope | undefined,
  ): boolean {
    if (!a || !b) return false;
    return (
      a.algorithm === b.algorithm &&
      a.senderPublicKey === b.senderPublicKey &&
      a.salt === b.salt &&
      a.iv === b.iv &&
      a.ciphertext === b.ciphertext &&
      a.authTag === b.authTag
    );
  }

  private matchesIntendedAtomicApproval(
    reconciledReq: VersionedRecord<PairingRequestRecord> | null,
    reconciledDev: VersionedRecord<CompanionDeviceRecord> | null,
    reconciledEv: PairingEventRecord | null,
    expected: {
      requestId: string;
      ownerId: string;
      deviceId: string;
      holderInstanceId: string;
      pendingConnectionId: string;
      approvedAt: string;
      credentialVerifier: string;
      pairingEvent: PairingEventRecord;
    },
  ): boolean {
    if (!reconciledReq || !reconciledDev || !reconciledEv) {
      return false;
    }

    const req = reconciledReq.record;
    const dev = reconciledDev.record;
    const ev = reconciledEv;

    const reqMatches =
      req.id === expected.requestId &&
      req.ownerId === expected.ownerId &&
      req.deviceId === expected.deviceId &&
      req.status === 'approved' &&
      req.decidedAt === expected.approvedAt &&
      req.decidedBy === expected.ownerId &&
      req.holderInstanceId === expected.holderInstanceId &&
      req.pendingConnectionId === expected.pendingConnectionId;

    const devMatches =
      dev.deviceId === expected.deviceId &&
      dev.ownerId === expected.ownerId &&
      dev.pairingStatus === 'authorized' &&
      dev.credentialVerifier === expected.credentialVerifier &&
      dev.pairedAt === expected.approvedAt;

    const evMatches =
      ev.eventId === expected.pairingEvent.eventId &&
      ev.requestId === expected.requestId &&
      ev.deviceId === expected.deviceId &&
      ev.ownerId === expected.ownerId &&
      ev.targetInstanceId === expected.holderInstanceId &&
      ev.targetConnectionId === expected.pendingConnectionId &&
      ev.eventType === 'approved' &&
      ev.decidedAt === expected.approvedAt &&
      this.sealedEnvelopesMatch(ev.sealedCredential, expected.pairingEvent.sealedCredential);

    return reqMatches && devMatches && evMatches;
  }

  public async approvePairingRequest(
    ownerId: string,
    requestId: string,
  ): Promise<PublicCompanionDevice> {
    if (!this.pairingHashSecret) {
      throw new CompanionActionError(
        503,
        'CONFIGURATION_REQUIRED',
        'Server session secret is required to approve Companion pairing requests.',
      );
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Authoritative pre-read of pairing request with Firestore updateTime precondition token
    const initialReqVersioned = await this.store.getPairingRequestWithVersion(requestId);
    if (!initialReqVersioned || initialReqVersioned.record.ownerId !== ownerId) {
      throw new CompanionActionError(404, 'PAIRING_REQUEST_NOT_FOUND', 'Pairing request not found.');
    }

    const initialReq = initialReqVersioned.record;
    if (initialReq.status !== 'pending_approval') {
      throw new CompanionActionError(
        409,
        'PAIRING_REQUEST_ALREADY_DECIDED',
        `Pairing request is already ${initialReq.status}.`,
      );
    }

    const reqExpiresAtMs = Date.parse(initialReq.expiresAt);
    if (!Number.isFinite(reqExpiresAtMs) || nowMs >= reqExpiresAtMs) {
      await this.expireAndNotifyPendingRequest(initialReq, ownerId, nowMs, nowIso);
    }

    await this.assertPendingPairingSocketActive(initialReq, nowMs);

    const holderInstanceId = initialReq.holderInstanceId!;
    const pendingConnectionId = initialReq.pendingConnectionId!;
    const deliveryPublicKey = initialReq.deliveryPublicKey!;

    // 2. Authoritative pre-read of existing device to enforce ownership & revocation policy
    const existingDeviceVersioned = await this.store.getDeviceWithVersion(initialReq.deviceId);
    let devicePrecondition: DeviceWritePrecondition;
    if (!existingDeviceVersioned) {
      // CASE A — New Device: require currentDocument.exists = false
      devicePrecondition = { mode: 'create' };
    } else if (existingDeviceVersioned.record.ownerId !== ownerId) {
      // CASE C — Device Owned by Another Owner: reject without modifying any record
      throw new CompanionActionError(
        403,
        'DEVICE_OWNER_MISMATCH',
        'Device ID is already registered to another owner.',
      );
    } else if (existingDeviceVersioned.record.pairingStatus !== 'authorized') {
      // Revoked device protection: never resurrect a revoked device via pairing approval
      throw new CompanionActionError(
        409,
        'DEVICE_REVOKED',
        'Revoked Companion devices cannot be re-authorized through pairing approval.',
      );
    } else {
      // CASE B — Existing Authorized Device Owned by Same Owner: require authoritative updateTime
      devicePrecondition = {
        mode: 'update',
        expectedUpdateTime: existingDeviceVersioned.updateTime,
      };
    }

    // 3. Generate one-time credential, verifier, sealed envelope, and stable event ID ONCE.
    //    Plaintext credential is kept strictly in volatile memory and never persisted or logged.
    const rawDeviceCredential = generateDeviceCredential();
    const credentialVerifier = createCredentialVerifier(rawDeviceCredential);
    const stableEventId = `pev_${crypto.randomUUID()}`;

    const sealedCredential = sealDeviceCredential(
      rawDeviceCredential,
      deliveryPublicKey,
      {
        requestId: initialReq.id,
        deviceId: initialReq.deviceId,
        ownerId,
        targetInstanceId: holderInstanceId,
        targetConnectionId: pendingConnectionId,
      },
      this.pairingHashSecret,
    );

    const deviceRecord: CompanionDeviceRecord = {
      deviceId: initialReq.deviceId,
      ownerId,
      deviceName: initialReq.deviceName,
      clientVersion: initialReq.clientVersion,
      platform: initialReq.platform,
      capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
      credentialVerifier,
      pairingStatus: 'authorized',
      connectionStatus: 'disconnected',
      pairedAt: nowIso,
    };

    const effectiveExpiresAtMs = Math.max(reqExpiresAtMs, nowMs + 60_000);
    const expireAtMs = effectiveExpiresAtMs + FIRESTORE_TTL_SAFETY_BUFFER_MS;

    const pairingEvent: PairingEventRecord = {
      eventId: stableEventId,
      requestId: initialReq.id,
      deviceId: deviceRecord.deviceId,
      ownerId,
      targetInstanceId: holderInstanceId,
      targetConnectionId: pendingConnectionId,
      eventType: 'approved',
      deviceName: deviceRecord.deviceName,
      capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
      sealedCredential,
      decidedAt: nowIso,
      createdAt: nowIso,
      createdAtMs: nowMs,
      expiresAt: initialReq.expiresAt,
      expiresAtMs: reqExpiresAtMs,
      consumed: false,
      expireAt: new Date(expireAtMs).toISOString(),
    };

    // 4. Execute ONE atomic multi-write commit (PairingRequest + Device + Sealed PairingEvent)
    //    with bounded conflict classification and ambiguous-outcome reconciliation.
    const MAX_LEASE_RENEWAL_RETRIES = 2;
    const MAX_AMBIGUOUS_UNCOMMITTED_RETRIES = 1;
    let currentReqVersioned = initialReqVersioned;
    let leaseRenewalRetries = 0;
    let ambiguousUncommittedRetries = 0;
    let committed = false;

    while (!committed) {
      const attemptUpdatedRequest: PairingRequestRecord = {
        ...currentReqVersioned.record,
        status: 'approved',
        decidedAt: nowIso,
        decidedBy: ownerId,
        requestedCapabilities: sanitizeCapabilities(currentReqVersioned.record.requestedCapabilities),
      };

      try {
        const result = await this.store.approvePairingAtomically({
          requestId,
          expectedRequestUpdateTime: currentReqVersioned.updateTime,
          deviceId: initialReq.deviceId,
          ownerId,
          devicePrecondition,
          updatedRequest: attemptUpdatedRequest,
          deviceRecord,
          pairingEvent,
          approvedAt: nowIso,
          nowMs,
        });

        if (result.ok) {
          committed = true;
          break;
        }

        if (result.reason === 'EXPIRED') {
          await this.expireAndNotifyPendingRequest(
            currentReqVersioned.record,
            ownerId,
            this.nowFn(),
            nowIso,
          );
        }
        if (result.reason === 'DEVICE_OWNER_MISMATCH') {
          throw new CompanionActionError(
            403,
            'DEVICE_OWNER_MISMATCH',
            'Device ID is already registered to another owner.',
          );
        }
        if (result.reason === 'DEVICE_REVOKED') {
          throw new CompanionActionError(
            409,
            'DEVICE_REVOKED',
            'Revoked Companion devices cannot be re-authorized through pairing approval.',
          );
        }
        if (result.reason === 'INVALID_INPUT') {
          throw new CompanionActionError(
            400,
            'INVALID_PAIRING_APPROVAL',
            'Pairing approval payload failed validation.',
          );
        }

        // Precondition conflict: re-read authoritative state to classify exact cause without
        // overwriting newer device records or resurrecting revoked devices.
        const [latestReq, latestDev, latestEvent] = await Promise.all([
          this.store.getPairingRequestWithVersion(requestId),
          this.store.getDeviceWithVersion(initialReq.deviceId),
          this.store.getPairingEvent(stableEventId),
        ]);

        if (!latestReq || latestReq.record.ownerId !== ownerId) {
          throw new CompanionActionError(
            404,
            'PAIRING_REQUEST_NOT_FOUND',
            'Pairing request not found.',
          );
        }
        if (latestReq.record.status !== 'pending_approval') {
          throw new CompanionActionError(
            409,
            'PAIRING_REQUEST_ALREADY_DECIDED',
            `Pairing request is already ${latestReq.record.status}.`,
          );
        }

        const checkNowMs = this.nowFn();
        if (checkNowMs >= reqExpiresAtMs) {
          await this.expireAndNotifyPendingRequest(latestReq.record, ownerId, checkNowMs, nowIso);
        }

        // Device conflict / ownership / revocation classification (CASE C & CASE D)
        if (devicePrecondition.mode === 'create') {
          if (latestDev) {
            if (latestDev.record.ownerId !== ownerId) {
              throw new CompanionActionError(
                403,
                'DEVICE_OWNER_MISMATCH',
                'Device ID is already registered to another owner.',
              );
            }
            if (latestDev.record.pairingStatus !== 'authorized') {
              throw new CompanionActionError(
                409,
                'DEVICE_REVOKED',
                'Revoked Companion devices cannot be re-authorized through pairing approval.',
              );
            }
            throw new CompanionActionError(
              409,
              'DEVICE_CONFLICT',
              'Companion device was created concurrently during pairing approval.',
            );
          }
        } else {
          if (!latestDev) {
            throw new CompanionActionError(
              409,
              'DEVICE_CONFLICT',
              'Companion device state changed concurrently during pairing approval.',
            );
          }
          if (latestDev.record.ownerId !== ownerId) {
            throw new CompanionActionError(
              403,
              'DEVICE_OWNER_MISMATCH',
              'Device ID is already registered to another owner.',
            );
          }
          if (latestDev.record.pairingStatus !== 'authorized') {
            throw new CompanionActionError(
              409,
              'DEVICE_REVOKED',
              'Companion device was revoked during pairing approval.',
            );
          }
          if (latestDev.updateTime !== devicePrecondition.expectedUpdateTime) {
            throw new CompanionActionError(
              409,
              'DEVICE_CONFLICT',
              'Companion device was modified concurrently during pairing approval.',
            );
          }
        }

        if (latestEvent) {
          throw new CompanionActionError(
            409,
            'PAIRING_EVENT_CONFLICT',
            'Pairing event conflict detected during approval.',
          );
        }

        // Only safe retry path: pending socket lease heartbeat updated request updateTime while
        // request identity, socket binding, device precondition, and event absence remain intact.
        if (
          latestReq.record.deviceId !== initialReq.deviceId ||
          latestReq.record.holderInstanceId !== holderInstanceId ||
          latestReq.record.pendingConnectionId !== pendingConnectionId ||
          latestReq.record.deliveryPublicKey !== deliveryPublicKey
        ) {
          throw new CompanionActionError(
            409,
            'PENDING_SOCKET_DISCONNECTED',
            'Original pending Companion connection identity changed.',
          );
        }

        await this.assertPendingPairingSocketActive(latestReq.record, checkNowMs);

        if (
          latestReq.updateTime !== currentReqVersioned.updateTime &&
          leaseRenewalRetries < MAX_LEASE_RENEWAL_RETRIES
        ) {
          leaseRenewalRetries += 1;
          currentReqVersioned = latestReq;
          continue;
        }

        throw new CompanionActionError(
          409,
          'PAIRING_APPROVAL_CONFLICT',
          'Pairing approval conflicted with a concurrent update.',
        );
      } catch (err) {
        if (!(err instanceof CompanionStorageUnavailableError) || !err.isAmbiguousOutcome) {
          throw err;
        }

        // Ambiguous commit outcome (e.g., HTTP response timeout after commit):
        // Read authoritative request, device, and pairing event to reconcile outcome safely.
        let reconciledReq: VersionedRecord<PairingRequestRecord> | null;
        let reconciledDev: VersionedRecord<CompanionDeviceRecord> | null;
        let reconciledEv: PairingEventRecord | null;
        try {
          [reconciledReq, reconciledDev, reconciledEv] = await Promise.all([
            this.store.getPairingRequestWithVersion(requestId),
            this.store.getDeviceWithVersion(initialReq.deviceId),
            this.store.getPairingEvent(stableEventId),
          ]);
        } catch {
          throw new CompanionActionError(
            503,
            'PAIRING_COMMIT_INDETERMINATE',
            'Pairing approval outcome could not be verified after a storage timeout.',
          );
        }

        if (
          this.matchesIntendedAtomicApproval(reconciledReq, reconciledDev, reconciledEv, {
            requestId,
            ownerId,
            deviceId: initialReq.deviceId,
            holderInstanceId,
            pendingConnectionId,
            approvedAt: nowIso,
            credentialVerifier,
            pairingEvent,
          })
        ) {
          // Exact intended atomic commit succeeded before the response timed out.
          committed = true;
          break;
        }

        const checkNowMs = this.nowFn();
        const requestStillUncommitted = Boolean(
          reconciledReq &&
            reconciledReq.record.ownerId === ownerId &&
            reconciledReq.record.status === 'pending_approval' &&
            reconciledReq.updateTime === currentReqVersioned.updateTime &&
            reconciledReq.record.deviceId === initialReq.deviceId &&
            reconciledReq.record.holderInstanceId === holderInstanceId &&
            reconciledReq.record.pendingConnectionId === pendingConnectionId &&
            reconciledReq.record.deliveryPublicKey === deliveryPublicKey &&
            reconciledReq.record.socketStatus === 'connected' &&
            checkNowMs < reqExpiresAtMs,
        );

        const deviceStillMatchesPrecondition =
          devicePrecondition.mode === 'create'
            ? reconciledDev === null
            : Boolean(
                reconciledDev &&
                  reconciledDev.record.ownerId === ownerId &&
                  reconciledDev.record.pairingStatus === 'authorized' &&
                  reconciledDev.updateTime === devicePrecondition.expectedUpdateTime,
              );

        const eventStillAbsent = reconciledEv === null;

        if (
          requestStillUncommitted &&
          deviceStillMatchesPrecondition &&
          eventStillAbsent &&
          ambiguousUncommittedRetries < MAX_AMBIGUOUS_UNCOMMITTED_RETRIES
        ) {
          // Records prove the commit did not apply and every original precondition still holds.
          // Retry once using the exact same credential, verifier, sealed envelope, and eventId.
          ambiguousUncommittedRetries += 1;
          continue;
        }

        if (
          reconciledReq &&
          reconciledReq.record.status !== 'pending_approval' &&
          !reconciledEv &&
          (!reconciledDev || reconciledDev.record.credentialVerifier !== credentialVerifier)
        ) {
          throw new CompanionActionError(
            409,
            'PAIRING_REQUEST_ALREADY_DECIDED',
            `Pairing request is already ${reconciledReq.record.status}.`,
          );
        }

        // Outcome cannot be established safely: fail closed without generating a second
        // credential, overwriting any records, revoking the device, or delivering unverified data.
        throw new CompanionActionError(
          503,
          'PAIRING_COMMIT_INDETERMINATE',
          'Pairing approval outcome could not be verified after a storage timeout.',
        );
      }
    }

    // 5. Deliver credential ONLY to the original authenticated pending connection using the
    //    one-time pairing event protocol. On same-instance approvals, consume & delete the
    //    committed pairing event atomically before unsealing so background polling cannot
    //    double-deliver. On cross-instance approvals, the holding instance polls & consumes it.
    if (holderInstanceId === this.instanceId) {
      const deliveryGen = this.registrationGeneration;
      const localHandle = this.localPendingPairSockets.get(requestId);
      const deliveryNowMs = this.nowFn();
      const handleValid = Boolean(
        !this.stopped &&
          this.instanceRegistered &&
          localHandle &&
          localHandle.registrationGeneration === deliveryGen &&
          localHandle.ws.readyState === WebSocket.OPEN &&
          localHandle.pendingConnectionId === pendingConnectionId &&
          localHandle.ownerId === ownerId &&
          localHandle.deviceId === deviceRecord.deviceId &&
          deliveryNowMs < localHandle.expiresAtMs &&
          localHandle.ephemeralPrivateKey,
      );

      if (handleValid && localHandle) {
        const consumed = await this.store
          .consumeAndDeletePairingEvent(
            pairingEvent.eventId,
            holderInstanceId,
            pairingEvent.targetConnectionId,
          )
          .catch(() => false);

        if (consumed) {
          // Race #4 & Race #5: Re-validate instance registration generation, handle identity,
          // socket open state, and ephemeral private key AFTER awaiting consumeAndDeletePairingEvent
          // so a racing lease loss / cleanup can NEVER unseal or deliver credentials.
          const currentHandle = this.localPendingPairSockets.get(requestId);
          if (
            this.stopped ||
            !this.instanceRegistered ||
            this.registrationGeneration !== deliveryGen ||
            !currentHandle ||
            currentHandle !== localHandle ||
            currentHandle.registrationGeneration !== deliveryGen ||
            currentHandle.ws.readyState !== WebSocket.OPEN ||
            !currentHandle.ephemeralPrivateKey
          ) {
            if (currentHandle === localHandle) {
              this.clearLocalPendingPairHandle(requestId);
            }
            return toPublicDevice(deviceRecord);
          }

          const privateKey = currentHandle.ephemeralPrivateKey;
          this.clearLocalPendingPairHandle(requestId);
          const unsealedCredential = unsealDeviceCredential(
            sealedCredential,
            privateKey,
            {
              requestId: pairingEvent.requestId,
              deviceId: pairingEvent.deviceId,
              ownerId: pairingEvent.ownerId,
              targetInstanceId: holderInstanceId,
              targetConnectionId: currentHandle.pendingConnectionId,
            },
            this.pairingHashSecret,
          );

          if (unsealedCredential && currentHandle.ws.readyState === WebSocket.OPEN) {
            this.sendEnvelope(currentHandle.ws, 'PAIR_APPROVED', {
              requestId,
              deviceId: deviceRecord.deviceId,
              deviceName: deviceRecord.deviceName,
              deviceCredential: unsealedCredential,
              capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
              approvedAt: nowIso,
            });
            const st = this.socketStates.get(currentHandle.ws);
            if (st) {
              st.pendingRequestId = undefined;
              st.pendingConnectionId = undefined;
            }
          } else if (currentHandle.ws.readyState === WebSocket.OPEN) {
            this.sendEnvelope(currentHandle.ws, 'PAIR_REJECTED', {
              requestId,
              deviceId: deviceRecord.deviceId,
              reason: 'CREDENTIAL_DELIVERY_FAILED',
            });
            currentHandle.ws.close(4002, 'Credential verification failed');
          }
        }
      } else {
        await this.store
          .consumeAndDeletePairingEvent(
            pairingEvent.eventId,
            holderInstanceId,
            pairingEvent.targetConnectionId,
          )
          .catch(() => undefined);
      }
    }

    // Return public-safe device view (NEVER return rawDeviceCredential or credentialVerifier)
    return toPublicDevice(deviceRecord);
  }

  public async rejectPairingRequest(
    ownerId: string,
    requestId: string,
    reason = 'REJECTED_BY_OWNER',
  ): Promise<{ requestId: string; status: 'rejected' }> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const safeReason =
      typeof reason === 'string' && reason.trim().length > 0
        ? reason.trim().slice(0, 120)
        : 'REJECTED_BY_OWNER';

    const decision = await this.store.transitionPairingRequestAtomically({
      requestId,
      ownerId,
      nextStatus: 'rejected',
      decidedAt: nowIso,
      decidedBy: ownerId,
      rejectionReason: safeReason,
      requireConnectedSocket: false,
      nowMs,
    });

    if (!decision.ok) {
      if (decision.reason === 'NOT_FOUND') {
        throw new CompanionActionError(404, 'PAIRING_REQUEST_NOT_FOUND', 'Pairing request not found.');
      }
      if (decision.reason === 'EXPIRED') {
        throw new CompanionActionError(410, 'PAIRING_EXPIRED', 'Pairing request has expired.');
      }
      if (decision.reason === 'SOCKET_DISCONNECTED') {
        throw new CompanionActionError(
          409,
          'PENDING_SOCKET_DISCONNECTED',
          'Original pending Companion connection is no longer active.',
        );
      }
      throw new CompanionActionError(
        409,
        'PAIRING_REQUEST_ALREADY_DECIDED',
        `Pairing request is already ${decision.existing?.status ?? 'decided'}.`,
      );
    }

    await this.notifyPendingPairingRejection(
      decision.record,
      'rejected',
      safeReason,
      nowMs,
      nowIso,
    );

    return { requestId, status: 'rejected' };
  }

  private terminateLocalDeviceSocketForRevocation(deviceId: string): void {
    const localHandle = this.localDeviceSockets.get(deviceId);
    if (!localHandle) {
      return;
    }
    const st = this.socketStates.get(localHandle.ws);
    if (st) {
      this.disconnectRevokedSocket(localHandle.ws, st);
    } else {
      this.localDeviceSockets.delete(deviceId);
      if (localHandle.ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(localHandle.ws, 'DISCONNECT', {
          reason: 'DEVICE_REVOKED',
          message: 'This Companion device has been revoked by the owner.',
        });
        localHandle.ws.close(4003, 'Device revoked');
      }
    }
  }

  private isAlreadyAuthoritativelyRevoked(
    device: CompanionDeviceRecord,
    conn: DeviceConnectionRecord | null,
    ownerId: string,
  ): boolean {
    if (
      device.ownerId !== ownerId ||
      device.pairingStatus !== 'revoked' ||
      typeof device.revokedAt !== 'string' ||
      device.revokedAt.length === 0 ||
      typeof device.revocationEventId !== 'string' ||
      !DEVICE_ID_REGEX.test(device.revocationEventId)
    ) {
      return false;
    }
    if (conn && conn.ownerId === ownerId && conn.status === 'active') {
      return false;
    }
    return true;
  }

  private buildAtomicDeviceRevocationRequest(
    deviceVersioned: VersionedRecord<CompanionDeviceRecord>,
    connVersioned: VersionedRecord<DeviceConnectionRecord> | null,
    ownerId: string,
    stableEventId: string,
    nowMs: number,
  ): AtomicDeviceRevocationRequest {
    const existingDev = deviceVersioned.record;
    const nowIso = new Date(nowMs).toISOString();
    const effectiveRevokedAt = existingDev.revokedAt ?? nowIso;
    const parsedRevokedAtMs = Date.parse(effectiveRevokedAt);
    const effectiveRevokedAtMs = Number.isFinite(parsedRevokedAtMs) ? parsedRevokedAtMs : nowMs;

    const updatedDevice: CompanionDeviceRecord = {
      ...existingDev,
      capabilities: sanitizeCapabilities(existingDev.capabilities),
      pairingStatus: 'revoked',
      connectionStatus: 'disconnected',
      revokedAt: effectiveRevokedAt,
      revokedBy: ownerId,
      lastDisconnectedAt: nowIso,
      revocationEventId: stableEventId,
    };

    let connectionUpdate: AtomicDeviceRevocationConnectionUpdate | null = null;
    if (connVersioned && connVersioned.record.ownerId === ownerId) {
      const existingConn = connVersioned.record;
      const connExpireAtMs = effectiveRevokedAtMs + CONNECTION_TTL_RETENTION_MS;
      const updatedConnection: DeviceConnectionRecord = {
        ...existingConn,
        fencingToken: existingConn.fencingToken + 1,
        status: 'revoked',
        authorizationStatus: 'revoked',
        leaseExpiresAt: effectiveRevokedAt,
        leaseExpiresAtMs: effectiveRevokedAtMs,
        revokedAt: effectiveRevokedAt,
        disconnectedAt: existingConn.disconnectedAt ?? effectiveRevokedAt,
        revocationEventId: stableEventId,
        expireAt: new Date(connExpireAtMs).toISOString(),
      };
      connectionUpdate = {
        expectedUpdateTime: connVersioned.updateTime,
        expectedConnectionId: existingConn.connectionId,
        expectedFencingToken: existingConn.fencingToken,
        updatedConnection,
      };
    }

    const eventExpireAtMs = nowMs + REVOCATION_EVENT_TTL_MS + FIRESTORE_TTL_SAFETY_BUFFER_MS;
    const revocationEvent: RevocationEventRecord = {
      eventId: stableEventId,
      deviceId: existingDev.deviceId,
      ownerId,
      revokedBy: ownerId,
      revokedAt: effectiveRevokedAt,
      createdAt: nowIso,
      createdAtMs: nowMs,
      ...(connectionUpdate
        ? {
            targetInstanceId: connectionUpdate.updatedConnection.instanceId,
            targetConnectionId: connectionUpdate.updatedConnection.connectionId,
          }
        : {}),
      expireAt: new Date(eventExpireAtMs).toISOString(),
    };

    return {
      deviceId: existingDev.deviceId,
      ownerId,
      expectedDeviceUpdateTime: deviceVersioned.updateTime,
      updatedDevice,
      connectionUpdate,
      revocationEvent,
      revokedAt: effectiveRevokedAt,
      nowMs,
    };
  }

  private matchesIntendedAtomicRevocation(
    reconciledDev: VersionedRecord<CompanionDeviceRecord> | null,
    reconciledConn: VersionedRecord<DeviceConnectionRecord> | null,
    reconciledEv: RevocationEventRecord | null,
    intended: AtomicDeviceRevocationRequest,
  ): boolean {
    if (!reconciledDev || !reconciledEv) {
      return false;
    }

    const dev = reconciledDev.record;
    const ev = reconciledEv;
    const devMatches =
      dev.deviceId === intended.deviceId &&
      dev.ownerId === intended.ownerId &&
      dev.pairingStatus === 'revoked' &&
      dev.connectionStatus === 'disconnected' &&
      dev.revokedAt === intended.updatedDevice.revokedAt &&
      dev.revokedBy === intended.ownerId &&
      dev.revocationEventId === intended.revocationEvent.eventId;

    const evMatches =
      ev.eventId === intended.revocationEvent.eventId &&
      ev.deviceId === intended.deviceId &&
      ev.ownerId === intended.ownerId &&
      ev.revokedBy === intended.ownerId &&
      ev.revokedAt === intended.revocationEvent.revokedAt &&
      ev.createdAtMs === intended.revocationEvent.createdAtMs &&
      ev.targetInstanceId === intended.revocationEvent.targetInstanceId &&
      ev.targetConnectionId === intended.revocationEvent.targetConnectionId;

    if (!devMatches || !evMatches) {
      return false;
    }

    if (intended.connectionUpdate !== null) {
      if (!reconciledConn) {
        return false;
      }
      const conn = reconciledConn.record;
      return (
        conn.deviceId === intended.deviceId &&
        conn.ownerId === intended.ownerId &&
        conn.connectionId === intended.connectionUpdate.expectedConnectionId &&
        conn.fencingToken === intended.connectionUpdate.updatedConnection.fencingToken &&
        conn.status === 'revoked' &&
        conn.authorizationStatus === 'revoked' &&
        conn.revokedAt === intended.updatedDevice.revokedAt &&
        conn.revocationEventId === intended.revocationEvent.eventId
      );
    }

    // No connection write was part of the intended commit; verify no active connection remains
    return !reconciledConn || reconciledConn.record.status !== 'active';
  }

  public async revokeDevice(ownerId: string, deviceId: string): Promise<PublicCompanionDevice> {
    if (!DEVICE_ID_REGEX.test(deviceId) || !ownerId?.trim()) {
      throw new CompanionActionError(404, 'DEVICE_NOT_FOUND', 'Companion device not found.');
    }

    // 1. Authoritative pre-read of device and connection with exact Firestore updateTime tokens
    let [currentDevVersioned, currentConnVersioned] = await Promise.all([
      this.store.getDeviceWithVersion(deviceId),
      this.store.getDeviceConnectionWithVersion(deviceId),
    ]);

    if (!currentDevVersioned || currentDevVersioned.record.ownerId !== ownerId) {
      throw new CompanionActionError(404, 'DEVICE_NOT_FOUND', 'Companion device not found.');
    }

    // Idempotent short-circuit for an already-revoked device in the current revocation generation
    if (
      this.isAlreadyAuthoritativelyRevoked(
        currentDevVersioned.record,
        currentConnVersioned?.record ?? null,
        ownerId,
      )
    ) {
      this.terminateLocalDeviceSocketForRevocation(deviceId);
      return toPublicDevice(currentDevVersioned.record);
    }

    // 2. Generate a single stable revocation event ID for this attempt and commit ALL applicable
    //    writes (device + optional existing connection + durable event) in ONE atomic :commit.
    const stableEventId = `rev_${crypto.randomUUID()}`;
    const MAX_PRECONDITION_CONFLICT_RETRIES = 6;
    const MAX_AMBIGUOUS_UNCOMMITTED_RETRIES = 1;
    let conflictRetries = 0;
    let ambiguousUncommittedRetries = 0;
    let pendingRetryRequest: AtomicDeviceRevocationRequest | null = null;
    let finalDevice: CompanionDeviceRecord | null = null;

    while (!finalDevice) {
      const intended: AtomicDeviceRevocationRequest =
        pendingRetryRequest ??
        this.buildAtomicDeviceRevocationRequest(
          currentDevVersioned,
          currentConnVersioned,
          ownerId,
          stableEventId,
          this.nowFn(),
        );
      pendingRetryRequest = null;

      try {
        const result = await this.store.revokeDeviceAtomicallyWithEvent(intended);
        if (result.ok) {
          finalDevice = result.device;
          this.recordProcessedRevocationEventId(stableEventId);
          break;
        }

        if (result.reason === 'NOT_FOUND' || result.reason === 'OWNER_MISMATCH') {
          throw new CompanionActionError(404, 'DEVICE_NOT_FOUND', 'Companion device not found.');
        }

        if (result.reason === 'INVALID_INPUT') {
          throw new CompanionActionError(
            400,
            'INVALID_REVOCATION_REQUEST',
            'Device revocation payload failed validation.',
          );
        }

        // Precondition conflict: re-read authoritative device, connection, and event
        const [latestDev, latestConn, latestEv] = await Promise.all([
          this.store.getDeviceWithVersion(deviceId),
          this.store.getDeviceConnectionWithVersion(deviceId),
          this.store.getRevocationEvent(stableEventId),
        ]);

        if (!latestDev || latestDev.record.ownerId !== ownerId) {
          throw new CompanionActionError(404, 'DEVICE_NOT_FOUND', 'Companion device not found.');
        }

        // Concurrent revocation from another instance already committed cleanly
        if (
          this.isAlreadyAuthoritativelyRevoked(
            latestDev.record,
            latestConn?.record ?? null,
            ownerId,
          )
        ) {
          this.terminateLocalDeviceSocketForRevocation(deviceId);
          return toPublicDevice(latestDev.record);
        }

        if (latestEv !== null) {
          throw new CompanionActionError(
            409,
            'REVOCATION_CONFLICT',
            'Revocation event conflict detected during device revocation.',
          );
        }

        if (conflictRetries < MAX_PRECONDITION_CONFLICT_RETRIES) {
          conflictRetries += 1;
          currentDevVersioned = latestDev;
          currentConnVersioned = latestConn;
          continue;
        }

        throw new CompanionActionError(
          409,
          'REVOCATION_CONFLICT',
          'Device revocation conflicted with concurrent updates.',
        );
      } catch (err) {
        if (!(err instanceof CompanionStorageUnavailableError) || !err.isAmbiguousOutcome) {
          throw err;
        }

        // Ambiguous commit outcome (e.g., HTTP response lost / timed out after commit):
        // Re-read authoritative device, connection, and revocation event to classify outcome.
        let reconciledDev: VersionedRecord<CompanionDeviceRecord> | null;
        let reconciledConn: VersionedRecord<DeviceConnectionRecord> | null;
        let reconciledEv: RevocationEventRecord | null;
        try {
          [reconciledDev, reconciledConn, reconciledEv] = await Promise.all([
            this.store.getDeviceWithVersion(deviceId),
            this.store.getDeviceConnectionWithVersion(deviceId),
            this.store.getRevocationEvent(stableEventId),
          ]);
        } catch {
          throw new CompanionActionError(
            503,
            'REVOCATION_COMMIT_INDETERMINATE',
            'Device revocation outcome could not be verified after a storage timeout.',
          );
        }

        // Classification 1 — VERIFIED COMMITTED
        if (
          this.matchesIntendedAtomicRevocation(
            reconciledDev,
            reconciledConn,
            reconciledEv,
            intended,
          )
        ) {
          finalDevice = reconciledDev!.record;
          this.recordProcessedRevocationEventId(stableEventId);
          break;
        }

        // Classification 1b — Concurrently committed by another instance with a verified durable event
        if (
          reconciledEv === null &&
          reconciledDev !== null &&
          this.isAlreadyAuthoritativelyRevoked(
            reconciledDev.record,
            reconciledConn?.record ?? null,
            ownerId,
          ) &&
          reconciledDev.record.revocationEventId
        ) {
          let otherEvent: RevocationEventRecord | null = null;
          try {
            otherEvent = await this.store.getRevocationEvent(
              reconciledDev.record.revocationEventId,
            );
          } catch {
            throw new CompanionActionError(
              503,
              'REVOCATION_COMMIT_INDETERMINATE',
              'Device revocation outcome could not be verified after a storage timeout.',
            );
          }
          if (
            otherEvent &&
            otherEvent.deviceId === deviceId &&
            otherEvent.ownerId === ownerId
          ) {
            this.terminateLocalDeviceSocketForRevocation(deviceId);
            return toPublicDevice(reconciledDev.record);
          }
        }

        // Classification 2 — VERIFIED UNCOMMITTED
        const deviceStillMatchesPrecondition = Boolean(
          reconciledDev &&
            reconciledDev.record.ownerId === ownerId &&
            reconciledDev.updateTime === intended.expectedDeviceUpdateTime,
        );
        const connStillMatchesPrecondition =
          intended.connectionUpdate !== null
            ? Boolean(
                reconciledConn &&
                  reconciledConn.record.ownerId === ownerId &&
                  reconciledConn.updateTime === intended.connectionUpdate.expectedUpdateTime &&
                  reconciledConn.record.connectionId ===
                    intended.connectionUpdate.expectedConnectionId &&
                  reconciledConn.record.fencingToken ===
                    intended.connectionUpdate.expectedFencingToken,
              )
            : reconciledConn === null;
        const eventStillAbsent = reconciledEv === null;

        if (
          deviceStillMatchesPrecondition &&
          connStillMatchesPrecondition &&
          eventStillAbsent &&
          ambiguousUncommittedRetries < MAX_AMBIGUOUS_UNCOMMITTED_RETRIES
        ) {
          // Records prove the commit did not apply and every original precondition remains valid.
          // Retry ONCE using the exact same eventId and intended atomic commit payload.
          ambiguousUncommittedRetries += 1;
          pendingRetryRequest = intended;
          continue;
        }

        // Classification 3 — INDETERMINATE: fail closed without claiming success,
        // without overwriting records, and without generating a second event ID.
        throw new CompanionActionError(
          503,
          'REVOCATION_COMMIT_INDETERMINATE',
          'Device revocation outcome could not be verified after a storage timeout.',
        );
      }
    }

    // 3. Immediately terminate active WebSocket session if device is connected to THIS instance
    this.terminateLocalDeviceSocketForRevocation(deviceId);

    return toPublicDevice(finalDevice);
  }

  public async getOwnerSnapshot(ownerId: string): Promise<{
    activePairingCodes: PublicPairingCodeInfo[];
    pendingRequests: PublicPairingRequest[];
    devices: PublicCompanionDevice[];
  }> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const [codes, requests, devices, connections] = await Promise.all([
      this.store.listPairingCodesByOwner(ownerId),
      this.store.listPairingRequestsByOwner(ownerId),
      this.store.listDevicesByOwner(ownerId),
      this.store.listDeviceConnectionsByOwner(ownerId),
    ]);

    const connectionByDeviceId = new Map<string, DeviceConnectionRecord>();
    for (const conn of connections) {
      connectionByDeviceId.set(conn.deviceId, conn);
    }

    // Cache remote instance leases referenced by connections or pending requests
    const remoteInstanceIds = new Set<string>();
    for (const conn of connections) {
      if (conn.instanceId && conn.instanceId !== this.instanceId) {
        remoteInstanceIds.add(conn.instanceId);
      }
    }
    for (const r of requests) {
      if (
        r.status === 'pending_approval' &&
        r.holderInstanceId &&
        r.holderInstanceId !== this.instanceId
      ) {
        remoteInstanceIds.add(r.holderInstanceId);
      }
    }

    const remoteInstances = new Map<string, RelayInstanceRecord | null>();
    await Promise.all(
      Array.from(remoteInstanceIds).map(async (instId) => {
        const rec = await this.store.getInstance(instId);
        remoteInstances.set(instId, rec);
      }),
    );

    const activePairingCodes: PublicPairingCodeInfo[] = codes
      .map((c) => {
        const isExpired = c.status === 'active' && nowMs >= Date.parse(c.expiresAt);
        return {
          id: c.id,
          createdAt: c.createdAt,
          expiresAt: c.expiresAt,
          status: isExpired ? ('expired' as const) : c.status,
        };
      })
      .filter((c) => c.status === 'active')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const pendingRequests: PublicPairingRequest[] = [];
    for (const r of requests) {
      if (r.status !== 'pending_approval') continue;
      if (nowMs >= Date.parse(r.expiresAt)) {
        await this.store
          .transitionPairingRequestAtomically({
            requestId: r.id,
            ownerId,
            nextStatus: 'expired',
            decidedAt: nowIso,
            nowMs,
          })
          .catch(() => undefined);
        await this.notifyPendingPairingRejection(
          r,
          'expired',
          'PAIRING_EXPIRED',
          nowMs,
          nowIso,
        ).catch(() => undefined);
        continue;
      }

      let isLiveSocketWaiting = false;
      if (r.holderInstanceId === this.instanceId) {
        const localHandle = this.localPendingPairSockets.get(r.id);
        isLiveSocketWaiting = Boolean(
          this.instanceRegistered &&
            !this.stopped &&
            localHandle &&
            localHandle.registrationGeneration === this.registrationGeneration &&
            localHandle.ws.readyState === WebSocket.OPEN &&
            localHandle.pendingConnectionId === r.pendingConnectionId &&
            localHandle.ephemeralPrivateKey !== null,
        );
      } else if (
        r.holderInstanceId &&
        r.socketStatus === 'connected' &&
        typeof r.socketLeaseExpiresAtMs === 'number' &&
        nowMs < r.socketLeaseExpiresAtMs
      ) {
        const remoteInst = remoteInstances.get(r.holderInstanceId);
        isLiveSocketWaiting = Boolean(
          remoteInst && remoteInst.status === 'active' && nowMs < remoteInst.leaseExpiresAtMs,
        );
      }

      pendingRequests.push({
        id: r.id,
        deviceId: r.deviceId,
        deviceName: r.deviceName,
        clientVersion: r.clientVersion,
        platform: r.platform,
        requestedCapabilities: [...r.requestedCapabilities],
        status: r.status,
        requestedAt: r.requestedAt,
        expiresAt: r.expiresAt,
        isLiveSocketWaiting,
      });
    }
    pendingRequests.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));

    const publicDevices = devices
      .map((d) => {
        const conn = connectionByDeviceId.get(d.deviceId) ?? null;
        const liveConnected = this.evaluateConnectionLivenessSync(
          d,
          conn,
          remoteInstances,
          nowMs,
        );
        return toPublicDevice({
          ...d,
          connectionStatus: liveConnected ? 'connected' : 'disconnected',
        });
      })
      .sort((a, b) => b.pairedAt.localeCompare(a.pairedAt));

    return {
      activePairingCodes,
      pendingRequests,
      devices: publicDevices,
    };
  }

  /**
   * Graceful shutdown: immediately stops timers and closes local sockets, then
   * releases owned distributed connection leases, marks pending pairing sockets
   * disconnected, and marks this relay instance stopped in Firestore.
   */
  public shutdown(): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    this.stopped = true;
    this.registrationGeneration += 1;
    this.instanceRegistrationPromise = null;
    this.inFlightHeartbeatGeneration = null;
    this.confirmedLeaseExpiresAtMs = null;
    this.consecutiveInstanceHeartbeatErrors = 0;
    this.lastInstanceHeartbeatErrorAtMs = null;
    this.pendingPairingScrubNeeded = false;
    this.activeStaleInstanceSweep = null;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.stopInstanceHeartbeatLoop();
    this.stopEventPoller();

    const nowMs = this.nowFn();
    const shutdownInstanceId = this.activeInstanceId;
    const ownedDevices = Array.from(this.localDeviceSockets.values());
    const ownedPending = Array.from(this.localPendingPairSockets.values());

    // Destroy in-memory ephemeral keys and clear local socket maps immediately
    for (const pending of ownedPending) {
      pending.ephemeralPrivateKey = null;
      const st = this.socketStates.get(pending.ws);
      if (st) {
        st.pendingRequestId = undefined;
        st.pendingConnectionId = undefined;
        st.registrationGeneration = undefined;
      }
    }
    for (const dev of ownedDevices) {
      const st = this.socketStates.get(dev.ws);
      if (st) {
        st.authenticated = false;
        st.registrationGeneration = undefined;
      }
    }
    this.localDeviceSockets.clear();
    this.localPendingPairSockets.clear();
    this.clearAllUnauthIdleSockets();
    this.activeConnectionsByIp.clear();
    this.authDeviceMessageWindows.clear();

    for (const ws of this.wss.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'SERVER_SHUTDOWN',
          message: 'Cloud relay shutting down.',
        });
        ws.close(1001, 'Server shutdown');
      }
    }
    this.wss.close();

    const wasRegistered = this.instanceRegistered;
    const epoch = this.instanceEpoch;
    this.instanceRegistered = false;
    this.instanceEpoch = 0;

    return (async () => {
      await Promise.all(
        ownedDevices.map(async (handle) => {
          try {
            await this.store.releaseDeviceConnectionAndMarkDisconnectedAtomically({
              deviceId: handle.deviceId,
              ownerId: handle.ownerId,
              instanceId: handle.instanceId,
              connectionId: handle.connectionId,
              fencingToken: handle.fencingToken,
              nowMs,
            });
          } catch {
            // Shutdown cleanup must never throw unhandled errors
          }
        }),
      );

      await Promise.all(
        ownedPending.map(async (handle) => {
          try {
            await this.store.updatePendingPairingSocketState(
              handle.requestId,
              handle.instanceId,
              handle.pendingConnectionId,
              'disconnected',
            );
          } catch {
            // Ignore shutdown storage errors
          }
        }),
      );

      if (wasRegistered) {
        await this.store
          .markInstanceStopped(shutdownInstanceId, epoch, nowMs)
          .catch(() => undefined);
      }
    })();
  }

  /**
   * Simulates an abrupt ungraceful process termination (for testing lease expiration
   * and stale instance recovery without sending graceful Firestore cleanup writes).
   */
  public terminateUngracefullyForTest(): void {
    this.stopped = true;
    this.registrationGeneration += 1;
    this.instanceRegistered = false;
    this.instanceEpoch = 0;
    this.instanceRegistrationPromise = null;
    this.inFlightHeartbeatGeneration = null;
    this.confirmedLeaseExpiresAtMs = null;
    this.consecutiveInstanceHeartbeatErrors = 0;
    this.lastInstanceHeartbeatErrorAtMs = null;
    this.pendingPairingScrubNeeded = false;
    this.activeStaleInstanceSweep = null;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.stopInstanceHeartbeatLoop();
    this.stopEventPoller();

    for (const pending of this.localPendingPairSockets.values()) {
      pending.ephemeralPrivateKey = null;
    }
    this.localDeviceSockets.clear();
    this.localPendingPairSockets.clear();
    this.clearAllUnauthIdleSockets();
    this.activeConnectionsByIp.clear();
    this.authDeviceMessageWindows.clear();
    for (const ws of this.wss.clients) {
      ws.terminate();
    }
    this.wss.close();
  }

  // ==========================================================================
  // WebSocket Lifecycle & Message Handling
  // ==========================================================================

  private clearUnauthIdleState(ws: WebSocket, state?: SocketState): void {
    const resolvedState = state ?? this.socketStates.get(ws);
    if (resolvedState?.unauthIdleTimer) {
      clearTimeout(resolvedState.unauthIdleTimer);
      resolvedState.unauthIdleTimer = undefined;
    }
    this.unauthenticatedSockets.delete(ws);
  }

  private clearAllUnauthIdleSockets(): void {
    for (const ws of this.unauthenticatedSockets) {
      const st = this.socketStates.get(ws);
      if (st?.unauthIdleTimer) {
        clearTimeout(st.unauthIdleTimer);
        st.unauthIdleTimer = undefined;
      }
    }
    this.unauthenticatedSockets.clear();
  }

  private closeIdleUnauthenticatedSocket(ws: WebSocket, state: SocketState): void {
    this.clearUnauthIdleState(ws, state);
    if (this.stopped || state.authenticated || state.pendingRequestId) {
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      this.sendEnvelope(ws, 'DISCONNECT', {
        reason: 'AUTH_TIMEOUT',
        message: 'Unauthenticated companion connection timed out.',
      });
      ws.close(4008, 'Authentication timeout');
    } else if (ws.readyState === WebSocket.CONNECTING) {
      ws.close(4008, 'Authentication timeout');
    }
  }

  private recordSocketAbuse(
    ws: WebSocket,
    state: SocketState,
    code: string,
    message: string,
    options?: {
      envelopeType?: 'ERROR' | 'PAIR_REJECTED';
      reason?: string;
      deviceId?: string;
      retryAfterMs?: number;
      closeCode?: number;
      closeReason?: string;
    },
  ): void {
    state.abuseStrikes += 1;
    if (options?.envelopeType === 'PAIR_REJECTED') {
      this.sendEnvelope(ws, 'PAIR_REJECTED', {
        ...(options.deviceId ? { deviceId: options.deviceId } : {}),
        reason: options.reason ?? code,
        ...(typeof options.retryAfterMs === 'number' ? { retryAfterMs: options.retryAfterMs } : {}),
      });
    } else {
      this.sendError(ws, code, message);
    }

    if (state.abuseStrikes >= this.maxSocketAbuseStrikes && ws.readyState === WebSocket.OPEN) {
      this.sendEnvelope(ws, 'DISCONNECT', {
        reason: 'ABUSE_LIMIT_EXCEEDED',
        message: 'Too many invalid, unauthorized, or replayed messages.',
      });
      ws.close(options?.closeCode ?? 1008, options?.closeReason ?? 'Abuse limit exceeded');
    }
  }

  private consumeAuthDeviceMessageQuota(deviceId: string, nowMs: number): boolean {
    const cutoffMs = nowMs - this.authMessageWindowMs;
    const existing = this.authDeviceMessageWindows.get(deviceId) ?? [];
    const recent = existing.filter((ts) => ts > cutoffMs && ts <= nowMs + MESSAGE_TIMESTAMP_SKEW_MS);
    if (recent.length >= this.authMessageMaxAttempts) {
      this.authDeviceMessageWindows.set(deviceId, recent);
      return false;
    }
    recent.push(nowMs);
    this.authDeviceMessageWindows.set(deviceId, recent);
    return true;
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const ip = resolveClientIpFromIncomingMessage(req, this.trustProxy);
    const ipSet = this.activeConnectionsByIp.get(ip);
    const currentIpCount = ipSet?.size ?? 0;

    if (
      this.stopped ||
      this.wss.clients.size > this.maxConnections ||
      currentIpCount >= this.maxConnectionsPerIp
    ) {
      ws.on('error', () => {
        // Ignore transient close errors on rejected socket
      });
      if (ws.readyState === WebSocket.OPEN) {
        this.sendError(ws, 'TOO_MANY_CONNECTIONS', 'Too many concurrent Companion connections.');
        ws.close(1008, 'Too many connections');
      }
      return;
    }

    const connectedAt = this.nowFn();
    const state: SocketState = {
      ip,
      authenticated: false,
      connectedAt,
      abuseStrikes: 0,
      lastActivityAt: connectedAt,
    };
    this.socketStates.set(ws, state);

    const nextIpSet = ipSet ?? new Set<WebSocket>();
    nextIpSet.add(ws);
    if (!ipSet) {
      this.activeConnectionsByIp.set(ip, nextIpSet);
    }

    this.unauthenticatedSockets.add(ws);
    state.unauthIdleTimer = setTimeout(() => {
      this.closeIdleUnauthenticatedSocket(ws, state);
    }, this.unauthenticatedIdleTimeoutMs);
    state.unauthIdleTimer.unref?.();

    ws.on('message', (data) => {
      void this.handleMessage(ws, state, data);
    });

    ws.on('close', () => {
      void this.handleClose(ws, state);
    });

    ws.on('error', () => {
      // Never log raw socket payloads or credentials; close cleanup handles state
    });
  }

  private async handleClose(ws: WebSocket, state: SocketState): Promise<void> {
    this.clearUnauthIdleState(ws, state);
    const ipSet = this.activeConnectionsByIp.get(state.ip);
    if (ipSet) {
      ipSet.delete(ws);
      if (ipSet.size === 0) {
        this.activeConnectionsByIp.delete(state.ip);
      }
    }

    if (this.stopped) return;

    if (state.pendingRequestId) {
      const requestId = state.pendingRequestId;
      const pendingConnectionId = state.pendingConnectionId;
      const existingPending = this.localPendingPairSockets.get(requestId);
      if (existingPending && existingPending.ws === ws) {
        const holderInstanceId = existingPending.instanceId;
        const holderGeneration = existingPending.registrationGeneration;
        this.clearLocalPendingPairHandle(requestId);
        if (this.instanceRegistered && holderGeneration === this.registrationGeneration) {
          this.pendingPairingScrubNeeded = true;
          this.ensureEventPollerScheduled();
        }
        if (pendingConnectionId) {
          try {
            await this.store.updatePendingPairingSocketState(
              requestId,
              holderInstanceId,
              pendingConnectionId,
              'disconnected',
            );
          } catch {
            // Storage failure on disconnect must not crash relay
          }
        }
      }
    }

    if (
      state.authenticated &&
      state.deviceId &&
      state.ownerId &&
      state.connectionId &&
      state.fencingToken
    ) {
      const existing = this.localDeviceSockets.get(state.deviceId);
      if (existing && existing.ws === ws) {
        const holderInstanceId = existing.instanceId;
        this.localDeviceSockets.delete(state.deviceId);
        const nowMs = this.nowFn();
        try {
          // Atomically release connection slot + update device disconnected status if this exact
          // (instanceId, connectionId, fencingToken) still owns the slot
          await this.store.releaseDeviceConnectionAndMarkDisconnectedAtomically({
            deviceId: state.deviceId,
            ownerId: state.ownerId,
            instanceId: holderInstanceId,
            connectionId: state.connectionId,
            fencingToken: state.fencingToken,
            nowMs,
          });
        } catch {
          // Storage failure on disconnect must not crash relay
        }
      }
    }
  }

  private async handleMessage(
    ws: WebSocket,
    state: SocketState,
    rawData: unknown,
  ): Promise<void> {
    if (this.stopped) return;

    let rawBytes: Buffer;
    if (Buffer.isBuffer(rawData)) {
      rawBytes = rawData;
    } else if (Array.isArray(rawData)) {
      rawBytes = Buffer.concat(rawData as Buffer[]);
    } else if (rawData instanceof ArrayBuffer) {
      rawBytes = Buffer.from(rawData);
    } else {
      rawBytes = Buffer.from(String(rawData), 'utf-8');
    }

    if (rawBytes.byteLength > MAX_COMPANION_MESSAGE_BYTES) {
      this.sendError(ws, 'MESSAGE_TOO_LARGE', 'Message exceeds maximum allowed size.');
      ws.close(1009, 'Message too large');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf-8'));
    } catch {
      this.recordSocketAbuse(ws, state, 'INVALID_JSON', 'Message must be valid UTF-8 JSON.');
      return;
    }

    const nowMs = this.nowFn();
    const validated = this.validateEnvelopeStructure(parsed, nowMs);
    if (!validated.ok) {
      this.recordSocketAbuse(ws, state, validated.code, validated.message);
      return;
    }

    const envelope = validated.envelope;

    try {
      // Pre-replay gating (F-AUD-07): enforce auth, active instance, required payload bounds,
      // and rate limits BEFORE writing to evo_companion_replay_ids so unauthenticated or
      // flooded frames cannot amplify persistent replay writes.
      if (
        envelope.type === 'HEARTBEAT' ||
        envelope.type === 'HEARTBEAT_ACK' ||
        envelope.type === 'DEVICE_STATUS'
      ) {
        if (
          !state.authenticated ||
          !state.deviceId ||
          !state.ownerId ||
          !state.connectionId ||
          !state.fencingToken
        ) {
          this.recordSocketAbuse(
            ws,
            state,
            'UNAUTHORIZED',
            `Authenticate with DEVICE_HELLO before sending ${envelope.type}.`,
          );
          return;
        }
        if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state, nowMs)) {
          return;
        }
        if (!this.consumeAuthDeviceMessageQuota(state.deviceId, nowMs)) {
          this.recordSocketAbuse(
            ws,
            state,
            'RATE_LIMITED',
            'Too many messages from companion device. Try again later.',
            { closeCode: 4008, closeReason: 'Rate limited' },
          );
          return;
        }
      } else if (envelope.type === 'PAIR_REQUEST') {
        if (!this.pairingHashSecret) {
          this.sendError(ws, 'CONFIGURATION_REQUIRED', 'Pairing is not configured on the server.');
          return;
        }
        const rate = await this.pairRateLimiter.consume(state.ip, nowMs);
        if (!rate.allowed) {
          this.recordSocketAbuse(ws, state, 'RATE_LIMITED', 'Too many pairing attempts.', {
            envelopeType: 'PAIR_REJECTED',
            reason: 'RATE_LIMITED',
            retryAfterMs: rate.retryAfterMs,
            closeCode: 4008,
            closeReason: 'Rate limited',
          });
          return;
        }
        const payload = envelope.payload;
        const rawCode = typeof payload.pairingCode === 'string' ? payload.pairingCode : '';
        const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
        const deviceName = typeof payload.deviceName === 'string' ? payload.deviceName.trim() : '';
        if (!rawCode || !DEVICE_ID_REGEX.test(deviceId) || !deviceName || deviceName.length > 128) {
          this.recordSocketAbuse(
            ws,
            state,
            'INVALID_PAIR_REQUEST',
            'pairingCode, valid deviceId, and deviceName are required.',
          );
          return;
        }
      } else if (envelope.type === 'DEVICE_HELLO') {
        const rate = await this.authRateLimiter.consume(state.ip, nowMs);
        if (!rate.allowed) {
          this.sendError(ws, 'RATE_LIMITED', 'Too many authentication attempts. Try again later.');
          ws.close(4008, 'Rate limited');
          return;
        }
        const payload = envelope.payload;
        const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
        const deviceCredential =
          typeof payload.deviceCredential === 'string' ? payload.deviceCredential : '';
        if (!DEVICE_ID_REGEX.test(deviceId) || !deviceCredential) {
          this.sendError(
            ws,
            'INVALID_CREDENTIALS',
            'Valid deviceId and deviceCredential are required.',
          );
          ws.close(4001, 'Unauthorized');
          return;
        }
      }

      // Distributed single-use replay protection backed by shared store (fails closed on outage)
      const replayAccepted = await this.registerDistributedReplayId(state, envelope, nowMs);
      if (!replayAccepted) {
        this.recordSocketAbuse(
          ws,
          state,
          'DUPLICATE_MESSAGE_ID',
          'Duplicate or replayed messageId rejected.',
        );
        return;
      }

      state.lastActivityAt = nowMs;

      switch (envelope.type) {
        case 'PAIR_REQUEST':
          await this.handlePairRequest(ws, state, envelope, nowMs);
          break;
        case 'DEVICE_HELLO':
          await this.handleDeviceHello(ws, state, envelope, nowMs);
          break;
        case 'HEARTBEAT':
          await this.handleHeartbeat(ws, state, envelope);
          break;
        case 'HEARTBEAT_ACK':
          await this.handleHeartbeatAck(ws, state);
          break;
        case 'DEVICE_STATUS':
          await this.handleDeviceStatus(ws, state, envelope);
          break;
      }
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) {
        this.sendError(
          ws,
          'STORAGE_UNAVAILABLE',
          'Persistent companion storage is temporarily unavailable.',
        );
        return;
      }
      this.sendError(ws, 'INTERNAL_ERROR', 'Unable to process companion message.');
    }
  }

  private validateEnvelopeStructure(
    input: unknown,
    nowMs: number,
  ):
    | { ok: true; envelope: CompanionEnvelope<CompanionIncomingType> }
    | { ok: false; code: string; message: string } {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, code: 'INVALID_ENVELOPE', message: 'Envelope must be a JSON object.' };
    }
    const obj = input as Record<string, unknown>;

    if (obj.protocolVersion !== COMPANION_PROTOCOL_VERSION) {
      return {
        ok: false,
        code: 'UNSUPPORTED_PROTOCOL_VERSION',
        message: `Expected protocolVersion ${COMPANION_PROTOCOL_VERSION}.`,
      };
    }

    if (typeof obj.type !== 'string' || !INCOMING_TYPES.has(obj.type)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_MESSAGE_TYPE',
        message: 'Unsupported or unrecognized companion message type.',
      };
    }

    const trimmedMessageId = typeof obj.messageId === 'string' ? obj.messageId.trim() : '';
    if (!MESSAGE_ID_REGEX.test(trimmedMessageId)) {
      return {
        ok: false,
        code: 'INVALID_MESSAGE_ID',
        message:
          'messageId must be 8 to 128 printable ASCII characters with no whitespace.',
      };
    }

    if (typeof obj.sentAt !== 'string') {
      return {
        ok: false,
        code: 'INVALID_TIMESTAMP',
        message: 'sentAt must be a valid ISO-8601 timestamp string.',
      };
    }
    const sentAtMs = Date.parse(obj.sentAt);
    if (!Number.isFinite(sentAtMs) || Math.abs(nowMs - sentAtMs) > MESSAGE_TIMESTAMP_SKEW_MS) {
      return {
        ok: false,
        code: 'INVALID_TIMESTAMP',
        message: 'sentAt timestamp is invalid or outside allowed clock skew.',
      };
    }

    if (!obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'payload must be a JSON object.',
      };
    }

    return {
      ok: true,
      envelope: {
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        type: obj.type as CompanionIncomingType,
        messageId: trimmedMessageId,
        sentAt: obj.sentAt,
        payload: obj.payload as Record<string, unknown>,
      },
    };
  }

  private async registerDistributedReplayId(
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
    nowMs: number,
  ): Promise<boolean> {
    let scopeType: ReplayScopeType = 'unauth';
    let scope = `unauth:${state.ip}`;
    let deviceId: string | undefined;

    if (state.authenticated && state.deviceId) {
      scopeType = 'device';
      scope = `dev:${state.deviceId}`;
      deviceId = state.deviceId;
    } else if (envelope.type === 'DEVICE_HELLO' || envelope.type === 'PAIR_REQUEST') {
      // Bind preauth replay deduplication to verified client IP + message type (never untrusted payload.deviceId)
      scopeType = 'preauth';
      scope = `preauth:${envelope.type}:${state.ip}`;
    }

    const replayKey = hashReplayId(
      COMPANION_PROTOCOL_VERSION,
      scope,
      envelope.messageId,
      this.pairingHashSecret,
    );
    const expiresAtMs = nowMs + REPLAY_ID_TTL_MS;
    const expireAtMs = expiresAtMs + FIRESTORE_TTL_SAFETY_BUFFER_MS;

    return this.store.registerMessageReplayAtomically({
      replayKey,
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      scopeType,
      ...(deviceId ? { deviceId } : {}),
      recordedAt: new Date(nowMs).toISOString(),
      recordedAtMs: nowMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      expireAt: new Date(expireAtMs).toISOString(),
    });
  }

  private async handlePairRequest(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
    nowMs: number,
  ): Promise<void> {
    const payload = envelope.payload;
    const rawCode = typeof payload.pairingCode === 'string' ? payload.pairingCode : '';
    const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
    const deviceName = typeof payload.deviceName === 'string' ? payload.deviceName.trim() : '';
    const clientVersion =
      typeof payload.clientVersion === 'string' ? payload.clientVersion.trim() : '';
    const platform =
      typeof payload.platform === 'string' && payload.platform.trim().length > 0
        ? payload.platform.trim().slice(0, 64)
        : 'windows';

    const codeHash = hashPairingCode(rawCode, this.pairingHashSecret);
    const codeRecord = await this.store.findPairingCodeByHash(codeHash);

    if (!codeRecord) {
      this.sendEnvelope(ws, 'PAIR_REJECTED', {
        deviceId,
        reason: 'INVALID_PAIRING_CODE',
      });
      return;
    }

    if (nowMs >= Date.parse(codeRecord.expiresAt)) {
      this.sendEnvelope(ws, 'PAIR_REJECTED', {
        deviceId,
        reason: 'PAIRING_CODE_EXPIRED',
      });
      return;
    }

    await this.ensureInstanceRegistered();
    if (this.stopped || !this.instanceRegistered || ws.readyState !== WebSocket.OPEN) {
      throw new CompanionStorageUnavailableError('Relay instance registration is not active.');
    }
    const regGen = this.registrationGeneration;
    const regInstanceId = this.activeInstanceId;

    const nowIso = new Date(nowMs).toISOString();
    const consumed = await this.store.consumePairingCodeAtomically(
      codeRecord.id,
      deviceId,
      nowIso,
    );
    if (!consumed) {
      this.sendEnvelope(ws, 'PAIR_REJECTED', {
        deviceId,
        reason: 'PAIRING_CODE_ALREADY_USED',
      });
      return;
    }

    if (
      this.stopped ||
      !this.instanceRegistered ||
      this.registrationGeneration !== regGen ||
      ws.readyState !== WebSocket.OPEN
    ) {
      if (ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'INSTANCE_LEASE_LOST',
          message: 'Relay instance lease lost.',
        });
        ws.close(4008, 'INSTANCE_LEASE_LOST');
      }
      return;
    }

    // Create a durable pending request with ephemeral X25519 delivery public key — NEVER auto-approve!
    const requestId = crypto.randomUUID();
    const pendingConnectionId = `pair_${crypto.randomUUID()}`;
    const ephemeralKeys = generateEphemeralPairingKeyPair();
    let ephemeralPrivateKey: crypto.KeyObject | null = ephemeralKeys.privateKey;
    const socketLeaseExpiresAtMs = nowMs + this.pendingPairingLeaseTtlMs;

    const requestRecord: PairingRequestRecord = {
      id: requestId,
      ownerId: codeRecord.ownerId,
      pairingCodeId: codeRecord.id,
      deviceId,
      deviceName,
      clientVersion: (clientVersion || '1.0.0').slice(0, 64),
      platform,
      requestedCapabilities: sanitizeCapabilities(payload.capabilities),
      status: 'pending_approval',
      requestedAt: nowIso,
      expiresAt: codeRecord.expiresAt,
      holderInstanceId: regInstanceId,
      pendingConnectionId,
      deliveryPublicKey: ephemeralKeys.publicKeySpkiB64,
      socketStatus: 'connected',
      socketLeaseExpiresAt: new Date(socketLeaseExpiresAtMs).toISOString(),
      socketLeaseExpiresAtMs,
    };

    try {
      await this.store.createPairingRequest(requestRecord);
    } catch (err) {
      ephemeralPrivateKey = null;
      throw err;
    }

    if (
      this.stopped ||
      !this.instanceRegistered ||
      this.registrationGeneration !== regGen ||
      ws.readyState !== WebSocket.OPEN
    ) {
      // Instance was fenced or socket closed while creating request: discard key immediately
      ephemeralPrivateKey = null;
      void this.store
        .updatePendingPairingSocketState(
          requestId,
          regInstanceId,
          pendingConnectionId,
          'disconnected',
        )
        .catch(() => undefined);
      if (ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(ws, 'PAIR_REJECTED', {
          requestId,
          deviceId,
          reason: 'INSTANCE_LEASE_LOST',
        });
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'INSTANCE_LEASE_LOST',
          message: 'Relay instance lease lost.',
        });
        ws.close(4008, 'INSTANCE_LEASE_LOST');
      }
      return;
    }

    this.clearUnauthIdleState(ws, state);
    state.instanceId = regInstanceId;
    state.registrationGeneration = regGen;
    state.pendingRequestId = requestId;
    state.pendingConnectionId = pendingConnectionId;
    this.localPendingPairSockets.set(requestId, {
      ws,
      instanceId: regInstanceId,
      registrationGeneration: regGen,
      requestId,
      pendingConnectionId,
      ownerId: codeRecord.ownerId,
      deviceId,
      expiresAtMs: Date.parse(codeRecord.expiresAt),
      socketLeaseExpiresAtMs,
      ephemeralPrivateKey,
    });
    this.ensureEventPollerScheduled();
    // Intentionally stay silent until owner manually clicks Approve or Reject (no auto-approval)
  }

  private async handleDeviceHello(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
    nowMs: number,
  ): Promise<void> {
    const payload = envelope.payload;
    const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
    const deviceCredential =
      typeof payload.deviceCredential === 'string' ? payload.deviceCredential : '';

    if (!DEVICE_ID_REGEX.test(deviceId) || !deviceCredential) {
      this.sendError(ws, 'INVALID_CREDENTIALS', 'Valid deviceId and deviceCredential are required.');
      ws.close(4001, 'Unauthorized');
      return;
    }

    const device = await this.store.getDevice(deviceId);
    if (!device) {
      this.sendError(ws, 'INVALID_CREDENTIALS', 'Device is not authorized.');
      ws.close(4001, 'Unauthorized');
      return;
    }

    if (device.pairingStatus === 'revoked') {
      this.sendError(ws, 'DEVICE_REVOKED', 'This Companion device has been revoked.');
      this.sendEnvelope(ws, 'DISCONNECT', {
        reason: 'DEVICE_REVOKED',
        message: 'Device access has been revoked.',
      });
      ws.close(4003, 'Device revoked');
      return;
    }

    if (!verifyCredential(deviceCredential, device.credentialVerifier)) {
      this.sendError(ws, 'INVALID_CREDENTIALS', 'Device authentication failed.');
      ws.close(4001, 'Unauthorized');
      return;
    }

    // Capture causal registration precondition right after credential verification
    // and prior to ensureInstanceRegistered() so delayed older handshakes cannot supersede
    // newer handshakes.
    const existingConn = await this.store.getDeviceConnection(deviceId);
    const registrationPrecondition: DeviceConnectionRegistrationPrecondition = existingConn
      ? {
          mode: 'takeover',
          expectedConnectionId: existingConn.connectionId,
          expectedFencingToken: existingConn.fencingToken,
        }
      : { mode: 'create' };

    await this.ensureInstanceRegistered();
    if (this.stopped || !this.instanceRegistered || ws.readyState !== WebSocket.OPEN) {
      throw new CompanionStorageUnavailableError('Relay instance registration is not active.');
    }
    const regGen = this.registrationGeneration;
    const regInstanceId = this.activeInstanceId;

    const connectionId = `conn_${crypto.randomUUID()}`;
    const regResult = await this.store.registerDeviceConnectionAtomically({
      deviceId,
      ownerId: device.ownerId,
      instanceId: regInstanceId,
      connectionId,
      nowMs,
      leaseTtlMs: this.connectionLeaseTtlMs,
      precondition: registrationPrecondition,
    });

    if (!regResult.ok) {
      if (regResult.reason === 'DEVICE_REVOKED') {
        this.sendError(ws, 'DEVICE_REVOKED', 'This Companion device has been revoked.');
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'DEVICE_REVOKED',
          message: 'Device access has been revoked.',
        });
        ws.close(4003, 'Device revoked');
        return;
      }
      if (regResult.reason === 'STALE_CONNECTION') {
        this.sendError(
          ws,
          'STALE_CONNECTION',
          'A newer authorized Companion connection already exists.',
        );
        ws.close(4000, 'Stale connection');
        return;
      }
      this.sendError(ws, 'INVALID_CREDENTIALS', 'Device authentication failed.');
      ws.close(4001, 'Unauthorized');
      return;
    }

    if (
      this.stopped ||
      !this.instanceRegistered ||
      this.registrationGeneration !== regGen ||
      ws.readyState !== WebSocket.OPEN
    ) {
      await this.store
        .releaseDeviceConnectionAndMarkDisconnectedAtomically({
          deviceId,
          ownerId: device.ownerId,
          instanceId: regInstanceId,
          connectionId,
          fencingToken: regResult.connection.fencingToken,
          nowMs: this.nowFn(),
        })
        .catch(() => undefined);
      if (ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'INSTANCE_LEASE_LOST',
          message: 'Relay instance lease lost.',
        });
        ws.close(4008, 'INSTANCE_LEASE_LOST');
      }
      return;
    }

    const nowIso = new Date(nowMs).toISOString();
    const updatedName =
      typeof payload.deviceName === 'string' && payload.deviceName.trim().length > 0
        ? payload.deviceName.trim().slice(0, 128)
        : device.deviceName;
    const updatedVersion =
      typeof payload.clientVersion === 'string' && payload.clientVersion.trim().length > 0
        ? payload.clientVersion.trim().slice(0, 64)
        : device.clientVersion;
    const updatedPlatform =
      typeof payload.platform === 'string' && payload.platform.trim().length > 0
        ? payload.platform.trim().slice(0, 64)
        : device.platform;

    // Atomically update device metadata/timestamps without ever reviving a concurrently revoked device
    const connectUpdate = await this.store.markDeviceConnectedAtomically({
      deviceId,
      ownerId: device.ownerId,
      deviceName: updatedName,
      clientVersion: updatedVersion,
      platform: updatedPlatform,
      nowIso,
    });

    if (!connectUpdate.ok) {
      await this.store
        .releaseDeviceConnectionAtomically(
          deviceId,
          device.ownerId,
          regInstanceId,
          connectionId,
          regResult.connection.fencingToken,
          nowMs,
        )
        .catch(() => undefined);

      if (connectUpdate.reason === 'REVOKED') {
        this.sendError(ws, 'DEVICE_REVOKED', 'This Companion device has been revoked.');
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'DEVICE_REVOKED',
          message: 'Device access has been revoked.',
        });
        ws.close(4003, 'Device revoked');
        return;
      }
      this.sendError(ws, 'INVALID_CREDENTIALS', 'Device is not authorized.');
      ws.close(4001, 'Unauthorized');
      return;
    }

    if (
      this.stopped ||
      !this.instanceRegistered ||
      this.registrationGeneration !== regGen ||
      ws.readyState !== WebSocket.OPEN
    ) {
      await this.store
        .releaseDeviceConnectionAndMarkDisconnectedAtomically({
          deviceId,
          ownerId: device.ownerId,
          instanceId: regInstanceId,
          connectionId,
          fencingToken: regResult.connection.fencingToken,
          nowMs: this.nowFn(),
        })
        .catch(() => undefined);
      if (ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'INSTANCE_LEASE_LOST',
          message: 'Relay instance lease lost.',
        });
        ws.close(4008, 'INSTANCE_LEASE_LOST');
      }
      return;
    }

    // Replace any stale local socket for the same device cleanly
    const existingLocal = this.localDeviceSockets.get(deviceId);
    if (
      existingLocal &&
      existingLocal.ws !== ws &&
      existingLocal.ws.readyState === WebSocket.OPEN
    ) {
      const oldState = this.socketStates.get(existingLocal.ws);
      if (oldState) {
        oldState.authenticated = false;
      }
      this.sendEnvelope(existingLocal.ws, 'DISCONNECT', {
        reason: 'REPLACED_BY_NEW_CONNECTION',
        message: 'A newer Companion session connected for this device.',
      });
      existingLocal.ws.close(4000, 'Replaced');
    }

    const wasEmpty = this.localDeviceSockets.size === 0;
    this.clearUnauthIdleState(ws, state);
    state.authenticated = true;
    state.instanceId = regInstanceId;
    state.registrationGeneration = regGen;
    state.deviceId = deviceId;
    state.ownerId = device.ownerId;
    state.connectionId = connectionId;
    state.fencingToken = regResult.connection.fencingToken;
    state.leaseExpiresAtMs = regResult.connection.leaseExpiresAtMs;
    state.lastActivityAt = nowMs;

    this.localDeviceSockets.set(deviceId, {
      ws,
      instanceId: regInstanceId,
      registrationGeneration: regGen,
      deviceId,
      ownerId: device.ownerId,
      connectionId,
      fencingToken: regResult.connection.fencingToken,
    });

    if (wasEmpty) {
      // Bound idle-to-active catch-up to a fresh overlap window anchored at current time
      // (capped by retention policy) so long-idle instances do not replay hours of stale
      // revocation history. Safe because localDeviceSockets was empty (no already-connected
      // devices can have events skipped) and this newly connected device was already verified
      // against authoritative device authorization state above.
      this.revocationScanGeneration += 1;
      this.activeRevocationScan = null;
      this.revocationWatermarkMs = Math.max(0, nowMs);
    }
    this.ensureEventPollerScheduled();

    this.sendEnvelope(ws, 'DEVICE_AUTHENTICATED', {
      deviceId,
      deviceName: connectUpdate.device.deviceName,
      capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      serverTime: nowIso,
    });
  }

  private disconnectRevokedSocket(ws: WebSocket, state: SocketState): void {
    if (state.deviceId) {
      const handle = this.localDeviceSockets.get(state.deviceId);
      if (handle && handle.ws === ws) {
        this.localDeviceSockets.delete(state.deviceId);
      }
    }
    state.authenticated = false;
    if (ws.readyState === WebSocket.OPEN) {
      this.sendEnvelope(ws, 'DISCONNECT', {
        reason: 'DEVICE_REVOKED',
        message: 'Device authorization is no longer valid.',
      });
      ws.close(4003, 'Device revoked');
    }
  }

  private disconnectSupersededSocket(ws: WebSocket, state: SocketState): void {
    if (state.deviceId) {
      const handle = this.localDeviceSockets.get(state.deviceId);
      if (handle && handle.ws === ws) {
        this.localDeviceSockets.delete(state.deviceId);
      }
    }
    state.authenticated = false;
    if (ws.readyState === WebSocket.OPEN) {
      this.sendEnvelope(ws, 'DISCONNECT', {
        reason: 'REPLACED_BY_NEW_CONNECTION',
        message: 'A newer Companion session connected for this device.',
      });
      ws.close(4000, 'Replaced');
    }
  }

  private disconnectExpiredLeaseSocket(ws: WebSocket, state: SocketState): void {
    if (state.deviceId) {
      const handle = this.localDeviceSockets.get(state.deviceId);
      if (handle && handle.ws === ws) {
        this.localDeviceSockets.delete(state.deviceId);
      }
    }
    state.authenticated = false;
    if (ws.readyState === WebSocket.OPEN) {
      this.sendEnvelope(ws, 'DISCONNECT', {
        reason: 'LEASE_EXPIRED',
        message: 'Companion connection lease expired.',
      });
      ws.close(4008, 'Lease expired');
    }
  }

  private fenceLocalInstance(
    reason: string,
    message: string,
    code: number,
    notifyStoreOfPendingDisconnect: boolean,
  ): void {
    const fencedInstanceId = this.activeInstanceId;
    this.registrationGeneration += 1;
    this.instanceRegistered = false;
    this.instanceEpoch = 0;
    this.confirmedLeaseExpiresAtMs = null;
    this.requiresFreshInstanceId = true;
    this.instanceRegistrationPromise = null;
    this.inFlightHeartbeatGeneration = null;
    this.consecutiveInstanceHeartbeatErrors = 0;
    this.lastInstanceHeartbeatErrorAtMs = null;
    this.pendingPairingScrubNeeded = false;
    this.activeStaleInstanceSweep = null;

    this.stopInstanceHeartbeatLoop();
    this.stopEventPoller();

    const detachedPending = this.disconnectAllLocalSockets(reason, message, code);

    if (notifyStoreOfPendingDisconnect && detachedPending.length > 0) {
      for (const item of detachedPending) {
        void this.store
          .updatePendingPairingSocketState(
            item.requestId,
            item.instanceId || fencedInstanceId,
            item.pendingConnectionId,
            'disconnected',
          )
          .catch(() => undefined);
      }
    }
  }

  private disconnectAllLocalSockets(
    reason: string,
    message: string,
    code: number,
  ): Array<{ requestId: string; instanceId: string; pendingConnectionId: string }> {
    for (const unauthWs of Array.from(this.unauthenticatedSockets)) {
      const st = this.socketStates.get(unauthWs);
      this.clearUnauthIdleState(unauthWs, st);
      if (unauthWs.readyState === WebSocket.OPEN) {
        this.sendEnvelope(unauthWs, 'DISCONNECT', { reason, message });
        unauthWs.close(code, reason);
      } else if (unauthWs.readyState === WebSocket.CONNECTING) {
        unauthWs.close(code, reason);
      }
    }

    for (const [deviceId, handle] of Array.from(this.localDeviceSockets.entries())) {
      const st = this.socketStates.get(handle.ws);
      this.clearUnauthIdleState(handle.ws, st);
      if (st) {
        st.authenticated = false;
        st.registrationGeneration = undefined;
        st.instanceId = undefined;
        st.deviceId = undefined;
        st.ownerId = undefined;
        st.connectionId = undefined;
        st.fencingToken = undefined;
        st.leaseExpiresAtMs = undefined;
      }
      this.localDeviceSockets.delete(deviceId);
      if (handle.ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(handle.ws, 'DISCONNECT', { reason, message });
        handle.ws.close(code, reason);
      } else if (handle.ws.readyState === WebSocket.CONNECTING) {
        handle.ws.close(code, reason);
      }
    }

    const detachedPending: Array<{
      requestId: string;
      instanceId: string;
      pendingConnectionId: string;
    }> = [];
    for (const [requestId, handle] of Array.from(this.localPendingPairSockets.entries())) {
      // Clear ephemeral X25519 private-key reference before removing and closing socket
      handle.ephemeralPrivateKey = null;
      this.localPendingPairSockets.delete(requestId);
      const st = this.socketStates.get(handle.ws);
      this.clearUnauthIdleState(handle.ws, st);
      if (st) {
        st.pendingRequestId = undefined;
        st.pendingConnectionId = undefined;
        st.registrationGeneration = undefined;
        st.instanceId = undefined;
      }
      detachedPending.push({
        requestId,
        instanceId: handle.instanceId,
        pendingConnectionId: handle.pendingConnectionId,
      });
      if (handle.ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(handle.ws, 'PAIR_REJECTED', {
          requestId,
          deviceId: handle.deviceId,
          reason,
        });
        this.sendEnvelope(handle.ws, 'DISCONNECT', { reason, message });
        handle.ws.close(code, reason);
      } else if (handle.ws.readyState === WebSocket.CONNECTING) {
        handle.ws.close(code, reason);
      }
    }

    return detachedPending;
  }

  private assertActiveInstanceForAuthenticatedSocket(
    ws: WebSocket,
    state: SocketState,
    nowMs: number = this.nowFn(),
  ): boolean {
    if (
      this.instanceRegistered &&
      this.consecutiveInstanceHeartbeatErrors > 0 &&
      this.confirmedLeaseExpiresAtMs !== null &&
      nowMs >= this.confirmedLeaseExpiresAtMs
    ) {
      this.fenceLocalInstance(
        'INSTANCE_LEASE_EXPIRED',
        'Relay instance lease expired during storage outage.',
        4008,
        false,
      );
      return false;
    }
    if (
      this.stopped ||
      !this.instanceRegistered ||
      this.instanceEpoch < 1 ||
      state.registrationGeneration !== this.registrationGeneration
    ) {
      if (state.deviceId) {
        const handle = this.localDeviceSockets.get(state.deviceId);
        if (handle && handle.ws === ws) {
          this.localDeviceSockets.delete(state.deviceId);
        }
      }
      state.authenticated = false;
      if (ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'INSTANCE_LEASE_LOST',
          message: 'Relay instance lease lost.',
        });
        ws.close(4008, 'INSTANCE_LEASE_LOST');
      }
      return false;
    }
    return true;
  }

  private async handleHeartbeat(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
  ): Promise<void> {
    if (
      !state.authenticated ||
      !state.deviceId ||
      !state.ownerId ||
      !state.connectionId ||
      !state.fencingToken
    ) {
      this.sendError(ws, 'UNAUTHORIZED', 'Authenticate with DEVICE_HELLO before sending HEARTBEAT.');
      return;
    }
    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state)) {
      return;
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    // Preserves HIGH-3 field-only PATCH & authoritative device authorization check
    const updated = await this.store.updateDeviceHeartbeat(
      state.deviceId,
      state.ownerId,
      nowIso,
    );
    if (!updated) {
      this.disconnectRevokedSocket(ws, state);
      return;
    }
    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state)) {
      return;
    }

    // Renew fenced connection lease and verify ownership
    const leaseOk = await this.renewAndValidateLocalLease(ws, state, nowMs);
    if (!leaseOk) {
      return;
    }

    this.sendEnvelope(ws, 'HEARTBEAT_ACK', {
      echoMessageId: envelope.messageId,
      serverTime: nowIso,
    });
  }

  private async handleHeartbeatAck(ws: WebSocket, state: SocketState): Promise<void> {
    if (
      !state.authenticated ||
      !state.deviceId ||
      !state.ownerId ||
      !state.connectionId ||
      !state.fencingToken
    ) {
      this.sendError(
        ws,
        'UNAUTHORIZED',
        'Authenticate with DEVICE_HELLO before sending HEARTBEAT_ACK.',
      );
      return;
    }
    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state)) {
      return;
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const updated = await this.store.updateDeviceHeartbeat(
      state.deviceId,
      state.ownerId,
      nowIso,
    );
    if (!updated) {
      this.disconnectRevokedSocket(ws, state);
      return;
    }
    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state)) {
      return;
    }

    await this.renewAndValidateLocalLease(ws, state, nowMs);
  }

  private async handleDeviceStatus(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
  ): Promise<void> {
    if (
      !state.authenticated ||
      !state.deviceId ||
      !state.ownerId ||
      !state.connectionId ||
      !state.fencingToken
    ) {
      this.sendError(
        ws,
        'UNAUTHORIZED',
        'Authenticate with DEVICE_HELLO before sending DEVICE_STATUS.',
      );
      return;
    }
    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state)) {
      return;
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const heartbeatOk = await this.store.updateDeviceHeartbeat(
      state.deviceId,
      state.ownerId,
      nowIso,
    );
    if (!heartbeatOk) {
      this.disconnectRevokedSocket(ws, state);
      return;
    }
    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state)) {
      return;
    }

    const leaseOk = await this.renewAndValidateLocalLease(ws, state, nowMs);
    if (!leaseOk) {
      return;
    }

    const payload = envelope.payload;
    const deviceName =
      typeof payload.deviceName === 'string' && payload.deviceName.trim().length > 0
        ? payload.deviceName.trim().slice(0, 128)
        : undefined;
    const clientVersion =
      typeof payload.clientVersion === 'string' && payload.clientVersion.trim().length > 0
        ? payload.clientVersion.trim().slice(0, 64)
        : undefined;
    const platform =
      typeof payload.platform === 'string' && payload.platform.trim().length > 0
        ? payload.platform.trim().slice(0, 64)
        : undefined;

    if (deviceName || clientVersion || platform) {
      const metadataOk = await this.store.updateDeviceMetadata(
        state.deviceId,
        state.ownerId,
        { deviceName, clientVersion, platform },
      );
      if (!metadataOk) {
        this.disconnectRevokedSocket(ws, state);
      }
    }
  }

  private async renewAndValidateLocalLease(
    ws: WebSocket,
    state: SocketState,
    nowMs: number,
  ): Promise<boolean> {
    if (!state.deviceId || !state.ownerId || !state.connectionId || !state.fencingToken) {
      return false;
    }
    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state, nowMs)) {
      return false;
    }

    const targetInstanceId = state.instanceId ?? this.activeInstanceId;
    const expectedMinEpoch = this.instanceEpoch;

    let renewed: Awaited<ReturnType<CompanionStore['renewDeviceConnectionLeaseAtomically']>>;
    try {
      renewed = await this.store.renewDeviceConnectionLeaseAtomically({
        deviceId: state.deviceId,
        ownerId: state.ownerId,
        instanceId: targetInstanceId,
        connectionId: state.connectionId,
        fencingToken: state.fencingToken,
        nowMs,
        leaseTtlMs: this.connectionLeaseTtlMs,
        minInstanceEpoch: expectedMinEpoch,
      });
    } catch (err) {
      if (err instanceof CompanionStorageUnavailableError) {
        // Distinguish storage outage from authoritative instance loss: fail closed only if
        // confirmed local instance or device lease has already reached expiration.
        const effectiveNowMs = Math.max(nowMs, this.nowFn());
        if (
          this.instanceRegistered &&
          this.confirmedLeaseExpiresAtMs !== null &&
          effectiveNowMs >= this.confirmedLeaseExpiresAtMs
        ) {
          this.fenceLocalInstance(
            'INSTANCE_LEASE_EXPIRED',
            'Relay instance lease expired during storage outage.',
            4008,
            false,
          );
          return false;
        }
        if (typeof state.leaseExpiresAtMs === 'number' && effectiveNowMs >= state.leaseExpiresAtMs) {
          this.disconnectExpiredLeaseSocket(ws, state);
          return false;
        }
      }
      throw err;
    }

    if (!this.assertActiveInstanceForAuthenticatedSocket(ws, state, Math.max(nowMs, this.nowFn()))) {
      return false;
    }

    if (!renewed.ok) {
      if (
        renewed.reason === 'INSTANCE_NOT_FOUND' ||
        renewed.reason === 'INSTANCE_NOT_ACTIVE'
      ) {
        if (
          this.instanceRegistered &&
          state.registrationGeneration === this.registrationGeneration &&
          targetInstanceId === this.activeInstanceId
        ) {
          this.fenceLocalInstance('INSTANCE_LEASE_LOST', 'Relay instance lease lost.', 4008, true);
        } else {
          this.disconnectExpiredLeaseSocket(ws, state);
        }
        return false;
      }
      if (renewed.reason === 'INSTANCE_LEASE_EXPIRED') {
        if (
          this.instanceRegistered &&
          state.registrationGeneration === this.registrationGeneration &&
          targetInstanceId === this.activeInstanceId
        ) {
          this.fenceLocalInstance(
            'INSTANCE_LEASE_EXPIRED',
            'Relay instance lease expired.',
            4008,
            true,
          );
        } else {
          this.disconnectExpiredLeaseSocket(ws, state);
        }
        return false;
      }
      if (
        renewed.reason === 'DEVICE_REVOKED' ||
        renewed.reason === 'CONNECTION_REVOKED' ||
        renewed.reason === 'DEVICE_NOT_FOUND' ||
        renewed.reason === 'OWNER_MISMATCH'
      ) {
        this.disconnectRevokedSocket(ws, state);
      } else if (renewed.reason === 'CONNECTION_SUPERSEDED') {
        this.disconnectSupersededSocket(ws, state);
      } else {
        this.disconnectExpiredLeaseSocket(ws, state);
      }
      return false;
    }

    state.leaseExpiresAtMs = renewed.connection.leaseExpiresAtMs;
    return true;
  }

  // ==========================================================================
  // Cross-Instance Event Polling, Reconciliation & Heartbeat Loops
  // ==========================================================================

  private stopEventPoller(): void {
    if (this.eventPollTimer) {
      clearTimeout(this.eventPollTimer);
      this.eventPollTimer = null;
    }
  }

  private ensureEventPollerScheduled(): void {
    if (this.stopped || !this.instanceRegistered || this.eventPollTimer) {
      return;
    }
    if (
      this.localDeviceSockets.size === 0 &&
      this.localPendingPairSockets.size === 0 &&
      !this.pendingPairingScrubNeeded
    ) {
      return;
    }
    this.scheduleNextEventPoll(this.eventPollIntervalMs);
  }

  private scheduleNextEventPoll(delayMs: number): void {
    if (this.stopped || !this.instanceRegistered) return;
    this.stopEventPoller();
    if (
      this.localDeviceSockets.size === 0 &&
      this.localPendingPairSockets.size === 0 &&
      !this.pendingPairingScrubNeeded
    ) {
      return;
    }

    const scheduledGen = this.registrationGeneration;
    this.eventPollTimer = setTimeout(() => {
      this.eventPollTimer = null;
      if (this.stopped || !this.instanceRegistered || this.registrationGeneration !== scheduledGen) {
        return;
      }
      void this.pollDistributedEventsOnce().finally(() => {
        if (
          this.stopped ||
          !this.instanceRegistered ||
          this.registrationGeneration !== scheduledGen
        ) {
          return;
        }
        if (
          this.localDeviceSockets.size === 0 &&
          this.localPendingPairSockets.size === 0 &&
          !this.pendingPairingScrubNeeded
        ) {
          return;
        }
        const nextDelay =
          this.consecutivePollErrors === 0
            ? this.eventPollIntervalMs
            : Math.min(
                this.eventPollMaxBackoffMs,
                this.eventPollIntervalMs * Math.pow(2, Math.min(6, this.consecutivePollErrors)),
              );
        this.scheduleNextEventPoll(nextDelay);
      });
    }, delayMs);
    this.eventPollTimer.unref?.();
  }

  private recordProcessedRevocationEventId(eventId: string): void {
    this.processedRevocationEventIds.add(eventId);
    if (this.processedRevocationEventIds.size > MAX_PROCESSED_EVENT_IDS) {
      const oldest = this.processedRevocationEventIds.values().next().value;
      if (oldest) {
        this.processedRevocationEventIds.delete(oldest);
      }
    }
  }

  private processSingleRevocationEvent(ev: RevocationEventRecord): void {
    if (
      !ev ||
      typeof ev.eventId !== 'string' ||
      !DEVICE_ID_REGEX.test(ev.eventId) ||
      typeof ev.createdAtMs !== 'number' ||
      !Number.isSafeInteger(ev.createdAtMs) ||
      ev.createdAtMs < 0
    ) {
      throw new CompanionStorageUnavailableError('Malformed revocation event document.');
    }

    if (this.processedRevocationEventIds.has(ev.eventId)) {
      return;
    }

    const handle = this.localDeviceSockets.get(ev.deviceId);
    if (handle && handle.ownerId === ev.ownerId) {
      const st = this.socketStates.get(handle.ws);
      if (st) {
        this.disconnectRevokedSocket(handle.ws, st);
      } else {
        this.localDeviceSockets.delete(ev.deviceId);
        if (handle.ws.readyState === WebSocket.OPEN) {
          this.sendEnvelope(handle.ws, 'DISCONNECT', {
            reason: 'DEVICE_REVOKED',
            message: 'This Companion device has been revoked by the owner.',
          });
          handle.ws.close(4003, 'Device revoked');
        }
      }
    }

    this.recordProcessedRevocationEventId(ev.eventId);
  }

  private async pollRevocationEvents(): Promise<void> {
    const scanGen = this.revocationScanGeneration;
    const effectiveOverlapMs = Math.min(REVOCATION_CURSOR_OVERLAP_MS, REVOCATION_EVENT_TTL_MS);

    let scan = this.activeRevocationScan;
    if (!scan) {
      const scanStartedAtMs = Math.max(0, this.nowFn());
      const sinceCreatedAtMs = Math.max(0, this.revocationWatermarkMs - effectiveOverlapMs);
      scan = {
        sinceCreatedAtMs,
        scanStartedAtMs,
        afterCursor: null,
      };
      this.activeRevocationScan = scan;
    }

    let pagesFetched = 0;
    while (pagesFetched < this.eventPollMaxPagesPerCycle) {
      if (this.stopped || scanGen !== this.revocationScanGeneration) {
        return;
      }

      const cursorSnapshot: RevocationEventCursor | null = scan.afterCursor
        ? { ...scan.afterCursor }
        : null;
      const events = await this.store.listRevocationEventsSince(
        scan.sinceCreatedAtMs,
        this.eventPollQueryLimit,
        cursorSnapshot,
      );
      pagesFetched += 1;

      if (this.stopped || scanGen !== this.revocationScanGeneration) {
        return;
      }

      for (const ev of events) {
        this.processSingleRevocationEvent(ev);
        // Advance page cursor ONLY after this event has been successfully processed.
        // Never advance past an event that failed processing.
        scan.afterCursor = {
          createdAtMs: ev.createdAtMs,
          eventId: ev.eventId,
        };
      }

      if (events.length < this.eventPollQueryLimit) {
        // Reached the end of the current scan window cleanly.
        // Advance timestamp watermark (bounded by scanStartedAtMs so future-skewed
        // events cannot skip normal-clock events) and clear page cursor so the next
        // poll begins a fresh overlap-window scan for late-arriving events.
        this.revocationWatermarkMs = Math.max(this.revocationWatermarkMs, scan.scanStartedAtMs);
        this.activeRevocationScan = null;
        return;
      }
    }

    // Reached eventPollMaxPagesPerCycle with backlog remaining: retain activeRevocationScan
    // (including exact next-page afterCursor) so the next polling cycle resumes without
    // restarting at page 1.
  }

  private async pollPairingEvents(): Promise<void> {
    if (this.stopped || !this.instanceRegistered) {
      return;
    }
    const pollGen = this.registrationGeneration;
    const pollInstanceId = this.activeInstanceId;

    const events = await this.store.listPairingEventsForInstance(
      pollInstanceId,
      this.eventPollQueryLimit,
    );
    if (
      events.length === 0 ||
      this.stopped ||
      !this.instanceRegistered ||
      this.registrationGeneration !== pollGen
    ) {
      return;
    }

    const nowMs = this.nowFn();
    for (const ev of events) {
      if (this.stopped || !this.instanceRegistered || this.registrationGeneration !== pollGen) {
        return;
      }

      const handle = this.localPendingPairSockets.get(ev.requestId);
      const handleValid = Boolean(
        handle &&
          handle.registrationGeneration === pollGen &&
          handle.instanceId === pollInstanceId &&
          handle.ws.readyState === WebSocket.OPEN &&
          handle.pendingConnectionId === ev.targetConnectionId &&
          handle.ownerId === ev.ownerId &&
          handle.deviceId === ev.deviceId,
      );

      if (!handleValid || !handle) {
        // Original pending socket is gone or mismatched: NEVER deliver to any other socket; scrub event
        await this.store
          .consumeAndDeletePairingEvent(ev.eventId, pollInstanceId, ev.targetConnectionId)
          .catch(() => undefined);
        continue;
      }

      if (ev.eventType === 'approved') {
        if (nowMs >= ev.expiresAtMs || nowMs >= handle.expiresAtMs || !handle.ephemeralPrivateKey) {
          this.clearLocalPendingPairHandle(ev.requestId);
          await this.store
            .consumeAndDeletePairingEvent(ev.eventId, pollInstanceId, ev.targetConnectionId)
            .catch(() => undefined);
          if (handle.ws.readyState === WebSocket.OPEN) {
            this.sendEnvelope(handle.ws, 'PAIR_REJECTED', {
              requestId: ev.requestId,
              deviceId: ev.deviceId,
              reason: 'PAIRING_EXPIRED',
            });
            handle.ws.close(4002, 'Pairing expired');
          }
          continue;
        }

        // Verify authoritative device authorization before unsealing & delivering credential
        const device = await this.store.getDevice(ev.deviceId);
        if (this.stopped || !this.instanceRegistered || this.registrationGeneration !== pollGen) {
          return;
        }
        const handleAfterDeviceCheck = this.localPendingPairSockets.get(ev.requestId);
        if (
          !handleAfterDeviceCheck ||
          handleAfterDeviceCheck !== handle ||
          handleAfterDeviceCheck.ws.readyState !== WebSocket.OPEN ||
          !handleAfterDeviceCheck.ephemeralPrivateKey
        ) {
          await this.store
            .consumeAndDeletePairingEvent(ev.eventId, pollInstanceId, ev.targetConnectionId)
            .catch(() => undefined);
          continue;
        }

        if (!device || device.ownerId !== ev.ownerId || device.pairingStatus !== 'authorized') {
          this.clearLocalPendingPairHandle(ev.requestId);
          await this.store
            .consumeAndDeletePairingEvent(ev.eventId, pollInstanceId, ev.targetConnectionId)
            .catch(() => undefined);
          if (handle.ws.readyState === WebSocket.OPEN) {
            this.sendEnvelope(handle.ws, 'PAIR_REJECTED', {
              requestId: ev.requestId,
              deviceId: ev.deviceId,
              reason: 'DEVICE_REVOKED',
            });
            handle.ws.close(4003, 'Device revoked');
          }
          continue;
        }

        // Atomically consume & delete event before delivering credential (single-delivery guarantee)
        const consumed = await this.store.consumeAndDeletePairingEvent(
          ev.eventId,
          pollInstanceId,
          ev.targetConnectionId,
        );
        if (!consumed) {
          continue;
        }

        // Race #4 & Race #5: Re-validate instance lease generation, handle identity,
        // socket open state, and ephemeral private key AFTER consuming event.
        if (this.stopped || !this.instanceRegistered || this.registrationGeneration !== pollGen) {
          return;
        }
        const currentHandle = this.localPendingPairSockets.get(ev.requestId);
        if (
          !currentHandle ||
          currentHandle !== handle ||
          currentHandle.registrationGeneration !== pollGen ||
          currentHandle.ws.readyState !== WebSocket.OPEN ||
          !currentHandle.ephemeralPrivateKey
        ) {
          if (currentHandle === handle) {
            this.clearLocalPendingPairHandle(ev.requestId);
          }
          continue;
        }

        const privateKey = currentHandle.ephemeralPrivateKey;
        this.clearLocalPendingPairHandle(ev.requestId);

        const rawCredential =
          ev.sealedCredential && privateKey
            ? unsealDeviceCredential(
                ev.sealedCredential,
                privateKey,
                {
                  requestId: ev.requestId,
                  deviceId: ev.deviceId,
                  ownerId: ev.ownerId,
                  targetInstanceId: pollInstanceId,
                  targetConnectionId: currentHandle.pendingConnectionId,
                },
                this.pairingHashSecret,
              )
            : null;

        if (!rawCredential) {
          if (currentHandle.ws.readyState === WebSocket.OPEN) {
            this.sendEnvelope(currentHandle.ws, 'PAIR_REJECTED', {
              requestId: ev.requestId,
              deviceId: ev.deviceId,
              reason: 'CREDENTIAL_DELIVERY_FAILED',
            });
            currentHandle.ws.close(4002, 'Credential verification failed');
          }
          continue;
        }

        if (currentHandle.ws.readyState === WebSocket.OPEN) {
          this.sendEnvelope(currentHandle.ws, 'PAIR_APPROVED', {
            requestId: ev.requestId,
            deviceId: ev.deviceId,
            deviceName: ev.deviceName ?? device.deviceName,
            deviceCredential: rawCredential,
            capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
            approvedAt: ev.decidedAt,
          });
        }

        const st = this.socketStates.get(currentHandle.ws);
        if (st) {
          st.pendingRequestId = undefined;
          st.pendingConnectionId = undefined;
        }
      } else {
        // Rejected or expired event
        await this.store
          .consumeAndDeletePairingEvent(ev.eventId, pollInstanceId, ev.targetConnectionId)
          .catch(() => undefined);
        if (this.stopped || !this.instanceRegistered || this.registrationGeneration !== pollGen) {
          return;
        }
        this.clearLocalPendingPairHandle(ev.requestId);
        if (handle.ws.readyState === WebSocket.OPEN) {
          this.sendEnvelope(handle.ws, 'PAIR_REJECTED', {
            requestId: ev.requestId,
            deviceId: ev.deviceId,
            reason:
              ev.reason ?? (ev.eventType === 'expired' ? 'PAIRING_EXPIRED' : 'REJECTED_BY_OWNER'),
          });
          handle.ws.close(
            ev.eventType === 'expired' ? 4002 : 4003,
            ev.eventType === 'expired' ? 'Pairing expired' : 'Pairing rejected',
          );
        }
      }
    }
  }

  private async notifyPendingPairingRejection(
    reqRecord: PairingRequestRecord,
    eventType: 'rejected' | 'expired',
    reason: string,
    nowMs: number,
    nowIso: string,
  ): Promise<void> {
    if (reqRecord.holderInstanceId === this.instanceId) {
      const localHandle = this.localPendingPairSockets.get(reqRecord.id);
      if (localHandle) {
        this.clearLocalPendingPairHandle(reqRecord.id);
        if (localHandle.ws.readyState === WebSocket.OPEN) {
          this.sendEnvelope(localHandle.ws, 'PAIR_REJECTED', {
            requestId: reqRecord.id,
            deviceId: reqRecord.deviceId,
            reason,
          });
          localHandle.ws.close(
            eventType === 'expired' ? 4002 : 4003,
            eventType === 'expired' ? 'Pairing expired' : 'Pairing rejected',
          );
        }
      }
      return;
    }

    if (reqRecord.holderInstanceId && reqRecord.pendingConnectionId) {
      const expiresAtMs = Math.max(nowMs + 60_000, Date.parse(reqRecord.expiresAt) || nowMs + 60_000);
      const expireAtMs = expiresAtMs + FIRESTORE_TTL_SAFETY_BUFFER_MS;
      await this.store.createPairingEvent({
        eventId: `pev_${crypto.randomUUID()}`,
        requestId: reqRecord.id,
        deviceId: reqRecord.deviceId,
        ownerId: reqRecord.ownerId,
        targetInstanceId: reqRecord.holderInstanceId,
        targetConnectionId: reqRecord.pendingConnectionId,
        eventType,
        reason,
        decidedAt: nowIso,
        createdAt: nowIso,
        createdAtMs: nowMs,
        expiresAt: reqRecord.expiresAt,
        expiresAtMs,
        consumed: false,
        expireAt: new Date(expireAtMs).toISOString(),
      });
    }
  }

  private clearLocalPendingPairHandle(requestId: string): void {
    const existing = this.localPendingPairSockets.get(requestId);
    if (existing) {
      existing.ephemeralPrivateKey = null;
      this.localPendingPairSockets.delete(requestId);
    }
  }

  private async reconcileSingleDeviceConnection(
    handle: LocalDeviceSocketHandle,
    state: SocketState,
    nowMs: number,
  ): Promise<void> {
    if (
      this.stopped ||
      !this.instanceRegistered ||
      handle.registrationGeneration !== this.registrationGeneration
    ) {
      return;
    }
    const reconcileGen = this.registrationGeneration;
    try {
      const [device, conn] = await Promise.all([
        this.store.getDevice(handle.deviceId),
        this.store.getDeviceConnection(handle.deviceId),
      ]);
      if (
        this.stopped ||
        !this.instanceRegistered ||
        this.registrationGeneration !== reconcileGen
      ) {
        return;
      }
      if (!device || device.ownerId !== handle.ownerId || device.pairingStatus !== 'authorized') {
        this.disconnectRevokedSocket(handle.ws, state);
        return;
      }
      if (!conn) {
        this.disconnectExpiredLeaseSocket(handle.ws, state);
        return;
      }
      if (conn.status === 'revoked') {
        this.disconnectRevokedSocket(handle.ws, state);
        return;
      }
      if (
        conn.status !== 'active' ||
        conn.instanceId !== handle.instanceId ||
        conn.connectionId !== handle.connectionId ||
        conn.fencingToken !== handle.fencingToken
      ) {
        this.disconnectSupersededSocket(handle.ws, state);
        return;
      }
      if (nowMs >= conn.leaseExpiresAtMs) {
        this.disconnectExpiredLeaseSocket(handle.ws, state);
      }
    } catch {
      // If storage is unavailable AND local lease has expired, fail closed and disconnect
      if (typeof state.leaseExpiresAtMs === 'number' && nowMs >= state.leaseExpiresAtMs) {
        this.disconnectExpiredLeaseSocket(handle.ws, state);
      }
    }
  }

  private enforceLocalLeaseExpirationOnOutage(nowMs: number): void {
    // If an instance heartbeat outage has persisted past the last authoritatively confirmed
    // instance lease expiry, fail closed across the entire instance immediately.
    if (
      this.instanceRegistered &&
      this.consecutiveInstanceHeartbeatErrors > 0 &&
      this.confirmedLeaseExpiresAtMs !== null &&
      nowMs >= this.confirmedLeaseExpiresAtMs
    ) {
      this.fenceLocalInstance(
        'INSTANCE_LEASE_EXPIRED',
        'Relay instance lease expired during storage outage.',
        4008,
        false,
      );
      return;
    }

    for (const handle of Array.from(this.localDeviceSockets.values())) {
      const st = this.socketStates.get(handle.ws);
      if (st && typeof st.leaseExpiresAtMs === 'number' && nowMs >= st.leaseExpiresAtMs) {
        this.disconnectExpiredLeaseSocket(handle.ws, st);
      }
    }

    for (const [requestId, pending] of Array.from(this.localPendingPairSockets.entries())) {
      if (nowMs >= pending.expiresAtMs || nowMs >= pending.socketLeaseExpiresAtMs) {
        this.clearLocalPendingPairHandle(requestId);
        const st = this.socketStates.get(pending.ws);
        if (st) {
          st.pendingRequestId = undefined;
          st.pendingConnectionId = undefined;
        }
        if (pending.ws.readyState === WebSocket.OPEN) {
          this.sendEnvelope(pending.ws, 'PAIR_REJECTED', {
            requestId,
            deviceId: pending.deviceId,
            reason: 'LEASE_EXPIRED',
          });
          this.sendEnvelope(pending.ws, 'DISCONNECT', {
            reason: 'LEASE_EXPIRED',
            message: 'Pending pairing lease expired.',
          });
          pending.ws.close(4008, 'Lease expired');
        }
      }
    }
  }

  private async isConnectionRecordLive(
    device: CompanionDeviceRecord,
    conn: DeviceConnectionRecord | null,
    nowMs: number,
  ): Promise<boolean> {
    if (device.pairingStatus !== 'authorized' || !conn) {
      return false;
    }
    if (
      conn.status !== 'active' ||
      conn.ownerId !== device.ownerId ||
      nowMs >= conn.leaseExpiresAtMs
    ) {
      return false;
    }
    if (conn.instanceId === this.instanceId) {
      if (
        !this.instanceRegistered ||
        this.stopped ||
        (this.consecutiveInstanceHeartbeatErrors > 0 &&
          this.confirmedLeaseExpiresAtMs !== null &&
          nowMs >= this.confirmedLeaseExpiresAtMs)
      ) {
        return false;
      }
      const localHandle = this.localDeviceSockets.get(device.deviceId);
      return Boolean(
        localHandle &&
          localHandle.registrationGeneration === this.registrationGeneration &&
          localHandle.ws.readyState === WebSocket.OPEN &&
          localHandle.connectionId === conn.connectionId &&
          localHandle.fencingToken === conn.fencingToken,
      );
    }
    const inst = await this.store.getInstance(conn.instanceId);
    if (!inst || inst.status !== 'active' || nowMs >= inst.leaseExpiresAtMs) {
      return false;
    }
    return true;
  }

  private evaluateConnectionLivenessSync(
    device: CompanionDeviceRecord,
    conn: DeviceConnectionRecord | null,
    remoteInstances: Map<string, RelayInstanceRecord | null>,
    nowMs: number,
  ): boolean {
    if (device.pairingStatus !== 'authorized' || !conn) {
      return false;
    }
    if (
      conn.status !== 'active' ||
      conn.ownerId !== device.ownerId ||
      nowMs >= conn.leaseExpiresAtMs
    ) {
      return false;
    }
    if (conn.instanceId === this.instanceId) {
      if (
        !this.instanceRegistered ||
        this.stopped ||
        (this.consecutiveInstanceHeartbeatErrors > 0 &&
          this.confirmedLeaseExpiresAtMs !== null &&
          nowMs >= this.confirmedLeaseExpiresAtMs)
      ) {
        return false;
      }
      const localHandle = this.localDeviceSockets.get(device.deviceId);
      return Boolean(
        localHandle &&
          localHandle.registrationGeneration === this.registrationGeneration &&
          localHandle.ws.readyState === WebSocket.OPEN &&
          localHandle.connectionId === conn.connectionId &&
          localHandle.fencingToken === conn.fencingToken,
      );
    }
    const inst = remoteInstances.get(conn.instanceId);
    if (!inst || inst.status !== 'active' || nowMs >= inst.leaseExpiresAtMs) {
      return false;
    }
    return true;
  }

  private startHeartbeatMonitor(): void {
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped) return;
      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();

      if (
        this.instanceRegistered &&
        this.consecutiveInstanceHeartbeatErrors > 0 &&
        this.confirmedLeaseExpiresAtMs !== null &&
        nowMs >= this.confirmedLeaseExpiresAtMs
      ) {
        this.fenceLocalInstance(
          'INSTANCE_LEASE_EXPIRED',
          'Relay instance lease expired during storage outage.',
          4008,
          false,
        );
        return;
      }

      // Prune expired per-device message burst windows so long-lived processes stay memory-bounded
      if (this.authDeviceMessageWindows.size > 0) {
        const cutoffMs = nowMs - this.authMessageWindowMs;
        for (const [devId, timestamps] of this.authDeviceMessageWindows.entries()) {
          const active = timestamps.filter(
            (ts) => ts > cutoffMs && ts <= nowMs + MESSAGE_TIMESTAMP_SKEW_MS,
          );
          if (active.length === 0) {
            this.authDeviceMessageWindows.delete(devId);
          } else if (active.length !== timestamps.length) {
            this.authDeviceMessageWindows.set(devId, active);
          }
        }
      }

      // Close idle unauthenticated sockets deterministically (including under virtual clocks)
      for (const unauthWs of Array.from(this.unauthenticatedSockets)) {
        if (unauthWs.readyState !== WebSocket.OPEN && unauthWs.readyState !== WebSocket.CONNECTING) {
          this.clearUnauthIdleState(unauthWs);
          continue;
        }
        const st = this.socketStates.get(unauthWs);
        if (!st || st.authenticated || st.pendingRequestId) {
          this.clearUnauthIdleState(unauthWs, st);
          continue;
        }
        if (nowMs - st.connectedAt >= this.unauthenticatedIdleTimeoutMs) {
          this.closeIdleUnauthenticatedSocket(unauthWs, st);
        }
      }

      for (const [deviceId, handle] of Array.from(this.localDeviceSockets.entries())) {
        if (handle.ws.readyState !== WebSocket.OPEN) {
          this.localDeviceSockets.delete(deviceId);
          continue;
        }
        const st = this.socketStates.get(handle.ws);
        if (!st || !st.authenticated) continue;
        if (nowMs - st.lastActivityAt >= this.heartbeatTimeoutMs) {
          this.sendEnvelope(handle.ws, 'DISCONNECT', {
            reason: 'HEARTBEAT_TIMEOUT',
            message: 'Companion heartbeat timed out.',
          });
          handle.ws.close(4008, 'Heartbeat timeout');
          this.localDeviceSockets.delete(deviceId);
          void this.store
            .releaseDeviceConnectionAndMarkDisconnectedAtomically({
              deviceId: handle.deviceId,
              ownerId: handle.ownerId,
              instanceId: handle.instanceId,
              connectionId: handle.connectionId,
              fencingToken: handle.fencingToken,
              nowMs,
            })
            .catch(() => undefined);
        } else {
          this.sendEnvelope(handle.ws, 'HEARTBEAT', {
            serverTime: nowIso,
          });
          void this.reconcileSingleDeviceConnection(handle, st, nowMs);
        }
      }

      // Expire timed-out local pending pairing sockets
      for (const [requestId, pending] of Array.from(this.localPendingPairSockets.entries())) {
        if (pending.ws.readyState !== WebSocket.OPEN) {
          this.clearLocalPendingPairHandle(requestId);
          continue;
        }
        if (nowMs >= pending.expiresAtMs) {
          this.clearLocalPendingPairHandle(requestId);
          this.sendEnvelope(pending.ws, 'PAIR_REJECTED', {
            requestId,
            deviceId: pending.deviceId,
            reason: 'PAIRING_EXPIRED',
          });
          pending.ws.close(4002, 'Pairing expired');
        } else if (
          this.instanceRegistered &&
          pending.registrationGeneration === this.registrationGeneration
        ) {
          const nextPendingLeaseMs = nowMs + this.pendingPairingLeaseTtlMs;
          const expectedGen = pending.registrationGeneration;
          void this.store
            .updatePendingPairingSocketState(
              requestId,
              pending.instanceId,
              pending.pendingConnectionId,
              'connected',
              nextPendingLeaseMs,
            )
            .then((renewed) => {
              if (
                renewed &&
                this.registrationGeneration === expectedGen &&
                this.localPendingPairSockets.get(requestId) === pending
              ) {
                pending.socketLeaseExpiresAtMs = nextPendingLeaseMs;
              }
            })
            .catch(() => undefined);
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopInstanceHeartbeatLoop(): void {
    if (this.instanceHeartbeatTimer) {
      clearTimeout(this.instanceHeartbeatTimer);
      this.instanceHeartbeatTimer = null;
    }
  }

  private computeNextInstanceHeartbeatDelayMs(nowMs: number): number {
    let delayMs: number;
    if (this.consecutiveInstanceHeartbeatErrors === 0) {
      delayMs = this.instanceHeartbeatIntervalMs;
    } else {
      const baseRetryMs = Math.max(
        50,
        Math.min(1000, Math.floor(this.instanceHeartbeatIntervalMs / 4)),
      );
      delayMs = Math.min(
        this.instanceHeartbeatIntervalMs,
        baseRetryMs * Math.pow(2, Math.min(6, this.consecutiveInstanceHeartbeatErrors - 1)),
      );
    }
    if (
      this.consecutiveInstanceHeartbeatErrors > 0 &&
      this.confirmedLeaseExpiresAtMs !== null
    ) {
      const remainingMs = Math.max(0, this.confirmedLeaseExpiresAtMs - nowMs);
      delayMs = Math.min(delayMs, Math.max(10, remainingMs));
    }
    return Math.max(10, delayMs);
  }

  private startInstanceHeartbeatLoop(): void {
    if (this.stopped || !this.instanceRegistered) {
      this.stopInstanceHeartbeatLoop();
      return;
    }
    this.scheduleNextInstanceHeartbeat(this.computeNextInstanceHeartbeatDelayMs(this.nowFn()));
  }

  private scheduleNextInstanceHeartbeat(delayMs: number): void {
    this.stopInstanceHeartbeatLoop();
    if (this.stopped || !this.instanceRegistered) {
      return;
    }
    const scheduledGen = this.registrationGeneration;
    this.instanceHeartbeatTimer = setTimeout(() => {
      this.instanceHeartbeatTimer = null;
      if (this.stopped || !this.instanceRegistered || this.registrationGeneration !== scheduledGen) {
        return;
      }
      this.instanceHeartbeatCount += 1;
      void this.renewInstanceHeartbeatOnce()
        .then(async (ok) => {
          if (
            ok &&
            !this.stopped &&
            this.instanceRegistered &&
            this.registrationGeneration === scheduledGen &&
            (this.instanceHeartbeatCount % 4 === 0 || this.activeStaleInstanceSweep !== null)
          ) {
            await this.cleanupStaleInstancesOnce().catch(() => undefined);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (
            this.stopped ||
            !this.instanceRegistered ||
            this.registrationGeneration !== scheduledGen
          ) {
            return;
          }
          this.scheduleNextInstanceHeartbeat(
            this.computeNextInstanceHeartbeatDelayMs(this.nowFn()),
          );
        });
    }, delayMs);
    this.instanceHeartbeatTimer.unref?.();
  }

  private sendEnvelope(
    ws: WebSocket,
    type: CompanionOutgoingType,
    payload: Record<string, unknown>,
  ): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const envelope: CompanionEnvelope<CompanionOutgoingType> = {
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      type,
      messageId: crypto.randomUUID(),
      sentAt: new Date(this.nowFn()).toISOString(),
      payload,
    };
    ws.send(JSON.stringify(envelope));
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    this.sendEnvelope(ws, 'ERROR', { code, message });
  }
}
