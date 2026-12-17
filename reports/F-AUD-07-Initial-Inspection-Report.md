# F-AUD-07 — Initial Inspection & Security Audit Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | F-AUD-07 (Initial Inspection & Security Audit) |
| **Finding Title** | **F-AUD-07: Replay Abuse Prevention** (`VERIFIED` topic from session audit series; original external audit prose `UNVERIFIED` in repo) |
| **Preceding Task** | F-AUD-06 (Task 9.5.0R-B3-R6 — Stale Instance Cleanup Starvation Remediation) |
| **Task Mode** | Strictly Inspection-Only (no source edits, no dependency changes, no infra/schema/Git modifications) |
| **Target Subsystems** | Companion WebSocket Relay (`server/companion/relay.ts`), Replay Storage (`server/companion/store.ts`), Crypto Helpers (`server/companion/crypto.ts`), Protocol Types (`server/companion/types.ts`), Rate Limiter (`server/companion/rateLimiter.ts`), Test Suites (`server/companion/__tests__/*.test.ts`) |
| **Report Artifact** | `reports/F-AUD-07-Initial-Inspection-Report.md` |

---

## 2. Executive Summary

- **Finding Identification Status:** `VERIFIED` that prior session audit scope defines **F-AUD-07** as **Replay Abuse Prevention** (distinct from F-AUD-05 instance registration, F-AUD-06 stale instance cleanup, F-AUD-08 clock skew/connection fencing, etc.). However, `VERIFIED` that no standalone original external audit markdown/document containing the verbatim auditor severity, exact prose, or pre-written acceptance criteria for `F-AUD-07` exists inside the workspace (`UNVERIFIED` original external document).
- **Reproducibility Verdict:** **F-AUD-07 IS NOT RESOLVED — REPRODUCIBLE BY CODE INSPECTION (`VERIFIED`).** Although distributed single-use `messageId` deduplication (`B3` / `HIGH-4`) is already implemented via `registerDistributedReplayId` and `evo_companion_replay_ids`, multiple high-impact replay-abuse and storage-amplification weaknesses remain active in the current code:
  1. **Unauthenticated & Pre-Rate-Limit Persistent Write Amplification (`VERIFIED`):** `CompanionRelayService.handleMessage` (`server/companion/relay.ts:2495`) persists a new document in `evo_companion_replay_ids` (`registerDistributedReplayId` → `registerMessageReplayAtomically`) **before** checking authentication (`state.authenticated`), **before** invoking `pairRateLimiter` / `authRateLimiter`, and **before** validating payload schemas or device credentials. Every unauthenticated or rate-limited WebSocket frame with a fresh `messageId` still forces a Firestore `:commit` write.
  2. **Attacker-Controlled Pre-Auth Replay Scope (`VERIFIED`):** Unauthenticated `PAIR_REQUEST` and `DEVICE_HELLO` messages construct `scope = preauth:${envelope.type}:${candidateDeviceId}` (`server/companion/relay.ts:2621–2628`) from untrusted `payload.deviceId` prior to rate limiting or credential verification.
  3. **Unbounded Authenticated Message / Replay Flooding (`VERIFIED`):** Once authenticated, `HEARTBEAT`, `HEARTBEAT_ACK`, and `DEVICE_STATUS` handlers (`server/companion/relay.ts:3261–3413`) enforce no per-device or per-socket message rate/burst limit, enabling a single connected client to drive unbounded `:commit` writes to `evo_companion_replay_ids` (plus device heartbeat PATCHes and connection lease commits).
  4. **Missing Socket Connection / Idle / Abuse Throttling (`VERIFIED`):** `onConnection` (`server/companion/relay.ts:2362–2383`) imposes no unauthenticated socket idle timeout, no connection concurrency/upgrade cap, and no backoff/disconnect escalation for repeated `DUPLICATE_MESSAGE_ID` or malformed frames.
  5. **Replay TTL Edge & Dev-Store Pruning Bounds (`VERIFIED`):** `REPLAY_ID_TTL_MS` (`server/companion/types.ts:19`) equals `MESSAGE_TIMESTAMP_SKEW_MS * 2` (`600_000 ms`) with zero margin above the `[nowMs - 5m, nowMs + 5m]` `sentAt` acceptance window (and `validateEnvelopeStructure` calls `this.nowFn()` separately from `handleMessage`), while `FileBackedDevCompanionStore.pruneExpiredSecurityRecords` (`server/companion/store.ts:4315–4322`) only prunes up to `MAX_DEV_PRUNE_PER_WRITE = 50` entries across all collections per write.
