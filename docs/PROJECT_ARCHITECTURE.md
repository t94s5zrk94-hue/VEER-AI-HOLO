# EVO AI Assistant — Project Architecture

This document describes the actual implemented architecture of the current EVO AI Assistant workspace (application branding in UI/metadata also references **Veer AI / Kiran Holo**).

---

## 1. High-Level System Overview

EVO is a full-stack TypeScript web application combining a React + Three.js single-page application (PWA) with a unified Node.js Express + WebSocket (`ws`) server (`server.ts`).

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Browser / PWA Client (React 19 + Vite 8 + Tailwind CSS 4 + Three.js)    │
│  ├─ 3D Hologram Canvas & Shaders (src/components/HologramCanvas.tsx)    │
│  ├─ Voice & Audio Engine (src/audio/voiceEngine.ts, wavRecorder.ts)     │
│  ├─ Chat, Artifacts, Projects, Knowledge Hub, Self-Dev, Studios         │
│  └─ Companion Management UI (src/components/CompanionPanelModal.tsx)    │
└───────────────────┬───────────────────────────────┬─────────────────────┘
                    │ HTTPS REST (/api/*)           │ WSS (/ws/live)
                    ▼                               ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Unified Node.js Server (server.ts + server/wsUpgrade.ts)                │
│  ├─ Strict WS Upgrade Router: /ws/live | /ws/companion | (dev HMR)      │
│  ├─ Gemini AI Chat, TTS, Voice Clone/Match, Face Analysis, Live Audio   │
│  ├─ Tool Execution Engine (server/liveDataEngine.ts)                    │
│  │   ├─ Google Search Grounding & Books (server/googleFreeApis.ts)      │
│  │   ├─ Google Maps, Weather, AQI, Pollen, Solar (server/mapsService.ts)│
│  │   ├─ Visual Rendering Engine (server/visualEngine.ts)                │
│  │   ├─ File Generator Engine (server/fileGeneratorEngine.ts)           │
│  │   └─ Sandboxed Self-Development Engine (server/selfDevEngine.ts)     │
│  └─ Local Companion Cloud Relay (server/companion/*)                    │
│      ├─ Admin Auth & CSRF (auth.ts, crypto.ts)                          │
│      ├─ Admin REST Router (/api/companion/*, routes.ts)                 │
│      ├─ Companion WS Relay (/ws/companion, relay.ts)                    │
│      ├─ Distributed Rate Limiter (rateLimiter.ts)                       │
│      └─ Persistence Adapter (store.ts: Firestore REST v1 / dev file)    │
└───────────────────────────────────────┬─────────────────────────────────┘
                                        │ WSS (/ws/companion)
                                        ▼
                      Local Companion Client (External — not in this repo)
```

---

## 2. Frontend Architecture (`src/`)

- **Entry & Shell**: `src/main.tsx`, `src/App.tsx`, `src/types.ts`, `src/i18n.ts` (Gujarati, Hindi, English), `src/index.css`.
- **3D Hologram Engine**: `src/components/HologramCanvas.tsx`, `src/hologram/entities.ts`, `src/hologram/shaders.ts`, `src/components/FaceAlignModal.tsx`.
- **Voice & Audio**: `src/audio/voiceEngine.ts`, `src/audio/wavRecorder.ts`, `src/components/MyVoiceModal.tsx`.
- **Workspace & Productivity Modals**:
  - `src/components/ChatSheet.tsx`, `src/components/MarkdownMessage.tsx`, `src/components/ArtifactCanvas.tsx`
  - `src/components/ControlDock.tsx`, `src/components/ProjectModal.tsx`, `src/components/KnowledgeHubModal.tsx`
  - `src/components/VisualRenderer.tsx`, `src/components/VisualStudioModal.tsx`
  - `src/components/FileStudioModal.tsx`, `src/components/GeneratedFileCard.tsx`
  - `src/components/GoogleApisPanel.tsx`, `src/components/LocationMapPanel.tsx`
  - `src/components/SelfDevPanel.tsx`
  - `src/components/CompanionPanelModal.tsx` (Owner sign-in, pairing code generation, approval/rejection queue, device status & revocation)
- **PWA Support**: `vite.config.ts` (`vite-plugin-pwa`), `src/hooks/usePWAInstall.ts`, `src/components/PWAInstallButton.tsx`, `public/`.

---

## 3. Backend Architecture (`server.ts` & `server/`)

### 3.1 Core Server & WebSocket Upgrade Isolation
- `server.ts`: Express app, HTTP server, Gemini API routes, Live Voice WebSocket proxy (`/ws/live`), static/Vite dev serving, and mounting of Companion admin routes (`/api/companion`) and Companion WebSocket relay (`/ws/companion`).
- `server/wsUpgrade.ts`: Strict HTTP upgrade router (`createServerUpgradeHandler`) allowing only `/ws/live`, `/ws/companion`, and development-only Vite HMR, immediately rejecting and destroying all unknown upgrade requests with HTTP `404`.

### 3.2 Gemini Integration & Tool Execution
- `@google/genai` runs exclusively server-side using `process.env.GEMINI_API_KEY`.
- `server/liveDataEngine.ts`: Houses the built-in tool declarations (`FunctionDeclaration`) and `executeVeerTool` dispatcher covering 17 tools (Search Grounding, Date/Time, Geolocation, Places, Directions, Weather, AQI/Pollen, Solar, Elevation/TimeZone, Books, Market Data, Web Search/Reader, Knowledge Base, Visual Rendering, File Generation, and Sandboxed Self-Development). Note: Tool registration is currently centralized in `server/liveDataEngine.ts` rather than a dynamic third-party plugin registry.

### 3.3 Specialized Engines
- **Visual Engine (`server/visualEngine.ts`)**: Generates structured chart, diagram, illustration, comparison, and infographic artifacts via Gemini.
- **File Generator Engine (`server/fileGeneratorEngine.ts`)**: Generates downloadable binary and text files (`pdf`, `docx`, `xlsx`, `pptx`, `zip`, `csv`, `json`, `html`, `md`, `svg`, code/text) using `pdfkit`, `docx`, `xlsx`, `pptxgenjs`, and `jszip`. Files are stored transiently in memory and `os.tmpdir()/veer-generated-files` with a 4-hour TTL and 60-file cap.
- **Self-Development Engine (`server/selfDevEngine.ts`)**: Sandboxed prompt-level rule, skill template, and knowledge upgrade manager gated by explicit user permissions (`enabled`, `autoLearnKnowledge`, `selfTuneRules`, `createCustomSkills`) with prompt-injection phrase stripping. Does not execute shell commands or modify codebase files.
- **Google APIs & Maps (`server/googleFreeApis.ts`, `server/mapsService.ts`)**: Server-side integrations for Search Grounding, Books, Places, Geocoding, Directions, Weather, AQI, Pollen, Solar, Elevation, and TimeZone.

### 3.4 Local Companion Cloud Relay (`server/companion/`)
- `types.ts`: Protocol v1 constants (`MAX_COMPANION_MESSAGE_BYTES = 16 KiB`, `PAIRING_CODE_MAX_TTL_MS = 5 min`, `ALLOWED_COMPANION_CAPABILITIES = ['connection_status']`), envelope schemas, and `CompanionStore` interface.
- `crypto.ts`: Cryptographic pairing code generation (60-bit unambiguous alphabet), keyed HMAC-SHA256 pairing code hashing, 256-bit device credentials with salted `scrypt` verifiers, constant-time `scrypt` owner password verification, HMAC-signed session tokens, keyed session-revocation hashes, keyed rate-limit bucket IDs, and session-bound CSRF tokens.
- `auth.ts`: `CompanionAuthController` (HttpOnly session cookies, CSRF & Origin verification, trusted proxy hop resolution for HTTP and WS, fail-closed persistent session revocation checks).
- `rateLimiter.ts`: `DistributedRateLimiter` backed by `CompanionStore` sliding-window CAS for `admin_login`, `pair_request`, and `device_auth`.
- `relay.ts`: `CompanionRelayService` handling `/ws/companion` lifecycle (`PAIR_REQUEST`, `DEVICE_HELLO`, `HEARTBEAT`, `HEARTBEAT_ACK`, `DEVICE_STATUS`), manual owner approval/rejection, immediate revocation disconnects, and heartbeat monitoring.
- `routes.ts`: Express router for `/api/companion/*` with `Cache-Control: no-store` headers.
- `store.ts`: Three `CompanionStore` implementations:
  1. `FirestoreCompanionStore` — Production-grade Google Cloud Firestore REST v1 adapter (service account JWT or GCP metadata ADC, atomic `:commit` preconditions, field-only `PATCH` updates, `timestampValue` TTL fields).
  2. `UnconfiguredCompanionStore` — Fail-closed production guard when Firestore is not configured (prevents silent in-memory fallback).
  3. `FileBackedDevCompanionStore` — Non-production local development/test JSON file store (`.evo-companion-dev-store.json`, excluded from Git).

---

## 4. Feature Implementation Status Matrix

| Subsystem | Status | Notes |
| --- | --- | --- |
| 3D Hologram UI, Voice & PWA | Completed | Implemented in `src/` and `public/`. |
| Gemini Chat, Live Voice, TTS, Vision | Completed | Server-side via `@google/genai` in `server.ts`. |
| Tool Execution Engine (`liveDataEngine.ts`) | Completed | 17 tools wired into `/api/chat` and `/ws/live`. |
| Visual Engine & File Generator Engine | Completed | Transient in-memory + temp-dir file store (4h TTL). |
| Sandboxed Self-Development Engine | Completed | Prompt/rule/skill sandbox only; no OS/file mutation. |
| Companion Cloud Relay (Task 9.5.0R) | Completed (verified locally) | Strictly limited to `connection_status`; 15 core tests passing. |
| Companion Hardening (Task 9.5.0R-B1) | Completed (verified locally) | Trusted proxy, field-only heartbeat PATCH, strict WS upgrades; 12 tests passing. |
| Distributed Security (Task 9.5.0R-B2) | Completed in code; live GCP unverified | Persistent session revocation & distributed CAS rate limiting; 10 mock-Firestore tests passing. |
| Live Cloud Firestore Provisioning & TTL | Pending / Unverified | Requires live GCP project, credentials, and Firestore TTL policy on `expireAt`. |
| Windows Local Companion Desktop Client | Pending (external) | Not included in this repository. |
| Task 9.6.0+ Companion Capabilities | Pending (not started) | Intentionally excluded under strict change control. |
