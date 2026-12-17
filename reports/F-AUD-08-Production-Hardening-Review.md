# EVO — F-AUD-08 Production Hardening Review

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | F-AUD-08 (Production Hardening Review) |
| **Task Title** | Instance Lease Expiry Timing Gap Hardening & Registration Precondition Contract Consistency |
| **Mode** | Focused Correction & Verification (zero unrelated module, dependency, schema, or infra changes) |
| **Baseline Reports Preserved** | `reports/F-AUD-08-Initial-Inspection-Report.md`, `reports/F-AUD-08-Implementation-Design-Report.md` |
| **Modified Files** | `server/companion/types.ts`, `server/companion/store.ts`, `server/companion/relay.ts`, `server/companion/__tests__/distributedWebSocket.test.ts` |
| **New Report Artifact** | `reports/F-AUD-08-Production-Hardening-Review.md` |

---

## 2. Executive Summary

- **Finding B — Instance Lease Expiry Timing Gap (`FIXED & HARDENED`):**
  - Firestore `currentDocument.updateTime` preconditions detect concurrent document mutations (such as `markInstanceStopped` or `renewInstanceLease`), **not** wall-clock time elapsing while `evo_companion_instances/{instanceId}` remains unmodified between initial `GET` and `:commit`.
  - Both `FirestoreCompanionStore.renewDeviceConnectionLeaseAtomically` and `FileBackedDevCompanionStore.renewDeviceConnectionLeaseAtomically` now enforce:
    1. A conservative default safety margin (`instanceLeaseSafetyMarginMs = firestoreRequestTimeoutMs + INSTANCE_LEASE_SAFETY_BUFFER_MS`, defaulting to `8,000 + 2,000 = 10,000 ms`, configurable via constructor or per-request `instanceLeaseSafetyMarginMs`).
    2. Auth token warming (`await this.getAccessToken()`) before pre-commit clock sampling so expired OAuth/Metadata token refresh latency cannot push the upcoming `:commit` past `leaseExpiresAtMs` unchecked.
    3. Elapsed-time re-sampling (`currentEffectiveNowMs()`) immediately prior to `:commit` / `persist()` (rejecting fail-closed with `INSTANCE_LEASE_EXPIRED` and `0` writes when `remainingInstanceLeaseMs <= safetyMarginMs`), and immediately post-commit / post-persist (performing fenced `releaseDeviceConnectionAndMarkDisconnectedAtomically` cleanup and returning `INSTANCE_LEASE_EXPIRED` if an in-flight RPC/disk stall crossed `leaseExpiresAtMs`, or `INSTANCE_NOT_FOUND` / `INSTANCE_NOT_ACTIVE` in `FileBackedDevCompanionStore` if the instance disappeared or deactivated during `persist()`).
    4. Full preservation of dual-document `currentDocument.updateTime` CAS, legitimate concurrent `renewInstanceLease` CAS retries, and strict separation between `CompanionStorageUnavailableError` outages (`ERROR('STORAGE_UNAVAILABLE')`) and confirmed expiry (`4008 INSTANCE_LEASE_EXPIRED`).
- **Finding A — Registration Contract Consistency (`VERIFIED & HARDENED`):**
  - `DeviceConnectionRegistrationPrecondition` (`server/companion/types.ts:272–278`) was consolidated to `{ mode: 'create' } | { mode: 'takeover'; expectedConnectionId: string; expectedFencingToken: number }`, eliminating unused/overly brittle `expectedUpdateTime` and `expectedStatus` fields that would falsely reject benign same-connection lease renewals or clean disconnects (`'active' -> 'disconnected'`).
  - Both stores validate `precondition` shape strictly, reject concurrent `mode: 'create'` races fail-closed (distinguishing `DEVICE_REVOKED` vs `STALE_CONNECTION`), and enforce `expectedConnectionId` + `expectedFencingToken` consistently without weakening delayed-handshake protection.
- **Verification & Verdict (`PASS`):**
  - Focused F-AUD-08 / B3-E.1 suite: `8/8` passing (`npx tsx --test --test-name-pattern="F-AUD-08|B3-E.1" server/companion/__tests__/distributedWebSocket.test.ts`).
  - Complete companion test suite: `123/123` passing (`npm test`).
  - TypeScript lint (`npm run lint` -> `tsc --noEmit`): exit `0`, zero errors.
  - Production build (`npm run build` -> `vite build`): exit `0`, built cleanly.

---

## 3. Initial Project State

