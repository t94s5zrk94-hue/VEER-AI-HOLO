# EVO — F-AUD-08 Implementation Design Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | F-AUD-08 |
| **Task Title** | Cross-Instance Clock Skew, Instance Lease Renewal Fencing, and Atomic Disconnect State Integrity |
| **Mode** | **IMPLEMENTATION DESIGN + SOURCE VERIFICATION ONLY** (Zero source, test, package, config, schema, Git, or infrastructure modifications) |
| **Starting Inspection Baseline** | `reports/F-AUD-08-Initial-Inspection-Report.md` (verified directly against current workspace source) |
| **Preceding Task** | `F-AUD-07` (`reports/F-AUD-07-Completion-Report.md`) |
| **Primary Files Verified** | `server/companion/types.ts`, `server/companion/store.ts`, `server/companion/relay.ts`, `server/companion/routes.ts`, `server/companion/__tests__/distributedWebSocket.test.ts`, `server/companion/__tests__/companion.test.ts`, `server/companion/__tests__/securityHardening.test.ts`, `server/companion/__tests__/distributedSecurity.test.ts` |
| **Design Artifact** | `reports/F-AUD-08-Implementation-Design-Report.md` |

---

## 2. Executive Summary

- **Source Verification Status (`VERIFIED`):** Direct inspection of the current workspace confirms all three confirmed defects documented in `reports/F-AUD-08-Initial-Inspection-Report.md` remain present verbatim in `server/companion/store.ts`, `server/companion/relay.ts`, and `server/companion/types.ts`, alongside an additional disconnect metadata omission in `CompanionRelayService.startHeartbeatMonitor` (`server/companion/relay.ts:4394–4403`, which calls `releaseDeviceConnectionAtomically` without updating `evo_companion_devices.connectionStatus = 'disconnected'`).
- **Three Production-Grade Architectural Changes (`PROPOSED`):**
  1. **Investigation A — Causal Handshake Precondition & Skew-Immune Connection Registration (`PROPOSED`):** Remove the cross-instance wall-clock comparison (`existing.connectedAtMs > request.nowMs`) from `registerDeviceConnectionAtomically` in both `FirestoreCompanionStore` and `FileBackedDevCompanionStore`. Capture an explicit `DeviceConnectionRegistrationPrecondition` (`mode: 'create'` vs `mode: 'takeover'` with `expectedUpdateTime`, `expectedConnectionId`, `expectedFencingToken`) inside `CompanionRelayService.handleDeviceHello` immediately after credential verification (prior to `ensureInstanceRegistered()`). Preserve monotonic `fencingToken` progression (`existing.fencingToken + 1`) and Firestore `currentDocument` CAS, forbid silent takeover when a newer handshake or revocation changed `(connectionId, fencingToken)` or created the doc under `mode: 'create'`, allow safe takeover when only benign same-connection lease renewals or clean disconnects updated `updateTime`, and reconcile `B3-E.1` (`distributedWebSocket.test.ts:1889–1900`) to assert causal precondition rejection (`STALE_CONNECTION`) rather than clock subtraction.
  2. **Investigation B — Two-Document Atomic Instance-Fenced Connection Renewal (`PROPOSED`):** Upgrade `renewDeviceConnectionLeaseAtomically` in `FirestoreCompanionStore` to atomically validate and commit preconditions across **both** `evo_companion_instances/{instanceId}` and `evo_companion_connections/{deviceId}` in a single Firestore REST v1 `:commit` (`commitMultiWriteWithPreconditions` with `currentDocument.updateTime` on both documents), after verifying authoritative `evo_companion_devices/{deviceId}` authorization. Validate instance existence (`INSTANCE_NOT_FOUND`), active status + positive/monotonic `leaseEpoch` (`INSTANCE_NOT_ACTIVE`), and non-expired instance lease (`INSTANCE_LEASE_EXPIRED`). Tolerate concurrent legitimate `renewInstanceLease` heartbeats (`leaseEpoch -> leaseEpoch + 1` with `status === 'active'` and `nowMs < leaseExpiresAtMs`) via bounded CAS conflict re-read/retry, while failing closed with zero further retries if the instance became missing, non-active, expired, or epoch-regressed. Mirror identical validation and single-critical-section atomicity + disk-persist rollback in `FileBackedDevCompanionStore`. Update `CompanionRelayService.renewAndValidateLocalLease`, `assertActiveInstanceForAuthenticatedSocket`, `isConnectionRecordLive`, and `evaluateConnectionLivenessSync` to fence orphaned instances on `INSTANCE_NOT_FOUND` / `INSTANCE_NOT_ACTIVE` / `INSTANCE_LEASE_EXPIRED` and preserve `CompanionStorageUnavailableError` outage resilience until `confirmedLeaseExpiresAtMs` elapses.
  3. **Investigation C — Single-Commit Atomic Disconnect & Device Status Integrity (`PROPOSED`):** Add `releaseDeviceConnectionAndMarkDisconnectedAtomically` to `CompanionStore` (`FirestoreCompanionStore`, `FileBackedDevCompanionStore`, `UnconfiguredCompanionStore`), executing Phase-1 validation of all 11 invariants across `evo_companion_connections/{deviceId}` and `evo_companion_devices/{deviceId}` (`ownerId`, `instanceId`, `connectionId`, `fencingToken`, `status === 'active'`, `pairingStatus === 'authorized'`, and both `updateTime`s) followed by a single two-write `:commit` in Firestore (`commitMultiWriteWithPreconditions`) and single-critical-section mutation + rollback in `FileBackedDevCompanionStore`. Migrate `handleClose`, `shutdown`, `startHeartbeatMonitor` timeout, and `handleDeviceHello` pre-auth instance-loss aborts (`relay.ts:3174`, `3250`) onto `releaseDeviceConnectionAndMarkDisconnectedAtomically`, retain `releaseDeviceConnectionAtomically` solely for `handleDeviceHello` post-revocation connection rollback (`relay.ts:3219`) and `B3-E.1` compatibility, and deprecate/harden standalone `markDeviceDisconnectedAtomically` (zero non-relay callers) with a fencing guard so stale unfenced `'disconnected'` overwrites become structurally impossible.

---

## 3. Current Source Verification

### 3.1 Re-Verification Against `F-AUD-08-Initial-Inspection-Report.md` (`VERIFIED`)

| Finding / Area | Verified Location(s) | Matches Initial Report? | Additional Source Details Verified |
|---|---|---|---|
| **A: Wall-clock skew check in `FirestoreCompanionStore.registerDeviceConnectionAtomically`** | `server/companion/store.ts:2668–2797` (guard `L2706–2712`, CAS `L2737–2751`, retry `L2789–2791`) | **Yes (`VERIFIED`)** | Loop runs up to `this.maxRateLimitRetries` (`12`). On `:commit` conflict, loop blindly re-reads `existingDoc` (`L2696`) and overwrites with `existing.fencingToken + 1` unless `connectedAtMs > nowMs` triggers. |
| **A: Wall-clock skew check in `FileBackedDevCompanionStore.registerDeviceConnectionAtomically`** | `server/companion/store.ts:4674–4720` (guard `L4683–4690`, version bump `L4713`) | **Yes (`VERIFIED`)** | Identical `existing.connectedAtMs > request.nowMs` check; mutates `this.state.connections[deviceId]` before `await this.persist()`. |
| **A: `CompanionRelayService.handleDeviceHello` wall-clock propagation** | `server/companion/relay.ts:2672`, `3086–3165` | **Yes (`VERIFIED`)** | Captures `nowMs = this.nowFn()` at `L2672`; authenticates device at `L3103–3124`; calls `await this.ensureInstanceRegistered()` (`L3126`); calls `registerDeviceConnectionAtomically` (`L3134–3141`) without capturing any connection precondition. |
| **A: Legacy clock test `B3-E.1`** | `server/companion/__tests__/distributedWebSocket.test.ts:1888–1900` | **Yes (`VERIFIED`)** | Calls `nodeA2.store.registerDeviceConnectionAtomically({ ..., nowMs: clock - 1_000 })` directly without precondition and asserts `staleRegister.reason === 'STALE_CONNECTION'`. |
| **B: Unchecked instance lease in `renewDeviceConnectionLeaseAtomically` (both stores)** | `server/companion/store.ts:2856–2941` (`Firestore`), `L4722–4757` (`Dev`) | **Yes (`VERIFIED`)** | Both check `COL_DEVICES` and `COL_CONNECTIONS` `(status === 'active', ownerId, instanceId, connectionId, fencingToken, nowMs < leaseExpiresAtMs)`. Neither reads `COL_INSTANCES` / `this.state.instances`. |
| **B: Instance heartbeat & stop epoch semantics** | `server/companion/store.ts:2291–2357`, `2359–2417`, `2540–2640`, `4494–4541`, `4607–4650` | **Yes (`VERIFIED`)** | `renewInstanceLease` checks `status === 'active' && leaseEpoch === expectedEpoch`, increments `leaseEpoch = existing.leaseEpoch + 1`. `markInstanceStopped` and `markInstanceStoppedAtomically` transition `status = 'stopped'` AND increment `leaseEpoch + 1`. |
| **B: Relay instance checks & renewal handling** | `server/companion/relay.ts:641–768` (`renewInstanceHeartbeatOnce`), `3381–3417` (`fenceLocalInstance`), `3495–3518` (`assertActiveInstanceForAuthenticatedSocket`), `3674–3717` (`renewAndValidateLocalLease`), `4257–4326` (`isConnectionRecordLive` / `evaluateConnectionLivenessSync`) | **Yes (`VERIFIED`)** | `assertActiveInstanceForAuthenticatedSocket` only checks volatile `!this.stopped && this.instanceRegistered && state.registrationGeneration === this.registrationGeneration` — it omits the outage-expiry guard (`consecutiveInstanceHeartbeatErrors > 0 && confirmedLeaseExpiresAtMs !== null && nowMs >= confirmedLeaseExpiresAtMs`) present in `ensureInstanceRegistered` (`L506–515`) and `startHeartbeatMonitor` (`L4335–4347`). `isConnectionRecordLive` and `evaluateConnectionLivenessSync` similarly omit that outage-expiry check for local `conn.instanceId === this.instanceId`. `renewAndValidateLocalLease` never calls `fenceLocalInstance`. |
| **C: Two-commit disconnect in `shutdown` & `handleClose`** | `server/companion/relay.ts:2339–2358` (`shutdown`), `L2603–2638` (`handleClose`) | **Yes (`VERIFIED`)** | Both execute `releaseDeviceConnectionAtomically(...)` followed sequentially by `markDeviceDisconnectedAtomically(deviceId, ownerId, nowIso)`. |
| **C: Missing device-status update on heartbeat timeout** | `server/companion/relay.ts:4387–4403` (`startHeartbeatMonitor`) | **New Additional Detail (`VERIFIED`)** | Timeout path closes WS (`4008`) and calls `releaseDeviceConnectionAtomically` ONLY — it **never** updates `evo_companion_devices.connectionStatus = 'disconnected'` or `lastDisconnectedAt`. |
| **C: Unprotected `markDeviceDisconnectedAtomically` in both stores** | `server/companion/store.ts:1578–1623` (`Firestore`), `L4108–4122` (`Dev`) | **Yes (`VERIFIED`)** | Checks only `ownerId` and `pairingStatus === 'authorized'`. Zero `fencingToken`, `connectionId`, or `COL_CONNECTIONS` precondition. |
| **C: Multi-write `:commit` helper & mock semantics** | `server/companion/store.ts:1082–1122` (`commitMultiWriteWithPreconditions`); `distributedWebSocket.test.ts:448–579` (`SharedMockFirestoreV1Backend`) | **Yes (`VERIFIED`)** | `SharedMockFirestoreV1Backend` `POST :commit` runs true Phase-1 validation across ALL `writes` (`exists`, `updateTime`, duplicate targets) before Phase-2 mutation, requires `w.update?.name` or `w.delete` (`L490`), and replaces full `doc.fields` without parsing `updateMask` inside `:commit` (`PATCH` parses `updateMask`, `L635–649`). `MockFirestoreRestBackend` (`securityHardening.test.ts:587–799`) does not execute `:commit` Phase-1 separation and is only used in `HIGH-3.1..3.3` heartbeat-PATCH tests. |

