# EVO-GAI-LOCAL-001 — Phase 2 Remediation 03 Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-001` (Phase 2 Remediation 03) |
| **Title** | Pre-spawn AbortSignal, Windows Process-Tree Termination, and Process Lifecycle Race Hardening |
| **Workspace** | `/app/applet` (mapped to `D:\evo-ai-hologram-assistant`) |
| **Host Environment** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (no live Windows kernel/Win32 environment) |
| **Scope** | One isolated security remediation task: harden `SecureExecutionEngine` pre-spawn `AbortSignal`, Windows `taskkill` error/race handling, and deterministic lifecycle state transitions |
| **Modified Files** | `server/bridge/executionEngine.ts`, `server/bridge/__tests__/executionEngine.test.ts` |
| **New Report Artifact** | `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-03-Report.md` |

---

## 2. Executive Summary

Resolved the pre-spawn `AbortSignal`, Windows `taskkill`, and process lifecycle race defects in `server/bridge/executionEngine.ts` identified in `reports/EVO-GAI-LOCAL-001-Phase-2-Final-Acceptance-Audit.md`:

1. **Pre-Spawn & Initialization `AbortSignal` Hardening (`VERIFIED`):** `SecureExecutionEngine.executeCommand` (`server/bridge/executionEngine.ts:309-480, 503-555, 814-824, 924-937`) now attaches a unified abort listener before `authorizeExecution`, re-checks `cancelRequested || signal?.aborted` immediately after `authorizeExecution` and prior to `SPAWNING`, registers all `child` event listeners (`stdout`, `stderr`, `spawn`, `exit`, `error`, `close`) synchronously before checking post-spawn abort state, and arms `pendingTreeKillOnSpawn` if cancellation occurs before `'spawn'` assigns a PID.
2. **Fail-Closed Windows `taskkill` Error & Race Handling (`VERIFIED` via Linux Mocks / `UNVERIFIED` on Live Windows):** Replaced fire-and-forget `spawn('taskkill', ...)` + immediate `child.kill(signal)` with `runWindowsTaskkill(pid)` (`executionEngine.ts:196-307, 662-722`), which captures bounded output (`MAX_TASKKILL_OUTPUT_BYTES = 4096`), attaches `killer.once('error')` (preventing unhandled `'error'` crashes), bounds `taskkill` execution with a timer, avoids racing `child.kill()` before `taskkill /PID <pid> /T /F` runs, distinguishes already-exited races (exit `128` / `not found` when child exits cleanly -> `USER_CANCELLATION` / `EXECUTION_TIMEOUT`) from genuine `taskkill` errors/non-zero exits (`ENOENT`, sync throw, exit `1` Access Denied -> fallback `child.kill('SIGKILL')` and fail-closed `TERMINATION_FAILED`).
3. **Deterministic Lifecycle State Machine & Single Settlement (`VERIFIED`):** Added `ProcessLifecycleState` (`CREATED`, `SPAWNING`, `RUNNING`, `CANCELLING`, `TERMINATING`, `TERMINATED`, `EXITED`, `FAILED`, `TIMED_OUT` at `L44-53`) with explicit `hasExited()` checks (`exited || child.exitCode !== null || child.signalCode !== null` — never relying on `child.killed`), `settled` guards, and `isTerminatingOrTerminal()` checks so natural exit, timeout, manual `cancelCommand(id)`, and `AbortSignal` races cannot overwrite each other or trigger duplicate termination workflows.
4. **Verification Scope (`VERIFIED` on Linux / `UNVERIFIED` on Windows):** Focused Bridge suite passed (`38/38`), full regression suite passed (`169/169`), TypeScript (`tsc --noEmit`) passed with 0 errors, and production build (`vite build`) exited `0`. Live Windows runtime (`taskkill.exe` on Win32, `.cmd` wrappers, NTFS junctions) remains **`UNVERIFIED`** on this Linux host.

---

## 3. Initial Project State

Direct inspection of `server/bridge/executionEngine.ts` (621 lines prior to edits) confirmed (`VERIFIED`):

