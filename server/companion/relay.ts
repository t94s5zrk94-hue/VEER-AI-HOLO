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
  generatePairingCode,
  hashPairingCode,
  verifyCredential,
} from './crypto.ts';
import { DistributedRateLimiter, type RateLimitPolicy } from './rateLimiter.ts';
import { CompanionStorageUnavailableError } from './store.ts';
import {
  ALLOWED_COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_COMPANION_MESSAGE_BYTES,
  MESSAGE_TIMESTAMP_SKEW_MS,
  PAIRING_CODE_MAX_TTL_MS,
  sanitizeCapabilities,
  toPublicDevice,
  type CompanionDeviceRecord,
  type CompanionEnvelope,
  type CompanionIncomingType,
  type CompanionOutgoingType,
  type CompanionStore,
  type PairingCodeRecord,
  type PairingRequestRecord,
  type PublicCompanionDevice,
  type PublicPairingCodeInfo,
  type PublicPairingRequest,
} from './types.ts';

const INCOMING_TYPES = new Set<string>([
  'PAIR_REQUEST',
  'DEVICE_HELLO',
  'HEARTBEAT',
  'HEARTBEAT_ACK',
  'DEVICE_STATUS',
]);

const DEVICE_ID_REGEX = /^[A-Za-z0-9._:-]{4,128}$/;

interface SocketState {
  ip: string;
  authenticated: boolean;
  deviceId?: string;
  ownerId?: string;
  pendingRequestId?: string;
  lastActivityAt: number;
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
  trustProxy?: TrustProxyConfig;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  pairingCodeTtlMs?: number;
  pairRateLimiter?: DistributedRateLimiter;
  authRateLimiter?: DistributedRateLimiter;
  pairRateLimit?: RateLimitPolicy;
  authRateLimit?: RateLimitPolicy;
  nowFn?: () => number;
}

export class CompanionRelayService {
  private readonly wss: WebSocketServer;
  private readonly store: CompanionStore;
  private readonly pairingHashSecret: string;
  private readonly trustProxy: TrustProxyConfig;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly pairingCodeTtlMs: number;
  private readonly pairRateLimiter: DistributedRateLimiter;
  private readonly authRateLimiter: DistributedRateLimiter;
  private readonly nowFn: () => number;