- **Key Regression Dependency Discovered (`VERIFIED`):** `server/companion/__tests__/companion.test.ts:842–855` explicitly asserts that sending two unauthenticated `HEARTBEAT` messages with the same `messageId` returns `UNAUTHORIZED` on the first and `DUPLICATE_MESSAGE_ID` on the second. Reordering `handleMessage` to reject unauthenticated `HEARTBEAT` before persisting replay IDs will directly affect that test assertion and must be coordinated cleanly during implementation.

---

## 3. Initial Project State

- **Runtime & Tooling (`VERIFIED`):**
  - Node.js `v22.24.0`, npm `10.9.9`.
  - Workspace is not a Git repository (`git rev-parse --is-inside-work-tree` returned `fatal: not a git repository (or any of the parent directories): .git`).
  - `reports/` directory did not exist prior to this inspection report.
- **Repository Documentation State (`VERIFIED`):**
  - `docs/` contains: `COMPANION_PROTOCOL.md`, `DEVELOPMENT_HISTORY.md`, `GITHUB_BACKUP_MANIFEST.md`, `PROJECT_ARCHITECTURE.md`, and `SECURITY_STATUS.md`.
  - None of the files in `docs/` contain an independent audit section enumerating `F-AUD-01` through `F-AUD-13`.
  - `docs/SECURITY_STATUS.md` (`L21`, `L52`) still reflects an earlier B2/GIT snapshot (mentioning 37 tests and an older in-memory `seenMessageIds` cache that was already replaced in B3 by distributed `evo_companion_replay_ids`).
  - Searching the entire workspace for `F-AUD` yields matches only inside `server/companion/__tests__/distributedWebSocket.test.ts` (for `F-AUD-01` through `F-AUD-06`) and comments in `server/companion/relay.ts` (`F-AUD-05`, `F-AUD-06`) / `server/companion/store.ts`.
- **Baseline Verification State (`VERIFIED`):**
  - `npm test` (`tsx --test server/companion/__tests__/*.test.ts`): **110 / 110 passing** (0 failures, 0 skipped, ~30.86s).
    - `companion.test.ts`: 15 tests
    - `distributedSecurity.test.ts`: 10 tests
    - `securityHardening.test.ts`: 12 tests
    - `distributedWebSocket.test.ts`: 73 tests
  - `npm run lint` (`tsc --noEmit`): **exit code 0**.

---

## 4. Implementation Details / Inspection Findings

### 4.1 Current Distributed Replay Architecture (`VERIFIED`)

1. **Constants & Record Schema (`server/companion/types.ts`):**
   - `MAX_COMPANION_MESSAGE_BYTES = 16 * 1024` (`L3`)
   - `MESSAGE_TIMESTAMP_SKEW_MS = 5 * 60 * 1000` (5 minutes, `L7`)
   - `FIRESTORE_TTL_SAFETY_BUFFER_MS = 5 * 60 * 1000` (5 minutes, `L8`)
   - `REPLAY_ID_TTL_MS = MESSAGE_TIMESTAMP_SKEW_MS * 2` (10 minutes, `L19`)
   - `ReplayScopeType = 'device' | 'preauth' | 'unauth'` (`L360`)
   - `ReplayIdRecord` (`L362–372`) stores `replayKey`, `protocolVersion`, `scopeType`, optional `deviceId`, `recordedAt`, `recordedAtMs`, `expiresAt`, `expiresAtMs`, `expireAt`.
   - `CompanionStore.registerMessageReplayAtomically(record: ReplayIdRecord): Promise<boolean>` (`L659`).

2. **Key Derivation (`server/companion/crypto.ts:211–224`):**
   - `hashReplayId(protocolVersion, scope, messageId, serverSecret)` computes:
     `HMAC-SHA256("evo-companion-replay-v" + protocolVersion + ":" + serverSecret, normalizedScope + "\0" + normalizedMessageId)`
     and returns `replay_v${protocolVersion}_${digest}`.
   - `CompanionRelayService` passes `this.pairingHashSecret` (`server/companion/relay.ts:2635`), wired from `companionAuth.config.sessionSecret` in `server.ts:558`.