### 3.2 Complete Audit of Callers & Store Implementations (`VERIFIED`)

A workspace-wide `grep` across `server/` and `src/` confirms every implementation of `CompanionStore` and every caller of affected methods:
- **`CompanionStore` Implementations (`3` total, `0` custom test doubles):**
  1. `FirestoreCompanionStore` (`server/companion/store.ts:819–3450`)
  2. `UnconfiguredCompanionStore` (`server/companion/store.ts:3452–3642`)
  3. `FileBackedDevCompanionStore` (`server/companion/store.ts:3661–4964`)
- **Callers of `registerDeviceConnectionAtomically`:**
  - `server/companion/relay.ts:3134` (`CompanionRelayService.handleDeviceHello`)
  - `server/companion/__tests__/distributedWebSocket.test.ts:1889` (`B3-E.1`)
- **Callers of `renewDeviceConnectionLeaseAtomically`:**
  - `server/companion/relay.ts:3685` (`CompanionRelayService.renewAndValidateLocalLease`, invoked by `handleHeartbeat` `L3557`, `handleHeartbeatAck` `L3602`, `handleDeviceStatus` `L3643`)
  - `server/companion/__tests__/distributedWebSocket.test.ts:1864` (`B3-E.1`)
- **Callers of `releaseDeviceConnectionAtomically` (`6` relay sites + `1` test):**
  1. `server/companion/relay.ts:2342` (`CompanionRelayService.shutdown`) -> paired with `markDeviceDisconnectedAtomically` (`L2352`)
  2. `server/companion/relay.ts:2618` (`CompanionRelayService.handleClose`) -> paired with `markDeviceDisconnectedAtomically` (`L2627`)
  3. `server/companion/relay.ts:3174` (`handleDeviceHello` abort after `registerDeviceConnectionAtomically` but before `markDeviceConnectedAtomically`)
  4. `server/companion/relay.ts:3219` (`handleDeviceHello` cleanup after `markDeviceConnectedAtomically` returned `!ok`, e.g. `REVOKED`)
  5. `server/companion/relay.ts:3250` (`handleDeviceHello` abort after `markDeviceConnectedAtomically` succeeded)
  6. `server/companion/relay.ts:4395` (`startHeartbeatMonitor` heartbeat timeout)
  7. `server/companion/__tests__/distributedWebSocket.test.ts:1878` (`B3-E.1`)
- **Callers of `markDeviceDisconnectedAtomically` (`2` total):**
  1. `server/companion/relay.ts:2352` (`shutdown`)
  2. `server/companion/relay.ts:2627` (`handleClose`)
  *(Zero routes, UI files, or tests call `markDeviceDisconnectedAtomically` directly.)*

---

## 4. Implementation Architecture

```text
DEVICE_HELLO (Instance B, clock = T)                  handleClose / shutdown / timeout (Instance A)
  │                                                       │
  ▼                                                       ▼
1. verifyCredential (COL_DEVICES)                       releaseDeviceConnectionAndMarkDisconnectedAtomically
2. Capture precondition:                                  ├─ Read COL_CONNECTIONS/{deviceId} (connUpdateTime)
   getDeviceConnectionWithVersion(deviceId)               ├─ Read COL_DEVICES/{deviceId}     (devUpdateTime)
   ├─ none -> { mode: 'create' }                          ├─ Validate (ownerId, instanceId, connectionId,
   └─ doc  -> { mode: 'takeover',                         │            fencingToken, status='active',
                expectedUpdateTime,                       │            pairingStatus='authorized')
                expectedConnectionId,                     └─ Single 2-doc :commit with currentDocument.updateTime
                expectedFencingToken,                                 on BOTH COL_CONNECTIONS & COL_DEVICES
                expectedStatus }                                      (or DevStore synchronous Phase-1 + Phase-2)
3. ensureInstanceRegistered()
4. registerDeviceConnectionAtomically(..., precondition)
   ├─ Rejects only on causal supersession (STALE_CONNECTION)
   └─ NEVER rejects on wall-clock (connectedAtMs > nowMs)

HEARTBEAT / HEARTBEAT_ACK / DEVICE_STATUS
  │
  ▼
1. assertActiveInstanceForAuthenticatedSocket (+ outage lease-expiry guard)
2. updateDeviceHeartbeat (PATCH lastSeenAt — HIGH-3 preserved)
3. renewDeviceConnectionLeaseAtomically(..., minInstanceEpoch)
   ├─ Read COL_DEVICES (owner/authorized), COL_INSTANCES (instDoc), COL_CONNECTIONS (connDoc)
   ├─ Validate instance: exists, status==='active', valid epoch >= minInstanceEpoch, nowMs < inst.leaseExpiresAtMs
   ├─ Single 2-doc :commit with currentDocument.updateTime on BOTH COL_INSTANCES & COL_CONNECTIONS
   ├─ On CAS conflict: re-read; retry ONLY if instance active & epoch valid & same conn ownership; fail closed otherwise
   └─ Relay handles INSTANCE_NOT_FOUND / INSTANCE_NOT_ACTIVE / INSTANCE_LEASE_EXPIRED -> fenceLocalInstance()
```

### Key Architectural Invariants (`PROPOSED`)

1. **Zero Cross-Instance Wall-Clock Ordering (`PROPOSED`):** Connection registration ordering depends strictly on Firestore linearizable `updateTime` CAS + monotonic `fencingToken` + causal `DeviceConnectionRegistrationPrecondition`, never on comparing `nowMs` from one instance against `connectedAtMs` written by another instance.
2. **Closed-Loop Instance-to-Connection Coupling (`PROPOSED`):** No device connection lease renewal can commit in Firestore unless the owning `evo_companion_instances/{instanceId}` document is proven `status === 'active'`, non-expired, and at a valid monotonic `leaseEpoch` **at the exact atomic commit point** via a dual-document `currentDocument.updateTime` precondition.
3. **Single-Transaction Disconnect Semantics (`PROPOSED`):** Every normal, shutdown, or timeout disconnect atomically updates both `evo_companion_connections/{deviceId}` and `evo_companion_devices/{deviceId}` in one `:commit` (or synchronous FileBackedDev critical section), eliminating the cross-instance disconnect overwrite window.
4. **Cross-Store Semantic Parity (`PROPOSED`):** `FirestoreCompanionStore` and `FileBackedDevCompanionStore` enforce identical precondition checks, failure reasons, Phase-1/Phase-2 atomicity, and fail-closed guarantees.

---

## 5. Detailed Design — Investigation A, B and C

### 5.1 Investigation A — Clock Skew and Causal Handshake Ordering (`PROPOSED`)

#### 5.1.1 Root Defect & Causal Ordering Model
- **Defect Removed:** Delete `existing.connectedAtMs > request.nowMs` in `FirestoreCompanionStore.registerDeviceConnectionAtomically` (`store.ts:2706–2712`) and `FileBackedDevCompanionStore.registerDeviceConnectionAtomically` (`store.ts:4683–4690`).
- **Why Removing Clock Comparison Alone Is Insufficient:** Deleting lines `2706–2712` without a handshake precondition leaves last-commit-wins: if `DEVICE_HELLO` #1 (`H1`, started earlier on Instance A and paused before registration) runs after `DEVICE_HELLO` #2 (`H2`, started later on Instance B and already committed `fencingToken = 2`), `H1`'s loop (`L2683`) would re-read `connDoc` (`fencingToken = 2`), compute `nextFencingToken = 3`, and supersede `H2`.
- **Note on Existing Replay Defenses (`VERIFIED`):** `registerDistributedReplayId` (`relay.ts:2770`) blocks duplicate `messageId`s, so an attacker cannot replay the exact `DEVICE_HELLO` frame, and `validateEnvelopeStructure` rejects envelopes older than `MESSAGE_TIMESTAMP_SKEW_MS`. The remaining race is two distinct valid `DEVICE_HELLO` handshakes (`H1`, `H2`) initiated concurrently across instances where `H1` stalls mid-flight.

