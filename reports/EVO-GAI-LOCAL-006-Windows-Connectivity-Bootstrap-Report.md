# EVO-GAI-LOCAL-006 — Secure Windows Local Connectivity Bootstrap (Read-Only Phase) Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-006` |
| **Phase** | Secure Windows Local Connectivity Bootstrap — Strictly Read-Only Connectivity Proof & Assessment |
| **Authorization Scope** | Read-only architecture inspection, environment discovery, bootstrap design, and reporting only (zero source, test, dependency, database, or Git modifications) |
| **Report Timestamp** | `2026-12-16T05:35:00-08:00` (`2026-12-16T13:35:00Z`) |
| **Observed Execution Environment** | Google AI Studio Linux gVisor container (`/app/applet` on `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux`, Debian 12 bookworm) |
| **Target Windows Host & Workspace** | Windows PC — `D:\evo-ai-hologram-assistant` *(Unreachable from `/app/applet` — **`BLOCKED`**)* |
| **Target Report Path** | `reports/EVO-GAI-LOCAL-006-Windows-Connectivity-Bootstrap-Report.md` |

---

## 2. Executive Summary

A strictly read-only inspection and live runtime probe of `/app/applet` confirms that **live end-to-end connectivity between Google AI Studio EVO and an authenticated Windows Local Agent on `D:\evo-ai-hologram-assistant` cannot be established from the current environment (`BLOCKED`)**, because multiple required host, client, protocol, handler, and secret-configuration components do not currently exist or are unreachable:

1. **No Windows Execution Channel or Filesystem Access (`BLOCKED` / `MISSING`):** The execution environment runs inside an isolated Linux gVisor sandbox (`/app/applet`) with no PowerShell (`pwsh`/`powershell`), no remote Windows tools (`ssh`/`winrm`/`rdp`/`smbclient`), no mounted Windows volumes, and no `.git` history. `/app/applet` does **not** share a filesystem with `D:\evo-ai-hologram-assistant`.
2. **No Windows Local Agent Runtime (`MISSING`):** Although hardened Phase 2 validation/execution modules (`server/bridge/*`) exist in `/app/applet`, there is no Windows-side outbound `WSS` agent process, no Windows DPAPI (`CurrentUser`) credential store, no TLS client pin/verification loop, and no read-only health/identity/file-hash handler (`agent_health`, `agent_version`, `device_identity`, `workspace_identity`, `workspace_file_hash`).
3. **Companion Relay Locked to Status-Only (`VERIFIED` Lockout / `MISSING` Routing):** `server/companion/` provides a strong, tested pairing/authentication/lease/revocation relay (`/ws/companion`, `/api/companion/*`), but `ALLOWED_COMPANION_CAPABILITIES` is strictly locked to `['connection_status']` (`server/companion/types.ts:40`), `INCOMING_TYPES` rejects non-status frames (`server/companion/relay.ts:80-86`), `localDeviceSockets` is instance-local only (`relay.ts:226`), and live server probing (`GET /api/companion/auth/session`) confirms Companion admin secrets (`EVO_COMPANION_ADMIN_PASSWORD`, `EVO_COMPANION_SESSION_SECRET`) and `EVO_COMPANION_FIRESTORE_PROJECT_ID` are unset in this runtime.
4. **Gemini Function Calling Loop Exists, Trusted Application Handler & Route Auth Do Not (`VERIFIED` Loop / `MISSING` Handler & Auth):** `POST /api/chat` (`server.ts:1306`) and `WS /ws/live` (`server.ts:1915`) implement the `@google/genai` `FunctionDeclaration[]` -> `executeVeerTool()` -> `functionResponse` / `sendToolResponse()` round-trip in the same conversation (`VERIFIED`), **but** neither AI endpoint enforces `CompanionAuthController` owner authentication, and no Trusted Application Handler exists to validate, correlate, or dispatch local-agent requests across the Companion Relay.

Per Section 2 ("Prepare a minimal read-only connectivity prototype **if explicitly supported by the existing environment**") and Section 11 (Stop Condition), **no source modifications or simulated connectivity hacks were introduced**. This report documents the verified discovery findings, the exact missing components, the proposed zero-arbitrary-shell bootstrap architecture, and the gated prerequisite sequence awaiting owner approval.

---

## 3. Environment & Connectivity Discovery

### 3.1 Live Environment Discovery (`VERIFIED` in `/app/applet`)

| Discovery Check | Observed Output / Fact | Classification |
|---|---|---|
| **Kernel & OS** | `Linux localhost 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016 x86_64 GNU/Linux` (Debian GNU/Linux 12 bookworm) | **`VERIFIED`** |
| **Working Directory** | `/app/applet` (Linux container filesystem — distinct from Windows `D:\evo-ai-hologram-assistant`) | **`VERIFIED`** |
| **Runtime User** | `uid=0(root) gid=0(root) groups=0(root)` (container-sandboxed root; not Windows) | **`VERIFIED`** |
| **Node.js / npm** | Node `v22.24.0`, npm `10.9.9` | **`VERIFIED`** |
| **PowerShell / Windows CLI** | `which pwsh powershell powershell.exe` returned empty (exit `1`) | **`MISSING`** |
| **Remote Windows Channels** | `which ssh winrm rdp xfreerdp smbclient` returned empty (exit `1`); `/mnt` and `/media` contain only `.` and `..` | **`MISSING`** |
| **Git Repository Metadata** | `ls -la .git` -> `No such file or directory` | **`MISSING`** |
| **Server Runtime Env Vars** | Present: `APP_URL`, `GEMINI_API_KEY`, `K_SERVICE`, `NODE_ENV`, `PORT`. Absent: `EVO_COMPANION_ADMIN_PASSWORD`, `EVO_COMPANION_SESSION_SECRET`, `EVO_COMPANION_FIRESTORE_PROJECT_ID`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `GOOGLE_APPLICATION_CREDENTIALS` | **`VERIFIED`** (Secrets **`MISSING`**) |
| **Live `/api/health` Probe** | `GET http://localhost:3000/api/health` -> `{"ok":true,"hasApiKey":true}` | **`VERIFIED`** |
| **Live `/api/companion/auth/session` Probe** | `GET http://localhost:3000/api/companion/auth/session` -> `{"configured":false,"missingConfig":["EVO_COMPANION_ADMIN_PASSWORD","EVO_COMPANION_SESSION_SECRET (min 32 chars)"],"authenticated":false,"ownerId":null,"csrfToken":null,"protocolVersion":1,"wsPath":"/ws/companion","allowedCapabilities":["connection_status"],"storage":{"mode":"dev_file","isProductionReady":false,"healthy":true,...}}` | **`VERIFIED`** |