3. **WebSocket Entry, Validation & Replay Persistence (`server/companion/relay.ts`):**
   - `wss` (`L324–327`) uses `{ noServer: true, maxPayload: MAX_COMPANION_MESSAGE_BYTES }`, mounted via `handleUpgrade` (`L370–378`) from `createServerUpgradeHandler` (`server/wsUpgrade.ts:61–64`, `server.ts:1904–1906`).
   - `onConnection` (`L2362–2383`) resolves client IP (`resolveClientIpFromIncomingMessage`), initializes `SocketState`, and attaches `message`, `close`, and `error` listeners.
   - `handleMessage` (`L2452–2531`) executes in this exact sequence:
     1. Checks `rawBytes.byteLength > MAX_COMPANION_MESSAGE_BYTES` (`L2470–2474`, closes with `1009`).
     2. Parses JSON (`L2476–2482`).
     3. Calls `validateEnvelopeStructure(parsed)` (`L2484–2488`), which checks `protocolVersion === 1` (`L2543`), `INCOMING_TYPES` membership (`L2551`), trimmed `messageId` length `8..128` (`L2559–2569`), ISO-8601 `sentAt` within `Math.abs(this.nowFn() - sentAtMs) <= MESSAGE_TIMESTAMP_SKEW_MS` (`L2571–2586`), and object `payload` (`L2588–2594`).
     4. Calls `this.registerDistributedReplayId(state, envelope, nowMs)` at `L2495` **unconditionally before any handler dispatch**.
     5. If `registerDistributedReplayId` returns `false`, replies `ERROR` (`DUPLICATE_MESSAGE_ID`) at `L2497` and returns.
     6. Otherwise updates `state.lastActivityAt = nowMs` (`L2501`) and dispatches `switch (envelope.type)` (`L2503–2519`) to `handlePairRequest`, `handleDeviceHello`, `handleHeartbeat`, `handleHeartbeatAck`, or `handleDeviceStatus`.
   - `registerDistributedReplayId` (`L2608–2651`) assigns:
     - `scopeType = 'device'`, `scope = dev:${state.deviceId}` when `state.authenticated && state.deviceId` (`L2617–2620`).
     - `scopeType = 'preauth'`, `scope = preauth:${envelope.type}:${candidateDeviceId}` when unauthenticated `DEVICE_HELLO` or `PAIR_REQUEST` includes `payload.deviceId` matching `DEVICE_ID_REGEX` (`L2621–2629`).
     - `scopeType = 'unauth'`, `scope = unauth:${state.ip}` for all other unauthenticated frames (including unauthenticated `HEARTBEAT`, `HEARTBEAT_ACK`, `DEVICE_STATUS`, or malformed `deviceId`, `L2613–2615`).

4. **Store Persistence (`server/companion/store.ts`):**
   - `FirestoreCompanionStore.registerMessageReplayAtomically` (`L3358–3391`) validates regex/finite bounds and issues a single Firestore REST v1 `:commit` to `evo_companion_replay_ids/${record.replayKey}` with `currentDocument: { exists: false }` and `expireAt: toFirestoreTimestamp(expireAtMs)`. Returns `true` on `'ok'` and `false` on `'conflict'`.
   - `UnconfiguredCompanionStore.registerMessageReplayAtomically` (`L3639–3641`) fails closed (`this.fail()`).
   - `FileBackedDevCompanionStore.registerMessageReplayAtomically` (`L4952–4964`) checks `record.replayKey in this.state.replayIds`, inserts synchronously, calls `this.pruneExpiredSecurityRecords(record.recordedAtMs)` (capped at `MAX_DEV_PRUNE_PER_WRITE = 50` across all 5 security maps, `L239`, `L4297–4339`), and calls `await this.persist()`.

---

### 4.2 Detailed Replay Abuse Findings & Root Cause Analysis

#### Finding F-AUD-07.1 — Unauthenticated & Pre-Rate-Limit Persistent Replay Store Write Amplification (`VERIFIED`)
- **Locations:** `server/companion/relay.ts:2494–2519` (`handleMessage`), `L2608–2651` (`registerDistributedReplayId`), `L2653–2671` (`handlePairRequest`), `L2834–2845` (`handleDeviceHello`), `L3261–3413` (`handleHeartbeat`, `handleHeartbeatAck`, `handleDeviceStatus`).
- **Root Cause:** `handleMessage` executes `registerDistributedReplayId()` (`L2495`) **before**:
  1. Enforcing authentication (`state.authenticated`) on post-auth-only message types (`HEARTBEAT`, `HEARTBEAT_ACK`, `DEVICE_STATUS`),
  2. Consuming `this.pairRateLimiter` (`L2664`) or `this.authRateLimiter` (`L2840`),
  3. Checking `this.pairingHashSecret` (`L2658` checks `!this.pairingHashSecret` in `handlePairRequest`, whereas `registerDistributedReplayId` at `L2635` executes first),
  4. Validating basic required payload shape/credentials.
