import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRunStore, NativeKernel, emptyUsage } from '../dist/index.mjs';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

const verifierRef = 'engine.workspace-command-receipt';
const command = 'node --test smoke.test.cjs';

// The parity candidate round that ended unverified on a workspace the independent verifier
// accepted. The model ran the declared command itself with an environment override, which
// cannot serve as acceptance evidence, and ran it the same way again when asked.
test('a final answer that twice lacks a valid receipt of the declared command is checked by the Harness itself', async () => {
  const objective = ['Repair the evaluator.', 'Delivery: workspace and acceptance receipt',
    'Acceptance command: `' + command + '`'].join('\n\n');
  const { config, snapshot } = fixture({
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1' },
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1', enabled: true,
      triggerRatio: .8, targetRatio: .45, summaryMaxTokens: 100, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 1, maxSummaryRetries: 1 },
    limits: { maxWallMs: 720_000, finalizationReserveWallMs: 30_000, maxModelCalls: 32, maxRepairs: 3 },
    tools: [tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false }),
      tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
  });
  const checks = (status) => [{ id: config.contract.acceptance[0].id, verifierId: verifierRef, verifierVersion: '1',
    status, verificationMethod: 'deterministic', repairable: status !== 'passed',
    safeSummary: status === 'passed' ? 'Test passed' : 'No receipt of the acceptance command matches the current workspace.',
    evidenceRefs: [status === 'passed' ? 'check' : 'workspace-revision:current'] }];
  let clock = 0, edits = 0, modelCalls = 0;
  const commands = [];
  const store = new MemoryRunStore();
  const kernel = new NativeKernel({ store, digest, owner: 'acceptance-owned', monotonicNow: () => clock, ports: {
    context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1',
      async countText({ text }) { return Math.ceil(text.length / 4); },
      async countRequest({ messages }) {
        return 100 + Math.ceil(messages.reduce((total, message) => total + (message.content?.length ?? 0), 0) / 4);
      } } },
    workspace: { async observe() { return { status: 'ok', revision: 'v' + (1 + edits), changedPaths: [] }; } },
    model: { async generate(request) {
      if (request.purpose === 'compaction')
        return { kind: 'final_candidate', text: 'Repair and check.', toolCalls: [], usage: emptyUsage() };
      modelCalls++;
      clock += 1_000;
      const call = (name, callId, args) => ({ kind: 'tool_calls', text: '', usage: emptyUsage(),
        toolCalls: [{ name, callId, arguments: args }] });
      if (modelCalls === 1) return call('edit_workspace_file', 'edit', { path: 'module.js', old_text: 'return 4;', new_text: 'return 5;' });
      // The model's own runs of the declared command carry an environment override.
      if (modelCalls === 2 || modelCalls === 4)
        return call('run_command', 'model-check-' + modelCalls, { command, env: { OMP_NUM_THREADS: '1' } });
      return { kind: 'final_candidate', text: 'Done', toolCalls: [], usage: emptyUsage() };
    } },
    tools: { async execute({ call }) {
      if (call.name === 'edit_workspace_file') {
        edits++;
        return { status: 'ok', content: 'Changed', workspaceChangedPaths: [call.arguments.path] };
      }
      commands.push(call.arguments);
      return { status: 'ok', content: { command, exit_code: 0, backend: 'sandbox/local_process',
        evidence_incomplete: false, stdout: 'ok 1 - smoke' } };
    } },
    verification: { async verify(request) {
      // Only the exact command, without additions, is a receipt of the required check.
      const valid = commands.some(args => Object.keys(args).join() === 'command');
      return verificationReport(request, { status: valid ? 'passed' : 'unverified', workspaceDependency: 'required',
        reason: valid ? 'acceptance_command_passed' : 'acceptance_command_not_observed',
        failureFingerprint: valid ? 'passed' : 'not-observed', checks: checks(valid ? 'passed' : 'not_run') });
    } },
  } });
  kernel.start(snapshot, config);
  const result = await kernel.runUntilIdle(scope, 'run');
  const events = store.events(scope, 'run');
  assert.equal(result.outcome, 'verified', JSON.stringify({ reason: result.reason, modelCalls, commands }));
  assert.equal(result.phase, 'completed');
  assert.equal(modelCalls, 5, 'the model is not asked a third time');
  assert.equal(commands.length, 3);
  assert.deepEqual(commands.map(args => Object.keys(args).sort()), [['command', 'env'], ['command', 'env'], ['command']]);
  assert.equal(events.filter(event => event.kind === 'verification.command_scheduled').length, 1);
  assert.ok(events.some(event => event.kind === 'verification.workspace_delivery'));
});

