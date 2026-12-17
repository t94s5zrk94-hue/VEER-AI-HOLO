# F-AUD-07 — Replay Abuse Prevention Completion Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | F-AUD-07 — Replay Abuse Prevention |
| **Preceding Task** | F-AUD-06 (Task 9.5.0R-B3-R6 — Stale Instance Cleanup Starvation Remediation) |
| **Inspection Baseline** | `reports/F-AUD-07-Initial-Inspection-Report.md` |
| **Approved Design Decision** | Reject unauthenticated operational frames, malformed requests, and rate-limited pairing/auth frames prior to persisting any `evo_companion_replay_ids` record; enforce bounded per-device/per-socket throttling, connection caps, and idle unauthenticated cleanup |
| **Target Subsystems** | `server/companion/types.ts`, `server/companion/relay.ts`, `server/companion/store.ts`, `server/companion/__tests__/companion.test.ts`, `server/companion/__tests__/distributedWebSocket.test.ts` |
| **Report Artifact** | `reports/F-AUD-07-Completion-Report.md` |

---

## 2. Executive Summary

- **Final Result:** **COMPLETE — VERIFIED PASS (116 / 116 tests passing, `tsc --noEmit` exit 0, `vite build` exit 0).**
- **Summary of Delivered Mitigations (`VERIFIED`):**
  1. **Pre-Replay Authentication, Payload, Secret & Rate-Limit Gating:** `CompanionRelayService.handleMessage` (`server/companion/relay.ts:2640–2799`) now rejects unauthenticated `HEARTBEAT` / `HEARTBEAT_ACK` / `DEVICE_STATUS` (`UNAUTHORIZED`), verifies active registered instance generation, enforces per-device message burst caps (`AUTH_MESSAGE_RATE_LIMIT_MAX_ATTEMPTS = 20` / `60s`), validates `PAIR_REQUEST` / `DEVICE_HELLO` required fields and `pairingHashSecret`, and consumes `pairRateLimiter` / `authRateLimiter` **before** calling `registerDistributedReplayId`. Unauthenticated, malformed, and rate-limited floods perform zero Firestore writes to `evo_companion_replay_ids`.
  2. **IP-Bound Pre-Auth Replay Scope:** `registerDistributedReplayId` (`server/companion/relay.ts:2886–2925`) now binds `preauth` replay keys to verified client IP and message type (`preauth:${envelope.type}:${state.ip}`) and omits untrusted `payload.deviceId` from persisted `ReplayIdRecord` documents.
  3. **Envelope & Replay Window Hardening:** `handleMessage` (`L2672–2673`) passes a single `nowMs` snapshot into `validateEnvelopeStructure`, `messageId` enforces printable non-whitespace ASCII (`/^[\x21-\x7E]{8,128}$/`), and `REPLAY_ID_TTL_MS` (`server/companion/types.ts:19`) is increased to `MESSAGE_TIMESTAMP_SKEW_MS * 2 + 60 * 1000` (`660_000 ms`, 11 minutes), strictly exceeding the 10-minute `[-5m, +5m]` `sentAt` acceptance window.
  4. **Socket Resource & Abuse Escalation Controls:** `CompanionRelayService` now enforces global (`256`) and per-IP (`32`) WebSocket caps (`1008` `TOO_MANY_CONNECTIONS`), unauthenticated socket idle timeout (`15s`, `4008` `AUTH_TIMEOUT` via `.unref()` timer + virtual-clock `startHeartbeatMonitor` sweep), per-socket abuse strike escalation (`8` strikes -> `DISCONNECT(ABUSE_LIMIT_EXCEEDED)` + WS `1008`), and full expiry pruning of `state.replayIds` in `FileBackedDevCompanionStore` (`server/companion/store.ts:4331–4337`, `4955`).
  5. **Regression & Legacy Compatibility Preserved:** Updated `companion.test.ts` Test 10 (`L842–926`) to match the stricter unauthenticated pre-replay boundary and added 6 dedicated F-AUD-07 tests (`TEST A`–`TEST F`) in `server/companion/__tests__/distributedWebSocket.test.ts:8642–9192`. All `B1`, `B2`, `B3`, `R1`–`R6`, `HIGH-*`, and `F-AUD-01`–`F-AUD-06` suites continue passing.

