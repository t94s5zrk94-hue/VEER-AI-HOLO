# EVO-GAI-LOCAL-001 — Phase 2 Remediation 02 Report

## 1. Task Information

| Field | Value |
|---|---|
| **Task ID** | `EVO-GAI-LOCAL-001` (Phase 2 Remediation 02) |
| **Title** | Git Diff Pathspec Security Hardening |
| **Workspace** | `/app/applet` (mapped to `D:\evo-ai-hologram-assistant`) |
| **Scope** | One logical change: harden `git_diff` pathspec validation in `LocalPermissionValidator` |
| **Modified Files** | `server/bridge/permissionValidator.ts`, `server/bridge/__tests__/executionEngine.test.ts` |
| **New Report Artifact** | `reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-02-Report.md` |

---

## 2. Executive Summary

Resolved the `git_diff` pathspec containment and magic-prefix security gaps identified in `reports/EVO-GAI-LOCAL-001-Phase-2-Final-Acceptance-Audit.md`:

1. **Git Magic Pathspec Blocking (`VERIFIED`):** `validateGitDiffPathspec` (`server/bridge/permissionValidator.ts:612-617`) explicitly rejects any pathspec starting with or containing `:` (`:/`, `:!/`, `:!`, `:(...)`), while `DANGEROUS_SHELL_META_REGEX` (`L30, L379`) also rejects parenthesized magic forms such as `:(top)` and `:(exclude)`.
2. **Cross-Platform Absolute, Drive, UNC, and Traversal Rejection (`VERIFIED`):** `validateGitDiffPathspec` (`L619-639`) rejects `C:/...`, `D:...`, `\\server\share`, `//server/share`, `\` backslashes, `path.posix.isAbsolute` / `path.win32.isAbsolute`, and `..` traversal regardless of host OS.
3. **Canonical Containment for Existing, Broken-Symlink, and Nonexistent Paths (`VERIFIED`):** `validateGitDiffPathspec` (`L641-715`) checks lexical containment against `this.workspaceRealpath` (resolving the prior `workspaceRoot` vs `workspaceRealpath` mismatch), uses `fs.lstatSync(..., { throwIfNoEntry: false })` + `fs.realpathSync` so broken symlinks fail closed (`SYMLINK_ESCAPE_REJECTED`), and walks nonexistent/deleted pathspecs upward to the nearest existing ancestor directory to reject symlinked parent escapes (`escape-link/nested/does-not-exist.txt`).
4. **Strict `--` Separator Enforcement (`VERIFIED`):** `validateCommandArguments` (`L589-593`) automatically inserts `'--'` before the first positional pathspec when omitted, and rejects any `-`-prefixed argument once `'--'` or a positional pathspec has been seen (`L568-610`), preventing Git from interpreting user-supplied pathspecs as options or commit refs.

---

## 3. Initial Project State

Inspection of `server/bridge/permissionValidator.ts` prior to editing confirmed (`VERIFIED`):
- `case 'git_diff'` (`L562-615` before edit) allowed `:/` and `:!/` magic pathspecs because `:` and `/` were not filtered by `DANGEROUS_SHELL_META_REGEX` (`L30`) or `path.isAbsolute`.
- `path.isAbsolute(arg)` only evaluated the host platform's path rules (returning `false` on Linux for `C:/...`, `D:...`, and `//` / `\\` UNC edge cases if unescaped).
- `isPathWithinBase(this.workspaceRoot, resolvedSpec)` compared a `workingDir` rooted at `this.workspaceRealpath` against `this.workspaceRoot`, causing false rejections whenever `workspaceRoot` traversed a symlink.
- `if (fs.existsSync(resolvedSpec))` skipped `fs.realpathSync` for broken symlinks and nonexistent/deleted paths inside symlinked parent directories (`escape-link/nonexistent`).
- Positional `git_diff` arguments without `'--'` were emitted without inserting `'--'`.

---

## 4. Implementation Details / Inspection Findings

