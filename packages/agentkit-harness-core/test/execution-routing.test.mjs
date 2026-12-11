import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { advertisedTools, emptyUsage, MemoryRunStore, NativeKernel, observeAcceptanceTimeout, transition } from '../dist/index.mjs';
import { SqliteRunStore } from '@kingsoftcloud/agentkit-harness-node/native/sqlite-store';
import { modelRoutingEvidence, routingTakeoverEvidence, verificationRoutingEvidence } from '../dist/execution-routing-evidence.mjs';
import { routingAdvisorChecks, routingAdvisorHasStalled, routingConsultationEvidence } from '../dist/execution-routing-advisor.mjs';
import { grantRoutingRepair, requestCutoffReturn, routingCutReasoning, takeoverFirstActionMs } from '../dist/execution-routing-takeover.mjs';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

test('only current scoped advice narrows the next repair request', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false,
        parameters: { type: 'object', properties: { path: { type: 'string' } } } }),
      tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
  });
  const failed = { ...snapshot, workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1',
    verification: { status: 'failed', workspaceDependency: 'required', workspaceRevision: 'v1', failureFingerprint: 'failed',
      contractRevision: config.contract.revision, checks: [{ status: 'failed', verifierId: verifierRef,
        verificationMethod: 'deterministic', repairable: true, evidenceRefs: ['receipt'] }] } };
  const advice = { goalRevision: snapshot.goalRevision, workspaceRevision: 'v1', fingerprint: 'failed', focusNextAction: true };
  const advised = { ...failed, context: { ...failed.context, pendingRepairAdvice: advice } };
  const advertised = advertisedTools(advised, config);
  assert.deepEqual(advertised.map(item => item.name), ['edit_workspace_file', 'read_workspace_file']);
  assert.deepEqual(advertised[0].parameters.properties.path.enum, ['module.js']);
  for (const state of [failed, { ...advised, workspaceDirtySinceCheckpoint: true },
    { ...advised, goalRevision: advised.goalRevision + 1 },
    { ...advised, context: { ...advised.context, pendingRepairAdvice: { ...advice, focusNextAction: undefined } } }]) {
    assert.ok(advertisedTools(state, config).some(item => item.name === 'run_command'));
  }
});

test('only a sealed pure-thinking cutoff increments the streak and faults do not supply evidence', () => {
  const { snapshot } = fixture();
  const cutoff = { kind: 'output_limit', text: '', toolCalls: [], usageReported: true,
    outputBoundary: 'no-visible-output/v1', textCommitVersion: 'provider-finished-text/v1',
    usage: { ...emptyUsage(), outputTokens: 4000, reasoningTokens: 4000 } };
  const first = modelRoutingEvidence(snapshot, cutoff, 'first');
  assert.equal(first.pureCutoffsWithoutProgress, 1);
  snapshot.executionRoutingEvidence = first;
  assert.equal(modelRoutingEvidence(snapshot, { ...cutoff, kind: 'provider_retryable_error' }, '429'), undefined);
  assert.equal(modelRoutingEvidence(snapshot, cutoff, 'second').pureCutoffsWithoutProgress, 2);
  const overreported = { ...cutoff, usage: { ...cutoff.usage, outputTokens: 8192, reasoningTokens: 8193 } };
  assert.equal(modelRoutingEvidence(snapshot, overreported, 'unconfirmed').pureCutoffsWithoutProgress, 0);
  assert.equal(modelRoutingEvidence(snapshot, { ...overreported, reasoningOutputObserved: 'provider-thinking/v1' },
    'sealed-thinking').pureCutoffsWithoutProgress, 2);
  assert.equal(overreported.usage.reasoningTokens, 8193);
  assert.equal(modelRoutingEvidence(snapshot, { ...cutoff, outputBoundary: 'tool-call/v1' }, 'partial-tool').pureCutoffsWithoutProgress, 0);
});

