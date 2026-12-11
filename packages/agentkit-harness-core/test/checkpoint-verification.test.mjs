import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { MemoryRunStore, NativeKernel, advertisedTools, modelToolCatalog, reduceModel, reduceTools, checkpointCandidate, emptyUsage, hookResult, observeAcceptanceTiming, observeAcceptanceTimeout, acceptanceTimedOut, finishCheckpoint, pendingAcceptanceTool, plan, reduceVerification, sealCandidate } from '../dist/index.mjs';
import { routingConfiguration } from '../dist/execution-routing-takeover.mjs';
import { acceptanceReceiptToReuse, boundedAcceptanceRun } from '../dist/acceptance-receipt-reuse.mjs';
import { transition } from '../dist/transitions.mjs';
import { SqliteRunStore } from '@kingsoftcloud/agentkit-harness-node/native/sqlite-store';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

const finish = () => ({ kind: 'final_candidate', text: 'Done', toolCalls: [], usage: emptyUsage() });
const call = name => ({ ...finish(), kind: 'tool_calls', text: '', toolCalls: [{ callId: name, name, arguments: {} }] });
const stopHook = { hookId: 'stop', sourceRef: 'host://stop', bindingDigest: `sha256:${'a'.repeat(64)}`,
  executionPolicyDigest: `sha256:${'b'.repeat(64)}`, readOnly: true, events: ['Stop'], timeoutMs: 100,
  maxInputBytes: 64000, maxOutputBytes: 64000, failureMode: 'block' };

test('a denied diagnostic redirects only the bound executor and preserves host acceptance', () => {
  const verifierRef = 'engine.workspace-command-receipt', verifierVersion = '3';
  const hostVerification = { verifierRef, verifierVersion, bindingDigest: 'sha256:' + 'a'.repeat(64),
    evidenceTools: ['run_command'], contextSourceId: null, executorCommand: 'npm test', executorTarget: 'module.js',
    executorInitialEvidence: 'declared-scope/v1' };
  const parent = fixture().snapshot;
  const binding = { contract: 'agentkit.native-child-owner/v1', deliveryMode: 'foreground', parent,
    parentOperationKey: 'delegate', parentToolCallId: 'delegate-1', parentExecutionFence: 1,
    childRequestDigest: digest('executor'), role: 'routemind-executor', maxModelCalls: 5, maxToolCalls: 10 };
  const diagnostic = { callId: 'diagnostic', name: 'run_command', arguments: { command: 'python3 diagnostic.py' } };
  const result = { status: 'error', content: { ok: false, error_type: 'policy_denied' } };
  const options = { hostVerification, contract: { objective: 'Repair module.js.', acceptance: [acceptance({ verifierRef, verifierVersion })] },
    outputRecoveryPolicy: 'response-boundary/v9', limits: { maxModelCalls: 5, maxToolCalls: 10 },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false }), tool({ name: 'read_workspace_file' }),
      tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false })] };
  for (const childOwnerBinding of [binding, undefined]) {
    const { config, snapshot } = fixture({ ...options, childOwnerBinding });
    const current = { ...snapshot, pendingTools: [diagnostic] };
    const changes = reduceTools(current, [result], [diagnostic], { operationKey: 'diagnose' }, config, digest);
    const next = { ...current, ...changes, phase: 'preparing_context' };
    assert.equal(modelToolCatalog(next, config).some(tool => tool.name === 'run_command'), !childOwnerBinding);
    assert.ok(modelToolCatalog(next, config).some(tool => tool.name === 'edit_workspace_file'));
    if (!childOwnerBinding) continue;
    assert.match(next.messages.at(-1).content, /host will run the declared acceptance command/);
    const repeat = { ...finish(), kind: 'tool_calls', text: '', toolCalls: [{ ...diagnostic, callId: 'repeat' }] };
    assert.deepEqual(reduceModel({ ...next, usage: { ...next.usage, modelCalls: 1 } }, repeat, config, 0, 0, digest).pendingTools, []);
    const afterEdit = { ...next, workspaceRevision: 'edited', verification: { status: 'unverified',
      contractRevision: config.contract.revision, workspaceDependency: 'required', workspaceRevision: 'edited',
      checks: [{ verifierId: verifierRef, repairable: true, status: 'not_run', evidenceRefs: ['new-revision'] }] } };
    assert.deepEqual(pendingAcceptanceTool(afterEdit, config, digest)?.arguments, { command: 'npm test' });
  }
});

test('a denied diagnostic focuses a fixed-model repair on the current failed workspace check', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const objective = 'Repair module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`';
  const { config, snapshot } = fixture({
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    outputRecoveryPolicy: 'response-boundary/v9',
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false }),
      tool({ name: 'read_workspace_file' }), tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false })],
  });
  const diagnostic = { callId: 'denied', name: 'run_command', arguments: { command: 'node diagnostic.cjs' } };
  const read = { callId: 'allowed', name: 'read_workspace_file', arguments: { path: 'module.js' } };
  const denied = { status: 'error', content: { code: 'approval_unavailable', executed: false } };
  const current = { ...snapshot, workspaceRevision: 'checked', workspaceObservationStatus: 'captured',
    checkpointWorkspaceRevision: 'checked', verification: { status: 'failed', workspaceDependency: 'required',
      workspaceRevision: 'checked', contractRevision: config.contract.revision,
      checks: [{ status: 'failed', repairable: true, verifierId: verifierRef, verificationMethod: 'deterministic',
        evidenceRefs: ['existing-check'] }] }, pendingTools: [diagnostic, read] };
  const reduce = (state, action, result) => ({ ...state,
    ...reduceTools(state, [result], [action], { operationKey: action.callId }, config, digest) });
  const afterDenial = reduce(current, diagnostic, denied);
  assert.equal(afterDenial.messages.at(-1).role, 'tool');
  const next = reduce(afterDenial, read, { status: 'ok', content: 'export default 1;' });
  assert.deepEqual(next.messages.slice(-3).map(message => message.role), ['tool', 'tool', 'user']);
  assert.match(next.messages.at(-1).content, /host will run the declared acceptance command/);
  assert.equal(next.verification, current.verification);
  const tools = modelToolCatalog(next, config);
  assert.deepEqual(tools.map(definition => definition.name), ['edit_workspace_file', 'read_workspace_file']);
  assert.deepEqual(tools[0].parameters.properties.path.enum, ['module.js']);
  assert.ok(modelToolCatalog({ ...next, workspaceRevision: 'another-revision' }, config)
    .some(definition => definition.name === 'run_command'));
  for (const [state, action, outcome] of [
    [current, { ...diagnostic, arguments: { command: 'npm test 2>&1' } }, denied],
    [{ ...current, verification: null }, diagnostic, denied],
    [current, diagnostic, { ...denied, content: { ...denied.content, executed: true } }],
  ]) {
    const unmodified = reduce({ ...state, pendingTools: [action] }, action, outcome);
    assert.ok(modelToolCatalog(unmodified, config).some(definition => definition.name === 'run_command'));
  }
});

test('an executor with a denied diagnostic preserves time for its scoped edit and check', async () => {
  const verifierRef = 'engine.workspace-command-receipt', verifierVersion = '3';
  const check = acceptance({ verifierRef, verifierVersion });
  const parent = fixture().snapshot;
  const { config, snapshot } = fixture({
    childOwnerBinding: { contract: 'agentkit.native-child-owner/v1', deliveryMode: 'foreground', parent,
      parentOperationKey: 'delegate', parentToolCallId: 'delegate-1', parentExecutionFence: 1,
      childRequestDigest: digest('executor'), role: 'routemind-executor', maxModelCalls: 5, maxToolCalls: 10 },
    hostVerification: { verifierRef, verifierVersion, bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, executorCommand: 'npm test', executorTarget: 'module.js',
      executorInitialEvidence: 'declared-scope/v1' },
    contract: { objective: 'Repair module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [check] },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    profile: { ...fixture().config.profile, providerFamily: 'openai-chat' },
    limits: { maxWallMs: 120_000, finalizationReserveWallMs: 0, maxModelCalls: 5, maxToolCalls: 10 },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false }),
      tool({ name: 'read_workspace_file' }), tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false })],
  });
  const denied = { callId: 'diagnostic', name: 'run_command', arguments: { command: 'node diagnostic.cjs' } };
  const before = { ...snapshot, activeElapsedMs: 60_000, usage: { ...snapshot.usage, modelCalls: 1 },
    workspaceRevision: 'v0', workspaceObservationStatus: 'captured', checkpointWorkspaceRevision: 'v0',
    verification: { status: 'failed', contractRevision: config.contract.revision, workspaceDependency: 'required',
      workspaceRevision: 'v0', checks: [{ id: check.id, status: 'failed', repairable: true, verifierId: verifierRef,
        verifierVersion, verificationMethod: 'deterministic', evidenceRefs: ['preflight-receipt'] }] }, pendingTools: [denied] };
  const receipt = { status: 'error', content: { ok: false, error_type: 'policy_denied' } };
  const admitted = { ...before, ...reduceTools(before, [receipt], [denied], { operationKey: 'denied' }, config, digest),
    phase: 'preparing_context' };
  const store = new MemoryRunStore();
  store.create(config, snapshot);
  const fixtureLease = store.acquire(scope, 'run', 'earlier-executor', 0, 1000);
  store.commit(scope, 'run', fixtureLease, 1, snapshot.revision, transition(snapshot, admitted, []));
  store.release(scope, 'run', fixtureLease);
  let elapsed = 0, requests = 0, revision = 0;
  const checked = [0];
  const kernel = new NativeKernel({ store, owner: 'executor-repair-after-denial', digest, monotonicNow: () => elapsed, ports: {
    workspace: { async observe() { return { status: 'ok', revision: 'v' + revision, changedPaths: [] }; } },
    model: { async generate(request) {
      assert.ok(!request.tools.some(definition => definition.name === 'run_command'));
      if (++requests === 1) {
        assert.equal(request.reasoningOnlyWindowMs, 20_000);
        elapsed += request.reasoningOnlyWindowMs;
        return { ...finish(), kind: 'output_limit', text: '', textCommitVersion: 'provider-finished-text/v1',
          outputBoundary: 'no-visible-output/v1', usageReported: false, reasoningOutputObserved: 'provider-thinking/v1',
          failureDiagnostic: { contract: 'model-failure-diagnostic/v1', protocol: 'openai-chat',
            phase: 'stream', code: 'reasoning_window_elapsed' } };
      }
      assert.equal(request.reasoningOnlyWindowMs, undefined);
      const edit = request.tools.find(definition => definition.name === 'edit_workspace_file');
      assert.deepEqual(edit.parameters.properties.path.enum, ['module.js']);
      return { ...call('edit_workspace_file'),
        toolCalls: [{ callId: 'repaired', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
    } },
    tools: { async execute({ call: action }) {
      if (action.name === 'edit_workspace_file') {
        revision++;
        return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['module.js'] };
      }
      assert.deepEqual(action.arguments, { command: 'npm test' });
      assert.ok(!checked.includes(revision));
      checked.push(revision);
      return { status: 'ok', content: { backend: 'sandbox/local_process', exit_code: 0, evidence_incomplete: false } };
    } },
    verification: { workspaceAcceptance: () => 'ready', async verify(request) {
      const status = checked.includes(revision) ? 'passed' : 'not_run';
      return verificationReport(request, { status: status === 'not_run' ? 'unverified' : status, workspaceDependency: 'required',
        checks: [{ id: check.id, status, verifierId: verifierRef, verifierVersion, verificationMethod: 'deterministic',
          repairable: status === 'not_run', safeSummary: 'Current check', evidenceRefs: ['revision-' + revision] }] });
    } },
  } });
  const result = await kernel.runUntilIdle(scope, 'run');
  assert.equal(result.outcome, 'verified', result.reason);
  assert.equal(requests, 2);
  assert.deepEqual(checked, [0, 1]);
});

test('automatic acceptance budgets use two distinct, confirmed revisions of the declared command', () => {
  const verifierRef = 'engine.workspace-command-receipt', check = acceptance({ verifierRef });
  const { config, snapshot } = fixture({
    contract: { objective: 'Repair module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [check] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    limits: { maxWallMs: 240_000, finalizationReserveWallMs: 30_000 },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false, workspaceChangePolicy: 'observed-command/v1',
      parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } },
        required: ['command'], additionalProperties: false } })],
  });
  const action = { callId: 'check', name: 'run_command', arguments: { command: 'npm test' } };
  const observe = (context, revision, elapsed, overrides = {}) => {
    const result = { status: 'ok', content: { backend: 'sandbox/local_process', command: 'npm test', status: 'failed',
      evidence_incomplete: false, exit_code: 1 }, workspaceChangedPaths: [],
      workspaceChangeObservation: { status: 'captured', revision }, ...overrides };
    const changes = {};
    observeAcceptanceTiming({ ...snapshot, context, workspaceRevision: revision }, config, changes, [action], [result], elapsed, digest);
    return changes.context ?? context;
  };
  const pending = (context, activeElapsedMs = 99_453, messages = snapshot.messages) => pendingAcceptanceTool({
    ...snapshot, context, activeElapsedMs, messages, workspaceRevision: 'candidate',
    verification: { contractRevision: config.contract.revision, workspaceRevision: 'candidate', workspaceDependency: 'required',
      checks: [{ status: 'not_run', repairable: true, verifierId: verifierRef, evidenceRefs: ['workspace-revision:candidate'] }] },
  }, config, digest);
  const first = observe(snapshot.context, 'initial', 340);
  const repeated = observe(first, 'initial', 790);
  assert.deepEqual(pending(repeated).arguments, { command: 'npm test' });
  assert.equal(observe(repeated, 'second', 402, { status: 'uncertain' }), repeated);
  const second = observe(repeated, 'second', 402);
  const bounded = pending(second);
  assert.deepEqual(bounded.arguments, { command: 'npm test', timeout: 30 });
  assert.equal(bounded.callId, pending(snapshot.context).callId);
  assert.deepEqual(pending(second, 200_000).arguments, { command: 'npm test' });
  assert.equal(pending(second, 100_000, [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [bounded] }]), null);
});

test('the declared check run by the model itself gets the time the host allows its own run of it', () => {
  const verifierRef = 'engine.workspace-command-receipt', command = 'npm test';
  const options = limits => ({
    contract: { objective: 'Repair module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    limits,
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false, workspaceChangePolicy: 'observed-command/v1',
      parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout: { type: 'integer' } },
        required: ['command'], additionalProperties: false } })],
  });
  const { config, snapshot } = fixture(options({ maxWallMs: 240_000, finalizationReserveWallMs: 30_000 }));
  const timing = { goalRevision: snapshot.goalRevision, commandDigest: digest(command), comparableRevisions: 2,
    lastWorkspaceRevision: 'v1', maxElapsedMs: 402 };
  const compared = { ...snapshot, context: { ...snapshot.context, workspaceAcceptanceTiming: timing },
    executionRoutingTakeover: { active: { budgetRunId: snapshot.runId } } };
  const own = (arguments_, state = compared, definition = config.tools[0]) => boundedAcceptanceRun(state, config, definition,
    { callId: 'own', name: 'run_command', arguments: arguments_ }, digest);
  const bounded = timeout => ({ call: { callId: 'own', name: 'run_command', arguments: { command, timeout } }, timeout });
  // A longer time, and no time at all, are both the host's time for the check.
  assert.deepEqual(own({ command, timeout: 900 }), bounded(30));
  assert.deepEqual(own({ command }), bounded(30));
  assert.deepEqual(own({ command, cwd: '.', timeout: 900 }), { call: { callId: 'own', name: 'run_command', arguments: { command, cwd: '.', timeout: 30 } }, timeout: 30 });
  // A shorter time is the model's own, and the call is then the one the model made.
  assert.deepEqual(own({ command, timeout: 5 }), { call: { callId: 'own', name: 'run_command', arguments: { command, timeout: 5 } }, timeout: null });
  assert.deepEqual(own({ command, timeout: 30 }), { call: { callId: 'own', name: 'run_command', arguments: { command, timeout: 30 } }, timeout: null });
  // Another command, another argument, a check of one revision only, a Run without a wall limit or a Run
  // without a bounded takeover is not bounded: the model keeps the time it asked for.
  assert.equal(own({ command: 'npm run build', timeout: 900 }).timeout, null);
  assert.equal(own({ command, env: {}, timeout: 900 }).timeout, null);
  assert.equal(own({ command, timeout: 900 }, { ...snapshot, context: { ...snapshot.context,
    workspaceAcceptanceTiming: { ...timing, comparableRevisions: 1 } } }).timeout, null);
  assert.equal(own({ command, timeout: 900 }, snapshot).timeout, null);
  assert.deepEqual(own({ command, timeout: 900 }, { ...compared, executionRoutingTakeover: undefined }),
    { call: { callId: 'own', name: 'run_command', arguments: { command, timeout: 900 } }, timeout: null });
  assert.deepEqual(own({ command }, { ...compared, executionRoutingTakeover: { active: { budgetRunId: 'another-run' } } }),
    { call: { callId: 'own', name: 'run_command', arguments: { command } }, timeout: null });
  assert.equal(own({ command, timeout: 900 }, compared, { ...config.tools[0], workspaceChangePolicy: undefined }).timeout, null);
  const withoutWall = fixture(options({ maxWallMs: null, finalizationReserveWallMs: 30_000 }));
  assert.equal(boundedAcceptanceRun({ ...withoutWall.snapshot, context: { ...withoutWall.snapshot.context, workspaceAcceptanceTiming:
    { ...timing, goalRevision: withoutWall.snapshot.goalRevision } } }, withoutWall.config, withoutWall.config.tools[0],
  { callId: 'own', name: 'run_command', arguments: { command, timeout: 900 } }, digest).timeout, null);
  // A tool that takes no timeout keeps the call the model made.
  const plain = tool({ name: 'run_command', readOnly: false, concurrentSafe: false, workspaceChangePolicy: 'observed-command/v1',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false } });
  const made = { callId: 'own', name: 'run_command', arguments: { command } };
  assert.deepEqual(boundedAcceptanceRun(compared, config, plain, made, digest), { call: made, timeout: null });
});

