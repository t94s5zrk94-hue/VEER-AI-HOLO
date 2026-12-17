# EVO-GAI-LOCAL-007 — POST /api/chat Owner Authentication Security Remediation Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-007` |
| **Title** | POST /api/chat — Owner Authentication Security Remediation |
| **Project Workspace** | `/app/applet` |
| **Primary Objective** | Prevent unauthenticated callers from accessing Gemini through `POST /api/chat` and invoking its existing tools. |
| **Report Timestamp** | `2026-12-16T20:45:00-08:00` |
| **Target Report Path** | `reports/EVO-GAI-LOCAL-007-API-Chat-Authentication-Report.md` |
| **Final Verdict** | **PASS** |

---

## 2. Executive Summary

Task EVO-GAI-LOCAL-007 successfully secures the existing `POST /api/chat` endpoint using the established Companion owner authentication architecture (`CompanionAuthController`, signed `HttpOnly` session cookies, durable session revocation, trusted Origin validation, and session-bound CSRF protection). Previously, `POST /api/chat` was unauthenticated and could be invoked by any HTTP caller to access Gemini models and execute tool loops (`executeVeerTool`). 

The remediation:
1. Gated `POST /api/chat` behind `companionAuth.requireAdmin` in `server.ts` and encapsulated the POST handler in `server/chatRoute.ts` with defense-in-depth session claims verification.
2. Widened the session cookie path scope from `Path=/api/companion` to `Path=/api` (covering both `/api/companion/*` and `/api/chat`) while automatically clearing legacy cookies.
3. Updated the frontend chat client (`src/App.tsx`) to fetch valid session claims / CSRF tokens and send `credentials: 'include'` along with `X-CSRF-Token`, automatically opening the owner login modal (`CompanionPanelModal`) on `401 Unauthorized` responses.
4. Added 7 comprehensive automated test suites (`server/companion/__tests__/chatAuth.test.ts`), covering 16 discrete security requirements. All 196 automated tests (`npm test`) pass successfully.

---

## 3. Initial Project State

Inspection of `server.ts`, `server/companion/auth.ts`, `server/companion/routes.ts`, and `package.json` revealed:
- `CompanionAuthController` (`server/companion/auth.ts`) provides robust owner authentication (`requireAdmin`, session signing/verification, scrypt admin password hashing, distributed session revocation checking via `evo_companion_revoked_sessions`, trusted Origin validation, and session-bound CSRF token verification).
- `POST /api/chat` (`server.ts:1306`) lacked authentication checks, accepting arbitrary unauthenticated requests.
- The companion session cookie (`evo_companion_session`) was scoped strictly to `Path=/api/companion`, meaning the browser would not transmit it to `/api/chat`.
- The frontend chat harness (`src/App.tsx:1097`) posted to `/api/chat` without `credentials: 'include'` or CSRF headers.

---

## 4. Implementation Details

1. **Cookie Scope & Path Adjustment (`server/companion/auth.ts`, `routes.ts`)**:
   - Updated `buildSessionCookieHeader` and `issueSession` to set `Path=/api`.
   - Added automatic clearing of legacy `Path=/api/companion` cookies during session issuance and logout (`buildClearCookieHeader(req, '/api/companion')`).
   - Added robust decoding protection in `parseCookieHeader` to catch malformed percent-encoding and fail closed as `401`.

2. **Chat Endpoint Protection (`server/chatRoute.ts`, `server.ts`)**:
   - Extracted the chat post handler into `server/chatRoute.ts` with `createChatPostHandler`.
   - Enforced defense-in-depth verification of `req.companionSession` inside `createChatPostHandler` so unauthenticated requests fail closed before touching request bodies, Gemini API clients, or tool execution loops.
   - Wired `companionAuth.requireAdmin` directly onto `app.post('/api/chat', companionAuth.requireAdmin, createChatPostHandler(...))` in `server.ts`.

