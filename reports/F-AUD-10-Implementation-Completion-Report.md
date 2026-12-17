# F-AUD-10 — Implementation Completion Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | F-AUD-10 — OAuth Token Refresh Deduplication, Single Retry on 401 & Firestore `:runQuery` Response Validation |
| **Mode** | Focused Implementation, Security Hardening & Verification |
| **Workspace** | `/app/applet` (`D:\evo-ai-hologram-assistant` in prompt) |
| **Referenced Baseline Artifact** | `reports/F-AUD-10-Initial-Inspection-Report.md` (**missing from workspace — see Section 3 & Section 8**) |
| **Modified Files** | `server/companion/store.ts`, `server/companion/__tests__/distributedWebSocket.test.ts` |
| **Report Artifact** | `reports/F-AUD-10-Implementation-Completion-Report.md` |

---

## 2. Executive Summary

- **Final Verdict:** **PASS — F-AUD-10 IMPLEMENTED & VERIFIED**
- **Summary of Confirmed Defects & Remediation (`VERIFIED`):**
  - **Finding A — OAuth Token Refresh Deduplication:** Prior to this change, `FirestoreCompanionStore.getAccessToken()` cached `accessToken` and `tokenExpiresAtMs` without an in-flight promise or generation guard, causing concurrent cold or near-expiry Firestore requests to fire duplicate OAuth JWT exchanges / GCP Metadata Server calls and allowing slower stale refreshes to overwrite newer cached tokens. `FirestoreCompanionStore` now coordinates refreshes via instance-scoped `cachedToken`, `inFlightTokenRefresh`, and `tokenGeneration` fields (`server/companion/store.ts:853–855`, `L928–1065`), sharing one refresh promise across concurrent callers, clearing `inFlightTokenRefresh` in `finally` on both success and failure so transient errors recover cleanly, and rejecting stale out-of-order writes via `tokenGeneration`.
  - **Finding B — Controlled HTTP 401 Retry:** Previously, Firestore REST calls did not intercept HTTP `401` responses to invalidate stale OAuth tokens or retry once, causing any externally revoked or prematurely invalidated access token to fail requests until the 60-second pre-expiry window elapsed. Added `firestoreFetchWithAuthRetry` alongside `buildAuthorizedInit`, `invalidateCachedTokenIfMatching`, and `refreshAccessTokenAfterUnauthorized` (`server/companion/store.ts:1067–1170`), and routed all 11 Firestore REST v1 HTTP call sites through it. Each request retries **at most once** with a newly refreshed (or already concurrently refreshed) token, fails immediately with `FIRESTORE_UNAUTHENTICATED` if the retry returns `401`, never retries non-401 errors, and preserves original method, URL, headers, body, timeouts, and `AbortSignal`.
  - **Finding C — Firestore `:runQuery` Response Validation:** Previously, `runEqualQuery` and `runStructuredQueryRaw` called `await this.request<...>()` (`resp.json()`) directly without validating that the parsed JSON payload was an array or checking row/document object structure, permitting `null`, primitives, or unexpected objects (e.g., `{ documents: ... }`) to throw raw `TypeError`s or behave unpredictably. Added centralized `executeRunQuery` (`server/companion/store.ts:1237–1324`) routed by both `runEqualQuery` (`L1326–1347`) and `runStructuredQueryRaw` (`L1349–1353`), validating HTTP status, non-empty response text, valid JSON, `Array.isArray(parsed)`, object rows, and valid optional `document` / `fields` objects—failing safely with `CompanionStorageUnavailableError` (`code: 'MALFORMED_FIRESTORE_RESPONSE'`) without exposing tokens or raw payloads.
  - All 5 new deterministic F-AUD-10 regression tests (`5 / 5`), all `131 / 131` tests in `npm test`, `npm run lint` (`tsc --noEmit`), and `npm run build` (`vite build`) pass with exit code `0` against `SharedMockFirestoreV1Backend` and mock `fetchFn` implementations (live Google Cloud OAuth, Metadata server, and Cloud Firestore were not executed).

---

## 3. Initial Project State

