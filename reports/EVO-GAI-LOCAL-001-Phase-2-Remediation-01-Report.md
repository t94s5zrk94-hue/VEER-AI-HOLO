# TASK: EVO-GAI-LOCAL-001 — Phase 2 Remediation 02

## Title
Git Diff Pathspec Security Hardening

## Objective
Resolve the remaining git_diff pathspec security gaps identified in:

reports/EVO-GAI-LOCAL-001-Phase-2-Final-Acceptance-Audit.md

## Scope — ONE LOGICAL CHANGE ONLY

Inspect and harden the git_diff command pathspec validation.

Target:
server/bridge/permissionValidator.ts

Related tests:
server/bridge/__tests__/executionEngine.test.ts

## Required Security Checks

1. Reject Git magic pathspec syntax such as:
   - :/
   - :!/
   - :(top)
   - :(exclude)
   - Other unsupported magic pathspec forms.

2. Reject absolute paths and paths escaping workspace root.

3. Reject traversal sequences.

4. Reject Windows drive-letter and UNC path forms.

5. Resolve existing paths canonically and verify workspace containment.

6. Safely handle nonexistent paths and symlinked parent directories.

7. Ensure Git cannot interpret user-controlled pathspecs as options.

8. Preserve valid workspace-relative git_diff pathspec functionality.

9. Do not weaken existing command catalog restrictions.

## Tests Required

Add focused tests for:

- :/ magic pathspec rejection
- :! exclusion pathspec rejection
- :(top) rejection
- Absolute path rejection
- Windows drive path rejection
- UNC path rejection
- Traversal rejection
- Symlink escape rejection
- Nonexistent path with symlinked parent rejection
- Valid workspace-relative path acceptance

## Development Rules

- Inspect actual implementation before editing.
- Modify only files necessary for this task.
- No unrelated refactoring.
- No placeholders or TODOs.
- Run focused tests.
- Run full regression suite.
- Run TypeScript verification.
- Run production build.
- Preserve all existing security boundaries.

## Reporting

Save:

reports/EVO-GAI-LOCAL-001-Phase-2-Remediation-02-Report.md

Use the established 11-section EVO report structure.

For every security check provide exact file paths, line numbers and evidence classification.

Do not start Remediation 03.
Do not start Phase 3.

Stop after completing this task and saving the report.