| File & Symbol | Lines | Change Description |
|---|---|---|
| `server/bridge/permissionValidator.ts` (`validateCommandArguments` `git_diff` case) | `L562-598` | Delegates each positional pathspec to `this.validateGitDiffPathspec(arg, workingDir)`, enforces `<= 4` pathspecs, and automatically injects `'--'` prior to the first positional pathspec if `'--'` was not already supplied. |
| `server/bridge/permissionValidator.ts` (`validateGitDiffPathspec`) | `L601-716` | Rejects leading `-`, all `:` characters (`:/`, `:!`, `:(...)`, drive letters), `/^[A-Za-z]:/`, `/^(\\\\|\/\/)/`, `\`, `path.posix.isAbsolute` / `path.win32.isAbsolute`, and `PATH_TRAVERSAL_REGEX`; checks lexical containment against `this.workspaceRealpath`; uses `fs.lstatSync(..., { throwIfNoEntry: false })` + `fs.realpathSync` for existing files and symlinks (failing closed on broken symlinks); walks nonexistent targets up to the nearest existing ancestor and verifies canonical `realAncestor` and projected path stay strictly within `this.workspaceRealpath`. |
| `server/bridge/__tests__/executionEngine.test.ts` (Tests 23–27) | `L908-1133` | Added 5 focused test cases covering all required magic pathspec, absolute/drive/UNC/traversal, symlink/broken-symlink/nonexistent-with-symlink-parent, option-separator, and valid workspace-relative pathspec scenarios. |

---

## 5. Evidence

### 5.1 Security Check Matrix (Exact Paths, Lines, & Classification)

| Security Check | Evidence Classification | File Path & Line Numbers | Observed Behavior & Test Reference |
|---|---|---|---|
| 1. Reject Git magic pathspec syntax (`:/`, `:!/`, `:(top)`, `:(exclude)`, other magic forms) | `VERIFIED` | `server/bridge/permissionValidator.ts:30, 379-385, 612-618` | `:(top)` / `:(exclude)` rejected by `DANGEROUS_SHELL_META_REGEX` (`DANGEROUS_SHELL_META_REJECTED`); `:/`, `:!/`, `:!src/secret.ts`, and any `:`-prefixed/containing magic form rejected by `validateGitDiffPathspec` (`DISALLOWED_ARGUMENT`). Verified by Test 23 (`executionEngine.test.ts:908-936`). |
| 2. Reject absolute paths and paths escaping workspace root | `VERIFIED` | `server/bridge/permissionValidator.ts:626-632, 641-648` | Rejects `path.posix.isAbsolute(arg) \|\| path.win32.isAbsolute(arg)` and any `resolvedSpec` failing `isPathWithinBase(this.workspaceRealpath, resolvedSpec)` with `PATH_TRAVERSAL_REJECTED`. Verified by Test 24 (`executionEngine.test.ts:938-971`). |
| 3. Reject traversal sequences | `VERIFIED` | `server/bridge/permissionValidator.ts:29, 376-378, 633-639` | `PATH_TRAVERSAL_REGEX` rejects `..` in both `validateSyntaxAndPolicy` (`L376`) and `validateGitDiffPathspec` (`L633`) with `PATH_TRAVERSAL_REJECTED`. Verified by Test 6 (`L208-214`) & Test 24 (`L952-953`). |
| 4. Reject Windows drive-letter and UNC path forms | `VERIFIED` (Logic on Linux) / `UNVERIFIED` (Live Windows runtime) | `server/bridge/permissionValidator.ts:30, 379, 612-632` | `C:/...`, `D:...`, `C:\...`, `//server/share/...`, `\\server\share\...` rejected cross-platform via `:`, `/^[A-Za-z]:/`, `/^(\\\\|\/\/)/`, `\`, and `path.win32.isAbsolute`. Verified on Linux by Test 24 (`executionEngine.test.ts:947-951`); live Windows NTFS execution not run on Linux host. |
| 5. Resolve existing paths canonically and verify workspace containment | `VERIFIED` | `server/bridge/permissionValidator.ts:650-670` | Uses `fs.lstatSync(resolvedSpec, { throwIfNoEntry: false })` + `fs.realpathSync(resolvedSpec)` and checks `isPathWithinBase(this.workspaceRealpath, realSpec)`, failing closed with `SYMLINK_ESCAPE_REJECTED` on escape or broken symlink resolution error. Verified by Test 25 (`L1002-1010, 1024-1032`) & Test 27 (`L1090-1120`). |
| 6. Safely handle nonexistent paths and symlinked parent directories | `VERIFIED` | `server/bridge/permissionValidator.ts:672-715` | Walks nonexistent targets upward to nearest existing ancestor, resolves `fs.realpathSync(current)`, verifies `realAncestor` and projected path lie inside `this.workspaceRealpath`, and rejects broken/escaping ancestor symlinks with `SYMLINK_ESCAPE_REJECTED`. Verified by Test 25 (`L1012-1042`) & Test 27 (`L1121-1129`). |
| 7. Ensure Git cannot interpret user-controlled pathspecs as options | `VERIFIED` | `server/bridge/permissionValidator.ts:568-595, 605-611` | Inserts `'--'` automatically before the first positional pathspec if absent (`L589-592`) and rejects any argument starting with `-` after `'--'` or after a pathspec (`L605-610`). Verified by Test 26 (`executionEngine.test.ts:1049-1087`). |
| 8. Preserve valid workspace-relative `git_diff` pathspec functionality | `VERIFIED` | `server/bridge/permissionValidator.ts:567-596, 641-704` | Existing and deleted/nonexistent workspace-relative pathspecs (including when `workspaceRoot` itself is a symlink) pass and resolve cleanly. Verified by Test 27 (`executionEngine.test.ts:1089-1133`). |
| 9. Preserve existing command catalog restrictions | `VERIFIED` | `server/bridge/types.ts:35-113`; `server/bridge/permissionValidator.ts:486-560` | No changes to `COMMAND_CATALOG`, `npm_*`, `tsc_*`, `node_version`, `git_status`, `git_rev_parse`, or `git_log` rules. |