### 3.2 Answers to the 5 Required Discovery Questions

1. **Does an authenticated local Windows execution mechanism already exist?**
   - **No (`MISSING` / `BLOCKED`).** No SSH, WinRM, PowerShell, mounted NTFS drive, or live Windows Local Agent exists or is reachable from `/app/applet`. While `server/bridge/permissionValidator.ts` (`952` lines) and `server/bridge/executionEngine.ts` (`1,345` lines) exist in `/app/applet`, they have never been compiled/executed against a live Windows host (`D:\evo-ai-hologram-assistant`), and no daemon entrypoint or `LocalApprovalProvider` implementation exists around them.
2. **Can a Windows-side agent communicate with the current Google AI Studio application?**
   - **Only for status/pairing if server secrets are configured (`PARTIALLY VERIFIED` / `MISSING` for read-only operations).** The HTTP/WS server exposes `/ws/companion` (`server/wsUpgrade.ts:61`, `server/companion/relay.ts:2514`), which accepts outbound WebSocket connections. However: (a) Companion admin secrets (`EVO_COMPANION_ADMIN_PASSWORD`, `EVO_COMPANION_SESSION_SECRET`) are currently unconfigured (`configured: false`), blocking owner login and pairing code generation (`503 CONFIGURATION_REQUIRED`); (b) in production (`NODE_ENV=production`), missing `EVO_COMPANION_FIRESTORE_PROJECT_ID` forces `UnconfiguredCompanionStore` (`server/companion/store.ts:6182-6184`); and (c) no Windows-side WSS agent software exists in the repository to initiate the connection.
3. **Does the existing Companion Relay support the required device connection?**
   - **Transport, pairing, device auth, lease fencing, heartbeat, and revocation exist (`VERIFIED` in mocked tests); read-only request/response routing does NOT (`MISSING`).** `CompanionRelayService` (`server/companion/relay.ts`) supports `PAIR_REQUEST`, `DEVICE_HELLO`, `HEARTBEAT`, `HEARTBEAT_ACK`, and `DEVICE_STATUS`, strictly capped at `MAX_COMPANION_MESSAGE_BYTES = 16 * 1024` (`16 KiB`) and `ALLOWED_COMPANION_CAPABILITIES = ['connection_status']`. It has **zero** message types, capability flags, or cross-instance routing for dispatching `agent_health`, `agent_version`, `device_identity`, `workspace_identity`, or `workspace_file_hash` requests or returning correlated results.
4. **Can the existing Google AI Studio environment invoke a trusted application-side handler?**
   - **Architecturally yes via `@google/genai` tool loops (`VERIFIED`); practically unimplemented and unauthenticated (`MISSING`).** Both `POST /api/chat` (`server.ts:1529-1582`) and `WS /ws/live` (`server.ts:2000-2074`) invoke `executeVeerTool()` inside trusted Node.js server code and return `functionResponse` / `sendToolResponse` into the same Gemini conversation. However, `executeVeerTool()` (`server/liveDataEngine.ts:1244`) currently has no Trusted Application Handler for local Windows devices, and `/api/chat` + `/ws/live` have **no owner session authentication** (`server.ts:1306, 1915`).
