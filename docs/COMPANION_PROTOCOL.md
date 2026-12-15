# EVO Local Companion Cloud Relay — Protocol v1

This document describes the **actual implemented** Companion Cloud Relay WebSocket and Admin REST protocol (`server/companion/`).

---

## 1. Protocol Constants & Boundaries

| Parameter | Value | Source |
| --- | --- | --- |
| Protocol Version | `1` | `COMPANION_PROTOCOL_VERSION` |
| WebSocket Endpoint | `/ws/companion` | `COMPANION_WS_PATH` |
| Admin REST Base Path | `/api/companion` | `server.ts` / `routes.ts` |
| Max WS Message Size | `16,384` bytes (16 KiB) | `MAX_COMPANION_MESSAGE_BYTES` |
| Pairing Code Max TTL | `300,000` ms (5 minutes) | `PAIRING_CODE_MAX_TTL_MS` |
| Heartbeat Interval | `30,000` ms (30 seconds) | `HEARTBEAT_INTERVAL_MS` |
| Heartbeat Timeout | `90,000` ms (90 seconds) | `HEARTBEAT_TIMEOUT_MS` |
| Clock Skew Window | `±300,000` ms (±5 minutes) | `MESSAGE_TIMESTAMP_SKEW_MS` |
| Allowed Capabilities | `["connection_status"]` ONLY | `ALLOWED_COMPANION_CAPABILITIES` |

---

## 2. WebSocket Message Envelope

Every WebSocket message (incoming and outgoing) MUST be UTF-8 JSON (≤ 16 KiB) conforming to:

```json
{
  "protocolVersion": 1,
  "type": "<MESSAGE_TYPE>",
  "messageId": "<8-128 char unique ID, e.g. UUID>",
  "sentAt": "<ISO-8601 UTC timestamp within ±5 min>",
  "payload": {}
}
```

Messages failing JSON parsing, envelope validation, clock-skew checks, or `messageId` replay checks receive an `ERROR` envelope. Messages exceeding 16 KiB receive `ERROR` (`MESSAGE_TOO_LARGE`) and are closed with WebSocket code `1009`.

---

## 3. Incoming Message Types (Companion Client → Cloud Relay)

### `PAIR_REQUEST`
Initiates a manual-approval pairing request using an owner-generated pairing code (`XXXX-XXXX-XXXX`). Rate-limited (`pair_request`: 10 attempts / 10 minutes per IP).

Payload:
- `pairingCode` (string, required)
- `deviceId` (string matching `/^[A-Za-z0-9._:-]{4,128}$/`, required)
- `deviceName` (string, 1–128 chars, required)
- `clientVersion` (string, optional, default `"1.0.0"`, max 64 chars)
- `platform` (string, optional, default `"windows"`, max 64 chars)
- `capabilities` (array, optional — sanitized strictly to `["connection_status"]`)

Behavior:
- Pairing code is hashed via keyed HMAC-SHA256 and atomically consumed (`active` → `consumed`).
- Creates a `pending_approval` request bound to the pairing code's `ownerId`.
- **Never auto-approves**: socket waits silently until owner approves or rejects in the Companion Management UI, or until the code expires.

### `DEVICE_HELLO`
Authenticates a previously approved Companion device. Rate-limited (`device_auth`: 15 attempts / 10 minutes per IP).

Payload:
- `deviceId` (string, required)
- `deviceCredential` (string `evo_dev_*`, required)
- `deviceName`, `clientVersion`, `platform` (optional metadata refresh)

Behavior:
- Verifies device exists, `pairingStatus === 'authorized'`, and `deviceCredential` matches the stored salted `scrypt` verifier.
- Revoked devices receive `ERROR` (`DEVICE_REVOKED`) + `DISCONNECT` and close code `4003`.
- Valid devices replace any prior active socket for the same `deviceId` (old socket gets `DISCONNECT` `REPLACED_BY_NEW_CONNECTION`, code `4000`) and receive `DEVICE_AUTHENTICATED`.

