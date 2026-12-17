/**
 * Phase 2 Security Remediation & Execution Engine Test Suite (EVO-GAI-LOCAL-001)
 *
 * Verifies:
 * - Zero child_process inside server/companion/
 * - LocalPermissionValidator independent local approval enforcement (no model-controlled approval)
 * - Approval digest binding & replay/commandId uniqueness & timestamp skew/expiry
 * - Strict command catalog & flag allowlisting (blocks node -e, npm --script-shell, git --output, shell meta)
 * - Workspace path & symlink-escape confinement
 * - Real OS process-tree termination + SIGKILL escalation on timeout and cancellation
 * - Byte-accurate UTF-8 output truncation, env secret stripping, concurrency limits, and audit logs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as realSpawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'node:events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'node:stream';
import { SecureExecutionEngine, buildSanitizedChildEnv } from '../executionEngine.ts';
import { LocalPermissionValidator } from '../permissionValidator.ts';
import type { ExecCommandRequest, LocalApprovalContext, LocalApprovalProvider } from '../types.ts';

const workspaceRoot = process.cwd();

function makeApprovingProvider(approvedBy = 'local-owner'): LocalApprovalProvider {
  return {
    requestApproval(ctx) {
      return {
        approved: true,
        approvedBy,
        commandId: ctx.commandId,
        requestDigestSha256: ctx.requestDigestSha256,
        decidedAt: new Date().toISOString(),
      };
    },
  };
}

function makeDenyingProvider(reason = 'User declined operation'): LocalApprovalProvider {
  return {
    requestApproval() {
      return {
        approved: false,
        reason,
      };
    },
  };
}

test('1. Fail-closed when LocalApprovalProvider is missing (even if caller sends untrusted approved: true)', async () => {
  const engine = new SecureExecutionEngine({ workspaceRoot });
  const untrustedReq = {
    commandId: 'cmd-no-provider-01',
    commandKey: 'npm_test',
    approved: true, // Untrusted cloud/model claim MUST be ignored
  } as unknown as ExecCommandRequest;

  const res = await engine.executeCommand(untrustedReq);
  assert.equal(res.success, false);
  assert.equal(res.error, 'LOCAL_APPROVAL_PROVIDER_REQUIRED');

  const logs = engine.getAuditLogs();
  assert.equal(logs[logs.length - 1]?.approvalStatus, 'denied');
});

test('2. Untrusted caller approved: true cannot bypass denying LocalApprovalProvider for npm_test/npm_build', async () => {
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeDenyingProvider('Manual approval rejected'),
    allowReadOnlyWithoutPrompt: true, // Read-only policy must STILL require approval for executable scripts
  });

  for (const key of ['npm_test', 'npm_build', 'npm_lint', 'tsc_check'] as const) {
    const res = await engine.executeCommand({
      commandId: `cmd-deny-${key}-01`,
      commandKey: key,
      approved: true,
    } as unknown as ExecCommandRequest);
    assert.equal(res.success, false);
    assert.equal(res.error, 'APPROVAL_DENIED');
  }
});

test('3. Approval binding mismatch (tampered commandId or requestDigestSha256) is rejected', async () => {
  const mismatchedProvider: LocalApprovalProvider = {
    requestApproval() {
      return {
        approved: true,
        commandId: 'different-command-id',
        requestDigestSha256: '0'.repeat(64),
      };
    },
  };
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: mismatchedProvider,
  });

  const res = await engine.executeCommand({
    commandId: 'cmd-binding-mismatch-01',
    commandKey: 'git_status',
  });
  assert.equal(res.success, false);
  assert.equal(res.error, 'APPROVAL_BINDING_MISMATCH');
});

test('4. Invalid execution messages, short/bad commandId, and unknown/prototype commandKeys are rejected', async () => {
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
  });

  const badIdRes = await engine.executeCommand({
    commandId: 'bad',
    commandKey: 'npm_version',
  });
  assert.equal(badIdRes.success, false);
  assert.equal(badIdRes.error, 'INVALID_COMMAND_ID');

  const unknownRes = await engine.executeCommand({
    commandId: 'cmd-unknown-01',
    commandKey: 'powershell' as any,
  });
  assert.equal(unknownRes.success, false);
  assert.equal(unknownRes.error, 'UNKNOWN_COMMAND_KEY');

  const protoRes = await engine.executeCommand({
    commandId: 'cmd-proto-key-01',
    commandKey: 'toString' as any,
  });
  assert.equal(protoRes.success, false);
  assert.equal(protoRes.error, 'UNKNOWN_COMMAND_KEY');
});

test('5. Arbitrary code execution (node -e) and dangerous flags (npm --script-shell, git --output) are strictly blocked', async () => {
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
  });

  // node_version does not permit -e or any args
  const nodeEval = await engine.executeCommand({
    commandId: 'cmd-node-eval-01',
    commandKey: 'node_version',
    args: ['-e', 'console.log(1)'],
  });
  assert.equal(nodeEval.success, false);
  assert.equal(nodeEval.error, 'DANGEROUS_SHELL_META_REJECTED');

  const nodeFlag = await engine.executeCommand({
    commandId: 'cmd-node-eval-02',
    commandKey: 'node_version',
    args: ['-e', '1+1'],
  });
  assert.equal(nodeFlag.success, false);
  assert.equal(nodeFlag.error, 'DISALLOWED_ARGUMENT');

  // npm_test blocks extra flags like --script-shell
  const npmShell = await engine.executeCommand({
    commandId: 'cmd-npm-shell-01',
    commandKey: 'npm_test',
    args: ['--script-shell=/bin/sh'],
  });
  assert.equal(npmShell.success, false);
  assert.equal(npmShell.error, 'DISALLOWED_ARGUMENT');

  // git_diff blocks --output and --ext-diff and shell metacharacters
  const gitOutput = await engine.executeCommand({
    commandId: 'cmd-git-output-01',
    commandKey: 'git_diff',
    args: ['--output=/tmp/evil'],
  });
  assert.equal(gitOutput.success, false);
  assert.equal(gitOutput.error, 'DISALLOWED_ARGUMENT');

  const gitMeta = await engine.executeCommand({
    commandId: 'cmd-git-meta-01',
    commandKey: 'git_status',
    args: ['--short; rm -rf /'],
  });
  assert.equal(gitMeta.success, false);
  assert.equal(gitMeta.error, 'DANGEROUS_SHELL_META_REJECTED');
});

test('6. Path traversal and workspace escape (including symlink escape) are rejected', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-bridge-ws-'));
  const insideWs = path.join(tmpRoot, 'workspace');
  const outsideDir = path.join(tmpRoot, 'outside-secret');
  fs.mkdirSync(insideWs, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const symlinkPath = path.join(insideWs, 'escape-link');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideDir, symlinkPath, 'dir');
    symlinkCreated = true;
  } catch {
    // Windows unprivileged symlink creation may require Developer Mode; lexical check still runs
  }

  try {
    const engine = new SecureExecutionEngine({
      workspaceRoot: insideWs,
      approvalProvider: makeApprovingProvider(),
    });

    const traversalArg = await engine.executeCommand({
      commandId: 'cmd-path-trav-01',
      commandKey: 'git_diff',
      args: ['../../etc/passwd'],
    });
    assert.equal(traversalArg.success, false);
    assert.equal(traversalArg.error, 'PATH_TRAVERSAL_REJECTED');

    const outsideWd = await engine.executeCommand({
      commandId: 'cmd-outside-wd-01',
      commandKey: 'git_status',
      workingDir: outsideDir,
    });
    assert.equal(outsideWd.success, false);
    assert.equal(outsideWd.error, 'WORKING_DIRECTORY_OUTSIDE_WORKSPACE');

    if (symlinkCreated) {
      const symlinkWd = await engine.executeCommand({
        commandId: 'cmd-symlink-wd-01',
        commandKey: 'git_status',
        workingDir: symlinkPath,
      });
      assert.equal(symlinkWd.success, false);
      assert.equal(symlinkWd.error, 'SYMLINK_ESCAPE_REJECTED');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('7. Request ID uniqueness, replay protection, timestamp skew, and expiry are enforced', async () => {
  let nowMs = Date.UTC(2026, 11, 16, 10, 0, 0);
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    nowFn: () => nowMs,
  });

  const first = await engine.executeCommand({
    commandId: 'cmd-unique-replay-01',
    commandKey: 'node_version',
    sentAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 60_000).toISOString(),
  });
  assert.equal(first.success, true);

  // Replay exact same commandId -> rejected
  const replay = await engine.executeCommand({
    commandId: 'cmd-unique-replay-01',
    commandKey: 'node_version',
    sentAt: new Date(nowMs).toISOString(),
  });
  assert.equal(replay.success, false);
  assert.equal(replay.error, 'DUPLICATE_COMMAND_ID');

  // Skewed timestamp (> 5 minutes old) -> rejected
  const skewed = await engine.executeCommand({
    commandId: 'cmd-skewed-ts-01',
    commandKey: 'node_version',
    sentAt: new Date(nowMs - 10 * 60_000).toISOString(),
  });
  assert.equal(skewed.success, false);
  assert.equal(skewed.error, 'INVALID_TIMESTAMP_SKEW');

  // Expired request -> rejected
  const expired = await engine.executeCommand({
    commandId: 'cmd-expired-req-01',
    commandKey: 'node_version',
    expiresAt: new Date(nowMs - 1000).toISOString(),
  });
  assert.equal(expired.success, false);
  assert.equal(expired.error, 'REQUEST_EXPIRED');
});

test('8. Execution timeout triggers process-tree termination and SIGKILL escalation on stubborn children', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-tree-kill-'));
  const helperScript = path.join(tmpDir, 'spawn-tree.cjs');
  // Child ignores SIGTERM and spawns a grandchild that also sleeps; reports grandchild PID
  fs.writeFileSync(
    helperScript,
    `
      const { spawn } = require('child_process');
      process.on('SIGTERM', () => {}); // Ignore SIGTERM to verify SIGKILL escalation
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      process.stdout.write(String(grand.pid) + '\\n');
      setInterval(() => {}, 10000);
    `,
    'utf-8',
  );

  try {
    let capturedGrandchildPid: number | null = null;
    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      killGraceMs: 120,
      spawnFn: (_cmd, _args, opts) => {
        const child = realSpawn(process.execPath, [helperScript], opts);
        child.stdout?.once('data', (chunk: Buffer) => {
          const parsed = Number.parseInt(chunk.toString('utf-8').trim(), 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            capturedGrandchildPid = parsed;
          }
        });
        return child;
      },
    });

    const result = await engine.executeCommand({
      commandId: 'cmd-timeout-tree-01',
      commandKey: 'node_version',
      timeoutMs: 200,
    });

    assert.equal(result.success, false);
    assert.equal(result.error, 'EXECUTION_TIMEOUT');
    assert.equal(engine.getActiveCommandCount(), 0);

    // Give kernel a brief moment to reap killed grandchild PID and assert it is dead
    if (capturedGrandchildPid) {
      await new Promise((r) => setTimeout(r, 80));
      let stillAlive = false;
      try {
        process.kill(capturedGrandchildPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      assert.equal(stillAlive, false, 'Grandchild process must be terminated with process tree');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. User cancellation via AbortSignal and cancelCommand(id) terminates execution and logs USER_CANCELLATION', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-cancel-'));
  const sleepScript = path.join(tmpDir, 'sleep.cjs');
  fs.writeFileSync(sleepScript, 'setInterval(() => {}, 10000);', 'utf-8');

  try {
    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      killGraceMs: 100,
      spawnFn: (_cmd, _args, opts) => realSpawn(process.execPath, [sleepScript], opts),
    });

    // Case A: AbortSignal
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const resA = await engine.executeCommand(
      { commandId: 'cmd-cancel-abort-01', commandKey: 'node_version', timeoutMs: 5_000 },
      ac.signal,
    );
    assert.equal(resA.success, false);
    assert.equal(resA.error, 'USER_CANCELLATION');

    // Case B: engine.cancelCommand(commandId)
    const execPromise = engine.executeCommand({
      commandId: 'cmd-cancel-method-02',
      commandKey: 'node_version',
      timeoutMs: 5_000,
    });
    setTimeout(() => {
      const cancelled = engine.cancelCommand('cmd-cancel-method-02');
      assert.equal(cancelled, true);
    }, 80);
    const resB = await execPromise;
    assert.equal(resB.success, false);
    assert.equal(resB.error, 'USER_CANCELLATION');

    const logs = engine.getAuditLogs();
    assert.equal(logs[logs.length - 1]?.reason, 'USER_CANCELLATION');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. Byte-accurate UTF-8 output truncation enforces maxOutputBytes across stdout + stderr', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-truncate-'));
  const spamScript = path.join(tmpDir, 'spam.cjs');
  // Write 5,000 bytes of multi-byte UTF-8 ('é' is 2 bytes in UTF-8, 1 char in UTF-16)
  fs.writeFileSync(
    spamScript,
    'process.stdout.write("é".repeat(2500)); process.stderr.write("B".repeat(2000));',
    'utf-8',
  );

  try {
    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      maxOutputBytes: 1024,
      spawnFn: (_cmd, _args, opts) => realSpawn(process.execPath, [spamScript], opts),
    });

    const result = await engine.executeCommand({
      commandId: 'cmd-utf8-truncate-01',
      commandKey: 'node_version',
    });

    assert.equal(result.success, true);
    assert.equal(result.truncated, true);
    const totalActualBytes =
      Buffer.byteLength(result.stdout, 'utf-8') + Buffer.byteLength(result.stderr, 'utf-8');
    assert.ok(totalActualBytes <= 1024, `Expected <= 1024 UTF-8 bytes, got ${totalActualBytes}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. Child process environment strips cloud & companion secrets', async () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevSecret = process.env.EVO_COMPANION_SESSION_SECRET;
  const prevPass = process.env.EVO_COMPANION_ADMIN_PASSWORD;
  process.env.GEMINI_API_KEY = 'secret-gemini-test-key';
  process.env.EVO_COMPANION_SESSION_SECRET = 'secret-companion-session-key';
  process.env.EVO_COMPANION_ADMIN_PASSWORD = 'secret-admin-password';

  try {
    const sanitized = buildSanitizedChildEnv(process.env);
    assert.equal(sanitized.GEMINI_API_KEY, undefined);
    assert.equal(sanitized.EVO_COMPANION_SESSION_SECRET, undefined);
    assert.equal(sanitized.EVO_COMPANION_ADMIN_PASSWORD, undefined);
    assert.equal(typeof sanitized.PATH === 'string' || typeof sanitized.Path === 'string', true);
  } finally {
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevSecret === undefined) delete process.env.EVO_COMPANION_SESSION_SECRET;
    else process.env.EVO_COMPANION_SESSION_SECRET = prevSecret;
    if (prevPass === undefined) delete process.env.EVO_COMPANION_ADMIN_PASSWORD;
    else process.env.EVO_COMPANION_ADMIN_PASSWORD = prevPass;
  }
});

test('12. Concurrency limit enforcement and independent parallel execution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-conc-'));
  const shortSleep = path.join(tmpDir, 'short.cjs');
  fs.writeFileSync(shortSleep, 'setTimeout(() => { console.log("done"); }, 120);', 'utf-8');

  try {
    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      maxConcurrentCommands: 2,
      spawnFn: (_cmd, _args, opts) => realSpawn(process.execPath, [shortSleep], opts),
    });

    const [r1, r2, r3] = await Promise.all([
      engine.executeCommand({ commandId: 'cmd-conc-0001', commandKey: 'node_version' }),
      engine.executeCommand({ commandId: 'cmd-conc-0002', commandKey: 'node_version' }),
      engine.executeCommand({ commandId: 'cmd-conc-0003', commandKey: 'node_version' }),
    ]);

    assert.equal(r1.success, true);
    assert.equal(r2.success, true);
    assert.equal(r3.success, false);
    assert.equal(r3.error, 'CONCURRENCY_LIMIT_EXCEEDED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. Valid real node_version and npm_version execute safely with immutable audit logs', async () => {
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider('ravivarsani-local'),
  });

  const nodeRes = await engine.executeCommand({
    commandId: 'cmd-real-node-01',
    commandKey: 'node_version',
  });
  assert.equal(nodeRes.success, true);
  assert.match(nodeRes.stdout.trim(), /^v\d+\.\d+\.\d+/);

  const npmRes = await engine.executeCommand({
    commandId: 'cmd-real-npm-01',
    commandKey: 'npm_version',
  });
  assert.equal(npmRes.success, true);
  assert.match(npmRes.stdout.trim(), /^\d+\.\d+\.\d+/);

  const logs = engine.getAuditLogs();
  assert.equal(logs.length, 2);
  assert.equal(logs[0]?.approvedBy, 'ravivarsani-local');
  assert.equal(logs[0]?.commandKey, 'node_version');
  assert.equal(logs[1]?.commandKey, 'npm_version');

  // Verify returned audit logs are defensive clones
  logs[0]!.args.push('mutated');
  assert.deepEqual(engine.getAuditLogs()[0]?.args, ['--version']);
});

test('14. LocalPermissionValidator validates git_log -n bounds and git_diff safe pathspecs', async () => {
  const validator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    allowReadOnlyWithoutPrompt: true,
  });

  const validLog = await validator.authorizeExecution({
    commandId: 'cmd-git-log-ok-01',
    commandKey: 'git_log',
    args: ['--oneline', '-n', '5'],
  });
  assert.equal(validLog.ok, true);
  if (validLog.ok) {
    assert.deepEqual(validLog.plan.resolvedArgs, ['log', '--oneline', '-n', '5']);
  }

  const badLog = await validator.authorizeExecution({
    commandId: 'cmd-git-log-bad-01',
    commandKey: 'git_log',
    args: ['-n', '500'],
  });
  assert.equal(badLog.ok, false);
  if (!badLog.ok) {
    assert.equal(badLog.reason, 'DISALLOWED_ARGUMENT');
  }
});

test('15. Missing commandId in request or in LocalApprovalDecision fails closed', async () => {
  let providerCalls = 0;
  const validator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: {
      requestApproval(ctx) {
        providerCalls += 1;
        return {
          approved: true,
          requestDigestSha256: ctx.requestDigestSha256,
        } as unknown as ReturnType<LocalApprovalProvider['requestApproval']>;
      },
    },
  });

  // Missing commandId in request
  const missingReqId = await validator.authorizeExecution({
    commandKey: 'git_status',
  } as unknown as ExecCommandRequest);
  assert.equal(missingReqId.ok, false);
  if (!missingReqId.ok) {
    assert.equal(missingReqId.reason, 'INVALID_COMMAND_ID');
  }
  assert.equal(providerCalls, 0);

  // Missing commandId in LocalApprovalDecision
  const missingDecisionId = await validator.authorizeExecution({
    commandId: 'cmd-missing-dec-id-01',
    commandKey: 'git_status',
  });
  assert.equal(missingDecisionId.ok, false);
  if (!missingDecisionId.ok) {
    assert.equal(missingDecisionId.reason, 'APPROVAL_BINDING_MISMATCH');
  }
  assert.equal(providerCalls, 1);
});

test('16. Missing or malformed requestDigestSha256 in LocalApprovalDecision fails closed', async () => {
  const malformedDigests: Array<unknown> = [
    undefined,
    '',
    'abc123',
    'z'.repeat(64),
    'A'.repeat(64),
  ];

  for (let i = 0; i < malformedDigests.length; i++) {
    const badDigest = malformedDigests[i];
    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: {
        requestApproval(ctx) {
          return {
            approved: true,
            commandId: ctx.commandId,
            requestDigestSha256: badDigest,
          } as unknown as ReturnType<LocalApprovalProvider['requestApproval']>;
        },
      },
    });

    const res = await engine.executeCommand({
      commandId: `cmd-bad-digest-${i}-01`,
      commandKey: 'git_status',
    });
    assert.equal(res.success, false);
    assert.equal(res.error, 'APPROVAL_BINDING_MISMATCH');
    const logs = engine.getAuditLogs();
    assert.equal(logs[logs.length - 1]?.approvalStatus, 'denied');
  }
});

test('17. Digest mismatch across command/args/workspace/catalog entry is rejected and canonical context is bound', async () => {
  const capturedContexts: LocalApprovalContext[] = [];

  const probeValidator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: {
      requestApproval(ctx) {
        capturedContexts.push(ctx);
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
        };
      },
    },
  });

  const authA = await probeValidator.authorizeExecution({
    commandId: 'cmd-digest-ctx-01',
    commandKey: 'git_status',
    args: ['--short'],
  });
  const authB = await probeValidator.authorizeExecution({
    commandId: 'cmd-digest-ctx-02',
    commandKey: 'git_status',
    args: ['--porcelain'],
  });
  assert.equal(authA.ok, true);
  assert.equal(authB.ok, true);
  assert.equal(capturedContexts.length, 2);
  const ctxA = capturedContexts[0]!;
  const ctxB = capturedContexts[1]!;
  assert.notEqual(ctxA.requestDigestSha256, ctxB.requestDigestSha256);
  assert.equal(ctxA.workspaceRoot, fs.realpathSync(workspaceRoot));
  assert.deepEqual(ctxA.baseArgs, ['status']);

  // Provider returns valid SHA-256 hex digest from a different command -> must fail closed
  const mismatchEngine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: {
      requestApproval(ctx) {
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctxA.requestDigestSha256,
        };
      },
    },
  });

  const res = await mismatchEngine.executeCommand({
    commandId: 'cmd-digest-mismatch-03',
    commandKey: 'git_status',
    args: ['--short'],
  });
  assert.equal(res.success, false);
  assert.equal(res.error, 'APPROVAL_BINDING_MISMATCH');
});

test('18. Request expired before approval fails closed without invoking LocalApprovalProvider', async () => {
  const nowMs = Date.UTC(2026, 11, 16, 10, 0, 0);
  let providerInvoked = false;
  const validator = new LocalPermissionValidator({
    workspaceRoot,
    nowFn: () => nowMs,
    approvalProvider: {
      requestApproval(ctx) {
        providerInvoked = true;
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
        };
      },
    },
  });

  const expiredRes = await validator.authorizeExecution({
    commandId: 'cmd-pre-expired-01',
    commandKey: 'npm_test',
    expiresAt: new Date(nowMs).toISOString(),
  });
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) {
    assert.equal(expiredRes.reason, 'REQUEST_EXPIRED');
  }
  assert.equal(providerInvoked, false);
});

test('19. Expiration while approval prompt is pending (request.expiresAt, approvalTtlMs, and decision.expiresAt) fails closed', async () => {
  // Case A: request.expiresAt expires while awaiting async approval
  let nowA = Date.UTC(2026, 11, 16, 10, 0, 0);
  const validatorA = new LocalPermissionValidator({
    workspaceRoot,
    nowFn: () => nowA,
    approvalProvider: {
      async requestApproval(ctx) {
        nowA += 10_000;
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
        };
      },
    },
  });

  const resA = await validatorA.authorizeExecution({
    commandId: 'cmd-pending-req-exp-01',
    commandKey: 'npm_test',
    expiresAt: new Date(nowA + 5_000).toISOString(),
  });
  assert.equal(resA.ok, false);
  if (!resA.ok) {
    assert.equal(resA.reason, 'REQUEST_EXPIRED');
  }

  // Case B: local approvalTtlMs expires while prompt is pending (even without request.expiresAt)
  let nowB = Date.UTC(2026, 11, 16, 10, 0, 0);
  const engineB = new SecureExecutionEngine({
    workspaceRoot,
    nowFn: () => nowB,
    validator: new LocalPermissionValidator({
      workspaceRoot,
      approvalTtlMs: 5_000,
      nowFn: () => nowB,
      approvalProvider: {
        async requestApproval(ctx) {
          nowB += 5_001;
          return {
            approved: true,
            commandId: ctx.commandId,
            requestDigestSha256: ctx.requestDigestSha256,
          };
        },
      },
    }),
  });

  const resB = await engineB.executeCommand({
    commandId: 'cmd-pending-ttl-exp-02',
    commandKey: 'npm_test',
  });
  assert.equal(resB.success, false);
  assert.equal(resB.error, 'APPROVAL_EXPIRED');
  assert.equal(engineB.getAuditLogs()[0]?.approvalStatus, 'denied');

  // Case C: provider returns an already-expired decision.expiresAt
  const nowC = Date.UTC(2026, 11, 16, 10, 0, 0);
  const validatorC = new LocalPermissionValidator({
    workspaceRoot,
    nowFn: () => nowC,
    approvalProvider: {
      requestApproval(ctx) {
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
          expiresAt: new Date(nowC - 1).toISOString(),
        };
      },
    },
  });

  const resC = await validatorC.authorizeExecution({
    commandId: 'cmd-dec-expired-03',
    commandKey: 'npm_test',
  });
  assert.equal(resC.ok, false);
  if (!resC.ok) {
    assert.equal(resC.reason, 'APPROVAL_EXPIRED');
  }
});

test('20. Replay attempts via duplicate commandId or cached prior approval decision are rejected', async () => {
  let cachedDecision: Awaited<ReturnType<LocalApprovalProvider['requestApproval']>> | null = null;
  let providerCalls = 0;

  const validator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: {
      requestApproval(ctx) {
        providerCalls += 1;
        if (!cachedDecision) {
          cachedDecision = {
            approved: true,
            commandId: ctx.commandId,
            requestDigestSha256: ctx.requestDigestSha256,
          };
        }
        // Intentionally replay the first decision on subsequent invocations
        return cachedDecision;
      },
    },
  });

  const first = await validator.authorizeExecution({
    commandId: 'cmd-replay-first-01',
    commandKey: 'node_version',
  });
  assert.equal(first.ok, true);
  assert.equal(providerCalls, 1);

  // Replay exact same commandId -> rejected before calling provider
  const replaySameId = await validator.authorizeExecution({
    commandId: 'cmd-replay-first-01',
    commandKey: 'node_version',
  });
  assert.equal(replaySameId.ok, false);
  if (!replaySameId.ok) {
    assert.equal(replaySameId.reason, 'DUPLICATE_COMMAND_ID');
  }
  assert.equal(providerCalls, 1);

  // Replay cached approval decision under a new commandId -> rejected by binding check
  const replayCachedDecision = await validator.authorizeExecution({
    commandId: 'cmd-replay-second-02',
    commandKey: 'node_version',
  });
  assert.equal(replayCachedDecision.ok, false);
  if (!replayCachedDecision.ok) {
    assert.equal(replayCachedDecision.reason, 'APPROVAL_BINDING_MISMATCH');
  }
  assert.equal(providerCalls, 2);
});

test('21. Concurrent requests with the same commandId cannot both consume or reuse an in-flight approval', async () => {
  let providerCalls = 0;
  let releasePrompt!: () => void;
  const promptGate = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });

  const validator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: {
      async requestApproval(ctx) {
        providerCalls += 1;
        await promptGate;
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
        };
      },
    },
  });

  const reqA: ExecCommandRequest = {
    commandId: 'cmd-concurrent-001',
    commandKey: 'npm_test',
  };
  const reqB: ExecCommandRequest = {
    commandId: 'cmd-concurrent-001',
    commandKey: 'npm_test',
  };

  const pA = validator.authorizeExecution(reqA);
  const pB = validator.authorizeExecution(reqB);

  releasePrompt();
  const [resA, resB] = await Promise.all([pA, pB]);

  assert.equal(providerCalls, 1);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, false);
  if (!resB.ok) {
    assert.equal(resB.reason, 'DUPLICATE_COMMAND_ID');
  }
});

test('22. Request mutation while or after approval is issued fails closed', async () => {
  const mutableReq: ExecCommandRequest = {
    commandId: 'cmd-mutate-after-01',
    commandKey: 'git_status',
    args: ['--short'],
  };

  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: {
      async requestApproval(ctx) {
        // Verify LocalApprovalContext is frozen against in-place mutation
        assert.throws(() => {
          (ctx.resolvedArgs as string[]).push('--evil');
        });
        // Attacker mutates the request object after context is approved
        mutableReq.commandKey = 'npm_build';
        mutableReq.args = [];
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
        };
      },
    },
  });

  const res = await engine.executeCommand(mutableReq);
  assert.equal(res.success, false);
  assert.equal(res.error, 'REQUEST_MUTATED_AFTER_APPROVAL');
  const logs = engine.getAuditLogs();
  assert.equal(logs[logs.length - 1]?.approvalStatus, 'denied');
});

test('23. git_diff rejects Git magic pathspecs (:/, :!, :(top), :(exclude))', async () => {
  const validator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    allowReadOnlyWithoutPrompt: true,
  });

  const magicCases: Array<{ args: string[]; expectedReason: string }> = [
    { args: [':/'], expectedReason: 'DISALLOWED_ARGUMENT' },
    { args: ['--', ':/etc/passwd'], expectedReason: 'DISALLOWED_ARGUMENT' },
    { args: [':!/'], expectedReason: 'DISALLOWED_ARGUMENT' },
    { args: ['--', ':!src/secret.ts'], expectedReason: 'DISALLOWED_ARGUMENT' },
    { args: [':(top)src/app.ts'], expectedReason: 'DANGEROUS_SHELL_META_REJECTED' },
    { args: ['--', ':(exclude)package.json'], expectedReason: 'DANGEROUS_SHELL_META_REJECTED' },
  ];

  for (let i = 0; i < magicCases.length; i++) {
    const tc = magicCases[i]!;
    const res = await validator.authorizeExecution({
      commandId: `cmd-git-magic-${i}-01`,
      commandKey: 'git_diff',
      args: tc.args,
    });
    assert.equal(res.ok, false, `Expected failure for args: ${JSON.stringify(tc.args)}`);
    if (!res.ok) {
      assert.equal(res.reason, tc.expectedReason);
    }
  }
});

test('24. git_diff rejects absolute paths, Windows drive-letter paths, UNC paths, and traversal sequences', async () => {
  const validator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    allowReadOnlyWithoutPrompt: true,
  });

  const blockedPaths: Array<{ arg: string; expectedReasons: string[] }> = [
    { arg: '/etc/passwd', expectedReasons: ['PATH_TRAVERSAL_REJECTED'] },
    { arg: 'C:/Windows/win.ini', expectedReasons: ['DISALLOWED_ARGUMENT', 'PATH_TRAVERSAL_REJECTED'] },
    { arg: 'D:relative-drive.txt', expectedReasons: ['DISALLOWED_ARGUMENT', 'PATH_TRAVERSAL_REJECTED'] },
    { arg: 'C:\\Windows\\win.ini', expectedReasons: ['DANGEROUS_SHELL_META_REJECTED'] },
    { arg: '//fileserver/share/secret.txt', expectedReasons: ['PATH_TRAVERSAL_REJECTED'] },
    { arg: '\\\\fileserver\\share\\secret.txt', expectedReasons: ['DANGEROUS_SHELL_META_REJECTED'] },
    { arg: '../../etc/passwd', expectedReasons: ['PATH_TRAVERSAL_REJECTED'] },
    { arg: 'src/../../outside.txt', expectedReasons: ['PATH_TRAVERSAL_REJECTED'] },
  ];

  for (let i = 0; i < blockedPaths.length; i++) {
    const tc = blockedPaths[i]!;
    const res = await validator.authorizeExecution({
      commandId: `cmd-git-path-${i}-01`,
      commandKey: 'git_diff',
      args: ['--', tc.arg],
    });
    assert.equal(res.ok, false, `Expected failure for pathspec: ${tc.arg}`);
    if (!res.ok) {
      assert.ok(
        tc.expectedReasons.includes(res.reason),
        `Unexpected reason ${res.reason} for ${tc.arg}`,
      );
    }
  }
});

test('25. git_diff rejects symlink escapes, broken symlinks, and nonexistent paths under symlinked parents', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-gitdiff-sym-'));
  const insideWs = path.join(tmpRoot, 'workspace');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(path.join(insideWs, 'src'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret', 'utf-8');
  fs.writeFileSync(path.join(insideWs, 'src', 'valid.ts'), 'export const x = 1;', 'utf-8');

  const escapeDirLink = path.join(insideWs, 'escape-link');
  const brokenLink = path.join(insideWs, 'broken-escape');
  let symlinksCreated = false;
  try {
    fs.symlinkSync(outsideDir, escapeDirLink, 'dir');
    fs.symlinkSync(path.join(outsideDir, 'missing-target'), brokenLink, 'dir');
    symlinksCreated = true;
  } catch {
    // Unprivileged Windows without Developer Mode may forbid symlink creation
  }

  try {
    const validator = new LocalPermissionValidator({
      workspaceRoot: insideWs,
      approvalProvider: makeApprovingProvider(),
      allowReadOnlyWithoutPrompt: true,
    });

    if (symlinksCreated) {
      // Existing file through symlinked directory
      const symExisting = await validator.authorizeExecution({
        commandId: 'cmd-gd-sym-exist-01',
        commandKey: 'git_diff',
        args: ['--', 'escape-link/secret.txt'],
      });
      assert.equal(symExisting.ok, false);
      if (!symExisting.ok) {
        assert.equal(symExisting.reason, 'SYMLINK_ESCAPE_REJECTED');
      }

      // Nonexistent path under symlinked parent directory
      const symNonexistent = await validator.authorizeExecution({
        commandId: 'cmd-gd-sym-noent-01',
        commandKey: 'git_diff',
        args: ['--', 'escape-link/nested/does-not-exist.txt'],
      });
      assert.equal(symNonexistent.ok, false);
      if (!symNonexistent.ok) {
        assert.equal(symNonexistent.reason, 'SYMLINK_ESCAPE_REJECTED');
      }

      // Broken symlink directly & nonexistent child under broken symlink
      const symBroken = await validator.authorizeExecution({
        commandId: 'cmd-gd-sym-broken-01',
        commandKey: 'git_diff',
        args: ['--', 'broken-escape'],
      });
      assert.equal(symBroken.ok, false);
      if (!symBroken.ok) {
        assert.equal(symBroken.reason, 'SYMLINK_ESCAPE_REJECTED');
      }

      const symBrokenChild = await validator.authorizeExecution({
        commandId: 'cmd-gd-sym-broken-02',
        commandKey: 'git_diff',
        args: ['--', 'broken-escape/child.txt'],
      });
      assert.equal(symBrokenChild.ok, false);
      if (!symBrokenChild.ok) {
        assert.equal(symBrokenChild.reason, 'SYMLINK_ESCAPE_REJECTED');
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('26. git_diff prevents user-controlled pathspecs from being interpreted as options', async () => {
  const validator = new LocalPermissionValidator({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    allowReadOnlyWithoutPrompt: true,
  });

  // Automatically inserts '--' before positional pathspecs when omitted
  const autoSep = await validator.authorizeExecution({
    commandId: 'cmd-gd-autosep-01',
    commandKey: 'git_diff',
    args: ['--stat', 'package.json'],
  });
  assert.equal(autoSep.ok, true);
  if (autoSep.ok) {
    assert.deepEqual(autoSep.plan.resolvedArgs, ['diff', '--stat', '--', 'package.json']);
  }

  // Flag placed after '--' or after a pathspec is rejected
  const flagAfterSep = await validator.authorizeExecution({
    commandId: 'cmd-gd-flag-after-01',
    commandKey: 'git_diff',
    args: ['--', '--stat'],
  });
  assert.equal(flagAfterSep.ok, false);
  if (!flagAfterSep.ok) {
    assert.equal(flagAfterSep.reason, 'DISALLOWED_ARGUMENT');
  }

  const flagAfterPath = await validator.authorizeExecution({
    commandId: 'cmd-gd-flag-after-02',
    commandKey: 'git_diff',
    args: ['package.json', '--cached'],
  });
  assert.equal(flagAfterPath.ok, false);
  if (!flagAfterPath.ok) {
    assert.equal(flagAfterPath.reason, 'DISALLOWED_ARGUMENT');
  }
});

test('27. git_diff accepts valid workspace-relative existing and deleted/nonexistent pathspecs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-gitdiff-ok-'));
  const realWs = path.join(tmpRoot, 'real-ws');
  const linkWs = path.join(tmpRoot, 'link-ws');
  fs.mkdirSync(path.join(realWs, 'src'), { recursive: true });
  fs.writeFileSync(path.join(realWs, 'src', 'index.ts'), 'export {};', 'utf-8');

  let wsToUse = realWs;
  try {
    fs.symlinkSync(realWs, linkWs, 'dir');
    wsToUse = linkWs; // Also verifies symlinked workspaceRoot works consistently
  } catch {
    // Fallback to realWs if symlinks unavailable
  }

  try {
    const validator = new LocalPermissionValidator({
      workspaceRoot: wsToUse,
      approvalProvider: makeApprovingProvider(),
      allowReadOnlyWithoutPrompt: true,
    });

    const existingFile = await validator.authorizeExecution({
      commandId: 'cmd-gd-valid-01',
      commandKey: 'git_diff',
      args: ['--name-only', '--', 'src/index.ts'],
    });
    assert.equal(existingFile.ok, true);
    if (existingFile.ok) {
      assert.deepEqual(existingFile.plan.resolvedArgs, ['diff', '--name-only', '--', 'src/index.ts']);
    }

    const deletedFile = await validator.authorizeExecution({
      commandId: 'cmd-gd-valid-02',
      commandKey: 'git_diff',
      args: ['src/removed-file.ts'],
    });
    assert.equal(deletedFile.ok, true);
    if (deletedFile.ok) {
      assert.deepEqual(deletedFile.plan.resolvedArgs, ['diff', '--', 'src/removed-file.ts']);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

interface MockChildHandle extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  stdout: PassThrough;
  stderr: PassThrough;
  killCalls: Array<NodeJS.Signals | number | undefined>;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  unref: () => void;
}

function createMockChild(initialPid?: number): MockChildHandle {
  const emitter = new EventEmitter() as MockChildHandle;
  emitter.pid = initialPid;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.killed = false;
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.killCalls = [];
  emitter.kill = (sig?: NodeJS.Signals | number) => {
    emitter.killCalls.push(sig);
    emitter.killed = true;
    return true;
  };
  emitter.unref = () => {};
  return emitter;
}

test('28. Already-aborted AbortSignal prevents authorization and child process creation', async () => {
  let providerCalls = 0;
  let spawnCalls = 0;
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: {
      requestApproval(ctx) {
        providerCalls += 1;
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
        };
      },
    },
    spawnFn: (_cmd, _args, opts) => {
      spawnCalls += 1;
      return realSpawn(process.execPath, ['-e', ''], opts);
    },
  });

  const ac = new AbortController();
  ac.abort();

  const res = await engine.executeCommand(
    { commandId: 'cmd-preaborted-01', commandKey: 'node_version' },
    ac.signal,
  );

  assert.equal(res.success, false);
  assert.equal(res.error, 'USER_CANCELLATION');
  assert.equal(providerCalls, 0);
  assert.equal(spawnCalls, 0);
  assert.equal(engine.getActiveCommandCount(), 0);
});

test('29. Cancellation during approval / immediately before spawn prevents spawnFn execution', async () => {
  let spawnCalls = 0;
  const ac = new AbortController();

  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: {
      async requestApproval(ctx) {
        // Abort while approval prompt is pending (immediately before spawn)
        ac.abort();
        return {
          approved: true,
          commandId: ctx.commandId,
          requestDigestSha256: ctx.requestDigestSha256,
        };
      },
    },
    spawnFn: () => {
      spawnCalls += 1;
      return createMockChild(1001) as unknown as ChildProcess;
    },
  });

  const res = await engine.executeCommand(
    { commandId: 'cmd-abort-before-spawn-01', commandKey: 'npm_test' },
    ac.signal,
  );

  assert.equal(res.success, false);
  assert.equal(res.error, 'USER_CANCELLATION');
  assert.equal(spawnCalls, 0);
  assert.equal(engine.getActiveCommandCount(), 0);
  const logs = engine.getAuditLogs();
  assert.equal(logs[logs.length - 1]?.approvalStatus, 'approved');
  assert.equal(logs[logs.length - 1]?.reason, 'USER_CANCELLATION');
});

test('30. Cancellation during spawnFn and during async process initialization attaches listeners safely and terminates', async () => {
  // Case A: Abort fires synchronously inside spawnFn before listeners are attached
  const acSync = new AbortController();
  const childSync = createMockChild(2222);
  childSync.kill = (sig) => {
    childSync.killCalls.push(sig);
    childSync.killed = true;
    queueMicrotask(() => {
      childSync.exitCode = null;
      childSync.signalCode = 'SIGTERM';
      childSync.emit('exit', null, 'SIGTERM');
      childSync.emit('close', null, 'SIGTERM');
    });
    return true;
  };

  const engineSync = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    platform: 'linux',
    spawnFn: () => {
      acSync.abort();
      return childSync as unknown as ChildProcess;
    },
  });

  const resSync = await engineSync.executeCommand(
    { commandId: 'cmd-abort-in-spawnfn-01', commandKey: 'node_version' },
    acSync.signal,
  );
  assert.equal(resSync.success, false);
  assert.equal(resSync.error, 'USER_CANCELLATION');
  assert.equal(engineSync.getActiveCommandCount(), 0);

  // Case B: Abort fires while child is still initializing (pid === undefined, 'spawn' delayed)
  const acInit = new AbortController();
  const childInit = createMockChild(undefined);
  let treeKillInvokedAfterSpawn = false;
  childInit.kill = (sig) => {
    childInit.killCalls.push(sig);
    if (childInit.pid === 3333) {
      treeKillInvokedAfterSpawn = true;
      queueMicrotask(() => {
        childInit.signalCode = 'SIGTERM';
        childInit.emit('exit', null, 'SIGTERM');
        childInit.emit('close', null, 'SIGTERM');
      });
    }
    return true;
  };

  const engineInit = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    platform: 'linux',
    killGraceMs: 100,
    spawnFn: () => {
      setTimeout(() => {
        acInit.abort();
      }, 10);
      setTimeout(() => {
        childInit.pid = 3333;
        childInit.emit('spawn');
      }, 30);
      return childInit as unknown as ChildProcess;
    },
  });

  const resInit = await engineInit.executeCommand(
    { commandId: 'cmd-abort-during-init-02', commandKey: 'node_version', timeoutMs: 2_000 },
    acInit.signal,
  );
  assert.equal(resInit.success, false);
  assert.equal(resInit.error, 'USER_CANCELLATION');
  assert.equal(treeKillInvokedAfterSpawn, true);
  assert.equal(engineInit.getActiveCommandCount(), 0);
});

test('31. Natural process exit racing with cancellation preserves deterministic settlement', async () => {
  // Case A: Natural exit occurs BEFORE cancellation -> exit wins, cancelCommand returns false
  const childEarlyExit = createMockChild(4401);
  const engineA = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    platform: 'linux',
    spawnFn: () => {
      setTimeout(() => {
        childEarlyExit.stdout.write('clean-output\n');
        childEarlyExit.stdout.end();
        childEarlyExit.stderr.end();
        childEarlyExit.exitCode = 0;
        childEarlyExit.emit('exit', 0, null);
        const cancelledLate = engineA.cancelCommand('cmd-race-exit-first-01');
        assert.equal(cancelledLate, false);
        childEarlyExit.emit('close', 0, null);
      }, 15);
      return childEarlyExit as unknown as ChildProcess;
    },
  });

  const resA = await engineA.executeCommand({
    commandId: 'cmd-race-exit-first-01',
    commandKey: 'node_version',
    timeoutMs: 2_000,
  });
  assert.equal(resA.success, true);
  assert.equal(resA.exitCode, 0);
  assert.equal(resA.stdout.trim(), 'clean-output');
  assert.equal(childEarlyExit.killCalls.length, 0);

  // Case B: Cancellation initiates while running, then child exits naturally during termination
  const childRace = createMockChild(4402);
  const engineB = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    platform: 'linux',
    killGraceMs: 200,
    spawnFn: () => {
      setTimeout(() => {
        const cancelled = engineB.cancelCommand('cmd-race-cancel-first-02');
        assert.equal(cancelled, true);
        // Process exits naturally right after cancellation began
        childRace.exitCode = 0;
        childRace.emit('exit', 0, null);
        childRace.emit('close', 0, null);
      }, 15);
      return childRace as unknown as ChildProcess;
    },
  });

  const resB = await engineB.executeCommand({
    commandId: 'cmd-race-cancel-first-02',
    commandKey: 'node_version',
    timeoutMs: 2_000,
  });
  assert.equal(resB.success, false);
  assert.equal(resB.error, 'USER_CANCELLATION');
  assert.equal(engineB.getActiveCommandCount(), 0);
});

test('32. Timeout racing with manual cancellation executes single termination workflow', async () => {
  const child = createMockChild(5501);
  let killCount = 0;
  child.kill = (sig) => {
    killCount += 1;
    child.killCalls.push(sig);
    setTimeout(() => {
      child.signalCode = 'SIGTERM';
      child.emit('exit', null, 'SIGTERM');
      child.emit('close', null, 'SIGTERM');
    }, 30);
    return true;
  };

  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    platform: 'linux',
    killGraceMs: 200,
    spawnFn: () => child as unknown as ChildProcess,
  });

  const ac = new AbortController();
  const promise = engine.executeCommand(
    { commandId: 'cmd-timeout-vs-cancel-01', commandKey: 'node_version', timeoutMs: 50 },
    ac.signal,
  );

  // Fire manual abort shortly after 50ms timeout triggers
  setTimeout(() => {
    ac.abort();
    const secondCancel = engine.cancelCommand('cmd-timeout-vs-cancel-01');
    assert.equal(secondCancel, false);
  }, 60);

  const res = await promise;
  assert.equal(res.success, false);
  assert.equal(res.error, 'EXECUTION_TIMEOUT');
  assert.equal(killCount, 1);
  assert.equal(engine.getActiveCommandCount(), 0);
});

function createMockWindowsSystemRoot(): {
  rootDir: string;
  systemRoot: string;
  taskkillPath: string;
  cleanup: () => void;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-win-sysroot-'));
  const systemRoot = path.join(rootDir, 'Windows');
  const system32 = path.join(systemRoot, 'System32');
  fs.mkdirSync(system32, { recursive: true });
  const taskkillRaw = path.join(system32, 'taskkill.exe');
  fs.writeFileSync(taskkillRaw, 'mock-pe-taskkill', 'utf-8');
  return {
    rootDir,
    systemRoot,
    taskkillPath: fs.realpathSync(taskkillRaw),
    cleanup: () => fs.rmSync(rootDir, { recursive: true, force: true }),
  };
}

test('33. [MOCKED WINDOWS ON LINUX] taskkill success terminates process tree without premature child.kill race', async () => {
  const winSys = createMockWindowsSystemRoot();
  try {
    const child = createMockChild(6001);
    const taskkillCalls: Array<{ cmd: string; args: readonly string[]; shell: unknown }> = [];

    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      env: { ...process.env, SystemRoot: winSys.systemRoot },
      killGraceMs: 200,
      spawnFn: () => child as unknown as ChildProcess,
      taskkillSpawnFn: (cmd, args, opts) => {
        taskkillCalls.push({ cmd, args: [...args], shell: opts.shell });
        // Verify child.kill was NOT called prior to taskkill executing
        assert.equal(child.killCalls.length, 0);
        const killer = createMockChild(9901);
        setTimeout(() => {
          killer.stdout.write('SUCCESS: The process with PID 6001 has been terminated.\n');
          killer.stdout.end();
          killer.stderr.end();
          killer.emit('close', 0, null);
          // Target process tree terminates
          child.exitCode = 1;
          child.emit('exit', 1, null);
          child.emit('close', 1, null);
        }, 15);
        return killer as unknown as ChildProcess;
      },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);

    const res = await engine.executeCommand(
      { commandId: 'cmd-win-taskkill-ok-01', commandKey: 'node_version', timeoutMs: 2_000 },
      ac.signal,
    );

    assert.equal(res.success, false);
    assert.equal(res.error, 'USER_CANCELLATION');
    assert.equal(taskkillCalls.length, 1);
    assert.deepEqual(taskkillCalls[0], {
      cmd: winSys.taskkillPath,
      args: ['/PID', '6001', '/T', '/F'],
      shell: false,
    });
    assert.equal(child.killCalls.length, 0);
    assert.equal(engine.getActiveCommandCount(), 0);
  } finally {
    winSys.cleanup();
  }
});

test('34. [MOCKED WINDOWS ON LINUX] taskkill non-zero exit fails closed with TERMINATION_FAILED and invokes fallback kill', async () => {
  const winSys = createMockWindowsSystemRoot();
  try {
    const child = createMockChild(6002);
    child.kill = (sig) => {
      child.killCalls.push(sig);
      queueMicrotask(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      });
      return true;
    };

    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      env: { ...process.env, SystemRoot: winSys.systemRoot },
      killGraceMs: 200,
      spawnFn: () => child as unknown as ChildProcess,
      taskkillSpawnFn: () => {
        const killer = createMockChild(9902);
        setTimeout(() => {
          killer.stderr.write('ERROR: The process with PID 6002 could not be terminated.\nReason: Access is denied.\n');
          killer.stdout.end();
          killer.stderr.end();
          killer.emit('close', 1, null);
        }, 10);
        return killer as unknown as ChildProcess;
      },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);

    const res = await engine.executeCommand(
      { commandId: 'cmd-win-taskkill-fail-01', commandKey: 'node_version', timeoutMs: 2_000 },
      ac.signal,
    );

    assert.equal(res.success, false);
    assert.equal(res.error, 'TERMINATION_FAILED');
    assert.match(res.stderr, /TERMINATION_FAILED/);
    assert.match(res.stderr, /Access is denied/);
    assert.deepEqual(child.killCalls, ['SIGKILL']);
    const logs = engine.getAuditLogs();
    assert.equal(logs[logs.length - 1]?.reason, 'TERMINATION_FAILED');
    assert.equal(engine.getActiveCommandCount(), 0);
  } finally {
    winSys.cleanup();
  }
});

test('35. [MOCKED WINDOWS ON LINUX] taskkill process-already-exited race (exit 128) settles cleanly without TERMINATION_FAILED', async () => {
  const winSys = createMockWindowsSystemRoot();
  try {
    const child = createMockChild(6003);

    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      env: { ...process.env, SystemRoot: winSys.systemRoot },
      killGraceMs: 200,
      spawnFn: () => child as unknown as ChildProcess,
      taskkillSpawnFn: () => {
        const killer = createMockChild(9903);
        // Child finishes naturally right as taskkill runs, so taskkill reports PID not found (128)
        setTimeout(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
        }, 5);
        setTimeout(() => {
          killer.stderr.write('ERROR: The process "6003" not found.\n');
          killer.stdout.end();
          killer.stderr.end();
          killer.emit('close', 128, null);
        }, 20);
        return killer as unknown as ChildProcess;
      },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 10);

    const res = await engine.executeCommand(
      { commandId: 'cmd-win-taskkill-race-01', commandKey: 'node_version', timeoutMs: 2_000 },
      ac.signal,
    );

    assert.equal(res.success, false);
    assert.equal(res.error, 'USER_CANCELLATION');
    assert.equal(engine.getActiveCommandCount(), 0);
  } finally {
    winSys.cleanup();
  }
});

test('36. [MOCKED WINDOWS ON LINUX] taskkill execution errors (async ENOENT error and sync throw) fail closed without unhandled crashes', async () => {
  const winSys = createMockWindowsSystemRoot();
  try {
    // Case A: Async 'error' event on taskkill child process (e.g. ENOENT)
    const childA = createMockChild(6004);
    childA.kill = (sig) => {
      childA.killCalls.push(sig);
      queueMicrotask(() => {
        childA.exitCode = 1;
        childA.emit('exit', 1, null);
        childA.emit('close', 1, null);
      });
      return true;
    };

    const engineA = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      env: { ...process.env, SystemRoot: winSys.systemRoot },
      killGraceMs: 200,
      spawnFn: () => childA as unknown as ChildProcess,
      taskkillSpawnFn: () => {
        const killer = createMockChild(undefined);
        setTimeout(() => {
          killer.emit('error', new Error('spawn taskkill ENOENT'));
        }, 10);
        return killer as unknown as ChildProcess;
      },
    });

    const acA = new AbortController();
    setTimeout(() => acA.abort(), 10);
    const resA = await engineA.executeCommand(
      { commandId: 'cmd-win-taskkill-enoent-01', commandKey: 'node_version', timeoutMs: 2_000 },
      acA.signal,
    );
    assert.equal(resA.success, false);
    assert.equal(resA.error, 'TERMINATION_FAILED');
    assert.match(resA.stderr, /spawn taskkill ENOENT/);
    assert.deepEqual(childA.killCalls, ['SIGKILL']);

    // Case B: Synchronous throw from taskkill spawn
    const childB = createMockChild(6005);
    childB.kill = (sig) => {
      childB.killCalls.push(sig);
      queueMicrotask(() => {
        childB.exitCode = 1;
        childB.emit('exit', 1, null);
        childB.emit('close', 1, null);
      });
      return true;
    };

    const engineB = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      env: { ...process.env, SystemRoot: winSys.systemRoot },
      killGraceMs: 200,
      spawnFn: () => childB as unknown as ChildProcess,
      taskkillSpawnFn: () => {
        throw new Error('EACCES taskkill blocked');
      },
    });

    const acB = new AbortController();
    setTimeout(() => acB.abort(), 10);
    const resB = await engineB.executeCommand(
      { commandId: 'cmd-win-taskkill-throw-02', commandKey: 'node_version', timeoutMs: 2_000 },
      acB.signal,
    );
    assert.equal(resB.success, false);
    assert.equal(resB.error, 'TERMINATION_FAILED');
    assert.match(resB.stderr, /EACCES taskkill blocked/);
    assert.deepEqual(childB.killCalls, ['SIGKILL']);
  } finally {
    winSys.cleanup();
  }
});

test('37. Repeated cancellation requests settle exactly once and never duplicate termination workflows', async () => {
  const winSys = createMockWindowsSystemRoot();
  try {
    const child = createMockChild(7001);
    let taskkillInvocations = 0;

    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      env: { ...process.env, SystemRoot: winSys.systemRoot },
      killGraceMs: 200,
      spawnFn: () => child as unknown as ChildProcess,
      taskkillSpawnFn: () => {
        taskkillInvocations += 1;
        const killer = createMockChild(9907);
        setTimeout(() => {
          killer.emit('close', 0, null);
          child.exitCode = 1;
          child.emit('exit', 1, null);
          // Emit extra duplicate exit/close/error events to confirm settle-once protection
          child.emit('close', 1, null);
          child.emit('close', 1, null);
          child.emit('error', new Error('late spurious error'));
        }, 25);
        return killer as unknown as ChildProcess;
      },
    });

    const ac = new AbortController();
    const promise = engine.executeCommand(
      { commandId: 'cmd-repeat-cancel-01', commandKey: 'node_version', timeoutMs: 2_000 },
      ac.signal,
    );

    setTimeout(() => {
      assert.equal(engine.cancelCommand('cmd-repeat-cancel-01'), true);
      assert.equal(engine.cancelCommand('cmd-repeat-cancel-01'), false);
      assert.equal(engine.cancelCommand('cmd-repeat-cancel-01'), false);
      ac.abort();
    }, 15);

    const res = await promise;
    assert.equal(res.success, false);
    assert.equal(res.error, 'USER_CANCELLATION');
    assert.equal(taskkillInvocations, 1);
    assert.equal(engine.getActiveCommandCount(), 0);
    assert.equal(engine.getAuditLogs().length, 1);
  } finally {
    winSys.cleanup();
  }
});

test('38. Supported AbortSignal cancellation leaves zero orphaned child or grandchild processes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-orphan-cancel-'));
  const helperScript = path.join(tmpDir, 'spawn-cancel-tree.cjs');
  fs.writeFileSync(
    helperScript,
    `
      const { spawn } = require('child_process');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      process.stdout.write(String(grand.pid) + '\\n');
      setInterval(() => {}, 10000);
    `,
    'utf-8',
  );

  try {
    let capturedGrandchildPid: number | null = null;
    const ac = new AbortController();
    const engine = new SecureExecutionEngine({
      workspaceRoot,
      approvalProvider: makeApprovingProvider(),
      killGraceMs: 120,
      spawnFn: (_cmd, _args, opts) => {
        const child = realSpawn(process.execPath, [helperScript], opts);
        child.stdout?.once('data', (chunk: Buffer) => {
          const parsed = Number.parseInt(chunk.toString('utf-8').trim(), 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            capturedGrandchildPid = parsed;
            ac.abort();
          }
        });
        return child;
      },
    });

    const result = await engine.executeCommand(
      { commandId: 'cmd-cancel-orphan-01', commandKey: 'node_version', timeoutMs: 5_000 },
      ac.signal,
    );

    assert.equal(result.success, false);
    assert.equal(result.error, 'USER_CANCELLATION');
    assert.equal(engine.getActiveCommandCount(), 0);
    assert.ok(capturedGrandchildPid && capturedGrandchildPid > 0, 'Expected grandchild PID');

    await new Promise((r) => setTimeout(r, 80));
    let stillAlive = false;
    try {
      process.kill(capturedGrandchildPid!, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false, 'Grandchild process must not remain orphaned after cancellation');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Remediation 04 — Group A: Windows npm / tsc / node Execution Resolution
// ============================================================================

function createMockWindowsToolchainFixture(options?: {
  includeNpm?: boolean;
  includeTscInWorkspace?: boolean;
}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-win-toolchain-'));
  const nodeDir = path.join(tmpRoot, 'Program Files', 'nodejs');
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  const nodeExeRaw = path.join(nodeDir, 'node.exe');
  fs.writeFileSync(nodeExeRaw, 'mock-node-exe', 'utf-8');
  const nodeExeReal = fs.realpathSync(nodeExeRaw);

  let npmCliReal: string | undefined;
  if (options?.includeNpm !== false) {
    const npmBinDir = path.join(nodeDir, 'node_modules', 'npm', 'bin');
    fs.mkdirSync(npmBinDir, { recursive: true });
    const npmCliRaw = path.join(npmBinDir, 'npm-cli.js');
    fs.writeFileSync(npmCliRaw, '// mock npm-cli.js', 'utf-8');
    // Also place an npm.cmd wrapper to verify .cmd is NEVER invoked
    fs.writeFileSync(path.join(nodeDir, 'npm.cmd'), '@echo off\r\n', 'utf-8');
    npmCliReal = fs.realpathSync(npmCliRaw);
  }

  let tscCliReal: string | undefined;
  if (options?.includeTscInWorkspace !== false) {
    const tscLibDir = path.join(wsDir, 'node_modules', 'typescript', 'lib');
    fs.mkdirSync(tscLibDir, { recursive: true });
    const tscCliRaw = path.join(tscLibDir, 'tsc.js');
    fs.writeFileSync(tscCliRaw, '// mock tsc.js', 'utf-8');
    const binDir = path.join(wsDir, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'tsc.cmd'), '@echo off\r\n', 'utf-8');
    tscCliReal = fs.realpathSync(tscCliRaw);
  }

  return {
    tmpRoot,
    nodeDir,
    wsDir,
    wsReal: fs.realpathSync(wsDir),
    nodeExeReal,
    npmCliReal,
    tscCliReal,
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

function makeImmediateSuccessSpawnSpy(
  calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }>,
) {
  return (cmd: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ cmd, args: [...args], options: { ...options } });
    const child = createMockChild(8100 + calls.length);
    queueMicrotask(() => {
      child.stdout.write('ok\n');
      child.stdout.end();
      child.stderr.end();
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child as unknown as ChildProcess;
  };
}

test('39. [MOCKED WINDOWS ON LINUX] Group A.1: Trusted Node executable resolution resolves canonical node.exe and rejects invalid/non-node binaries', async () => {
  const fixture = createMockWindowsToolchainFixture();
  try {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });

    const okRes = await engine.executeCommand({
      commandId: 'cmd-ga1-node-ok-01',
      commandKey: 'node_version',
    });
    assert.equal(okRes.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cmd, fixture.nodeExeReal);
    assert.deepEqual(calls[0]?.args, ['--version']);
    assert.equal(calls[0]?.options.shell, false);

    // Reject non-node binary (e.g. powershell.exe)
    const evilBin = path.join(fixture.nodeDir, 'powershell.exe');
    fs.writeFileSync(evilBin, 'not-node', 'utf-8');
    let evilSpawnCalls = 0;
    const evilEngine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: evilBin,
      spawnFn: () => {
        evilSpawnCalls += 1;
        return createMockChild(8199) as unknown as ChildProcess;
      },
    });
    const badRes = await evilEngine.executeCommand({
      commandId: 'cmd-ga1-node-bad-02',
      commandKey: 'node_version',
    });
    assert.equal(badRes.success, false);
    assert.match(badRes.error ?? '', /TRUSTED_NODE_RESOLUTION_FAILED/);
    assert.equal(evilSpawnCalls, 0);
  } finally {
    fixture.cleanup();
  }
});

test('40. [MOCKED WINDOWS ON LINUX] Group A.2: Windows npm execution resolves node.exe + npm-cli.js instead of npm.cmd', async () => {
  const fixture = createMockWindowsToolchainFixture();
  try {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: {},
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });

    const res = await engine.executeCommand({
      commandId: 'cmd-ga2-npm-test-01',
      commandKey: 'npm_test',
    });
    assert.equal(res.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cmd, fixture.nodeExeReal);
    assert.deepEqual(calls[0]?.args, [fixture.npmCliReal!, 'test']);
    assert.equal(calls[0]?.cmd.endsWith('.cmd'), false);
    assert.equal(calls[0]?.options.shell, false);
  } finally {
    fixture.cleanup();
  }
});

test('41. [MOCKED WINDOWS ON LINUX] Group A.3: Windows tsc execution resolves node.exe + workspace tsc.js instead of tsc.cmd', async () => {
  const fixture = createMockWindowsToolchainFixture();
  try {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: {},
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });

    const resCheck = await engine.executeCommand({
      commandId: 'cmd-ga3-tsc-check-01',
      commandKey: 'tsc_check',
    });
    assert.equal(resCheck.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cmd, fixture.nodeExeReal);
    assert.deepEqual(calls[0]?.args, [fixture.tscCliReal!, '--noEmit']);
    assert.equal(calls[0]?.cmd.endsWith('.cmd'), false);
    assert.equal(calls[0]?.options.shell, false);
  } finally {
    fixture.cleanup();
  }
});

test('42. Group A.3b: Real tsc_version executes node + workspace tsc.js safely on Linux', async () => {
  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
  });

  const tscRes = await engine.executeCommand({
    commandId: 'cmd-ga3b-real-tsc-01',
    commandKey: 'tsc_version',
  });
  assert.equal(tscRes.success, true);
  assert.match(tscRes.stdout.trim(), /Version\s+\d+\.\d+\.\d+/i);
  const logs = engine.getAuditLogs();
  assert.equal(logs[0]?.commandKey, 'tsc_version');
  assert.equal(logs[0]?.executable, 'tsc');
  assert.deepEqual(logs[0]?.args, ['--version']);
});

test('43. [MOCKED WINDOWS ON LINUX] Group A.4: Missing npm CLI fails closed without calling spawnFn or falling back to PATH', async () => {
  const fixture = createMockWindowsToolchainFixture({ includeNpm: false });
  try {
    const binOnPath = path.join(fixture.tmpRoot, 'path-bin');
    fs.mkdirSync(binOnPath, { recursive: true });
    fs.writeFileSync(path.join(binOnPath, 'npm.cmd'), '@echo off\r\n', 'utf-8');

    let spawnCalls = 0;
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: { PATH: binOnPath, Path: binOnPath },
      spawnFn: () => {
        spawnCalls += 1;
        return createMockChild(8201) as unknown as ChildProcess;
      },
    });

    const res = await engine.executeCommand({
      commandId: 'cmd-ga4-missing-npm-01',
      commandKey: 'npm_build',
    });
    assert.equal(res.success, false);
    assert.match(res.error ?? '', /NPM_CLI_RESOLUTION_FAILED/);
    assert.equal(spawnCalls, 0);
    assert.equal(engine.getActiveCommandCount(), 0);
  } finally {
    fixture.cleanup();
  }
});

test('44. [MOCKED WINDOWS ON LINUX] Group A.5: Missing TypeScript CLI fails closed without calling spawnFn or falling back to PATH', async () => {
  const fixture = createMockWindowsToolchainFixture({ includeTscInWorkspace: false });
  try {
    const binOnPath = path.join(fixture.tmpRoot, 'path-bin');
    fs.mkdirSync(binOnPath, { recursive: true });
    fs.writeFileSync(path.join(binOnPath, 'tsc.cmd'), '@echo off\r\n', 'utf-8');

    let spawnCalls = 0;
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: { PATH: binOnPath, Path: binOnPath },
      spawnFn: () => {
        spawnCalls += 1;
        return createMockChild(8202) as unknown as ChildProcess;
      },
    });

    const res = await engine.executeCommand({
      commandId: 'cmd-ga5-missing-tsc-01',
      commandKey: 'tsc_check',
    });
    assert.equal(res.success, false);
    assert.match(res.error ?? '', /TSC_CLI_RESOLUTION_FAILED/);
    assert.equal(spawnCalls, 0);
    assert.equal(engine.getActiveCommandCount(), 0);
  } finally {
    fixture.cleanup();
  }
});

test('45. [MOCKED WINDOWS ON LINUX] Group A.6: Invalid CLI path (directory instead of regular file) is rejected for npm and tsc', async () => {
  const fixture = createMockWindowsToolchainFixture({
    includeNpm: false,
    includeTscInWorkspace: false,
  });
  try {
    // Create directories where npm-cli.js and tsc.js regular files should be
    fs.mkdirSync(path.join(fixture.nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(fixture.wsDir, 'node_modules', 'typescript', 'lib', 'tsc.js'), {
      recursive: true,
    });

    let spawnCalls = 0;
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: {},
      spawnFn: () => {
        spawnCalls += 1;
        return createMockChild(8203) as unknown as ChildProcess;
      },
    });

    const npmRes = await engine.executeCommand({
      commandId: 'cmd-ga6-invalid-npm-01',
      commandKey: 'npm_lint',
    });
    assert.equal(npmRes.success, false);
    assert.match(npmRes.error ?? '', /INVALID_CLI_PATH/);

    const tscRes = await engine.executeCommand({
      commandId: 'cmd-ga6-invalid-tsc-02',
      commandKey: 'tsc_check',
    });
    assert.equal(tscRes.success, false);
    assert.match(tscRes.error ?? '', /INVALID_CLI_PATH/);
    assert.equal(spawnCalls, 0);
  } finally {
    fixture.cleanup();
  }
});

test('46. [MOCKED WINDOWS ON LINUX] Group A.7: Symlink/path escape and broken symlinks in npm-cli.js or tsc.js are rejected', async () => {
  const fixture = createMockWindowsToolchainFixture({
    includeNpm: false,
    includeTscInWorkspace: false,
  });
  const outsideEvil = path.join(fixture.tmpRoot, 'outside-evil.js');
  fs.writeFileSync(outsideEvil, 'console.log("pwned");', 'utf-8');

  try {
    const npmBinDir = path.join(fixture.nodeDir, 'node_modules', 'npm', 'bin');
    fs.mkdirSync(npmBinDir, { recursive: true });
    const tscLibDir = path.join(fixture.wsDir, 'node_modules', 'typescript', 'lib');
    fs.mkdirSync(tscLibDir, { recursive: true });

    let symlinksCreated = false;
    try {
      fs.symlinkSync(outsideEvil, path.join(npmBinDir, 'npm-cli.js'), 'file');
      fs.symlinkSync(outsideEvil, path.join(tscLibDir, 'tsc.js'), 'file');
      symlinksCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow symlink creation
    }

    if (symlinksCreated) {
      let spawnCalls = 0;
      const engine = new SecureExecutionEngine({
        workspaceRoot: fixture.wsDir,
        approvalProvider: makeApprovingProvider(),
        platform: 'win32',
        nodeExecPath: fixture.nodeExeReal,
        env: {},
        spawnFn: () => {
          spawnCalls += 1;
          return createMockChild(8204) as unknown as ChildProcess;
        },
      });

      const npmEscape = await engine.executeCommand({
        commandId: 'cmd-ga7-npm-sym-01',
        commandKey: 'npm_test',
      });
      assert.equal(npmEscape.success, false);
      assert.match(npmEscape.error ?? '', /SYMLINK_ESCAPE_REJECTED/);

      const tscEscape = await engine.executeCommand({
        commandId: 'cmd-ga7-tsc-sym-02',
        commandKey: 'tsc_check',
      });
      assert.equal(tscEscape.success, false);
      assert.match(tscEscape.error ?? '', /SYMLINK_ESCAPE_REJECTED/);

      // Broken symlink on tsc.js
      fs.rmSync(path.join(tscLibDir, 'tsc.js'));
      fs.symlinkSync(path.join(fixture.tmpRoot, 'missing-target.js'), path.join(tscLibDir, 'tsc.js'), 'file');
      const tscBroken = await engine.executeCommand({
        commandId: 'cmd-ga7-tsc-broken-03',
        commandKey: 'tsc_version',
      });
      assert.equal(tscBroken.success, false);
      assert.match(tscBroken.error ?? '', /SYMLINK_ESCAPE_REJECTED/);
      assert.equal(spawnCalls, 0);
    }
  } finally {
    fixture.cleanup();
  }
});

test('47. [MOCKED WINDOWS ON LINUX] Group A.8: User-controlled executable/CLI paths in request or untrusted env vars are rejected or ignored', async () => {
  const fixture = createMockWindowsToolchainFixture();
  try {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: {
        NPM_CLI_JS: '/tmp/evil-npm.js',
        TSC_CLI_JS: '/tmp/evil-tsc.js',
        NODE_EXE: '/bin/sh',
      },
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });

    // Request with injected untrusted fields cannot alter resolved executable/CLI path
    const res = await engine.executeCommand({
      commandId: 'cmd-ga8-req-inject-01',
      commandKey: 'npm_version',
      executable: 'powershell.exe',
      cliPath: 'C:\\evil.js',
      nodeExecPath: 'C:\\evil-node.exe',
    } as unknown as ExecCommandRequest);
    assert.equal(res.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cmd, fixture.nodeExeReal);
    assert.deepEqual(calls[0]?.args, [fixture.npmCliReal!, '--version']);

    // Passing script/path arguments to tsc_check or npm_test is rejected by validator
    const argReject = await engine.executeCommand({
      commandId: 'cmd-ga8-arg-inject-02',
      commandKey: 'tsc_check',
      args: ['C:\\evil.js'],
    });
    assert.equal(argReject.success, false);
    assert.equal(argReject.error, 'DANGEROUS_SHELL_META_REJECTED');

    // Relative nodeExecPath rejected fail-closed
    const relEngine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: 'relative/node.exe',
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });
    const relRes = await relEngine.executeCommand({
      commandId: 'cmd-ga8-rel-node-03',
      commandKey: 'node_version',
    });
    assert.equal(relRes.success, false);
    assert.match(relRes.error ?? '', /TRUSTED_NODE_RESOLUTION_FAILED/);
    assert.equal(calls.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test('48. [MOCKED WINDOWS ON LINUX] Group A.9-A.10: shell: false and approved arguments remain unchanged for npm_lint, npm_build, and tsc_check', async () => {
  const fixture = createMockWindowsToolchainFixture();
  try {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: {},
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });

    await engine.executeCommand({ commandId: 'cmd-ga9-npm-lint-01', commandKey: 'npm_lint' });
    await engine.executeCommand({ commandId: 'cmd-ga9-npm-build-02', commandKey: 'npm_build' });
    await engine.executeCommand({ commandId: 'cmd-ga9-tsc-check-03', commandKey: 'tsc_check' });

    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.options.shell, false);
    assert.equal(calls[0]?.options.windowsHide, true);
    assert.deepEqual(calls[0]?.args, [fixture.npmCliReal!, 'run', 'lint']);

    assert.equal(calls[1]?.options.shell, false);
    assert.deepEqual(calls[1]?.args, [fixture.npmCliReal!, 'run', 'build']);

    assert.equal(calls[2]?.options.shell, false);
    assert.deepEqual(calls[2]?.args, [fixture.tscCliReal!, '--noEmit']);

    const logs = engine.getAuditLogs();
    assert.deepEqual(logs[0]?.args, ['run', 'lint']);
    assert.deepEqual(logs[1]?.args, ['run', 'build']);
    assert.deepEqual(logs[2]?.args, ['--noEmit']);
  } finally {
    fixture.cleanup();
  }
});

test('49. [MOCKED WINDOWS ON LINUX] Group A.11: Workspace working-directory confinement remains enforced for npm and tsc commands', async () => {
  const fixture = createMockWindowsToolchainFixture();
  const subDir = path.join(fixture.wsDir, 'packages', 'web');
  const outsideDir = path.join(fixture.tmpRoot, 'outside-dir');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: {},
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });

    // Valid nested workingDir inside workspace resolves workspace ancestor tsc.js and sets canonical cwd
    const okSub = await engine.executeCommand({
      commandId: 'cmd-ga11-subdir-01',
      commandKey: 'tsc_check',
      workingDir: 'packages/web',
    });
    assert.equal(okSub.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.options.cwd, fs.realpathSync(subDir));
    assert.deepEqual(calls[0]?.args, [fixture.tscCliReal!, '--noEmit']);

    // Outside workingDir is rejected before spawn
    const badOutside = await engine.executeCommand({
      commandId: 'cmd-ga11-outside-02',
      commandKey: 'npm_test',
      workingDir: outsideDir,
    });
    assert.equal(badOutside.success, false);
    assert.equal(badOutside.error, 'WORKING_DIRECTORY_OUTSIDE_WORKSPACE');
    assert.equal(calls.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test('50. [MOCKED WINDOWS ON LINUX] Group A.12: Sanitized child environment strips secrets for npm and tsc executions', async () => {
  const fixture = createMockWindowsToolchainFixture();
  try {
    const calls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];
    const engine = new SecureExecutionEngine({
      workspaceRoot: fixture.wsDir,
      approvalProvider: makeApprovingProvider(),
      platform: 'win32',
      nodeExecPath: fixture.nodeExeReal,
      env: {
        PATH: fixture.nodeDir,
        SystemRoot: 'C:\\Windows',
        GEMINI_API_KEY: 'top-secret-gemini-key',
        EVO_COMPANION_SESSION_SECRET: 'top-secret-session',
        EVO_COMPANION_ADMIN_PASSWORD: 'top-secret-password',
        AWS_SECRET_ACCESS_KEY: 'top-secret-aws',
      },
      spawnFn: makeImmediateSuccessSpawnSpy(calls) as any,
    });

    const npmRes = await engine.executeCommand({
      commandId: 'cmd-ga12-env-npm-01',
      commandKey: 'npm_test',
    });
    const tscRes = await engine.executeCommand({
      commandId: 'cmd-ga12-env-tsc-02',
      commandKey: 'tsc_check',
    });
    assert.equal(npmRes.success, true);
    assert.equal(tscRes.success, true);

    for (const call of calls) {
      const childEnv = call.options.env as NodeJS.ProcessEnv;
      assert.equal(childEnv.GEMINI_API_KEY, undefined);
      assert.equal(childEnv.EVO_COMPANION_SESSION_SECRET, undefined);
      assert.equal(childEnv.EVO_COMPANION_ADMIN_PASSWORD, undefined);
      assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(childEnv.PATH, fixture.nodeDir);
      assert.equal(childEnv.SystemRoot, 'C:\\Windows');
    }
  } finally {
    fixture.cleanup();
  }
});

// ============================================================================
// Remediation 04 — Group B: Windows taskkill Resolution
// ============================================================================

async function runMockedWinTaskkillCancellation(options: {
  env: NodeJS.ProcessEnv;
  taskkillSpawnFn?: (cmd: string, args: readonly string[], opts: Record<string, unknown>) => ChildProcess;
}) {
  const child = createMockChild(9100);
  child.kill = (sig) => {
    child.killCalls.push(sig);
    queueMicrotask(() => {
      child.exitCode = 1;
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
    });
    return true;
  };

  let taskkillSpawnCount = 0;
  const taskkillCalls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> = [];

  const engine = new SecureExecutionEngine({
    workspaceRoot,
    approvalProvider: makeApprovingProvider(),
    platform: 'win32',
    env: options.env,
    killGraceMs: 120,
    spawnFn: () => child as unknown as ChildProcess,
    taskkillSpawnFn: (cmd, args, opts) => {
      taskkillSpawnCount += 1;
      taskkillCalls.push({
        cmd,
        args: [...args],
        options: { ...opts },
      });
      if (options.taskkillSpawnFn) {
        return options.taskkillSpawnFn(cmd, args, opts as Record<string, unknown>);
      }
      const killer = createMockChild(9950);
      queueMicrotask(() => {
        killer.emit('close', 0, null);
        child.exitCode = 1;
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      });
      return killer as unknown as ChildProcess;
    },
  });

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 15);
  const res = await engine.executeCommand(
    { commandId: `cmd-gb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, commandKey: 'node_version', timeoutMs: 2_000 },
    ac.signal,
  );

  return { res, child, engine, taskkillSpawnCount, taskkillCalls };
}

test('51. [MOCKED WINDOWS ON LINUX] Group B.1 & B.7-B.8: Valid SystemRoot resolves canonical System32/taskkill.exe with shell: false and separated args', async () => {
  const winSys = createMockWindowsSystemRoot();
  try {
    const { res, taskkillSpawnCount, taskkillCalls, engine } = await runMockedWinTaskkillCancellation({
      env: { SystemRoot: winSys.systemRoot },
    });
    assert.equal(res.success, false);
    assert.equal(res.error, 'USER_CANCELLATION');
    assert.equal(taskkillSpawnCount, 1);
    assert.equal(taskkillCalls[0]?.cmd, winSys.taskkillPath);
    assert.deepEqual(taskkillCalls[0]?.args, ['/PID', '9100', '/T', '/F']);
    assert.equal(taskkillCalls[0]?.options.shell, false);
    assert.equal(taskkillCalls[0]?.options.windowsHide, true);
    assert.equal(engine.getActiveCommandCount(), 0);
  } finally {
    winSys.cleanup();
  }
});

test('52. [MOCKED WINDOWS ON LINUX] Group B.2: Missing or empty SystemRoot fails closed with TERMINATION_FAILED without calling taskkillSpawnFn', async () => {
  for (const envCase of [{}, { SystemRoot: '' }, { SYSTEMROOT: '   ' }] as NodeJS.ProcessEnv[]) {
    const { res, child, engine, taskkillSpawnCount } = await runMockedWinTaskkillCancellation({
      env: envCase,
    });
    assert.equal(res.success, false);
    assert.equal(res.error, 'TERMINATION_FAILED');
    assert.match(res.stderr, /WINDOWS_TASKKILL_INVALID_SYSTEMROOT/);
    assert.equal(taskkillSpawnCount, 0);
    assert.deepEqual(child.killCalls, ['SIGKILL']);
    assert.equal(engine.getActiveCommandCount(), 0);
  }
});

test('53. [MOCKED WINDOWS ON LINUX] Group B.3: Missing taskkill.exe or non-file/symlink-escape taskkill.exe under SystemRoot fails closed', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-gb3-missing-tk-'));
  const sysRoot = path.join(tmpRoot, 'Windows');
  const sys32 = path.join(sysRoot, 'System32');
  const outsideExe = path.join(tmpRoot, 'outside-taskkill.exe');
  fs.mkdirSync(sys32, { recursive: true });
  fs.writeFileSync(outsideExe, 'evil', 'utf-8');

  try {
    // Case A: taskkill.exe missing
    const resMissing = await runMockedWinTaskkillCancellation({
      env: { SystemRoot: sysRoot },
    });
    assert.equal(resMissing.res.error, 'TERMINATION_FAILED');
    assert.match(resMissing.res.stderr, /WINDOWS_TASKKILL_NOT_FOUND/);
    assert.equal(resMissing.taskkillSpawnCount, 0);

    // Case B: taskkill.exe is a directory instead of a regular file
    const tkPath = path.join(sys32, 'taskkill.exe');
    fs.mkdirSync(tkPath);
    const resDir = await runMockedWinTaskkillCancellation({
      env: { SystemRoot: sysRoot },
    });
    assert.equal(resDir.res.error, 'TERMINATION_FAILED');
    assert.match(resDir.res.stderr, /WINDOWS_TASKKILL_INVALID_PATH/);
    assert.equal(resDir.taskkillSpawnCount, 0);
    fs.rmdirSync(tkPath);

    // Case C: taskkill.exe is a symlink escaping System32
    let symCreated = false;
    try {
      fs.symlinkSync(outsideExe, tkPath, 'file');
      symCreated = true;
    } catch {
      // Skip if unprivileged Windows forbids symlink
    }
    if (symCreated) {
      const resSym = await runMockedWinTaskkillCancellation({
        env: { SystemRoot: sysRoot },
      });
      assert.equal(resSym.res.error, 'TERMINATION_FAILED');
      assert.match(resSym.res.stderr, /WINDOWS_TASKKILL_SYMLINK_ESCAPE/);
      assert.equal(resSym.taskkillSpawnCount, 0);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('54. [MOCKED WINDOWS ON LINUX] Group B.4: Relative SystemRoot paths are rejected and never invoke taskkillSpawnFn', async () => {
  for (const relPath of ['Windows', './Windows', '..\\Windows', 'C:Windows']) {
    const { res, taskkillSpawnCount, child } = await runMockedWinTaskkillCancellation({
      env: { SystemRoot: relPath },
    });
    assert.equal(res.success, false);
    assert.equal(res.error, 'TERMINATION_FAILED');
    assert.match(res.stderr, /WINDOWS_TASKKILL_INVALID_SYSTEMROOT/);
    assert.equal(taskkillSpawnCount, 0);
    assert.deepEqual(child.killCalls, ['SIGKILL']);
  }
});

test('55. [MOCKED WINDOWS ON LINUX] Group B.5: Invalid SystemRoot paths (nonexistent, file, UNC, traversal, conflicting casing, unsafe chars) are rejected', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-gb5-bad-sysroot-'));
  const regularFile = path.join(tmpRoot, 'not-a-dir');
  fs.writeFileSync(regularFile, 'x', 'utf-8');

  try {
    const badEnvs: NodeJS.ProcessEnv[] = [
      { SystemRoot: path.join(tmpRoot, 'does-not-exist') },
      { SystemRoot: regularFile },
      { SystemRoot: '\\\\fileserver\\Windows' },
      { SystemRoot: '//fileserver/Windows' },
      { SystemRoot: `${tmpRoot}/../Windows` },
      { SystemRoot: `${tmpRoot};calc.exe` },
      { SystemRoot: '/tmp/winA', SYSTEMROOT: '/tmp/winB' },
    ];

    for (const badEnv of badEnvs) {
      const { res, taskkillSpawnCount, child } = await runMockedWinTaskkillCancellation({
        env: badEnv,
      });
      assert.equal(res.success, false);
      assert.equal(res.error, 'TERMINATION_FAILED');
      assert.equal(taskkillSpawnCount, 0);
      assert.deepEqual(child.killCalls, ['SIGKILL']);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('56. [MOCKED WINDOWS ON LINUX] Group B.6: PATH fallback is never used even when PATH contains an executable taskkill binary', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-gb6-no-path-fallback-'));
  const fakePathDir = path.join(tmpRoot, 'path-bin');
  const emptySysRoot = path.join(tmpRoot, 'EmptyWindows');
  fs.mkdirSync(fakePathDir, { recursive: true });
  fs.mkdirSync(emptySysRoot, { recursive: true });
  fs.writeFileSync(path.join(fakePathDir, 'taskkill'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(fakePathDir, 'taskkill.exe'), 'fake', { mode: 0o755 });

  try {
    const { res, taskkillSpawnCount, child } = await runMockedWinTaskkillCancellation({
      env: {
        PATH: fakePathDir,
        Path: fakePathDir,
        SystemRoot: emptySysRoot,
      },
    });
    assert.equal(res.success, false);
    assert.equal(res.error, 'TERMINATION_FAILED');
    assert.equal(taskkillSpawnCount, 0);
    assert.deepEqual(child.killCalls, ['SIGKILL']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('57. [MOCKED WINDOWS ON LINUX] Group B.9: Async error event and sync throw from resolved taskkill.exe still fail closed with fallback SIGKILL', async () => {
  const winSys = createMockWindowsSystemRoot();
  try {
    const asyncErr = await runMockedWinTaskkillCancellation({
      env: { SystemRoot: winSys.systemRoot },
      taskkillSpawnFn: () => {
        const killer = createMockChild(undefined);
        setTimeout(() => {
          killer.emit('error', new Error('spawn EPERM'));
        }, 10);
        return killer as unknown as ChildProcess;
      },
    });
    assert.equal(asyncErr.res.error, 'TERMINATION_FAILED');
    assert.match(asyncErr.res.stderr, /spawn EPERM/);
    assert.deepEqual(asyncErr.child.killCalls, ['SIGKILL']);

    const syncThrow = await runMockedWinTaskkillCancellation({
      env: { SystemRoot: winSys.systemRoot },
      taskkillSpawnFn: () => {
        throw new Error('EACCES denied');
      },
    });
    assert.equal(syncThrow.res.error, 'TERMINATION_FAILED');
    assert.match(syncThrow.res.stderr, /EACCES denied/);
    assert.deepEqual(syncThrow.child.killCalls, ['SIGKILL']);
  } finally {
    winSys.cleanup();
  }
});

test('58. [MOCKED WINDOWS ON LINUX] Group B.10: Timeout on hanging resolved taskkill.exe kills taskkill child, runs fallback SIGKILL, and settles as TERMINATION_FAILED', async () => {
  const winSys = createMockWindowsSystemRoot();
  const keepAlive = setInterval(() => {}, 50);
  try {
    let killerRef: MockChildHandle | null = null;
    const { res, child, engine, taskkillSpawnCount } = await runMockedWinTaskkillCancellation({
      env: { SystemRoot: winSys.systemRoot },
      taskkillSpawnFn: () => {
        const killer = createMockChild(9999);
        killerRef = killer;
        // Never emits exit/close -> triggers taskkill timeout after killGraceMs (120ms)
        return killer as unknown as ChildProcess;
      },
    });

    assert.equal(taskkillSpawnCount, 1);
    assert.equal(res.success, false);
    assert.equal(res.error, 'TERMINATION_FAILED');
    assert.match(res.stderr, /taskkill timed out/);
    assert.deepEqual(killerRef!.killCalls, ['SIGKILL']);
    assert.deepEqual(child.killCalls, ['SIGKILL']);
    assert.equal(engine.getActiveCommandCount(), 0);
  } finally {
    clearInterval(keepAlive);
    winSys.cleanup();
  }
});

