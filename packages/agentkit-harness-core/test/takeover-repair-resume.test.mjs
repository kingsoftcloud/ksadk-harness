import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyUsage, MemoryRunStore, NativeKernel, transition } from '../dist/index.mjs';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

const verifierRef = 'engine.workspace-command-receipt';
const command = 'node --test smoke.test.cjs';

// The failure sample of the recovery cohort. The takeover model used all 18 of its calls, the
// declared check still failed on its last edit, and 3 of the 32 calls of the Run remained.
// A Host joins the lines of the goal with blank lines; the Run is stored with or without the
// declaration bound at the engine entry.
for (const [name, bound, located] of [
  ['stored without a bound declaration', {}, false],
  ['stored with the bound declaration', { workspaceReceiptDelivery: true, acceptanceCommand: command }, false],
  ['stored with the bound declaration, a failure that locates an earlier edit', { workspaceReceiptDelivery: true, acceptanceCommand: command }, true]]) {
  test(`an exhausted takeover keeps two calls to repair its failed check and verifies only the new revision (${name})`, async () => {
    const objective = ['Repair the evaluator.', 'Delivery: workspace and acceptance receipt',
      'Acceptance command: `' + command + '`'].join('\n\n');
    const { config, snapshot } = fixture({
      hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
        evidenceTools: ['run_command'], contextSourceId: null, ...bound },
      outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
      profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
        streaming: true, streamTimeoutPolicy: 'idle/v1' },
      contract: { objective, acceptance: [acceptance({ verifierRef })] },
      contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1', enabled: true,
        triggerRatio: .8, targetRatio: .45, summaryMaxTokens: 100, maxCompactions: null,
        maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 1, maxSummaryRetries: 1 },
      limits: { maxWallMs: 720_000, finalizationReserveWallMs: 30_000, maxModelCalls: 32, maxRepairs: 3 },
      tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
        ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
    });
    // The check on the third revision locates module.js, which is not the latest edit.
    const summary = revision => revision === 'v3' && located ? 'test_eval_parity failed: UnboundLocalError 断言位置：module.js:9:2'
      : 'test_eval_parity failed: UnboundLocalError';
    const checks = (status, revision) => [{ id: config.contract.acceptance[0].id, verifierId: verifierRef, verifierVersion: '1',
      status, verificationMethod: 'deterministic', repairable: status !== 'passed',
      safeSummary: status === 'passed' ? 'Test passed' : summary(revision), evidenceRefs: ['check-' + revision] }];
    const active = { modelId: 'glm-5.4', profileId: 'route', budgetRunId: snapshot.runId, startedModelCalls: 11,
      startingWorkspaceRevision: 'v1',
      limits: { contextWindow: 24_000, maxInputTokens: 12_000, maxOutputTokens: 8192, maxModelCalls: 18, maxRepairModelCalls: 2,
        firstActionMs: 25_000, deliveryReserveMs: 30_000, disableSourceSummaryThinking: true },
      compactionDigest: 'handoff', receiptKeys: [] };
    const start = { ...snapshot, activeElapsedMs: 200_000, phase: 'preparing_context', verificationToolCalls: 0,
      workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1', workspaceObservationStatus: 'captured',
      usage: { ...snapshot.usage, modelCalls: 11 },
      executionRoutingTakeover: { evaluated: 'earlier-failure', active },
      verification: { status: 'failed', contractRevision: config.contract.revision,
        workspaceDependency: 'required', workspaceRevision: 'v1', checks: checks('failed', 'v1') } };

    let clock = 0, edits = 0, routingCalls = 0, defaultCalls = 0, requestsAtPass = -1;
    const effects = [], checked = [], requests = [];
    const store = new MemoryRunStore();
    const kernel = new NativeKernel({ store, digest, owner: 'takeover-repair', monotonicNow: () => clock,
      routingTakeover: { enabled: () => true, returnsToDefault: () => false, async select() { return null; } },
      ports: {
        context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1',
          async countText({ text }) { return Math.ceil(text.length / 4); },
          async countRequest({ messages }) {
            return 100 + Math.ceil(messages.reduce((total, message) => total + (message.content?.length ?? 0), 0) / 4);
          } } },
        workspace: { async observe() { return { status: 'ok', revision: 'v' + (1 + edits), changedPaths: [] }; } },
        model: { async generate(request) {
          if (request.purpose === 'compaction')
            return { kind: 'final_candidate', text: 'The bound check failed. Repair and recheck.', toolCalls: [], usage: emptyUsage() };
          clock += 5_000;
          const call = (name, callId, args) => ({ kind: 'tool_calls', text: '', usage: emptyUsage(),
            toolCalls: [{ name, callId, arguments: args }] });
          if (request.routingModel) {
            requests.push({ call: ++routingCalls, tools: request.tools.map(item => item.name), messages: request.messages });
            // Two edits form two revisions. Then nothing changes until the takeover calls are used.
            if (routingCalls === 1) return call('edit_workspace_file', 'takeover-edit', { path: 'module.js', old_text: 'return 4;', new_text: 'return 5;' });
            if (routingCalls === 2) return call('edit_workspace_file', 'takeover-edit-helper', { path: 'helper.js', old_text: 'a', new_text: 'b' });
            if (routingCalls <= 18) return call('read_workspace_file', 'takeover-read-' + routingCalls, { path: 'notes.txt' });
            // The reserved repair calls edit the file the failures kept pointing at.
            return call('edit_workspace_file', 'takeover-repair-' + routingCalls, { path: 'module.js', old_text: 'return 5;', new_text: 'return 6;' });
          }
          defaultCalls++;
          return { kind: 'final_candidate', text: 'Done', toolCalls: [], usage: emptyUsage() };
        } },
        tools: { async execute({ call }) {
          effects.push(call.name + ':' + (call.arguments.path ?? call.arguments.command));
          if (call.name === 'read_workspace_file') return { status: 'ok', content: { ok: true, path: call.arguments.path,
            content: call.arguments.path === 'module.js' ? 'def score():\n    return 5\n' : 'Helper.', partial: false, truncated: false } };
          if (call.name === 'edit_workspace_file') {
            edits++;
            return { status: 'ok', content: 'Changed', workspaceChangedPaths: [call.arguments.path] };
          }
          assert.equal(call.arguments.command, command);
          const revision = 'v' + (1 + edits);
          checked.push(revision);
          if (revision === 'v4') requestsAtPass = requests.length;
          return { status: 'ok', content: { command, exit_code: revision === 'v4' ? 0 : 1, backend: 'sandbox/local_process',
            evidence_incomplete: false, stdout: 'not ok 1 - test_eval_parity\n#  UnboundLocalError' } };
        } },
        verification: { async verify(request) {
          const revision = 'v' + (1 + edits);
          const status = !checked.includes(revision) ? 'not_run' : revision === 'v4' ? 'passed' : 'failed';
          return verificationReport(request, { status: status === 'not_run' ? 'unverified' : status, workspaceDependency: 'required',
            checks: checks(status, revision) });
        } },
      } });
    store.create(config, snapshot);
    const lease = store.acquire(scope, 'run', 'earlier-worker', 0, 1000);
    store.commit(scope, 'run', lease, 1, snapshot.revision, transition(snapshot, start, []));
    store.release(scope, 'run', lease);
    const result = await kernel.runUntilIdle(scope, 'run');
    const events = store.events(scope, 'run');

    // The takeover used its 18 calls, and one of the two reserved repair calls was enough.
    assert.equal(result.outcome, 'verified', JSON.stringify({ reason: result.reason, verification: result.verification?.reason,
      routingCalls, defaultCalls, effects, checked }));
    assert.equal(routingCalls, 19);
    // Nothing asks the model once the current revision passes its required check, so a
    // throttled model cannot hold back a delivery that is already complete.
    assert.equal(requestsAtPass, 19);
    assert.equal(requests.length, requestsAtPass);
    assert.equal(defaultCalls, 0);
    assert.ok(result.usage.modelCalls <= 32, 'the outer budget of 32 calls still holds: ' + result.usage.modelCalls);
    // Each committed edit forms a revision that is checked before the takeover model is asked again.
    assert.deepEqual(effects.slice(0, 3), ['edit_workspace_file:module.js', 'run_command:' + command, 'read_workspace_file:module.js']);
    // Every revision is checked once, and only the repaired revision is checked after the repair.
    assert.deepEqual(checked, ['v2', 'v3', 'v4']);
    assert.equal(events.filter(event => event.kind === 'verification.command_scheduled').length, 3);
    // A failed revision hands its related source to the repair once: the file the failure locates
    // when it locates one that this Run edited, else the file of the latest committed edit.
    const sources = effects.filter(effect => /^read_workspace_file:(module|helper)\.js$/.test(effect));
    assert.deepEqual(sources, located ? ['read_workspace_file:module.js', 'read_workspace_file:module.js']
      : ['read_workspace_file:module.js', 'read_workspace_file:helper.js']);
    assert.equal(events.filter(event => event.kind === 'routing.takeover_failure_source_scheduled').length, 2);
    // Each repair request carries the exit code, the failing test and the related source.
    for (const index of [1, 2]) {
      const repair = requests[index];
      assert.ok(repair.messages.some(message => message.role === 'tool' && String(message.content).includes('"exit_code":1')));
      assert.ok(repair.messages.some(message => String(message.content).includes('test_eval_parity failed')));
      assert.ok(repair.messages.some(message => message.role === 'tool' && String(message.content).includes(index === 1 || located ? 'return 5' : 'Helper')));
      assert.ok(repair.tools.includes('edit_workspace_file'));
    }
    // Old commands never run again: the declared command ran exactly once per revision.
    assert.equal(effects.filter(effect => effect === 'run_command:' + command).length, 3);
  });
}
