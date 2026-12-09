import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyUsage, MemoryRunStore, NativeKernel, transition } from '../dist/index.mjs';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

const verifierRef = 'engine.workspace-command-receipt';
const command = 'npm test';

// A takeover model used every call it had, the two reserved for repair included, and then let its
// last request run out of the first-action window. The host asks for a return to the original model,
// which still has calls and time to repair and to verify.
test('a takeover that used its calls still returns to the original model once its first-action window closes', async () => {
  const { config, snapshot } = fixture({
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
      streaming: true, streamTimeoutPolicy: 'idle/v1' },
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `' + command + '`',
      acceptance: [acceptance({ verifierRef })] },
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1', enabled: true,
      triggerRatio: .8, targetRatio: .45, summaryMaxTokens: 100, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 1, maxSummaryRetries: 1 },
    limits: { maxWallMs: 240_000, finalizationReserveWallMs: 30_000, maxModelCalls: 15, maxRepairs: 3 },
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
  });
  const active = { modelId: 'slow-model', profileId: 'selected', budgetRunId: snapshot.runId, startedModelCalls: 5,
    repairModelCalls: 2,
    limits: { contextWindow: 24_000, maxInputTokens: 12_000, maxOutputTokens: 8192, maxModelCalls: 6,
      firstActionMs: 25_000, deliveryReserveMs: 30_000, disableSourceSummaryThinking: true },
    compactionDigest: 'earlier-handoff', receiptKeys: [] };
  // Six takeover calls leave no room under the takeover's own limit; the Run itself has two left.
  const start = { ...snapshot, activeElapsedMs: 75_000, phase: 'preparing_context', verificationToolCalls: 0,
    workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1', workspaceObservationStatus: 'captured',
    usage: { ...snapshot.usage, modelCalls: 13 }, continuations: 1, reasoningStallRetry: true,
    executionRoutingTakeover: { evaluated: 'earlier-failure', active, returnRequested: true, cutoffReturnAttempted: true },
    messages: [...snapshot.messages, { role: 'assistant', content: 'Old tentative draft. '.repeat(160) }],
    verification: { status: 'failed', contractRevision: config.contract.revision, workspaceDependency: 'required',
      workspaceRevision: 'v1', checks: [{ id: config.contract.acceptance[0].id, verifierId: verifierRef, verifierVersion: '1',
        status: 'failed', verificationMethod: 'deterministic', repairable: true, safeSummary: 'Expected 14, received 4',
        evidenceRefs: ['original-check'] }] } };

  let clock = 0, revision = 'v1', routingCalls = 0, defaultCalls = 0;
  const checked = ['v1'], requests = [];
  const store = new MemoryRunStore();
  const kernel = new NativeKernel({ store, digest, owner: 'takeover-return', monotonicNow: () => clock,
    routingTakeover: { enabled: () => true, returnsAfterCutoff: () => true, returnsToDefault: () => false,
      async select() { return null; } },
    ports: {
      context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1',
        async countText({ text }) { return Math.ceil(text.length / 4); },
        async countRequest({ messages }) {
          return 100 + Math.ceil(messages.reduce((n, m) => n + (m.content?.length ?? 0), 0) / 4);
        } } },
      workspace: { async observe() { return { status: 'ok', revision, changedPaths: [] }; } },
      model: { async generate(request) {
        if (request.purpose === 'compaction')
          return { kind: 'final_candidate', text: 'The bound check failed on v1. Repair and recheck.', toolCalls: [], usage: emptyUsage() };
        if (request.routingModel) { routingCalls++; return { kind: 'final_candidate', text: 'unused', toolCalls: [], usage: emptyUsage() }; }
        defaultCalls++;
        requests.push(request);
        return { kind: 'tool_calls', text: '', usage: emptyUsage(),
          toolCalls: [{ name: 'edit_workspace_file', callId: 'default-edit', arguments: { path: 'module.js' } }] };
      } },
      tools: { async execute({ call }) {
        if (call.name === 'read_workspace_file') return { status: 'ok', content:
          { ok: true, path: 'module.js', content: 'return 4;', partial: false, truncated: false } };
        if (call.name === 'edit_workspace_file') { revision = 'v2';
          return { status: 'ok', content: 'Changed', workspaceChangedPaths: ['module.js'] }; }
        assert.equal(call.arguments.command, command);
        checked.push(revision);
        return { status: 'ok', content: { exit_code: revision === 'v2' ? 0 : 1, backend: 'sandbox/local_process', evidence_incomplete: false } };
      } },
      verification: { async verify(request) {
        const status = !checked.includes(revision) ? 'not_run' : revision === 'v2' ? 'passed' : 'failed';
        return verificationReport(request, { status: status === 'not_run' ? 'unverified' : status, workspaceDependency: 'required',
          checks: [{ id: config.contract.acceptance[0].id, verifierId: verifierRef, verifierVersion: '1', status,
            verificationMethod: 'deterministic', repairable: status !== 'passed', safeSummary: 'Test ' + status,
            evidenceRefs: ['current-receipt'] }] });
      } },
    } });
  store.create(config, snapshot);
  const lease = store.acquire(scope, 'run', 'earlier-worker', 0, 1000);
  store.commit(scope, 'run', lease, 1, snapshot.revision, transition(snapshot, start, []));
  store.release(scope, 'run', lease);
  const result = await kernel.runUntilIdle(scope, 'run');
  const events = store.events(scope, 'run').map(event => event.kind);
  assert.ok(events.includes('routing.return_compaction_started'), JSON.stringify({ phase: result.phase, reason: result.reason, events }));
  assert.ok(events.includes('routing.return_activated'));
  assert.equal(routingCalls, 0, 'the takeover model is not asked again');
  assert.ok(defaultCalls >= 1);
  assert.equal(result.outcome, 'verified');
  assert.equal(result.usage.modelCalls <= 15, true);
  // The original model resumes the repair without thinking; the phase ends when the check passes.
  assert.equal(requests[0].reasoningCutoffRetry, true);
  assert.equal(result.context.reasoningOffGoalRevision, undefined);
});