const takeoverStreams = {
  cutoff: 'a slow completed cascade cutoff returns once and verifies in the same run',
  'cutoff-summary-required': 'the original executor summarizes a cutoff handback whose context exceeds its window',
  reasoning: 'a reasoning-only first stream returns at its action budget without dispatching a late tool',
  'window-retry': 'a takeover model that reasons past its first window is asked once more and then acts',
  action: 'a tool draft within the first action budget lets the takeover finish and verify',
  'paged-source': 'reading another source page preserves the reasoning deadline until a repair changes the workspace',
  'narrow-read-window': 'a follow-up after reading source returns before consuming the original model repair window',
  'last-slot-activity': 'the last takeover call returns on heartbeat-only output while the outer Run still has room',
  'repair-budget': 'an exhausted takeover reuses fitting context and returns without a summary',
  'repair-budget-summary-required': 'an exhausted takeover summarizes only when the original context does not fit',
  'repair-budget-no-time': 'an exhausted takeover stays paused when the wall deadline cannot fit a handback',
  'repair-budget-no-room': 'an exhausted takeover stays paused when the outer model budget cannot fit a handback',
  'repair-budget-summary-failure': 'a failed handback summary restores the exhausted takeover state without replay',
  'recipient-rejected': 'a rejected takeover request returns to the original model without repeating committed effects',
  'recipient-rejected-last-call': 'a rejected takeover can finish repair with the only remaining model call',
  'recipient-rejected-partial-source': 'a rejected takeover does not require an edit based on an incomplete source read',
  'recipient-rejected-no-calls': 'a rejected takeover does not return after the outer model budget is exhausted',
  'recipient-auth': 'a takeover authentication failure keeps its terminal classification',
};
for (const [stream, title] of Object.entries(takeoverStreams)) test(title, async () => {
  const repairBudget = stream.startsWith('repair-budget');
  const rejected = stream.startsWith('recipient-rejected');
  const partialSource = stream === 'recipient-rejected-partial-source';
  const lastCallAfterRejection = stream === 'recipient-rejected-last-call' || partialSource;
  const noCallsAfterRejection = stream === 'recipient-rejected-no-calls';
  const authFailure = stream === 'recipient-auth';
  const outerCallBudget = noCallsAfterRejection ? 4 : lastCallAfterRejection ? 5 : stream === 'repair-budget-no-room' ? 11 : 15;
  const insufficient = stream === 'repair-budget-no-time' || stream === 'repair-budget-no-room';
  const summaryFailure = stream === 'repair-budget-summary-failure';
  const summaryRequired = summaryFailure || stream === 'repair-budget-summary-required' || stream === 'cutoff-summary-required';
  const lastSlot = stream === 'last-slot-activity';
  const narrowWindow = stream === 'narrow-read-window';
  const startsWithRead = stream.startsWith('cutoff') || stream === 'paged-source' || narrowWindow || lastSlot || rejected || authFailure;
  const yieldsDuringStream = stream === 'reasoning' || stream === 'paged-source' || narrowWindow || lastSlot;
  const windowRetry = stream === 'window-retry', stalls = yieldsDuringStream || windowRetry;
  // A stalled request of a sealed handoff is repeated once while the time and the calls allow it.
  const retried = yieldsDuringStream && !narrowWindow && stream !== 'reasoning' && !lastSlot;
  const verifierRef = 'engine.workspace-command-receipt';
  const verifier = { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
    evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' };
  const { config, snapshot } = fixture({ hostVerification: verifier,
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
      streaming: true, streamTimeoutPolicy: 'idle/v1' },
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1', enabled: true,
      triggerRatio: .8, targetRatio: .45, summaryMaxTokens: 100, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 1, maxSummaryRetries: 1,
      ...(narrowWindow ? { pruneToolResults: true, pruneThresholdTokens: 1024, pruneKeepRecentBatches: 1 } : {}) },
    limits: { maxWallMs: 240_000, finalizationReserveWallMs: 30_000,
      maxModelCalls: outerCallBudget, maxRepairs: 3 },
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
  });
  const checks = (status, evidenceRefs = ['original-check']) => [{ id: config.contract.acceptance[0].id,
    verifierId: verifierRef, verifierVersion: '1', status, verificationMethod: 'deterministic', repairable: status !== 'passed',
    safeSummary: status === 'passed' ? 'Test passed' : 'Expected 14, received 4', evidenceRefs }];
  const active = { modelId: 'slow-model', profileId: 'selected', budgetRunId: snapshot.runId, startedModelCalls: startsWithRead ? 1 : 2,
    ...(repairBudget ? { repairModelCalls: 2 } : {}),
    ...(stream === 'paged-source' || narrowWindow || lastSlot || windowRetry ? { startingWorkspaceRevision: 'v1' } : {}),
    limits: { contextWindow: 24_000, maxInputTokens: 12_000, maxOutputTokens: 8192, maxModelCalls: 6,
      firstActionMs: 25_000, deliveryReserveMs: 30_000, disableSourceSummaryThinking: true },
    compactionDigest: 'earlier-handoff', receiptKeys: [] };
  const activeElapsedMs = stream === 'repair-budget-no-time' ? 188_000 : narrowWindow ? 150_000 : 75_000;
  const readId = narrowWindow ? 'takeover-source-' + digest([snapshot.runId, active.compactionDigest, 'module.js']).slice(0, 24)
    : 'original-read';
  const sourceText = 'x'.repeat(4_500) + 'return 4;';
  const sourceMessages = narrowWindow ? [
    { role: 'assistant', content: '', toolCalls: [{ name: 'read_workspace_file', callId: readId,
      arguments: { path: 'module.js', include_line_numbers: false } }] },
    { role: 'tool', name: 'read_workspace_file', callId: readId, toolOutcome: 'ok',
      content: JSON.stringify({ ok: true, path: 'module.js', content: sourceText, partial: false, truncated: false,
        read_range: { start: 1, end: 1 }, total_lines: 1 }) },
  ] : [];
  const start = { ...snapshot, activeElapsedMs,
    phase: 'preparing_context', verificationToolCalls: 0,
    workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1', workspaceObservationStatus: 'captured',
    usage: { ...snapshot.usage, modelCalls: repairBudget ? 10 : lastSlot ? 5 : 2, toolCalls: narrowWindow ? 1 : 0 },
    executionRoutingTakeover: { evaluated: 'earlier-failure', active },
    ...(repairBudget ? { phase: 'paused', resumePhase: 'preparing_context', reason: 'delivery_repair_budget_exhausted' } : {}),
    messages: [...snapshot.messages, { role: 'assistant', content: 'Old tentative draft. '.repeat(160) }, ...sourceMessages],
    verification: { status: 'failed', contractRevision: config.contract.revision,
      workspaceDependency: 'required', workspaceRevision: 'v1', checks: checks('failed') } };
  const cutoff = { kind: 'output_limit', text: '', toolCalls: [], usageReported: true,
    outputBoundary: 'no-visible-output/v1', textCommitVersion: 'provider-finished-text/v1',
    usage: { ...emptyUsage(), inputTokens: 10000, outputTokens: 8192, reasoningTokens: 8192 },
    transportObservation: { contract: 'model-transport-observation/v1', elapsedMs: 63_000, phase: 'stream', headersMs: 100,
      bodyChunks: 16, bodyBytes: 2048, lastByteMs: 63_000, lastFrameMs: 63_000,
      lastOutputMs: 63_000, lastToolDeltaMs: null } };
  const afterCutoff = { ...start, phase: 'preparing_context', reasoningStallRetry: true };
  assert.ok(requestCutoffReturn(afterCutoff, config, cutoff, 102_000).returnRequested);
  assert.equal(requestCutoffReturn(afterCutoff, config, cutoff, 54_999), undefined);
  assert.equal(requestCutoffReturn(afterCutoff, config, cutoff, 118_000), undefined);
  assert.equal(requestCutoffReturn({ ...afterCutoff, verification: null }, config, cutoff, 85_000), undefined);
  assert.equal(requestCutoffReturn(afterCutoff, config, { ...cutoff, outputBoundary: 'tool-call/v1' }, 85_000), undefined);
  const firstClaim = { ...start, usage: { ...start.usage, modelCalls: active.startedModelCalls + 1 } };
  assert.equal(takeoverFirstActionMs(firstClaim, config, 80_001), 25_000);
  assert.equal(takeoverFirstActionMs(firstClaim, config, 80_000), undefined);
  assert.equal(takeoverFirstActionMs({ ...firstClaim, verification: null }, config, 100_000), undefined);
  assert.equal(takeoverFirstActionMs({ ...firstClaim, workspaceRevision: 'edited', checkpointWorkspaceRevision: 'edited',
    verification: { ...firstClaim.verification, workspaceRevision: 'edited' } }, config, 100_000),
  stream === 'paged-source' || narrowWindow || lastSlot || windowRetry ? undefined : 25_000);
  if (narrowWindow) {
    const followup = { ...firstClaim, usage: { ...firstClaim.usage, modelCalls: firstClaim.usage.modelCalls + 1 } };
    assert.equal(takeoverFirstActionMs(followup, config, 79_000), 12_000);
    assert.equal(takeoverFirstActionMs(followup, config, 55_000), undefined);
  }

  let clock = 0, revision = 'v1', routes = 0, summaries = 0, cutoffs = 0, defaultCalls = 0;
  const effects = [], checked = ['v1'];
  const store = new MemoryRunStore();
  const kernel = new NativeKernel({ store, digest, owner: 'cutoff-return', monotonicNow: () => clock,
    routingTakeover: { enabled: () => true, returnsAfterCutoff: () => true, returnsToDefault: () => repairBudget || rejected || authFailure,
      async select() { routes++; return null; } },
    ports: {
      context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1',
        async countText({ text }) { return Math.ceil(text.length / 4); },
        async countRequest({ messages, purpose }) {
          if (summaryRequired && (repairBudget || cutoffs > 1) && purpose === 'task'
            && messages.some(message => message.content.startsWith('Old tentative draft. ')))
            return config.profile.contextWindow + 100;
          return 100 + Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
        } } },
      workspace: { async observe() { return { status: 'ok', revision, changedPaths: [] }; } },
      model: { async generate(request, emit) {
        if (request.purpose === 'compaction') {
          summaries++; assert.equal(request.routingModel, undefined);
          assert.equal(request.disableRoutingSummaryThinking, true);
          if (summaryFailure) return { kind: 'empty_response', text: '', toolCalls: [], usage: emptyUsage() };
          return { kind: 'final_candidate', text: 'The bound check failed on v1. Repair and recheck.', toolCalls: [], usage: emptyUsage() };
        }
        if (request.routingModel) {
          assert.equal(repairBudget, false, 'A handback does not extend the takeover allocation.');
          assert.equal(request.routingModel.modelId, 'slow-model');
          cutoffs++;
          if (startsWithRead && cutoffs === 1) {
            if (narrowWindow) clock += 15_000;
            return { kind: 'tool_calls', text: '', usage: emptyUsage(),
              toolCalls: [{ name: 'read_workspace_file', callId: 'original-read', arguments: { path: narrowWindow ? 'test.js' : 'module.js' } }] };
          }
          if (rejected || authFailure) return { kind: 'provider_terminal_error', text: '', toolCalls: [], usage: emptyUsage(),
            failureDiagnostic: { contract: 'model-failure-diagnostic/v1', phase: 'http-error', protocol: 'openai-chat',
              httpStatus: authFailure ? 401 : 400, code: authFailure ? 'http_authentication' : 'http_client' } };
          if (!stream.startsWith('cutoff')) {
            // The repeated request carries the note that asks for the action, and asks the endpoint
            // for a tool call. The first request leaves the choice to the model.
            if (windowRetry && cutoffs > 1) assert.equal(request.toolChoice, 'required');
            if (windowRetry && cutoffs === 1) assert.notEqual(request.toolChoice, 'required');
            // The repeated request carries the reasoning the ended response wrote, as the message
            // before the note that asks for the action.
            if (windowRetry && cutoffs > 1) {
              const carried = request.messages.filter(message => message.kind === 'routing_cut_reasoning');
              assert.equal(carried.length, 1);
              assert.equal(carried[0].role, 'assistant');
              assert.equal(carried[0].toolCalls, undefined);
              assert.equal(carried[0].content, 'Considering the failed check');
              assert.equal(request.messages.at(-2), carried[0]);
              assert.equal(request.messages.at(-1).kind, 'routing_handoff');
              assert.match(JSON.parse(request.messages.at(-1).content).instruction, /The reasoning you had written is kept in your preceding message/);
            }
            if (windowRetry && cutoffs === 1) assert.equal(request.messages.some(message => message.kind === 'routing_cut_reasoning'), false);
            if (windowRetry && cutoffs > 1) return { kind: 'tool_calls', text: '', usage: emptyUsage(),
              toolCalls: [{ name: 'edit_workspace_file', callId: 'takeover-edit', arguments: { path: 'module.js' } }] };
            if (!lastSlot) emit({ kind: 'thinking', text: 'Considering the failed check' });
            clock += 10_000;
            emit(stream === 'action' ? { kind: 'tool_delta', text: '{"path":' } : { kind: 'activity', text: '' });
            clock += stream === 'action' ? 53_000 : narrowWindow ? 1_000 : 16_000;
            emit({ kind: 'activity', text: '' });
            if (stalls) assert.equal(request.signal.reason.code, 'routing_first_action_unavailable');
            return { kind: 'tool_calls', text: '', usage: emptyUsage(), toolCalls: [{ name: 'edit_workspace_file',
              callId: stream === 'action' ? 'takeover-edit' : 'must-not-execute', arguments: { path: 'module.js' } }] };
          }
          clock += 63_000;
          return cutoff;
        }
        defaultCalls++;
        assert.ok(request.messages.some(m => m.kind === 'routing_handoff'));
        assert.ok(request.reasoningActionRecovery);
        if (narrowWindow) {
          assert.deepEqual(request.tools.map(tool => tool.name), ['edit_workspace_file']);
          const source = request.messages.find(message => message.callId === readId);
          assert.equal(JSON.parse(source.content).content, sourceText);
        }
        if (lastCallAfterRejection) {
          assert.equal(request.tools.some(tool => tool.name === 'read_workspace_file'), partialSource);
          if (!partialSource) assert.deepEqual(request.tools.map(tool => tool.name), ['edit_workspace_file']);
        }
        return { kind: 'tool_calls', text: '', usage: emptyUsage(),
          toolCalls: [{ name: 'edit_workspace_file', callId: 'default-edit', arguments: { path: 'module.js' } }] };
      } },
      tools: { async execute({ call }) {
        effects.push(call.name);
        if (call.name === 'read_workspace_file' && call.arguments.path === 'test.js')
          return { status: 'ok', content: { ok: true, path: 'test.js', content: 'Check the value.' } };
        if (call.name === 'read_workspace_file') return { status: 'ok', content:
          { ok: true, path: 'module.js', content: 'return 4;', partial: partialSource, truncated: false } };
        if (call.name === 'edit_workspace_file') {
          assert.equal(call.callId, stream === 'action' || windowRetry ? 'takeover-edit' : 'default-edit');
          revision = 'v2';
          return { status: 'ok', content: 'Changed', workspaceChangedPaths: ['module.js'] };
        }
        assert.ok(!checked.includes(revision));
        checked.push(revision);
        return { status: 'ok', content: { exit_code: revision === 'v2' ? 0 : 1,
          backend: 'sandbox/local_process', evidence_incomplete: false } };
      } },
      verification: { async verify(request) {
        const status = !checked.includes(revision) ? 'not_run' : revision === 'v2' ? 'passed' : 'failed';
        return verificationReport(request, { status: status === 'not_run' ? 'unverified' : status, workspaceDependency: 'required',
          checks: checks(status, ['current-receipt']) });
      } },
    } });
  store.create(config, snapshot);
  const fixtureLease = store.acquire(scope, 'run', 'earlier-worker', 0, 1000);
  store.commit(scope, 'run', fixtureLease, 1, snapshot.revision, transition(snapshot, start, []));
  store.release(scope, 'run', fixtureLease);
  const result = await kernel.runUntilIdle(scope, 'run');
  if (authFailure || noCallsAfterRejection) {
    assert.equal(result.outcome, 'failed');
    assert.equal(result.reason, 'provider_terminal_error');
    assert.equal(defaultCalls, 0);
    assert.deepEqual(effects, ['read_workspace_file']);
    assert.equal(store.events(scope, 'run').some(event => event.kind === 'routing.return_activated'), false);
    return;
  }
  if (insufficient || summaryFailure) {
    assert.equal(result.phase, 'paused');
    assert.equal(result.reason, 'delivery_repair_budget_exhausted');
    assert.equal(result.executionRoutingTakeover.active.modelId, 'slow-model');
    assert.equal(summaries, summaryFailure ? 1 : 0);
    assert.equal(defaultCalls, 0);
    assert.equal(routes, 0);
    assert.deepEqual(effects, []);
    assert.deepEqual(checked, ['v1']);
    return;
  }
  assert.equal(result.outcome, 'verified', JSON.stringify({ reason: result.reason, summaries, cutoffs, defaultCalls, effects,
    elapsed: result.activeElapsedMs,
    events: store.events(scope, 'run').filter(event => /^(routing\.|context\.|run\.|budget\.|effect.failure)/.test(event.kind))
      .map(event => [event.kind, event.payload.reason, event.payload.wallMsRemaining, event.payload.cause]) }));
  assert.equal(result.verification.workspaceRevision, 'v2');
  assert.deepEqual(effects, [...(repairBudget ? [] : ['read_workspace_file']), 'edit_workspace_file', 'run_command']);
  assert.deepEqual(checked, ['v1', 'v2']);
  assert.equal(summaries, summaryRequired ? 1 : 0);
  assert.equal(cutoffs, (repairBudget ? 0 : startsWithRead ? 2 : 1) + (retried ? 1 : 0) + (windowRetry ? 1 : 0));
  assert.equal(defaultCalls, stream === 'action' || windowRetry ? 0 : 1);
  assert.equal(routes, 0);
  assert.equal(result.executionRoutingTakeover.active?.modelId, stream === 'action' || windowRetry ? 'slow-model' : undefined);
  assert.equal(result.executionRoutingTakeover.cutoffReturnAttempted, stream === 'action' || windowRetry || repairBudget || rejected ? undefined : true);
  assert.equal(result.executionRoutingTakeover.repairBudgetReturnAttempted, repairBudget || rejected ? true : undefined);
  if (repairBudget) assert.equal(result.usage.modelCalls, summaryRequired ? 12 : 11);
  if (lastCallAfterRejection) assert.equal(result.usage.modelCalls, outerCallBudget);
  const events = store.events(scope, 'run');
  assert.equal(events.filter(event => event.kind === 'routing.return_activated').length, stream === 'action' || windowRetry ? 0 : 1);
  // The request that reasoned past its window is repeated once, with a note that asks for the action.
  assert.equal(events.filter(event => event.kind === 'routing.action_window_retry').length, retried || windowRetry ? 1 : 0);
  if (windowRetry) assert.equal(events.some(event => event.kind === 'routing.return_requested'), false);
  if (!summaryRequired && stream !== 'action' && !windowRetry && !rejected)
    assert.ok(events.some(event => event.kind === 'routing.return_activated' && event.payload.contextReused === true));
  if (rejected) assert.ok(events.some(event => event.kind === 'routing.return_activated'
    && event.payload.reason === 'recipient_request_rejected' && event.payload.contextReused === true));
  if (yieldsDuringStream) {
    const returned = events.find(event => event.kind === 'routing.return_requested');
    assert.equal(returned.payload.reason, 'first_action_window_exhausted');
    assert.equal(returned.payload.remainingMs, narrowWindow ? 64_000 : retried ? 113_000 : 139_000);
    assert.equal(result.diagnostics.providerUsageIncomplete, true);
  }
});

