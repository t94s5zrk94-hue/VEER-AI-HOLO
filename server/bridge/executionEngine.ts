/**
 * Secure Windows Local Execution Engine (EVO-GAI-LOCAL-001 — Phase 2 Remediated)
 *
 * Executes only commands validated & locally authorized by LocalPermissionValidator:
 * - Zero shell execution (`shell: false`, no raw string concatenation, no `node -e`)
 * - Strict sanitized child environment (strips cloud/relay secrets)
 * - Platform-aware process-tree termination (POSIX process group kill + Windows taskkill /T /F)
 * - Real process exit tracking for SIGKILL escalation (never relies on `!child.killed`)
 * - Byte-accurate UTF-8 output buffer truncation across stdout + stderr
 * - Execution timeout, AbortSignal cancellation, cancelCommand(id), concurrency cap, and bounded audit log
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import fs from 'fs';
import path from 'path';
import { LocalPermissionValidator, isPathWithinBase } from './permissionValidator.ts';
import type {
  ExecCommandRequest,
  ExecResultResponse,
  ExecutionAuditLogRecord,
  LocalApprovalProvider,
  ValidatedExecutionPlan,
} from './types.ts';

export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface SecureExecutionEngineOptions {
  workspaceRoot: string;
  validator?: LocalPermissionValidator;
  approvalProvider?: LocalApprovalProvider;
  allowReadOnlyWithoutPrompt?: boolean;
  maxOutputBytes?: number;
  maxConcurrentCommands?: number;
  killGraceMs?: number;
  maxAuditLogs?: number;
  spawnFn?: SpawnFunction;
  taskkillSpawnFn?: SpawnFunction;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nodeExecPath?: string;
  nowFn?: () => number;
}

export type ProcessLifecycleState =
  | 'CREATED'
  | 'SPAWNING'
  | 'RUNNING'
  | 'CANCELLING'
  | 'TERMINATING'
  | 'TERMINATED'
  | 'EXITED'
  | 'FAILED'
  | 'TIMED_OUT';

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'ComSpec',
  'COMSPEC',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'CI',
  'NODE_ENV',
  'FORCE_COLOR',
  'NO_COLOR',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'SystemDrive',
]);

export function buildSanitizedChildEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === 'string') {
      sanitized[key] = val;
    }
  }
  return sanitized;
}

interface ActiveExecutionHandle {
  child: ChildProcess;
  cancel: () => boolean;
}

interface WindowsTaskkillOutcome {
  status: 'ok' | 'not_found' | 'error';
  code: number | null;
  detail: string;
}

const MAX_TASKKILL_OUTPUT_BYTES = 4096;

const CONTROL_CHAR_REGEX = /[\x00-\x1F\x7F]/;
const PATH_TRAVERSAL_REGEX = /(^|[\\/])\.\.([\\/]|$)|\.\./;
const UNSAFE_HOST_PATH_CHAR_REGEX = /[;&|`$<>^"']/;
const WINDOWS_DRIVE_ABS_REGEX = /^[A-Za-z]:[\\/]/;
const WINDOWS_DRIVE_PREFIX_REGEX = /^[A-Za-z]:/;
const UNC_PATH_REGEX = /^(\\\\|\/\/)/;
const TRUSTED_NODE_BASENAME_REGEX = /^node(\.exe)?$/i;

type CliPackageLookupResult =
  | { status: 'found'; entryPath: string }
  | { status: 'missing' };

export class SecureExecutionEngine {
  public readonly validator: LocalPermissionValidator;
  private readonly workspaceRealpath: string;
  private readonly maxOutputBytes: number;
  private readonly maxConcurrentCommands: number;
  private readonly killGraceMs: number;
  private readonly maxAuditLogs: number;
  private readonly spawnFn: SpawnFunction;
  private readonly taskkillSpawnFn: SpawnFunction;
  private readonly platform: NodeJS.Platform;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly nodeExecPath: string;
  private readonly nowFn: () => number;

  private readonly auditLogs: ExecutionAuditLogRecord[] = [];
  private readonly activeExecutions = new Map<string, ActiveExecutionHandle>();

  constructor(options: SecureExecutionEngineOptions) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.validator =
      options.validator ??
      new LocalPermissionValidator({
        workspaceRoot: options.workspaceRoot,
        approvalProvider: options.approvalProvider,
        allowReadOnlyWithoutPrompt: options.allowReadOnlyWithoutPrompt,
        nowFn: this.nowFn,
      });
    this.workspaceRealpath = fs.realpathSync(this.validator.workspaceRoot);

    this.maxOutputBytes = Math.min(
      512 * 1024,
      Math.max(1024, Math.floor(options.maxOutputBytes ?? 64 * 1024)),
    );
    this.maxConcurrentCommands = Math.min(
      16,
      Math.max(1, Math.floor(options.maxConcurrentCommands ?? 4)),
    );
    this.killGraceMs = Math.min(
      10_000,
      Math.max(50, Math.floor(options.killGraceMs ?? 2_000)),
    );
    this.maxAuditLogs = Math.min(
      10_000,
      Math.max(50, Math.floor(options.maxAuditLogs ?? 1_000)),
    );
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
    this.taskkillSpawnFn =
      options.taskkillSpawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
    this.platform = options.platform ?? process.platform;
    this.hostEnv = options.env ?? process.env;
    this.nodeExecPath = options.nodeExecPath ?? process.execPath;
  }

  public getAuditLogs(): ExecutionAuditLogRecord[] {
    return this.auditLogs.map((entry) => ({
      ...entry,
      args: [...entry.args],
    }));
  }

  public getActiveCommandCount(): number {
    return this.activeExecutions.size;
  }

  private appendAuditLog(record: ExecutionAuditLogRecord): void {
    this.auditLogs.push({
      ...record,
      args: [...record.args],
    });
    while (this.auditLogs.length > this.maxAuditLogs) {
      this.auditLogs.shift();
    }
  }

  private sendPosixProcessTreeSignal(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
    const pid = child.pid;
    if (typeof pid === 'number' && pid > 0) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fallback to direct child signal (e.g. if not process-group leader or already exited)
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Process may already have exited
    }
  }

  private validateAbsoluteHostPath(rawPath: string, label: string, requireWinDriveOnWin32: boolean): void {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new Error(`${label}: Path is missing or empty.`);
    }
    if (
      CONTROL_CHAR_REGEX.test(rawPath) ||
      PATH_TRAVERSAL_REGEX.test(rawPath) ||
      UNSAFE_HOST_PATH_CHAR_REGEX.test(rawPath)
    ) {
      throw new Error(`${label}: Unsafe characters or path traversal rejected.`);
    }
    if (UNC_PATH_REGEX.test(rawPath)) {
      throw new Error(`${label}: UNC paths are rejected.`);
    }
    if (!path.isAbsolute(rawPath)) {
      throw new Error(`${label}: Relative path rejected; absolute path is required.`);
    }
    if (process.platform === 'win32') {
      if (requireWinDriveOnWin32 && !WINDOWS_DRIVE_ABS_REGEX.test(rawPath)) {
        throw new Error(`${label}: Windows drive-qualified absolute path is required.`);
      }
    } else if (WINDOWS_DRIVE_PREFIX_REGEX.test(rawPath)) {
      throw new Error(`${label}: Windows drive-prefixed path is invalid on this host.`);
    }
  }

  private resolveTrustedNodeExecutable(): string {
    this.validateAbsoluteHostPath(this.nodeExecPath, 'TRUSTED_NODE_RESOLUTION_FAILED', true);

    const nodeLstat = fs.lstatSync(this.nodeExecPath, { throwIfNoEntry: false });
    if (!nodeLstat) {
      throw new Error('TRUSTED_NODE_RESOLUTION_FAILED: Node executable does not exist.');
    }

    let realNodePath: string;
    try {
      realNodePath = fs.realpathSync(this.nodeExecPath);
    } catch {
      throw new Error('TRUSTED_NODE_RESOLUTION_FAILED: Unable to canonicalize Node executable.');
    }

    let nodeStat: fs.Stats;
    try {
      nodeStat = fs.statSync(realNodePath);
    } catch {
      throw new Error('TRUSTED_NODE_RESOLUTION_FAILED: Node executable stat failed.');
    }
    if (!nodeStat.isFile()) {
      throw new Error('TRUSTED_NODE_RESOLUTION_FAILED: Node executable is not a regular file.');
    }

    const baseName = path.basename(realNodePath);
    if (!TRUSTED_NODE_BASENAME_REGEX.test(baseName)) {
      throw new Error(
        `TRUSTED_NODE_RESOLUTION_FAILED: Untrusted Node executable basename "${baseName}".`,
      );
    }

    return realNodePath;
  }

  private resolveTrustedCliPackageEntrypoint(options: {
    parentRoot: string;
    packageSubpath: readonly string[];
    entryRelativeParts: readonly string[];
    expectedFileName: string;
    label: string;
  }): CliPackageLookupResult {
    const parentLstat = fs.lstatSync(options.parentRoot, { throwIfNoEntry: false });
    if (!parentLstat) {
      return { status: 'missing' };
    }

    let realParentRoot: string;
    try {
      realParentRoot = fs.realpathSync(options.parentRoot);
      if (!fs.statSync(realParentRoot).isDirectory()) {
        return { status: 'missing' };
      }
    } catch {
      return { status: 'missing' };
    }

    const pkgCandidate = path.join(realParentRoot, ...options.packageSubpath);
    const pkgLstat = fs.lstatSync(pkgCandidate, { throwIfNoEntry: false });
    if (!pkgLstat) {
      return { status: 'missing' };
    }

    let realPkgDir: string;
    try {
      realPkgDir = fs.realpathSync(pkgCandidate);
    } catch {
      throw new Error(`${options.label}: Symlink target for CLI package could not be resolved.`);
    }
    if (!isPathWithinBase(realParentRoot, realPkgDir)) {
      throw new Error(`${options.label}: SYMLINK_ESCAPE_REJECTED for CLI package directory.`);
    }
    if (!fs.statSync(realPkgDir).isDirectory()) {
      throw new Error(`${options.label}: INVALID_CLI_PATH package path is not a directory.`);
    }

    const entryCandidate = path.join(realPkgDir, ...options.entryRelativeParts);
    const entryLstat = fs.lstatSync(entryCandidate, { throwIfNoEntry: false });
    if (!entryLstat) {
      return { status: 'missing' };
    }

    let realEntryPath: string;
    try {
      realEntryPath = fs.realpathSync(entryCandidate);
    } catch {
      throw new Error(`${options.label}: SYMLINK_ESCAPE_REJECTED broken CLI entry symlink.`);
    }
    if (!isPathWithinBase(realPkgDir, realEntryPath)) {
      throw new Error(`${options.label}: SYMLINK_ESCAPE_REJECTED for CLI entrypoint.`);
    }

    let entryStat: fs.Stats;
    try {
      entryStat = fs.statSync(realEntryPath);
    } catch {
      throw new Error(`${options.label}: INVALID_CLI_PATH unable to stat CLI entrypoint.`);
    }
    if (!entryStat.isFile()) {
      throw new Error(`${options.label}: INVALID_CLI_PATH CLI entrypoint is not a regular file.`);
    }
    if (path.basename(realEntryPath) !== options.expectedFileName) {
      throw new Error(`${options.label}: INVALID_CLI_PATH unexpected CLI filename.`);
    }

    return { status: 'found', entryPath: realEntryPath };
  }

  private getTrustedWin32AppDataNpmRoot(): string | null {
    if (this.platform !== 'win32') {
      return null;
    }
    const appData = this.hostEnv.APPDATA;
    if (typeof appData !== 'string' || !appData.trim()) {
      return null;
    }
    try {
      this.validateAbsoluteHostPath(appData, 'TRUSTED_APPDATA', true);
    } catch {
      return null;
    }
    return path.join(appData, 'npm');
  }

  private resolveNpmCliEntrypoint(realNodePath: string): string {
    const nodeDir = path.dirname(realNodePath);
    const nodePrefix = path.dirname(nodeDir);

    const candidates: Array<{ parentRoot: string; packageSubpath: readonly string[] }> = [
      { parentRoot: nodeDir, packageSubpath: ['node_modules', 'npm'] },
      { parentRoot: nodePrefix, packageSubpath: ['lib', 'node_modules', 'npm'] },
      { parentRoot: nodePrefix, packageSubpath: ['node_modules', 'npm'] },
      { parentRoot: this.workspaceRealpath, packageSubpath: ['node_modules', 'npm'] },
    ];

    const appDataNpmRoot = this.getTrustedWin32AppDataNpmRoot();
    if (appDataNpmRoot) {
      candidates.push({ parentRoot: appDataNpmRoot, packageSubpath: ['node_modules', 'npm'] });
    }

    for (const candidate of candidates) {
      const lookup = this.resolveTrustedCliPackageEntrypoint({
        parentRoot: candidate.parentRoot,
        packageSubpath: candidate.packageSubpath,
        entryRelativeParts: ['bin', 'npm-cli.js'],
        expectedFileName: 'npm-cli.js',
        label: 'NPM_CLI_RESOLUTION_FAILED',
      });
      if (lookup.status === 'found') {
        return lookup.entryPath;
      }
    }

    throw new Error('NPM_CLI_RESOLUTION_FAILED: Trusted npm-cli.js entry point not found.');
  }

  private resolveTscCliEntrypoint(workingDir: string, realNodePath: string): string {
    // 1. Search workspace from validated canonical workingDir up to workspaceRealpath
    let current = workingDir;
    while (isPathWithinBase(this.workspaceRealpath, current)) {
      const lookup = this.resolveTrustedCliPackageEntrypoint({
        parentRoot: current,
        packageSubpath: ['node_modules', 'typescript'],
        entryRelativeParts: ['lib', 'tsc.js'],
        expectedFileName: 'tsc.js',
        label: 'TSC_CLI_RESOLUTION_FAILED',
      });
      if (lookup.status === 'found') {
        return lookup.entryPath;
      }

      const normCurrent =
        process.platform === 'win32' ? path.resolve(current).toLowerCase() : path.resolve(current);
      const normRoot =
        process.platform === 'win32'
          ? path.resolve(this.workspaceRealpath).toLowerCase()
          : path.resolve(this.workspaceRealpath);
      if (normCurrent === normRoot) {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current || !isPathWithinBase(this.workspaceRealpath, parent)) {
        break;
      }
      current = parent;
    }

    // 2. Fallback to trusted Node runtime prefix / global npm location
    const nodeDir = path.dirname(realNodePath);
    const nodePrefix = path.dirname(nodeDir);
    const globalCandidates: Array<{ parentRoot: string; packageSubpath: readonly string[] }> = [
      { parentRoot: nodeDir, packageSubpath: ['node_modules', 'typescript'] },
      { parentRoot: nodePrefix, packageSubpath: ['lib', 'node_modules', 'typescript'] },
      { parentRoot: nodePrefix, packageSubpath: ['node_modules', 'typescript'] },
    ];

    const appDataNpmRoot = this.getTrustedWin32AppDataNpmRoot();
    if (appDataNpmRoot) {
      globalCandidates.push({
        parentRoot: appDataNpmRoot,
        packageSubpath: ['node_modules', 'typescript'],
      });
    }

    for (const candidate of globalCandidates) {
      const lookup = this.resolveTrustedCliPackageEntrypoint({
        parentRoot: candidate.parentRoot,
        packageSubpath: candidate.packageSubpath,
        entryRelativeParts: ['lib', 'tsc.js'],
        expectedFileName: 'tsc.js',
        label: 'TSC_CLI_RESOLUTION_FAILED',
      });
      if (lookup.status === 'found') {
        return lookup.entryPath;
      }
    }

    throw new Error('TSC_CLI_RESOLUTION_FAILED: Trusted TypeScript tsc.js entry point not found.');
  }

  private resolveExecutionTarget(plan: ValidatedExecutionPlan): {
    command: string;
    args: string[];
  } {
    switch (plan.executable) {
      case 'node': {
        const realNodePath = this.resolveTrustedNodeExecutable();
        return {
          command: realNodePath,
          args: [...plan.resolvedArgs],
        };
      }
      case 'npm': {
        const realNodePath = this.resolveTrustedNodeExecutable();
        const npmCliPath = this.resolveNpmCliEntrypoint(realNodePath);
        return {
          command: realNodePath,
          args: [npmCliPath, ...plan.resolvedArgs],
        };
      }
      case 'tsc': {
        const realNodePath = this.resolveTrustedNodeExecutable();
        const tscCliPath = this.resolveTscCliEntrypoint(plan.workingDir, realNodePath);
        return {
          command: realNodePath,
          args: [tscCliPath, ...plan.resolvedArgs],
        };
      }
      case 'git': {
        return {
          command: 'git',
          args: [...plan.resolvedArgs],
        };
      }
    }
  }

  private resolveWindowsTaskkillExecutable(): string {
    const sysRootMixed = this.hostEnv.SystemRoot;
    const sysRootUpper = this.hostEnv.SYSTEMROOT;
    if (
      typeof sysRootMixed === 'string' &&
      typeof sysRootUpper === 'string' &&
      sysRootMixed !== sysRootUpper
    ) {
      throw new Error(
        'WINDOWS_TASKKILL_INVALID_SYSTEMROOT: Conflicting SystemRoot environment variables.',
      );
    }

    const rawSystemRoot =
      typeof sysRootMixed === 'string'
        ? sysRootMixed
        : typeof sysRootUpper === 'string'
          ? sysRootUpper
          : '';

    this.validateAbsoluteHostPath(rawSystemRoot, 'WINDOWS_TASKKILL_INVALID_SYSTEMROOT', true);

    const sysRootLstat = fs.lstatSync(rawSystemRoot, { throwIfNoEntry: false });
    if (!sysRootLstat) {
      throw new Error('WINDOWS_TASKKILL_NOT_FOUND: SystemRoot directory does not exist.');
    }

    let realSysRoot: string;
    try {
      realSysRoot = fs.realpathSync(rawSystemRoot);
    } catch {
      throw new Error('WINDOWS_TASKKILL_INVALID_SYSTEMROOT: Unable to canonicalize SystemRoot.');
    }
    if (!fs.statSync(realSysRoot).isDirectory()) {
      throw new Error('WINDOWS_TASKKILL_INVALID_SYSTEMROOT: SystemRoot is not a directory.');
    }

    const system32Path = path.join(realSysRoot, 'System32');
    const sys32Lstat = fs.lstatSync(system32Path, { throwIfNoEntry: false });
    if (!sys32Lstat) {
      throw new Error('WINDOWS_TASKKILL_NOT_FOUND: System32 directory does not exist.');
    }

    let realSystem32: string;
    try {
      realSystem32 = fs.realpathSync(system32Path);
    } catch {
      throw new Error('WINDOWS_TASKKILL_SYMLINK_ESCAPE: Unable to canonicalize System32.');
    }
    if (!isPathWithinBase(realSysRoot, realSystem32)) {
      throw new Error('WINDOWS_TASKKILL_SYMLINK_ESCAPE: System32 escapes SystemRoot.');
    }
    if (!fs.statSync(realSystem32).isDirectory()) {
      throw new Error('WINDOWS_TASKKILL_INVALID_PATH: System32 is not a directory.');
    }

    const taskkillCandidate = path.join(realSystem32, 'taskkill.exe');
    const tkLstat = fs.lstatSync(taskkillCandidate, { throwIfNoEntry: false });
    if (!tkLstat) {
      throw new Error('WINDOWS_TASKKILL_NOT_FOUND: taskkill.exe does not exist in System32.');
    }

    let realTaskkill: string;
    try {
      realTaskkill = fs.realpathSync(taskkillCandidate);
    } catch {
      throw new Error('WINDOWS_TASKKILL_SYMLINK_ESCAPE: Broken taskkill.exe symlink.');
    }
    if (!isPathWithinBase(realSystem32, realTaskkill)) {
      throw new Error('WINDOWS_TASKKILL_SYMLINK_ESCAPE: taskkill.exe escapes System32.');
    }

    let tkStat: fs.Stats;
    try {
      tkStat = fs.statSync(realTaskkill);
    } catch {
      throw new Error('WINDOWS_TASKKILL_INVALID_PATH: Unable to stat taskkill.exe.');
    }
    if (!tkStat.isFile()) {
      throw new Error('WINDOWS_TASKKILL_INVALID_PATH: taskkill.exe is not a regular file.');
    }
    if (path.basename(realTaskkill).toLowerCase() !== 'taskkill.exe') {
      throw new Error('WINDOWS_TASKKILL_INVALID_PATH: Resolved target is not taskkill.exe.');
    }

    return realTaskkill;
  }

  private runWindowsTaskkill(pid: number): Promise<WindowsTaskkillOutcome> {
    return new Promise((resolve) => {
      let settled = false;
      let killer: ChildProcess;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let exitFallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const finish = (outcome: WindowsTaskkillOutcome) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (exitFallbackTimer) {
          clearTimeout(exitFallbackTimer);
          exitFallbackTimer = null;
        }
        resolve(outcome);
      };

      const appendDetailChunk = (raw: Buffer | string) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf-8');
        const remaining = MAX_TASKKILL_OUTPUT_BYTES - totalBytes;
        if (remaining <= 0 || buf.length === 0) return;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        totalBytes += slice.length;
      };

      try {
        if (!Number.isInteger(pid) || pid <= 0) {
          throw new Error(`WINDOWS_TASKKILL_INVALID_PID: Invalid target PID ${String(pid)}.`);
        }
        const taskkillExe = this.resolveWindowsTaskkillExecutable();
        killer = this.taskkillSpawnFn(taskkillExe, ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          env: buildSanitizedChildEnv(this.hostEnv),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'taskkill spawn failed';
        finish({ status: 'error', code: null, detail: msg });
        return;
      }

      killer.stdout?.on('data', appendDetailChunk);
      killer.stderr?.on('data', appendDetailChunk);

      const handleExitCode = (code: number | null) => {
        const detail =
          chunks.length > 0 ? Buffer.concat(chunks).toString('utf-8').trim() : '';
        if (code === 0) {
          finish({ status: 'ok', code: 0, detail });
          return;
        }
        const lowered = detail.toLowerCase();
        if (
          code === 128 ||
          lowered.includes('not found') ||
          lowered.includes('no running instance')
        ) {
          finish({
            status: 'not_found',
            code,
            detail: detail || `taskkill exited with code ${String(code)}`,
          });
          return;
        }
        finish({
          status: 'error',
          code,
          detail: detail || `taskkill exited with code ${String(code)}`,
        });
      };

      killer.once('error', (err) => {
        finish({
          status: 'error',
          code: null,
          detail: err instanceof Error ? err.message : 'taskkill execution error',
        });
      });

      killer.once('exit', (code) => {
        if (!settled && !exitFallbackTimer) {
          exitFallbackTimer = setTimeout(() => {
            exitFallbackTimer = null;
            handleExitCode(code);
          }, 50);
          exitFallbackTimer.unref?.();
        }
      });

      killer.once('close', (code) => {
        handleExitCode(code);
      });

      timer = setTimeout(() => {
        timer = null;
        try {
          killer.kill('SIGKILL');
        } catch {
          // Ignore if taskkill already exited
        }
        finish({
          status: 'error',
          code: null,
          detail: `taskkill timed out after ${this.killGraceMs}ms`,
        });
      }, this.killGraceMs);
      timer.unref?.();
    });
  }

  public async executeCommand(
    request: ExecCommandRequest,
    signal?: AbortSignal,
  ): Promise<ExecResultResponse> {
    const startMs = this.nowFn();
    let lifecycleState: ProcessLifecycleState = 'CREATED';

    const safeCommandId =
      request && typeof request.commandId === 'string' && request.commandId.trim()
        ? request.commandId
        : 'unknown';
    const safeCommandKey =
      request && typeof request.commandKey === 'string' && request.commandKey.trim()
        ? request.commandKey
        : 'unknown';

    let cancelRequested = Boolean(signal?.aborted);
    let activeAbortCallback: (() => void) | null = null;
    const onAbortSignal = () => {
      cancelRequested = true;
      activeAbortCallback?.();
    };
    let abortListenerAttached = false;

    const detachAbortListener = () => {
      if (signal && abortListenerAttached) {
        signal.removeEventListener('abort', onAbortSignal);
        abortListenerAttached = false;
      }
    };

    const buildPreSpawnCancellation = (
      plan?: ValidatedExecutionPlan,
    ): ExecResultResponse => {
      lifecycleState = 'CANCELLING';
      lifecycleState = 'TERMINATED';
      detachAbortListener();
      const durationMs = Math.max(0, this.nowFn() - startMs);
      const commandId = plan ? plan.commandId : safeCommandId;
      const commandKey = plan ? plan.commandKey : safeCommandKey;
      this.appendAuditLog({
        timestamp: new Date(this.nowFn()).toISOString(),
        commandId,
        commandKey,
        executable: plan ? plan.executable : 'unknown',
        args: plan
          ? plan.resolvedArgs
          : Array.isArray(request?.args)
            ? request.args.map(String)
            : [],
        workingDir: plan ? plan.workingDir : this.validator.workspaceRoot,
        riskTier: plan?.riskTier,
        approvalStatus: plan ? 'approved' : 'not_reached',
        approvedBy: plan?.approvedBy,
        success: false,
        exitCode: null,
        signal: 'SIGINT',
        truncated: false,
        durationMs,
        reason: 'USER_CANCELLATION',
      });
      return {
        commandId,
        commandKey,
        success: false,
        exitCode: null,
        signal: 'SIGINT',
        stdout: '',
        stderr: 'Command cancelled by user before start.',
        truncated: false,
        durationMs,
        error: 'USER_CANCELLATION',
      };
    };

    if (cancelRequested) {
      return buildPreSpawnCancellation();
    }

    if (signal) {
      signal.addEventListener('abort', onAbortSignal, { once: true });
      abortListenerAttached = true;
      if (signal.aborted) {
        cancelRequested = true;
        return buildPreSpawnCancellation();
      }
    }

    const authResult = await this.validator.authorizeExecution(request);
    if (!authResult.ok) {
      lifecycleState = 'FAILED';
      detachAbortListener();
      const durationMs = Math.max(0, this.nowFn() - startMs);
      const approvalDenied =
        authResult.reason === 'APPROVAL_DENIED' ||
        authResult.reason === 'LOCAL_APPROVAL_PROVIDER_REQUIRED' ||
        authResult.reason === 'APPROVAL_BINDING_MISMATCH' ||
        authResult.reason === 'APPROVAL_EXPIRED' ||
        authResult.reason === 'REQUEST_MUTATED_AFTER_APPROVAL' ||
        authResult.reason === 'APPROVAL_REPLAY_REJECTED';
      this.appendAuditLog({
        timestamp: new Date(this.nowFn()).toISOString(),
        commandId: safeCommandId,
        commandKey: safeCommandKey,
        executable: 'unknown',
        args: Array.isArray(request?.args) ? request.args.map(String) : [],
        workingDir: this.validator.workspaceRoot,
        approvalStatus: approvalDenied ? 'denied' : 'not_reached',
        success: false,
        exitCode: null,
        signal: null,
        truncated: false,
        durationMs,
        reason: authResult.reason,
      });
      return {
        commandId: safeCommandId,
        commandKey: safeCommandKey,
        success: false,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
        durationMs,
        error: authResult.reason,
      };
    }

    const plan: ValidatedExecutionPlan = authResult.plan;

    if (cancelRequested || signal?.aborted) {
      return buildPreSpawnCancellation(plan);
    }

    if (this.activeExecutions.size >= this.maxConcurrentCommands) {
      lifecycleState = 'FAILED';
      detachAbortListener();
      const durationMs = Math.max(0, this.nowFn() - startMs);
      this.appendAuditLog({
        timestamp: new Date(this.nowFn()).toISOString(),
        commandId: plan.commandId,
        commandKey: plan.commandKey,
        executable: plan.executable,
        args: plan.resolvedArgs,
        workingDir: plan.workingDir,
        riskTier: plan.riskTier,
        approvalStatus: 'approved',
        approvedBy: plan.approvedBy,
        success: false,
        exitCode: null,
        signal: null,
        truncated: false,
        durationMs,
        reason: 'CONCURRENCY_LIMIT_EXCEEDED',
      });
      return {
        commandId: plan.commandId,
        commandKey: plan.commandKey,
        success: false,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
        durationMs,
        error: 'CONCURRENCY_LIMIT_EXCEEDED',
      };
    }

    const timeoutMs = Math.min(120_000, Math.max(50, request.timeoutMs ?? 30_000));

    return new Promise((resolve) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let settled = false;
      let exited = false;
      let closed = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
      let hardDeadlineTimer: ReturnType<typeof setTimeout> | null = null;

      let terminationContext: {
        reason: 'EXECUTION_TIMEOUT' | 'USER_CANCELLATION';
        signal: 'SIGTERM' | 'SIGINT';
        suffixNote: string;
      } | null = null;
      let terminationFailureDetail: string | null = null;
      let winTaskkillPending = false;
      let pendingTreeKillOnSpawn = false;
      let processTreeSignalStarted = false;

      if (cancelRequested || signal?.aborted) {
        resolve(buildPreSpawnCancellation(plan));
        return;
      }

      lifecycleState = 'SPAWNING';

      let child: ChildProcess;
      try {
        const spawnTarget = this.resolveExecutionTarget(plan);
        child = this.spawnFn(spawnTarget.command, spawnTarget.args, {
          cwd: plan.workingDir,
          shell: false,
          windowsHide: true,
          detached: this.platform !== 'win32',
          env: buildSanitizedChildEnv(this.hostEnv),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        lifecycleState = 'FAILED';
        detachAbortListener();
        const durationMs = Math.max(0, this.nowFn() - startMs);
        const msg = err instanceof Error ? err.message : 'SPAWN_FAILED';
        this.appendAuditLog({
          timestamp: new Date(this.nowFn()).toISOString(),
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          executable: plan.executable,
          args: plan.resolvedArgs,
          workingDir: plan.workingDir,
          riskTier: plan.riskTier,
          approvalStatus: 'approved',
          approvedBy: plan.approvedBy,
          success: false,
          exitCode: null,
          signal: null,
          truncated: false,
          durationMs,
          reason: msg,
        });
        resolve({
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          success: false,
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs,
          error: msg,
        });
        return;
      }

      const clearAllTimers = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
        if (hardDeadlineTimer) {
          clearTimeout(hardDeadlineTimer);
          hardDeadlineTimer = null;
        }
      };

      const cleanupExecution = () => {
        this.activeExecutions.delete(plan.commandId);
        activeAbortCallback = null;
        clearAllTimers();
        detachAbortListener();
      };

      const decodeOutput = () => ({
        stdout: stdoutChunks.length > 0 ? Buffer.concat(stdoutChunks).toString('utf-8') : '',
        stderr: stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString('utf-8') : '',
      });

      const hasExited = () =>
        exited || child.exitCode !== null || child.signalCode !== null;

      const isTerminatingOrTerminal = () =>
        lifecycleState === 'CANCELLING' ||
        lifecycleState === 'TERMINATING' ||
        lifecycleState === 'TERMINATED' ||
        lifecycleState === 'EXITED' ||
        lifecycleState === 'FAILED' ||
        lifecycleState === 'TIMED_OUT';

      const settleTerminated = () => {
        if (settled || !terminationContext) return;
        settled = true;

        const term = terminationContext;
        const failed = terminationFailureDetail !== null;
        lifecycleState = failed
          ? 'FAILED'
          : term.reason === 'EXECUTION_TIMEOUT'
            ? 'TIMED_OUT'
            : 'TERMINATED';

        const durationMs = Math.max(0, this.nowFn() - startMs);
        const { stdout, stderr } = decodeOutput();
        const failureNote = failed
          ? `${term.suffixNote} [TERMINATION_FAILED] ${terminationFailureDetail}`
          : term.suffixNote;
        const finalStderr = stderr ? `${stderr}\n${failureNote}` : failureNote;
        const finalReason = failed ? 'TERMINATION_FAILED' : term.reason;

        this.appendAuditLog({
          timestamp: new Date(this.nowFn()).toISOString(),
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          executable: plan.executable,
          args: plan.resolvedArgs,
          workingDir: plan.workingDir,
          riskTier: plan.riskTier,
          approvalStatus: 'approved',
          approvedBy: plan.approvedBy,
          success: false,
          exitCode: null,
          signal: term.signal,
          truncated,
          durationMs,
          reason: finalReason,
        });
        cleanupExecution();
        resolve({
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          success: false,
          exitCode: null,
          signal: term.signal,
          stdout,
          stderr: finalStderr,
          truncated,
          durationMs,
          error: finalReason,
        });
      };

      const maybeSettleAfterTermination = () => {
        if (settled || !terminationContext) return;
        if (winTaskkillPending) return;
        if (closed || hasExited()) {
          // Wait for 'close' when child has not yet closed, unless taskkill failed or hard deadline handles it
          if (closed) {
            settleTerminated();
          }
        }
      };

      const executeTreeTermination = () => {
        if (processTreeSignalStarted || hasExited()) return;
        const pid = child.pid;

        if (this.platform === 'win32') {
          if (typeof pid !== 'number' || pid <= 0) {
            pendingTreeKillOnSpawn = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // Child may not be spawned yet or already exited
            }
            return;
          }

          processTreeSignalStarted = true;
          winTaskkillPending = true;
          void this.runWindowsTaskkill(pid).then((outcome) => {
            winTaskkillPending = false;
            if (settled) return;

            if (outcome.status === 'ok') {
              if (!hasExited() && !forceKillTimer) {
                forceKillTimer = setTimeout(() => {
                  forceKillTimer = null;
                  if (!hasExited()) {
                    try {
                      child.kill('SIGKILL');
                    } catch {
                      // Ignore if already exited
                    }
                  }
                }, Math.min(200, this.killGraceMs));
                forceKillTimer.unref?.();
              }
            } else if (outcome.status === 'not_found') {
              // Likely already-exited race; verify child exit via fallback if not yet observed
              if (!hasExited() && !forceKillTimer) {
                forceKillTimer = setTimeout(() => {
                  forceKillTimer = null;
                  if (!hasExited()) {
                    try {
                      child.kill('SIGKILL');
                    } catch {
                      // Ignore if already exited
                    }
                  }
                }, 25);
                forceKillTimer.unref?.();
              }
            } else {
              terminationFailureDetail = outcome.detail;
              if (!hasExited()) {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // Ignore if already exited
                }
              }
            }

            maybeSettleAfterTermination();
          });
          return;
        }

        if (typeof pid !== 'number' || pid <= 0) {
          pendingTreeKillOnSpawn = true;
          try {
            child.kill('SIGTERM');
          } catch {
            // Child may not be spawned yet or already exited
          }
          return;
        }

        processTreeSignalStarted = true;
        this.sendPosixProcessTreeSignal(child, 'SIGTERM');
        if (!hasExited() && !forceKillTimer) {
          forceKillTimer = setTimeout(() => {
            forceKillTimer = null;
            if (!hasExited()) {
              this.sendPosixProcessTreeSignal(child, 'SIGKILL');
            }
          }, this.killGraceMs);
          forceKillTimer.unref?.();
        }
      };

      const requestTermination = (
        reason: 'EXECUTION_TIMEOUT' | 'USER_CANCELLATION',
        sig: 'SIGTERM' | 'SIGINT',
        suffixNote: string,
      ): boolean => {
        if (settled || isTerminatingOrTerminal() || hasExited()) {
          return false;
        }
        lifecycleState = 'CANCELLING';
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        terminationContext = { reason, signal: sig, suffixNote };
        lifecycleState = 'TERMINATING';

        const deadlineMs = this.killGraceMs + 1_000;
        if (!hardDeadlineTimer) {
          hardDeadlineTimer = setTimeout(() => {
            hardDeadlineTimer = null;
            winTaskkillPending = false;
            if (!hasExited() && terminationFailureDetail === null) {
              terminationFailureDetail =
                'Process exit was not confirmed before termination deadline.';
            }
            settleTerminated();
          }, deadlineMs);
          hardDeadlineTimer.unref?.();
        }

        executeTreeTermination();
        return true;
      };

      activeAbortCallback = () => {
        requestTermination('USER_CANCELLATION', 'SIGINT', 'Command cancelled by user.');
      };

      this.activeExecutions.set(plan.commandId, {
        child,
        cancel: () =>
          requestTermination('USER_CANCELLATION', 'SIGINT', 'Command cancelled by user.'),
      });

      const appendChunk = (target: Buffer[], raw: Buffer | string) => {
        if (settled || terminationContext) return;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf-8');
        if (buf.length === 0) return;

        const remaining = this.maxOutputBytes - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (buf.length > remaining) {
          target.push(buf.subarray(0, remaining));
          totalBytes = this.maxOutputBytes;
          truncated = true;
        } else {
          target.push(buf);
          totalBytes += buf.length;
        }
      };

      child.stdout?.on('data', (data: Buffer | string) => appendChunk(stdoutChunks, data));
      child.stderr?.on('data', (data: Buffer | string) => appendChunk(stderrChunks, data));

      child.once('spawn', () => {
        if (lifecycleState === 'SPAWNING') {
          lifecycleState = 'RUNNING';
        } else if (
          pendingTreeKillOnSpawn &&
          (lifecycleState === 'CANCELLING' || lifecycleState === 'TERMINATING')
        ) {
          pendingTreeKillOnSpawn = false;
          executeTreeTermination();
        }
      });

      child.once('exit', () => {
        exited = true;
        pendingTreeKillOnSpawn = false;
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
      });

      child.once('error', (err) => {
        exited = true;
        closed = true;
        pendingTreeKillOnSpawn = false;
        if (terminationContext) {
          maybeSettleAfterTermination();
          return;
        }
        if (settled) return;
        settled = true;
        lifecycleState = 'FAILED';
        const durationMs = Math.max(0, this.nowFn() - startMs);
        const { stdout, stderr } = decodeOutput();
        this.appendAuditLog({
          timestamp: new Date(this.nowFn()).toISOString(),
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          executable: plan.executable,
          args: plan.resolvedArgs,
          workingDir: plan.workingDir,
          riskTier: plan.riskTier,
          approvalStatus: 'approved',
          approvedBy: plan.approvedBy,
          success: false,
          exitCode: null,
          signal: null,
          truncated,
          durationMs,
          reason: err.message,
        });
        cleanupExecution();
        resolve({
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          success: false,
          exitCode: null,
          signal: null,
          stdout,
          stderr,
          truncated,
          durationMs,
          error: err.message,
        });
      });

      child.once('close', (code, signalName) => {
        exited = true;
        closed = true;
        pendingTreeKillOnSpawn = false;
        if (terminationContext) {
          maybeSettleAfterTermination();
          return;
        }
        if (settled) return;
        settled = true;
        lifecycleState = 'EXITED';
        const durationMs = Math.max(0, this.nowFn() - startMs);
        const success = code === 0;
        const { stdout, stderr } = decodeOutput();
        this.appendAuditLog({
          timestamp: new Date(this.nowFn()).toISOString(),
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          executable: plan.executable,
          args: plan.resolvedArgs,
          workingDir: plan.workingDir,
          riskTier: plan.riskTier,
          approvalStatus: 'approved',
          approvedBy: plan.approvedBy,
          success,
          exitCode: code,
          signal: signalName,
          truncated,
          durationMs,
        });
        cleanupExecution();
        resolve({
          commandId: plan.commandId,
          commandKey: plan.commandKey,
          success,
          exitCode: code,
          signal: signalName,
          stdout,
          stderr,
          truncated,
          durationMs,
        });
      });

      if (cancelRequested || signal?.aborted) {
        requestTermination('USER_CANCELLATION', 'SIGINT', 'Command cancelled by user.');
        return;
      }

      if (typeof child.pid === 'number' && child.pid > 0 && lifecycleState === 'SPAWNING') {
        lifecycleState = 'RUNNING';
      }

      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        requestTermination('EXECUTION_TIMEOUT', 'SIGTERM', 'Command timed out.');
      }, timeoutMs);
    });
  }

  public cancelCommand(commandId: string): boolean {
    const active = this.activeExecutions.get(commandId);
    if (!active) return false;
    return active.cancel();
  }
}