### 3.1 Missing Initial Inspection Report Discrepancy (`VERIFIED`)
- Prior to editing any source file, `/reports/` was inspected via `list_dir` and the repository was searched for `F-AUD-10`. Six prior reports existed:
  - `reports/F-AUD-07-Initial-Inspection-Report.md`
  - `reports/F-AUD-07-Completion-Report.md`
  - `reports/F-AUD-08-Initial-Inspection-Report.md`
  - `reports/F-AUD-08-Implementation-Design-Report.md`
  - `reports/F-AUD-08-Production-Hardening-Review.md`
  - `reports/F-AUD-09-Implementation-Completion-Report.md`
- `reports/F-AUD-10-Initial-Inspection-Report.md` **does not exist in the workspace**. Direct inspection of `server/companion/store.ts` and `server/companion/__tests__/distributedWebSocket.test.ts` confirmed all three F-AUD-10 defects were present and reproducible against the baseline (`126 / 126` tests passing before edits).

### 3.2 Confirmed Pre-Remediation Root Causes (`VERIFIED`)
1. **Un-deduplicated OAuth / Metadata Token Refresh (`Finding A`):** `FirestoreCompanionStore.getAccessToken()` checked `if (this.accessToken && Date.now() < this.tokenExpiresAtMs - 60_000)` and immediately called `boundedFetchWithTimeout` on OAuth `token_uri` or `metadata.google.internal`. Concurrent callers entering while `accessToken` was empty or within the 60-second refresh window each triggered independent network requests, used raw `Date.now()` instead of `this.nowFn()`, and had no generation counter to stop a slower earlier refresh from overwriting a newer token.
2. **Missing Controlled Single HTTP 401 Retry (`Finding B`):** All 11 Firestore REST v1 HTTP call sites (`request`, `getDocRaw`, `:runQuery` serving `runEqualQuery` and `runStructuredQueryRaw`, `commitMultiWriteWithPreconditions`, `healthCheck`, `consumePairingCodeAtomically`, `updateDeviceHeartbeat`, `updateDeviceMetadata`, `revokeSession`, `consumeRateLimitAtomically`, `resetRateLimit`) fetched a token once and called `this.boundedFetch` directly. An HTTP `401` neither invalidated `cachedToken` nor retried once with a fresh token. Conversely, when `F-AUD-10` added a single controlled `401` retry, the legacy `F-AUD-03 Test A` table entry for `401` (`distributedWebSocket.test.ts:3174, 3215`) still asserted `callCount === 1` alongside non-401 statuses.
3. **Unvalidated `:runQuery` Payload Shape (`Finding C`):** `runEqualQuery` and `runStructuredQueryRaw` passed `:runQuery` through generic `this.request<Array<{ document?: FirestoreDocument }>>()`, which executed `(await resp.json()) as T` without verifying `rawBody.trim()`, valid JSON, `Array.isArray(parsed)`, row object types, or `entry.document` / `doc.fields` structure. Responses like `null`, `{}`, `"str"`, or empty bodies could raise uncaught `TypeError`s (e.g., `rows.filter is not a function`) instead of structured `CompanionStorageUnavailableError` failures.

---

## 4. Implementation Details / Inspection Findings

### 4.1 Finding A — OAuth Token Refresh Deduplication (`server/companion/store.ts:780–797, 853–855, 928–1065`)

#### Concurrency & Generation Design
- **Instance-Scoped State Only (`L853–855`):** Zero module-level or global mutable state was added. State lives strictly per `FirestoreCompanionStore` instance:
  - `cachedToken: { token: string; expiresAtMs: number; generation: number } | null`
  - `inFlightTokenRefresh: { promise: Promise<string>; generation: number } | null`
  - `tokenGeneration: number`
- **Clock Consistency (`L780–797, L931, L935, L983, L1019`):** Updated `createServiceAccountJwt(sa, nowMs = Date.now())` and token expiry checks/calculations to use `this.nowFn()` consistently, preserving existing 60-second refresh-before-expiry semantics (`this.nowFn() < cached.expiresAtMs - 60_000` in `isCachedTokenValid`, `L928–932`).
- **Single-Flight Sharing & Transient Recovery (`getAccessToken`, `L1042–1065`):**
  1. When `!options?.forceRefresh` and `isCachedTokenValid(this.cachedToken)`, immediately returns `this.cachedToken.token` with zero network calls.
  2. When `this.inFlightTokenRefresh` exists and matches `this.tokenGeneration`, awaits and returns `this.inFlightTokenRefresh.promise`.
  3. Otherwise starts `performTokenRefresh(refreshGeneration)` chained with `.finally(() => { if (this.inFlightTokenRefresh?.promise === refreshPromise) this.inFlightTokenRefresh = null; })`, preventing poisoned rejected promises and guaranteeing recovery on subsequent calls.