test('a failed workspace receipt keeps the cutoff incident until verified progress', () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { snapshot, config } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    tools: [tool({ name: 'run_command' })],
    contract: { objective: 'Fix the parser.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
  });
  const cutoff = { kind: 'output_limit', text: '', toolCalls: [], usageReported: true,
    outputBoundary: 'no-visible-output/v1', textCommitVersion: 'provider-finished-text/v1',
    usage: { ...emptyUsage(), outputTokens: 8192, reasoningTokens: 8192, inputTokens: 6000 } };
  snapshot.executionRoutingEvidence = modelRoutingEvidence(snapshot, cutoff, 'cutoff', config);
  const toolResult = { kind: 'tool_calls', text: '', toolCalls: [{ name: 'edit_workspace_file', arguments: {}, callId: 'edit' }],
    usage: { ...emptyUsage(), inputTokens: 7000 } };
  snapshot.executionRoutingEvidence = modelRoutingEvidence(snapshot, toolResult, 'proposal', config);
  assert.equal(snapshot.executionRoutingEvidence.pureCutoffsWithoutProgress, 1);
  assert.equal(snapshot.executionRoutingEvidence.inputTokens, 7000);

  const changes = { verificationToolCalls: snapshot.usage.toolCalls };
  const failed = { status: 'failed', workspaceRevision: 'different-bytes', failureFingerprint: 'same-failure',
    checks: [{ id: 'test', verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic',
      status: 'failed', evidenceRefs: ['receipt-fail'], repairable: true, safeSummary: 'Still failing.' }] };
  snapshot.executionRoutingEvidence = verificationRoutingEvidence(snapshot, config, failed, changes, 'failed-check', digest);
  assert.equal(snapshot.executionRoutingEvidence.pureCutoffsWithoutProgress, 1);
  assert.equal(snapshot.executionRoutingEvidence.cutoffIncident, 'cutoff');
  snapshot.executionRoutingEvidence = modelRoutingEvidence(snapshot, cutoff, 'next-cutoff', config);
  assert.equal(snapshot.executionRoutingEvidence.pureCutoffsWithoutProgress, 2);

  const passed = { ...failed, status: 'passed', checks: [{ ...failed.checks[0], status: 'passed', evidenceRefs: ['receipt-pass'] }] };
  snapshot.executionRoutingEvidence = verificationRoutingEvidence(snapshot, config, passed, changes, 'passed-check', digest);
  assert.equal(snapshot.executionRoutingEvidence.pureCutoffsWithoutProgress, 0);
  assert.equal(snapshot.executionRoutingEvidence.boundary, 'progress');
  assert.equal(modelRoutingEvidence(snapshot, cutoff, 'new-cutoff', config).cutoffIncident, 'new-cutoff');
});

