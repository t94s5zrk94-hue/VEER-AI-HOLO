# F-AUD-08 — Initial Inspection & Security Audit Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | F-AUD-08 (Initial Inspection & Security Audit) |
| **Finding Title** | **F-AUD-08: Cross-Instance Wall-Clock Skew Causes False `STALE_CONNECTION` Rejections & Unchecked Instance Lease on Renewal** (including **Disconnect Race** between connection release and device status commit) |
| **Preceding Task** | F-AUD-07 — Replay Abuse Prevention (`reports/F-AUD-07-Completion-Report.md`) |
| **Task Mode** | Strictly Inspection-Only (zero source, test, config, dependency, schema, Git, or infrastructure modifications) |
| **Target Files** | `server/companion/store.ts`, `server/companion/relay.ts`, `server/companion/types.ts`, `server/companion/__tests__/distributedWebSocket.test.ts`, `server/companion/__tests__/distributedSecurity.test.ts`, `server/companion/__tests__/companion.test.ts`, `server/companion/__tests__/securityHardening.test.ts` |
| **Report Artifact** | `reports/F-AUD-08-Initial-Inspection-Report.md` |

---

## 2. Executive Summary

- **Overall Determination (`VERIFIED`):** All three sub-investigations for **F-AUD-08** are **CONFIRMED / REPRODUCIBLE BY CODE INSPECTION (`VERIFIED`)** in both `FirestoreCompanionStore` and `FileBackedDevCompanionStore` as well as `CompanionRelayService`:
  1. **Investigation A — Wall-Clock Skew Causes False `STALE_CONNECTION` Rejections (`VERIFIED`):** Both `FirestoreCompanionStore.registerDeviceConnectionAtomically` (`server/companion/store.ts:2706–2712`) and `FileBackedDevCompanionStore.registerDeviceConnectionAtomically` (`server/companion/store.ts:4683–4690`) reject connection registration with `STALE_CONNECTION` whenever `existing.status === 'active' && existing.leaseExpiresAtMs > request.nowMs && existing.connectedAtMs > request.nowMs`. Because `request.nowMs` originates from each relay instance's independent local wall clock (`this.nowFn()`), a 500ms NTP skew between Instance A (`T + 500ms`) and Instance B (`T`) falsely rejects a legitimate sequential reconnect on Instance B with `STALE_CONNECTION` (WS close `4000`). **Regression dependency (`VERIFIED`):** `B3-E.1` (`server/companion/__tests__/distributedWebSocket.test.ts:1889–1900`) explicitly calls `registerDeviceConnectionAtomically({ nowMs: clock - 1_000 })` and asserts `staleRegister.reason === 'STALE_CONNECTION'`.
  2. **Investigation B — Unchecked Owning Instance Lease & Epoch on Device Connection Renewal (`VERIFIED`):** Both `FirestoreCompanionStore.renewDeviceConnectionLeaseAtomically` (`server/companion/store.ts:2856–2941`) and `FileBackedDevCompanionStore.renewDeviceConnectionLeaseAtomically` (`server/companion/store.ts:4722–4757`) validate the device record and connection `(ownerId, instanceId, connectionId, fencingToken, leaseExpiresAtMs)`, but **never check** `evo_companion_instances` (`COL_INSTANCES` / `this.state.instances`). A missing, `'stopped'`, or lease-expired owning instance can still renew `evo_companion_connections` at the store layer—and even via `CompanionRelayService.renewAndValidateLocalLease` (`server/companion/relay.ts:3674–3717`) during the window before its next local instance heartbeat fails or fences.
  3. **Investigation C — Two-Commit Disconnect Race Overwrites Newer Cross-Instance Connection Status (`VERIFIED`):** Both `CompanionRelayService.handleClose` (`server/companion/relay.ts:2618–2632`) and `CompanionRelayService.shutdown` (`server/companion/relay.ts:2342–2354`) execute connection release (`releaseDeviceConnectionAtomically` on `evo_companion_connections`) and device metadata update (`markDeviceDisconnectedAtomically` on `evo_companion_devices`) as **two separate Firestore commits**. `markDeviceDisconnectedAtomically` (`server/companion/store.ts:1578–1623`, `4108–4122`) performs zero `fencingToken`, `connectionId`, or `evo_companion_connections` validation, allowing a delayed disconnect from Instance A to overwrite Instance B's freshly connected `connectionStatus: 'connected'` and `lastDisconnectedAt` on `evo_companion_devices`.
- **Verification Baseline (`VERIFIED`):** All existing tests pass (`npm test`: `116 / 116` passing; `npm run lint`: `tsc --noEmit` exit `0`), while existing regression tests do **not** yet cover skewed sequential cross-instance reconnects, device lease renewal against stopped/expired instances, or the interleaved disconnect-vs-reconnect commit race.

---

## 3. Initial Project State

- **Workspace & Repository State (`VERIFIED`):**
  - Strictly clean post-F-AUD-07 baseline; zero files were modified during this inspection.
  - Non-Git workspace (`UNVERIFIED ASSUMPTION` if any VCS history were assumed; no `.git` directory exists on disk, `VERIFIED` during prior session and untouched).
  - Pre-existing report artifacts in `reports/`:
    - `reports/F-AUD-07-Initial-Inspection-Report.md`
    - `reports/F-AUD-07-Completion-Report.md`
- **Current Companion Verification Baseline (`VERIFIED`):**
  - `npm test` (`tsx --test server/companion/__tests__/*.test.ts`): **116 / 116 passed** (`0` failed, `0` skipped, `32925.67ms`).
  - `npm run lint` (`tsc --noEmit`): **exit code `0`**.
  - Cloud Run / Live Cloud Firestore: **NOT exercised** (`UNVERIFIED ASSUMPTION` if extrapolated beyond mock/dev-store backends).

---

## 4. Implementation Details / Inspection Findings

### 4.1 Investigation A — Cross-Instance Wall-Clock Skew Causes False `STALE_CONNECTION` Rejections

