# EVO AI Assistant — Security Status

This document records the current security posture of the codebase as of the Task 9.5.0R-GIT backup checkpoint.

---

## 1. Pre-Backup Secret & Sensitive-File Audit

A full scan of workspace files (tracked and untracked, excluding `node_modules/` and `dist/`) was performed prior to staging or committing:

- **Sensitive runtime files present**: None (no `.env`, `.env.local`, `.env.production`, service account JSON, private keys, `.evo-companion-dev-store.json`, SQLite/DB files, or log files exist in the workspace).
- **Embedded production secrets in source**: None detected.
- **Test fixtures**: `server/companion/__tests__/*.test.ts` contain synthetic non-production test constants (e.g., `TEST_ADMIN_PASSWORD`, `TEST_SESSION_SECRET`) used exclusively by local automated tests; no real credentials exist.
- **`.env.example`**: Contains only empty strings and non-secret placeholder templates.
- **`.gitignore` protections**: Updated to exclude `.env`, `.env.*` (with `!.env.example`), service account / credential JSON files, private keys (`*.pem`, `*.key`, `*.p12`, `*.pfx`, SSH keys), `.evo-companion-dev-store.json*`, local DB files (`*.sqlite`, `*.sqlite3`, `*.db`), logs, and temporary/backup artifacts.

---

## 2. Implemented Companion Cloud Relay Safeguards (Verified via Automated Tests)

All 37 automated tests in `server/companion/__tests__/*.test.ts` pass (`npm test`):

### Authentication, Sessions & CSRF
- **Server-side configuration required**: Admin access fails closed (`503 CONFIGURATION_REQUIRED`) if `EVO_COMPANION_ADMIN_PASSWORD` or `EVO_COMPANION_SESSION_SECRET` (minimum 32 characters) is missing.
- **Constant-time password verification**: Owner passwords are verified via domain-salted `scrypt` + `crypto.timingSafeEqual`.
- **Signed HttpOnly cookies**: Session tokens are HMAC-SHA256 signed with an 8-hour TTL, scoped to `Path=/api/companion`, `HttpOnly`, and `SameSite=None; Secure; Partitioned` over HTTPS/production (`SameSite=Lax` in local HTTP dev).
- **CSRF & Origin enforcement**: All mutating `/api/companion/*` routes validate `Origin` against trusted host/`APP_URL` and require a session-bound HMAC `X-CSRF-Token` header.
- **Durable cross-instance session revocation (Task 9.5.0R-B2)**: Logout persists a keyed HMAC-SHA256 `sessionIdHash` to `evo_companion_revoked_sessions` *before* clearing the cookie or returning success. Storage outages fail closed (`503 STORAGE_UNAVAILABLE`).

### Transport, Proxy & Upgrade Isolation (Task 9.5.0R-B1)
- **Trusted proxy hop model**: Uses `resolveTrustProxyHops` (1 hop on Cloud Run / production, 0 hops in direct local dev unless explicitly overridden via `EVO_COMPANION_TRUST_PROXY_HOPS`). Rejects spoofed leftmost `X-Forwarded-For` and untrusted `X-Forwarded-Proto` headers on both HTTP and WebSocket upgrades.
- **Production HTTPS enforcement**: Non-HTTPS administrative requests in production are rejected with `403 HTTPS_REQUIRED`.
- **Strict WebSocket upgrade router (`server/wsUpgrade.ts`)**: Only `/ws/live`, `/ws/companion`, and dev-only Vite HMR are accepted; all unrecognized or malformed upgrade paths are immediately rejected with HTTP `404` and destroyed.

### Pairing, Device Credentials & Capability Boundary
- **Manual owner approval**: Pairing codes (60-bit entropy, max 5-minute TTL, stored only as keyed HMAC-SHA256 hashes) are atomically single-use and create a `pending_approval` request; devices are never auto-approved.
- **Device credential protection**: 256-bit device credentials (`evo_dev_*`) are transmitted once over WSS upon approval and stored only as salted `scrypt` verifiers (`scrypt$<salt>$<hash>`). Public API responses strictly omit `credentialVerifier`.
- **Revocation safety (HIGH-3)**: Device revocation immediately terminates live sockets (`DISCONNECT` + WS close `4003`). Heartbeat and metadata updates use field-only `PATCH` (`updateMask.fieldPaths`) and verify `ownerId` + `pairingStatus === 'authorized'`, preventing concurrent heartbeats from reviving revoked devices.
- **Strict capability boundary**: Only `connection_status` is permitted. Zero `child_process` imports or remote command execution handlers exist in `server/companion/`.
- **Payload & replay limits**: WebSocket messages are capped at `16 KiB`, require valid ISO-8601 `sentAt` within ±5 minutes, and reject duplicate `messageId` values.

### Distributed Rate Limiting & Fail-Closed Storage (Task 9.5.0R-B2)
- **Atomic sliding-window limits**: `DistributedRateLimiter` enforces `admin_login` (5/15m), `pair_request` (10/10m), and `device_auth` (15/10m) via atomic Firestore `:commit` CAS writes with keyed HMAC-SHA256 bucket IDs (raw IPs are never stored).
- **No in-memory production fallback**: When `NODE_ENV=production` and Firestore is unconfigured, `createCompanionStore` returns `UnconfiguredCompanionStore`, failing closed on all persistence operations.

---

## 3. Unverified & Pending Security Items

1. **Live Cloud Firestore verification (Unverified)**: All B2 distributed revocation and rate-limiting tests run against a deterministic in-process Firestore REST v1 mock (`SharedMockFirestoreBackend`). Live GCP IAM roles, Firestore rules/access, network latency, and CAS behavior under real Cloud Run multi-instance traffic have not yet been verified.
2. **Firestore TTL Policy activation (Pending)**: `evo_companion_revoked_sessions` and `evo_companion_rate_limits` documents write `expireAt` as a Firestore `timestampValue` (>= logical expiration + 5-minute buffer), but GCP Cloud Firestore TTL policies must be explicitly enabled on the `expireAt` field in the target GCP project to garbage-collect expired records automatically.
3. **WebSocket replay cache scope (Known limitation)**: `seenMessageIds` replay tracking in `CompanionRelayService` is currently per-instance in memory (bounded to 20,000 entries); cross-instance replay deduplication is not yet backed by Firestore.
4. **General non-Companion API routes (Scope note)**: Companion hardening applies specifically to `/api/companion/*`, `/ws/companion`, and `server/wsUpgrade.ts`. General AI assistant routes (`/api/chat`, `/api/files/*`, `/api/visual/*`, `/ws/live`) operate as single-owner AI Studio applet endpoints without Companion admin session gating.