#### 5.1.2 Handshake Precondition Capture & Relay Flow (`CompanionRelayService.handleDeviceHello`)
In `CompanionRelayService.handleDeviceHello` (`relay.ts:3086–3165`):
1. Keep credential parsing (`L3092–3101`), `this.store.getDevice(deviceId)` (`L3103`), `pairingStatus === 'revoked'` check (`L3110`), and `verifyCredential(deviceCredential, device.credentialVerifier)` (`L3120`) unchanged so unauthenticated callers cannot trigger extra `COL_CONNECTIONS` reads.
2. **Immediately after `verifyCredential` succeeds and BEFORE `await this.ensureInstanceRegistered()` (`L3126`)**, capture the authoritative connection version snapshot:
   ```ts
   const connSnapshot = await this.store.getDeviceConnectionWithVersion(deviceId);
   const registrationPrecondition: DeviceConnectionRegistrationPrecondition = connSnapshot
     ? {
         mode: 'takeover',
         expectedUpdateTime: connSnapshot.updateTime,
         expectedConnectionId: connSnapshot.record.connectionId,
         expectedFencingToken: connSnapshot.record.fencingToken,
         expectedStatus: connSnapshot.record.status,
       }
     : { mode: 'create' };
   ```
   - *Rationale:* `ensureInstanceRegistered()` (`L3126`) is an uncached cold-start Firestore write + potential collision retry; capturing `connSnapshot` *before* `ensureInstanceRegistered()` (and immediately after credential verification) establishes the handshake's causal point-in-time prior to local registration latency.
3. Pass `precondition: registrationPrecondition` into `this.store.registerDeviceConnectionAtomically(...)` (`L3134`).
4. Handling of `{ ok: false, reason: 'STALE_CONNECTION' }` (`L3153–3161`) remains identical: send `ERROR('STALE_CONNECTION')` and close `ws` with `4000` (`Stale connection`). The client will open a fresh reconnect if still desired.

#### 5.1.3 Policy: Initial Registration vs. Takeover vs. Benign Concurrent Mutation
When `registerDeviceConnectionAtomically` executes with `request.precondition`:

| Captured `precondition` | Observed Current `existingDoc` in Store | Outcome & Rationale (`PROPOSED`) |
|---|---|---|
| `undefined` *(legacy direct callers only)* | `null` or any non-revoked doc | Preserves existing CAS behavior (`exists: false` or `updateTime` match) **without** `connectedAtMs > request.nowMs`. Increments `fencingToken = existing ? existing.fencingToken + 1 : 1`. |
| `{ mode: 'create' }` | `null` | Commits with `currentDocument: { exists: false }`, `fencingToken = 1`. On `ALREADY_EXISTS` / `FAILED_PRECONDITION`: re-reads `existingDoc`; if `existingDoc` now exists, returns **`{ ok: false, reason: 'STALE_CONNECTION' }`** (another handshake already won creation; never silently overwrite!). Retries only if `existingDoc === null` after transient `ABORTED`. |
| `{ mode: 'takeover', ... }` | `null` *(disappeared since handshake start)* | **Fails closed:** `{ ok: false, reason: 'STALE_CONNECTION' }`. Wait: `CONNECTION_TTL_RETENTION_MS` is 1 hour, so a doc present seconds/ms earlier cannot vanish via normal lifecycle; returning `STALE_CONNECTION` prevents silent `exists: false` overwrite across abnormal states. |
| `{ mode: 'takeover', ... }` | `existing.fencingToken !== expectedFencingToken \|\| existing.connectionId !== expectedConnectionId` | **Causal supersession detected — fails closed immediately with `{ ok: false, reason: 'STALE_CONNECTION' }`** (do NOT retry or re-read!). Even if a newer handshake later disconnected (`status === 'disconnected'`), a higher `fencingToken` / different `connectionId` proves a newer handshake occurred after this handshake started. |
| `{ mode: 'takeover', ... }` | `existing.status === 'revoked'` | Check `device` authorization; return `DEVICE_REVOKED` (or `STALE_CONNECTION` if `device.pairingStatus === 'authorized'` yet connection revoked during race -> post-check returns `DEVICE_REVOKED`). |
| `{ mode: 'takeover', ... }` | `existing.connectionId === expectedConnectionId && existing.fencingToken === expectedFencingToken && existing.status !== 'revoked'` | **Same causal generation still owns the slot!** Even if `existingDoc.updateTime !== expectedUpdateTime` (which happens **only** when that exact connection had a benign lease heartbeat renewal via `renewDeviceConnectionLeaseAtomically` OR a clean disconnect via `releaseDeviceConnectionAndMarkDisconnectedAtomically` / `releaseDeviceConnectionAtomically`), takeover is causally valid! Proceed using **`currentDocument: { updateTime: existingDoc.updateTime }`** and write `nextFencingToken = existing.fencingToken + 1`. |

- **What happens on `:commit` `FAILED_PRECONDITION` / `ABORTED` under `mode: 'takeover'`?**
  - The loop (`attempt < this.maxRateLimitRetries`) re-reads `device` (rejecting immediately on missing/owner-mismatch/`DEVICE_REVOKED`) and re-reads `existingDoc`:
    - If another handshake won the commit -> `existing.fencingToken` incremented & `existing.connectionId` changed -> **fails closed immediately with `{ ok: false, reason: 'STALE_CONNECTION' }`**!
    - If a benign heartbeat renewal or clean disconnect on `expectedConnectionId` won the commit -> `existing.connectionId === expectedConnectionId && existing.fencingToken === expectedFencingToken` -> updates `currentDocument.updateTime` to the new `existingDoc.updateTime` and retries within `maxRateLimitRetries`.
    - **Zero silent overtake:** A delayed handshake can *never* silently advance past a newer handshake's `fencingToken`.

#### 5.1.4 `FileBackedDevCompanionStore` Equivalence & Semantic Boundaries
- **Firestore vs. `FileBackedDevCompanionStore` Differences (`VERIFIED` / `PROPOSED`):**
  - *Firestore:* Server-assigned microsecond RFC3339 `updateTime` persisted across independent instances/restarts; multiple HTTP callers interleave at every `await`, resolved linearly by Firestore `:commit`.
  - *FileBackedDevCompanionStore:* Process-local monotonic counter `this.versionSeq` (`dev-v-<seq>-<ts>`, initialized on load at `store.ts:3683–3685`, `3691–3694`); safe only for single-process dev/tests (not multi-process production, `isProductionReady = false`). Within the process, synchronous validation + mutation before `await this.persist()` is atomic across concurrent Promise ticks on the Node.js event loop, and `this.writeChain` serializes disk renames.
- **Equivalence Guarantee (`PROPOSED`):**
  - `FileBackedDevCompanionStore.getDeviceConnectionWithVersion(deviceId)` (`store.ts:4819–4828`) returns `{ record, updateTime: this.ensureConnectionVersion(deviceId) }`.
  - In `FileBackedDevCompanionStore.registerDeviceConnectionAtomically`:
    1. Run synchronous Phase-1 validation on `device` (`DEVICE_NOT_FOUND`, `OWNER_MISMATCH`, `DEVICE_REVOKED`) and `existing = this.state.connections[request.deviceId] ?? null` using the **exact same `precondition` rules** (`create` vs `takeover` matching `connectionId` and `fencingToken`). Also validate if `precondition.mode === 'takeover'` and `connectionVersions.get(deviceId)` changed alongside a `connectionId`/`fencingToken` change (or `existing === null`), return `STALE_CONNECTION`.
    2. Snapshot `prevConn` and `prevVersion = this.connectionVersions.get(deviceId)`.
    3. Synchronously apply Phase-2 state update (`this.state.connections[request.deviceId] = record`, `this.connectionVersions.set(deviceId, this.nextVersionToken())`) *before* `await this.persist()`, and **roll back both `state.connections` and `connectionVersions` in `catch` if `persist()` throws** (matching `revokeDeviceAtomicallyWithEvent` `L4207–4218`).

#### 5.1.5 Reconciliation of Existing Test `B3-E.1` (`distributedWebSocket.test.ts:1888–1900`) (`VERIFIED` / `PROPOSED`)
- Currently `B3-E.1` (`L1889–1900`) tests stale registration rejection by calling `registerDeviceConnectionAtomically({ ..., nowMs: clock - 1_000 })` without a precondition while `conn2` (`fencingToken = 2`) is active.
- **Reconciled Design (`PROPOSED`):** Capture `stalePrecondition` from `conn1` (e.g., `await nodeA.store.getDeviceConnectionWithVersion('win-b3-lease-01')` right after `sockA` connects at `L1808`, yielding `expectedConnectionId: conn1.connectionId`, `expectedFencingToken: 1`) OR pass `{ mode: 'create' }` / `{ mode: 'takeover', expectedUpdateTime: conn1Version.updateTime, expectedConnectionId: conn1.connectionId, expectedFencingToken: conn1.fencingToken, expectedStatus: 'active' }` into `nodeA2.store.registerDeviceConnectionAtomically(...)` at `L1889`. Even if `nowMs: clock` (no backward clock needed!) or `nowMs: clock - 1_000` is passed, it is rejected with `STALE_CONNECTION` because `conn2` (`fencingToken = 2`) causally superseded `conn1` (`fencingToken = 1`). Immediately afterward (`L1908–1918`), `sockA2`'s fresh `DEVICE_HELLO` captures `conn2` (`fencingToken = 2`) and succeeds cleanly with `fencingToken = 3`.

---

### 5.2 Investigation B — Instance Lease Validation During Device Renewal (`PROPOSED`)

#### 5.2.1 Complete Pre-Commit & Atomic Commit Invariants
`renewDeviceConnectionLeaseAtomically(request)` MUST enforce ALL of the following before and at the atomic commit boundary:
1. **Input Sanity (`VERIFIED` + `PROPOSED`):** Valid `deviceId`, `ownerId`, `instanceId`, `connectionId`, integer `fencingToken >= 1`, finite `nowMs`, finite `leaseTtlMs >= 1000`, and if provided, integer `minInstanceEpoch >= 1` -> else fail closed (`CONNECTION_NOT_FOUND` or `INSTANCE_NOT_ACTIVE` on bad `minInstanceEpoch`).
2. **Device Authorization (`VERIFIED`):** Read `COL_DEVICES/${request.deviceId}`:
   - Missing -> `DEVICE_NOT_FOUND`
   - `device.ownerId !== request.ownerId` -> `OWNER_MISMATCH`
   - `device.pairingStatus !== 'authorized'` -> `DEVICE_REVOKED`