- **Locations (`VERIFIED`):**
  - `server/companion/store.ts` — `FirestoreCompanionStore.registerDeviceConnectionAtomically` (`L2668–2797`, guard at `L2705–2712`, `nextFencingToken` + CAS at `L2715–2751`).
  - `server/companion/store.ts` — `FileBackedDevCompanionStore.registerDeviceConnectionAtomically` (`L4674–4720`, guard at `L4683–4690`).
  - `server/companion/relay.ts` — `CompanionRelayService.handleDeviceHello` (`L3133–3165`, calls `registerDeviceConnectionAtomically` using `nowMs` from `handleMessage` `L2672` and rejects `STALE_CONNECTION` with WS error `STALE_CONNECTION` + close `4000`).
  - `server/companion/types.ts` — `RegisterDeviceConnectionRequest` (`L271–278`), `RegisterDeviceConnectionResult` (`L280–289`).

- **Code Evidence (`VERIFIED`):**
  ```ts
  // server/companion/store.ts:2704-2715 (FirestoreCompanionStore)
  existing = decodeFirestoreDoc<DeviceConnectionRecord>(existingDoc);
  // Prevent a stale/delayed older connection from replacing a newer active authorized connection
  if (
    existing.status === 'active' &&
    existing.leaseExpiresAtMs > request.nowMs &&
    existing.connectedAtMs > request.nowMs
  ) {
    return { ok: false, reason: 'STALE_CONNECTION' };
  }
  const nextFencingToken = existing ? Math.max(1, existing.fencingToken + 1) : 1;
  ```
  Exact duplicate logic appears in `FileBackedDevCompanionStore.registerDeviceConnectionAtomically` (`server/companion/store.ts:4682–4692`).

- **Audit Answers (`VERIFIED` / `INFERENCE`):**
  1. **Does `connectedAtMs > request.nowMs` still reject connections?** **YES (`VERIFIED`).** Both `FirestoreCompanionStore` (`L2709`) and `FileBackedDevCompanionStore` (`L4687`) actively enforce `existing.connectedAtMs > request.nowMs`.
  2. **Is this a valid ordering/fencing guarantee?** **NO (`VERIFIED`).** Wall clocks (`Date.now()` / `this.nowFn()`) are unsynchronized across independent Cloud Run containers/instances. `connectedAtMs` is written using Instance A's local clock, while `request.nowMs` comes from Instance B's local clock (`relay.ts:2672` -> `3090` -> `3139`). Comparing timestamps generated by two separate hosts provides no causal or linearizable ordering guarantee (`INFERENCE` backed by standard distributed systems behavior and `VERIFIED` code reading).
  3. **Can 500ms clock skew reject a legitimate reconnect?** **YES (`VERIFIED`).**
     - *Reproduction Scenario:* Instance A's wall clock is `T + 500ms` and Instance B's wall clock is `T`. Device connects cleanly to Instance A at real time `t0` (`connectedAtMs = T + 500`, `leaseExpiresAtMs = T + 500 + 90_000`, `status = 'active'`). At real time `t0 + 100ms`, device drops cleanly/ungracefully before Instance A releases (or while socket drops concurrently) and immediately sends `DEVICE_HELLO` to Instance B (`request.nowMs = T + 100`). Instance B reads `existing.status === 'active'`, `existing.leaseExpiresAtMs (T + 90_500) > T + 100`, and `existing.connectedAtMs (T + 500) > T + 100` -> **`STALE_CONNECTION`**, rejecting the legitimate reconnect with WS code `4000` for up to the entire skew delta (500ms or several seconds under real NTP drift). (Note: the same `connectedAtMs > request.nowMs` rejection even triggers on a **single** instance if host NTP steps backward!)
  4. **Can existing `fencingToken` and `updateTime` CAS safely replace wall-clock freshness comparison, and can delayed older handshakes overwrite newer connections if removed?**
     - **`VERIFIED`:** Firestore `currentDocument: { updateTime: existingDoc.updateTime }` (`L2746–2748`) combined with `nextFencingToken = existing ? Math.max(1, existing.fencingToken + 1) : 1` (`L2715`) provides strict linearizable CAS on the connection document and prevents split-brain ownership: any earlier connection holds a smaller `fencingToken` (`T_old < nextFencingToken`) and distinct `connectionId`, so `renewDeviceConnectionLeaseAtomically`, `releaseDeviceConnectionAtomically`, and `reconcileSingleDeviceConnection` immediately fence the old socket (`CONNECTION_SUPERSEDED` / `REPLACED_BY_NEW_CONNECTION`).
     - **`INFERENCE` (Delayed Older Handshake Behavior):** Simply deleting `existing.connectedAtMs > request.nowMs` without an expected precondition still enforces **last-commit-wins** (preventing split-brain via monotonic `fencingToken`), meaning **if** an older delayed `DEVICE_HELLO` #1 (`handleDeviceHello` stalled mid-flight before `registerDeviceConnectionAtomically`) commits *after* `DEVICE_HELLO` #2 already committed `fencingToken = 2`, handshake #1 would read `existingDoc` (`fencingToken = 2`), commit `fencingToken = 3`, and supersede #2 (`REPLACED_BY_NEW_CONNECTION`). Note: an attacker cannot replay an old `DEVICE_HELLO` frame across connections because single-use `registerDistributedReplayId` (`relay.ts:2770`) blocks duplicate `messageId`s, and `validateEnvelopeStructure` enforces `sentAt` skew bounds; the race only applies to two distinct `messageId` `DEVICE_HELLO` handshakes initiated nearly concurrently whose server-side pre-registration work reorders.
     - **Important Compatibility Check (`VERIFIED`):** `B3-E.1` (`distributedWebSocket.test.ts:1888–1900`) explicitly invokes `registerDeviceConnectionAtomically({ ..., nowMs: clock - 1_000 })` directly on `store` and asserts `staleRegister.reason === 'STALE_CONNECTION'`. Removing wall-clock comparison requires updating `B3-E.1` (or replacing that synthetic `clock - 1_000` test with an explicit causal/CAS precondition such as `expectedFencingToken` / `expectedConnectionId` conflict check if `STALE_CONNECTION` is retained for caller-supplied expectations).