- **Stale-Refresh Race Guard (`performTokenRefresh`, `L934–1040`):**
  - Preserves existing OAuth JWT exchange (`oauth` timeout tier, `OAUTH_TOKEN_ERROR`) and GCP Metadata Server fallback (`metadata` timeout tier, `OAUTH_TOKEN_ERROR`).
  - Before writing `this.cachedToken`, checks `this.tokenGeneration === refreshGeneration && (!this.cachedToken || refreshGeneration >= this.cachedToken.generation)` (`L1023–1033`). If an invalidation or newer generation refresh completed while an older refresh was still in flight, the stale response **cannot** overwrite the newer valid token (`L1035–1037` returns the newer valid cached token instead).

### 4.2 Finding B — Single Controlled HTTP 401 Retry (`server/companion/store.ts:1067–1170` & 11 Firestore Call Sites)

#### Retry, Invalidation & Header Preservation Design
- **`buildAuthorizedInit(init, token)` (`L1067–1092`):** Clones headers (supporting `Headers`, tuple arrays, or plain objects) without mutating caller `RequestInit`, strips any case-insensitive prior `Authorization` header, sets `Authorization: Bearer ${token}`, and preserves `method`, `body`, `signal`, and all other request fields.
- **`invalidateCachedTokenIfMatching(token)` (`L1094–1102`):** Clears `this.cachedToken` only when `this.cachedToken.token === token`, increments `this.tokenGeneration`, and detaches any superseded `inFlightTokenRefresh` from an older generation so a 401 retry initiates a fresh refresh generation rather than joining an already-failing pre-invalidation refresh.
- **`refreshAccessTokenAfterUnauthorized(failedToken)` (`L1104–1113`):** Calls `invalidateCachedTokenIfMatching(failedToken)`. If another concurrent request already completed a refresh to a valid token (`this.isCachedTokenValid(this.cachedToken) && this.cachedToken.token !== failedToken`), reuses that token immediately without triggering a redundant OAuth/Metadata call; otherwise calls `this.getAccessToken({ forceRefresh: true })`, which coalesces concurrent 401 callers via `inFlightTokenRefresh`.
- **`firestoreFetchWithAuthRetry<T>(input, init, errorContext, consume)` (`L1115–1170`):**
  1. Acquires `initialToken = await this.getAccessToken()` (`L1121`).
  2. Executes first `this.boundedFetch` attempt (`L1123–1137`). Non-401 responses pass straight to `consume(resp)` and return or throw using existing error classification (no retry).
  3. On HTTP `401`, cancels the unused response body (`await resp.body?.cancel().catch(() => undefined)`) and returns an internal `{ kind: 'unauthorized' }` sentinel.
  4. Re-checks `init.signal?.aborted` before and after `refreshAccessTokenAfterUnauthorized(initialToken)` (`L1143–1155`).
  5. Executes **exactly one** non-recursive retry (`L1158–1169`). If the retry also returns `401`, invalidates the refreshed token (`L1165`) and immediately delegates to `consume(resp)`, which throws `CompanionStorageUnavailableError` (`code: 'FIRESTORE_UNAUTHENTICATED'`) — or returns `{ ok: false }` in `healthCheck()`.
- **Complete Call-Site Coverage (`VERIFIED`):** Every Firestore REST v1 HTTP call in `FirestoreCompanionStore` is routed through `firestoreFetchWithAuthRetry`:
  - `request` (`L1172–1196`)
  - `getDocRaw` (`L1198–1223`)
  - `executeRunQuery` (`L1237–1324`)
  - `commitMultiWriteWithPreconditions` (`L1355–1395`, backing `commitWriteWithPrecondition` at `L1397–1403`)
  - `healthCheck` (`L1413–1435`)
  - `consumePairingCodeAtomically` (`L1450–1511`)
  - `updateDeviceHeartbeat` (`L2187–2251`)
  - `updateDeviceMetadata` (`L2253–2331`)
  - `revokeSession` (`L2367–2454`)
  - `consumeRateLimitAtomically` (`L2472–2613`)
  - `resetRateLimit` (`L2662–2686`)
  - Confirmed via `grep` that zero residual `this.boundedFetch` calls exist outside `performTokenRefresh` and `firestoreFetchWithAuthRetry`.