test('routing evidence distinguishes repeated diagnostics on distinct revisions from progress or rechecks', () => {
  const { snapshot, config } = fixture({ contract: { objective: 'Repair the declared workspace.', acceptance: [acceptance()] } });
  const changes = { verificationToolCalls: snapshot.usage.toolCalls };
  function observe(workspaceRevision, safeSummary, failureFingerprint = 'same-check') {
    const report = { status: 'failed', workspaceRevision, failureFingerprint,
      checks: [{ id: 'test', status: 'failed', verificationMethod: 'deterministic', repairable: true,
        evidenceRefs: ['receipt'], safeSummary }] };
    snapshot.executionRoutingEvidence = verificationRoutingEvidence(snapshot, config, report, changes, workspaceRevision, digest)
      ?? snapshot.executionRoutingEvidence;
    return digest(routingAdvisorChecks(report));
  }
  assert.equal(routingAdvisorHasStalled(snapshot, observe('preflight', '4 !== 14')), false);
  assert.equal(snapshot.executionRoutingEvidence.failure.failedEdits, 0);
  assert.equal(routingTakeoverEvidence(snapshot.executionRoutingEvidence).repeatedVerificationFailure, undefined);
  assert.equal(routingAdvisorHasStalled(snapshot, observe('improved', '8 !== 14')), false);
  const improved = snapshot.executionRoutingEvidence;
  assert.equal(improved.failure.failedEdits, 1);
  assert.equal(routingAdvisorHasStalled(snapshot, observe('improved', '8 !== 14')), false);
  assert.equal(snapshot.executionRoutingEvidence, improved);
  assert.equal(routingTakeoverEvidence(improved).repeatedVerificationFailure, undefined);
  const repeated = observe('stalled', '8 !== 14');
  assert.equal(routingAdvisorHasStalled(snapshot, repeated), true);
  assert.equal(snapshot.executionRoutingEvidence.failure.failedEdits, 2);
  assert.equal(routingTakeoverEvidence(snapshot.executionRoutingEvidence).repeatedVerificationFailure, true);
  assert.equal(snapshot.executionRoutingEvidence.failure.workspaceRevision, 'stalled');
  assert.equal(routingAdvisorHasStalled(snapshot, observe('progress', '12 !== 14', 'changed-failure')), false);
  assert.equal(snapshot.executionRoutingEvidence.failure.failedEdits, 3);
  observe('progress', '3 !== 4', 'different-check-for-same-revision');
  assert.equal(snapshot.executionRoutingEvidence.failure.failedEdits, 3);
  assert.equal(routingTakeoverEvidence(snapshot.executionRoutingEvidence).repeatedVerificationFailure, undefined);
  assert.equal(routingAdvisorHasStalled(snapshot, repeated), false);
  snapshot.executionRoutingEvidence.pureCutoffsWithoutProgress = 2;
  assert.equal(routingAdvisorHasStalled(snapshot, 'current-check'), true);
  assert.equal(routingAdvisorHasStalled({ ...snapshot, goalRevision: snapshot.goalRevision + 1 }, repeated), false);
});