for (const [takeover, time] of [['a bounded takeover', 30], ['no takeover', 900]]) {
test('a declared check that hangs when the model runs it is ended at the time of the host in a Run with ' + takeover + ' and the Run goes on', async t => {
  const verifierRef = 'engine.workspace-command-receipt', command = 'npm test', workspace = '/workspace';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
    limits: { maxWallMs: 240_000, finalizationReserveWallMs: 30_000 },
    modelSurface: { contract: 'bound-model-surface/v1',
      environment: { workspaceRoot: workspace, cwd: workspace, platform: 'linux', date: '2026-12-06',
        commandCwd: workspace, commandBackend: 'local_process', environmentNames: [], supportsImages: false } },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false, workspaceChangePolicy: 'observed-command/v1',
      parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout: { type: 'integer' } },
        required: ['command'], additionalProperties: false } })],
  });
  // The host has timed the check on two revisions of this Run. The bound is the host's for the Run of a
  // bounded takeover only: a Run without one keeps the time the model asked for.
  const started = { ...snapshot, context: { ...snapshot.context, workspaceAcceptanceTiming: { goalRevision: snapshot.goalRevision,
    commandDigest: digest(command), comparableRevisions: 2, lastWorkspaceRevision: 'v0', maxElapsedMs: 400 } },
    ...(takeover === 'a bounded takeover' ? { executionRoutingTakeover: { active: { budgetRunId: snapshot.runId } } } : {}) };
  const dispatched = [];
  let modelCalls = 0;
  const ports = {
    workspace: { async observe() { return { status: 'ok', revision: 'v0', changedPaths: [], reason: null }; } },
    tools: { async execute({ call }) {
      dispatched.push(call.arguments);
      // The check hangs: it ends when the time given to it is over.
      return { status: 'ok', content: { ok: true, task_id: 'task-own', command, backend: 'sandbox/local_process',
        status: 'timed_out', exit_code: 124, evidence_incomplete: false, process_timeout_seconds: call.arguments.timeout,
        instruction: 'The command is terminal and there is no more retained output at these cursors.' },
        workspaceChangedPaths: [], workspaceChangeObservation: { contract: 'agentkit.workspace-change-observation/v1',
          status: 'captured', reason: null, revision: 'v0' } };
    } },
    model: { async generate(request) {
      modelCalls++;
      if (modelCalls > 1) {
        const receipt = JSON.parse(request.messages.find(message => message.role === 'tool' && message.callId === 'own').content);
        assert.equal(receipt.exit_code, 124);
        // The receipt of a run the host ended says how long the host allows the command.
        if (takeover === 'a bounded takeover') assert.match(receipt.instruction, /at most 30 seconds/);
        else assert.doesNotMatch(receipt.instruction, /at most 30 seconds/);
        return { ...finish(), kind: 'provider_terminal_error', failureKind: 'policy' };
      }
      return { kind: 'tool_calls', text: '', usage: emptyUsage(), toolCalls: [{ name: 'run_command', callId: 'own',
        arguments: { command, cwd: '.', timeout: 900 } }] };
    } },
    verification: { async verify(request) {
      return verificationReport(request, { status: 'failed', reason: 'required_test_failed', workspaceDependency: 'required',
        failureFingerprint: 'required_test_failed',
        checks: [{ id: 'test', status: 'failed', verifierId: verifierRef, verifierVersion: '1',
          verificationMethod: 'deterministic', evidenceRefs: ['revision-v0'], repairable: true, safeSummary: 'One required test failed.' }] });
    } },
  };
  const store = new MemoryRunStore();
  t.after(() => store.close?.());
  store.create(config, snapshot);
  const lease = store.acquire(scope, 'run', 'host', 0, 1000);
  store.commit(scope, 'run', lease, 1, snapshot.revision, transition(snapshot, started, []));
  store.release(scope, 'run', lease);
  const kernel = new NativeKernel({ store, owner: 'host', digest, ports });
  kernel.start(snapshot, config);
  await kernel.runUntilIdle(scope, 'run');
  assert.deepEqual(dispatched, [{ command, cwd: '.', timeout: time }]);
  assert.equal(modelCalls, 2);
});
}

test('a declared check that did not end in the time the host allows is not run again on the same content by a bounded takeover', () => {
  // On the parser checkpoint a change of the takeover model kept the check from ending. The verifier
  // reports a run that did not end as not observed, and the host ran the check again on the same
  // content at the final answer and waited as long as before.
  const verifierRef = 'engine.workspace-command-receipt', command = 'npm test';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Repair module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    limits: { maxWallMs: 240_000, finalizationReserveWallMs: 30_000 },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false, workspaceChangePolicy: 'observed-command/v1',
      parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } },
        required: ['command'], additionalProperties: false } })],
  });
  const action = { callId: 'acceptance-1', name: 'run_command', arguments: { command } };
  const timedOut = (revision, overrides = {}) => ({ status: 'ok', content: { backend: 'sandbox/local_process', command,
    status: 'timed_out', evidence_incomplete: false, exit_code: 124, process_timeout_seconds: 30 }, workspaceChangedPaths: [],
    workspaceChangeObservation: { contract: 'agentkit.workspace-change-observation/v1', status: 'captured', reason: null, revision }, ...overrides });
  const takeover = { active: { budgetRunId: snapshot.runId } };
  const state = { ...snapshot, workspaceRevision: 'v2', checkpointWorkspaceRevision: 'v2', workspaceObservationStatus: 'captured',
    executionRoutingTakeover: takeover,
    verification: { contractRevision: config.contract.revision, workspaceRevision: 'v2', workspaceDependency: 'required', status: 'unverified',
      reason: 'acceptance_command_not_observed', checks: [{ id: 'test', status: 'not_run', repairable: true, verifierId: verifierRef,
        verifierVersion: '1', verificationMethod: 'deterministic', evidenceRefs: ['revision-v2'], safeSummary: 'Not observed.' }] } };
  const pending = current => pendingAcceptanceTool({ ...current, activeElapsedMs: 100_000 }, config, digest);
  // A revision without a result gets its run of the check.
  assert.deepEqual(pending(state).arguments, { command });
  const changes = {};
  observeAcceptanceTimeout(state, config, changes, [action], [timedOut('v2')]);
  assert.deepEqual(changes.context.workspaceAcceptanceTimeout, { goalRevision: snapshot.goalRevision, command,
    callId: 'acceptance-1', revision: 'v2', seconds: 30 });
  const marked = { ...state, context: changes.context };
  assert.deepEqual(acceptanceTimedOut(marked, config), { callId: 'acceptance-1', seconds: 30 });
  // The same content is not given that time again.
  assert.equal(pending(marked), null);
  // Outside a bounded takeover the check is scheduled as before, no mark is made for a run that did not
  // end, and the model keeps the instruction it had.
  assert.deepEqual(pending({ ...marked, executionRoutingTakeover: undefined }).arguments, { command });
  const outside = {};
  observeAcceptanceTimeout({ ...state, executionRoutingTakeover: undefined }, config, outside, [action], [timedOut('v2')]);
  assert.equal(outside.context, undefined);
  assert.doesNotMatch(JSON.parse(finishCheckpoint({ ...marked, executionRoutingTakeover: undefined,
    candidate: { purpose: 'checkpoint' } }, config).messages.at(-1).content).instruction, /did not end within/);
  // Another command, or another goal, ends the mark.
  assert.equal(acceptanceTimedOut({ ...marked, context: { ...marked.context, workspaceAcceptanceTimeout: { ...marked.context.workspaceAcceptanceTimeout,
    goalRevision: marked.goalRevision + 1 } } }, config), undefined);
  // The model is told what happened and what to do.
  const observation = finishCheckpoint({ ...marked, candidate: { purpose: 'checkpoint' } }, config);
  const note = JSON.parse(observation.messages.at(-1).content);
  // Where the verifier reports the check as failed, its repair instruction stands.
  const failed = { ...marked, verification: { ...marked.verification, status: 'failed',
    checks: [{ ...marked.verification.checks[0], status: 'failed' }] } };
  assert.match(JSON.parse(finishCheckpoint({ ...failed, candidate: { purpose: 'checkpoint' } }, config).messages.at(-1).content).instruction,
    /The required check failed on the current workspace/);
  assert.match(note.instruction, /did not end within the 30 seconds the host allows/);
  assert.match(note.instruction, /the host does not run the check again on the same content/);
  // A run of another command that changes the workspace ends the mark.
  const repaired = {};
  observeAcceptanceTimeout(marked, config, repaired, [{ callId: 'edit', name: 'edit_workspace_file', arguments: {} }],
    [{ status: 'ok', content: 'Changed', workspaceChangedPaths: ['module.js'] }]);
  assert.equal(repaired.context.workspaceAcceptanceTimeout, undefined);
  assert.deepEqual(pending({ ...marked, context: repaired.context }).arguments, { command });
  // A result that does not change the workspace leaves the mark.
  const read = {};
  observeAcceptanceTimeout(marked, config, read, [{ callId: 'read', name: 'read_workspace_file', arguments: {} }],
    [{ status: 'ok', content: 'text', workspaceChangedPaths: [] }]);
  assert.equal(read.context, undefined);
  // A run of the check that ends on that content ends the mark too.
  const ended = {};
  observeAcceptanceTimeout(marked, config, ended, [action], [{ ...timedOut('v2'), content: { ...timedOut('v2').content,
    status: 'failed', exit_code: 1 } }]);
  assert.equal(ended.context.workspaceAcceptanceTimeout, undefined);
});

test('a later run of the declared check on content that went back to a revision with a settled result reuses that result, whatever time the earlier run was given', async () => {
  // On the parser checkpoint the original model, back at its task after a takeover without an action,
  // undid its last change. The host then ran the declared check again on content that had a settled
  // result: the earlier run had been given fifteen minutes and the run of the host thirty seconds.
  const verifierRef = 'engine.workspace-command-receipt', command = 'npm test', workspace = '/workspace';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    modelSurface: { contract: 'bound-model-surface/v1',
      environment: { workspaceRoot: workspace, cwd: workspace, platform: 'linux', date: '2026-12-06',
        commandCwd: workspace, commandBackend: 'local_process', environmentNames: [], supportsImages: false } },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false, workspaceChangePolicy: 'observed-command/v1',
      parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } },
        required: ['command'], additionalProperties: false } })] });
  const store = new MemoryRunStore(), executed = [];
  let modelCalls = 0, revision = 'v0';
  const observation = () => ({ contract: 'agentkit.workspace-change-observation/v1', status: 'captured', reason: null, revision });
  const kernel = new NativeKernel({ store, owner: 'test', digest, ports: {
    workspace: { async observe() { return { status: 'ok', revision, changedPaths: [], reason: null }; } },
    tools: { async execute({ call }) {
      const declared = call.arguments.command === command;
      executed.push(call.callId + '@' + revision);
      return { status: 'ok', content: { ok: true, task_id: 'task-' + call.callId, command: call.arguments.command, backend: 'sandbox/local_process',
        status: 'failed', exit_code: 1, evidence_incomplete: false }, workspaceChangedPaths: declared ? [] : ['module.js'],
        workspaceChangeObservation: observation() };
    } },
    model: { async generate(request) {
      modelCalls++;
      const reused = request.messages.find(message => message.role === 'tool' && message.name === 'run_command'
        && message.content.includes('workspace_acceptance_receipt_reused'));
      if (reused || modelCalls > 6) {
        // The run asked for with the time of the host was answered with the result recorded for that content.
        assert.equal(reused.callId, 'bounded');
        assert.equal(JSON.parse(reused.content).original_task_id, 'task-original');
        return { ...finish(), kind: 'provider_terminal_error', failureKind: 'policy' };
      }
      const script = [['original', command, 900], ['change', 'python fix.py'], ['revert', 'git checkout -- module.js'], ['bounded', command, 30]];
      const [callId, issued, timeout] = script[modelCalls - 1] ?? ['again-' + modelCalls, command, 30];
      if (issued !== command) revision = callId === 'revert' ? 'v0' : 'v1';
      return { kind: 'tool_calls', text: '', usage: emptyUsage(), toolCalls: [{ name: 'run_command', callId,
        arguments: { command: issued, ...(issued === command ? { timeout } : {}) } }] };
    } },
    verification: { async verify(request) {
      const current = store.load(scope, 'run');
      const key = current.receipts.findLast(receipt => receipt.result.results?.some(result => result.content?.backend === 'sandbox/local_process'))?.operationKey;
      const evidence = current.events.find(event => event.kind === 'effect.settled' && event.payload.operationKey === key);
      assert.ok(evidence);
      return verificationReport(request, { status: 'failed', reason: 'required_test_failed', workspaceDependency: 'required',
        failureFingerprint: 'required_test_failed',
        checks: [{ id: 'test', status: 'failed', verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
          evidenceRefs: [evidence.eventId], repairable: true, safeSummary: 'One required test failed.' }] });
    } } } });
  kernel.start(snapshot, config);
  await kernel.runUntilIdle(scope, 'run');
  assert.equal(modelCalls, 5);
  // The declared check ran once for the first content. The later run on it, asked for with another
  // time, was answered with the first result.
  assert.deepEqual(executed, ['original@v0', 'change@v1', 'revert@v0']);
  // The run the host schedules for a revision without a result takes the same answer.
  const record = store.load(scope, 'run');
  assert.equal(record.snapshot.workspaceRevision, 'v0');
  const host = { callId: 'acceptance-host', name: 'run_command', arguments: { command } };
  assert.equal(JSON.stringify(acceptanceReceiptToReuse(record, host, command, digest)?.content.exit_code), '1');
});

test('checkpoint boundaries require changed work, model room and a current workspace revision', () => {
  const { config, snapshot } = fixture({ limits: { verificationIdleToolCalls: 4 } });
  const current = { ...snapshot, phase: 'preparing_context', workspaceRevision: 'v2', workspaceDirtySinceCheckpoint: true,
    lastWorkspaceMutationToolCall: 1, usage: { ...snapshot.usage, toolCalls: 5 } };
  assert.equal(checkpointCandidate(current, config, digest).purpose, 'checkpoint');
  for (const change of [{ workspaceDirtySinceCheckpoint: false }, { checkpointWorkspaceRevision: 'v2' },
    { workspaceRevision: null }, { browserReobservationRefs: [{}] }, { lastWorkspaceMutationToolCall: 2 }, { usage: { ...current.usage, toolCalls: 0 } }]) {
    assert.equal(checkpointCandidate({ ...current, ...change }, config, digest), null);
  }
  const exhausted = fixture({ limits: { maxModelCalls: 3, verificationReserveModelCalls: 2 } }).config;
  assert.ok(checkpointCandidate({ ...current, usage: { ...current.usage, modelCalls: 1 } }, exhausted, digest));
  assert.equal(checkpointCandidate({ ...current, usage: { ...current.usage, modelCalls: 2 },
    descendantUsage: { ...current.descendantUsage, modelCalls: 1 } }, exhausted, digest), null);
});

test('a new workspace test receipt can checkpoint before delivery artifacts are declared', () => {
  const { config, snapshot } = fixture();
  const verifierRef = 'engine.workspace-command-receipt';
  const bound = { ...config, deliveryScopePolicy: 'answer-artifacts/v2',
    hostVerification: { verifierRef, verifierVersion: '2' } };
  const testCall = { callId: 'suite', name: 'run_command', arguments: { command: 'npm test' } };
  const receipt = { role: 'tool', callId: 'suite', name: 'run_command', toolOutcome: 'ok',
    content: JSON.stringify({ backend: 'sandbox/local_process', evidence_incomplete: false, exit_code: 0 }) };
  const state = { ...snapshot, workspaceRevision: 'v2', usage: { ...snapshot.usage, toolCalls: 1 } };
  const withReceipt = (args, result = receipt) => ({ ...state, messages: [
    { role: 'assistant', content: '', toolCalls: [{ ...testCall, arguments: args }] }, result,
  ] });
  const current = withReceipt(testCall.arguments);
  assert.equal(checkpointCandidate(current, bound, digest).purpose, 'checkpoint');
  const otherCall = { callId: 'other', name: 'run_command', arguments: { command: 'node -v' } };
  const batch = { ...current, usage: { ...current.usage, toolCalls: 2 }, messages: [
    { ...current.messages[0], toolCalls: [{ ...testCall, arguments: { ...testCall.arguments, cwd: '/workspace' } }, otherCall] },
    receipt, { ...receipt, callId: 'other' },
  ] };
  assert.equal(checkpointCandidate(batch, bound, digest).purpose, 'checkpoint');
  assert.equal(checkpointCandidate({ ...current, verificationToolCalls: 1 }, bound, digest), null);
  assert.equal(checkpointCandidate(current, { ...bound, hostVerification: { verifierRef, verifierVersion: '1' } }, digest), null);
  assert.equal(checkpointCandidate(withReceipt({ command: 'npm test | tail' }), bound, digest), null);
  assert.equal(checkpointCandidate(withReceipt(testCall.arguments, { ...receipt, toolOutcome: 'uncertain' }), bound, digest), null);
});

for (const scenario of ['same revision', 'external change', 'different timeout', 'unconfirmed revision', 'run that did not end']) {
  test(`acceptance receipt after restart: ${scenario}`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'native-acceptance-reuse-')), filename = join(directory, 'runs.sqlite');
    let store = new SqliteRunStore(filename);
    t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
    const verifierRef = 'engine.workspace-command-receipt';
    const command = 'npm test', workspace = '/workspace';
    const { config, snapshot } = fixture({
      outputRecoveryPolicy: 'response-boundary/v9',
      contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
        acceptance: [acceptance({ verifierRef })] },
      hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
        evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
      limits: { verificationIdleToolCalls: 1 },
      modelSurface: { contract: 'bound-model-surface/v1',
        environment: { workspaceRoot: workspace, cwd: workspace, platform: 'linux', date: '2026-12-06',
          commandCwd: workspace, commandBackend: 'local_process', environmentNames: [], supportsImages: false } },
      tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false,
        workspaceChangePolicy: 'observed-command/v1', parameters: { type: 'object', properties: {
          command: { type: 'string' }, cwd: { type: 'string' }, timeout: { type: 'integer' },
        }, required: ['command'], additionalProperties: false } })],
    });
    let modelCalls = 0, revision = 'v0';
    const executed = [];
    const ports = {
      workspace: { async observe() {
        return scenario === 'unconfirmed revision' && modelCalls >= 3 && executed.length === 1
          ? { status: 'unavailable', revision: null, changedPaths: [], reason: 'inventory_unavailable' }
          : { status: 'ok', revision, changedPaths: [], reason: null };
      } },
      tools: { async execute({ call }) {
        executed.push(call.callId);
        const unsettled = scenario === 'run that did not end' && call.callId === 'original';
        return { status: 'ok', content: { ok: true, task_id: 'task-' + call.callId, command,
          backend: 'sandbox/local_process', status: unsettled ? 'timed_out' : 'failed', exit_code: unsettled ? 124 : 1,
          evidence_incomplete: false, ...(unsettled ? { process_timeout_seconds: 30 } : {}) },
          workspaceChangedPaths: [], workspaceChangeObservation: { contract: 'agentkit.workspace-change-observation/v1',
            status: 'captured', reason: null, revision } };
      } },
      model: { async generate(request) {
        modelCalls++;
        if (modelCalls === 2) return { ...finish(), kind: 'provider_retryable_error', failureKind: 'rate_limit', retryAfterMs: 5000 };
        if (modelCalls <= 3) {
          if (modelCalls === 3 && scenario === 'external change') revision = 'v1';
          return { kind: 'tool_calls', text: '', usage: emptyUsage(), toolCalls: [{ name: 'run_command',
            callId: modelCalls === 1 ? 'original' : 'repeat', arguments: { command, cwd: modelCalls === 1 ? workspace : '.',
              ...(modelCalls === 3 && scenario === 'different timeout' ? { timeout: 60 } : {}) } }] };
        }
        const receipt = JSON.parse(request.messages.find(message => message.role === 'tool' && message.callId === 'repeat').content);
        // A result the verifier confirmed for this revision is reused for the same request only. A run
        // that did not end settled nothing and is never reused.
        assert.equal(receipt.code === 'workspace_acceptance_receipt_reused', scenario === 'same revision');
        if (scenario === 'same revision') {
          assert.equal(receipt.original_task_id, 'task-original');
          assert.equal(receipt.executed, false);
          assert.equal(receipt.exit_code, 1);
        }
        return { ...finish(), kind: 'provider_terminal_error', failureKind: 'policy' };
      } },
      verification: { async verify(request) {
        const original = store.load(scope, 'run');
        const commandKey = original.receipts.findLast(receipt => receipt.result.results?.some(result =>
          result.content?.backend === 'sandbox/local_process'))?.operationKey;
        const evidence = original.events.find(event => event.kind === 'effect.settled' && event.payload.operationKey === commandKey);
        assert.ok(evidence);
        return verificationReport(request, { status: 'failed', reason: 'required_test_failed',
          workspaceDependency: 'required', failureFingerprint: 'required_test_failed',
          checks: [{ id: 'test', status: 'failed', verifierId: verifierRef, verifierVersion: '1',
            verificationMethod: 'deterministic', evidenceRefs: [evidence.eventId], repairable: true, safeSummary: 'One required test failed.' }] });
      } },
    };
    let kernel = new NativeKernel({ store, owner: 'first', digest, ports });
    kernel.start(snapshot, config);
    const waiting = await kernel.runUntilIdle(scope, 'run', { waitForRetry: false });
    assert.ok(waiting.retryNotBefore > Date.now());
    assert.equal(waiting.verification.status, 'failed');
    assert.deepEqual(executed, ['original']);
    store.close();
    store = new SqliteRunStore(filename);
    kernel = new NativeKernel({ store, owner: 'reopened', digest, ports, now: () => Date.now() + 60000 });
    kernel.attach(scope, 'run', config);
    await kernel.runUntilIdle(scope, 'run');
    assert.equal(modelCalls, 4);
    assert.deepEqual(executed, scenario === 'same revision' ? ['original'] : ['original', 'repeat']);
  });
}

