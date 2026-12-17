# F-AUD-09 — Implementation Completion Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | F-AUD-09 — Implementation & Remediation |
| **Finding** | Missing Holder Instance Validation in `transitionPairingRequestAtomically` |
| **Mode** | Focused Implementation, Security Hardening & Verification |
| **Workspace** | `/app/applet` (`D:\evo-ai-hologram-assistant` in prompt) |
| **Referenced Baseline Artifact** | `reports/F-AUD-09-Initial-Inspection-Report.md` (**missing from workspace — see Section 3 & Section 8**) |
| **Modified Files** | `server/companion/types.ts`, `server/companion/store.ts`, `server/companion/relay.ts`, `server/companion/__tests__/distributedWebSocket.test.ts` |
| **Report Artifact** | `reports/F-AUD-09-Implementation-Completion-Report.md` |

---

## 2. Executive Summary

- **Final Verdict:** **PASS — F-AUD-09 IMPLEMENTED & VERIFIED**
- **Summary of Confirmed Defect & Remediation (`VERIFIED`):**
  - Prior to this change, `FirestoreCompanionStore.transitionPairingRequestAtomically` and `FileBackedDevCompanionStore.transitionPairingRequestAtomically` (`server/companion/store.ts`) only checked holder-instance liveness if `holderInstance` resolved to a non-null record (`if (holderInstance && ...)`), **failing open** whenever `holderInstanceId` was absent or the instance document had been deleted or evicted from `evo_companion_instances`. Furthermore, `nextStatus === 'approved'` transitions only checked the holder instance when `requireConnectedSocket === true`, omitted checks on inner `instanceId` identity and `leaseEpoch >= 1`, warmed OAuth tokens after clock checks, and committed only `evo_companion_pairing_requests/{requestId}` without an atomic `currentDocument.updateTime` precondition on `evo_companion_instances/{holderInstanceId}`.
  - Both store implementations now enforce **fail-closed store-layer validation** for `nextStatus === 'approved'` and any call with `requireConnectedSocket === true`: the pairing request must reference a valid `holderInstanceId`, `pendingConnectionId`, `deliveryPublicKey`, and non-expired `socketLeaseExpiresAtMs`; the corresponding holder instance document must exist in `evo_companion_instances` (`state.instances`), match `instanceId`, have `status === 'active'`, have `Number.isInteger(leaseEpoch) && leaseEpoch >= 1` (plus optional `minHolderInstanceEpoch`), and have a valid non-expired lease (including optional `instanceLeaseSafetyMarginMs`).
  - `FirestoreCompanionStore.transitionPairingRequestAtomically` (`server/companion/store.ts:1368–1564`) now warms `await this.getAccessToken()` before pre-commit clock checks and uses `this.commitMultiWriteWithPreconditions` to commit `COL_INSTANCES/${holderInstanceId}` (`currentDocument.updateTime`) alongside `COL_PAIRING_REQUESTS/${request.requestId}` (`currentDocument.updateTime`) in a single atomic Firestore `:commit` transaction, eliminating read-check-to-commit TOCTOU races without modifying any database schema.
  - `FileBackedDevCompanionStore.transitionPairingRequestAtomically` (`server/companion/store.ts:4462–4638`) enforces identical validation, rolls back in-memory mutations if `persist()` throws, and re-validates the holder instance after `persist()` with deterministic rollback (and error propagation rather than swallowing storage errors) if the instance was stopped, deleted, or expired concurrently.
  - `CompanionRelayService.rejectPairingRequest` (`server/companion/relay.ts:1697–1716`) now handles `EXPIRED` (`410 PAIRING_EXPIRED`) and `SOCKET_DISCONNECTED` (`409 PENDING_SOCKET_DISCONNECTED`) explicitly alongside `NOT_FOUND` (`404`) and `ALREADY_DECIDED` (`409`).
  - All 3 new focused F-AUD-09 regression tests and all 126 tests in `npm test`, `npm run lint` (`tsc --noEmit`), and `npm run build` (`vite build`) pass with exit code `0` against `SharedMockFirestoreV1Backend` and `FileBackedDevCompanionStore` (live Google Cloud Firestore was not tested).

---

## 3. Initial Project State