### 4.3 Finding C — Firestore `:runQuery` Response Validation (`server/companion/store.ts:1237–1353`)

- **`executeRunQuery(structuredQuery)` (`L1237–1324`):** Centralizes all `:runQuery` REST POST requests (`${this.documentsBaseUrl}:runQuery`) used by `runEqualQuery` (`L1326–1347`, covering `findPairingCodeByHash`, `listPairingCodesByOwner`, `listPendingPairingRequestsByOwner`, `listDevicesByOwner`, `listConnectionsByOwner`, `listPairingEventsByOwner`) and `runStructuredQueryRaw` (`L1349–1353`, covering `listRevocationEventsSince`, `cleanupExpiredRecords`).
- **Validation Chain inside `consume(resp)` (`L1251–1322`):**
  1. Non-OK HTTP status: parses gRPC status via `parseFirestoreError(resp)` and throws `CompanionStorageUnavailableError` with `FIRESTORE_UNAUTHENTICATED` on `401` or `STORAGE_UNAVAILABLE` otherwise.
  2. Empty / missing body: reads `rawBody = await resp.text()`; rejects empty or whitespace-only text (`MALFORMED_FIRESTORE_RESPONSE`).
  3. Malformed JSON: wraps `JSON.parse(rawBody)` in `try/catch`; throws `MALFORMED_FIRESTORE_RESPONSE` without reflecting `rawBody` or tokens in error messages.
  4. Array gate: enforces `if (!Array.isArray(parsed))` (`L1281–1286`), rejecting `null`, `undefined`, objects, strings, numbers, and booleans without silently falling back to `[]`.
  5. Element & document validation (`L1288–1321`): validates each row is a non-null non-array object; preserves valid `{ readTime }` rows with no `document`; validates any present `entry.document` is a non-null non-array object and any present `doc.fields` is a non-null non-array object before pushing to `docs`. Preserves valid empty arrays (`[]`) and valid Firestore document arrays.

### 4.4 Before / After Behavior (`VERIFIED`)

| Scenario | Before F-AUD-10 | After F-AUD-10 |
|---|---|---|
| Concurrent callers with no/expired token | Each caller fires its own OAuth/Metadata fetch | Single shared `inFlightTokenRefresh.promise`; `1` network exchange |
| Failed OAuth/Metadata refresh under concurrency | N concurrent requests all fail independently | All concurrent callers share 1 attempt, reject cleanly, `inFlight` clears in `finally`, next request recovers |
| Slow old refresh finishing after newer token cached | Could overwrite newer `accessToken` | Generation guard (`tokenGeneration`) prevents stale write and returns valid newer token |
| Firestore returns HTTP `401` (revoked/expired token) | Fails immediately with `401`; stale token stays cached until `expiresAtMs - 60_000` | Invalidates stale token, obtains/reuses fresh token once, retries request once (`2` total attempts) |
| Firestore retry also returns HTTP `401` | N/A (failed on 1st attempt) | Fails immediately on 2nd `401` with `FIRESTORE_UNAUTHENTICATED`; never loops |
| Concurrent or staggered `401` responses | Each failed immediately | Coalesce onto 1 refresh or reuse already-refreshed valid token with `0` extra refreshes |
| Non-401 HTTP errors (`403`, `404`, `500`, `503`) | Handled on 1st attempt (no auth retry) | Unchanged (`1` attempt, zero auth retries) |
| `:runQuery` returns `null`, object, string, empty body, or bad JSON | Passed raw `resp.json()` or threw `TypeError` | Rejected cleanly with `CompanionStorageUnavailableError` (`MALFORMED_FIRESTORE_RESPONSE`); no token/payload leak |
| `:runQuery` returns `[]`, `[{ readTime }]`, or valid docs | Worked for happy path | Preserved and validated per row/document |

---

## 5. Evidence

### 5.1 Modified Files & Exact Symbols / Line Numbers (`VERIFIED`)

