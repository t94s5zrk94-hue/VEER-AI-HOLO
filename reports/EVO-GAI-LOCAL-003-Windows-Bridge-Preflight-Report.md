# EVO-GAI-LOCAL-003 — Windows Bridge Pre-Flight: Source Parity & Security Gap Assessment Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-003` |
| **Title** | Windows Bridge Pre-Flight: Source Parity & Security Gap Assessment |
| **Authorization Scope** | Strictly READ-ONLY assessment (zero source, test, dependency, `package.json`, configuration, database, Windows security, or Git modifications) |
| **Report Timestamp** | `2026-12-16T04:46:36-08:00` (`2026-12-16T12:46:36Z`) |
| **Target Windows Project** | `D:\evo-ai-hologram-assistant` *(Inaccessible from current execution host — **`BLOCKED`**)* |
| **Actual Execution Host** | `localhost` (`uid=0(root)`, Google AI Studio Linux gVisor sandbox) |
| **Actual Operating System** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (Debian GNU/Linux 12 bookworm) |
| **PowerShell Version** | Not installed (`which pwsh powershell powershell.exe` exited `1`; `NO_POWERSHELL`) |
| **Node.js Version (Linux)** | `v22.24.0` |
| **npm Version (Linux)** | `10.9.9` |
| **Actual Working Directory** | `/app/applet` (Linux container workspace — NOT `D:\evo-ai-hologram-assistant`) |
| **Windows Execution Channel** | **None available** (no `ssh`, `winrm`, `pwsh`, `powershell`, `rdp`, `xfreerdp`, `smbclient`, `/root/.ssh`, or mounted Windows/NTFS volumes) |
| **Report Output Location** | `/app/applet/reports/EVO-GAI-LOCAL-003-Windows-Bridge-Preflight-Report.md` *(Cannot write to `D:\evo-ai-hologram-assistant\reports\...` because the Windows host is unreachable)* |

---

## 2. Executive Summary

Windows Bridge Pre-Flight verification against `D:\evo-ai-hologram-assistant` is **`BLOCKED`** because this execution session runs exclusively inside an isolated Google AI Studio Linux gVisor container (`/app/applet`) with no authenticated execution channel or filesystem access to the Windows host.

Key findings:

1. **Windows Host Access & Source Parity (`BLOCKED` / `UNVERIFIED`):**
   - `D:\evo-ai-hologram-assistant` is unreachable (`NO_POWERSHELL`, `NO_REMOTE_TOOLS`, empty `/mnt` and `/media`, Linux `overlay` root filesystem, no `.git` metadata in `/app/applet`).
   - All 14 target files were inspected in the cloud/Linux workspace `/app/applet` (**`VERIFIED`** in `/app/applet` only), and their SHA-256 hashes, byte sizes, line counts, and symbols are recorded below. However, **source parity between `/app/applet` and `D:\evo-ai-hologram-assistant` is `UNVERIFIED`**, and live Windows runtime inspection is **`BLOCKED`**.
2. **Execution Engine Security Gaps Identified in `/app/applet` Static Source (`VERIFIED` in `/app/applet`):**
   - **`git` relies on `PATH` (`executionEngine.ts:492-497`):** `resolveExecutionTarget` returns `{ command: 'git', args: [...plan.resolvedArgs] }` without canonical path pinning to a trusted `git.exe`.
   - **Windows Job Objects (`MISSING`):** Process termination relies solely on `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` (`executionEngine.ts:501-705`); no Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) containment exists to prevent orphaned processes on Bridge crash.
   - **`fs.realpathSync.native` (`MISSING`):** Path canonicalization uses `fs.realpathSync` (`permissionValidator.ts:191, 460, 654, 679`; `executionEngine.ts:154, 254, 293, 309, 328, 530, 546, 565`) rather than `fs.realpathSync.native` (`GetFinalPathNameByHandleW`), and live NTFS junction/reparse-point handling is **`BLOCKED`**.
   - **Platform Check Inconsistency (`executionEngine.ts:235, 416, 418`):** `validateAbsoluteHostPath` and `resolveTscCliEntrypoint` inspect `process.platform === 'win32'` instead of `this.platform === 'win32'`.
   - **Non-English `taskkill.exe` Localization (`executionEngine.ts:648-653`):** Already-exited matching relies on English strings (`'not found'`, `'no running instance'`) or exit code `128`; live Windows locale behavior is **`UNVERIFIED`**.
3. **Approval, Replay, Audit & Windows Bridge Client Gaps (`MISSING`):**
   - **No Production `LocalApprovalProvider` (`MISSING`):** Only the TypeScript interface (`server/bridge/types.ts:162-166`) and test mocks (`server/bridge/__tests__/executionEngine.test.ts:28-51`) exist.
   - **No Restart-Durable Replay or Audit Persistence (`MISSING`):** `seenCommandIds`, `consumedApprovalDigests` (`permissionValidator.ts:178-181`), and `auditLogs` (`executionEngine.ts:141`) are volatile in-memory structures cleared on restart; `ExecCommandRequest.sentAt` and `expiresAt` (`bridge/types.ts:121-122`) remain optional.
   - **Windows Bridge Client & Transport/Correlation Plane (`MISSING`):** Outbound WSS client daemon, TLS client pinning, DPAPI credential storage (`CryptProtectData`), local panic disconnect, non-admin runtime guard, Companion `EXEC_COMMAND`/`EXEC_RESULT`/`EXEC_CANCEL` message routing (`companion/types.ts:40-57`), and owner auth on `/api/chat` (`server.ts:1306`) and `/ws/live` (`server.ts:1915`) do not exist yet.
4. **Read-Only Linux Verification (`PASS` on Linux `/app/applet` ONLY — NOT Windows):**
   - On `/app/applet` (Linux), `npm test` (`189/189` passing) and `npm run lint` (`0` errors) pass, confirming zero regressions in `/app/applet`. These Linux/mocked results **do not** constitute Windows verification.

**Final Verdict:** **`BLOCKED`** — Actual Windows project access (`D:\evo-ai-hologram-assistant`) and live Windows runtime verification are unavailable from this environment.

---

## 3. Initial Project State

