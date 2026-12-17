# EVO-GAI-LOCAL-001 — Phase 2 Final Security Acceptance Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-001` |
| **Phase / Gate** | Phase 2 — Final Security Acceptance Audit (Pre-Phase 3 Authorization Gate) |
| **Project** | EVO Hologram AI Agent |
| **Workspace Inspected** | `/app/applet` (target Windows mapping: `D:\evo-ai-hologram-assistant`) |
| **Host Environment** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux`, Node.js `v22.24.0`, npm `10.9.9` |
| **Audit Mode** | Read-Only Inspection & Verification (zero source, test, dependency, config, or schema modifications) |
| **Primary Targets Audited** | `server/bridge/types.ts`, `server/bridge/permissionValidator.ts`, `server/bridge/executionEngine.ts`, `server/bridge/__tests__/executionEngine.test.ts`, `server/companion/**`, `package.json`, `server.ts` |
| **Prior Reports Reviewed** | `reports/EVO-GAI-LOCAL-001-Phase-2-Final-Acceptance-Audit.md`, `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-01-Report.md`, `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-02-Report.md`, `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-03-Report.md` |
| **Report Artifact** | `reports/EVO-GAI-LOCAL-001-Phase-2-Final-Security-Acceptance-Report.md` |

---

## 2. Executive Summary

Direct source inspection and live command verification confirm that **Phase 2 Remediations 01, 02, and 03** successfully closed all four code-level security defects previously flagged in `reports/EVO-GAI-LOCAL-001-Phase-2-Final-Acceptance-Audit.md` on the Linux host runtime:

1. **Approval Binding & Replay Hardening (`VERIFIED`):** `LocalPermissionValidator.authorizeExecution` (`server/bridge/permissionValidator.ts:726-950`) enforces mandatory `commandId` matching (`L872-878`), mandatory 64-char lowercase hex SHA-256 `requestDigestSha256` matching via `crypto.timingSafeEqual` (`L880-902`), post-prompt expiration revalidation (`L809-870`), request mutation detection (`didRequestMutate` + post-approval `validateSyntaxAndPolicy` at `L905-929`), atomic single-use reservation of both `commandId` and `requestDigestSha256` (`L735-750`), and fail-closed rejection when `LocalApprovalProvider` is missing (`L770-776`).
2. **Path, Command & `git_diff` Confinement (`VERIFIED` on Linux / `UNVERIFIED` on Windows):** `COMMAND_CATALOG` (`server/bridge/types.ts:35-113`) strictly limits commands to 11 structured entries with zero shell, zero `node -e`, and zero PowerShell. `validateGitDiffPathspec` (`permissionValidator.ts:601-716`) blocks Git magic pathspecs (`:/`, `:!`, `:(top)`, `:(exclude)`), absolute/drive/UNC/backslash/traversal paths, and resolves existing, broken-symlink, and nonexistent-under-symlinked-parent pathspecs against `this.workspaceRealpath`, while automatically inserting `'--'` before positional pathspecs (`L589-592`).
3. **Process Execution Lifecycle (`VERIFIED` on Linux / `UNVERIFIED` on Windows):** `SecureExecutionEngine.executeCommand` (`server/bridge/executionEngine.ts:309-938`) prevents spawning on pre-aborted or during-auth aborted `AbortSignal`s, attaches child listeners synchronously before post-spawn abort evaluation, tracks real process exit via `hasExited()` (never relying on `child.killed`), enforces single settlement, captures UTF-8 output within `maxOutputBytes`, strips secrets via `buildSanitizedChildEnv` (`L55-96`), and reports `taskkill` errors/timeouts fail-closed as `TERMINATION_FAILED` (`L600-644, L708-717`).
4. **Companion Isolation & Verification Suite (`VERIFIED`):** `server/companion/` contains **zero** `child_process` imports or execution capabilities, Test 15 in `server/companion/__tests__/companion.test.ts:1173-1207` is active and passing, focused bridge tests pass **`38/38`**, the full regression suite passes **`169/169`**, `tsc --noEmit` passes with **0 errors**, and `vite build` succeeds cleanly.

**However, Phase 2 cannot be awarded an unconditional `PASS` and Phase 3 operational deployment remains gated on two classes of unresolved findings:**
- **Windows Runtime & `.cmd` Spawning Gap (`UNVERIFIED` + Windows Compatibility Defect):** All Windows tests (`Tests 33–37`) ran via Linux mocks (`[MOCKED WINDOWS ON LINUX]`). Furthermore, `executionEngine.ts:512` passes bare `'npm'` and `'tsc'` directly to `spawn(..., { shell: false })`, which on Node.js v22 for Windows fails with `EINVAL`/`ENOENT` because `npm.cmd` and `tsc.cmd` are batch wrappers—meaning `npm_version`, `npm_test`, `npm_lint`, `npm_build`, `tsc_check`, and `tsc_version` are **not yet verified or runnable on Windows** without safe `.cmd`/CLI resolution. Real `taskkill.exe`, NTFS junctions/reparse points, and `D:\evo-ai-hologram-assistant` workspace confinement remain **`UNVERIFIED`**.
- **Missing Phase 3 Production Components (`UNVERIFIED` / Not Implemented):** No production `LocalApprovalProvider` (UI/CLI), no Windows Local Bridge service/executable, no authenticated outbound WSS Bridge client, no `EXEC_COMMAND`/`EXEC_RESULT` transport in `server/companion/`, and no application-side function-call handler in `server.ts` / `server/liveDataEngine.ts` exist yet.

**Final Verdict:** **`CONDITIONAL PASS`** — Linux Phase 2 security controls are verified and regression-free; Phase 3 implementation may proceed **only** under a scoped gate that resolves Windows `.cmd` spawning, conducts live Windows host verification, and implements the production `LocalApprovalProvider` and Windows Bridge architecture before live operational use.

---

## 3. Initial Project State

Direct inspection of `/app/applet` at audit start established (`VERIFIED`):

- **Host & Toolchain:** Linux `x86_64` (`4.19.0-gvisor`), Node.js `v22.24.0`, npm `10.9.9`. No `.git` directory is present in `/app/applet`; no Windows OS or Win32 API is available on this host.
- **Bridge Module (`server/bridge/`):**
  - `server/bridge/types.ts` (235 lines)
  - `server/bridge/permissionValidator.ts` (952 lines)
  - `server/bridge/executionEngine.ts` (946 lines)
  - `server/bridge/__tests__/executionEngine.test.ts` (1,737 lines; 38 tests)
- **Companion Module (`server/companion/`):**
  - Implementation files: `auth.ts` (492 lines), `crypto.ts` (418 lines), `rateLimiter.ts` (96 lines), `relay.ts` (4,662 lines), `routes.ts` (294 lines), `store.ts` (6,191 lines), `types.ts` (750 lines).
  - Test files: `companion.test.ts` (15 tests), `distributedSecurity.test.ts` (10 tests), `distributedWebSocket.test.ts` (94 tests), `securityHardening.test.ts` (12 tests).
- **Test Discovery (`package.json:13`):** `"test": "tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts"`. `find . -name '*.test.*' -not -path './node_modules/*'` confirmed exactly those 5 test files exist repository-wide (169 tests total).
- **Report Anomaly Observed (`VERIFIED`):** `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-01-Report.md` (86 lines) actually contains the task prompt for *Phase 2 Remediation 02* rather than a Remediation 01 completion report; Remediation 01's actual code changes are still present and directly inspectable in `server/bridge/types.ts`, `server/bridge/permissionValidator.ts`, and `server/bridge/__tests__/executionEngine.test.ts` (Tests 15–22).

---

## 4. Implementation Details / Inspection Findings

### 4.1 Audit A — Approval Security (`server/bridge/permissionValidator.ts`, `server/bridge/types.ts`)

| # | Control / Requirement | Status | Exact Source & Line Numbers | Inspection Finding |
|---|---|---|---|---|
| A.1 | Mandatory `commandId` binding | **`PASS` (`VERIFIED`)** | `types.ts:143-151`; `permissionValidator.ts:302-308, 872-878` | `ExecCommandRequest.commandId` must match `/^[A-Za-z0-9._:-]{8,128}$/`. `LocalApprovalDecision` (`approved: true`) requires `typeof decision.commandId === 'string' && decision.commandId === syntax.commandId`, failing closed with `APPROVAL_BINDING_MISMATCH`. Verified by Test 15. |
| A.2 | Mandatory SHA-256 request digest binding | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:27, 880-889` | `decision.requestDigestSha256` must be a 64-char lowercase hex string matching `SHA256_HEX_REGEX` (`/^[0-9a-f]{64}$/`), failing closed with `APPROVAL_BINDING_MISMATCH`. Verified by Test 16. |
| A.3 | Timing-safe digest comparison | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:891-902` | Converts expected and provided hex digests to `Buffer.from(..., 'hex')`, checks equal byte length, and verifies via `crypto.timingSafeEqual(expectedDigestBuf, providedDigestBuf)`. |
| A.4 | Digest covers all security-sensitive command fields | **`PASS` (`VERIFIED`)** / Minor Note | `permissionValidator.ts:87-108, 401-410` | `computeCanonicalRequestDigest` hashes `{ commandId, commandKey, executable, baseArgs, riskTier, resolvedArgs, workspaceRoot: this.workspaceRealpath, workingDir }`. Note: `timeoutMs` is excluded from the digest and `LocalApprovalContext` (`types.ts:127-140`), though clamped `[50, 120_000]` in `executionEngine.ts:479` and checked by `didRequestMutate` (`L144`). |
| A.5 | Approval bound to canonical workspace | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:191, 408, 477, 789` | `workspaceRoot` in both `LocalApprovalContext` and the SHA-256 digest is `this.workspaceRealpath` (`fs.realpathSync(this.workspaceRoot)`), and `workingDir` is canonical `realTarget`. |
| A.6 | Approval bound to exact command | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:97-106, 783-796`; `executionEngine.test.ts:605-662` | `commandKey`, `executable`, `baseArgs`, `riskTier`, and `resolvedArgs` are frozen in `LocalApprovalContext` and bound into `requestDigestSha256`. Verified by Test 17. |
| A.7 | Approval expiry checked after async approval | **`PASS` (`VERIFIED`)** / Gap Note | `permissionValidator.ts:320-344, 778-781, 809-870` | Post-approval checks `postApprovalNowMs >= syntax.requestExpiresAtMs` (`REQUEST_EXPIRED`), `postApprovalNowMs >= approvalDeadlineMs` (`APPROVAL_EXPIRED`), `decision.expiresAt` (`APPROVAL_EXPIRED`), and `decision.decidedAt` ISO validity. Verified by Tests 18–19. **Note:** `request.sentAt` and `request.expiresAt` remain optional (`types.ts:121-122`); `decision.decidedAt` is only syntax-checked, not bounded relative to `requestedAt` (mitigated by `approvalDeadlineMs`). |
| A.8 | Request mutation during approval detected | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:110-164, 732, 905-929` | `captureRequestSnapshot` + `didRequestMutate` detect any in-memory property or `args` mutation (`REQUEST_MUTATED_AFTER_APPROVAL`). Re-running `validateSyntaxAndPolicy(request, { skipReplayCheck: true })` and comparing canonical fields also detects workspace symlink changes occurring while awaiting approval. Verified by Test 22. |
| A.9 | Approval consumed exactly once | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:178-181, 251-272, 735-750, 946-949` | `reserveCommandId` and `reserveApprovalDigest` atomically insert into `inFlightCommandIds` / `seenCommandIds` and `inFlightApprovalDigests` / `consumedApprovalDigests` prior to `await approvalProvider.requestApproval`. Digest reuse fails with `APPROVAL_REPLAY_REJECTED`. |
| A.10 | Duplicate command IDs rejected | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:227-249, 310-316, 735-741` | Concurrent or sequential duplicate `commandId` values are rejected with `DUPLICATE_COMMAND_ID`. Verified by Tests 7, 20, 21. |
| A.11 | Replay protection effective | **`CONDITIONAL PASS` (`VERIFIED` in-process / `INFERENCE` restart gap)** | `permissionValidator.ts:178-181, 204-225, 320-344` | Effective within a single process lifetime (`replayTtlMs = 15m`, `maxReplayEntries = 10_000`). **Known Gap:** Maps are volatile in-memory only (cleared on bridge restart) and evict oldest entries FIFO when hitting `maxReplayEntries`; because `sentAt`/`expiresAt` are optional on `ExecCommandRequest`, requests omitting them are not protected across bridge restarts. |
| A.12 | Missing production `LocalApprovalProvider` fails closed | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:753-776` | When `this.approvalProvider` is undefined, returns `LOCAL_APPROVAL_PROVIDER_REQUIRED` (default `allowReadOnlyWithoutPrompt = false`). Verified by Test 1. |

**Concurrency, TOCTOU & Mutability Assessment (`Audit A`):**
- **Concurrency Races (`PASS`):** `reserveCommandId` and `reserveApprovalDigest` run synchronously before `await`, blocking concurrent identical `commandId` or digest execution (`Test 21`).
- **Mutable References (`PASS`):** `LocalApprovalContext`, `baseArgs`, and `resolvedArgs` are `Object.freeze(...)`-protected (`L783-796`); `ValidatedExecutionPlan` clones `resolvedArgs` (`L935`) and `SecureExecutionEngine` executes strictly from `plan` (only reading `request.timeoutMs`, which is clamped `[50, 120_000]`).
- **TOCTOU (`INFERENCE`):** Post-approval revalidation (`L913-929`) closes prompt-window symlink swaps; an inherent microsecond OS-level race remains between `authorizeExecution` returning `plan` and `spawn(..., { cwd: plan.workingDir })` if an external process swaps a directory outside Node.js.

---

### 4.2 Audit B — Path & Command Security (`server/bridge/permissionValidator.ts`, `server/bridge/types.ts`)

| # | Control / Requirement | Status | Exact Source & Line Numbers | Inspection Finding |
|---|---|---|---|---|
| B.1 | Strict command catalog enforcement | **`PASS` (`VERIFIED`)** | `types.ts:10-113`; `permissionValidator.ts:346-357` | `Object.prototype.hasOwnProperty.call(COMMAND_CATALOG, request.commandKey)` restricts execution to 11 keys across `npm`, `git`, `tsc`, `node`, blocking prototype keys (`toString`, etc.) with `UNKNOWN_COMMAND_KEY`. Verified by Test 4. |
| B.2 | No arbitrary shell execution | **`PASS` (`VERIFIED`)** | `executionEngine.ts:514`; `permissionValidator.ts:28-30, 373-385` | `shell: false` on all spawns; `CONTROL_CHAR_REGEX` (`[\x00-\x1F\x7F]`) and `DANGEROUS_SHELL_META_REGEX` (`[;&|`$<>^(){}[\]\\"'*?~]`) run on all `extraArgs` before command-specific validation. |
| B.3 | No arbitrary `node -e` | **`PASS` (`VERIFIED`)** | `types.ts:106-112`; `permissionValidator.ts:492-501` | `node_version` fixes `baseArgs: ['--version']` and rejects any `extraArgs` (`DISALLOWED_ARGUMENT` / `DANGEROUS_SHELL_META_REJECTED`). Verified by Test 5. |
| B.4 | No unrestricted PowerShell execution | **`PASS` (`VERIFIED`)** | `types.ts:10, 35-113` | `powershell`, `pwsh`, `cmd`, `bash`, and `sh` are absent from `AllowedExecutable` and `COMMAND_CATALOG`. Verified by Test 4. |
| B.5 | Workspace canonical path confinement | **`PASS` (`VERIFIED` on Linux / `UNVERIFIED` on Windows)** | `permissionValidator.ts:72-85, 187-191, 443-478, 641-715` | `isPathWithinBase` normalizes with `path.resolve` (lowercasing on `win32`) and enforces equality or trailing `path.sep`. **Windows Caveat:** Uses `fs.realpathSync` rather than `fs.realpathSync.native` (`GetFinalPathNameByHandleW`), which may not canonicalize Windows 8.3 short paths (`PROGRA~1`), `subst` drives, or non-standard reparse points. |
| B.6 | Existing symlink containment | **`PASS` (`VERIFIED` on Linux)** | `permissionValidator.ts:452-467, 650-670` | Both `validateWorkingDirectory` and `validateGitDiffPathspec` resolve existing targets via `fs.realpathSync` and reject escapes outside `this.workspaceRealpath` with `SYMLINK_ESCAPE_REJECTED`. Verified by Tests 6, 25. Note: `validateWorkingDirectory` (`L460`) does not wrap `realpathSync` in `try/catch`, creating a minor unhandled-error risk if `workingDir` disappears between `L452` and `L460`. |
| B.7 | Broken symlink handling | **`PASS` (`VERIFIED` on Linux)** | `permissionValidator.ts:452, 650-661, 675-686` | `validateWorkingDirectory` rejects broken symlinks via `!fs.existsSync(resolved)` (`INVALID_WORKING_DIRECTORY`). `validateGitDiffPathspec` uses `fs.lstatSync(..., { throwIfNoEntry: false })`, catches `fs.realpathSync` failure, and fails closed with `SYMLINK_ESCAPE_REJECTED`. Verified by Test 25. |
| B.8 | Nonexistent path with symlinked parent handling | **`PASS` (`VERIFIED` on Linux)** | `permissionValidator.ts:673-715` | Walks upward via `path.dirname` to nearest existing ancestor (`lstatSync`), verifies `fs.realpathSync(current)` is within `this.workspaceRealpath`, and projects `path.resolve(realAncestor, relativeTail)` back into `this.workspaceRealpath`. Verified by Tests 25, 27. |
| B.9 | Git magic pathspec rejection | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:30, 379, 612-618` | Rejects `arg.startsWith(':') || arg.includes(':')` (`:/`, `:!/`, `:!`) and parenthesized forms `:(top)`, `:(exclude)` via `DANGEROUS_SHELL_META_REGEX`. Verified by Test 23. |
| B.10 | Absolute, UNC, drive-letter, and traversal rejection | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:29, 376, 619-639` | Cross-platform checks reject `/^[A-Za-z]:/`, `/^(\\\\|\/\/)/`, `\`, `path.posix.isAbsolute`, `path.win32.isAbsolute`, and `PATH_TRAVERSAL_REGEX` (`..`). Verified by Test 24. |
| B.11 | Git option injection prevention | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:39-59, 503-611` | `git_status`, `git_rev_parse`, and `git_log` strictly allowlist flags (`-n` bounded `1..50`). `git_diff` restricts flags to `ALLOWED_GIT_DIFF_FLAGS` prior to `--` or pathspecs, automatically prepends `'--'` before positional pathspecs (`L589-592`), and rejects `-`-prefixed args thereafter (`L605`). Verified by Tests 5, 14, 26. |
| B.12 | npm command restrictions | **`PASS` (`VERIFIED`)** | `types.ts:36-63`; `permissionValidator.ts:486-501` | `npm_version`, `npm_test`, `npm_lint`, `npm_build` permit zero extra arguments, blocking `--script-shell`, `--prefix`, etc. Verified by Test 5. |
| B.13 | Command argument validation | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:36-37, 360-386, 480-599` | Enforces `Array.isArray`, `MAX_ARGS_COUNT = 12`, `MAX_ARG_LENGTH = 512`, string types, control char / traversal / meta checks, and per-command allowlists. |
| B.14 | Working-directory validation | **`PASS` (`VERIFIED` on Linux)** | `permissionValidator.ts:426-478` | Defaults to `this.workspaceRealpath`; rejects empty, non-string, traversal, outside-workspace, nonexistent, symlink-escaping, and non-directory targets. |
| B.15 | Environment variable sanitization | **`PASS` (`VERIFIED`)** | `executionEngine.ts:55-96, 517` | `buildSanitizedChildEnv` copies only the 28-key `SAFE_ENV_KEYS` allowlist; strips `GEMINI_API_KEY`, `EVO_COMPANION_*`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `NODE_OPTIONS`, `GIT_*`, `NPM_CONFIG_*`, etc. Verified by Test 11. |

---

### 4.3 Audit C — Process Execution Security (`server/bridge/executionEngine.ts`)

| # | Control / Requirement | Status | Exact Source & Line Numbers | Inspection Finding |
|---|---|---|---|---|
| C.1 | Pre-aborted `AbortSignal` prevents process creation | **`PASS` (`VERIFIED`)** | `executionEngine.ts:325, 384-395` | Checks `cancelRequested` before `authorizeExecution` and re-checks immediately after registering `{ once: true }` listener. Verified by Test 28. |
| C.2 | Abort during authorization prevents spawning | **`PASS` (`VERIFIED`)** | `executionEngine.ts:397, 440-442, 503-506` | Re-checks `cancelRequested \|\| signal?.aborted` after `await authorizeExecution` and immediately before `SPAWNING`. Verified by Test 29. |
| C.3 | Abort during spawn initialization handled | **`PASS` (`VERIFIED`)** | `executionEngine.ts:510-555, 663-671, 724-732, 814-824, 924-927` | Listeners register synchronously before post-spawn abort check (`L924`). If `pid` is not yet assigned when abort fires, `pendingTreeKillOnSpawn` triggers `executeTreeTermination()` inside `child.once('spawn')`. Verified by Test 30. |
| C.4 | Child event listeners registered safely | **`PASS` (`VERIFIED`)** | `executionEngine.ts:811-922` | `stdout`, `stderr`, `spawn`, `exit`, `error`, and `close` are attached synchronously immediately after `this.spawnFn` with no intervening `await`. |
| C.5 | Abort listeners cleaned up | **`PASS` (`VERIFIED`)** | `executionEngine.ts:333-338, 345, 400, 446, 522, 576` | `detachAbortListener()` executes across pre-spawn cancellation, auth denial, concurrency rejection, spawn catch, and `cleanupExecution()`. |
| C.6 | Natural exit and cancellation races safe | **`PASS` (`VERIFIED`)** | `executionEngine.ts:584-593, 752, 826-833, 880-922` | `hasExited()` checks `exited \|\| child.exitCode !== null \|\| child.signalCode !== null`. Natural exit before cancel blocks `cancelCommand`; cancel before natural exit preserves `USER_CANCELLATION`. Verified by Test 31. |
| C.7 | Timeout and manual cancellation races safe | **`PASS` (`VERIFIED`)** | `executionEngine.ts:747-779, 933-936` | `isTerminatingOrTerminal()` prevents double termination and clears `timeoutTimer`. Verified by Test 32. |
| C.8 | Duplicate termination prevented | **`PASS` (`VERIFIED`)** | `executionEngine.ts:501, 659, 752, 940-944` | Guarded by `isTerminatingOrTerminal()` and `processTreeSignalStarted`. Subsequent `cancelCommand` calls return `false`. Verified by Test 37. |
| C.9 | Execution settles exactly once | **`PASS` (`VERIFIED`)** | `executionEngine.ts:206, 595-645, 843-845, 888-890` | Protected by `settled` flags in both `executeCommand` and `runWindowsTaskkill`. Verified by Test 37. |
| C.10 | Process termination failure reported honestly | **`PASS` (`VERIFIED` Linux/Mocked)** | `executionEngine.ts:196-307, 600-644, 708-717, 765-773` | Sync throws, async `error` events, timeouts (`killGraceMs`), and non-zero `taskkill` exits (excluding exit `128` / `not found`) set `terminationFailureDetail` and settle fail-closed with `TERMINATION_FAILED` (`success: false`). Verified by Mocked Tests 34, 36. |
| C.11 | Process-tree termination bounded | **`PASS` (`VERIFIED`)** | `executionEngine.ts:144-147, 292-305, 736-744, 763-775` | `killGraceMs` bounded `[50, 10_000]` ms (default 2,000ms); `hardDeadlineTimer` bounded at `killGraceMs + 1_000`. |
| C.12 | Output capture limits enforced | **`PASS` (`VERIFIED`)** | `executionEngine.ts:136-139, 791-809` | `maxOutputBytes` bounded `[1024, 524288]` (default 64 KiB); UTF-8 byte lengths capped across combined `stdout + stderr` with `truncated` flag. Verified by Test 10. *(Minor note: splitting a multi-byte UTF-8 character at an arbitrary byte cap can yield U+FFFD replacement bytes on decode.)* |
| C.13 | Execution timeout enforced | **`PASS` (`VERIFIED`)** | `executionEngine.ts:479, 933-936` | `timeoutMs` clamped `[50, 120_000]` ms (default 30,000ms); triggers `EXECUTION_TIMEOUT` tree kill. Verified by Test 8. |
| C.14 | Concurrency limits enforced | **`PASS` (`VERIFIED`)** | `executionEngine.ts:140-143, 444-477` | `maxConcurrentCommands` clamped `[1, 16]` (default 4); rejects excess requests with `CONCURRENCY_LIMIT_EXCEEDED`. Verified by Test 12. |
| C.15 | No known orphan-process path within tested platform model | **`PASS` (Linux POSIX) / `UNVERIFIED` (Windows)** | `executionEngine.ts:179-194, 516, 658-745` | POSIX `detached: true` + `process.kill(-pid, 'SIGTERM'/'SIGKILL')` reaps children and grandchildren on timeout (Test 8) and `AbortSignal` (Test 38). Windows process-tree termination without Job Objects is unverified on real Win32. |

**Windows-Specific Process Findings (`executionEngine.ts`):**
- **`.cmd` Wrapper Spawning Compatibility Defect (`VERIFIED` Code Gap / `UNVERIFIED` Runtime):** `executionEngine.ts:512` calls `this.spawnFn(plan.executable, plan.resolvedArgs, { shell: false, ... })` with bare `'npm'` and `'tsc'`. On Node.js 22 for Windows (post-CVE-2024-27980), `child_process.spawn` with `shell: false` cannot execute `.cmd` batch wrappers (`npm.cmd`, `tsc.cmd`), throwing `EINVAL` or `ENOENT`.
- **Mocked Windows `taskkill` Tests (`Tests 33–37`):** All 5 Windows termination tests ran with `platform: 'win32'` and injected `taskkillSpawnFn` mocks on Linux. Live `taskkill.exe` behavior—including localized non-English error messages when `code !== 128`, `System32\taskkill.exe` vs `cwd` binary resolution, and parent-exits-before-snapshot races without a Windows Job Object—remains **`UNVERIFIED`**.

---

### 4.4 Audit D — Companion Security Isolation (`server/companion/**`)

| # | Requirement | Status | Exact Source & Line Numbers | Inspection Finding |
|---|---|---|---|---|
| D.1 | Zero `child_process` capability in Companion | **`PASS` (`VERIFIED`)** | `server/companion/*.ts` (grep verified) | `grep -rnE 'child_process\|execSync\|execFile\|spawn\(' server/companion/` returned **0 matches** in all 7 implementation files (`auth.ts`, `crypto.ts`, `rateLimiter.ts`, `relay.ts`, `routes.ts`, `store.ts`, `types.ts`). |
| D.2 | Test 15 enforces isolation boundary | **`PASS` (`VERIFIED`)** | `server/companion/__tests__/companion.test.ts:1173-1207` | Active, non-skipped test asserting `/ws/live` isolation and `!content.includes('child_process')` across every `.ts` file in `server/companion/`. |
| D.3 | Auth & cryptographic controls intact | **`PASS` (`VERIFIED`)** | `auth.ts:38-492`; `crypto.ts:8-418` | Constant-time `scrypt` password/credential verification, HMAC-SHA256 cookies, Origin + CSRF checks, persistent session revocation, ephemeral X25519 + HKDF-SHA256 + AES-256-GCM credential sealing all intact. |
| D.4 | Replay protection intact | **`PASS` (`VERIFIED`)** | `relay.ts:2768-2777, 2884-2923` | Keyed HMAC-SHA256 `registerMessageReplayAtomically` with `±5m` clock skew and pre-replay auth/rate gating intact. |
| D.5 | Device auth & lease/fencing intact | **`PASS` (`VERIFIED`)** | `relay.ts:498-769, 1904-2134, 3084-3390` | Monotonic `fencingToken`, instance `registrationGeneration`, atomic revocation (`revokeDeviceAtomicallyWithEvent`), and field-only heartbeats intact. |
| D.6 | Rate limits & capability boundaries intact | **`PASS` (`VERIFIED`)** | `types.ts:40-48`; `relay.ts:80-86, 2501-2532, 2721-2765` | `ALLOWED_COMPANION_CAPABILITIES` remains locked to `['connection_status']`; `INCOMING_TYPES` allows only pairing/hello/heartbeat/status; all distributed rate limits active. |
| D.7 | No unintended bridge privilege in Companion routes | **`PASS` (`VERIFIED`)** | `routes.ts:55-290`; `server.ts:554-569` | Only auth, status, pairing-code, approve/reject, and revoke routes exist. Zero imports of `server/bridge/` exist in `server/companion/` or `server.ts`. |

---

### 4.5 Audit E — Cross-Module Integration

Tracing `Request → Permission Validator → Approval Binding → Execution Engine → Process Lifecycle → Execution Result`:
- **Consistent Request Identity & Canonical Workspace (`VERIFIED`):** `LocalPermissionValidator` canonicalizes `this.workspaceRealpath` and `workingDir`, hashes the full canonical command into `requestDigestSha256`, and outputs an immutable `ValidatedExecutionPlan`. `SecureExecutionEngine` spawns strictly from `plan` (`executionEngine.ts:438, 512-519`) and never uses raw `request.commandKey`, `request.args`, or `request.workingDir` at spawn time.
- **No Unbound Approval or Cancellation Bypass (`VERIFIED`):** Approval cannot be detached from `commandId` or `requestDigestSha256`. Cancellation (`AbortSignal`) is checked prior to `authorizeExecution`, post-authorization, and post-spawn, and cannot skip validation.
- **Honest Failure Propagation (`VERIFIED`):** Only `code === 0` on a non-cancelled, non-timed-out `'close'` event yields `success: true` (`executionEngine.ts:892`). All validation errors, cancellations, timeouts, spawn errors, and termination failures return `success: false` with structured `error` codes and audit logs.
- **Cross-Module Integration Gaps Identified (`VERIFIED`):**
  1. `server/bridge/` is completely standalone and **not integrated** into `server.ts`, `server/companion/`, `server/liveDataEngine.ts`, or any Windows client runtime yet (expected Phase 3 boundary, blocking end-to-end execution).
  2. `ExecCommandRequest.sentAt` and `expiresAt` are optional (`permissionValidator.ts:320, 335`) and replay caches are non-persistent across restarts.
  3. Windows `.cmd` wrapper spawning (`npm`, `tsc`) with `shell: false` in `executionEngine.ts:512` is incompatible with Node.js v22 on Windows.

---

### 4.6 Audit G — Windows Readiness & Phase 3 Readiness Assessment

| Assessment Item | Classification | Findings & Required Live Windows Verification |
|---|---|---|
| 1. Real Windows `taskkill.exe` execution | **`UNVERIFIED`** | Tested only via Linux `taskkillSpawnFn` mocks (`Tests 33–37`). Must test live `taskkill.exe /PID <pid> /T /F` on Windows, verify localized Windows exit outputs/codes (`128` vs non-English strings), and consider explicit `%SystemRoot%\System32\taskkill.exe` path resolution. |
| 2. Windows process-tree termination | **`UNVERIFIED`** | Without a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), if a parent exits before `taskkill /T` snapshots descendants, child processes may survive. Must test live Windows multi-process trees. |
| 3. Windows `.cmd` wrapper execution | **`FAIL` (Compatibility Gap) / `UNVERIFIED` (Runtime)** | `spawn('npm', ..., { shell: false })` and `spawn('tsc', ..., { shell: false })` fail on Node.js 22 on Windows (`EINVAL`/`ENOENT` for `.cmd` batch scripts). Must resolve safely (e.g., invoking `node.exe` with `npm-cli.js` / `tsc.js`) and test live on Windows. |
| 4. NTFS symlink & junction behavior | **`UNVERIFIED`** | Test 6 & Test 25 skip symlink creation if `fs.symlinkSync` throws on unprivileged Windows, and no `mklink /J` NTFS junction or reparse-point test exists. Must test junctions and `fs.realpathSync.native` vs `fs.realpathSync` on Windows. |
| 5. Windows canonical path behavior | **`UNVERIFIED`** | Drive-letter case normalization (`isPathWithinBase`), 8.3 short paths, and `\\?\` extended-length paths are untested on live Win32. |
| 6. Actual `D:\evo-ai-hologram-assistant` confinement | **`UNVERIFIED`** | Must run `LocalPermissionValidator` and real `git_diff` / `git_status` against `D:\evo-ai-hologram-assistant` on the target Windows machine. |
| 7. Windows cancellation & timeout behavior | **`UNVERIFIED`** | Must verify `AbortSignal`, `cancelCommand(id)`, and `timeoutMs` cleanup against live Windows `node.exe`, `git.exe`, and `npm` processes. |

**Phase 3 Missing Production Components (`VERIFIED` Not Implemented):**
- **Production `LocalApprovalProvider`:** No local interactive UI/CLI approval prompt exists (`server/bridge/types.ts:162-166` is an interface only; grep confirms only test mocks in `executionEngine.test.ts:28-51`). Because no provider is wired, end-to-end trusted user interaction is **`UNVERIFIED`** (while missing provider safely fails closed).
- **Windows Local Bridge (`UNVERIFIED` / Proposed Only):** None of the following exist in the codebase yet:
  - Windows Local Bridge executable/service.
  - Authenticated outbound WSS client (`PAIR_REQUEST` / `DEVICE_HELLO` client implementation).
  - Secure pairing & credential storage client on Windows.
  - Trusted application-side function-call handler (`server/liveDataEngine.ts` / `server.ts`).
  - Structured `EXEC_COMMAND` / `EXEC_RESULT` transport in `server/companion/types.ts` & `relay.ts` (`ALLOWED_COMPANION_CAPABILITIES` remains `['connection_status']`).
  - Result delivery back to the active EVO conversation.

---

## 5. Evidence

### 5.1 Repository-Wide Isolation & Symbol Verification (`VERIFIED`)
- **Companion `child_process` scan:** `grep -rnE 'child_process|execSync|execFile|spawn\(' server/companion/` → Exit `0`; matched only `server/companion/__tests__/companion.test.ts:1173, 1191, 1199, 1201`.
- **`LocalApprovalProvider` & `EXEC_COMMAND` scan:** `grep -rnE 'LocalApprovalProvider|SecureExecutionEngine|LocalPermissionValidator|exec_command|exec_result' server/ src/ server.ts` → matched **only** `server/bridge/{types.ts,permissionValidator.ts,executionEngine.ts,__tests__/executionEngine.test.ts}`. Zero matches in `server.ts`, `server/companion/`, `server/liveDataEngine.ts`, or `src/`.
- **Test completeness scan:** `find . -name '*.test.*' -not -path './node_modules/*'` → exactly 5 test files (`companion.test.ts`, `distributedSecurity.test.ts`, `distributedWebSocket.test.ts`, `securityHardening.test.ts`, `executionEngine.test.ts`), all included in `package.json:13`.
- **Dependency audit (`bun audit`, read-only):** Exit `1` — 8 pre-existing advisories in unrelated frontend/document packages (`xlsx@0.18.5`, `pptxgenjs > image-size@1.2.1`, `vite-plugin-pwa > workbox-build > glob@11.1.0 / minimatch`); 0 advisories in `server/bridge/` or `server/companion/`.

---

## 6. Testing & Verification

All commands below were executed sequentially against the unmodified current workspace on Linux (`x86_64`, Node `v22.24.0`):

| Check | Exact Command | Exit Code | Counts & Actual Output (`VERIFIED`) |
|---|---|---|---|
| **Focused Bridge Security Tests** | `npx tsx --test server/bridge/__tests__/executionEngine.test.ts` | `0` | `# tests 38`, `# pass 38`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `# todo 0`, `duration_ms 1904.190369` |
| **Companion Core Suite (incl. Test 15)** | `npx tsx --test server/companion/__tests__/companion.test.ts` | `0` | `# tests 15`, `# pass 15`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `# todo 0`, `duration_ms 3274.94073` |
| **Full Companion + Bridge Regression Suite** | `npm test` (`tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts`) | `0` | `# tests 169`, `# pass 169`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `# todo 0`, `duration_ms 39440.31179` |
| **TypeScript Verification** | `npm run lint` (`tsc --noEmit`) | `0` | `0` TypeScript errors |
| **Production Build** | `npm run build` (`vite build`) | `0` | `✓ 1693 modules transformed`, `✓ built in 1.14s`, `PWA v2.0.0 mode generateSW`, `precache 21 entries (7193.65 KiB)` |

---

## 7. Security & Regression Assessment

- **Linux Security & Isolation (`PASS` — `VERIFIED`):** All Phase 2 Remediations (01, 02, 03) function cohesively across `types.ts`, `permissionValidator.ts`, and `executionEngine.ts`. Model/cloud payloads cannot self-approve, approval binding is timing-safe and single-use, `git_diff` pathspecs are canonically confined, arbitrary `node -e` / shell / PowerShell execution is blocked, secrets are stripped from child environments, and `AbortSignal` / timeout / error races settle deterministically.
- **Companion Zero-Regression Boundary (`PASS` — `VERIFIED`):** All 131 Companion tests pass with zero modifications or exclusions. Test 15 actively enforces zero `child_process` inside `server/companion/`.
- **Windows & End-to-End Integration Gap (`CONDITIONAL`):** Unit and mocked tests pass 100% on Linux, but live Windows runtime behavior (especially Node 22 `.cmd` spawning for `npm`/`tsc` with `shell: false`, `taskkill.exe`, and NTFS junctions) and all Phase 3 runtime components remain unbuilt/unverified.

---

## 8. Known Limitations

1. **No Live Windows Execution Environment (`UNVERIFIED`):** Host is Linux gVisor `x86_64`. Windows Tests 33–37 are mocked; real Win32 `taskkill.exe`, Job Objects, localized `taskkill` messages, NTFS junctions (`mklink /J`), 8.3 short paths, and `D:\evo-ai-hologram-assistant` workspace testing have not run on Windows.
2. **Windows `.cmd` Wrapper Spawning (`npm`, `tsc`) with `shell: false`:** `executionEngine.ts:512` passes bare `'npm'` and `'tsc'` to `spawn(..., { shell: false })`, which fails on Node.js 22 on Windows where `npm.cmd` and `tsc.cmd` are batch wrappers.
3. **No Production `LocalApprovalProvider` (`UNVERIFIED`):** Only the TypeScript interface and test mocks exist; missing provider fails closed (`LOCAL_APPROVAL_PROVIDER_REQUIRED`).
4. **No Windows Local Bridge Runtime or Cloud-Bridge Wiring:** Bridge service executable, WSS client, `EXEC_COMMAND`/`EXEC_RESULT` relay protocol, and EVO tool-handler integration do not exist yet.
5. **In-Memory Replay State & Optional Request Timestamps:** `seenCommandIds` and `consumedApprovalDigests` are volatile (not persisted across process restarts, FIFO-bounded at 10,000), and `sentAt` / `expiresAt` on `ExecCommandRequest` remain optional.
6. **Minor Code Observations:** `validateWorkingDirectory` (`permissionValidator.ts:460`) calls `fs.realpathSync` without `try/catch` (unlike `validateGitDiffPathspec`); `taskkill` is invoked by bare name (`executionEngine.ts:229`) rather than `%SystemRoot%\System32\taskkill.exe`; pre-existing `bun audit` shows 8 advisories in unrelated frontend/document packages (`xlsx`, `pptxgenjs`, `vite-plugin-pwa`).

---

## 9. Acceptance Criteria

| Criterion | Status | Evidence |
|---|---|---|
| Mandatory `commandId`, timing-safe SHA-256 digest binding, expiry, mutation detection, single-use & fail-closed missing provider | **`PASS` (`VERIFIED`)** | `permissionValidator.ts:241-272, 726-950`; Tests 1–3, 7, 15–22 |
| Strict `COMMAND_CATALOG`, zero shell / `node -e` / PowerShell, workspace & `git_diff` canonical confinement | **`PASS` (`VERIFIED` on Linux)** | `types.ts:10-113`; `permissionValidator.ts:28-59, 426-716`; Tests 4–6, 14, 23–27 |
| Pre-spawn/init `AbortSignal`, single settlement, bounded tree-kill, UTF-8 truncation, env stripping, concurrency limits | **`PASS` (`VERIFIED` Linux / Mocked Win32)** | `executionEngine.ts:55-96, 179-944`; Tests 8–13, 28–38 |
| Companion zero-`child_process` isolation, Test 15 active, auth/crypto/replay/fencing/rate-limits intact | **`PASS` (`VERIFIED`)** | `server/companion/*.ts`; `companion.test.ts:1173-1207`; `131/131` Companion tests pass |
| Focused Bridge, full regression, TypeScript, and production build pass | **`PASS` (`VERIFIED`)** | `38/38`, `169/169`, `tsc --noEmit` 0 errors, `vite build` exit `0` |
| Live Windows execution (`taskkill.exe`, `.cmd` wrappers, NTFS junctions, `D:\` workspace) | **`UNVERIFIED`** (`.cmd` compatibility gap identified) | Linux host only; `executionEngine.ts:512` passes bare `'npm'`/`'tsc'` with `shell: false` |
| Production `LocalApprovalProvider` & Windows Local Bridge components | **`UNVERIFIED` / Not Implemented** (Phase 3 scope) | Only `LocalApprovalProvider` interface (`types.ts:162-166`) and test mocks exist |

---

## 10. Final Verdict

### **`CONDITIONAL PASS`**

Phase 2 security controls across `server/bridge/` and `server/companion/` are **acceptable and verified on Linux** (`38/38` Bridge tests, `169/169` total regression tests, `0` TypeScript errors, clean `vite build`, zero `child_process` in `server/companion/`), with all Remediation 01, 02, and 03 security requirements implemented and verified on the Linux test host.

**Phase 3 readiness status:** **CONDITIONALLY BLOCKED FOR LIVE PRODUCTION USE** until the following prerequisites are satisfied:
1. Resolve Windows `.cmd` spawning (`npm`, `tsc`) safely without `shell: true` (e.g., invoking `node.exe` on `npm-cli.js` / `tsc.js`) and resolve `%SystemRoot%\System32\taskkill.exe` explicitly.
2. Execute the Bridge test suite plus live `taskkill.exe`, NTFS junction, `D:\evo-ai-hologram-assistant` confinement, and `npm_test`/`tsc_check` tests on the real Windows host.
3. Implement and security-verify the concrete production `LocalApprovalProvider` (trusted local user prompt) and Windows Local Bridge components in Phase 3 (alongside optional persistent replay / mandatory request timestamps).

---

## 11. Next Step

STOP HERE. Present `reports/EVO-GAI-LOCAL-001-Phase-2-Final-Security-Acceptance-Report.md` to the owner and await explicit authorization before:
- Addressing Windows `.cmd` / `System32\taskkill.exe` / optional timestamp hardening,
- Executing live verification on `D:\evo-ai-hologram-assistant` (Windows), or
- Beginning **Phase 3** (Production `LocalApprovalProvider`, Windows Local Bridge service, and EVO conversation tool integration).
