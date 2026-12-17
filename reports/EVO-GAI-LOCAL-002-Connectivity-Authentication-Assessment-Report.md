# EVO-GAI-LOCAL-002 — Windows Local Bridge: Connectivity & Authentication Assessment Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-002` |
| **Title** | Windows Local Bridge — Connectivity & Authentication Assessment |
| **Authorization Mode** | Strictly Read-Only Inspection, Architecture Analysis & Security Assessment (zero source, test, dependency, configuration, database, infrastructure, or Git modifications) |
| **Observed Execution Environment** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (`/app/applet`) |
| **Target Windows Project Path** | `D:\evo-ai-hologram-assistant` *(Unreachable from Linux sandbox — **`UNVERIFIED`**)* |
| **Report Artifact** | `reports/EVO-GAI-LOCAL-002-Connectivity-Authentication-Assessment-Report.md` |
| **Assessment Date** | `2026-12-16` |

---

## 2. Executive Summary

A complete, read-only source and architecture inspection of `/app/applet` establishes that EVO already possesses **two strongly hardened, independently tested security subsystems**, alongside **five critical integration gaps** that currently prevent end-to-end execution between Google AI Studio EVO and `D:\evo-ai-hologram-assistant`:

1. **What Already Exists (`VERIFIED` in `/app/applet`):**
   - **Gemini Function Calling Loop (`server.ts`, `server/liveDataEngine.ts`):** Both text chat (`POST /api/chat` via `ai.models.generateContent`) and live voice (`WS /ws/live` via `liveAi.live.connect`) declare structured `@google/genai` `FunctionDeclaration[]` tools (`VEER_LIVE_TOOLS`) and dispatch them through `executeVeerTool()` before feeding `functionResponse` / `sendToolResponse()` back into the same Gemini conversation.
   - **Distributed Companion Cloud Relay (`server/companion/*`):** A production-oriented, multi-instance outbound-WSS pairing and connection relay (`/ws/companion`, `/api/companion/*`, `FirestoreCompanionStore`) featuring owner session/CSRF auth, keyed HMAC pairing codes, manual owner approval, X25519 + HKDF-SHA256 + AES-256-GCM cross-instance credential sealing, salted `scrypt` device credentials, atomic device/instance leases with monotonic fencing tokens, distributed replay deduplication, distributed sliding-window rate limiting, and immediate cross-instance revocation.
   - **Local Bridge Validator & Execution Engine (`server/bridge/*`):** Phase 2 Remediations 01–04 hardened `LocalPermissionValidator` (`951` lines) and `SecureExecutionEngine` (`1,344` lines) with a strict `COMMAND_CATALOG` (11 commands), mandatory `commandId` + timing-safe SHA-256 `requestDigestSha256` binding, post-approval expiry and mutation rechecks, `git_diff` magic/symlink containment, `shell: false`, sanitized child environments, deterministic `node`/`npm-cli.js`/`tsc.js`/`taskkill.exe` path checks, and bounded `AbortSignal`/process-tree termination. All `189/189` automated tests and `tsc --noEmit` (`0` errors) pass on Linux.

