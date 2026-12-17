import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  COMPANION_SESSION_COOKIE,
  COMPANION_SESSION_TTL_MS,
  CompanionAuthController,
  getCompanionAuthConfig,
  type CompanionAuthConfig,
} from '../auth.ts';
import { computeCsrfToken, signSessionToken } from '../crypto.ts';
import type { RateLimitPolicy } from '../rateLimiter.ts';
import { CompanionRelayService } from '../relay.ts';
import { createCompanionAdminRouter } from '../routes.ts';
import {
  CompanionStorageUnavailableError,
  createCompanionStore,
  FileBackedDevCompanionStore,
  UnconfiguredCompanionStore,
} from '../store.ts';
import {
  COMPANION_PROTOCOL_VERSION,
  COMPANION_WS_PATH,
  MAX_COMPANION_MESSAGE_BYTES,
  PAIRING_CODE_MAX_TTL_MS,
  type CompanionEnvelope,
  type CompanionStore,
} from '../types.ts';

const TEST_ADMIN_PASSWORD = 'Owner-Test-Password-950R!';
const TEST_SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';

interface TestHarness {
  baseUrl: string;
  wsUrl: string;
  liveWsUrl: string;
  storeFile: string;
  store: CompanionStore;
  relay: CompanionRelayService;
  auth: CompanionAuthController;
  advanceTime: (deltaMs: number) => void;
  now: () => number;
  close: () => Promise<void>;
}

async function createHarness(options?: {
  store?: CompanionStore;
  authConfig?: CompanionAuthConfig;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  pairRateLimit?: RateLimitPolicy;
  loginRateLimit?: RateLimitPolicy;
}): Promise<TestHarness> {
  let currentNow = Date.now();
  const nowFn = () => currentNow;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-companion-test-'));
  const storeFile = path.join(tmpDir, 'store.json');
  const store = options?.store ?? new FileBackedDevCompanionStore(storeFile);

  const authConfig: CompanionAuthConfig =
    options?.authConfig ??
    getCompanionAuthConfig({
      NODE_ENV: 'test',
      EVO_COMPANION_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
      EVO_COMPANION_SESSION_SECRET: TEST_SESSION_SECRET,
      EVO_COMPANION_OWNER_ID: 'owner-test',
    });

  const auth = new CompanionAuthController({
    store,
    authConfig,
    loginRateLimit: options?.loginRateLimit ?? { maxAttempts: 5, windowMs: 60_000 },
    nowFn,
  });

  const relay = new CompanionRelayService({
    store,
    pairingHashSecret: authConfig.sessionSecret,
    heartbeatIntervalMs: options?.heartbeatIntervalMs ?? 60_000,
    heartbeatTimeoutMs: options?.heartbeatTimeoutMs ?? 120_000,
    pairRateLimit: options?.pairRateLimit ?? { maxAttempts: 10, windowMs: 60_000 },
    nowFn,
  });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/companion', createCompanionAdminRouter({ auth, relay, store }));

  const server = http.createServer(app);
  const liveWss = new WebSocketServer({ noServer: true });
  liveWss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'live_voice_endpoint_ok' }));
  });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (url.pathname === '/ws/live') {
      liveWss.handleUpgrade(request, socket, head, (ws) => {
        liveWss.emit('connection', ws, request);
      });
    } else if (url.pathname === COMPANION_WS_PATH) {
      relay.handleUpgrade(request, socket, head);
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral test port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}${COMPANION_WS_PATH}`;
  const liveWsUrl = `ws://127.0.0.1:${addr.port}/ws/live`;

  return {
    baseUrl,
    wsUrl,
    liveWsUrl,
    storeFile,
    store,
    relay,
    auth,
    advanceTime: (deltaMs: number) => {
      currentNow += deltaMs;
    },
    now: nowFn,
    close: async () => {
      relay.shutdown();
      for (const client of liveWss.clients) {
        client.terminate();
      }
      liveWss.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeEnvelope(
  type: string,
  payload: Record<string, unknown>,
  nowMs: number,
  overrides?: Partial<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    protocolVersion: COMPANION_PROTOCOL_VERSION,
    type,
    messageId: crypto.randomUUID(),
    sentAt: new Date(nowMs).toISOString(),
    payload,
    ...(overrides ?? {}),
  };
}

async function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function waitForNextMessage(ws: WebSocket, timeoutMs = 2000): Promise<CompanionEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
    }, timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString('utf-8')) as CompanionEnvelope);
    });
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 2000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1000, reason: '' });
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS close`));
    }, timeoutMs);
    ws.once('close', (code, reasonBuf) => {
      clearTimeout(timer);
      resolve({ code, reason: reasonBuf.toString('utf-8') });
    });
  });
}

async function loginAsOwner(baseUrl: string): Promise<{ cookie: string; csrfToken: string }> {
  const res = await fetch(`${baseUrl}/api/companion/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('HttpOnly'), 'Session cookie must be HttpOnly');
  const cookie = setCookie.split(';')[0];
  const body = (await res.json()) as { authenticated: boolean; csrfToken: string };
  assert.equal(body.authenticated, true);
  assert.ok(body.csrfToken);
  return { cookie, csrfToken: body.csrfToken };
}