5. **Which components are missing?**
   - **(M1)** Owner authentication gating on `POST /api/chat` and `WS /ws/live` (`CompanionAuthController` session verification).
   - **(M2)** Trusted Application Handler (`server/companion/localToolHandler.ts` — **`PROPOSED`**) validating Gemini tool calls, minting server-side `requestId`/`correlationId`, verifying `ownerId` + device ownership/capability, and handling bounded timeouts/cancellation.
   - **(M3)** Companion Relay read-only protocol extension (`READONLY_REQUEST`, `READONLY_RESULT`, `READONLY_CANCEL`, capability opt-in `readonly_bootstrap`, and cross-instance Firestore/event correlation between `/api/chat` instance and `/ws/companion` socket holder instance).
   - **(M4)** Standalone user-level **Windows Local Agent** (`D:\evo-ai-hologram-assistant` / `%LOCALAPPDATA%\EVO\LocalAgent\`) with outbound `wss://` TLS client, exponential backoff reconnect, `HEARTBEAT`/`HEARTBEAT_ACK`, and `4003` revocation purge.
   - **(M5)** Windows DPAPI (`CurrentUser` `CryptProtectData`) credential sealing and persistent local replay/audit storage.
   - **(M6)** Windows Read-Only Local Health Handler implementing strictly the 5 predefined operations (`agent_health`, `agent_version`, `device_identity`, `workspace_identity`, `workspace_file_hash`) with `fs.realpathSync.native` canonical containment on `D:\evo-ai-hologram-assistant`.
   - **(M7)** Runtime configuration & live infrastructure: `EVO_COMPANION_ADMIN_PASSWORD`, `EVO_COMPANION_SESSION_SECRET`, live Cloud Firestore (`EVO_COMPANION_FIRESTORE_PROJECT_ID` + TTL policies on `expireAt`), and verified Windows host runtime.

---

## 4. Existing Component Assessment

### 4.1 Component-by-Component Inspection (`VERIFIED` in `/app/applet` Source)

| Component | Source Location | Current Implementation Details | Classification |
|---|---|---|---|
| **Google AI Studio EVO (Gemini Tool Loop)** | `server.ts:1468-1582` (`/api/chat`), `server.ts:1975-2074` (`/ws/live`), `server/liveDataEngine.ts:919-1745` | Uses `@google/genai` `^3.9.0` with `VEER_LIVE_TOOLS` (17 cloud/UI `FunctionDeclaration`s). Dispatches `call.name` + `call.args` server-side via `executeVeerTool()` and feeds `{ functionResponse: { id: call.id, name, response: { result } } }` back to the same Gemini session (`3`-round loop in `/api/chat`; async callback `activeSession.sendToolResponse()` in `/ws/live`). | **`VERIFIED`** (Cloud tools) / **`MISSING`** (Local tools & route auth) |
| **AI Route Authentication** | `server.ts:1306`, `server.ts:1915`, `docs/SECURITY_STATUS.md:53` | `POST /api/chat` and `WS /ws/live` do **not** call `companionAuth.requireAdmin` or `companionAuth.extractValidSession`. Any caller reaching the URL can invoke Gemini tools. | **`MISSING`** (Critical security prerequisite) |
| **Trusted Application Handler** | *(None)* (`server/selfDevEngine.ts:160` explicitly sandboxed) | Does not exist. No component binds Gemini `functionCall`s to an authenticated `ownerId`, active `deviceId`, `fencingToken`, or Companion Relay dispatch/correlation queue. | **`MISSING`** |
| **WebSocket Upgrade Router** | `server/wsUpgrade.ts:41-84`, `server.ts:1894-1913` | Strictly routes `/ws/live`, `/ws/companion`, and dev Vite HMR; rejects all other paths with HTTP `404` and destroys sockets. | **`VERIFIED`** |
| **Companion Auth & Admin API** | `server/companion/auth.ts`, `routes.ts`, `crypto.ts` | Fails closed (`503 CONFIGURATION_REQUIRED`) if `EVO_COMPANION_ADMIN_PASSWORD` or `EVO_COMPANION_SESSION_SECRET` (`>= 32` chars) is absent. Uses domain-salted `scrypt`, HMAC-SHA256 `HttpOnly` cookie (`evo_companion_session`, `Path=/api/companion`, `8h` TTL, `SameSite=None; Secure; Partitioned` over HTTPS), `Origin` + session-bound `X-CSRF-Token`, durable logout revocation (`evo_companion_revoked_sessions`), and trusted-proxy hop resolution (`resolveTrustProxyHops`). | **`VERIFIED`** (in `/app/applet`; runtime secrets unset) |
| **Companion Relay Service** | `server/companion/relay.ts`, `types.ts`, `rateLimiter.ts` | Supports 12-char pairing codes (`60-bit` entropy, 5-min TTL, keyed HMAC-SHA256), manual owner approval, ephemeral X25519 + HKDF-SHA256 + AES-256-GCM cross-instance credential sealing (`crypto.ts:287-417`), salted `scrypt` `evo_dev_*` device credentials, monotonic `fencingToken` connection leases (`90s`), instance leases (`45s`), 30s/90s heartbeats, distributed replay IDs (`11m` TTL), distributed rate limiting, and `1s` cross-instance revocation polling (`4003`). **Locked to `connection_status` & `16 KiB` frames; `localDeviceSockets` is local-instance only.** | **`VERIFIED`** (Mocked tests; status-only) / **`MISSING`** (Request routing) |
| **Companion Persistent Store** | `server/companion/store.ts` | `FirestoreCompanionStore` (REST v1 + atomic `:commit` preconditions), `FileBackedDevCompanionStore` (active in dev when Firestore unconfigured), `UnconfiguredCompanionStore` (fail-closed in prod). Live GCP Firestore and TTL garbage collection untested here. | **`VERIFIED`** (Mocked) / **`UNVERIFIED`** (Live Firestore) |
| **Local Bridge Validator & Engine** | `server/bridge/types.ts`, `permissionValidator.ts`, `executionEngine.ts` | Hardened `COMMAND_CATALOG` (11 CLI commands, zero shell, `requestDigestSha256` binding, `LocalApprovalProvider` fail-closed gate, `taskkill.exe` pinning). Contains gaps noted in `EVO-GAI-LOCAL-003`: uses `fs.realpathSync` instead of `fs.realpathSync.native`, bare `'git'` on `PATH`, volatile in-memory replay/audit, no Job Objects, and zero Phase 006 read-only health/hash operations. | **`VERIFIED`** (Linux static/mocks) / **`BLOCKED`** (Live Windows) |
| **Companion Management UI** | `src/components/CompanionPanelModal.tsx` (`940` lines) | Provides owner login, pairing code generation, pending request approval/rejection, device status, and instant device revocation (`POST /api/companion/devices/:deviceId/revoke`). | **`VERIFIED`** (UI source) |
| **Windows Local Agent & Health Handler** | *(None)* | No Windows client daemon, DPAPI `CurrentUser` storage, outbound WSS client, or read-only local health/hash handler exists in the codebase. | **`MISSING`** |

### 4.2 Feasibility Assessment of the Target Communication Flow

Target flow evaluated per Section 4:

```text
Google AI Studio EVO
    |
    v
Trusted Application Handler
    |
    v
Authenticated Companion Relay
    |
    v
Outbound WSS
    |
    v
Windows Local Agent
    |
    v
Read-Only Local Health Handler
```

- **Directionality & Firewall Posture (`VERIFIED` Feasible):** The Windows Local Agent initiates an outbound `wss://` (TLS over TCP 443) connection to `/ws/companion`. No inbound Windows firewall exceptions, public PowerShell endpoints, HTTP servers, or SSH ports are needed or permitted.
- **Same-Conversation Result Return (`VERIFIED` in Gemini Loop / `MISSING` Handler):** `server.ts` already resolves Gemini `functionCalls` asynchronously and returns `functionResponse` (`POST /api/chat`) or `sendToolResponse()` (`WS /ws/live`) inside the same conversation. Because the 5 read-only bootstrap operations (`agent_health`, `agent_version`, `device_identity`, `workspace_identity`, `workspace_file_hash`) are fast (`< 500 ms` typical) and deterministic, they fit well within `/api/chat` and `/ws/live` synchronous tool-turn timeouts (bounded e.g. `10,000 ms`) without requiring multi-minute human-approval UI delays—provided cross-instance Cloud Run routing is implemented.
- **Critical Prerequisite Gate (`BLOCKED` until fixed):** Because `POST /api/chat` and `WS /ws/live` currently accept unauthenticated requests (`server.ts:1306, 1915`), exposing local-agent tools before gating those routes with `CompanionAuthController` would allow unauthenticated web callers to query the paired Windows PC. Note also that `COMPANION_SESSION_COOKIE` currently sets `Path=/api/companion` (`server/companion/auth.ts:371`); protecting `/api/chat` and `/ws/live` will require widening cookie path scope (e.g., `Path=/`) or issuing a dedicated authenticated session/WS ticket for AI routes.

---

## 5. Proposed Bootstrap Architecture

All items in this section are **`PROPOSED`** designs layered cleanly onto the existing `server/companion/` architecture without introducing a competing authentication plane or Tier 1–3 execution tools.

### 5.1 End-to-End Bootstrap Topology (`PROPOSED`)

```text
[Owner Browser: EVO UI + CompanionPanelModal]
       │ HTTPS POST /api/chat  OR  WSS /ws/live
       │ (GATED by Owner Session Auth + CSRF/Origin — MISSING, REQUIRED)
       ▼
[Cloud Run Instance A — server.ts]
  ├─ @google/genai (VEER_LIVE_TOOLS + 1 bounded tool: local_readonly_probe)
  ├─ Trusted Application Handler (PROPOSED: server/companion/localToolHandler.ts)
  │    • Verifies Companion owner session (ownerId)
  │    • Validates operation ∈ {agent_health, agent_version, device_identity,
  │                             workspace_identity, workspace_file_hash}
  │    • Strips/rejects any model-supplied device credentials, approval flags, or exec paths
  │    • Verifies target deviceId ∈ ownerId, pairingStatus === 'authorized',
  │      capability 'readonly_bootstrap' enabled, and live DeviceConnectionRecord
  │    • Mints server requestId, messageId, correlationId, sentAt, expiresAt (<= 30s)
  │    • Enforces bounded request timeout (10s) + cancellation on client abort
  ▼
[Authenticated Companion Relay — CompanionRelayService (/ws/companion)]
  ├─ If device WSS is on Instance A: dispatches READONLY_REQUEST directly on bound socket
  ├─ If device WSS is on Instance B: writes Firestore evo_companion_readonly_requests
  │  bound to (targetInstanceId, targetConnectionId, fencingToken) polled/claimed by Instance B
  ▼
[Outbound TLS 1.2/1.3 WSS:443 (Server-verified deviceCredential + fencingToken)]
  ▼
[Windows Local Agent (Standard non-admin user process on Windows 10/11)]
  ├─ Credential Store: Windows DPAPI (CurrentUser) -> evo_dev_* + deviceId + relayUrl
  ├─ Transport: Outbound WSS client (rejectUnauthorized: true), 30s HEARTBEAT/ACK, jittered reconnect
  ├─ Independent Validator:
  │    • Verifies protocolVersion, messageId uniqueness (persistent %LOCALAPPDATA% replay log)
  │    • Verifies sentAt skew (±5m) and expiresAt not elapsed
  │    • Verifies operation ∈ strict 5-item read-only allowlist (fails closed on anything else)
  │    • Logs immutable audit entry before & after execution
  ▼
[Read-Only Local Health Handler (In-Process Node/TypeScript — ZERO child_process/shell)]
  ├─ agent_health / agent_version / device_identity -> non-sensitive status & device metadata
  ├─ workspace_identity -> fs.realpathSync.native('D:\\evo-ai-hologram-assistant') availability only
  └─ workspace_file_hash -> canonicalized relative path inside D:\evo-ai-hologram-assistant,
                            denylist check, bounded size read, streaming SHA-256 hex digest
       │
       ▼ (READONLY_RESULT <= 8 KiB, correlated by requestId & correlationId)
[Companion Relay] ──► [Trusted Application Handler] ──► [Gemini functionResponse in same turn]
```

### 5.2 Step-by-Step Result Return & Correlation Verification (Section 7 Matrix)

| Step | Required Behavior (Section 7) | Current Status | Proposed Bootstrap Mechanism (`PROPOSED`) |
|---|---|---|---|
| **1** | EVO sends a structured read-only request | **`PROPOSED`** (`VERIFIED` loop in `server.ts`) | Gemini emits `FunctionCall` matching a strict `FunctionDeclaration` (`operation` enum + optional `relativePath` for `workspace_file_hash`). |
| **2** | Trusted Application Handler authenticates it | **`MISSING`** -> **`PROPOSED`** | Handler requires verified `CompanionAuthController` session, verifies `ownerId` owns `deviceId`, verifies `readonly_bootstrap` capability, ignores any unrequested fields, and mints `requestId` + `correlationId` + `sentAt`/`expiresAt`. |
| **3** | Companion Relay routes it to the correct paired device | **`MISSING`** -> **`PROPOSED`** | Relay verifies active `DeviceConnectionRecord`, pins dispatch to `{ deviceId, connectionId, fencingToken }`, and delivers `READONLY_REQUEST` locally or via Firestore cross-instance dispatch to the holding instance. |
| **4** | Windows Agent independently validates it | **`MISSING`** -> **`PROPOSED`** | Windows Agent validates `protocolVersion`, `sentAt` skew, `expiresAt`, persistent `requestId`/`messageId` replay table, operation allowlist (5 ops only), and canonical workspace containment (`fs.realpathSync.native`). |
| **5** | Windows Agent returns a structured result | **`MISSING`** -> **`PROPOSED`** | Handler executes strictly in-process (zero `child_process`/`shell`), bounds payload (`<= 8 KiB`, fitting inside `MAX_COMPANION_MESSAGE_BYTES = 16 KiB`), and sends `READONLY_RESULT` over WSS. |
| **6** | Result is correlated with the original request | **`MISSING`** -> **`PROPOSED`** | Relay validates sender matches bound `{ deviceId, connectionId, fencingToken }` and `requestId` has not already completed; routes result back to awaiting `correlationId` promise (or Firestore result doc for cross-instance callers). |
| **7** | Result returns to the same EVO conversation | **`VERIFIED` Pattern** (`server.ts:1563, 2066`) | Trusted Handler returns sanitized JSON `{ ok, requestId, deviceId, operation, data }` from `executeVeerTool()`, which `server.ts` passes directly to Gemini `functionResponse` (`/api/chat`) or `sendToolResponse()` (`/ws/live`) in the active turn. |

### 5.3 Protocol & Framing Compatibility Notes (`PROPOSED`)

- **Current `16 KiB` Frame Limit (`server/companion/types.ts:3`):** All 5 read-only bootstrap operations produce compact JSON payloads (`< 2 KiB` each, including `workspace_file_hash` returning only metadata + 64-char SHA-256 hex digest—never raw file contents). Thus, the read-only bootstrap phase **does not require expanding `MAX_COMPANION_MESSAGE_BYTES` (`16 KiB`)** or adding chunking.
- **Explicit Capability Boundary:** Extend `ALLOWED_COMPANION_CAPABILITIES` only via explicit owner configuration during pairing/device policy setup (e.g., `['connection_status', 'readonly_bootstrap']`), keeping `connection_status` as the safe default for devices that do not opt into workspace health checks.
- **Cross-Instance Cancellation (`READONLY_CANCEL`):** If the caller HTTP request aborts, `/ws/live` closes, or the `10s` handler timeout fires, the Trusted Application Handler emits `READONLY_CANCEL` (`{ requestId, correlationId }`) and resolves/rejects cleanly without leaking pending promises or stale responses.

---

## 6. Authentication & Security

### 6.1 Device Authentication & Lifecycle Controls (Sections 5 & 8)

| Control | Existing State in `/app/applet` | Bootstrap Design & Enforcement (`PROPOSED` / `VERIFIED`) |
|---|---|---|
| **Unique Device ID** | **`VERIFIED`** (`relay.ts:88`) | Enforce `DEVICE_ID_REGEX` (`/^[A-Za-z0-9._:-]{4,128}$/`). Windows Agent generates a stable per-machine/per-install UUIDv4-based ID (`win_<uuid>`) stored alongside DPAPI-sealed state; never derived from mutable hostnames alone. |
| **Owner-Authorized Pairing** | **`VERIFIED`** (`relay.ts:961, 1156, 2925`) | Reuses existing 12-char single-use pairing code (`60-bit` entropy, keyed HMAC-SHA256, 5-min TTL) + `PAIR_REQUEST` + manual approval in `CompanionPanelModal` + X25519/HKDF-SHA256/AES-256-GCM credential sealing. **Never auto-approves.** |
| **Existing Companion Auth Compatibility** | **`VERIFIED`** (`crypto.ts:48-71`, `relay.ts:3084`) | Reuses `evo_dev_*` (256-bit credential) + `DEVICE_HELLO` over WSS + salted `scrypt` verification (`CompanionDeviceRecord.credentialVerifier`). Zero second auth system introduced. |
| **Windows DPAPI `CurrentUser` Storage** | **`MISSING`** -> **`PROPOSED`** | Seal `{ deviceId, deviceCredential, relayUrl, workspaceRoot }` using Windows DPAPI `CryptProtectData` with `CRYPTPROTECT_UI_FORBIDDEN` and **`CurrentUser` scope** (bound to the interactive Windows user logon, no `LocalMachine` scope) inside `%LOCALAPPDATA%\EVO\LocalAgent\agent-cred.dpapi` with owner-only NTFS ACLs. Zero plaintext credentials in `.env`, JSON, registry, or logs. |
| **TLS Certificate Verification** | **`MISSING`** (Client) / **`VERIFIED`** (Server HTTPS gate) | Windows Agent strictly requires `wss://` (TLS 1.2/1.3) with `rejectUnauthorized: true` against the Windows/Node trusted CA root store (`ws://` prohibited except explicit local-dev flag never enabled in production). Relay host pinning / SPKI pinning optionally configurable. |
| **Device Revocation** | **`VERIFIED`** (`relay.ts:1904, 3929`) | Owner clicks **Revoke** in UI -> `revokeDeviceAtomicallyWithEvent` -> `1s` cross-instance poll -> `DISCONNECT` (`DEVICE_REVOKED`, close `4003`). Windows Agent upon receiving `4003` (or `DEVICE_REVOKED`) **must immediately abort active read-only handlers, purge/zeroize the DPAPI credential file, and halt reconnection permanently**. |
| **Connection Heartbeat & Lease Fencing** | **`VERIFIED`** (`relay.ts:3550, 4434`) | Server sends `HEARTBEAT` every `30s` (`90s` timeout); Windows Agent replies with `HEARTBEAT_ACK` and sends idle `HEARTBEAT`. All dispatched `READONLY_REQUEST`s bind to `{ connectionId, fencingToken }` so superseded connections (`4000`) cannot serve or return results. |
| **Replay Protection** | **`VERIFIED`** (Relay) / **`MISSING`** (Agent disk store) | Relay enforces `±5m` `sentAt` skew + distributed Firestore `evo_companion_replay_ids` (`11m` TTL). Windows Agent must also persist `seenRequestIds` (with `expiresAt`) in `%LOCALAPPDATA%\EVO\LocalAgent\replay-cache.json` across restarts and require mandatory `sentAt` + `expiresAt` (`<= 60s` TTL for read-only probes). |
| **Emergency Disconnect** | **`VERIFIED`** (Cloud) / **`MISSING`** (Local) | Dual kill switch: (1) Cloud **Revoke Device** (`4003`), and (2) Local Windows Agent **Panic Disconnect** (tray/CLI/SIGINT command) that immediately closes WSS (`1000`), zeroes in-memory credentials, and refuses auto-reconnect until restarted by the owner. |
| **Credential Isolation from Gemini** | **`VERIFIED`** (Design rule) -> **`PROPOSED`** | `evo_dev_*`, `EVO_COMPANION_SESSION_SECRET`, `EVO_COMPANION_ADMIN_PASSWORD`, session cookies, and CSRF tokens **must never** appear in Gemini system prompts, `FunctionDeclaration` schemas, `functionCall` args, or `functionResponse` payloads. |

### 6.2 Enforcement of Section 8 Security Requirements

- **Standard Non-Admin Windows Execution (`PROPOSED`):** Windows Agent checks process elevation on startup (e.g., Windows token elevation check) and **fails closed** if running as Administrator or `NT AUTHORITY\SYSTEM`.
- **No Unrestricted Shell Endpoint (`VERIFIED` Design / `PROPOSED` Agent):** The Read-Only Local Health Handler imports **zero** `child_process`, `powershell.exe`, `cmd.exe`, `wmic`, or `eval`/`vm` primitives. Static CI tests (extending existing `companion.test.ts` Test 15) should enforce zero `child_process` imports in the read-only health module.
- **No Model-Controlled Executable Paths or Approval Flags (`PROPOSED`):** Gemini selects only an `operation` enum (`1..5`) and, for `workspace_file_hash`, a relative file path string. Model arguments cannot specify executables, command lines, workspace roots, timeouts beyond server cap, or `approved` booleans.
- **Bounded Sizes & Timeouts (`PROPOSED`):** Requests capped at `<= 4 KiB`; responses capped at `<= 8 KiB` (well within `16 KiB` WSS limit); `workspace_file_hash` reads files via fixed-size streaming SHA-256 with a strict maximum file size limit (e.g., `<= 25 MiB`) and cancellation support via `AbortSignal` / `10s` handler timeout.
- **Audit Records & Fail-Closed Behavior (`MISSING` -> `PROPOSED`):** Every `READONLY_REQUEST` and outcome (`allowed`, `rejected`, `expired`, `replayed`, `path_denied`, `completed`, `cancelled`) is written to: (1) an append-only hash-chained local audit log in `%LOCALAPPDATA%\EVO\LocalAgent\audit.jsonl` (never containing secrets), and (2) Cloud Firestore `evo_companion_audit_events`. Any validation, storage, TLS, or canonical-path uncertainty **fails closed**.

---

## 7. Read-Only Operation Catalog

The bootstrap phase permits **only** these 5 predefined operations (`PROPOSED`). All other operations—including arbitrary directory listing, file content reading, `git`, `npm`, `tsc`, PowerShell, or Tier 1–3 tools—are strictly rejected (`UNSUPPORTED_OPERATION`).

| # | Operation Name | Input Parameters (Model-Exposed Schema) | Permitted Behavior & Strict Boundaries | Returned Output Shape (`<= 8 KiB`) | Explicitly Forbidden / Rejected |
|---|---|---|---|---|---|
| **1** | `agent_health` | *(none)* | Checks agent loop liveness, WSS session status, DPAPI credential validity (boolean only), replay/audit store writability, and workspace reachability (boolean only). | `{ status: "healthy" \| "degraded", uptimeSec, wsConnected, replayStoreWritable, auditStoreWritable, workspaceAvailable, checkedAt }` | Raw credentials, environment variables, OS user token details, process lists, network interfaces. |
| **2** | `agent_version` | *(none)* | Returns static semantic version of the Windows Local Agent, supported protocol version, and Node.js runtime version (`process.version`) + platform (`win32` / arch). | `{ agentVersion, protocolVersion, supportedOperations: [...], runtime: { nodeVersion, platform, arch } }` | Installed third-party software inventories, `PATH`, registry dumps, npm package trees. |
| **3** | `device_identity` | *(none)* | Returns the paired `deviceId`, configured `deviceName`, `ownerId` binding hash/label (non-secret), `platform`, and current `connectionId` / `fencingToken` epoch. | `{ deviceId, deviceName, platform, clientVersion, connectionId, connectedAt }` | `evo_dev_*` credential, DPAPI blob, MAC/IP addresses, Windows SID, username/domain secrets. |
| **4** | `workspace_identity` | *(none)* | Checks availability of the single pinned workspace (`D:\evo-ai-hologram-assistant`) using `fs.realpathSync.native` and `fs.statSync().isDirectory()`. **Returns ONLY canonical project root and workspace availability** (per Section 6). | `{ canonicalRoot: "D:\\evo-ai-hologram-assistant", available: true \| false, checkedAt }` | Directory listings, file counts, Git branch/remote URLs, `.env` presence probes, user-supplied workspace paths. |
| **5** | `workspace_file_hash` | `relativePath: string` (required, 1–260 chars, relative POSIX/Win subpath) | Calculates **SHA-256** hex digest for an explicitly authorized, non-sensitive regular file inside canonical `D:\evo-ai-hologram-assistant` via `fs.realpathSync.native` + `lstatSync` + streaming `crypto.createHash('sha256')`. | `{ canonicalRoot, relativePath, sha256, sizeBytes, hashedAt }` | Raw file contents, `..` traversal, drive letters (`C:`, `D:`), UNC paths (`\\server\share`), `\\?\` device paths, alternating data streams (`:`), symlinks/NTFS junctions (`mklink /J`) escaping root, directories, sensitive files (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*service-account*`, `.git/*`, `node_modules/*`, `credentials*`), files `> 25 MiB`. |