test('advice can use the latest check after both a failed edit and a reasoning cutoff', () => {
  const { snapshot } = fixture();
  const report = { status: 'failed', workspaceRevision: 'current', failureFingerprint: 'a-different-failure',
    checks: [{ id: 'test', status: 'failed', verificationMethod: 'deterministic', repairable: true,
      evidenceRefs: ['checked'], safeSummary: 'The scoped file has a syntax error.' }] };
  const checks = routingAdvisorChecks(report), diagnostic = digest(checks);
  const routing = { goalRevision: snapshot.goalRevision, boundary: 'reasoning-cutoff', operationKey: 'cutoff',
    pureCutoffsWithoutProgress: 1, passedChecks: [], failure: { fingerprint: report.failureFingerprint,
      workspaceRevision: 'current', failedEdits: 1, advisorDiagnostic: { digest: diagnostic, repeated: false } } };
  const current = { ...snapshot, phase: 'preparing_context', workspaceRevision: 'current', verification: report,
    executionRoutingEvidence: routing };
  assert.deepEqual(routingConsultationEvidence(current)?.checks, checks);
  assert.equal(routingAdvisorHasStalled(current, diagnostic), true);
  assert.equal(routingAdvisorHasStalled(current, 'earlier-diagnostic'), false);
  const noFailedEdit = { ...current, executionRoutingEvidence: { ...routing, failure: { ...routing.failure, failedEdits: 0 } } };
  assert.equal(routingConsultationEvidence(noFailedEdit), null);
  assert.equal(routingAdvisorHasStalled(noFailedEdit, diagnostic), false);
  assert.equal(routingConsultationEvidence({ ...current, workspaceRevision: 'unverified-edit' }), null);
  assert.equal(routingConsultationEvidence({ ...current, verification: { ...report, status: 'passed' } }), null);
  assert.equal(routingAdvisorHasStalled({ ...current, executionRoutingEvidence: { ...routing,
    boundary: 'verification-failure' } }, diagnostic), true);
});

test('takeover recognizes a resolved preflight without permitting an unresolved or changed operation', async () => {
  const { takeoverReceiptKeys } = await import('../dist/execution-routing-takeover.mjs');
  const call = { callId: 'approved', name: 'run_command', arguments: { command: 'node --test' } };
  const intent = (operationKey, value) => ({ kind: 'tool', operationKey, payload: { calls: [value] } });
  const receipt = (operationKey, status) => ({ operationKey, status: 'committed', result: { results: [{ status }] } });
  const preflight = intent('preflight', call), resolved = intent('result', call);
  const required = receipt('preflight', 'approval_required'), committed = receipt('result', 'ok');
  assert.equal(takeoverReceiptKeys({ intents: [preflight], receipts: [required] }), null);
  assert.deepEqual(takeoverReceiptKeys({ intents: [preflight, resolved], receipts: [required, committed] }), ['result']);
  assert.equal(takeoverReceiptKeys({ intents: [preflight,
    intent('result', { ...call, arguments: { command: 'node other.cjs' } })], receipts: [required, committed] }), null);
  assert.equal(takeoverReceiptKeys({ intents: [preflight, resolved],
    receipts: [required, receipt('result', 'uncertain')] }), null);
});

test('takeover can evaluate a repeated sealed failure before finalizing, while deferral preserves the verdict', async () => {
  const { canRouteTakeover, abortRoutingCompaction, routingTakeoverIncident } = await import('../dist/execution-routing-takeover.mjs');
  const { snapshot } = fixture();
  const terminal = { ...snapshot, phase: 'finalizing', outcome: 'partial', reason: 'repeated_verification_failure',
    workspaceRevision: 'edited-workspace', executionRoutingEvidence: {
      boundary: 'verification-failure', operationKey: 'verified-op', goalRevision: snapshot.goalRevision,
      pureCutoffsWithoutProgress: 0, passedChecks: [],
      failure: { failedEdits: 1, workspaceRevision: 'edited-workspace', fingerprint: 'same-failure',
        advisorDiagnostic: { digest: 'same-diagnostic', repeated: true } },
    } };
  const first = { ...terminal, phase: 'preparing_context', executionRoutingEvidence: {
    ...terminal.executionRoutingEvidence, boundary: 'reasoning-cutoff', cutoffIncident: 'incident',
    pureCutoffsWithoutProgress: 1, failure: null,
  } };
  assert.equal(canRouteTakeover(first), true);
  const evaluated = { ...first, executionRoutingTakeover: { evaluated: routingTakeoverIncident(first.executionRoutingEvidence) } };
  assert.equal(canRouteTakeover(evaluated), false);
  assert.equal(canRouteTakeover({ ...evaluated, executionRoutingEvidence: {
    ...first.executionRoutingEvidence, pureCutoffsWithoutProgress: 2,
  } }), true);
  assert.equal(canRouteTakeover(terminal), true);
  assert.equal(canRouteTakeover({ ...terminal, workspaceRevision: 'unverified-workspace' }), false);
  const oldEvaluated = routingTakeoverIncident(terminal.executionRoutingEvidence);
  const evaluatedRepeat = routingTakeoverIncident(routingTakeoverEvidence(terminal.executionRoutingEvidence));
  assert.equal(canRouteTakeover({ ...terminal, executionRoutingTakeover: { evaluated: oldEvaluated } }), true);
  assert.equal(canRouteTakeover({ ...terminal, executionRoutingTakeover: { evaluated: evaluatedRepeat } }), false);
  assert.equal(canRouteTakeover({ ...terminal, reason: 'required_acceptance_blocked' }), false);
  assert.equal(canRouteTakeover({ ...terminal, executionRoutingEvidence: { ...terminal.executionRoutingEvidence,
    failure: { ...terminal.executionRoutingEvidence.failure, failedEdits: 0 } } }), false);
  const deferred = abortRoutingCompaction({ ...terminal, phase: 'compacting', executionRoutingTakeover: {
    evaluated: 'verification', pending: { previousPhase: 'finalizing', previousOutcome: 'partial', previousContext: null },
  } });
  assert.equal(deferred.phase, 'finalizing');
  assert.equal(deferred.outcome, 'partial');
  assert.equal(deferred.reason, 'repeated_verification_failure');
});

