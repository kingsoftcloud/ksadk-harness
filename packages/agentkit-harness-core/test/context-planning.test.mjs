import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryRunStore, NativeKernel, canonical, contextMessageRef, emptyUsage, hookResult, planNativeContext, validateContextMessages } from '../dist/index.mjs';
import { SqliteRunStore } from '@kingsoftcloud/agentkit-harness-node/native/sqlite-store';
import { acceptance, digest, fixture, scope, tool } from './fixtures.mjs';
import { sourceWorkingSetGroup } from '../dist/source-working-set-group.mjs';

const policy = overrides => ({ tokenizerId: 'fixture-counter', tokenizerDigest: 'fixture-count/v1', enabled: true,
  triggerRatio: .72, targetRatio: .45, summaryMaxTokens: 80, maxCompactions: null,
  maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2, ...overrides });
const final = (text = 'Task complete') => ({ kind: 'final_candidate', text, toolCalls: [], usage: emptyUsage() });
const count = (messages, tools) => Math.ceil(canonical({ messages, tools }).length / 4);
function setup(t, { sqlite = false, contextPolicy = {}, ...overrides } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'native-context-plan-')), filename = join(directory, 'run.sqlite');
  let store = sqlite ? new SqliteRunStore(filename) : new MemoryRunStore();
  const { config, snapshot } = fixture({ tools: [tool()], contextPolicy: policy(contextPolicy),
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
      contextWindow: 2400, maxOutputTokens: 128, retryInitialDelayMs: 0 }, ...overrides });
  store.create(config, snapshot);
  t.after(() => { store.close?.(); rmSync(directory, { recursive: true, force: true }); });
  const ports = {
    model: { generate: async () => final() }, tools: { execute: async () => ({ status: 'ok', content: 'Observed '.repeat(1300) }) },
    context: { tokens: { tokenizerId: 'fixture-counter', tokenizerDigest: 'fixture-count/v1',
      countRequest: async request => count(request.messages, request.tools), countText: async request => Math.ceil(request.text.length / 4) } },
  };
  return { config, snapshot, ports, filename, get store() { return store; }, reopen() { store.close?.(); store = new SqliteRunStore(filename); },
    worker(options = {}) { return new NativeKernel({ store, ports, digest, owner: 'worker', ...options }); } };
}
const toolResponse = () => ({ ...final(''), kind: 'tool_calls', toolCalls: [{ callId: 'read-source', name: 'read', arguments: {} }] });

test('input-rate recovery retains a model-requested failed check only for the current workspace revision', async t => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { snapshot, config } = setup(t, {
    contract: { objective: 'Only modify module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'module.js' },
    contextPolicy: { pruneToolResults: true },
    profile: { ...fixture().config.profile, providerFamily: 'openai-chat', scopedDraftActionPolicy: 'required-tool/v1' },
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
  });
  const source = { callId: 'balanced-recovery-source-fixture', name: 'read_workspace_file', arguments: { path: 'module.js' } };
  const command = { callId: 'model-check', name: 'run_command', arguments: { command: 'npm test' } };
  const failed = { role: 'user', kind: 'verification_observation', content: 'Expected 14, got 8.' };
  Object.assign(snapshot, { workspaceRevision: 'v2', workspaceObservationStatus: 'captured', checkpointWorkspaceRevision: 'v2',
    verification: { status: 'failed', workspaceRevision: 'v2', workspaceDependency: 'required',
      contractRevision: config.contract.revision, checks: [{ verifierId: verifierRef, status: 'failed',
        verificationMethod: 'deterministic', repairable: true, evidenceRefs: ['test-result'] }] } });
  snapshot.context.balancedInputRecovery = { goalRevision: snapshot.goalRevision, revision: 'v2', sourceCallId: source.callId };
  const receipt = (call, content) => ({ role: 'tool', callId: call.callId, name: call.name, toolOutcome: 'ok', content: canonical(content) });
  const issued = call => ({ role: 'assistant', content: '', toolCalls: [call] });
  const counters = { countRequest: async (messages, tools) => count(messages, tools), countText: async text => Math.ceil(text.length / 4) };
  for (const revision of ['v2', 'v1']) {
    const current = revision === 'v2';
    const messages = [...snapshot.messages, { role: 'assistant', content: 'Earlier notes on the task. '.repeat(100) },
      issued(command), receipt(command, { command: 'npm test', backend: 'sandbox/local_process', status: 'failed',
        evidence_incomplete: false, exit_code: 1, workspace_observation: {
          contract: 'agentkit.workspace-change-observation/v1', status: 'captured', revision } }), failed,
      { ...issued(source), kind: 'balanced_recovery_source' }, receipt(source, { ok: true, path: 'module.js', content: '1 | module.exports = 8;',
        partial: false, truncated: false, total_lines: 1, read_range: { start: 1, end: 1 } })];
    const planned = await planNativeContext({ ...snapshot, messages }, config, config.tools, counters, digest, false, true);
    assert.equal(planned.action, 'ready');
    assert.equal(planned.reason === 'balanced_rate_limit_repair_context', current);
    validateContextMessages(planned.messages);
    assert.equal(planned.messages.some(message => message.callId === source.callId), current);
    assert.ok(planned.messages.some(message => message.callId === command.callId));
    assert.ok(planned.messages.some(message => message.content === failed.content));
  }
});

test('only advice for the current failed check enters the model request and it stays out of the durable summary', async t => {
  const { snapshot, config } = setup(t);
  const advice = (workspaceRevision, diagnosis, summary = 'Expected 2, got 1') => ({ role: 'user', kind: 'routing_advisor_observation', content: canonical({
    type: 'routing_advisor_observation', trust: 'untrusted', diagnosis,
    subject: { goalRevision: snapshot.goalRevision, workspaceRevision, failureFingerprint: 'failed-check',
      diagnosticDigest: digest([{ id: 'check', summary }]) },
  }) });
  const stale = advice('v1', 'A suggestion for the old file.'), current = advice('v2', 'A suggestion for the current file.');
  const changedCheck = advice('v2', 'A suggestion for a superseded check.', 'Expected 4, got 1');
  snapshot.workspaceRevision = 'v2';
  snapshot.verification = { status: 'failed', workspaceRevision: 'v2', failureFingerprint: 'failed-check', checks: [
    { id: 'check', status: 'failed', verificationMethod: 'deterministic', repairable: true, evidenceRefs: ['receipt'], safeSummary: 'Expected 2, got 1' },
  ] };
  snapshot.messages.push({ role: 'assistant', content: 'Earlier observation. '.repeat(70) }, stale, changedCheck, current,
    { role: 'assistant', content: 'Recent observation. '.repeat(25) });
  const previous = structuredClone(snapshot.messages);
  const counters = { countRequest: async (messages, tools) => count(messages, tools), countText: async text => Math.ceil(text.length / 4) };
  const task = await planNativeContext(snapshot, config, config.tools, counters, digest, false, true);
  assert.equal(task.action, 'ready');
  assert.deepEqual(task.messages.filter(message => message.kind === 'routing_advisor_observation'), [current]);
  const plan = await planNativeContext(snapshot, config, config.tools, counters, digest, true, true);
  assert.equal(plan.action, 'compact');
  const compact = plan.state.compaction;
  assert.ok(compact.retainedRefs.includes(contextMessageRef(current, snapshot.messages.indexOf(current), digest)));
  assert.doesNotMatch(compact.sourceText, /suggestion for/);
  assert.deepEqual(snapshot.messages, previous);

  const unbound = { ...current, content: canonical({ type: 'routing_advisor_observation', trust: 'untrusted', diagnosis: 'Legacy pending repair.' }) };
  const restored = { ...snapshot, messages: [...snapshot.messages, unbound], context: { ...snapshot.context,
    pendingRepairAdvice: { goalRevision: snapshot.goalRevision, workspaceRevision: 'v2', fingerprint: 'failed-check', messageDigest: digest(unbound.content) } } };
  const restoredTask = await planNativeContext(restored, config, config.tools, counters, digest, false, true);
  assert.deepEqual(restoredTask.messages.filter(message => message.kind === 'routing_advisor_observation'), [current, unbound]);
});

for (const sqlite of [false, true]) test(`${sqlite ? 'sqlite' : 'memory'}: independent Host objective retains attachment-only input under context pressure`, async t => {
  const media = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } }];
  const run = setup(t, { sqlite, contract: { objective: 'Host image objective' },
    inputMessages: [{ role: 'user', content: '', kind: 'user_input', media }], contextPolicy: { triggerRatio: .1, targetRatio: .05 } });
  let calls = 0;
  run.ports.model.generate = async request => {
    calls++;
    assert.ok(request.messages.some(message => message.role === 'user' && message.content === '' && message.media?.length === 1));
    return final('Image described');
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.equal(calls, 1);
  assert.deepEqual(result.messages[0].media, media);
});