- **Security / Reliability Impact (`VERIFIED`):**
  - Causes deterministic connection availability failures (`ERROR: STALE_CONNECTION`, WS `4000`) during normal cross-instance failover or rapid client reconnect across Cloud Run revisions/instances with benign sub-second NTP drift.

- **Recommended Remediation (`PROPOSED` / `INFERENCE`):**
  - Remove the cross-instance wall-clock comparison `existing.connectedAtMs > request.nowMs` from `registerDeviceConnectionAtomically` in both `FirestoreCompanionStore` (`store.ts:2706–2712`) and `FileBackedDevCompanionStore` (`store.ts:4683–4690`).
  - Rely on Firestore `currentDocument.updateTime` CAS + monotonic `fencingToken` (`existing.fencingToken + 1`) + single-use replay protection (`registerDistributedReplayId`) for total ordering; optionally support an explicit CAS expectation (`expectedUpdateTime` / `expectedFencingToken` / `ifUnmodifiedSince`) only when a caller intends non-overwriting takeover (`STALE_CONNECTION`), and update `B3-E.1` (`L1888–1900`) cleanly.
  - Guard `connectedAtMs` / `leaseExpiresAtMs` against backward skew relative to prior connection timestamps only if needed for non-decreasing TTL metadata (e.g. `Math.max(request.nowMs, ...)` or pure local TTL) without rejecting legitimate reconnects.

---

### 4.2 Investigation B — Unchecked Owning Instance Lease & Epoch on Device Connection Renewal

- **Locations (`VERIFIED`):**
  - `server/companion/store.ts` — `FirestoreCompanionStore.renewDeviceConnectionLeaseAtomically` (`L2856–2941`).
  - `server/companion/store.ts` — `FileBackedDevCompanionStore.renewDeviceConnectionLeaseAtomically` (`L4722–4757`).
  - `server/companion/relay.ts` — `CompanionRelayService.renewAndValidateLocalLease` (`L3674–3717`), `assertActiveInstanceForAuthenticatedSocket` (`L3495–3518`), `isConnectionRecordLive` (`L4257–4290`), `evaluateConnectionLivenessSync` (`L4292–4326`).
  - `server/companion/types.ts` — `RenewDeviceConnectionLeaseRequest` (`L291–299`), `RenewDeviceConnectionLeaseResult` (`L301–313`).

- **Code Evidence (`VERIFIED`):**
  ```ts
  // server/companion/store.ts:2871-2903 (FirestoreCompanionStore)
  const device = await this.getDevice(request.deviceId);
  if (!device) { return { ok: false, reason: 'DEVICE_NOT_FOUND' }; }
  if (device.ownerId !== request.ownerId) { return { ok: false, reason: 'OWNER_MISMATCH' }; }
  if (device.pairingStatus !== 'authorized') { return { ok: false, reason: 'DEVICE_REVOKED' }; }

  const existingDoc = await this.getDocRaw(COL_CONNECTIONS, request.deviceId);
  if (!existingDoc || !existingDoc.updateTime) { return { ok: false, reason: 'CONNECTION_NOT_FOUND' }; }
  const existing = decodeFirestoreDoc<DeviceConnectionRecord>(existingDoc);
  if (existing.status === 'revoked') { return { ok: false, reason: 'CONNECTION_REVOKED' }; }
  if (
    existing.status !== 'active' ||
    existing.ownerId !== request.ownerId ||
    existing.instanceId !== request.instanceId ||
    existing.connectionId !== request.connectionId ||
    existing.fencingToken !== request.fencingToken
  ) {
    return { ok: false, reason: 'CONNECTION_SUPERSEDED' };
  }
  if (request.nowMs >= existing.leaseExpiresAtMs) {
    return { ok: false, reason: 'LEASE_EXPIRED' };
  }
  // ZERO read or check against COL_INSTANCES/${request.instanceId}!
  ```
  `FileBackedDevCompanionStore.renewDeviceConnectionLeaseAtomically` (`store.ts:4722–4757`) mirrors this identically without consulting `this.state.instances[request.instanceId]`.

- **Audit Answers (`VERIFIED`):**
  1. **Is owning instance existence checked?** **NO (`VERIFIED`).** Neither `FirestoreCompanionStore` nor `FileBackedDevCompanionStore` reads `evo_companion_instances` / `this.state.instances` during `renewDeviceConnectionLeaseAtomically`.
  2. **Must instance `status` be `'active'`?** **NO (`VERIFIED`).** A record in `evo_companion_instances` with `status === 'stopped'` is never inspected.
  3. **Is instance `leaseExpiresAtMs` checked?** **NO (`VERIFIED`).** An expired instance lease (`inst.leaseExpiresAtMs <= request.nowMs`) does not block `renewDeviceConnectionLeaseAtomically`.
  4. **Is `leaseEpoch` / fencing generation validated?** **NO (`VERIFIED`).** `RenewDeviceConnectionLeaseRequest` (`types.ts:291–299`) contains no `instanceEpoch` / `leaseEpoch` or generation field, and `renewDeviceConnectionLeaseAtomically` performs zero epoch checks. (Meanwhile `CompanionRelayService` checks only local volatile `this.instanceRegistered` and `state.registrationGeneration === this.registrationGeneration` in `assertActiveInstanceForAuthenticatedSocket` at `relay.ts:3495–3500`, which does not observe external instance stopping/expiry until its next 15s `renewInstanceHeartbeatOnce` runs.)
  5. **Can a stopped or expired instance renew its device lease?** **YES (`VERIFIED`).**
     - *Reproduction Scenario 1 (Direct Store / Stale Worker):* Instance A registers (`status: 'active'`, `leaseExpiresAtMs = T + 45s`) and registers device `dev1` (`connectionLease = T + 90s`). Instance A stops gracefully (`status = 'stopped'`) or its instance lease expires (`clock = T + 50s`, cleaned up by Instance B to `status = 'stopped'`). Calling `renewDeviceConnectionLeaseAtomically` with `instanceId = instA`, matching `(connectionId, fencingToken)`, and `nowMs = T + 50s` (< device lease `T + 90s`) **returns `{ ok: true }`** and extends `evo_companion_connections/dev1` lease to `T + 140s`.
     - *Reproduction Scenario 2 (End-to-End Relay):* Device lease (`90s`) exceeds instance lease (`45s`). Instance B cleans up Instance A's stalled/expired instance doc (`status = 'stopped'`) or Instance A pauses across `leaseExpiresAtMs` before its next `renewInstanceHeartbeatOnce()` timer fires; Instance A still holds `this.instanceRegistered === true` in memory and handles an incoming `HEARTBEAT` by calling `renewAndValidateLocalLease()` -> `renewDeviceConnectionLeaseAtomically()`, silently extending the device lease in Firestore on behalf of a `'stopped'`/`expired` instance.
  6. **Do Firestore and `FileBackedDevCompanionStore` behave identically?** **YES (`VERIFIED`).** Both omit instance existence, `status === 'active'`, `leaseExpiresAtMs`, and `leaseEpoch` validation identically.

