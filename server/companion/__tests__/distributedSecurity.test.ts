import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { WebSocket } from 'ws';
import {
  COMPANION_SESSION_COOKIE,
  COMPANION_SESSION_TTL_MS,
  CompanionAuthController,
  getCompanionAuthConfig,
  type TrustProxyConfig,
} from '../auth.ts';
import {
  hashRateLimitKey,
  hashSessionId,
  verifySessionToken,
} from '../crypto.ts';
import { DistributedRateLimiter, type RateLimitPolicy } from '../rateLimiter.ts';
import { CompanionRelayService } from '../relay.ts';
import { createCompanionAdminRouter } from '../routes.ts';
import {
  COL_PAIRING_CODES,
  COL_RATE_LIMITS,
  COL_REVOKED_SESSIONS,
  CompanionStorageUnavailableError,
  createCompanionStore,
  FileBackedDevCompanionStore,
  FirestoreCompanionStore,
  UnconfiguredCompanionStore,
} from '../store.ts';
import {
  COMPANION_PROTOCOL_VERSION,
  COMPANION_WS_PATH,
  FIRESTORE_TTL_SAFETY_BUFFER_MS,
  type CompanionEnvelope,
  type CompanionStore,
} from '../types.ts';

/**
 * NOTE ON TEST ENVIRONMENT:
 * These tests use a deterministic in-process SharedMockFirestoreBackend simulating
 * the Google Cloud Firestore REST v1 API (including strict updateTime/exists
 * preconditions, FAILED_PRECONDITION/ABORTED/ALREADY_EXISTS conflict codes,
 * non-conflict INVALID_ARGUMENT HTTP 400 responses, and timestampValue TTL fields).
 * They verify multi-instance and concurrency behavior deterministically without
 * claiming live provisioned Cloud Firestore execution.
 */

const TEST_ADMIN_PASSWORD = 'Owner-B2-Distributed-Password!';
const TEST_SESSION_SECRET = '9876543210fedcba9876543210fedcba9876543210fedcba';
const TEST_OWNER_ID = 'owner-b2';

interface StoredMockDoc {
  rawFields: Record<string, Record<string, unknown>>;
  decoded: Record<string, unknown>;
  updateTime: string;
}

class SharedMockFirestoreBackend {
  public docs = new Map<string, StoredMockDoc>();
  public unavailable = false;
  public networkFailure = false;
  public injectedCommitErrors: Array<{ status: number; grpcStatus?: string; message?: string }> = [];
  public onBeforeCommit: ((docKey: string) => Promise<void>) | null = null;
  public commitCalls = 0;
  public getCalls = 0;

  private versionCounter = 0;

  private nextUpdateTime(): string {
    this.versionCounter += 1;
    const ms = Date.UTC(2026, 6, 1, 0, 0, 0) + this.versionCounter * 10;
    return new Date(ms).toISOString();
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

  private decodeFields(fields: Record<string, Record<string, unknown>>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = this.decodeValue(v);
    }
    return out;
  }

