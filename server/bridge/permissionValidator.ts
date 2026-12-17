/**
 * Local Permission Validator (EVO-GAI-LOCAL-001 — Phase 2 Security Remediation)
 *
 * Independently enforces all execution security boundaries on the local host:
 * - Structured command catalog (no raw shell or arbitrary executables/flags; node -e blocked)
 * - Request ID format, uniqueness, and replay protection (with atomic reservation)
 * - Timestamp skew and request expiration checks
 * - Strict workspace path & symlink-escape confinement (realpathSync + base boundary check)
 * - Explicit LocalApprovalProvider contract (cloud/model `approved` claims are NEVER trusted)
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  COMMAND_CATALOG,
  type AllowedCommandKey,
  type ExecCommandRequest,
  type LocalApprovalContext,
  type LocalApprovalProvider,
  type ValidatedExecutionPlan,
  type ValidationFailureReason,
  type ValidationResult,
} from './types.ts';

const COMMAND_ID_REGEX = /^[A-Za-z0-9._:-]{8,128}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_REGEX = /[\x00-\x1F\x7F]/;
const PATH_TRAVERSAL_REGEX = /(^|[\\/])\.\.([\\/]|$)|\.\./;
const DANGEROUS_SHELL_META_REGEX = /[;&|`$<>^(){}[\]\\"'*?~]/;

const DEFAULT_REPLAY_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_MAX_REPLAY_ENTRIES = 10_000;
const DEFAULT_TIMESTAMP_SKEW_MS = 5 * 60 * 1000; // ±5 minutes
const DEFAULT_APPROVAL_TTL_MS = 2 * 60 * 1000; // 2 minutes local prompt approval window
const MAX_ARGS_COUNT = 12;
const MAX_ARG_LENGTH = 512;

const ALLOWED_GIT_STATUS_FLAGS = new Set([
  '--short',
  '-s',
  '--porcelain',
  '-b',
  '--branch',
]);

const ALLOWED_GIT_DIFF_FLAGS = new Set([
  '--stat',
  '--name-only',
  '--name-status',
  '--staged',
  '--cached',
]);

const ALLOWED_GIT_LOG_FLAGS = new Set([
  '--oneline',
  '--stat',
  '--name-only',
]);

export interface LocalPermissionValidatorOptions {
  workspaceRoot: string;
  approvalProvider?: LocalApprovalProvider;
  allowReadOnlyWithoutPrompt?: boolean;
  replayTtlMs?: number;
  maxReplayEntries?: number;
  timestampSkewMs?: number;
  approvalTtlMs?: number;
  nowFn?: () => number;
}

function normalizePathForCompare(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isPathWithinBase(baseDir: string, targetPath: string): boolean {
  const normBase = normalizePathForCompare(baseDir);
  const normTarget = normalizePathForCompare(targetPath);
  if (normTarget === normBase) {
    return true;
  }
  const baseWithSep = normBase.endsWith(path.sep) ? normBase : `${normBase}${path.sep}`;
  return normTarget.startsWith(baseWithSep);
}

function computeCanonicalRequestDigest(input: {
  commandId: string;
  commandKey: AllowedCommandKey;
  executable: string;
  baseArgs: readonly string[];
  riskTier: string;
  resolvedArgs: readonly string[];
  workspaceRoot: string;
  workingDir: string;
}): string {
  const canonical = JSON.stringify({
    commandId: input.commandId,
    commandKey: input.commandKey,
    executable: input.executable,
    baseArgs: [...input.baseArgs],
    riskTier: input.riskTier,
    resolvedArgs: [...input.resolvedArgs],
    workspaceRoot: input.workspaceRoot,
    workingDir: input.workingDir,
  });
  return crypto.createHash('sha256').update(canonical, 'utf-8').digest('hex');
}

interface RequestSnapshot {
  commandId: string;
  commandKey: string;
  args: string[] | undefined;
  workingDir: string | undefined;
  timeoutMs: number | undefined;
  sentAt: string | undefined;
  expiresAt: string | undefined;
  requestedBy: ExecCommandRequest['requestedBy'];
  reason: string | undefined;
}

function captureRequestSnapshot(request: ExecCommandRequest): RequestSnapshot {
  return {
    commandId: request.commandId,
    commandKey: request.commandKey,
    args: request.args === undefined ? undefined : [...request.args],
    workingDir: request.workingDir,
    timeoutMs: request.timeoutMs,
    sentAt: request.sentAt,
    expiresAt: request.expiresAt,
    requestedBy: request.requestedBy,
    reason: request.reason,
  };
}

function didRequestMutate(snapshot: RequestSnapshot, current: ExecCommandRequest): boolean {
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return true;
  }
  if (
    current.commandId !== snapshot.commandId ||
    current.commandKey !== snapshot.commandKey ||
    current.workingDir !== snapshot.workingDir ||
    current.timeoutMs !== snapshot.timeoutMs ||
    current.sentAt !== snapshot.sentAt ||
    current.expiresAt !== snapshot.expiresAt ||
    current.requestedBy !== snapshot.requestedBy ||
    current.reason !== snapshot.reason
  ) {
    return true;
  }
  if (snapshot.args === undefined) {
    return current.args !== undefined;
  }
  if (!Array.isArray(current.args) || current.args.length !== snapshot.args.length) {
    return true;
  }
  for (let i = 0; i < snapshot.args.length; i++) {
    if (current.args[i] !== snapshot.args[i]) {
      return true;
    }
  }
  return false;
}

export class LocalPermissionValidator {
  public readonly workspaceRoot: string;
  private readonly workspaceRealpath: string;
  private readonly approvalProvider?: LocalApprovalProvider;
  private readonly allowReadOnlyWithoutPrompt: boolean;
  private readonly replayTtlMs: number;
  private readonly maxReplayEntries: number;
  private readonly timestampSkewMs: number;
  private readonly approvalTtlMs: number;
  private readonly nowFn: () => number;

  // Bounded replay protection, single-use digest tracking, & active in-flight command ID locking
  private readonly seenCommandIds = new Map<string, number>();
  private readonly inFlightCommandIds = new Set<string>();
  private readonly consumedApprovalDigests = new Map<string, number>();
  private readonly inFlightApprovalDigests = new Set<string>();

  constructor(options: LocalPermissionValidatorOptions) {
    if (!options || typeof options.workspaceRoot !== 'string' || !options.workspaceRoot.trim()) {
      throw new Error('LocalPermissionValidator requires a non-empty workspaceRoot.');
    }
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    if (!fs.existsSync(this.workspaceRoot) || !fs.statSync(this.workspaceRoot).isDirectory()) {
      throw new Error(`Workspace root does not exist or is not a directory: ${this.workspaceRoot}`);
    }
    this.workspaceRealpath = fs.realpathSync(this.workspaceRoot);
    this.approvalProvider = options.approvalProvider;
    this.allowReadOnlyWithoutPrompt = options.allowReadOnlyWithoutPrompt === true;
    this.replayTtlMs = Math.max(1_000, options.replayTtlMs ?? DEFAULT_REPLAY_TTL_MS);
    this.maxReplayEntries = Math.max(100, options.maxReplayEntries ?? DEFAULT_MAX_REPLAY_ENTRIES);
    this.timestampSkewMs = Math.max(1_000, options.timestampSkewMs ?? DEFAULT_TIMESTAMP_SKEW_MS);
    this.approvalTtlMs = Math.min(
      15 * 60 * 1_000,
      Math.max(50, options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS),
    );
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private pruneExpiredMap(
    map: Map<string, number>,
    protectedKeys: ReadonlySet<string>,
    nowMs: number,
  ): void {
    for (const [id, expiresAt] of map.entries()) {
      if (nowMs >= expiresAt && !protectedKeys.has(id)) {
        map.delete(id);
      }
    }
    if (map.size < this.maxReplayEntries) {
      return;
    }
    for (const key of map.keys()) {
      if (map.size < this.maxReplayEntries) {
        break;
      }
      if (!protectedKeys.has(key)) {
        map.delete(key);
      }
    }
  }

  public isCommandIdSeen(commandId: string): boolean {
    if (this.inFlightCommandIds.has(commandId)) {
      return true;
    }
    const nowMs = this.nowFn();
    const exp = this.seenCommandIds.get(commandId);
    if (exp === undefined) return false;
    if (nowMs >= exp) {
      this.seenCommandIds.delete(commandId);
      return false;
    }
    return true;
  }

  private reserveCommandId(commandId: string, nowMs: number): boolean {
    this.pruneExpiredMap(this.seenCommandIds, this.inFlightCommandIds, nowMs);
    if (this.inFlightCommandIds.has(commandId) || this.seenCommandIds.has(commandId)) {
      return false;
    }
    this.inFlightCommandIds.add(commandId);
    this.seenCommandIds.set(commandId, nowMs + this.replayTtlMs);
    return true;
  }

  private isApprovalDigestUsed(digest: string, nowMs: number): boolean {
    if (this.inFlightApprovalDigests.has(digest)) {
      return true;
    }
    const exp = this.consumedApprovalDigests.get(digest);
    if (exp === undefined) return false;
    if (nowMs >= exp) {
      this.consumedApprovalDigests.delete(digest);
      return false;
    }
    return true;
  }

  private reserveApprovalDigest(digest: string, nowMs: number): boolean {
    this.pruneExpiredMap(this.consumedApprovalDigests, this.inFlightApprovalDigests, nowMs);
    if (this.inFlightApprovalDigests.has(digest) || this.isApprovalDigestUsed(digest, nowMs)) {
      return false;
    }
    this.inFlightApprovalDigests.add(digest);
    this.consumedApprovalDigests.set(digest, nowMs + this.replayTtlMs);
    return true;
  }

  /**
   * Pure deterministic validation of execution message schema, command allowlist,
   * arguments, timestamps, and workspace path/symlink containment (without mutating
   * replay state or prompting for local user approval).
   */
  public validateSyntaxAndPolicy(
    request: ExecCommandRequest,
    options?: { skipReplayCheck?: boolean },
  ): {
    ok: true;
    commandId: string;
    commandKey: AllowedCommandKey;
    executable: (typeof COMMAND_CATALOG)[AllowedCommandKey]['executable'];
    baseArgs: readonly string[];
    resolvedArgs: string[];
    workingDir: string;
    riskTier: (typeof COMMAND_CATALOG)[AllowedCommandKey]['riskTier'];
    requestDigestSha256: string;
    requestExpiresAtMs?: number;
  } | {
    ok: false;
    reason: ValidationFailureReason;
    detail?: string;
  } {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return { ok: false, reason: 'INVALID_EXECUTION_MESSAGE', detail: 'Request must be an object.' };
    }

    if (typeof request.commandId !== 'string' || !COMMAND_ID_REGEX.test(request.commandId)) {
      return {
        ok: false,
        reason: 'INVALID_COMMAND_ID',
        detail: 'commandId must be 8-128 characters matching [A-Za-z0-9._:-].',
      };
    }

    if (!options?.skipReplayCheck && this.isCommandIdSeen(request.commandId)) {
      return {
        ok: false,
        reason: 'DUPLICATE_COMMAND_ID',
        detail: 'Duplicate or replayed commandId rejected.',
      };
    }

    const nowMs = this.nowFn();

    if (request.sentAt !== undefined) {
      if (typeof request.sentAt !== 'string') {
        return { ok: false, reason: 'INVALID_TIMESTAMP_SKEW', detail: 'sentAt must be an ISO string.' };
      }
      const sentMs = Date.parse(request.sentAt);
      if (!Number.isFinite(sentMs) || Math.abs(nowMs - sentMs) > this.timestampSkewMs) {
        return {
          ok: false,
          reason: 'INVALID_TIMESTAMP_SKEW',
          detail: 'Request timestamp outside allowed skew window.',
        };
      }
    }

    let requestExpiresAtMs: number | undefined;
    if (request.expiresAt !== undefined) {
      if (typeof request.expiresAt !== 'string') {
        return { ok: false, reason: 'REQUEST_EXPIRED', detail: 'expiresAt must be an ISO string.' };
      }
      const expiresMs = Date.parse(request.expiresAt);
      if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
        return { ok: false, reason: 'REQUEST_EXPIRED', detail: 'Execution request has expired.' };
      }
      requestExpiresAtMs = expiresMs;
    }

    if (
      typeof request.commandKey !== 'string' ||
      !Object.prototype.hasOwnProperty.call(COMMAND_CATALOG, request.commandKey)
    ) {
      return {
        ok: false,
        reason: 'UNKNOWN_COMMAND_KEY',
        detail: 'Command key is not in the strict local allowlist.',
      };
    }

    const entry = COMMAND_CATALOG[request.commandKey as AllowedCommandKey];

    // Reject untyped extra args field if invalid type
    const extraArgs = request.args === undefined ? [] : request.args;
    if (!Array.isArray(extraArgs)) {
      return { ok: false, reason: 'INVALID_ARGUMENTS', detail: 'args must be an array.' };
    }
    if (extraArgs.length > MAX_ARGS_COUNT) {
      return { ok: false, reason: 'INVALID_ARGUMENTS', detail: 'Too many arguments.' };
    }

    // Validate every raw argument string for control chars, traversal, and shell metacharacters FIRST
    for (const arg of extraArgs) {
      if (typeof arg !== 'string') {
        return { ok: false, reason: 'INVALID_ARGUMENT_TYPE', detail: 'Every argument must be a string.' };
      }
      if (arg.length === 0 || arg.length > MAX_ARG_LENGTH || CONTROL_CHAR_REGEX.test(arg)) {
        return { ok: false, reason: 'INVALID_ARGUMENTS', detail: 'Empty, oversized, or control-char argument.' };
      }
      if (PATH_TRAVERSAL_REGEX.test(arg)) {
        return { ok: false, reason: 'PATH_TRAVERSAL_REJECTED', detail: 'Path traversal sequence in argument.' };
      }
      if (DANGEROUS_SHELL_META_REGEX.test(arg)) {
        return {
          ok: false,
          reason: 'DANGEROUS_SHELL_META_REJECTED',
          detail: 'Shell meta-character rejected in argument.',
        };
      }
    }

    // Validate working directory & resolve symlink-safe path inside workspace
    const workingDirCheck = this.validateWorkingDirectory(request.workingDir);
    if (!workingDirCheck.ok) {
      return workingDirCheck;
    }

    // Validate command-specific argument rules
    const argsCheck = this.validateCommandArguments(entry.commandKey, extraArgs, workingDirCheck.workingDir);
    if (!argsCheck.ok) {
      return argsCheck;
    }

    const resolvedArgs = [...entry.baseArgs, ...argsCheck.validatedExtraArgs];
    const requestDigestSha256 = computeCanonicalRequestDigest({
      commandId: request.commandId,
      commandKey: entry.commandKey,
      executable: entry.executable,
      baseArgs: entry.baseArgs,
      riskTier: entry.riskTier,
      resolvedArgs,
      workspaceRoot: this.workspaceRealpath,
      workingDir: workingDirCheck.workingDir,
    });

    return {
      ok: true,
      commandId: request.commandId,
      commandKey: entry.commandKey,
      executable: entry.executable,
      baseArgs: entry.baseArgs,
      resolvedArgs,
      workingDir: workingDirCheck.workingDir,
      riskTier: entry.riskTier,
      requestDigestSha256,
      requestExpiresAtMs,
    };
  }

  private validateWorkingDirectory(
    rawWorkingDir: unknown,
  ): { ok: true; workingDir: string } | { ok: false; reason: ValidationFailureReason; detail?: string } {
    if (rawWorkingDir === undefined) {
      return { ok: true, workingDir: this.workspaceRealpath };
    }
    if (typeof rawWorkingDir !== 'string' || !rawWorkingDir.trim()) {
      return { ok: false, reason: 'INVALID_WORKING_DIRECTORY', detail: 'workingDir must be a non-empty string.' };
    }
    if (CONTROL_CHAR_REGEX.test(rawWorkingDir) || PATH_TRAVERSAL_REGEX.test(rawWorkingDir)) {
      return {
        ok: false,
        reason: 'WORKING_DIRECTORY_OUTSIDE_WORKSPACE',
        detail: 'Traversal or control characters in workingDir.',
      };
    }

    const resolved = path.resolve(this.workspaceRoot, rawWorkingDir);
    if (!isPathWithinBase(this.workspaceRoot, resolved)) {
      return {
        ok: false,
        reason: 'WORKING_DIRECTORY_OUTSIDE_WORKSPACE',
        detail: 'workingDir resolves outside workspace root.',
      };
    }

    if (!fs.existsSync(resolved)) {
      return {
        ok: false,
        reason: 'INVALID_WORKING_DIRECTORY',
        detail: 'workingDir does not exist.',
      };
    }

    const realTarget = fs.realpathSync(resolved);
    if (!isPathWithinBase(this.workspaceRealpath, realTarget)) {
      return {
        ok: false,
        reason: 'SYMLINK_ESCAPE_REJECTED',
        detail: 'workingDir resolves via symlink outside workspace root.',
      };
    }

    if (!fs.statSync(realTarget).isDirectory()) {
      return {
        ok: false,
        reason: 'INVALID_WORKING_DIRECTORY',
        detail: 'workingDir is not a directory.',
      };
    }

    return { ok: true, workingDir: realTarget };
  }

  private validateCommandArguments(
    commandKey: AllowedCommandKey,
    extraArgs: string[],
    workingDir: string,
  ): { ok: true; validatedExtraArgs: string[] } | { ok: false; reason: ValidationFailureReason; detail?: string } {
    switch (commandKey) {
      case 'npm_version':
      case 'npm_test':
      case 'npm_lint':
      case 'npm_build':
      case 'tsc_check':
      case 'tsc_version':
      case 'node_version': {
        if (extraArgs.length > 0) {
          return {
            ok: false,
            reason: 'DISALLOWED_ARGUMENT',
            detail: `${commandKey} does not accept extra arguments.`,
          };
        }
        return { ok: true, validatedExtraArgs: [] };
      }

      case 'git_status': {
        if (extraArgs.length > 4) {
          return { ok: false, reason: 'DISALLOWED_ARGUMENT', detail: 'Too many git_status flags.' };
        }
        for (const arg of extraArgs) {
          if (!ALLOWED_GIT_STATUS_FLAGS.has(arg)) {
            return { ok: false, reason: 'DISALLOWED_ARGUMENT', detail: `Disallowed git_status flag: ${arg}` };
          }
        }
        return { ok: true, validatedExtraArgs: [...extraArgs] };
      }

      case 'git_rev_parse': {
        if (
          extraArgs.length === 1 &&
          (extraArgs[0] === 'HEAD' || extraArgs[0] === '--show-toplevel')
        ) {
          return { ok: true, validatedExtraArgs: [...extraArgs] };
        }
        if (extraArgs.length === 2 && extraArgs[0] === '--abbrev-ref' && extraArgs[1] === 'HEAD') {
          return { ok: true, validatedExtraArgs: [...extraArgs] };
        }
        return {
          ok: false,
          reason: 'DISALLOWED_ARGUMENT',
          detail: 'git_rev_parse only permits HEAD, --show-toplevel, or --abbrev-ref HEAD.',
        };
      }

      case 'git_log': {
        const validated: string[] = [];
        for (let i = 0; i < extraArgs.length; i++) {
          const arg = extraArgs[i];
          if (ALLOWED_GIT_LOG_FLAGS.has(arg)) {
            validated.push(arg);
            continue;
          }
          if (arg === '-n') {
            const countArg = extraArgs[i + 1];
            if (!countArg || !/^[1-9]\d?$/.test(countArg) || Number(countArg) > 50) {
              return {
                ok: false,
                reason: 'DISALLOWED_ARGUMENT',
                detail: 'git_log -n requires an integer between 1 and 50.',
              };
            }
            validated.push('-n', countArg);
            i += 1;
            continue;
          }
          if (/^-n[1-9]\d?$/.test(arg) && Number(arg.slice(2)) <= 50) {
            validated.push(arg);
            continue;
          }
          return { ok: false, reason: 'DISALLOWED_ARGUMENT', detail: `Disallowed git_log flag: ${arg}` };
        }
        return { ok: true, validatedExtraArgs: validated };
      }

      case 'git_diff': {
        let sawSeparator = false;
        let pathspecCount = 0;
        const validated: string[] = [];

        for (const arg of extraArgs) {
          if (!sawSeparator && arg === '--') {
            sawSeparator = true;
            validated.push('--');
            continue;
          }
          if (!sawSeparator && arg.startsWith('-')) {
            if (!ALLOWED_GIT_DIFF_FLAGS.has(arg)) {
              return { ok: false, reason: 'DISALLOWED_ARGUMENT', detail: `Disallowed git_diff flag: ${arg}` };
            }
            validated.push(arg);
            continue;
          }

          const specCheck = this.validateGitDiffPathspec(arg, workingDir);
          if (!specCheck.ok) {
            return specCheck;
          }
          pathspecCount += 1;
          if (pathspecCount > 4) {
            return { ok: false, reason: 'DISALLOWED_ARGUMENT', detail: 'Too many git_diff pathspecs.' };
          }
          if (!sawSeparator) {
            sawSeparator = true;
            validated.push('--');
          }
          validated.push(arg);
        }

        return { ok: true, validatedExtraArgs: validated };
      }
    }
  }

  private validateGitDiffPathspec(
    arg: string,
    workingDir: string,
  ): { ok: true } | { ok: false; reason: ValidationFailureReason; detail: string } {
    if (arg.startsWith('-')) {
      return {
        ok: false,
        reason: 'DISALLOWED_ARGUMENT',
        detail: 'git_diff pathspec cannot start with "-".',
      };
    }
    if (arg.startsWith(':') || arg.includes(':')) {
      return {
        ok: false,
        reason: 'DISALLOWED_ARGUMENT',
        detail: 'Git magic pathspecs and drive-prefixed paths are not allowed in git_diff.',
      };
    }
    if (/^[A-Za-z]:/.test(arg) || /^(\\\\|\/\/)/.test(arg) || arg.includes('\\')) {
      return {
        ok: false,
        reason: 'PATH_TRAVERSAL_REJECTED',
        detail: 'Windows drive, UNC, and backslash paths are not allowed in git_diff pathspecs.',
      };
    }
    if (path.posix.isAbsolute(arg) || path.win32.isAbsolute(arg)) {
      return {
        ok: false,
        reason: 'PATH_TRAVERSAL_REJECTED',
        detail: 'git_diff pathspec must be a workspace-relative non-flag path.',
      };
    }
    if (PATH_TRAVERSAL_REGEX.test(arg)) {
      return {
        ok: false,
        reason: 'PATH_TRAVERSAL_REJECTED',
        detail: 'Path traversal sequence in git_diff pathspec.',
      };
    }

    const resolvedSpec = path.resolve(workingDir, arg);
    if (!isPathWithinBase(this.workspaceRealpath, resolvedSpec)) {
      return {
        ok: false,
        reason: 'PATH_TRAVERSAL_REJECTED',
        detail: 'git_diff pathspec escapes workspace root.',
      };
    }

    const specStat = fs.lstatSync(resolvedSpec, { throwIfNoEntry: false });
    if (specStat) {
      let realSpec: string;
      try {
        realSpec = fs.realpathSync(resolvedSpec);
      } catch {
        return {
          ok: false,
          reason: 'SYMLINK_ESCAPE_REJECTED',
          detail: 'git_diff pathspec symlink target could not be resolved safely.',
        };
      }
      if (!isPathWithinBase(this.workspaceRealpath, realSpec)) {
        return {
          ok: false,
          reason: 'SYMLINK_ESCAPE_REJECTED',
          detail: 'git_diff pathspec symlink escapes workspace root.',
        };
      }
      return { ok: true };
    }

    // Nonexistent / deleted target: walk up to nearest existing ancestor and verify canonical containment
    let current = path.dirname(resolvedSpec);
    while (true) {
      const ancestorStat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (ancestorStat) {
        let realAncestor: string;
        try {
          realAncestor = fs.realpathSync(current);
        } catch {
          return {
            ok: false,
            reason: 'SYMLINK_ESCAPE_REJECTED',
            detail: 'git_diff pathspec ancestor symlink could not be resolved safely.',
          };
        }
        if (!isPathWithinBase(this.workspaceRealpath, realAncestor)) {
          return {
            ok: false,
            reason: 'SYMLINK_ESCAPE_REJECTED',
            detail: 'git_diff pathspec parent symlink escapes workspace root.',
          };
        }
        const relativeTail = path.relative(current, resolvedSpec);
        const canonicalProjected = path.resolve(realAncestor, relativeTail);
        if (!isPathWithinBase(this.workspaceRealpath, canonicalProjected)) {
          return {
            ok: false,
            reason: 'SYMLINK_ESCAPE_REJECTED',
            detail: 'git_diff pathspec resolves outside canonical workspace root.',
          };
        }
        return { ok: true };
      }

      const parent = path.dirname(current);
      if (parent === current || !isPathWithinBase(this.workspaceRealpath, parent)) {
        return {
          ok: false,
          reason: 'PATH_TRAVERSAL_REJECTED',
          detail: 'git_diff pathspec has no valid ancestor within workspace root.',
        };
      }
      current = parent;
    }
  }

  /**
   * Full fail-closed local authorization:
   * 1. Runs syntax/policy/path/symlink checks and snapshots request.
   * 2. Atomically reserves commandId and requestDigestSha256 to block replay & concurrent consumption.
   * 3. Independently consults LocalApprovalProvider (never trusts request claims).
   * 4. Enforces mandatory commandId + SHA-256 digest binding, single-use consumption,
   *    expiration revalidation after async prompt, and post-approval request immutability.
   */
  public async authorizeExecution(request: ExecCommandRequest): Promise<ValidationResult> {
    const syntax = this.validateSyntaxAndPolicy(request);
    if (!syntax.ok) {
      return syntax;
    }

    const requestSnapshot = captureRequestSnapshot(request);
    const nowMs = this.nowFn();

    if (!this.reserveCommandId(syntax.commandId, nowMs)) {
      return {
        ok: false,
        reason: 'DUPLICATE_COMMAND_ID',
        detail: 'Duplicate or replayed commandId rejected.',
      };
    }

    if (!this.reserveApprovalDigest(syntax.requestDigestSha256, nowMs)) {
      this.inFlightCommandIds.delete(syntax.commandId);
      return {
        ok: false,
        reason: 'APPROVAL_REPLAY_REJECTED',
        detail: 'Duplicate or replayed approval digest rejected.',
      };
    }

    try {
      const requiresExplicitApproval =
        syntax.riskTier !== 'read_only' || !this.allowReadOnlyWithoutPrompt;

      if (!requiresExplicitApproval) {
        const plan: ValidatedExecutionPlan = {
          commandId: syntax.commandId,
          commandKey: syntax.commandKey,
          executable: syntax.executable,
          resolvedArgs: [...syntax.resolvedArgs],
          workingDir: syntax.workingDir,
          riskTier: syntax.riskTier,
          requestDigestSha256: syntax.requestDigestSha256,
          approvedBy: 'local_read_only_policy',
        };
        return { ok: true, plan };
      }

      if (!this.approvalProvider) {
        return {
          ok: false,
          reason: 'LOCAL_APPROVAL_PROVIDER_REQUIRED',
          detail: 'Local approval provider is required; failing closed.',
        };
      }

      const approvalDeadlineMs =
        syntax.requestExpiresAtMs !== undefined
          ? Math.min(syntax.requestExpiresAtMs, nowMs + this.approvalTtlMs)
          : nowMs + this.approvalTtlMs;

      const context: LocalApprovalContext = Object.freeze({
        commandId: syntax.commandId,
        commandKey: syntax.commandKey,
        executable: syntax.executable,
        baseArgs: Object.freeze([...syntax.baseArgs]),
        resolvedArgs: Object.freeze([...syntax.resolvedArgs]),
        workspaceRoot: this.workspaceRealpath,
        workingDir: syntax.workingDir,
        riskTier: syntax.riskTier,
        requestDigestSha256: syntax.requestDigestSha256,
        requestedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(approvalDeadlineMs).toISOString(),
        reason: typeof request.reason === 'string' ? request.reason.slice(0, 240) : undefined,
      });

      let decision;
      try {
        decision = await this.approvalProvider.requestApproval(context);
      } catch {
        return {
          ok: false,
          reason: 'APPROVAL_DENIED',
          detail: 'Local approval provider threw an error; failing closed.',
        };
      }

      const postApprovalNowMs = this.nowFn();

      if (
        syntax.requestExpiresAtMs !== undefined &&
        postApprovalNowMs >= syntax.requestExpiresAtMs
      ) {
        return {
          ok: false,
          reason: 'REQUEST_EXPIRED',
          detail: 'Execution request expired while awaiting local approval.',
        };
      }

      if (postApprovalNowMs >= approvalDeadlineMs) {
        return {
          ok: false,
          reason: 'APPROVAL_EXPIRED',
          detail: 'Local approval window expired before execution authorization completed.',
        };
      }

      if (!decision || typeof decision !== 'object' || decision.approved !== true) {
        return {
          ok: false,
          reason: 'APPROVAL_DENIED',
          detail:
            decision && typeof decision === 'object' && typeof decision.reason === 'string'
              ? decision.reason
              : 'Execution denied by local approval policy.',
        };
      }

      if (decision.expiresAt !== undefined) {
        if (typeof decision.expiresAt !== 'string') {
          return {
            ok: false,
            reason: 'APPROVAL_EXPIRED',
            detail: 'Approval decision expiresAt must be an ISO string.',
          };
        }
        const decisionExpiresMs = Date.parse(decision.expiresAt);
        if (!Number.isFinite(decisionExpiresMs) || postApprovalNowMs >= decisionExpiresMs) {
          return {
            ok: false,
            reason: 'APPROVAL_EXPIRED',
            detail: 'Approval decision has expired.',
          };
        }
      }

      if (decision.decidedAt !== undefined) {
        if (
          typeof decision.decidedAt !== 'string' ||
          !Number.isFinite(Date.parse(decision.decidedAt))
        ) {
          return {
            ok: false,
            reason: 'APPROVAL_EXPIRED',
            detail: 'Approval decision decidedAt must be a valid ISO timestamp.',
          };
        }
      }

      if (typeof decision.commandId !== 'string' || decision.commandId !== syntax.commandId) {
        return {
          ok: false,
          reason: 'APPROVAL_BINDING_MISMATCH',
          detail: 'Approval decision must bind a matching commandId.',
        };
      }

      if (
        typeof decision.requestDigestSha256 !== 'string' ||
        !SHA256_HEX_REGEX.test(decision.requestDigestSha256)
      ) {
        return {
          ok: false,
          reason: 'APPROVAL_BINDING_MISMATCH',
          detail: 'Approval decision must bind a valid 64-character lowercase SHA-256 requestDigestSha256.',
        };
      }

      const expectedDigestBuf = Buffer.from(syntax.requestDigestSha256, 'hex');
      const providedDigestBuf = Buffer.from(decision.requestDigestSha256, 'hex');
      if (
        expectedDigestBuf.length !== providedDigestBuf.length ||
        !crypto.timingSafeEqual(expectedDigestBuf, providedDigestBuf)
      ) {
        return {
          ok: false,
          reason: 'APPROVAL_BINDING_MISMATCH',
          detail: 'Approval decision digest did not match canonical request digest.',
        };
      }

      // Reject if the request was mutated in memory or workspace symlink changed while awaiting approval
      if (didRequestMutate(requestSnapshot, request)) {
        return {
          ok: false,
          reason: 'REQUEST_MUTATED_AFTER_APPROVAL',
          detail: 'Execution request changed while or after local approval was issued.',
        };
      }

      const revalidated = this.validateSyntaxAndPolicy(request, { skipReplayCheck: true });
      if (!revalidated.ok) {
        return revalidated;
      }
      if (
        revalidated.commandId !== syntax.commandId ||
        revalidated.commandKey !== syntax.commandKey ||
        revalidated.executable !== syntax.executable ||
        revalidated.workingDir !== syntax.workingDir ||
        revalidated.requestDigestSha256 !== syntax.requestDigestSha256
      ) {
        return {
          ok: false,
          reason: 'REQUEST_MUTATED_AFTER_APPROVAL',
          detail: 'Canonical request binding changed after local approval.',
        };
      }

      const plan: ValidatedExecutionPlan = {
        commandId: syntax.commandId,
        commandKey: syntax.commandKey,
        executable: syntax.executable,
        resolvedArgs: [...syntax.resolvedArgs],
        workingDir: syntax.workingDir,
        riskTier: syntax.riskTier,
        requestDigestSha256: syntax.requestDigestSha256,
        approvedBy:
          typeof decision.approvedBy === 'string' && decision.approvedBy.trim()
            ? decision.approvedBy.trim().slice(0, 64)
            : 'local_user',
      };

      return { ok: true, plan };
    } finally {
      this.inFlightCommandIds.delete(syntax.commandId);
      this.inFlightApprovalDigests.delete(syntax.requestDigestSha256);
    }
  }
}