| File Path | Symbols & Line Numbers | Change Summary |
|---|---|---|
| `server/companion/store.ts` | `createServiceAccountJwt` (`L780–797`) | Accepts injected `nowMs` (`this.nowFn()`). |
| `server/companion/store.ts` | `FirestoreCompanionStore` fields (`L853–855`) | Added instance-scoped `cachedToken`, `inFlightTokenRefresh`, and `tokenGeneration`. |
| `server/companion/store.ts` | `isCachedTokenValid` (`L928–932`), `performTokenRefresh` (`L934–1040`), `getAccessToken` (`L1042–1065`) | Implemented OAuth/Metadata deduplication, `finally` cleanup, and generation-guarded cache updates. |
| `server/companion/store.ts` | `buildAuthorizedInit` (`L1067–1092`), `invalidateCachedTokenIfMatching` (`L1094–1102`), `refreshAccessTokenAfterUnauthorized` (`L1104–1113`), `firestoreFetchWithAuthRetry` (`L1115–1170`) | Implemented non-recursive single HTTP `401` retry with token invalidation, concurrent reuse, and abort/timeout preservation. |
| `server/companion/store.ts` | `request` (`L1172–1196`), `getDocRaw` (`L1198–1223`), `executeRunQuery` (`L1237–1324`), `runEqualQuery` (`L1326–1347`), `runStructuredQueryRaw` (`L1349–1353`), `commitMultiWriteWithPreconditions` (`L1355–1395`), `healthCheck` (`L1413–1435`), `consumePairingCodeAtomically` (`L1450–1511`), `updateDeviceHeartbeat` (`L2187–2251`), `updateDeviceMetadata` (`L2253–2331`), `revokeSession` (`L2367–2454`), `consumeRateLimitAtomically` (`L2472–2613`), `resetRateLimit` (`L2662–2686`) | Routed all 11 Firestore REST HTTP paths through `firestoreFetchWithAuthRetry` and enforced `:runQuery` `Array.isArray` + shape/body validation in `executeRunQuery`. |
| `server/companion/__tests__/distributedWebSocket.test.ts` | `COL_PAIRING_CODES` import (`L34`); `F-AUD-03 Test A` (`L3215–3216`); `F-AUD-10 TEST A1` (`L11278–11508`), `TEST B1` (`L11510–11660`), `TEST B2` (`L11662–11883`), `TEST C1` (`L11885–12016`), `TEST C2` (`L12018–12100`) | Aligned `F-AUD-03 Test A` HTTP 401 `callCount` expectation (`1 -> 2` for 401 only) and added 5 deterministic `F-AUD-10` regression tests. |

### 5.2 Unchanged Pre-Existing Reports & Guarded Files (`VERIFIED`)
- Verified via `list_dir /reports`: `F-AUD-07-Initial-Inspection-Report.md`, `F-AUD-07-Completion-Report.md`, `F-AUD-08-Initial-Inspection-Report.md`, `F-AUD-08-Implementation-Design-Report.md`, `F-AUD-08-Production-Hardening-Review.md`, and `F-AUD-09-Implementation-Completion-Report.md` remain completely untouched.
- Confirmed via `server/companion/` and workspace inspection that no schema files (`types.ts`), `package.json`, `FileBackedDevCompanionStore`, `relay.ts`, or frontend files were modified.

---

## 6. Testing & Verification

### 6.1 Added & Aligned Regression Tests (`VERIFIED`)
1. `F-AUD-10 TEST A1 [Mock Fetch]: Concurrent OAuth & Metadata token refreshes are deduplicated, reuse valid cache, recover from failures, and handle expiry races` (`server/companion/__tests__/distributedWebSocket.test.ts:11278–11508`)
2. `F-AUD-10 TEST B1 [Mock Fetch]: HTTP 401 triggers exactly one controlled token-refresh retry across Firestore methods, fails immediately on second 401, and never retries non-401 errors` (`server/companion/__tests__/distributedWebSocket.test.ts:11510–11660`)
3. `F-AUD-10 TEST B2 [Mock Fetch]: Concurrent HTTP 401 responses share one refresh, reuse already-refreshed token, and preserve timeout & refresh-error classification` (`server/companion/__tests__/distributedWebSocket.test.ts:11662–11883`)
4. `F-AUD-10 TEST C1 [Mock Fetch]: Firestore :runQuery validates responses with Array.isArray, preserves valid arrays/empty arrays, and fails safely on malformed shapes and bodies` (`server/companion/__tests__/distributedWebSocket.test.ts:11885–12016`)
5. `F-AUD-10 TEST C2 [Mock Fetch]: Firestore :runQuery handles HTTP 401 followed by successful retry and HTTP 401 followed by second HTTP 401` (`server/companion/__tests__/distributedWebSocket.test.ts:12018–12100`)
- **Existing Test Alignment Note:** `F-AUD-03 Test A` (`distributedWebSocket.test.ts:3215–3216`) previously asserted `callCount === 1` for all non-retryable GET statuses including `401`. Updated strictly for `tc.status === 401` (`expectedCalls = tc.status === 401 ? 2 : 1`) to reflect F-AUD-10's required single token-refresh retry before immediate `401` failure; all non-401 statuses (`400`, `403`, `404`, `409`, `412`, `429`, `500`, `503`) remain at `1`.