test('the same verification failure receives one durable read-only consultation across SQLite reopen', async t => {
  const data = mkdtempSync(join(tmpdir(), 'routing-advisor-'));
  const filename = join(data, 'runs.sqlite');
  let store = new SqliteRunStore(filename), calls = 0, consultations = 0, failed = true;
  let incoming;
  t.after(() => { store.close(); rmSync(data, { recursive: true, force: true }); });
  const { config, snapshot } = fixture({ limits: { maxRepairs: 3 },
    contract: { objective: 'Repair the fixture. Authorization: Bearer fixture-credential', acceptance: [acceptance()] } });
  const ports = {
    model: { async generate(request) {
      calls++;
      incoming = request.messages;
      return { kind: 'final_candidate', text: 'ready', toolCalls: [], usage: emptyUsage() };
    } },
    tools: { execute: async () => assert.fail('Advisor has no tool authority') },
    workspace: { observe: async () => ({ status: 'ok', revision: 'worktree-one', changedPaths: [] }) },
    verification: { async verify(request) {
      return verificationReport(request, failed ? { status: 'failed', failureFingerprint: 'fixture-failure',
        checks: [{ id: 'test', status: 'failed', verifierId: 'fixture', verifierVersion: '1',
          verificationMethod: 'deterministic', evidence: 'expected 2, got 1', evidenceRefs: ['fixture://receipt'],
          safeSummary: 'expected 2, got 1', repairable: true }] } : {});
    } },
  };
  let kernel;
  function create(onCheckpoint) {
    return new NativeKernel({ store, ports, owner: 'test', digest, onCheckpoint, routingAdvisor: {
      async select(_runId, evidence) {
        assert.deepEqual(evidence.checks, [{ id: 'test', summary: 'expected 2, got 1' }]);
        return { modelId: 'advisor' };
      },
      async consult({ modelId, consultationId, evidence }) {
        assert.equal(modelId, 'advisor');
        assert.match(consultationId, /^[a-f0-9]{64}$/);
        assert.equal(evidence.objective, 'Repair the fixture. Authorization: [redacted]');
        consultations++;
        return { diagnosis: 'Check the carried byte.', usage: { ...emptyUsage(), inputTokens: 32, outputTokens: 8 } };
      },
    } });
  }
  kernel = create(async state => {
    if (state.executionRoutingAdvisor?.consultations[0]?.status === 'completed')
      kernel.submit(scope, 'run', { commandId: 'pause-with-advice', kind: 'pause', payload: {} });
  });
  kernel.start(snapshot, config);
  const paused = await kernel.runUntilIdle(scope, 'run');
  assert.equal(paused.phase, 'paused', paused.reason);
  assert.equal(consultations, 1);
  assert.equal(paused.usage.inputTokens, 32);
  assert.equal(paused.messages.at(-1).kind, 'routing_advisor_observation');
  const previousPrefix = paused.messages.slice(0, -1);
  store.close();
  store = new SqliteRunStore(filename);
  failed = false;
  kernel = create();
  kernel.submit(scope, 'run', { commandId: 'resume-with-advice', kind: 'resume', payload: {} });
  const completed = await kernel.runUntilIdle(scope, 'run');
  assert.equal(completed.phase, 'completed');
  assert.equal(consultations, 1);
  assert.equal(calls, 2);
  assert.ok(incoming.some(message => message.kind === 'routing_advisor_observation'));
  assert.deepEqual(completed.messages.slice(0, previousPrefix.length), previousPrefix);
});

for (const response of ['pending', 'after-read', 'after-edit', 'during-approval', 'orphaned-approval']) {
  test(`the executor advances independently of the advisor (${response})`, { timeout: 3000 }, async () => {
    const approval = response === 'during-approval' || response === 'orphaned-approval';
    const applies = response === 'after-read' || response === 'during-approval';
    const { config, snapshot } = fixture({ limits: { maxRepairs: 3 },
      contract: { objective: 'Repair the fixture', acceptance: [acceptance()] },
      tools: [tool({ name: 'inspect' }), tool({ name: 'write', readOnly: false, concurrentSafe: false })] });
    const store = new MemoryRunStore();
    let calls = 0, dispatches = 0, tools = 0, approvals = 0, failed = true, revision = 'v1';
    let answer, advisorSignal;
    const diagnosis = 'Check the carried byte.';
    const candidate = { kind: 'final_candidate', text: 'ready', toolCalls: [], usage: emptyUsage() };
    const options = { store, owner: 'advisor-overlap', digest, ports: {
      model: { async generate(request) {
        calls++;
        const advice = request.messages.filter(message => message.kind === 'routing_advisor_observation');
        if (calls === 1) return candidate;
        assert.equal(dispatches, 1);
        if (calls === 2 && response !== 'pending') {
          assert.deepEqual(advice, []);
          return { ...candidate, kind: 'tool_calls', text: '',
            toolCalls: [{ callId: 'advance', name: response === 'after-edit' ? 'write' : 'inspect', arguments: {} }] };
        }
        assert.equal(advice.length, Number(applies));
        failed = false;
        return candidate;
      } },
      tools: { async execute({ call, interaction }) {
        if (approval && !interaction) {
          approvals++;
          return { status: 'approval_required', interactionId: 'test-approval', content: 'Authorize the inspection' };
        }
        tools++;
        if (call.name === 'write') revision = 'v2';
        if (!approval) answer({ diagnosis, usage: { ...emptyUsage(), inputTokens: 32, outputTokens: 8 } });
        return { status: 'ok', content: 'advanced', ...(call.name === 'write' ? { workspaceChangedPaths: ['fixture.js'] } : {}) };
      } },
      workspace: { observe: async () => ({ status: 'ok', revision, changedPaths: [] }) },
      verification: { async verify(request) {
        return verificationReport(request, failed ? { status: 'failed', failureFingerprint: 'failed-check',
          checks: [{ id: 'test', status: 'failed', verifierId: 'fixture', verifierVersion: '1',
            verificationMethod: 'deterministic', evidenceRefs: ['fixture://receipt'], safeSummary: 'expected 2, got 1', repairable: true }] } : {});
      } },
    }, routingAdvisor: {
      async select() { return { modelId: 'advisor' }; },
      consult({ signal }) {
        dispatches++;
        advisorSignal = signal;
        return new Promise(resolve => { answer = resolve; });
      },
    } };
    let kernel = new NativeKernel(options);
    kernel.start(snapshot, config);
    if (approval) {
      const held = await kernel.runUntilIdle(scope, 'run');
      assert.equal(held.phase, 'awaiting_interaction');
      assert.equal(held.executionRoutingAdvisor.consultations[0].status, 'dispatched');
      assert.equal(tools, 0);
      assert.equal(advisorSignal.aborted, false);
      if (response === 'orphaned-approval') kernel = new NativeKernel({ ...options, owner: 'replacement-worker' });
      answer({ diagnosis, usage: { ...emptyUsage(), inputTokens: 32, outputTokens: 8 } });
      kernel.submit(scope, 'run', { commandId: 'allow-inspection', kind: 'submit_interaction',
        payload: { interactionId: held.pendingInteraction.interactionId, decision: 'allow' } });
    }
    const final = await kernel.runUntilIdle(scope, 'run');
    assert.equal(final.outcome, 'verified');
    assert.equal(dispatches, 1);
    assert.equal(tools, response === 'pending' ? 0 : 1);
    const unmetered = response === 'pending' || response === 'orphaned-approval';
    assert.equal(approvals, Number(approval));
    assert.equal(final.executionRoutingAdvisor.consultations[0].status, applies ? 'completed' : 'unconfirmed');
    assert.equal(final.usage.inputTokens, unmetered ? 0 : 32);
    assert.equal(final.diagnostics.providerUsageIncomplete === true, unmetered);
    if (response !== 'orphaned-approval') assert.ok(advisorSignal.aborted);
    assert.equal(store.events(scope, 'run').filter(event => event.kind === 'routing.advisor_started').length, 1);
    if (response === 'pending') {
      assert.equal(store.events(scope, 'run').at(-1).payload.usageComplete, false);
      answer({ diagnosis, usage: null });
      assert.ok(!store.load(scope, 'run').snapshot.messages.some(message => message.kind === 'routing_advisor_observation'));
    }
  });
}

