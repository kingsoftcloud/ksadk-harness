import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRunStore, NativeKernel, emptyUsage } from '../dist/index.mjs';
import { projectBalancedActionRecovery } from '@kingsoftcloud/agentkit-harness-node/native/engine-runtime';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

// A pure-reasoning cutoff opens a repair phase. On the StarFlow balanced endpoint every request of
// that phase is sent without thinking until a patch is written; a read or a tool call alone does not
// turn thinking back on. The endpoint switch itself is the one the adapter already applies.
const finish = () => ({ kind: 'final_candidate', text: 'Done', toolCalls: [], usage: emptyUsage() });
const call = (name, callId = name) => ({ ...finish(), kind: 'tool_calls', text: '', toolCalls: [{ callId, name, arguments: {} }] });
const cutoff = () => ({ ...finish(), kind: 'output_limit', text: '', textCommitVersion: 'provider-finished-text/v1',
  outputBoundary: 'no-visible-output/v1', usageReported: true, usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192 } });

async function run(t, script, { passAfter = 1 } = {}) {
  const verifierRef = 'engine.workspace-command-receipt', check = acceptance({ verifierRef });
  const { config, snapshot } = fixture({
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [check] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    outputRecoveryPolicy: 'response-boundary/v9',
    tools: ['read_workspace_file', 'edit_workspace_file', 'run_command'].map(name => tool({ name,
      readOnly: name === 'read_workspace_file', concurrentSafe: false })),
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1', enabled: true, pruneToolResults: true,
      triggerRatio: 0.72, targetRatio: 0.45, summaryMaxTokens: 1000, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2 },
    limits: { maxModelCalls: 12, verificationIdleToolCalls: 1 },
  });
  const requests = [], edits = [];
  let checks = 0;
  const store = new MemoryRunStore();
  t.after(() => store.close?.());
  const kernel = new NativeKernel({ store, owner: 'reasoning-off-phase', digest, ports: {
    workspace: { async observe() { return { status: 'ok', revision: 'v' + edits.length, changedPaths: [] }; } },
    context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1', countRequest: async () => 20, countText: async () => 10 } },
    tools: { async execute({ call: request }) {
      if (request.name === 'read_workspace_file') return { status: 'ok',
        content: { ok: true, path: 'module.js', partial: false, truncated: false, content: 'module.exports = 1;' } };
      if (request.callId === 'refused') return { status: 'error', content: { error_type: 'exact_content_mismatch' } };
      if (request.name === 'edit_workspace_file') { edits.push(request.callId); return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['module.js'] }; }
      assert.equal(request.arguments.command, 'npm test');
      checks++;
      return { status: 'ok', content: { backend: 'sandbox/local_process', evidence_incomplete: false, exit_code: edits.length >= passAfter ? 0 : 1 } };
    } },
    model: { async generate(request) {
      requests.push(request);
      const step = script[requests.length - 1];
      assert.ok(step, 'No further model request is expected');
      return typeof step === 'function' ? step(request) : step;
    } },
    verification: { async verify(request) {
      const status = checks ? edits.length >= passAfter ? 'passed' : 'failed' : 'not_run';
      return verificationReport(request, { status: status === 'passed' ? 'passed' : status === 'failed' ? 'failed' : 'unverified',
        workspaceDependency: 'required', checks: [{ id: check.id, status, verifierId: verifierRef, verifierVersion: '1',
          verificationMethod: 'deterministic', repairable: status !== 'passed', safeSummary: 'Current command status', evidenceRefs: ['receipt'] }] });
    } },
  } });
  kernel.start(snapshot, config);
  const result = await kernel.runUntilIdle(scope, 'run');
  return { requests, result, edits, checks };
}

test('thinking stays off for the repair phase after a reasoning cutoff until a patch is written', async t => {
  const { requests, result, edits } = await run(t, [call('read_workspace_file'), cutoff(), call('read_workspace_file'),
    call('read_workspace_file'), call('edit_workspace_file', 'patch')]);
  // The request that carries the patch is still inside the phase; the write ends it.
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry), [undefined, undefined, true, true, true]);
  assert.deepEqual(result.context.reasoningOffGoalRevision, undefined);
  assert.equal(requests.length, 5);
  assert.equal(result.outcome, 'verified');
  assert.deepEqual(edits, ['patch']);
});

test('a refused write does not end the phase; the patch that follows ends it', async t => {
  // The check still fails after the first patch, so a second repair follows. It starts with thinking on.
  const edit = callId => ({ ...call('edit_workspace_file'), toolCalls: [{ callId, name: 'edit_workspace_file', arguments: { path: 'module.js' } }] });
  const { requests, result, edits } = await run(t, [call('read_workspace_file'), cutoff(), call('read_workspace_file'),
    edit('refused'), edit('first'), edit('second')], { passAfter: 2 });
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry), [undefined, undefined, true, true, true, undefined]);
  assert.deepEqual(edits, ['first', 'second']);
  assert.equal(result.outcome, 'verified');
});

test('the balanced endpoint turns thinking off for each request of the phase and for no other', () => {
  const model = { name: 'auto', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/agentkit/models/routemind-balanced%3Aglm-5.4%7Cep-1/v1' };
  const request = { profile: { profileId: 'p', providerFamily: 'openai-chat', reasoningEffort: 'low' }, tools: [], messages: [] };
  for (const flags of [{ reasoningCutoffRetry: true }, { advisedRepairRetry: true }, {}]) {
    const projected = projectBalancedActionRecovery({ ...request, ...flags }, model);
    const off = !!(flags.reasoningCutoffRetry || flags.advisedRepairRetry);
    assert.equal(projected.profile.thinkingMode, off ? 'disabled' : undefined);
    assert.equal(projected.profile.reasoningEffort, off ? undefined : 'low');
  }
  assert.equal(projectBalancedActionRecovery({ ...request, reasoningCutoffRetry: true, routingModel: 'glm-5.4' }, model).profile.thinkingMode, undefined);
  assert.equal(projectBalancedActionRecovery({ ...request, reasoningCutoffRetry: true, finalizationOnly: true }, model).profile.thinkingMode, undefined);
});