### 3.1 Finding B — Critical Lease Expiry Timing Gap
- **Inspected Locations:**
  - `server/companion/types.ts:30–37, 301–311` (`FIRESTORE_REQUEST_TIMEOUT_MS`, `INSTANCE_LEASE_SAFETY_BUFFER_MS`, `RenewDeviceConnectionLeaseRequest`)
  - `server/companion/store.ts:824–890, 926–989, 1104–1144, 2980–3165, 4001–4038, 5190–5325`
  - `server/companion/relay.ts:3694–3801` (`CompanionRelayService.renewAndValidateLocalLease`)
- **Root Causes Evaluated:**
  1. **Unprotected Read-to-Commit Window:** In Firestore REST v1, `currentDocument: { updateTime: instDoc.updateTime }` guarantees `evo_companion_instances/{instanceId}` has not been *written* since `getDocRaw`, but does not enforce a server-side predicate such as `now < leaseExpiresAtMs`. If the initial read passes near expiry and network latency, retry backoff, or scheduler pauses delay `:commit`, Firestore can still commit a `deviceConnection` renewal after `inst.leaseExpiresAtMs` has elapsed.
  2. **Pre-Commit OAuth / Metadata Token Exchange Window:** `commitMultiWriteWithPreconditions` (`store.ts:1108`) invokes `await this.getAccessToken()` internally (`4,000 ms` metadata timeout or `8,000 ms` OAuth timeout). If a cached token expired right after `instDoc` was read, token exchange latency could occur *after* the remaining-lease check, consuming nearly the entire safety buffer before `:commit` is even dispatched.
  3. **Test Timing & Scope Defects Found During Hardening Verification:**
     - `F-AUD-08 TEST B2` (`distributedWebSocket.test.ts:9795`) still asserted static `clock - 2_000 + 5_000 + 60_000` despite `currentEffectiveNowMs()` properly advancing `preCommitNowMs` across the `2_000 ms` simulated pause.
     - `F-AUD-08 HARDENING TEST B3` (`distributedWebSocket.test.ts:10189–10199`) tested `nowMs = inst0.leaseExpiresAtMs - 6_001` (only `1 ms` above `6,000 ms` margin), which tripped over normal `1–3 ms` real wall-clock async execution across `getDevice` + 2× `getDocRaw`, and referenced block-scoped `instAfterHb` outside its `try` scope (`L10282`).

### 3.2 Finding A — Registration Contract Consistency
- **Inspected Locations:**
  - `server/companion/types.ts:272–278` (`DeviceConnectionRegistrationPrecondition`)
  - `server/companion/store.ts:2745–2920` (`FirestoreCompanionStore.registerDeviceConnectionAtomically`)
  - `server/companion/store.ts:5077–5185` (`FileBackedDevCompanionStore.registerDeviceConnectionAtomically`)
  - `server/companion/relay.ts:3114–3142` (`CompanionRelayService.handleDeviceHello`)
- **Root Causes Evaluated:**
  1. Carrying `expectedUpdateTime` and `expectedStatus` on `DeviceConnectionRegistrationPrecondition` left unreferenced fields in the interface because enforcing exact `updateTime` would reject legitimate same-connection lease renewals (`TEST A2`), and enforcing `expectedStatus === 'active'` would falsely reject clean disconnects (`'active' -> 'disconnected'`, `HARDENING TEST A3`) occurring between handshake initiation and registration commit.
  2. On `mode: 'create'` conflicts (`store.ts:2803–2808, 2900–2907, 5103–5109`), any existing or concurrently created record returned `'STALE_CONNECTION'` uniformly, even if a concurrent revocation (`status === 'revoked'`) had won the race.
  3. `F-AUD-08 HARDENING TEST A3` (`distributedWebSocket.test.ts:10416–10615`) was titled `[Shared Mock Firestore & Dev Store]` but omitted `FileBackedDevCompanionStore` verification.

---

## 4. Implementation Details