test('a workspace changed back to an earlier revision reuses the receipt of that revision', async () => {
  // Commands of the model change the workspace twice. The second change puts it back on the
  // revision the first check ran on: the declared command is not run for that revision again.
  const verifierRef = 'engine.workspace-command-receipt', command = 'npm test', workspace = '/workspace';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    modelSurface: { contract: 'bound-model-surface/v1',
      environment: { workspaceRoot: workspace, cwd: workspace, platform: 'linux', date: '2026-12-06',
        commandCwd: workspace, commandBackend: 'local_process', environmentNames: [], supportsImages: false } },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false, workspaceChangePolicy: 'observed-command/v1',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false } })] });
  const store = new MemoryRunStore(), executed = [];
  let modelCalls = 0, revision = 'v0';
  const observation = () => ({ contract: 'agentkit.workspace-change-observation/v1', status: 'captured', reason: null, revision });
  const kernel = new NativeKernel({ store, owner: 'test', digest, ports: {
    workspace: { async observe() { return { status: 'ok', revision, changedPaths: [], reason: null }; } },
    tools: { async execute({ call }) {
      const declared = call.arguments.command === command;
      executed.push(call.callId + '@' + revision);
      return { status: 'ok', content: { ok: true, task_id: 'task-' + call.callId, command: call.arguments.command, backend: 'sandbox/local_process',
        status: 'failed', exit_code: 1, evidence_incomplete: false }, workspaceChangedPaths: declared ? [] : ['module.js'],
        workspaceChangeObservation: observation() };
    } },
    model: { async generate(request) {
      modelCalls++;
      const reused = request.messages.find(message => message.role === 'tool' && message.name === 'run_command'
        && message.content.includes('workspace_acceptance_receipt_reused'));
      if (reused || modelCalls > 8) {
        assert.equal(JSON.parse(reused?.content).original_task_id, 'task-original');
        return { ...finish(), kind: 'provider_terminal_error', failureKind: 'policy' };
      }
      const script = [['original', command], ['change', 'python fix.py'], ['second', command], ['revert', 'git checkout -- module.js']];
      const [callId, issued] = script[modelCalls - 1] ?? ['again-' + modelCalls, command];
      if (issued !== command) revision = callId === 'revert' ? 'v0' : 'v1';
      return { kind: 'tool_calls', text: '', usage: emptyUsage(), toolCalls: [{ name: 'run_command', callId, arguments: { command: issued } }] };
    } },
    verification: { async verify(request) {
      const current = store.load(scope, 'run');
      const key = current.receipts.findLast(receipt => receipt.result.results?.some(result => result.content?.backend === 'sandbox/local_process'))?.operationKey;
      const evidence = current.events.find(event => event.kind === 'effect.settled' && event.payload.operationKey === key);
      assert.ok(evidence);
      return verificationReport(request, { status: 'failed', reason: 'required_test_failed', workspaceDependency: 'required',
        failureFingerprint: 'required_test_failed',
        checks: [{ id: 'test', status: 'failed', verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
          evidenceRefs: [evidence.eventId], repairable: true, safeSummary: 'One required test failed.' }] });
    } } } });
  kernel.start(snapshot, config);
  await kernel.runUntilIdle(scope, 'run');
  assert.equal(modelCalls, 6);
  assert.deepEqual(executed.filter(entry => entry.endsWith('@v0')), ['original@v0', 'revert@v0']);
});

for (const variation of ['same batch', 'changed workspace', 'different timeout', 'incomplete receipt']) {
  test(`declared acceptance in one tool batch: ${variation}`, async () => {
    const verifierRef = 'engine.workspace-command-receipt', command = 'npm test';
    const check = acceptance({ verifierRef });
    const { config, snapshot } = fixture({
      outputRecoveryPolicy: 'response-boundary/v9',
      contract: { objective: 'Repair module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [check] },
      hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
        evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
      tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false,
        workspaceChangePolicy: 'observed-command/v1', parameters: { type: 'object', properties: {
          command: { type: 'string' }, timeout: { type: 'integer' },
        }, required: ['command'], additionalProperties: false } })],
    });
    const store = new MemoryRunStore(), executed = [];
    let modelCalls = 0, revision = 'same-revision';
    const kernel = new NativeKernel({ store, owner: 'test', digest, ports: {
      workspace: { async observe() {
        return { status: 'ok', revision, changedPaths: [], reason: null };
      } },
      tools: { async execute({ call }) {
        executed.push(call.callId);
        const observed = revision;
        if (call.callId === 'first-check' && variation === 'changed workspace') revision = 'edited-externally';
        return { status: 'ok', content: { ok: true, task_id: 'task-' + call.callId, command, backend: 'sandbox/local_process',
          status: 'failed', exit_code: 1, evidence_incomplete: variation === 'incomplete receipt' },
        workspaceChangedPaths: [], workspaceChangeObservation: { contract: 'agentkit.workspace-change-observation/v1',
          status: 'captured', reason: null, revision: observed } };
      } },
      model: { async generate() {
        if (modelCalls++ === 0) return { ...finish(), kind: 'tool_calls', text: '', toolCalls: [
          { callId: 'first-check', name: 'run_command', arguments: { command } },
          { callId: 'second-check', name: 'run_command', arguments: { command,
            ...(variation === 'different timeout' ? { timeout: 60 } : {}) } },
          ...(variation === 'same batch' ? [{ callId: 'third-check', name: 'run_command', arguments: { command } }] : []),
        ] };
        return { ...finish(), kind: 'provider_terminal_error', failureKind: 'policy' };
      } },
    } });
    kernel.start(snapshot, config);
    const result = await kernel.runUntilIdle(scope, 'run');
    const last = result.messages.find(message => message.role === 'tool' && message.callId === 'second-check');
    assert.ok(last);
    const receipt = JSON.parse(last.content);
    // A failure that settled on this content is the same result whatever time a later run asks for.
    const reused = variation === 'same batch' || variation === 'different timeout';
    assert.equal(receipt.code === 'workspace_acceptance_receipt_reused', reused, JSON.stringify({ receipt, executed }));
    if (reused) {
      assert.equal(receipt.original_task_id, 'task-first-check');
      assert.equal(receipt.executed, false);
      assert.equal(receipt.exit_code, 1);
      if (variation === 'same batch') {
        const next = result.messages.find(message => message.role === 'tool' && message.callId === 'third-check');
        assert.ok(next);
        assert.deepEqual(JSON.parse(next.content), receipt);
      }
    }
    assert.equal(modelCalls, 2);
    assert.deepEqual(executed, reused ? ['first-check'] : ['first-check', 'second-check']);
  });
}

test('a fresh browser observation checkpoints each changed web revision once', () => {
  const { config, snapshot } = fixture({ workspaceObservationPolicy: { role: 'browser', pathSuffixes: ['.html'] } });
  const current = { ...snapshot, workspaceRevision: 'v2', workspaceDirtySinceCheckpoint: true,
    lastWebMutationToolCall: 1, usage: { ...snapshot.usage, toolCalls: 2 }, lastBrowserObservation: { toolCall: 2 } };
  assert.ok(checkpointCandidate(current, config, digest));
  assert.equal(checkpointCandidate({ ...current, lastBrowserObservation: { toolCall: 1 } }, config, digest), null);
  assert.equal(checkpointCandidate({ ...current, checkpointWebMutationToolCall: 1 }, config, digest), null);
});

test('a checkpoint rejects a mismatched report without granting repair or completion', () => {
  const { config, snapshot } = fixture({ contract: { objective: 'Task', acceptance: [acceptance()] } });
  const candidate = sealCandidate({ candidateId: 'checkpoint', purpose: 'checkpoint', text: '', goalRevision: 0, workspaceRevision: null }, snapshot, config, digest);
  const current = { ...snapshot, candidate };
  const report = verificationReport({ candidate, contract: config.contract }, { candidateId: 'another' });
  const result = reduceVerification(current, report, config);
  assert.equal(result.outcome, 'unverified'); assert.equal(result.reason, 'checkpoint_candidate_mismatch');
  assert.equal(result.repairs, undefined); assert.notEqual(result.phase, 'preparing_context');
});

for (const backend of ['memory', 'sqlite']) {
  function state(t) {
    const directory = mkdtempSync(join(tmpdir(), 'native-checkpoint-')), filename = join(directory, 'runs.sqlite');
    let store = backend === 'sqlite' ? new SqliteRunStore(filename) : new MemoryRunStore();
    t.after(() => { store.close?.(); rmSync(directory, { recursive: true, force: true }); });
    return { get store() { return store; }, reopen() { if (backend === 'sqlite') { store.close(); store = new SqliteRunStore(filename); } return store; } };
  }
  for (const scenario of ['passed', 'passed-v8', 'failed', 'blocked', 'workspace-drift']) test(`${backend}: checkpoint ${scenario} survives reattachment without early completion or Stop`, async t => {
    const status = ['workspace-drift', 'passed-v8'].includes(scenario) ? 'passed' : scenario;
    const data = state(t), { config, snapshot } = fixture({ contract: { objective: 'Task', acceptance: [acceptance()] },
      ...(scenario === 'passed-v8' ? { outputRecoveryPolicy: 'response-boundary/v8', modelRecoveryPolicy: 'pure-inference/v1' } : {}),
      tools: [tool({ name: 'write', readOnly: false, concurrentSafe: false }), tool()], hooks: [stopHook], stopHookContinuationLimit: 1,
      limits: { verificationIdleToolCalls: 1, finalizationReserveModelCalls: 0 } });
    let modelCalls = 0, tools = 0, verifications = 0, stops = 0, revision = 'v1', observations = 0;
    const finalizationInterrupted = new AbortController(), disconnect = new Error('Driver detached during final model call');
    const ports = { model: { generate: async request => {
      modelCalls++;
      if (modelCalls === 1) return call('write');
      if (modelCalls === 2) return call('read');
      const feedback = request.messages.find(message => message.kind === (scenario === 'workspace-drift' ? 'verification_feedback' : 'verification_observation'));
      assert.ok(feedback); assert.equal(feedback.content.includes('private-evidence-locator'), false);
      if (scenario === 'workspace-drift') assert.match(feedback.content, /workspace changed/);
      if (scenario === 'passed-v8') {
        assert.deepEqual(JSON.parse(feedback.content).passed, ['test']);
        assert.match(feedback.content, /deliver the final answer now/);
        if (modelCalls === 3) {
          finalizationInterrupted.abort(disconnect);
          throw disconnect;
        }
      }
      if (status !== 'passed') assert.equal(JSON.parse(feedback.content)[status][0].safeSummary, 'Independent observation');
      return finish();
    } }, tools: { execute: async ({ call }) => {
      tools++; if (call.name === 'write') revision = 'v2';
      return { status: 'ok', content: 'Observed', workspaceChangedPaths: call.name === 'write' ? ['app.html'] : [] };
    } }, workspace: { observe: async () => {
      observations++; if (scenario === 'workspace-drift' && verifications === 1) revision = 'v3';
      return { status: 'ok', revision, changedPaths: [] };
    } },
    verification: { verify: async request => {
      verifications++;
      if (verifications === 1) { assert.equal(request.candidate.purpose, 'checkpoint'); assert.equal(request.candidate.text, ''); }
      else assert.notEqual(request.candidate.purpose, 'checkpoint');
      return verificationReport(request, { checks: [{ id: 'test', status: verifications === 1 ? status : 'passed', verifierId: 'fixture', verifierVersion: '1',
        verificationMethod: 'deterministic', evidence: { secret: 'private-evidence-locator' }, evidenceRefs: ['private-evidence-locator'],
        safeSummary: 'Independent observation' }] });
    } }, hooks: { invoke: async request => { stops++; return hookResult(request, 'ok', { action: 'continue', additionalContext: [], updatedArguments: null }); } } };
    const stop = new Error('Stop after checkpoint receipt commit');
    const before = new NativeKernel({ store: data.store, ports, digest, owner: 'before', onCheckpoint: async view => {
      if (view.phase === 'finalizing' && view.candidate?.purpose === 'checkpoint' && view.verification) throw stop;
    } });
    before.start(snapshot, config); await assert.rejects(before.runUntilIdle(scope, 'run'), error => error === stop);
    assert.equal(verifications, 1); assert.equal(stops, 0); assert.equal(modelCalls, 2); assert.equal(tools, 2);
    const committed = data.store.load(scope, 'run').snapshot;
    assert.equal(committed.outcome, null); assert.equal(committed.verificationToolCalls, 2); assert.equal(committed.repairs, 0);
    const postObservations = observations;
    let after = new NativeKernel({ store: data.reopen(), ports, digest, owner: 'after' });
    if (scenario === 'passed-v8') {
      await assert.rejects(after.runUntilIdle(scope, 'run', { detachSignal: finalizationInterrupted.signal }),
        error => error === disconnect);
      assert.equal(verifications, 1);
      assert.equal(tools, 2);
      assert.equal(data.store.load(scope, 'run').snapshot.verification.status, 'passed');
      after = new NativeKernel({ store: data.reopen(), ports, digest, owner: 'finish' });
    }
    const result = await after.runUntilIdle(scope, 'run');
    assert.equal(result.phase, 'completed'); assert.equal(result.outcome, 'verified'); assert.equal(result.finalText, 'Done');
    assert.equal(modelCalls, scenario === 'passed-v8' ? 4 : 3); assert.equal(tools, 2); assert.equal(verifications, 2); assert.equal(stops, 1);
    assert.ok(observations > postObservations);
    assert.equal(result.checkpointWorkspaceRevision, scenario === 'workspace-drift' ? null : 'v2');
    assert.equal(result.workspaceDirtySinceCheckpoint, scenario === 'workspace-drift');
    assert.equal(result.repairs, scenario === 'workspace-drift' ? 1 : 0);
    assert.equal(data.store.events(scope, 'run').filter(event => event.kind === 'verification.checkpoint_started').length, 1);
  });
}

test('a checkpoint with no workspace or verification capability does not dispatch a verifier', () => {
  const { config, snapshot } = fixture({ limits: { verificationIdleToolCalls: 1 } });
  const current = { ...snapshot, phase: 'preparing_context', workspaceDirtySinceCheckpoint: true, workspaceRevision: 'v2',
    lastWorkspaceMutationToolCall: 1, usage: { ...snapshot.usage, toolCalls: 2 }, context: { workspaceCursor: '0:0:2:' } };
  for (const capabilities of [{ workspace: false, verification: true }, { workspace: true, verification: false }]) {
    assert.equal(plan(current, config, { ...capabilities, context: false }, digest).intents[0].kind, 'model');
  }
  const blocked = plan({ ...current, toolErrorStreak: { signature: 'same', count: 6, goalRevision: 0,
    workspaceRevision: 'v2', modelCall: 0 } }, config, { workspace: true, verification: true, context: false }, digest);
  assert.equal(blocked.snapshot.reason, 'repeated_tool_error_no_progress'); assert.equal(blocked.intents.length, 0);
});

test('a real process lost inside a checkpoint verifier is never redispatched', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'native-checkpoint-crash-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/checkpoint-worker.mjs', import.meta.url)), directory],
    { encoding: 'utf8', env: { ...process.env, PATH: '/no-programs' } });
  assert.equal(child.status, 77, child.stderr);
  const store = new SqliteRunStore(join(directory, 'runs.sqlite'));
  try {
    assert.equal(store.load(scope, 'run').intents.find(intent => intent.kind === 'verify').status, 'running');
    const after = new NativeKernel({ store, digest, owner: 'replacement', now: () => 1000,
      ports: { model: { generate: async () => assert.fail('No new model') }, verification: { verify: async () => assert.fail('No verifier replay') } } });
    const result = await after.runUntilIdle(scope, 'run');
    assert.equal(result.phase, 'interrupted'); assert.equal(result.reason, 'effect_outcome_unknown');
    assert.equal(result.verification, null); assert.equal(result.outcome, 'unverified');
    assert.equal(readFileSync(join(directory, 'observations.txt'), 'utf8'), 'once');
  } finally { store.close(); }
});