### 3.1 Environment Authentication & Identity Matrix

| Check Item | Observed Value | Target Requirement | Status / Classification |
|---|---|---|---|
| **1. Operating System** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (Debian 12 bookworm) | Windows 10/11 | **`BLOCKED`** (`VERIFIED` Linux host) |
| **2. PowerShell Version** | Not installed (`NO_POWERSHELL`) | Windows PowerShell / `pwsh` | **`BLOCKED`** |
| **3. Node.js Version** | `v22.24.0` (Linux `/usr/local/bin/node`) | Windows `node.exe` | **`BLOCKED`** (Linux only) |
| **4. npm Version** | `10.9.9` (Linux) | Windows npm + `npm-cli.js` | **`BLOCKED`** (Linux only) |
| **5. Current Working Directory** | `/app/applet` | `D:\evo-ai-hologram-assistant` | **`BLOCKED`** |
| **6. Authenticated Windows Access** | **No** (`NO_REMOTE_TOOLS`: no `ssh`, `winrm`, `pwsh`, `powershell`, `rdp`, `smbclient`) | Trusted authenticated Windows channel | **`BLOCKED`** |
| **7. `D:\evo-ai-hologram-assistant` Accessible** | **No** (`/mnt` and `/media` empty; no NTFS mounts) | Readable Windows project root | **`BLOCKED`** |
| **8. File Origin Classification** | Cloud/Linux Google AI Studio workspace (`/app/applet`, non-Git) | Actual Windows project (`D:\evo-ai-hologram-assistant`) | **`UNVERIFIED`** parity (`BLOCKED` Windows access) |

### 3.2 File Parity & Static Inventory (`/app/applet` vs. `D:\evo-ai-hologram-assistant`)

All 14 required files were inspected inside `/app/applet`. Parity with `D:\evo-ai-hologram-assistant` is **`UNVERIFIED`** and live Windows inspection is **`BLOCKED`**. Line counts below reflect `wc -l` newline counts (total editor lines = `wc -l + 1` where trailing newline is absent or identical where present).

| # | Relative Path | Inspected Absolute Path (Linux Workspace) | Exists in `/app/applet` | Size (Bytes) | `wc -l` Lines | SHA-256 Hash (`/app/applet`) | Key Implementation Symbols | Parity with Previously Assessed Linux Source | Parity with `D:\evo-ai-hologram-assistant` |
|---:|---|---|---|---:|---:|---|---|---|---|
| 1 | `server/bridge/types.ts` | `/app/applet/server/bridge/types.ts` | Yes | `6,031` | `234` | `00cc5c29b1f8843d5d9070112ac1745acab9b2168c9b9c7b1568e0647995e02d` | `AllowedExecutable`, `AllowedCommandKey`, `COMMAND_CATALOG`, `ExecCommandRequest`, `LocalApprovalContext`, `LocalApprovalDecision`, `LocalApprovalProvider`, `ValidationFailureReason`, `ValidatedExecutionPlan`, `ExecResultResponse`, `ExecutionAuditLogRecord` | **`VERIFIED`** (matches Rem-04 / LOCAL-001 hash) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 2 | `server/bridge/permissionValidator.ts` | `/app/applet/server/bridge/permissionValidator.ts` | Yes | `32,396` | `951` | `e8aeaec6bbce9c9ca7faebc2fdb619a8c1ede053df6f0b24fc0b97f994cebe84` | `isPathWithinBase`, `computeCanonicalRequestDigest`, `captureRequestSnapshot`, `didRequestMutate`, `LocalPermissionValidator` (`validateSyntaxAndPolicy`, `validateWorkingDirectory`, `validateCommandArguments`, `validateGitDiffPathspec`, `authorizeExecution`) | **`VERIFIED`** (matches Rem-04 / LOCAL-001 hash) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 3 | `server/bridge/executionEngine.ts` | `/app/applet/server/bridge/executionEngine.ts` | Yes | `43,378` | `1,344` | `6b1d2c50446446d488244d0a1825a1fff9207074c5da4b6d385364e991db65b9` | `SAFE_ENV_KEYS`, `buildSanitizedChildEnv`, `SecureExecutionEngine` (`resolveTrustedNodeExecutable`, `resolveNpmCliEntrypoint`, `resolveTscCliEntrypoint`, `resolveExecutionTarget`, `resolveWindowsTaskkillExecutable`, `runWindowsTaskkill`, `executeCommand`, `cancelCommand`) | **`VERIFIED`** (matches Rem-04 / LOCAL-001 hash) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 4 | `server/bridge/__tests__/executionEngine.test.ts` | `/app/applet/server/bridge/__tests__/executionEngine.test.ts` | Yes | `92,495` | `2,614` | `4ce8cb3f43b8e0f406bf062d0cf9add80eb55d982c19b7296477148a2affd29b` | `makeApprovingProvider`, `makeDenyingProvider`, `createMockChild`, `createMockWindowsSystemRoot`, `createMockWindowsToolchainFixture`, Tests `1..58` | **`VERIFIED`** (matches Rem-04 / LOCAL-001 hash) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 5 | `server/companion/types.ts` | `/app/applet/server/companion/types.ts` | Yes | `22,989` | `749` | `e471ecfc319626ddfc27c150d4949301872bd1e4d144545d3c66b078360605d6` | `COMPANION_PROTOCOL_VERSION`, `MAX_COMPANION_MESSAGE_BYTES` (`16384`), `ALLOWED_COMPANION_CAPABILITIES` (`['connection_status']`), `CompanionIncomingType`, `CompanionOutgoingType`, `CompanionStore`, `sanitizeCapabilities`, `toPublicDevice` | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 6 | `server/companion/relay.ts` | `/app/applet/server/companion/relay.ts` | Yes | `161,719` | `4,661` | `555c4cfe51b2c9c0c72151be10719bdc0ec17054d8efaf46e939fba700a842f4` | `INCOMING_TYPES`, `CompanionActionError`, `CompanionRelayService` (`generatePairingCode`, `approvePairingRequest`, `revokeDevice`, `onConnection`, `handleMessage`, `validateEnvelopeStructure`, `registerDistributedReplayId`, `handlePairRequest`, `handleDeviceHello`, `pollRevocationEvents`, `pollPairingEvents`) | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 7 | `server/companion/store.ts` | `/app/applet/server/companion/store.ts` | Yes | `215,178` | `6,190` | `683c1071f275701a8bb21b48ac9d317f9add268b3f1cf7a4be49e340a9917bcc` | `COL_*` Firestore collections, `FirestoreCompanionStore`, `UnconfiguredCompanionStore`, `FileBackedDevCompanionStore`, `createCompanionStore`, `CompanionStorageUnavailableError` | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 8 | `server/companion/crypto.ts` | `/app/applet/server/companion/crypto.ts` | Yes | `13,451` | `417` | `70b9b2b5efbadef700e365e4762086f2e44268d17b27a9f216f70cd88959de2c` | `generatePairingCode`, `hashPairingCode`, `generateDeviceCredential`, `createCredentialVerifier`, `verifyCredential`, `verifyAdminPassword`, `signSessionToken`, `verifySessionToken`, `computeCsrfToken`, `verifyCsrfToken`, `hashReplayId`, `sealDeviceCredential`, `unsealDeviceCredential` | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 9 | `server/companion/auth.ts` | `/app/applet/server/companion/auth.ts` | Yes | `16,139` | `491` | `a59d3156d5f99ef4645267c01d22240d09ab147c83ec537bcdd6a815ce66da3e` | `COMPANION_SESSION_COOKIE`, `getCompanionAuthConfig`, `resolveTrustProxyHops`, `resolveClientIpFromIncomingMessage`, `isHttpsRequest`, `CompanionAuthController` (`extractValidSession`, `issueSession`, `revokeSession`, `requireAdmin`) | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 10 | `server/companion/routes.ts` | `/app/applet/server/companion/routes.ts` | Yes | `9,490` | `293` | `dce277d32f0ad94a506d66e516c03bfb3c3efa865abaa8877f9f3c420efd5afb` | `createCompanionAdminRouter` (`/auth/session`, `/auth/login`, `/auth/logout`, `/status`, `/pairing-codes`, `/requests/:requestId/approve`, `/requests/:requestId/reject`, `/devices/:deviceId/revoke`) | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 11 | `server.ts` | `/app/applet/server.ts` | Yes | `88,501` | `2,313` | `c5b4eb6b39a7d28af736eb8eded4e8e4c42c3776ac720549af464bbb930522cc` | `startServer`, `app.use('/api/companion', ...)`, `app.post('/api/chat')`, `server.on('upgrade', createServerUpgradeHandler(...))`, `wss.on('connection')` (`/ws/live`) | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 12 | `server/wsUpgrade.ts` | `/app/applet/server/wsUpgrade.ts` | Yes | `2,842` | `84` | `cef42d982246de668fb8d0afbab17f8c915ce8536c78d29397e4bfe1310debc4` | `LIVE_WS_PATH`, `rejectUpgradeSocket`, `createServerUpgradeHandler` | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 13 | `server/liveDataEngine.ts` | `/app/applet/server/liveDataEngine.ts` | Yes | `68,039` | `1,868` | `9ad0c0e18d01c8ee609731c740007281852ead5e132f637aac3a7d9c2623208c` | `VEER_LIVE_TOOLS`, `executeVeerTool`, `BUILTIN_KNOWLEDGE_BASE`, `getLivePulseSnapshot` | **`VERIFIED`** (matches LOCAL-002 line count) | **`UNVERIFIED`** (**`BLOCKED`**) |
| 14 | `package.json` | `/app/applet/package.json` | Yes | `1,334` | `50` | `f4a29bd9ba594c72931ac0e5426cbd5ff18d320f6d7d0ea254eefeff1acf7b6a` | Scripts: `dev`, `start`, `build`, `preview`, `clean`, `lint`, `test` | **`VERIFIED`** (matches Rem-04 / LOCAL-001 hash) | **`UNVERIFIED`** (**`BLOCKED`**) |