- **Security / Reliability Impact (`VERIFIED`):**
  - Breaks the fail-closed instance fencing contract (`B3` / `F-AUD-05`): an orphaned or stopped relay instance can keep renewing device connection leases in Firestore (`evo_companion_connections`), causing inconsistent state between `evo_companion_instances` (`stopped`/`expired`, viewed as disconnected by `isConnectionRecordLive` for remote readers at `relay.ts:4285–4288`) and `evo_companion_connections` (`active` with freshly extended lease, and misreported as connected by the local instance itself at `relay.ts:4272–4283`!).

- **Recommended Remediation (`PROPOSED` / `INFERENCE`):**
  - Extend `renewDeviceConnectionLeaseAtomically` in both `FirestoreCompanionStore` and `FileBackedDevCompanionStore` (and optionally pass `instanceEpoch` / `expectedInstanceEpoch` or verify `inst.leaseEpoch` bounds in `RenewDeviceConnectionLeaseRequest`) to:
    1. Authoritatively fetch `COL_INSTANCES/${request.instanceId}` (dev: `this.state.instances[request.instanceId]`).
    2. Fail closed (e.g., `INSTANCE_NOT_ACTIVE` / `INSTANCE_LEASE_EXPIRED` or mapped `LEASE_EXPIRED`) if the instance document is missing, `inst.status !== 'active'`, `!Number.isFinite(inst.leaseExpiresAtMs)`, `request.nowMs >= inst.leaseExpiresAtMs`, or an expected minimum/exact epoch mismatch is detected (noting carefully that `renewInstanceLease` increments `leaseEpoch` concurrently on heartbeats, so an `epoch >= 1` / non-stopped invariant or `expectedEpoch` tolerance must avoid spuriously racing legitimate heartbeat renewals).
    3. Update `RenewDeviceConnectionLeaseResult` (`types.ts:301–313`) and `CompanionRelayService.renewAndValidateLocalLease` (`relay.ts:3699–3713`) so if lease renewal is rejected due to `INSTANCE_NOT_ACTIVE` / `INSTANCE_LEASE_EXPIRED`, the relay fences the local instance (`fenceLocalInstance`) cleanly rather than leaving the orphaned instance pretending to be registered.
    4. Also evaluate `isConnectionRecordLive` / `evaluateConnectionLivenessSync` (`relay.ts:4272–4284`, `4308–4320`) so local instance checks also respect confirmed lease expiry (`confirmedLeaseExpiresAtMs`) rather than trusting local `this.instanceRegistered` blindly during outages.

---

### 4.3 Investigation C — Two-Commit Disconnect Race Overwrites Newer Cross-Instance Connection Status

- **Locations (`VERIFIED`):**
  - `server/companion/relay.ts` — `CompanionRelayService.handleClose` (`L2603–2638`, specifically `L2618–2632`).
  - `server/companion/relay.ts` — `CompanionRelayService.shutdown` (`L2339–2358`).
  - `server/companion/relay.ts` — `startHeartbeatMonitor` timeout path (`L4394–4403` calls `releaseDeviceConnectionAtomically` without updating `COL_DEVICES`).
  - `server/companion/store.ts` — `FirestoreCompanionStore.releaseDeviceConnectionAtomically` (`L2943–3011`) and `markDeviceDisconnectedAtomically` (`L1578–1623`).
  - `server/companion/store.ts` — `FileBackedDevCompanionStore.releaseDeviceConnectionAtomically` (`L4759–4788`) and `markDeviceDisconnectedAtomically` (`L4108–4122`).

- **Code Evidence (`VERIFIED`):**
  ```ts
  // server/companion/relay.ts:2617-2632 (handleClose)
  // Only release if THIS exact (instanceId, connectionId, fencingToken) still owns the slot
  const released = await this.store.releaseDeviceConnectionAtomically(
    state.deviceId,
    state.ownerId,
    holderInstanceId,
    state.connectionId,
    state.fencingToken,
    nowMs,
  );
  if (released) {
    await this.store.markDeviceDisconnectedAtomically(
      state.deviceId,
      state.ownerId,
      nowIso,
    );
  }
  ```
  ```ts
  // server/companion/store.ts:1587-1619 (markDeviceDisconnectedAtomically)
  for (let attempt = 0; attempt < this.maxRateLimitRetries; attempt++) {
    const existingDoc = await this.getDocRaw(COL_DEVICES, deviceId);
    if (!existingDoc || !existingDoc.updateTime) { return false; }
    const existing = decodeFirestoreDoc<CompanionDeviceRecord>(existingDoc);
    if (existing.ownerId !== ownerId || existing.pairingStatus !== 'authorized') {
      return false;
    }
    const nextDevice: CompanionDeviceRecord = {
      ...existing,
      connectionStatus: 'disconnected',
      lastDisconnectedAt: disconnectedAt,
    };
    const outcome = await this.commitWriteWithPrecondition(
      { update: { ... }, currentDocument: { updateTime: existingDoc.updateTime } },
      'device disconnect commit',
    );
    if (outcome === 'ok') return true;
    ...
  }
  ```