for (const response of ['after-read', 'rejected-tool', 'timeout', 'unbounded-quote', 'stalled-before-repair', 'stalled-timeout']) {
  test(`a calibrated advisor can join the next repair at a verified boundary (${response})`, { timeout: 3000 }, async () => {
    const verifierRef = 'engine.workspace-command-receipt';
    const { config, snapshot } = fixture({
      outputRecoveryPolicy: 'response-boundary/v9',
      contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
        acceptance: [acceptance({ verifierRef })] },
      hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
        evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
      contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'advisor-counter/v1', enabled: true, pruneToolResults: true,
        triggerRatio: .8, targetRatio: .45, summaryMaxTokens: 100, maxCompactions: null,
        maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 1, maxSummaryRetries: 1 },
      tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
        ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
    });
    const check = { id: config.contract.acceptance[0].id, status: 'failed', verifierId: verifierRef, verifierVersion: '1',
      verificationMethod: 'deterministic', repairable: true, safeSummary: 'Expected 14, received 4', evidenceRefs: ['already-checked'] };
    const fingerprint = 'same-failure';
    const stalled = response === 'stalled-before-repair' || response === 'stalled-timeout';
    const start = { ...snapshot, phase: 'preparing_context', workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1',
      workspaceObservationStatus: 'captured', verification: { status: 'failed', failureFingerprint: fingerprint,
        workspaceRevision: 'v1', workspaceDependency: 'required', contractRevision: config.contract.revision, checks: [check] },
      executionRoutingEvidence: { goalRevision: snapshot.goalRevision, operationKey: 'latest-check',
        boundary: 'verification-failure', passedChecks: [], pureCutoffsWithoutProgress: stalled ? 2 : 0, failure: {
          fingerprint, workspaceRevision: 'v1', failedEdits: 1,
          advisorDiagnostic: { digest: digest([{ id: check.id, summary: check.safeSummary }]), repeated: true },
        } } };
    const store = new MemoryRunStore();
    const observed = [];
    const adviceRetries = [];
    const applies = response === 'after-read' || response === 'rejected-tool' || response === 'stalled-before-repair';
    let answer;
    let calls = 0, revision = 'v1', checked = false, sent = false;
    const candidate = { kind: 'final_candidate', text: 'ready', toolCalls: [], usage: emptyUsage() };
    const toolCalls = (name, args) => ({ ...candidate, kind: 'tool_calls', text: '',
      toolCalls: [{ callId: name, name, arguments: args }] });
    const deliverAdvice = () => setTimeout(() => {
      sent = true;
      answer({ diagnosis: 'Inspect the carried byte.', usage: { ...emptyUsage(), inputTokens: 32, outputTokens: 8 } });
    }, 35);
    const kernel = new NativeKernel({ store, digest, owner: 'advisor-join', routingAdvisor: {
      async select() {
        return { modelId: 'advisor', firstAdviceMs: applies ? 1600 : response === 'unbounded-quote' ? 10_000 : 40 };
      },
      consult() {
        observed.push('consult');
        return new Promise(resolve => {
          answer = resolve;
          if (response === 'stalled-before-repair') deliverAdvice();
        });
      },
    }, ports: {
      workspace: { async observe() { return { status: 'ok', revision, changedPaths: [] }; } },
      context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'advisor-counter/v1',
        async countText() { return 100; }, async countRequest() { return 100; } } },
      model: { async generate(request) {
        const hasAdvice = request.messages.some(message => message.kind === 'routing_advisor_observation');
        if (request.advisedRepairRetry) adviceRetries.push(calls + 1);
        if (++calls === 1) {
          if (stalled) {
            assert.equal(hasAdvice, applies);
            assert.equal(sent, applies);
            return toolCalls('edit_workspace_file', { path: 'module.js' });
          }
          assert.equal(hasAdvice, false);
          assert.deepEqual(observed, ['consult']);
          if (response === 'rejected-tool') {
            deliverAdvice();
            return toolCalls('not_advertised', {});
          }
          return toolCalls('read_workspace_file', { path: 'module.js' });
        }
        if (calls === 2 && !stalled) {
          assert.equal(hasAdvice, applies);
          assert.equal(sent, applies);
          return toolCalls('edit_workspace_file', { path: 'module.js' });
        }
        if (!checked) return toolCalls('run_command', { command: 'npm test' });
        return candidate;
      } },
      tools: { async execute({ call }) {
        observed.push(call.name);
        if (call.name === 'read_workspace_file') {
          if (response === 'after-read') deliverAdvice();
          return { status: 'ok', content: 'module.exports = 4;' };
        }
        if (call.name === 'edit_workspace_file') {
          revision = 'v2';
          return { status: 'ok', content: 'Edited', workspaceChangedPaths: ['module.js'] };
        }
        checked = true;
        return { status: 'ok', content: { exit_code: 0, backend: 'sandbox/local_process', evidence_incomplete: false } };
      } },
      verification: {
        workspaceAcceptance: () => 'ready',
        async verify(request) {
          return verificationReport(request, { status: checked ? 'passed' : 'unverified', workspaceDependency: 'required',
            checks: [{ ...check, status: checked ? 'passed' : 'not_run', repairable: !checked, evidenceRefs: ['current-check'] }] });
        },
      },
    } });
    store.create(config, snapshot);
    const lease = store.acquire(scope, 'run', 'fixture', 0, 1000);
    store.commit(scope, 'run', lease, 1, snapshot.revision, transition(snapshot, start, []));
    store.release(scope, 'run', lease);
    const final = await kernel.runUntilIdle(scope, 'run');
    assert.equal(final.outcome, 'verified');
    assert.deepEqual(adviceRetries, response === 'stalled-before-repair' ? [1] : []);
    assert.deepEqual(observed, ['consult', ...(stalled || response === 'rejected-tool' ? [] : ['read_workspace_file']),
      'edit_workspace_file', 'run_command']);
    assert.equal(final.executionRoutingAdvisor.consultations[0].status, applies ? 'completed' : 'unconfirmed');
  });
}

test('a confirmed HTTP 429 spends a provider retry but does not shrink the takeover execution allowance', async () => {
  const { routingConfiguration, routingRateLimit } = await import('../dist/execution-routing-takeover.mjs');
  const { config, snapshot } = fixture({ limits: { maxModelCalls: 12 } });
  const limits = { contextWindow: 128000, maxOutputTokens: 8192, maxInputTokens: 22000, maxModelCalls: 6 };
  const active = { modelId: 'candidate', profileId: 'route', limits, startedModelCalls: 5, budgetRunId: snapshot.runId,
    compactionDigest: 'checkpoint', receiptKeys: ['written-once'] };
  const run = { ...snapshot, usage: { ...snapshot.usage, modelCalls: 11 },
    executionRoutingTakeover: { evaluated: 'incident', active } };
  const result = { kind: 'provider_retryable_error', text: '', toolCalls: [], usage: emptyUsage(),
    failureDiagnostic: { phase: 'http-error', httpStatus: 429 } };
  const admitted = routingRateLimit(run, result);
  assert.deepEqual(admitted.active.receiptKeys, active.receiptKeys);
  assert.equal(routingConfiguration(run, config).limits.maxModelCalls, 11);
  const retry = { ...run, executionRoutingTakeover: admitted };
  assert.equal(routingConfiguration(retry, config).limits.maxModelCalls, 12);
  const second = { ...retry, executionRoutingTakeover: routingRateLimit(retry, result) };
  assert.equal(routingConfiguration(second, config).limits.maxModelCalls, 12, 'never exceed the outer run cap');
  assert.equal(routingRateLimit(run, { ...result, usage: { ...result.usage, inputTokens: 1 } }), undefined);
  assert.equal(routingRateLimit(run, { ...result, failureDiagnostic: { phase: 'stream', httpStatus: 429 } }), undefined);
  assert.equal(routingRateLimit({ ...run, runId: 'new-run' }, result), undefined);
});

