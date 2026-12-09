import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryRunStore, NativeKernel, emptyUsage, reduceVerification, sealCandidate } from '../dist/index.mjs';
import { finishCheckpoint } from '../dist/verification.mjs';
import { SqliteRunStore } from '@kingsoftcloud/agentkit-harness-node/native/sqlite-store';
import { projectBalancedActionRecovery } from '@kingsoftcloud/agentkit-harness-node/native/engine-runtime';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

// A pure-reasoning cutoff of a cascade Run opens a repair phase. On the StarFlow balanced endpoint every
// request of that phase is sent without thinking until the required check passes on the workspace
// revision in front of the model. A patch, a read, a repeat of the check and a restart do not end it.
const finish = () => ({ kind: 'final_candidate', text: 'Done', toolCalls: [], usage: emptyUsage() });
const read = callId => call('read_workspace_file', callId);
const call = (name, callId = name) => ({ ...finish(), kind: 'tool_calls', text: '', toolCalls: [{ callId, name, arguments: {} }] });
const edit = callId => ({ ...call('edit_workspace_file', callId), toolCalls: [{ callId, name: 'edit_workspace_file', arguments: { path: 'module.js' } }] });
const cutoff = () => ({ ...finish(), kind: 'output_limit', text: '', textCommitVersion: 'provider-finished-text/v1',
  outputBoundary: 'no-visible-output/v1', usageReported: true, usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192 } });
const truncatedArguments = () => ({ ...cutoff(), outputBoundary: 'tool-call/v1',
  usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8021 } });