test('the Harness does not run the declared command for a repeated failed check or without tool room', async () => {
  for (const scenario of ['failed-check', 'no-tool-room']) {
    const objective = ['Repair the evaluator.', 'Delivery: workspace and acceptance receipt',
      'Acceptance command: `' + command + '`'].join('\n\n');
    const { config, snapshot } = fixture({
      hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
        evidenceTools: ['run_command'], contextSourceId: null },
      outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
      profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1' },
      contract: { objective, acceptance: [acceptance({ verifierRef })] },
      contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1', enabled: true,
        triggerRatio: .8, targetRatio: .45, summaryMaxTokens: 100, maxCompactions: null,
        maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 1, maxSummaryRetries: 1 },
      limits: { maxWallMs: 720_000, finalizationReserveWallMs: 30_000, maxModelCalls: 32, maxRepairs: 3,
        ...(scenario === 'no-tool-room' ? { maxToolCalls: 2 } : {}) },
      tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
    });
    let clock = 0, modelCalls = 0;
    const commands = [];
    const store = new MemoryRunStore();
    const kernel = new NativeKernel({ store, digest, owner: 'acceptance-owned', monotonicNow: () => clock, ports: {
      context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1',
        async countText({ text }) { return Math.ceil(text.length / 4); },
        async countRequest({ messages }) {
          return 100 + Math.ceil(messages.reduce((total, message) => total + (message.content?.length ?? 0), 0) / 4);
        } } },
      workspace: { async observe() { return { status: 'ok', revision: 'v1', changedPaths: [] }; } },
      model: { async generate() {
        modelCalls++;
        clock += 1_000;
        if (modelCalls === 1 || modelCalls === 3)
          return { kind: 'tool_calls', text: '', usage: emptyUsage(),
            toolCalls: [{ name: 'run_command', callId: 'model-check-' + modelCalls, arguments: { command, env: { OMP_NUM_THREADS: '1' } } }] };
        return { kind: 'final_candidate', text: 'Done', toolCalls: [], usage: emptyUsage() };
      } },
      tools: { async execute({ call }) {
        commands.push(call.arguments);
        return { status: 'ok', content: { command, exit_code: 1, backend: 'sandbox/local_process',
          evidence_incomplete: false, stdout: 'not ok 1 - smoke' } };
      } },
      verification: { async verify(request) {
        const valid = commands.some(args => Object.keys(args).join() === 'command');
        const status = !valid ? 'not_run' : 'failed';
        return verificationReport(request, { status: valid ? 'failed' : 'unverified', workspaceDependency: 'required',
          reason: valid ? 'acceptance_command_failed' : 'acceptance_command_not_observed', failureFingerprint: 'fingerprint-' + status,
          checks: [{ id: config.contract.acceptance[0].id, verifierId: verifierRef, verifierVersion: '1', status,
            verificationMethod: 'deterministic', repairable: true, safeSummary: 'status ' + status, evidenceRefs: ['workspace-revision:current'] }] });
      } },
    } });
    kernel.start(snapshot, config);
    const result = await kernel.runUntilIdle(scope, 'run');
    const scheduled = store.events(scope, 'run').filter(event => event.kind === 'verification.command_scheduled').length;
    if (scenario === 'no-tool-room') {
      // Both tool calls were spent by the model's own runs, so nothing can be scheduled.
      assert.equal(scheduled, 0);
      assert.ok(commands.every(args => Object.keys(args).join() === 'command,env'));
    } else {
      // The one Harness run found a real failure, which is repair feedback and not a
      // missing receipt, so nothing is scheduled a second time.
      assert.equal(scheduled, 1);
      assert.equal(result.outcome, 'unverified');
    }
  }
});