### 3.1 Missing Initial Inspection Report Discrepancy (`VERIFIED`)
- Before modifying any code, `/reports/` was inspected via `list_dir`. Five prior reports existed:
  - `reports/F-AUD-07-Initial-Inspection-Report.md`
  - `reports/F-AUD-07-Completion-Report.md`
  - `reports/F-AUD-08-Initial-Inspection-Report.md`
  - `reports/F-AUD-08-Implementation-Design-Report.md`
  - `reports/F-AUD-08-Production-Hardening-Review.md`
- `reports/F-AUD-09-Initial-Inspection-Report.md` **does not exist in the workspace**. Direct inspection of `server/companion/store.ts`, `server/companion/types.ts`, `server/companion/relay.ts`, and `server/companion/__tests__/distributedWebSocket.test.ts` confirmed the F-AUD-09 defect remained present and reproducible in the codebase (`123 / 123` baseline tests passing prior to adding F-AUD-09 coverage).

### 3.2 Confirmed Pre-Remediation Vulnerabilities (`VERIFIED`)
1. **Fail-Open Missing Holder Instance (`store.ts`):** Both `FirestoreCompanionStore.transitionPairingRequestAtomically` and `FileBackedDevCompanionStore.transitionPairingRequestAtomically` fetched `holderInstance` via `getInstance(...)` / `this.state.instances[...]` only when `existing.holderInstanceId` was set, and wrote `if (holderInstance && (holderInstance.status !== 'active' || nowMs >= holderInstance.leaseExpiresAtMs))`. When `holderInstance` was `null`/`undefined` (deleted or non-existent instance) or `existing.holderInstanceId` was missing, validation silently passed instead of failing closed.
2. **Optional Validation Bypass on Approvals (`store.ts`):** Validation was gated solely on `request.requireConnectedSocket`, allowing an approval call (`nextStatus === 'approved'`) with omitted or `false` `requireConnectedSocket` to skip holder-instance, socket-lease, `pendingConnectionId`, and `deliveryPublicKey` validation at the store layer.
3. **Missing Identity, Epoch, Finite-Lease, and Actor Checks (`store.ts`):** Neither store validated `holderInstance.instanceId === holderInstanceId`, `Number.isInteger(holderInstance.leaseEpoch) && holderInstance.leaseEpoch >= 1`, finite `leaseExpiresAtMs`, or `decidedBy === ownerId`; `FirestoreCompanionStore` did not verify `holderInstDoc.updateTime`.
4. **Firestore Read-Check-to-Commit TOCTOU Window (`store.ts`):** `FirestoreCompanionStore.transitionPairingRequestAtomically` used single-document `commitWriteWithPrecondition` on `COL_PAIRING_REQUESTS` only, allowing a concurrent `markInstanceStopped` or instance deletion between `getDocRaw` and `:commit` to leave the pairing request transitioned on stale holder state. It also acquired OAuth tokens inside `commitWriteWithPrecondition` *after* clock checks.
5. **Dev Store Missing Rollback on Concurrent State Change (`store.ts`):** `FileBackedDevCompanionStore.transitionPairingRequestAtomically` did not roll back in-memory mutations on `persist()` failure or post-`persist()` concurrent instance invalidation.
6. **Relay Caller Error Mapping Gap (`relay.ts`):** `CompanionRelayService.rejectPairingRequest` mapped `NOT_FOUND` to `404` and fell through on all other failure reasons (`EXPIRED`, `SOCKET_DISCONNECTED`, `ALREADY_DECIDED`) to `409 PAIRING_REQUEST_ALREADY_DECIDED`.

---

## 4. Implementation Details / Inspection Findings

### 4.1 Types Extension (`server/companion/types.ts:424–436`)
Extended `AtomicPairingDecisionRequest` without changing persisted document schemas:
- `expectedHolderInstanceId?: string` — optional caller-asserted holder instance identifier checked at the store layer.
- `minHolderInstanceEpoch?: number` — optional minimum fencing/lease epoch bound (`>= 1`).
- `instanceLeaseSafetyMarginMs?: number` — optional non-negative safety margin applied to `holderInstance.leaseExpiresAtMs - nowMs`.