3. **Owning Instance Validation (`PROPOSED`):** Read `existingInstDoc = await this.getDocRaw(COL_INSTANCES, request.instanceId)`:
   - `!existingInstDoc || !existingInstDoc.updateTime` -> **`INSTANCE_NOT_FOUND`** (missing doc; or if Firestore doc lacks `updateTime`, throw `CompanionStorageUnavailableError`).
   - Decode `inst = decodeFirestoreDoc<RelayInstanceRecord>(existingInstDoc)`:
   - `inst.status !== 'active'` -> **`INSTANCE_NOT_ACTIVE`**
   - `!Number.isInteger(inst.leaseEpoch) || inst.leaseEpoch < 1` -> **`INSTANCE_NOT_ACTIVE`** *(corrupted/invalid epoch)*
   - `request.minInstanceEpoch !== undefined && inst.leaseEpoch < request.minInstanceEpoch` -> **`INSTANCE_NOT_ACTIVE`** *(stale generation older than caller's known epoch)*
   - `!Number.isFinite(inst.leaseExpiresAtMs) || request.nowMs >= inst.leaseExpiresAtMs` -> **`INSTANCE_LEASE_EXPIRED`**
4. **Device Connection Validation (`VERIFIED`):** Read `existingConnDoc = await this.getDocRaw(COL_CONNECTIONS, request.deviceId)`:
   - `!existingConnDoc || !existingConnDoc.updateTime` -> `CONNECTION_NOT_FOUND`
   - Decode `existingConn = decodeFirestoreDoc<DeviceConnectionRecord>(existingConnDoc)`:
   - `existingConn.status === 'revoked'` -> `CONNECTION_REVOKED`
   - `existingConn.status !== 'active' || existingConn.ownerId !== request.ownerId || existingConn.instanceId !== request.instanceId || existingConn.connectionId !== request.connectionId || existingConn.fencingToken !== request.fencingToken` -> `CONNECTION_SUPERSEDED`
   - `request.nowMs >= existingConn.leaseExpiresAtMs` -> `LEASE_EXPIRED`

#### 5.2.2 Single Atomic Two-Document `:commit` (`FirestoreCompanionStore`)
To eliminate any TOCTOU window between step 3 (`COL_INSTANCES` check) and step 4 (`COL_CONNECTIONS` write), execute **one multi-document `:commit`** via `this.commitMultiWriteWithPreconditions` containing **two writes with `currentDocument.updateTime` preconditions on BOTH documents**:

- **Write 1 — Instance Active-State Precondition Guard (`evo_companion_instances/{instanceId}`):**
  ```ts
  {
    update: {
      name: `${this.databaseDocPrefix}/${COL_INSTANCES}/${request.instanceId}`,
      fields: structuredClone(existingInstDoc.fields ?? {}),
    },
    currentDocument: { updateTime: existingInstDoc.updateTime },
  }
  ```
  - *Why preserve `existingInstDoc.fields` verbatim (`PROPOSED`)?*
    1. Every field (`status`, `leaseEpoch`, `startedAt`, `lastHeartbeatAtMs`, `leaseExpiresAtMs`, `expireAt` `timestampValue`) remains **100% logically unchanged** (zero drift in `leaseEpoch`, `leaseExpiresAtMs`, or TTL `expireAt`).
    2. Works natively with Google Cloud Firestore REST v1 `:commit` (which requires `update`/`delete`/`transform` in a `Write` to attach `currentDocument.updateTime`) **AND** works out of the box with `SharedMockFirestoreV1Backend` (`distributedWebSocket.test.ts:483–565`), which validates `w.currentDocument.updateTime` across ALL `writes` in Phase 1 before executing Phase 2!
    3. Guarantees that if `COL_INSTANCES/{instanceId}` was stopped (`markInstanceStopped` / `markInstanceStoppedAtomically`), deleted, or modified concurrently between `getDocRaw(COL_INSTANCES)` and `:commit`, **Phase 1 rejects the entire commit (`FAILED_PRECONDITION`) and Write 2 on `COL_CONNECTIONS` never applies!**

- **Write 2 — Connection Lease Renewal (`evo_companion_connections/{deviceId}`):**
  ```ts
  {
    update: {
      name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${request.deviceId}`,
      fields: encodeFirestoreFields({
        ...updatedConnection,
        expireAt: toFirestoreTimestamp(expireAtMs),
      }),
    },
    currentDocument: { updateTime: existingConnDoc.updateTime },
  }
  ```

#### 5.2.3 Instance Epoch Semantics & Concurrent Heartbeat Analysis (`PROPOSED`)
| Concept | Exact Definition & Semantics (`VERIFIED` / `PROPOSED`) |
|---|---|
| **Ownership Fields on `COL_INSTANCES`** | `instanceId` (unique per registration; never reused after `fenceLocalInstance` or restart `store.ts:2284`, `relay.ts:542–582`), `status === 'active'`, `leaseExpiresAtMs > nowMs`, `leaseEpoch >= 1`. Ownership of a device connection is additionally bound on `COL_CONNECTIONS` via `(ownerId, instanceId, connectionId, fencingToken)`. |
| **Legitimately Mutable Fields During Heartbeat (`renewInstanceLease`)** | `leaseEpoch` (`E -> E + 1`), `lastHeartbeatAt`, `lastHeartbeatAtMs`, `leaseExpiresAt`, `leaseExpiresAtMs`, `expireAt`, and Firestore `updateTime`. |
| **Why `minInstanceEpoch` (Monotonic Bound) Rather Than Strict `===` Against Heartbeat** | `renewInstanceHeartbeatOnce` runs on an independent 15s timer calling `renewInstanceLease`, incrementing `leaseEpoch` (`E -> E + 1`) concurrently with 30s device heartbeats. Only `renewInstanceLease` advances `leaseEpoch` while keeping `status === 'active'`; both `markInstanceStopped` (`store.ts:2386`) and `markInstanceStoppedAtomically` (`store.ts:2597`) ALWAYS transition `status` to `'stopped'`. Therefore, enforcing `inst.status === 'active' && Number.isInteger(inst.leaseEpoch) && inst.leaseEpoch >= 1 && (minInstanceEpoch === undefined \|\| inst.leaseEpoch >= minInstanceEpoch)` rejects invalid/stale epochs while **never spuriously rejecting valid concurrent `renewInstanceLease` bumps**. |
| **Relay Epoch Binding (`renewAndValidateLocalLease`)** | Captures `const expectedMinEpoch = this.instanceEpoch;` (while `this.instanceRegistered && state.registrationGeneration === this.registrationGeneration`) and passes `minInstanceEpoch: expectedMinEpoch` to `renewDeviceConnectionLeaseAtomically`. If `this.instanceEpoch < 1`, `assertActiveInstanceForAuthenticatedSocket` fails closed locally before hitting the store. |
| **What Happens When `renewDeviceConnectionLeaseAtomically` & `renewInstanceLease` Race?** | **Case A (`renewInstanceLease` commits first):** `COL_INSTANCES.updateTime` changes (`t1 -> t2`, `leaseEpoch` `E -> E+1`). Device renewal `:commit` receives `FAILED_PRECONDITION`, **re-reads** `device`, `instDoc`, and `connDoc`: sees `inst.status === 'active'`, `inst.leaseExpiresAtMs > nowMs`, `inst.leaseEpoch = E+1 >= minInstanceEpoch`, retries `:commit` with `t2` and succeeds.<br>**Case B (Device renewal commits first):** `COL_INSTANCES.updateTime` bumps (`t1 -> t2`) with fields unchanged. `renewInstanceLease` (`store.ts:2308–2352`) receives `FAILED_PRECONDITION`, retries with `t2`, sees `existing.status === 'active' && existing.leaseEpoch === expectedEpoch` (unchanged!), and commits `E -> E+1` cleanly.<br>**Case C (`markInstanceStopped` / `cleanupStaleInstances` commits first):** Device renewal receives `FAILED_PRECONDITION`, re-reads `instDoc`, observes `inst.status === 'stopped'` (or missing/`expired`), and **immediately fails closed (`INSTANCE_NOT_ACTIVE` / `INSTANCE_NOT_FOUND` / `INSTANCE_LEASE_EXPIRED`) without retrying**. |
| **Retry Bounds & Exhaustion (`PROPOSED`)** | Bounded by `for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++)` (`12` retries with `this.backoffRetry(attempt)`), identical to `registerDeviceConnectionAtomically` and `renewInstanceLease`. If all `12` attempts encounter `FAILED_PRECONDITION`/`ABORTED`, throw `CompanionStorageUnavailableError` (fail closed without claiming lease extension or falsely reporting stopped). |

#### 5.2.4 `FileBackedDevCompanionStore.renewDeviceConnectionLeaseAtomically` (`PROPOSED`)
- **Single Atomic Critical Section:** Because JS execution up to `await this.persist()` is single-threaded and non-preemptive:
  1. **Phase 1 (Synchronous validation before any state mutation):** Validate `device` (`this.state.devices[request.deviceId]`), `instance` (`this.state.instances[request.instanceId]`: missing -> `INSTANCE_NOT_FOUND`; `status !== 'active' || !Number.isInteger(leaseEpoch) || leaseEpoch < 1 || (minInstanceEpoch !== undefined && leaseEpoch < minInstanceEpoch)` -> `INSTANCE_NOT_ACTIVE`; `nowMs >= leaseExpiresAtMs` -> `INSTANCE_LEASE_EXPIRED`), and `connection` (`this.state.connections[request.deviceId]`: `CONNECTION_NOT_FOUND` / `CONNECTION_REVOKED` / `CONNECTION_SUPERSEDED` / `LEASE_EXPIRED`).
  2. **Phase 2 (Synchronous mutation + persist rollback):** Snapshot `existing` and `prevVersion`, update `existing` (`lastHeartbeatAt`, `lastHeartbeatAtMs`, `leaseExpiresAt`, `leaseExpiresAtMs`, `expireAt`), bump `this.connectionVersions.set(deviceId, this.nextVersionToken())`, and `await this.persist()` — restoring snapshot & `prevVersion` if `persist()` rejects.

#### 5.2.5 Relay Behavior & Storage Outage Distinction (`PROPOSED`)
1. **`CompanionRelayService.renewAndValidateLocalLease` (`relay.ts:3674–3717`):**
   - Pass `minInstanceEpoch: this.instanceEpoch` alongside `(deviceId, ownerId, instanceId, connectionId, fencingToken, nowMs, leaseTtlMs)`.
   - Also check `assertActiveInstanceForAuthenticatedSocket(ws, state)` **with `nowMs`**:
     - `assertActiveInstanceForAuthenticatedSocket` (`L3495–3518`) must additionally check `this.instanceEpoch < 1` AND `(this.consecutiveInstanceHeartbeatErrors > 0 && this.confirmedLeaseExpiresAtMs !== null && nowMs >= this.confirmedLeaseExpiresAtMs)`. If expired during an outage, immediately invoke `this.fenceLocalInstance('INSTANCE_LEASE_EXPIRED', 'Relay instance lease expired during storage outage.', 4008, false)` and return `false`.
   - Handle `!renewed.ok` reasons:
     - `DEVICE_REVOKED`, `CONNECTION_REVOKED`, `DEVICE_NOT_FOUND`, `OWNER_MISMATCH` -> `this.disconnectRevokedSocket(ws, state)`.
     - `CONNECTION_SUPERSEDED` -> `this.disconnectSupersededSocket(ws, state)`.
     - `INSTANCE_NOT_FOUND`, `INSTANCE_NOT_ACTIVE` -> if `(state.instanceId ?? this.activeInstanceId) === this.activeInstanceId && this.instanceRegistered && state.registrationGeneration === this.registrationGeneration`, call **`this.fenceLocalInstance('INSTANCE_LEASE_LOST', 'Relay instance lease lost.', 4008, true)`**; otherwise disconnect `ws` via `assertActiveInstanceForAuthenticatedSocket`/close `4008` (`INSTANCE_LEASE_LOST`).
     - `INSTANCE_LEASE_EXPIRED` -> if same active generation, call **`this.fenceLocalInstance('INSTANCE_LEASE_EXPIRED', 'Relay instance lease expired.', 4008, true)`**; otherwise close `ws` (`4008`).
     - `CONNECTION_NOT_FOUND`, `LEASE_EXPIRED` -> `this.disconnectExpiredLeaseSocket(ws, state)`.
2. **`CompanionStorageUnavailableError` vs. Authoritative Lease Expiry (`PROPOSED`):**
   - *Storage Outage (`CompanionStorageUnavailableError`):* Thrown on HTTP `503`/`504`, network failure, `DEADLINE_EXCEEDED`, timeout abort, or retry exhaustion. **MUST NOT** be mapped to `INSTANCE_LEASE_EXPIRED`, `INSTANCE_NOT_ACTIVE`, or `INSTANCE_NOT_FOUND`, and **MUST NOT** call `fenceLocalInstance` unless local wall clock has reached `this.confirmedLeaseExpiresAtMs`!
   - Instead, inside `renewAndValidateLocalLease`, if `renewDeviceConnectionLeaseAtomically` throws `CompanionStorageUnavailableError`:
     - Enforce fail-closed local clock bounds first: if `this.confirmedLeaseExpiresAtMs !== null && nowMs >= this.confirmedLeaseExpiresAtMs`, fence via `this.fenceLocalInstance('INSTANCE_LEASE_EXPIRED', ..., 4008, false)` and return `false`; if `typeof state.leaseExpiresAtMs === 'number' && nowMs >= state.leaseExpiresAtMs`, call `this.disconnectExpiredLeaseSocket(ws, state)` and return `false`.
     - Otherwise rethrow `CompanionStorageUnavailableError` to `handleMessage` (`L2801–2808`), which sends `ERROR('STORAGE_UNAVAILABLE')` without destroying a still-valid instance lease (preserving `F-AUD-05 TEST E` & `R2`).
3. **`isConnectionRecordLive` & `evaluateConnectionLivenessSync` (`relay.ts:4257–4326`):**
   - When `conn.instanceId === this.instanceId`, also check `!(this.consecutiveInstanceHeartbeatErrors > 0 && this.confirmedLeaseExpiresAtMs !== null && nowMs >= this.confirmedLeaseExpiresAtMs)` so status views fail closed immediately if the local instance's confirmed lease expired during an outage before `heartbeatTimer` ticks.

---

### 5.3 Investigation C — Atomic Disconnect and Device Status Integrity (`PROPOSED`)

#### 5.3.1 Why Combined Multi-Doc `:commit` Eliminates the Race
In the current code, `handleClose` and `shutdown` commit `COL_CONNECTIONS` (`status = 'disconnected'`), wait, and then start an independent commit on `COL_DEVICES` (`connectionStatus = 'disconnected'`) whose only precondition is `devDoc.updateTime` + `ownerId` + `pairingStatus === 'authorized'`. Any reconnect completing in between (`registerDeviceConnectionAtomically` advancing `fencingToken` `1 -> 2` + `markDeviceConnectedAtomically` setting `connectionStatus = 'connected'`) gets silently overwritten by A's trailing `markDeviceDisconnectedAtomically`!

Replacing this with **`releaseDeviceConnectionAndMarkDisconnectedAtomically`** eliminates the race by construction:
1. Both `COL_CONNECTIONS/{deviceId}` and `COL_DEVICES/{deviceId}` are updated in **one single atomic `:commit`** guarded by `currentDocument.updateTime` on **both** documents.
2. There is **no point in time** where `COL_CONNECTIONS` is `'disconnected'` while A still has a pending `COL_DEVICES` disconnect write!
3. If Instance B reconnected before A's commit executed, A's `currentDocument.updateTime` fails in Phase 1 (both on `COL_CONNECTIONS` and/or `COL_DEVICES`); A's re-read immediately sees `existingConn.fencingToken !== request.fencingToken` (or `status !== 'active'`, or `connectionId !== request.connectionId`) and returns `{ ok: false, reason: 'CONNECTION_SUPERSEDED' }` without modifying `COL_DEVICES`!
4. If Instance A's atomic commit executed *before* B reconnected, A atomically updated both `COL_CONNECTIONS` and `COL_DEVICES` (`lastDisconnectedAt = T_A`) *before* B observed `'disconnected'` and ran `registerDeviceConnectionAtomically` + `markDeviceConnectedAtomically` (`connectionStatus = 'connected'`, `lastConnectedAt = T_B`). Wait: what if `registerDeviceConnectionAtomically` ran BEFORE `markDeviceConnectedAtomically`, could an *earlier* `markDeviceConnectedAtomically` conflict? No, because B's `DEVICE_HELLO` cannot obtain `fencingToken = 2` and run `markDeviceConnectedAtomically` while A holds `fencingToken = 1` unless B superseded A first — and if B superseded A first (`fencingToken = 2`), A's `releaseDeviceConnectionAndMarkDisconnectedAtomically` sees `fencingToken = 2 !== 1` and fails closed!

#### 5.3.2 Exact 11-Step Execution Flow (`FirestoreCompanionStore` & `FileBackedDevCompanionStore`)
In `FirestoreCompanionStore.releaseDeviceConnectionAndMarkDisconnectedAtomically(request)`:
1. Validate inputs (`IDENTIFIER_REGEX` on `deviceId`, `instanceId`, `connectionId`; non-empty `ownerId`; integer `fencingToken >= 1`; finite `nowMs >= 0`) -> else `{ ok: false, reason: 'INVALID_INPUT' }`.
2. Loop `attempt = 0 .. this.maxRateLimitRetries - 1`:
   1. **Read connection doc:** `connDoc = await this.getDocRaw(COL_CONNECTIONS, request.deviceId)`. If `!connDoc` -> `{ ok: false, reason: 'CONNECTION_NOT_FOUND' }`. If `!connDoc.updateTime` -> throw `CompanionStorageUnavailableError`.
   2. **Read device doc:** `devDoc = await this.getDocRaw(COL_DEVICES, request.deviceId)`. If `!devDoc` -> `{ ok: false, reason: 'DEVICE_NOT_FOUND' }`. If `!devDoc.updateTime` -> throw `CompanionStorageUnavailableError`.
   3. **Decode both:** `existingConn`, `existingDev`.
   4. **Validate `ownerId`:** If `existingConn.ownerId !== request.ownerId || existingDev.ownerId !== request.ownerId` -> `{ ok: false, reason: 'OWNER_MISMATCH' }`.
   5. **Validate connection status & revocation:** If `existingConn.status === 'revoked'` -> `{ ok: false, reason: 'CONNECTION_REVOKED' }`.
   6. **Validate device authorization:** If `existingDev.pairingStatus !== 'authorized'` -> `{ ok: false, reason: 'DEVICE_REVOKED' }`.
   7. **Validate active connection ownership (`instanceId`, `connectionId`, `fencingToken`, `status === 'active'`):**
      If `existingConn.status !== 'active' || existingConn.instanceId !== request.instanceId || existingConn.connectionId !== request.connectionId || existingConn.fencingToken !== request.fencingToken` -> `{ ok: false, reason: 'CONNECTION_SUPERSEDED' }`.
   8. **Capture both document versions:** `connDoc.updateTime`, `devDoc.updateTime`.
   9. **Build both updated documents:**
      - `nextConn`: `{ ...existingConn, status: 'disconnected', leaseExpiresAt: nowIso, leaseExpiresAtMs: request.nowMs, disconnectedAt: nowIso, expireAt: new Date(expireAtMs).toISOString() }` (with `expireAt: toFirestoreTimestamp(expireAtMs)` encoded).
      - `nextDev`: `{ ...existingDev, connectionStatus: 'disconnected', lastDisconnectedAt: nowIso }` (preserving `capabilities: sanitizeCapabilities(existingDev.capabilities)` and all revocation/verifier fields).
   10. **Commit atomically via `this.commitMultiWriteWithPreconditions`:**
       ```ts
       const outcome = await this.commitMultiWriteWithPreconditions(
         [
           {
             update: {
               name: `${this.databaseDocPrefix}/${COL_CONNECTIONS}/${request.deviceId}`,
               fields: encodeFirestoreFields({
                 ...nextConn,
                 expireAt: toFirestoreTimestamp(expireAtMs),
               }),
             },
             currentDocument: { updateTime: connDoc.updateTime },
           },
           {
             update: {
               name: `${this.databaseDocPrefix}/${COL_DEVICES}/${request.deviceId}`,
               fields: encodeFirestoreFields({ ...nextDev }),
             },
             currentDocument: { updateTime: devDoc.updateTime },
           },
         ],
         'atomic device connection release and disconnect commit',
       );
       ```
   11. **Evaluate commit outcome:**
       - `outcome.status === 'ok'` -> return `{ ok: true, connection: nextConn, device: nextDev }`.
       - `outcome.status === 'conflict'` -> `await this.backoffRetry(attempt)` and loop to step 2 (`re-read` will immediately return `CONNECTION_SUPERSEDED` if Instance B reconnected, `DEVICE_REVOKED`/`CONNECTION_REVOKED` if revoked, or cleanly succeed if only `devDoc.lastSeenAt` heartbeat `PATCH` conflicted while A still owns `fencingToken`).
3. If retries exhausted -> throw `CompanionStorageUnavailableError('Atomic device disconnect exceeded bounded retry limit.')`.

In `FileBackedDevCompanionStore.releaseDeviceConnectionAndMarkDisconnectedAtomically(request)`:
- **Phase 1 (Synchronous validation before any mutation):** Validate inputs + perform exact steps 3–7 above against `this.state.connections[request.deviceId]` and `this.state.devices[request.deviceId]`.
- **Phase 2 (Synchronous dual mutation + rollback on `persist()` failure):** Snapshot `prevConn`, `prevDev`, `prevConnVersion`, `prevDevVersion`; mutate `this.state.connections[deviceId]` and `this.state.devices[deviceId]` synchronously; bump both `connectionVersions` and `deviceVersions`; `await this.persist()`, rolling back all four structures in `catch` before rethrowing.

#### 5.3.3 Audit of All Relay Disconnect & Release Paths (`VERIFIED` -> `PROPOSED`)

| Call Site | Current Implementation (`VERIFIED`) | Proposed Design (`PROPOSED`) | Rationale |
|---|---|---|---|
| `CompanionRelayService.handleClose` (`relay.ts:2603–2637`) | Two calls: `releaseDeviceConnectionAtomically` then `markDeviceDisconnectedAtomically`. | Single call: `releaseDeviceConnectionAndMarkDisconnectedAtomically({ deviceId, ownerId, instanceId: holderInstanceId, connectionId, fencingToken, nowMs })`. *(Wrap in `try/catch` so storage outage never crashes close handler.)* | Eliminates two-commit disconnect race during normal & ungraceful WS closes. |
| `CompanionRelayService.shutdown` (`relay.ts:2339–2359`) | `Promise.all` over `ownedDevices` running two sequential calls (`L2342`, `L2352`). | Single call per owned device: `releaseDeviceConnectionAndMarkDisconnectedAtomically({ deviceId, ownerId, instanceId: handle.instanceId, connectionId: handle.connectionId, fencingToken: handle.fencingToken, nowMs })`. *(Keep `try/catch` so shutdown remains resilient.)* | Eliminates two-commit race during graceful Cloud Run `SIGTERM` / restart failover while clients reconnect to another instance. |
| `startHeartbeatMonitor` timeout (`relay.ts:4387–4403`) | Calls `releaseDeviceConnectionAtomically` ONLY (`L4395`); **never** sets `COL_DEVICES.connectionStatus = 'disconnected'`. | Single call: `releaseDeviceConnectionAndMarkDisconnectedAtomically({ deviceId: handle.deviceId, ownerId: handle.ownerId, instanceId: handle.instanceId, connectionId: handle.connectionId, fencingToken: handle.fencingToken, nowMs })`. | Fixes dangling `connected` device metadata on heartbeat timeout atomically without risking stale overwrite if client simultaneously reconnected elsewhere. |
| `handleDeviceHello` pre-auth aborts (`relay.ts:3174`, `3250`) | Calls `releaseDeviceConnectionAtomically` when instance lost / WS closed before or after `markDeviceConnectedAtomically`. | `L3174` & `L3250`: Call `releaseDeviceConnectionAndMarkDisconnectedAtomically`. | At `L3250`, `markDeviceConnectedAtomically` already marked `COL_DEVICES` `'connected'`; must atomically roll back both. At `L3174`, safely releases connection + ensures `'disconnected'` without overriding revoked or superseded connections. |
| `handleDeviceHello` post-`REVOKED` rollback (`relay.ts:3219`) | Calls `releaseDeviceConnectionAtomically` when `markDeviceConnectedAtomically` returned `!ok` (`REVOKED`, `NOT_FOUND`, `OWNER_MISMATCH`). | **Keep `releaseDeviceConnectionAtomically` here** (only if `!connectUpdate.ok`), because `device` is already `revoked` or missing, so `releaseDeviceConnectionAndMarkDisconnectedAtomically` would return `DEVICE_REVOKED`/`DEVICE_NOT_FOUND` and leave an unused `'active'` connection doc if `revokeDeviceAtomically` ran without revoking `COL_CONNECTIONS`. *(Alternatively, if `connectUpdate.reason === 'REVOKED'`, invoke `releaseDeviceConnectionAtomically` to clean up only the orphaned active connection record matching `(instanceId, connectionId, fencingToken)` without touching `COL_DEVICES`.)* | Prevents `REVOKED` rollback from failing to clean up the connection record just registered at `L3134`, while never resurrecting or altering `revoked` `COL_DEVICES`. |
| `B3-E.1` direct test call (`distributedWebSocket.test.ts:1878`) | Calls `nodeA2.store.releaseDeviceConnectionAtomically(...)` asserting `false`. | **Retain** `releaseDeviceConnectionAtomically` on `CompanionStore` (or mark `@deprecated` in favor of `releaseDeviceConnectionAndMarkDisconnectedAtomically`) so `B3-E.1` remains backward-compatible and `handleDeviceHello:3219` works cleanly; add direct coverage for `releaseDeviceConnectionAndMarkDisconnectedAtomically` returning `CONNECTION_SUPERSEDED`. | Zero regression to existing `B3-E.1` test semantics. |

#### 5.3.4 Fate of Standalone `markDeviceDisconnectedAtomically` (`VERIFIED` -> `PROPOSED`)
- **Decision:** **Deprecate (`@deprecated`) AND harden** standalone `markDeviceDisconnectedAtomically` on `CompanionStore` (and migrate its only 2 callers, `handleClose` and `shutdown`, to `releaseDeviceConnectionAndMarkDisconnectedAtomically`).
- **Why Harden If Retained:** Zero tests or routes call `markDeviceDisconnectedAtomically`. Leaving an unprotected `(deviceId, ownerId, disconnectedAt) => Promise<boolean>` method on `CompanionStore` invites future accidental reintroduction of stale `'disconnected'` overwrites.
- **Hardening Specification (`PROPOSED`):** Update `markDeviceDisconnectedAtomically` in both `FirestoreCompanionStore` and `FileBackedDevCompanionStore` to accept optional `fencing?: { instanceId: string; connectionId: string; fencingToken: number }` and **refuse to mark disconnected (`return false`) if `COL_CONNECTIONS/{deviceId}` currently has `status === 'active'` unless `fencing` matches `(instanceId, connectionId, fencingToken)`** — or better, fail closed (`return false`) whenever an active connection exists and `fencing` does not match, AND recommend removing `markDeviceDisconnectedAtomically` completely once callers migrate unless backward interface stability is explicitly desired. Given zero external callers exist (`Section 3.2`), **deprecating with `@deprecated` + active-connection fencing guard (with optional removal in a cleanup pass)** gives both interface compatibility and structural safety.

---

## 6. Store Contracts and Type Changes

All new and updated contracts in `server/companion/types.ts` (implemented identically by `FirestoreCompanionStore`, `FileBackedDevCompanionStore`, and `UnconfiguredCompanionStore`, with zero new store classes or duplicated types):

```ts
// ============================================================================
// 1. Investigation A — Registration Precondition & Result
// ============================================================================

