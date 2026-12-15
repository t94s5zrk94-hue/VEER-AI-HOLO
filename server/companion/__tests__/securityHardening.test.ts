import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  CompanionAuthController,
  getClientIp,
  getCompanionAuthConfig,
  isHttpsRequest,
  resolveClientIpFromIncomingMessage,
  resolveTrustProxyHops,
  type TrustProxyConfig,
} from '../auth.ts';
import { createCredentialVerifier } from '../crypto.ts';
import type { RateLimitPolicy } from '../rateLimiter.ts';
import { CompanionRelayService } from '../relay.ts';
import { createCompanionAdminRouter } from '../routes.ts';
import {
  FileBackedDevCompanionStore,
  FirestoreCompanionStore,
} from '../store.ts';
import {
  COMPANION_PROTOCOL_VERSION,
  COMPANION_WS_PATH,
  type CompanionDeviceRecord,
  type CompanionEnvelope,
} from '../types.ts';
import { createServerUpgradeHandler } from '../../wsUpgrade.ts';

const TEST_ADMIN_PASSWORD = 'Owner-Hardening-Password-950R!';
const TEST_SESSION_SECRET = 'abcdef0123456789abcdef0123456789abcdef0123456789';

function makeEnvelope(
  type: string,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): Record<string, unknown> {
  return {
    protocolVersion: COMPANION_PROTOCOL_VERSION,
    type,
    messageId: crypto.randomUUID(),
    sentAt: new Date(nowMs).toISOString(),
    payload,
  };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function openWs(
  url: string,
  options?: { headers?: Record<string, string>; protocols?: string | string[] },
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = options?.protocols
      ? new WebSocket(url, options.protocols, { headers: options.headers })
      : new WebSocket(url, { headers: options?.headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

async function openWsAndWaitFirstMessage(
  url: string,
  options?: { headers?: Record<string, string>; protocols?: string | string[] },
  timeoutMs = 2000,
): Promise<{ ws: WebSocket; message: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = options?.protocols
      ? new WebSocket(url, options.protocols, { headers: options.headers })
      : new WebSocket(url, { headers: options?.headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for initial WS message on ${url}`));
    }, timeoutMs);
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve({
        ws,
        message: JSON.parse(data.toString('utf-8')) as Record<string, unknown>,
      });
    });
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

/**
 * Helper to create a lightweight HTTP/WS test server wired identically to server.ts.
 */
async function createHardeningServer(options?: {
  trustProxy?: boolean | number;
  nodeEnv?: 'development' | 'production' | 'test';
  disableHmr?: boolean;
  loginRateLimit?: RateLimitPolicy;
  pairRateLimit?: RateLimitPolicy;
  authRateLimit?: RateLimitPolicy;
  store?: FileBackedDevCompanionStore | FirestoreCompanionStore;
  attachViteHmrMock?: boolean;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-hardening-test-'));
  const storeFile = path.join(tmpDir, 'store.json');
  const store = options?.store ?? new FileBackedDevCompanionStore(storeFile);
  const nodeEnv = options?.nodeEnv ?? 'test';

  const authConfig = getCompanionAuthConfig({
    NODE_ENV: nodeEnv,
    EVO_COMPANION_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
    EVO_COMPANION_SESSION_SECRET: TEST_SESSION_SECRET,
    EVO_COMPANION_OWNER_ID: 'owner-sec',
  });

  const auth = new CompanionAuthController({
    store,
    authConfig,
    loginRateLimit: options?.loginRateLimit ?? { maxAttempts: 3, windowMs: 60_000 },
  });

  const app = express();
  const trustProxy = options?.trustProxy ?? false;
  app.set('trust proxy', trustProxy);
  app.use(express.json());

  const relay = new CompanionRelayService({
    store,
    pairingHashSecret: authConfig.sessionSecret,
    trustProxy: app.get('trust proxy fn') as TrustProxyConfig,
    pairRateLimit: options?.pairRateLimit ?? { maxAttempts: 3, windowMs: 60_000 },
    authRateLimit: options?.authRateLimit ?? { maxAttempts: 3, windowMs: 60_000 },
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 120_000,
  });

  app.use('/api/companion', createCompanionAdminRouter({ auth, relay, store }));

  // Diagnostic test endpoint exposing getClientIp & isHttpsRequest under Express
  app.get('/__test/proxy-info', (req, res) => {
    res.json({
      ip: getClientIp(req),
      https: isHttpsRequest(req),
    });
  });

  const server = http.createServer(app);
  const liveWss = new WebSocketServer({ noServer: true });
  liveWss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'live_ok' }));
  });

  const devHmrNoopWss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has('vite-hmr') ? 'vite-hmr' : false),
  });
  devHmrNoopWss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'connected' }));
  });

  server.on(
    'upgrade',
    createServerUpgradeHandler({
      isProduction: nodeEnv === 'production',
      disableHmr: options?.disableHmr ?? false,
      onLiveUpgrade: (request, socket, head) => {
        liveWss.handleUpgrade(request, socket, head, (ws) => {
          liveWss.emit('connection', ws, request);
        });
      },
      onCompanionUpgrade: (request, socket, head) => {
        relay.handleUpgrade(request, socket, head);
      },
      onDevHmrNoopUpgrade: (request, socket, head) => {
        devHmrNoopWss.handleUpgrade(request, socket, head, (ws) => {
          devHmrNoopWss.emit('connection', ws, request);
        });
      },
    }),
  );

  // Optional mock Vite HMR listener mirroring Vite's real server.on('upgrade') check
  let mockViteHmrWss: WebSocketServer | null = null;
  if (options?.attachViteHmrMock) {
    mockViteHmrWss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) => {
        if (protocols.has('vite-hmr')) return 'vite-hmr';
        if (protocols.has('vite-ping')) return 'vite-ping';
        return false;
      },
    });
    mockViteHmrWss.on('connection', (ws) => {
      ws.send(JSON.stringify({ type: 'vite_hmr_connected' }));
    });
    server.on('upgrade', (request, socket, head) => {
      const protocol = request.headers['sec-websocket-protocol'];
      const parsed = new URL(request.url ?? '/', 'http://localhost');
      if (
        (protocol === 'vite-hmr' || protocol === 'vite-ping') &&
        parsed.pathname === '/'
      ) {
        mockViteHmrWss!.handleUpgrade(request, socket, head, (ws) => {
          mockViteHmrWss!.emit('connection', ws, request);
        });
      }
    });
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}${COMPANION_WS_PATH}`,
    liveWsUrl: `ws://127.0.0.1:${addr.port}/ws/live`,
    app,
    store,
    relay,
    auth,
    close: async () => {
      relay.shutdown();
      for (const c of liveWss.clients) c.terminate();
      liveWss.close();
      for (const c of devHmrNoopWss.clients) c.terminate();
      devHmrNoopWss.close();
      if (mockViteHmrWss) {
        for (const c of mockViteHmrWss.clients) c.terminate();
        mockViteHmrWss.close();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// HIGH-1 SECURITY TESTS: CLIENT IP SPOOFING & TRUSTED PROXY RESOLUTION
// ============================================================================

test('HIGH-1.1: Spoofed leftmost X-Forwarded-For behind Cloud Run (trust proxy = 1) cannot bypass HTTP login rate limiting', async () => {
  const h = await createHardeningServer({
    trustProxy: 1,
    loginRateLimit: { maxAttempts: 3, windowMs: 60_000 },
  });
  try {
    // Cloud Run appends the real client IP (203.0.113.50) to the right of X-Forwarded-For.
    // Attacker rotates the spoofed leftmost IP on every attempt.
    const spoofedChains = [
      '1.1.1.1, 203.0.113.50',
      '2.2.2.2, 9.9.9.9, 203.0.113.50',
      '3.3.3.3, 203.0.113.50',
    ];

    const r1 = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': spoofedChains[0],
      },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': spoofedChains[1],
      },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(r2.status, 401);

    // 3rd failure MUST hit 429 even though the spoofed leftmost IP changed again!
    const r3 = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': spoofedChains[2],
      },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(r3.status, 429);

    // Verify resolved IP matches real client IP, never the spoofed leftmost IP
    const infoRes = await fetch(`${h.baseUrl}/__test/proxy-info`, {
      headers: { 'X-Forwarded-For': '8.8.8.8, 1.2.3.4, 203.0.113.50' },
    });
    const info = (await infoRes.json()) as { ip: string };
    assert.equal(info.ip, '203.0.113.50');
  } finally {
    await h.close();
  }
});

test('HIGH-1.2: Direct HTTP development (trust proxy = false) completely ignores client X-Forwarded-For and X-Forwarded-Proto', async () => {
  assert.equal(resolveTrustProxyHops({ NODE_ENV: 'development' }), 0);
  assert.equal(resolveTrustProxyHops({ NODE_ENV: 'production' }), 1);
  assert.equal(resolveTrustProxyHops({ NODE_ENV: 'development', K_SERVICE: 'evo-relay-dev' }), 1);
  assert.equal(resolveTrustProxyHops({ NODE_ENV: 'production', EVO_COMPANION_TRUST_PROXY_HOPS: '0' }), 0);
  assert.equal(resolveTrustProxyHops({ NODE_ENV: 'development', EVO_COMPANION_TRUST_PROXY_HOPS: 'invalid' }), 0);

  const h = await createHardeningServer({
    trustProxy: false,
    nodeEnv: 'development',
    loginRateLimit: { maxAttempts: 3, windowMs: 60_000 },
  });
  try {
    // Attacker sends a brand-new spoofed IP on every direct request to localhost
    for (let i = 1; i <= 2; i++) {
      const r = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `198.51.100.${i}`,
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ password: 'wrong' }),
      });
      assert.equal(r.status, 401);
    }

    const r3 = await fetch(`${h.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.99',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(r3.status, 429);

    // Direct HTTP must report socket IP (127.0.0.1) and https: false despite forged headers
    const infoRes = await fetch(`${h.baseUrl}/__test/proxy-info`, {
      headers: {
        'X-Forwarded-For': '198.51.100.200',
        'X-Forwarded-Proto': 'https',
      },
    });
    const info = (await infoRes.json()) as { ip: string; https: boolean };
    assert.equal(info.ip, '127.0.0.1');
    assert.equal(info.https, false);
  } finally {
    await h.close();
  }
});

test('HIGH-1.3: Missing and malformed forwarded headers are handled safely on Express and WebSocket upgrade', async () => {
  const h = await createHardeningServer({ trustProxy: 1 });
  try {
    // Missing X-Forwarded-For -> falls back to normalized socket remoteAddress (127.0.0.1)
    const missingRes = await fetch(`${h.baseUrl}/__test/proxy-info`);
    assert.deepEqual(await missingRes.json(), { ip: '127.0.0.1', https: false });

    // Malformed X-Forwarded-For values -> never trusted as rate-limit key; falls back to socket IP
    for (const badHeader of [
      '',
      '   ',
      'not-an-ip',
      '999.999.999.999',
      '1.2.3.4, <script>alert(1)</script>',
      ',,,',
      '203.0.113.5:8080',
    ]) {
      const res = await fetch(`${h.baseUrl}/__test/proxy-info`, {
        headers: { 'X-Forwarded-For': badHeader },
      });
      const body = (await res.json()) as { ip: string };
      assert.equal(
        body.ip,
        '127.0.0.1',
        `Malformed X-Forwarded-For ${JSON.stringify(badHeader)} must fall back to socket IP`,
      );
    }

    // Attacker sends malformed prefix, Cloud Run appends real client IP -> resolves real client IP
    const mixedRes = await fetch(`${h.baseUrl}/__test/proxy-info`, {
      headers: { 'X-Forwarded-For': 'garbage-client-input, ::ffff:203.0.113.77' },
    });
    assert.deepEqual(await mixedRes.json(), { ip: '203.0.113.77', https: false });

    // Direct unit check on resolveClientIpFromIncomingMessage matching Express trust proxy fn
    const trustFn = h.app.get('trust proxy fn') as TrustProxyConfig;
    const makeMockReq = (xff?: string | string[], remoteAddress = '::ffff:10.0.0.1') =>
      ({
        headers: xff !== undefined ? { 'x-forwarded-for': xff } : {},
        socket: { remoteAddress },
      }) as unknown as http.IncomingMessage;

    assert.equal(resolveClientIpFromIncomingMessage(makeMockReq(undefined), trustFn), '10.0.0.1');
    assert.equal(resolveClientIpFromIncomingMessage(makeMockReq(''), trustFn), '10.0.0.1');
    assert.equal(resolveClientIpFromIncomingMessage(makeMockReq('garbage'), trustFn), '10.0.0.1');
    assert.equal(resolveClientIpFromIncomingMessage(makeMockReq('1.1.1.1, garbage'), trustFn), '10.0.0.1');
    assert.equal(
      resolveClientIpFromIncomingMessage(makeMockReq('garbage, 203.0.113.50'), trustFn),
      '203.0.113.50',
    );
    assert.equal(
      resolveClientIpFromIncomingMessage(makeMockReq(['1.1.1.1', '2.2.2.2, ::ffff:203.0.113.88']), trustFn),
      '203.0.113.88',
    );
    assert.equal(
      resolveClientIpFromIncomingMessage(makeMockReq('1.1.1.1, 203.0.113.50'), false),
      '10.0.0.1',
    );
  } finally {
    await h.close();
  }
});

test('HIGH-1.4: Production HTTPS detection uses trusted proxy signal and rejects untrusted or spoofed X-Forwarded-Proto', async () => {
  // Case A: Production behind Cloud Run (trust proxy = 1)
  const cloudRunProd = await createHardeningServer({
    trustProxy: 1,
    nodeEnv: 'production',
  });
  try {
    // Missing X-Forwarded-Proto -> 403 HTTPS_REQUIRED
    const noProto = await fetch(`${cloudRunProd.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(noProto.status, 403);

    // X-Forwarded-Proto: http -> 403 HTTPS_REQUIRED
    const httpProto = await fetch(`${cloudRunProd.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'http' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(httpProto.status, 403);

    // Spoofed client "https" + proxy-appended "http" -> 403 HTTPS_REQUIRED
    const spoofedMultiProto = await fetch(`${cloudRunProd.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https, http' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(spoofedMultiProto.status, 403);

    // Legitimate Cloud Run HTTPS termination -> 200 OK with Secure cookie
    const validHttps = await fetch(`${cloudRunProd.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(validHttps.status, 200);
    const cookieHeader = validHttps.headers.get('set-cookie') ?? '';
    assert.ok(cookieHeader.includes('Secure'));
    assert.ok(cookieHeader.includes('SameSite=None'));
  } finally {
    await cloudRunProd.close();
  }

  // Case B: Production WITHOUT a trusted proxy (trust proxy = false)
  // Arbitrary client-supplied X-Forwarded-Proto: https MUST be rejected!
  const directProd = await createHardeningServer({
    trustProxy: false,
    nodeEnv: 'production',
  });
  try {
    const forgedHttps = await fetch(`${directProd.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(forgedHttps.status, 403);
    const body = (await forgedHttps.json()) as { code: string };
    assert.equal(body.code, 'HTTPS_REQUIRED');
  } finally {
    await directProd.close();
  }
});

test('HIGH-1.5: WebSocket upgrade IP resolution blocks spoofed leftmost X-Forwarded-For rate-limit bypass', async () => {
  const h = await createHardeningServer({
    trustProxy: 1,
    pairRateLimit: { maxAttempts: 3, windowMs: 60_000 },
  });
  try {
    // Open 4 separate WebSocket connections where attacker changes leftmost XFF each time,
    // while Cloud Run appends the real client IP (198.51.100.42) at the rightmost position.
    for (let i = 1; i <= 3; i++) {
      const ws = await openWs(h.wsUrl, {
        headers: { 'X-Forwarded-For': `10.0.${i}.1, 198.51.100.42` },
      });
      const replyP = waitForNextMessage(ws);
      ws.send(
        JSON.stringify(
          makeEnvelope('PAIR_REQUEST', {
            pairingCode: 'BAD0-CODE-1234',
            deviceId: `win-spoof-0${i}`,
            deviceName: 'Spoof Attempt',
            clientVersion: '1.0.0',
          }),
        ),
      );
      const reply = await replyP;
      assert.equal(reply.type, 'PAIR_REJECTED');
      assert.equal(reply.payload.reason, 'INVALID_PAIRING_CODE');
      ws.close();
    }

    // 4th attempt with yet another spoofed leftmost XFF MUST be RATE_LIMITED
    const wsBlocked = await openWs(h.wsUrl, {
      headers: { 'X-Forwarded-For': '172.16.99.99, 198.51.100.42' },
    });
    const blockedP = waitForNextMessage(wsBlocked);
    wsBlocked.send(
      JSON.stringify(
        makeEnvelope('PAIR_REQUEST', {
          pairingCode: 'BAD0-CODE-1234',
          deviceId: 'win-spoof-04',
          deviceName: 'Spoof Attempt',
          clientVersion: '1.0.0',
        }),
      ),
    );
    const blocked = await blockedP;
    assert.equal(blocked.type, 'PAIR_REJECTED');
    assert.equal(blocked.payload.reason, 'RATE_LIMITED');
    wsBlocked.close();
  } finally {
    await h.close();
  }
});

// ============================================================================
// HIGH-3 SECURITY TESTS: HEARTBEAT / REVOCATION RACE & FIELD-ONLY UPDATES
// ============================================================================

/**
 * Deterministic in-memory Firestore REST v1 mock that implements real
 * `updateMask.fieldPaths` semantics and supports deterministic mid-flight
 * interception between GET and PATCH to reproduce the exact race window.
 */
class MockFirestoreRestBackend {
  public docs = new Map<string, Record<string, unknown>>();
  public patchLog: Array<{
    url: string;
    method: string;
    updateMaskFieldPaths: string[];
    currentDocumentExists: string | null;
    bodyFields: string[];
  }> = [];
  public onBeforeHeartbeatPatch: (() => Promise<void>) | null = null;

  private encodeValue(v: unknown): Record<string, unknown> {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') {
      return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    }
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) {
      return { arrayValue: { values: v.map((item) => this.encodeValue(item)) } };
    }
    const fields: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val !== undefined) fields[k] = this.encodeValue(val);
    }
    return { mapValue: { fields } };
  }

  private decodeValue(val: Record<string, unknown>): unknown {
    if ('nullValue' in val) return null;
    if ('booleanValue' in val) return val.booleanValue;
    if ('integerValue' in val) return Number(val.integerValue);
    if ('doubleValue' in val) return val.doubleValue;
    if ('stringValue' in val) return val.stringValue;
    if ('timestampValue' in val) return val.timestampValue;
    if ('arrayValue' in val) {
      const arr = (val.arrayValue as { values?: Array<Record<string, unknown>> }).values ?? [];
      return arr.map((x) => this.decodeValue(x));
    }
    if ('mapValue' in val) {
      const out: Record<string, unknown> = {};
      const f = (val.mapValue as { fields?: Record<string, Record<string, unknown>> }).fields ?? {};
      for (const [k, v] of Object.entries(f)) out[k] = this.decodeValue(v);
      return out;
    }
    return undefined;
  }

  private versionCounter = 0;
  private docVersions = new Map<string, string>();

  private nextUpdateTime(): string {
    this.versionCounter += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, 0, this.versionCounter)).toISOString();
  }

  private encodeDoc(docPath: string, obj: Record<string, unknown>) {
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) fields[k] = this.encodeValue(v);
    }
    return {
      name: docPath,
      fields,
      updateTime: this.docVersions.get(docPath) ?? this.nextUpdateTime(),
    };
  }

  public createFetch(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      // Metadata token mock
      if (urlStr.includes('metadata.google.internal')) {
        return new Response(JSON.stringify({ access_token: 'mock-firestore-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const parsedUrl = new URL(urlStr);

      if (method === 'POST' && parsedUrl.pathname.endsWith('/documents:commit')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          writes?: Array<{
            update?: { name: string; fields?: Record<string, Record<string, unknown>> };
            currentDocument?: { exists?: boolean; updateTime?: string };
          }>;
        };
        for (const write of body.writes ?? []) {
          if (!write.update) continue;
          const m = write.update.name.match(/\/documents\/(.+)$/);
          assert.ok(m, `Unexpected commit doc name: ${write.update.name}`);
          const docKey = decodeURIComponent(m[1]);
          const existing = this.docs.get(docKey);
          const existingTime = this.docVersions.get(docKey);

          if (write.currentDocument?.exists === false && existing) {
            return new Response(
              JSON.stringify({ error: { code: 409, status: 'ALREADY_EXISTS', message: 'Document exists' } }),
              { status: 409, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (write.currentDocument?.exists === true && !existing) {
            return new Response(
              JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Not found' } }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (
            write.currentDocument?.updateTime &&
            (!existing || existingTime !== write.currentDocument.updateTime)
          ) {
            return new Response(
              JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'UpdateTime mismatch' } }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          }

          const decodedIncoming: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(write.update.fields ?? {})) {
            decodedIncoming[k] = this.decodeValue(v);
          }
          this.docs.set(docKey, decodedIncoming);
          this.docVersions.set(docKey, this.nextUpdateTime());
        }
        return new Response(JSON.stringify({ writeResults: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const docMatch = parsedUrl.pathname.match(/\/documents\/(.+)$/);
      assert.ok(docMatch, `Unexpected Firestore mock URL: ${urlStr}`);
      const docKey = decodeURIComponent(docMatch[1]);

      if (method === 'GET') {
        const existing = this.docs.get(docKey);
        if (!existing) {
          return new Response(JSON.stringify({ error: { code: 404, message: 'Not found' } }), { status: 404 });
        }
        return new Response(JSON.stringify(this.encodeDoc(docKey, existing)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (method === 'PATCH') {
        const maskPaths = parsedUrl.searchParams.getAll('updateMask.fieldPaths');
        const currentDocExists = parsedUrl.searchParams.get('currentDocument.exists');
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          fields?: Record<string, Record<string, unknown>>;
        };
        const bodyFields = Object.keys(body.fields ?? {});

        if (maskPaths.length === 1 && maskPaths[0] === 'lastSeenAt' && this.onBeforeHeartbeatPatch) {
          await this.onBeforeHeartbeatPatch();
        }

        this.patchLog.push({
          url: urlStr,
          method,
          updateMaskFieldPaths: maskPaths,
          currentDocumentExists: currentDocExists,
          bodyFields,
        });

        const existing = this.docs.get(docKey);
        if (currentDocExists === 'true' && !existing) {
          return new Response(JSON.stringify({ error: { code: 404, message: 'NOT_FOUND' } }), { status: 404 });
        }

        const decodedIncoming: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(body.fields ?? {})) {
          decodedIncoming[k] = this.decodeValue(v);
        }

        let nextDoc: Record<string, unknown>;
        if (maskPaths.length > 0) {
          // True Firestore updateMask semantics: update ONLY the masked fieldPaths
          nextDoc = { ...(existing ?? {}) };
          for (const fieldPath of maskPaths) {
            if (fieldPath in decodedIncoming) {
              nextDoc[fieldPath] = decodedIncoming[fieldPath];
            }
          }
        } else {
          // Full document replacement (upsert)
          nextDoc = decodedIncoming;
        }

        this.docs.set(docKey, nextDoc);
        this.docVersions.set(docKey, this.nextUpdateTime());
        return new Response(JSON.stringify(this.encodeDoc(docKey, nextDoc)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (method === 'DELETE') {
        this.docs.delete(docKey);
        this.docVersions.delete(docKey);
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('Method Not Allowed', { status: 405 });
    }) as typeof fetch;
  }
}

function makeAuthorizedDevice(overrides?: Partial<CompanionDeviceRecord>): {
  rawCredential: string;
  record: CompanionDeviceRecord;
} {
  const rawCredential = `evo_dev_${crypto.randomBytes(24).toString('base64url')}`;
  const verifier = createCredentialVerifier(rawCredential);
  return {
    rawCredential,
    record: {
      deviceId: 'win-race-device-01',
      ownerId: 'owner-sec',
      deviceName: 'Owner Workstation',
      clientVersion: '1.0.0',
      platform: 'windows',
      capabilities: ['connection_status'],
      credentialVerifier: verifier,
      pairingStatus: 'authorized',
      connectionStatus: 'connected',
      pairedAt: '2026-01-01T00:00:00.000Z',
      lastConnectedAt: '2026-01-01T00:00:01.000Z',
      lastSeenAt: '2026-01-01T00:00:01.000Z',
      ...(overrides ?? {}),
    },
  };
}

test('HIGH-3.1: Firestore store updateDeviceHeartbeat uses PATCH updateMask.fieldPaths=lastSeenAt only, validates ownership, and rejects missing/revoked devices', async () => {
  const mockBackend = new MockFirestoreRestBackend();
  const fsStore = new FirestoreCompanionStore({
    projectId: 'evo-test-project',
    serviceAccount: null,
    fetchFn: mockBackend.createFetch(),
  });

  const { record } = makeAuthorizedDevice();
  await fsStore.upsertDevice(record);
  mockBackend.patchLog = [];

  // 1. Normal authorized-device heartbeat updates ONLY lastSeenAt
  const ok = await fsStore.updateDeviceHeartbeat(
    record.deviceId,
    record.ownerId,
    '2026-01-01T00:05:00.000Z',
  );
  assert.equal(ok, true);
  assert.equal(mockBackend.patchLog.length, 1);
  assert.equal(mockBackend.patchLog[0].method, 'PATCH');
  assert.deepEqual(mockBackend.patchLog[0].updateMaskFieldPaths, ['lastSeenAt']);
  assert.equal(mockBackend.patchLog[0].currentDocumentExists, 'true');
  assert.deepEqual(mockBackend.patchLog[0].bodyFields, ['lastSeenAt']);

  const afterNormal = await fsStore.getDevice(record.deviceId);
  assert.equal(afterNormal?.lastSeenAt, '2026-01-01T00:05:00.000Z');
  assert.equal(afterNormal?.pairingStatus, 'authorized');
  assert.equal(afterNormal?.credentialVerifier, record.credentialVerifier);
  assert.equal(afterNormal?.ownerId, record.ownerId);

  // 2. Wrong ownerId is rejected without issuing PATCH
  mockBackend.patchLog = [];
  const wrongOwner = await fsStore.updateDeviceHeartbeat(
    record.deviceId,
    'attacker-owner',
    '2026-01-01T00:06:00.000Z',
  );
  assert.equal(wrongOwner, false);
  assert.equal(mockBackend.patchLog.length, 0);

  // 3. Missing device is rejected without issuing PATCH
  const missing = await fsStore.updateDeviceHeartbeat(
    'nonexistent-device',
    record.ownerId,
    '2026-01-01T00:06:00.000Z',
  );
  assert.equal(missing, false);
  assert.equal(mockBackend.patchLog.length, 0);

  // 4. Revoked device heartbeat is rejected without issuing PATCH
  await fsStore.upsertDevice({
    ...record,
    pairingStatus: 'revoked',
    revokedAt: '2026-01-01T00:07:00.000Z',
    revokedBy: record.ownerId,
  });
  mockBackend.patchLog = [];
  const revokedResult = await fsStore.updateDeviceHeartbeat(
    record.deviceId,
    record.ownerId,
    '2026-01-01T00:08:00.000Z',
  );
  assert.equal(revokedResult, false);
  assert.equal(mockBackend.patchLog.length, 0);

  const stillRevoked = await fsStore.getDevice(record.deviceId);
  assert.equal(stillRevoked?.pairingStatus, 'revoked');
  assert.equal(stillRevoked?.revokedAt, '2026-01-01T00:07:00.000Z');
  assert.equal(stillRevoked?.credentialVerifier, record.credentialVerifier);
  assert.equal(stillRevoked?.ownerId, record.ownerId);
});

test('HIGH-3.2: Deterministic concurrent heartbeat vs revocation in Firestore mock CANNOT restore pairingStatus or alter verifier/ownerId', async () => {
  const mockBackend = new MockFirestoreRestBackend();
  const fsStore = new FirestoreCompanionStore({
    projectId: 'evo-test-project',
    serviceAccount: null,
    fetchFn: mockBackend.createFetch(),
  });

  const { record } = makeAuthorizedDevice();
  await fsStore.upsertDevice(record);
  mockBackend.patchLog = [];

  // Deterministic barrier: pause heartbeat AFTER it reads authorized status,
  // right BEFORE it sends its Firestore PATCH!
  const heartbeatReachedPatch = createDeferred<void>();
  const allowHeartbeatPatchToProceed = createDeferred<void>();

  mockBackend.onBeforeHeartbeatPatch = async () => {
    heartbeatReachedPatch.resolve();
    await allowHeartbeatPatchToProceed.promise;
  };

  // Start concurrent heartbeat
  const heartbeatPromise = fsStore.updateDeviceHeartbeat(
    record.deviceId,
    record.ownerId,
    '2026-01-01T00:10:00.000Z',
  );

  // Wait deterministically until heartbeat has read the authorized doc and paused pre-PATCH
  await heartbeatReachedPatch.promise;

  // Owner revokes the device while heartbeat is mid-flight!
  const revokedAt = '2026-01-01T00:09:59.000Z';
  await fsStore.upsertDevice({
    ...record,
    pairingStatus: 'revoked',
    connectionStatus: 'disconnected',
    revokedAt,
    revokedBy: record.ownerId,
    lastDisconnectedAt: revokedAt,
  });

  // Release the paused heartbeat PATCH to execute against the now-revoked document
  allowHeartbeatPatchToProceed.resolve();
  const heartbeatOutcome = await heartbeatPromise;

  // Heartbeat MUST detect the concurrent revocation from Firestore's returned doc and return false
  assert.equal(heartbeatOutcome, false);

  // Verify the PATCH only targeted lastSeenAt
  const hbPatch = mockBackend.patchLog.find(
    (entry) => entry.updateMaskFieldPaths.length === 1 && entry.updateMaskFieldPaths[0] === 'lastSeenAt',
  );
  assert.ok(hbPatch, 'Expected field-masked heartbeat PATCH');
  assert.deepEqual(hbPatch.bodyFields, ['lastSeenAt']);

  // Verify authoritative revocation and all sensitive fields remain completely intact!
  const finalDoc = await fsStore.getDevice(record.deviceId);
  assert.ok(finalDoc);
  assert.equal(finalDoc.pairingStatus, 'revoked', 'Heartbeat must NEVER restore pairingStatus');
  assert.equal(finalDoc.connectionStatus, 'disconnected');
  assert.equal(finalDoc.revokedAt, revokedAt);
  assert.equal(finalDoc.revokedBy, record.ownerId);
  assert.equal(finalDoc.credentialVerifier, record.credentialVerifier);
  assert.equal(finalDoc.ownerId, record.ownerId);
});

test('HIGH-3.3: Deterministic end-to-end relay race across HEARTBEAT, HEARTBEAT_ACK, and DEVICE_STATUS never revives revoked device', async () => {
  for (const messageType of ['HEARTBEAT', 'HEARTBEAT_ACK', 'DEVICE_STATUS'] as const) {
    const mockBackend = new MockFirestoreRestBackend();
    const fsStore = new FirestoreCompanionStore({
      projectId: 'evo-test-project',
      serviceAccount: null,
      fetchFn: mockBackend.createFetch(),
    });
    const { rawCredential, record } = makeAuthorizedDevice({
      deviceId: `win-race-${messageType.toLowerCase()}`,
    });
    await fsStore.upsertDevice(record);

    const h = await createHardeningServer({ store: fsStore });
    try {
      const ws = await openWs(h.wsUrl);
      const authP = waitForNextMessage(ws);
      ws.send(
        JSON.stringify(
          makeEnvelope('DEVICE_HELLO', {
            deviceId: record.deviceId,
            deviceCredential: rawCredential,
          }),
        ),
      );
      const authMsg = await authP;
      assert.equal(authMsg.type, 'DEVICE_AUTHENTICATED');

      // Set deterministic barrier on the heartbeat PATCH triggered by the incoming WS message
      const reachedPatch = createDeferred<void>();
      const releasePatch = createDeferred<void>();
      mockBackend.onBeforeHeartbeatPatch = async () => {
        reachedPatch.resolve();
        await releasePatch.promise;
      };

      const disconnectP = waitForNextMessage(ws);
      const closeP = waitForClose(ws);

      // Device sends HEARTBEAT / HEARTBEAT_ACK / DEVICE_STATUS
      ws.send(
        JSON.stringify(
          makeEnvelope(
            messageType,
            messageType === 'DEVICE_STATUS' ? { deviceName: 'Renamed During Race' } : {},
          ),
        ),
      );

      // Wait until the relay's heartbeat handler has read the authorized doc and paused pre-PATCH
      await reachedPatch.promise;

      // Owner revokes the device concurrently
      await h.relay.revokeDevice(record.ownerId, record.deviceId);

      // Release the in-flight heartbeat PATCH
      releasePatch.resolve();

      const discMsg = await disconnectP;
      assert.equal(discMsg.type, 'DISCONNECT');
      assert.equal(discMsg.payload.reason, 'DEVICE_REVOKED');
      const closed = await closeP;
      assert.equal(closed.code, 4003);

      // Give microtask queue a tick to ensure any post-PATCH continuation has finished
      await new Promise((r) => setImmediate(r));

      const persisted = await fsStore.getDevice(record.deviceId);
      assert.ok(persisted);
      assert.equal(
        persisted.pairingStatus,
        'revoked',
        `${messageType} concurrent with revocation must never restore pairingStatus`,
      );
      assert.equal(persisted.credentialVerifier, record.credentialVerifier);
      assert.equal(persisted.ownerId, record.ownerId);
      assert.ok(persisted.revokedAt);
      assert.equal(persisted.revokedBy, record.ownerId);
    } finally {
      await h.close();
    }
  }
});

test('HIGH-3.4: FileBackedDevCompanionStore performs safe field-only updateDeviceHeartbeat and protects revocation/ownership/verifier', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-devstore-hb-'));
  const storeFile = path.join(tmpDir, 'store.json');
  try {
    const store = new FileBackedDevCompanionStore(storeFile);
    const { record } = makeAuthorizedDevice();
    await store.upsertDevice(record);

    // Authorized heartbeat updates ONLY lastSeenAt
    const ok = await store.updateDeviceHeartbeat(
      record.deviceId,
      record.ownerId,
      '2026-01-01T01:00:00.000Z',
    );
    assert.equal(ok, true);
    const afterOk = await store.getDevice(record.deviceId);
    assert.deepEqual(afterOk, {
      ...record,
      lastSeenAt: '2026-01-01T01:00:00.000Z',
    });

    // Wrong owner rejected
    const wrongOwner = await store.updateDeviceHeartbeat(
      record.deviceId,
      'other-owner',
      '2026-01-01T02:00:00.000Z',
    );
    assert.equal(wrongOwner, false);
    assert.equal((await store.getDevice(record.deviceId))?.lastSeenAt, '2026-01-01T01:00:00.000Z');

    // Revoke device, then attempt heartbeat
    await store.upsertDevice({
      ...record,
      pairingStatus: 'revoked',
      connectionStatus: 'disconnected',
      revokedAt: '2026-01-01T01:30:00.000Z',
      revokedBy: record.ownerId,
    });
    const afterRevokeAttempt = await store.updateDeviceHeartbeat(
      record.deviceId,
      record.ownerId,
      '2026-01-01T03:00:00.000Z',
    );
    assert.equal(afterRevokeAttempt, false);

    // Reload fresh from disk to confirm persisted state
    const reloaded = new FileBackedDevCompanionStore(storeFile);
    const persisted = await reloaded.getDevice(record.deviceId);
    assert.equal(persisted?.pairingStatus, 'revoked');
    assert.equal(persisted?.credentialVerifier, record.credentialVerifier);
    assert.equal(persisted?.ownerId, record.ownerId);
    assert.equal(persisted?.revokedAt, '2026-01-01T01:30:00.000Z');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// HIGH-6 SECURITY TESTS: REJECT INVALID WEBSOCKET UPGRADE PATHS
// ============================================================================

async function sendRawUpgradeRequest(
  port: number,
  rawPath: string,
  extraHeaders: string[] = [],
): Promise<{ statusLine: string; closedImmediately: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const key = crypto.randomBytes(16).toString('base64');
      const lines = [
        `GET ${rawPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...extraHeaders,
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });

    let responseData = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Socket remained open on invalid upgrade path: ${rawPath}`));
    }, 1500);

    socket.on('data', (chunk) => {
      responseData += chunk.toString('utf-8');
    });
    socket.on('close', () => {
      clearTimeout(timer);
      const statusLine = responseData.split('\r\n')[0] ?? '';
      resolve({ statusLine, closedImmediately: true });
    });
    socket.on('error', () => {
      clearTimeout(timer);
      const statusLine = responseData.split('\r\n')[0] ?? '';
      resolve({ statusLine, closedImmediately: true });
    });
  });
}

test('HIGH-6.1: Production upgrade handler allows /ws/live and /ws/companion and immediately rejects all unknown paths (including vite-hmr)', async () => {
  const h = await createHardeningServer({ nodeEnv: 'production', disableHmr: false });
  try {
    // /ws/live remains functional (with query params)
    const { ws: liveWs, message: liveMsg } = await openWsAndWaitFirstMessage(
      `${h.liveWsUrl}?voice=en-in-commercial-6&lang=gu`,
    );
    assert.equal(liveMsg.type, 'live_ok');
    liveWs.close();

    // /ws/companion remains functional
    const compWs = await openWs(h.wsUrl);
    const errP = waitForNextMessage(compWs);
    compWs.send('invalid-json');
    const errMsg = await errP;
    assert.equal(errMsg.type, 'ERROR');
    assert.equal(errMsg.payload.code, 'INVALID_JSON');
    compWs.close();

    // Unknown and invalid paths are rejected immediately with HTTP 404 and closed socket
    const invalidPaths = [
      '/ws/unknown',
      '/',
      '/admin',
      '/ws/live/extra',
      '/ws/companion/extra',
      '/ws/live2',
      '//evil.com/ws/live',
    ];
    for (const invalidPath of invalidPaths) {
      const res = await sendRawUpgradeRequest(h.port, invalidPath);
      assert.equal(res.closedImmediately, true, `${invalidPath} must close immediately`);
      assert.ok(
        res.statusLine.startsWith('HTTP/1.1 404'),
        `${invalidPath} expected 404, got ${JSON.stringify(res.statusLine)}`,
      );
    }

    // Production MUST also reject vite-hmr upgrades on /
    const prodHmr = await sendRawUpgradeRequest(h.port, '/', [
      'Sec-WebSocket-Protocol: vite-hmr',
    ]);
    assert.equal(prodHmr.closedImmediately, true);
    assert.ok(prodHmr.statusLine.startsWith('HTTP/1.1 404'));
  } finally {
    await h.close();
  }
});

test('HIGH-6.2: Development upgrade handler preserves Vite HMR while rejecting unknown paths and non-HMR root upgrades', async () => {
  // Mode A: Development with Vite HMR enabled (disableHmr = false)
  const devHmr = await createHardeningServer({
    nodeEnv: 'development',
    disableHmr: false,
    attachViteHmrMock: true,
  });
  try {
    // Legitimate Vite HMR connection on / with sec-websocket-protocol: vite-hmr works
    const { ws: hmrWs, message: hmrMsg } = await openWsAndWaitFirstMessage(
      `ws://127.0.0.1:${devHmr.port}/`,
      { protocols: 'vite-hmr' },
    );
    assert.equal(hmrMsg.type, 'vite_hmr_connected');
    hmrWs.close();

    // Root path WITHOUT vite-hmr protocol is rejected immediately
    const rootNoProto = await sendRawUpgradeRequest(devHmr.port, '/');
    assert.equal(rootNoProto.closedImmediately, true);
    assert.ok(rootNoProto.statusLine.startsWith('HTTP/1.1 404'));

    // Arbitrary path WITH vite-hmr protocol is rejected immediately
    const arbitraryWithProto = await sendRawUpgradeRequest(devHmr.port, '/ws/arbitrary', [
      'Sec-WebSocket-Protocol: vite-hmr',
    ]);
    assert.equal(arbitraryWithProto.closedImmediately, true);
    assert.ok(arbitraryWithProto.statusLine.startsWith('HTTP/1.1 404'));
  } finally {
    await devHmr.close();
  }

  // Mode B: Development with DISABLE_HMR=true (noop HMR endpoint)
  const devNoop = await createHardeningServer({
    nodeEnv: 'development',
    disableHmr: true,
  });
  try {
    const { ws: noopWs, message: noopMsg } = await openWsAndWaitFirstMessage(
      `ws://127.0.0.1:${devNoop.port}/`,
      { protocols: 'vite-hmr' },
    );
    assert.equal(noopMsg.type, 'connected');
    noopWs.close();

    const unknown = await sendRawUpgradeRequest(devNoop.port, '/ws/bogus');
    assert.equal(unknown.closedImmediately, true);
    assert.ok(unknown.statusLine.startsWith('HTTP/1.1 404'));
  } finally {
    await devNoop.close();
  }
});

test('HIGH-6.3: server.ts wires createServerUpgradeHandler directly onto server.on("upgrade")', () => {
  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf-8');
  assert.ok(
    serverSource.includes("import { createServerUpgradeHandler } from './server/wsUpgrade.ts'"),
    'server.ts must import createServerUpgradeHandler',
  );
  assert.ok(
    serverSource.includes('createServerUpgradeHandler({'),
    'server.ts must attach createServerUpgradeHandler to server.on("upgrade")',
  );
});
