# EVO-GAI-LOCAL-001 — Phase 2 Remediation 04 Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-001` — Phase 2 Windows Compatibility Remediation 04 |
| **Title** | Secure Windows Process Execution & Taskkill Resolution |
| **Active Workspace Inspected & Modified** | `/app/applet` *(non-Git directory; parity with Windows path `D:\evo-ai-hologram-assistant` is **`UNVERIFIED`** from this Linux host)* |
| **Host OS & Runtime** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux`, Node.js `v22.24.0`, npm `10.9.9`, TypeScript `7.0.2` |
| **Authorized Modified Files** | `server/bridge/executionEngine.ts`, `server/bridge/__tests__/executionEngine.test.ts` |
| **Untouched Files Verified** | `server/bridge/types.ts`, `server/bridge/permissionValidator.ts`, `server/companion/*`, `package.json` |
| **New Report Artifact** | `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-04-Report.md` |

---

## 2. Executive Summary

Windows Compatibility Remediation 04 has been implemented within the strictly authorized scope (`server/bridge/executionEngine.ts` and `server/bridge/__tests__/executionEngine.test.ts`), preserving all Remediation 01–03 security controls and `shell: false` execution semantics:

1. **Defect A Remediated — Secure `npm` / `tsc` / `node` Execution Without `.cmd` Wrappers (`VERIFIED` on Linux / `MOCKED` for Win32 / `UNVERIFIED` on live Windows):**
   - `SecureExecutionEngine.executeCommand` (`server/bridge/executionEngine.ts:910-917`) no longer passes bare `'npm'` or `'tsc'` to `spawn(..., { shell: false })`.
   - `resolveExecutionTarget` (`L464-499`) resolves `'node'` via `resolveTrustedNodeExecutable()` (`L244-277`, canonicalizing `this.nodeExecPath` defaulting to `process.execPath`), resolves `'npm'` to `[nodeExec, npm-cli.js, ...resolvedArgs]` via `resolveNpmCliEntrypoint()` (`L368-398`), and resolves `'tsc'` to `[nodeExec, tsc.js, ...resolvedArgs]` via `resolveTscCliEntrypoint()` (`L400-462`).
   - All resolved entry points are validated for non-traversal, canonical containment (`isPathWithinBase`), regular file status (`statSync(...).isFile()`), exact expected filename (`npm-cli.js` / `tsc.js`), and zero reliance on `ExecCommandRequest` fields or PATH `.cmd` wrappers.
2. **Defect B Remediated — Deterministic `%SystemRoot%\System32\taskkill.exe` Resolution (`VERIFIED` logic / `MOCKED` for Win32 / `UNVERIFIED` on live Windows):**
   - `runWindowsTaskkill` (`server/bridge/executionEngine.ts:589-699`) no longer passes bare `'taskkill'` (`PATH`-dependent).
   - `resolveWindowsTaskkillExecutable()` (`L501-587`) deterministically resolves `%SystemRoot%\System32\taskkill.exe` from trusted host environment (`SystemRoot` / `SYSTEMROOT`), rejects missing/relative/UNC/traversal/conflicting/non-directory `SystemRoot`, rejects missing/non-file/symlink-escaped `System32` and `taskkill.exe`, enforces zero `PATH` fallback, preserves `shell: false` and separated argument array `['/PID', String(pid), '/T', '/F']`, and preserves fail-closed `TERMINATION_FAILED` + fallback `SIGKILL` behavior.
3. **Verification Summary (`VERIFIED` on Linux):**
   - Bridge test suite: **58/58 PASS** (Tests 1–38 retained and passing, plus 20 new tests 39–58 covering Group A & Group B; Tests 33–37 updated only to provide a mocked `SystemRoot`/`System32/taskkill.exe` fixture and assert resolved `taskkill.exe` instead of bare `'taskkill'`).
   - Companion test suite: **15/15 PASS** (Companion Test 15 active; zero `child_process` references in `server/companion/*.ts`).
   - Full regression (`npm test`): **189/189 PASS**.
   - TypeScript (`npm run lint` / `tsc --noEmit`): **0 errors** (exit `0`).
   - Production build (`npm run build` / `vite build`): **PASS** (exit `0`).
   - Because this container is Linux, Win32-specific branches were verified via `MOCKED` fixtures (`[MOCKED WINDOWS ON LINUX]`); live Windows runtime verification remains **`UNVERIFIED`**, yielding a **`CONDITIONAL PASS`** verdict.

---

## 3. Initial Project State

Recorded prior to any Remediation 04 edits in `/app/applet` (`VERIFIED`):

1. **Workspace Identity:** `/app/applet` (non-Git directory; `git status` failed with `fatal: not a git repository (or any of the parent directories): .git`).
2. **Windows Parity:** Mapping between `/app/applet` and `D:\evo-ai-hologram-assistant` is **`UNVERIFIED`** from this Linux host.
3. **Toolchain Layout Observed (`VERIFIED`):**
   - `node`: `/usr/local/bin/node` (`v22.24.0`, regular executable)
   - `npm`: `/usr/local/lib/node_modules/npm/bin/npm-cli.js` (`10.9.9`; `npm.cmd` also inspected in same `bin/` directory)
   - `tsc`: local project dependency `node_modules/typescript/lib/tsc.js` (`7.0.2`, invoked by `node_modules/typescript/bin/tsc`; `tsc` was not installed globally on `PATH`)
   - `git`: `/usr/bin/git`
4. **Initial File Sizes, Line Counts (`wc -l` newlines / `view_file` lines), & SHA-256 Hashes (`VERIFIED`):**

| File Path | Initial Bytes | Initial Lines (`wc -l` / `view_file`) | Initial SHA-256 Digest |
|---|---:|---:|---|
| `server/bridge/types.ts` | `6,031` | `234` / `235` | `00cc5c29b1f8843d5d9070112ac1745acab9b2168c9b9c7b1568e0647995e02d` |
| `server/bridge/permissionValidator.ts` | `32,396` | `951` / `952` | `e8aeaec6bbce9c9ca7faebc2fdb619a8c1ede053df6f0b24fc0b97f994cebe84` |
| `server/bridge/executionEngine.ts` | `28,996` | `945` / `946` | `a0c07b5699009d0e4cb10868e090b3c5f40a831aad9bd8eef32813b09b8f4b0a` |
| `server/bridge/__tests__/executionEngine.test.ts` | `58,917` | `1,736` / `1,737` | `b4061b071d93c94faf7a34468856b2c260330237aa31af5f0cd8a61ae4b67d53` |
| `server/companion/__tests__/companion.test.ts` | `40,966` | `1,207` / `1,208` | `f62bbfcbf78ff63b528b276b2f67691c344eed96eba143ae8749ca99f62fbc66` |
| `package.json` | `1,334` | `50` / `51` | `f4a29bd9ba594c72931ac0e5426cbd5ff18d320f6d7d0ea254eefeff1acf7b6a` |

---

## 4. Implementation Details / Inspection Findings

### 4.1 Defect A — Secure `npm` / `tsc` / `node` Resolution (`server/bridge/executionEngine.ts`)

| Symbol & Line Range | Classification | Exact Implementation Behavior |
|---|---|---|
| `SecureExecutionEngineOptions` (`L31-46`) | **`VERIFIED`** | Added optional trusted host configuration fields `env?: NodeJS.ProcessEnv` (defaults to `process.env`) and `nodeExecPath?: string` (defaults to `process.execPath`). Neither field is reachable from `ExecCommandRequest`. |
| Path validation constants (`L109-115`) | **`VERIFIED`** | Enforces rejection of ASCII control chars (`[\x00-\x1F\x7F]`), `..` traversal, unsafe host path chars (`[;&|`$<>^"']` — intentionally permitting spaces and `()` for `Program Files (x86)`), UNC paths (`^(\\\\|\/\/)`), and non-Node basenames (`/^node(\.exe)?$/i`). |
| `validateAbsoluteHostPath` (`L218-242`) | **`VERIFIED`** | Requires non-empty string, zero control/traversal/shell-meta chars, non-UNC, `path.isAbsolute(rawPath)`, and Windows drive-letter qualification (`^[A-Za-z]:[\\/]`) when `process.platform === 'win32'` (while rejecting Windows drive prefixes on POSIX hosts). |
| `resolveTrustedNodeExecutable` (`L244-277`) | **`VERIFIED`** | Validates `this.nodeExecPath` via `validateAbsoluteHostPath`, checks `lstatSync` existence, canonicalizes via `fs.realpathSync`, verifies `statSync(realNodePath).isFile()`, and enforces `/^node(\.exe)?$/i` on `path.basename(realNodePath)`. |
| `resolveTrustedCliPackageEntrypoint` (`L279-350`) | **`VERIFIED`** | Shared fail-closed package/entry resolver: canonicalizes `parentRoot`, checks `packageSubpath` (`lstatSync` + `realpathSync`), enforces `isPathWithinBase(realParentRoot, realPkgDir)` to block symlink escapes out of the trusted root, verifies package directory status, checks `entryRelativeParts` (`lstatSync` + `realpathSync`), enforces `isPathWithinBase(realPkgDir, realEntryPath)` to block entry symlink escapes or broken symlinks, verifies `statSync(realEntryPath).isFile()`, and checks exact `path.basename(realEntryPath) === expectedFileName`. |
| `getTrustedWin32AppDataNpmRoot` (`L352-366`) | **`VERIFIED` / `MOCKED` Win32** | When `this.platform === 'win32'` and `hostEnv.APPDATA` passes `validateAbsoluteHostPath`, returns `path.join(appData, 'npm')` as a low-priority fallback after the Node-bundled prefix. |
| `resolveNpmCliEntrypoint` (`L368-398`) | **`VERIFIED` / `MOCKED` Win32** | Searches in priority order: `<nodeDir>/node_modules/npm`, `<nodePrefix>/lib/node_modules/npm`, `<nodePrefix>/node_modules/npm`, `<workspaceRealpath>/node_modules/npm`, and (Win32 only) `<APPDATA>/npm/node_modules/npm` for `bin/npm-cli.js`. Fails closed with `NPM_CLI_RESOLUTION_FAILED` if missing (never falls back to `npm` or `npm.cmd` on `PATH`). |
| `resolveTscCliEntrypoint` (`L400-462`) | **`VERIFIED` / `MOCKED` Win32** | Walks upward from canonical `plan.workingDir` to `this.workspaceRealpath` (strictly bounded by `isPathWithinBase(this.workspaceRealpath, current)`) checking `node_modules/typescript/lib/tsc.js`; falls back only to trusted Node prefix / Win32 `APPDATA` global `typescript/lib/tsc.js`. Fails closed with `TSC_CLI_RESOLUTION_FAILED` if missing (never falls back to `tsc` or `tsc.cmd` on `PATH`). |
| `resolveExecutionTarget` (`L464-499`) | **`VERIFIED`** | Maps `plan.executable === 'node'` -> `{ command: realNodePath, args: [...plan.resolvedArgs] }`, `'npm'` -> `{ command: realNodePath, args: [npmCliPath, ...plan.resolvedArgs] }`, `'tsc'` -> `{ command: realNodePath, args: [tscCliPath, ...plan.resolvedArgs] }`, `'git'` -> `{ command: 'git', args: [...plan.resolvedArgs] }`. |
| `executeCommand` spawn site (`L910-917`) | **`VERIFIED`** | Calls `this.resolveExecutionTarget(plan)` inside the `SPAWNING` `try/catch`, spawns with `shell: false`, `windowsHide: true`, `cwd: plan.workingDir`, and `env: buildSanitizedChildEnv(this.hostEnv)`. Failures settle cleanly as `FAILED` with audit log entry and `spawnFn` never called. |

### 4.2 Defect B — Deterministic Windows Taskkill Resolution (`server/bridge/executionEngine.ts`)

| Symbol & Line Range | Classification | Exact Implementation Behavior |
|---|---|---|
| `resolveWindowsTaskkillExecutable` (`L501-587`) | **`VERIFIED` logic / `MOCKED` Win32** | Reads `this.hostEnv.SystemRoot` / `SYSTEMROOT` (rejects missing, empty, or conflicting mixed/upper case values); validates via `validateAbsoluteHostPath`; canonicalizes `SystemRoot` (`fs.realpathSync`, `isDirectory()`); canonicalizes `System32` (`isPathWithinBase(realSysRoot, realSystem32)`, `isDirectory()`); canonicalizes `taskkill.exe` (`isPathWithinBase(realSystem32, realTaskkill)`, `isFile()`, `basename.toLowerCase() === 'taskkill.exe'`). Rejects relative, UNC, traversal, missing, directory, and symlink-escape targets with zero `PATH` fallback. |
| `runWindowsTaskkill` (`L589-699`) | **`VERIFIED` logic / `MOCKED` Win32** | Validates `Number.isInteger(pid) && pid > 0`, resolves `taskkillExe = this.resolveWindowsTaskkillExecutable()` inside `try/catch` (`L622-637`), invokes `this.taskkillSpawnFn(taskkillExe, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, env: buildSanitizedChildEnv(this.hostEnv), stdio: ['ignore', 'pipe', 'pipe'] })`. Preserves bounded 4,096-byte output capture, `error` listener, exit-128/`not found` classification, non-zero error reporting, `killGraceMs` timeout, and fail-closed `TERMINATION_FAILED` + fallback `SIGKILL`. |

### 4.3 Test Updates & Additions (`server/bridge/__tests__/executionEngine.test.ts`)

1. **Mocked Windows Fixture Updates (`L1422-1729` — Tests 33–37):**
   - Added `createMockWindowsSystemRoot()` (`L1422-1440`) creating an isolated temp `<tmp>/Windows/System32/taskkill.exe` regular file.
   - Updated mocked Win32 Tests 33–37 (`[MOCKED WINDOWS ON LINUX]`) to supply `env: { ...process.env, SystemRoot: winSys.systemRoot }` and updated Test 33 (`L1487`) to assert `cmd: winSys.taskkillPath` instead of the remediated-away bare `'taskkill'`. All lifecycle, race, non-zero exit, async `error`, sync throw, and settle-once assertions remain unchanged and passing.
2. **New Focused Tests Added (`L1788-2615` — Tests 39–58):**
   - **Group A (`Tests 39–50`):**
     - `39. [MOCKED WINDOWS ON LINUX] Group A.1: Trusted Node executable resolution resolves canonical node.exe and rejects invalid/non-node binaries` (`L1860`)
     - `40. [MOCKED WINDOWS ON LINUX] Group A.2: Windows npm execution resolves node.exe + npm-cli.js instead of npm.cmd` (`L1908`)
     - `41. [MOCKED WINDOWS ON LINUX] Group A.3: Windows tsc execution resolves node.exe + workspace tsc.js instead of tsc.cmd` (`L1936`)
     - `42. Group A.3b: Real tsc_version executes node + workspace tsc.js safely on Linux` (`L1964`, **live OS execution**)
     - `43. [MOCKED WINDOWS ON LINUX] Group A.4: Missing npm CLI fails closed without calling spawnFn or falling back to PATH` (`L1982`)
     - `44. [MOCKED WINDOWS ON LINUX] Group A.5: Missing TypeScript CLI fails closed without calling spawnFn or falling back to PATH` (`L2015`)
     - `45. [MOCKED WINDOWS ON LINUX] Group A.6: Invalid CLI path (directory instead of regular file) is rejected for npm and tsc` (`L2048`)
     - `46. [MOCKED WINDOWS ON LINUX] Group A.7: Symlink/path escape and broken symlinks in npm-cli.js or tsc.js are rejected` (`L2094`)
     - `47. [MOCKED WINDOWS ON LINUX] Group A.8: User-controlled executable/CLI paths in request or untrusted env vars are rejected or ignored` (`L2161`)
     - `48. [MOCKED WINDOWS ON LINUX] Group A.9-A.10: shell: false and approved arguments remain unchanged for npm_lint, npm_build, and tsc_check` (`L2220`)
     - `49. [MOCKED WINDOWS ON LINUX] Group A.11: Workspace working-directory confinement remains enforced for npm and tsc commands` (`L2257`)
     - `50. [MOCKED WINDOWS ON LINUX] Group A.12: Sanitized child environment strips secrets for npm and tsc executions` (`L2300`)
   - **Group B (`Tests 51–58`):**
     - `51. [MOCKED WINDOWS ON LINUX] Group B.1 & B.7-B.8: Valid SystemRoot resolves canonical System32/taskkill.exe with shell: false and separated args` (`L2405`)
     - `52. [MOCKED WINDOWS ON LINUX] Group B.2: Missing or empty SystemRoot fails closed with TERMINATION_FAILED without calling taskkillSpawnFn` (`L2424`)
     - `53. [MOCKED WINDOWS ON LINUX] Group B.3: Missing taskkill.exe or non-file/symlink-escape taskkill.exe under SystemRoot fails closed` (`L2438`)
     - `54. [MOCKED WINDOWS ON LINUX] Group B.4: Relative SystemRoot paths are rejected and never invoke taskkillSpawnFn` (`L2487`)
     - `55. [MOCKED WINDOWS ON LINUX] Group B.5: Invalid SystemRoot paths (nonexistent, file, UNC, traversal, conflicting casing, unsafe chars) are rejected` (`L2500`)
     - `56. [MOCKED WINDOWS ON LINUX] Group B.6: PATH fallback is never used even when PATH contains an executable taskkill binary` (`L2530`)
     - `57. [MOCKED WINDOWS ON LINUX] Group B.9: Async error event and sync throw from resolved taskkill.exe still fail closed with fallback SIGKILL` (`L2556`)
     - `58. [MOCKED WINDOWS ON LINUX] Group B.10: Timeout on hanging resolved taskkill.exe kills taskkill child, runs fallback SIGKILL, and settles as TERMINATION_FAILED` (`L2587`)

---

## 5. Evidence

### 5.1 Before / After SHA-256 Hashes & Line Counts (`VERIFIED`)

| File Path | Before SHA-256 | After SHA-256 | Before -> After Bytes | Before -> After Lines (`wc -l`) |
|---|---|---|---|---|
| `server/bridge/executionEngine.ts` | `a0c07b5699009d0e4cb10868e090b3c5f40a831aad9bd8eef32813b09b8f4b0a` | `6b1d2c50446446d488244d0a1825a1fff9207074c5da4b6d385364e991db65b9` | `28,996` -> `43,378` | `945` -> `1,344` |
| `server/bridge/__tests__/executionEngine.test.ts` | `b4061b071d93c94faf7a34468856b2c260330237aa31af5f0cd8a61ae4b67d53` | `4ce8cb3f43b8e0f406bf062d0cf9add80eb55d982c19b7296477148a2affd29b` | `58,917` -> `92,495` | `1,736` -> `2,614` |
| `server/bridge/types.ts` *(untouched)* | `00cc5c29b1f8843d5d9070112ac1745acab9b2168c9b9c7b1568e0647995e02d` | `00cc5c29b1f8843d5d9070112ac1745acab9b2168c9b9c7b1568e0647995e02d` | `6,031` -> `6,031` | `234` -> `234` |
| `server/bridge/permissionValidator.ts` *(untouched)* | `e8aeaec6bbce9c9ca7faebc2fdb619a8c1ede053df6f0b24fc0b97f994cebe84` | `e8aeaec6bbce9c9ca7faebc2fdb619a8c1ede053df6f0b24fc0b97f994cebe84` | `32,396` -> `32,396` | `951` -> `951` |
| `server/companion/__tests__/companion.test.ts` *(untouched)* | `f62bbfcbf78ff63b528b276b2f67691c344eed96eba143ae8749ca99f62fbc66` | `f62bbfcbf78ff63b528b276b2f67691c344eed96eba143ae8749ca99f62fbc66` | `40,966` -> `40,966` | `1,207` -> `1,207` |
| `package.json` *(untouched)* | `f4a29bd9ba594c72931ac0e5426cbd5ff18d320f6d7d0ea254eefeff1acf7b6a` | `f4a29bd9ba594c72931ac0e5426cbd5ff18d320f6d7d0ea254eefeff1acf7b6a` | `1,334` -> `1,334` | `50` -> `50` |

### 5.2 Companion Isolation & Git Diff Evidence (`VERIFIED`)

- `grep -rnE 'child_process|execSync|execFile|spawn\(' server/companion/` -> exited `0` with matches **only** in `server/companion/__tests__/companion.test.ts:1173, 1191, 1199, 1201` (zero matches in any Companion implementation file).
- `git diff` -> exited `1` (`warning: Not a git repository`; `/app/applet` contains no `.git` metadata).

---

## 6. Testing & Verification

All required verification commands were executed after final code and test edits (`VERIFIED` on Linux):

| Verification Target | Exact Command | Exit Code | Actual Observed Output Summary |
|---|---|---:|---|
| **Focused Bridge Security Suite** | `npx tsx --test server/bridge/__tests__/executionEngine.test.ts` | `0` | `# tests 58`, `# pass 58`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `# todo 0`, `duration_ms 2778.637588` |
| **Companion Core & Isolation Suite** | `npx tsx --test server/companion/__tests__/companion.test.ts` | `0` | `# tests 15`, `# pass 15`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `# todo 0`, `duration_ms 7331.218615` *(Test 15 active & passing)* |
| **Full Regression Suite** | `npm test` | `0` | `# tests 189`, `# pass 189`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `# todo 0`, `duration_ms 36667.730178` |
| **TypeScript Verification** | `npm run lint` (`tsc --noEmit`) | `0` | `0` errors |
| **Production Build** | `npm run build` (`vite build`) | `0` | `✓ 1693 modules transformed.`, `✓ built in 2.98s`, `PWA v2.0.0 mode generateSW`, `precache 21 entries (7204.52 KiB)` |

### 6.1 Regression & Mock Classification

- **Tests 1–14 (Core Execution Engine & Validator):** **14/14 PASS (`VERIFIED`)** — Real `node_version` (Test 7, 13), real `npm_version` via `node` + `npm-cli.js` (Test 13), real OS process-tree & UTF-8 truncation tests (Tests 8–10, 12).
- **Tests 15–22 (Remediation 01 — Approval Binding, Expiry, Replay, Mutation):** **8/8 PASS (`VERIFIED`)**.
- **Tests 23–27 (Remediation 02 — `git_diff` Pathspec & Symlink Hardening):** **5/5 PASS (`VERIFIED` on Linux)**.
- **Tests 28–38 (Remediation 03 — Process Lifecycle, Abort, & Taskkill):** **11/11 PASS** (Tests 28–32, 38 **`VERIFIED`**; Tests 33–37 **`MOCKED`** Windows on Linux).
- **Tests 39–58 (Remediation 04 — Group A & Group B):** **20/20 PASS** (Test 42 **`VERIFIED`** live `tsc_version` on Linux; Tests 39–41, 43–58 **`MOCKED`** Windows on Linux).

### 6.2 Windows Live Verification Plan (For `D:\evo-ai-hologram-assistant` on Windows)

Because this host is Linux, live Windows execution is **`UNVERIFIED`**. Execute the following exact verification procedure on the target Windows host (`D:\evo-ai-hologram-assistant`) after syncing and confirming matching SHA-256 digests (`Get-FileHash -Algorithm SHA256`):

1. **Windows Node.js Version (`PROPOSED`):** Run `node -v` and confirm `process.execPath` points to the expected `node.exe` (e.g., `C:\Program Files\nodejs\node.exe`).
2. **npm Resolution (`PROPOSED`):** Execute `npm_version` and `npm_test` via `SecureExecutionEngine` against `D:\evo-ai-hologram-assistant` and confirm `node.exe` invokes `npm-cli.js` with `shell: false` (no `ENOENT` / `EINVAL` from `npm.cmd`).
3. **TypeScript CLI Resolution (`PROPOSED`):** Execute `tsc_version` and `tsc_check` (`--noEmit`) and confirm `node.exe` invokes `D:\evo-ai-hologram-assistant\node_modules\typescript\lib\tsc.js` cleanly.
4. **`shell: false` Execution (`PROPOSED`):** Verify `npm_lint` (`npm run lint`) and `npm_build` (`npm run build`) complete with `shell: false` and `windowsHide: true` without spawning `cmd.exe` as the top-level wrapper for `npm`/`tsc`.
5. **SystemRoot Resolution (`PROPOSED`):** Verify `$env:SystemRoot` resolves to `C:\Windows` and `C:\Windows\System32\taskkill.exe` passes `resolveWindowsTaskkillExecutable()`.
6. **Actual Taskkill Invocation (`PROPOSED`):** Spawn a long-running approved command (or child tree) and trigger `AbortSignal` / `cancelCommand(id)` to verify real `C:\Windows\System32\taskkill.exe /PID <pid> /T /F` execution exits `0` and settles with `USER_CANCELLATION`.
7. **Process-Tree Termination (`PROPOSED`):** Spawn a command that creates a sleeping child/grandchild process, cancel/timeout it, and verify via `Get-Process -Id <grandchildPid>` that zero descendant processes remain alive.
8. **Cancellation (`PROPOSED`):** Verify pre-aborted `AbortSignal`, mid-approval abort, and active cancellation all settle cleanly with `getActiveCommandCount() === 0`.
9. **Timeout (`PROPOSED`):** Run a command with `timeoutMs: 200` exceeding deadline and confirm `EXECUTION_TIMEOUT` + process-tree cleanup.
10. **NTFS Junction Behavior (`PROPOSED`):** Create an NTFS directory junction (`cmd /c mklink /J link_out C:\Temp`) inside a temp workspace and verify `LocalPermissionValidator` (`workingDir` & `git_diff`) and CLI resolution reject escape outside canonical `workspaceRealpath`.
11. **Workspace Confinement (`PROPOSED`):** Attempt `workingDir` outside `D:\evo-ai-hologram-assistant`, `D:` drive-relative paths, and UNC paths (`\\localhost\c$`) and verify rejection.
12. **Output & Environment Sanitization (`PROPOSED`):** Verify `GEMINI_API_KEY`, `EVO_COMPANION_SESSION_SECRET`, and `EVO_COMPANION_ADMIN_PASSWORD` are stripped from child `process.env` and `maxOutputBytes` bounds UTF-8 output.

---

## 7. Security & Regression Assessment

- **Command Execution Security (`PASS` — `VERIFIED` on Linux / `MOCKED` Win32):** `shell: false` is strictly preserved for both `executeCommand` (`L913`) and `runWindowsTaskkill` (`L627`). Zero `exec()`, `execSync()`, PowerShell, or string concatenation was introduced.
- **Remediation 01–03 Controls (`PASS` — `VERIFIED`):** `COMMAND_CATALOG`, `LocalPermissionValidator`, fail-closed `LocalApprovalProvider`, SHA-256 digest binding, replay protection, request expiry, `workspaceRealpath` containment, `git_diff` pathspec hardening, `ProcessLifecycleState`, `AbortSignal` cancellation, output byte truncation, environment secret sanitization, and immutable audit logs are 100% preserved.
- **Companion Isolation (`PASS` — `VERIFIED`):** Zero changes to `server/companion/`; Test 15 and all 15/15 Companion core tests (131 total Companion suite tests in `npm test`) pass.

---

## 8. Known Limitations

1. **Live Windows Runtime Execution (`UNVERIFIED`):** This container runs Linux (`gvisor`); all Win32 branches (`node.exe` + `npm-cli.js`/`tsc.js` under `win32`, `%SystemRoot%\System32\taskkill.exe`, NTFS junctions, localized Windows `taskkill.exe` output) were verified with **`MOCKED`** fixtures only.
2. **External Windows Workspace Parity (`UNVERIFIED`):** `/app/applet` lacks `.git` metadata; whether `D:\evo-ai-hologram-assistant` matches `/app/applet` cannot be verified from this host.
3. **`git` Executable Resolution:** Per Defect A scope (`npm` and `tsc` `.cmd` wrappers), `'git'` continues to spawn `'git'` (`git.exe` on Windows, not a `.cmd` wrapper) with `shell: false` and `PATH` lookup; if `git.exe` is absent or custom-located outside `PATH`, it fails closed at spawn time.
4. **Windows `npm` Lifecycle Scripts:** While `npm` itself now spawns via `node.exe` + `npm-cli.js` with `shell: false`, npm's own package `scripts` (e.g., `npm test` / `npm run build`) internally invoke `cmd.exe` on Windows as part of npm's script runner design.
5. **Phase 3 Production Scope Remaining (`UNVERIFIED` / Not Started):** Production `LocalApprovalProvider` UI/CLI and Windows Local Bridge service remain out of scope for Remediation 04.

---

## 9. Acceptance Criteria

| Criterion | Status | Classification & Evidence |
|---|---|---|
| 1. Windows `npm` execution no longer depends on direct `.cmd` execution | **`PASS`** | **`MOCKED` Win32 / `VERIFIED` Linux** — `executionEngine.ts:368-398, 474-482`; Tests 13, 40, 43, 45–50 |
| 2. Windows TypeScript execution no longer depends on direct `.cmd` execution | **`PASS`** | **`MOCKED` Win32 / `VERIFIED` Linux** — `executionEngine.ts:400-462, 483-491`; Tests 41, 42, 44–50 |
| 3. Windows `taskkill` resolves deterministically to trusted system binary | **`PASS`** | **`MOCKED` Win32** — `executionEngine.ts:501-587, 625-631`; Tests 33–37, 51–58 |
| 4. `shell: false` is preserved | **`PASS`** | **`VERIFIED`** — `executionEngine.ts:627, 913`; Tests 33, 39–41, 48, 51 |
| 5. No arbitrary command execution is introduced | **`PASS`** | **`VERIFIED`** — Zero `exec`/`execSync`/PowerShell; Tests 4, 5, 47 |
| 6. Existing Remediation 01–03 security behavior remains intact | **`PASS`** | **`VERIFIED`** — `types.ts` & `permissionValidator.ts` untouched; Tests 1–38 pass |
| 7. All existing and new tests pass | **`PASS`** | **`VERIFIED`** — Bridge `58/58`, Companion `15/15`, Full Regression `189/189` |
| 8. TypeScript verification passes | **`PASS`** | **`VERIFIED`** — `npm run lint` (`tsc --noEmit`) exit `0`, 0 errors |
| 9. Production build passes | **`PASS`** | **`VERIFIED`** — `npm run build` (`vite build`) exit `0` |
| 10. No Companion isolation regression occurs | **`PASS`** | **`VERIFIED`** — Zero `child_process` in `server/companion/*.ts`; Test 15 active & passing |
| 11. Live Windows runtime verification | **`OUTSTANDING`** | **`UNVERIFIED`** — Host is Linux; live verification plan documented in Section 6.2 |

---

## 10. Final Verdict

### **`CONDITIONAL PASS`**

Remediation 04 resolves Defect A (`npm`/`tsc` `.cmd` incompatibility under `shell: false`) and Defect B (bare `taskkill` PATH dependency) in `server/bridge/executionEngine.ts`, preserves every Remediation 01–03 security control and `shell: false` guarantee, and passes all **58/58** Bridge tests, **15/15** Companion core tests, **189/189** full regression tests, `tsc --noEmit` (**0 errors**), and `vite build` on Linux. Unconditional **`PASS`** is withheld solely because live Windows runtime verification on `D:\evo-ai-hologram-assistant` remains **`UNVERIFIED`** from this Linux host.

---

## 11. Next Step

STOP HERE. Present this report to the owner and await explicit owner approval before syncing changes to `D:\evo-ai-hologram-assistant`, running the Section 6.2 Live Windows Verification Plan, or beginning any subsequent remediation or Phase 3 work.