const rateLimit = () => ({ ...finish(), kind: 'provider_retryable_error', failureKind: 'rate_limit', retryAfterMs: 5000 });
const cascade = { enabled: () => true, returnsToDefault: () => false, async select() { return null; } };
const verifierRef = 'engine.workspace-command-receipt';
const objective = 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`';
const passedCheck = item => ({ id: item.id, status: 'passed', verifierId: verifierRef, verifierVersion: '1',
  verificationMethod: 'deterministic', safeSummary: 'Current command status', evidenceRefs: ['receipt'] });

async function run(t, script, { passAfter = 1, restart = false, cascade: wired = cascade, declaredCheck = true } = {}) {
  const check = acceptance({ verifierRef });
  const { config, snapshot } = fixture({
    contract: { objective: declaredCheck ? objective : 'Fix module.js.\nDelivery: workspace and acceptance receipt', acceptance: [check] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    outputRecoveryPolicy: 'response-boundary/v9',
    tools: ['read_workspace_file', 'edit_workspace_file', 'run_command'].map(name => tool({ name,
      readOnly: name === 'read_workspace_file', concurrentSafe: false,
      ...(name === 'run_command' ? { workspaceChangePolicy: 'observed-command/v1' } : {}) })),
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1', enabled: true, pruneToolResults: true,
      triggerRatio: 0.72, targetRatio: 0.45, summaryMaxTokens: 1000, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2 },
    limits: { maxModelCalls: 12, verificationIdleToolCalls: 1 },
  });
  const requests = [], edits = [], receipts = [], failures = [], executed = [];
  let revision = 0;
  const directory = restart ? mkdtempSync(join(tmpdir(), 'reasoning-off-phase-')) : null;
  let store = directory ? new SqliteRunStore(join(directory, 'run.sqlite')) : new MemoryRunStore();
  t.after(() => { store.close?.(); if (directory) rmSync(directory, { recursive: true, force: true }); });
  const ports = {
    workspace: { async observe() { return { status: 'ok', revision: 'v' + revision, changedPaths: [] }; } },
    context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1', countRequest: async () => 20, countText: async () => 10 } },
    tools: { async execute({ call: request }) {
      executed.push(request.callId);
      if (request.name === 'read_workspace_file') return { status: 'ok',
        content: { ok: true, path: 'module.js', partial: false, truncated: false, content: 'module.exports = 1;' } };
      if (request.callId === 'refused') return { status: 'error', content: { error_type: 'exact_content_mismatch' } };
      if (request.name === 'edit_workspace_file') { edits.push(request.callId); revision++;
        return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['module.js'] }; }
      assert.equal(request.name, 'run_command');
      assert.equal(request.arguments.command, 'npm test');
      assert.ok(!receipts.includes(revision), 'the check runs once per workspace revision');
      receipts.push(revision);
      const passed = revision >= passAfter;
      return { status: 'ok', workspaceChangedPaths: [], workspaceChangeObservation: { contract: 'agentkit.workspace-change-observation/v1',
        status: 'captured', reason: null, revision: 'v' + revision },
        content: { ok: true, task_id: 'task-' + revision, command: 'npm test', backend: 'sandbox/local_process',
          status: passed ? 'completed' : 'failed', exit_code: passed ? 0 : 1, evidence_incomplete: false } };
    } },
    model: { async generate(request) {
      requests.push(request);
      failures.push(request.messages.findLast(message => message.kind === 'verification_observation')?.content ?? '');
      const step = script[requests.length - 1];
      assert.ok(step, 'No further model request is expected');
      return typeof step === 'function' ? step(request) : step;
    } },
    verification: { async verify(request) {
      const status = receipts.includes(revision) ? revision >= passAfter ? 'passed' : 'failed' : 'not_run';
      const record = store.load(scope, 'run');
      const commandKey = record.receipts.findLast(receipt => receipt.result.results?.some(result => result.content?.backend === 'sandbox/local_process'))?.operationKey;
      const evidence = record.events.find(event => event.kind === 'effect.settled' && event.payload.operationKey === commandKey);
      return verificationReport(request, { status: status === 'passed' ? 'passed' : status === 'failed' ? 'failed' : 'unverified',
        workspaceDependency: 'required', checks: [{ ...passedCheck(check), status, repairable: status !== 'passed',
          evidenceRefs: status === 'not_run' || !evidence ? ['receipt'] : [evidence.eventId] }] });
    } },
  };
  const options = { store, owner: 'reasoning-off-phase', digest, ports,
    ...(wired ? { routingTakeover: wired } : {}) };
  let kernel = new NativeKernel(options);
  kernel.start(snapshot, config);
  let waiting = null, waitingReceipts = null;
  if (restart) {
    waiting = await kernel.runUntilIdle(scope, 'run', { waitForRetry: false });
    waitingReceipts = receipts.slice();
    store.close();
    store = new SqliteRunStore(join(directory, 'run.sqlite'));
    kernel = new NativeKernel({ ...options, store, now: () => Date.now() + 60000 });
    kernel.attach(scope, 'run', config);
  }
  const result = await kernel.runUntilIdle(scope, 'run');
  return { requests, result, edits, receipts, failures, executed, waiting, waitingReceipts };
}

test('a reasoning cutoff keeps thinking off through a failed check until the current revision passes', async t => {
  const { requests, result, edits, receipts, failures } = await run(t,
    [read('source'), cutoff(), read('again'), edit('refused'), edit('first'), edit('second')], { passAfter: 2 });
  // The refused write, the read and the first patch all stay in the phase.
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry), [undefined, undefined, true, true, true, true]);
  assert.deepEqual(edits, ['first', 'second']);
  // The second patch is requested with the failure of the revision the first patch produced.
  assert.match(failures[5], /"status":"failed"/);
  // Every revision is checked once; a refused write or a repeat does not run the check again.
  assert.deepEqual(receipts, [0, 1, 2]);
  assert.equal(result.outcome, 'verified');
  assert.equal(result.context.reasoningOffGoalRevision, undefined);
  assert.equal(requests.length, 6);
});

test('a pass ends the phase only when its receipt names the revision in front of the model', () => {
  const item = acceptance({ verifierRef });
  const { config, snapshot } = fixture({ outputRecoveryPolicy: 'response-boundary/v9', tools: ['run_command'].map(name => tool({ name })),
    contract: { objective, acceptance: [item] }, hostVerification: { verifierRef, verifierVersion: '1',
      bindingDigest: 'sha256:' + 'a'.repeat(64), evidenceTools: ['run_command'], contextSourceId: null } });
  const phase = { ...snapshot, workspaceRevision: 'v2', workspaceObservationStatus: 'captured',
    context: { ...snapshot.context, reasoningOffGoalRevision: snapshot.goalRevision } };
  const report = candidate => verificationReport({ candidate, contract: config.contract }, { status: 'passed', workspaceDependency: 'required', checks: [passedCheck(item)] });
  const checkpointCandidate = revision => ({ candidateId: 'checkpoint', purpose: 'checkpoint', text: '', goalRevision: phase.goalRevision, workspaceRevision: revision });
  const checkpoint = revision => ({ ...phase, candidate: checkpointCandidate(revision), verification: report(checkpointCandidate(revision)) });
  // A pass reported for an older revision keeps the phase open.
  assert.equal(finishCheckpoint(checkpoint('v1'), config).context.reasoningOffGoalRevision, phase.goalRevision);
  assert.equal(finishCheckpoint(checkpoint('v2'), config).context.reasoningOffGoalRevision, undefined);
  const candidate = sealCandidate({ candidateId: 'final', text: 'Done', goalRevision: phase.goalRevision, workspaceRevision: 'v2' }, phase, config, digest);
  const delivery = revision => reduceVerification({ ...phase, candidate }, report({ ...candidate, workspaceRevision: revision }), config, digest);
  assert.equal(delivery('v1').outcome, 'unverified');
  assert.equal(delivery('v1').context, undefined);
  assert.equal(phase.context.reasoningOffGoalRevision, phase.goalRevision);
  assert.equal(delivery('v2').outcome, 'verified');
  assert.equal(delivery('v2').context.reasoningOffGoalRevision, undefined);
});

test('a rate-limit refusal and a restart keep the phase and run no check twice', async t => {
  const { requests, result, edits, receipts, waiting, waitingReceipts } = await run(t,
    [read('source'), cutoff(), read('again'), edit('first'), rateLimit(), edit('second')],
    { passAfter: 2, restart: true });
  assert.ok(waiting.retryNotBefore > Date.now());
  assert.deepEqual(waitingReceipts, [0, 1]);
  const result2 = result;
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry), [undefined, undefined, true, true, true, true]);
  assert.deepEqual(edits, ['first', 'second']);
  // The refused request is sent again for the same revision; its check is not repeated.
  assert.deepEqual(receipts, [0, 1, 2]);
  assert.equal(result2.outcome, 'verified');
  assert.equal(result2.context.reasoningOffGoalRevision, undefined);
  assert.equal(requests.length, 6);
});

test('truncated tool arguments inside the phase execute nothing and keep the phase', async t => {
  const { requests, result, edits, receipts, executed } = await run(t,
    [read('source'), cutoff(), read('again'), truncatedArguments(), edit('first')]);
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry), [undefined, undefined, true, true, true]);
  assert.deepEqual(executed.filter(callId => !callId.startsWith('acceptance-')), ['source', 'first']);
  assert.equal(executed.filter(callId => callId.startsWith('acceptance-')).length, 2);
  assert.deepEqual(edits, ['first']);
  assert.deepEqual(receipts, [0, 1]);
  assert.equal(result.outcome, 'verified');
  assert.equal(result.context.reasoningOffGoalRevision, undefined);
});

test('a Run outside the cascade keeps the single retry without thinking', async t => {
  const { requests, result } = await run(t,
    [read('source'), cutoff(), read('again'), edit('first'), edit('second')], { passAfter: 2, cascade: null });
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry), [undefined, undefined, true, undefined, undefined]);
  assert.equal(result.outcome, 'verified');
});

test('a task without a declared check has no phase', async t => {
  const { requests } = await run(t, [read('source'), cutoff(), read('again'), edit('first'), finish()],
    { declaredCheck: false });
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry), [undefined, undefined, undefined, undefined, undefined]);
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
  // The fixed model, the takeover model, finalization and an explicit switch are left alone.
  const fixed = { name: 'deepseek', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1' };
  const flagged = { ...request, reasoningCutoffRetry: true };
  assert.equal(projectBalancedActionRecovery(flagged, fixed), flagged);
  assert.equal(projectBalancedActionRecovery({ ...flagged, routingModel: 'glm-5.4' }, model).profile.thinkingMode, undefined);
  assert.equal(projectBalancedActionRecovery({ ...flagged, finalizationOnly: true }, model).profile.thinkingMode, undefined);
  assert.equal(projectBalancedActionRecovery({ ...flagged, profile: { ...request.profile, thinkingMode: 'enabled' } }, model).profile.thinkingMode, 'enabled');
});