test('a bound failed acceptance can reserve repair steps once, within time and the outer hard cap', async () => {
  const { grantRoutingRepair, routingConfiguration } = await import('../dist/execution-routing-takeover.mjs');
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = fixture({
    contract: { objective: 'Repair the implementation.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    tools: [tool({ name: 'run_command' })],
    limits: { maxModelCalls: 12, maxRepairs: 1 },
  });
  const active = { modelId: 'candidate', profileId: 'route', startedModelCalls: 5, budgetRunId: snapshot.runId,
    limits: { contextWindow: 128000, maxOutputTokens: 8192, maxInputTokens: 22000, maxModelCalls: 6,
      firstActionMs: 25000, deliveryReserveMs: 30000 }, compactionDigest: 'checkpoint', receiptKeys: ['one-receipt'] };
  const run = { ...snapshot, phase: 'preparing_context', usage: { ...snapshot.usage, modelCalls: 11 },
    workspaceRevision: 'current', checkpointWorkspaceRevision: 'current',
    executionRoutingTakeover: { evaluated: 'incident', active },
    verification: { contractRevision: config.contract.revision, workspaceDependency: 'required', workspaceRevision: 'current',
      checks: [{ id: 'test', status: 'failed', repairable: true, verifierId: verifierRef,
        verificationMethod: 'deterministic', evidenceRefs: ['failed-on-current'] }] } };
  assert.equal(grantRoutingRepair(run, config, 54999), undefined);
  assert.equal(grantRoutingRepair({ ...run, workspaceRevision: 'changed' }, config, 55000), undefined);
  assert.equal(grantRoutingRepair({ ...run, verification: null }, config, 55000), undefined);
  const granted = grantRoutingRepair(run, config, 55000);
  assert.equal(granted.active.repairModelCalls, 1);
  assert.deepEqual(granted.active.receiptKeys, active.receiptKeys);
  assert.equal(routingConfiguration({ ...run, executionRoutingTakeover: granted }, config).limits.maxModelCalls, 12);
  assert.equal(grantRoutingRepair({ ...run, executionRoutingTakeover: granted }, config, 55000), undefined);

  const repairConfig = { ...config, outputRecoveryPolicy: 'response-boundary/v9',
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      tool({ name: 'edit_workspace_file', readOnly: false }), tool({ name: 'run_command', readOnly: false })] };
  const repairRun = { ...run, executionRoutingTakeover: granted };
  const names = state => advertisedTools(state, repairConfig).map(item => item.name);
  assert.deepEqual(names(repairRun), ['read_workspace_file', 'edit_workspace_file']);
  const source = { role: 'tool', name: 'read_workspace_file', callId: 'source', toolOutcome: 'ok', content: 'source text' };
  assert.deepEqual(names({ ...repairRun, messages: [...run.messages, source] }), ['edit_workspace_file']);
  assert.ok(names({ ...repairRun, messages: [{ ...source, history: true }] }).includes('read_workspace_file'));
  assert.ok(names({ ...run, messages: [source] }).includes('read_workspace_file'));
  assert.deepEqual(names({ ...repairRun, workspaceRevision: 'changed', messages: [source] }),
    names({ ...run, workspaceRevision: 'changed', messages: [source] }));
  const diagnosticSlot = { ...repairRun, messages: [source], usage: { ...repairRun.usage, modelCalls: 10 } };
  assert.ok(names(diagnosticSlot).includes('read_workspace_file'));

  const exhausted = { ...run, phase: 'paused', resumePhase: 'preparing_context', reason: 'delivery_repair_budget_exhausted',
    usage: { ...run.usage, modelCalls: 12 }, executionRoutingTakeover: granted };
  const { reduceCommand } = await import('../dist/transitions.mjs');
  const resume = { commandId: 'continue-original-run', kind: 'resume', payload: {} };
  assert.equal(grantRoutingRepair(exhausted, config, 55000, true), undefined);
  const rejected = reduceCommand(exhausted, resume, null, { routingRepair: null });
  assert.equal(rejected.snapshot.phase, 'paused');
  const withRoom = { ...config, limits: { ...config.limits, maxModelCalls: 14 } };
  const renewed = grantRoutingRepair(exhausted, withRoom, 55000, true);
  const resumed = reduceCommand(exhausted, resume, null, { routingRepair: renewed });
  assert.equal(resumed.consumedCommandId, resume.commandId);
  assert.equal(resumed.snapshot.phase, 'preparing_context');
  assert.equal(resumed.snapshot.executionRoutingTakeover.active.modelId, 'candidate');
  assert.deepEqual(resumed.snapshot.executionRoutingTakeover.active.receiptKeys, ['one-receipt']);
  assert.deepEqual(resumed.intents, []);
  assert.equal(routingConfiguration(resumed.snapshot, withRoom).limits.maxModelCalls, 14);
});

test('a bounded takeover keeps its repair requests after a check that did not end in the time the host allows', () => {
  // The verifier reports a run of the declared check that did not end as not observed, and the repair
  // requests of a bounded takeover were granted for a reported failure only. On the parser checkpoint the
  // takeover model spent what it had left on anything but a repair, and the Run ended with it.
  const verifierRef = 'engine.workspace-command-receipt', command = 'npm test';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null },
    limits: { maxWallMs: 240_000, finalizationReserveWallMs: 30_000, maxModelCalls: 12 },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
  });
  const active = { modelId: 'slow-model', profileId: 'selected', budgetRunId: snapshot.runId, startedModelCalls: 5,
    startingWorkspaceRevision: 'v2', limits: { contextWindow: 24_000, maxInputTokens: 12_000, maxOutputTokens: 8192,
      maxModelCalls: 4, maxRepairModelCalls: 2, firstActionMs: 25_000, deliveryReserveMs: 30_000 } };
  const state = { ...snapshot, phase: 'preparing_context', workspaceRevision: 'v2', checkpointWorkspaceRevision: 'v2',
    workspaceObservationStatus: 'captured', usage: { ...snapshot.usage, modelCalls: 9 },
    executionRoutingTakeover: { evaluated: 'earlier-failure', active },
    verification: { status: 'unverified', reason: 'acceptance_command_not_observed', contractRevision: config.contract.revision,
      workspaceDependency: 'required', workspaceRevision: 'v2', checks: [{ id: 'test', status: 'not_run', repairable: true,
        verifierId: verifierRef, verifierVersion: '1', verificationMethod: 'deterministic', evidenceRefs: ['revision-v2'] }] } };
  // A revision whose check was not observed leaves the model nothing the host knows to repair.
  assert.equal(grantRoutingRepair(state, config, 150_000), undefined);
  const changes = {};
  observeAcceptanceTimeout(state, config, changes, [{ callId: 'acceptance-1', name: 'run_command', arguments: { command } }],
    [{ status: 'ok', content: { backend: 'sandbox/local_process', command, status: 'timed_out', evidence_incomplete: false,
      exit_code: 124, process_timeout_seconds: 30 }, workspaceChangedPaths: [],
      workspaceChangeObservation: { contract: 'agentkit.workspace-change-observation/v1', status: 'captured', reason: null, revision: 'v2' } }]);
  const marked = { ...state, context: changes.context };
  assert.equal(grantRoutingRepair(marked, config, 150_000).active.repairModelCalls, 2);
  // The time a repair needs is still required.
  assert.equal(grantRoutingRepair(marked, config, 40_000), undefined);
});

test('only the end of the reasoning of an ended response is handed back, as text', () => {
  const kept = routingCutReasoning('a'.repeat(7000) + 'b'.repeat(1000));
  assert.equal(kept.kind, 'routing_cut_reasoning');
  assert.equal(kept.role, 'assistant');
  // The end of the reasoning, within the limit of a request that holds the opening of the takeover.
  assert.equal(kept.content.length, 6000);
  assert.equal(kept.content, 'a'.repeat(5000) + 'b'.repeat(1000));
  assert.equal(kept.providerReplay, undefined);
  assert.equal(routingCutReasoning(' \n '), undefined);
});