### `HEARTBEAT` (Authenticated Only)
Updates `lastSeenAt` via field-only `updateDeviceHeartbeat` and responds with `HEARTBEAT_ACK`. If device is missing or revoked, terminates socket with `DISCONNECT` (`DEVICE_REVOKED`, code `4003`).

### `HEARTBEAT_ACK` (Authenticated Only)
Acknowledges a server-initiated `HEARTBEAT` and updates `lastSeenAt` via `updateDeviceHeartbeat`. Disconnects immediately if revoked.

### `DEVICE_STATUS` (Authenticated Only)
Updates `lastSeenAt` and optionally refreshes `deviceName`, `clientVersion`, or `platform` via field-only `updateDeviceMetadata`. Capabilities remain strictly locked to `["connection_status"]`. Disconnects immediately if revoked.

---

## 4. Outgoing Message Types (Cloud Relay → Companion Client)

- `PAIR_APPROVED`: Delivers one-time `deviceCredential` (`evo_dev_*`), `requestId`, `deviceId`, `deviceName`, `capabilities: ["connection_status"]`, and `approvedAt` to the waiting pairing socket.
- `PAIR_REJECTED`: Sent on invalid/expired/used pairing code, rate limit, or owner rejection (`reason`, optional `requestId`/`deviceId`/`retryAfterMs`).
- `DEVICE_AUTHENTICATED`: Confirms authentication (`deviceId`, `deviceName`, `capabilities`, `heartbeatIntervalMs`, `serverTime`).
- `HEARTBEAT`: Server keepalive (`serverTime`) sent every 30s; sockets inactive ≥ 90s are closed with `DISCONNECT` (`HEARTBEAT_TIMEOUT`, code `4008`).
- `HEARTBEAT_ACK`: Response to client `HEARTBEAT` (`echoMessageId`, `serverTime`).
- `DISCONNECT`: Explicit shutdown/revocation/replacement/timeout notice (`reason`, `message`).
- `ERROR`: Protocol, auth, rate-limit, or storage error (`code`, `message`).

---

## 5. Owner Admin REST API (`/api/companion/*`)

All responses set `Cache-Control: no-store, no-cache, must-revalidate, private` and `Pragma: no-cache`.

| Method & Path | Auth & CSRF | Purpose |
| --- | --- | --- |
| `GET /api/companion/auth/session` | Public status | Returns config readiness, session status, CSRF token (when authenticated), protocol info, and storage health. |
| `POST /api/companion/auth/login` | Public (rate-limited: 5/15m) | Validates owner password, resets login limiter, issues HttpOnly session cookie + `csrfToken`. |
| `POST /api/companion/auth/logout` | Admin + CSRF + Origin | Persists durable session revocation, clears cookie. |
| `GET /api/companion/status` | Admin | Returns active pairing code metadata (no raw codes), pending requests, devices (no verifiers), and storage health. |
| `POST /api/companion/pairing-codes` | Admin + CSRF + Origin | Generates a one-time pairing code (returned once in response; only keyed hash stored). |
| `POST /api/companion/requests/:requestId/approve` | Admin + CSRF + Origin | Approves a pending pairing request, stores salted `scrypt` verifier, sends one-time credential over WSS. |
| `POST /api/companion/requests/:requestId/reject` | Admin + CSRF + Origin | Rejects a pending pairing request and closes waiting socket (`4003`). |
| `POST /api/companion/devices/:deviceId/revoke` | Admin + CSRF + Origin | Marks device `revoked` and immediately disconnects any active WebSocket (`4003`). |

---

## 6. Firestore Collections (`server/companion/store.ts`)

1. `evo_companion_pairing_codes` — Keyed HMAC hashes of pairing codes, owner binding, atomic consumption status.
2. `evo_companion_pairing_requests` — Pending/decided pairing requests (`requestedCapabilities` sanitized).
3. `evo_companion_devices` — Authorized/revoked devices and salted `scrypt` verifiers.
4. `evo_companion_revoked_sessions` — Keyed HMAC `sessionIdHash` revocations with `expireAt` Firestore `timestampValue` TTL.
5. `evo_companion_rate_limits` — Keyed HMAC sliding-window rate-limit buckets with `expireAt` Firestore `timestampValue` TTL.
