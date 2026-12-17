/**
 * Structured Execution & Local Permission Contracts (EVO-GAI-LOCAL-001 — Phase 2)
 *
 * Defines strict allowlisted command identifiers, risk tiers, explicit local
 * user-approval contracts, execution result envelopes, and audit event schemas.
 * Cloud/AI payloads are strictly non-authoritative; the local bridge enforces
 * all permissions independently.
 */

export type AllowedExecutable = 'npm' | 'git' | 'tsc' | 'node';

export type AllowedCommandKey =
  | 'npm_version'
  | 'npm_test'
  | 'npm_lint'
  | 'npm_build'
  | 'git_status'
  | 'git_diff'
  | 'git_log'
  | 'git_rev_parse'
  | 'tsc_check'
  | 'tsc_version'
  | 'node_version';

export type CommandRiskTier = 'read_only' | 'executable_script' | 'workspace_modification';

export interface CommandCatalogEntry {
  commandKey: AllowedCommandKey;
  executable: AllowedExecutable;
  baseArgs: readonly string[];
  riskTier: CommandRiskTier;
  description: string;
}

export const COMMAND_CATALOG: Readonly<Record<AllowedCommandKey, CommandCatalogEntry>> = {
  npm_version: {
    commandKey: 'npm_version',
    executable: 'npm',
    baseArgs: ['--version'],
    riskTier: 'read_only',
    description: 'Read npm CLI version',
  },
  npm_test: {
    commandKey: 'npm_test',
    executable: 'npm',
    baseArgs: ['test'],
    riskTier: 'executable_script',
    description: 'Run workspace npm test script',
  },
  npm_lint: {
    commandKey: 'npm_lint',
    executable: 'npm',
    baseArgs: ['run', 'lint'],
    riskTier: 'executable_script',
    description: 'Run workspace TypeScript lint script',
  },
  npm_build: {
    commandKey: 'npm_build',
    executable: 'npm',
    baseArgs: ['run', 'build'],
    riskTier: 'executable_script',
    description: 'Run workspace production build script',
  },
  git_status: {
    commandKey: 'git_status',
    executable: 'git',
    baseArgs: ['status'],
    riskTier: 'read_only',
    description: 'Inspect git working tree status',
  },
  git_diff: {
    commandKey: 'git_diff',
    executable: 'git',
    baseArgs: ['diff'],
    riskTier: 'read_only',
    description: 'Inspect git diff within workspace',
  },
  git_log: {
    commandKey: 'git_log',
    executable: 'git',
    baseArgs: ['log'],
    riskTier: 'read_only',
    description: 'Inspect bounded git commit history',
  },
  git_rev_parse: {
    commandKey: 'git_rev_parse',
    executable: 'git',
    baseArgs: ['rev-parse'],
    riskTier: 'read_only',
    description: 'Inspect git repository HEAD / branch / top-level metadata',
  },
  tsc_check: {
    commandKey: 'tsc_check',
    executable: 'tsc',
    baseArgs: ['--noEmit'],
    riskTier: 'executable_script',
    description: 'Run TypeScript compiler type check (--noEmit)',
  },
  tsc_version: {
    commandKey: 'tsc_version',
    executable: 'tsc',
    baseArgs: ['--version'],
    riskTier: 'read_only',
    description: 'Read TypeScript compiler version',
  },
  node_version: {
    commandKey: 'node_version',
    executable: 'node',
    baseArgs: ['--version'],
    riskTier: 'read_only',
    description: 'Read Node.js runtime version',
  },
} as const;

export interface ExecCommandRequest {
  commandId: string;
  commandKey: AllowedCommandKey;
  args?: string[];
  workingDir?: string;
  timeoutMs?: number;
  sentAt?: string;
  expiresAt?: string;
  requestedBy?: 'user' | 'assistant' | 'system';
  reason?: string;
}

export interface LocalApprovalContext {
  commandId: string;
  commandKey: AllowedCommandKey;
  executable: AllowedExecutable;
  baseArgs: readonly string[];
  resolvedArgs: readonly string[];
  workspaceRoot: string;
  workingDir: string;
  riskTier: CommandRiskTier;
  requestDigestSha256: string;
  requestedAt: string;
  expiresAt: string;
  reason?: string;
}

export type LocalApprovalDecision =
  | {
      approved: true;
      commandId: string;
      requestDigestSha256: string;
      approvedBy?: string;
      decidedAt?: string;
      expiresAt?: string;
      reason?: string;
    }
  | {
      approved: false;
      commandId?: string;
      requestDigestSha256?: string;
      approvedBy?: string;
      decidedAt?: string;
      expiresAt?: string;
      reason?: string;
    };

export interface LocalApprovalProvider {
  requestApproval(
    context: LocalApprovalContext,
  ): Promise<LocalApprovalDecision> | LocalApprovalDecision;
}

export type ValidationFailureReason =
  | 'INVALID_EXECUTION_MESSAGE'
  | 'INVALID_COMMAND_ID'
  | 'DUPLICATE_COMMAND_ID'
  | 'INVALID_TIMESTAMP_SKEW'
  | 'REQUEST_EXPIRED'
  | 'UNKNOWN_COMMAND_KEY'
  | 'INVALID_ARGUMENTS'
  | 'INVALID_ARGUMENT_TYPE'
  | 'PATH_TRAVERSAL_REJECTED'
  | 'DANGEROUS_SHELL_META_REJECTED'
  | 'DISALLOWED_ARGUMENT'
  | 'INVALID_WORKING_DIRECTORY'
  | 'WORKING_DIRECTORY_OUTSIDE_WORKSPACE'
  | 'SYMLINK_ESCAPE_REJECTED'
  | 'LOCAL_APPROVAL_PROVIDER_REQUIRED'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_BINDING_MISMATCH'
  | 'APPROVAL_EXPIRED'
  | 'REQUEST_MUTATED_AFTER_APPROVAL'
  | 'APPROVAL_REPLAY_REJECTED';

export interface ValidatedExecutionPlan {
  commandId: string;
  commandKey: AllowedCommandKey;
  executable: AllowedExecutable;
  resolvedArgs: string[];
  workingDir: string;
  riskTier: CommandRiskTier;
  requestDigestSha256: string;
  approvedBy: string;
}

export type ValidationResult =
  | { ok: true; plan: ValidatedExecutionPlan }
  | { ok: false; reason: ValidationFailureReason; detail?: string };

export interface ExecResultResponse {
  commandId: string;
  commandKey: string;
  success: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  error?: string;
}

export interface ExecutionAuditLogRecord {
  timestamp: string;
  commandId: string;
  commandKey: string;
  executable: string;
  args: string[];
  workingDir: string;
  riskTier?: CommandRiskTier;
  approvalStatus: 'approved' | 'denied' | 'not_reached';
  approvedBy?: string;
  success: boolean;
  exitCode: number | null;
  signal: string | null;
  truncated: boolean;
  durationMs: number;
  reason?: string;
}