for (const sqlite of [false, true]) test(`${sqlite ? 'sqlite' : 'memory'}: Kernel owns every bounded summary request and seals complete contiguous source coverage`, async t => {
  const run = setup(t, { sqlite }); let tasks = 0, summaries = 0;
  const fragments = [], streamed = [];
  run.ports.model.generate = async (request, emit) => {
    assert.ok(count(request.messages, request.tools) + request.profile.maxOutputTokens <= request.profile.contextWindow);
    if (request.messages[0].kind === 'compaction_instructions') {
      summaries++;
      assert.deepEqual(request.tools, []); assert.equal(request.profile.maxOutputTokens, 80);
      const quote = JSON.parse(request.messages[1].content);
      assert.equal(quote.trust, 'untrusted'); fragments.push(quote.source);
      if (summaries > 1) assert.equal(quote.previousSummary, 'Notes about observed historical results.');
      emit({ kind: 'text', text: 'This summary must not be displayed as the answer' });
      return { ...final('Notes about observed historical results.'), usage: { ...emptyUsage(), inputTokens: 10, outputTokens: 5 } };
    }
    if (++tasks === 1) return toolResponse();
    assert.ok(request.messages.some(message => message.kind === 'compaction_summary' && message.content.includes('untrusted')));
    validateContextMessages(request.messages);
    return final();
  };
  const result = await run.worker({ onStream: (_, event) => streamed.push(event) }).runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.equal(tasks, 2); assert.ok(summaries > 1);
  assert.equal(result.usage.modelCalls, summaries + 2); assert.equal(result.usage.inputTokens, summaries * 10);
  assert.equal(result.usage.outputTokens, summaries * 5); assert.equal(result.usage.toolCalls, 1);
  assert.equal(result.contextState.compactions, 1); assert.equal(result.contextState.compaction, null);
  assert.deepEqual(streamed, []);
  const source = fragments.map(fragment => fragment.text).join('');
  assert.equal(fragments[0].start, 0); assert.equal(fragments.at(-1).stop, source.length);
  fragments.forEach((fragment, index) => { assert.equal(fragment.start, index ? fragments[index - 1].stop : 0); assert.equal(fragment.digest, digest(source)); });
  const quoted = JSON.parse(source);
  assert.equal(quoted.length, 2); assert.equal(quoted[0].message.role, 'assistant'); assert.equal(quoted[1].message.role, 'tool');
  assert.equal(quoted[1].message.content, result.messages.find(message => message.role === 'tool').content);
  assert.equal(result.messages.filter(message => message.kind === 'compaction_summary').length, 0);
  assert.equal(run.store.events(scope, 'run').filter(event => event.kind === 'model.completed').length, 2);
  assert.equal(run.store.events(scope, 'run').filter(event => event.kind === 'context.summary_completed').length, summaries);
});

test('fresh complete tool observations remain intact when the hard request fits despite the soft target', async t => {
  const run = setup(t, { contextPolicy: { triggerRatio: .25, targetRatio: .1 } });
  let calls = 0, summaries = 0;
  run.ports.tools.execute = async () => ({ status: 'ok', content: 'Visible complete observation '.repeat(35) });
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return final('Summary'); }
    if (++calls === 1) return toolResponse();
    assert.ok(request.messages.some(message => message.role === 'tool' && message.content.includes('Visible complete observation')));
    return final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.equal(summaries, 0);
});

test('long histories price a bounded number of full requests and retain whole recent tool batches', async () => {
  const { config, snapshot } = fixture({ tools: [tool()], contextPolicy: policy({ budgetTiming: 'before-model/v1',
    recentToolBatchCount: 4, recentToolBatchMaxTokens: 128, recentToolBatchesTotalMaxTokens: 512 }),
  profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
    contextWindow: 22000, maxOutputTokens: 128 } });
  const observations = Array.from({ length: 600 }, (_, index) => {
    const callId = `read-${index}`;
    return [{ role: 'assistant', content: '', toolCalls: [{ callId, name: 'read', arguments: {} }] },
      { role: 'tool', callId, name: 'read', content: 'Recorded observation '.repeat(10) }];
  });
  snapshot.messages.unshift(...observations.flat());
  let taskCounts = 0;
  const counters = {
    countRequest: async (messages, tools, purpose) => {
      if (purpose === 'task') taskCounts++;
      return count(messages, tools);
    },
    countMessage: async message => count([message], []),
    countText: async text => Math.ceil(text.length / 4),
  };
  const result = await planNativeContext(snapshot, config, config.tools, counters, digest, false, true);
  assert.equal(result.action, 'compact');
  assert.ok(taskCounts < 20, `full task request counts: ${taskCounts}`);
  const { chunk, retainedRefs, removedRefs } = result.state.compaction;
  const retained = new Set(retainedRefs.map(ref => Number(ref.split(':')[1])));
  const firstRetained = Math.min(...retained);
  assert.ok(firstRetained > 0 && firstRetained < 2 * observations.length - 8);
  assert.equal(firstRetained % 2, 0);
  assert.deepEqual([...retained], snapshot.messages.map((_, index) => index).slice(firstRetained));
  assert.equal(removedRefs.length, firstRetained);
  assert.ok(chunk.countedInputTokens + chunk.maxOutputTokens <= config.profile.contextWindow);
});

test('current continuity replaces superseded Host snapshots only in the model request', async () => {
  const { config, snapshot } = fixture({ tools: [tool()],
    modelSurface: { contract: 'bound-model-surface/v1', verificationProjection: 'readable-evidence/v1',
      environment: { workspaceRoot: '/workspace', cwd: '/workspace', platform: 'fixture', date: '2026-01-01',
        commandBackend: 'none', supportsImages: false } },
    contextPolicy: policy({ continuityProjection: 'decision-input/v2' }),
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
      contextWindow: 32000, maxOutputTokens: 128 } });
  const continuity = content => ({ role: 'user', kind: 'execution_continuity_state', content });
  const call = { callId: 'read-source', name: 'read', arguments: {} };
  snapshot.messages.push(continuity('Archived host observation '.repeat(400)),
    { role: 'assistant', content: '', toolCalls: [call] },
    { role: 'tool', name: call.name, callId: call.callId, content: 'Original tool evidence' },
    continuity('Latest host observation'), { role: 'user', content: 'Keep this user instruction' });
  const before = structuredClone(snapshot.messages);
  const counters = {
    countRequest: async (messages, tools) => count(messages, tools),
    countMessage: async message => count([message], []),
    countText: async text => Math.ceil(text.length / 4),
  };
  const oldConfig = { ...config, contextPolicy: { ...config.contextPolicy, continuityProjection: 'decision-input/v1' } };
  const legacy = await planNativeContext(snapshot, oldConfig, config.tools, counters, digest, false, true);
  const result = await planNativeContext(snapshot, config, config.tools, counters, digest, false, true);
  assert.equal(result.action, 'ready');
  assert.ok(legacy.admission.countedInputTokens - result.admission.countedInputTokens > 2000);
  assert.deepEqual(result.messages.filter(message => message.kind === 'execution_continuity_state').map(message => message.content),
    ['Latest host observation']);
  assert.ok(result.messages.some(message => message.content === 'Keep this user instruction'));
  assert.ok(result.messages.some(message => message.content === 'Original tool evidence'));
  assert.deepEqual(snapshot.messages, before);
  validateContextMessages(result.messages);
});

for (const failure of ['missing', 'changed', 'invalid', 'disabled', 'mandatory']) test(`context ${failure} fails before an unadmitted model request`, async t => {
  const run = setup(t, { contextPolicy: failure === 'disabled' ? { enabled: false } : {} }); let models = 0;
  run.ports.model.generate = async () => { models++; return final(); };
  if (failure === 'missing') delete run.ports.context;
  if (failure === 'changed') run.ports.context.tokens.tokenizerDigest = 'changed';
  if (failure === 'invalid') run.ports.context.tokens.countRequest = async () => NaN;
  if (failure === 'disabled' || failure === 'mandatory') run.ports.context.tokens.countRequest = async () => 10000;
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.outcome, 'blocked'); assert.equal(models, 0);
  assert.equal(result.reason, { missing: 'context_port_missing', changed: 'context_tokenizer_binding_mismatch',
    invalid: 'context_token_count_invalid', disabled: 'context_compaction_disabled', mandatory: 'context_mandatory_state_over_budget' }[failure]);
});