export type DeviceConnectionRegistrationPrecondition =
  | { mode: 'create' }
  | {
      mode: 'takeover';
      expectedUpdateTime: string;
      expectedConnectionId: string;
      expectedFencingToken: number;
      expectedStatus: DistributedConnectionStatus;
    };

export interface RegisterDeviceConnectionRequest {
  deviceId: string;
  ownerId: string;
  instanceId: string;
  connectionId: string;
  nowMs: number;
  leaseTtlMs: number;
  /**
   * Captured when DEVICE_HELLO begins (after credential verification).
   * Prevents delayed older handshakes from silently overtaking newer ones.
   */
  precondition?: DeviceConnectionRegistrationPrecondition;
}

// RegisterDeviceConnectionResult remains compatible (no breaking shape changes):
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

// ============================================================================
// 2. Investigation B — Instance-Validated Device Connection Lease Renewal
// ============================================================================

export interface RenewDeviceConnectionLeaseRequest {
  deviceId: string;
  ownerId: string;
  instanceId: string;
  connectionId: string;
  fencingToken: number;
  nowMs: number;
  leaseTtlMs: number;
  /**
   * Optional monotonic floor on owning instance's leaseEpoch (captured by relay
   * from its active registration). Tolerates legitimate concurrent heartbeat
   * renewals (leaseEpoch + 1) while rejecting stale/invalid generations.
   */
  minInstanceEpoch?: number;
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

// ============================================================================
// 3. Investigation C — Atomic Disconnect + Device Status Update
// ============================================================================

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

// ============================================================================
// 4. CompanionStore Additions / Updates
// ============================================================================
export interface CompanionStore {
  // ... existing methods unchanged ...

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