  private readonly socketStates = new WeakMap<WebSocket, SocketState>();
  private readonly activeDeviceSockets = new Map<string, WebSocket>();
  private readonly pendingPairSockets = new Map<string, WebSocket>();
  private readonly seenMessageIds = new Map<string, number>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: CompanionRelayOptions) {
    this.store = options.store;
    this.pairingHashSecret = options.pairingHashSecret;
    this.trustProxy = options.trustProxy ?? resolveTrustProxyHops();
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.pairingCodeTtlMs = Math.min(
      options.pairingCodeTtlMs ?? PAIRING_CODE_MAX_TTL_MS,
      PAIRING_CODE_MAX_TTL_MS,
    );
    this.nowFn = options.nowFn ?? (() => Date.now());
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

  public handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  public getConnectedDeviceCount(): number {
    return this.activeDeviceSockets.size;
  }

  public isDeviceConnected(deviceId: string): boolean {
    const ws = this.activeDeviceSockets.get(deviceId);
    return Boolean(ws && ws.readyState === WebSocket.OPEN);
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

  public async approvePairingRequest(
    ownerId: string,
    requestId: string,
  ): Promise<PublicCompanionDevice> {
    const reqRecord = await this.store.getPairingRequest(requestId);
    if (!reqRecord || reqRecord.ownerId !== ownerId) {
      throw new CompanionActionError(404, 'PAIRING_REQUEST_NOT_FOUND', 'Pairing request not found.');
    }
    if (reqRecord.status !== 'pending_approval') {
      throw new CompanionActionError(
        409,
        'PAIRING_REQUEST_ALREADY_DECIDED',
        `Pairing request is already ${reqRecord.status}.`,
      );
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    if (nowMs >= Date.parse(reqRecord.expiresAt)) {
      await this.store.updatePairingRequest({
        ...reqRecord,
        status: 'expired',
        decidedAt: nowIso,
      });
      const expiredSock = this.pendingPairSockets.get(requestId);
      if (expiredSock) {
        this.sendEnvelope(expiredSock, 'PAIR_REJECTED', {
          requestId,
          deviceId: reqRecord.deviceId,
          reason: 'PAIRING_EXPIRED',
        });
        expiredSock.close(4002, 'Pairing expired');
        this.pendingPairSockets.delete(requestId);
      }
      throw new CompanionActionError(410, 'PAIRING_EXPIRED', 'Pairing request has expired.');
    }

    // Issue high-entropy 256-bit credential; persist ONLY its salted scrypt verifier
    const rawDeviceCredential = generateDeviceCredential();
    const credentialVerifier = createCredentialVerifier(rawDeviceCredential);

    const deviceRecord: CompanionDeviceRecord = {
      deviceId: reqRecord.deviceId,
      ownerId,
      deviceName: reqRecord.deviceName,
      clientVersion: reqRecord.clientVersion,
      platform: reqRecord.platform,
      capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
      credentialVerifier,
      pairingStatus: 'authorized',
      connectionStatus: 'disconnected',
      pairedAt: nowIso,
    };

    await this.store.upsertDevice(deviceRecord);
    await this.store.updatePairingRequest({
      ...reqRecord,
      status: 'approved',
      decidedAt: nowIso,
      decidedBy: ownerId,
    });

    // Deliver the one-time credential directly to the waiting Local Companion over WSS
    const waitingSocket = this.pendingPairSockets.get(requestId);
    if (waitingSocket && waitingSocket.readyState === WebSocket.OPEN) {
      this.sendEnvelope(waitingSocket, 'PAIR_APPROVED', {
        requestId,
        deviceId: deviceRecord.deviceId,
        deviceName: deviceRecord.deviceName,
        deviceCredential: rawDeviceCredential,
        capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
        approvedAt: nowIso,
      });
      const st = this.socketStates.get(waitingSocket);
      if (st) {
        st.pendingRequestId = undefined;
      }
    }
    this.pendingPairSockets.delete(requestId);

    // Return public-safe device view (NEVER return rawDeviceCredential or credentialVerifier)
    return toPublicDevice(deviceRecord);
  }

  public async rejectPairingRequest(
    ownerId: string,
    requestId: string,
    reason = 'REJECTED_BY_OWNER',
  ): Promise<{ requestId: string; status: 'rejected' }> {
    const reqRecord = await this.store.getPairingRequest(requestId);
    if (!reqRecord || reqRecord.ownerId !== ownerId) {
      throw new CompanionActionError(404, 'PAIRING_REQUEST_NOT_FOUND', 'Pairing request not found.');
    }
    if (reqRecord.status !== 'pending_approval') {
      throw new CompanionActionError(
        409,
        'PAIRING_REQUEST_ALREADY_DECIDED',
        `Pairing request is already ${reqRecord.status}.`,
      );
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const safeReason =
      typeof reason === 'string' && reason.trim().length > 0
        ? reason.trim().slice(0, 120)
        : 'REJECTED_BY_OWNER';

    await this.store.updatePairingRequest({
      ...reqRecord,
      status: 'rejected',
      decidedAt: nowIso,
      decidedBy: ownerId,
      rejectionReason: safeReason,
    });

    const waitingSocket = this.pendingPairSockets.get(requestId);
    if (waitingSocket && waitingSocket.readyState === WebSocket.OPEN) {
      this.sendEnvelope(waitingSocket, 'PAIR_REJECTED', {
        requestId,
        deviceId: reqRecord.deviceId,
        reason: safeReason,
      });
      waitingSocket.close(4003, 'Pairing rejected');
    }
    this.pendingPairSockets.delete(requestId);

    return { requestId, status: 'rejected' };
  }

  public async revokeDevice(ownerId: string, deviceId: string): Promise<PublicCompanionDevice> {
    const existing = await this.store.getDevice(deviceId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new CompanionActionError(404, 'DEVICE_NOT_FOUND', 'Companion device not found.');
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const updated: CompanionDeviceRecord = {
      ...existing,
      pairingStatus: 'revoked',
      connectionStatus: 'disconnected',
      revokedAt: nowIso,
      revokedBy: ownerId,
      lastDisconnectedAt: nowIso,
    };

    await this.store.upsertDevice(updated);

    // Immediately terminate active WebSocket session if device is online
    const activeSocket = this.activeDeviceSockets.get(deviceId);
    if (activeSocket) {
      this.activeDeviceSockets.delete(deviceId);
      const st = this.socketStates.get(activeSocket);
      if (st) {
        st.authenticated = false;
      }
      if (activeSocket.readyState === WebSocket.OPEN) {
        this.sendEnvelope(activeSocket, 'DISCONNECT', {
          reason: 'DEVICE_REVOKED',
          message: 'This Companion device has been revoked by the owner.',
        });
        activeSocket.close(4003, 'Device revoked');
      }
    }

    return toPublicDevice(updated);
  }

  public async getOwnerSnapshot(ownerId: string): Promise<{
    activePairingCodes: PublicPairingCodeInfo[];
    pendingRequests: PublicPairingRequest[];
    devices: PublicCompanionDevice[];
  }> {
    const nowMs = this.nowFn();
    const [codes, requests, devices] = await Promise.all([
      this.store.listPairingCodesByOwner(ownerId),
      this.store.listPairingRequestsByOwner(ownerId),
      this.store.listDevicesByOwner(ownerId),
    ]);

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
        // Expire stale pending requests lazily
        await this.store
          .updatePairingRequest({ ...r, status: 'expired' })
          .catch(() => undefined);
        const sock = this.pendingPairSockets.get(r.id);
        if (sock) {
          this.sendEnvelope(sock, 'PAIR_REJECTED', {
            requestId: r.id,
            deviceId: r.deviceId,
            reason: 'PAIRING_EXPIRED',
          });
          sock.close(4002, 'Pairing expired');
          this.pendingPairSockets.delete(r.id);
        }
        continue;
      }
      const waitingSock = this.pendingPairSockets.get(r.id);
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
        isLiveSocketWaiting: Boolean(waitingSock && waitingSock.readyState === WebSocket.OPEN),
      });
    }
    pendingRequests.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));

    const publicDevices = devices
      .map((d) => {
        const liveConnected = this.isDeviceConnected(d.deviceId);
        return toPublicDevice({
          ...d,
          connectionStatus:
            d.pairingStatus === 'authorized' && liveConnected ? 'connected' : 'disconnected',
        });
      })
      .sort((a, b) => b.pairedAt.localeCompare(a.pairedAt));

    return {
      activePairingCodes,
      pendingRequests,
      devices: publicDevices,
    };
  }

  public shutdown(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const ws of this.wss.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        this.sendEnvelope(ws, 'DISCONNECT', {
          reason: 'SERVER_SHUTDOWN',
          message: 'Cloud relay shutting down.',
        });
        ws.close(1001, 'Server shutdown');
      }
    }
    this.activeDeviceSockets.clear();
    this.pendingPairSockets.clear();
    this.wss.close();
  }

  // ==========================================================================
  // WebSocket Lifecycle & Message Handling
  // ==========================================================================

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const ip = resolveClientIpFromIncomingMessage(req, this.trustProxy);

    const state: SocketState = {
      ip,
      authenticated: false,
      lastActivityAt: this.nowFn(),
    };
    this.socketStates.set(ws, state);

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
    if (state.pendingRequestId) {
      if (this.pendingPairSockets.get(state.pendingRequestId) === ws) {
        this.pendingPairSockets.delete(state.pendingRequestId);
      }
    }
    if (state.authenticated && state.deviceId) {
      if (this.activeDeviceSockets.get(state.deviceId) === ws) {
        this.activeDeviceSockets.delete(state.deviceId);
        try {
          const existing = await this.store.getDevice(state.deviceId);
          if (
            existing &&
            existing.pairingStatus === 'authorized' &&
            existing.ownerId === state.ownerId
          ) {
            const nowIso = new Date(this.nowFn()).toISOString();
            await this.store.upsertDevice({
              ...existing,
              connectionStatus: 'disconnected',
              lastDisconnectedAt: nowIso,
            });
          }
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
      this.sendError(ws, 'INVALID_JSON', 'Message must be valid UTF-8 JSON.');
      return;
    }

    const validated = this.validateEnvelope(parsed);
    if (!validated.ok) {
      this.sendError(ws, validated.code, validated.message);
      return;
    }

    const envelope = validated.envelope;
    state.lastActivityAt = this.nowFn();

    try {
      switch (envelope.type) {
        case 'PAIR_REQUEST':
          await this.handlePairRequest(ws, state, envelope);
          break;
        case 'DEVICE_HELLO':
          await this.handleDeviceHello(ws, state, envelope);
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

  private validateEnvelope(
    input: unknown,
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

    if (
      typeof obj.messageId !== 'string' ||
      obj.messageId.trim().length < 8 ||
      obj.messageId.trim().length > 128
    ) {
      return {
        ok: false,
        code: 'INVALID_MESSAGE_ID',
        message: 'messageId must be a non-empty string between 8 and 128 characters.',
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
    const nowMs = this.nowFn();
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

    // Duplicate & replay protection on messageId
    const messageId = obj.messageId.trim();
    this.pruneSeenMessageIds(nowMs);
    if (this.seenMessageIds.has(messageId)) {
      return {
        ok: false,
        code: 'DUPLICATE_MESSAGE_ID',
        message: 'Duplicate or replayed messageId rejected.',
      };
    }
    this.seenMessageIds.set(messageId, nowMs + MESSAGE_TIMESTAMP_SKEW_MS * 2);

    return {
      ok: true,
      envelope: {
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        type: obj.type as CompanionIncomingType,
        messageId,
        sentAt: obj.sentAt,
        payload: obj.payload as Record<string, unknown>,
      },
    };
  }

  private pruneSeenMessageIds(nowMs: number): void {
    if (this.seenMessageIds.size < 500) return;
    for (const [id, exp] of this.seenMessageIds.entries()) {
      if (nowMs >= exp) this.seenMessageIds.delete(id);
    }
    // Hard cap to prevent unbounded memory growth under burst traffic
    if (this.seenMessageIds.size > 20_000) {
      const oldestKey = this.seenMessageIds.keys().next().value;
      if (oldestKey) this.seenMessageIds.delete(oldestKey);
    }
  }

  private async handlePairRequest(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
  ): Promise<void> {
    if (!this.pairingHashSecret) {
      this.sendError(ws, 'CONFIGURATION_REQUIRED', 'Pairing is not configured on the server.');
      return;
    }

    const nowMs = this.nowFn();
    const rate = await this.pairRateLimiter.consume(state.ip, nowMs);
    if (!rate.allowed) {
      this.sendEnvelope(ws, 'PAIR_REJECTED', {
        reason: 'RATE_LIMITED',
        retryAfterMs: rate.retryAfterMs,
      });
      return;
    }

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

    if (!rawCode || !DEVICE_ID_REGEX.test(deviceId) || !deviceName || deviceName.length > 128) {
      this.sendError(
        ws,
        'INVALID_PAIR_REQUEST',
        'pairingCode, valid deviceId, and deviceName are required.',
      );
      return;
    }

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

    // Create a pending request bound to the code's owner — NEVER auto-approve!
    const requestId = crypto.randomUUID();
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
    };

    await this.store.createPairingRequest(requestRecord);
    state.pendingRequestId = requestId;
    this.pendingPairSockets.set(requestId, ws);
    // Intentionally stay silent until owner manually clicks Approve or Reject (no auto-approval)
  }

  private async handleDeviceHello(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
  ): Promise<void> {
    const nowMs = this.nowFn();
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

    // Replace any stale socket for the same device cleanly
    const existingSocket = this.activeDeviceSockets.get(deviceId);
    if (existingSocket && existingSocket !== ws && existingSocket.readyState === WebSocket.OPEN) {
      this.sendEnvelope(existingSocket, 'DISCONNECT', {
        reason: 'REPLACED_BY_NEW_CONNECTION',
        message: 'A newer Companion session connected for this device.',
      });
      existingSocket.close(4000, 'Replaced');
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

    const updatedRecord: CompanionDeviceRecord = {
      ...device,
      deviceName: updatedName,
      clientVersion: updatedVersion,
      platform: updatedPlatform,
      capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
      connectionStatus: 'connected',
      lastConnectedAt: nowIso,
      lastSeenAt: nowIso,
    };

    await this.store.upsertDevice(updatedRecord);

    state.authenticated = true;
    state.deviceId = deviceId;
    state.ownerId = device.ownerId;
    state.lastActivityAt = nowMs;
    this.activeDeviceSockets.set(deviceId, ws);

    this.sendEnvelope(ws, 'DEVICE_AUTHENTICATED', {
      deviceId,
      deviceName: updatedRecord.deviceName,
      capabilities: [...ALLOWED_COMPANION_CAPABILITIES],
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      serverTime: nowIso,
    });
  }

  private disconnectRevokedSocket(ws: WebSocket, state: SocketState): void {
    if (state.deviceId && this.activeDeviceSockets.get(state.deviceId) === ws) {
      this.activeDeviceSockets.delete(state.deviceId);
    }
    state.authenticated = false;
    this.sendEnvelope(ws, 'DISCONNECT', {
      reason: 'DEVICE_REVOKED',
      message: 'Device authorization is no longer valid.',
    });
    ws.close(4003, 'Device revoked');
  }

  private async handleHeartbeat(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
  ): Promise<void> {
    if (!state.authenticated || !state.deviceId || !state.ownerId) {
      this.sendError(ws, 'UNAUTHORIZED', 'Authenticate with DEVICE_HELLO before sending HEARTBEAT.');
      return;
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const updated = await this.store.updateDeviceHeartbeat(
      state.deviceId,
      state.ownerId,
      nowIso,
    );
    if (!updated) {
      this.disconnectRevokedSocket(ws, state);
      return;
    }

    this.sendEnvelope(ws, 'HEARTBEAT_ACK', {
      echoMessageId: envelope.messageId,
      serverTime: nowIso,
    });
  }

  private async handleHeartbeatAck(ws: WebSocket, state: SocketState): Promise<void> {
    if (!state.authenticated || !state.deviceId || !state.ownerId) {
      this.sendError(
        ws,
        'UNAUTHORIZED',
        'Authenticate with DEVICE_HELLO before sending HEARTBEAT_ACK.',
      );
      return;
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const updated = await this.store.updateDeviceHeartbeat(
      state.deviceId,
      state.ownerId,
      nowIso,
    );
    if (!updated) {
      this.disconnectRevokedSocket(ws, state);
      return;
    }
  }

  private async handleDeviceStatus(
    ws: WebSocket,
    state: SocketState,
    envelope: CompanionEnvelope<CompanionIncomingType>,
  ): Promise<void> {
    if (!state.authenticated || !state.deviceId || !state.ownerId) {
      this.sendError(
        ws,
        'UNAUTHORIZED',
        'Authenticate with DEVICE_HELLO before sending DEVICE_STATUS.',
      );
      return;
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const heartbeatOk = await this.store.updateDeviceHeartbeat(
      state.deviceId,
      state.ownerId,
      nowIso,
    );
    if (!heartbeatOk) {
      this.disconnectRevokedSocket(ws, state);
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

  // ==========================================================================
  // Heartbeat Loop & Envelope Helpers
  // ==========================================================================

  private startHeartbeatMonitor(): void {
    this.heartbeatTimer = setInterval(() => {
      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      for (const [deviceId, ws] of this.activeDeviceSockets.entries()) {
        if (ws.readyState !== WebSocket.OPEN) {
          this.activeDeviceSockets.delete(deviceId);
          continue;
        }
        const st = this.socketStates.get(ws);
        if (!st || !st.authenticated) continue;
        if (nowMs - st.lastActivityAt >= this.heartbeatTimeoutMs) {
          this.sendEnvelope(ws, 'DISCONNECT', {
            reason: 'HEARTBEAT_TIMEOUT',
            message: 'Companion heartbeat timed out.',
          });
          ws.close(4008, 'Heartbeat timeout');
          this.activeDeviceSockets.delete(deviceId);
        } else {
          this.sendEnvelope(ws, 'HEARTBEAT', {
            serverTime: nowIso,
          });
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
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