- **Audit Answers (`VERIFIED`):**
  1. **Are release and disconnected status separate commits?** **YES (`VERIFIED`).** `releaseDeviceConnectionAtomically` commits `evo_companion_connections/${deviceId}` (`store.ts:2988`), returns `true`, and `relay.ts:2627` (and `2352`) then starts an independent `markDeviceDisconnectedAtomically` read + commit on `evo_companion_devices/${deviceId}` (`store.ts:1588–1612`).
  2. **Can reconnect on another instance occur between them?** **YES (`VERIFIED`).** Once `releaseDeviceConnectionAtomically` commits `status: 'disconnected'` on `evo_companion_connections`, any subsequent `DEVICE_HELLO` on Instance B passes `registerDeviceConnectionAtomically` immediately (`existing.status !== 'active'`, `fencingToken` increments e.g. `1 -> 2`) and commits `markDeviceConnectedAtomically` (`connectionStatus: 'connected'` on `evo_companion_devices`).
  3. **Can delayed disconnect overwrite newer connection state?** **YES (`VERIFIED`).** When Instance A's delayed `markDeviceDisconnectedAtomically` runs afterward, it re-reads `evo_companion_devices/${deviceId}`, sees `ownerId` matches and `pairingStatus === 'authorized'` (the ONLY guards at `L1593` and `L4114`), grabs the latest `updateTime` (even if retried after a concurrent `updateTime` conflict!), and unconditionally overwrites `connectionStatus: 'disconnected'` and `lastDisconnectedAt: T_A` on top of Instance B's live connection!
  4. **Does conditional fencing-token validation protect device status?** **NO (`VERIFIED`).** `markDeviceDisconnectedAtomically` accepts only `(deviceId, ownerId, disconnectedAt)` (`types.ts:543–547`) and has zero connection `fencingToken`, `connectionId`, or `evo_companion_connections` `updateTime` precondition.
  5. **Is an atomic conditional operation required?** **YES (`VERIFIED`).** Because `markDeviceDisconnectedAtomically` runs in a separate transaction after `releaseDeviceConnectionAtomically`, checking `COL_CONNECTIONS` before reading `COL_DEVICES` in two calls would still leave a TOCTOU race unless both `evo_companion_connections` and `evo_companion_devices` are committed together in **one atomic multi-document Firestore `:commit`** (`commitMultiWriteWithPreconditions`, already supported in `FirestoreCompanionStore` at `store.ts:1082` and faithfully simulated in `SharedMockFirestoreV1Backend` `L481–565`) guarded by `currentDocument: { updateTime: connDoc.updateTime }` (with exact `fencingToken` / `connectionId` / `instanceId` / `status === 'active'`) AND `currentDocument: { updateTime: devDoc.updateTime }`!

- **Security / Reliability Impact (`VERIFIED`):**
  - Corrupts persistent `evo_companion_devices` metadata (`connectionStatus: 'disconnected'`, stale `lastDisconnectedAt`) for an actively connected device on Instance B whenever socket teardown on Instance A races with rapid reconnect on Instance B. While `getStatusView` (`relay.ts:2247–2256`) derives live dashboard status from `evo_companion_connections`, persisted `evo_companion_devices` state (`store.getDevice` / `store.listDevicesByOwner`) disagrees with reality and retains stale `disconnected` state. (Note a secondary two-commit asymmetry also exists on connect at `relay.ts:3134` -> `3208` if `markDeviceConnectedAtomically` races with disconnect/supersede; the immediate disconnect-overwrite race documented here is directly caused by the unprotected post-release `markDeviceDisconnectedAtomically` commit.)

- **Recommended Remediation (`PROPOSED` / `INFERENCE`):**
  - Combine connection release (`COL_CONNECTIONS`) and device disconnected metadata update (`COL_DEVICES`) into a **single atomic multi-document `:commit`** via `commitMultiWriteWithPreconditions` (e.g., an atomic `releaseDeviceConnectionAndMarkDisconnectedAtomically` or enhancing `releaseDeviceConnectionAtomically` + `FileBackedDevCompanionStore` with Phase-1 validation of both `connections[deviceId]` and `devices[deviceId]` before mutating either):
    - Read `COL_CONNECTIONS/${deviceId}` (verify `ownerId`, `instanceId`, `connectionId`, `fencingToken`, `status === 'active'`, `updateTime`) and `COL_DEVICES/${deviceId}` (verify `ownerId`, `pairingStatus === 'authorized'`, `updateTime`).
    - Issue a single 2-write `:commit` updating `COL_CONNECTIONS` (`status: 'disconnected'`) with `currentDocument: { updateTime: connUpdateTime }` and `COL_DEVICES` (`connectionStatus: 'disconnected'`, `lastDisconnectedAt`) with `currentDocument: { updateTime: devUpdateTime }`.
    - On `FAILED_PRECONDITION`, retry only if `COL_CONNECTIONS` still belongs to `(instanceId, connectionId, fencingToken, 'active')`; if superseded (`fencingToken` changed or `status !== 'active'`), return `false` immediately without modifying `COL_DEVICES`.
  - Also harden or deprecate standalone `markDeviceDisconnectedAtomically` (e.g., require/support expected connection `fencingToken`/`connectionId` precondition against `COL_CONNECTIONS` or route all relay disconnects through the combined atomic multi-write commit).

---

