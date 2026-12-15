# EVO AI Assistant — GitHub Backup Manifest

## 1. Project Identity
- **Project Name**: EVO AI Assistant (UI/metadata also references Veer AI / Kiran Holo)
- **Backup Date**: 2026-12-15
- **Target GitHub Repository**: `evo-ai-assistant`
- **Target Visibility**: `PRIVATE`
- **Primary Branch**: `main`

---

## 2. Technology Stack
- **Frontend**: React 19, TypeScript 7, Vite 8 (`vite-plugin-pwa`), Tailwind CSS 4, Three.js, Motion, Lucide React, `@vis.gl/react-google-maps`
- **Backend**: Node.js, Express 4, `ws` (WebSockets), `tsx`, `dotenv`
- **AI & Google APIs**: `@google/genai` (server-side), Google Search Grounding, Google Books API, Google Maps Platform (Places, Routes, Geocoding, Weather, Air Quality, Pollen, Solar, Elevation, TimeZone)
- **Document & Archive Generation**: `pdfkit`, `docx`, `xlsx`, `pptxgenjs`, `jszip`
- **Persistence (Companion Relay)**: Google Cloud Firestore REST v1 adapter (`FirestoreCompanionStore`), fail-closed production guard (`UnconfiguredCompanionStore`), local dev/test JSON store (`FileBackedDevCompanionStore`)
- **Testing**: Node.js built-in test runner (`node:test`) executed via `tsx --test`
- **Package Lockfile**: `bun.lock` (note: `package-lock.json` is not present in this workspace; `bun.lock` is preserved)

---

## 3. Major Source Directories
- `src/` — Frontend React application, 3D hologram shaders/entities, audio/voice engines, hooks, i18n, and UI modals/panels
- `public/` — Static PWA assets, icons, and bundled visual media
- `server/` — Backend engines, Google API adapters, WebSocket upgrade router, and Local Companion Cloud Relay modules + automated tests
- `server/companion/` — Companion Cloud Relay types, cryptography, auth/CSRF, distributed rate limiter, Firestore/dev persistence store, WebSocket relay, and Express admin routes
- `server/companion/__tests__/` — Companion functional, B1 hardening, and B2 distributed security test suites
- `docs/` — Project architecture, development history, security status, Companion protocol v1 specification, and this backup manifest

---

## 4. Important Modules
- `server.ts` — Main Express + HTTP + WebSocket entry point (`/api/*`, `/ws/live`, `/api/companion/*`, `/ws/companion`)
- `server/wsUpgrade.ts` — Strict WebSocket upgrade router isolating `/ws/live`, `/ws/companion`, and dev-only Vite HMR
- `server/liveDataEngine.ts` — 17-tool Gemini function-calling engine and built-in knowledge base
- `server/googleFreeApis.ts` & `server/mapsService.ts` — Server-side Google Search Grounding, Books, Maps, and environmental APIs
- `server/visualEngine.ts` — Structured visual/chart/diagram/infographic generator
- `server/fileGeneratorEngine.ts` — Multi-format document and archive generator
- `server/selfDevEngine.ts` — Permission-gated sandboxed rules, skills, and knowledge self-development engine
- `server/companion/types.ts` — Protocol v1 constants, schemas, and `CompanionStore` contract
- `server/companion/crypto.ts` — Pairing code generation/HMAC hashing, 256-bit device credentials + salted `scrypt` verifiers, constant-time password/session/CSRF crypto
- `server/companion/auth.ts` — Owner session controller, trusted proxy hop resolution, HTTPS/Origin/CSRF enforcement, persistent session revocation checks
- `server/companion/rateLimiter.ts` — Distributed sliding-window rate limiter (`admin_login`, `pair_request`, `device_auth`)
- `server/companion/store.ts` — Firestore REST v1 adapter, atomic CAS commits, field-only heartbeat/metadata PATCHes, fail-closed `UnconfiguredCompanionStore`, and local dev store
- `server/companion/relay.ts` — `/ws/companion` WebSocket relay service with manual approval, immediate revocation disconnects, and heartbeat monitoring
- `server/companion/routes.ts` — `/api/companion/*` Express admin router
- `src/components/CompanionPanelModal.tsx` — Owner-authenticated Local Companion management UI
- `src/components/HologramCanvas.tsx` & `src/hologram/{entities,shaders}.ts` — 3D Aura holographic sculpture and shaders