### 4.2 `FirestoreCompanionStore.transitionPairingRequestAtomically` (`server/companion/store.ts:1368–1564`)
- **Upfront Fail-Closed Input Validation (`L1371–1411`):** Rejects malformed `requestId` (`!IDENTIFIER_REGEX.test`), empty `ownerId`, invalid `nextStatus`, invalid `decidedAt` ISO timestamp, non-finite `nowMs`, or mismatched `decidedBy !== request.ownerId` with `{ ok: false, reason: 'NOT_FOUND' }`. Rejects invalid `expectedHolderInstanceId`, `minHolderInstanceEpoch < 1` (or non-integer), or negative/non-finite `instanceLeaseSafetyMarginMs` with `{ ok: false, reason: 'SOCKET_DISCONNECTED' }`.
- **Non-Bypassable Approval Validation (`L1389–1390`):** Enforces `requiresHolderValidation = request.nextStatus === 'approved' || request.requireConnectedSocket === true`. Administrative `'rejected'` and `'expired'` cleanup transitions continue to function when a holding instance is stopped or gone unless the caller explicitly sets `requireConnectedSocket: true`.
- **Pairing & Socket Lease Preconditions (`L1429–1475`):** Fetches `COL_PAIRING_REQUESTS/${request.requestId}` with `updateTime`, enforces `existing.ownerId === request.ownerId`, `existing.status === 'pending_approval'`, non-expired `existing.expiresAt` (for `'approved'`), and validates `socketStatus === 'connected'`, `IDENTIFIER_REGEX`-valid `holderInstanceId` (matching `expectedHolderInstanceId` if supplied), `IDENTIFIER_REGEX`-valid `pendingConnectionId`, non-empty `deliveryPublicKey`, and finite unexpired `socketLeaseExpiresAtMs`.
- **Fail-Closed Holder Instance & Fencing Validation (`L1477–1519`):**
  - Reads `holderInstDoc = await this.getDocRaw(COL_INSTANCES, holderInstanceId)`. Returns `{ ok: false, reason: 'SOCKET_DISCONNECTED', existing }` if missing. Throws `CompanionStorageUnavailableError` if `holderInstDoc.updateTime` is missing.
  - Decodes `RelayInstanceRecord` and validates `holderInstance.instanceId === holderInstanceId`, `holderInstance.status === 'active'`, `Number.isInteger(holderInstance.leaseEpoch) && holderInstance.leaseEpoch >= 1`, `holderInstance.leaseEpoch >= request.minHolderInstanceEpoch` (when provided), and `Number.isFinite(holderInstance.leaseExpiresAtMs)`.
  - Calls `await this.getAccessToken()` before evaluating `preCommitNowMs = currentEffectiveNowMs()` against `reqExpiresAtMs`, `socketLeaseExpiresAtMs`, and `holderInstance.leaseExpiresAtMs - preCommitNowMs <= safetyMarginMs`, preventing metadata/OAuth latency from committing past lease expiry.
- **Atomic Multi-Document CAS Commit (`L1529–1559`):** Builds a single `:commit` payload containing an update precondition (`currentDocument: { updateTime: holderInstDoc.updateTime }` with unchanged cloned fields) on `COL_INSTANCES/${holderInstanceId}` alongside the `COL_PAIRING_REQUESTS/${request.requestId}` update (`currentDocument: { updateTime: existingDoc.updateTime }`) via `commitMultiWriteWithPreconditions`. Any concurrent stop, deletion, or heartbeat (`renewInstanceLease`) triggers `FAILED_PRECONDITION`/conflict retry (`L1556–1558`), re-reading authoritative state from Firestore and failing closed if the instance stopped, disappeared, or expired—or succeeding cleanly if a benign heartbeat incremented `leaseEpoch`.