### 4.4 Investigation D — Existing Regression Tests Audit

Inspecting all files under `server/companion/__tests__/` (`companion.test.ts`, `distributedSecurity.test.ts`, `securityHardening.test.ts`, `distributedWebSocket.test.ts`):

| Investigation Area | Covered in Existing Tests? | Exact Existing Coverage (`VERIFIED`) | Verified Gaps |
|---|---|---|---|
| **Cross-instance reconnect** | **Partial (`VERIFIED`)** | `B3-E.1` (`distributedWebSocket.test.ts:1839–1853`, `1908–1936`): reconnects on B after A crashes, then reconnects on A2 while B is live (`fencingToken` 1 -> 2 -> 3). | Always uses a **single shared `clock`** (`nowFn = () => clock`) across all nodes (`L1772`, `L1777`, `L1784`). Never tests independent skewed node clocks! |
| **Wall-clock skew on registration** | **No — Inverse Assertion (`VERIFIED`)** | `B3-E.1` (`distributedWebSocket.test.ts:1888–1900`) passes `nowMs: clock - 1_000` and asserts `staleRegister.reason === 'STALE_CONNECTION'`. `F-AUD-01 Test G` (`L2840`) tests `revocationWatermarkMs` 5s overlap window only. | Zero tests verify that cross-instance 500ms clock skew between Instance A and Instance B does **not** trigger false `STALE_CONNECTION` rejections. |
| **Fencing token supersession** | **Yes (`VERIFIED`)** | `B3-E.1` (`distributedWebSocket.test.ts:1864–1936`): stale `(inst_crash_a1, conn1, fencingToken=1)` rejected by `renewDeviceConnectionLeaseAtomically` (`CONNECTION_SUPERSEDED`) and `releaseDeviceConnectionAtomically` (`false`); old `sockB` disconnected (`REPLACED_BY_NEW_CONNECTION`) on next `HEARTBEAT` without clobbering `conn3`. | Covers stale `fencingToken`, not stale/stopped/expired `instanceId` holding matching `(connectionId, fencingToken)`. |
| **Lease renewal after instance expiry** | **No (`VERIFIED`)** | `B3-E.1` (`L1819–1823`, `1864–1876`) advances `clock += 35_000` past BOTH `instanceLeaseTtlMs` (`20s`) and `connectionLeaseTtlMs` (`30s`), then tests a superseded `fencingToken = 1` vs `2` (`CONNECTION_SUPERSEDED`), not `LEASE_EXPIRED` due to instance expiry while connection lease is still active. `F-AUD-05 Test F` (`L6932`) tests `pollDistributedEventsOnce` storage outage outage failure only. | **Zero tests** test calling `renewDeviceConnectionLeaseAtomically` (store or WS `HEARTBEAT`) when owning instance's `leaseExpiresAtMs <= nowMs` while `conn.leaseExpiresAtMs > nowMs`. |
| **Stopped instance lease renewal** | **No (`VERIFIED`)** | `F-AUD-06 TEST L` (`distributedWebSocket.test.ts:8444–8636`) tests cleanup protecting valid active instances, not connection lease renewal against a stopped instance. | **Zero tests** verify `renewDeviceConnectionLeaseAtomically` fails closed when owning instance in `evo_companion_instances` has `status: 'stopped'` or is deleted. |
| **Delayed disconnect after reconnect** | **Partial — Connection Only (`VERIFIED`)** | `B3-E.1` (`L1920–1934`) closes `sockB` after A2 already took `fencingToken = 3`; because `releaseDeviceConnectionAtomically` returns `false`, `markDeviceDisconnectedAtomically` is not reached in that flow. `F-AUD-04 TEST D/E` tests revocation vs heartbeat/reconnect. | **Zero tests** interleave **after** `releaseDeviceConnectionAtomically` succeeds on A and **before** `markDeviceDisconnectedAtomically` commits on `evo_companion_devices` while B concurrently reconnects and sets `connectionStatus: 'connected'`. |
| **Concurrent connection registration** | **Partial (`VERIFIED`)** | `B3-F.1` (`distributedWebSocket.test.ts:2044–2094`) and `F-AUD-04 TEST E` (`L5666–5783`) test `DEVICE_HELLO` reconnect racing against revocation (`markDeviceConnectedAtomically` + `revokeDeviceAtomicallyWithEvent`). | No deterministic barrier test races two valid `DEVICE_HELLO` registrations across skewed instances A and B to verify monotonic `fencingToken` consistency and absence of false `STALE_CONNECTION`. |

---

## 5. Evidence

### 5.1 Verified File & Symbol Inventory (`VERIFIED`)