---

## 3. Initial Project State

- **Pre-Implementation Baseline (`VERIFIED` from `reports/F-AUD-07-Initial-Inspection-Report.md`):**
  - `npm test`: `110 / 110` passing (`0` failures).
  - `npm run lint`: `tsc --noEmit` exit `0`.
  - Five verified replay-abuse gaps existed: pre-auth/pre-rate-limit `:commit` write amplification to `evo_companion_replay_ids`, untrusted `payload.deviceId` inside `preauth` replay keys, unbounded authenticated message/replay bursts, missing unauthenticated socket idle timeout/connection caps/abuse escalation, and `REPLAY_ID_TTL_MS === 2 * MESSAGE_TIMESTAMP_SKEW_MS` with capped `50`-item dev-store pruning.

---

## 4. Implementation Details

### 4.1 Replay Window, Rate-Limit & Connection Constants (`server/companion/types.ts`)
- Updated `REPLAY_ID_TTL_MS = MESSAGE_TIMESTAMP_SKEW_MS * 2 + 60 * 1000` (`L19`, 11 minutes > 2 × 5m skew).
- Added bounded abuse/resource constants (`L20–25`):
  - `AUTH_MESSAGE_RATE_LIMIT_MAX_ATTEMPTS = 20`
  - `AUTH_MESSAGE_RATE_LIMIT_WINDOW_MS = 60 * 1000`
  - `UNAUTH_WS_IDLE_TIMEOUT_MS = 15 * 1000`
  - `MAX_WS_CONNECTIONS_GLOBAL = 256`
  - `MAX_WS_CONNECTIONS_PER_IP = 32`
  - `MAX_SOCKET_ABUSE_STRIKES = 8`

### 4.2 Pre-Replay Gating, Pre-Auth Scope Binding & Socket Controls (`server/companion/relay.ts`)
- **Message ID Character Validation (`L88`, `L2840–2848`):** Added `MESSAGE_ID_REGEX = /^[\x21-\x7E]{8,128}$/` so whitespace and control characters in `messageId` are rejected with `INVALID_MESSAGE_ID` before any store write.
- **Single Time Snapshot (`L2672–2673`, `L2813–2858`):** `handleMessage` captures `const nowMs = this.nowFn()` once and passes it into `validateEnvelopeStructure(parsed, nowMs)`, eliminating skew drift between validation and replay expiry calculation.
- **Pre-Replay Gate Ordering (`L2681–2767`):**
  - `HEARTBEAT`, `HEARTBEAT_ACK`, `DEVICE_STATUS`: Rejects unauthenticated sockets (`UNAUTHORIZED`), validates active registered instance (`assertActiveInstanceForAuthenticatedSocket`), and enforces `consumeAuthDeviceMessageQuota(state.deviceId, nowMs)` (`L2496–2507`, returning `RATE_LIMITED` via `recordSocketAbuse` with close code `4008` on abuse threshold) prior to `registerDistributedReplayId`.
  - `PAIR_REQUEST`: Checks `this.pairingHashSecret` (`CONFIGURATION_REQUIRED`), consumes `this.pairRateLimiter.consume(state.ip, nowMs)` (`PAIR_REJECTED` `RATE_LIMITED`), and validates `pairingCode`, `DEVICE_ID_REGEX`, and `deviceName` (`INVALID_PAIR_REQUEST`) prior to replay registration.
  - `DEVICE_HELLO`: Consumes `this.authRateLimiter.consume(state.ip, nowMs)` (`RATE_LIMITED`, WS close `4008`) and validates `DEVICE_ID_REGEX` + non-empty `deviceCredential` (`INVALID_CREDENTIALS`, WS close `4001`) prior to replay registration.
  - Duplicate inline secret/rate-limit checks previously inside `handlePairRequest` (`L2927–2945`) and `handleDeviceHello` (`L3086–3102`) were removed cleanly so rate-limit tokens are never double-consumed.