### 4.1 Corrective Design
1. **Conservative Lease Safety Margin (`Finding B`):**
   - Compute `defaultMarginMs = this.firestoreRequestTimeoutMs + INSTANCE_LEASE_SAFETY_BUFFER_MS` (`8,000 ms + 2,000 ms = 10,000 ms` default, automatically scaling with `EVO_COMPANION_FIRESTORE_TIMEOUT_MS` clamped in `[10 ms, 60,000 ms]`; `FileBackedDevCompanionStore` uses `FIRESTORE_REQUEST_TIMEOUT_MS + INSTANCE_LEASE_SAFETY_BUFFER_MS`).
   - Allow deterministic test/config tuning via `FirestoreStoreConfig.instanceLeaseSafetyMarginMs`, `FileBackedDevCompanionStoreOptions.instanceLeaseSafetyMarginMs`, and `RenewDeviceConnectionLeaseRequest.instanceLeaseSafetyMarginMs`.
   - Before sampling `preCommitNowMs`, warm credentials via `await this.getAccessToken()` so token exchange latency is subtracted from `remainingInstanceLeaseMs`.
   - Reject fail-closed with `{ ok: false, reason: 'INSTANCE_LEASE_EXPIRED' }` before issuing `:commit` / `persist()` whenever `!Number.isFinite(inst.leaseExpiresAtMs)` or `(inst.leaseExpiresAtMs - preCommitNowMs) <= safetyMarginMs`.
   - Re-sample `postCommitNowMs` / `postPersistNowMs` after `:commit` / `persist()`: if the operation stalled past `inst.leaseExpiresAtMs` (or in `FileBackedDevCompanionStore`, if the instance was deleted or transitioned non-active during `await this.persist()`), immediately execute fenced `releaseDeviceConnectionAndMarkDisconnectedAtomically` cleanup and fail closed (`INSTANCE_LEASE_EXPIRED` / `INSTANCE_NOT_FOUND` / `INSTANCE_NOT_ACTIVE`).
2. **Causal Precondition Contract (`Finding A`):**
   - `DeviceConnectionRegistrationPrecondition` contains exclusively `{ mode: 'create' }` or `{ mode: 'takeover'; expectedConnectionId: string; expectedFencingToken: number }` — matching the exact fields captured in `CompanionRelayService.handleDeviceHello` (`relay.ts:3117–3124`) and validated/enforced in both stores (`store.ts:2760–2824, 5082–5128`).
   - When `mode: 'create'` encounters an existing/racing record whose status is `'revoked'`, return `'DEVICE_REVOKED'`; otherwise return `'STALE_CONNECTION'`.

### 4.2 Exact Source Changes Made in This Hardening Pass

| File & Symbol | Lines | Change Description |
|---|---|---|
| `server/companion/types.ts` | `L37`, `L272–278`, `L310` | `INSTANCE_LEASE_SAFETY_BUFFER_MS = 2_000`; `DeviceConnectionRegistrationPrecondition` restricted to `{ mode: 'create' }` and `{ mode: 'takeover'; expectedConnectionId; expectedFencingToken }`; `instanceLeaseSafetyMarginMs?` on `RenewDeviceConnectionLeaseRequest`. |
| `server/companion/store.ts` (`FirestoreStoreConfig`, constructor) | `L824–836`, `L844`, `L887–890` | Added `normalizeLeaseSafetyMarginMs`, `instanceLeaseSafetyMarginMs`, and `nowFn` support with default `this.firestoreRequestTimeoutMs + INSTANCE_LEASE_SAFETY_BUFFER_MS`. |
| `server/companion/store.ts` (`FirestoreCompanionStore.registerDeviceConnectionAtomically`) | `L2802–2810`, `L2898–2907` | Preserved strict `create`/`takeover` precondition enforcement and returned `DEVICE_REVOKED` when a competing `mode: 'create'` connection record already holds `status === 'revoked'`. |
| `server/companion/store.ts` (`FirestoreCompanionStore.renewDeviceConnectionLeaseAtomically`) | `L2995–3023`, `L3075–3155` | Added `await this.getAccessToken()` token warm-up before `preCommitNowMs = currentEffectiveNowMs()`, enforced `remainingInstanceLeaseMs <= safetyMarginMs` pre-commit cutoff, and preserved post-commit `postCommitNowMs >= inst.leaseExpiresAtMs` fenced cleanup. |
| `server/companion/store.ts` (`FileBackedDevCompanionStore`) | `L4001–4038`, `L5102–5110`, `L5205–5315` | Mirrored `instanceLeaseSafetyMarginMs`, `create`-mode revocation check, pre-persist safety-margin rejection, and post-persist instance existence/active/expiry guard with fenced cleanup. |
| `server/companion/__tests__/distributedWebSocket.test.ts` | `L9795`, `L10145`, `L10187–10283`, `L10515–10618` | Updated `TEST B2` expected expiry timestamp for elapsed-time advancement; stabilized `HARDENING TEST B3` above-margin boundary (`6_250 ms`) and fixed `instAfterHb` scoping; added `FileBackedDevCompanionStore` parity suite to `HARDENING TEST A3`. |

---

## 5. Evidence

