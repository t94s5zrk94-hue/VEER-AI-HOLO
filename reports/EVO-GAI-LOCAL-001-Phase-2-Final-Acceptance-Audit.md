# EVO-GAI-LOCAL-001 — Phase 2 Final Acceptance Audit Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-001` |
| **Phase / Gate** | Phase 2 Final Acceptance Audit (Pre-Phase 3 Authorization Gate) |
| **Workspace Inspected** | `/app/applet` (mapped to target Windows path `D:\evo-ai-hologram-assistant`) |
| **Mode** | Read-Only Security & Regression Inspection (zero source code modifications; Phase 3 not started) |
| **Files in Scope** | `server/bridge/types.ts`, `server/bridge/permissionValidator.ts`, `server/bridge/executionEngine.ts`, `server/bridge/__tests__/executionEngine.test.ts`, `server/companion/__tests__/companion.test.ts`, `package.json` |
| **Report Output** | `reports/EVO-GAI-LOCAL-001-Phase-2-Final-Acceptance-Audit.md` (`D:\evo-ai-hologram-assistant\reports\EVO-GAI-LOCAL-001-Phase-2-Final-Acceptance-Audit.md`) |

---

## 2. Executive Summary

Independent code inspection and test execution across all six scoped files confirm that the Phase 2 remediation architecture substantially hardens local execution isolation, restores the `server/companion/` zero-`child_process` boundary, blocks `node -e` / raw shell / dangerous npm & git flags, and preserves all 145 automated tests (`tsc --noEmit` clean, `npm test` 145/145 passing).

However, **four substantive verification gaps and code-level security defects prevent an unconditional `PASS` prior to Phase 3**:

1. **No Production `LocalApprovalProvider` Exists (`UNVERIFIED`):** `server/bridge/types.ts:148-152` defines `LocalApprovalProvider` only as an interface, and only in-memory test mocks exist in `server/bridge/__tests__/executionEngine.test.ts:26-49, 86-94`. Trusted local UI/CLI interaction and provider-side one-time/expiry guarantees are `UNVERIFIED`.
2. **Optional Approval Binding & Unchecked Post-Prompt Expiry (`VERIFIED` Defect):** `LocalPermissionValidator.authorizeExecution` (`server/bridge/permissionValidator.ts:574-584`) skips `commandId` and `requestDigestSha256` verification if a `LocalApprovalProvider` omits those optional fields (`undefined`), and never re-checks `request.expiresAt` or `decision.decidedAt` after the asynchronous `requestApproval()` prompt resolves (`permissionValidator.ts:557-600`).
3. **`git_diff` Pathspec Containment Gaps (`VERIFIED` Defect):** `permissionValidator.ts:471-489` does not block Git magic pathspecs (`:/...`), skips `fs.realpathSync` when `fs.existsSync(resolvedSpec)` is `false` (broken symlinks or nonexistent paths under a symlinked subdirectory), and checks `resolvedSpec` (derived from `workspaceRealpath`) against `this.workspaceRoot` at `L472` (breaking valid pathspecs if `workspaceRoot` itself contains a symlink).
4. **Windows Process Termination & Lifecycle Edge Cases (`UNVERIFIED` on Windows + `VERIFIED` Code Defect):** Live Windows `taskkill /PID <pid> /T /F`, NTFS junctions/reparse points, and Windows `.cmd` spawning (`npm` under `shell: false`) were not executed on Windows (host is Linux). Additionally, `executionEngine.ts:485-491` checks `if (signal.aborted)` *after* `spawnFn()` (`L321`) and returns before attaching `child` `'exit'`/`'error'`/`'close'` listeners (`L516-607`), and `spawn('taskkill', ...)` (`L158`) lacks an `'error'` listener and races with immediate `child.kill(signal)` (`L169`).