- **IP-Bound Pre-Auth Replay Scope (`L2886–2925`):** For `PAIR_REQUEST` and `DEVICE_HELLO`, `registerDistributedReplayId` computes `scopeType = 'preauth'` and `scope = preauth:${envelope.type}:${state.ip}`, omitting unverified `payload.deviceId` from both HMAC scope and persisted `ReplayIdRecord`.
- **Connection Caps, Idle Unauth Timeout & Abuse Escalation (`L2426–2573`, `L4349–4379`):**
  - `onConnection` enforces `this.wss.clients.size > this.maxConnections` and `currentIpCount >= this.maxConnectionsPerIp` (sending `ERROR(TOO_MANY_CONNECTIONS)` and closing with `1008`), arms `.unref()`ed `unauthIdleTimer`, and registers `ws` in `activeConnectionsByIp` and `unauthenticatedSockets`.
  - `startHeartbeatMonitor` deterministically closes timed-out `unauthenticatedSockets` under both real and injected `nowFn` clocks (`4008` `AUTH_TIMEOUT`) and prunes aged entries from `authDeviceMessageWindows` (`L4349–4362`) to keep long-lived process memory bounded.
  - `handleClose`, `disconnectAllLocalSockets`, `shutdown`, and `terminateUngracefullyForTest` clear all unauthenticated idle timers, IP tracking sets, and per-device burst windows even when `this.stopped` is true.
  - `recordSocketAbuse` (`L2462–2494`) tracks per-socket `abuseStrikes` and sends `DISCONNECT(ABUSE_LIMIT_EXCEEDED)` + WS close `1008` (or configured `closeCode`) once `maxSocketAbuseStrikes` is reached.

### 4.3 Dev Replay Store Exhaustive Pruning (`server/companion/store.ts`)
- Updated `FileBackedDevCompanionStore.pruneExpiredSecurityRecords` (`L4331–4337`) to sweep all expired `this.state.replayIds` entries past `expireAt` and `expiresAtMs` without sharing the `MAX_DEV_PRUNE_PER_WRITE = 50` cap.
- Updated `FileBackedDevCompanionStore.registerMessageReplayAtomically` (`L4951–4964`) to invoke `this.pruneExpiredSecurityRecords(record.recordedAtMs)` **before** checking `if (record.replayKey in this.state.replayIds)`, matching Firestore expiration behavior when keys age out.

---

## 5. Evidence

### 5.1 Modified Files & Line Inventory (`VERIFIED`)

| File | Modified Symbols / Lines | Verified Purpose |
|---|---|---|
| `server/companion/types.ts` | Constants (`L19–25`) | `REPLAY_ID_TTL_MS = 11m`, auth burst cap `20/60s`, idle timeout `15s`, connection caps `256`/`32`, abuse limit `8`. |
| `server/companion/store.ts` | `pruneExpiredSecurityRecords` (`L4331–4337`), `registerMessageReplayAtomically` (`L4951–4964`) | Uncapped expiry sweep for `replayIds` and pre-insert expiry pruning. |
| `server/companion/relay.ts` | `MESSAGE_ID_REGEX` (`L88`), `SocketState` (`L91–107`), `CompanionRelayOptions` (`L156–184`), `clearUnauthIdleState`–`consumeAuthDeviceMessageQuota` (`L2426–2507`), `onConnection` (`L2509–2562`), `handleClose` (`L2564–2573`), `handleMessage` (`L2640–2799`), `validateEnvelopeStructure` (`L2813–2884`), `registerDistributedReplayId` (`L2886–2925`), `startHeartbeatMonitor` (`L4349–4379`), cleanup lifecycle (`L2318–2320`, `L2413–2415`, `L3424–3434`) | Pre-replay auth/rate/payload gating, IP-bound preauth replay scope, per-device burst caps, connection & idle caps, abuse escalation, timer/map cleanup. |
| `server/companion/__tests__/companion.test.ts` | `Test 10` (`L842–926`) | Verifies unauthenticated `HEARTBEAT` repeatedly returns `UNAUTHORIZED` without replay writes, then authenticates `win-dev-replay-10` and verifies `HEARTBEAT_ACK` -> `DUPLICATE_MESSAGE_ID`. |
| `server/companion/__tests__/distributedWebSocket.test.ts` | `TestWsClient.connect` (`L861–869`), `createRelayNode` options (`L714–719`, `L767–772`), `F-AUD-07 TEST A–F` (`L8642–9192`) | Early WS listener attachment for fast `1008` closes + 6 end-to-end replay abuse regression tests. |