test('idle policy: compaction renews its wait without publishing summary or activity frames', async t => {
  let clock = 0, tasks = 0, summaries = 0; const seen = [];
  const run = setup(t, { tools: [tool({ timeoutMs: 50 })], profile: { profileId: 'summary-idle', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'summary-idle/v1',
    contextWindow: 2400, maxOutputTokens: 128, requestTimeoutMs: 30, streaming: true, streamTimeoutPolicy: 'idle/v1',
    maxProviderRetries: 0, retryInitialDelayMs: 0 }, limits: { effectTimeoutMs: 100, maxWallMs: 10000 } });
  run.ports.model.generate = async (request, emit) => {
    if (request.purpose === 'compaction') {
      summaries++;
      for (let index = 0; index < 3; index++) { clock += 90; emit({ kind: 'activity', text: '' }); }
      emit({ kind: 'text', text: 'Hidden summary draft' }); return final('Archived notes');
    }
    if (++tasks === 1) return toolResponse();
    emit({ kind: 'text', text: 'Answer' }); return final('Answer');
  };
  const result = await run.worker({ monotonicNow: () => clock, onStream: (_, event) => seen.push(event) }).runUntilIdle(scope, 'run');
  assert.equal(result.finalText, 'Answer'); assert.ok(summaries > 0);
  assert.deepEqual(seen, [{ kind: 'text', text: 'Answer' }]);
});

test('PreCompact binds actual admitted original source and feedback remains visible to the task model', async t => {
  const hook = { hookId: 'precompact', sourceRef: 'host://precompact', bindingDigest: `sha256:${'a'.repeat(64)}`,
    executionPolicyDigest: `sha256:${'b'.repeat(64)}`, events: ['PreCompact'], readOnly: true, timeoutMs: 100,
    maxInputBytes: 100000, maxOutputBytes: 10000, failureMode: 'block' };
  const run = setup(t, { hooks: [hook] }); let tasks = 0, hooks = 0, summaries = 0;
  run.ports.hooks = { invoke: async request => {
    hooks++;
    assert.equal(summaries, 0); assert.equal(request.event, 'PreCompact');
    const source = request.input.compaction;
    assert.equal(source.messages.length, source.messageRefs.length);
    assert.ok(source.messages.some(message => message.role === 'tool' && message.content.includes('Observed')));
    assert.ok(source.messageRefs.every(ref => !source.retainedMessageRefs.includes(ref)));
    assert.equal(source.sourceMessageCount, 4);
    return hookResult(request, 'ok', { action: 'continue', additionalContext: ['Keep the exact evidence scope'], updatedArguments: null });
  } };
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      summaries++; assert.equal(hooks, 1); assert.equal(request.purpose, 'compaction'); return final('Untrusted historical notes');
    }
    if (++tasks === 1) return toolResponse();
    assert.ok(request.messages.some(message => message.kind === 'hook_context' && message.content.includes('Keep the exact evidence scope')));
    return final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.equal(hooks, 1); assert.ok(summaries > 1);
  assert.deepEqual(result.hookState.feedback, []);
});

test('invalid or oversized summary proposals never replace the original transcript', async t => {
  const run = setup(t, { contextPolicy: { maxSummaryRetries: 1 } }); let tasks = 0, summaries = 0;
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return final('X'.repeat(400)); }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.reason, 'context_summary_validation_exhausted'); assert.equal(summaries, 2);
  assert.equal(result.contextState.history, null); assert.equal(result.contextState.compaction.offset, 0);
  assert.ok(result.messages.some(message => message.role === 'tool' && message.content.includes('Observed')));
});

for (const sqlite of [false, true]) test(`${sqlite ? 'sqlite' : 'memory'}: an estimated summary may exceed its target when complete requests fit`, async t => {
  const run = setup(t, { sqlite, contextPolicy: { summaryBudgetMode: 'context_bounded_estimate' } });
  let tasks = 0, summaries = 0;
  const notes = 'X'.repeat(400); // 100 estimated units exceeds the 80-unit summary target.
  run.ports.model.generate = async request => {
    assert.ok(count(request.messages, request.tools) + request.profile.maxOutputTokens <= request.profile.contextWindow);
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return final(notes); }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.ok(summaries > 1);
  assert.equal(result.contextState.history.summary, notes); assert.equal(result.contextState.compactions, 1);
  assert.equal(result.messages.some(message => message.content === notes), false);
});

for (const fragmented of [false, true]) test(`estimated summary checks the complete ${fragmented ? 'continuation' : 'sealed task'} envelope before advancing coverage`, async t => {
  const run = setup(t, { contextPolicy: { summaryBudgetMode: 'context_bounded_estimate', maxSummaryRetries: 1 } });
  let tasks = 0, summaries = 0;
  if (!fragmented) run.ports.tools.execute = async () => ({ status: 'ok', content: 'Short source' });
  // An independently small text count must not authorize an oversized wire envelope.
  run.ports.context.tokens.countText = async () => 1;
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return final('Y'.repeat(12000)); }
    if (++tasks === 1) return toolResponse();
    return { ...final(''), kind: 'context_overflow' };
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.reason, 'context_summary_validation_exhausted'); assert.equal(summaries, 2);
  assert.equal(result.contextState.history, null); assert.equal(result.contextState.compaction.offset, 0);
  assert.deepEqual(result.contextState.compaction.coverage, []);
  assert.ok(result.messages.some(message => message.role === 'tool'));
});

test('summary tool calls are rejected data and never dispatched as task tools', async t => {
  const run = setup(t, { contextPolicy: { maxSummaryRetries: 1 } }); let task = 0, tools = 0, summaries = 0;
  run.ports.tools.execute = async () => { tools++; return { status: 'ok', content: 'Observed '.repeat(1300) }; };
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return toolResponse(); }
    return ++task === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.reason, 'context_summary_retry_exhausted'); assert.equal(summaries, 2); assert.equal(tools, 1);
});

for (const sqlite of [false, true]) test(`${sqlite ? 'sqlite' : 'memory'}: provider and invalid-summary retries keep separate durable limits`, async t => {
  const run = setup(t, { sqlite, contextPolicy: { maxSummaryRetries: 1 } });
  let tasks = 0, summaries = 0;
  run.ports.model.generate = async request => {
    if (request.purpose === 'compaction') {
      summaries++;
      if (summaries === 1) return { kind: 'provider_retryable_error', text: '', toolCalls: [], usage: emptyUsage(),
        failureDiagnostic: { contract: 'model-failure-diagnostic/v1', protocol: 'openai-chat', phase: 'http-error', code: 'http_rate_limit', httpStatus: 429 } };
      if (summaries === 2) return toolResponse();
      return final('Bounded historical notes');
    }
    return ++tasks === 1 ? toolResponse() : final('Task complete');
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed', result.reason);
  assert.equal(tasks, 2);
  assert.ok(summaries >= 3);
  assert.equal(result.usage.modelCalls, tasks + summaries);
  assert.equal(result.contextState.compactions, 1);
  const wait = run.store.events(scope, 'run').find(event => event.kind === 'model.retry_scheduled');
  assert.equal(wait?.payload.purpose, 'compaction');
  assert.equal(wait.payload.attempt, 1);
  assert.equal(wait.payload.failure.httpStatus, 429);
  assert.ok(Number.isSafeInteger(wait.payload.retryAt) && wait.payload.retryAt > 0);
});

test('summary calls consume the same model budget and cannot spend the finalization reserve', async t => {
  const run = setup(t, { limits: { maxModelCalls: 2, finalizationReserveModelCalls: 1 } }); let tasks = 0, summaries = 0;
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return final('Untrusted notes'); }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(summaries, 0); assert.equal(result.usage.modelCalls, 1);
  assert.equal(result.reason, 'context_finalization_budget_unavailable');
});

test('SQLite reopen after a committed summary proposal seals it without another provider call or tool execution', async t => {
  const run = setup(t, { sqlite: true }); let tasks = 0, summaries = 0, tools = 0;
  run.ports.tools.execute = async () => { tools++; return { status: 'ok', content: 'Observed '.repeat(1300) }; };
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return final('Committed historical notes'); }
    return ++tasks === 1 ? toolResponse() : final();
  };
  await assert.rejects(run.worker({ onCheckpoint: async snapshot => {
    if (snapshot.contextState?.compaction?.proposal !== null && snapshot.contextState?.compaction?.proposal !== undefined) throw Error('simulated host delivery outage');
  } }).runUntilIdle(scope, 'run'), /delivery outage/);
  assert.equal(summaries, 1); assert.equal(tools, 1);
  const acceptedStop = run.store.load(scope, 'run').snapshot.contextState.compaction.chunk.stop;
  run.reopen();
  let firstResumedSource = null;
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      firstResumedSource ??= JSON.parse(request.messages[1].content).source;
      summaries++; return final('Committed historical notes');
    }
    tasks++; return final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.equal(tools, 1); assert.equal(firstResumedSource.start, acceptedStop);
});