- **Abuse Vector:**
  - Any unauthenticated client can open `/ws/companion` and send `HEARTBEAT`, `HEARTBEAT_ACK`, or `DEVICE_STATUS` envelopes with unique `messageId`s: `handleMessage` writes a durable Firestore document in `evo_companion_replay_ids` for **every frame**, only then rejecting the frame as `UNAUTHORIZED` inside the handler (`L3273`, `L3317`, `L3358`). There is **zero rate limit** on unauthenticated `HEARTBEAT` / `HEARTBEAT_ACK` / `DEVICE_STATUS`!
  - Even for `PAIR_REQUEST` and `DEVICE_HELLO`, once `pairRateLimiter` (10/10m) or `authRateLimiter` (15/10m) is exhausted, **every subsequent rejected/rate-limited frame still causes a new Firestore `:commit` write into `evo_companion_replay_ids` at `L2495`** before `handlePairRequest` (`L2665`) or `handleDeviceHello` (`L2841`) returns `RATE_LIMITED`.
  - Additionally, `state.lastActivityAt = nowMs` (`L2501`) is updated before handler authorization/rate-limiting succeeds.

#### Finding F-AUD-07.2 — Attacker-Controlled `deviceId` in Pre-Auth Replay Scope (`VERIFIED`)
- **Location:** `server/companion/relay.ts:2621–2628` (`registerDistributedReplayId`).
- **Root Cause:** For unauthenticated `DEVICE_HELLO` or `PAIR_REQUEST`, `scope` is set to `preauth:${envelope.type}:${candidateDeviceId}` (`L2626`) and `deviceId` is persisted on the `ReplayIdRecord` (`L2644`) purely from unverified `envelope.payload.deviceId`, before rate limiting or credential verification.
- **Abuse Vector:**
  - While random UUIDv4 `messageId`s prevent cross-device collision against honest devices using fresh UUIDs, an unauthenticated attacker can associate arbitrary `evo_companion_replay_ids` pollution records with a victim's known `deviceId`, and if a legitimate client ever used deterministic/counter-based `messageId`s in `PAIR_REQUEST`/`DEVICE_HELLO`, an attacker knowing `deviceId` and predicting `messageId` could pre-register the `preauth` replay key (`scope` omits client IP).

#### Finding F-AUD-07.3 — Unbounded Authenticated Replay / Frame Flooding (`VERIFIED`)
- **Location:** `server/companion/relay.ts:2495–2519`, `L3261–3413` (`handleHeartbeat`, `handleHeartbeatAck`, `handleDeviceStatus`).
- **Root Cause:** There is no per-device or per-socket message rate limiter (`DistributedRateLimiter` only covers `admin_login`, `pair_request`, `device_auth` in `server/companion/types.ts:184`).
- **Abuse Vector:** A single authenticated device socket (or stolen device credential prior to revocation) can stream continuous `HEARTBEAT`, `HEARTBEAT_ACK`, or `DEVICE_STATUS` frames with fresh `messageId`s. Each frame triggers at least 3 Firestore writes/reads (`registerMessageReplayAtomically` `:commit`, `updateDeviceHeartbeat` `GET`+`PATCH`, `renewDeviceConnectionLeaseAtomically` `GET`+`GET`+`:commit`, plus `updateDeviceMetadata` `GET`+`PATCH` on `DEVICE_STATUS`), creating severe quota/cost amplification.

#### Finding F-AUD-07.4 — Unbounded Unauthenticated WebSocket Connections & Repeated-Abuse Tolerance (`VERIFIED`)
- **Locations:** `server/companion/relay.ts:2362–2383` (`onConnection`), `L2484–2530` (`handleMessage`), `L4090–4164` (`startHeartbeatMonitor`).
- **Root Cause:**
  1. `startHeartbeatMonitor` (`L4090–4164`) only tracks `this.localDeviceSockets` (authenticated) and `this.localPendingPairSockets` (waiting pair approval). Unauthenticated `/ws/companion` connections that never authenticate or never pair have no idle/auth timeout and remain open indefinitely.
  2. `onConnection` enforces no per-IP or global WebSocket connection limit on `/ws/companion`.
  3. `handleMessage` (`L2485–2499`) never closes or throttles a socket that repeatedly sends `DUPLICATE_MESSAGE_ID`, `INVALID_TIMESTAMP`, `INVALID_JSON`, or `UNAUTHORIZED` frames.
  4. `validateEnvelopeStructure` (`L2560–2563, L2601`) allows arbitrary characters in `messageId` (`8..128` after `.trim()`, without character-set restriction).