  releaseDeviceConnectionAndMarkDisconnectedAtomically(
    request: ReleaseDeviceConnectionAndMarkDisconnectedRequest,
  ): Promise<AtomicDeviceDisconnectResult>;
}
```

### Compatibility Verification Across Store Implementations (`PROPOSED`)
- **`FirestoreCompanionStore`:** Uses `commitMultiWriteWithPreconditions` for Investigation B (2 writes: `COL_INSTANCES` version check + `COL_CONNECTIONS` update) and Investigation C (2 writes: `COL_CONNECTIONS` release + `COL_DEVICES` disconnected update). `SharedMockFirestoreV1Backend` (`distributedWebSocket.test.ts:448–579`) already supports multi-write `:commit` with per-write `currentDocument.updateTime` preconditions in Phase 1 and full-document `fields` updates in Phase 2.
- **`FileBackedDevCompanionStore`:** Implements identical Phase-1 checks + Phase-2 synchronous updates + `catch` rollback on `await this.persist()` failure for all three operations.
- **`UnconfiguredCompanionStore`:** Implements `releaseDeviceConnectionAndMarkDisconnectedAtomically` delegating to `this.fail()` (throwing `CompanionStorageUnavailableError`), matching all other methods (`store.ts:3452–3642`).
- **`routes.ts` / Other Files:** Zero changes required in `server/companion/routes.ts` or frontend files (`CompanionDeviceRecord`, `PublicCompanionDevice`, and WebSocket payloads remain unchanged).

---

## 7. Regression Test Matrix

All new tests MUST use deterministic barriers (`SharedMockFirestoreV1Backend.onBeforeCommit` / `onBeforeGet`, `TestWsClient` promises, virtual `nowFn` clocks) and zero `setTimeout`-based timing races.

### Group A — Cross-Instance Clock Skew & Handshake Ordering (`PROPOSED`)

| Test ID | Stores Covered | Deterministic Barrier / Clock Setup | Expected Assertions |
|---|---|---|---|
| **F-AUD-08 A.1** | Mock Firestore + Dev Store | Instance A `nowFn = () => base + 500`, Instance B `nowFn = () => base`. Connect on A (`fencingToken = 1`). Sequential disconnect (or active takeover) & `DEVICE_HELLO` on B at `base + 100` (`400ms` behind A's `connectedAtMs`). | B returns `DEVICE_AUTHENTICATED` (never `STALE_CONNECTION` / `4000`), claims ownership, increments `fencingToken = 2`. |
| **F-AUD-08 A.2** | Mock Firestore + Dev Store | Same instance (or cross-instance) experiences NTP backward jump (`clock` steps `-5_000ms` between `T0` connect and `T1` reconnect). | Reconnect succeeds (`fencingToken = 2`) with zero false `STALE_CONNECTION`. |
| **F-AUD-08 A.3** | Mock Firestore | Delayed older `DEVICE_HELLO` `H1` pauses via `onBeforeCommit` right after capturing precondition `mode: 'create'` (and second subcase `mode: 'takeover'`, `fencingToken = 1`). Meanwhile newer `H2` on Instance B completes registration (`fencingToken = 2`, or `1` under `create`). Resume `H1`. | `H1` hits CAS conflict, re-reads new `fencingToken`/`connectionId` (or existing doc under `create`), fails closed with `STALE_CONNECTION` (WS `4000`). `H2` remains active owner without supersession. |
| **F-AUD-08 A.4** | Mock Firestore | Delayed `H1` captures `mode: 'takeover'` (`fencingToken = 1`) while active connection `conn1` receives a concurrent benign `renewDeviceConnectionLeaseAtomically` (and second subcase: clean disconnect `releaseDeviceConnectionAndMarkDisconnectedAtomically`) updating `updateTime` while keeping `(conn1.connectionId, fencingToken = 1)`. Resume `H1`. | `H1` succeeds causally (`fencingToken = 2`) because same causal generation owned the slot. |
| **F-AUD-08 A.5** | Mock Firestore + Dev Store | Concurrent `registerDeviceConnectionAtomically` calls without older supersession (or sequential races). | Monotonic `fencingToken` strictly increases (`1 -> 2 -> 3`); never regresses or duplicates. |
| **B3-E.1 Reconciled** | Mock Firestore | `distributedWebSocket.test.ts:1888–1900`: supply causal precondition captured from `conn1` (`fencingToken = 1`) after `conn2` (`fencingToken = 2`) is active. | Returns `STALE_CONNECTION`; `conn2` stays intact (`fencingToken = 2`); fresh `sockA2` handshake still succeeds (`fencingToken = 3`). |

### Group B — Instance Lease Validation During Device Renewal (`PROPOSED`)

| Test ID | Stores Covered | Deterministic Barrier / Fault Injection | Expected Assertions |
|---|---|---|---|
| **F-AUD-08 B.1** | Mock Firestore + Dev Store | Delete `evo_companion_instances/{instId}` (`backend.docs.delete(...)` / state delete), then send WS `HEARTBEAT` (and direct store call) while device connection lease still un-expired. | Store returns `INSTANCE_NOT_FOUND`; connection doc unchanged (`commitCalls` does not extend lease); relay fences local instance (`4008`, disconnects all local sockets/pending pairs). |
| **F-AUD-08 B.2** | Mock Firestore + Dev Store | Transition owning instance to `status: 'stopped'` via `markInstanceStopped` / `markInstanceStoppedAtomically`, then attempt `renewDeviceConnectionLeaseAtomically` + WS `HEARTBEAT`. | Store returns `INSTANCE_NOT_ACTIVE`; connection doc unchanged; relay calls `fenceLocalInstance` (`INSTANCE_LEASE_LOST`, `4008`). |
| **F-AUD-08 B.3** | Mock Firestore + Dev Store | Set `instanceLeaseTtlMs = 20_000`, `connectionLeaseTtlMs = 60_000`. Advance `clock += 25_000` (instance expired, device connection still within `60s`), invoke `renewDeviceConnectionLeaseAtomically` and WS `HEARTBEAT` before `renewInstanceHeartbeatOnce` runs. | Store returns `INSTANCE_LEASE_EXPIRED`; zero device lease extension; relay fences local instance (`INSTANCE_LEASE_EXPIRED`, `4008`). Also assert `isDeviceConnectedDistributed` returns `false` on outage past confirmed expiry. |
| **F-AUD-08 B.4** | Mock Firestore + Dev Store | Pass `minInstanceEpoch: 3` while instance doc has `leaseEpoch: 1` (or corrupted `0`). | Store fails closed with `INSTANCE_NOT_ACTIVE`; device connection lease unchanged. |
| **F-AUD-08 B.5** | Mock Firestore | Deterministic race via `onBeforeCommit`: `renewDeviceConnectionLeaseAtomically` reads `instDoc` (`leaseEpoch = 1`, `t1`), pauses before `:commit`; `node.relay.renewInstanceHeartbeatOnce()` commits `leaseEpoch = 2` (`t2`); resume device renewal. Run reverse ordering too (device commits first, then `renewInstanceHeartbeatOnce()`). | **Zero spurious rejections:** whichever commits second retries CAS cleanly (`maxRateLimitRetries`), validates active instance + `leaseEpoch = 2 >= minInstanceEpoch = 1`, and **both** succeed! |
| **F-AUD-08 B.6** | Mock Firestore | `onBeforeCommit` barrier: device renewal reads active `instDoc` (`t1`), pauses before `:commit`; cleanup/admin commits `markInstanceStopped` (`status: 'stopped'`, `t2`); resume device renewal. | `:commit` returns `FAILED_PRECONDITION`; re-read sees `status === 'stopped'`; device renewal fails closed (`INSTANCE_NOT_ACTIVE`) without extending `COL_CONNECTIONS`. |
| **F-AUD-08 B.7** | Mock Firestore | Inject `backend.unavailableCollections.add('evo_companion_instances')` (and `504 DEADLINE_EXCEEDED`) before vs. after `confirmedLeaseExpiresAtMs`. | Throws `CompanionStorageUnavailableError` (never misclassified as `INSTANCE_LEASE_EXPIRED` / `INSTANCE_NOT_FOUND`); WS sends `ERROR(STORAGE_UNAVAILABLE)` while within confirmed lease, and fences (`4008`) once `nowFn() >= confirmedLeaseExpiresAtMs`. |

### Group C — Atomic Disconnect & Device Status Integrity (`PROPOSED`)

| Test ID | Stores Covered | Deterministic Barrier / Fault Injection | Expected Assertions |
|---|---|---|---|
| **F-AUD-08 C.1** | Mock Firestore + Dev Store | Normal WS close (`sockA.close()` / `handleClose`) when Instance A owns `(connA, fencingToken = 1)`. | Single 2-doc `:commit` sets `COL_CONNECTIONS.status = 'disconnected'` AND `COL_DEVICES.connectionStatus = 'disconnected'` + `lastDisconnectedAt`. |
| **F-AUD-08 C.2** | Mock Firestore | **Primary Race Test:** Instance A enters `handleClose` (and subcase B: `shutdown()`), reads `connDoc` (`fencingToken = 1`) + `devDoc`, pauses in `onBeforeCommit` on the atomic disconnect `:commit`. Instance B receives `DEVICE_HELLO`, commits `registerDeviceConnectionAtomically` (`fencingToken = 2`) and `markDeviceConnectedAtomically` (`connectionStatus = 'connected'`, `lastConnectedAt = T_B`). Resume A's delayed disconnect commit. | A's `:commit` rejects with `FAILED_PRECONDITION`; re-read returns `CONNECTION_SUPERSEDED`; **Instance B remains owner (`fencingToken = 2`, `status = 'active'`), `COL_DEVICES.connectionStatus === 'connected'`, `lastConnectedAt === T_B`, and `lastDisconnectedAt` is NEVER overwritten by A**. |
| **F-AUD-08 C.3** | Mock Firestore + Dev Store | Direct call to `releaseDeviceConnectionAndMarkDisconnectedAtomically` with stale `fencingToken` (`1` when active is `2`) or stale `connectionId`. | Fails closed (`CONNECTION_SUPERSEDED`); `COL_CONNECTIONS` and `COL_DEVICES` untouched. |
| **F-AUD-08 C.4** | Mock Firestore | Concurrent `revokeDeviceAtomicallyWithEvent` commits between A's disconnect read and `:commit`. | A hits `FAILED_PRECONDITION`, re-reads `DEVICE_REVOKED`/`CONNECTION_REVOKED`, exits cleanly without restoring or overwriting `revokedAt`/`pairingStatus`. |
| **F-AUD-08 C.5** | Mock Firestore + Dev Store | `nodeA.relay.shutdown()` while devices connected cleanly, and racing against reconnect on B via `onBeforeCommit`. | Clean shutdown atomically marks both connection & device disconnected; if reconnect beat shutdown, B's `connected` state + `fencingToken = 2` survive untouched. |
| **F-AUD-08 C.6** | Mock Firestore + Dev Store | Advance `clock += heartbeatTimeoutMs` so `startHeartbeatMonitor` triggers timeout close (`4008`). | Both `COL_CONNECTIONS.status === 'disconnected'` AND `COL_DEVICES.connectionStatus === 'disconnected'` + `lastDisconnectedAt` are updated atomically (fixing the pre-existing `startHeartbeatMonitor` omission). |
| **F-AUD-08 C.7** | Mock Firestore + Dev Store | Call deprecated `markDeviceDisconnectedAtomically` while an active connection exists (`status === 'active'`), with no fencing or mismatched fencing. | Rejected (`false`); active device stays `'connected'`. |

---

## 8. Security, Performance and Compatibility Assessment

### 8.1 Security Invariants (`VERIFIED` / `PROPOSED`)
- **Authorization & Fail-Closed Boundaries Preserved:** Device credential verification (`scrypt`), `pairingStatus === 'authorized'` checks, owner isolation (`ownerId`), monotonic `fencingToken`, single-use replay rejection, and revocation permanence (`HIGH-3`, `F-AUD-04`) remain strictly enforced.
- **Orphaned Instance Neutralization:** Compromised/hung instances cannot renew device connection leases past `MarkInstanceStopped` or `leaseExpiresAtMs`, closing the split-view inconsistency between `evo_companion_instances` and `evo_companion_connections`.
- **Metadata Integrity:** `evo_companion_devices` persisted `connectionStatus`, `lastConnectedAt`, and `lastDisconnectedAt` are now causally fenced with `COL_CONNECTIONS`, eliminating stale status corruption.

### 8.2 Performance, Firestore Cost & Contention Analysis (`INFERENCE` / `VERIFIED`)
- **Investigation A (`handleDeviceHello`):**
  - Adds **+1 `GET`** (`getDeviceConnectionWithVersion`) per valid `DEVICE_HELLO` *only after* rate limit, replay check, and `verifyCredential` pass. Zero impact on invalid/unauthenticated/rate-limited traffic (`F-AUD-07` cost bounds preserved).
- **Investigation B (`renewDeviceConnectionLeaseAtomically`):**
  - Adds **+1 `GET`** (`COL_INSTANCES/{instanceId}`) and **+1 `Write`** (`COL_INSTANCES/{instanceId}` with `currentDocument.updateTime` inside the existing `:commit` batch) per authenticated device heartbeat (every `30s` per connected device).
  - **Contention Trade-off (`INFERENCE`):** Including a Write on `COL_INSTANCES/{instanceId}` bumps `COL_INSTANCES.updateTime` on each device lease renewal, which can cause bounded `FAILED_PRECONDITION` retries on concurrent `renewInstanceLease` (15s) or other concurrent device renewals on the same instance under high per-instance fanout (capped at `256` max WS clients per node, typically far lower per instance).
  - **Alternative Evaluated & Rejected for Current Scope (`PROPOSED`):** Using Firestore REST `beginTransaction` (read-write transaction with `COL_INSTANCES` inside `reads` rather than `writes`) avoids bumping `COL_INSTANCES.updateTime`, but `FirestoreCompanionStore` has no transaction-session client yet and `SharedMockFirestoreV1Backend` does not mock `:beginTransaction`. The 2-write `:commit` using `commitMultiWriteWithPreconditions` satisfies the exact design requirement with bounded retries (`12`) and works cleanly against both real Firestore REST v1 and the test mock. (We note `:beginTransaction` as a clean future optimization if per-instance device density scales significantly.)
- **Investigation C (`releaseDeviceConnectionAndMarkDisconnectedAtomically`):**
  - **Reduces** round-trips on `handleClose` and `shutdown` from `2 GETs + 2 :commit RPCs` down to **`2 GETs + 1 :commit RPC`** (net latency & RPC reduction). Adds 1 `GET` + 1 write inside existing `:commit` on heartbeat timeout to fix the missing `COL_DEVICES` update.

### 8.3 Cloud Run & Environment Honesty (`VERIFIED` / `UNVERIFIED ASSUMPTION`)
- **Non-Live Environment Disclaimer (`VERIFIED`):** All existing tests (`116/116` baseline reported in `reports/F-AUD-08-Initial-Inspection-Report.md`; **no tests were executed during this design-only turn**) run against `SharedMockFirestoreV1Backend`, `MockFirestoreRestBackend`, and `FileBackedDevCompanionStore`. Live Cloud Firestore contention, multi-region replication latency, and real Cloud Run NTP skew/container `SIGTERM` drain timing remain **unverified against live GCP** (`UNVERIFIED ASSUMPTION`). Passing mock unit/integration tests alone does **not** authorize multi-instance Cloud Run rollout without live staging validation under real Firestore.

### 8.4 Existing Suite Compatibility Matrix (`VERIFIED` / `INFERENCE`)

| Existing Test Suite | Impact Analysis | Compatibility Verdict |
|---|---|---|
| `companion.test.ts` (`Tests 1–15`) | Uses `FileBackedDevCompanionStore` & `CompanionRelayService` on single-instance clock; Test 9 tests heartbeat + timeout disconnect (`COL_DEVICES` now updated atomically on timeout too — check Test 9 expectations: disconnect/timeout state matches or improves!). | **Compatible (`INFERENCE`)** *(verify Test 9 assertions on `lastDisconnectedAt` / `connectionStatus` during implementation)*. |
| `securityHardening.test.ts` (`HIGH-1`, `HIGH-3`, `HIGH-6`) | `HIGH-3.1..3.4` use `MockFirestoreRestBackend` only for `updateDeviceHeartbeat` (`PATCH updateMask`), completely untouched by F-AUD-08. | **100% Compatible (`VERIFIED`)**. |
| `distributedSecurity.test.ts` (`B2.1–B2.13`) | Session revocation & rate limit buckets; untouched. | **100% Compatible (`VERIFIED`)**. |
| `distributedWebSocket.test.ts` (`B3-A..G`, `F-AUD-01..07`) | `B3-E.1` (`L1889–1900`) explicitly calls `registerDeviceConnectionAtomically({ nowMs: clock - 1_000 })` expecting `STALE_CONNECTION` — **must be reconciled** to pass a causal stale precondition (`Section 5.1.5`). All `F-AUD-01..07` suites remain compatible (`F-AUD-05 TEST E` outage lease expiry behavior & `F-AUD-06` cleanup `updateTime` protection remain intact). | **Compatible after `B3-E.1` reconciliation (`VERIFIED`)**. |

---

## 9. Implementation File Impact Map

| File | Exact Scope of Planned Changes (`PROPOSED`) |
|---|---|
| `server/companion/types.ts` | Add `DeviceConnectionRegistrationPrecondition`, `ReleaseDeviceConnectionAndMarkDisconnectedRequest`, `AtomicDeviceDisconnectFailureReason`, `AtomicDeviceDisconnectResult`. Extend `RegisterDeviceConnectionRequest` (`precondition?`), `RenewDeviceConnectionLeaseRequest` (`minInstanceEpoch?`), `RenewDeviceConnectionLeaseResult` (`INSTANCE_NOT_FOUND \| INSTANCE_NOT_ACTIVE \| INSTANCE_LEASE_EXPIRED`), and `CompanionStore` (`releaseDeviceConnectionAndMarkDisconnectedAtomically`, `@deprecated` + optional `fencing` on `markDeviceDisconnectedAtomically`). |
| `server/companion/store.ts` | 1. **`FirestoreCompanionStore`:** Remove `connectedAtMs > request.nowMs` (`L2706–2712`), implement `precondition` handling in `registerDeviceConnectionAtomically` (`L2668–2797`); upgrade `renewDeviceConnectionLeaseAtomically` (`L2856–2941`) to validate `COL_INSTANCES` + 2-doc `:commit` with `currentDocument.updateTime` and bounded conflict retry; implement `releaseDeviceConnectionAndMarkDisconnectedAtomically` with 2-doc `:commit`; harden `markDeviceDisconnectedAtomically` (`L1578–1623`).<br>2. **`UnconfiguredCompanionStore`:** Add `releaseDeviceConnectionAndMarkDisconnectedAtomically` delegating to `this.fail()`.<br>3. **`FileBackedDevCompanionStore`:** Mirror precondition handling + rollback in `registerDeviceConnectionAtomically` (`L4674–4720`); add atomic instance validation + rollback in `renewDeviceConnectionLeaseAtomically` (`L4722–4757`); implement Phase-1/Phase-2 + rollback `releaseDeviceConnectionAndMarkDisconnectedAtomically`; harden `markDeviceDisconnectedAtomically` (`L4108–4122`). |
| `server/companion/relay.ts` | 1. Capture `getDeviceConnectionWithVersion(deviceId)` precondition in `handleDeviceHello` (`L3125`) before `ensureInstanceRegistered()`.<br>2. Update `assertActiveInstanceForAuthenticatedSocket` (`L3495`), `renewAndValidateLocalLease` (`L3674` passing `minInstanceEpoch` + handling `INSTANCE_*` fencing + outage distinction), `isConnectionRecordLive` (`L4257`), and `evaluateConnectionLivenessSync` (`L4292`).<br>3. Migrate `shutdown` (`L2342–2354`), `handleClose` (`L2618–2632`), `startHeartbeatMonitor` timeout (`L4394–4403`), and `handleDeviceHello` aborts (`L3174`, `3250`) to `releaseDeviceConnectionAndMarkDisconnectedAtomically` (keeping `L3219` `REVOKED` connection rollback). |
| `server/companion/__tests__/distributedWebSocket.test.ts` | Reconcile `B3-E.1` (`L1889–1900`) to test causal precondition `STALE_CONNECTION` instead of wall-clock offset, and add deterministic regression suite `F-AUD-08` covering Groups A, B, and C across both `SharedMockFirestoreV1Backend` and `FileBackedDevCompanionStore`. |
| `server/companion/routes.ts` | **No changes required (`VERIFIED`).** |

---

## 10. Acceptance Criteria and Final Verdict

### Acceptance Criteria Checklist (`PROPOSED`)
1. `registerDeviceConnectionAtomically` in both `FirestoreCompanionStore` and `FileBackedDevCompanionStore` performs zero cross-instance wall-clock ordering comparisons; 500ms skew and backward clock steps do not falsely reject legitimate reconnects, delayed older `DEVICE_HELLO` handshakes fail closed (`STALE_CONNECTION`) via captured preconditions without silent overwrite, monotonic `fencingToken` is preserved, and `B3-E.1` is reconciled cleanly.
2. `renewDeviceConnectionLeaseAtomically` in both stores atomically validates owning instance existence, `status === 'active'`, `nowMs < leaseExpiresAtMs`, and valid/monotonic `leaseEpoch` (`minInstanceEpoch`) using dual-document `currentDocument.updateTime` preconditions in one Firestore `:commit` (and synchronous single critical section + persist rollback in `FileBackedDevCompanionStore`), tolerates concurrent legitimate `renewInstanceLease` bumps without spurious rejection, fails closed immediately on missing/stopped/expired instances, and triggers `fenceLocalInstance` in the relay without misclassifying temporary `CompanionStorageUnavailableError` outages.
3. `releaseDeviceConnectionAndMarkDisconnectedAtomically` atomically releases `evo_companion_connections` and marks `evo_companion_devices` `'disconnected'` in one two-doc `:commit` guarded by both `updateTime`s, `ownerId`, `instanceId`, `connectionId`, `fencingToken`, active status, and device authorization; `handleClose`, `shutdown`, and `startHeartbeatMonitor` timeout use it consistently; standalone `markDeviceDisconnectedAtomically` is deprecated/fenced; and a delayed disconnect from Instance A cannot overwrite a newer active connection established on Instance B.
4. All existing tests (`companion.test.ts`, `distributedSecurity.test.ts`, `securityHardening.test.ts`, `distributedWebSocket.test.ts`), new deterministic `F-AUD-08` Group A/B/C tests across both stores, `npm run lint` (`tsc --noEmit`), and `npm run build` pass after implementation.

### Final Verdict

**`READY FOR IMPLEMENTATION APPROVAL`**

---

## 11. Next Step

Stop here and await explicit user approval of this F-AUD-08 implementation design before making any source, test, or configuration changes.