---

## 4. Implementation Details / Inspection Findings

*(All static observations below are **`VERIFIED`** in `/app/applet` only. Parity and live Windows runtime behavior in `D:\evo-ai-hologram-assistant` remain **`UNVERIFIED`** / **`BLOCKED`**.)*

### 4.1 Windows Execution Engine Security Inspection (`server/bridge/*`)

#### A. npm and TypeScript Execution (`PARTIALLY VERIFIED` static in `/app/applet` | `BLOCKED` on Windows)
- **`npm-cli.js` resolution (`executionEngine.ts:368-398, 476-482`):** `resolveExecutionTarget` resolves `realNodePath = resolveTrustedNodeExecutable()` (`L244-277`: `validateAbsoluteHostPath(..., true)`, `lstatSync`, `realpathSync`, `statSync().isFile()`, basename `/^node(\.exe)?$/i`), then `resolveNpmCliEntrypoint(realNodePath)` searches `nodeDir/node_modules/npm`, `nodePrefix/lib/node_modules/npm`, `nodePrefix/node_modules/npm`, `workspaceRealpath/node_modules/npm`, and on `this.platform === 'win32'` `%APPDATA%\npm\node_modules\npm` (`L352-366`), validating `bin/npm-cli.js` via `resolveTrustedCliPackageEntrypoint()` (`L279-350`).
- **`tsc.js` resolution (`executionEngine.ts:400-462, 484-491`):** `resolveTscCliEntrypoint(workingDir, realNodePath)` walks upward from canonical `workingDir` bounded by `workspaceRealpath` for `node_modules/typescript/lib/tsc.js`, then falls back to `nodeDir` / `nodePrefix` / Win32 `APPDATA\npm` `node_modules/typescript/lib/tsc.js`, validated through `resolveTrustedCliPackageEntrypoint()`.
- **Model-supplied executable paths blocked:** `COMMAND_CATALOG` (`bridge/types.ts:35-113`) hardcodes `executable` (`'npm' | 'tsc' | 'node' | 'git'`) and `baseArgs`; `validateCommandArguments` (`permissionValidator.ts:486-501`) rejects any `extraArgs` for `npm_*` and `tsc_*`.
- **`shell: false` and environment sanitization:** `spawnFn` is invoked with `shell: false`, `windowsHide: true`, and `env: buildSanitizedChildEnv(this.hostEnv)` (`executionEngine.ts:911-918`), restricting child env strictly to `SAFE_ENV_KEYS` (`L59-87`).
- **Residual findings (`INFERENCE` / `BLOCKED`):**
  1. `validateAbsoluteHostPath` (`executionEngine.ts:235-241`) and `resolveTscCliEntrypoint` (`L416, 418`) check `process.platform === 'win32'` rather than `this.platform === 'win32'`.
  2. `resolveTrustedCliPackageEntrypoint` uses `fs.realpathSync` rather than `fs.realpathSync.native`.
  3. On Windows, `npm-cli.js` running `npm_test` / `npm_lint` / `npm_build` spawns `package.json` lifecycle scripts via `cmd.exe` internally; live Windows behavior is **`BLOCKED`**.