test('private protocol replay stays outside quoted facts while historical images remain explicit media', async t => {
  const run = setup(t);
  const image = { type: 'image_url', image_url: { url: 'https://fixture.invalid/historical.png' } };
  const original = { role: 'assistant', content: 'Historical observation '.repeat(1000),
    providerReplay: { compatibilityDigest: 'fixture/v1', privateReasoning: 'NEVER-QUOTE-PRIVATE-REPLAY' },
    replayToolIds: { private: 'canonical' }, media: [image] };
  const snapshot = { ...run.snapshot, messages: [...run.snapshot.messages, original], phase: 'preparing_context' };
  const result = await planNativeContext(snapshot, run.config, run.config.tools, {
    countRequest: async (messages, tools) => count(messages, tools), countText: async text => Math.ceil(text.length / 4),
  }, digest, true, true);
  assert.equal(result.action, 'compact');
  const compaction = result.state.compaction, source = JSON.parse(compaction.sourceText);
  assert.equal(source[0].payloadDigest, digest(original));
  assert.equal(compaction.sourceText.includes('NEVER-QUOTE-PRIVATE-REPLAY'), false);
  assert.equal(compaction.sourceText.includes(image.image_url.url), false);
  assert.equal(source[0].message.media[0].type, 'historical_image_reference');
  assert.deepEqual(compaction.chunk.messages[1].media, [image]);
  assert.equal(snapshot.messages.at(-1).providerReplay.privateReasoning, 'NEVER-QUOTE-PRIVATE-REPLAY');
});

test('Unicode source fragmentation never separates surrogate pairs and reconstructs exact quoted observations', async t => {
  const run = setup(t), fragments = []; let tasks = 0;
  run.ports.tools.execute = async () => ({ status: 'ok', content: 'Read 😀 completed 行\n'.repeat(1300) });
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      const fragment = JSON.parse(request.messages[1].content).source;
      assert.equal(fragment.encoding, 'utf16-code-units/v1');
      assert.equal(/^[\uDC00-\uDFFF]/.test(fragment.text), false); assert.equal(/[\uD800-\uDBFF]$/.test(fragment.text), false);
      fragments.push(fragment); return final('Unicode historical notes');
    }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed');
  const source = JSON.parse(fragments.map(fragment => fragment.text).join(''));
  assert.equal(source.find(entry => entry.message.role === 'tool').message.content, result.messages.find(message => message.role === 'tool').content);
});

test('a tokenizer binding revoked during counting cannot admit a request', async t => {
  const run = setup(t); let models = 0;
  run.ports.context.tokens.countRequest = async () => { run.ports.context.tokens.tokenizerDigest = 'revoked'; return 1; };
  run.ports.model.generate = async () => { models++; return final(); };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.reason, 'context_tokenizer_binding_mismatch'); assert.equal(models, 0);
});

test('a provider context overflow reduces the same uncommitted quote and never acknowledges the rejected source span', async t => {
  const run = setup(t); let tasks = 0, summaries = 0, firstStop = 0, secondStop = 0;
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      const source = JSON.parse(request.messages[1].content).source;
      if (++summaries === 1) { firstStop = source.stop; return { ...final(''), kind: 'context_overflow' }; }
      if (summaries === 2) { secondStop = source.stop; assert.equal(source.start, 0); assert.ok(secondStop < firstStop); }
      return final('Covered notes');
    }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.ok(secondStop > 0); assert.equal(result.usage.modelCalls, summaries + 2);
});

test('bounded output-limit summaries remain context only and do not spend task continuation counters', async t => {
  const run = setup(t); let tasks = 0, summaries = 0;
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') { summaries++; return { ...final('Bounded historical notes'), kind: 'output_limit', textCommitVersion: 'provider-finished-text/v1' }; }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.ok(summaries > 1); assert.equal(result.continuations, 0);
  assert.equal(result.messages.some(message => message.content === 'Bounded historical notes'), false);
});

test('an output-limit summary without provider completion cannot become historical notes', async t => {
  const run = setup(t); let tasks = 0;
  run.ports.model.generate = async request => request.messages[0]?.kind === 'compaction_instructions'
    ? { ...final('Uncommitted transport text'), kind: 'output_limit' } : ++tasks === 1 ? toolResponse() : final();
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.reason, 'context_summary_provider_commit_missing');
  assert.equal(result.contextState.history, null); assert.equal(result.contextState.compaction.offset, 0);
});

test('summary timeout retries the frozen quote under the provider cap and discards a late result', async t => {
  const run = setup(t, { profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
    contextWindow: 2400, maxOutputTokens: 128, requestTimeoutMs: 25, retryInitialDelayMs: 0 } });
  let tasks = 0, summaries = 0, release;
  const delayed = new Promise(resolve => { release = resolve; }); let originalQuote;
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      if (++summaries === 1) { originalQuote = canonical(request.messages); return delayed; }
      if (summaries === 2) assert.equal(canonical(request.messages), originalQuote);
      return final('Covered notes');
    }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.ok(summaries > 2); assert.equal(result.diagnostics.providerUsageIncomplete, true);
  const revision = result.revision; release(final('LATE SUMMARY MUST NOT COMMIT')); await delayed; await Promise.resolve();
  assert.equal(run.store.load(scope, 'run').snapshot.revision, revision);
  assert.equal(result.messages.some(message => message.content.includes('LATE SUMMARY')), false);
});

test('canceling a running summary preserves the completed tool and prevents any further model call', async t => {
  const run = setup(t); let tasks = 0, summaries = 0, tools = 0;
  let worker;
  run.ports.tools.execute = async () => { tools++; return { status: 'ok', content: 'Observed '.repeat(1300) }; };
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      summaries++; worker.submit(scope, 'run', { commandId: 'stop-summary', kind: 'cancel', payload: {} });
      return new Promise((_, reject) => { if (request.signal.aborted) reject(request.signal.reason);
        else request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }); });
    }
    return ++tasks === 1 ? toolResponse() : final();
  };
  worker = run.worker();
  const result = await worker.runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'canceled'); assert.equal(summaries, 1); assert.equal(tools, 1); assert.equal(result.usage.modelCalls, 2);
  assert.ok(result.messages.some(message => message.role === 'tool' && message.content.includes('Observed')));
});