---

## 6. Testing & Verification

### 6.1 Commands Executed & Results (`VERIFIED`)

1. **Full Companion Security & Relay Test Suite:**
   ```bash
   npm test
   ```
   - **Exit Code:** `0`
   - **Summary:**
     ```text
     1..116
     # tests 116
     # suites 0
     # pass 116
     # fail 0
     # cancelled 0
     # skipped 0
     # todo 0
     # duration_ms 33917.30111
     ```
2. **TypeScript Type Check (`npm run lint` / `lint_applet`):**
   ```bash
   tsc --noEmit
   ```
   - **Exit Code:** `0` (`Linting completed successfully`).
3. **Production Bundle (`npm run build` / `compile_applet`):**
   ```bash
   vite build
   ```
   - **Exit Code:** `0` (`Build succeeded - the applet is compiled`, 1693 modules transformed).

### 6.2 F-AUD-07 Regression Test Matrix (`VERIFIED`)

| Test ID | File & Lines | Verified Coverage |
|---|---|---|
| `Test 10` | `companion.test.ts:805–926` | Unauthenticated `HEARTBEAT` twice -> `UNAUTHORIZED`; authenticated `HEARTBEAT` -> `HEARTBEAT_ACK`, replay -> `DUPLICATE_MESSAGE_ID`. |
| `B3-D.1` | `distributedWebSocket.test.ts:1661–1744` | Cross-instance replay rejection, device scoping, `timestampValue` `expireAt`, fail-closed `STORAGE_UNAVAILABLE` on outage. |
| `F-AUD-07 TEST A` | `distributedWebSocket.test.ts:8642–8682` | Unauthenticated `HEARTBEAT`, `HEARTBEAT_ACK`, and `DEVICE_STATUS` reject with `UNAUTHORIZED` with **0** `COL_REPLAY_IDS` docs and **0** `commitCalls`. |
| `F-AUD-07 TEST B` | `distributedWebSocket.test.ts:8684–8809` | Malformed and rate-limited `PAIR_REQUEST` / `DEVICE_HELLO` floods trigger **0** replay writes beyond permitted attempts. |
| `F-AUD-07 TEST C` | `distributedWebSocket.test.ts:8811–8929` | Pre-auth replay scope enforces uniqueness per verified IP + message type, does not cross-block another IP claiming same `deviceId`, and omits `deviceId` from `COL_REPLAY_IDS`. |
| `F-AUD-07 TEST D` | `distributedWebSocket.test.ts:8930–8996` | Authenticated per-device burst cap throttles floods (`RATE_LIMITED`) with **0** Firestore `commitCalls` / `patchCalls`, then recovers cleanly after the window elapses. |
| `F-AUD-07 TEST E` | `distributedWebSocket.test.ts:8998–9071` | Socket abuse strike escalation (`1008` + `DISCONNECT(ABUSE_LIMIT_EXCEEDED)`), per-IP cap (`ERROR(TOO_MANY_CONNECTIONS)` + `1008`), and idle unauthenticated timeout (`4008` + `AUTH_TIMEOUT` + tracker cleanup). |
| `F-AUD-07 TEST F` | `distributedWebSocket.test.ts:9073–9192` | Confirms `REPLAY_ID_TTL_MS > 2 * MESSAGE_TIMESTAMP_SKEW_MS`, rejects whitespace `messageId` (`INVALID_MESSAGE_ID`, 0 writes), blocks `+5m` future-skewed replay at `T0 + 10m`, and verifies `FileBackedDevCompanionStore` prunes `80` expired replay records (`>50`) down to `1`. |