### Canonical Path Containment Rules for `workspace_file_hash` (`PROPOSED`)

1. Reject non-string, empty, NUL-byte (`\0`), control-char, leading `/`, leading `\`, drive-prefix (`^[A-Za-z]:`), UNC (`^\\\\`), or colon (`:`) inputs immediately.
2. Reject any path segment equal to `.` or `..`, and reject sensitive path segments/globs (`.env*`, `.git`, `node_modules`, `*.key`, `*.pem`, `*.dpapi`, `*secret*`, `*credential*`).
3. Canonicalize pinned workspace root with `fs.realpathSync.native('D:\\evo-ai-hologram-assistant')` at startup and re-verify on request.
4. Resolve candidate path (`path.resolve(canonicalRoot, normalizedRelativePath)`), inspect `fs.lstatSync(candidate)` (must exist, must not be a symlink/junction if policy forbids, or resolve target via `fs.realpathSync.native(candidate)`), and assert `isPathWithinBase(resolvedRealPath, canonicalRoot)` (case-insensitive on Win32 with trailing `path.sep` boundary).
5. Verify `stat.isFile()` and `stat.size <= MAX_HASH_FILE_BYTES` (`25 MiB`), then open with `fs.createReadStream` (or `O_NOFOLLOW` / `fs.open` check) and return **only** the SHA-256 hex digest and byte length.

---

## 8. Testing & Verification

### 8.1 Commands Executed During This Assessment (`VERIFIED` on Linux `/app/applet` Only)

| Command / Check | Environment | Result | Evidence & Scope Classification |
|---|---|---|---|
| `npm run lint` (`tsc --noEmit`) | Linux `/app/applet` | **PASS** (Exit `0`, `0` errors) | **`VERIFIED`** TypeScript compilation on Linux `/app/applet` only. |
| `npm test -- --reporter=dot` | Linux `/app/applet` | **PASS** (`189/189` passed, `0` failed, `0` skipped, `36.32s`) | **`MOCKED`** / **`VERIFIED` on Linux only**: `131` Companion tests (`SharedMockFirestoreBackend` + `FileBackedDevCompanionStore` in temp dirs) + `58` Bridge tests (`createMockChild`, mocked Win32 fixtures). Does **NOT** verify live Windows or live Cloud Firestore. |
| `curl -s http://localhost:3000/api/health` | Linux `/app/applet` | **PASS** (`{"ok":true,"hasApiKey":true}`) | **`VERIFIED`** local Express server running on port 3000. |
| `curl -s http://localhost:3000/api/companion/auth/session` | Linux `/app/applet` | **PASS** (`configured: false`, `mode: "dev_file"`) | **`VERIFIED`** Companion admin/relay is currently unconfigured (`EVO_COMPANION_ADMIN_PASSWORD` & `EVO_COMPANION_SESSION_SECRET` missing). |
| Live Windows Host & Agent Tests | Windows `D:\evo-ai-hologram-assistant` | **NOT EXECUTED** | **`BLOCKED`** — No Windows execution channel or Windows Local Agent exists. |