2. **What Is Missing or Unverified (`MISSING` / `UNVERIFIED`):**
   - **No Trusted Application Handler or AI Endpoint Auth:** Neither `/api/chat` nor `/ws/live` verifies an authenticated Companion owner session (`docs/SECURITY_STATUS.md:53`), and `VEER_LIVE_TOOLS` / `executeVeerTool` have zero local-bridge tool declarations, command schema validators, or async correlation dispatchers.
   - **Strict Relay Protocol & Size Lockout:** `server/companion/types.ts:40` locks `ALLOWED_COMPANION_CAPABILITIES` strictly to `['connection_status']`, `relay.ts:80-86` allows only pairing/heartbeat/status frames (`MAX_COMPANION_MESSAGE_BYTES = 16 KiB` vs `SecureExecutionEngine`'s `64 KiB` output cap), and `CompanionRelayService` lacks cross-instance command dispatch/result correlation when `/api/chat` and `/ws/companion` terminate on different Cloud Run instances.
   - **No Windows Local Bridge Client, Secret Store, or `LocalApprovalProvider`:** No outbound WSS client daemon exists for Windows, no DPAPI/Credential Manager storage or user-level lifecycle management exists, and `LocalApprovalProvider` (`server/bridge/types.ts:162-164`) exists only as a TypeScript interface with test mocks.
   - **Missing Tier 1 File Inspection & Tier 3/4 Catalog Operations:** `COMMAND_CATALOG` (`server/bridge/types.ts:35-113`) contains verification/CLI tools (`npm_*`, `git_*`, `tsc_*`, `node_version`) but lacks safe workspace file listing/reading (`Tier 1`) or controlled modification (`Tier 3`) primitives.
   - **Live Windows Host & Live Firestore Remain `UNVERIFIED`:** The current execution environment is a Linux gVisor container (`/app/applet`) with no Git metadata and no channel to `D:\evo-ai-hologram-assistant`; Windows runtime tests in `executionEngine.test.ts` use Linux mocks, and `FirestoreCompanionStore` tests use `SharedMockFirestoreBackend`.

**Final Verdict:** **`CONDITIONAL PASS`** — The existing Companion Relay and Local Bridge core modules form a sound security foundation that can be extended without inventing a second competing authentication architecture, provided implementation follows a strict gated sequence addressing the authentication, transport, correlation, approval-provider, and live Windows verification prerequisites documented below.

---

## 3. Initial Project State

Direct read-only inspection of the current execution environment established the following baseline:

| Inspection Dimension | Observed Fact (`VERIFIED` in `/app/applet`) | Target Windows Host (`D:\evo-ai-hologram-assistant`) |
|---|---|---|
| **Operating System** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (Google AI Studio Linux gVisor sandbox) | **`UNVERIFIED`** (Expected Windows 10/11 + NTFS) |
| **Project Root** | `/app/applet` (overlayfs container root) | **`UNVERIFIED`** (`D:\evo-ai-hologram-assistant` — distinct filesystem, NOT mounted or accessible here) |
| **Node.js Version** | `v22.24.0` | **`UNVERIFIED`** |
| **npm Version** | `10.9.9` | **`UNVERIFIED`** |
| **TypeScript Version** | `7.0.2` (`package.json:38`, `npm run lint` -> `tsc --noEmit`) | **`UNVERIFIED`** |
| **Git Repository Status** | Not a Git repository (`git status` exited `128`: `fatal: not a git repository (or any of the parent directories): .git`) | **`UNVERIFIED`** |
| **Windows Execution Channel** | None (`ssh`, `powershell`, `pwsh`, `winrm`, and `/root/.ssh` absent; no Windows volume mounts) | **`UNVERIFIED`** — Live Windows connectivity classified **`UNVERIFIED`** |
| **Local Workspace Parity** | Matches post-Remediation-04 codebase (`server.ts`: 2,313 newlines, `server/companion/`: 7 files, `server/bridge/`: 3 implementation files) | **`UNVERIFIED`** (No evidence comparing `/app/applet` with `D:\evo-ai-hologram-assistant`) |

### Key Files Present in `/app/applet`
- **Core Server & WS Upgrade:** `server.ts` (`2,314` lines), `server/wsUpgrade.ts` (`85` lines), `server/liveDataEngine.ts` (`1,869` lines), `server/selfDevEngine.ts` (`393` lines).
- **Companion Relay (`server/companion/`):** `types.ts` (`750` lines), `crypto.ts` (`418` lines), `auth.ts` (`492` lines), `rateLimiter.ts` (`96` lines), `routes.ts` (`294` lines), `relay.ts` (`4,662` lines), `store.ts` (`6,191` lines), plus 4 test suites (`131` tests).
- **Local Bridge (`server/bridge/`):** `types.ts` (`235` lines), `permissionValidator.ts` (`952` lines), `executionEngine.ts` (`1,345` lines), plus `executionEngine.test.ts` (`2,615` lines, `58` tests).
- **Frontend Companion Management UI:** `src/components/CompanionPanelModal.tsx` (`940` lines), mounted in `src/App.tsx:240, 1923`.
- **Historical Context Documents:** `docs/COMPANION_PROTOCOL.md`, `docs/PROJECT_ARCHITECTURE.md`, `docs/SECURITY_STATUS.md`, and `reports/EVO-GAI-LOCAL-001-*` (including `Phase-2-Windows-Verification-Report.md` confirming Windows runtime remains `BLOCKED` / `UNVERIFIED`).

---

## 4. Implementation Details / Inspection Findings

### 4.1 Existing Companion Architecture Inspection (`server/companion/*` & `server/wsUpgrade.ts`)

All 14 required Companion subsystems were inspected directly in `/app/applet/server/companion/`:

| # | Subsystem | Inspection Finding (`VERIFIED` in source) | Exact File, Symbol & Line Numbers |
|---|---|---|---|
| **1** | **Device Pairing** | Owner generates single-use 12-char pairing code (`60-bit` entropy from unambiguous alphabet, 5-min TTL). Code is stored only as keyed HMAC-SHA256 hash. Incoming `PAIR_REQUEST` validates & atomically consumes code (`active` -> `consumed`) and creates a `pending_approval` request. **Never auto-approves**; waits for owner POST approval. | `crypto.ts`: `generatePairingCode` (`L8-16`), `hashPairingCode` (`L26-32`); `relay.ts`: `generatePairingCode` (`L961-995`), `handlePairRequest` (`L2925-3082`), `approvePairingRequest` (`L1156-1672`), `rejectPairingRequest` (`L1674-1727`); `store.ts`: `approvePairingAtomically` (`L1551-1615`). |
| **2** | **X25519 Key Exchange** | When `PAIR_REQUEST` arrives on Instance A, Instance A generates an ephemeral X25519 keypair, stores the private key **in volatile socket memory only** (`LocalPendingPairHandle.ephemeralPrivateKey`), and writes SPKI DER base64url `deliveryPublicKey` to Firestore `PairingRequestRecord`. **Scope Note:** X25519 seals the one-time credential between Relay Instance B (approver) and Relay Instance A (socket holder) via Firestore `PairingEventRecord` — it is **NOT** end-to-end device-to-handler encryption across the relay. | `crypto.ts`: `EphemeralPairingKeyPair` (`L226-234`), `generateEphemeralPairingKeyPair` (`L236-243`); `types.ts`: `PairingRequestRecord.deliveryPublicKey` (`L109`), `SealedCredentialEnvelope` (`L377-384`); `relay.ts`: `LocalPendingPairHandle` (`L120-132`), `handlePairRequest` (`L2999-3023`), `pollPairingEvents` (`L3991-4186`). |
| **3** | **AES-256-GCM Credential Sealing** | Approving instance generates 256-bit `evo_dev_*` credential, performs X25519 ECDH with `deliveryPublicKey`, derives a 32-byte AES key via `crypto.hkdfSync('sha256', sharedSecret, salt, info, 32)` where `salt` includes HMAC domain binding with `pairingHashSecret`, encrypts with AES-256-GCM + AAD (`requestId\|deviceId\|ownerId\|targetInstanceId\|targetConnectionId`), and zeroes ephemeral buffers (`sharedSecret.fill(0)`, `aesKey.fill(0)`, `plaintext.fill(0)`). | `crypto.ts`: `PairingSealContext` (`L245-253`), `sealDeviceCredential` (`L287-341`), `unsealDeviceCredential` (`L348-417`); `relay.ts`: `approvePairingRequest` (`L1370-1410`), `pollPairingEvents` (`L4040-4110`). |
| **4** | **HMAC Pairing Authentication** | Pairing codes are hashed with keyed `crypto.createHmac('sha256', serverSecret)` (`pairingHashSecret`) and compared using `timingSafeEqualHex`. Credential sealing also mixes `pairingHashSecret` into HKDF salt (`computeSealingSalt`), preventing raw Firestore writers without `pairingHashSecret` from forging valid sealed events. | `crypto.ts`: `hashPairingCode` (`L26-32`), `timingSafeEqualHex` (`L34-46`), `sealDeviceCredential` (`L296-303`); `relay.ts`: `CompanionRelayService` constructor (`L556-560` in `server.ts`, wired to `companionAuth.config.sessionSecret`). |
| **5** | **Replay Protection** | Every WS message passes `validateEnvelopeStructure` (`protocolVersion === 1`, `MESSAGE_ID_REGEX` 8–128 printable ASCII, `sentAt` within `±5 min` `MESSAGE_TIMESTAMP_SKEW_MS`) and distributed deduplication `registerDistributedReplayId` storing `hashReplayId` in Firestore `evo_companion_replay_ids` (`exists: false`, `REPLAY_ID_TTL_MS = 11 min`) **after** pre-replay auth/rate checks. *(Note: This supersedes outdated note in `docs/SECURITY_STATUS.md:52`.)* | `types.ts`: `MESSAGE_TIMESTAMP_SKEW_MS` (`L7`), `REPLAY_ID_TTL_MS` (`L19`), `ReplayIdRecord` (`L412-422`); `crypto.ts`: `hashReplayId` (`L211-224`); `relay.ts`: `validateEnvelopeStructure` (`L2811-2882`), `registerDistributedReplayId` (`L2884-2923`); `store.ts`: `registerMessageReplayAtomically` (`L4061-4094`). |
| **6** | **Device Authentication** | `generateDeviceCredential()` creates `'evo_dev_' + 32 random bytes base64url`. Only `scrypt$<salt>$<64B-hex>` verifier is stored (`CompanionDeviceRecord.credentialVerifier`). On `DEVICE_HELLO`, `handleDeviceHello` verifies device existence, `pairingStatus === 'authorized'`, and `verifyCredential()` (`scryptSync` + `timingSafeEqual`). Revoked devices receive `DISCONNECT` (`DEVICE_REVOKED`) + WS close `4003`. | `crypto.ts`: `generateDeviceCredential` (`L48-51`), `createCredentialVerifier` (`L53-57`), `verifyCredential` (`L59-71`); `types.ts`: `CompanionDeviceRecord` (`L118-135`), `toPublicDevice` (`L724-739`); `relay.ts`: `handleDeviceHello` (`L3084-3339`), `disconnectRevokedSocket` (`L3341-3356`). |
| **7** | **Lease & Fencing Mechanisms** | **Instance lease:** `RelayInstanceRecord` (`45s` TTL, `15s` renewal via `renewInstanceHeartbeatOnce`, `registrationGeneration` epoch check, `fenceLocalInstance` on conflict/outage, bounded paginated stale-instance sweep). **Device connection lease:** `DeviceConnectionRecord` (`90s` TTL, monotonic `fencingToken`, causal `create`/`takeover` preconditions in `registerDeviceConnectionAtomically`, atomic `releaseDeviceConnectionAndMarkDisconnectedAtomically`). | `types.ts`: `INSTANCE_LEASE_TTL_MS` (`L12`), `DEVICE_CONNECTION_LEASE_TTL_MS` (`L9`), `RelayInstanceRecord` (`L231-243`), `DeviceConnectionRecord` (`L252-270`); `relay.ts`: `ensureInstanceRegistered` (`L498-640`), `renewInstanceHeartbeatOnce` (`L642-769`), `cleanupStaleInstancesOnce` (`L852-955`), `fenceLocalInstance` (`L3392-3428`), `renewAndValidateLocalLease` (`L3704-3811`); `store.ts`: `registerDeviceConnectionAtomically` (`L3108-3284`). |
| **8** | **Heartbeat Validation** | Server emits `HEARTBEAT` every `30s` (`HEARTBEAT_INTERVAL_MS`); sockets inactive `>= 90s` (`HEARTBEAT_TIMEOUT_MS`) are closed (`4008`). Incoming `HEARTBEAT` / `HEARTBEAT_ACK` / `DEVICE_STATUS` call `renewAndValidateLocalLease` and field-only `updateDeviceHeartbeat` (`PATCH updateMask.fieldPaths=lastSeenAt`, verifying `ownerId` + `pairingStatus === 'authorized'`), preventing concurrent heartbeats from reviving revoked devices. | `types.ts`: `HEARTBEAT_INTERVAL_MS` (`L5`), `HEARTBEAT_TIMEOUT_MS` (`L6`); `relay.ts`: `handleHeartbeat` (`L3550-3596`), `handleHeartbeatAck` (`L3598-3633`), `handleDeviceStatus` (`L3635-3702`), `startHeartbeatMonitor` (`L4434-4560`); `store.ts`: `updateDeviceHeartbeat` (`L2187-2250`). |
| **9** | **Session Authorization** | `CompanionAuthController` fails closed (`503 CONFIGURATION_REQUIRED`) if `EVO_COMPANION_ADMIN_PASSWORD` or `EVO_COMPANION_SESSION_SECRET` (`>= 32` chars) is absent. Login uses `verifyAdminPassword` (`scrypt` + `timingSafeEqual`), issues HMAC-signed `HttpOnly` cookie (`evo_companion_session`, `8h` TTL, `SameSite=None; Secure; Partitioned` in prod HTTPS). Mutations check `Origin` + session-bound HMAC `X-CSRF-Token`. Logout persists keyed HMAC `sessionIdHash` to `evo_companion_revoked_sessions`. Proxy hops (`resolveTrustProxyHops`) prevent header spoofing. | `auth.ts`: `getCompanionAuthConfig` (`L38-69`), `resolveTrustProxyHops` (`L71-88`), `resolveClientIpFromIncomingMessage` (`L141-184`), `isHttpsRequest` (`L215-235`), `CompanionAuthController` (`L289-491`); `crypto.ts`: `verifyAdminPassword` (`L77-83`), `signSessionToken`/`verifySessionToken` (`L92-156`), `computeCsrfToken`/`verifyCsrfToken` (`L183-209`); `routes.ts`: `createCompanionAdminRouter` (`L38-293`). |
| **10** | **Rate Limiting** | `DistributedRateLimiter` uses keyed HMAC bucket hashes in Firestore `:commit` CAS for `admin_login` (`5/15m`), `pair_request` (`10/10m`), and `device_auth` (`15/10m`). Authenticated WS sockets enforce in-memory `authDeviceMessageWindows` (`20 msgs / 60s` per `deviceId`). WS admission caps `MAX_WS_CONNECTIONS_GLOBAL` (`256`), `MAX_WS_CONNECTIONS_PER_IP` (`32`), `UNAUTH_WS_IDLE_TIMEOUT_MS` (`15s`), and `MAX_SOCKET_ABUSE_STRIKES` (`8`). | `rateLimiter.ts`: `DistributedRateLimiter` (`L27-95`); `crypto.ts`: `hashRateLimitKey` (`L169-181`); `types.ts`: `AUTH_MESSAGE_RATE_LIMIT_*`, `MAX_WS_*` (`L20-25`); `relay.ts`: `PAIR_RATE_POLICY`/`DEVICE_AUTH_RATE_POLICY`, `consumeAuthDeviceMessageQuota` (`L2501-2512`), `recordSocketAbuse` (`L2467-2499`); `store.ts`: `consumeRateLimitAtomically` (`L2472-2614`). |
| **11** | **WebSocket Connection Handling** | Strict HTTP upgrade router (`createServerUpgradeHandler`) permits only `/ws/live`, `/ws/companion`, and dev-only Vite HMR; rejects and destroys all other paths with HTTP `404`. `CompanionRelayService.onConnection` enforces connection caps, proxy-resolved IP checks, idle auth timeout, `maxPayload` (`16 KiB`), and abuse strike limits. | `server/wsUpgrade.ts`: `createServerUpgradeHandler` (`L41-84`), `rejectUpgradeSocket` (`L16-24`); `server.ts`: `server.on('upgrade', ...)` (`L1894-1913`); `relay.ts`: `onConnection` (`L2514-2567`); `types.ts`: `MAX_COMPANION_MESSAGE_BYTES` (`L3`). |
| **12** | **Relay Message Routing** | **Strictly locked to status only.** `ALLOWED_COMPANION_CAPABILITIES = ['connection_status']` (`sanitizeCapabilities` strips anything else). `INCOMING_TYPES` accepts only `PAIR_REQUEST`, `DEVICE_HELLO`, `HEARTBEAT`, `HEARTBEAT_ACK`, `DEVICE_STATUS`. `CompanionOutgoingType` emits only pairing/auth/heartbeat/disconnect/error. **Zero** command dispatch, cross-instance command routing, or result correlation exists. Also `localDeviceSockets` only tracks sockets on the local Cloud Run instance. | `types.ts`: `ALLOWED_COMPANION_CAPABILITIES` (`L40`), `CompanionIncomingType` (`L43-48`), `CompanionOutgoingType` (`L50-57`), `sanitizeCapabilities` (`L741-749`); `relay.ts`: `INCOMING_TYPES` (`L80-86`), `localDeviceSockets` (`L226`), `handleMessage` (`L2638-2809`). |
| **13** | **Disconnection & Reconnection** | Reconnecting with valid `DEVICE_HELLO` performs causal takeover (`precondition.mode = 'takeover'`), bumps `fencingToken`, and disconnects superseded socket with `DISCONNECT` (`REPLACED_BY_NEW_CONNECTION`, close `4000`). Normal disconnect atomically releases lease & marks device `disconnected` only if `connectionId` & `fencingToken` match. `revokeDevice` writes `RevocationEventRecord` polled every `1s` (paginated, bounded backoff) by peer instances to terminate remote sockets (`4003`). | `relay.ts`: `handleClose` (`L2569-2636`), `disconnectSupersededSocket` (`L3358-3373`), `revokeDevice` (`L1904-2134`), `pollRevocationEvents` (`L3929-3989`), `reconcileLocalConnectionsOnce` (`L823-850`); `store.ts`: `releaseDeviceConnectionAndMarkDisconnectedAtomically` (`L3600-3714`), `revokeDeviceAtomicallyWithEvent` (`L2113-2185`). |
| **14** | **Existing Audit Logging** | `server/companion/` has **no** dedicated persistent audit trail collection (only `RevocationEventRecord` and `PairingEventRecord` operational event tables). `server/bridge/executionEngine.ts` maintains an **in-memory** `auditLogs: ExecutionAuditLogRecord[]` (`maxAuditLogs = 10,000`, FIFO-evicted, lost on restart, no cryptographic chaining or disk persistence). | `executionEngine.ts`: `auditLogs` (`L141`), `getAuditLogs` (`L180-185`), `appendAuditLog` (`L191-199`); `bridge/types.ts`: `ExecutionAuditLogRecord` (`L218-234`). |

#### Existing Bridge Inspection Notes (`server/bridge/*` — Phase 2 Remediations 01–04 Baseline)
- **What is verified in `/app/applet`:** `LocalPermissionValidator` (`permissionValidator.ts:166-951`) enforces `COMMAND_CATALOG` (`npm_version`, `npm_test`, `npm_lint`, `npm_build`, `git_status`, `git_diff`, `git_log`, `git_rev_parse`, `tsc_check`, `tsc_version`, `node_version`), mandatory `commandId` + timing-safe SHA-256 `requestDigestSha256` binding, post-prompt expiration + mutation rechecks, `git_diff` magic/traversal/symlink containment, and fail-closed rejection without `LocalApprovalProvider`. `SecureExecutionEngine` (`executionEngine.ts:127-1344`) verifies canonical paths for `node`, `npm-cli.js`, `tsc.js`, and `%SystemRoot%\System32\taskkill.exe`, sanitizes child env (`SAFE_ENV_KEYS`), enforces `shell: false`, caps output at `64 KiB` (configurable up to `512 KiB`), and enforces `AbortSignal` / timeout / concurrency limits (`max 4`, up to `16`).
- **Residual findings in `server/bridge/*` relevant to `EVO-GAI-LOCAL-002`:**
  1. `resolveExecutionTarget` for `'git'` (`executionEngine.ts:492-497`) resolves bare `'git'` via OS `PATH` / `CreateProcessW` search order rather than a canonical absolute `git.exe` path.
  2. `validateAbsoluteHostPath` (`executionEngine.ts:235`) and `resolveTscCliEntrypoint` (`executionEngine.ts:416`) check `process.platform === 'win32'` instead of `this.platform === 'win32'`.
  3. `seenCommandIds` / `consumedApprovalDigests` (`permissionValidator.ts:178-181`) and `auditLogs` (`executionEngine.ts:141`) are volatile in-memory only; `request.sentAt` / `request.expiresAt` are still optional on `ExecCommandRequest` (`bridge/types.ts:121-122`).
  4. Non-English Windows locales for `taskkill.exe` rely solely on exit code `128` for already-exited classification (`executionEngine.ts:648-653`).

---

### 4.2 Google AI Studio Integration Assessment

#### A. Gemini Function Calling (How EVO Currently Exposes & Executes Tools)
- **Tool Declarations (`server/liveDataEngine.ts:919-1243`):** EVO uses the `@google/genai` SDK (`package.json:25` `"@google/genai": "^3.9.0"`) to register 17 cloud/UI tools in `VEER_LIVE_TOOLS: FunctionDeclaration[]`.
- **Chat Path (`POST /api/chat`, `server.ts:1306-1613`):**
  - Calls `ai.models.generateContent` (`server.ts:1469-1489`) with `tools: [{ functionDeclarations: VEER_LIVE_TOOLS }]` (plus `{ googleSearch: {} }` and `{ urlContext: {} }` in hybrid mode).
  - Runs a bounded multi-turn loop (`for (let round = 0; round < 3; round++)`, `server.ts:1529-1582`), inspects `response.functionCalls`, executes each call via `executeVeerTool(...)` (`server.ts:1540`), and appends `{ role: 'user', parts: [{ functionResponse: { id: call.id, name, response: { result: execResult.data } } }] }` (`server.ts:1563-1576`) before calling `runChatModel()` again so results return in the **same conversation turn**.
- **Live Audio Path (`WS /ws/live`, `server.ts:1915-2235`):**
  - Opens `liveAi.live.connect` (`server.ts:1975-1991`) with `tools: [{ functionDeclarations: VEER_LIVE_TOOLS }]`.
  - Intercepts `message.toolCall?.functionCalls` (`server.ts:2000-2074`), runs `executeVeerTool(...)`, streams tool activity/artifacts to the browser socket, and calls `activeSession.sendToolResponse({ functionResponses: responses })` (`server.ts:2066`).
- **Critical Security Finding (`VERIFIED`):**
  - Neither `POST /api/chat` (`server.ts:1306`) nor `WS /ws/live` (`server.ts:1915`) requires `companionAuth.requireAdmin` or any owner session verification (`docs/SECURITY_STATUS.md:53`). **Any unauthenticated caller who can reach the applet URL can invoke Gemini chat/voice and trigger tools.** Adding Windows local-bridge tools to `VEER_LIVE_TOOLS` without gating `/api/chat` and `/ws/live` behind owner authentication would expose Windows command dispatch to unauthenticated web requests.
  - Because tool execution happens inside trusted Node.js server code (`server.ts`) rather than inside the Gemini model, **approval CAN be enforced completely outside model control** — provided the Trusted Application Handler strips/ignores any model-supplied approval fields and routes through the Companion Relay to the Windows Local Bridge's `LocalPermissionValidator` + `LocalApprovalProvider`.

#### B. Trusted Application Handler Assessment (`MISSING`)
- **Current Status:** **`MISSING`**. `executeVeerTool()` (`server/liveDataEngine.ts:1244-1745`) handles only cloud APIs, transient temp-file generation, and sandboxed prompt-level `selfDevelopUpgrade` (which explicitly states *"Do NOT claim to edit source code files, restart servers, or run shell commands"* at `selfDevEngine.ts:160`).
- **Required Missing Responsibilities for the Trusted Application Handler:**
  1. **Strict Function-Call & Schema Validation:** Validate Gemini `call.name` and `call.args` against an explicit local-tool schema allowlist (`commandKey`, bounded `args`, relative `workingDir`, optional `reason`), never accepting shell strings, executables, `approved` flags, or `requestDigestSha256` from the model.
  2. **Owner Authentication & Session Binding:** Require verified `CompanionAuthController` owner session (`req` cookie / WS upgrade cookie or short-lived server-minted WS ticket) mapped to `ownerId`, and verify target `deviceId` belongs to `ownerId` and has `pairingStatus === 'authorized'`.
  3. **Request Identity & Correlation:** Mint cryptographically unique `commandId` + `messageId` + `correlationId` server-side; enforce `sentAt` and bounded `expiresAt` (`<= 2–5 min`); register in-flight correlation waiters.
  4. **Cross-Instance & Timeout Handling:** Route commands even if `/api/chat` lands on Cloud Run Instance A while the Windows device WSS terminates on Instance B; handle long-running local approvals (human prompt latency `30s–120s`) cleanly without hitting browser/proxy HTTP timeouts (e.g., async job/SSE or Live WS non-blocking status updates with prompt/poll/resume).
  5. **Idempotency & Duplicate Prevention:** Deduplicate Gemini retries or duplicate `call.id` invocations per conversation turn.
  6. **Sanitized Result & Error Delivery:** Truncate/sanitize stdout/stderr and structured error codes before returning `functionResponse` to Gemini (preventing secret exfiltration or prompt injection from uncontrolled tool stdout into model context).

#### C. AI Studio & Host Capability Boundaries

| Layer | Actual Capabilities | Explicit Limitations (Cannot Do) |
|---|---|---|
| **1. Gemini Model** (`gemini-4-hydrogen` / `gemini-3.5-flash-lite` / `gemini-4-live`) | Generates natural language and structured `functionCall` JSON matching `VEER_LIVE_TOOLS` declarations; interprets returned `functionResponse` payloads. | Cannot open sockets, touch `D:\evo-ai-hologram-assistant`, run PowerShell/cmd, store secrets safely, or grant/verify permissions. |
| **2. Google AI Studio Client & Linux Sandbox** (`src/`, `/app/applet` gVisor) | Browser React UI renders chat, voice, and `CompanionPanelModal`; AI Studio sandbox runs the Node.js preview server inside Linux gVisor. | Browser cannot bypass CORS/OS sandboxing to spawn local Windows processes; Linux gVisor container has zero access to Windows NTFS, `D:\`, or Win32 APIs. |
| **3. EVO Backend Server / Companion Relay** (`server.ts`, `server/companion/*`) | Holds `GEMINI_API_KEY`, `EVO_COMPANION_*` secrets, and Firestore service credentials; authenticates owner sessions; terminates outbound `/ws/companion` WSS from Windows; enforces rate limits, leases, fencing, and revocation. | Runs on GCP Cloud Run / Linux; has no direct filesystem access to the user's PC; MUST NOT execute arbitrary OS commands locally or trust model-supplied approvals. |
| **4. Windows Host & Local Bridge** (Target PC: `D:\evo-ai-hologram-assistant`) | Initiates outbound TLS `WSS` to Cloud Run `/ws/companion`; stores device credential in Windows DPAPI/Credential Manager; enforces `LocalPermissionValidator` + human `LocalApprovalProvider`; executes allowlisted commands inside `D:\evo-ai-hologram-assistant` via `SecureExecutionEngine`. | Not present in this repository yet; unreachable unless the user explicitly installs, pairs, and runs the Windows Local Bridge client on the PC. |

---

### 4.3 Windows Local Bridge Feasibility & Architecture

Reusing `server/companion/` as the **sole** authentication, pairing, revocation, and transport plane is strongly feasible and avoids creating a competing security architecture.

#### Existing Architecture Diagram (`/app/applet` Current State)

```text
+-----------------------+     HTTPS /api/chat (NO OWNER AUTH!)     +----------------------------------+
| Browser Client (EVO)  | ---------------------------------------> | server.ts (Node.js / Cloud Run)  |
| - Chat / Voice UI     |     WSS /ws/live   (NO OWNER AUTH!)      |  ├─ @google/genai + VEER_LIVE_TOOLS|
| - CompanionPanelModal | <--------------------------------------> |  │   └─ executeVeerTool() (cloud)  |
+-----------------------+     HTTPS /api/companion/* (Auth+CSRF)   |  ├─ CompanionAuthController       |
                                                                   |  └─ CompanionRelayService          |
+-----------------------+     Outbound WSS /ws/companion           |      (ALLOWED: connection_status; |
| External Windows PC   | - - - (NOT IMPLEMENTED IN REPO) - - - -> |       NO exec routing/handler)   |
| (D:\evo-ai-hologram-  |                                          +----------------+-----------------+
|  assistant)           |                                                           | Firestore REST v1
| [server/bridge/* code |                                                           v
|  exists in repo only] |                                          +----------------------------------+
+-----------------------+                                          | Cloud Firestore (Unverified live)|
                                                                   +----------------------------------+
```

#### Proposed End-to-End Architecture Diagram

```text
[Browser: EVO Chat / Voice + Companion UI]
       │ HTTPS /api/chat or WSS /ws/live (Gated by Owner Session Auth!)
       ▼
[Cloud Run Instance A — server.ts]
  ├─ @google/genai (VEER_LIVE_TOOLS + local_exec_* declarations)
  ├─ Trusted Application Handler (Schema check, ownerId check, requestId/commandId mint)
  └─ Companion Command Dispatcher ──(if device WSS is on Instance B)──► [Firestore / Command Queue]
       │ (if device WSS is local, or polled/claimed by Instance B)             │
       ▼                                                                      ▼
[Cloud Run Instance A or B — CompanionRelayService (/ws/companion)] ◄─────────┘
       │ TLS 1.2/1.3 Outbound WSS (Authenticated Device + Fencing Token + Replay ID)
       ▼
[Windows Local Bridge Daemon (User-Level Process on Windows 10/11)]
  ├─ Outbound WSS Client (DPAPI-sealed deviceCredential, reconnect backoff, heartbeat)
  ├─ Request Deduplicator & Persistent Replay/Audit Store (%LOCALAPPDATA%\EVO-Companion\)
  ├─ LocalPermissionValidator (COMMAND_CATALOG, canonical realpathSync.native, SHA-256 digest)
  ├─ LocalApprovalProvider (Native Windows UAC-style / Desktop Prompt UI / CLI outside AI UI)
  └─ SecureExecutionEngine (shell:false, sanitized env, Job Object / taskkill.exe)
       │
       ▼
[D:\evo-ai-hologram-assistant (Canonical Workspace Root)]
```

#### Connectivity, Authentication & Trust Boundary Flows

```text
Connectivity & Execution Flow (Steady State):
1. Windows Bridge ──(Outbound WSS:443)──► Cloud Relay (/ws/companion)
2. Windows Bridge ──(DEVICE_HELLO: deviceId, evo_dev_*, msgId, sentAt)──► Relay verifies scrypt + lease + fencingToken
3. Relay ──(DEVICE_AUTHENTICATED)──► Windows Bridge; 30s HEARTBEAT / 90s lease loop starts
4. Owner (authenticated) asks EVO in chat/voice ──► Gemini emits functionCall(local_tool, args)
5. Trusted App Handler validates schema + ownerId + active device lease ──► Relay sends EXEC_COMMAND (size <=64 KiB or chunked)
6. Windows Bridge checks envelope replay/expiry ──► LocalPermissionValidator computes requestDigestSha256
7. For Tier >= 2 (or configured Tier 1): LocalApprovalProvider prompts Windows user directly with command + digest
8. SecureExecutionEngine runs allowlisted command in D:\evo-ai-hologram-assistant ──► returns EXEC_RESULT (bounded stdout/stderr)
9. Relay routes EXEC_RESULT by commandId/correlationId ──► Trusted App Handler injects sanitized functionResponse ──► Gemini replies

Authentication & Trust Boundaries:
- Boundary 1 (Untrusted Model Output -> Trusted App Handler): Gemini output is UNTRUSTED input. Model-supplied approvals are ignored.
- Boundary 2 (Owner Browser -> Cloud Relay): Protected by HttpOnly HMAC session cookie + Origin + X-CSRF-Token (MUST extend to /api/chat & /ws/live).
- Boundary 3 (Cloud Relay <-> Firestore): Protected by GCP IAM / Service Account JWT + atomic preconditions + X25519/AES-256-GCM sealing of one-time pairing credential.
- Boundary 4 (Cloud Relay <-> Windows Bridge): Protected by TLS (WSS), scrypt-verified 256-bit deviceCredential, monotonic fencingToken, and distributed replay IDs. Compromised Relay CANNOT bypass Boundary 5.
- Boundary 5 (Relay Payload -> Windows Host): LocalPermissionValidator + LocalApprovalProvider independently verify catalog, canonical paths, SHA-256 digest, and human confirmation before spawning OS processes.
```

#### Feasibility Evaluation of the 14 Bridge Requirements (§6.1–6.14)

| # | Mechanism | Existing Status | Feasibility & Design Notes |
|---|---|---|---|
| **1** | **Outbound WSS connection** | Server endpoint `/ws/companion` exists (`wsUpgrade.ts:61`); **Windows client missing** | Zero inbound Windows firewall ports or port-forwarding required. Client dials `wss://<cloud-run-host>/ws/companion` using TLS certificate verification (`rejectUnauthorized: true`). |
| **2** | **Device authentication** | Server `DEVICE_HELLO` + salted `scrypt` exists (`relay.ts:3084`); **client missing** | Reuse `evo_dev_*` credential + `DEVICE_HELLO` verbatim. Never send credential in URL query params. |
| **3** | **Secure pairing** | Server pairing code + `PAIR_REQUEST` + X25519/AES-256-GCM + manual UI approval exists (`relay.ts:2925, 1156`); **client missing** | Windows Bridge executes one-time CLI/GUI pairing prompt with 12-char code, waits on WSS for `PAIR_APPROVED`, immediately seals `deviceCredential` via Windows DPAPI, never logs it. |
| **4** | **Reconnection** | Server takeover (`4000`) & revocation (`4003`) exist (`relay.ts:3341-3373`); **client missing** | Client implements exponential backoff with jitter (`1s..60s`), halts permanently and wipes/marks revoked credential on close code `4003` (`DEVICE_REVOKED`). |
| **5** | **Heartbeat** | Server 30s ping / 90s timeout exists (`relay.ts:4434-4560`); **client missing** | Client answers server `HEARTBEAT` with `HEARTBEAT_ACK` and sends periodic `HEARTBEAT` if idle; detects half-open TCP drops within `<= 45s`. |
| **6** | **Lease & fencing** | Server `DeviceConnectionRecord.fencingToken` & `RelayInstanceRecord` exist (`store.ts:3108`); **needs command binding** | Bind `targetConnectionId` + `fencingToken` to dispatched commands so stale sockets from prior disconnects cannot return results for superseded sessions. |
| **7** | **Replay protection** | Dual layer exists: `store.registerMessageReplayAtomically` (`store.ts:4061`) + `LocalPermissionValidator` `seenCommandIds` (`permissionValidator.ts:178`) | Make `sentAt` and `expiresAt` **mandatory** on `ExecCommandRequest` and persist Bridge `seenCommandIds` / `consumedApprovalDigests` to a local file (`%LOCALAPPDATA%`) across restarts. |
| **8** | **Request correlation** | **MISSING** | Add `correlationId` / `commandId` + `ownerId` + `sourceInstanceId` + `targetDeviceId` routing. Requires Firestore-backed `evo_companion_commands` / `evo_companion_command_results` (or Pub/Sub) for multi-instance Cloud Run delivery when `/api/chat` hits Instance A and `/ws/companion` is on Instance B. |
| **9** | **Command validation** | `LocalPermissionValidator` exists (`permissionValidator.ts:166`) | Dual validation: Trusted Handler validates tool schema before relay; Windows Bridge independently runs `LocalPermissionValidator` on `EXEC_COMMAND` before prompting or executing. |
| **10** | **Execution result delivery** | `ExecResultResponse` type exists (`bridge/types.ts:205`); **transport missing** | **Envelope mismatch found:** `MAX_COMPANION_MESSAGE_BYTES` is `16 KiB` (`companion/types.ts:3`) while `SecureExecutionEngine` defaults `maxOutputBytes` to `64 KiB` (`executionEngine.ts:158`). Either raise WS limit for `EXEC_RESULT` (e.g., `128–256 KiB` only for authenticated command frames) or cap/truncate Bridge WS payload (`<= 12 KiB`) with optional chunking/Firestore result storage. |
| **11** | **Cancellation** | `SecureExecutionEngine.cancelCommand` + `AbortSignal` exist (`executionEngine.ts:1339`); **protocol missing** | Add `EXEC_CANCEL` (`{ commandId }`) outgoing frame triggered when HTTP request aborts, `/ws/live` closes, user cancels in UI, or handler timeout expires. |
| **12** | **Timeout** | Engine clamps `timeoutMs` `[50, 120_000]` (`executionEngine.ts:479`); **handler timeout missing** | Separate approval timeout (`approvalTtlMs` up to `120s`) from execution timeout (`timeoutMs` up to `120s`); use async dispatch + status polling or SSE/WS progress if approval exceeds HTTP gateway timeout. |
| **13** | **Concurrency isolation** | Engine enforces `maxConcurrentCommands` (`4`, max `16`, `executionEngine.ts:140`) | Maintain Bridge-side active-command map keyed by `commandId`, enforce workspace lock/policy for Tier 3 mutating ops, and isolate child env (`SAFE_ENV_KEYS`). |
| **14** | **Audit logging** | In-memory only in `executionEngine.ts:141`; **missing in Companion & Windows persistence** | Persist append-only JSONL / SQLite audit records locally on Windows (mode `0600` ACLs) with SHA-256 hash chaining, plus Cloud Firestore `evo_companion_audit_events` for relay-side pairing/dispatch/revocation events. |

---

### 4.4 Security Threat Model (`§7` Required Evaluation)

| # | Threat | Existing Mitigation in Repo | Residual Gap / Attack Surface | Required Control & Architecture Enforcement |
|---|---|---|---|---|
| **1** | **Unauthorized Windows access** | `PAIR_REQUEST` manual approval (`relay.ts:1156`), salted `scrypt` device creds (`crypto.ts:53`), `DEVICE_HELLO` auth (`relay.ts:3084`). | **`/api/chat` (`server.ts:1306`) & `/ws/live` (`server.ts:1915`) are UNAUTHENTICATED** (`SECURITY_STATUS.md:53`); `ALLOWED_COMPANION_CAPABILITIES` has no `local_exec` gate. | Require `CompanionAuthController` owner session on `/api/chat`, `/ws/live`, and command-dispatch APIs; require explicit owner opt-in capability (`workspace_read` / `workspace_verify`) per paired device. |
| **2** | **Forged Gemini function calls** | `@google/genai` parses `functionCalls` server-side in `server.ts:1530, 2000`; browser cannot inject `functionCall` parts directly into `executeVeerTool`. | Client controls `req.body.messages` / `projectContext` / prompt injection via untrusted web/repo content; unauthenticated users can hit `/api/chat`. | Authenticate `/api/chat` & `/ws/live`; restrict Trusted Handler to structured schema allowlist; never pass raw user JSON directly to Bridge without server-minted `commandId` & policy validation. |
| **3** | **Model-generated malicious commands** | `COMMAND_CATALOG` (`bridge/types.ts:35-113`) blocks `powershell`, `cmd`, `bash`, `node -e`, `--script-shell`, and dangerous `git` flags (`permissionValidator.ts:364-716`). | Adding Tier 1/3 tools later could reintroduce arbitrary code execution if overly broad (e.g., `npm run <arbitrary>`, `git -c`, file write to `.git/hooks` or `package.json`). | Keep strict catalog; forbid `package.json`/`.git/`/`node_modules/`/script writes without Tier 3/4 elevation; never allow shell strings; warn users that `npm_test`/`npm_lint`/`npm_build` execute workspace scripts. |
| **4** | **Replay attacks** | Companion WS uses `±5m` `sentAt` + `COL_REPLAY_IDS` (`store.ts:4061`); Bridge uses `seenCommandIds` + `consumedApprovalDigests` (`permissionValidator.ts:178-181`). | Bridge replay maps are volatile in-memory (lost on restart); `sentAt`/`expiresAt` are optional on `ExecCommandRequest` (`bridge/types.ts:121-122`). | Require non-optional `sentAt` & `expiresAt` (`<= 5m`); persist consumed `commandId` + digest nonces on Windows disk across restarts until `expiresAt + skew`. |
| **5** | **Credential theft** | Relay never stores plaintext `deviceCredential` (only `scrypt` verifier); X25519 + AES-256-GCM ephemeral key zeroes buffers (`crypto.ts:335-339`); `buildSanitizedChildEnv` strips secrets (`executionEngine.ts:89`). | No Windows credential storage implemented yet; risk of storing `evo_dev_*` in plaintext `.env`/JSON or leaking secrets from `D:\` files via tool stdout back into Gemini prompts. | Store `deviceCredential` via Windows DPAPI (`CryptProtectData` scoped to current Windows user) or Windows Credential Manager; never place secrets in Gemini prompts/tool args; redact high-entropy/secret patterns from returned output. |
| **6** | **WSS interception** | `CompanionAuthController` enforces `HTTPS_REQUIRED` in prod (`routes.ts:115`), strict `wsUpgrade.ts` routing. | Local `ws://` could be misused in misconfigured client; `CompanionPanelModal.tsx:147` derives `ws:` if `http:`. | Hard-require `wss://` TLS 1.2+ in Windows Bridge (allow `ws://localhost` only via explicit `--dev-insecure-local` flag with dev warning); validate system CA trust store. |
| **7** | **Compromised relay** | `LocalPermissionValidator` ignores any cloud `approved` boolean (`permissionValidator.ts:753-902`) and requires `LocalApprovalProvider`. | If a compromised relay can read/modify commands *or* auto-approve Tier 1 silently (`allowReadOnlyWithoutPrompt: true`), it could trigger silent Tier 1 reads or replay within TTL unless constrained. | Enforce Bridge-side `LocalPermissionValidator` + `LocalApprovalProvider` on Windows; bind `LocalApprovalDecision` to `commandId` + SHA-256 `requestDigestSha256`; optionally add relay-to-bridge Ed25519 request signing / mTLS / E2E payload MAC for high-risk tiers. |
| **8** | **Unauthorized file access** | `LocalPermissionValidator` confines `workingDir` and `git_diff` pathspecs to `this.workspaceRealpath` (`permissionValidator.ts:191, 426-716`). | No general file-read/list tools exist yet; future Tier 1 read tools could leak `.env`, `*.pem`, or `.git/config` inside `D:\evo-ai-hologram-assistant`. | Enforce canonical workspace confinement + explicit sensitive-file denylist (`.env*`, `*.key`, `*.pem`, `*service-account*`, `.git/objects` / credentials) for Tier 1 file reads. |
| **9** | **Path traversal** | Blocks `..`, absolute POSIX/Win32 paths, drive letters (`C:`), UNC (`\\`), backslashes, and Git magic pathspecs (`:/`, `:!`, `:(top)`) (`permissionValidator.ts:601-648`). | Every new file-taking tool (Tier 1 read / Tier 3 write) could bypass validation if it doesn't reuse `validateGitDiffPathspec`-grade canonicalization. | Centralize shared canonical path resolver in `LocalPermissionValidator` for all file-path arguments across Tiers 1–4. |
| **10** | **Junction / reparse-point escape** | `permissionValidator.ts:650-715` uses `lstatSync` + `realpathSync` (and upward ancestor check for nonexistent targets). | **Gap:** Uses `fs.realpathSync` instead of `fs.realpathSync.native` (`GetFinalPathNameByHandleW`), which handles Windows 8.3 short names, `subst` drives, and NTFS reparse points more reliably; live NTFS junctions are **`UNVERIFIED`**. | Switch Windows canonicalization to `fs.realpathSync.native`, block reparse points/symlinks escaping `D:\evo-ai-hologram-assistant`, verify with live `mklink /J` tests on NTFS. |
| **11** | **Process abuse** | `shell: false`, `SAFE_ENV_KEYS` allowlist, strict `node`/`npm-cli.js`/`tsc.js` checks, `maxConcurrentCommands` (`executionEngine.ts`). | **Gap (`Test H`):** `git` resolves via bare `'git'` on `PATH` (`executionEngine.ts:492-497`). Also, `npm test/lint/build` execute workspace `package.json` scripts (which invoke `cmd.exe` on Windows). | Pin `git.exe` via deterministic canonical path check (e.g., `Program Files\Git\cmd\git.exe` or verified immutable config path); use Windows Job Objects (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) alongside `taskkill.exe`. |
| **12** | **Privilege escalation** | `SecureExecutionEngine` does not elevate privileges; uses `windowsHide: true`. | Installing Bridge as `SYSTEM` Windows Service would let project scripts (`npm_test`) or Bridge bugs act as `LocalSystem`. | Run Windows Bridge strictly as a **least-privilege standard user-level process**; fail closed on startup if running elevated as `SYSTEM` / Administrator unless explicitly overridden for break-glass audit. |
| **13** | **Concurrent requests** | `inFlightCommandIds` & `inFlightApprovalDigests` lock synchronously before `await` (`permissionValidator.ts:735-750`); engine caps concurrency (`4`). | Concurrent Tier 3 writes or `npm_build` + `git_diff` could race on workspace files; cross-instance commands need connection `fencingToken` binding. | Enforce single-writer workspace mutex for Tier 3 modifications; bind relay dispatch to active `connectionId` + `fencingToken`. |
| **14** | **Stale authorization** | Owner session TTL (`8h`), durable logout revocation (`store.ts:2367`), device revocation events (`1s` poll, close `4003`), post-approval `expiresAt` check (`permissionValidator.ts:809-870`). | Long-running commands already spawned before `revokeDevice` are not automatically killed unless Bridge listens for `DISCONNECT` (`4003`) to abort active processes. | On Bridge receipt of `DISCONNECT` (`DEVICE_REVOKED`, `4003`) or WSS drop during active high-risk ops, immediately invoke `cancelCommand()` on in-flight jobs and purge cached approvals. |
| **15** | **Audit tampering** | `getAuditLogs()` returns defensive copies (`executionEngine.ts:181`). | `auditLogs` is volatile in-memory (`max 10,000`), lost on crash/restart, and has no disk/cloud persistence or integrity chaining. | Write append-only local JSONL logs in user-ACL-protected `%LOCALAPPDATA%` with hash chaining (`prevHash`) AND mirror command lifecycle events (`requested`, `approved/denied`, `completed`, `revoked`) to Firestore. |

**Special Requirements Verification:**
- Never expose private keys or long-lived credentials (`GEMINI_API_KEY`, `EVO_COMPANION_SESSION_SECRET`, `evo_dev_*`) to Gemini prompts: Satisfied in current design; must remain enforced in Trusted Handler and output redactor.
- Never trust a model-generated approval boolean: Verified in `permissionValidator.ts:753-902` (`ExecCommandRequest` has no `approved` field).
- Windows Bridge independently enforces permissions: Verified in `LocalPermissionValidator` + `LocalApprovalProvider`.
- No arbitrary shell-string execution endpoint, no public inbound PowerShell endpoint, no unnecessary port forwarding, no Administrator privileges by default: Enforced by design (outbound WSS only + `COMMAND_CATALOG` + `shell: false` + user-level process).

---

### 4.5 Execution Permission Model (`§8` Tiers 1–4 Assessment)

| Tier | Scope & Examples | Current Code Coverage (`server/bridge/`) | Required Policy, Approval & Integration |
|---|---|---|---|
| **Tier 1 — Read-only** | List project files, read source files, inspect directory structure, read `package.json`, inspect `git status` / `git log` / `git diff`, read test output. | `git_status`, `git_log`, `git_rev_parse`, `git_diff` exist (`read_only` in `bridge/types.ts:65-97`). **File listing, file reading, and `package.json` inspection are `MISSING`.** | Add dedicated in-process TypeScript file readers (`fs_list_dir`, `fs_read_file`, `fs_read_package_meta`) using `fs.realpathSync.native` confinement + secret/denylist filtering (`.env*`, `*.pem`, `*.key`). Require owner session auth; default `allowReadOnlyWithoutPrompt: false` unless explicitly configured per workspace by the Windows user during pairing/policy config (bounded file size `<= 64 KiB`, rate-limited). |
| **Tier 2 — Safe verification** | Run TypeScript check (`tsc_check`, `tsc_version`), focused tests (`npm_test`), approved build/lint (`npm_lint`, `npm_build`), inspect `node_version`/`npm_version`. | Implemented in `COMMAND_CATALOG` (`bridge/types.ts:36-112`) as `executable_script` (`npm_test`, `npm_lint`, `npm_build`, `tsc_check`) and `read_only` (`npm_version`, `tsc_version`, `node_version`). | **Critical Assessment:** Even verification scripts (`npm test/lint/build`, `tsc`) execute project-controlled `package.json` scripts/plugins/transformers (`node_modules`) and are NOT harmless. **MUST ALWAYS require explicit `LocalApprovalProvider` prompt** (never auto-approved by `allowReadOnlyWithoutPrompt`). Fix Windows `.cmd` vs `npm-cli.js`/`tsc.js` live verification and add focused test runner args safely if needed (strict regex allowlist for test file paths only). |
| **Tier 3 — Controlled modification** | Edit source files, create/delete files, modify config, install dependencies (`npm install`), change Git state (`git add`/`commit`/`checkout`). | `workspace_modification` type exists in `bridge/types.ts:11`, **zero commands implemented**. | Do NOT unlock until Tiers 1–2 are proven end-to-end. Require **per-operation explicit local user approval** displaying diff/preview or exact file paths + `requestDigestSha256`, short expiry (`<= 120s`), single-writer workspace lock, automatic backup/Git dirty-tree warning, and blocking of sensitive targets (`.git/hooks`, `.env`, Bridge config). |
| **Tier 4 — High-risk operations** | Database migrations, system configuration, admin operations, security policy changes, infrastructure modifications. | **Not implemented / Out of scope for Bridge by default.** | **Recommend keeping DISABLED in Bridge** (`COMMAND_CATALOG` exclusion). If ever authorized later, require out-of-band confirmation, step-up owner re-authentication + local OS user confirmation, dedicated elevated audit trail, and explicit separate opt-in policy file editable only locally by the Windows user. |

---

### 4.6 Windows Bridge Installation and Lifecycle (`§9` Feasibility)

#### User-Level Process vs. Windows Service Comparison

| Dimension | Least-Privilege User-Level Process (**RECOMMENDED**) | Windows Service (`NT AUTHORITY\LocalSystem` or Service Account) |
|---|---|---|
| **Privilege Exposure** | Runs strictly as the signed-in Windows developer account; cannot modify `C:\Windows`, HKLM, or other users' profiles. | High risk if `LocalSystem` (full machine compromise on Bridge/script bug); dedicated virtual service account lacks interactive desktop session. |
| **Interactive `LocalApprovalProvider`** | **Works natively in Session 1+** — can directly render a desktop confirmation dialog / system tray prompt / local terminal prompt to the user. | **Session 0 Isolation breaks UI** — Windows Services cannot display interactive prompts on the user's desktop without complex IPC + helper UI processes. |
| **DPAPI Secret Storage** | Natively binds `deviceCredential` via `CryptProtectData` (`CurrentUser` scope) to the owner's Windows logon profile. | Requires `LocalMachine` DPAPI (accessible to any local admin) or separate service profile ACL management. |
| **Access to `D:\evo-ai-hologram-assistant` & User Toolchains** | Inherits user's exact NTFS permissions, Node.js/NVM/Git user installs, and `%USERPROFILE%` config without breaking permissions on created files. | Often lacks user-scoped `PATH`/Node/Git tools and creates root/service-owned files. |
| **Operational Fit** | Ideal: Bridge is only needed when the owner is actively working with EVO and able to approve local operations (`LocalApprovalProvider`). | Unnecessary unless unattended headless operation is desired—which contradicts mandatory human-in-the-loop local approval. |

#### Lifecycle & Operational Design Plan
1. **Installation:** Packaged single directory or signed installer under `%LOCALAPPDATA%\EVO\LocalBridge\` (no admin rights / UAC needed). Verified configuration file pinned to explicit canonical workspace `D:\evo-ai-hologram-assistant`.
2. **First-Time Device Pairing:** User launches `evo-bridge pair --relay wss://<cloud-run-url>` (or GUI wizard), enters 12-char pairing code from `CompanionPanelModal`, confirms device identity in web UI, and receives one-time `evo_dev_*` over WSS.
3. **Secure Credential Storage:** Seal `deviceCredential`, `deviceId`, and `relayUrl` using Windows DPAPI (`CurrentUser`) into `%LOCALAPPDATA%\EVO\LocalBridge\credentials.dpapi` (restrictive NTFS ACLs: current user only). Zero plaintext secrets in `.env`, registry, or logs.
4. **User-Level Startup & Background Operation:** Optional Windows Task Scheduler user logon task (`ONLOGON`, non-elevated) or Startup shortcut launching a lightweight tray/background agent (`windowsHide: true` for child spawns, tray icon showing `Connected` / `Disconnected` / `Active Approvals` / `Kill Switch`).
5. **Monitoring, Reconnection & Graceful Shutdown:** Exponential backoff reconnect (`1s..60s`) with jitter; 30s heartbeat tracking; `SIGINT`/`SIGTERM`/`WM_QUERYENDSESSION` graceful shutdown cancels in-flight commands (`SecureExecutionEngine.cancelCommand`), closes WSS cleanly (`1000`), and flushes audit log.
6. **Updates & Uninstallation:** Signed release/checksum-verified manual or explicit user-confirmed update (no silent auto-update downloading arbitrary code). Uninstaller terminates tray/bridge process, removes logon task, deletes `%LOCALAPPDATA%\EVO\LocalBridge\` including `credentials.dpapi`, and prompts owner to revoke device in Cloud Relay.
7. **Emergency Disconnect & Credential Revocation:**
   - **Local Kill Switch:** Tray "Disconnect & Panic Stop" immediately cancels all running child trees (`taskkill.exe /T /F` / Job Object), closes WSS, and zeroes in-memory credentials.
   - **Cloud Kill Switch:** Clicking **Revoke Device** in `CompanionPanelModal.tsx:890` propagates within `<= 1s` across all Cloud Run instances, terminates WSS (`4003`), and causes Windows Bridge to purge local DPAPI credential and halt reconnection.

---

### 4.7 Implementation Readiness Matrix (`§10`)

Allowed classifications strictly enforced: `VERIFIED`, `PARTIALLY VERIFIED`, `INFERENCE`, `UNVERIFIED`, `MISSING`, `BLOCKED`.

| Component | Existing Status | Evidence | Missing Work | Security Risk | Recommended Action |
|---|---|---|---|---|---|
| **Gemini Function Calling** | `VERIFIED` (Cloud tools) / `MISSING` (Local tools) | `server/liveDataEngine.ts:919-1243` (`VEER_LIVE_TOOLS`); `server.ts:1469-1582` (`/api/chat`), `L1975-2074` (`/ws/live`). | Local bridge tool declarations (Tier 1–2 scoped); owner session auth on `/api/chat` and `/ws/live`. | **CRITICAL** if local tools are exposed without gating `/api/chat` & `/ws/live` with owner auth. | Gate AI chat/live routes with `CompanionAuthController` before registering any local-bridge `FunctionDeclaration`s. |
| **Trusted Application Handler** | `MISSING` | Only cloud `executeVeerTool()` (`liveDataEngine.ts:1244`) & sandboxed `selfDevEngine.ts:160` exist. | Request validator, owner-device binding, `commandId` minting, cross-instance correlation, timeout/async handling, output sanitization. | **CRITICAL** — bridges untrusted model calls to authenticated Windows execution channel. | Design & implement dedicated `server/companion/localToolHandler.ts` with strict schemas and fail-closed owner checks. |
| **Companion Relay** | `PARTIALLY VERIFIED` (Mocked Firestore; Status-only) | `server/companion/relay.ts` (`4,662` lines), `store.ts` (`6,191` lines), `131/131` tests pass with `SharedMockFirestoreBackend`; `types.ts:40` locks `connection_status`. | `EXEC_COMMAND` / `EXEC_RESULT` / `EXEC_CANCEL` message types, cross-instance Firestore command routing, capability upgrade opt-in, audit collection. Live GCP Firestore **`UNVERIFIED`**. | **HIGH** if command payloads exceed 16 KiB or cross-instance routing lacks fencing/idempotency. | Extend `CompanionStore` & `CompanionRelayService` with `fencingToken`-bound command dispatch & live Firestore verification. |
| **WebSocket transport** | `VERIFIED` (Server `/ws/companion`) / `MISSING` (Windows client) | `server/wsUpgrade.ts:41-84`, `server.ts:1894-1913`, `types.ts:3` (`16 KiB` limit), `relay.ts:2514-2567`. | Outbound Windows WSS client; adjusted payload framing (`16 KiB` limit vs `64 KiB` execution output); strict `wss://` TLS pinning/verification. | **MEDIUM-HIGH** — large results fail/truncate or downgrade if `ws://` permitted outside dev. | Require TLS `wss://` in client, define explicit `128 KiB` command/result frame limit or chunking, add `HEARTBEAT` client loop. |
| **Windows device authentication** | `VERIFIED` (Relay side) / `MISSING` (Windows client + DPAPI) | `crypto.ts:48-71`, `relay.ts:3084-3339` (`DEVICE_HELLO`, `scrypt`, `4003` revocation). | Windows Bridge `PAIR_REQUEST`/`DEVICE_HELLO` implementation and Windows DPAPI / Credential Manager persistence. | **HIGH** — plaintext credential files on Windows risk theft. | Implement DPAPI `CurrentUser` sealing on Windows and automatic credential wipe on close `4003`. |
| **Windows Local Bridge** | `MISSING` (Daemon/CLI) | `docs/PROJECT_ARCHITECTURE.md:40` confirms external Windows client is not in repository. | Standalone Windows Node.js/TypeScript client entrypoint, config validation pinned to `D:\evo-ai-hologram-assistant`, WSS loop, local state store. | **HIGH** — must prevent multi-workspace drift and elevated execution. | Build standalone user-level Bridge package consuming `server/bridge/*`. |
| **Permission Validator** | `PARTIALLY VERIFIED` (Linux verified; Windows/Tier-1 reads missing) | `server/bridge/permissionValidator.ts` (`952` lines), Tests 1–27 passing on Linux. | Persistent disk replay store across restarts; mandatory `sentAt`/`expiresAt`; `fs.realpathSync.native`; Tier 1 file-read catalog + sensitive-file denylist. | **MEDIUM-HIGH** — volatile replay map clears on restart; NTFS junctions untested live. | Harden `permissionValidator.ts` for persistent nonces, `realpathSync.native`, and mandatory timestamps. |
| **Execution Engine** | `PARTIALLY VERIFIED` (Linux verified; Windows mocked/unverified) | `server/bridge/executionEngine.ts` (`1,345` lines), Tests 1–38 (`33–37` mocked Win32). | Live Windows verification of `npm-cli.js`, `tsc.js`, `taskkill.exe`; canonical absolute `git.exe` resolution; Windows Job Object tree containment; `this.platform` fix. | **HIGH** — bare `'git'` relies on `PATH` (`Test H` finding); Windows `.cmd`/process-tree behavior **`UNVERIFIED`**. | Resolve canonical `git.exe`, add Windows Job Object wrapper if feasible, execute Tests A–H on real Windows. |
| **Approval Provider** | `MISSING` (Interface + test mocks only) | `server/bridge/types.ts:162-164`; mocks only in `executionEngine.test.ts`. | Real Windows local UI/tray/CLI confirmation prompt displaying exact command, workspace, `commandId`, and SHA-256 digest. | **CRITICAL** — without a trusted local UI, approval fails closed or risks spoofing. | Implement isolated Windows desktop/CLI `LocalApprovalProvider` returning signed/bound `{ approved, commandId, requestDigestSha256, decidedAt }`. |
| **Result routing** | `MISSING` | `server.ts:1563-1576` & `L2050-2068` handle local `executeVeerTool` only. | End-to-end `EXEC_RESULT` / timeout / cancel correlation from Windows -> Relay -> Firestore (if multi-instance) -> `/api/chat` or `/ws/live`. | **MEDIUM** — mismatched correlation or secret/prompt injection in stdout. | Correlate via server-generated `commandId`, verify `deviceId` + `fencingToken`, redact secrets, wrap output as untrusted data. |
| **Audit logging** | `PARTIALLY VERIFIED` (Volatile memory in Bridge) / `MISSING` (Persistent/Companion) | `executionEngine.ts:141, 180-199` (`auditLogs` in memory, max `10,000`). | Persistent tamper-evident local JSONL/SQLite log on Windows + Firestore `evo_companion_audit_events` for relay dispatch/pairing/revocation. | **MEDIUM** — restart wipes forensic trail of executed Windows actions. | Implement append-only hash-chained local audit log + Firestore audit records before enabling Tier 2/3 ops. |
| **Windows lifecycle management** | `UNVERIFIED` / `MISSING` | None in `/app/applet`. | User-level startup (Task Scheduler logon), tray monitor, panic stop, signed updates, uninstaller, `D:\evo-ai-hologram-assistant` live verification. | **MEDIUM** — running as Service risks privilege escalation; orphaned process risk on crash. | Implement non-admin user-level tray/CLI runner with Job Object cleanup and panic disconnect. |

---

### 4.8 Recommended Implementation Sequence

1. **Step 1 — Live Windows Baseline Verification & Bridge Pre-Flight (`D:\evo-ai-hologram-assistant`):** Confirm source parity on the actual Windows PC, run `npm test` / `npm run lint` / Windows Tests A–H (`npm-cli.js`, `tsc.js`, `taskkill.exe`, NTFS `mklink /J`), and remediate canonical `git.exe` resolution + `fs.realpathSync.native` + mandatory `sentAt`/`expiresAt` + persistent replay/audit storage.
2. **Step 2 — Live Cloud Firestore Provisioning & TTL Validation:** Configure `EVO_COMPANION_FIRESTORE_PROJECT_ID`, IAM credentials, and Firestore TTL policies (`expireAt`) in the target GCP project and validate `FirestoreCompanionStore` end-to-end against real Firestore.
3. **Step 3 — AI Endpoint Authentication & Trusted Application Handler (`server.ts`, `server/companion/`):** Require owner authentication (`CompanionAuthController`) for `/api/chat`, `/ws/live`, and any local-bridge dispatch; implement cross-instance command dispatch/result routing, correlation IDs, capability gating (`workspace_read`, `workspace_verify`), and framing limits in `server/companion/`.
4. **Step 4 — Concrete `LocalApprovalProvider` & Windows Local Bridge Client:** Build the user-level Windows Bridge daemon (outbound `WSS`, DPAPI storage, heartbeat/reconnect, local approval dialog/CLI, persistent audit log) wired to `LocalPermissionValidator` + `SecureExecutionEngine` pinned to `D:\evo-ai-hologram-assistant`.
5. **Step 5 — Tier 1 File Read & Tier 2 Verification Integration in `VEER_LIVE_TOOLS`:** Expose tightly scoped Tier 1 read tools + Tier 2 verification tools to Gemini via the Trusted Application Handler and verify end-to-end conversation round-trips on live Windows before considering Tier 3 modifications.

---

## 5. Evidence

### 5.1 Environment & Filesystem Discovery (`VERIFIED` on Linux Container `/app/applet`)
- `uname -a`: `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux`
- `pwd`: `/app/applet`
- `node -v`: `v22.24.0`
- `npm -v`: `10.9.9`
- `git status`: `fatal: not a git repository (or any of the parent directories): .git` (exit code `128`)
- `grep -rnE 'child_process|execSync|execFile|spawn\(' server/companion/`: Zero matches in `server/companion/*.ts` implementation files; matches only `server/companion/__tests__/companion.test.ts:1173, 1191, 1199, 1201` (Test 15 boundary check).
- `grep -rnE '/api/companion|companion' src/`: Matched `src/components/CompanionPanelModal.tsx` (`940` lines) and `src/App.tsx:240, 1923`.
- Live Windows host (`D:\evo-ai-hologram-assistant`): Unreachable from sandbox; parity, NTFS junctions, `taskkill.exe`, and Windows `.cmd`/toolchain runtime are **`UNVERIFIED`**.

### 5.2 Key Source Symbols Inspected (`VERIFIED` Line Numbers)
- `server.ts`: `startServer` (`L548-569` Companion mounting), `app.post('/api/chat')` (`L1306-1613`, `runChatModel` `L1468-1506`, tool loop `L1529-1582`), `server.on('upgrade')` (`L1894-1913`), `wss.on('connection')` `/ws/live` (`L1915-2074`).
- `server/wsUpgrade.ts`: `rejectUpgradeSocket` (`L16-24`), `createServerUpgradeHandler` (`L41-84`).
- `server/liveDataEngine.ts`: `VEER_LIVE_TOOLS` (`L919-1243`), `executeVeerTool` (`L1244-1745`).
- `server/selfDevEngine.ts`: `selfDevelopUpgrade` (`L160` explicit OS/code-mutation prohibition).
- `server/companion/types.ts`: Protocol constants (`L1-37`), `ALLOWED_COMPANION_CAPABILITIES` (`L40`), `CompanionIncomingType` (`L43-48`), `CompanionOutgoingType` (`L50-57`), `RelayInstanceRecord` (`L231-243`), `DeviceConnectionRecord` (`L252-270`), `PairingEventRecord` (`L388-408`), `ReplayIdRecord` (`L412-422`), `sanitizeCapabilities` (`L741-749`).
- `server/companion/crypto.ts`: `generatePairingCode` (`L8-16`), `hashPairingCode` (`L26-32`), `generateDeviceCredential` (`L48-51`), `verifyCredential` (`L59-71`), `verifyAdminPassword` (`L77-83`), `signSessionToken`/`verifySessionToken` (`L92-156`), `computeCsrfToken`/`verifyCsrfToken` (`L183-209`), `hashReplayId` (`L211-224`), `sealDeviceCredential`/`unsealDeviceCredential` (`L287-417`).
- `server/companion/auth.ts`: `getCompanionAuthConfig` (`L38-69`), `resolveTrustProxyHops` (`L71-88`), `resolveClientIpFromIncomingMessage` (`L141-184`), `CompanionAuthController` (`L289-491`).
- `server/companion/rateLimiter.ts`: `DistributedRateLimiter` (`L27-95`).
- `server/companion/routes.ts`: `createCompanionAdminRouter` (`L38-293`).
- `server/companion/relay.ts`: `INCOMING_TYPES` (`L80-86`), `localDeviceSockets` (`L226`), `generatePairingCode` (`L961-995`), `approvePairingRequest` (`L1156-1672`), `revokeDevice` (`L1904-2134`), `onConnection` (`L2514-2567`), `handleClose` (`L2569-2636`), `handleMessage` (`L2638-2809`), `validateEnvelopeStructure` (`L2811-2882`), `registerDistributedReplayId` (`L2884-2923`), `handlePairRequest` (`L2925-3082`), `handleDeviceHello` (`L3084-3339`), `handleHeartbeat`/`handleHeartbeatAck`/`handleDeviceStatus` (`L3550-3702`), `renewAndValidateLocalLease` (`L3704-3811`), `pollRevocationEvents`/`pollPairingEvents` (`L3929-4186`), `startHeartbeatMonitor` (`L4434-4560`).
- `server/companion/store.ts`: Collections (`L803-812`), `FirestoreCompanionStore` (`L838-4095`: `approvePairingAtomically` `L1551-1615`, `updateDeviceHeartbeat` `L2187-2250`, `registerDeviceConnectionAtomically` `L3108-3284`, `registerMessageReplayAtomically` `L4061-4094`), `UnconfiguredCompanionStore` (`L4101-4372`), `FileBackedDevCompanionStore` (`L4379-6142`), `createCompanionStore` (`L6153-6190`).
- `server/bridge/types.ts`: `COMMAND_CATALOG` (`L35-113`), `ExecCommandRequest` (`L115-125`), `LocalApprovalProvider` (`L162-164`), `ExecResultResponse` (`L205-216`), `ExecutionAuditLogRecord` (`L218-234`).
- `server/bridge/permissionValidator.ts`: `LocalPermissionValidator` (`L166-951`).
- `server/bridge/executionEngine.ts`: `buildSanitizedChildEnv` (`L89-105`), `SecureExecutionEngine` (`L127-1344`), `resolveExecutionTarget` (`L464-499`), `runWindowsTaskkill` (`L589-705`), `executeCommand` (`L707-1337`).

---

## 6. Testing & Verification

Read-only verification commands executed in `/app/applet` during this assessment:

| Verification Command | Environment | Result | Notes / Coverage |
|---|---|---|---|
| `npm run lint` (`tsc --noEmit`) | Linux `/app/applet` | **PASS** (Exit `0`, `0` errors) | Full TypeScript check across server and client. |
| `npm test` (`tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts`) | Linux `/app/applet` | **PASS** (`189/189` passing, `0` failed, `0` skipped, `39.6s`) | `companion.test.ts` (`15`), `distributedSecurity.test.ts` (`10`), `distributedWebSocket.test.ts` (`94`), `securityHardening.test.ts` (`12`), `executionEngine.test.ts` (`58`). Uses `SharedMockFirestoreBackend`, `FileBackedDevCompanionStore` in temp dirs, and mocked Win32 `ChildProcess` objects for Tests 33–37. |
| Live Windows Host Verification | `D:\evo-ai-hologram-assistant` | **`UNVERIFIED` / `BLOCKED`** | Linux gVisor sandbox cannot run Windows binaries, NTFS junctions, DPAPI, or inspect `D:\evo-ai-hologram-assistant` (corroborates `reports/EVO-GAI-LOCAL-001-Phase-2-Windows-Verification-Report.md`). |
| Live Cloud Firestore Verification | GCP Cloud Run / Firestore | **`UNVERIFIED`** | No live GCP Firestore instance or credentials tested in this run; Firestore TTL `expireAt` policies unverified live. |

*(Zero source files, tests, dependencies, or persistent store files were created or modified during testing.)*

---

## 7. Security & Regression Assessment

- **Regression Posture (`PASS` on Linux `/app/applet`):**
  - Existing Companion Cloud Relay security controls, `131/131` Companion tests (including Test 15 enforcing zero `child_process` references in `server/companion/`), and `58/58` Local Bridge validator/engine tests remain completely intact and passing (`189/189`).
  - No Phase 3, Remediation 05, or Remediation 01–04 code changes were introduced.
- **Security Risks Preventing Immediate End-to-End Enablement:**
  1. **Unauthenticated AI Entrypoints (`server.ts:1306, 1915`):** `/api/chat` and `/ws/live` currently lack `CompanionAuthController` session authentication. Adding Windows execution tools prior to authenticating those endpoints would allow unauthorized remote command requests.
  2. **Absence of Production `LocalApprovalProvider` (`bridge/types.ts:162`):** Although `LocalPermissionValidator` fails closed without a provider, any future deployment setting `allowReadOnlyWithoutPrompt: true` without hardened Tier 1 file filtering or an audited local approval UI would weaken the local trust boundary.
  3. **Envelope & Correlation Gaps (`companion/types.ts:3`, `relay.ts:226`):** `16 KiB` WS frame limits and single-instance `localDeviceSockets` maps will fail or drop execution responses in multi-instance Cloud Run deployments without distributed command routing and bounded payload handling.
  4. **Unverified Windows Execution Edge Cases (`executionEngine.ts:492-497`):** Bare `'git'` `PATH` resolution, non-`.native` `realpathSync` for NTFS junctions/reparse points, `.cmd` spawning behavior, and non-English `taskkill.exe` localization remain unverified on real Windows.

---

## 8. Known Limitations

1. **Linux Sandbox Isolation (`UNVERIFIED` Windows Host):** This assessment ran exclusively in `/app/applet` on Linux `4.19.0-gvisor`; source parity with `D:\evo-ai-hologram-assistant`, Windows OS permissions, NTFS reparse points, DPAPI, and Win32 process trees are unverified.
2. **No Git History in `/app/applet`:** Absence of `.git` prevents verifying commit ancestry or divergence against the Windows repository.
3. **Mocked Firestore & Local Store in Tests:** All `131` Companion tests validate logic against `SharedMockFirestoreBackend` and `FileBackedDevCompanionStore`; live GCP Firestore IAM, network latency, quota consumption, and TTL deletion remain unverified.
4. **No End-to-End Encryption Between Handler and Windows Bridge:** Current X25519 + AES-256-GCM only seals pairing credentials between Relay instances via Firestore (`PairingEventRecord`). Steady-state `/ws/companion` frames terminate TLS at Cloud Run/Relay; a compromised Relay could inspect or tamper with frames unless an application-layer MAC/signature or local approval prompt (`LocalPermissionValidator` + `LocalApprovalProvider`) blocks unauthorized actions.
5. **Volatile Replay & Audit Storage in `server/bridge/`:** `seenCommandIds`, `consumedApprovalDigests`, and `auditLogs` clear upon Windows Bridge process restart.
6. **Pre-existing `package.json` / Workspace Dependencies:** Dependency installation and `npm audit` remediation were out of scope and not altered.

---

## 9. Acceptance Criteria

| Criterion | Status | Notes |
|---|---|---|
| 1. Execution environment & `/app/applet` vs `D:\evo-ai-hologram-assistant` distinction documented | **MET (`VERIFIED`)** | Linux gVisor (`/app/applet`, Node `v22.24.0`, npm `10.9.9`, no Git) distinguished from `UNVERIFIED` Windows path `D:\evo-ai-hologram-assistant`. |
| 2. Existing Companion architecture inspected (all 14 items with exact files, symbols, lines) | **MET (`VERIFIED`)** | All 14 Companion subsystems verified in `server/companion/*.ts` & `server/wsUpgrade.ts`. |
| 3. Google AI Studio integration & Trusted Handler gaps assessed | **MET (`VERIFIED`)** | `/api/chat`, `/ws/live`, `VEER_LIVE_TOOLS`, auth gap, and missing Trusted Handler documented. |
| 4. Windows Local Bridge feasibility, diagrams, permission tiers (1–4), lifecycle & 15-threat model completed | **MET (`VERIFIED`)** | Includes Existing/Proposed/Connectivity/Auth/Trust diagrams, Tiers 1–4, User-level vs Service trade-offs, and all 15 threats. |
| 5. Implementation Readiness Matrix uses exact columns & allowed classifications | **MET (`VERIFIED`)** | All 12 components classified strictly with allowed labels. |
| 6. Zero unauthorized code/config/git/infra modifications; report created as new file with exact 11 sections | **MET (`VERIFIED`)** | Zero modifications performed; only `reports/EVO-GAI-LOCAL-002-Connectivity-Authentication-Assessment-Report.md` created. |

---

## 10. Final Verdict

### **`CONDITIONAL PASS`**

The existing Companion Cloud Relay (`server/companion/*`), Gemini tool-calling loop (`server.ts`, `server/liveDataEngine.ts`), and Phase 2 Bridge core (`server/bridge/*`) are thoroughly understood from direct source inspection, and a secure, unified architecture reusing the Companion Relay without creating a competing authentication system is supported by verified evidence.

However, production connectivity and execution are **conditioned on closing these critical prerequisites in sequence**:
1. Completing live Windows host baseline verification on `D:\evo-ai-hologram-assistant` and resolving Windows-specific Bridge hardening gaps (canonical `git.exe`, `fs.realpathSync.native`, mandatory `sentAt`/`expiresAt`, persistent replay/audit logs, `.cmd`/Job Object verification).
2. Provisioning and verifying live Cloud Firestore + `expireAt` TTL policies for `FirestoreCompanionStore`.
3. Gating `/api/chat` and `/ws/live` with `CompanionAuthController` owner authentication and implementing the Trusted Application Handler + cross-instance Companion command/result routing.
4. Implementing the Windows user-level Local Bridge client (DPAPI credential storage, outbound `WSS`, heartbeat/reconnect) and concrete `LocalApprovalProvider`.

---

## 11. Next Step

Await explicit owner review and approval of this assessment report before writing any code or configuration.

**Recommended Single Next Task:**
**Execute Live Windows Baseline Verification & Bridge Pre-Flight Hardening on `D:\evo-ai-hologram-assistant`** — verify source parity, run Windows Tests A–H (live `node.exe`, `npm-cli.js`, `tsc.js`, `taskkill.exe`, NTFS junction reparse points, and `git.exe`), and resolve the verified Bridge gaps (`git` canonical path resolution, `fs.realpathSync.native`, mandatory `sentAt`/`expiresAt`, and persistent replay/audit storage) before exposing any Windows execution capability through the Companion Relay or Gemini tool loop.