### 6.2 Terminal Commands & Actual Outputs (`VERIFIED`)

1. **Focused F-AUD-10 Tests:**
   ```bash
   npx tsx --test --test-name-pattern="F-AUD-10" server/companion/__tests__/distributedWebSocket.test.ts
   ```
   - **Exit Code:** `0` (`5 / 5` passed, `0` failed, `0` skipped)
   - **Output:**
     ```text
     TAP version 13
     # Subtest: F-AUD-10 TEST A1 [Mock Fetch]: Concurrent OAuth & Metadata token refreshes are deduplicated, reuse valid cache, recover from failures, and handle expiry races
     ok 1 - F-AUD-10 TEST A1 [Mock Fetch]: Concurrent OAuth & Metadata token refreshes are deduplicated, reuse valid cache, recover from failures, and handle expiry races
       ---
       duration_ms: 224.123255
       type: 'test'
       ...
     # Subtest: F-AUD-10 TEST B1 [Mock Fetch]: HTTP 401 triggers exactly one controlled token-refresh retry across Firestore methods, fails immediately on second 401, and never retries non-401 errors
     ok 2 - F-AUD-10 TEST B1 [Mock Fetch]: HTTP 401 triggers exactly one controlled token-refresh retry across Firestore methods, fails immediately on second 401, and never retries non-401 errors
       ---
       duration_ms: 83.895924
       type: 'test'
       ...
     # Subtest: F-AUD-10 TEST B2 [Mock Fetch]: Concurrent HTTP 401 responses share one refresh, reuse already-refreshed token, and preserve timeout & refresh-error classification
     ok 3 - F-AUD-10 TEST B2 [Mock Fetch]: Concurrent HTTP 401 responses share one refresh, reuse already-refreshed token, and preserve timeout & refresh-error classification
       ---
       duration_ms: 113.603714
       type: 'test'
       ...
     # Subtest: F-AUD-10 TEST C1 [Mock Fetch]: Firestore :runQuery validates responses with Array.isArray, preserves valid arrays/empty arrays, and fails safely on malformed shapes and bodies
     ok 4 - F-AUD-10 TEST C1 [Mock Fetch]: Firestore :runQuery validates responses with Array.isArray, preserves valid arrays/empty arrays, and fails safely on malformed shapes and bodies
       ---
       duration_ms: 14.117564
       type: 'test'
       ...
     # Subtest: F-AUD-10 TEST C2 [Mock Fetch]: Firestore :runQuery handles HTTP 401 followed by successful retry and HTTP 401 followed by second HTTP 401
     ok 5 - F-AUD-10 TEST C2 [Mock Fetch]: Firestore :runQuery handles HTTP 401 followed by successful retry and HTTP 401 followed by second HTTP 401
       ---
       duration_ms: 2.509481
       type: 'test'
       ...
     1..5
     # tests 5
     # suites 0
     # pass 5
     # fail 0
     # cancelled 0
     # skipped 0
     # todo 0
     # duration_ms 1341.486262
     ```