---

## 5. Automated Test Locations
- `server/companion/__tests__/companion.test.ts` — 15 tests covering Task 9.5.0R pairing, manual approval, credential verification, revocation, protocol/size/replay limits, CSRF/auth, storage outages, and `/ws/live` isolation
- `server/companion/__tests__/securityHardening.test.ts` — 12 tests covering Task 9.5.0R-B1 (HIGH-1 trusted proxy/IP/HTTPS spoofing defense, HIGH-3 heartbeat-vs-revocation race protection, HIGH-6 strict WebSocket upgrade routing)
- `server/companion/__tests__/distributedSecurity.test.ts` — 10 tests covering Task 9.5.0R-B2 (cross-instance persistent session revocation, distributed CAS rate limiting, bounded retries, `expireAt` Firestore TTL encoding, fail-closed outages)
- **Test Execution Command**: `npm test` (37/37 passing locally as of 2026-12-15)

---

## 6. Current Security Status
- **Pre-Backup Secret Scan**: Passed — zero real secrets, API keys, service account files, private keys, or `.env` files detected in workspace.
- **Task 9.5.0R / 9.5.0R-B1 / 9.5.0R-B2 Controls**: Implemented in code and verified by 37 passing local automated tests.
- **Strict Capability Boundary**: Companion relay permits ONLY `connection_status`; zero `child_process` imports exist in `server/companion/`.

---

## 7. Known Limitations
- **Live Cloud Firestore Unverified**: B2 distributed security tests run against a deterministic in-process Firestore REST v1 mock (`SharedMockFirestoreBackend`); live GCP Firestore provisioning, IAM access, and TTL policy activation on `expireAt` are not yet verified.
- **Per-Instance WS Replay Cache**: `seenMessageIds` deduplication in `CompanionRelayService` is currently in-memory per instance (capped at 20,000 entries).
- **External Companion Client**: The Windows Local Companion desktop application is not part of this repository.
- **Transient File Storage**: Generated files in `server/fileGeneratorEngine.ts` use in-memory + `os.tmpdir()` storage (4-hour TTL, 60-file cap) rather than durable object storage.

---

## 8. Excluded Sensitive & Local Artifact Categories (`.gitignore`)
- Environment files: `.env`, `.env.*` (except tracked `.env.example`)
- Service account & credential JSONs: `*service-account*.json`, `*service_account*.json`, `*firebase-adminsdk*.json`, `*credentials*.json`, `*secret*.json`
- Private keys & certificates: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa*`, `id_ed25519*`
- Local runtime stores & databases: `.evo-companion-dev-store.json*`, `*.sqlite`, `*.sqlite3`, `*.db`, `*.db-journal`, `*.db-wal`
- Dependencies, build outputs, logs & temporary/backup files: `node_modules/`, `dist/`, `build/`, `coverage/`, `.vite/`, `.cache/`, `*.log`, `*.tmp`, `*.temp`, `*.bak`, `*.backup`, `.DS_Store`, `Thumbs.db`, `.aistudio/`

---

## 9. Backup Verification Status
- **Local Workspace Audit**: Passed (no secrets or sensitive runtime files present).
- **Local Git Checkpoint**: Prepared on branch `main` (commit message: `chore(backup): preserve EVO project development state`).
- **Remote GitHub Synchronization (`evo-ai-assistant`, PRIVATE, `main`)**: **PENDING / BLOCKED ON OWNER AUTHORIZATION** — The coding agent environment does not have programmatic access to the Google AI Studio GitHub OAuth integration or GitHub credentials. The project owner must authorize and push via the official Google AI Studio GitHub integration UI (or connect a verified private GitHub remote `evo-ai-assistant`) to complete remote synchronization and verify the pushed commit SHA on GitHub.