async function generateCode(
  baseUrl: string,
  cookie: string,
  csrfToken: string,
): Promise<{ id: string; pairingCode: string; createdAt: string; expiresAt: string }> {
  const res = await fetch(`${baseUrl}/api/companion/pairing-codes`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 201);
  return (await res.json()) as {
    id: string;
    pairingCode: string;
    createdAt: string;
    expiresAt: string;
  };
}

// ============================================================================
// 1. Pairing Code Generation
// ============================================================================

test('1. Pairing code generation enforces format, <= 5m TTL, and hash-only storage', async () => {
  const h = await createHarness();
  try {
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);

    assert.match(issued.pairingCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const ttlMs = Date.parse(issued.expiresAt) - Date.parse(issued.createdAt);
    assert.ok(ttlMs > 0 && ttlMs <= PAIRING_CODE_MAX_TTL_MS);

    // Raw pairing code must NEVER appear in persisted storage
    const diskContent = fs.readFileSync(h.storeFile, 'utf-8');
    assert.equal(diskContent.includes(issued.pairingCode), false);
    assert.equal(diskContent.includes(issued.pairingCode.replace(/-/g, '')), false);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 2. Pairing Code Expiration
// ============================================================================

test('2. Expired pairing codes are rejected with PAIRING_CODE_EXPIRED', async () => {
  const h = await createHarness();
  try {
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);

    // Advance virtual clock beyond 5 minutes
    h.advanceTime(PAIRING_CODE_MAX_TTL_MS + 1000);

    const ws = await openWs(h.wsUrl);
    const replyPromise = waitForNextMessage(ws);
    ws.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-expired-01',
            deviceName: 'Windows Laptop',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    const reply = await replyPromise;
    assert.equal(reply.protocolVersion, 1);
    assert.equal(reply.type, 'PAIR_REJECTED');
    assert.equal(reply.payload.reason, 'PAIRING_CODE_EXPIRED');
    ws.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// 3. Single-Use Pairing
// ============================================================================

test('3. Pairing code is strictly single-use; second attempt is rejected', async () => {
  const h = await createHarness();
  try {
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);

    const ws1 = await openWs(h.wsUrl);
    ws1.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-first-01',
            deviceName: 'First PC',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );

    // Wait briefly for first request to be stored
    await new Promise((r) => setTimeout(r, 80));

    const ws2 = await openWs(h.wsUrl);
    const reply2Promise = waitForNextMessage(ws2);
    ws2.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-second-02',
            deviceName: 'Second PC',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    const reply2 = await reply2Promise;
    assert.equal(reply2.type, 'PAIR_REJECTED');
    assert.equal(reply2.payload.reason, 'PAIRING_CODE_ALREADY_USED');

    ws1.close();
    ws2.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// 4. Invalid Pairing Code Rejection
// ============================================================================

test('4. Invalid pairing code is rejected with INVALID_PAIRING_CODE', async () => {
  const h = await createHarness();
  try {
    const ws = await openWs(h.wsUrl);
    const replyPromise = waitForNextMessage(ws);
    ws.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: 'AAAA-BBBB-CCCC',
            deviceId: 'win-dev-invalid-01',
            deviceName: 'Rogue PC',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    const reply = await replyPromise;
    assert.equal(reply.type, 'PAIR_REJECTED');
    assert.equal(reply.payload.reason, 'INVALID_PAIRING_CODE');
    ws.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// 5. Manual Approval Requirement (No Auto-Approval) + Manual Rejection
// ============================================================================

test('5. Incoming pairing requests require explicit manual owner approval and support rejection', async () => {
  const h = await createHarness();
  try {
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);

    const ws = await openWs(h.wsUrl);
    let unexpectedMessage = false;
    ws.on('message', () => {
      unexpectedMessage = true;
    });

    ws.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-manual-01',
            deviceName: 'Workstation A',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(unexpectedMessage, false, 'Device must NOT be auto-approved');

    // Confirm pending request is visible to owner, and device is NOT yet authorized
    const statusRes = await fetch(`${h.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    const statusBody = (await statusRes.json()) as {
      pendingRequests: Array<{ id: string; deviceId: string }>;
      devices: Array<{ deviceId: string }>;
    };
    assert.equal(statusBody.pendingRequests.length, 1);
    assert.equal(statusBody.pendingRequests[0].deviceId, 'win-dev-manual-01');
    assert.equal(statusBody.devices.length, 0);

    // Owner explicitly rejects request
    ws.removeAllListeners('message');
    const rejMsgPromise = waitForNextMessage(ws);
    const closePromise = waitForClose(ws);
    const rejRes = await fetch(
      `${h.baseUrl}/api/companion/requests/${statusBody.pendingRequests[0].id}/reject`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({ reason: 'UNRECOGNIZED_DEVICE' }),
      },
    );
    assert.equal(rejRes.status, 200);

    const rejMsg = await rejMsgPromise;
    assert.equal(rejMsg.type, 'PAIR_REJECTED');
    assert.equal(rejMsg.payload.reason, 'UNRECOGNIZED_DEVICE');
    const closed = await closePromise;
    assert.equal(closed.code, 4003);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 6. Credential Verification (Approve -> PAIR_APPROVED -> DEVICE_HELLO -> DEVICE_AUTHENTICATED)
// ============================================================================

test('6. Manual approval issues verifiable credential without exposing it in storage or admin API', async () => {
  const h = await createHarness();
  try {
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);

    const pairWs = await openWs(h.wsUrl);
    pairWs.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-auth-01',
            deviceName: 'Dev Rig Windows 11',
            clientVersion: '1.0.0',
            capabilities: ['connection_status', 'run_shell_command'],
          },
          h.now(),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));

    const statusRes = await fetch(`${h.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    const statusBody = (await statusRes.json()) as {
      pendingRequests: Array<{ id: string }>;
    };
    const requestId = statusBody.pendingRequests[0].id;

    const approvedPromise = waitForNextMessage(pairWs);
    const approveRes = await fetch(
      `${h.baseUrl}/api/companion/requests/${requestId}/approve`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(approveRes.status, 200);
    const approveJson = JSON.stringify(await approveRes.json());
    assert.equal(approveJson.includes('deviceCredential'), false);
    assert.equal(approveJson.includes('credentialVerifier'), false);

    const approvedMsg = await approvedPromise;
    assert.equal(approvedMsg.protocolVersion, 1);
    assert.equal(approvedMsg.type, 'PAIR_APPROVED');
    assert.deepEqual(approvedMsg.payload.capabilities, ['connection_status']);
    const rawCredential = String(approvedMsg.payload.deviceCredential);
    assert.ok(rawCredential.startsWith('evo_dev_') && rawCredential.length >= 40);

    // Raw credential must NEVER be persisted on disk
    const diskContent = fs.readFileSync(h.storeFile, 'utf-8');
    assert.equal(diskContent.includes(rawCredential), false);
    pairWs.close();

    // Reconnect and authenticate with DEVICE_HELLO
    const liveWs = await openWs(h.wsUrl);
    const authPromise = waitForNextMessage(liveWs);
    liveWs.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          {
            deviceId: 'win-dev-auth-01',
            deviceCredential: rawCredential,
            deviceName: 'Dev Rig Windows 11',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    const authMsg = await authPromise;
    assert.equal(authMsg.type, 'DEVICE_AUTHENTICATED');
    assert.equal(authMsg.payload.deviceId, 'win-dev-auth-01');
    assert.deepEqual(authMsg.payload.capabilities, ['connection_status']);
    assert.equal(h.relay.isDeviceConnected('win-dev-auth-01'), true);

    liveWs.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// 7. Invalid Device Authentication
// ============================================================================

test('7. Invalid device credentials and unknown devices are rejected on DEVICE_HELLO', async () => {
  const h = await createHarness();
  try {
    const ws = await openWs(h.wsUrl);
    const errPromise = waitForNextMessage(ws);
    const closePromise = waitForClose(ws);
    ws.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          {
            deviceId: 'win-unknown-99',
            deviceCredential: 'evo_dev_wrong_credential_value',
          },
          h.now(),
        ),
      ),
    );
    const errMsg = await errPromise;
    assert.equal(errMsg.type, 'ERROR');
    assert.equal(errMsg.payload.code, 'INVALID_CREDENTIALS');
    const closed = await closePromise;
    assert.equal(closed.code, 4001);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 8. Revoked Device Rejection
// ============================================================================

test('8. Revoking a connected device disconnects it immediately and blocks reconnection', async () => {
  const h = await createHarness();
  try {
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);

    const pairWs = await openWs(h.wsUrl);
    pairWs.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-revoke-01',
            deviceName: 'Revokable Laptop',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));
    const st = (await (
      await fetch(`${h.baseUrl}/api/companion/status`, { headers: { Cookie: cookie } })
    ).json()) as { pendingRequests: Array<{ id: string }> };

    const approvedPromise = waitForNextMessage(pairWs);
    await fetch(`${h.baseUrl}/api/companion/requests/${st.pendingRequests[0].id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({}),
    });
    const approved = await approvedPromise;
    const rawCredential = String(approved.payload.deviceCredential);
    pairWs.close();

    // Connect device
    const activeWs = await openWs(h.wsUrl);
    const authPromise = waitForNextMessage(activeWs);
    activeWs.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-dev-revoke-01', deviceCredential: rawCredential },
          h.now(),
        ),
      ),
    );
    await authPromise;

    // Owner revokes device
    const disconnectPromise = waitForNextMessage(activeWs);
    const closePromise = waitForClose(activeWs);
    const revRes = await fetch(`${h.baseUrl}/api/companion/devices/win-dev-revoke-01/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(revRes.status, 200);

    const discMsg = await disconnectPromise;
    assert.equal(discMsg.type, 'DISCONNECT');
    assert.equal(discMsg.payload.reason, 'DEVICE_REVOKED');
    const closed = await closePromise;
    assert.equal(closed.code, 4003);

    // Subsequent reconnect attempt must fail with DEVICE_REVOKED
    const retryWs = await openWs(h.wsUrl);
    const retryErrPromise = waitForNextMessage(retryWs);
    const retryClosePromise = waitForClose(retryWs);
    retryWs.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-dev-revoke-01', deviceCredential: rawCredential },
          h.now(),
        ),
      ),
    );
    const retryErr = await retryErrPromise;
    assert.equal(retryErr.type, 'ERROR');
    assert.equal(retryErr.payload.code, 'DEVICE_REVOKED');
    const retryClosed = await retryClosePromise;
    assert.equal(retryClosed.code, 4003);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 9. Heartbeat Handling & Heartbeat Timeout
// ============================================================================

test('9. Heartbeat returns HEARTBEAT_ACK, updates lastSeenAt, and enforces timeout disconnect', async () => {
  const h = await createHarness({
    heartbeatIntervalMs: 80,
    heartbeatTimeoutMs: 220,
  });
  try {
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);

    const pairWs = await openWs(h.wsUrl);
    pairWs.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-hb-01',
            deviceName: 'Heartbeat PC',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));
    const st = (await (
      await fetch(`${h.baseUrl}/api/companion/status`, { headers: { Cookie: cookie } })
    ).json()) as { pendingRequests: Array<{ id: string }> };

    const approvedPromise = waitForNextMessage(pairWs);
    await fetch(`${h.baseUrl}/api/companion/requests/${st.pendingRequests[0].id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({}),
    });
    const rawCredential = String((await approvedPromise).payload.deviceCredential);
    pairWs.close();

    const ws = await openWs(h.wsUrl);
    const authPromise = waitForNextMessage(ws);
    ws.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-dev-hb-01', deviceCredential: rawCredential },
          h.now(),
        ),
      ),
    );
    await authPromise;

    // Send client HEARTBEAT -> expect HEARTBEAT_ACK (ignoring any interleaved server HEARTBEAT)
    const hbEnv = makeEnvelope('HEARTBEAT', {}, h.now());
    const ackPromise = new Promise<CompanionEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for HEARTBEAT_ACK')), 2000);
      const onMsg = (data: Buffer) => {
        const parsed = JSON.parse(data.toString('utf-8')) as CompanionEnvelope;
        if (parsed.type === 'HEARTBEAT_ACK') {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(parsed);
        }
      };
      ws.on('message', onMsg);
    });
    ws.send(JSON.stringify(hbEnv));
    const ack = await ackPromise;
    assert.equal(ack.type, 'HEARTBEAT_ACK');
    assert.equal(ack.payload.echoMessageId, hbEnv.messageId);

    // Send DEVICE_STATUS with unauthorized capability -> stays connection_status only
    ws.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_STATUS',
          {
            deviceName: 'Heartbeat PC Updated',
            capabilities: ['connection_status', 'exec_terminal'],
          },
          h.now(),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 60));
    const savedDev = await h.store.getDevice('win-dev-hb-01');
    assert.equal(savedDev?.deviceName, 'Heartbeat PC Updated');
    assert.deepEqual(savedDev?.capabilities, ['connection_status']);

    // Advance virtual clock beyond heartbeatTimeoutMs and wait for server DISCONNECT
    const closePromise = waitForClose(ws, 1500);
    h.advanceTime(500);
    const closed = await closePromise;
    assert.equal(closed.code, 4008);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 10. Invalid Protocol Messages & Replay Protection
// ============================================================================

test('10. Invalid JSON, wrong protocolVersion, disallowed message type, skewed timestamp, and duplicate messageId are rejected', async () => {
  const h = await createHarness();
  try {
    const ws = await openWs(h.wsUrl);

    // Bad JSON
    let replyP = waitForNextMessage(ws);
    ws.send('{not-valid-json');
    let reply = await replyP;
    assert.equal(reply.type, 'ERROR');
    assert.equal(reply.payload.code, 'INVALID_JSON');

    // Wrong protocolVersion
    replyP = waitForNextMessage(ws);
    ws.send(JSON.stringify(makeEnvelope('HEARTBEAT', {}, h.now(), { protocolVersion: 2 })));
    reply = await replyP;
    assert.equal(reply.type, 'ERROR');
    assert.equal(reply.payload.code, 'UNSUPPORTED_PROTOCOL_VERSION');

    // Disallowed out-of-scope message type (RCE/execution)
    replyP = waitForNextMessage(ws);
    ws.send(JSON.stringify(makeEnvelope('RUN_COMMAND', { cmd: 'dir' }, h.now())));
    reply = await replyP;
    assert.equal(reply.type, 'ERROR');
    assert.equal(reply.payload.code, 'UNSUPPORTED_MESSAGE_TYPE');

    // Out-of-window timestamp
    replyP = waitForNextMessage(ws);
    ws.send(
      JSON.stringify(
        makeEnvelope('HEARTBEAT', {}, h.now() - 20 * 60 * 1000),
      ),
    );
    reply = await replyP;
    assert.equal(reply.type, 'ERROR');
    assert.equal(reply.payload.code, 'INVALID_TIMESTAMP');

    // Unauthenticated HEARTBEAT must reject with UNAUTHORIZED without consuming replay storage
    const unauthFixedId = crypto.randomUUID();
    const unauthHeartbeat = makeEnvelope('HEARTBEAT', {}, h.now(), { messageId: unauthFixedId });
    replyP = waitForNextMessage(ws);
    ws.send(JSON.stringify(unauthHeartbeat));
    reply = await replyP;
    assert.equal(reply.type, 'ERROR');
    assert.equal(reply.payload.code, 'UNAUTHORIZED');

    replyP = waitForNextMessage(ws);
    ws.send(JSON.stringify(unauthHeartbeat));
    reply = await replyP;
    assert.equal(reply.type, 'ERROR');
    assert.equal(reply.payload.code, 'UNAUTHORIZED');

    ws.close();

    // Authenticated duplicate / replayed messageId MUST be rejected with DUPLICATE_MESSAGE_ID
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const issued = await generateCode(h.baseUrl, cookie, csrfToken);
    const pairWs = await openWs(h.wsUrl);
    pairWs.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: issued.pairingCode,
            deviceId: 'win-dev-replay-10',
            deviceName: 'Replay Check PC',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));
    const st = (await (
      await fetch(`${h.baseUrl}/api/companion/status`, { headers: { Cookie: cookie } })
    ).json()) as { pendingRequests: Array<{ id: string }> };

    const approvedPromise = waitForNextMessage(pairWs);
    await fetch(`${h.baseUrl}/api/companion/requests/${st.pendingRequests[0].id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({}),
    });
    const rawCredential = String((await approvedPromise).payload.deviceCredential);
    pairWs.close();

    const authWs = await openWs(h.wsUrl);
    const authPromise = waitForNextMessage(authWs);
    authWs.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-dev-replay-10', deviceCredential: rawCredential },
          h.now(),
        ),
      ),
    );
    const authed = await authPromise;
    assert.equal(authed.type, 'DEVICE_AUTHENTICATED');

    const fixedId = crypto.randomUUID();
    const firstAuthHb = makeEnvelope('HEARTBEAT', {}, h.now(), { messageId: fixedId });
    const firstAckP = waitForNextMessage(authWs);
    authWs.send(JSON.stringify(firstAuthHb));
    const firstAck = await firstAckP;
    assert.equal(firstAck.type, 'HEARTBEAT_ACK');

    const dupReplyP = waitForNextMessage(authWs);
    authWs.send(JSON.stringify(firstAuthHb));
    const dupReply = await dupReplyP;
    assert.equal(dupReply.type, 'ERROR');
    assert.equal(dupReply.payload.code, 'DUPLICATE_MESSAGE_ID');

    authWs.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// 11. Oversized Message Rejection
// ============================================================================

test('11. Oversized WebSocket messages (> 16 KiB) are rejected with code 1009', async () => {
  const h = await createHarness();
  try {
    const ws = await openWs(h.wsUrl);
    const closePromise = waitForClose(ws);
    const huge = 'X'.repeat(MAX_COMPANION_MESSAGE_BYTES + 2048);
    ws.send(JSON.stringify(makeEnvelope('DEVICE_STATUS', { blob: huge }, h.now())));
    const closed = await closePromise;
    assert.equal(closed.code, 1009);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 12. Unauthorized Administrative Requests, CSRF, Fail-Closed Config, Prod HTTPS
// ============================================================================

test('12. Admin routes reject unauthenticated, missing CSRF, revoked session, unconfigured env, and non-HTTPS prod requests', async () => {
  const h = await createHarness();
  try {
    // Missing cookie -> 401
    const unauthRes = await fetch(`${h.baseUrl}/api/companion/status`);
    assert.equal(unauthRes.status, 401);

    // Forged cookie -> 401
    const forgedRes = await fetch(`${h.baseUrl}/api/companion/status`, {
      headers: { Cookie: 'evo_companion_session=forged.token' },
    });
    assert.equal(forgedRes.status, 401);

    // Valid cookie without CSRF on POST -> 403
    const { cookie, csrfToken } = await loginAsOwner(h.baseUrl);
    const noCsrfRes = await fetch(`${h.baseUrl}/api/companion/pairing-codes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(noCsrfRes.status, 403);

    // Logout revokes session so old cookie cannot be replayed
    const logoutRes = await fetch(`${h.baseUrl}/api/companion/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken },
    });
    assert.equal(logoutRes.status, 200);
    const replayRes = await fetch(`${h.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(replayRes.status, 401);
  } finally {
    await h.close();
  }

  // Fail-closed when required env secrets are missing -> 503 CONFIGURATION_REQUIRED
  const unconfiguredHarness = await createHarness({
    authConfig: getCompanionAuthConfig({ NODE_ENV: 'test' }),
  });
  try {
    const loginRes = await fetch(`${unconfiguredHarness.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'anything' }),
    });
    assert.equal(loginRes.status, 503);
    const loginBody = (await loginRes.json()) as { code: string };
    assert.equal(loginBody.code, 'CONFIGURATION_REQUIRED');
  } finally {
    await unconfiguredHarness.close();
  }

  // Production HTTPS requirement -> HTTP without x-forwarded-proto: https returns 403
  const prodHarness = await createHarness({
    authConfig: getCompanionAuthConfig({
      NODE_ENV: 'production',
      EVO_COMPANION_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
      EVO_COMPANION_SESSION_SECRET: TEST_SESSION_SECRET,
    }),
  });
  try {
    const httpLoginRes = await fetch(`${prodHarness.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(httpLoginRes.status, 403);
    const body = (await httpLoginRes.json()) as { code: string };
    assert.equal(body.code, 'HTTPS_REQUIRED');
  } finally {
    await prodHarness.close();
  }
});

// ============================================================================
// 13. Rate Limiting (Admin Login + Invalid WebSocket Pairing Attempts)
// ============================================================================

test('13. Rate limiting blocks repeated failed admin logins (429) and invalid pairing attempts', async () => {
  const h = await createHarness({
    loginRateLimit: { maxAttempts: 3, windowMs: 60_000 },
    pairRateLimit: { maxAttempts: 3, windowMs: 60_000 },
  });
  try {
    // 3 failed logins -> 3rd triggers 429
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      assert.equal(r.status, 401);
    }
    const blockedLogin = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(blockedLogin.status, 429);

    // 3 invalid WS pairing attempts -> 4th is RATE_LIMITED
    const ws = await openWs(h.wsUrl);
    for (let i = 0; i < 3; i++) {
      const p = waitForNextMessage(ws);
      ws.send(
        JSON.stringify(
          makeEnvelope(
            'PAIR_REQUEST',
            {
              pairingCode: 'BAD0-CODE-9999',
              deviceId: `win-brute-0${i}`,
              deviceName: 'Brute Force PC',
              clientVersion: '1.0.0',
            },
            h.now(),
          ),
        ),
      );
      const msg = await p;
      assert.equal(msg.payload.reason, 'INVALID_PAIRING_CODE');
    }

    const rateP = waitForNextMessage(ws);
    ws.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: 'BAD0-CODE-9999',
            deviceId: 'win-brute-04',
            deviceName: 'Brute Force PC',
            clientVersion: '1.0.0',
          },
          h.now(),
        ),
      ),
    );
    const rateMsg = await rateP;
    assert.equal(rateMsg.type, 'PAIR_REJECTED');
    assert.equal(rateMsg.payload.reason, 'RATE_LIMITED');
    ws.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// 14. Persistent Storage Failures & No In-Memory Production Registry
// ============================================================================

test('14. Storage outages fail safely (503/WS ERROR) and production refuses in-memory fallback', async () => {
  // Production factory without Firestore config MUST return UnconfiguredCompanionStore
  const prodStore = createCompanionStore({ env: { NODE_ENV: 'production' } });
  assert.equal(prodStore instanceof UnconfiguredCompanionStore, true);
  assert.equal(prodStore.isProductionReady, false);
  await assert.rejects(() => prodStore.listDevicesByOwner('owner'), CompanionStorageUnavailableError);

  // Admin API and WebSocket handle storage failure safely without crashing (and fail closed!)
  const h = await createHarness({ store: prodStore });
  try {
    // Login must fail closed when distributed rate-limit storage is unavailable
    const loginRes = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(loginRes.status, 503);
    const loginJson = (await loginRes.json()) as { code: string };
    assert.equal(loginJson.code, 'STORAGE_UNAVAILABLE');

    // Previously signed session cookie must fail closed with 503 when revocation storage is unavailable
    const now = h.now();
    const sid = crypto.randomUUID();
    const signedToken = signSessionToken(
      { sid, ownerId: 'owner-test', iat: now, exp: now + COMPANION_SESSION_TTL_MS },
      TEST_SESSION_SECRET,
    );
    const cookie = `${COMPANION_SESSION_COOKIE}=${encodeURIComponent(signedToken)}`;
    const csrfToken = computeCsrfToken(sid, TEST_SESSION_SECRET);

    const statusRes = await fetch(`${h.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(statusRes.status, 503);
    const statusJson = (await statusRes.json()) as { code: string };
    assert.equal(statusJson.code, 'STORAGE_UNAVAILABLE');

    const codeRes = await fetch(`${h.baseUrl}/api/companion/pairing-codes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(codeRes.status, 503);

    const ws = await openWs(h.wsUrl);
    const errPromise = waitForNextMessage(ws);
    ws.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-db-down-01', deviceCredential: 'evo_dev_dummy' },
          h.now(),
        ),
      ),
    );
    const errMsg = await errPromise;
    assert.equal(errMsg.type, 'ERROR');
    assert.equal(errMsg.payload.code, 'STORAGE_UNAVAILABLE');
    ws.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// 15. Existing /ws/live Regression Protection & Security Boundary Verification
// ============================================================================

test('15. Existing /ws/live remains completely isolated from /ws/companion and zero child_process imports exist', async () => {
  const h = await createHarness();
  try {
    const liveWs = new WebSocket(h.liveWsUrl);
    const liveHello = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out on /ws/live')), 1500);
      liveWs.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      liveWs.once('message', (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(data.toString('utf-8')) as Record<string, unknown>);
      });
    });
    assert.equal(liveHello.type, 'live_voice_endpoint_ok');
    liveWs.close();

    // Verify zero child_process references in server/companion implementation files
    const companionDir = path.resolve(process.cwd(), 'server', 'companion');
    const files = fs
      .readdirSync(companionDir)
      .filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const content = fs.readFileSync(path.join(companionDir, file), 'utf-8');
      assert.equal(
        content.includes('child_process'),
        false,
        `${file} must never reference child_process`,
      );
    }
  } finally {
    await h.close();
  }
});