### 4.3 `FileBackedDevCompanionStore.transitionPairingRequestAtomically` (`server/companion/store.ts:4462–4638`)
- Mirrors all upfront request, ownership, `decidedBy`, `requiresHolderValidation`, socket-lease, holder-instance existence, `instanceId`, `status === 'active'`, `leaseEpoch`, `minHolderInstanceEpoch`, and `safetyMarginMs` checks (`L4465–4577`).
- Snapshots `prevSnapshot` and `prevVersion` prior to in-memory update; rolls back both if `await this.persist()` throws and rethrows the storage error (`L4595–4605`).
- After `await this.persist()`, re-checks `this.state.instances[existing.holderInstanceId]` using `postPersistNowMs = currentEffectiveNowMs()` (`L4607–4632`). If the instance was concurrently stopped, deleted, epoch-invalidated, or expired during `persist()`, restores `prevSnapshot` and `prevVersion`, calls `await this.persist()` (propagating storage errors rather than swallowing them), and returns `{ ok: false, reason: 'SOCKET_DISCONNECTED', existing: prevSnapshot }`.

### 4.4 `UnconfiguredCompanionStore` & `RelayInstanceRecord` Ownership Note (`VERIFIED`)
- `UnconfiguredCompanionStore.transitionPairingRequestAtomically` (`server/companion/store.ts:3939–3943`) calls `this.fail()` (`CompanionStorageUnavailableError`), already failing closed.
- Schema inspection confirmed `RelayInstanceRecord` (`server/companion/types.ts:138–153`) intentionally has **no `ownerId` field** because relay instances serve shared WebSocket nodes across owners; owner isolation is enforced at the `PairingRequestRecord` layer (`existing.ownerId === request.ownerId` and `request.decidedBy === request.ownerId`) without any database schema modification.

### 4.5 Relay Caller Verification & Hardening (`server/companion/relay.ts`)
Traced all three callers of `transitionPairingRequestAtomically` across the entire server codebase:
1. `CompanionRelayService.rejectPairingRequest` (`server/companion/relay.ts:1686–1716`): Passes `nextStatus: 'rejected'`, `decidedBy: ownerId`, `requireConnectedSocket: false`. Added explicit mappings for `decision.reason === 'EXPIRED'` -> `410 PAIRING_EXPIRED` and `decision.reason === 'SOCKET_DISCONNECTED'` -> `409 PENDING_SOCKET_DISCONNECTED` (`L1701–1710`), while preserving `404 PAIRING_REQUEST_NOT_FOUND` and `409 PAIRING_REQUEST_ALREADY_DECIDED`.
2. `CompanionRelayService.expireAndNotifyPendingRequest` (`server/companion/relay.ts:1068–1076`): Passes `nextStatus: 'expired'` without `requireConnectedSocket` and sends `410 PAIRING_EXPIRED` regardless of holder-instance state.
3. `CompanionRelayService.getOwnerSnapshot` (`server/companion/relay.ts:2197–2205`): Passes `nextStatus: 'expired'` for aged pending requests during dashboard refresh; unaffected when holder instances have stopped or expired.

### 4.6 Before / After Behavior (`VERIFIED`)

| Scenario (`nextStatus: 'approved'`) | Before F-AUD-09 | After F-AUD-09 |
|---|---|---|
| `holderInstanceId` missing on pairing request | Approved when `requireConnectedSocket` omitted/`false` | Rejected (`SOCKET_DISCONNECTED`), zero mutations |
| `holderInstanceId` missing in `COL_INSTANCES` / `state.instances` | **Failed open** (`if (holderInstance && ...)` skipped) | **Fails closed** (`SOCKET_DISCONNECTED`), zero mutations |
| `requireConnectedSocket: false` on `'approved'` | Bypassed holder & socket lease validation | Enforced via `requiresHolderValidation`; fails closed |
| Stopped or lease-expired holder instance | Failed only if `holderInstance` existed & `requireConnectedSocket: true` | Fails closed (`SOCKET_DISCONNECTED`) with pre- & post-token clock check |
| Corrupted inner `instanceId` mismatch or `leaseEpoch < 1` | Not validated | Rejected (`SOCKET_DISCONNECTED`), zero mutations |
| Concurrent `markInstanceStopped` / delete before Firestore `:commit` | Could commit pairing transition on stale instance | `:commit` fails precondition on `COL_INSTANCES`, retries, reads stopped/deleted state, fails closed (`SOCKET_DISCONNECTED`) |
| Concurrent `renewInstanceLease` before `:commit` | Single-doc commit ignored instance CAS | `:commit` fails precondition cleanly, retries, re-validates active renewed instance, succeeds |
| Owner `rejectPairingRequest` / `expired` transition when holder stopped | Passed `requireConnectedSocket: false`; unhandled `EXPIRED`/`SOCKET_DISCONNECTED` fell into `ALREADY_DECIDED` | Explicit `410`/`409` mappings; `rejected`/`expired` transitions remain allowed when holder stopped |