#### B. Windows Process Termination (`PARTIALLY VERIFIED` static in `/app/applet` | `BLOCKED` on Windows)
- **`taskkill.exe` resolution (`executionEngine.ts:501-587`):** `resolveWindowsTaskkillExecutable()` reads `hostEnv.SystemRoot` / `SYSTEMROOT` (failing closed if conflicting at `L504-512`), validates via `validateAbsoluteHostPath(..., true)`, canonicalizes `SystemRoot` -> `System32` -> `taskkill.exe` using `lstatSync`, `realpathSync`, `isPathWithinBase`, `statSync().isFile()`, and `toLowerCase() === 'taskkill.exe'`.
- **No `PATH` fallback:** `PATH` is never consulted for `taskkill.exe`.
- **`shell: false` and process-tree arguments (`L626-631`):** `taskkillSpawnFn(taskkillExe, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, env: buildSanitizedChildEnv(this.hostEnv), stdio: ['ignore', 'pipe', 'pipe'] })`.
- **Errors, timeouts, and already-exited processes (`L589-705, 1074-1119`):** Handles invalid PID (`L622-624`), sync throw (`L632-636`), async `'error'` (`L668-674`), `'exit'`/`'close'` race via 50ms fallback timer (`L676-688`), timeout via `killGraceMs` (`L690-703`), fallback `child.kill('SIGKILL')` (`L1079-1116`), and already-exited status (`code === 128 || lowered.includes('not found') || lowered.includes('no running instance')` at `L648-653`).
- **Gaps:** Non-English Windows locales depend exclusively on exit code `128`; live Windows process-tree termination of parent + descendant Win32 processes is **`BLOCKED`** (Tests 33–38 in `executionEngine.test.ts` use Linux mocks for Win32).