- **Late Post-Spawn Abort Check & Missing Child Listeners (`L205, L324, L488-494` before edit):** `signal?.aborted` was checked before `await this.validator.authorizeExecution(request)` (`L205`) and then not checked again until `L489` — *after* `this.spawnFn(...)` (`L324`). If `signal` aborted while `authorizeExecution` was awaiting approval, `executeCommand` still spawned the child process, called `onAbort()`, and returned at `L491` before attaching `child.stdout`/`child.stderr`/`exit`/`error`/`close` listeners (`L516-610`), risking unhandled child `'error'` crashes and delaying settlement until `hardDeadlineTimer`.
- **Unmonitored Windows `taskkill` & `child.kill` Race (`L153-174` before edit):** `sendProcessTreeSignal` spawned `taskkill` with `stdio: 'ignore'` and no `'error'`, `'exit'`, `'close'`, or timeout handling, and immediately invoked `child.kill(signal)` on the next line (`L169`), creating an unhandled `'error'` crash risk if `taskkill` failed to launch, silently ignoring non-zero `taskkill` exits, and racing parent termination against `taskkill /T` tree snapshotting.
- **Cancel-After-Exit Overwrite Risk (`L460-471` before edit):** `triggerTermination` checked `if (finished || terminationState)` without checking `exited`, allowing a cancellation arriving between `'exit'` and `'close'` to send kill signals and overwrite a completed natural exit.

---

## 4. Implementation Details / Inspection Findings

| File & Symbol | Lines | Change Description |
|---|---|---|
| `server/bridge/executionEngine.ts` (`SecureExecutionEngineOptions`, `ProcessLifecycleState`, `WindowsTaskkillOutcome`) | `L36-53, L98-110` | Added `ProcessLifecycleState` union (`CREATED`, `SPAWNING`, `RUNNING`, `CANCELLING`, `TERMINATING`, `TERMINATED`, `EXITED`, `FAILED`, `TIMED_OUT`), `WindowsTaskkillOutcome`, and optional `platform` / `taskkillSpawnFn` constructor hooks (defaulting to `process.platform` and `spawn`) to enable deterministic mocked Windows testing on Linux without altering `types.ts`. |
| `server/bridge/executionEngine.ts` (`sendPosixProcessTreeSignal`, `runWindowsTaskkill`) | `L179-307` | Separated POSIX process-group signaling (`sendPosixProcessTreeSignal`) from `runWindowsTaskkill(pid)`, which enforces `shell: false`, `windowsHide: true`, bounded pipe capture (`MAX_TASKKILL_OUTPUT_BYTES = 4096`), sync `try/catch`, async `'error'` listener, `'exit'` fallback + `'close'` completion, `not_found` (`code === 128` / `not found` / `no running instance`) classification, and bounded `this.killGraceMs` timeout. |
| `server/bridge/executionEngine.ts` (`SecureExecutionEngine.executeCommand`, `cancelCommand`) | `L309-944` | Implemented unified abort listener registration (`L388-395`) and `detachAbortListener()` across all exit paths (`L333-338, L345, L400, L446, L522, L576`), pre-spawn abort gate after `authorizeExecution` (`L440-442, L503-506`), synchronous `child` listener registration before post-spawn abort evaluation (`L811-927`), `pendingTreeKillOnSpawn` (`L664, L725, L818-823`), `hasExited()` (`L584-585`), `maybeSettleAfterTermination()` waiting for `winTaskkillPending` (`L647-656`), fail-closed `TERMINATION_FAILED` reporting (`L600-644, L708-717, L768-771`), and `cancelCommand` returning boolean transition status (`L940-944`). |
| `server/bridge/__tests__/executionEngine.test.ts` (`createMockChild`, Tests 28–38) | `L16-21, L1137-1736` | Added `MockChildHandle` / `createMockChild` test helper and 11 new tests (Tests 28–38) covering all 14 required pre-spawn abort, spawn/init race, natural exit vs cancellation, timeout vs cancellation, mocked Windows `taskkill` (success, non-zero exit, exit-128 race, async/sync errors), repeated cancellations, single-settlement, and zero-orphan grandchild termination scenarios. |

---

## 5. Evidence

### 5.1 Security & Lifecycle Matrix (Exact Paths, Lines, & Classification)