**Final Verdict:** **`CONDITIONAL PASS`** — Phase 2 boundary isolation and core command allowlisting are verified, but **Phase 3 authorization is conditioned on remediating the verified binding, pathspec, expiry, and abort-lifecycle defects and completing live Windows verification alongside a concrete local `LocalApprovalProvider`.**

---

## 3. Initial Project State

Inspection of the workspace directly (without relying on prior completion reports) established the following state:

- **Host Runtime (`VERIFIED`):** Linux `x86_64 GNU/Linux` running Node.js with `tsx`, `typescript` (`tsc --noEmit`), and `npm`. No Windows host or Win32 kernel API is present in this environment.
- **Bridge Module (`server/bridge/` — `VERIFIED`):** Contains `types.ts` (218 lines), `permissionValidator.ts` (603 lines), `executionEngine.ts` (618 lines), and `__tests__/executionEngine.test.ts` (530 lines).
- **Companion Module (`server/companion/` — `VERIFIED`):** Contains 7 implementation files (`auth.ts`, `crypto.ts`, `rateLimiter.ts`, `relay.ts`, `routes.ts`, `store.ts`, `types.ts`) and 4 test files (`companion.test.ts`, `distributedSecurity.test.ts`, `distributedWebSocket.test.ts`, `securityHardening.test.ts`). No `executionEngine.ts` exists inside `server/companion/`.
- **Test Configuration (`package.json` — `VERIFIED`):** `scripts.test` (`L13`) runs `tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts`. A repository-wide search for `*.test.*` confirmed exactly 5 test files exist and all 5 are executed.

---

## 4. Implementation Details / Inspection Findings

### A. Local Approval Provider

| Requirement | Classification | Findings & Code Behavior |
|---|---|---|
| Production implementation exists? | `VERIFIED` (Interface + test mocks only) | `LocalApprovalProvider` (`server/bridge/types.ts:148-152`) is purely a TypeScript interface (`requestApproval(context): Promise<LocalApprovalDecision> \| LocalApprovalDecision`). Repo-wide `grep` confirms **no concrete implementation exists** outside test helpers `makeApprovingProvider`, `makeDenyingProvider`, and `mismatchedProvider` (`server/bridge/__tests__/executionEngine.test.ts:26-49, 86-94`). |
| Approval originates from trusted local user interaction | `UNVERIFIED` | Because no production `LocalApprovalProvider` exists, user-prompt origin, UI/OS modal separation, and immunity to automated/remote approval depend entirely on Phase 3 wiring. Note: `permissionValidator.ts:552` passes `request.reason.slice(0, 240)` into `LocalApprovalContext.reason`, which Phase 3 UIs must treat as untrusted display text. |
| Gemini cannot grant its own approval | `VERIFIED` (Validator boundary) / `UNVERIFIED` (End-to-end) | `ExecCommandRequest` (`types.ts:115-125`) defines no `approved` field, and `LocalPermissionValidator.authorizeExecution` (`permissionValidator.ts:503-601`) never reads `request.approved` or `request.approvedBy`. Missing `approvalProvider` fails closed with `LOCAL_APPROVAL_PROVIDER_REQUIRED` (`L535-541`), unless `allowReadOnlyWithoutPrompt: true` is configured for `read_only` commands (`L518-533`). Executable scripts (`npm_test`, `npm_lint`, `npm_build`, `tsc_check`) always require `LocalApprovalProvider`. |
| Approval binds exact command and arguments | `VERIFIED` (Partial — **Gap Identified**) | `computeCanonicalRequestDigest` (`permissionValidator.ts:84-99`) hashes `{ commandId, commandKey, executable, resolvedArgs, workingDir }` using SHA-256 (`timeoutMs` is excluded from the digest, though clamped `[50, 120_000]` in `executionEngine.ts:307`). **Critical Gap:** In `types.ts:143-144`, `commandId?: string` and `requestDigestSha256?: string` on `LocalApprovalDecision` are optional, and `permissionValidator.ts:574-584` only rejects when `decision.commandId !== undefined && ...` or `decision.requestDigestSha256 !== undefined && ...`. Returning `{ approved: true }` without those fields silently bypasses binding verification. |
| Approval is one-time and expires | `VERIFIED` (Validator) / `UNVERIFIED` (Provider + **Gap Identified**) | `authorizeExecution` invokes `this.approvalProvider.requestApproval(context)` directly per request rather than accepting external approval tokens, and burns `commandId` atomically beforehand via `reserveCommandId` (`permissionValidator.ts:510`). **Gaps:** (1) `request.sentAt` and `request.expiresAt` (`types.ts:121-122`, `permissionValidator.ts:205-227`) are both optional; requests omitting both have no timestamp skew or expiry check. (2) `request.expiresAt` is NOT re-checked after `await this.approvalProvider.requestApproval(context)` (`L557-600`), nor is `decision.decidedAt` (`types.ts:142`) ever validated. |
| Approval cannot be replayed | `VERIFIED` (In-memory) / `INFERENCE` (Restart/Provider) | `seenCommandIds` (`permissionValidator.ts:112, 131-162`) reserves `commandId` for `replayTtlMs` (default 15 min) before awaiting approval and does not unreserve on denial. **Gap:** `seenCommandIds` is non-persistent (lost on process restart) and evicts oldest entries FIFO when reaching `maxReplayEntries` (10,000, `L137-141`). If a request omits `sentAt`/`expiresAt`, replay across process restarts is not blocked at the validator layer. |
| Missing approval infrastructure fails closed | `VERIFIED` | `permissionValidator.ts:535-541` returns `LOCAL_APPROVAL_PROVIDER_REQUIRED` when `this.approvalProvider` is undefined (except `read_only` commands when `allowReadOnlyWithoutPrompt === true`). Thrown errors (`L556-564`) and non-`true` `approved` (`L566-572`) return `APPROVAL_DENIED`. |