---

## 5. Evidence

### 5.1 Modified Files & Exact Symbols / Line Numbers (`VERIFIED`)

| File Path | Symbols & Line Numbers | Change Summary |
|---|---|---|
| `server/companion/types.ts` | `AtomicPairingDecisionRequest` (`L424–436`) | Added optional `expectedHolderInstanceId`, `minHolderInstanceEpoch`, and `instanceLeaseSafetyMarginMs` fields. |
| `server/companion/store.ts` | `FirestoreCompanionStore.transitionPairingRequestAtomically` (`L1368–1564`) | Enforced fail-closed holder-instance, `decidedBy`, epoch, safety-margin, pre-commit `getAccessToken()` + clock checks, and atomic multi-doc `commitMultiWriteWithPreconditions` over `COL_INSTANCES` + `COL_PAIRING_REQUESTS`. |
| `server/companion/store.ts` | `FileBackedDevCompanionStore.transitionPairingRequestAtomically` (`L4462–4638`) | Applied parity validation, synchronous pre-persist snapshot/rollback on `persist()` failure, and post-`persist()` concurrent instance-state re-check with error-propagating rollback. |
| `server/companion/relay.ts` | `CompanionRelayService.rejectPairingRequest` (`L1686–1716`) | Added explicit `EXPIRED` (`410 PAIRING_EXPIRED`) and `SOCKET_DISCONNECTED` (`409 PENDING_SOCKET_DISCONNECTED`) handling. |
| `server/companion/__tests__/distributedWebSocket.test.ts` | Type imports (`L38–39`, `L66–70`); `F-AUD-09 TEST 1` (`L10622–10984`); `F-AUD-09 TEST 2` (`L10986–11179`); `F-AUD-09 TEST 3` (`L11181–11268`) | Added 3 deterministic F-AUD-09 regression tests covering Firestore mock, FileBacked dev store, concurrent CAS races, rollback, and end-to-end relay lifecycle. |

### 5.2 Unchanged Pre-Existing Reports (`VERIFIED`)
Verified via `list_dir /reports`: `F-AUD-07-Initial-Inspection-Report.md`, `F-AUD-07-Completion-Report.md`, `F-AUD-08-Initial-Inspection-Report.md`, `F-AUD-08-Implementation-Design-Report.md`, and `F-AUD-08-Production-Hardening-Review.md` remain completely unmodified.

---

## 6. Testing & Verification

### 6.1 Added Regression Tests (`VERIFIED`)
1. `F-AUD-09 TEST 1 [Shared Mock Firestore & Dev Store]: transitionPairingRequestAtomically fails closed on missing, non-existent, stopped, expired, owner/identity-invalid, and epoch-invalid holder instances with zero partial mutations` (`server/companion/__tests__/distributedWebSocket.test.ts:10622–10984`)
2. `F-AUD-09 TEST 2 [Shared Mock Firestore & Dev Store]: Concurrent holder-instance stop, deletion, and heartbeat renewal during transitionPairingRequestAtomically enforce CAS atomicity and zero partial mutation` (`server/companion/__tests__/distributedWebSocket.test.ts:10986–11179`)
3. `F-AUD-09 TEST 3 [Shared Mock Firestore]: Relay pairing rejection, expiry, and approval lifecycle remain consistent with hardened holder-instance validation` (`server/companion/__tests__/distributedWebSocket.test.ts:11181–11268`)

### 6.2 Terminal Commands & Actual Outputs (`VERIFIED`)