| Requirement / Check | Classification | File Path & Line Numbers | Observed Behavior & Verification |
|---|---|---|---|
| A.1–A.2 Already-aborted & pre-spawn `AbortSignal` prevent process creation | `VERIFIED` | `server/bridge/executionEngine.ts:325-395, 440-442, 503-506` | `executeCommand` rejects pre-aborted signals before `authorizeExecution` (Test 28, `executionEngine.test.ts:1167-1201`) and rejects post-approval / pre-spawn aborts before `spawnFn` (Test 29, `L1203-1238`). |
| A.3–A.7 Abort during `spawnFn` / initialization, listener registration & cleanup, spawn/cancel race | `VERIFIED` | `server/bridge/executionEngine.ts:333-338, 511-577, 664, 725, 811-927` | Listeners (`stdout`, `stderr`, `spawn`, `exit`, `error`, `close`) attach synchronously after `spawnFn` before checking `cancelRequested`; `pendingTreeKillOnSpawn` terminates on `'spawn'` if `pid` was initially `undefined`; `detachAbortListener()` executes on every return/settle path (Test 30, `L1240-1316`). |
| A (Note) Never rely only on `child.killed` for process exit | `VERIFIED` | `server/bridge/executionEngine.ts:584-585, 826-883` | `hasExited()` uses explicit `exited` event tracking (`exit`/`error`/`close`) plus `child.exitCode !== null \|\| child.signalCode !== null`; `child.killed` is never read anywhere in `executionEngine.ts`. |
| B.1–B.4 Windows `taskkill /PID <pid> /T /F` errors, non-zero exit, & already-exited race | `VERIFIED` (Mocked on Linux) / `UNVERIFIED` (Live Windows) | `server/bridge/executionEngine.ts:196-307, 662-722` | `runWindowsTaskkill` uses fixed args `['/PID', String(pid), '/T', '/F']` with `shell: false`; prevents premature `child.kill` race (Test 33, `L1422-1469`); fails closed on non-zero exit `1` with fallback `SIGKILL` (Test 34, `L1471-1517`); handles exit-`128` already-exited race cleanly (Test 35, `L1519-1557`); handles async `'error'` (`ENOENT`) and sync throw without unhandled crash (Test 36, `L1559-1631`). |
| B.5–B.9 Natural exit / timeout / duplicate cancellation races, fail-closed `TERMINATION_FAILED`, bounded settlement | `VERIFIED` | `server/bridge/executionEngine.ts:595-656, 747-779, 826-922, 940-944` | `requestTermination` ignores calls once `settled \|\| isTerminatingOrTerminal() \|\| hasExited()`; `hardDeadlineTimer` guarantees single settlement and fails closed with `TERMINATION_FAILED` if exit is unconfirmed or `taskkill` errored (Tests 31, 32, 37, `L1318-1420, L1633-1678`). |
| C. Deterministic `ProcessLifecycleState` transitions & no orphaned POSIX child processes | `VERIFIED` (POSIX Linux) / `UNVERIFIED` (Live Windows) | `server/bridge/executionEngine.ts:44-53, 314, 343-344, 399, 445, 508, 521, 601-605, 755-761, 815-890` | All 9 states transition deterministically; real POSIX process-group kill terminates child + grandchild on timeout (Test 8, `L282-341`) and `AbortSignal` cancellation (Test 38, `L1680-1736`) with `getActiveCommandCount() === 0`. |

---

## 6. Testing & Verification

| Check | Exact Command | Observed Result (`VERIFIED`) |
|---|---|---|
| **Focused Bridge Security Suite** | `npx tsx --test server/bridge/__tests__/executionEngine.test.ts` | Exit `0` — `# tests 38`, `# pass 38`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `duration_ms 2284.983373` |
| **Full Regression Suite** | `npm test` (`tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts`) | Exit `0` — `# tests 169`, `# pass 169`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `duration_ms 38002.383013` (`companion.test.ts`: 15, `distributedSecurity.test.ts`: 10, `distributedWebSocket.test.ts`: 94, `securityHardening.test.ts`: 12, `executionEngine.test.ts`: 38) |
| **TypeScript Verification** | `npm run lint` (`tsc --noEmit`) | Exit `0` — 0 TypeScript errors |
| **Production Build** | `npm run build` (`vite build`) | Exit `0` — `1693 modules transformed`, `✓ built in 1.30s`, PWA precache `21 entries (7193.65 KiB)` |
| **Workspace Verification** | `compile_applet` + `lint_applet` | Both succeeded with 0 errors |

*(Note: During intermediate verification, running `distributedWebSocket.test.ts` concurrently in a separate shell while `companion.test.ts` + `distributedSecurity.test.ts` + `securityHardening.test.ts` ran in parallel hit 1 timing/contention failure; running `distributedWebSocket.test.ts` independently passed `94/94`, and the full sequential `npm test` suite passed `169/169` cleanly.)*

---

## 7. Security & Regression Assessment