---

## 7. Security & Regression Assessment

- **Firestore Cost/Quota Amplification Closed (`VERIFIED`):** Unauthenticated sockets and rate-limited attackers can no longer trigger `:commit` writes to `evo_companion_replay_ids` or `evo_companion_connections`.
- **Authenticated Flood & Socket Resource Bounds (`VERIFIED`):** Per-device sliding-window caps (`20/60s`), per-IP (`32`) and global (`256`) connection limits, idle unauthenticated cleanup (`15s`), and abuse strike disconnects prevent memory/socket exhaustion while preserving existing `B2.9` (10 concurrent connections from one IP) and legitimate 30s heartbeat traffic.
- **No Regression to Prior Audit Guarantees (`VERIFIED`):** All `B1–B3`, `R1–R6`, `HIGH-1`/`3`/`6`, and `F-AUD-01`–`F-AUD-06` tests passed (`116 / 116`) after the final edit with zero skipped tests and deterministic timer/map cleanup.

---

## 8. Known Limitations

1. **Mock Firestore Execution (`VERIFIED`):** Automated verification runs against `SharedMockFirestoreV1Backend` and `FileBackedDevCompanionStore` rather than a live Cloud Firestore project; live Cloud Firestore TTL background purge latency (asynchronously handled by GCP) is not exercised directly.
2. **Non-Git Workspace (`VERIFIED`):** The project directory is not initialized as a Git repository, so history tracking relies on local files and `reports/`.

---

## 9. Acceptance Criteria

| Criterion | Status |
|---|---|
| Unauthenticated `HEARTBEAT` / `HEARTBEAT_ACK` / `DEVICE_STATUS` rejected (`UNAUTHORIZED`) with 0 replay writes | **PASS (`VERIFIED`)** |
| Rate-limited & malformed `PAIR_REQUEST` / `DEVICE_HELLO` perform 0 replay writes; `pairingHashSecret` checked pre-replay | **PASS (`VERIFIED`)** |
| Pre-auth replay scope bound to verified client IP + message type; untrusted `deviceId` never stored | **PASS (`VERIFIED`)** |
| Authenticated per-device burst throttle prevents replay/lease commit amplification and recovers cleanly | **PASS (`VERIFIED`)** |
| Connection caps (`256`/`32`), idle unauthenticated socket timeout (`15s`), and abuse strike disconnect (`8`) enforced cleanly | **PASS (`VERIFIED`)** |
| Single `nowMs` skew validation + `REPLAY_ID_TTL_MS > 2 * MESSAGE_TIMESTAMP_SKEW_MS` + printable ASCII `messageId` | **PASS (`VERIFIED`)** |
| `FileBackedDevCompanionStore` prunes all expired replay entries cleanly | **PASS (`VERIFIED`)** |
| Full test suite (`116/116`), TypeScript lint (`tsc --noEmit`), and build (`vite build`) pass | **PASS (`VERIFIED`)** |

---

## 10. Final Verdict

**`PASS — F-AUD-07 COMPLETE & VERIFIED`**

---

## 11. Next Step

Await explicit user instruction to begin the initial inspection & audit for **F-AUD-08** (or any requested review of F-AUD-07 artifacts).