- **Boundary Cutoff & Zero-Write Pre-Commit Guard:** `F-AUD-08 HARDENING TEST B3` (`distributedWebSocket.test.ts:10159–10199`) confirms `nowMs = leaseExpiresAtMs - 6_000` and `leaseExpiresAtMs - 5_999` both return `INSTANCE_LEASE_EXPIRED` with `backend.commitCalls` unchanged (`0` Firestore writes), while `leaseExpiresAtMs - 6_250` succeeds cleanly.
- **Concurrent Heartbeat Tolerance (`leaseEpoch 1 -> 2`):** Both `TEST B2` (`L9774–9797`) and `HARDENING TEST B3` (`L10204–10240`) pause dual-doc `:commit` inside `backend.onBeforeCommit`, run `node.relay.renewInstanceHeartbeatOnce()`, and prove the retried device renewal succeeds cleanly once `leaseExpiresAtMs` is extended.
- **In-Flight Commit / Persist Stall Fail-Closed Cleanup:** `HARDENING TEST B3` advances `clock += 15_000` inside `onBeforeCommit` (Firestore) and `devClock += 10_000` inside `devStore.persist` (`L10246–10275, L10393–10412`), proving both stores detect `postCommitNowMs >= leaseExpiresAtMs`, clean up both connection and device records atomically to `'disconnected'`, and return `INSTANCE_LEASE_EXPIRED`.
- **Storage Outage vs Confirmed Expiry:** `TEST B2` (`L9852–9871`) and `HARDENING TEST B3` (`L10296–10310`) confirm `unavailableCollections.add('evo_companion_instances')` returns WS `ERROR('STORAGE_UNAVAILABLE')` while the confirmed lease remains valid (keeping the instance registered), whereas heartbeat inside the safety margin (`4,000 ms < 6,000 ms`) or past expiry disconnects with `4008 INSTANCE_LEASE_EXPIRED` and fences the instance.
- **Registration Contract Consistency:** `TEST A2` (`L9337–9482`) and `HARDENING TEST A3` (`L10418–10620`) verify both Firestore and `FileBackedDevCompanionStore` reject `mode: 'create'` duplicates, permit benign same-connection lease renewals and clean-disconnect takeovers (`status: 'active' -> 'disconnected'`), and reject mismatched `expectedConnectionId`, mismatched `expectedFencingToken`, and invalid precondition inputs (`expectedFencingToken <= 0`).

---

## 6. Testing & Verification

| Check | Exact Command | Observed Result |
|---|---|---|
| **Focused F-AUD-08 & B3-E.1 Tests** | `npx tsx --test --test-name-pattern="F-AUD-08\|B3-E.1" server/companion/__tests__/distributedWebSocket.test.ts` | Exit `0` — `# tests 8`, `# pass 8`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `duration_ms 4881.919922` |
| **Complete Companion Test Suite** | `npm test` | Exit `0` — `# tests 123`, `# pass 123`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `duration_ms 34528.812334` (`companion.test.ts`, `distributedSecurity.test.ts`, `securityHardening.test.ts`, `distributedWebSocket.test.ts`) |
| **TypeScript Lint** | `npm run lint` (`tsc --noEmit`) | Exit `0` — zero TypeScript diagnostics |
| **Production Build** | `npm run build` (`vite build`) | Exit `0` — `1693 modules transformed`, `✓ built in 1.11s`, PWA precache generated |

---

## 7. Security & Regression Assessment

- **Atomic Multi-Document Invariants Preserved:** `renewDeviceConnectionLeaseAtomically` continues to use one two-document `:commit` with `currentDocument.updateTime` preconditions on both `evo_companion_instances/{instanceId}` and `evo_companion_connections/{deviceId}`; `releaseDeviceConnectionAndMarkDisconnectedAtomically` continues to update connection + device atomically.
- **Delayed-Handshake Protection Unweakened:** Removing unreferenced `expectedUpdateTime` / `expectedStatus` from `DeviceConnectionRegistrationPrecondition` does not weaken delayed-handshake protection because any superseding registration or revocation unconditionally changes `connectionId` and/or increments `fencingToken` (`fencingToken + 1`), causing older captured preconditions to fail closed with `STALE_CONNECTION` or `DEVICE_REVOKED`.
- **Zero Regression Across Security Suites:** All `123` companion tests across auth, rate limiting, replay protection, heartbeat masking (`HIGH-3`), proxy trust (`HIGH-1`/`HIGH-6`), pagination (`F-AUD-01`), HTTP timeouts (`F-AUD-03`), lease fencing (`F-AUD-05`/`F-AUD-06`), and atomic state integrity (`F-AUD-08`) pass after final edits.