1. **Focused F-AUD-09 Tests:**
   ```bash
   npx tsx --test --test-name-pattern="F-AUD-09" server/companion/__tests__/distributedWebSocket.test.ts
   ```
   - **Exit Code:** `0`
   - **Output:**
     ```text
     TAP version 13
     # Subtest: F-AUD-09 TEST 1 [Shared Mock Firestore & Dev Store]: transitionPairingRequestAtomically fails closed on missing, non-existent, stopped, expired, owner/identity-invalid, and epoch-invalid holder instances with zero partial mutations
     ok 1 - F-AUD-09 TEST 1 [Shared Mock Firestore & Dev Store]: transitionPairingRequestAtomically fails closed on missing, non-existent, stopped, expired, owner/identity-invalid, and epoch-invalid holder instances with zero partial mutations
       ---
       duration_ms: 73.534393
       type: 'test'
       ...
     # Subtest: F-AUD-09 TEST 2 [Shared Mock Firestore & Dev Store]: Concurrent holder-instance stop, deletion, and heartbeat renewal during transitionPairingRequestAtomically enforce CAS atomicity and zero partial mutation
     ok 2 - F-AUD-09 TEST 2 [Shared Mock Firestore & Dev Store]: Concurrent holder-instance stop, deletion, and heartbeat renewal during transitionPairingRequestAtomically enforce CAS atomicity and zero partial mutation
       ---
       duration_ms: 55.119833
       type: 'test'
       ...
     # Subtest: F-AUD-09 TEST 3 [Shared Mock Firestore]: Relay pairing rejection, expiry, and approval lifecycle remain consistent with hardened holder-instance validation
     ok 3 - F-AUD-09 TEST 3 [Shared Mock Firestore]: Relay pairing rejection, expiry, and approval lifecycle remain consistent with hardened holder-instance validation
       ---
       duration_ms: 1089.55848
       type: 'test'
       ...
     1..3
     # tests 3
     # suites 0
     # pass 3
     # fail 0
     # cancelled 0
     # skipped 0
     # todo 0
     # duration_ms 5097.356256
     ```

2. **Full Companion Test Suite (`npm test`):**
   ```bash
   npm test
   ```
   - **Exit Code:** `0` (verified cleanly across standalone runs; note that an intermediate run executed concurrently alongside parallel `vite build` and `tsc --noEmit` invocations experienced `1` contention-related failure out of `126`, whereas two subsequent standalone `npm test` runs on the final unmodified code passed `126 / 126` with `0` failures)
   - **Output:**
     ```text
     ok 124 - HIGH-6.1: Production upgrade handler allows /ws/live and /ws/companion and immediately rejects all unknown paths (including vite-hmr)
       ---
       duration_ms: 27.648674
       type: 'test'
       ...
     ok 125 - HIGH-6.2: Development upgrade handler preserves Vite HMR while rejecting unknown paths and non-HMR root upgrades
       ---
       duration_ms: 15.52782
       type: 'test'
       ...
     ok 126 - HIGH-6.3: server.ts wires createServerUpgradeHandler directly onto server.on("upgrade")
       ---
       duration_ms: 1.004354
       type: 'test'
       ...
     1..126
     # tests 126
     # suites 0
     # pass 126
     # fail 0
     # cancelled 0
     # skipped 0
     # todo 0
     # duration_ms 34941.358346
     ```

3. **TypeScript Type Check (`npm run lint` & `lint_applet`):**
   ```bash
   npm run lint
   ```
   - **Exit Code:** `0` (`tsc --noEmit` completed with zero errors; `lint_applet` also reported `Linting completed successfully`).

4. **Production Build (`npm run build` & `compile_applet`):**
   ```bash
   npm run build
   ```
   - **Exit Code:** `0` (`vite build` transformed `1693` modules in `1.73s`, generated `dist/sw.js` and `dist/workbox-afac4cd2.js`; `compile_applet` also reported `Build succeeded - the applet is compiled`).

---

## 7. Security & Regression Assessment

- **Security Impact (`VERIFIED`):** Closes the store-layer fail-open gap in `transitionPairingRequestAtomically` and eliminates the Firestore read-check-to-commit window between holder-instance validation and pairing state mutation. Even if a caller omits `requireConnectedSocket`, passes stale/forged `holderInstanceId`, or races with instance shutdown/deletion/lease expiry, `transitionPairingRequestAtomically` rejects with zero mutations to `COL_PAIRING_REQUESTS` or `state.pairingRequests`.
- **Regression Assessment (`VERIFIED`):**
  - `F-AUD-01` through `F-AUD-08`, `B1`–`B3`, `R1`–`R6`, and `HIGH-1`/`HIGH-3`/`HIGH-6` tests all continue to pass (`126 / 126`).
  - `approvePairingAtomically` (`store.ts`), pairing ownership checks, device authorization, instance lease renewal/heartbeat (`F-AUD-08`), fencing tokens, Firestore CAS retries, FileBacked disk persistence, and WebSocket relay contracts remain intact.