### 8.2 Section 9 Verification Matrix (Mocked vs. Actual Windows Runtime)

| # | Required Verification Test (Section 9) | Current Status | Mocked / Linux Coverage (`MOCKED` / `VERIFIED`) | Actual Windows Runtime Coverage (`UNVERIFIED` / `BLOCKED`) |
|---|---|---|---|---|
| **1** | **Windows Agent startup** | **`MISSING`** / **`BLOCKED`** | None (no Windows Agent entrypoint exists). | **`BLOCKED`** — Cannot launch or verify non-admin Windows startup or DPAPI init. |
| **2** | **Device authentication** | **`PARTIALLY VERIFIED`** (`MOCKED` Relay) / **`MISSING`** (Agent) | Relay `DEVICE_HELLO` + salted `scrypt` verified in `companion.test.ts` & `distributedWebSocket.test.ts` (**`MOCKED`** store). | **`BLOCKED`** — No Windows Agent `DEVICE_HELLO` or DPAPI credential unwrap tested. |
| **3** | **WSS connection** | **`PARTIALLY VERIFIED`** (`MOCKED` Server) / **`BLOCKED`** (TLS/Windows) | Local `ws://127.0.0.1` tests pass against `CompanionRelayService`. | **`BLOCKED`** — Outbound `wss://` with TLS 1.2/1.3 CA verification from Windows to Cloud Run untested. |
| **4** | **Heartbeat** | **`PARTIALLY VERIFIED`** (`MOCKED` Server) / **`BLOCKED`** (Windows) | Server `HEARTBEAT` / `HEARTBEAT_ACK` / `90s` timeout tested in `distributedWebSocket.test.ts` (**`MOCKED`**). | **`BLOCKED`** — Real Windows client heartbeat & half-open TCP recovery untested. |
| **5** | **Device revocation** | **`PARTIALLY VERIFIED`** (`MOCKED` Relay) / **`BLOCKED`** (Windows) | Relay `revokeDevice` + `4003` close + `1s` cross-instance poll tested (`distributedSecurity.test.ts`, **`MOCKED`**). | **`BLOCKED`** — Windows Agent DPAPI wipe & permanent reconnect halt on `4003` untested. |
| **6** | **Read-only health request (`agent_health`, `agent_version`, `device_identity`)** | **`MISSING`** / **`BLOCKED`** | None (handler and protocol messages do not exist yet). | **`BLOCKED`** |
| **7** | **Workspace identity (`workspace_identity`)** | **`MISSING`** / **`BLOCKED`** | None (`fs.realpathSync.native` check for `D:\evo-ai-hologram-assistant` not implemented/run). | **`BLOCKED`** |
| **8** | **SHA-256 request (`workspace_file_hash`)** | **`MISSING`** / **`BLOCKED`** | None. | **`BLOCKED`** |
| **9** | **Invalid device rejection** | **`PARTIALLY VERIFIED`** (`MOCKED` Relay) | Relay rejects unknown/bad `evo_dev_*` with `4001` (`companion.test.ts`, **`MOCKED`**). | **`BLOCKED`** — Cross-layer handler -> relay -> Windows validation untested live. |
| **10** | **Expired request rejection** | **`PARTIALLY VERIFIED`** (`MOCKED` Relay & Bridge) | Relay rejects `sentAt` > ±5m; `LocalPermissionValidator` rejects expired `expiresAt` (**`MOCKED`**). | **`BLOCKED`** — Windows Agent `READONLY_REQUEST` expiry rejection untested live. |
| **11** | **Duplicate request rejection** | **`PARTIALLY VERIFIED`** (`MOCKED` Relay & Bridge) | `registerMessageReplayAtomically` (`store.ts`) and `seenCommandIds` (`permissionValidator.ts`) tested (**`MOCKED`**). | **`BLOCKED`** — Windows Agent restart-durable replay rejection untested live. |
| **12** | **Unauthorized path rejection** | **`PARTIALLY VERIFIED`** (`MOCKED` Bridge `git_diff` only) / **`MISSING`** (`workspace_file_hash`) | `permissionValidator.ts` tests `..`, UNC, drive letters on Linux/mocked Win32 (**`MOCKED`**). | **`BLOCKED`** — Live NTFS junctions (`mklink /J`), `\\?\`, 8.3 short paths, and sensitive-file denylist untested on Windows. |
| **13** | **Disconnection and reconnect** | **`PARTIALLY VERIFIED`** (`MOCKED` Relay takeover `4000`) | Relay lease release & takeover (`fencingToken`) tested (`distributedWebSocket.test.ts`, **`MOCKED`**). | **`BLOCKED`** — Windows Agent exponential backoff reconnect + active correlation recovery untested. |

---

## 9. Known Limitations

1. **Isolated Linux Sandbox (`BLOCKED` Windows Access):** `/app/applet` runs inside Google AI Studio's Linux `4.19.0-gvisor` container and has zero access to `D:\evo-ai-hologram-assistant`, Windows Win32/DPAPI APIs, NTFS reparse points, or Windows user sessions.
2. **No Windows Local Agent Exists (`MISSING`):** Neither `server/companion/` nor `server/bridge/` currently includes a Windows client daemon, DPAPI credential store, or read-only health/hash handler.
3. **Companion Relay Protocol & Payload Lockout (`VERIFIED` Limitation):** `server/companion/types.ts:40` restricts capabilities to `['connection_status']`, `relay.ts:80-86` drops any command/probe message types, and `localDeviceSockets` (`relay.ts:226`) cannot route requests across multiple Cloud Run instances without Firestore-backed dispatch/correlation.
4. **Unauthenticated AI Entrypoints (`VERIFIED` Security Gap):** `POST /api/chat` (`server.ts:1306`) and `WS /ws/live` (`server.ts:1915`) have no `CompanionAuthController` session protection; `COMPANION_SESSION_COOKIE` is also currently scoped to `Path=/api/companion` (`auth.ts:371`).
5. **Unconfigured Companion Secrets & Unverified Live Firestore (`MISSING` / `UNVERIFIED`):** Live runtime probe confirmed `EVO_COMPANION_ADMIN_PASSWORD`, `EVO_COMPANION_SESSION_SECRET`, and `EVO_COMPANION_FIRESTORE_PROJECT_ID` are unset in this environment; all 131 Companion tests run against `SharedMockFirestoreBackend` or local dev file store.
6. **No Git History in `/app/applet` (`MISSING`):** Source parity between `/app/applet` and `D:\evo-ai-hologram-assistant` cannot be verified from this environment.

---

## 10. Final Verdict

### **`BLOCKED`** *(for Live Windows Connectivity Proof)*

- **Live Windows Connectivity Status:** **`BLOCKED`** / **`UNVERIFIED`** — EVO **cannot** currently communicate with an authenticated Windows Local Agent on `D:\evo-ai-hologram-assistant` because:
  1. No Windows execution channel or Windows Local Agent client exists (`MISSING` / `BLOCKED`).
  2. The existing Companion Relay is strictly locked to `connection_status` with no read-only request/result correlation (`MISSING`).
  3. No Trusted Application Handler exists, and `/api/chat` + `/ws/live` lack owner authentication (`MISSING`).
  4. Companion runtime secrets and live Cloud Firestore are unconfigured in the active container (`MISSING` / `UNVERIFIED`).
- **Architecture Feasibility Status:** **`PROPOSED`** — Extending the existing `CompanionRelayService` (`/ws/companion`) and Gemini `VEER_LIVE_TOOLS` loop (`server.ts`) via a gated Trusted Application Handler and a user-level Windows Local Agent with DPAPI `CurrentUser` storage and strict in-process read-only handlers (`agent_health`, `agent_version`, `device_identity`, `workspace_identity`, `workspace_file_hash`) is **architecturally sound and compatible** with the existing security model, once explicitly authorized by the owner.

---

## 11. Next Step

**STOP.** Per Section 11 (Stop Condition):
- Do **not** begin unrestricted execution, Tier 1–3 tool implementation, Companion architecture modifications, or Level 1 training.
- **Wait for explicit owner approval** before proceeding to the next single gated task:

**Recommended Single Next Task (Pending Owner Approval):**
**Approve & Implement the Read-Only Connectivity Bootstrap Prototype (`EVO-GAI-LOCAL-007`)** in two tightly scoped halves:
1. **Cloud Side (`/app/applet`):** Gate `POST /api/chat` and `WS /ws/live` behind `CompanionAuthController` owner authentication, add `server/companion/localToolHandler.ts` + cross-instance `READONLY_REQUEST`/`READONLY_RESULT`/`READONLY_CANCEL` routing for `readonly_bootstrap`, and configure `EVO_COMPANION_*` + live Firestore TTL policies.
2. **Windows Side (`D:\evo-ai-hologram-assistant`):** Implement the standalone non-admin Windows Local Agent (`outbound WSS`, DPAPI `CurrentUser` credential storage, `HEARTBEAT`/`4003` revocation purge, persistent replay/audit logs) exposing **only** the 5 in-process read-only operations (`agent_health`, `agent_version`, `device_identity`, `workspace_identity`, `workspace_file_hash`), then execute live pairing and end-to-end connectivity verification on the actual Windows PC.