2. **Full Companion Test Suite (`npm test`):**
   ```bash
   npm test
   ```
   - **Exit Code:** `0` (`131 / 131` passed, `0` failed, `0` skipped)
   - **Output Tail:**
     ```text
     ok 129 - HIGH-6.1: Production upgrade handler allows /ws/live and /ws/companion and immediately rejects all unknown paths (including vite-hmr)
       ---
       duration_ms: 20.566021
       type: 'test'
       ...
     ok 130 - HIGH-6.2: Development upgrade handler preserves Vite HMR while rejecting unknown paths and non-HMR root upgrades
       ---
       duration_ms: 11.756088
       type: 'test'
       ...
     ok 131 - HIGH-6.3: server.ts wires createServerUpgradeHandler directly onto server.on("upgrade")
       ---
       duration_ms: 0.919041
       type: 'test'
       ...
     1..131
     # tests 131
     # suites 0
     # pass 131
     # fail 0
     # cancelled 0
     # skipped 0
     # todo 0
     # duration_ms 34148.575914
     ```

3. **TypeScript Type Check (`npm run lint`):**
   ```bash
   npm run lint
   ```
   - **Exit Code:** `0`
   - **Output:**
     ```text
     > react-example@0.0.0 lint
     > tsc --noEmit
     ```

4. **Production Build (`npm run build`):**
   ```bash
   npm run build
   ```
   - **Exit Code:** `0`
   - **Output:**
     ```text
     > react-example@0.0.0 build
     > vite build
     vite v8.4.2 building client environment for production...
     transforming...
     ✓ 1693 modules transformed.
     rendering chunks...
     computing gzip size...
     dist/registerSW.js                          0.13 kB
     dist/manifest.webmanifest                   0.62 kB
     dist/index.html                             2.53 kB │ gzip:   0.97 kB
     dist/assets/index-kferGWR7.css             88.53 kB │ gzip:  14.43 kB
     dist/assets/rolldown-runtime-Dl_DZoUm.js    0.59 kB │ gzip:   0.35 kB
     dist/assets/vendor-icons-EgZ-9znb.js       24.70 kB │ gzip:   8.63 kB
     dist/assets/vendor-react-BTKGLHbJ.js      425.28 kB │ gzip: 129.37 kB
     dist/assets/index-CGwpiUuC.js             512.73 kB │ gzip: 110.32 kB
     dist/assets/vendor-three-BPy9QuG4.js      605.10 kB │ gzip: 151.00 kB
     ✓ built in 1.06s
     PWA v2.0.0
     mode      generateSW
     precache  21 entries (7193.61 KiB)
     files generated  dist/sw.js  dist/workbox-afac4cd2.js
     ```

---

## 7. Security & Regression Assessment

- **Security Impact (`VERIFIED`):**
  - **OAuth / Metadata Confidentiality & Availability:** Eliminates thundering-herd OAuth JWT exchanges and GCP Metadata Server saturation under concurrent load, clears failed in-flight promises immediately, prevents stale refresh races from poisoning cache, and never logs or surfaces access tokens or raw OAuth/Firestore payloads in error messages.
  - **Authentication Retry Safety:** The single-retry path in `firestoreFetchWithAuthRetry` operates purely at the Google Cloud IAM transport (`Authorization: Bearer`) layer on the exact same method, URL, headers, and body. It **cannot** bypass companion device/owner authorization, session revocation (`COL_REVOKED_SESSIONS`), replay-abuse preconditions (`COL_REPLAY_IDS` / `currentDocument: { exists: false }`), pairing CAS (`F-AUD-09`), or instance lease/fencing checks (`F-AUD-08`), because all domain preconditions and ownership checks remain unchanged inside the request body and Firestore commit preconditions.
  - **Fail-Closed `:runQuery` Parsing:** Malformed `:runQuery` responses fail cleanly as `CompanionStorageUnavailableError` (`MALFORMED_FIRESTORE_RESPONSE`) rather than returning silent empty arrays or throwing unhandled parser/type errors.
- **Regression Assessment (`VERIFIED`):**
  - `F-AUD-01` through `F-AUD-09`, `B1`–`B3`, `R1`–`R6`, and `HIGH-1`/`HIGH-3`/`HIGH-6` tests all pass (`131 / 131` total).
  - Firestore request timeout tiers (`firestoreRequestTimeoutMs`, `metadataRequestTimeoutMs`, `oauthTokenRequestTimeoutMs`), error classification (`FIRESTORE_UNAUTHENTICATED`, `OAUTH_TOKEN_ERROR`, `MALFORMED_FIRESTORE_RESPONSE`, `STORAGE_UNAVAILABLE`, `isTimeout`, `isAmbiguousOutcome`), atomic CAS operations, companion WebSocket lifecycle, distributed connection/pairing behavior, replay-abuse prevention, and instance lease/fencing protections remain intact.