- **Strict Scope Preserved (`VERIFIED`):** Only `server/bridge/executionEngine.ts`, `server/bridge/__tests__/executionEngine.test.ts`, and this report were created/modified. `server/companion/**`, `server/bridge/types.ts`, `server/bridge/permissionValidator.ts`, `COMMAND_CATALOG`, `package.json`, auth/crypto, and database/config files remain untouched.
- **Fail-Closed Termination Posture (`VERIFIED`):** Unverified process exit (`!hasExited()` at hard deadline) and Windows `taskkill` execution or non-zero failures (excluding verified `not_found` already-exited races where the child exits) now settle fail-closed as `TERMINATION_FAILED` (`success: false`) instead of reporting clean cancellation/timeout.
- **All Existing Security Boundaries Intact (`VERIFIED`):** Missing `LocalApprovalProvider` fail-closed posture, mandatory `commandId` / `requestDigestSha256` binding, replay & expiry enforcement, `git_diff` pathspec confinement, `shell: false`, sanitized child env, UTF-8 output truncation, concurrency caps, and `server/companion/` zero-`child_process` isolation (Test 15) all pass without regression (`169/169`).

---

## 8. Known Limitations

1. **Live Windows Execution Remains `UNVERIFIED`:** The host environment is Linux (`x86_64` gVisor). Windows behavior in Tests 33–37 was verified using **`[MOCKED WINDOWS ON LINUX]`** (`platform: 'win32'` and `taskkillSpawnFn` mocks). The following still require live execution on the target Windows host (`D:\evo-ai-hologram-assistant`):
   - Real `taskkill.exe /PID <pid> /T /F` process-tree termination against multi-process Windows trees (including Job Object consideration if a parent exits before `taskkill` snapshots descendants).
   - Localized/non-English `taskkill.exe` error strings (currently checks `code === 128` as primary indicator alongside English `'not found'` / `'no running instance'` substrings).
   - Real Windows `npm` / `tsc` `.cmd` spawning under `shell: false` (Node.js Windows `EINVAL` handling for `.cmd` batch wrappers) and NTFS junction / reparse-point canonicalization.
2. **No Production `LocalApprovalProvider` Yet (`UNVERIFIED`):** Concrete interactive local approval UI/CLI integration remains deferred to Phase 3.
3. **In-Memory Active & Replay Tracking (`INFERENCE`):** `activeExecutions` and `LocalPermissionValidator` replay maps reside in process memory; an unexpected host crash/restart of the bridge process itself is outside intra-process `AbortSignal` management.

---

## 9. Acceptance Criteria

| Criterion | Status | Evidence |
|---|---|---|
| Pre-spawn cancellation is safe | **PASS** (`VERIFIED`) | `executionEngine.ts:325-395, 440-442, 503-506`; Tests 28, 29 |
| Cancellation and spawn races are handled | **PASS** (`VERIFIED`) | `executionEngine.ts:511-555, 664, 725, 814-824, 924-927`; Test 30 |
| Windows termination errors are handled deterministically | **PASS (Mocked) / UNVERIFIED (Live Win32)** | `executionEngine.ts:196-307, 662-722`; Mocked Tests 33–36 |
| Natural exit, timeout, and cancellation races are safe | **PASS** (`VERIFIED`) | `executionEngine.ts:584-593, 747-779, 826-922`; Tests 31, 32 |
| Execution settles exactly once | **PASS** (`VERIFIED`) | `executionEngine.ts:206, 595-645, 843-922`; Test 37 |
| No known orphan-process path remains within tested execution model | **PASS (Linux POSIX) / UNVERIFIED (Live Win32)** | `executionEngine.ts:179-194, 658-745`; Tests 8, 38 |
| Focused tests, full regression, TypeScript, and build pass | **PASS** (`VERIFIED`) | `38/38`, `169/169`, `0` TS errors, `vite build` exit `0` |
| Existing security boundaries remain intact | **PASS** (`VERIFIED`) | Companion zero-`child_process` & validator/engine tests all pass |

---

## 10. Final Verdict

**`PASS`** for **`EVO-GAI-LOCAL-001` Phase 2 Remediation 03** scope on Linux (with live Windows `taskkill.exe` / Win32 process-tree verification explicitly classified **`UNVERIFIED`** until executed on a real Windows host).

---

## 11. Next Step

Stop here and await owner review and authorization of `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-03-Report.md` before beginning any further remediation, live Windows verification, or **Phase 3 (Windows Local Bridge & Concrete `LocalApprovalProvider` integration)**.