test('a command-only task can run its missing check inside the model reserve and finish using the receipt', async () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const item = acceptance({ verifierRef });
  const { config, snapshot } = fixture({
    contract: { objective: '验收命令：`npm test`', acceptance: [item] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
    limits: { maxModelCalls: 1, finalizationReserveModelCalls: 1 },
  });
  const store = new MemoryRunStore();
  let commands = 0, verifications = 0;
  const kernel = new NativeKernel({ store, owner: 'acceptance', digest, ports: {
    model: { async generate() { assert.fail('The explicitly required command is the whole deliverable'); } },
    workspace: { async observe() { return { status: 'ok', revision: 'same-workspace', changedPaths: [] }; } },
    tools: { async execute({ call }) {
      commands++;
      assert.equal(call.name, 'run_command');
      assert.deepEqual(call.arguments, { command: 'npm test' });
      return { status: 'ok', content: { backend: 'sandbox/local_process', evidence_incomplete: false, exit_code: 0 } };
    } },
    verification: { async verify(request) {
      verifications++;
      assert.equal(request.candidate.purpose, 'checkpoint');
      const status = commands ? 'passed' : 'not_run';
      return verificationReport(request, { status: commands ? 'passed' : 'unverified', workspaceDependency: 'required',
        checks: [{ id: item.id, status, verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
          repairable: !commands, safeSummary: 'Current command status', evidenceRefs: ['observed'] }] });
    } },
  } });
  kernel.start(snapshot, config);
  const result = await kernel.runUntilIdle(scope, 'run');
  assert.equal(commands, 1);
  assert.equal(verifications, 2);
  assert.equal(result.phase, 'completed');
  assert.equal(result.outcome, 'verified');
  assert.match(result.finalText, /npm test.*已通过/);
  assert.equal(result.usage.modelCalls, 0);
  assert.equal((await kernel.runUntilIdle(scope, 'run')).finalText, result.finalText);
  assert.equal(commands, 1);
});

for (const cutoff of [false, true]) test(`the last model slot repairs a failed workspace receipt after ${cutoff ? 'a slow cutoff' : 'an ordinary failure'}`, async () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const item = acceptance({ verifierRef });
  const { config, snapshot } = fixture({
    contract: { objective: 'Repair the implementation.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [item] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    tools: ['write', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false })),
    ...(cutoff ? { outputRecoveryPolicy: 'response-boundary/v8', outputRestartPolicy: 'per-response/v2',
      profile: { ...fixture().config.profile, requestTimeoutMs: 210_000 } } : {}),
    limits: { maxModelCalls: cutoff ? 3 : 2, finalizationReserveModelCalls: 1, maxRepairs: 1,
      ...(cutoff ? { maxWallMs: 240_000, finalizationReserveWallMs: 30_000, effectTimeoutMs: 220_000 } : {}) },
  });
  const store = new MemoryRunStore();
  let models = 0, revision = 0, elapsed = 0;
  const tests = [];
  const kernel = new NativeKernel({ store, owner: 'last-slot', digest, monotonicNow: () => elapsed, ports: {
    model: { async generate(request) {
      models++;
      assert.equal(request.finalizationOnly, false);
      assert.ok(request.tools.some(tool => tool.name === 'write'));
      if (models > (cutoff ? 2 : 1)) {
        const feedback = request.messages.filter(message => message.kind === 'verification_observation').at(-1);
        assert.deepEqual(JSON.parse(feedback.content).failed.map(check => check.id), [item.id]);
        assert.deepEqual(tests, [1]);
      }
      if (cutoff && models === 2) {
        elapsed = 182_340;
        return { ...finish(), kind: 'output_limit', text: '', textCommitVersion: 'provider-finished-text/v1',
          outputBoundary: 'no-visible-output/v1', usageReported: true,
          usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192 } };
      }
      if (cutoff && models === 3) {
        assert.match(request.messages.findLast(message => message.kind === 'output_limit_reasoning_observation')?.content ?? '', /repair the workspace/);
        elapsed = 206_000;
      }
      const response = call('write');
      response.toolCalls[0].callId = 'edit-' + models;
      return response;
    } },
    workspace: { async observe() {
      return { status: 'ok', revision: 'workspace-' + revision, changedPaths: [] };
    } },
    tools: { async execute({ call }) {
      if (call.name === 'write') {
        revision++;
        return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['solution.js'] };
      }
      assert.equal(call.name, 'run_command');
      assert.equal(call.arguments.command, 'npm test');
      assert.ok(!tests.includes(revision), 'never replay a test on the same revision');
      tests.push(revision);
      return { status: 'ok', content: { backend: 'sandbox/local_process', evidence_incomplete: false, exit_code: revision < 2 ? 1 : 0 } };
    } },
    verification: { async verify(request) {
      const observed = tests.includes(revision);
      const status = observed ? revision < 2 ? 'failed' : 'passed' : 'not_run';
      return verificationReport(request, { status: observed ? status : 'unverified', workspaceDependency: 'required',
        checks: [{ id: item.id, status, verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
          repairable: status !== 'passed', safeSummary: 'Current command status', evidenceRefs: ['observed'] }] });
    } },
  } });
  kernel.start(snapshot, config);
  const result = await kernel.runUntilIdle(scope, 'run');
  assert.equal(result.outcome, 'verified', JSON.stringify({ reason: result.reason, models, tests, elapsed, revision, events: store.events(scope, 'run').slice(-25).map(event => event.kind) }));
  assert.equal(result.usage.modelCalls, cutoff ? 3 : 2);
  assert.equal(models, cutoff ? 3 : 2);
  assert.equal(revision, 2);
  assert.deepEqual(tests, [1, 2]);
  assert.equal(result.verification.workspaceRevision, 'workspace-2');
  assert.equal((await kernel.runUntilIdle(scope, 'run')).outcome, 'verified');
  assert.deepEqual(tests, [1, 2]);
});

for (const patchPasses of [false, true]) test(`output recovery hands the current patch to acceptance (pass=${patchPasses})`, async () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const item = acceptance({ verifierRef });
  const { config, snapshot } = fixture({
    contract: { objective: 'Repair the implementation.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [item] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    tools: ['write', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false })),
    outputRecoveryPolicy: 'response-boundary/v8', outputRestartPolicy: 'per-response/v2',
    profile: { ...fixture().config.profile, requestTimeoutMs: 210_000 },
    limits: { maxWallMs: 240_000, finalizationReserveWallMs: 30_000, effectTimeoutMs: 220_000 },
  });
  const store = new MemoryRunStore();
  let elapsed = 0, models = 0, revision = 0;
  const checks = [];
  const kernel = new NativeKernel({ store, owner: 'deadline-acceptance', digest, monotonicNow: () => elapsed, ports: {
    workspace: { async observe() { return { status: 'ok', revision: 'v' + revision, changedPaths: [] }; } },
    model: { async generate() {
      switch (++models) {
        case 1: return call('write');
        case 2: return { ...call('run_command'), toolCalls: [{ callId: 'check-old', name: 'run_command', arguments: { command: 'npm test' } }] };
        case 3: return { ...call('write'), toolCalls: [{ callId: 'patch', name: 'write', arguments: {} }] };
        case 4:
          elapsed = 189_480;
          return { ...finish(), text: '', kind: 'output_limit', textCommitVersion: 'provider-finished-text/v1',
            outputBoundary: 'no-visible-output/v1', usageReported: true, usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192 } };
        case 5:
          elapsed = 210_011;
          return { ...call('write'), toolCalls: [{ callId: 'late', name: 'write', arguments: {} }] };
        default: assert.fail('The acceptance window must not issue a new model request');
      }
    } },
    tools: { async execute({ call: action }) {
      assert.notEqual(action.callId, 'late');
      if (action.name === 'write') {
        revision++;
        return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['solution.js'] };
      }
      assert.equal(action.arguments.command, 'npm test');
      assert.ok(!checks.includes(revision));
      checks.push(revision);
      return { status: 'ok', content: { backend: 'sandbox/local_process', evidence_incomplete: false,
        exit_code: patchPasses && revision === 2 ? 0 : 1 } };
    } },
    verification: { async verify(request) {
      const status = !checks.includes(revision) ? 'not_run' : patchPasses && revision === 2 ? 'passed' : 'failed';
      return verificationReport(request, { status: status === 'not_run' ? 'unverified' : status, workspaceDependency: 'required',
        checks: [{ id: item.id, status, verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
          repairable: status !== 'passed', safeSummary: 'Check receipt status', evidenceRefs: ['observed'] }] });
    } },
  } });
  kernel.start(snapshot, config);
  const result = await kernel.runUntilIdle(scope, 'run');
  assert.equal(result.phase, patchPasses ? 'completed' : 'paused', result.reason);
  assert.equal(result.outcome, patchPasses ? 'verified' : null);
  assert.equal(result.verification.workspaceRevision, 'v2');
  assert.equal(result.verification.status, patchPasses ? 'passed' : 'failed');
  assert.equal(models, 5);
  assert.deepEqual(checks, [1, 2]);
  assert.equal(revision, 2);
  const reopened = new NativeKernel({ store, owner: 'replacement', digest, ports: {
    model: { generate: () => assert.fail('No model replay') }, tools: { execute: () => assert.fail('No tool replay') },
  } });
  assert.equal((await reopened.runUntilIdle(scope, 'run')).phase, result.phase);
});

test('the first fixed-model retry can use the complete named source before any check has run', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = fixture({
    contract: {
      objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: ' + String.fromCharCode(96) + 'npm test' + String.fromCharCode(96),
      acceptance: [acceptance({ verifierRef })],
    },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
  });
  const source = { role: 'tool', name: 'read_workspace_file', toolOutcome: 'ok', callId: 'source',
    content: JSON.stringify({ ok: true, path: 'module.js', partial: false, truncated: false, content: 'module.exports = 1;' }) };
  const state = { ...snapshot, messages: [...snapshot.messages, source], continuations: 1, reasoningStallRetry: true };
  const catalog = modelToolCatalog(state, config);
  assert.deepEqual(catalog.map(tool => tool.name), ['edit_workspace_file']);
  assert.deepEqual(catalog[0].parameters.properties.path.enum, ['module.js']);

  for (const changes of [{ history: true }, { content: source.content.replace('module.js', 'other.js') },
    { content: source.content.replace('"partial":false', '"partial":true') }]) {
    const last = { ...source, ...changes };
    assert.ok(modelToolCatalog({ ...state, messages: [...snapshot.messages, last] }, config)
      .some(tool => tool.name === 'read_workspace_file'));
  }
  const beforeCutoff = { ...snapshot, phase: 'requesting_model', messages: [...snapshot.messages, source],
    usage: { ...snapshot.usage, modelCalls: 1 } };
  for (const [outputTokens, reasoningTokens, text] of [[8192, 8021, ''], [8192, 7952, 'I will make the edit.'], [16384, 14702, '']]) {
    const fragment = { kind: 'output_limit', text, toolCalls: [], textCommitVersion: 'provider-finished-text/v1',
      outputBoundary: 'tool-call/v1', usageReported: true, usage: { ...emptyUsage(), outputTokens, reasoningTokens } };
    const retry = reduceModel(beforeCutoff, fragment, config, 1, 0, digest);
    assert.equal(retry.phase, 'preparing_context');
    assert.equal(retry.continuations, 1);
    assert.equal(retry.reasoningStallRetry, true);
    assert.ok(!retry.pendingTools?.length);
    assert.match(retry.messages.at(-1).content, /not executed.*one small in-place edit in "module\.js"/);
    assert.deepEqual(modelToolCatalog({ ...beforeCutoff, ...retry }, config).map(tool => tool.name), ['edit_workspace_file']);
    const noSource = reduceModel({ ...beforeCutoff, messages: snapshot.messages }, fragment, config, 1, 0, digest);
    assert.notEqual(noSource.reasoningStallRetry, true);
    assert.ok(modelToolCatalog({ ...beforeCutoff, ...noSource }, config).some(tool => tool.name === 'read_workspace_file'));
  }
  const page = (id, start, lines, sha) => [{ role: 'assistant', content: '', toolCalls: [
    { callId: id, name: 'read_workspace_file', arguments: { path: 'module.js', start_line: start } },
  ] }, { ...source, callId: id, content: JSON.stringify({ ok: true, path: 'module.js', partial: true, truncated: start === 1,
    mtime_ns: 1796500000000000000, size_bytes: 128, ...(sha ? { source_sha256: sha } : {}), total_lines: 4,
    read_range: { start, end: start + lines.length - 1 }, content: lines.map((line, index) => `${start + index} | ${line}`).join('\n'),
  }) }];
  const hash = 'a'.repeat(64);
  for (const [pages, complete] of [
    [[...page('first', 1, ['one', 'two', 'three']), ...page('last', 3, ['three', 'four'])], true],
    [[...page('first', 1, ['one', 'two'], hash), ...page('last', 3, ['three', 'four'], hash)], true],
    [[...page('first', 1, ['one', 'two'], hash), ...page('last', 3, ['three', 'four'], 'b'.repeat(64))], false],
    [[...page('first', 1, ['one', 'two'], hash), ...page('last', 4, ['four'], hash)], false],
    [[...page('first', 1, ['one', 'two', 'three']), ...page('last', 3, ['different', 'four'])], false],
    [[...page('first', 1, ['one', 'two']), ...page('last', 3, ['three', 'four'])], false],
  ]) {
    const receipt = { kind: 'output_limit', text: '', toolCalls: [], textCommitVersion: 'provider-finished-text/v1',
      outputBoundary: 'no-visible-output/v1', usageReported: true,
      usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192 } };
    const paged = { ...beforeCutoff, messages: [...snapshot.messages, ...pages] };
    const retry = reduceModel(paged, receipt, config, 1, 0, digest);
    assert.equal(retry.phase, 'preparing_context');
    assert.deepEqual(retry.pendingTools ?? [], []);
    assert.deepEqual(modelToolCatalog({ ...paged, ...retry }, config).map(tool => tool.name),
      complete ? ['edit_workspace_file'] : ['read_workspace_file', 'edit_workspace_file', 'run_command']);
  }
  const wrongTarget = { kind: 'tool_calls', text: '', usage: emptyUsage(),
    toolCalls: [{ name: 'edit_workspace_file', callId: 'outside', arguments: { path: 'other.js' } }] };
  const result = reduceModel({ ...state, phase: 'requesting_model', usage: { ...state.usage, modelCalls: 1 } },
    wrongTarget, config, 1, 0, digest);
  assert.deepEqual(result.pendingTools, []);
  assert.equal(result.messages.at(-1).kind, 'repair_edit_rejected');
});

test('a scoped repair with prose before an incomplete tool uses an in-place edit on its next request', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = fixture({
    contract: {
      objective: ['Fix module.js.', 'Delivery: workspace and acceptance receipt', 'Acceptance command: `npm test`'].join('\n'),
      acceptance: [acceptance({ verifierRef })],
    },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }), tool({ name: 'read_command_output' }),
      ...['edit_workspace_file', 'write_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
  });
  const current = { ...snapshot, phase: 'requesting_model', workspaceRevision: 'edited', checkpointWorkspaceRevision: 'edited',
    workspaceModifiedPaths: ['module.js'], usage: { ...snapshot.usage, modelCalls: 5 },
    executionRoutingTakeover: { evaluated: 'repair', active: { modelId: 'route', profileId: 'route',
      compactionDigest: 'handoff', receiptKeys: [], budgetRunId: snapshot.runId } },
    verification: { workspaceDependency: 'required', workspaceRevision: 'edited', contractRevision: config.contract.revision,
      checks: [{ id: config.contract.acceptance[0].id, status: 'failed', verifierId: verifierRef, repairable: true,
        verificationMethod: 'deterministic', evidenceRefs: ['receipt-1'] }] } };
  const output = { kind: 'output_limit', text: 'I will replace the implementation.', toolCalls: [],
    textCommitVersion: 'provider-finished-text/v1', outputBoundary: 'tool-call/v1', usageReported: true,
    usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 7214 } };
  const next = reduceModel(current, output, config, 148_000, 0, digest);
  assert.equal(next.phase, 'preparing_context');
  assert.equal(next.continuations, 1);
  assert.equal(next.reasoningStallRetry, true);
  assert.equal(next.messages.at(-1).continuationMode, 'task_resume');
  assert.match(next.messages.at(-1).content, /not executed.*one small in-place edit in "module\.js"/);
  assert.ok(!next.pendingTools?.length);

  const resumed = { ...current, ...next };
  const catalog = modelToolCatalog(resumed, config);
  assert.deepEqual(catalog.map(tool => tool.name), ['edit_workspace_file', 'read_workspace_file']);
  assert.deepEqual(catalog[0].parameters.properties.path.enum, ['module.js']);
  const wrongAction = { ...call('write_workspace_file'), toolCalls: [{ name: 'write_workspace_file', callId: 'rewrite', arguments: { path: 'module.js' } }] };
  const rejected = reduceModel({ ...resumed, phase: 'requesting_model' }, wrongAction, config, 149_000, 0, digest);
  assert.ok(!rejected.pendingTools?.length);

  const unscoped = { ...current, executionRoutingTakeover: undefined };
  const ordinary = reduceModel(unscoped, output, config, 148_000, 0, digest);
  assert.notEqual(ordinary.reasoningStallRetry, true);
  assert.ok(modelToolCatalog({ ...unscoped, ...ordinary }, config).some(tool => tool.name === 'write_workspace_file'));
});