- **Verification Basis (`VERIFIED` / `INFERENCES` / `UNVERIFIED ASSUMPTIONS`):**
  - **VERIFIED:** All unit, integration, concurrency, rollback, TypeScript, and Vite production build assertions passed against `SharedMockFirestoreV1Backend` and `FileBackedDevCompanionStore` after the final code edit.
  - **INFERENCES:** Multi-document `currentDocument.updateTime` preconditions in `FirestoreCompanionStore.transitionPairingRequestAtomically` serialize against concurrent instance updates on live Cloud Firestore in the same manner as `SharedMockFirestoreV1Backend` because both implement Firestore REST v1 `:commit` document write preconditions.
  - **UNVERIFIED ASSUMPTIONS:** Behavior against live Google Cloud Firestore (including IAM permissions, real OAuth/Metadata server latency, network partitions, and concurrent multi-instance Cloud Run pods) was **not** executed in this environment.

---

## 8. Known Limitations

1. **Missing Initial Inspection Report:** `reports/F-AUD-09-Initial-Inspection-Report.md` referenced by the task prompt was not present in the workspace; remediation was grounded in direct inspection of the codebase rather than an external prior inspection artifact.
2. **Mock Firestore vs. Live GCP Firestore:** All Firestore tests used in-process `SharedMockFirestoreV1Backend` REST v1 emulation rather than a live Google Cloud Firestore database.
3. **Relay Instance Ownership Model:** By existing schema design, `RelayInstanceRecord` does not store an `ownerId` field because relay nodes host connections across owners; instance-to-owner binding is enforced via `PairingRequestRecord.ownerId`, `decidedBy`, `pendingConnectionId`, and `holderInstanceId`.
4. **Dev Store Single-Process Assumption:** `FileBackedDevCompanionStore` relies on single-process synchronous memory updates plus serialized disk writes (`persist()`), not cross-process file locking, and rolls back in-memory + disk state if an instance invalidates concurrently during `persist()`.
5. **Parallel Test Contention Observation:** One intermediate `npm test` run executed simultaneously with parallel `vite build` and `tsc --noEmit` processes recorded 1 transient failure out of 126, whereas all standalone `npm test` runs (`126 / 126`) passed with `0` failures.

---

## 9. Acceptance Criteria

- [x] Confirmed holder-instance validation defect is corrected (`store.ts:1368–1564`, `store.ts:4462–4638`).
- [x] Missing or invalid holder instance fails closed (`SOCKET_DISCONNECTED` / `NOT_FOUND`).
- [x] Firestore concurrency and atomicity guarantees are preserved (`commitMultiWriteWithPreconditions` with `currentDocument.updateTime` on both `COL_INSTANCES` and `COL_PAIRING_REQUESTS`).
- [x] FileBacked behavior is consistent (identical validation + rollback + post-persist re-validation).
- [x] No partial state mutation occurs on rejection.
- [x] Focused regression tests pass (`3 / 3`, exit `0`).
- [x] Full companion test suite passes (`126 / 126`, exit `0` on `npm test`).
- [x] `npm run lint` passes (`tsc --noEmit`, exit `0`).
- [x] `npm run build` passes (`vite build`, exit `0`).
- [x] Previous audit guarantees (`F-AUD-01`–`F-AUD-08`, `HIGH-*`) remain intact.
- [x] Mandatory implementation report is generated and validated (`reports/F-AUD-09-Implementation-Completion-Report.md`).

---

## 10. Final Verdict

**PASS — F-AUD-09 IMPLEMENTED & VERIFIED**

*(Verified against `SharedMockFirestoreV1Backend` and `FileBackedDevCompanionStore`; live Google Cloud Firestore verification was not performed.)*

---

## 11. Next Step

Stop here and await explicit user approval before starting any subsequent task (such as F-AUD-10).