| File | Symbol | Lines | Verified Observation |
|---|---|---|---|
| `server/companion/store.ts` | `FirestoreCompanionStore.markDeviceConnectedAtomically` | `1523–1576` | Updates `COL_DEVICES` (`connectionStatus = 'connected'`) guarded by `dev.updateTime` and `pairingStatus === 'authorized'`. |
| `server/companion/store.ts` | `FirestoreCompanionStore.markDeviceDisconnectedAtomically` | `1578–1623` | Separate commit on `COL_DEVICES`; checks only `ownerId` and `pairingStatus === 'authorized'`; zero `fencingToken` or `COL_CONNECTIONS` guard. |
| `server/companion/store.ts` | `FirestoreCompanionStore.registerDeviceConnectionAtomically` | `2668–2797` | Returns `STALE_CONNECTION` when `existing.status === 'active' && existing.leaseExpiresAtMs > request.nowMs && existing.connectedAtMs > request.nowMs` (`L2706–2712`). Uses `currentDocument.updateTime` CAS (`L2746–2748`) and increments `fencingToken` (`L2715`). |
| `server/companion/store.ts` | `FirestoreCompanionStore.renewDeviceConnectionLeaseAtomically` | `2856–2941` | Checks `COL_DEVICES` + `COL_CONNECTIONS` `(status, ownerId, instanceId, connectionId, fencingToken, leaseExpiresAtMs)`, but never reads `COL_INSTANCES`. |
| `server/companion/store.ts` | `FirestoreCompanionStore.releaseDeviceConnectionAtomically` | `2943–3011` | Commits `COL_CONNECTIONS` `status = 'disconnected'` guarded by `(ownerId, instanceId, connectionId, fencingToken, 'active')`; does not touch `COL_DEVICES`. |
| `server/companion/store.ts` | `FileBackedDevCompanionStore.markDeviceDisconnectedAtomically` | `4108–4122` | Unconditionally sets `connectionStatus = 'disconnected'` if authorized; ignores `connections[deviceId]`. |
| `server/companion/store.ts` | `FileBackedDevCompanionStore.registerDeviceConnectionAtomically` | `4674–4720` | Reproduces identical `existing.connectedAtMs > request.nowMs` `STALE_CONNECTION` check (`L4683–4690`). |
| `server/companion/store.ts` | `FileBackedDevCompanionStore.renewDeviceConnectionLeaseAtomically` | `4722–4757` | Omits checking `this.state.instances[request.instanceId]`. |
| `server/companion/relay.ts` | `CompanionRelayService.shutdown` | `2339–2358` | Two sequential calls: `releaseDeviceConnectionAtomically` then `markDeviceDisconnectedAtomically`. |
| `server/companion/relay.ts` | `CompanionRelayService.handleClose` | `2618–2632` | Two sequential calls: `releaseDeviceConnectionAtomically` then `markDeviceDisconnectedAtomically` on `COL_DEVICES`. |
| `server/companion/relay.ts` | `CompanionRelayService.handleDeviceHello` | `3134–3165` | Passes local `nowMs`; closes socket `4000` on `STALE_CONNECTION`. |
| `server/companion/relay.ts` | `CompanionRelayService.assertActiveInstanceForAuthenticatedSocket` | `3495–3518` | Checks only volatile local flags `this.instanceRegistered` and `registrationGeneration`. |
| `server/companion/relay.ts` | `CompanionRelayService.renewAndValidateLocalLease` | `3674–3717` | Calls `renewDeviceConnectionLeaseAtomically` and disconnects local socket based on returned reason. |
| `server/companion/types.ts` | `RegisterDeviceConnectionRequest`, `RenewDeviceConnectionLeaseRequest`, `CompanionStore` | `271–313`, `540–635` | Interface definitions lacking instance-lease check / `epoch` / atomic combined disconnect contract. |

### 5.2 Non-Mutating Workspace Search Commands (`VERIFIED`)
```bash
grep -rnE "registerDeviceConnectionAtomically|renewDeviceConnectionLeaseAtomically|releaseDeviceConnectionAtomically|markDeviceDisconnectedAtomically|markDeviceConnectedAtomically" . --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git --exclude-dir=reports
```
Verified every caller of these methods resides solely inside `server/companion/relay.ts`, `server/companion/store.ts`, `server/companion/types.ts`, and the test files under `server/companion/__tests__/`.

---

## 6. Testing & Verification

### 6.1 Commands Executed During This Inspection (`VERIFIED`)

1. **Test Suite:** `npm test` (`tsx --test server/companion/__tests__/*.test.ts`)
   - **Exit Code:** `0`
   - **Observed Output:**
     ```text
     1..116
     # tests 116
     # suites 0
     # pass 116
     # fail 0
     # cancelled 0
     # skipped 0
     # todo 0
     # duration_ms 32925.670969
     ```
2. **TypeScript Lint Check:** `npm run lint` (`tsc --noEmit`)
   - **Exit Code:** `0`

### 6.2 Required Regression Test Scenarios Designed for Implementation (`PROPOSED`)

1. **Scenario 1 — Cross-Instance Clock Skew (`500ms` Drift) Reconnect (`PROPOSED`):**
   - **Setup:** Instance A initialized with `nowFnA = () => baseClock + 500`; Instance B initialized with `nowFnB = () => baseClock` against a shared `SharedMockFirestoreV1Backend`. Pair authorized device `dev-skew-01`.
   - **Steps:** Connect `dev-skew-01` via `DEVICE_HELLO` to Instance A (succeeds, `fencingToken = 1`). Disconnect cleanly (or test direct sequential reconnect / failover to Instance B `nowFnB = () => baseClock + 100`, `300ms` earlier than A's `connectedAtMs`) and send `DEVICE_HELLO` to Instance B.
   - **Expected Assertion:** Instance B succeeds with `DEVICE_AUTHENTICATED` (never `STALE_CONNECTION`), obtains `fencingToken = 2`, and owns `evo_companion_connections/dev-skew-01`. Also verify on `FileBackedDevCompanionStore` and verify `B3-E.1` consistency.
2. **Scenario 2 — Lease Renewal Fails Closed on Stopped or Expired Owning Instance (`PROPOSED`):**
   - **Setup:** Instance A registers (`instanceLeaseTtlMs = 20_000`), connects `dev-inst-exp` (`connectionLeaseTtlMs = 60_000`, so device lease > instance lease).
   - **Subcase A (Expired Instance):** Advance `clock` by `+25_000ms` (owning instance lease expired at `+20s`, while `conn.leaseExpiresAtMs` is still `+60s`). Attempt `renewDeviceConnectionLeaseAtomically` and/or send `HEARTBEAT` to Instance A while `this.instanceRegistered` has not yet fenced.
   - **Subcase B (Stopped Instance):** Mark `inst_a` `status = 'stopped'` in Firestore (e.g., via cleanup sweep or shutdown) before `conn.leaseExpiresAtMs` expires, then attempt `renewDeviceConnectionLeaseAtomically` and/or send `HEARTBEAT` on old connection.
   - **Expected Assertion:** Renewal fails closed (`ok: false`) in **both** `FirestoreCompanionStore` and `FileBackedDevCompanionStore`; `COL_CONNECTIONS/dev-inst-exp.leaseExpiresAtMs` is unchanged (`commitCalls` does not commit an extended device lease); relay closes socket and fences local instance cleanly.
3. **Scenario 3 — Delayed Disconnect After Cross-Instance Reconnect Race (`PROPOSED`):**
   - **Setup:** `dev-disc-race` connects to Instance A (`fencingToken = 1`). Socket closes on A, triggering `handleClose` (and replicate separately for `shutdown()`).
   - **Deterministic Barrier:** Hook `backend.onBeforeCommit` (or `onBeforeGet`) so immediately after A's `releaseDeviceConnectionAtomically` step (or right before A's `COL_DEVICES` disconnect write applies), pause A, connect `dev-disc-race` to Instance B (completing `registerDeviceConnectionAtomically` `fencingToken = 2` and `markDeviceConnectedAtomically` setting `COL_DEVICES.connectionStatus = 'connected'`), and then resume Instance A's delayed disconnect execution.
   - **Expected Assertion:** Instance A's delayed disconnect either atomically aborts via `FAILED_PRECONDITION` + `fencingToken` mismatch or is fenced out cleanly; **`evo_companion_devices/dev-disc-race.connectionStatus` MUST remain `'connected'`**, `lastConnectedAt` remains B's timestamp, `COL_CONNECTIONS` remains `status = 'active'`, `instanceId = B`, `fencingToken = 2`, and zero stale `'disconnected'` overwrite occurs across both `FirestoreCompanionStore` and `FileBackedDevCompanionStore`.