---

### B. Windows Process Termination

| Requirement | Classification | Findings & Code Behavior |
|---|---|---|
| `taskkill` invoked using fixed executable and structured arguments | `VERIFIED` (Code) / `UNVERIFIED` (Runtime on Windows) | `executionEngine.ts:155-167` checks `process.platform === 'win32'` and `typeof pid === 'number' && pid > 0`, then invokes `spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })`. Note: `'taskkill'` relies on `PATH` resolution rather than `%SystemRoot%\System32\taskkill.exe`, and `killer` (`L158-163`) lacks an `'error'` event handler if `taskkill` fails to launch asynchronously. |
| No shell interpolation is possible | `VERIFIED` | `executionEngine.ts:159` and `L323` explicitly set `shell: false`; arguments are passed as string arrays with `String(pid)` after numeric type check (`L156`). |
| Timeout and cancellation both terminate descendants | `VERIFIED` (POSIX Linux) / `UNVERIFIED` (Windows) | `timeoutTimer` (`L481-483`), `AbortSignal` (`L470-472, L485-491`), and `cancelCommand(id)` (`L476-478, L611-616`) all route to `triggerTermination()` -> `terminateAndEscalate()` (`L437-455`), which calls `sendProcessTreeSignal(child, 'SIGTERM')` immediately and schedules `SIGKILL` after `killGraceMs` (`L440-447`) tracked via real `exited` state (`L516-522, L567-572`), plus a `hardDeadlineTimer` (`killGraceMs + 1_000`, `L448-454`). On POSIX, `process.kill(-pid, signal)` with `detached: true` (`L178, L325`) kills the process group (verified in Test 8 on Linux). On Windows, `taskkill /T /F` has **not** been executed on Windows (`UNVERIFIED`). |
| Child processes cannot survive execution cleanup | `INFERENCE` (Gaps Identified) / `UNVERIFIED` (Windows) | **Gap 1 (Late AbortSignal Ordering):** In `executionEngine.ts:321` vs `L485-491`, `this.spawnFn(...)` runs *before* checking `if (signal.aborted)`. If `signal` aborts during `await this.validator.authorizeExecution(request)` (`L236`), the engine still spawns the child, calls `onAbort()` (`L487`), and returns at `L488` *before* registering `child.once('exit')`, `child.once('error')`, and `child.once('close')` (`L516-607`), risking unhandled child `'error'` events and delaying settlement until `hardDeadlineTimer`. **Gap 2 (Windows `taskkill` vs `child.kill` Race):** On Windows (`L158-169`), `spawn('taskkill', ...)` is asynchronous and immediately followed by `child.kill(signal)`. If `child` exits before `taskkill` snapshots the process tree, `taskkill /PID <pid> /T` can fail to find the parent PID and leave descendants orphaned without a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). **Gap 3 (Windows `npm.cmd`):** `spawn('npm', ..., { shell: false })` on modern Node.js on Windows fails with `EINVAL` for `.cmd` batch wrappers unless resolved appropriately (`UNVERIFIED` on Windows). |