  public createFetch(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (urlStr.includes('metadata.google.internal')) {
        return new Response(
          JSON.stringify({ access_token: 'mock-shared-firestore-token', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (this.networkFailure) {
        throw new Error('ECONNREFUSED simulated Firestore outage');
      }

      if (this.unavailable) {
        return new Response(
          JSON.stringify({
            error: { code: 503, status: 'UNAVAILABLE', message: 'Firestore temporarily unavailable' },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const parsedUrl = new URL(urlStr);

      // Health check list collection (e.g. /documents/evo_companion_devices?pageSize=1)
      if (method === 'GET' && parsedUrl.searchParams.has('pageSize')) {
        return new Response(JSON.stringify({ documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Atomic :commit endpoint
      if (method === 'POST' && parsedUrl.pathname.endsWith('/documents:commit')) {
        this.commitCalls += 1;

        const injected = this.injectedCommitErrors.shift();
        if (injected) {
          return new Response(
            JSON.stringify({
              error: {
                code: injected.status,
                ...(injected.grpcStatus ? { status: injected.grpcStatus } : {}),
                message: injected.message ?? 'Injected Firestore error',
              },
            }),
            { status: injected.status, headers: { 'Content-Type': 'application/json' } },
          );
        }

        const body = JSON.parse(String(init?.body ?? '{}')) as {
          writes?: Array<{
            update?: { name: string; fields?: Record<string, Record<string, unknown>> };
            currentDocument?: { exists?: boolean; updateTime?: string };
          }>;
        };

        const writes = body.writes ?? [];
        for (const write of writes) {
          if (!write.update) continue;
          const m = write.update.name.match(/\/documents\/(.+)$/);
          assert.ok(m, `Invalid Firestore document name in commit: ${write.update.name}`);
          const docKey = decodeURIComponent(m[1]);

          if (this.onBeforeCommit) {
            await this.onBeforeCommit(docKey);
          }

          const existing = this.docs.get(docKey);
          const pre = write.currentDocument;

          if (pre?.exists === false && existing) {
            return new Response(
              JSON.stringify({
                error: { code: 409, status: 'ALREADY_EXISTS', message: 'Document already exists' },
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (pre?.exists === true && !existing) {
            return new Response(
              JSON.stringify({
                error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Document missing' },
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (pre?.updateTime && (!existing || existing.updateTime !== pre.updateTime)) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 400,
                  status: 'FAILED_PRECONDITION',
                  message: 'Document updateTime mismatch',
                },
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          }

          const rawFields = write.update.fields ?? {};
          const nextTime = this.nextUpdateTime();
          this.docs.set(docKey, {
            rawFields,
            decoded: this.decodeFields(rawFields),
            updateTime: nextTime,
          });
        }

        return new Response(JSON.stringify({ writeResults: [{ updateTime: this.nextUpdateTime() }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Structured query :runQuery endpoint
      if (method === 'POST' && parsedUrl.pathname.endsWith('/documents:runQuery')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          structuredQuery?: {
            from?: Array<{ collectionId: string }>;
            where?: {
              fieldFilter?: {
                field?: { fieldPath: string };
                value?: { stringValue?: string };
              };
            };
          };
        };
        const col = body.structuredQuery?.from?.[0]?.collectionId ?? '';
        const fieldPath = body.structuredQuery?.where?.fieldFilter?.field?.fieldPath ?? '';
        const targetVal = body.structuredQuery?.where?.fieldFilter?.value?.stringValue;
        const rows: Array<{ document?: Record<string, unknown> }> = [];
        for (const [docKey, entry] of this.docs.entries()) {
          if (!docKey.startsWith(`${col}/`)) continue;
          if (fieldPath && entry.decoded[fieldPath] !== targetVal) continue;
          rows.push({
            document: {
              name: `projects/evo-b2-test/databases/(default)/documents/${docKey}`,
              fields: entry.rawFields,
              updateTime: entry.updateTime,
            },
          });
        }
        return new Response(JSON.stringify(rows.length > 0 ? rows : [{}]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const docMatch = parsedUrl.pathname.match(/\/documents\/(.+)$/);
      assert.ok(docMatch, `Unexpected Firestore mock URL: ${urlStr}`);
      const docKey = decodeURIComponent(docMatch[1]);

      if (method === 'GET') {
        this.getCalls += 1;
        const existing = this.docs.get(docKey);
        if (!existing) {
          return new Response(
            JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            name: `projects/evo-b2-test/databases/(default)/documents/${docKey}`,
            fields: existing.rawFields,
            updateTime: existing.updateTime,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          fields?: Record<string, Record<string, unknown>>;
        };
        const rawFields = body.fields ?? {};
        const nextTime = this.nextUpdateTime();
        this.docs.set(docKey, {
          rawFields,
          decoded: this.decodeFields(rawFields),
          updateTime: nextTime,
        });
        return new Response(
          JSON.stringify({
            name: `projects/evo-b2-test/databases/(default)/documents/${docKey}`,
            fields: rawFields,
            updateTime: nextTime,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'DELETE') {
        this.docs.delete(docKey);
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('Method Not Allowed', { status: 405 });
    }) as typeof fetch;
  }
}

interface ServiceInstance {
  baseUrl: string;
  wsUrl: string;
  store: CompanionStore;
  auth: CompanionAuthController;
  relay: CompanionRelayService;
  close: () => Promise<void>;
}

async function createServiceInstance(options: {
  backend: SharedMockFirestoreBackend;
  nowFn: () => number;
  loginRateLimit?: RateLimitPolicy;
  pairRateLimit?: RateLimitPolicy;
  authRateLimit?: RateLimitPolicy;
  maxRateLimitRetries?: number;
  retryBackoffBaseMs?: number;
  trustProxy?: boolean | number;
}): Promise<ServiceInstance> {
  const store = new FirestoreCompanionStore({
    projectId: 'evo-b2-test',
    databaseId: '(default)',
    serviceAccount: null,
    fetchFn: options.backend.createFetch(),
    maxRateLimitRetries: options.maxRateLimitRetries ?? 15,
    retryBackoffBaseMs: options.retryBackoffBaseMs ?? 2,
  });

  const authConfig = getCompanionAuthConfig({
    NODE_ENV: 'test',
    EVO_COMPANION_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
    EVO_COMPANION_SESSION_SECRET: TEST_SESSION_SECRET,
    EVO_COMPANION_OWNER_ID: TEST_OWNER_ID,
  });

  const auth = new CompanionAuthController({
    store,
    authConfig,
    loginRateLimit: options.loginRateLimit ?? { maxAttempts: 5, windowMs: 15 * 60 * 1000 },
    nowFn: options.nowFn,
  });

  const app = express();
  app.set('trust proxy', options.trustProxy ?? 1);
  app.use(express.json());

  const relay = new CompanionRelayService({
    store,
    pairingHashSecret: authConfig.sessionSecret,
    trustProxy: app.get('trust proxy fn') as TrustProxyConfig,
    pairRateLimit: options.pairRateLimit ?? { maxAttempts: 10, windowMs: 10 * 60 * 1000 },
    authRateLimit: options.authRateLimit ?? { maxAttempts: 15, windowMs: 10 * 60 * 1000 },
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 120_000,
    nowFn: options.nowFn,
  });

  app.use('/api/companion', createCompanionAdminRouter({ auth, relay, store }));

  const server = http.createServer(app);
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (url.pathname === COMPANION_WS_PATH) {
      relay.handleUpgrade(request, socket, head);
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}${COMPANION_WS_PATH}`,
    store,
    auth,
    relay,
    close: async () => {
      relay.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeEnvelope(
  type: string,
  payload: Record<string, unknown>,
  nowMs: number,
): Record<string, unknown> {
  return {
    protocolVersion: COMPANION_PROTOCOL_VERSION,
    type,
    messageId: crypto.randomUUID(),
    sentAt: new Date(nowMs).toISOString(),
    payload,
  };
}

async function openWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function waitForNextMessage(ws: WebSocket, timeoutMs = 3000): Promise<CompanionEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WS message timeout (${timeoutMs}ms)`)), timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString('utf-8')) as CompanionEnvelope);
    });
  });
}

async function loginAdmin(
  baseUrl: string,
  clientIp = '203.0.113.10',
): Promise<{ cookie: string; rawToken: string; csrfToken: string }> {
  const res = await fetch(`${baseUrl}/api/companion/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': clientIp,
    },
    body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200, `Expected login 200, got ${res.status}`);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, 'Missing Set-Cookie header on login');
  const cookie = setCookie.split(';')[0];
  const rawToken = decodeURIComponent(cookie.slice(`${COMPANION_SESSION_COOKIE}=`.length));
  const body = (await res.json()) as { authenticated: boolean; csrfToken: string };
  assert.equal(body.authenticated, true);
  assert.ok(body.csrfToken);
  return { cookie, rawToken, csrfToken: body.csrfToken };
}

// ============================================================================
// 1, 2, 3. PERSISTENT SESSION REVOCATION ACROSS TWO INSTANCES & RESTART
// ============================================================================

test('B2.1-3: Persistent session revocation works across Instance A -> Instance B and survives full service restart without storing raw sid', async () => {
  let now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const nowFn = () => now;
  const backend = new SharedMockFirestoreBackend();

  const instA = await createServiceInstance({ backend, nowFn });
  const instB = await createServiceInstance({ backend, nowFn });

  try {
    // 1. Instance A creates an admin session
    const { cookie, rawToken, csrfToken } = await loginAdmin(instA.baseUrl);
    const claims = verifySessionToken(rawToken, TEST_SESSION_SECRET, now);
    assert.ok(claims && claims.sid.length > 0);

    // 2. Instance B accepts the valid session
    const statusB1 = await fetch(`${instB.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(statusB1.status, 200);

    // 3. Instance A logs out and durably persists revocation
    const logoutA = await fetch(`${instA.baseUrl}/api/companion/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken },
    });
    assert.equal(logoutA.status, 200);
    const logoutBody = (await logoutA.json()) as { authenticated: boolean; revoked: boolean };
    assert.equal(logoutBody.authenticated, false);
    assert.equal(logoutBody.revoked, true);

    // Verify Firestore document uses hashed sid, owner association, and never stores raw sid
    const expectedHash = hashSessionId(claims.sid, TEST_SESSION_SECRET);
    const revDocKey = `${COL_REVOKED_SESSIONS}/${expectedHash}`;
    const storedRev = backend.docs.get(revDocKey);
    assert.ok(storedRev, 'Revocation record must exist in evo_companion_revoked_sessions');
    assert.equal(storedRev.decoded.sessionIdHash, expectedHash);
    assert.equal(storedRev.decoded.ownerId, TEST_OWNER_ID);
    assert.equal(storedRev.decoded.expiresAtMs, claims.exp);
    assert.equal(JSON.stringify(storedRev).includes(claims.sid), false, 'Raw sid must NEVER be stored');

    // 4. Instance B immediately rejects the revoked session
    const statusB2 = await fetch(`${instB.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(statusB2.status, 401);

    const sessionB = await fetch(`${instB.baseUrl}/api/companion/auth/session`, {
      headers: { Cookie: cookie },
    });
    assert.equal(sessionB.status, 200);
    const sessionBBody = (await sessionB.json()) as { authenticated: boolean };
    assert.equal(sessionBBody.authenticated, false);

    // 5. Full restart of both instances -> spin up fresh Instance C against same Firestore backend
    await instA.close();
    await instB.close();

    const instC = await createServiceInstance({ backend, nowFn });
    try {
      // 6. Previously revoked session remains rejected after restart
      const statusC = await fetch(`${instC.baseUrl}/api/companion/status`, {
        headers: { Cookie: cookie },
      });
      assert.equal(statusC.status, 401);
    } finally {
      await instC.close();
    }
  } finally {
    await instA.close().catch(() => undefined);
    await instB.close().catch(() => undefined);
  }
});

// ============================================================================
// 4. EXPIRED SESSION HANDLING (INDEPENDENT OF FIRESTORE TTL)
// ============================================================================

test('B2.4: Expired sessions are independently rejected by application logic regardless of Firestore TTL state', async () => {
  let now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const nowFn = () => now;
  const backend = new SharedMockFirestoreBackend();
  const inst = await createServiceInstance({ backend, nowFn });

  try {
    const { cookie } = await loginAdmin(inst.baseUrl);

    // Valid right before TTL expiry
    now += COMPANION_SESSION_TTL_MS - 1000;
    const beforeExpiry = await fetch(`${inst.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(beforeExpiry.status, 200);

    // Advance past COMPANION_SESSION_TTL_MS -> rejected with 401 without querying revocation doc
    now += 2000;
    const getsBefore = backend.getCalls;
    const afterExpiry = await fetch(`${inst.baseUrl}/api/companion/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(afterExpiry.status, 401);
    assert.equal(backend.getCalls, getsBefore, 'Expired token should be rejected before revocation lookup');
  } finally {
    await inst.close();
  }
});

// ============================================================================
// 5. FIRESTORE REVOCATION STORAGE FAILURE (FAIL CLOSED)
// ============================================================================

test('B2.5: Firestore revocation outage fails closed on all authenticated endpoints, keeps revoked sessions rejected, and never reports logout success', async () => {
  let now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const nowFn = () => now;
  const backend = new SharedMockFirestoreBackend();
  const instA = await createServiceInstance({ backend, nowFn });
  const instB = await createServiceInstance({ backend, nowFn });

  try {
    // Session 1: created and revoked before outage
    const s1 = await loginAdmin(instA.baseUrl, '203.0.113.21');
    const logoutS1 = await fetch(`${instA.baseUrl}/api/companion/auth/logout`, {
      method: 'POST',
      headers: { Cookie: s1.cookie, 'X-CSRF-Token': s1.csrfToken },
    });
    assert.equal(logoutS1.status, 200);

    // Session 2: valid active session before outage
    const s2 = await loginAdmin(instA.baseUrl, '203.0.113.22');
    const okBefore = await fetch(`${instB.baseUrl}/api/companion/status`, {
      headers: { Cookie: s2.cookie },
    });
    assert.equal(okBefore.status, 200);

    // Simulate Firestore outage
    backend.unavailable = true;

    // 1. Previously revoked session S1 MUST remain rejected (503 fail-closed, NEVER 200)
    const s1DuringOutage = await fetch(`${instB.baseUrl}/api/companion/status`, {
      headers: { Cookie: s1.cookie },
    });
    assert.equal(s1DuringOutage.status, 503);
    assert.equal(((await s1DuringOutage.json()) as { code: string }).code, 'STORAGE_UNAVAILABLE');

    // 2. Active session S2 MUST fail closed on protected routes and /auth/session
    const s2Status = await fetch(`${instB.baseUrl}/api/companion/status`, {
      headers: { Cookie: s2.cookie },
    });
    assert.equal(s2Status.status, 503);
    assert.equal(((await s2Status.json()) as { code: string }).code, 'STORAGE_UNAVAILABLE');

    const s2Code = await fetch(`${instB.baseUrl}/api/companion/pairing-codes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: s2.cookie,
        'X-CSRF-Token': s2.csrfToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(s2Code.status, 503);

    const s2Session = await fetch(`${instB.baseUrl}/api/companion/auth/session`, {
      headers: { Cookie: s2.cookie },
    });
    assert.equal(s2Session.status, 503);
    const s2SessionBody = (await s2Session.json()) as { authenticated: boolean; code: string };
    assert.equal(s2SessionBody.authenticated, false);
    assert.equal(s2SessionBody.code, 'STORAGE_UNAVAILABLE');

    // 3. Logout when Firestore write fails MUST NOT report success or clear cookie
    backend.unavailable = false;
    backend.injectedCommitErrors.push({
      status: 503,
      grpcStatus: 'UNAVAILABLE',
      message: 'Commit outage during logout',
    });
    const failedLogout = await fetch(`${instA.baseUrl}/api/companion/auth/logout`, {
      method: 'POST',
      headers: { Cookie: s2.cookie, 'X-CSRF-Token': s2.csrfToken },
    });
    assert.equal(failedLogout.status, 503);
    assert.equal(failedLogout.headers.get('set-cookie'), null, 'Failed logout must not clear cookie');
    assert.equal(((await failedLogout.json()) as { code: string }).code, 'STORAGE_UNAVAILABLE');
  } finally {
    await instA.close();
    await instB.close();
  }
});

// ============================================================================
// 6. DISTRIBUTED LOGIN RATE LIMITING ACROSS TWO INSTANCES & RESTART
// ============================================================================

test('B2.6: Distributed login rate limiting is shared across Instance A & Instance B, survives restart, and hides raw IP', async () => {
  let now = Date.UTC(2026, 6, 1, 14, 0, 0);
  const nowFn = () => now;
  const backend = new SharedMockFirestoreBackend();
  const policy: RateLimitPolicy = { maxAttempts: 4, windowMs: 15 * 60 * 1000 };

  const instA = await createServiceInstance({ backend, nowFn, loginRateLimit: policy });
  const instB = await createServiceInstance({ backend, nowFn, loginRateLimit: policy });
  const attackerIp = '198.51.100.77';

  try {
    // 2 failed attempts on Instance A
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${instA.baseUrl}/api/companion/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      assert.equal(r.status, 401);
    }

    // 3rd failed attempt on Instance B -> 401
    const r3 = await fetch(`${instB.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(r3.status, 401);

    // 4th failed attempt on Instance B hits configured maxAttempts (4) -> 429
    const r4 = await fetch(`${instB.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(r4.status, 429);
    assert.ok(Number(r4.headers.get('retry-after')) >= 1);

    // 5th attempt on Instance A (even with valid password!) -> still 429
    const r5 = await fetch(`${instA.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(r5.status, 429);

    // Verify raw IP is NEVER stored in Firestore rate-limit docs
    const keyHash = hashRateLimitKey('admin_login', attackerIp, TEST_SESSION_SECRET);
    const rlDoc = backend.docs.get(`${COL_RATE_LIMITS}/${keyHash}`);
    assert.ok(rlDoc, 'Expected keyed rate-limit document in evo_companion_rate_limits');
    assert.equal(JSON.stringify(rlDoc).includes(attackerIp), false, 'Raw IP must NEVER be stored');
    assert.equal(keyHash.includes(attackerIp), false, 'Doc ID must NEVER contain raw IP');

    // Restart both instances -> active window MUST persist
    await instA.close();
    await instB.close();

    const instC = await createServiceInstance({ backend, nowFn, loginRateLimit: policy });
    try {
      const afterRestart = await fetch(`${instC.baseUrl}/api/companion/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
        body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
      });
      assert.equal(afterRestart.status, 429);

      // Advance past window -> legitimate login now succeeds and resets bucket
      now += policy.windowMs + 1000;
      const afterWindow = await fetch(`${instC.baseUrl}/api/companion/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
        body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
      });
      assert.equal(afterWindow.status, 200);
    } finally {
      await instC.close();
    }
  } finally {
    await instA.close().catch(() => undefined);
    await instB.close().catch(() => undefined);
  }
});

// ============================================================================
// 7 & 8. DISTRIBUTED PAIRING & DEVICE AUTH RATE LIMITING ACROSS TWO INSTANCES
// ============================================================================

test('B2.7-8: Distributed pairing and device authentication rate limiting share state across two instances and persist across restart', async () => {
  let now = Date.UTC(2026, 6, 1, 15, 0, 0);
  const nowFn = () => now;
  const backend = new SharedMockFirestoreBackend();
  const policy: RateLimitPolicy = { maxAttempts: 3, windowMs: 10 * 60 * 1000 };

  const instA = await createServiceInstance({
    backend,
    nowFn,
    pairRateLimit: policy,
    authRateLimit: policy,
  });
  const instB = await createServiceInstance({
    backend,
    nowFn,
    pairRateLimit: policy,
    authRateLimit: policy,
  });
  const clientIp = '198.51.100.88';

  try {
    // --- Pairing attempts across A and B ---
    const sendBadPair = async (wsUrl: string, idx: number) => {
      const ws = await openWs(wsUrl, { 'X-Forwarded-For': clientIp });
      const msgP = waitForNextMessage(ws);
      ws.send(
        JSON.stringify(
          makeEnvelope(
            'PAIR_REQUEST',
            {
              pairingCode: 'BAD0-CODE-0000',
              deviceId: `win-dist-pair-${idx}`,
              deviceName: 'Dist PC',
              clientVersion: '1.0.0',
            },
            now,
          ),
        ),
      );
      const msg = await msgP;
      ws.close();
      return msg;
    };

    assert.equal((await sendBadPair(instA.wsUrl, 1)).payload.reason, 'INVALID_PAIRING_CODE');
    assert.equal((await sendBadPair(instB.wsUrl, 2)).payload.reason, 'INVALID_PAIRING_CODE');
    assert.equal((await sendBadPair(instA.wsUrl, 3)).payload.reason, 'INVALID_PAIRING_CODE');

    // 4th attempt on Instance B MUST be RATE_LIMITED
    const pairBlocked = await sendBadPair(instB.wsUrl, 4);
    assert.equal(pairBlocked.type, 'PAIR_REJECTED');
    assert.equal(pairBlocked.payload.reason, 'RATE_LIMITED');

    // --- Device auth attempts across A and B (independent scope from pairing) ---
    const sendBadHello = async (wsUrl: string, idx: number) => {
      const ws = await openWs(wsUrl, { 'X-Forwarded-For': clientIp });
      const msgP = waitForNextMessage(ws);
      ws.send(
        JSON.stringify(
          makeEnvelope(
            'DEVICE_HELLO',
            {
              deviceId: `win-dist-auth-${idx}`,
              deviceCredential: 'evo_dev_invalid_secret',
            },
            now,
          ),
        ),
      );
      const msg = await msgP;
      ws.close();
      return msg;
    };

    assert.equal((await sendBadHello(instA.wsUrl, 1)).payload.code, 'INVALID_CREDENTIALS');
    assert.equal((await sendBadHello(instB.wsUrl, 2)).payload.code, 'INVALID_CREDENTIALS');
    assert.equal((await sendBadHello(instA.wsUrl, 3)).payload.code, 'INVALID_CREDENTIALS');

    const authBlocked = await sendBadHello(instB.wsUrl, 4);
    assert.equal(authBlocked.type, 'ERROR');
    assert.equal(authBlocked.payload.code, 'RATE_LIMITED');

    // Restart -> Instance C still enforces both active windows
    await instA.close();
    await instB.close();

    const instC = await createServiceInstance({
      backend,
      nowFn,
      pairRateLimit: policy,
      authRateLimit: policy,
    });
    try {
      assert.equal((await sendBadPair(instC.wsUrl, 5)).payload.reason, 'RATE_LIMITED');
      assert.equal((await sendBadHello(instC.wsUrl, 5)).payload.code, 'RATE_LIMITED');
    } finally {
      await instC.close();
    }
  } finally {
    await instA.close().catch(() => undefined);
    await instB.close().catch(() => undefined);
  }
});

// ============================================================================
// 9. DETERMINISTIC CONCURRENT REQUESTS ACROSS TWO INSTANCES CANNOT BYPASS LIMIT
// ============================================================================

test('B2.9: Concurrent requests across Instance A and Instance B cannot exceed configured login, pairing, or device-auth limits', async () => {
  const now = Date.UTC(2026, 6, 1, 16, 0, 0);
  const nowFn = () => now;
  const backend = new SharedMockFirestoreBackend();
  const policy: RateLimitPolicy = { maxAttempts: 3, windowMs: 10 * 60 * 1000 };

  const instA = await createServiceInstance({
    backend,
    nowFn,
    loginRateLimit: policy,
    pairRateLimit: policy,
    authRateLimit: policy,
    maxRateLimitRetries: 25,
    retryBackoffBaseMs: 2,
  });
  const instB = await createServiceInstance({
    backend,
    nowFn,
    loginRateLimit: policy,
    pairRateLimit: policy,
    authRateLimit: policy,
    maxRateLimitRetries: 25,
    retryBackoffBaseMs: 2,
  });

  try {
    // --- A. 10 concurrent admin login attempts (5 to Instance A, 5 to Instance B) ---
    const loginIp = '203.0.113.201';
    const loginPromises = Array.from({ length: 10 }, (_, idx) => {
      const target = idx % 2 === 0 ? instA.baseUrl : instB.baseUrl;
      return fetch(`${target}/api/companion/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': loginIp },
        body: JSON.stringify({ password: 'wrong-password' }),
      }).then((r) => r.status);
    });
    const loginStatuses = await Promise.all(loginPromises);
    const login401Count = loginStatuses.filter((s) => s === 401).length;
    const login429Count = loginStatuses.filter((s) => s === 429).length;
    assert.equal(login401Count, 2, `Expected exactly 2 HTTP 401 before hitting limit=3, got ${loginStatuses}`);
    assert.equal(login429Count, 8, `Expected exactly 8 HTTP 429 (limit hit + rejected), got ${loginStatuses}`);

    const loginKeyHash = hashRateLimitKey('admin_login', loginIp, TEST_SESSION_SECRET);
    const storedLoginRl = backend.docs.get(`${COL_RATE_LIMITS}/${loginKeyHash}`);
    assert.ok(storedLoginRl);
    assert.equal((storedLoginRl.decoded.timestamps as number[]).length, 3);

    // --- B. 10 concurrent PAIR_REQUEST attempts across Instance A and Instance B ---
    const pairIp = '203.0.113.202';
    const pairPromises = Array.from({ length: 10 }, async (_, idx) => {
      const ws = await openWs(idx % 2 === 0 ? instA.wsUrl : instB.wsUrl, {
        'X-Forwarded-For': pairIp,
      });
      const msgP = waitForNextMessage(ws);
      ws.send(
        JSON.stringify(
          makeEnvelope(
            'PAIR_REQUEST',
            {
              pairingCode: 'BAD0-CONC-1234',
              deviceId: `win-conc-pair-${idx}`,
              deviceName: 'Concurrent PC',
              clientVersion: '1.0.0',
            },
            now,
          ),
        ),
      );
      const msg = await msgP;
      ws.close();
      return String(msg.payload.reason);
    });
    const pairReasons = await Promise.all(pairPromises);
    assert.equal(
      pairReasons.filter((r) => r === 'INVALID_PAIRING_CODE').length,
      3,
      `Expected exactly 3 pairing attempts to pass rate limit, got ${pairReasons}`,
    );
    assert.equal(
      pairReasons.filter((r) => r === 'RATE_LIMITED').length,
      7,
      `Expected 7 pairing attempts to be RATE_LIMITED, got ${pairReasons}`,
    );

    // --- C. 10 concurrent DEVICE_HELLO attempts across Instance A and Instance B ---
    const authIp = '203.0.113.203';
    const authPromises = Array.from({ length: 10 }, async (_, idx) => {
      const ws = await openWs(idx % 2 === 0 ? instA.wsUrl : instB.wsUrl, {
        'X-Forwarded-For': authIp,
      });
      const msgP = waitForNextMessage(ws);
      ws.send(
        JSON.stringify(
          makeEnvelope(
            'DEVICE_HELLO',
            {
              deviceId: `win-conc-auth-${idx}`,
              deviceCredential: 'evo_dev_wrong_concurrent',
            },
            now,
          ),
        ),
      );
      const msg = await msgP;
      ws.close();
      return String(msg.payload.code);
    });
    const authCodes = await Promise.all(authPromises);
    assert.equal(
      authCodes.filter((c) => c === 'INVALID_CREDENTIALS').length,
      3,
      `Expected exactly 3 device auth attempts to pass rate limit, got ${authCodes}`,
    );
    assert.equal(
      authCodes.filter((c) => c === 'RATE_LIMITED').length,
      7,
      `Expected 7 device auth attempts to be RATE_LIMITED, got ${authCodes}`,
    );
  } finally {
    await instA.close();
    await instB.close();
  }
});

// ============================================================================
// 10. RATE-LIMIT STORAGE FAILURE FAILS CLOSED
// ============================================================================

test('B2.10: Distributed rate-limit storage outages fail closed across login (503), pairing (WS ERROR), and device auth (WS ERROR)', async () => {
  const now = Date.UTC(2026, 6, 1, 17, 0, 0);
  const backend = new SharedMockFirestoreBackend();
  const inst = await createServiceInstance({ backend, nowFn: () => now });

  try {
    backend.unavailable = true;

    // 1. Login fails closed with 503 STORAGE_UNAVAILABLE
    const loginRes = await fetch(`${inst.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.55' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(loginRes.status, 503);
    assert.equal(((await loginRes.json()) as { code: string }).code, 'STORAGE_UNAVAILABLE');

    // 2. Pairing fails closed with WS ERROR STORAGE_UNAVAILABLE
    const pairWs = await openWs(inst.wsUrl, { 'X-Forwarded-For': '203.0.113.55' });
    const pairErrP = waitForNextMessage(pairWs);
    pairWs.send(
      JSON.stringify(
        makeEnvelope(
          'PAIR_REQUEST',
          {
            pairingCode: 'ABCD-EFGH-JKLM',
            deviceId: 'win-rl-down-01',
            deviceName: 'Outage PC',
            clientVersion: '1.0.0',
          },
          now,
        ),
      ),
    );
    const pairErr = await pairErrP;
    assert.equal(pairErr.type, 'ERROR');
    assert.equal(pairErr.payload.code, 'STORAGE_UNAVAILABLE');
    pairWs.close();

    // 3. Device auth fails closed with WS ERROR STORAGE_UNAVAILABLE
    const authWs = await openWs(inst.wsUrl, { 'X-Forwarded-For': '203.0.113.55' });
    const authErrP = waitForNextMessage(authWs);
    authWs.send(
      JSON.stringify(
        makeEnvelope(
          'DEVICE_HELLO',
          { deviceId: 'win-rl-down-02', deviceCredential: 'evo_dev_test' },
          now,
        ),
      ),
    );
    const authErr = await authErrP;
    assert.equal(authErr.type, 'ERROR');
    assert.equal(authErr.payload.code, 'STORAGE_UNAVAILABLE');
    authWs.close();

    // Network outage also fails closed
    backend.unavailable = false;
    backend.networkFailure = true;
    const netFailRes = await fetch(`${inst.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.56' },
      body: JSON.stringify({ password: TEST_ADMIN_PASSWORD }),
    });
    assert.equal(netFailRes.status, 503);
  } finally {
    await inst.close();
  }
});

// ============================================================================
// 11. ATOMIC CONFLICT HANDLING & NON-CONFLICT HTTP 400 REJECTION
// ============================================================================

test('B2.11: Atomic CAS retries FAILED_PRECONDITION/ABORTED conflicts within bounds and NEVER treats HTTP 400 INVALID_ARGUMENT as a conflict', async () => {
  const now = Date.UTC(2026, 6, 1, 18, 0, 0);
  const backend = new SharedMockFirestoreBackend();
  const store = new FirestoreCompanionStore({
    projectId: 'evo-b2-test',
    serviceAccount: null,
    fetchFn: backend.createFetch(),
    maxRateLimitRetries: 4,
    retryBackoffBaseMs: 0,
  });

  const limiter = new DistributedRateLimiter({
    store,
    scope: 'admin_login',
    maxAttempts: 5,
    windowMs: 60_000,
    keySecret: TEST_SESSION_SECRET,
    nowFn: () => now,
  });

  // 1. Transient FAILED_PRECONDITION (400) + ABORTED (409) conflicts are retried and succeed
  backend.injectedCommitErrors.push(
    { status: 400, grpcStatus: 'FAILED_PRECONDITION', message: 'Stale updateTime' },
    { status: 409, grpcStatus: 'ABORTED', message: 'Transaction aborted' },
  );
  backend.commitCalls = 0;
  const okAfterConflicts = await limiter.consume('203.0.113.90', now);
  assert.equal(okAfterConflicts.allowed, true);
  assert.equal(okAfterConflicts.count, 1);
  assert.equal(backend.commitCalls, 3, 'Expected 2 conflict retries + 1 succeeding commit');

  // 2. Non-conflict HTTP 400 (INVALID_ARGUMENT) MUST NOT be retried as a concurrency conflict!
  backend.injectedCommitErrors.push({
    status: 400,
    grpcStatus: 'INVALID_ARGUMENT',
    message: 'Malformed field encoding',
  });
  backend.commitCalls = 0;
  await assert.rejects(
    () => limiter.consume('203.0.113.90', now + 100),
    CompanionStorageUnavailableError,
  );
  assert.equal(
    backend.commitCalls,
    1,
    'HTTP 400 INVALID_ARGUMENT must fail closed immediately without conflict retries',
  );

  // 3. Exhausting bounded retries under persistent conflicts fails closed
  backend.injectedCommitErrors.push(
    { status: 400, grpcStatus: 'FAILED_PRECONDITION' },
    { status: 400, grpcStatus: 'FAILED_PRECONDITION' },
    { status: 409, grpcStatus: 'ABORTED' },
    { status: 409, grpcStatus: 'ABORTED' },
  );
  backend.commitCalls = 0;
  await assert.rejects(
    () => limiter.consume('203.0.113.90', now + 200),
    CompanionStorageUnavailableError,
  );
  assert.equal(backend.commitCalls, 4, 'Must stop after exactly maxRateLimitRetries attempts');

  // 4. consumePairingCodeAtomically ALSO rejects HTTP 400 INVALID_ARGUMENT instead of returning false
  await store.createPairingCode({
    id: 'code-conflict-test',
    ownerId: TEST_OWNER_ID,
    codeHash: 'abc123',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    status: 'active',
  });
  backend.injectedCommitErrors.push({
    status: 400,
    grpcStatus: 'INVALID_ARGUMENT',
    message: 'Bad request',
  });
  await assert.rejects(
    () =>
      store.consumePairingCodeAtomically(
        'code-conflict-test',
        'win-dev-01',
        new Date(now).toISOString(),
      ),
    CompanionStorageUnavailableError,
  );

  // Whereas FAILED_PRECONDITION on pairing code returns false (consumed concurrently)
  backend.injectedCommitErrors.push({
    status: 400,
    grpcStatus: 'FAILED_PRECONDITION',
    message: 'Already modified',
  });
  const conflictFalse = await store.consumePairingCodeAtomically(
    'code-conflict-test',
    'win-dev-01',
    new Date(now).toISOString(),
  );
  assert.equal(conflictFalse, false);
  assert.ok(backend.docs.has(`${COL_PAIRING_CODES}/code-conflict-test`));
});

// ============================================================================
// 12. FIRESTORE TTL METADATA VERIFICATION
// ============================================================================

test('B2.12: Firestore revocation and rate-limit documents encode expireAt as true timestampValue >= logical expiration + safety buffer', async () => {
  let now = Date.UTC(2026, 6, 1, 19, 0, 0);
  const nowFn = () => now;
  const backend = new SharedMockFirestoreBackend();
  const windowMs = 15 * 60 * 1000;
  const inst = await createServiceInstance({
    backend,
    nowFn,
    loginRateLimit: { maxAttempts: 5, windowMs },
  });

  try {
    // 1. Trigger rate-limit write via failed login
    const clientIp = '203.0.113.120';
    const failRes = await fetch(`${inst.baseUrl}/api/companion/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': clientIp },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(failRes.status, 401);

    const rlHash = hashRateLimitKey('admin_login', clientIp, TEST_SESSION_SECRET);
    const rlEntry = backend.docs.get(`${COL_RATE_LIMITS}/${rlHash}`);
    assert.ok(rlEntry, 'Rate-limit doc must be written');

    // Verify wire encoding uses Firestore timestampValue (NOT stringValue)
    assert.ok(
      rlEntry.rawFields.expireAt && 'timestampValue' in rlEntry.rawFields.expireAt,
      'Rate-limit expireAt MUST be encoded as Firestore timestampValue for TTL policy compatibility',
    );
    const rlExpireAtMs = Date.parse(String(rlEntry.rawFields.expireAt.timestampValue));
    const rlExpiresAtMs = Number(rlEntry.decoded.expiresAtMs);
    assert.equal(rlExpiresAtMs, now + windowMs);
    assert.ok(
      rlExpireAtMs >= rlExpiresAtMs + FIRESTORE_TTL_SAFETY_BUFFER_MS,
      'Rate-limit TTL expireAt must never precede active window expiration + buffer',
    );

    // 2. Trigger session revocation write via login + logout
    const { cookie, rawToken, csrfToken } = await loginAdmin(inst.baseUrl, '203.0.113.121');
    const claims = verifySessionToken(rawToken, TEST_SESSION_SECRET, now);
    assert.ok(claims);

    const logoutRes = await fetch(`${inst.baseUrl}/api/companion/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken },
    });
    assert.equal(logoutRes.status, 200);

    const sidHash = hashSessionId(claims.sid, TEST_SESSION_SECRET);
    const revEntry = backend.docs.get(`${COL_REVOKED_SESSIONS}/${sidHash}`);
    assert.ok(revEntry, 'Revocation doc must be written');

    assert.ok(
      revEntry.rawFields.expireAt && 'timestampValue' in revEntry.rawFields.expireAt,
      'Revoked session expireAt MUST be encoded as Firestore timestampValue for TTL policy compatibility',
    );
    const revExpireAtMs = Date.parse(String(revEntry.rawFields.expireAt.timestampValue));
    assert.equal(Number(revEntry.decoded.expiresAtMs), claims.exp);
    assert.ok(
      revExpireAtMs >= claims.exp + FIRESTORE_TTL_SAFETY_BUFFER_MS,
      'Revoked session TTL expireAt must never precede session expiration + buffer',
    );

    // 3. Even if Firestore TTL has not deleted expired rate-limit docs, app logic prunes them properly
    now += windowMs + 1000;
    const stateAfterWindow = await inst.auth.loginLimiter.check(clientIp, now);
    assert.equal(stateAfterWindow.allowed, true);
    assert.equal(stateAfterWindow.count, 0);
  } finally {
    await inst.close();
  }
});

// ============================================================================
// 13. NO IN-MEMORY PRODUCTION FALLBACK & DEV STORE RESTART PERSISTENCE
// ============================================================================

test('B2.13: No in-memory production fallback exists for session revocation or rate limiting', async () => {
  // 1. CompanionAuthController refuses construction without a persistent store
  assert.throws(
    () => new CompanionAuthController({} as unknown as { store: CompanionStore }),
    /CompanionStore/,
  );

  // 2. Production store factory without Firestore config returns fail-closed UnconfiguredCompanionStore
  const prodStore = createCompanionStore({ env: { NODE_ENV: 'production' } });
  assert.ok(prodStore instanceof UnconfiguredCompanionStore);
  assert.equal(prodStore.isProductionReady, false);

  const sampleHash = hashSessionId('sid-test', TEST_SESSION_SECRET);
  const sampleRlKey = hashRateLimitKey('admin_login', '203.0.113.1', TEST_SESSION_SECRET);
  const now = Date.now();

  await assert.rejects(
    () =>
      prodStore.revokeSession({
        sessionIdHash: sampleHash,
        ownerId: TEST_OWNER_ID,
        revokedAt: new Date(now).toISOString(),
        revokedAtMs: now,
        expiresAt: new Date(now + 60_000).toISOString(),
        expiresAtMs: now + 60_000,
        expireAt: new Date(now + 60_000 + FIRESTORE_TTL_SAFETY_BUFFER_MS).toISOString(),
      }),
    CompanionStorageUnavailableError,
  );
  await assert.rejects(
    () => prodStore.isSessionRevoked(sampleHash, TEST_OWNER_ID),
    CompanionStorageUnavailableError,
  );
  await assert.rejects(
    () =>
      prodStore.consumeRateLimitAtomically({
        keyHash: sampleRlKey,
        scope: 'admin_login',
        maxAttempts: 5,
        windowMs: 60_000,
        nowMs: now,
      }),
    CompanionStorageUnavailableError,
  );
  await assert.rejects(
    () => prodStore.getRateLimitState(sampleRlKey, 'admin_login', 5, 60_000, now),
    CompanionStorageUnavailableError,
  );
  await assert.rejects(() => prodStore.resetRateLimit(sampleRlKey), CompanionStorageUnavailableError);

  // 3. Static source guard: zero in-memory revokedSessionIds Map or SlidingWindowRateLimiter in production code
  const authSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/companion/auth.ts'), 'utf-8');
  const relaySrc = fs.readFileSync(path.resolve(process.cwd(), 'server/companion/relay.ts'), 'utf-8');
  const rlSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/companion/rateLimiter.ts'), 'utf-8');
  assert.equal(authSrc.includes('revokedSessionIds'), false);
  assert.equal(authSrc.includes('SlidingWindowRateLimiter'), false);
  assert.equal(relaySrc.includes('SlidingWindowRateLimiter'), false);
  assert.equal(rlSrc.includes('SlidingWindowRateLimiter'), false);

  // 4. Local dev FileBackedDevCompanionStore also persists revocations & rate limits across restarts
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-b2-dev-restart-'));
  const filePath = path.join(tmpDir, 'dev-store.json');
  try {
    const devStore1 = new FileBackedDevCompanionStore(filePath);
    await devStore1.revokeSession({
      sessionIdHash: sampleHash,
      ownerId: TEST_OWNER_ID,
      revokedAt: new Date(now).toISOString(),
      revokedAtMs: now,
      expiresAt: new Date(now + 60_000).toISOString(),
      expiresAtMs: now + 60_000,
      expireAt: new Date(now + 60_000 + FIRESTORE_TTL_SAFETY_BUFFER_MS).toISOString(),
    });
    const rl1 = await devStore1.consumeRateLimitAtomically({
      keyHash: sampleRlKey,
      scope: 'admin_login',
      maxAttempts: 2,
      windowMs: 60_000,
      nowMs: now,
    });
    assert.equal(rl1.allowed, true);
    assert.equal(rl1.count, 1);

    // Reload brand-new store instance from disk (simulating dev restart)
    const devStore2 = new FileBackedDevCompanionStore(filePath);
    assert.equal(await devStore2.isSessionRevoked(sampleHash, TEST_OWNER_ID), true);
    const rl2 = await devStore2.consumeRateLimitAtomically({
      keyHash: sampleRlKey,
      scope: 'admin_login',
      maxAttempts: 2,
      windowMs: 60_000,
      nowMs: now + 1000,
    });
    assert.equal(rl2.allowed, true);
    assert.equal(rl2.count, 2);
    const rl3 = await devStore2.consumeRateLimitAtomically({
      keyHash: sampleRlKey,
      scope: 'admin_login',
      maxAttempts: 2,
      windowMs: 60_000,
      nowMs: now + 2000,
    });
    assert.equal(rl3.allowed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