---

## 7. Security & Regression Assessment

- **Security & State-Integrity Risks (`VERIFIED`):**
  1. **Stopped/Expired Instance Zombie Lease Extensions:** Without instance lease/status checks inside `renewDeviceConnectionLeaseAtomically`, an un-fenced/orphaned instance holding `instanceRegistered = true` can keep extending `evo_companion_connections` leases past its own instance lifetime.
  2. **Clock-Skew Denial of Service on Reconnect:** A `500ms` clock offset between Cloud Run instances rejects legitimate reconnects with `STALE_CONNECTION` (WS `4000`).
  3. **Split-State Device Metadata on Rapid Reconnect:** Two-commit disconnect leaves `evo_companion_devices.connectionStatus = 'disconnected'` even while `evo_companion_connections` is `active` on another instance.
- **Regression Risks During Future Implementation (`VERIFIED`):**
  - `B3-E.1` (`distributedWebSocket.test.ts:1889–1900`) directly tests `registerDeviceConnectionAtomically` returning `STALE_CONNECTION` when called with `nowMs: clock - 1_000`. That test assertion MUST be carefully reconciled with F-AUD-08's fix.
  - `SharedMockFirestoreV1Backend` `POST :commit` (`distributedWebSocket.test.ts:549–559`) replaces full `fields` in multi-write `:commit` requests and does not parse `updateMask` inside `:commit`, whereas `PATCH` supports `updateMask.fieldPaths` (`L635–649`). Any multi-write `:commit` design (e.g., atomic disconnect releasing `COL_CONNECTIONS` + updating `COL_DEVICES`) must supply full encoded documents (which matches `revokeDeviceAtomicallyWithEvent` and `approvePairingAtomically` already in `store.ts:1698–1735`), and preserving `updateTime` on `COL_CONNECTIONS` + `COL_DEVICES` ensures concurrent revocation (`revokeDeviceAtomicallyWithEvent` `L1704`, `L1717`) and heartbeat `PATCH` (`L1772`) interact safely via Firestore CAS.
  - Adding `COL_INSTANCES` read to `renewDeviceConnectionLeaseAtomically` adds 1 `GET` per heartbeat renewal; ensure bounded `retry` and fail-closed `CompanionStorageUnavailableError` behavior on R2 timeouts remain preserved (`VERIFIED`).

---

## 8. Known Limitations

1. **Simulated Firestore Environment (`VERIFIED`):** All `116` tests run against `SharedMockFirestoreV1Backend`, `MockFirestoreRestBackend`, and `FileBackedDevCompanionStore`; live Google Cloud Firestore latency, NTP drift on live Cloud Run instances, and real Cloud Run graceful/ungraceful teardown timing were not tested live (`UNVERIFIED ASSUMPTION` if inferred beyond code inspection).
2. **External Original Audit Specification (`UNVERIFIED ASSUMPTION`):** No separate external audit prose file exists on disk beyond this prompt's F-AUD-08 specification.
3. **Inspection-Only Boundary (`VERIFIED`):** Zero fixes were implemented in this turn; remediation recommendations remain `PROPOSED`.

---

## 9. Acceptance Criteria

1. `registerDeviceConnectionAtomically` no longer falsely rejects legitimate cross-instance reconnects caused by wall-clock skew (`500ms+`) while preserving monotonic `fencingToken` + Firestore `updateTime` CAS safety (and cleanly addressing `B3-E.1` causal/fencing semantics).
2. `renewDeviceConnectionLeaseAtomically` in both `FirestoreCompanionStore` and `FileBackedDevCompanionStore` validates owning instance existence, `status === 'active'`, `nowMs < leaseExpiresAtMs`, and epoch/fencing validity, failing closed if the owning instance is stopped, missing, or expired (with matching fail-closed relay socket/instance handling).
3. Connection release and `evo_companion_devices` disconnected status transitions execute atomically with conditional fencing-token / `updateTime` preconditions (both `FirestoreCompanionStore` and `FileBackedDevCompanionStore`), making it impossible for a delayed disconnect from Instance A to overwrite a newer connection established on Instance B.
4. Deterministic regression tests covering all 3 F-AUD-08 scenarios pass alongside the full existing suite (`npm test`), `npm run lint`, and `npm run build`.

---

## 10. Final Verdict

**`READY FOR IMPLEMENTATION REVIEW`**

---

## 11. Next Step

Stop after this inspection report and wait for explicit user approval before modifying any source or test files for F-AUD-08 remediation.