---

### C. Workspace Security

| Requirement | Classification | Findings & Code Behavior |
|---|---|---|
| Canonical path handling | `VERIFIED` | `permissionValidator.ts:69-82` (`normalizePathForCompare`, `isPathWithinBase`) resolves via `path.resolve`, lowercases on `win32`, and requires exact equality or trailing `path.sep` prefix. Constructor (`L118-122`) verifies directory existence and caches `this.workspaceRealpath = fs.realpathSync(this.workspaceRoot)`. |
| Symlink handling | `VERIFIED` (for `workingDir`) / `VERIFIED` (Gap in `git_diff`) | `validateWorkingDirectory` (`L304-356`) blocks `..` (`L28, L313`), verifies `isPathWithinBase(this.workspaceRoot, resolved)` (`L322`), calls `fs.realpathSync(resolved)` (`L338`), and enforces `isPathWithinBase(this.workspaceRealpath, realTarget)` (`L339`), returning `SYMLINK_ESCAPE_REJECTED` on escape (tested in Test 6 on Linux). **TOCTOU Note:** `validateWorkingDirectory` runs prior to `await approvalProvider.requestApproval`, leaving a window before `spawn` where a local symlink swap would not be re-checked. |
| Windows junction / reparse-point risks | `UNVERIFIED` (Windows) | `fs.realpathSync` in Node.js/libuv resolves standard NTFS directory junctions (`IO_REPARSE_TAG_MOUNT_POINT`) and symlinks (`IO_REPARSE_TAG_SYMLINK`), though non-symlink NTFS reparse points (cloud-file placeholders, custom volume mount points, `subst` drives) are more reliably canonicalized by `fs.realpathSync.native` (`GetFinalPathNameByHandleW`). Test 6 (`executionEngine.test.ts:194-200`) skips symlink verification when `fs.symlinkSync` throws on unprivileged Windows, and no NTFS junction test exists. |
| Workspace root enforcement | `VERIFIED` | `workingDir` defaults to `this.workspaceRealpath` (`L307-309`) and rejects out-of-workspace paths (`WORKING_DIRECTORY_OUTSIDE_WORKSPACE`, `L321-328`). |
| Git pathspec validation & unresolved escape paths | `VERIFIED` (**Unresolved Gaps Found**) | `validateCommandArguments` for `git_diff` (`L440-493`) blocks `-` prefixes (`L460`), `path.isAbsolute` (`L460`), `..` (`L259`), and `\` (`L29, L262`). **Three unresolved issues identified:** (1) **Git magic pathspecs (`:/...`):** `:` and `/` are not blocked by `DANGEROUS_SHELL_META_REGEX` (`L29`), and `path.isAbsolute(':/foo')` is `false`. If `workspaceRoot` is a subdirectory of a parent git repository, `git diff -- :/outside/file` escapes `workspaceRoot` within that repository. (2) **Nonexistent / broken-symlink pathspecs:** `L479` checks `if (fs.existsSync(resolvedSpec))` before `fs.realpathSync(resolvedSpec)`. If `escape-link` is a symlink pointing outside the workspace and `arg` is `escape-link/nonexistent` (e.g., deleted file) or `escape-link` is a broken symlink, `existsSync` returns `false` and `realpathSync` is skipped. (3) **`workspaceRoot` vs `workspaceRealpath` mismatch (`L472`):** `resolvedSpec` is resolved from `workingDir` (`this.workspaceRealpath`), but `L472` checks `isPathWithinBase(this.workspaceRoot, resolvedSpec)`. If `workspaceRoot` itself traverses a symlink (`workspaceRoot !== workspaceRealpath`), all `git_diff` pathspecs falsely fail with `PATH_TRAVERSAL_REJECTED`. (4) Positional args without `--` (e.g., `HEAD`) are accepted by `git_diff` (`L459-490`) as tree-ishes rather than rejecting non-pathspecs before `--`. |

---

### D. Command Security

| Requirement | Classification | Findings & Code Behavior |
|---|---|---|
| No arbitrary `node` execution | `VERIFIED` | `COMMAND_CATALOG` (`types.ts:106-112`) exposes only `node_version` (`['--version']`), and `permissionValidator.ts:364-379` rejects any `extraArgs` (`DISALLOWED_ARGUMENT`). `node -e` is blocked (Test 5, `executionEngine.test.ts:142-158`). |
| No unrestricted PowerShell | `VERIFIED` | `AllowedExecutable` (`types.ts:10`) permits only `'npm' \| 'git' \| 'tsc' \| 'node'`. `permissionValidator.ts:231` enforces `Object.prototype.hasOwnProperty.call(COMMAND_CATALOG, request.commandKey)`, rejecting `powershell`, `cmd`, `bash`, and prototype keys with `UNKNOWN_COMMAND_KEY` (Test 4, `executionEngine.test.ts:121-134`). `shell: false` is set on all `spawn` calls (`executionEngine.ts:323`). |
| No arbitrary executable paths | `VERIFIED` (Request) / `INFERENCE` (Windows `CreateProcessW` note) | `ExecCommandRequest` cannot supply an executable path; `executable` is taken exclusively from `COMMAND_CATALOG` (`permissionValidator.ts:240, 296`). Note: `executionEngine.ts:321` passes bare executable names (`'npm'`, `'git'`, `'tsc'`, `'node'`), which on Windows `CreateProcessW` searches the parent process's application directory and current directory before `PATH`. |
| No dangerous `npm` flags | `VERIFIED` | `npm_version`, `npm_test`, `npm_lint`, `npm_build` (`types.ts:36-63`) accept zero extra arguments (`permissionValidator.ts:364-379`), blocking `--script-shell`, `--prefix`, `--userconfig`, etc. (Test 5, `executionEngine.test.ts:159-166`). |
| No arbitrary Git output paths | `VERIFIED` | `git_status`, `git_rev_parse`, `git_log`, and `git_diff` strictly allowlist read-only flags (`permissionValidator.ts:37-57, 381-493`), blocking `--output`, `--ext-diff`, `--exec`, `--upload-pack`, `-c`, `--git-dir`, `--work-tree`, and `--no-index` (Test 5, `executionEngine.test.ts:168-175`). |
| No external file access through arguments | `VERIFIED` (Non-`git_diff`) / `CONDITIONAL` (`git_diff` gaps) | All commands except `git_diff` forbid file/path arguments entirely. For `git_diff`, `../` and absolute paths are blocked, but Git `:/...` magic pathspecs and nonexistent paths beneath symlinked directories remain unmitigated as detailed in Section 4.C. |

---

### E. Regression Protection

| Requirement | Classification | Findings & Code Behavior |
|---|---|---|
| Companion contains no `child_process` imports | `VERIFIED` | Direct `grep` across `server/companion/` (`auth.ts`, `crypto.ts`, `rateLimiter.ts`, `relay.ts`, `routes.ts`, `store.ts`, `types.ts`) found **zero** references to `child_process`, `spawn(`, `execSync`, or `execFile` in implementation files. Only `server/companion/__tests__/companion.test.ts:1173-1202` references `'child_process'` as the assertion string in Test 15. |
| Test 15 is active and not bypassed | `VERIFIED` | `server/companion/__tests__/companion.test.ts:1173-1207` contains no `skip`, `todo`, or filename exclusion (`if (file === 'executionEngine.ts') continue` is absent). Lines `1192-1203` iterate all `.ts` files in `server/companion` and assert `content.includes('child_process') === false`. |
| Existing authentication, pairing, replay protection, and revocation tests remain intact | `VERIFIED` | `companion.test.ts` Tests 1–14 (`L247-1167`) plus `distributedSecurity.test.ts` (10 tests), `distributedWebSocket.test.ts` (94 tests), and `securityHardening.test.ts` (12 tests) are all present, unmodified to bypass checks, and pass (131/131 companion tests + 14/14 bridge tests = 145/145). |
| `package.json` changes did not exclude tests from the full suite | `VERIFIED` | `package.json:13` defines `"test": "tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts"`. `find . -name '*.test.*' -not -path './node_modules/*'` confirmed only those 5 test files exist in the entire repository. |

---

## 5. Evidence

### 5.1 Code & Static Inspection Evidence (`VERIFIED`)
- **Interface-only Approval Provider:** `server/bridge/types.ts:139-152` (`LocalApprovalDecision`, `LocalApprovalProvider`); repo-wide `grep` (`LocalApprovalProvider`) matched only `types.ts`, `permissionValidator.ts`, `executionEngine.ts`, and `executionEngine.test.ts:26-49, 86-94`.
- **Optional Binding & Post-Prompt Expiry Gaps:** `server/bridge/types.ts:121-122, 139-146`; `server/bridge/permissionValidator.ts:205-227, 557-584`.
- **Command Allowlist & `node -e` / `npm` / `git` Flag Restrictions:** `server/bridge/types.ts:10-113`; `server/bridge/permissionValidator.ts:29, 37-57, 229-269, 364-493`.
- **Workspace & `git_diff` Pathspec Validation:** `server/bridge/permissionValidator.ts:69-82, 118-122, 304-356, 471-489`.
- **Process-Tree Signal, Windows `taskkill`, Env Sanitization, & Abort Ordering:** `server/bridge/executionEngine.ts:42-83, 153-189, 205-234, 321-328, 437-491, 516-616`.
- **Companion Isolation & Test Suite Scope:** `server/companion/__tests__/companion.test.ts:1173-1207`; `package.json:12-13`.

### 5.2 Executed Verification Commands (`VERIFIED` on Linux; Windows `UNVERIFIED`)

| Check | Exact Command | Observed Result |
|---|---|---|
| **Full Test Suite** | `npm test` (`tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts`) | Exit `0` — `# tests 145`, `# pass 145`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `duration_ms 37110.53` |
| **Bridge Security Suite** | `npx tsx --test server/bridge/__tests__/executionEngine.test.ts` | Exit `0` — `# tests 14`, `# pass 14`, `# fail 0`, `duration_ms 1454.56` |
| **Companion Core Suite** | `npx tsx --test server/companion/__tests__/companion.test.ts` | Exit `0` — `# tests 15`, `# pass 15`, `# fail 0`, `duration_ms 3449.34` (Test 15 active & passing) |
| **TypeScript Type Check** | `npm run lint` (`tsc --noEmit`) | Exit `0` — 0 TypeScript errors |
| **Companion `child_process` Scan** | `grep -rnE 'child_process\|execSync\|execFile\|spawn\(' server/companion/` | Exit `0` — 0 matches in implementation files; matched only `companion.test.ts:1173, 1191, 1199, 1201` |
| **Test Discovery Completeness** | `find . -name '*.test.*' -not -path './node_modules/*'` | 5 files total (`companion.test.ts`: 15, `distributedSecurity.test.ts`: 10, `distributedWebSocket.test.ts`: 94, `securityHardening.test.ts`: 12, `executionEngine.test.ts`: 14) |
| **Dependency Audit (Read-Only)** | `bun audit` | 8 pre-existing advisories in frontend/export dependencies (`xlsx`, `pptxgenjs > image-size`, `vite-plugin-pwa > workbox-build > glob/minimatch`); 0 bridge/companion-specific runtime advisories |
| **Live Windows Verification** | Not available (`uname -a` -> `Linux x86_64`) | **`UNVERIFIED`** — Windows `taskkill /T /F`, NTFS junctions, `npm.cmd`, and `LocalApprovalProvider` UI/CLI untested on Windows |

---

## 6. Testing & Verification

- **Bridge Tests (`executionEngine.test.ts`, 14/14 passing):** Verify missing `LocalApprovalProvider` fail-closed behavior (Test 1), ignoring untrusted `approved: true` (Tests 1–2), mismatch rejection when binding fields are supplied (Test 3), invalid IDs / unknown / prototype keys (Test 4), `node -e` / `--script-shell` / `--output` / shell meta blocking (Test 5), `../` and Linux symlink escape rejection (Test 6), replay & skew/expiry (Test 7), POSIX process-group `SIGTERM` -> `SIGKILL` grandchild kill (Test 8), `AbortSignal` & `cancelCommand()` (Test 9), UTF-8 byte truncation (Test 10), env secret stripping (Test 11), concurrency cap (Test 12), real `node_version`/`npm_version` + immutable audit logs (Test 13), and `git_log`/`git_diff` basics (Test 14).
- **Coverage Gaps Confirmed:** No tests currently assert (a) rejection when `LocalApprovalDecision.commandId` or `requestDigestSha256` is omitted (`undefined`), (b) post-prompt `expiresAt` expiration, (c) `git_diff` with `:/...` magic or nonexistent path under a symlinked directory, (d) `signal` aborting during async `authorizeExecution()`, or (e) Windows `taskkill /T /F` / junction / `npm.cmd` execution.

---

## 7. Security & Regression Assessment

- **Regression Protection (`PASS`):** Companion cloud relay isolation (`server/companion/`) is completely intact. Test 15 is active and enforcing zero `child_process` references. All 131 companion security tests (pairing, auth, CSRF, rate limiting, replay protection, revocation, heartbeat masking, distributed lease fencing, proxy trust) pass without modification or exclusion.
- **Bridge Security Posture (`CONDITIONAL`):** The architectural boundary (`COMMAND_CATALOG` allowlist, `shell: false`, sanitized child env, fail-closed missing provider, `commandId` atomic reservation, POSIX process-group termination) is sound, but requires closing the four verified implementation gaps (mandatory decision binding, post-approval expiry re-check, `git_diff` magic/parent-realpath containment, and pre-spawn abort check + `taskkill` error/race hardening) and implementing + testing the Phase 3 `LocalApprovalProvider` and Windows execution path before Phase 3 can be authorized for production use.

---

## 8. Known Limitations

1. **No Windows Execution Environment:** Host environment is Linux `x86_64`; all Win32-specific behaviors (`taskkill /PID <pid> /T /F`, Windows Job Objects, NTFS junctions/reparse points, `CreateProcessW` executable resolution, and `npm.cmd` execution under `shell: false`) remain `UNVERIFIED` at runtime.
2. **No Concrete `LocalApprovalProvider`:** Only the TypeScript interface and test mocks exist; local user confirmation UX, anti-spoofing, and interactive timeout/cancellation remain `UNVERIFIED` until implemented in Phase 3.
3. **In-Memory Replay Map Scope:** `seenCommandIds` (`permissionValidator.ts:112`) is non-persistent across bridge restarts, and `sentAt`/`expiresAt` are optional on `ExecCommandRequest`.
4. **Pre-Existing `bun audit` Findings:** 8 advisories exist in unrelated client/document dependencies (`xlsx`, `pptxgenjs`, `vite-plugin-pwa`); out of scope for Phase 2 bridge changes, noted for future dependency maintenance.

---

## 9. Acceptance Criteria

| Acceptance Gate | Status | Notes |
|---|---|---|
| Companion `child_process` isolation & Test 15 restored | **PASS** | Verified zero `child_process` in `server/companion/`; Test 15 active and passing. |
| Full test suite & TypeScript check pass with no exclusions | **PASS** | `npm test` 145/145 passing; `npm run lint` 0 errors; all 5 test files included in `package.json`. |
| Arbitrary `node -e`, PowerShell, dangerous `npm`/`git` flags blocked | **PASS** | Verified via `COMMAND_CATALOG` + `validateCommandArguments` + Tests 4–5. |
| Local approval architecture enforces mandatory binding & expiry | **CONDITIONAL / GAP** | Missing provider fails closed, but `LocalApprovalProvider` is interface-only, binding fields are optional (`L574-584`), and post-prompt expiry is unchecked. |
| Workspace & `git_diff` pathspec confinement airtight | **CONDITIONAL / GAP** | `workingDir` symlink containment verified on Linux; `git_diff` allows `:/...` magic, skips `realpathSync` on nonexistent symlinked paths, and mismatches `workspaceRoot` vs `workspaceRealpath`. |
| Windows process-tree termination & cleanup verified | **UNVERIFIED / GAP** | Structured `taskkill` args verified statically (`shell: false`), but unexecuted on Windows and affected by late `AbortSignal` listener ordering (`L486`) and `taskkill`/`child.kill` race. |

---

## 10. Final Verdict

**`CONDITIONAL PASS`**

Phase 2 core isolation, command allowlisting, and regression protection pass all static and Linux test gates (`145/145` tests passing, `0` lint errors, zero `child_process` in `server/companion/`). However, **Phase 3 execution integration MUST NOT be authorized for operational use until the following conditions are satisfied:**

1. **Mandatory Approval Binding & Expiry Enforcement:** Require non-empty matching `commandId` and `requestDigestSha256` on `LocalApprovalDecision` (failing closed when omitted), require `sentAt` + `expiresAt` on `ExecCommandRequest`, and re-verify `expiresAt` after `await approvalProvider.requestApproval()`.
2. **Tighten `git_diff` Pathspec & Root Containment:** Reject Git magic pathspecs (such as `:/` or `:(`), require `--` before pathspecs, canonicalize existing ancestor directories with `fs.realpathSync.native` when target paths do not exist, and compare `resolvedSpec` against `this.workspaceRealpath` consistently.
3. **Fix Pre-Spawn `AbortSignal` & `taskkill` Hardening:** Check `signal.aborted` before calling `spawnFn()` (`executionEngine.ts:321`), attach an `'error'` listener to `spawn('taskkill', ...)`, wait or sequence `taskkill /T /F` before `child.kill()` (or adopt Windows Job Objects), and resolve Windows `.cmd` execution (`npm.cmd`) safely.
4. **Implement & Verify Concrete `LocalApprovalProvider` + Live Windows Tests:** Supply the real local interactive `LocalApprovalProvider` and run the full test suite—including NTFS junction escape, `npm_test`, and `taskkill /T /F` process-tree cleanup—on a real Windows host.

---

## 11. Next Step

Await owner review of this audit report. Upon owner authorization, address the four remediation conditions above and execute live Windows verification before proceeding to **Phase 3 (Windows Local Bridge & Concrete `LocalApprovalProvider` integration)**.