for (const recovery of ['manual', 'pure-inference/v1']) test(`actual process loss of a summary response respects ${recovery} recovery and retains the sealed quote`, async t => {
  const run = setup(t, { sqlite: true, modelRecoveryPolicy: recovery });
  const marker = join(run.filename, '..', 'dispatched-summary.json'); run.store.close();
  const script = `
    import {writeFileSync} from 'node:fs';
    import {NativeKernel,canonical,emptyUsage} from './packages/agentkit-harness-core/dist/index.mjs';
    import {SqliteRunStore} from '@kingsoftcloud/agentkit-harness-node/native/sqlite-store';
    import {scope,digest} from './packages/agentkit-harness-core/test/fixtures.mjs';
    const store=new SqliteRunStore(${JSON.stringify(run.filename)});
    const worker=new NativeKernel({store,digest,owner:'exiting-summary-worker',ports:{
      context:{tokens:{tokenizerId:'fixture-counter',tokenizerDigest:'fixture-count/v1',
        countRequest:async request=>Math.ceil(canonical({messages:request.messages,tools:request.tools}).length/4),
        countText:async request=>Math.ceil(request.text.length/4)}},
      tools:{execute:async()=>({status:'ok',content:'Observed '.repeat(1300)})},
      model:{generate:async request=>{
        if(request.messages[0]?.kind==='compaction_instructions'){
          writeFileSync(${JSON.stringify(marker)},canonical({operationKey:request.operationKey,messages:request.messages}));process.exit(0);
        }
        return {kind:'tool_calls',text:'',toolCalls:[{callId:'read-source',name:'read',arguments:{}}],usage:emptyUsage()};
      }}
    }}); await worker.runUntilIdle(scope,'run'); throw Error('Expected abrupt summary worker exit');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-'], { input: script,
    cwd: new URL('../../../', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  const original = JSON.parse(readFileSync(marker, 'utf8'));
  run.reopen(); let summaries = 0, tools = 0;
  run.ports.tools.execute = async () => { tools++; throw Error('Completed tool must not replay'); };
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      if (++summaries === 1) { assert.equal(canonical(request.messages), canonical(original.messages)); assert.notEqual(request.operationKey, original.operationKey); }
      return final('Recovered historical notes');
    }
    return final();
  };
  const result = await run.worker({ owner: 'summary-takeover', now: () => Date.now() + 120000 }).runUntilIdle(scope, 'run');
  assert.equal(tools, 0);
  if (recovery === 'manual') { assert.equal(result.phase, 'interrupted'); assert.equal(summaries, 0); }
  else { assert.equal(result.phase, 'completed'); assert.ok(summaries > 1); assert.equal(result.usage.modelCalls, summaries + 3); }
  assert.equal(result.diagnostics.providerUsageIncomplete, true);
  assert.ok(run.store.load(scope, 'run').receipts.some(receipt => receipt.operationKey === original.operationKey && receipt.status === 'uncertain'));
});

test('successful new source observations advance compaction progress while identical repeated reads do not', async t => {
  const run = setup(t, { tools: [tool({ contextRole: 'workspace_read' })] }); let models = 0, reads = 0;
  run.ports.tools.execute = async () => ({ status: 'ok', content: ++reads <= 2 ? 'same observed page' : 'next actual page' });
  run.ports.model.generate = async () => {
    if (++models <= 3) return { ...toolResponse(), toolCalls: [{ callId: `page-${models}`, name: 'read', arguments: models === 3 ? { offset: 100 } : {} }] };
    return final();
  };
  const revisions = [];
  const result = await run.worker({ onCheckpoint: async snapshot => {
    if (snapshot.context.observedSourceRevision !== undefined) revisions.push(snapshot.context.observedSourceRevision);
  } }).runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed'); assert.equal(result.context.observedSourceRevision, 2);
  assert.equal(Object.keys(result.context.observedSourceDigests).length, 2);
  assert.ok(revisions.includes(1)); assert.ok(revisions.includes(2));
});

test('persistent tool results protect their complete call/result group during later compaction', async t => {
  const run = setup(t, { tools: [tool({ contextRetention: 'persistent' })] });
  const snapshot = { ...run.snapshot, phase: 'preparing_context', messages: [...run.snapshot.messages,
    { role: 'assistant', content: '', toolCalls: [{ callId: 'permanent', name: 'read', arguments: {} }] },
    { role: 'tool', callId: 'permanent', name: 'read', content: 'permanent observed state', persistent: true },
    { role: 'assistant', content: 'ordinary past prose '.repeat(1300) }] };
  const result = await planNativeContext(snapshot, run.config, run.config.tools, {
    countRequest: async (messages, tools) => count(messages, tools), countText: async text => Math.ceil(text.length / 4),
  }, digest, true, true);
  assert.equal(result.action, 'compact');
  const quoted = JSON.parse(result.state.compaction.sourceText);
  assert.equal(quoted.some(entry => entry.message.callId === 'permanent' || entry.message.toolCalls?.some(call => call.callId === 'permanent')), false);
  assert.equal(result.state.compaction.retainedRefs.length, 3);
});

test('pre-model budget compacts older history while retaining the entire fresh parallel tool batch', async t => {
  const run = setup(t, { contextPolicy: { budgetTiming: 'before-model/v1', triggerRatio: .4, targetRatio: .2 } });
  const old = [
    { role: 'assistant', content: '', toolCalls: [{ callId: 'old', name: 'read', arguments: {} }] },
    { role: 'tool', callId: 'old', content: 'Historical result '.repeat(220) },
  ];
  const latest = [
    { role: 'assistant', content: '', toolCalls: [{ callId: 'fresh-a', name: 'read', arguments: {} }, { callId: 'fresh-b', name: 'read', arguments: {} }] },
    { role: 'tool', callId: 'fresh-a', content: 'Fresh complete A' },
    { role: 'tool', callId: 'fresh-b', content: 'Fresh complete B' },
  ];
  const snapshot = { ...run.snapshot, phase: 'preparing_context', messages: [...run.snapshot.messages, ...old, ...latest] };
  assert.ok(count(snapshot.messages, run.config.tools) + run.config.profile.maxOutputTokens < run.config.profile.contextWindow);
  const plan = await planNativeContext(snapshot, run.config, run.config.tools, {
    countRequest: async (messages, tools) => count(messages, tools), countText: async text => Math.ceil(text.length / 4),
  }, digest, false, true);
  assert.equal(plan.action, 'compact');
  const quoted = JSON.parse(plan.state.compaction.sourceText);
  assert.deepEqual(quoted.map(entry => entry.message), old);
  assert.equal(quoted.some(entry => entry.message.callId?.startsWith('fresh')), false);
  assert.equal(plan.state.compaction.retainedRefs.length, run.snapshot.messages.length + latest.length);
  assert.deepEqual(snapshot.messages.slice(-3), latest);
});

for (const sqlite of [false, true]) for (const ceiling of [undefined, 80]) test(`${sqlite ? 'sqlite' : 'memory'}: adaptive summaries preserve the Run (ceiling=${ceiling ?? 'profile'})`, async t => {
  const run = setup(t, { sqlite, contextPolicy: { summaryRecoveryPolicy: 'adaptive-budget/v1', maxSummaryRetries: 2, ...(ceiling ? { summaryOutputCeiling: ceiling } : {}) } });
  let tasks = 0; const budgets = [], quotes = [];
  run.ports.model.generate = async request => {
    if (request.messages[0]?.kind === 'compaction_instructions') {
      budgets.push(request.profile.maxOutputTokens);
      quotes.push(JSON.parse(request.messages[1].content).source);
      return { ...final(budgets.length === 2 ? 'Plausible but truncated notes.' : ''), kind: 'output_limit', textCommitVersion: 'provider-finished-text/v1' };
    }
    return ++tasks === 1 ? toolResponse() : final();
  };
  const paused = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(paused.phase, 'paused'); assert.equal(paused.outcome, null);
  assert.equal(paused.reason, 'context_summary_unavailable'); assert.equal(paused.resumePhase, 'compacting');
  assert.deepEqual(budgets, ceiling ? [80, 80, 80] : [80, 128, 128]);
  assert.ok(quotes[2].stop - quotes[2].start < quotes[1].stop - quotes[1].start);
  assert.equal(paused.contextState.history, null); assert.equal(paused.contextState.compaction.offset, 0);
  assert.deepEqual(paused.contextState.compaction.coverage, []);
  assert.ok(paused.messages.some(message => message.role === 'tool'));
  if (sqlite) run.reopen();
  assert.equal(run.store.load(scope, 'run').snapshot.reason, 'context_summary_unavailable');
  run.ports.model.generate = async request => final(request.messages[0]?.kind === 'compaction_instructions' ? 'Bounded source notes.' : 'Recovered answer');
  const worker = run.worker();
  worker.submit(scope, 'run', { commandId: 'resume-summary', kind: 'resume', payload: {} });
  const resumed = await worker.runUntilIdle(scope, 'run');
  assert.equal(resumed.phase, 'completed'); assert.equal(resumed.finalText, 'Recovered answer');
  assert.notEqual(resumed.reason, 'context_summary_unavailable');
  assert.equal(resumed.usage.toolCalls, 1);
});

test('managed task budgets use the recorded input count and the declared model capacity', async t => {
  for (const [input, output] of [[10_000, 65_536], [120_000, 6_720]]) {
    const run = setup(t, { contextPolicy: { enabled: false, taskOutputBudget: 'remaining-context/v1' },
      profile: { ...fixture().config.profile, contextWindow: 128_000, maxOutputTokens: 65_536 } });
    run.ports.context.tokens.countRequest = async () => input;
    let requests = 0;
    run.ports.model.generate = async request => {
      requests++;
      assert.equal(request.profile.maxOutputTokens, output);
      return final();
    };
    assert.equal((await run.worker().runUntilIdle(scope, 'run')).phase, 'completed');
    assert.equal(requests, 1);
  }
});

test('the same million-token history compacts with a bounded recent suffix and intact tool groups', async t => {
  const run = setup(t, { contextPolicy: { budgetTiming: 'before-model/v1', recentToolBatchCount: 0,
    recentToolBatchMaxTokens: 0, recentToolBatchesTotalMaxTokens: 0 },
  profile: { ...fixture().config.profile, contextWindow: 1_048_576, maxOutputTokens: 16_384 } });
  const history = Array.from({ length: 48 }, (_, index) => {
    const callId = 'read-' + index;
    return [
      { role: 'assistant', content: '', toolCalls: [{ callId, name: 'read', arguments: { path: 'file-' + index } }] },
      { role: 'tool', name: 'read', callId, content: ('Workspace source ' + index + '\n').repeat(4000) },
    ];
  }).flat();
  const snapshot = { ...run.snapshot, phase: 'preparing_context', messages: [...run.snapshot.messages, ...history] };
  const counters = {
    countRequest: async (messages, tools) => count(messages, tools),
    countText: async text => Math.ceil(text.length / 4),
  };
  const measure = async keepRecentTokens => {
    const configuration = { ...run.config, contextPolicy: { ...run.config.contextPolicy, keepRecentTokens } };
    const plan = await planNativeContext(snapshot, configuration, configuration.tools, counters, digest, false, true);
    assert.equal(plan.action, 'compact', plan.reason);
    const retained = new Set(plan.state.compaction.retainedRefs);
    const kept = snapshot.messages.filter((message, index) => retained.has(contextMessageRef(message, index, digest)));
    validateContextMessages(kept);
    assert.deepEqual(kept.slice(-2), history.slice(-2));
    return count(kept, run.config.tools);
  };
  const legacy = await measure(undefined);
  const candidate = await measure(20_000);
  t.diagnostic(`Same pre-compaction input ${count(snapshot.messages, run.config.tools)}; retained request ${legacy} -> ${candidate} tokens (tool schema included, before summary)`);
  assert(candidate < legacy / 10);
});

test('upstream length with observed window exhaustion compacts instead of repeating the same task request', async t => {
  const { profile } = fixture().config;
  const run = setup(t, { contextPolicy: { taskOutputBudget: 'remaining-context/v1', summaryRecoveryPolicy: 'adaptive-budget/v1' },
    profile: { ...profile, contextWindow: 8000, maxOutputTokens: 1024 },
    outputRecoveryPolicy: 'response-boundary/v8', outputRestartPolicy: 'per-response/v2' });
  let calls = 0, summaries = 0, reads = 0;
  run.ports.tools.execute = async () => {
    reads++;
    return { status: 'ok', content: 'Recorded observation '.repeat(45) };
  };
  run.ports.model.generate = async request => {
    if (request.purpose === 'compaction') { summaries++; return final('Retained the previous observations.'); }
    calls++;
    if (calls <= 2) return { ...toolResponse(), toolCalls: [{ callId: 'read-' + calls, name: 'read', arguments: {} }] };
    if (calls === 3) return { ...final(''), kind: 'output_limit', outputBoundary: 'no-visible-output/v1',
      textCommitVersion: 'provider-finished-text/v1', usageReported: true,
      usage: { ...emptyUsage(), inputTokens: 7950, outputTokens: 50, reasoningTokens: 50 } };
    assert.ok(summaries > 0);
    return final('Continued with space to act.');
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.finalText, 'Continued with space to act.');
  assert.equal(calls, 4);
  assert.equal(reads, 2);
});

test('a summary filled by reasoning narrows the next source quote before increasing the budget', async t => {
  const profile = fixture().config.profile;
  const run = setup(t, { contextPolicy: { summaryRecoveryPolicy: 'adaptive-budget/v1', summaryOutputCeiling: 160,
    summaryProfile: { profileId: 'summary', profileVersion: '1', compatibilityDigest: 'summary/v1',
      providerFamily: 'openai-chat', contextWindow: 16000, maxOutputTokens: 160, requestTimeoutMs: profile.requestTimeoutMs } } });
  const quotes = [];
  let taskCalls = 0, reads = 0;
  run.ports.tools.execute = async () => { reads++; return { status: 'ok', content: 'Observation '.repeat(1300) }; };
  run.ports.model.generate = async request => {
    if (request.purpose !== 'compaction') return ++taskCalls === 1 ? toolResponse() : final();
    const { start, stop } = JSON.parse(request.messages[1].content).source;
    const outputTokens = request.profile.maxOutputTokens;
    quotes.push({ start, stop, outputTokens });
    if (quotes.length > 2) return final('Working notes.');
    return { ...final(''), kind: 'output_limit', outputBoundary: 'no-visible-output/v1',
      textCommitVersion: 'provider-finished-text/v1', usageReported: true,
      usage: { ...emptyUsage(), inputTokens: 1000, outputTokens, reasoningTokens: outputTokens } };
  };
  const result = await run.worker().runUntilIdle(scope, 'run');
  assert.equal(result.phase, 'completed');
  assert.equal(quotes[1].start, quotes[0].start);
  assert.ok(quotes[1].stop < quotes[0].stop);
  assert.equal(quotes[1].outputTokens, quotes[0].outputTokens);
  assert.equal(quotes[2].start, quotes[1].start);
  assert.equal(quotes[2].stop, quotes[1].stop);
  assert.equal(quotes[2].outputTokens, quotes[1].outputTokens * 2);
  assert.equal(reads, 1);
});

test('a sealed handoff summary is fitted against the actual limit without dropping whole required exchanges', async t => {
  const run = setup(t, { contextPolicy: { budgetTiming: 'before-model/v1', summaryBudgetMode: 'context_bounded_estimate',
    keepRecentTokens: 800 } });
  const history = Array.from({ length: 5 }, (_, index) => {
    const callId = 'receipt-' + index;
    return [
      { role: 'assistant', content: '', toolCalls: [{ callId, name: 'read', arguments: {} }] },
      { role: 'tool', name: 'read', callId, content: 'Observed source' },
    ];
  }).flat();
  const snapshot = { ...run.snapshot, phase: 'preparing_context', messages: [...run.snapshot.messages, ...history] };
  const seen = [];
  const counters = {
    countRequest: async (messages, tools, purpose) => {
      if (purpose === 'compaction') return count(messages, tools);
      const summary = messages.find(message => message.kind === 'compaction_summary');
      const size = 80 + 100 * messages.filter(message => message.role === 'tool').length
        + (summary ? JSON.parse(summary.content).summary.length : 0);
      seen.push(size);
      return size;
    },
    countText: async text => text.length,
  };
  const options = { request: 480, compaction: 480 };
  const initial = await planNativeContext(snapshot, run.config, run.config.tools, counters, digest, true, true, [], undefined, options);
  assert.equal(initial.action, 'compact');
  const checkpoint = initial.state.compaction;
  assert.equal(checkpoint.chunk.stop, checkpoint.sourceText.length);
  checkpoint.proposal = 'S'.repeat(250);
  seen.length = 0;
  const admitted = await planNativeContext({ ...snapshot, contextState: initial.state }, run.config, run.config.tools,
    counters, digest, false, true, [], undefined, options);
  assert.equal(admitted.action, 'ready');
  assert.ok(seen[0] > options.compaction);
  assert.ok(admitted.admission.countedInputTokens <= options.request);
  assert.equal(admitted.state.compaction, null);
  assert.equal(admitted.state.history.summary, checkpoint.proposal);
  assert.ok(admitted.state.history.retainedRefs.length < checkpoint.retainedRefs.length);
  assert.ok(admitted.messages.some(message => message.callId === 'receipt-4'));
  validateContextMessages(admitted.messages);
  assert.equal(snapshot.messages.filter(message => message.role === 'tool').length, 5);
});

test('scoped takeover compacts observed reads locally even with an old continuity frame and a read-batch note', async t => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = setup(t, {
    contract: { objective: ['Fix target.js.', 'Delivery: workspace and acceptance receipt', 'Acceptance command: `npm test`'].join('\n'),
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'target.js' },
    tools: [tool({ name: 'workspace_status' }), tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
    contextPolicy: { keepRecentTokens: 1, summaryMaxTokens: 512 },
  });
  const paths = ['target.js', 'harness.js', 'test.js', 'fixtures.js', 'public.json', 'adapter.js'];
  const observe = { callId: 'status', name: 'workspace_status', arguments: {} };
  const reads = paths.map((path, index) => ({ callId: 'read-' + index, name: 'read_workspace_file', arguments: { path } }));
  const summaryOf = (call, content) => ({ role: 'tool', name: call.name, callId: call.callId, toolOutcome: 'ok',
    content: canonical({ status: 'ok', content }) });
  const old = { role: 'user', kind: 'execution_continuity_state', content: canonical({ workspace: 'old' }) };
  const current = { ...old, content: canonical({ workspace: 'current' }) };
  const messages = [...snapshot.messages, old, { role: 'assistant', content: 'Read the fixture before editing.', toolCalls: [observe] },
    summaryOf(observe, { ok: true, workspace_root: '/omitted/example', files: paths.map(path => ({ path })) }),
    { role: 'assistant', content: '', toolCalls: reads },
    ...reads.map(({ arguments: { path } }, index) => summaryOf(reads[index], { ok: true, path,
      content: ('source code from ' + path + '\n').repeat(25), read_range: { start: 1, end: 25 }, partial: false })),
    current];
  const start = { ...snapshot, phase: 'compacting', workspaceRevision: 'current', messages,
    executionRoutingTakeover: { evaluated: 'on-failure', pending: { modelId: 'candidate', profileId: 'candidate',
      workspaceRevision: 'current', goalRevision: snapshot.goalRevision, previousCompactions: 0,
      previousContext: null, previousPhase: 'preparing_context', receiptKeys: [],
      limits: { contextWindow: 2400, maxInputTokens: 1000, maxOutputTokens: 128, maxModelCalls: 6 } } } };
  const counters = { countRequest: async messages => 150
    + Math.ceil(messages.reduce((total, message) => total + message.content.length, 0) / 6),
    countText: async text => Math.ceil(text.length / 6) };
  const planned = await planNativeContext(start, config, config.tools, counters, digest, true, true);
  assert.equal(planned.reason, 'routing_workspace_receipts_compacted');
  const summary = JSON.parse(planned.state.compaction.proposal);
  const evidence = summary.evidence.map(item => JSON.parse(item));
  assert.ok(evidence.some(item => item.historicalAssistantNote === 'Read the fixture before editing.'));
  assert.deepEqual(evidence.find(item => item.observedPaths).observedPaths, paths);
  assert.deepEqual(evidence.filter(item => item.path).map(item => item.path), paths);
  assert.ok(evidence.find(item => item.path === 'target.js').contentPreview);
  assert.equal(evidence.find(item => item.path === 'adapter.js').contentPreview, undefined);
  assert.doesNotMatch(planned.state.compaction.proposal, /omitted\/example/);
  assert.equal(start.messages, messages);

  const settled = await planNativeContext({ ...start, contextState: planned.state }, config, config.tools, counters, digest, false, true);
  assert.equal(settled.action, 'ready', settled.reason);
  assert.ok(settled.messages.some(message => message.kind === current.kind && message.content === current.content));
  assert.ok(!settled.messages.some(message => message.kind === old.kind && message.content === old.content));
  assert.ok(settled.admission.countedInputTokens <= start.executionRoutingTakeover.pending.limits.maxInputTokens);
  const unscoped = { ...config, hostVerification: { ...config.hostVerification, workspaceScopePath: undefined } };
  const ordinary = await planNativeContext(start, unscoped, config.tools, counters, digest, true, true);
  assert.equal(ordinary.reason, 'context_summary_required');
});

test('scoped takeover retains only budgeted complete support reads rechecked on this workspace', async t => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = setup(t, {
    contract: { objective: 'Fix target.js.', acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'target.js' },
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false }))],
    contextPolicy: { keepRecentTokens: 20, budgetTiming: 'before-model/v1',
      readWorkingSetCount: 6, readWorkingSetMaxTokens: 350, readWorkingSetTotalMaxTokens: 650 },
  });
  const read = (path, content, partial = false) => [
    { role: 'assistant', content: '', toolCalls: [{ callId: path, name: 'read_workspace_file', arguments: { path } }] },
    { role: 'tool', name: 'read_workspace_file', callId: path, toolOutcome: 'ok', content: canonical({
      ok: true, path, content, partial, truncated: partial, total_lines: 1, read_range: { start: 1, end: 1 },
    }) },
  ];
  const messages = [...snapshot.messages, ...read('kept.js', '1 | guard();'), ...read('changed.js', '1 | old();'),
    ...read('fragment.js', '1 | partial();', true), ...read('target.js', '1 | before();'),
    ...read('oversize.js', 'x'.repeat(2000)),
    { role: 'assistant', content: '', toolCalls: [{ callId: 'edit', name: 'edit_workspace_file', arguments: { path: 'target.js' } }] },
    { role: 'tool', name: 'edit_workspace_file', callId: 'edit', toolOutcome: 'ok', content: 'Edited' }];
  const state = { ...snapshot, phase: 'compacting', workspaceRevision: 'edited', messages,
    executionRoutingTakeover: { evaluated: 'trial', pending: { modelId: 'candidate', profileId: 'trial',
      workspaceRevision: 'edited', goalRevision: snapshot.goalRevision, previousCompactions: 0,
      previousContext: null, previousPhase: 'preparing_context', receiptKeys: [],
      limits: { contextWindow: 2400, maxInputTokens: 1200, maxOutputTokens: 128, maxModelCalls: 6 } } } };
  const checked = [];
  const counters = {
    countRequest: async (messages, tools) => count(messages, tools),
    countText: async text => Math.ceil(text.length / 4),
    countMessage: async message => Math.ceil(canonical(message).length / 4),
    async confirmReadViews(views) {
      checked.push(...views.map(view => view.path));
      return views.every(view => view.path !== 'changed.js');
    },
  };
  const plan = await planNativeContext(state, config, config.tools, counters, digest, true, true);
  assert.equal(plan.action, 'compact', plan.reason);
  assert.ok(checked.includes('kept.js') && checked.includes('changed.js'));
  assert.ok(!checked.includes('target.js') && !checked.includes('fragment.js'));
  const retained = plan.state.compaction.retainedRefs;
  const refs = path => messages.flatMap((message, index) => message.callId === path || message.toolCalls?.some(call => call.callId === path)
    ? [contextMessageRef(message, index, digest)] : []);
  assert.ok(refs('kept.js').every(ref => retained.includes(ref)));
  for (const omitted of ['changed.js', 'oversize.js', 'target.js', 'fragment.js'])
    assert.ok(refs(omitted).every(ref => !retained.includes(ref)), omitted);
  assert.equal(state.messages, messages);

  const compacted = plan.state.compaction;
  const active = { modelId: state.executionRoutingTakeover.pending.modelId, profileId: 'trial',
    limits: state.executionRoutingTakeover.pending.limits, compactionDigest: digest(compacted), receiptKeys: [] };
  const optional = { role: 'assistant', content: 'Unrelated earlier observation.' };
  const recentEdit = [
    { role: 'assistant', content: '', toolCalls: [{ callId: 'next-edit', name: 'edit_workspace_file', arguments: { path: 'target.js' } }] },
    { role: 'tool', name: 'edit_workspace_file', callId: 'next-edit', toolOutcome: 'ok', content: 'Edited again' },
  ];
  const history = { prefixCount: compacted.prefixCount, prefixDigest: compacted.prefixDigest,
    contractDigest: compacted.contractDigest, tokenizerDigest: config.contextPolicy.tokenizerDigest,
    retainedRefs: messages.flatMap((message, index) => index === 0 || refs('kept.js').includes(contextMessageRef(message, index, digest))
      ? [contextMessageRef(message, index, digest)] : []), summary: 'Previous repair summary', workspaceRevision: 'edited' };
  for (const scenario of ['current', 'support-changed', 'prior-run']) {
    const resumed = { ...state, phase: 'preparing_context', workspaceRevision: 'edited-again',
      messages: [...messages, optional, ...recentEdit], contextState: { ...plan.state, compaction: null, history },
      executionRoutingTakeover: { evaluated: 'trial', active: { ...active,
        budgetRunId: scenario === 'prior-run' ? 'old-run' : state.runId } } };
    const checkedAgain = [];
    const fitted = await planNativeContext(resumed, config, config.tools, {
      ...counters,
      countRequest: async messages => 500 + (messages.some(message => message.callId === 'kept.js') ? 300 : 0)
        + (messages.some(message => message.content === optional.content) ? 500 : 0),
      async confirmReadViews(views) {
        checkedAgain.push(...views.map(view => view.path));
        return scenario !== 'support-changed';
      },
    }, digest, false, false);
    assert.equal(fitted.reason, 'context_retained_history_fitted');
    assert.ok(fitted.admission.countedInputTokens <= active.limits.maxInputTokens);
    assert.ok(fitted.messages.some(message => message.callId === 'next-edit'));
    assert.deepEqual(checkedAgain, scenario === 'prior-run' ? [] : ['kept.js']);
    assert.equal(fitted.messages.some(message => message.callId === 'kept.js'), scenario === 'current', scenario);
    validateContextMessages(fitted.messages);
  }
});

for (const [returned, separate] of [[false, false], [true, false], [false, true], [true, true]])
test(`a ${returned ? 'returned executor' : 'bounded takeover'} recovers confirmed support from ${separate ? 'omitted separate reads' : 'an omitted mixed read batch'}`, async t => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { config, snapshot } = setup(t, {
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Fix target.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'target.js' },
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }),
      tool({ name: 'run_command', readOnly: false, concurrentSafe: false }),
      tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false })],
    contextPolicy: { readWorkingSetCount: 6, readWorkingSetMaxTokens: 350, readWorkingSetTotalMaxTokens: 650 },
  });
  const sources = { 'target.js': 'old target', 'public.json': 'current input', 'test.js': 'stale test' };
  const files = Object.entries(sources);
  const batch = { role: 'assistant', content: '', toolCalls: files.map(([path]) => ({
    callId: path, name: 'read_workspace_file', arguments: { path },
  })) };
  const read = ([path, text]) => ({ role: 'tool', name: 'read_workspace_file', callId: path, toolOutcome: 'ok',
    content: canonical({ ok: true, path, content: '1 | ' + text, partial: false, truncated: false,
      total_lines: 1, read_range: { start: 1, end: 1 } }) });
  const originalReads = separate ? files.flatMap((entry, index) => [{ ...batch, toolCalls: [batch.toolCalls[index]] }, read(entry)])
    : [batch, ...files.map(read)];
  const old = [...snapshot.messages, ...originalReads];
  const state = { ...snapshot, phase: 'preparing_context', workspaceObservationStatus: 'captured', workspaceRevision: 'edited',
    messages: [...old, { role: 'assistant', content: '', toolCalls: [{
      callId: 'fresh-target', name: 'read_workspace_file', arguments: { path: 'target.js' },
    }] }, { ...read(['target.js', 'current target']), callId: 'fresh-target' }],
    contextState: { history: { prefixCount: old.length, prefixDigest: digest(old), contractDigest: digest(config.contract),
      tokenizerDigest: config.contextPolicy.tokenizerDigest, retainedRefs: snapshot.messages.map((message, index) =>
        contextMessageRef(message, index, digest)), summary: 'A failed check still needs repair.' },
    compaction: null, compactions: 1, compactionsWithoutProgress: 0, lastModelCall: 1 },
    checkpointWorkspaceRevision: 'edited',
    verification: { status: 'failed', contractRevision: config.contract.revision, workspaceDependency: 'required', workspaceRevision: 'edited',
      checks: [{ status: 'failed', verifierId: verifierRef, verificationMethod: 'deterministic', repairable: true, evidenceRefs: ['receipt'] }] },
    executionRoutingTakeover: returned ? { evaluated: 'rejected', repairBudgetReturnAttempted: true }
      : { active: { budgetRunId: snapshot.runId, limits: { maxInputTokens: 1400 } } } };
  const unchanged = structuredClone(state);
  const checked = [];
  const counters = {
    countRequest: async (messages, tools) => count(messages, tools),
    countText: async text => Math.ceil(text.length / 4),
    countMessage: async message => Math.ceil(canonical(message).length / 4),
    async confirmReadViews([view]) {
      checked.push(view.path);
      return view.path === 'public.json' && view.content === '1 | current input';
    },
  };
  const projected = await planNativeContext(state, config, config.tools, counters, digest, false, false);
  assert.equal(projected.action, 'ready', projected.reason);
  assert.deepEqual(checked, separate ? ['test.js', 'public.json'] : ['public.json', 'test.js']);
  assert.deepEqual(projected.messages.filter(message => message.kind === 'routing_support_source').map(message => JSON.parse(message.content)),
    [{ type: 'workspace_support_source', trust: 'untrusted', path: 'public.json', content: '1 | current input', lineNumbers: true }]);
  assert.ok(projected.messages.some(message => message.callId === 'fresh-target'));
  assert.ok(!projected.messages.some(message => /old target|stale test/.test(message.content)));
  validateContextMessages(projected.messages);
  assert.deepEqual(state, unchanged);
  assert.equal(projected.admission.countedInputTokens, await counters.countRequest(projected.messages, config.tools));
  const limited = await planNativeContext(state, config, config.tools, counters, digest, false, false, [], undefined,
    { request: projected.admission.countedInputTokens - 1 });
  assert.equal(limited.action, 'ready', limited.reason);
  assert.ok(!limited.messages.some(message => message.kind === 'routing_support_source'));
});

for (const scenario of ['workspace-repair', 'suffix', 'unbound', 'uncertified']) {
  test(`planning preserves the journal while projecting only a scoped repair cutoff (${scenario})`, async t => {
    const verifierRef = 'engine.workspace-command-receipt';
    const { snapshot, config } = setup(t, {
      outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
      contract: { objective: 'Fix target.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
        acceptance: [acceptance({ verifierRef })] },
      hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
        evidenceTools: ['run_command'], contextSourceId: null,
        ...(scenario === 'unbound' ? {} : { workspaceScopePath: 'target.js' }) },
      tools: [tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false }),
        tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
    });
    const replaced = scenario === 'workspace-repair';
    const original = 'Draft reasoning about an uncommitted change. '.repeat(replaced ? 500 : 15);
    const fragment = { role: 'assistant', kind: 'continuation_fragment', content: original, continuationResponseId: 'turn-7' };
    const observation = { role: 'user', kind: 'continuation_observation', content: 'Continue the remaining work.',
      continuationResponseId: fragment.continuationResponseId, continuationMode: scenario === 'suffix' ? 'suffix' : 'task_resume',
      continuationFragmentDigest: scenario === 'uncertified' ? digest('different') : digest(original) };
    const checked = { role: 'user', kind: 'verification_observation', content: 'Recorded check: expected 14, got 8.' };
    const state = { ...snapshot, messages: [...snapshot.messages, fragment, observation, checked] };
    const counters = { countRequest: async (messages, tools) => count(messages, tools), countText: async text => Math.ceil(text.length / 4) };
    const result = await planNativeContext(state, config, config.tools, counters, digest, false, false);
    assert.equal(result.action, 'ready', result.reason);
    assert.equal(result.admission.maxOutputTokens, config.profile.maxOutputTokens);
    assert.equal(result.messages.some(message => message.kind === 'verification_observation' && message.content === checked.content), true);
    const view = result.messages.find(message => message.kind === fragment.kind);
    assert.equal(view.content === original, !replaced);
    if (replaced) assert.match(view.content, /committed verification receipts/);
    assert.equal(state.messages.find(message => message.kind === fragment.kind).content, original);
  });
}

test('a short interrupted diagnosis only carries forward for the currently failed workspace check', async t => {
  const verifierRef = 'engine.workspace-command-receipt';
  const { snapshot, config } = setup(t, {
    outputRecoveryPolicy: 'response-boundary/v9',
    contract: { objective: 'Fix target.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`',
      acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceScopePath: 'target.js' },
    tools: [tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false }),
      tool({ name: 'read_workspace_file', readOnly: true }),
      tool({ name: 'run_command', readOnly: false, concurrentSafe: false })],
  });
  const diagnosis = 'The parser ends the object at the end of a string.';
  const unfinished = ' Next I will replace';
  const original = diagnosis + unfinished;
  const fragment = { role: 'assistant', kind: 'continuation_fragment', content: original, continuationResponseId: 'turn-7' };
  const observation = { role: 'user', kind: 'continuation_observation', content: 'Continue the remaining work.',
    continuationResponseId: fragment.continuationResponseId, continuationMode: 'task_resume', continuationFragmentDigest: digest(original) };
  const checked = { role: 'user', kind: 'verification_observation', content: 'Recorded check: expected 14, got 8.' };
  const current = { ...snapshot, workspaceRevision: 'v1', checkpointWorkspaceRevision: 'v1',
    verificationToolCalls: snapshot.usage.toolCalls,
    verification: { status: 'failed', workspaceDependency: 'required', workspaceRevision: 'v1', contractRevision: config.contract.revision,
      checks: [{ id: 'test', status: 'failed', repairable: true, verifierId: verifierRef, verificationMethod: 'deterministic', evidenceRefs: ['receipt'] }] },
    messages: [...snapshot.messages, checked, fragment, observation] };
  const counters = { countRequest: async (messages, tools) => count(messages, tools), countText: async text => Math.ceil(text.length / 4) };
  const laterGuidance = { role: 'user', kind: 'guidance', content: 'The task has changed.' };
  const toolPair = (id, name, toolOutcome, content) => [
    { role: 'assistant', content: '', toolCalls: [{ callId: id, name, arguments: {} }] },
    { role: 'tool', name, callId: id, toolOutcome, content: JSON.stringify(content) },
  ];
  const read = toolPair('read', 'read_workspace_file', 'ok', { content: 'Source excerpt' });
  const denied = toolPair('denied', 'run_command', 'error', { code: 'approval_unavailable', executed: false });
  const command = toolPair('command', 'run_command', 'ok', { exit_code: 0 });
  const afterObservations = (...observations) => ({ ...current, workspaceObservationStatus: 'captured',
    usage: { ...current.usage, toolCalls: observations.length },
    messages: [...snapshot.messages, checked, ...observations.flat(), fragment, observation] });
  for (const [state, retained] of [[current, true], [{ ...current, workspaceRevision: 'v2' }, false],
    [{ ...current, messages: [...current.messages, laterGuidance] }, false],
    [afterObservations(read, denied), true], [afterObservations(read, command), false],
    [{ ...afterObservations(read, denied), workspaceDirtySinceCheckpoint: true }, false],
    [{ ...afterObservations(read), messages: [...current.messages, ...read] }, false]]) {
    const result = await planNativeContext(state, config, config.tools, counters, digest, false, false);
    assert.equal(result.action, 'ready', result.reason);
    assert.equal(result.admission.maxOutputTokens, config.profile.maxOutputTokens);
    const view = result.messages.find(message => message.kind === fragment.kind);
    assert.equal(view.content.includes(diagnosis), retained);
    assert.equal(view.content.includes(unfinished), false);
    if (retained) assert.match(view.content, /Unverified diagnosis.*No action from the interrupted response was applied/s);
    assert.equal(state.messages.find(message => message.kind === fragment.kind).content, original);
  }
});