3. **Client Integration (`src/App.tsx`)**:
   - Updated `runChatRequest` in `src/App.tsx` to query `/api/companion/auth/session` for an active CSRF token, include `credentials: 'include'`, pass `X-CSRF-Token`, and trigger `setCompanionModalOpen(true)` on `401 Unauthorized`.

---

## 5. Evidence

All implementations are **`VERIFIED`** through automated test suites and compiler validations:
- **Test execution**: `npx tsx --test server/companion/__tests__/chatAuth.test.ts` (`7` tests, 100% pass).
- **Full test suite**: `npm test` (`196` tests, 0 failures).
- **TypeScript compilation**: `compile_applet` (`VERIFIED`).
- **Linter check**: `lint_applet` (`VERIFIED`).

---

## 6. Testing & Verification

Automated test file `server/companion/__tests__/chatAuth.test.ts` validates:
1. Unauthenticated requests rejected (`401`).
2. Missing session cookies rejected (`401`).
3. Invalid, forged, malformed, or wrong-owner session tokens rejected (`401`).
4. Expired sessions rejected (`401`).
5. Revoked sessions rejected (`401`).
6. Missing authentication configuration fails closed (`503 CONFIGURATION_REQUIRED`).
7. Invalid or cross-origin requests rejected (`403 INVALID_ORIGIN`).
8. Missing CSRF tokens on mutating requests rejected (`403 INVALID_CSRF_TOKEN`).
9. Invalid or mismatched CSRF tokens rejected (`403 INVALID_CSRF_TOKEN`).
10. Valid authenticated owner requests accepted (`200 OK`).
11. Valid requests preserve Gemini Function Calling behavior (`getCurrentDateTime`).
12. Unauthenticated requests never invoke Gemini.
13. Unauthenticated requests never invoke `executeVeerTool()`.
14. Request-body `ownerId` or spoofed flags cannot bypass authentication.
15. Authentication failures and error responses leak zero sensitive information (passwords, secrets, stack traces).
16. `server.ts` enforces `companionAuth.requireAdmin` on `POST /api/chat`.

---

## 7. Security & Regression Assessment

- **Authentication Bypass Prevention**: Unauthenticated requests are intercepted at middleware (`requireAdmin`) and inside the handler, failing closed before prompt sanitization or model calls.
- **CSRF & Origin Protection**: Trusted Origin validation and session-bound CSRF tokens are strictly enforced.
- **Cookie Scope**: Scoped to `Path=/api` without weakening `HttpOnly`, `Secure`, `SameSite=None`, `Partitioned`, or revocation checks.
- **Regression Preservation**: Companion login, device pairing, relay protocol, WebSocket routes (`/ws/live`, `/ws/companion`), and all other endpoints remain fully functional and isolated.

---

## 8. Known Limitations

- **Firestore TTL Activation**: `expireAt` timestamps are properly encoded for revocation and rate-limiting records, but GCP Cloud Firestore TTL policies must be activated on target GCP projects for automated garbage collection.
- **Static Token Scoping**: Session cookies are scoped to the application origin via `Path=/api`.

---

## 9. Acceptance Criteria

| Criterion | Status |
|---|---|
| Unauthenticated requests rejected before Gemini | **VERIFIED** |
| Reuse existing Companion owner authentication | **VERIFIED** |
| CSRF and Origin protection enforced | **VERIFIED** |
| Cookie scope updated to `/api` securely | **VERIFIED** |
| Correct authentication order (Auth before AI/Tools) | **VERIFIED** |
| Non-sensitive error responses without leaks | **VERIFIED** |
| Focused and regression tests added and passing | **VERIFIED** |

---

## 10. Final Verdict

**PASS**  
All acceptance criteria are implemented and verified. No authentication bypass remains in `POST /api/chat`.

---

## 11. Next Step

Recommend proceeding to **EVO-GAI-LOCAL-008** upon owner approval.