#### Finding F-AUD-07.5 — Replay Window Boundary & Dev-Store Pruning Bounds (`VERIFIED`)
- **Locations:** `server/companion/types.ts:7–19`, `server/companion/relay.ts:2491,2578–2586,2637–2638`, `server/companion/store.ts:239,3376–3391,4315–4322,4952–4964`.
- **Root Cause:**
  1. `REPLAY_ID_TTL_MS` (`600_000 ms`) equals `2 * MESSAGE_TIMESTAMP_SKEW_MS` (`2 * 300_000 ms`). A message created with `sentAt = T0 + 5m` is accepted at `T0` and remains inside `[nowMs - 5m, nowMs + 5m]` (`<=`, `L2580`) up through `T0 + 10m` — the exact millisecond `expiresAtMs` (`T0 + 10m`) arrives. Also `validateEnvelopeStructure` reads `this.nowFn()` (`L2579`) independently of `handleMessage` (`L2491`).
  2. `FirestoreCompanionStore.registerMessageReplayAtomically` relies entirely on `currentDocument: { exists: false }` and background Firestore TTL deletion (`expireAt`), which GCP docs note is asynchronous (up to 72 hours) — `INFERRED` safe against premature replay reuse, though `registerMessageReplayAtomically` itself ignores `expiresAtMs` if an expired doc still exists (which actually lengthens replay rejection rather than allowing replay, provided the same `messageId` isn't legitimately reused after 10m).
  3. In `FileBackedDevCompanionStore.pruneExpiredSecurityRecords` (`L4315–4322`), pruning stops after `MAX_DEV_PRUNE_PER_WRITE = 50` total deletions across all 5 maps, allowing unbounded accumulation in `.evo-companion-dev-store.json` under bursts > 50/write.

#### Finding F-AUD-07.6 — Recommended Minimal Implementation Approach (`PROPOSED`)
To remediate `F-AUD-07` cleanly with minimal disruption to `B1–B3` and `R1–R6`:
1. **Gate `registerDistributedReplayId` Behind Authentication & Pre-Auth Rate Limits (`PROPOSED`):**
   - Reject unauthenticated `HEARTBEAT`, `HEARTBEAT_ACK`, and `DEVICE_STATUS` **before** calling `registerDistributedReplayId` (preventing unauthenticated clients from writing arbitrary `unauth:*` records into `evo_companion_replay_ids`).
   - For `PAIR_REQUEST` and `DEVICE_HELLO`, validate basic required envelope/payload invariants and check/consume `pairRateLimiter` / `authRateLimiter` (and `!this.pairingHashSecret`) **before** writing to `evo_companion_replay_ids` — or short-circuit rate-limited/invalid requests before allocating persistent replay documents — so blocked/abusive floods cannot exhaust Firestore replay storage.
   - Note: Evaluate `companion.test.ts:842–855` carefully, as it currently tests `DUPLICATE_MESSAGE_ID` using two unauthenticated `HEARTBEAT` messages. Either move/update that test to authenticate first (or test duplicate `messageId` on a valid `PAIR_REQUEST`/`DEVICE_HELLO`/authenticated `HEARTBEAT`) if unauthenticated `HEARTBEAT`s are rejected before replay recording.
2. **Add Bounded Authenticated Message Rate/Burst Limiting & Socket Abuse Protections (`PROPOSED`):**
   - Enforce a per-socket/per-device message token bucket (or sliding window) in `CompanionRelayService` for authenticated messages and pre-auth frames (plus disconnect/escalation threshold after consecutive `DUPLICATE_MESSAGE_ID` / malformed / unauthorized frames, e.g., closing with `4008`/`1008`).
   - Enforce an unauthenticated handshake/idle timeout (closing idle unauthenticated `/ws/companion` sockets) and bounded active/unauthenticated WebSocket connection limits (`per-IP` and/or global cap on `wss.clients`) in `onConnection` / `handleUpgrade`.
3. **Tighten Envelope & Replay Window Invariants (`PROPOSED`):**
   - Pass a single `nowMs` snapshot from `handleMessage` into `validateEnvelopeStructure` and `registerDistributedReplayId` (`PROPOSED`).
   - Ensure `REPLAY_ID_TTL_MS` strictly exceeds the maximum `sentAt` acceptance window (e.g., `MESSAGE_TIMESTAMP_SKEW_MS * 2 + buffer` or strict `<` boundary check, `PROPOSED`) and constrain `messageId` character set (e.g., printable ASCII / UUID-safe regex) if compatible with existing clients/tests (`PROPOSED`).

---

## 5. Evidence

### 5.1 Exact Source References (`VERIFIED`)

| File | Symbol / Section | Lines | Verified Observation |
|---|---|---|---|
| `server/companion/types.ts` | `MAX_COMPANION_MESSAGE_BYTES`, `MESSAGE_TIMESTAMP_SKEW_MS`, `REPLAY_ID_TTL_MS` | `3`, `7–8`, `19` | `16 KiB` frame cap; `5m` skew; `REPLAY_ID_TTL_MS = 2 * skew` (`10m`); `FIRESTORE_TTL_SAFETY_BUFFER_MS = 5m`. |
| `server/companion/types.ts` | `RateLimitScope`, `ReplayScopeType`, `ReplayIdRecord`, `CompanionStore` | `184`, `360–372`, `659` | Only `admin_login`, `pair_request`, `device_auth` have distributed rate limits; `ReplayScopeType = 'device' \| 'preauth' \| 'unauth'`. |
| `server/companion/crypto.ts` | `hashReplayId` | `211–224` | HMAC-SHA256 with `evo-companion-replay-v${protocolVersion}:${serverSecret}` over `${scope}\0${messageId}`. |
| `server/companion/relay.ts` | `CompanionRelayOptions` / constructor / `wss` | `146–334` | `pairRateLimiter` (`10/10m`), `authRateLimiter` (`15/10m`), `WebSocketServer({ noServer: true, maxPayload: 16 KiB })`. |
| `server/companion/relay.ts` | `onConnection` | `2362–2383` | No unauthenticated socket count cap, no handshake timeout, no frame abuse counter. |
| `server/companion/relay.ts` | `handleMessage` | `2452–2531` | Calls `registerDistributedReplayId` at `L2495` **before** `switch (envelope.type)` (`L2503`), updating `state.lastActivityAt` at `L2501`. |
| `server/companion/relay.ts` | `validateEnvelopeStructure` | `2533–2606` | Checks `protocolVersion`, `type`, trimmed `messageId` length `8..128` (no charset check), `sentAt` using independent `this.nowFn()` (`L2579`). |
| `server/companion/relay.ts` | `registerDistributedReplayId` | `2608–2651` | Derives `preauth:${type}:${candidateDeviceId}` from unverified `payload.deviceId` (`L2621–2628`), or `unauth:${state.ip}` (`L2614`). |
| `server/companion/relay.ts` | `handlePairRequest` | `2653–2671` | Checks `!this.pairingHashSecret` (`L2658`) and `pairRateLimiter.consume` (`L2664`) *after* `registerDistributedReplayId`. |
| `server/companion/relay.ts` | `handleDeviceHello` | `2834–2845` | Checks `authRateLimiter.consume` (`L2840`) *after* `registerDistributedReplayId`. |
| `server/companion/relay.ts` | `handleHeartbeat`, `handleHeartbeatAck`, `handleDeviceStatus` | `3261–3413` | Checks `state.authenticated` *after* `registerDistributedReplayId`; no per-device frame/replay rate limit. |
| `server/companion/relay.ts` | `startHeartbeatMonitor` | `4090–4164` | Sweeps only `localDeviceSockets` and `localPendingPairSockets`; ignores idle unauthenticated sockets. |
| `server/companion/store.ts` | `FirestoreCompanionStore.registerMessageReplayAtomically` | `3358–3391` | Issues Firestore `:commit` with `currentDocument: { exists: false }` and `timestampValue` `expireAt`. |
| `server/companion/store.ts` | `UnconfiguredCompanionStore.registerMessageReplayAtomically` | `3639–3641` | Fails closed (`this.fail()`). |
| `server/companion/store.ts` | `FileBackedDevCompanionStore.registerMessageReplayAtomically` & `pruneExpiredSecurityRecords` | `239`, `4297–4339`, `4952–4964` | Synchronous replay check+insert; pruning capped at `MAX_DEV_PRUNE_PER_WRITE = 50` across all 5 security tables. |
| `server/companion/__tests__/companion.test.ts` | Test `10` | `842–855` | Relies on unauthenticated `HEARTBEAT` registering `messageId` and returning `DUPLICATE_MESSAGE_ID` on repeat. |
| `server/companion/__tests__/distributedWebSocket.test.ts` | `B3-D.1` | `1661–1744` | Tests cross-instance `DUPLICATE_MESSAGE_ID`, device scoping, `timestampValue` `expireAt`, and `COL_REPLAY_IDS` fail-closed outage. |

### 5.2 Workspace Search Output (`VERIFIED`)

Command:
```bash
grep -rnE "replay|REPLAY|pairRateLimiter|authRateLimiter|MAX_COMPANION_MESSAGE_BYTES" server/companion/
```
Confirmed `registerMessageReplayAtomically` is invoked in production paths exclusively from `CompanionRelayService.registerDistributedReplayId` (`server/companion/relay.ts:2640` via `handleMessage` `L2495`) and implemented across `FirestoreCompanionStore` (`store.ts:3358`), `UnconfiguredCompanionStore` (`store.ts:3639`), and `FileBackedDevCompanionStore` (`store.ts:4952`).

---

## 6. Testing & Verification

### 6.1 Commands Executed During This Inspection (`VERIFIED`)

1. **Test Suite:** `npm test` (`tsx --test server/companion/__tests__/*.test.ts`)
   - **Exit Code:** `0`
   - **Observed Summary:**
     ```text
     1..110
     # tests 110
     # suites 0
     # pass 110
     # fail 0
     # cancelled 0
     # skipped 0
     # todo 0
     # duration_ms 30860.198441
     ```
2. **TypeScript Check:** `npm run lint` (`tsc --noEmit`)
   - **Exit Code:** `0`

### 6.2 Existing Replay & Rate-Limit Test Coverage (`VERIFIED`)

- `server/companion/__tests__/companion.test.ts`:
  - `Test 10` (`L805–860`): Rejects invalid JSON, wrong `protocolVersion`, disallowed message type, skewed timestamp, and duplicate `messageId` (currently using unauthenticated `HEARTBEAT`, `L842–855`).
  - `Test 11` (`L866–878`): Rejects `> 16 KiB` messages with WS `1009`.
  - `Test 13` (`L963–1029`): Rate limiting on admin login (`429`) and `PAIR_REQUEST`.
- `server/companion/__tests__/distributedSecurity.test.ts`:
  - `B2.7–8`, `B2.9`, `B2.10` (`L744–1053`): Shared `DistributedRateLimiter` across instances, concurrency CAS, fail-closed storage outages.
- `server/companion/__tests__/distributedWebSocket.test.ts`:
  - `B3-D.1` (`L1661–1744`): Cross-instance replay rejection (`nodeA` → `nodeB`), device-identity scoping, `timestampValue` `expireAt` inspection, and `COL_REPLAY_IDS` outage fail-closed `STORAGE_UNAVAILABLE`.
  - `R2` commit/timeout fault injection (`L2089–2108`, `L3378–3392`).
- **Missing Coverage (`VERIFIED`):** No existing tests verify:
  - Zero `evo_companion_replay_ids` writes when receiving unauthenticated `HEARTBEAT`/`HEARTBEAT_ACK`/`DEVICE_STATUS` or rate-limited `PAIR_REQUEST`/`DEVICE_HELLO`;
  - Bounded frame / replay flood throttling on authenticated or unauthenticated WebSockets;
  - Disconnect/throttling upon repeated `DUPLICATE_MESSAGE_ID` / malformed frames;
  - Idle unauthenticated WebSocket timeout and socket connection caps;
  - Boundary behavior at `sentAt = nowMs ± MESSAGE_TIMESTAMP_SKEW_MS` vs `REPLAY_ID_TTL_MS`.

### 6.3 Required Regression Tests for Future Implementation (`PROPOSED`)

- **Test 1:** Unauthenticated `HEARTBEAT` / `HEARTBEAT_ACK` / `DEVICE_STATUS` rejected (`UNAUTHORIZED`) with **0** `:commit` writes to `evo_companion_replay_ids`.
- **Test 2:** Rate-limited `PAIR_REQUEST` / `DEVICE_HELLO` flood rejected (`RATE_LIMITED`) with **0** `:commit` writes to `evo_companion_replay_ids` once rate limit is exhausted (or before replay allocation).
- **Test 3:** Malformed/invalid-credential/missing-secret pre-auth frames do not pollute `evo_companion_replay_ids` (`preauth:*` cannot be weaponized for arbitrary write amplification).
- **Test 4:** Authenticated device flood of `HEARTBEAT` / `DEVICE_STATUS` frames with unique `messageId`s is bounded/throttled without unbounded Firestore `:commit` amplification.
- **Test 5:** Repeated `DUPLICATE_MESSAGE_ID` / invalid frame abuse on a single socket triggers throttling or socket termination (`1008`/`4008`), and idle unauthenticated `/ws/companion` connections time out cleanly.
- **Test 6:** Single `nowMs` snapshot and replay TTL strictly cover the maximum `sentAt` skew acceptance window (`+MESSAGE_TIMESTAMP_SKEW_MS` through `-MESSAGE_TIMESTAMP_SKEW_MS`).
- **Test 7:** Existing `B3-D.1` cross-instance replay deduplication, fail-closed `COL_REPLAY_IDS` outage, and `B1–B3` / `R1–R6` behaviors remain intact.

---

## 7. Security & Regression Assessment

- **Security Implications of Current State (`VERIFIED`):**
  - **Firestore Write Quota / Cost Exhaustion & Availability DoS:** Unauthenticated remote attackers on `/ws/companion` can bypass `pairRateLimiter` and `authRateLimiter` (by sending `HEARTBEAT`/`DEVICE_STATUS`, or continuing past rate limits on `PAIR_REQUEST`/`DEVICE_HELLO`) and trigger 1 Firestore `:commit` write per 16 KiB frame into `evo_companion_replay_ids`, degrading relay availability or exhausting Firestore write quotas/storage.
  - **Authenticated Amplification:** A single authenticated device can multiply each WS frame into >=3 Firestore round-trips (`evo_companion_replay_ids` + `evo_companion_devices` + `evo_companion_connections`) without per-session throttling.
  - **Socket Resource Exhaustion:** Unauthenticated WebSocket connections can linger indefinitely without handshake/idle timeout or connection caps.
- **Regression Risks During Future Remediation (`VERIFIED` / `INFERRED`):**
  - **`companion.test.ts:842–855` (`VERIFIED`):** Rejecting unauthenticated `HEARTBEAT` prior to `registerDistributedReplayId` changes the second response in `Test 10` (`L853–854`) from `DUPLICATE_MESSAGE_ID` to `UNAUTHORIZED` unless `Test 10` authenticates (or uses a pre-auth replay-checked message within rate limits) to verify `DUPLICATE_MESSAGE_ID`.
  - **`B3-D.1` Outage Fail-Closed Semantics (`VERIFIED`):** Any reordering must preserve fail-closed `STORAGE_UNAVAILABLE` if `COL_REPLAY_IDS` fails for legitimate authenticated or allowed pre-auth messages (`distributedWebSocket.test.ts:1715–1720`).
  - **Clock Injection / Deterministic Tests (`VERIFIED`):** Any new timers (e.g., unauthenticated handshake timeout or rate-limiter windows) must use `this.nowFn` cleanly and unref/clear all timers in `shutdown()` and `terminateUngracefullyForTest()` so `B3` / `F-AUD-05` / `F-AUD-06` tests never leak handles or hang Node's event loop.

---

## 8. Known Limitations

1. **Original Audit Document Absent in Workspace (`UNVERIFIED`):** No original independent audit specification file exists in the repository for `F-AUD-07`. The finding title (`Replay Abuse Prevention`) is `VERIFIED` from prior session audit scope, whereas the auditor's original verbatim severity rating, exact wording, and pre-defined acceptance checklist are `UNVERIFIED` from disk alone.
2. **Mock-Only Firestore Verification (`VERIFIED`):** All 110 automated tests execute against `SharedMockFirestoreV1Backend` and `FileBackedDevCompanionStore`; live Cloud Firestore TTL deletion timing, quota limits, and multi-instance Cloud Run WebSocket load remain `UNVERIFIED` in this environment.
3. **Inspection-Only Scope (`VERIFIED`):** Zero source files were edited and zero new runtime behaviors were tested; remediation proposals in Section 4.2 and Section 6.3 are `PROPOSED`.

---

## 9. Acceptance Criteria

- **Original External Criteria:** `UNVERIFIED` (not stored in repository).
- **Proposed Engineering Acceptance Criteria (`PROPOSED`, pending user confirmation):**
  1. Unauthenticated `HEARTBEAT`, `HEARTBEAT_ACK`, and `DEVICE_STATUS` messages never write to `evo_companion_replay_ids` and are rejected with `UNAUTHORIZED` prior to replay persistence.
  2. `PAIR_REQUEST` and `DEVICE_HELLO` messages are checked against distributed rate limits (`pairRateLimiter` / `authRateLimiter`) and server configuration (`pairingHashSecret`) before persisting any `evo_companion_replay_ids` document (or rate-limited/malformed requests perform zero replay writes).
  3. Bounded throttling / connection protections prevent unbounded WebSocket replay flooding (for both unauthenticated and authenticated sockets) and clean up idle unauthenticated sockets without timer leaks.
  4. `validateEnvelopeStructure` and `registerDistributedReplayId` use a consistent `nowMs` snapshot, and `REPLAY_ID_TTL_MS` strictly covers the full valid `sentAt` skew acceptance lifetime.
  5. Cross-instance replay rejection (`B3-D.1`), fail-closed storage outages, and all `B1–B3` / `R1–R6` / `HIGH-*` guarantees continue passing with deterministic regression tests (`npm test`, `npm run lint`, `npm run build`).

---

## 10. Final Verdict

**`READY FOR IMPLEMENTATION REVIEW`**

*(Technical root causes, exact code locations, and regression dependencies for F-AUD-07 Replay Abuse Prevention are verified and reproducible in the current codebase; original external audit verbatim text is noted as `UNVERIFIED` for user confirmation prior to implementation.)*

---

## 11. Next Step

Await explicit user approval of this inspection report (and confirmation of any external F-AUD-07 acceptance criteria or thresholds such as per-device/per-socket message burst limits and idle handshake timeout values) before implementing F-AUD-07 remediation changes.