- **Verification Basis (`VERIFIED` / `INFERENCES` / `UNVERIFIED ASSUMPTIONS`):**
  - **VERIFIED:** All 5 new F-AUD-10 unit/concurrency tests, all 131 tests in `npm test`, `tsc --noEmit`, and `vite build` passed with exit code `0` after the final source edit.
  - **INFERENCES:** Because `firestoreFetchWithAuthRetry` and `executeRunQuery` target standard Google OAuth 2.0 JWT bearer, GCE Metadata v1, and Firestore REST v1 `:runQuery` / `:commit` / document HTTP semantics, live Cloud Firestore and GCP Metadata responses matching those REST contracts will behave identically to the mock `fetchFn` / `SharedMockFirestoreV1Backend` harnesses.
  - **UNVERIFIED ASSUMPTIONS:** Live Google Cloud IAM / OAuth 2.0 endpoint, Cloud Run / GCE Metadata server, and live Cloud Firestore network calls were **not** executed in this offline/sandboxed environment.

---

## 8. Known Limitations

1. **Missing Initial Inspection Report:** `reports/F-AUD-10-Initial-Inspection-Report.md` referenced by the task prompt does not exist in `/reports/`; inspection findings were established directly from `server/companion/store.ts` and `server/companion/__tests__/distributedWebSocket.test.ts`.
2. **Mocked Cloud Dependencies:** All OAuth, Metadata, and Firestore tests used mock `fetchFn` handlers and `SharedMockFirestoreV1Backend` rather than live Google Cloud services.
3. **`F-AUD-03 Test A` 401 Expectation Adjustment:** The existing `F-AUD-03 Test A` assertion for HTTP `401` (`distributedWebSocket.test.ts:3215–3216`) was updated from `1` call to `2` calls strictly for status `401` so that F-AUD-10's mandatory single token-refresh retry is honored while keeping all non-401 expectations (`1` call) untouched.
4. **No Git History in Workspace:** `/app/applet` is not initialized as a git repository (`git status` unavailable), so modified-file verification was performed directly via filesystem inspection (`list_dir`, `grep`, `view_file`).

---

## 9. Acceptance Criteria

- [x] Concurrent OAuth / Metadata token refreshes share a single in-flight promise (`store.ts:1042–1065`).
- [x] Valid cached token is reused without refresh, 60-second pre-expiry refresh semantics are preserved, failed refreshes clear `inFlightTokenRefresh` for clean recovery, and stale-refresh race overwrites are prevented via `tokenGeneration` (`L928–1065`).
- [x] HTTP `401` across all 11 Firestore REST request paths triggers stale token invalidation, deduplicated refresh (or concurrent valid token reuse), and **exactly one** controlled retry, failing immediately on a second `401` (`L1067–1170`).
- [x] Non-401 errors never trigger auth retries; original method, URL, headers, body, timeouts, and `AbortSignal` are preserved.
- [x] `:runQuery` response parsing in `executeRunQuery` validates with `Array.isArray` and rejects `null`, objects, strings, empty bodies, malformed JSON, and malformed row/document entries safely while preserving valid arrays and `[]` (`L1237–1353`).
- [x] No global mutable state, schema changes, dependency changes, unrelated edits, or regressions to F-AUD-01 through F-AUD-09.
- [x] Focused F-AUD-10 tests pass (`5 / 5`, exit `0`).
- [x] Complete test suite passes (`131 / 131`, exit `0`).
- [x] TypeScript verification (`npm run lint`) passes (exit `0`).
- [x] Production build (`npm run build`) passes (exit `0`).
- [x] Mandatory completion report created and validated (`reports/F-AUD-10-Implementation-Completion-Report.md`).

---

## 10. Final Verdict

**PASS — F-AUD-10 IMPLEMENTED & VERIFIED**

*(Verified against `SharedMockFirestoreV1Backend` and deterministic mock `fetchFn` harnesses; live Google Cloud OAuth, Metadata Server, and Cloud Firestore verification was not performed.)*

---

## 11. Next Step

Stop here and await explicit user approval before starting any subsequent task (such as F-AUD-11).