for (const [providerFamily, checkOriginal, requiredEdits, offScopeWrite, partialTool] of [
  ['openai-chat', true, 1], ['anthropic-messages', true, 1], ['openai-chat', false, 1], ['openai-chat', true, 2],
  ['openai-chat', true, 2, true],
  ['openai-chat', true, 4],
  ['openai-chat', false, 1, false, true],
  ['anthropic-messages', false, 1, false, true],
])
test(`${partialTool ? 'Truncated tool arguments' : 'Reasoning-only cutoff'} recover and verify a workspace repair (${providerFamily}, checkOriginal=${checkOriginal}, requiredEdits=${requiredEdits}, offScopeWrite=${!!offScopeWrite})`, async t => {
  const verifierRef = 'engine.workspace-command-receipt';
  const check = acceptance({ verifierRef });
  const exerciseReview = requiredEdits === 4;
  const { config, snapshot } = fixture({
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [check] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, ...(requiredEdits > 1 ? { workspaceScopePath: 'module.js' } : {}) },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    profile: { ...fixture().config.profile, providerFamily, reasoningEffort: 'low' },
    tools: ['read_workspace_file', 'edit_workspace_file', 'run_command', ...(offScopeWrite ? ['write_workspace_file'] : [])]
      .map(name => tool({ name, readOnly: name === 'read_workspace_file', concurrentSafe: false,
        ...(exerciseReview && name === 'run_command' ? { timeoutMs: 200_000, workspaceChangePolicy: 'observed-command/v1',
          parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } },
            required: ['command'], additionalProperties: false } } : {}) })),
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1', enabled: true, pruneToolResults: true,
      triggerRatio: 0.72, targetRatio: 0.45, summaryMaxTokens: 1000, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2 },
    limits: { maxModelCalls: 8, verificationIdleToolCalls: 1,
      ...(exerciseReview ? { maxWallMs: 240_000, finalizationReserveWallMs: 30_000, effectTimeoutMs: 235_000 } : {}) },
  });
  const receipts = [], requests = [];
  let revision = 0, clockMs = 0;
  const directory = exerciseReview ? mkdtempSync(join(tmpdir(), 'native-repair-review-')) : null;
  const filename = directory ? join(directory, 'run.sqlite') : null;
  let store = filename ? new SqliteRunStore(filename) : new MemoryRunStore();
  t.after(() => { store.close?.(); if (directory) rmSync(directory, { recursive: true, force: true }); });
  const ports = {
    workspace: { async observe() { return { status: 'ok', revision: 'v' + revision, changedPaths: [] }; } },
    context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1',
      countRequest: async () => 20, countText: async () => 10 } },
    tools: { async execute({ call }) {
      if (call.name === 'read_workspace_file') return { status: 'ok',
        content: checkOriginal ? 'source' : { ok: true, path: 'module.js', partial: false, truncated: false, content: 'module.exports = 1;' } };
      if (call.name === 'edit_workspace_file') {
        revision++;
        return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['module.js'] };
      }
      assert.equal(call.name, 'run_command');
      assert.equal(call.arguments.command, 'npm test');
      assert.ok(!receipts.includes(revision));
      receipts.push(revision);
      const passed = revision === requiredEdits;
      if (!exerciseReview) return { status: 'ok', content: { backend: 'sandbox/local_process', evidence_incomplete: false,
        exit_code: passed ? 0 : 1 } };
      assert.equal(call.arguments.timeout, revision >= 2 ? 30 : undefined);
      const timedOut = revision === 2;
      clockMs += timedOut ? 30_400 : 500;
      return { status: 'ok', content: { backend: 'sandbox/local_process', command: call.arguments.command, evidence_incomplete: false,
        status: timedOut ? 'timed_out' : passed ? 'completed' : 'failed', exit_code: timedOut ? 124 : passed ? 0 : 1 },
        workspaceChangedPaths: [], workspaceChangeObservation: { contract: 'agentkit.workspace-change-observation/v1',
          status: 'captured', reason: null, revision: 'v' + revision } };
    } },
    model: { async generate(request) {
      requests.push(request);
      if (requests.length === 1) return call('read_workspace_file');
      if (requests.length === 2) return { ...finish(), kind: 'output_limit', text: '',
        textCommitVersion: 'provider-finished-text/v1', outputBoundary: partialTool ? 'tool-call/v1' : 'no-visible-output/v1', usageReported: true,
        usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: partialTool ? 8021 : 8192 } };
      if (requests.length <= 2 + requiredEdits + Number(!!offScopeWrite) + Number(exerciseReview)) {
        if (requests.length > 3) {
          const state = store.load(scope, 'run').snapshot;
          assert.equal(state.reasoningStallRetry, false);
          assert.equal(state.verification.status, 'failed');
          const focusedReview = exerciseReview && [5, 6].includes(requests.length);
          assert.equal(request.reasoningActionRecovery, focusedReview ? undefined : true);
          assert.equal(request.profile.reasoningEffort, 'low');
          assert.deepEqual(request.tools.map(tool => tool.name),
            ['edit_workspace_file', ...(offScopeWrite ? ['write_workspace_file'] : []), 'read_workspace_file']);
          assert.deepEqual(request.tools[0].parameters.properties.path.enum, ['module.js']);
          if (focusedReview) {
            assert.match(request.messages.filter(message => message.kind === 'verification_observation').at(-1).content,
              /reconsider the implementation/);
            assert.match(request.messages.filter(message => message.kind === 'verification_observation').at(-1).content,
              /Required command timed out/);
            assert.equal(state.context.reasoningRepairReviewedGoalRevision, undefined);
            if (requests.length === 5) return { ...finish(), kind: 'provider_retryable_error', failureKind: 'rate_limit', retryAfterMs: 5000 };
          }
          if (exerciseReview && requests.length === 7) {
            assert.equal(state.context.reasoningRepairReviewedGoalRevision, state.goalRevision);
          }
        }
        if (offScopeWrite && requests.length === 4) return { ...call('write_workspace_file'),
          toolCalls: [{ callId: 'scratch-outside-task', name: 'write_workspace_file', arguments: { path: 'diagnostic.cjs' } }] };
        if (offScopeWrite && requests.length === 5) {
          assert.ok(request.messages.some(message => message.kind === 'repair_edit_rejected'));
        }
        return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'repair-' + requests.length, name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
      }
      assert.fail('A verified repair does not need another model request');
    } },
    verification: { async verify(request) {
      const status = receipts.includes(revision) ? revision === requiredEdits ? 'passed' : 'failed'
        : revision || checkOriginal ? 'not_run' : 'blocked';
      return verificationReport(request, { status: status === 'not_run' || status === 'blocked' ? 'unverified' : status, workspaceDependency: 'required',
        ...(exerciseReview && status === 'failed' ? { failureFingerprint: 'same-required-check' } : {}),
        checks: [{ id: check.id, status, verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
          repairable: status === 'not_run' || status === 'failed',
          safeSummary: exerciseReview && revision === 2 ? 'Required command timed out with a confirmed exit status' : 'Current command status',
          evidenceRefs: status === 'blocked' ? [] : ['receipt'] }] });
    } },
  };
  const clock = exerciseReview ? { monotonicNow: () => clockMs } : {};
  let kernel = new NativeKernel({ store, owner: 'receipt-recovery', digest, ports, ...clock });
  kernel.start(snapshot, config);
  if (filename) {
    const waiting = await kernel.runUntilIdle(scope, 'run', { waitForRetry: false });
    assert.equal(requests.length, 5);
    assert.deepEqual(receipts, [0, 1, 2]);
    assert.ok(waiting.retryNotBefore > Date.now());
    const durableReceipts = store.load(scope, 'run').receipts;
    store.close();
    store = new SqliteRunStore(filename);
    assert.deepEqual(store.load(scope, 'run').receipts, durableReceipts);
    kernel = new NativeKernel({ store, owner: 'reattached-receipt-recovery', digest, ports, ...clock, now: () => Date.now() + 60000 });
    kernel.attach(scope, 'run', config);
  }
  const result = await kernel.runUntilIdle(scope, 'run');
  assert.equal(result.outcome, 'verified', JSON.stringify([result.reason, receipts, requests.map(r=>r.tools.map(t=>t.name)),store.events(scope,'run').slice(-20).map(e=>e.kind)]));
  assert.deepEqual(receipts, Array.from({ length: requiredEdits + Number(checkOriginal) }, (_, i) => i + Number(!checkOriginal)));
  assert.equal(result.context.reasoningRepairReviewedGoalRevision, exerciseReview ? result.goalRevision : undefined);
  if (providerFamily === 'anthropic-messages') {
    const { buildAnthropicRequest } = await import('@kingsoftcloud/agentkit-harness-node/native/model-anthropic');
    const thinking = { type: 'enabled', budget_tokens: 1024 };
    const { body } = buildAnthropicRequest({ protocol: providerFamily, baseUrl: 'https://model.invalid/v1',
      apiKey: 'fixture', model: 'pinned', parameters: { thinking } }, requests[2]);
    const payload = JSON.parse(body);
    assert.deepEqual(payload.tool_choice, { type: 'auto' });
    assert.deepEqual(payload.thinking, thinking);
    assert.deepEqual(payload.tools.map(tool => tool.name), ['edit_workspace_file']);
  } else {
    assert.equal(requests[2].toolChoice, 'required');
  }
  assert.deepEqual(requests.map(request => request.reasoningActionRecovery),
    exerciseReview ? [undefined, undefined, true, true, undefined, undefined, true]
      : [undefined, undefined, checkOriginal ? true : undefined, ...(requiredEdits === 2 ? [true] : []), ...(offScopeWrite ? [true] : [])]);
  assert.deepEqual(requests.map(request => request.reasoningCutoffRetry),
    requests.map((_, index) => checkOriginal && index === 2 ? true : undefined));
  assert.deepEqual(requests[2].tools.map(tool => tool.name), ['edit_workspace_file']);
});