#### C. Process Containment (`MISSING`)
- **Windows Job Objects:** **`MISSING`**. `grep` across `server/` confirms zero references to `JobObject`, `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `CreateJobObject`, or `AssignProcessToJobObject`.
- **Security implications:**
  1. **Orphaned processes on Bridge crash:** If the Windows Local Bridge process crashes, is terminated externally, or loses power before `runWindowsTaskkill` executes, child and grandchild processes spawned by `npm_test` / `npm_build` / `tsc_check` remain running.
  2. **Detached / fast-spawning descendants & PID reuse races:** A child that breaks away or spawns grandchildren right as the parent exits can evade `taskkill.exe /PID <pid> /T /F`, and polling/killing by PID carries an inherent PID-reuse race window that kernel Job Object handle ownership eliminates.

#### D. Git Execution (`FAIL` / `INFERENCE` in `/app/applet` static source | `BLOCKED` on Windows)
- **Executable resolution (`executionEngine.ts:492-497`):** `resolveExecutionTarget` for `plan.executable === 'git'` returns `{ command: 'git', args: [...plan.resolvedArgs] }`.
- **Defect (`VERIFIED` in `/app/applet`):** Bare `'git'` relies on OS `PATH` (and Windows `CreateProcessW` search order) rather than resolving and canonicalizing an absolute trusted `git.exe` path. On Windows, a writable or higher-precedence `PATH` directory (or unexpected `git.exe` install) can hijack Git execution despite `shell: false`.
- **Argument & pathspec validation (`permissionValidator.ts:503-716`):**
  - `git_status` (`L39-45, 503-513`): allowlists `--short`, `-s`, `--porcelain`, `-b`, `--branch` (max 4).
  - `git_rev_parse` (`L515-530`): permits only `HEAD`, `--show-toplevel`, or `--abbrev-ref HEAD`.
  - `git_log` (`L55-59, 532-560`): allowlists `--oneline`, `--stat`, `--name-only`, and `-n 1..50`.
  - `git_diff` (`L47-53, 562-716`): allowlists `--stat`, `--name-only`, `--name-status`, `--staged`, `--cached`, enforces `--` separator before pathspecs (`L568-592`), blocks leading `-` (`L605`), blocks `:` / magic pathspecs (`L612-617`), blocks Windows drive letters, UNC paths, backslashes, POSIX/Win32 absolute paths, and `..` traversal (`L619-639`), and checks canonical containment (`L641-715`).

#### E. Filesystem Security (`PARTIALLY VERIFIED` static in `/app/applet` | `BLOCKED` on NTFS)
- **`fs.realpathSync.native` usage:** **`MISSING`**. All canonicalization calls in `permissionValidator.ts` (`L191, 460, 654, 679`) and `executionEngine.ts` (`L154, 254, 293, 309, 328, 530, 546, 565`) call `fs.realpathSync(...)` rather than `fs.realpathSync.native(...)`.
- **Canonical workspace-root validation & symlink containment:** `isPathWithinBase` (`permissionValidator.ts:77-85`) normalizes with `path.resolve`, applies `process.platform === 'win32'` lowercasing, and enforces a trailing `path.sep` boundary. `validateWorkingDirectory` (`L426-478`) and `validateGitDiffPathspec` (`L650-715`) combine `lstatSync`, `realpathSync`, and upward ancestor resolution for nonexistent targets.
- **NTFS junction & reparse-point risk:** Live NTFS junction (`mklink /J`) and Windows reparse-point resolution are **`BLOCKED`** on Linux. On Windows, `fs.realpathSync` (JS implementation) can differ from `fs.realpathSync.native` (`GetFinalPathNameByHandleW`) around 8.3 short paths, `subst` drives, and NTFS reparse points.

---

### 4.2 Approval & Replay Security (`server/bridge/permissionValidator.ts` & `types.ts`)

| Requirement | Inspection Finding (`/app/applet` Static Source) | Status / Classification |
|---|---|---|
| **`LocalApprovalProvider` implementation** | Only interface `LocalApprovalProvider` (`types.ts:162-166`) and test mocks (`executionEngine.test.ts:28-51`) exist. Fails closed with `LOCAL_APPROVAL_PROVIDER_REQUIRED` (`permissionValidator.ts:770-776`) when absent. | **`MISSING`** (Production provider absent) |
| **Approval request binding (`commandId` & SHA-256 digest)** | `computeCanonicalRequestDigest` (`L87-108`) hashes `{ commandId, commandKey, executable, baseArgs, riskTier, resolvedArgs, workspaceRoot, workingDir }`. Post-prompt validation verifies exact `decision.commandId === syntax.commandId` (`L872-878`), 64-hex SHA-256 format (`L880-889`), and `crypto.timingSafeEqual` digest match (`L891-902`). | **`VERIFIED`** in `/app/applet` static code (`UNVERIFIED` on Windows) |
| **Approval & request expiry** | Checks `request.sentAt` (`±5m` skew, `L320-332`) and `request.expiresAt` (`L335-344`) before prompt, then re-checks `requestExpiresAtMs`, `approvalDeadlineMs` (`min(requestExpiresAtMs, now + approvalTtlMs)`), `decision.expiresAt`, and `decision.decidedAt` after `await requestApproval()` (`L778-781, 809-870`). **Gap:** `sentAt` and `expiresAt` are optional on `ExecCommandRequest` (`types.ts:121-122`). | **`PARTIALLY VERIFIED`** in `/app/applet` (`sentAt`/`expiresAt` optional) |
| **Post-approval revalidation** | Captures `RequestSnapshot` (`L122-134, 732`), checks `didRequestMutate` (`L136-164, 905-911`), and re-runs `validateSyntaxAndPolicy(request, { skipReplayCheck: true })` (`L913-929`) verifying canonical binding and symlink state did not change during prompt await. | **`VERIFIED`** in `/app/applet` static code (`UNVERIFIED` on Windows) |
| **Duplicate command & replay protection** | `reserveCommandId` (`L241-249`) and `reserveApprovalDigest` (`L264-272`) check/insert synchronously before `await` (`L735-750`) using `seenCommandIds`, `inFlightCommandIds`, `consumedApprovalDigests`, and `inFlightApprovalDigests` (`L178-181`), releasing only `inFlight*` sets in `finally` (`L946-949`). | **`PARTIALLY VERIFIED`** (Volatile in-memory only) |
| **Process restart behavior** | **Replay & approval state does NOT survive a Windows Bridge restart.** All 4 replay/in-flight structures (`L178-181`) live in process memory (`maxReplayEntries = 10,000`, `15m` TTL). After a Bridge restart, an attacker or replayed relay queue message with an omitted `sentAt`/`expiresAt` (or within skew) could re-trigger a prompt or bypass replay deduplication. | **`MISSING`** (No persistent replay store) |

---

### 4.3 Windows Bridge Readiness Assessment

*(Note: Assessment reflects the actual codebase visible in `/app/applet` and the inability to reach `D:\evo-ai-hologram-assistant`.)*

| Component | Required Assessment | Evidence & Clarification |
|---|---|---|
| **Windows Bridge entrypoint** | **Missing** | No Windows daemon/CLI entrypoint exists in `/app/applet`; `D:\evo-ai-hologram-assistant` is **`BLOCKED`**. |
| **Outbound WSS client** | **Missing** | Server `/ws/companion` exists (`server/wsUpgrade.ts:61`, `relay.ts:2514`); no Windows WebSocket client exists. |
| **TLS verification** | **Missing** | No Windows WSS client exists to enforce TLS 1.2+/CA trust (`rejectUnauthorized: true`). |
| **Device authentication** | **Missing** *(Windows client side)* | Server `DEVICE_HELLO` + salted `scrypt` exists (`relay.ts:3084-3339`, `crypto.ts:48-71`); Windows client `DEVICE_HELLO` sender is missing. |
| **DPAPI credential storage** | **Missing** | Zero occurrences of `CryptProtectData` / DPAPI / Windows Credential Manager in codebase. |
| **Heartbeat and reconnect** | **Missing** *(Windows client side)* | Server 30s/90s heartbeat, takeover (`4000`), and revocation (`4003`) exist (`relay.ts:3341-3373, 4434-4560`); Windows client loop is missing. |
| **Local permission validation** | **Present** *(in `/app/applet` only; Windows parity `UNVERIFIED` / `BLOCKED`)* | `server/bridge/permissionValidator.ts` (`951` lines) exists in `/app/applet`, but lacks persistent replay storage, mandatory `sentAt`/`expiresAt`, and `fs.realpathSync.native`. |
| **Production approval UI** | **Missing** | Only `LocalApprovalProvider` interface (`bridge/types.ts:162-166`) and test mocks (`executionEngine.test.ts:28-51`) exist. |
| **Persistent replay storage** | **Missing** | `seenCommandIds` and `consumedApprovalDigests` (`permissionValidator.ts:178-181`) are volatile in-memory maps/sets. |
| **Persistent audit logging** | **Missing** | `SecureExecutionEngine.auditLogs` (`executionEngine.ts:141`) is volatile in-memory (max `10,000`); `server/companion/` has no persistent audit collection. |
| **Panic disconnect** | **Missing** | Server-side `revokeDevice` (`relay.ts:1904`) and engine `cancelCommand` (`executionEngine.ts:1339`) exist, but there is no Windows Bridge panic-stop handler, active-job abort on `4003`, or local kill switch. |
| **Non-admin execution** | **Missing** | No Windows Bridge runtime entrypoint, privilege check (`Administrator`/`SYSTEM` fail-closed guard), or user-level Task Scheduler/tray wrapper exists. |

---

## 5. Evidence

### 5.1 Environment & Access Discovery (`VERIFIED` on Linux Container `/app/applet`)

1. **OS, User, Tools, Mounts (`run_command`, Exit Code `1` due to `which` missing PowerShell):**
   - `uname -a`: `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux`
   - `/etc/os-release`: `Debian GNU/Linux 12 (bookworm)`
   - `pwd`: `/app/applet`
   - `id`: `uid=0(root) gid=0(root) groups=0(root)`
   - `which pwsh powershell powershell.exe`: `NO_POWERSHELL`
   - `node -v`: `v22.24.0`
   - `npm -v`: `10.9.9`
   - `ls -la /mnt /media`: Both empty (only `.` and `..`).
2. **Remote Channels & Git Check (`run_command`, Exit Code `0`):**
   - `which ssh winrm rdp xfreerdp smbclient`: `NO_REMOTE_TOOLS`
   - `ls -la .git`: `ls: cannot access '.git': No such file or directory`
3. **Security Primitive Grep (`run_command`, Exit Code `0`):**
   - `grep -rnE 'LocalApprovalProvider|JobObject|JOB_OBJECT|CryptProtectData|dpapi|realpathSync\.native|executeVeerTool|VEER_LIVE_TOOLS|companionAuth|createCompanionAdminRouter|CompanionRelayService|FirestoreCompanionStore' server/ server.ts`:
     - Zero matches for `JobObject`, `JOB_OBJECT`, `CryptProtectData`, `dpapi`, `realpathSync.native`.
     - `LocalApprovalProvider` matched only `server/bridge/types.ts`, `permissionValidator.ts`, `executionEngine.ts`, and `executionEngine.test.ts` (mocks).
     - `VEER_LIVE_TOOLS` / `executeVeerTool` matched `server/liveDataEngine.ts` and `server.ts:1478, 1480, 1540, 1984, 2013` (no `companionAuth` guard on `/api/chat` at `server.ts:1306` or `/ws/live` at `server.ts:1915`).

### 5.2 Companion Protocol & Server Integration Evidence (`VERIFIED` in `/app/applet`)

- `server/companion/types.ts:3`: `MAX_COMPANION_MESSAGE_BYTES = 16 * 1024` (`16 KiB` vs. `SecureExecutionEngine` default `maxOutputBytes = 64 * 1024` at `executionEngine.ts:158`).
- `server/companion/types.ts:40`: `ALLOWED_COMPANION_CAPABILITIES = ['connection_status'] as const`.
- `server/companion/relay.ts:80-86`: `INCOMING_TYPES` permits only `PAIR_REQUEST`, `DEVICE_HELLO`, `HEARTBEAT`, `HEARTBEAT_ACK`, `DEVICE_STATUS`.
- `server/companion/relay.ts:226`: `localDeviceSockets` tracks sockets per Cloud Run instance only; no cross-instance command dispatch or `EXEC_RESULT` correlation exists.
- `server.ts:1306` & `server.ts:1915`: `app.post('/api/chat')` and `wss.on('connection')` (`/ws/live`) do not invoke `companionAuth.requireAdmin` or `companionAuth.extractValidSession`.

---

## 6. Testing & Verification

### 6.1 `package.json` Script Inspection (`VERIFIED` in `/app/applet/package.json:6-14`)

- `"lint"`: `"tsc --noEmit"`
- `"test"`: `"tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts"`
- `"build"`: `"vite build"` *(not executed to preserve strict read-only workspace / avoid modifying `dist/`)*

### 6.2 Execution Matrix (Linux `/app/applet` vs. Target Windows `D:\evo-ai-hologram-assistant`)

| Verification Item | Target Environment | Executed? | Exit Code | Observed Result & Notes | Classification |
|---|---|---|---:|---|---|
| **Focused Bridge Tests** (`npx tsx --test server/bridge/__tests__/executionEngine.test.ts`) | Linux `/app/applet` | Yes | `0` | **`58/58` passed**, `0` failed, `0` skipped (`4045.25ms`). Tests 33–37 & 39–58 marked `[MOCKED WINDOWS ON LINUX]` using `createMockChild`, `createMockWindowsSystemRoot`, and temp-dir fixtures. | **`VERIFIED`** on Linux (Mocks only — **NOT** Windows verification) |
| **Companion Security Tests** (`npx tsx --test server/companion/__tests__/*.test.ts`) | Linux `/app/applet` | Yes | `0` | **`131/131` passed**, `0` failed, `0` skipped (`36438.35ms`). Uses `SharedMockFirestoreBackend` & `FileBackedDevCompanionStore` in `os.tmpdir()`. | **`VERIFIED`** on Linux (Mocked Firestore — **NOT** live GCP/Windows) |
| **Full Project Regression** (`npm test -- --reporter=dot`) | Linux `/app/applet` | Yes | `0` | **`189/189` passed**, `0` failed, `0` skipped (`38081.97ms`). | **`VERIFIED`** on Linux ONLY |
| **TypeScript Validation** (`npm run lint`) | Linux `/app/applet` | Yes | `0` | `tsc --noEmit` completed with `0` errors. | **`VERIFIED`** on Linux ONLY |
| **Production Build** (`npm run build`) | Linux `/app/applet` | No | `N/A` | Skipped to obey read-only non-mutation constraint (`vite build` writes `dist/`). | **`UNVERIFIED`** (Read-only skip) |
| **Windows Bridge / Companion / Lint / Build / Live Win32 Tests** | Windows `D:\evo-ai-hologram-assistant` | No | `N/A` | Windows host and PowerShell unreachable (`NO_POWERSHELL`, `NO_REMOTE_TOOLS`). | **`BLOCKED`** |

---

## 7. Security & Regression Assessment

- **Linux `/app/applet` Regression Posture (`PASS` locally on Linux):** All `189/189` unit/integration tests and `tsc --noEmit` pass on `/app/applet` with zero modifications made to source, tests, dependencies, or configuration.
- **Security Gap Matrix (Pre-Flight Readiness):**

| ID | Security Requirement | Current Status | Evidence | Risk | Required Remediation |
|---|---|---|---|---|---|
| **GAP-01** | **Windows source parity** | **`BLOCKED`** / **`UNVERIFIED`** | Linux container `/app/applet` has no `.git` and no channel to `D:\evo-ai-hologram-assistant` (`NO_POWERSHELL`, `NO_REMOTE_TOOLS`). | **CRITICAL** — Developing or trusting assessments without verifying actual Windows source risks parity drift. | Establish authenticated Windows inspection on `D:\evo-ai-hologram-assistant` and compare SHA-256 hashes + `git status`. |
| **GAP-02** | **npm / tsc execution** | **`PARTIALLY VERIFIED`** (Linux mocks) / **`BLOCKED`** (Windows) | `executionEngine.ts:368-491` resolves `node` + `npm-cli.js` / `tsc.js` (`shell: false`, sanitized env), but `L235, 416, 418` check `process.platform` instead of `this.platform`, and live Windows `.cmd`/lifecycle behavior is untested. | **MEDIUM-HIGH** — Live Windows `npm` lifecycle scripts invoke `cmd.exe`; platform-check bug hides mocked Windows path validation differences. | Verify `npm-cli.js` & `tsc.js` live on Windows; switch `L235, 416, 418` to `this.platform`; use `fs.realpathSync.native`. |
| **GAP-03** | **taskkill resolution** | **`PARTIALLY VERIFIED`** (Linux mocks) / **`BLOCKED`** (Windows) | `executionEngine.ts:501-587` pins `%SystemRoot%\System32\taskkill.exe` with zero `PATH` fallback and `shell: false`; `L648-653` relies on English stderr or exit code `128`. | **MEDIUM** — Live Win32 `taskkill.exe /T /F` exit codes, localization, and descendant termination remain unverified on Windows. | Verify real `C:\Windows\System32\taskkill.exe` on target Windows host/locale and pair with Job Objects. |
| **GAP-04** | **Git executable resolution** | **`FAIL`** (Static defect in `/app/applet`) / **`BLOCKED`** (Windows) | `executionEngine.ts:492-497` spawns bare `'git'` via OS `PATH` / `CreateProcessW` search order. | **HIGH** — `PATH` hijacking or unintended `git` binary resolution on Windows. | Resolve and canonicalize an explicit trusted `git.exe` path (rejecting `PATH`-only fallback) and verify on Windows. |
| **GAP-05** | **Windows process-tree containment** | **`MISSING`** | Zero Win32 Job Object references in `server/bridge/executionEngine.ts`. | **HIGH** — Child/grandchild processes become orphaned on Bridge crash or can evade PID-based `taskkill` via breakaway/PID-reuse races. | Wrap spawned Windows processes in a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) alongside `taskkill.exe`. |
| **GAP-06** | **NTFS junction security** | **`PARTIALLY VERIFIED`** (Static `realpathSync`) / **`BLOCKED`** (NTFS) | `permissionValidator.ts` & `executionEngine.ts` use `fs.realpathSync`, zero `fs.realpathSync.native` calls; NTFS unreachable. | **HIGH** — Windows junctions (`mklink /J`), 8.3 short paths, and `subst` reparse points are untested live. | Upgrade Windows path resolution to `fs.realpathSync.native` and verify with live NTFS `mklink /J` tests. |
| **GAP-07** | **Approval provider** | **`MISSING`** | Only `LocalApprovalProvider` interface (`bridge/types.ts:162`) and test mocks (`executionEngine.test.ts:28-51`) exist. | **CRITICAL** — Bridge cannot safely prompt the local Windows user for command authorization. | Implement isolated Windows desktop/CLI `LocalApprovalProvider` bound to `commandId` and SHA-256 `requestDigestSha256`. |
| **GAP-08** | **Persistent replay protection** | **`MISSING`** | `seenCommandIds` & `consumedApprovalDigests` (`permissionValidator.ts:178-181`) are in-memory only; `sentAt`/`expiresAt` (`bridge/types.ts:121-122`) are optional. | **HIGH** — Restarting the Windows Bridge erases replay history; omitted timestamps weaken expiry checks. | Make `sentAt` & `expiresAt` mandatory on `ExecCommandRequest` and persist consumed IDs/digests to ACL-protected `%LOCALAPPDATA%` storage. |
| **GAP-09** | **Persistent audit logging** | **`MISSING`** | `executionEngine.ts:141` stores `auditLogs` in volatile memory (`max 10,000`); `server/companion/` has no audit collection. | **MEDIUM-HIGH** — Forensic history of executed local commands is lost on restart or crash. | Implement append-only hash-chained local JSONL/SQLite audit logs on Windows + Firestore relay audit events. |
| **GAP-10** | **Device credential protection** | **`MISSING`** | No DPAPI (`CryptProtectData`), Credential Manager, or Windows secret store exists in repo. | **HIGH** — Risk of storing `evo_dev_*` credentials in plaintext files or environment configs on Windows. | Seal `deviceCredential` via Windows DPAPI (`CurrentUser` scope) with restrictive NTFS ACLs and zeroize on `4003` revocation. |
| **GAP-11** | **WSS transport** | **`MISSING`** (Client) / **`PARTIALLY VERIFIED`** (Server) | Server `/ws/companion` exists (`wsUpgrade.ts:61`), capped at `16 KiB` (`companion/types.ts:3`); Windows outbound WSS client & TLS validation do not exist. | **HIGH** — No Windows transport; `16 KiB` cap conflicts with `64 KiB` execution output cap (`executionEngine.ts:158`). | Build Windows outbound `wss://` client with strict TLS verification and define command/result framing/chunking (`>= 64 KiB` or Firestore offloading). |
| **GAP-12** | **Companion authentication** | **`VERIFIED`** (Admin/Relay in `/app/applet`) / **`MISSING`** (AI endpoints) | `/api/companion/*` & `/ws/companion` enforce `CompanionAuthController` + `scrypt` (`auth.ts`, `relay.ts`), **but `/api/chat` (`server.ts:1306`) & `/ws/live` (`server.ts:1915`) have NO owner auth**. | **CRITICAL** — Connecting local tools before gating `/api/chat` and `/ws/live` would allow unauthenticated users to trigger Windows commands. | Enforce `CompanionAuthController` owner session authentication on `/api/chat` and `/ws/live` before adding local tools. |
| **GAP-13** | **Command / result correlation** | **`MISSING`** | `ALLOWED_COMPANION_CAPABILITIES` locked to `['connection_status']` (`companion/types.ts:40`); `localDeviceSockets` (`relay.ts:226`) is single-instance only; no `EXEC_COMMAND` / `EXEC_RESULT` / `EXEC_CANCEL`. | **HIGH** — Commands cannot be routed across Cloud Run instances or correlated back to Gemini `functionResponse`. | Add cross-instance Firestore/PubSub command & result routing keyed by `commandId`, `ownerId`, `deviceId`, and `fencingToken`. |

---

## 8. Known Limitations

1. **Windows Host Inaccessible (`BLOCKED`):** The AI Studio execution sandbox is Linux `4.19.0-gvisor` at `/app/applet` with no PowerShell, SSH, WinRM, or Windows filesystem mounts; `D:\evo-ai-hologram-assistant` could not be inspected or tested.
2. **Unverified Source Parity (`UNVERIFIED`):** `/app/applet` contains no `.git` directory (`git status` cannot run) and cannot be diffed against `D:\evo-ai-hologram-assistant`.
3. **Report Location Limitation:** Per Section 10, because `D:\evo-ai-hologram-assistant` is unreachable, this report was saved to `/app/applet/reports/EVO-GAI-LOCAL-003-Windows-Bridge-Preflight-Report.md` rather than `D:\evo-ai-hologram-assistant\reports\EVO-GAI-LOCAL-003-Windows-Bridge-Preflight-Report.md`.
4. **Mocked Tests Only:** `executionEngine.test.ts` Tests 33–37 and 39–58 use mocked Windows `ChildProcess`/directory fixtures on Linux, and `server/companion/__tests__/*.test.ts` use `SharedMockFirestoreBackend` and `FileBackedDevCompanionStore`. Neither live Win32 runtime nor live Cloud Firestore was tested.
5. **Production Build Not Run:** `npm run build` was intentionally not executed to respect the strict prohibition against creating or modifying project files/artifacts.

---

## 9. Acceptance Criteria

| Acceptance Criterion | Status | Classification | Evidence Summary |
|---|---|---|---|
| 1. Execution environment & host access authenticated | **MET (Negative Gate)** | **`VERIFIED`** / **`BLOCKED`** | Confirmed Linux gVisor (`/app/applet`), Node `v22.24.0`, npm `10.9.9`, `NO_POWERSHELL`, `NO_REMOTE_TOOLS`, `D:\evo-ai-hologram-assistant` unreachable. |
| 2. Windows source parity verified | **NOT MET** | **`BLOCKED`** / **`UNVERIFIED`** | All 14 files hashed & inventoried in `/app/applet`, but parity with `D:\evo-ai-hologram-assistant` cannot be established. |
| 3. Execution engine security (A–E) inspected | **MET (Static `/app/applet`) / BLOCKED (Live Windows)** | **`PARTIALLY VERIFIED`** / **`MISSING`** / **`BLOCKED`** | Documented bare `'git'` `PATH` defect, missing Job Objects, missing `fs.realpathSync.native`, `process.platform` check mismatch, and `BLOCKED` live NTFS/`taskkill.exe` checks. |
| 4. Approval & replay persistence assessed | **MET** | **`MISSING`** (Production provider & persistence) | Confirmed `LocalApprovalProvider` production UI and persistent replay/audit stores are absent. |
| 5. Windows Bridge 12-component readiness assessed | **MET** | **`MISSING`** / **`PARTIALLY VERIFIED`** | All 12 readiness items explicitly assessed with evidence. |
| 6. Read-only verification & strict non-modification enforced | **MET** | **`VERIFIED`** | Zero source/test/config/git edits; Linux `npm test` (`189/189`) and `npm run lint` (`0` errors) recorded and explicitly separated from `BLOCKED` Windows tests. |
| 7. Security Gap Matrix & 11-section report generated | **MET** | **`VERIFIED`** | Saved as new report `/app/applet/reports/EVO-GAI-LOCAL-003-Windows-Bridge-Preflight-Report.md` with location limitation explicitly disclosed. |

---

## 10. Final Verdict

### **`BLOCKED`**

Per Section 9 ("Final Readiness Decision"):
- Actual Windows project access (`D:\evo-ai-hologram-assistant`) and Windows runtime execution capabilities are **unavailable** from this Google AI Studio Linux gVisor sandbox (`NO_POWERSHELL`, `NO_REMOTE_TOOLS`, no NTFS mount).
- Windows source parity (`UNVERIFIED`) and live Windows security/runtime verification (`BLOCKED`) cannot be established using Linux containers or mocked unit tests.
- In addition, static inspection of `/app/applet` confirms prerequisite pre-flight gaps that must be resolved before Windows Local Bridge deployment (unauthenticated `/api/chat` & `/ws/live`, bare `'git'` `PATH` resolution, missing Windows Job Objects, missing `fs.realpathSync.native`, missing production `LocalApprovalProvider`, volatile replay/audit state, and missing Windows Bridge client/DPAPI/correlation layers).

---

## 11. Next Step

**STOP.** Await explicit owner authorization before implementing any remediation, Trusted Application Handler, Windows Local Bridge, or Level 1 programming intelligence work.

**Recommended Single Next Task:**
**Run Read-Only Windows Source Parity & Live Runtime Pre-Flight Verification Directly on the Actual Windows Host (`D:\evo-ai-hologram-assistant`)** — establish an authorized Windows execution session (or run the read-only hash/git/`npm test`/Windows Tests A–H check locally on `D:\evo-ai-hologram-assistant`) to verify exact source parity with `/app/applet` and observe live Win32 `node.exe`, `npm-cli.js`, `tsc.js`, `taskkill.exe`, `git.exe`, and NTFS `mklink /J` behavior before approving Remediation 05 or Bridge implementation.