---

## 6. Testing & Verification

| Check | Exact Command | Observed Result (`VERIFIED`) |
|---|---|---|
| **Focused Bridge Security Suite** | `npx tsx --test server/bridge/__tests__/executionEngine.test.ts` | Exit `0` — `# tests 27`, `# pass 27`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `duration_ms 1771.600449` |
| **Full Regression Suite** | `npm test` (`tsx --test server/companion/__tests__/*.test.ts server/bridge/__tests__/*.test.ts`) | Exit `0` — `# tests 158`, `# pass 158`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `duration_ms 36470.07019` (`companion.test.ts`: 15, `distributedSecurity.test.ts`: 10, `distributedWebSocket.test.ts`: 94, `securityHardening.test.ts`: 12, `executionEngine.test.ts`: 27) |
| **TypeScript Verification** | `npm run lint` (`tsc --noEmit`) | Exit `0` — 0 TypeScript errors |
| **Production Build** | `npm run build` (`vite build`) | Exit `0` — `1693 modules transformed`, `✓ built in 1.23s`, PWA precache `21 entries (7193.65 KiB)` |

---

## 7. Security & Regression Assessment

- **Zero Regression Across Companion & Bridge Suites (`VERIFIED`):** All 131 Companion tests (including Test 15 zero-`child_process` enforcement) and all 27 Bridge tests pass cleanly.
- **Symlinked `workspaceRoot` Consistency Fixed (`VERIFIED`):** Replacing `this.workspaceRoot` with `this.workspaceRealpath` in `validateGitDiffPathspec` (`L642`) aligns pathspec checks with `workingDir` (`realTarget`), verified by Test 27 (`L1092-1129`).

---

## 8. Known Limitations

1. **Linux Test Host (`UNVERIFIED` on Live Windows):** Tests executed on Linux `x86_64`; live Windows NTFS junctions, Windows reparse points, and Windows `git.exe` CLI invocation remain `UNVERIFIED` until executed on Windows.
2. **Deferred Audit Items Out of Scope (`UNVERIFIED` / Deferred):** `executionEngine.ts` pre-spawn `AbortSignal` / Windows `taskkill` hardening (Remediation 03) and production `LocalApprovalProvider` implementation (Phase 3) remain intentionally out of scope for this task.

---

## 9. Acceptance Criteria

| Criterion | Status | Evidence |
|---|---|---|
| Git magic pathspecs (`:/`, `:!/`, `:(top)`, `:(exclude)`) rejected | **PASS** (`VERIFIED`) | `permissionValidator.ts:30, 379, 612-617`; Test 23 |
| Absolute, drive-letter, UNC, and traversal paths rejected | **PASS** (`VERIFIED`) | `permissionValidator.ts:619-639`; Test 24 |
| Canonical resolution for existing, broken-symlink, and nonexistent paths with symlinked parents | **PASS** (`VERIFIED`) | `permissionValidator.ts:641-715`; Test 25 |
| User-controlled pathspecs cannot be parsed as Git options | **PASS** (`VERIFIED`) | `permissionValidator.ts:589-592, 605-610`; Test 26 |
| Valid workspace-relative `git_diff` pathspecs preserved | **PASS** (`VERIFIED`) | `permissionValidator.ts:562-597`; Test 27 |
| Focused tests, full regression suite, `tsc --noEmit`, and `vite build` pass | **PASS** (`VERIFIED`) | `27/27`, `158/158`, 0 TS errors, exit `0` build |

---

## 10. Final Verdict

**`PASS`** (for `EVO-GAI-LOCAL-001` Phase 2 Remediation 02 scope).

---

## 11. Next Step

Stop here and await owner authorization before starting **Remediation 03** (`executionEngine.ts` pre-spawn `AbortSignal` / `taskkill` hardening) or **Phase 3** (Windows Local Bridge & `LocalApprovalProvider`).