for (const scenario of ['unchanged', 'changed', 'immediate', 'read-then-repair', 'changed-repeated', 'two-cutoffs']) {
  test(`async scoped advice uses a freshly verified diagnostic (${scenario})`, async () => {
    const repeatChangedDiagnostic = scenario === 'changed-repeated', readThenRepair = scenario === 'read-then-repair';
    const twoCutoffs = scenario === 'two-cutoffs';
    const immediate = scenario === 'immediate' || readThenRepair || twoCutoffs;
    const unchangedDiagnostic = scenario !== 'changed' && !repeatChangedDiagnostic;
    const passingRevision = twoCutoffs ? 1 : repeatChangedDiagnostic ? 7 : 4;
    const verifierRef = 'engine.workspace-command-receipt';
    const { config, snapshot } = fixture({
      outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
      contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
        acceptance: [acceptance({ verifierRef })] },
      hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
        evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
      tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
        ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
      limits: { maxModelCalls: repeatChangedDiagnostic ? 12 : 10, verificationIdleToolCalls: 1 },
    });
    const store = new MemoryRunStore(), tested = [];
    let revision = 0, requests = 0, consultations = 0;
    let retriedAdvice = false, inspected = false;
    let respond;
    const kernel = new NativeKernel({ store, owner: 'scoped-advisor', digest, ports: {
      workspace: { async observe() { return { status: 'ok', revision: 'v' + revision, changedPaths: [] }; } },
      model: { async generate(request) {
        requests++;
        if (requests === 1) return call('read_workspace_file');
        if (requests === 2 || twoCutoffs && requests === 3) {
          assert.equal(consultations, 0);
          return { ...finish(), kind: 'output_limit', text: '',
            textCommitVersion: 'provider-finished-text/v1', outputBoundary: 'no-visible-output/v1', usageReported: true,
            usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192 } };
        }
        if (twoCutoffs) {
          assert.equal(consultations, 1);
          assert.equal(revision, 0);
          assert.deepEqual(tested, [0]);
          assert.ok(request.messages.some(message => message.kind === 'routing_advisor_observation'));
          return { ...call('edit_workspace_file'),
            toolCalls: [{ callId: 'edit-after-advice', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
        }
        const expectedConsultations = revision < 2 ? 0 : repeatChangedDiagnostic && revision >= 4 ? 2 : 1;
        assert.equal(consultations, expectedConsultations);
        const adviceIsCurrent = immediate ? revision === 2 : unchangedDiagnostic && revision === 3 || repeatChangedDiagnostic && revision === 4;
        assert.equal(request.messages.some(message => message.kind === 'routing_advisor_observation'), adviceIsCurrent);
        if (revision === 2) {
          assert.equal(store.load(scope, 'run').snapshot.context.pendingRepairAdvice?.focusNextAction, true);
          assert.ok(request.tools.every(tool => tool.name !== 'run_command'));
          assert.ok(request.messages.some(message => message.content.includes('Shell and delegation are unavailable')));
        }
        if (immediate && revision === 2) {
          const state = store.load(scope, 'run').snapshot;
          assert.equal(state.context.pendingRepairAdvice.workspaceRevision, 'v2');
          assert.equal(state.context.reasoningRepairReviewedGoalRevision, undefined);
          assert.equal(request.reasoningActionRecovery, true);
          if (readThenRepair && !inspected) {
            inspected = true;
            return { ...call('read_workspace_file'),
              toolCalls: [{ callId: 'read-support', name: 'read_workspace_file', arguments: { path: 'support.js' } }] };
          }
          if (!retriedAdvice) {
            retriedAdvice = true;
            return { ...finish(), kind: 'provider_retryable_error', failureKind: 'rate_limit', retryAfterMs: 0 };
          }
        }
        if (immediate && revision === 3) assert.equal(store.load(scope, 'run').snapshot.context.pendingRepairAdvice, undefined);
        return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'edit-' + revision, name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
      } },
      tools: { async execute({ call: action }) {
        if (action.name === 'read_workspace_file') return { status: 'ok', content: 'source' };
        if (action.name === 'edit_workspace_file') {
          revision++;
          if (revision === 3 && !immediate) respond({ diagnosis: 'Check the remaining boundary.', usage: { ...emptyUsage(), inputTokens: 16 } });
          return { status: 'ok', workspaceChangedPaths: ['module.js'], content: 'Edited' };
        }
        assert.equal(action.arguments.command, 'npm test');
        assert.ok(!tested.includes(revision));
        tested.push(revision);
        return { status: 'ok', content: { backend: 'sandbox/local_process', evidence_incomplete: false, exit_code: revision === passingRevision ? 0 : 1 } };
      } },
      verification: { async verify(request) {
        const ran = tested.includes(revision);
        const status = ran ? revision === passingRevision ? 'passed' : 'failed' : 'not_run';
        const summary = revision === 0 ? '4 !== 14' : repeatChangedDiagnostic && revision >= 5 ? '13 !== 14'
          : revision >= 3 && !unchangedDiagnostic ? '12 !== 14' : '8 !== 14';
        return verificationReport(request, { status: ran ? status : 'unverified', failureFingerprint: 'required-command',
          workspaceDependency: 'required', checks: [{ id: 'test', status, verifierId: verifierRef, verifierVersion: '1',
            verificationMethod: 'deterministic', repairable: status !== 'passed', safeSummary: summary, evidenceRefs: ['receipt'] }] });
      } },
    }, routingAdvisor: {
      async select(_runId, evidence) {
        assert.equal(evidence.workspaceRevision, twoCutoffs ? 'v0' : consultations === 0 ? 'v2' : 'v4');
        assert.equal(evidence.priorConsultations, consultations);
        assert.equal(evidence.priorAdvisorModelId, consultations ? 'advisor' : undefined);
        assert.equal(evidence.checks[0].summary, twoCutoffs ? '4 !== 14' : consultations === 0 ? '8 !== 14' : '12 !== 14');
        return { modelId: 'advisor' };
      },
      consult() {
        consultations++;
        return immediate || consultations === 2
          ? Promise.resolve({ diagnosis: 'Check the remaining boundary.', usage: { ...emptyUsage(), inputTokens: 16 } })
          : new Promise(resolve => { respond = resolve; });
      },
    } });
    kernel.start(snapshot, config);
    const result = await kernel.runUntilIdle(scope, 'run');
    assert.equal(result.outcome, 'verified', JSON.stringify({ requests, tested, consultations, reason: result.reason,
      events: store.events(scope, 'run').filter(event => event.kind.startsWith('routing.advisor')).map(event => event.payload) }));
    assert.equal(consultations, repeatChangedDiagnostic ? 2 : 1);
    assert.equal(retriedAdvice, immediate && !twoCutoffs);
    assert.equal(inspected, readThenRepair);
    assert.deepEqual(tested, Array.from({ length: passingRevision + 1 }, (_, index) => index));
    assert.deepEqual(result.executionRoutingAdvisor.consultations.map(entry => entry.status),
      repeatChangedDiagnostic ? ['unconfirmed', 'completed'] : [unchangedDiagnostic ? 'completed' : 'unconfirmed']);
    assert.equal(result.usage.inputTokens, consultations * 16);
    const advice = result.messages.find(message => message.kind === 'routing_advisor_observation');
    if (scenario !== 'changed') {
      assert.deepEqual(JSON.parse(advice.content).subject, { goalRevision: result.goalRevision,
        workspaceRevision: `v${twoCutoffs ? 0 : immediate ? 2 : repeatChangedDiagnostic ? 4 : 3}`, failureFingerprint: 'required-command',
        diagnosticDigest: digest([{ id: 'test', summary: twoCutoffs ? '4 !== 14' : repeatChangedDiagnostic ? '12 !== 14' : '8 !== 14' }]) });
    }
  });
}

for (const [route, scenario] of [['routed', 'delivery-window'], ['routed', 'cutoff'], ['routed', 'hard-deadline'],
  ['fixed', 'cutoff'], ['fixed', 'retry-crosses-reserve'], ['fixed', 'hard-deadline'], ['fixed', 'committed-repair-crosses-reserve'],
  ['fixed', 'premature-repair-draft'], ['fixed', 'repair-draft-cutoff'], ['fixed', 'balanced-draft-cutoff'],
  ['fixed', 'balanced-draft-cutoff-fallback'], ['fixed', 'balanced-input-limit'],
  ['fixed', 'balanced-input-limit-token-minute'], ['fixed', 'balanced-input-limit-followup-revision'],
  ['fixed', 'balanced-input-limit-reuse-support'], ['fixed', 'balanced-input-limit-support-too-large'],
  ['fixed', 'balanced-input-limit-fallback'], ['fixed', 'balanced-input-limit-retry'],
  ['fixed', 'balanced-input-limit-noop-edit'],
  ['fixed', 'balanced-input-limit-partial-read'], ['fixed', 'balanced-input-limit-oversized-read'], ['fixed', 'balanced-input-limit-changed-source'], ['fixed', 'fixed-input-limit'],
  ['fixed', 'balanced-input-limit-source-tail'],
  ['fixed', 'first-scoped-recovery'], ['fixed', 'first-scoped-recovery-partial-source'],
  ['fixed', 'first-scoped-recovery-partial-tool'],
  ['fixed', 'first-scoped-recovery-wire-rejection'],
  ['fixed', 'first-scoped-recovery-thinking-ineffective'],
  ['fixed', 'first-continuation-window'], ['fixed', 'first-continuation-window-no-spare-attempt'],
  ['fixed', 'first-continuation-window-anthropic'], ['fixed', 'first-continuation-window-responses'],
  ['fixed', 'verified-second-cutoff'], ['fixed', 'verified-second-cutoff-fallback'], ['fixed', 'verified-second-cutoff-unmetered'],
  ['fixed', 'verified-second-cutoff-local-window'], ['fixed', 'verified-second-cutoff-no-deadline']])
test(`checks late workspace repairs against the original budget (${route}, ${scenario})`, async () => {
  const cutoff = scenario !== 'delivery-window', deadlineExpired = scenario === 'hard-deadline';
  const prematureDraft = scenario === 'premature-repair-draft';
  const draftCutoff = scenario.endsWith('draft-cutoff') || scenario.endsWith('draft-cutoff-fallback');
  const balanced = scenario.startsWith('balanced-'), rejectedSelection = scenario.endsWith('-fallback');
  const inputLimited = scenario.includes('input-limit');
  const sourceTail = scenario === 'balanced-input-limit-source-tail';
  const firstScopedRecovery = scenario.startsWith('first-scoped-recovery');
  const firstScopedPartialTool = scenario === 'first-scoped-recovery-partial-tool';
  const firstScopedWireRejection = scenario === 'first-scoped-recovery-wire-rejection';
  const firstScopedThinkingIneffective = scenario === 'first-scoped-recovery-thinking-ineffective';
  const firstScopedFallback = firstScopedWireRejection || firstScopedThinkingIneffective;
  const firstContinuationWindow = scenario.startsWith('first-continuation-window');
  const firstContinuationHasRoom = firstContinuationWindow && !scenario.endsWith('-no-spare-attempt');
  const providerFamily = scenario.endsWith('-anthropic') ? 'anthropic-messages'
    : scenario.endsWith('-responses') ? 'openai-responses' : 'openai-chat';
  const completeFirstSource = firstScopedRecovery && !scenario.endsWith('partial-source');
  const reuseSupport = scenario === 'balanced-input-limit-reuse-support' || scenario === 'balanced-input-limit-support-too-large';
  const supportTooLargeOnWire = scenario === 'balanced-input-limit-support-too-large';
  const followupRevision = scenario === 'balanced-input-limit-followup-revision' || reuseSupport;
  const tokensPerMinute = scenario === 'balanced-input-limit-token-minute' || followupRevision;
  const secondCutoff = scenario.startsWith('verified-second-cutoff');
  const noDeadline = scenario.endsWith('-no-deadline');
  const localReasoningWindow = noDeadline || scenario.endsWith('-local-window');
  const retryFocusedSelection = scenario === 'balanced-input-limit-retry';
  const unchangedEdit = scenario === 'balanced-input-limit-noop-edit';
  const oneExtraRequest = rejectedSelection || retryFocusedSelection || unchangedEdit;
  const incompleteRead = scenario.endsWith('partial-read');
  const oversizedRead = scenario.endsWith('oversized-read');
  const changedSource = scenario.endsWith('changed-source');
  const focusedQuotaRepair = balanced && !incompleteRead && !oversizedRead && !changedSource;
  const needsFollowup = scenario === 'committed-repair-crosses-reserve' || prematureDraft || draftCutoff || inputLimited || secondCutoff;
  const cutoffRequest = route === 'fixed' ? 3 : 2;
  const repairRequest = cutoff ? cutoffRequest + 1 : 2;
  const cutoffRecoveryRequest = repairRequest + (prematureDraft || draftCutoff || inputLimited || secondCutoff ? 2 : 1);
  const passingRevision = followupRevision ? 3 : needsFollowup ? 2 : 1;
  const failedChoice = { ...finish(), kind: 'provider_terminal_error', text: '', failureDiagnostic: {
    contract: 'model-failure-diagnostic/v1', protocol: 'openai-chat', phase: 'http-error', code: 'http_client', httpStatus: 400,
  } };
  const verifierRef = 'engine.workspace-command-receipt';
  const check = acceptance({ verifierRef });
  const { config, snapshot } = fixture({
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`', acceptance: [check] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null,
      ...(needsFollowup || firstScopedRecovery || firstContinuationWindow ? { workspaceScopePath: 'module.js' } : {}) },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    profile: { ...fixture().config.profile, requestTimeoutMs: 220_000, providerFamily,
      ...(firstContinuationWindow && !firstContinuationHasRoom ? { maxContinuations: 1 } : {}),
      ...(balanced ? { scopedDraftActionPolicy: 'required-tool/v1' } : {}),
      ...(firstScopedRecovery ? { maxOutputTokens: 8192,
        providerCompatibilityPolicy: { contract: 'provider-compat/v9', rule: 'kspmas-gateway' } } : {}),
      ...(inputLimited ? { maxRateLimitRetries: 3 } : {}) },
    ...(inputLimited ? { providerRecoveryPolicy: 'provider-recovery/v3', rateLimitRetryPolicy: 'short-exponential/v2' } : {}),
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read',
      ...(sourceTail ? { parameters: { type: 'object', additionalProperties: false, required: ['path'], properties: {
        path: { type: 'string' }, include_line_numbers: { type: 'boolean' }, max_chars: { type: 'integer', maximum: 100_000 },
      } } } : {}) }),
      ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1', enabled: true, pruneToolResults: true,
      triggerRatio: 0.72, targetRatio: 0.45, summaryMaxTokens: 1000, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2,
      ...(reuseSupport ? { readWorkingSetCount: 6, readWorkingSetMaxTokens: 350, readWorkingSetTotalMaxTokens: 650 } : {}) },
    limits: { maxWallMs: noDeadline ? null : 240_000, finalizationReserveWallMs: noDeadline ? 0 : 30_000, effectTimeoutMs: 235_000 },
  });
  const store = new MemoryRunStore();
  const receipts = [];
  const supportPaths = ['module.js', 'support.js', 'stale.js', 'large.js'];
  const supportChecks = [];
  const checkSupport = request => {
    if (!reuseSupport) return;
    const quotes = request.messages.filter(message => message.kind === 'routing_support_source').map(message => JSON.parse(message.content));
    assert.deepEqual(quotes.map(quote => quote.path), supportTooLargeOnWire ? [] : ['support.js']);
    if (quotes.length) assert.equal(quotes[0].content, '1 | check the expected value');
    assert.ok(!request.messages.some(message => message.callId === 'original-support-0'));
    assert.ok(supportChecks.includes('support.js') && supportChecks.includes('stale.js'));
    assert.ok(!supportChecks.includes('large.js'));
  };
  const requestsSeen = [];
  let elapsed = 0, revision = 0, requests = 0, recoveryReads = 0;
  const kernel = new NativeKernel({ store, owner: 'late-routed-repair', digest, monotonicNow: () => elapsed, ports: {
    workspace: { async observe() { return { status: 'ok', revision: 'v' + revision, changedPaths: [] }; },
      async confirmReadViews({ views }) {
        if (reuseSupport) supportChecks.push(...views.map(view => view.path));
        return !changedSource && views.every(view => view.path !== 'stale.js');
      } },
    context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'fixture/v1',
      countRequest: async ({ messages }) => inputLimited
        ? messages.reduce((count, message) => count + Math.ceil(message.content.length / 4)
          + (supportTooLargeOnWire && message.kind === 'routing_support_source' ? 20_000 : 0), 20) : 20,
      countText: async () => 10,
      countMessage: async ({ message }) => Math.ceil(message.content.length / 4) } },
    model: { async generate(request) {
      requestsSeen.push({ tools: request.tools.map(tool => tool.name), choice: request.toolChoice,
        ...(firstScopedRecovery ? { scopedActionRetry: request.scopedActionRetry, maxOutputTokens: request.profile.maxOutputTokens } : {}) });
      if (++requests === 1) {
        if (!cutoff) elapsed = 211_000;
        if (reuseSupport) return { ...call('read_workspace_file'),
          toolCalls: supportPaths.map((path, index) => ({
            callId: 'original-support-' + index, name: 'read_workspace_file', arguments: { path },
          })) };
        if (inputLimited) return { ...call('read_workspace_file'),
          toolCalls: [{ callId: 'support-read', name: 'read_workspace_file', arguments: { path: 'support.js' } }] };
        if (firstScopedRecovery) return { ...call('read_workspace_file'),
          toolCalls: [{ callId: 'initial-source', name: 'read_workspace_file', arguments: { path: 'module.js' } }] };
        return call('read_workspace_file');
      }
      if (requests === 2 && route === 'fixed') return {
        ...call('run_command'), toolCalls: [{ callId: 'existing-check', name: 'run_command', arguments: { command: 'npm test' } }],
      };
      if (requests === cutoffRequest && cutoff) {
        if (localReasoningWindow) assert.equal(request.reasoningOnlyWindowMs, undefined);
        elapsed = needsFollowup || firstContinuationWindow ? 85_835 : scenario === 'retry-crosses-reserve' ? 179_954 : 211_000;
        return { ...finish(), kind: 'output_limit', text: firstScopedPartialTool ? 'I found the failing branch.' : '',
          textCommitVersion: 'provider-finished-text/v1',
          outputBoundary: firstScopedPartialTool ? 'tool-call/v1' : 'no-visible-output/v1', usageReported: true,
          usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: firstScopedPartialTool ? 7760 : 8192 } };
      }
      if (firstContinuationWindow && requests === repairRequest) {
        assert.equal(request.reasoningCutoffRetry, true);
        if (firstContinuationHasRoom) {
          assert.ok(request.reasoningOnlyWindowMs >= 10_000 && request.reasoningOnlyWindowMs < 85_835);
          elapsed += request.reasoningOnlyWindowMs;
          return { ...finish(), kind: 'output_limit', text: '', textCommitVersion: 'provider-finished-text/v1',
            outputBoundary: 'no-visible-output/v1', usageReported: false, reasoningOutputObserved: 'provider-thinking/v1',
            failureDiagnostic: { contract: 'model-failure-diagnostic/v1', protocol: providerFamily,
              phase: 'stream', code: 'reasoning_window_elapsed' } };
        }
        assert.equal(request.reasoningOnlyWindowMs, undefined);
        return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'repair-on-last-attempt', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
      }
      if (firstContinuationHasRoom && requests === repairRequest + 1) {
        assert.equal(request.reasoningOnlyWindowMs, undefined);
        assert.deepEqual(receipts, [0]);
        const edit = request.tools.find(tool => tool.name === 'edit_workspace_file');
        assert.deepEqual(edit.parameters.properties.path.enum, ['module.js']);
        return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'repair-after-yield', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
      }
      if (firstScopedPartialTool && requests === repairRequest) {
        const journal = store.load(scope, 'run').snapshot.messages;
        assert.ok(journal.some(message => message.kind === 'continuation_fragment' && message.content === 'I found the failing branch.'));
        assert.ok(request.messages.some(message => message.kind === 'continuation_observation'
          && message.content.includes('was not executed')));
      }
      if (secondCutoff && requests === repairRequest + 1) {
        assert.deepEqual(receipts, [0, 1]);
        if (localReasoningWindow) {
          assert.ok(request.reasoningOnlyWindowMs >= 10_000 && request.reasoningOnlyWindowMs < 80_000);
          if (noDeadline) assert.equal(request.reasoningOnlyWindowMs, Math.floor(85_835 / 2));
          elapsed += request.reasoningOnlyWindowMs;
          return { ...finish(), kind: 'output_limit', text: '', textCommitVersion: 'provider-finished-text/v1',
            outputBoundary: 'no-visible-output/v1', usageReported: false, reasoningOutputObserved: 'provider-thinking/v1',
            failureDiagnostic: { contract: 'model-failure-diagnostic/v1', protocol: 'openai-chat',
              phase: 'stream', code: 'reasoning_window_elapsed' } };
        }
        elapsed = 152_220;
        const metered = !scenario.endsWith('-unmetered');
        return { ...finish(), kind: 'output_limit', text: '', textCommitVersion: 'provider-finished-text/v1',
          outputBoundary: 'no-visible-output/v1', usageReported: metered,
          ...(metered ? {} : { reasoningOutputObserved: 'provider-thinking/v1' }),
          usage: metered ? { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192 } : emptyUsage() };
      }
      if (secondCutoff && requests === cutoffRecoveryRequest) {
        assert.deepEqual(receipts, [0, 1]);
        if (localReasoningWindow) assert.equal(request.reasoningOnlyWindowMs, undefined);
        assert.deepEqual(request.toolChoice, scenario.endsWith('-unmetered') ? undefined
          : { type: 'function', function: { name: 'edit_workspace_file' } });
        assert.equal(request.profile.maxOutputTokens, config.profile.maxOutputTokens);
        if (rejectedSelection) return failedChoice;
      }
      if (prematureDraft && requests === repairRequest + 1) {
        assert.deepEqual(receipts, [0, 1]);
        const state = store.load(scope, 'run').snapshot;
        const checked = { ...state, workspaceDirtySinceCheckpoint: true };
        assert.equal(reduceModel(checked, finish(), config, 0, 0, digest).phase, 'preparing_context');
        const unchecked = { ...checked, lastWorkspaceMutationToolCall: state.verificationToolCalls + 1 };
        assert.equal(reduceModel(unchecked, finish(), config, 0, 0, digest).phase, 'verifying');
        return { ...finish(), text: 'I could not finish the repair.' };
      }
      if (inputLimited && requests === repairRequest + 1) {
        assert.deepEqual(receipts, [0, 1]);
        assert.ok(request.messages.some(message => message.callId === (reuseSupport ? 'original-support-1' : 'support-read')));
        return { ...finish(), kind: 'provider_retryable_error', text: '', failureKind: 'rate_limit', retryAfterMs: 1,
          failureDiagnostic: { contract: tokensPerMinute ? 'model-failure-diagnostic/v5' : 'model-failure-diagnostic/v4',
            protocol: 'openai-chat', phase: 'http-error', code: 'http_rate_limit', httpStatus: 429,
            gateway: tokensPerMinute ? { rateLimitUnit: 'tokens_per_minute' } : { type: 'IPM Ratelimit' } } };
      }
      if (draftCutoff && requests === repairRequest + 1) {
        assert.deepEqual(receipts, [0, 1]);
        return { ...finish(), kind: 'output_limit', text: 'I would edit the remaining case by',
          textCommitVersion: 'provider-finished-text/v1', outputBoundary: 'assistant-text/v1' };
      }
      if (draftCutoff && requests === repairRequest + 2) {
        assert.equal(request.toolChoice, balanced ? 'required' : undefined);
        if (balanced) assert.deepEqual(request.tools.map(tool => tool.name), ['edit_workspace_file']);
        if (rejectedSelection) return failedChoice;
      }
      if (inputLimited && requests === repairRequest + 2) {
        assert.deepEqual(request.toolChoice, focusedQuotaRepair
          ? { type: 'function', function: { name: 'edit_workspace_file' } } : undefined);
        if (rejectedSelection) return failedChoice;
        if (unchangedEdit) return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'unchanged-edit', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
        if (retryFocusedSelection) return { ...finish(), kind: 'provider_retryable_error', text: '', failureKind: 'rate_limit',
          retryAfterMs: 1, failureDiagnostic: { contract: 'model-failure-diagnostic/v4', protocol: 'openai-chat', phase: 'http-error',
            code: 'http_rate_limit', httpStatus: 429, gateway: { type: 'IPM Ratelimit' } } };
      }
      if (oneExtraRequest && requests === repairRequest + 3) {
        assert.equal(request.toolChoice, undefined);
        assert.ok(request.tools.some(tool => tool.name === 'read_workspace_file'));
      }
      if (followupRevision && requests === cutoffRecoveryRequest + 1) {
        assert.deepEqual(receipts, [0, 1, 2]);
        assert.equal(recoveryReads, 2);
        assert.equal(request.toolChoice, undefined, 'The next revision uses the normal selection policy.');
        assert.ok(!request.messages.some(message => message.callId === 'support-read' || message.content.includes('module.exports = 1;')));
        assert.ok(request.messages.some(message => message.role === 'tool' && message.name === 'read_workspace_file'
          && message.content.includes('module.exports = 2;')));
        assert.ok(request.messages.some(message => message.kind === 'verification_observation'));
        checkSupport(request);
        return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'third-repair', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
      }
      if (needsFollowup && requests === cutoffRecoveryRequest + Number(oneExtraRequest)) {
        const state = store.load(scope, 'run').snapshot;
        if (unchangedEdit) {
          assert.equal(state.workspaceDirtySinceCheckpoint, false);
          assert.equal(state.preparedContext.balancedRepair, true);
          assert.equal(state.verification.workspaceRevision, 'v1');
          assert.ok(request.messages.some(message => message.callId === 'unchanged-edit' && message.content.includes('unchanged')));
        }
        assert.equal(state.reasoningStallRetry, secondCutoff);
        assert.equal(state.verification.status, 'failed');
        assert.deepEqual(receipts, [0, 1]);
        if (inputLimited) {
          assert.equal(recoveryReads, Number(balanced));
          assert.equal(request.messages.some(message => message.callId === 'support-read'), !focusedQuotaRepair);
          assert.equal(request.messages.some(message => message.role === 'tool' && message.name === 'read_workspace_file'
            && message.content.includes('module.exports = 1;')), focusedQuotaRepair);
          if (balanced) assert.ok(state.messages.some(message => message.role === 'tool' && message.name === 'read_workspace_file'
            && message.content.includes('module.exports = 1;')), 'The speculative source stays in the journal.');
          assert.ok(request.messages.some(message => message.role === 'tool' && message.name === 'run_command'));
          assert.ok(request.messages.some(message => message.kind === 'verification_observation'));
          const continuity = messages => JSON.parse(messages.filter(message => message.kind === 'execution_continuity_state').at(-1).content);
          assert.ok(continuity(state.messages).verification, 'The ledger keeps the actual verification observation');
          assert.equal(Boolean(continuity(request.messages).verification), !focusedQuotaRepair);
          assert.equal(request.profile.maxOutputTokens, config.profile.maxOutputTokens);
          assert.equal(store.events(scope, 'run').filter(event => event.kind === 'context.balanced_recovery_source_scheduled').length,
            Number(balanced));
          checkSupport(request);
        }
        assert.ok(request.tools.some(tool => tool.name === 'edit_workspace_file'
          && tool.parameters.properties.path.enum[0] === 'module.js'));
        assert.ok(!request.tools.some(tool => tool.name === 'run_command' || tool.name === 'submit_final_output'));
        assert.ok(!request.messages.some(message => message.kind === 'deadline_delivery_policy'));
        if (prematureDraft) {
          assert.equal(state.context.repairDraftRetryGoalRevision, state.goalRevision);
          assert.ok(request.messages.some(message => message.kind === 'verification_feedback'
            && message.content.includes('The last response was a draft')));
          const repeat = reduceModel(state, finish(), config, 0, 0, digest);
          assert.equal(repeat.phase, 'verifying', 'A second draft gets normal verification.');
        }
        return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'second-repair', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
      }
      if (firstScopedWireRejection && requests === repairRequest) return failedChoice;
      if (firstScopedThinkingIneffective && requests === repairRequest) return {
        ...finish(), kind: 'output_limit', text: '', outputBoundary: 'tool-call/v1',
        textCommitVersion: 'provider-finished-text/v1', usageReported: true, scopedThinkingOffIneffective: true,
        usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 7663 },
      };
      assert.equal(requests, repairRequest + Number(firstScopedFallback), 'A passing required receipt completes the task.');
      assert.deepEqual(receipts, [0]);
      if (!needsFollowup && !firstScopedWireRejection) {
        assert.equal(request.toolChoice, 'required');
        assert.deepEqual(request.tools.map(tool => tool.name), ['edit_workspace_file']);
      }
      assert.ok(!request.messages.some(message => message.kind === 'deadline_delivery_policy'));
      if (deadlineExpired) elapsed = 240_001;
      else if (scenario === 'retry-crosses-reserve') elapsed = 211_530;
      if (needsFollowup || firstScopedRecovery) {
        if (needsFollowup && !inputLimited && !secondCutoff) elapsed = 223_261;
        return { ...call('edit_workspace_file'),
          toolCalls: [{ callId: 'first-repair', name: 'edit_workspace_file', arguments: { path: 'module.js' } }] };
      }
      return call('edit_workspace_file');
    } },
    tools: { async execute({ call: action }) {
      if (firstScopedRecovery && action.name === 'read_workspace_file') return { status: 'ok',
        content: { ok: true, path: 'module.js', content: '1 | module.exports = 0;',
          partial: !completeFirstSource, truncated: false } };
      if (inputLimited && action.name === 'read_workspace_file') {
        const { path } = action.arguments;
        if (action.callId !== 'support-read' && !action.callId.startsWith('original-support-')) recoveryReads++;
        if (sourceTail && path === 'module.js')
          assert.deepEqual(action.arguments, { path: 'module.js', include_line_numbers: false, max_chars: 24_000 });
        return { status: 'ok', content: { ok: true, path,
          content: path === 'module.js' ? `1 | module.exports = ${revision};` + (oversizedRead ? 'large source '.repeat(2000) : '')
            : reuseSupport && path === 'support.js' ? '1 | check the expected value'
              : reuseSupport && path === 'stale.js' ? '1 | this file has since changed'
                : 'old support text '.repeat(1000),
          partial: incompleteRead && path === 'module.js', truncated: false,
          read_range: { start: 1, end: 1 }, total_lines: 1 } };
      }
      if (action.name === 'read_workspace_file') return { status: 'ok', content: 'source' };
      if (action.name === 'edit_workspace_file') {
        if (action.callId === 'unchanged-edit') return { status: 'ok', content: { ok: true, path: 'module.js', unchanged: true } };
        elapsed += 100;
        revision++;
        return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['module.js'] };
      }
      assert.equal(action.arguments.command, 'npm test');
      assert.ok(!receipts.includes(revision), 'Do not rerun an acceptance command on a checked revision.');
      receipts.push(revision);
      return { status: 'ok', content: { backend: 'sandbox/local_process', evidence_incomplete: false,
        exit_code: revision === passingRevision ? 0 : 1 } };
    } },
    verification: {
      workspaceAcceptance: route === 'fixed' ? () => 'ready'
        : run => run.context.routedLeadRepairGoal === run.goalRevision ? 'ready' : 'lead_repair',
      async verify(request) {
        const status = receipts.includes(revision) ? revision === passingRevision ? 'passed' : 'failed' : 'not_run';
        return verificationReport(request, { status: status === 'not_run' ? 'unverified' : status, workspaceDependency: 'required',
          checks: [{ id: check.id, status, verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
            repairable: status !== 'passed', safeSummary: 'Command status', evidenceRefs: ['current-revision-receipt'] }] });
      },
    },
  } });
  kernel.start(snapshot, config);
  const result = await kernel.runUntilIdle(scope, 'run');
  const expectedOutcome = deadlineExpired ? 'budget_exhausted' : 'verified';
  assert.equal(result.outcome, expectedOutcome, JSON.stringify({ reason: result.reason, receipts, requestsSeen,
    events: store.events(scope, 'run').slice(-12).map(event => event.kind) }));
  if (firstScopedRecovery) assert.equal(Boolean(requestsSeen[repairRequest - 1].scopedActionRetry), completeFirstSource && !firstScopedPartialTool,
    JSON.stringify(requestsSeen));
  if (firstScopedWireRejection) {
    assert.equal(requestsSeen[repairRequest].scopedActionRetry, undefined);
    assert.equal(requestsSeen[repairRequest].choice, undefined);
  }
  if (firstScopedThinkingIneffective) {
    assert.equal(result.context.scopedThinkingOffIneffectiveProfile, config.profile.compatibilityDigest);
    assert.equal(requestsSeen[repairRequest].scopedActionRetry, undefined);
  }
  assert.equal(revision, deadlineExpired ? 0 : passingRevision);
  if (!deadlineExpired) assert.equal(result.verification.workspaceRevision, 'v' + revision);
  assert.deepEqual(receipts, Array.from({ length: revision + 1 }, (_, index) => index));
  assert.equal((await kernel.runUntilIdle(scope, 'run')).outcome, expectedOutcome);
  assert.deepEqual(receipts, Array.from({ length: revision + 1 }, (_, index) => index));
  assert.equal(requests, needsFollowup ? cutoffRecoveryRequest + Number(oneExtraRequest) + Number(followupRevision)
    : repairRequest + Number(firstScopedFallback) + Number(firstContinuationHasRoom));
});

test('a repair stays due for acceptance after later non-mutating receipts in the same batch', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = fixture({
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
    outputRecoveryPolicy: 'response-boundary/v9',
  });
  const edited = { ...snapshot, phase: 'preparing_context', workspaceRevision: 'restored-revision',
    checkpointWorkspaceRevision: 'intermediate-revision', workspaceDirtySinceCheckpoint: true,
    context: { ...snapshot.context, workspaceCursor: `${snapshot.goalRevision}:9:16:`,
      repairAcceptancePending: { goalRevision: snapshot.goalRevision, modelCall: 9 } },
    usage: { ...snapshot.usage, modelCalls: 9, toolCalls: 16 }, lastWorkspaceMutationToolCall: 16 };
  const prepare = state => plan(state, config, { context: false, workspace: true, verification: true }, digest);
  assert.equal(prepare(edited).snapshot.phase, 'verifying');
  assert.equal(prepare(edited).snapshot.candidate.workspaceRevision, 'restored-revision');
  assert.notEqual(prepare({ ...edited, usage: { ...edited.usage, modelCalls: 10 },
    context: { ...edited.context, workspaceCursor: `${snapshot.goalRevision}:10:16:` } }).snapshot.phase, 'verifying');
});

test('a scoped verification repair stays focused through a second cutoff', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const objective = 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
    tools: [tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false }),
      tool({ name: 'write_workspace_file', readOnly: false, concurrentSafe: false }),
      tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }), tool({ name: 'read_command_output' }),
      tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
  });
  const repair = { ...snapshot, goal: objective, reasoningStallRetry: true, continuations: 1,
    context: { reasoningRepairGoalRevision: snapshot.goalRevision }, workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1',
    verification: { status: 'failed', contractRevision: config.contract.revision, workspaceDependency: 'required', workspaceRevision: 'v1',
      checks: [{ status: 'failed', repairable: true, verificationMethod: 'deterministic', verifierId: verifierRef, evidenceRefs: ['receipt'] }] } };
  for (const hasToolFragment of [false, true]) {
    const result = { ...finish(), kind: 'output_limit', text: hasToolFragment ? 'I will edit the implementation.' : '',
      textCommitVersion: 'provider-finished-text/v1', outputBoundary: hasToolFragment ? 'tool-call/v1' : 'no-visible-output/v1',
      usageReported: true, usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: hasToolFragment ? 7800 : 8192 } };
    const changes = reduceModel(repair, result, config, 0, 0, digest);
    const next = { ...repair, ...changes };
    assert.equal(next.phase, 'preparing_context');
    assert.equal(next.continuations, 2);
    assert.equal(next.reasoningStallRetry, true);
    assert.deepEqual(next.pendingTools, []);
    assert.match(next.messages.at(-1).content, /small in-place edit in "module\.js"/);
    assert.equal(next.verification, repair.verification);
    const catalog = modelToolCatalog(next, config);
    assert.deepEqual(catalog.map(item => item.name), ['edit_workspace_file', 'read_workspace_file']);
    assert.deepEqual(catalog[0].parameters.properties.path.enum, ['module.js']);
    const stale = { ...next, workspaceRevision: 'new-revision' };
    assert.ok(modelToolCatalog(stale, config).some(item => item.name === 'run_command'));
    assert.equal(reduceModel(next, result, config, 0, 0, digest).phase, 'paused');
  }
});

test('a stalled repair uses the named source and keeps editing after fresh verification fails', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const objective = 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false }), tool({ name: 'run_command' })],
  });
  const failed = { ...snapshot, goal: objective, reasoningStallRetry: true, continuations: 3,
    context: { reasoningRecoveryViewGoal: snapshot.goalRevision }, usage: { ...snapshot.usage, modelCalls: 2 },
    workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1',
    verification: { status: 'failed', contractRevision: config.contract.revision, workspaceDependency: 'required', workspaceRevision: 'v1',
      checks: [{ status: 'failed', repairable: true, verificationMethod: 'deterministic', verifierId: verifierRef, evidenceRefs: ['receipt'] }] } };
  const read = path => ({ ...call('read_workspace_file'), toolCalls: [{ name: 'read_workspace_file', callId: 'focus', arguments: { path } }] });
  const admitted = reduceModel(failed, read('module.js'), config, 0, 0, digest);
  assert.equal(admitted.phase, 'executing_tools');
  assert.equal(reduceModel(failed, read('other.js'), config, 0, 0, digest).context?.recoveryRepairRead, undefined);
  const ambiguous = { ...failed, goal: 'Inspect module.js and leave it unchanged.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`' };
  assert.equal(reduceModel(ambiguous, read('module.js'), config, 0, 0, digest).context?.recoveryRepairRead, undefined);
  const takeover = { ...failed, continuations: 0, reasoningStallRetry: false, workspaceModifiedPaths: ['module.js'],
    executionRoutingTakeover: { active: { budgetRunId: failed.runId } } };
  assert.ok(reduceModel(takeover, read('module.js'), config, 0, 0, digest).context?.recoveryRepairRead);
  assert.equal(reduceModel(takeover, read('tests.js'), config, 0, 0, digest).context?.recoveryRepairRead, undefined);
  const unchanged = { ...takeover, workspaceModifiedPaths: [],
    goal: '修改范围：只改 module.js，可以局部编辑。\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`' };
  assert.ok(reduceModel(unchanged, read('module.js'), config, 0, 0, digest).context?.recoveryRepairRead);
  assert.equal(reduceModel(unchanged, read('tests.js'), config, 0, 0, digest).context?.recoveryRepairRead, undefined);

  const receipt = { role: 'tool', name: 'read_workspace_file', callId: 'focus', toolOutcome: 'ok', content: 'export default 1;' };
  const scoped = { ...config, hostVerification: { ...config.hostVerification, workspaceScopePath: 'module.js' },
    tools: [...config.tools, tool({ name: 'write_workspace_file', readOnly: false, concurrentSafe: false })] };
  const firstTakeoverTools = modelToolCatalog(unchanged, scoped);
  assert.deepEqual(firstTakeoverTools.map(tool => tool.name), ['edit_workspace_file', 'write_workspace_file', 'read_workspace_file']);
  assert.deepEqual(firstTakeoverTools.slice(0, 2).map(tool => tool.parameters.properties.path.enum), [['module.js'], ['module.js']]);
  for (const state of [{ ...unchanged, executionRoutingTakeover: null }, { ...unchanged, workspaceRevision: 'new-revision' }])
    assert.ok(modelToolCatalog(state, scoped).some(tool => tool.name === 'run_command'));
  const firstRetry = { ...failed, continuations: 1, workspaceModifiedPaths: ['module.js'] };
  const retryTools = modelToolCatalog(firstRetry, scoped);
  assert.deepEqual(retryTools.map(tool => tool.name), ['edit_workspace_file']);
  assert.deepEqual(retryTools[0].parameters.properties.path.enum, ['module.js']);
  const page = (start, end, content) => {
    const request = { name: 'read_workspace_file', callId: 'page-' + start,
      arguments: { path: 'module.js', start_line: start, include_line_numbers: false } };
    return [{ role: 'assistant', content: '', toolCalls: [request] },
      { role: 'tool', name: request.name, callId: request.callId, toolOutcome: 'ok', content: JSON.stringify({
        ok: true, path: 'module.js', read_range: { start, end }, total_lines: 2, partial: true,
        source_sha256: 'a'.repeat(64), content,
      }) }];
  };
  const partialTarget = { ...firstRetry, messages: [...firstRetry.messages, ...page(1, 1, 'const answer = 1;')] };
  const partialTools = modelToolCatalog(partialTarget, scoped);
  assert.deepEqual(partialTools.map(tool => tool.name), ['edit_workspace_file', 'read_workspace_file']);
  assert.deepEqual(partialTools[0].parameters.properties.path.enum, ['module.js']);
  const completeTarget = { ...partialTarget, messages: [...partialTarget.messages, ...page(2, 2, 'export default answer;')] };
  assert.deepEqual(modelToolCatalog(completeTarget, scoped), retryTools);
  const waitingForTail = { ...partialTarget, reasoningStallRetry: false, continuations: 0,
    context: { reasoningRepairGoalRevision: partialTarget.goalRevision } };
  const [lastPageRequest, lastPageReceipt] = page(2, 2, 'export default answer;');
  const pageRequest = reduceModel(waitingForTail, { ...call('read_workspace_file'), toolCalls: lastPageRequest.toolCalls },
    scoped, 0, 0, digest);
  const afterPage = { ...waitingForTail, ...pageRequest, pendingTools: [],
    messages: [...pageRequest.messages, lastPageReceipt] };
  const wrongVersionReceipt = { ...lastPageReceipt, content: JSON.stringify({
    ...JSON.parse(lastPageReceipt.content), source_sha256: 'b'.repeat(64) }) };
  assert.deepEqual(modelToolCatalog(afterPage, scoped), retryTools);
  const changedVersion = { ...afterPage, messages: [...pageRequest.messages, wrongVersionReceipt] };
  assert.ok(modelToolCatalog(changedVersion, scoped).some(definition => definition.name === 'read_workspace_file'));
  const laterAttempt = { ...afterPage, usage: { ...afterPage.usage, modelCalls: afterPage.usage.modelCalls + 1 } };
  assert.ok(modelToolCatalog(laterAttempt, scoped).some(definition => definition.name === 'read_workspace_file'));
  const chat = { ...scoped, profile: { ...scoped.profile, providerFamily: 'openai-chat' } };
  const rejection = reduceModel(laterAttempt, { ...finish(), kind: 'provider_terminal_error', text: '', failureDiagnostic: {
    contract: 'model-failure-diagnostic/v1', protocol: 'openai-chat', phase: 'http-error', code: 'http_client', httpStatus: 400,
  } }, chat, 0, 0, digest);
  assert.equal(rejection.phase, 'preparing_context');
  assert.ok(modelToolCatalog({ ...laterAttempt, ...rejection }, chat)
    .some(definition => definition.name === 'read_workspace_file'));
  const afterSecondCutoff = { ...failed, continuations: 2, context: {} };
  const deniedDiagnostic = reduceModel(afterSecondCutoff, { ...call('run_command'),
    toolCalls: [{ name: 'run_command', callId: 'unavailable-diagnostic', arguments: { command: 'node diagnostic.js' } }] },
  { ...scoped, toolAdmissionPolicy: 'discover-before-retry/v1' }, 0, 0, digest);
  assert.deepEqual(deniedDiagnostic.pendingTools, []);
  assert.equal(deniedDiagnostic.context?.reasoningRepairGoalRevision, afterSecondCutoff.goalRevision);
  const afterDenial = { ...afterSecondCutoff, ...deniedDiagnostic };
  assert.ok(!modelToolCatalog(afterDenial, scoped).some(tool => tool.name === 'run_command'));
  assert.ok(modelToolCatalog(afterDenial, scoped).some(tool => tool.name === 'read_workspace_file'));
  const replacementOnly = { ...scoped, tools: scoped.tools.filter(tool => tool.name !== 'edit_workspace_file') };
  const replacement = modelToolCatalog(firstRetry, replacementOnly).find(tool => tool.name === 'write_workspace_file');
  assert.deepEqual(replacement.parameters.properties.path.enum, ['module.js']);
  const wrongFile = reduceModel({ ...firstRetry, usage: { ...firstRetry.usage, modelCalls: 3 } },
    { ...call('edit_workspace_file'), toolCalls: [{ name: 'edit_workspace_file', callId: 'off-scope', arguments: { path: 'tests.js' } }] }, scoped, 0, 0, digest);
  assert.deepEqual(wrongFile.pendingTools, []);
  assert.equal(JSON.parse(wrongFile.messages.at(-1).content).reason, 'repair_edit_outside_target');
  const rejectedCommand = reduceModel({ ...unchanged, usage: { ...unchanged.usage, modelCalls: 3 } },
    { ...call('run_command'), toolCalls: [{ name: 'run_command', callId: 'shell-diagnostic', arguments: { command: 'npm test' } }] },
    { ...scoped, toolAdmissionPolicy: 'discover-before-retry/v1' }, 0, 0, digest);
  assert.deepEqual(rejectedCommand.pendingTools, []);
  const rejectedCommandReceipt = JSON.parse(rejectedCommand.messages.at(-1).content);
  assert.equal(rejectedCommandReceipt.executed, false);
  assert.match(rejectedCommandReceipt.instruction, /schedules it again after a committed edit/);
  const tookRead = reduceModel(unchanged, read('module.js'), scoped, 0, 0, digest);
  const nextTakeover = { ...unchanged, ...tookRead, pendingTools: [], messages: [...tookRead.messages, receipt] };
  assert.deepEqual(modelToolCatalog(nextTakeover, scoped).map(tool => tool.name), ['edit_workspace_file']);
  const proposed = path => ({ ...call('edit_workspace_file'),
    toolCalls: [{ name: 'edit_workspace_file', callId: 'second', arguments: { path } }] });
  const afterRecoveryRead = { ...failed, ...admitted, pendingTools: [],
    messages: [...admitted.messages, receipt], usage: { ...failed.usage, modelCalls: 3 } };
  const recoveringEdit = reduceModel(afterRecoveryRead, proposed('module.js'), scoped, 0, 0, digest);
  assert.equal(recoveringEdit.phase, 'executing_tools');
  assert.equal(recoveringEdit.context?.repairAcceptancePending?.goalRevision, failed.goalRevision);
  assert.equal(recoveringEdit.context?.reasoningRepairGoalRevision, failed.goalRevision);
  const checkFailedAgain = { ...afterRecoveryRead, ...recoveringEdit, pendingTools: [], workspaceRevision: 'v2',
    checkpointWorkspaceRevision: 'v2', verification: { ...failed.verification, workspaceRevision: 'v2' } };
  assert.ok(!modelToolCatalog(checkFailedAgain, scoped).some(tool => tool.name === 'run_command'));
  assert.ok(modelToolCatalog({ ...checkFailedAgain, workspaceRevision: 'v3' }, scoped)
    .some(tool => tool.name === 'run_command'), 'A check for an old revision cannot restrict the next repair.');
  const checkCommand = { name: 'run_command', callId: 'acceptance', arguments: { command: 'npm test' } };
  const logRead = { name: 'read_command_output', callId: 'log', arguments: { task_id: 'completed-check' } };
  const logOutput = { ok: true, task_id: 'completed-check', status: 'failed', exit_code: 1,
    stdout: 'First assertion failed.', stderr: '', stdout_cursor: 23, stderr_cursor: 0,
    evidence_incomplete: false, output_may_be_truncated: false };
  const withLog = (call, output, checkedRevision = 'v2') => ({ ...checkFailedAgain, messages: [...checkFailedAgain.messages,
    { role: 'assistant', content: '', toolCalls: [checkCommand] },
    { role: 'tool', name: checkCommand.name, callId: checkCommand.callId, toolOutcome: 'ok',
      content: JSON.stringify({ command: 'npm test', task_id: 'completed-check', status: 'failed', exit_code: 1,
        backend: 'sandbox/local_process', evidence_incomplete: false,
        workspace_observation: { status: 'captured', revision: checkedRevision } }) },
    { role: 'assistant', content: '', toolCalls: [call] },
    { role: 'tool', name: call.name, callId: call.callId, toolOutcome: 'ok', content: JSON.stringify(output) },
  ] });
  const logScope = { ...scoped, tools: [...scoped.tools, tool({ name: 'read_command_output' })] };
  const logAvailable = run => modelToolCatalog(run, logScope).some(tool => tool.name === 'read_command_output');
  assert.equal(logAvailable(checkFailedAgain), true);
  assert.equal(logAvailable(withLog(logRead, logOutput)), false);
  const afterLogAndSource = withLog(logRead, logOutput);
  afterLogAndSource.messages.push({ ...receipt, callId: 'another-source-read' });
  assert.equal(logAvailable(afterLogAndSource), false);
  const fullSource = (id, hash = 'a'.repeat(64)) => [
    { role: 'assistant', content: '', toolCalls: [{ name: 'read_workspace_file', callId: id, arguments: { path: 'module.js' } }] },
    { ...receipt, callId: id, content: JSON.stringify({ ok: true, path: 'module.js', content: '1 | export default 1;',
      source_sha256: hash, partial: false, truncated: false, read_range: { start: 1, end: 1 }, total_lines: 1 }) },
  ];
  const afterSources = (...sources) => ({ ...afterLogAndSource,
    messages: [...afterLogAndSource.messages, ...sources.flat()] });
  const recoveryTools = (...sources) => modelToolCatalog(afterSources(...sources), logScope).map(tool => tool.name);
  assert.ok(recoveryTools(fullSource('first-full')).includes('read_workspace_file'));
  assert.ok(recoveryTools(fullSource('first-full'), fullSource('new-content', 'b'.repeat(64))).includes('read_workspace_file'));
  assert.ok(recoveryTools(fullSource('first-full'), fullSource('same-content')).includes('read_workspace_file'));
  const unchangedAttempt = [
    { role: 'assistant', content: '', toolCalls: proposed('module.js').toolCalls },
    { role: 'tool', name: 'edit_workspace_file', callId: 'second', toolOutcome: 'ok',
      content: JSON.stringify({ ok: true, path: 'module.js', unchanged: true }) },
  ];
  assert.ok(recoveryTools(fullSource('first-full'), fullSource('same-content'), unchangedAttempt,
    fullSource('after-edit-attempt')).includes('read_workspace_file'));
  const beforeScopedEdit = afterSources(fullSource('first-full'), fullSource('same-content'));
  const openAiScope = { ...logScope, profile: { ...logScope.profile, providerFamily: 'openai-chat' } };
  const supporting = reduceModel(beforeScopedEdit, read('support.js'), openAiScope, 0, 0, digest);
  assert.equal(supporting.phase, 'executing_tools');
  assert.equal(supporting.pendingTools[0].arguments.path, 'support.js');
  const duplicate = reduceModel(beforeScopedEdit, read('module.js'), openAiScope, 0, 0, digest);
  assert.equal(duplicate.phase, 'preparing_context');
  assert.deepEqual(duplicate.pendingTools, []);
  assert.equal(JSON.parse(duplicate.messages.at(-1).content).reason, 'repair_source_already_read');
  const focusedEdit = { ...beforeScopedEdit, ...duplicate };
  assert.deepEqual(modelToolCatalog(focusedEdit, openAiScope).map(tool => tool.name), ['edit_workspace_file']);
  const toolChoiceRejected = { ...finish(), kind: 'provider_terminal_error', text: '', failureDiagnostic: {
    contract: 'model-failure-diagnostic/v1', protocol: 'openai-chat', phase: 'http-error', code: 'http_client', httpStatus: 400,
  } };
  const claimingFocusedEdit = { ...focusedEdit, usage: { ...focusedEdit.usage, modelCalls: focusedEdit.usage.modelCalls + 1 } };
  const fallback = reduceModel(claimingFocusedEdit, toolChoiceRejected, openAiScope, 0, 0, digest);
  assert.equal(fallback.phase, 'preparing_context');
  assert.equal(fallback.context.automaticRepairToolChoiceAt, claimingFocusedEdit.usage.modelCalls);
  const retry = { ...claimingFocusedEdit, ...fallback, usage: { ...fallback.usage, modelCalls: fallback.usage.modelCalls + 1 } };
  assert.equal(reduceModel(retry, toolChoiceRejected, openAiScope, 0, 0, digest).phase, 'finalizing');
  assert.equal(logAvailable(withLog(logRead, logOutput, 'v1')), true);
  assert.equal(logAvailable(withLog(logRead, { ...logOutput, output_may_be_truncated: true })), true);
  assert.equal(logAvailable(withLog({ ...logRead, arguments: { ...logRead.arguments, stdout_cursor: 23 } }, logOutput)), true);
  const earlierRecovery = { ...withLog(logRead, logOutput), context: { ...admitted.context,
    reasoningRepairGoalRevision: failed.goalRevision } };
  assert.equal(logAvailable(earlierRecovery), true, 'Already persisted recovery requests keep their tool catalog.');
  const anotherLog = (id, output, args = logRead.arguments) => [
    { role: 'assistant', content: '', toolCalls: [{ ...logRead, callId: id, arguments: args }] },
    { ...earlierRecovery.messages.at(-1), callId: id, content: JSON.stringify(output) },
  ];
  const readAgain = (...messages) => ({ ...earlierRecovery, messages: [...earlierRecovery.messages, ...messages.flat()] });
  const repeatedLog = readAgain(anotherLog('repeat', logOutput));
  const followingTools = modelToolCatalog(repeatedLog, logScope).map(tool => tool.name);
  assert.equal(followingTools.includes('read_command_output'), false);
  assert.ok(followingTools.includes('edit_workspace_file'));
  assert.ok(followingTools.includes('read_workspace_file'));
  assert.equal(logAvailable(readAgain(anotherLog(logRead.callId, logOutput))), true);
  assert.equal(logAvailable(readAgain(anotherLog('partial', { ...logOutput, evidence_incomplete: true }))), true);
  assert.equal(logAvailable(readAgain(anotherLog('changed', { ...logOutput, stderr: 'Additional diagnosis.' }))), true);
  assert.equal(logAvailable(readAgain(anotherLog('page', logOutput, { ...logRead.arguments, stdout_cursor: 23 }))), true);
  assert.equal(logAvailable(readAgain(anotherLog('repeat', logOutput), fullSource('support-read'))), true);
  assert.equal(logAvailable({ ...repeatedLog, workspaceRevision: 'v3' }), true);
  const claiming = { ...nextTakeover, usage: { ...nextTakeover.usage, modelCalls: 3 } };
  const rejectedScope = reduceModel(claiming, proposed('tests.js'), scoped, 0, 0, digest);
  assert.deepEqual(rejectedScope.pendingTools, []);
  assert.equal(JSON.parse(rejectedScope.messages.at(-1).content).reason, 'repair_edit_outside_target');
  const scopedEdit = reduceModel(claiming, proposed('module.js'), scoped, 0, 0, digest);
  assert.equal(scopedEdit.phase, 'executing_tools');
  assert.equal(scopedEdit.context.repairAcceptancePending.goalRevision, unchanged.goalRevision);

  const takeoverStart = { ...unchanged, phase: 'preparing_context',
    executionRoutingTakeover: { active: { budgetRunId: unchanged.runId, compactionDigest: 'sealed-summary',
      startedModelCalls: unchanged.usage.modelCalls } } };
  const prepare = state => plan(state, scoped, { context: false, workspace: false, verification: false }, digest);
  const source = prepare(takeoverStart);
  assert.equal(source.events[0].kind, 'routing.takeover_source_scheduled');
  const [sourceRead] = source.snapshot.pendingTools;
  assert.equal(sourceRead.name, 'read_workspace_file');
  assert.deepEqual(sourceRead.arguments, { path: 'module.js' });
  assert.equal(source.snapshot.usage.modelCalls, takeoverStart.usage.modelCalls);
  assert.ok(!prepare({ ...takeoverStart, executionRoutingTakeover: null }).events
    .some(event => event.kind === 'routing.takeover_source_scheduled'));
  for (const incomplete of [false, true]) {
    const sourceResult = { ...receipt, callId: sourceRead.callId,
      content: JSON.stringify({ ok: true, path: 'module.js', partial: incomplete, truncated: incomplete, content: 'export default 1;' }) };
    const continuity = { role: 'user', kind: 'execution_continuity_state',
      content: JSON.stringify({ type: 'execution_continuity_state', goalRevision: unchanged.goalRevision }) };
    const returned = { ...source.snapshot, phase: 'preparing_context', pendingTools: [],
      messages: [...source.snapshot.messages, sourceResult, continuity] };
    const firstRequestTools = modelToolCatalog(returned, scoped);
    assert.deepEqual(firstRequestTools.map(tool => tool.name), incomplete
      ? ['edit_workspace_file', 'write_workspace_file', 'read_workspace_file'] : ['edit_workspace_file', 'read_workspace_file']);
    assert.deepEqual(firstRequestTools[0].parameters.properties.path.enum, ['module.js']);
    const requesting = { ...returned, usage: { ...returned.usage, modelCalls: returned.usage.modelCalls + 1 } };
    const supportRead = reduceModel(requesting, read('tests.js'), scoped, 0, 0, digest);
    assert.equal(supportRead.pendingTools[0]?.arguments.path, 'tests.js');
    assert.deepEqual(reduceModel(requesting, proposed('tests.js'), scoped, 0, 0, digest).pendingTools, []);
    if (!incomplete) {
      const { takeoverSupportRead: _newCatalog, ...legacyContext } = returned.context;
      assert.deepEqual(modelToolCatalog({ ...returned, context: legacyContext }, scoped).map(tool => tool.name), ['edit_workspace_file']);
    }
    assert.ok(!prepare(returned).events.some(event => event.kind === 'routing.takeover_source_scheduled'));
  }

  // An opening read that stopped before the end of the file is completed with one more page
  // before the first request of the takeover model. The Parser rounds had the takeover model
  // spend its own calls on that part of the file.
  {
    const page = (callId, range, total) => ({ ...receipt, callId, content: JSON.stringify({ ok: true, path: 'module.js',
      partial: range.start !== 1 || range.end !== total, truncated: range.end !== total, content: 'export default 1;',
      read_range: range, total_lines: total }) });
    const opened = { ...source.snapshot, phase: 'preparing_context', pendingTools: [],
      messages: [...source.snapshot.messages, page(sourceRead.callId, { start: 1, end: 120 }, 260)] };
    const tail = prepare(opened);
    // Only a reader that can start at a line can read the rest.
    assert.ok(!tail.events.some(event => event.kind === 'routing.takeover_source_tail_scheduled'));
    const paged = { ...scoped, tools: scoped.tools.map(definition => definition.name !== 'read_workspace_file' ? definition : tool({ ...definition,
      parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 }, include_line_numbers: { type: 'boolean' } }, required: ['path'] } })) };
    const planPage = state => plan(state, paged, { context: false, workspace: false, verification: false }, digest);
    const tails = state => planPage(state).events.filter(event => event.kind === 'routing.takeover_source_tail_scheduled');
    assert.equal(tails(opened).length, 1);
    const [tailRead] = planPage(opened).snapshot.pendingTools;
    assert.equal(tailRead.name, 'read_workspace_file');
    assert.deepEqual(tailRead.arguments, { path: 'module.js', start_line: 121, include_line_numbers: false });
    assert.equal(tail.snapshot.usage.modelCalls, opened.usage.modelCalls);
    // One page more, whether or not it reaches the end, and none for a file read in full.
    const afterTail = planPage(opened).snapshot;
    const finished = { ...afterTail, phase: 'preparing_context', pendingTools: [],
      messages: [...afterTail.messages, page(tailRead.callId, { start: 121, end: 260 }, 260)] };
    assert.equal(tails(finished).length, 0);
    const stillOpen = { ...finished, messages: [...finished.messages.slice(0, -1), page(tailRead.callId, { start: 121, end: 200 }, 260)] };
    assert.equal(tails(stillOpen).length, 0);
    const whole = { ...opened, messages: [...opened.messages.slice(0, -1), page(sourceRead.callId, { start: 1, end: 260 }, 260)] };
    assert.ok(!prepare(whole).events.some(event => event.kind === 'routing.takeover_source_tail_scheduled'));
    assert.ok(!prepare({ ...opened, usage: { ...opened.usage, modelCalls: opened.usage.modelCalls + 1 } }).events
      .some(event => event.kind === 'routing.takeover_source_tail_scheduled'));
  }

  const readable = { ...scoped, tools: scoped.tools.map(definition => definition.name !== 'read_workspace_file' ? definition : {
    ...definition, parameters: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' },
      include_line_numbers: { type: 'boolean' }, max_chars: { type: 'integer', minimum: 1000, maximum: 100000 } }, required: ['path'] },
  }) };
  const boundedTakeover = { ...takeoverStart, executionRoutingTakeover: { active: { ...takeoverStart.executionRoutingTakeover.active,
    limits: { contextWindow: 128000, maxInputTokens: 22000, maxOutputTokens: 8192, maxModelCalls: 6 } } } };
  const readerCall = plan(boundedTakeover, readable, { context: false, workspace: false, verification: false }, digest).snapshot.pendingTools[0];
  assert.deepEqual(readerCall.arguments, { path: 'module.js', include_line_numbers: false, max_chars: 22000 });

  const lastRepair = { ...boundedTakeover, preparedContext: null, workspaceRevision: 'v2', checkpointWorkspaceRevision: 'v2',
    verification: { ...boundedTakeover.verification, workspaceRevision: 'v2' }, workspaceObservationStatus: 'captured',
    workspaceDirtySinceCheckpoint: false, workspaceModifiedPaths: ['module.js'],
    usage: { ...boundedTakeover.usage, modelCalls: 9 }, context: { takeoverSourceRead: 'sealed-summary' },
    executionRoutingTakeover: { active: { ...boundedTakeover.executionRoutingTakeover.active,
      startedModelCalls: 3, repairModelCalls: 1 } } };
  const effectiveConfig = routingConfiguration(lastRepair, readable);
  const repairPlan = state => plan(state, effectiveConfig, { context: false, workspace: false, verification: false }, digest);
  const refreshed = repairPlan(lastRepair);
  assert.equal(refreshed.events[0].kind, 'routing.takeover_repair_source_scheduled');
  const [repairRead] = refreshed.snapshot.pendingTools;
  assert.notEqual(repairRead.callId, readerCall.callId);
  assert.deepEqual(repairRead.arguments, { ...readerCall.arguments, max_chars: 24_000 });
  assert.equal(refreshed.snapshot.usage.modelCalls, lastRepair.usage.modelCalls);
  assert.deepEqual(refreshed.snapshot.verification, lastRepair.verification);
  for (const incomplete of [false, true]) {
    const currentReceipt = { ...receipt, callId: repairRead.callId, content: JSON.stringify({
      ok: true, path: 'module.js', partial: incomplete, truncated: incomplete, content: 'export default 2;' }) };
    const state = { ...refreshed.snapshot, phase: 'preparing_context', pendingTools: [],
      messages: [...refreshed.snapshot.messages, currentReceipt] };
    const catalog = modelToolCatalog(state, effectiveConfig);
    if (incomplete) {
      assert.ok(catalog.some(tool => tool.name === 'read_workspace_file'));
    } else {
      assert.deepEqual(catalog.map(tool => tool.name), ['edit_workspace_file']);
      assert.deepEqual(catalog[0].parameters.properties.path.enum, ['module.js']);
      const request = { ...state, usage: { ...state.usage, modelCalls: state.usage.modelCalls + 1 } };
      assert.equal(reduceModel(request, proposed('module.js'), effectiveConfig, 0, 0, digest).phase, 'executing_tools');
      assert.deepEqual(reduceModel(request, proposed('tests.js'), effectiveConfig, 0, 0, digest).pendingTools, []);
    }
    assert.ok(!repairPlan(state).events.some(event => event.kind === 'routing.takeover_repair_source_scheduled'));
  }
  for (const unavailable of [
    { workspaceDirtySinceCheckpoint: true }, { usage: { ...lastRepair.usage, modelCalls: 8 } },
    { verification: { ...lastRepair.verification, workspaceRevision: 'stale' } },
  ]) assert.ok(!repairPlan({ ...lastRepair, ...unavailable }).events
    .some(event => event.kind === 'routing.takeover_repair_source_scheduled'));

  const ready = { ...failed, ...admitted, pendingTools: [], messages: [...admitted.messages, receipt] };
  const reminder = { role: 'user', kind: 'todo_reminder', content: 'TodoWrite has not been used recently.' };
  for (const catalog of [advertisedTools, modelToolCatalog]) {
    const afterReminder = { ...ready, messages: [...ready.messages, reminder] };
    assert.deepEqual(catalog(afterReminder, config).map(tool => tool.name), ['edit_workspace_file']);
    const steered = { ...ready, messages: [...ready.messages, { role: 'user', kind: 'user_input', content: 'Review only.' }, reminder] };
    assert.ok(catalog(steered, config).some(tool => tool.name === 'read_workspace_file'));
  }
  const [edit] = advertisedTools(ready, config);
  assert.deepEqual(edit.parameters.properties.path.enum, ['module.js']);
  const mixed = ['module.js', 'grade.js'].map((path, i) => ({ callId: String(i), name: 'edit_workspace_file', arguments: { path } }));
  const beforeResponse = { ...ready, usage: { ...ready.usage, modelCalls: 3 } };
  const rejected = reduceModel(beforeResponse, { ...call('edit_workspace_file'), toolCalls: mixed }, config, 0, 0, digest);
  assert.deepEqual(rejected.pendingTools, []);
  assert.ok(rejected.messages.slice(-2).every(message => JSON.parse(message.content).reason === 'repair_edit_outside_target'));
  assert.deepEqual(advertisedTools({ ...beforeResponse, ...rejected }, config)[0].parameters.properties.path.enum, ['module.js']);
  assert.equal(reduceModel(beforeResponse, { ...call('edit_workspace_file'), toolCalls: [mixed[0]] }, config, 0, 0, digest).phase, 'executing_tools');
  for (const catalog of [advertisedTools, modelToolCatalog]) {
    const names = state => catalog(state, config).map(tool => tool.name);
    assert.deepEqual(names(structuredClone(ready)), ['edit_workspace_file']);
    for (const changed of [
      { goalRevision: ready.goalRevision + 1 }, { workspaceRevision: 'v2' }, { verification: null },
      { usage: { ...ready.usage, modelCalls: 3 } }, { queuedGuidance: [{ role: 'user', content: 'Wait.' }] },
      { messages: [...admitted.messages, { ...receipt, toolOutcome: 'error' }] },
      { messages: [...admitted.messages, { ...receipt, callId: 'other' }] },
      { messages: [...ready.messages, { role: 'user', content: 'Read only.' }] },
    ]) assert.ok(names({ ...ready, ...changed }).includes('run_command'), JSON.stringify(changed));
  }
});