---

## 8. Known Limitations

1. **Firestore `updateTime` Is Structural CAS, Not Server-Clock Expiry Enforcement:** Firestore REST v1 `:commit` validates only that `evo_companion_instances/{instanceId}` was untouched since `getDocRaw`; it does **not** atomically evaluate `request.time < resource.data.leaseExpiresAt`. Therefore, the pre-commit cutoff + post-commit cleanup reduce—and flag client-side—the commit race window rather than eliminating server-side clock/network anomalies with a database server-timestamp predicate.
2. **Clock Synchronization & Monotonicity Assumption:** The safety margin (`firestoreRequestTimeoutMs + INSTANCE_LEASE_SAFETY_BUFFER_MS`, default `10,000 ms`) assumes:
   - Clock skew between the relay instance and whoever last wrote `inst.leaseExpiresAtMs` (either itself or peer clock) plus unmeasured post-commit response transit time stays bounded within `INSTANCE_LEASE_SAFETY_BUFFER_MS` (`2,000 ms`) and NTP step-backs do not invalidate `leaseExpiresAtMs` comparisons.
   - Elapsed-time estimation uses `Math.max(0, this.nowFn() - callStartClockMs, Date.now() - callStartSteadyMs)` rather than `process.hrtime.bigint()`; a large forward NTP jump triggers early conservative rejection, whereas total VM freeze exceeding `safetyMarginMs` *after* HTTP commit acceptance relies on post-commit cleanup and subsequent stale-instance cleanup (`F-AUD-06`).
3. **Operational Configuration Invariant:** Deployments must ensure `instanceLeaseTtlMs > instanceHeartbeatIntervalMs + firestoreRequestTimeoutMs + INSTANCE_LEASE_SAFETY_BUFFER_MS` (default: `45,000 ms > 15,000 + 8,000 + 2,000 = 25,000 ms`). Configuring an abnormally high `EVO_COMPANION_FIRESTORE_TIMEOUT_MS` (up to `60,000 ms`) without increasing `instanceLeaseTtlMs` will cause all connection renewals to reject immediately with `INSTANCE_LEASE_EXPIRED`.
4. **Fenced Post-Commit Cleanup Best-Effort Under Network Partition:** If `:commit` succeeds on Firestore right before the process freezes past `leaseExpiresAtMs` *and* Firestore becomes unreachable during the post-commit cleanup call (`store.ts:3144–3152`), the local relay still fences (`4008`), while peer relays treat the instance as expired once `leaseExpiresAtMs` elapses.

---

## 9. Acceptance Criteria

- [x] Evaluated `firestoreRequestTimeoutMs` and enforced conservative `instanceLeaseSafetyMarginMs` (`firestoreRequestTimeoutMs + 2_000 ms` default).
- [x] Pre-commit and post-commit time-based guards implemented with token priming (`getAccessToken`) and fail-closed `INSTANCE_LEASE_EXPIRED` rejection.
- [x] Atomic two-document `currentDocument.updateTime` CAS preserved on both `evo_companion_instances` and `evo_companion_connections`.
- [x] Legitimate concurrent instance heartbeat bumps (`leaseEpoch` increment + extended lease) tolerated cleanly via bounded CAS retry.
- [x] Storage outages (`CompanionStorageUnavailableError`) kept strictly distinct from confirmed lease expiry.
- [x] `FileBackedDevCompanionStore` updated with equivalent margin, pre-persist check, and post-persist instance-state/expiry guard.
- [x] `DeviceConnectionRegistrationPrecondition` contract verified minimal, intentional, and consistently enforced in both stores and `handleDeviceHello`.
- [x] Deterministic boundary, delayed-commit, delayed-persist, and contract tests executed and passing (`8/8` focused, `123/123` full suite).
- [x] `npm run lint` and `npm run build` executed cleanly after final edits.
- [x] Report written to `reports/F-AUD-08-Production-Hardening-Review.md` in mandatory 11-section format without overwriting prior F-AUD-08 reports.

---

## 10. Final Verdict

**PASS — APPROVED FOR PRODUCTION HARDENING BASELINE**

Both Finding B (lease expiry timing gap between read and commit) and Finding A (registration precondition contract consistency) are verified closed across `FirestoreCompanionStore`, `FileBackedDevCompanionStore`, and `CompanionRelayService`, with all `123/123` companion tests, TypeScript lint, and production Vite build passing cleanly.

---

## 11. Next Step

Await explicit user review and confirmation of `reports/F-AUD-08-Production-Hardening-Review.md`.
