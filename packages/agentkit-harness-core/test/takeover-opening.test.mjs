import test from 'node:test';
import assert from 'node:assert/strict';
import { canonical, contextMessageRef, emptyUsage, MemoryRunStore, NativeKernel, transition } from '../dist/index.mjs';
import { routingHandoffNote } from '../dist/execution-routing-takeover.mjs';
import { boundedRetirementRank } from '../dist/context-planning.mjs';
import { acceptance, digest, fixture, scope, tool, verificationReport } from './fixtures.mjs';

const verifierRef = 'engine.workspace-command-receipt';
const command = 'node --test smoke.test.cjs';
const objective = ['Repair the evaluator and its supporting modules.', 'Delivery: workspace and acceptance receipt',
  'Acceptance command: `' + command + '`'].join('\n\n');
const source = { smoke: 'test("eval parity", () => {\n  assert.equal(score(), 5);\n});\n', module: 'def score():\n    return 4\n' };

// The first request of a takeover model. The opening state is the one a Host stores when it hands a
// Run over: the bounded takeover is active and its model has not been called yet.
async function opening(t, { checkedBefore, receipt, exhausted, preview, edited, output, passAfter = 1, cut, omitted, modelReads = 0, calls = 18,
  refusedTool, support = [], module, numbered = [], earlierEdit = false, paged = false, inputTokens = 12_000,
  countReplay = false, script = [], reasoning = [], reported = false, share = .8, history = false, provenance = false, handed = false, unseen = [],
  cutFirst = false, cutThinking = '' }) {
  const { config, snapshot } = fixture({
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      evidenceTools: ['run_command'], contextSourceId: null, workspaceReceiptDelivery: true, acceptanceCommand: command,
      ...(edited ? { workspaceScopePath: 'module.js' } : {}) },
    outputRecoveryPolicy: 'response-boundary/v9', outputRestartPolicy: 'per-response/v2',
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'fixture', compatibilityDigest: 'fixture/v1',
      streaming: true, streamTimeoutPolicy: 'idle/v1', ...(countReplay ? { providerReplayMode: 'reasoning_content' } : {}) },
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    contextPolicy: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1', enabled: true,
      triggerRatio: .8, targetRatio: .45, summaryMaxTokens: 100, maxCompactions: null,
      maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 1, maxSummaryRetries: 1 },
    limits: { maxWallMs: 720_000, finalizationReserveWallMs: 30_000, maxModelCalls: 32, maxRepairs: 3 },
    // The source model used its allowance on refused commands before the handover.
    ...(exhausted ? { toolErrorRecoveryModelCalls: 10 } : {}),
    modelSurface: { contract: 'bound-model-surface/v1', environment: { workspaceRoot: preview ? '/tasks/area-dec06/bench/task/app' : '/tasks/app',
      cwd: preview ? '/tasks/area-dec06/bench/task/app' : '/tasks/app',
      platform: 'linux', date: '2026-12-09', commandCwd: preview ? '/tasks/area-dec06/bench/task/app' : '/tasks/app', commandBackend: 'local_process',
      environmentNames: [], supportsImages: false } },
    // A reader that pages a long file, as the workspace tool does, and the host reads the rest of it.
    tools: [tool({ name: 'read_workspace_file', contextRole: 'workspace_read', ...(paged ? { parameters: { type: 'object',
      properties: { path: { type: 'string' }, start_line: { type: 'integer' }, include_line_numbers: { type: 'boolean' } }, required: ['path'] } } : {}) }),
      ...['edit_workspace_file', 'run_command'].map(name => tool({ name, readOnly: false, concurrentSafe: false })),
      // The reader of what a command retained; the preview of a long output stops before its end.
      tool({ name: 'read_command_output', parameters: { type: 'object', properties: { task_id: { type: 'string' },
        stdout_cursor: { type: 'integer' }, stderr_cursor: { type: 'integer' }, max_bytes: { type: 'integer' } }, required: ['task_id'] } })],
  });
  // The receipt preview of a long path may cut its start.
  // Files the source model read whole before the handover; the workspace holds their current text.
  const pages = { 'smoke.test.cjs': source.smoke, 'module.js': module ?? source.module };
  for (const [path, content] of support) pages[path] = content;
  // Files the workspace holds that the Run never read: the model can read them itself.
  for (const [path, content] of unseen) pages[path] = content;
  const earlier = support.length ? [{ role: 'assistant', content: '', toolCalls: support.map(([path], index) =>
    ({ callId: 'earlier-read-' + index, name: 'read_workspace_file', arguments: { path } })) },
  ...support.map(([path, , state], index) => ({ role: 'tool', callId: 'earlier-read-' + index, name: 'read_workspace_file', toolOutcome: 'ok',
    // A page the source model saw with line numbers states the size of the file without them.
    content: canonical({ ok: true, path, ...(numbered.includes(path) ? { size: pages[path].length } : {}),
      content: numbered.includes(path) ? pages[path].split('\n').map((line, number) => number + 1 + '→' + line).join('\n') : 'Earlier ' + pages[path],
      partial: state === 'cut', truncated: state === 'cut',
      read_range: { start: 1, end: 1 }, total_lines: state === 'cut' ? 9 : 1 }) }))] : [];
  const stdout = output ?? (edited ? '✖ test_eval_parity failed\n    at /tasks/app/module.js:12:5)'
    : preview ?? '✖ test_eval_parity failed\n    at /tasks/app/smoke.test.cjs:167:18)');
  // The preview of a long output: its first characters, an ellipsis, its last ones. The first failure of
  // the check lies in the part it leaves out, which is what the command retained.
  const taskId = 'a'.repeat(64);
  // The cursors of a retained output count bytes; the fixture keeps to ASCII so they equal characters.
  const listed = Array.from({ length: 14 }, (_, index) => 'FAILED public case ' + index + ' field stream.value (12.3ms)\n').join('');
  const retained = listed + 'FAILED tests:\ntest at smoke.test.cjs:34:1\n'
    + 'Error: File "/tasks/app/evalbench/evaluate.py", line 97, in evaluate_batch\n    return [by_id[example["id"]] for example in batch]\n'
    + 'KeyError: \'public-support-geo\'\n    at TestContext.<anonymous> (/tasks/app/smoke.test.cjs:35:18)\n'
    // A second failing test reports its own traceback, through a helper script of the tests.
    + 'test at smoke.test.cjs:46:1\nError: File "/tasks/app/public-prefix-test.py", line 12, in main\n    run()\n'
    + '  File "/tasks/app/evalbench/scoring.py", line 5, in run\nAssertionError\n'
    + Array.from({ length: 14 }, (_, index) => 'FAILED public case ' + index + ' field other (0.3ms)\n').join('');
  const cutPreview = cut ? retained.slice(0, 128) + '\n…\n' + retained.slice(-200) : null;
  // A preview that names the file of the failure in its first line and leaves the rest of the output out.
  const locatedPreview = '✖ test_eval_parity failed\n    at /tasks/app/module.js:12:5)\n…\n' + retained.slice(-200);
  assert.ok(!cutPreview || !cutPreview.includes('File "'), 'The fixture keeps the failing frame outside the preview');
  const checks = (status, revision) => [{ id: config.contract.acceptance[0].id, verifierId: verifierRef, verifierVersion: '1',
    status, verificationMethod: 'deterministic', repairable: status !== 'passed', safeSummary: 'Test ' + status,
    evidenceRefs: ['check-' + revision] }];
  const active = { modelId: 'glm-5.4', profileId: 'route', budgetRunId: snapshot.runId, startedModelCalls: 11,
    startingWorkspaceRevision: 'v1',
    limits: { contextWindow: 24_000, maxInputTokens: inputTokens, maxOutputTokens: 8192, maxModelCalls: calls, maxRepairModelCalls: 2,
      firstActionMs: 25_000, deliveryReserveMs: 30_000, disableSourceSummaryThinking: true },
    compactionDigest: 'handoff', receiptKeys: [] };
  const start = { ...snapshot, activeElapsedMs: 200_000, phase: 'preparing_context', verificationToolCalls: 0,
    workspaceRevision: 'v1', checkpointWorkspaceRevision: checkedBefore ? 'v1' : null, workspaceObservationStatus: 'captured',
    ...(edited ? { workspaceModifiedPaths: ['module.js'] } : {}),
    usage: { ...snapshot.usage, modelCalls: 11 },
    // The handover summarized what came before it, as the opening of a takeover does; what the Run read
    // and did after that summary is history a bounded request may give up.
    ...(history ? { contextState: { history: { prefixCount: snapshot.messages.length, prefixDigest: digest(snapshot.messages),
      contractDigest: digest(config.contract), tokenizerDigest: config.contextPolicy.tokenizerDigest,
      retainedRefs: snapshot.messages.map((message, index) => contextMessageRef(message, index, digest)),
      routingInputCeiling: inputTokens, summary: 'The bound check failed. Repair and recheck.' }, compaction: null, compactions: 1, compactionsWithoutProgress: 1,
      progressDigest: null, lastModelCall: 11 } } : {}),
    ...(earlier.length || earlierEdit ? { messages: [...snapshot.messages,
      // The source model edited the file of the task before the handover, as on the parser checkpoint.
      ...(earlierEdit ? [{ role: 'assistant', content: '', toolCalls: [{ callId: 'earlier-edit', name: 'edit_workspace_file',
        arguments: { path: 'module.js', old_text: 'return 4;', new_text: 'return 5;' } }] },
      { role: 'tool', callId: 'earlier-edit', name: 'edit_workspace_file', toolOutcome: 'ok', content: '{"ok":true,"path":"module.js"}' }] : []),
      ...earlier,
      // The note that hands the task to the takeover model, which the kernel adds when it activates one.
      ...(handed ? [{ role: 'user', kind: 'routing_handoff', content: JSON.stringify({ type: 'routing_handoff', blocker: 'verification-failure',
        instruction: 'You continue this task on the stated workspace revision.' }) }] : [])] } : {}),
    executionRoutingTakeover: { evaluated: 'earlier-failure', active },
    ...(checkedBefore ? {
      messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [{ callId: 'earlier-check', name: 'run_command', arguments: { command } }] },
        { role: 'tool', callId: 'earlier-check', name: 'run_command', toolOutcome: 'ok', content: receipt }],
      verification: { status: 'failed', contractRevision: config.contract.revision, workspaceDependency: 'required',
        workspaceRevision: 'v1', checks: checks('failed', 'v1') } } : {}),
    ...(exhausted ? {
      toolErrorStreak: { signature: 'f'.repeat(64), count: 6, modelCall: 11, goalRevision: snapshot.goalRevision,
        workspaceRevision: 'v1', action: { name: 'run_command', argumentsDigest: null } },
      toolErrorRecovery: { action: { name: 'run_command', argumentsDigest: null }, failureFingerprint: 'f'.repeat(64),
        startedModelCall: 11, priorModelCallsSpent: 0, observationRevision: 0, goalRevision: snapshot.goalRevision,
        workspaceRevision: 'v1', diagnosticObservationSeen: false, diagnosticModelCall: null, trialConsumed: false,
        trialCallId: null, trialModelCall: null } } : {}) };

  let clock = 0, edits = 0, routingCalls = 0;
  const effects = [], checked = [], requests = [];
  const store = new MemoryRunStore();
  t.after(() => store.close?.());
  const kernel = new NativeKernel({ store, digest, owner: 'takeover-opening', monotonicNow: () => clock,
    routingTakeover: { enabled: () => true, returnsToDefault: () => false, ...(cutFirst ? { returnsAfterCutoff: () => true } : {}),
      async select() { return null; } },
    ports: {
      context: { tokens: { tokenizerId: 'fixture', tokenizerDigest: 'counter/v1',
        async countText({ text }) { return Math.ceil(text.length / 4); },
        // The reasoning a provider gets back is part of the request where the test counts it.
        async countRequest({ messages }) {
          return 100 + Math.ceil(messages.reduce((total, message) => total + (message.content?.length ?? 0)
            + (countReplay ? String(message.providerReplay?.reasoningContent ?? '').length : 0), 0) / 4);
        } } },
      workspace: { async observe() { return { status: 'ok', revision: 'v' + (1 + edits), changedPaths: [] }; },
        // The workspace confirms a page that still shows the file, as the workspace of the runtime does.
        async confirmReadViews({ views }) { return views.every(view => pages[view.path] === view.content); } },
      model: { async generate(request, emit) {
        if (request.purpose === 'compaction')
          return { kind: 'final_candidate', text: 'The bound check failed. Repair and recheck.', toolCalls: [], usage: emptyUsage() };
        clock += 5_000;
        if (!request.routingModel) return { kind: 'final_candidate', text: 'Done', toolCalls: [], usage: emptyUsage() };
        // The takeover model repairs from the opening material without a read of its own.
        requests.push({ tools: request.tools.map(item => item.name), messages: request.messages, toolChoice: request.toolChoice });
        routingCalls++;
        // The first response reasons past the time for a first action: the host ends it, keeps nothing
        // of its action, and asks again with the reasoning the response wrote.
        if (cutFirst && routingCalls === 1) {
          emit({ kind: 'thinking', text: cutThinking });
          clock += 30_000;
          emit({ kind: 'activity', text: '' });
          return { kind: 'tool_calls', text: '', usage: emptyUsage(), toolCalls: [{ name: 'edit_workspace_file',
            callId: 'must-not-execute', arguments: { path: 'must-not-execute.js', old_text: 'a', new_text: 'b' } }] };
        }
        // A call of a tool the bounded request does not offer is refused and changes nothing.
        if (refusedTool && routingCalls === 2) return { kind: 'tool_calls', text: '', usage: emptyUsage(),
          toolCalls: [{ name: 'format_files', callId: 'takeover-format', arguments: {} }] };
        // The model may spend its first requests on reading before it changes anything.
        if (routingCalls <= modelReads) return { kind: 'tool_calls', text: '', usage: emptyUsage(),
          toolCalls: [{ name: 'read_workspace_file', callId: 'takeover-read-' + routingCalls, arguments: { path: 'smoke.test.cjs' } }] };
        // A scripted turn: calls of its own, reasoning the provider would get back, and a usage report.
        const turn = script[routingCalls - 1];
        if (turn) {
          const estimate = 100 + Math.ceil(request.messages.reduce((total, message) => total + (message.content?.length ?? 0)
            + (countReplay ? String(message.providerReplay?.reasoningContent ?? '').length : 0), 0) / 4);
          const thought = reasoning[routingCalls - 1] ?? 0;
          return { kind: 'tool_calls', text: '', toolCalls: turn.map((item, index) => ({ name: item.name,
            callId: 'script-' + routingCalls + '-' + index, arguments: item.arguments })),
            usage: { ...emptyUsage(), ...(reported ? { inputTokens: Math.floor(share * estimate), outputTokens: 10 } : {}) },
            ...(reported ? { usageReported: true } : {}),
            ...(thought ? { providerReplay: { version: 'model-replay/v1', profileFingerprint: 'fixture', compatibilityDigest: 'fixture/v1',
              reasoningContent: 'r'.repeat(thought) } } : {}) };
        }
        return { kind: 'tool_calls', text: '', usage: emptyUsage(), toolCalls: [{ name: 'edit_workspace_file',
          callId: 'takeover-edit-' + routingCalls, arguments: { path: 'module.js', old_text: 'return 4;', new_text: 'return 5;' } }] };
      } },
      tools: { async execute({ call }) {
        effects.push(call.name + ':' + (call.arguments.path ?? call.arguments.command ?? call.arguments.task_id));
        // A scripted edit of a second file counts as a change of the workspace.
        if (call.name === 'edit_workspace_file' && call.arguments.path !== 'module.js') {
          edits++; return { status: 'ok', content: 'Changed', workspaceChangedPaths: [call.arguments.path] }; }
        if (call.name === 'read_command_output') {
          // A quarter of the 12000 input tokens in bytes.
          // The read takes at most a quarter of the input limit in bytes.
          assert.ok((cut || omitted) && call.arguments.task_id === taskId && call.arguments.max_bytes > 0 && call.arguments.max_bytes <= 3_000);
          // The read starts at the first character the preview leaves out.
          // The first character of that preview takes three bytes.
          assert.equal(call.arguments.stdout_cursor, omitted ? locatedPreview.indexOf('\n…\n') + 2 : 128);
          return { status: 'ok', content: { ok: true, task_id: taskId, status: 'completed', exit_code: 1,
            stdout: retained.slice(call.arguments.stdout_cursor, call.arguments.stdout_cursor + call.arguments.max_bytes), stderr: '',
            stdout_cursor: call.arguments.stdout_cursor, stderr_cursor: 0, evidence_incomplete: false, output_may_be_truncated: true } };
        }
        if (call.name === 'read_workspace_file' && !Object.hasOwn(pages, call.arguments.path))
          return { status: 'ok', content: { ok: false, path: call.arguments.path, error: 'file_not_found' } };
        if (call.name === 'read_workspace_file') {
          // The file of the task is read twenty lines at a time when the reader pages.
          const content = pages[call.arguments.path] ?? source.module, lines = content.split('\n'), first = call.arguments.start_line ?? 1;
          const last = paged && call.arguments.path === 'module.js' ? Math.min(lines.length, first + 19) : lines.length;
          return { status: 'ok', content: { ok: true, path: call.arguments.path, content: lines.slice(first - 1, last).join('\n'),
            partial: last < lines.length, truncated: false, read_range: { start: first, end: last }, total_lines: lines.length,
            // The provenance the workspace tool states for a page, where the test has the tool state it.
            ...(provenance ? { source_sha256: 'a'.repeat(64), mtime_ns: 1_796_868_024_238_486e3, size_bytes: 1234, next_start_line: 99 } : {}) } }; }
        if (call.name === 'edit_workspace_file') { edits++;
          return { status: 'ok', content: 'Changed', workspaceChangedPaths: [call.arguments.path] }; }
        assert.equal(call.arguments.command, command);
        const revision = 'v' + (1 + edits);
        checked.push(revision);
        return { status: 'ok', content: { command, exit_code: revision === 'v' + (1 + passAfter) ? 0 : 1, backend: 'sandbox/local_process',
          evidence_incomplete: false, stdout,
          ...(cut && revision === 'v1' ? { task_id: taskId, output_preview: { stdout_receipt_bytes: retained.length }, stdout: cutPreview } : {}),
          ...(omitted && revision === 'v1' ? { task_id: taskId, output_preview: { stdout_receipt_bytes: retained.length }, stdout: locatedPreview } : {}) } };
      } },
      verification: { async verify(request) {
        const revision = 'v' + (1 + edits);
        const status = !checked.includes(revision) ? 'not_run' : revision === 'v' + (1 + passAfter) ? 'passed' : 'failed';
        return verificationReport(request, { status: status === 'not_run' ? 'unverified' : status, workspaceDependency: 'required',
          checks: checks(status, revision) });
      } },
    } });
  store.create(config, snapshot);
  const lease = store.acquire(scope, 'run', 'earlier-worker', 0, 1000);
  store.commit(scope, 'run', lease, 1, snapshot.revision, transition(snapshot, start, []));
  store.release(scope, 'run', lease);
  const result = await kernel.runUntilIdle(scope, 'run');
  return { result, effects, checked, requests, routingCalls, events: store.events(scope, 'run') };
}

const receiptOf = revision => JSON.stringify({ command, exit_code: 1, backend: 'sandbox/local_process', evidence_incomplete: false,
  stdout: '✖ test_eval_parity failed\n    at /tasks/app/smoke.test.cjs:167:18)' });

test('the first request of a takeover model opens with the check of the current revision and the source its failure locates', async t => {
  const { result, effects, checked, requests, routingCalls, events } = await opening(t, {});
  // No result existed for the revision in front of the takeover model. The host obtained it once,
  // before the first request, and then read the file the failure points to.
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:smoke.test.cjs', 'edit_workspace_file:module.js',
    'run_command:' + command]);
  assert.deepEqual(checked, ['v1', 'v2']);
  assert.equal(routingCalls, 1);
  assert.equal(result.outcome, 'verified');
  const [first] = requests;
  assert.ok(first.messages.some(message => message.role === 'tool' && String(message.content).includes('"exit_code":1')));
  assert.ok(first.messages.some(message => String(message.content).includes('test_eval_parity failed')));
  assert.ok(first.messages.some(message => message.role === 'tool' && String(message.content).includes('score(), 5')));
  assert.ok(first.tools.includes('edit_workspace_file'));
  assert.ok(first.tools.includes('read_workspace_file'));
  assert.equal(events.filter(event => event.kind === 'verification.command_scheduled').length, 2);
});

test('the files the Run read whole follow the file that the retained output of the check located', async t => {
  // On the parity checkpoint the preview of the check locates nothing to repair. The host reads the
  // retained output, then the file the traceback names; the other files the Run read come after it.
  const { result, effects } = await opening(t, { cut: true, support: [['fixture.json', '{"case": 2}']] });
  // The other files the output reports follow it, most related last; the file the Run read comes after.
  assert.deepEqual(effects.slice(0, 7), ['run_command:' + command, 'read_command_output:' + 'a'.repeat(64),
    'read_workspace_file:evalbench/evaluate.py', 'read_workspace_file:smoke.test.cjs', 'read_workspace_file:evalbench/scoring.py',
    'read_workspace_file:public-prefix-test.py', 'read_workspace_file:fixture.json']);
  assert.equal(result.outcome, 'verified');
});

test('a failure receipt of the current revision is reused at the opening instead of running the check again', async t => {
  const { result, effects, checked, requests } = await opening(t, { checkedBefore: true, receipt: receiptOf('v1') });
  assert.deepEqual(effects.slice(0, 2), ['read_workspace_file:smoke.test.cjs', 'edit_workspace_file:module.js']);
  assert.deepEqual(checked, ['v2']);
  assert.ok(requests[0].messages.some(message => message.role === 'tool' && message.callId === 'earlier-check'));
  assert.equal(result.outcome, 'verified');
});

test('the note of a takeover states the revision it continues on and the opening of its first request', () => {
  const takeover = routingHandoffNote('reasoning_cutoff', { workspaceRevision: 'v1', modifiedPaths: ['evalbench/evaluate.py'], returning: false });
  assert.equal(takeover.kind, 'routing_handoff');
  assert.deepEqual(Object.keys(JSON.parse(takeover.content)), ['blocker', 'instruction', 'modifiedPaths', 'type', 'workspaceRevision']);
  assert.match(takeover.content, /"modifiedPaths":\["evalbench\/evaluate.py"\]/);
  assert.match(takeover.content, /"workspaceRevision":"v1"/);
  assert.match(takeover.content, /Start from that failure: establish its cause from the check output and the source in front of you, then change the related source with the edit tools/);
  assert.match(takeover.content, /Read only what the cause requires/);
  // A return to the original model keeps the instruction that model already follows.
  const returned = routingHandoffNote('repair_budget_exhausted', { workspaceRevision: 'v1', modifiedPaths: [], returning: true });
  assert.equal(JSON.parse(returned.content).workspaceRevision, undefined);
  assert.equal(JSON.parse(returned.content).modifiedPaths, undefined);
  assert.match(returned.content, /Use retained observations as verified facts/);
});

test('a streak of refused commands does not stop the host reading the failure source at the opening', async t => {
  const { result, effects, checked } = await opening(t, { checkedBefore: true, receipt: receiptOf('v1'), exhausted: true });
  assert.deepEqual(effects.slice(0, 2), ['read_workspace_file:smoke.test.cjs', 'edit_workspace_file:module.js']);
  assert.deepEqual(checked, ['v2']);
  assert.equal(result.outcome, 'verified');
});

test('a failure that names its file by a path whose start the receipt preview cut still locates that file', async t => {
  // The preview kept "…ea-dec06/bench/task/app/smoke.test.cjs:167" of a path below the task directory.
  const { effects } = await opening(t, { preview: '✖ test_eval_parity failed\n    at ea-dec06/bench/task/app/smoke.test.cjs:167:18)' });
  assert.deepEqual(effects.slice(0, 3), ['run_command:' + command, 'read_workspace_file:smoke.test.cjs', 'edit_workspace_file:module.js']);
});

test('a failure reported as a Python traceback locates the implementation before the test that reports it', async t => {
  // The stack of the test names the test file only; the traceback names the line that raised.
  const { effects, requests } = await opening(t, { output: '✖ the public shard runs (234.9ms)\nError: File "/tasks/app/evalbench/evaluate.py", line 97, in evaluate_batch\n'
    + '    return [by_id[example["id"]] for example in batch]\nKeyError: \'public-support-geo\'\n    at /tasks/app/smoke.test.cjs:35:18)' });
  // The test that reports it follows as a file the failure names; it is not the source.
  assert.deepEqual(effects.slice(0, 2), ['run_command:' + command, 'read_workspace_file:evalbench/evaluate.py']);
  assert.equal(effects[2], 'read_workspace_file:smoke.test.cjs');
  assert.ok(requests[0].messages.some(message => message.role === 'tool' && message.callId?.startsWith('takeover-failure-source-')));
});

test('the first traceback that names a frame is the one located, and a helper script of the tests is a test file', async t => {
  const { effects } = await opening(t, { cut: true });
  // The retained output holds two tracebacks; the second runs through a test helper before the package.
  assert.equal(effects[1], 'read_command_output:' + 'a'.repeat(64));
  assert.equal(effects[2], 'read_workspace_file:evalbench/evaluate.py');
});

test('a frame of a library outside the task directory does not become the failure source', async t => {
  const { effects } = await opening(t, { output: 'Error: File "/usr/lib/python3.11/json/decoder.py", line 337, in decode\n    obj, end = self.scan_once(s, idx)\n'
    + '  File "/tasks/app/evalbench/evaluate.py", line 97, in evaluate_batch\n    return [by_id[example["id"]] for example in batch]\n'
    + 'KeyError: \'public-support-geo\'\n    at /tasks/app/smoke.test.cjs:35:18)' });
  assert.equal(effects[1], 'read_workspace_file:evalbench/evaluate.py');
});

test('the opening does not read a second time the file its opening read already shows', async t => {
  // The Run edited module.js and the failed check names it. The source read of the handover shows
  // that revision of the file; reading it once more would only take room from the bounded request.
  const { result, effects, requests } = await opening(t, { edited: true });
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'edit_workspace_file:module.js', 'run_command:' + command]);
  assert.equal(requests[0].messages.filter(message => message.role === 'tool' && String(message.content).includes('def score')).length, 1);
  assert.equal(result.outcome, 'verified');
});

test('the first request of a takeover model carries the files the Run read whole before the handover', async t => {
  // The source model had read the test and a fixture. The takeover model needed them in every recorded
  // round before its first change and spent its few requests on reading them one at a time. They are
  // read again at the current revision, the one the acceptance command names last.
  const { result, effects, requests, routingCalls, events } = await opening(t, { edited: true,
    support: [['smoke.test.cjs', source.smoke], ['fixture.json', '{"case": 2}']] });
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'read_workspace_file:fixture.json',
    'read_workspace_file:smoke.test.cjs', 'edit_workspace_file:module.js', 'run_command:' + command]);
  assert.equal(routingCalls, 1);
  assert.equal(result.outcome, 'verified');
  const page = path => requests[0].messages.find(message => message.role === 'tool' && message.name === 'read_workspace_file'
    && String(message.callId).startsWith('takeover-support-') && JSON.parse(message.content).path === path)?.content;
  // The page shows the workspace as it is, not what the source model saw.
  assert.equal(JSON.parse(page('fixture.json')).content, '{"case": 2}');
  assert.equal(JSON.parse(page('smoke.test.cjs')).content, source.smoke);
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path),
    ['fixture.json', 'smoke.test.cjs']);
});

test('the note of a bounded takeover says that the files at the end of its first request are the ones the host read', () => {
  // On the parser checkpoint the takeover model read again, in its second request, a file the host
  // had read for its first. The note is written before those reads are made, so it describes them.
  const bounded = routingHandoffNote('verification-failure', { workspaceRevision: 'v1', modifiedPaths: [], returning: false, modelCalls: 6 });
  assert.match(bounded.content, /The read_workspace_file results at the end of your first request are files the host read for you at this revision/);
  assert.match(bounded.content, /Use them as they are; read one again only when it is no longer in front of you\./);
  // A takeover without an allowance and a return to the original model say nothing of the kind.
  const plain = routingHandoffNote('verification-failure', { workspaceRevision: 'v1', modifiedPaths: [], returning: false });
  assert.doesNotMatch(plain.content, /files the host read for you/);
  const returned = routingHandoffNote('repair_budget_exhausted', { workspaceRevision: 'v1', modifiedPaths: [], returning: true, modelCalls: 6 });
  assert.doesNotMatch(returned.content, /files the host read for you/);
});

test('a file the Run last saw cut off and a file above half the share of the input limit are left to the model', async t => {
  const { result, effects, events } = await opening(t, { edited: true,
    support: [['cut.txt', 'part', 'cut'], ['big.txt', 'x'.repeat(7000)], ['fixture.json', '{"case": 2}']] });
  // The share is a third of the 12000 input tokens at under four characters per token.
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'read_workspace_file:fixture.json',
    'edit_workspace_file:module.js', 'run_command:' + command]);
  assert.equal(events.filter(event => event.kind === 'routing.takeover_support_scheduled').length, 1);
  assert.equal(result.outcome, 'verified');
});

test('the share of the input limit goes to the most related files when not all of them fit', async t => {
  // The share is three characters for every two of the 12000 input tokens. It goes to the test the
  // acceptance command names and then to the other files the Run read, the one read most recently
  // first; it holds the test and four of them, and the two read before those are left to the model,
  // not the test. What is selected is read least related first.
  const { result, events } = await opening(t, { edited: true, support: [['oldest.txt', 'x'.repeat(3000)], ['b.txt', 'x'.repeat(3000)],
    ['c.txt', 'x'.repeat(3000)], ['d.txt', 'x'.repeat(3000)], ['e.txt', 'x'.repeat(3000)], ['newest.txt', 'x'.repeat(3000)],
    ['smoke.test.cjs', 'z'.repeat(3000)], ['above.txt', 'x'.repeat(4001)]] });
  // The least related is read first, so that a short request gives it up first. A file above a third
  // of the input limit is never supplied.
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path),
    ['c.txt', 'd.txt', 'e.txt', 'newest.txt', 'smoke.test.cjs']);
  assert.equal(result.outcome, 'verified');
});

test('the modules the file to repair imports are supplied before other files the Run read, a table of values last', async t => {
  // The repair of a file runs through the modules it imports. Of the other files the Run read whole
  // they follow it, before a file read more recently; a table of values comes last of all.
  const { result, events } = await opening(t, { edited: true, module: 'import { score } from "./helper.js";\nmodule.exports = { score };\n',
    support: [['helper.js', 'export const score = () => 4;\n'], ['later.txt', 'y'.repeat(3000)], ['rows.json', '{"case": 2}']] });
  // The least related is read first, so that a short request gives it up first.
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path),
    ['rows.json', 'later.txt', 'helper.js']);
  assert.equal(result.outcome, 'verified');
});

test('a table of values that the test the acceptance command names is supplied with it, before other files the Run read', async t => {
  // On the parser checkpoint the public test reads its cases from a table. Ranked with the other
  // tables it came last and did not fit the share, and the takeover model spent its first request on
  // reading it in every recorded round. It follows the files the check names, after the other files
  // the Run read.
  const { result, events } = await opening(t, { edited: true, support: [['cases.json', '{"case": 2}'.padEnd(2000, ' ')],
    ['earlier.txt', 'x'.repeat(3000)], ['later.txt', 'y'.repeat(3000)], ['smoke.test.cjs', 'const cases = require("./cases.json");\n' + 'z'.repeat(1480)]] });
  // The least related is read first, so that a short request gives it up first.
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path),
    ['earlier.txt', 'later.txt', 'cases.json', 'smoke.test.cjs']);
  assert.equal(result.outcome, 'verified');
});

test('a table of values takes the share as the host reads it, without the line numbers of the page the source model saw', async t => {
  // The source model read the table with line numbers. By the length of that page the table was above
  // half the share and was left out of the first request on the parser checkpoint. The host reads it
  // again without line numbers, and that page fits.
  const rows = Array.from({ length: 320 }, () => '{"a":1}').join('\n');
  const { result, effects } = await opening(t, { edited: true, numbered: ['cases.json'],
    support: [['cases.json', rows], ['smoke.test.cjs', 'const cases = require("./cases.json");\n']] });
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'read_workspace_file:cases.json',
    'read_workspace_file:smoke.test.cjs', 'edit_workspace_file:module.js', 'run_command:' + command]);
  assert.equal(result.outcome, 'verified');
});

test('the files the failure reports are supplied before the other files the Run read', async t => {
  // On the parity checkpoint the takeover model spent its first request on the traceback's own files
  // in every recorded round. The second traceback names a helper script of the tests and the module
  // it calls; they follow the source, before a file the Run read more recently. Neither of them
  // imports the other and the Run read that other file last: without the rule it would be the more
  // related one.
  const { result, effects } = await opening(t, { cut: true, support: [['public-prefix-test.py', 'import run\n'],
    ['evalbench/scoring.py', 'def run():\n    assert False\n'], ['later.txt', 'y'.repeat(3000)]] });
  // The reads run least related first.
  assert.deepEqual(effects.filter(effect => effect.startsWith('read_workspace_file:')).slice(1, 5),
    ['read_workspace_file:smoke.test.cjs', 'read_workspace_file:later.txt', 'read_workspace_file:public-prefix-test.py',
      'read_workspace_file:evalbench/scoring.py']);
  assert.equal(result.outcome, 'verified');
});

test('a module the file under repair imports is supplied with the files the failure reports', async t => {
  // On the parser checkpoint the output of the check names the test alone. The file under repair imports a
  // module of its own; ranked by the test's imports alone it was one of the other files the Run had read,
  // and the takeover model spent its first request on reading it in both recorded rounds of fix16.
  // The host reads the file under repair in two parts; its imports are in the first.
  const longModule = 'import { score } from "./helper.js";\n' + Array.from({ length: 30 }, () => 'module.exports = { score };\n').join('');
  const { result, events } = await opening(t, { edited: true, earlierEdit: true, paged: true, output: '✖ test_eval_parity failed\n    at /tasks/app/smoke.test.cjs:167:18)',
    module: longModule,
    support: [['helper.js', 'export const score = () => 4;\n'], ['later.txt', 'y'.repeat(3000)], ['smoke.test.cjs', 'z'.repeat(3000)]] });
  // The reads run least related first: the other file, then the module the file under repair imports, then
  // the test the failure names.
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path),
    ['later.txt', 'helper.js', 'smoke.test.cjs']);
  assert.equal(result.outcome, 'verified');
});

test('a file the failure reports that the workspace does not hold is read once and left out', async t => {
  // The read of a reported file may fail. It is not repeated at the next planning of the opening.
  const traced = await opening(t, { edited: true,
    output: 'Error: File "/tasks/app/evalbench/missing.py", line 3, in run\n    raise ValueError\n    at /tasks/app/module.js:12:5)' });
  const { result, effects } = traced;
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'read_workspace_file:evalbench/missing.py',
    'edit_workspace_file:module.js', 'run_command:' + command]);
  assert.equal(result.outcome, 'verified');
});

test('nothing is read for the takeover model when the Run read no other file whole', async t => {
  const { effects, events } = await opening(t, { edited: true });
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'edit_workspace_file:module.js',
    'run_command:' + command]);
  assert.equal(events.some(event => event.kind === 'routing.takeover_support_scheduled'), false);
});

test('a file the takeover model changed itself is not read whole again for the next repair', async t => {
  // The first patch of the takeover model leaves the check failing. Its edit and the page it edited
  // from are already in the log: reading the file whole again would only push what the model read
  // itself out of the bounded request.
  const { result, effects } = await opening(t, { edited: true, passAfter: 2 });
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'edit_workspace_file:module.js',
    'run_command:' + command, 'edit_workspace_file:module.js', 'run_command:' + command]);
  assert.equal(result.outcome, 'verified');
});

test('a call of the takeover model that was refused does not make the file the host showed stale', async t => {
  // The model tries a tool the bounded request does not offer. The call is refused and runs nothing,
  // so the page of the file still shows it and it is not read again before the next repair.
  const { result, effects } = await opening(t, { edited: true, passAfter: 2, refusedTool: true });
  assert.deepEqual(effects, ['run_command:' + command, 'read_workspace_file:module.js', 'edit_workspace_file:module.js',
    'run_command:' + command, 'edit_workspace_file:module.js', 'run_command:' + command]);
  assert.equal(result.outcome, 'verified');
});

test('a failure that the preview of the check leaves out is located from the retained output', async t => {
  // The preview keeps the first characters of the output and its last ones. The traceback that
  // names the failing line lies between them; that part is read once from what the command retained.
  const { result, effects } = await opening(t, { cut: true });
  // The files the traceback reports besides the source are read for the first request too.
  assert.deepEqual(effects.slice(0, 6), ['run_command:' + command, 'read_command_output:' + 'a'.repeat(64),
    'read_workspace_file:evalbench/evaluate.py', 'read_workspace_file:smoke.test.cjs', 'read_workspace_file:evalbench/scoring.py',
    'read_workspace_file:public-prefix-test.py']);
  assert.equal(result.outcome, 'verified');
});

test('a failed check whose preview leaves nothing out reads no further output', async t => {
  const { effects } = await opening(t, {});
  assert.ok(!effects.some(effect => effect.startsWith('read_command_output:')));
});

test('a failed check whose preview leaves its failures out has that part read although the preview locates the file to repair', async t => {
  // What the failing check expected lies in the part the preview leaves out. Shown only the place
  // of the failure, a takeover model spends its requests on reading the saved receipt a page at a time.
  const omittedRound = await opening(t, { omitted: true });
  const { effects } = omittedRound;
  // The omitted part names the implementation the failure runs through, which is read next.
  assert.deepEqual(effects.slice(0, 3), ['run_command:' + command, 'read_command_output:' + 'a'.repeat(64), 'read_workspace_file:evalbench/evaluate.py']);
});

test('a streak of refused commands before the handover does not stop the files the Run read from being supplied', async t => {
  const { effects } = await opening(t, { exhausted: true, edited: true, support: [['fixture.json', '{"case": 2}']] });
  assert.deepEqual(effects.slice(0, 3), ['run_command:' + command, 'read_workspace_file:module.js', 'read_workspace_file:fixture.json']);
});

test('a helper script of the tests gives way to the implementation named beside it', async t => {
  const { effects } = await opening(t, { output: 'FAILED public case 2 field value (0.9ms)\nError: values differ\n'
    + '    at TestContext.<anonymous> (/tasks/app/public-prefix-test.py:12:5)\n    at run (/tasks/app/evalbench/scoring.py:40:3)\n'
    + '    at TestContext.<anonymous> (/tasks/app/smoke.test.cjs:35:18)' });
  assert.equal(effects[1], 'read_workspace_file:evalbench/scoring.py');
});

test('the note of a bounded takeover states how many model requests it allows', () => {
  const bounded = routingHandoffNote('reasoning_cutoff', { workspaceRevision: 'v1', modifiedPaths: [], returning: false, modelCalls: 6 });
  assert.equal(JSON.parse(bounded.content).modelCalls, 6);
  assert.match(bounded.content, /This takeover allows at most 6 model requests in all/);
  // A return to the original model states no allowance of the takeover model.
  const returned = routingHandoffNote('repair_budget_exhausted', { workspaceRevision: 'v1', modifiedPaths: [], returning: true, modelCalls: 6 });
  assert.equal(JSON.parse(returned.content).modelCalls, undefined);
});

test('the last repair request keeps what the model read instead of reading the unchanged file once more', async t => {
  // The model spends its allowance and the repair reserve on reading. At its last request the host
  // asks for one edit. The page of the opening still shows the file, so it is not read again, and
  // what the model read itself stays in that request.
  const { result, effects, requests } = await opening(t, { edited: true, modelReads: 2, calls: 1 });
  assert.equal(effects.filter(effect => effect === 'read_workspace_file:module.js').length, 1);
  assert.ok(!effects.some(effect => effect.startsWith('read_command_output:')));
  const last = requests.at(-1);
  // That request offers the edit of the file alone and requires a tool call.
  assert.deepEqual(last.tools, ['edit_workspace_file']);
  assert.equal(last.toolChoice, 'required');
  assert.ok(last.messages.some(message => message.role === 'tool' && String(message.callId).startsWith('takeover-read-')
    && String(JSON.parse(message.content).content).includes('test("eval parity"')), 'the forced request carries what the model read');
  assert.equal(result.outcome, 'verified');
});


test('the module through which a check reaches the file under repair is supplied with the modules that file imports', async t => {
  // On the parser checkpoint the entry point of the task imports the file under repair. Ranked with the
  // other files the Run had read, it was left out of the first request, and both takeover models read it
  // in their first request in ten of twelve recorded rounds. It follows the other files the Run read
  // and comes before the modules the file imports.
  const { result, events } = await opening(t, { edited: true, module: 'import { score } from "./helper.js";\nmodule.exports = { score };\n',
    support: [['helper.js', 'export const score = () => 4;\n'], ['later.txt', 'y'.repeat(3000)],
      ['bridge.js', 'import { score } from "./module.js";\nmodule.exports = { score };\n']] });
  // The reads run least related first.
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path),
    ['later.txt', 'helper.js', 'bridge.js']);
  assert.equal(result.outcome, 'verified');
});

test('the first request of a takeover model gives up the history nothing needs to leave room for the turns that follow', async t => {
  // With a large limit the history of the model before the takeover fills the first request by itself.
  // In a recorded round of the parity checkpoint the takeover model then spent its first seven to nine
  // requests on reading the modules of the task, while the turns that follow had no room. The files the
  // earlier model read are shown again by the host at the current revision: the older copies give way
  // until a quarter of the limit is free, and the pages the host read stay.
  const files = ['helper.js', 'a1.txt', 'a2.txt', 'a3.txt', 'a4.txt', 'a5.txt', 'a6.txt'];
  const { result, events, requests } = await opening(t, { edited: true, history: true, inputTokens: 9000, module: 'import { score } from "./helper.js";\nmodule.exports = { score };\n',
    support: files.map(path => [path, (path === 'helper.js' ? 'h' : path[1]).repeat(1800)]) });
  const planned = events.find(event => event.kind === 'context.planned');
  assert.equal(planned.payload.reason, 'context_retained_history_fitted');
  assert.ok(planned.payload.admission.countedInputTokens <= 9000 - Math.floor(9000 / 4), String(planned.payload.admission.countedInputTokens));
  // Only what the earlier model read gives way; nothing the host read for the first request does.
  const newly = planned.payload.retirement.newly;
  assert.deepEqual(newly.map(item => item.path).sort(), [...files].sort());
  assert.ok(newly.every(item => item.tool === 'read_workspace_file' && item.host === undefined), JSON.stringify(newly));
  const supplied = requests[0].messages.filter(message => message.role === 'tool' && String(message.callId).startsWith('takeover-support-'));
  assert.equal(supplied.length, 7);
  assert.equal(result.outcome, 'verified');
});

test('a first request that leaves a quarter of its limit free keeps the history of the earlier model', async t => {
  // The same opening with room to spare: nothing is retired, and the request goes as it is.
  const { result, events } = await opening(t, { edited: true, history: true, inputTokens: 12_000, support: [['later.txt', 'y'.repeat(3000)]] });
  const planned = events.find(event => event.kind === 'context.planned');
  assert.equal(planned.payload.retirement, undefined);
  assert.equal(planned.payload.retirement, undefined);
  assert.equal(result.outcome, 'verified');
});

test('a request of a takeover model that needs room leaves out the reasoning of its earlier turns before a file the host supplied', async t => {
  // In a recorded round of the parser checkpoint one turn of the takeover model held 19691 characters of
  // reasoning. Sent back with the reasoning of the turn before, it took the place of the source, the
  // files the host had supplied and the output of the check. The reasoning of the turn the model acts
  // on stays.
  const read = { name: 'read_workspace_file', arguments: { path: 'smoke.test.cjs' } };
  const { result, events, requests } = await opening(t, { edited: true, history: true, inputTokens: 8500, countReplay: true, script: [[read], [read]],
    reasoning: [14_000, 14_000], support: [['later.txt', 'y'.repeat(2000)], ['smoke.test.cjs', 'z'.repeat(2000)]] });
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path), ['later.txt', 'smoke.test.cjs']);
  const planned = events.filter(event => event.kind === 'context.planned').map(event => event.payload);
  // The first two requests go as they are. The third carries the reasoning of two turns.
  assert.deepEqual(planned.slice(0, 2).map(item => item.retirement ?? null), [null, null]);
  assert.equal(planned[2].reason, 'context_retained_history_fitted');
  assert.equal(planned[2].retirement.reasoningReleased, true);
  assert.deepEqual(planned[2].retirement.newly, []);
  // No group gave way: both pages the host supplied are still in the third request and in the one after.
  for (const request of requests.slice(2)) {
    const supplied = request.messages.filter(message => message.role === 'tool' && String(message.callId).startsWith('takeover-support-'));
    assert.ok(supplied.length >= 2, 'supplied pages ' + supplied.length + ' of ' + request.messages.length);
  }
  const turns = requests[2].messages.filter(message => message.role === 'assistant' && message.providerReplay);
  assert.deepEqual(turns.map(message => message.providerReplay.reasoningContent.length), [0, 14_000]);
  assert.equal(turns[1].providerReplay.reasoningContent.length, 14_000);
  // The reasoning stays out of the requests that follow.
  assert.equal(planned.slice(2).every(item => item.retirement?.reasoningReleased === true), true);
  assert.equal(result.outcome, 'verified');
});

test('a request of a takeover model that fits keeps the reasoning of its earlier turns', async t => {
  const read = { name: 'read_workspace_file', arguments: { path: 'smoke.test.cjs' } };
  const { result, events, requests } = await opening(t, { edited: true, history: true, inputTokens: 12_000, countReplay: true, script: [[read], [read]],
    reasoning: [14_000, 14_000], support: [['later.txt', 'y'.repeat(2000)]] });
  assert.equal(events.filter(event => event.kind === 'context.planned').some(event => event.payload.retirement), false);
  const turns = requests[2].messages.filter(message => message.role === 'assistant' && message.providerReplay);
  assert.deepEqual(turns.map(message => message.providerReplay.reasoningContent.length), [14_000, 14_000]);
  assert.equal(result.outcome, 'verified');
});

test('on the request repeated after an ended first response the output of the check gives way to the reasoning before the files the failure relates to', () => {
  // In six recorded rounds of the parser checkpoint the first response of the takeover model was ended at
  // the time for a first action. The request repeated with the reasoning that response wrote did not hold
  // the reasoning beside what the host had supplied, and three files the failure related to gave way to
  // it. The model then spent two to four of its requests on reading them again.
  const output = 10, related = 20, handedBack = 30, page = 40, own = 50, table = 60;
  const sets = { critical: new Set([output]), handedBack: new Set([handedBack]), recent: new Set(), last: new Set([page]),
    kept: new Set([own]), related: new Set([related]), ownTables: new Set([table]), generic: new Set(), tables: new Set(),
    checkOutput: new Set() };
  const order = tiers => [own, table, related, page, handedBack, output].map(start => [boundedRetirementRank(start, tiers), start])
    .sort((left, right) => left[0] - right[0]).map(item => item[1]);
  // In any other request the newest output of the check gives way last, after the reasoning.
  assert.deepEqual(order(sets), [table, own, related, page, handedBack, output]);
  // On the repeated request it gives way before the files the failure relates to, and still after what
  // the model read itself.
  assert.deepEqual(order({ ...sets, checkOutput: new Set([output]) }), [table, own, output, related, page, handedBack]);
  assert.equal(boundedRetirementRank(undefined, { ...sets, checkOutput: new Set([output]) }), 0);
});

test('the request repeated after an ended first response carries the reasoning, its note and what the host supplied', async t => {
  // The first response of the takeover model reasons past the time for a first action. Nothing of its
  // action is executed, and the request repeated holds the reasoning the response wrote, as the message
  // before the note that asks for the action, beside the pages the host supplied.
  const longModule = 'import { score } from "./helper.js";\n' + Array.from({ length: 400 }, () => 'module.exports = { score: ' + 'm'.repeat(30) + ' };\n').join('');
  const { result, events, effects, requests } = await opening(t, { edited: true, earlierEdit: true, paged: true, history: true, handed: true, cut: true,
    cutFirst: true, cutThinking: 'x'.repeat(2000), module: longModule,
    support: [['helper.js', 'h'.repeat(2300) + '\n'], ['a.txt', 'a'.repeat(2200)], ['b.txt', 'b'.repeat(2200)], ['c.txt', 'c'.repeat(2200)]] });
  const page = (request, path) => request.messages.filter(message => message.role === 'tool' && String(message.callId).startsWith('takeover-support-')
    && String(message.content).includes('"path":"' + path + '"'));
  const output = request => request.messages.filter(message => message.role === 'tool' && String(message.callId).startsWith('takeover-failure-output-'));
  assert.equal(result.outcome, 'verified');
  // Nothing of the action of the ended response was executed.
  assert.equal(effects.includes('edit_workspace_file:must-not-execute.js'), false);
  assert.equal(events.filter(event => event.kind === 'routing.action_window_retry').length, 1);
  assert.ok(requests.length >= 2);
  // The first request holds what the host supplied, and has no reasoning of the model.
  assert.equal(page(requests[0], 'helper.js').length, 1);
  assert.equal(output(requests[0]).length, 1);
  assert.equal(requests[0].messages.some(message => message.kind === 'routing_cut_reasoning'), false);
  // The repeated request holds all of it beside the reasoning and the note.
  assert.equal(page(requests[1], 'helper.js').length, 1);
  assert.equal(output(requests[1]).length, 1);
  const carried = requests[1].messages.filter(message => message.kind === 'routing_cut_reasoning');
  assert.equal(carried.length, 1);
  assert.equal(carried[0].role, 'assistant');
  assert.equal(carried[0].content, 'x'.repeat(2000));
  assert.equal(requests[1].messages.at(-2), carried[0]);
  assert.equal(requests[1].messages.at(-1).kind, 'routing_handoff');
  assert.match(JSON.parse(requests[1].messages.at(-1).content).instruction, /The reasoning you had written is kept in your preceding message/);
});

test('a request of a takeover model that needs room sends the reasoning of the latest turn as its end before a file the host supplied', async t => {
  // In a recorded round of the parser checkpoint one turn of the takeover model held 8610 characters of
  // reasoning. Sent back whole, it took the place of two files the host had supplied in the request after
  // it, and the model read both again in the request after that. The end of the reasoning is sent back
  // in its place, and stays so for the requests that follow.
  const read = { name: 'read_workspace_file', arguments: { path: 'smoke.test.cjs' } };
  const options = { edited: true, history: true, countReplay: true, script: [[read], [read]], reasoning: [16_000, 16_000],
    module: 'x'.repeat(4000) + '\nreturn 4;', support: [['later.txt', 'y'.repeat(2000)], ['smoke.test.cjs', 'z'.repeat(2000)]] };
  const roomy = await opening(t, { ...options, inputTokens: 12_000 });
  assert.equal(roomy.result.outcome, 'verified');
  const base = roomy.events.filter(event => event.kind === 'context.planned')[0].payload.admission.countedInputTokens;
  // The request after the first turn adds what the model read and 4000 tokens of reasoning.
  const { result, events, requests } = await opening(t, { ...options, inputTokens: base + 2500 });
  const planned = events.filter(event => event.kind === 'context.planned').map(event => event.payload);
  const plans = JSON.stringify(planned.map(item => [item.reason, item.admission?.countedInputTokens, item.retirement ?? null]));
  assert.equal(planned[1].retirement?.reasoningTrimmed, true, plans);
  // No group gave way: both pages the host supplied are still in the request.
  assert.deepEqual(planned[1].retirement.newly, [], plans);
  const supplied = request => request.messages.filter(message => message.role === 'tool' && String(message.callId).startsWith('takeover-support-'));
  assert.ok(supplied(requests[1]).length >= 2, plans);
  const turns = request => request.messages.filter(message => message.role === 'assistant' && message.providerReplay);
  assert.deepEqual(turns(requests[1]).map(message => message.providerReplay.reasoningContent.length), [2_000]);
  assert.equal(turns(requests[1])[0].providerReplay.reasoningContent, 'r'.repeat(2_000));
  // The request that follows has no room for both turns: the reasoning of the first turn is left out, as
  // that of an earlier turn is, and the second is sent as its end.
  assert.ok(requests.length >= 3, plans);
  assert.deepEqual(turns(requests[2]).map(message => message.providerReplay.reasoningContent.length), [0, 2_000]);
  assert.equal(result.outcome, 'verified');
});

test('a later request of a takeover model counts as the provider counted the one before it, and the estimate of what it adds', async t => {
  // In the recorded rounds of the parser checkpoint the provider counted 0.786 of the estimate of each
  // first request. A second request that adds little is sent whole: the count the provider gave the
  // first request, and the estimate of the addition. Read by the share of the estimate alone, with its
  // margin, the request would be above the limit. The first request of a model keeps the estimate.
  // The file under repair fills most of the first request. The model then reads a file the host left to
  // it, since the Run had seen only part of that file.
  const options = { edited: true, history: true, inputTokens: 5900, share: .8, module: 'x'.repeat(18_000),
    support: [['big.txt', 'b'.repeat(3600), 'cut']],
    script: [[{ name: 'read_workspace_file', arguments: { path: 'big.txt' } }]] };
  const measured = await opening(t, { ...options, reported: true });
  assert.equal(measured.result.outcome, 'verified');
  const planned = measured.events.filter(event => event.kind === 'context.planned').map(event => event.payload);
  // The page the model read itself is whole in the second request, and nothing gave way to make room.
  assert.deepEqual(planned[1].retirement?.newly ?? [], []);
  assert.ok(measured.requests[1].messages.some(message => message.role === 'tool' && message.content.length > 3600));
  assert.ok(planned[1].retirement.plannedInput <= 5900 && planned[1].retirement.plannedInput > 5300, String(planned[1].retirement.plannedInput));
  // Without a count from the provider the same request is fitted to the estimate.
  const unmeasured = await opening(t, options);
  const fitted = unmeasured.events.filter(event => event.kind === 'context.planned').map(event => event.payload)[1];
  assert.ok(fitted.retirement?.newly.length > 0);
});

test('the module the file under repair imports stays after the first change of the takeover model', async t => {
  // The file under repair is read by the host in two parts. Judged by its parts, the module it imports
  // ranked with the files the Run had merely read, and a request short of room gave it up with them.
  // It follows the files the failure relates to: the request after the change gives up one of the other
  // files the Run read to fit the limit, and keeps the module.
  const longModule = 'import { score } from "./helper.js";\n' + Array.from({ length: 20 }, () => 'module.exports = { score };\n').join('');
  // The reader of the fixture pages twenty lines at a time: the host reads this file in two parts.
  const { result, events } = await opening(t, { edited: true, earlierEdit: true, paged: true, history: true, inputTokens: 7200, countReplay: true,
    module: longModule, passAfter: 2, reasoning: [15_500], output: '✖ test_eval_parity failed\n    at /tasks/app/smoke.test.cjs:167:18)', script: [[{ name: 'edit_workspace_file', arguments: { path: 'module.js', old_text: 'return 4;', new_text: 'return 5;' } }]],
    support: [['helper.js', 'h'.repeat(2200) + '\n'], ['a.txt', 'a'.repeat(2200)], ['b.txt', 'b'.repeat(2200)], ['c.txt', 'c'.repeat(2200)]] });
  // The test the output names is read first, then the other files, the module the file under repair
  // imports last.
  assert.deepEqual(events.filter(event => event.kind === 'routing.takeover_support_scheduled').map(event => event.payload.path),
    ['smoke.test.cjs', 'a.txt', 'b.txt', 'c.txt', 'helper.js']);
  const planned = events.filter(event => event.kind === 'context.planned').map(event => event.payload);
  const fitted = planned[1];
  // The reasoning of the turn is sent as its end to fit the limit: no file gives way, and in particular
  // the module the file under repair imports stays.
  assert.equal(fitted.retirement.reasoningTrimmed, true);
  assert.deepEqual(fitted.retirement.newly, []);
  assert.ok(fitted.admission.countedInputTokens <= 7200);
  assert.equal(result.outcome, 'verified');
});

test('what the takeover model read in its two latest turns stays when a later request needs room, after the history of the Run and its older reads', async t => {
  // On the parser checkpoint a takeover model read the table of cases and then a module, one in each
  // of two requests. The fit for the request after that gave both reads up while pages the host had
  // supplied stayed, and the model spent that request on reading the table a second time.
  const read = path => ({ name: 'read_workspace_file', arguments: { path } });
  // Files the Run never read: the model reads them itself, a table among them.
  const files = [['first.txt', 'f'.repeat(6000)], ['cases.json', 'c'.repeat(4000)], ['big.txt', 'b'.repeat(10_000)]];
  // The Run read a helper file whole before the handover: the host supplies its page.
  const options = { edited: true, history: true, handed: true, unseen: files, support: [['helper.js', 'h'.repeat(4000)]],
    script: [[read('first.txt')], [read('cases.json')], [read('big.txt')]] };
  const roomy = await opening(t, { ...options, inputTokens: 12_000 });
  assert.equal(roomy.result.outcome, 'verified');
  const fourth = roomy.events.filter(event => event.kind === 'context.planned').map(event => event.payload)[3];
  assert.equal(fourth.retirement ?? null, null);
  // Two thousand tokens less than the fourth request counts: more than the table takes, more than the
  // first read takes, less than both together.
  const tight = await opening(t, { ...options, inputTokens: fourth.admission.countedInputTokens - 2000 });
  assert.equal(tight.result.outcome, 'verified');
  const planned = tight.events.filter(event => event.kind === 'context.planned').map(event => event.payload);
  assert.equal(planned[3].reason, 'context_retained_history_fitted');
  const givenUp = planned[3].retirement.newly.map(item => (item.host ? 'host:' : '') + item.path);
  // What the Run read before the handover and the first read of the model give way; the table the model
  // read in its second turn and its latest read stay.
  assert.ok(givenUp.includes('helper.js'), 'given up ' + JSON.stringify(givenUp));
  assert.ok(givenUp.includes('first.txt'), 'given up ' + JSON.stringify(givenUp));
  assert.ok(!givenUp.includes('cases.json'), 'given up ' + JSON.stringify(givenUp));
  assert.ok(!givenUp.includes('big.txt'), 'given up ' + JSON.stringify(givenUp));
  assert.ok(planned[3].admission.countedInputTokens <= fourth.admission.countedInputTokens - 2000);
  const shown = request => request.messages.filter(message => message.role === 'tool').map(message => message.callId);
  // The table the model read in its second turn is in the fourth request; the first read is not.
  assert.ok(shown(tight.requests[3]).includes('script-2-0'), 'shown ' + JSON.stringify(shown(tight.requests[3])));
  assert.ok(shown(tight.requests[3]).includes('script-3-0'), 'shown ' + JSON.stringify(shown(tight.requests[3])));
  assert.ok(!shown(tight.requests[3]).includes('script-1-0'), 'shown ' + JSON.stringify(shown(tight.requests[3])));
});

test('a later request of a takeover model that fits is not trimmed to leave room', async t => {
  // Only the first request of a takeover model gives up what nothing needs to leave room for the turns
  // that follow. A later request that fits goes as it is: the files the host supplied are what the
  // model repairs from.
  const { result, events } = await opening(t, { edited: true, history: true, inputTokens: 7000, support: [['a.txt', 'a'.repeat(2100)],
    ['b.txt', 'b'.repeat(2100)], ['c.txt', 'c'.repeat(2100)], ['big.txt', 'b'.repeat(12_000)]],
    script: [[{ name: 'read_workspace_file', arguments: { path: 'big.txt' } }]] });
  const planned = events.filter(event => event.kind === 'context.planned').map(event => event.payload);
  assert.ok(planned[1].admission.countedInputTokens > 7000 - Math.floor(7000 / 4), String(planned[1].admission.countedInputTokens));
  assert.deepEqual(planned[1].retirement?.newly ?? [], []);
  assert.equal(result.outcome, 'verified');
});

test('a page the host read for a bounded request shows the file and not the provenance the host keeps', async t => {
  // Over the six pages of the first request of the parser checkpoint the provenance cost as much as a
  // small file: with it the fifth file did not fit the estimate of the first request. A page the model
  // reads itself is shown as the tool returned it.
  const read = { name: 'read_workspace_file', arguments: { path: 'later.txt' } };
  const { result, requests } = await opening(t, { edited: true, provenance: true, script: [[read]], support: [['later.txt', 'y'.repeat(300)]] });
  const reads = request => request.messages.filter(message => message.role === 'tool' && message.name === 'read_workspace_file');
  const host = reads(requests[0]).filter(message => String(message.callId).startsWith('takeover-'));
  assert.ok(host.length >= 2, String(host.length));
  for (const message of host) {
    const page = JSON.parse(message.content);
    assert.deepEqual(Object.keys(page).sort(), ['content', 'ok', 'partial', 'path', 'read_range', 'total_lines', 'truncated']);
  }
  assert.ok(host.some(message => JSON.parse(message.content).path === 'later.txt'));
  // The page of the file the model read itself keeps what the tool stated.
  const own = reads(requests[1]).filter(message => String(message.callId).startsWith('script-')).map(message => JSON.parse(message.content));
  assert.equal(own.length, 1);
  assert.equal(own[0].source_sha256, 'a'.repeat(64));
  assert.equal(result.outcome, 'verified');
});

test('the note of a bounded takeover says that an edit by old_text needs no read of the file under repair', () => {
  // On the parser checkpoint GLM-5.4 wrote, before its first change, that it needed line numbers and read
  // the file again. Line numbers on the page of the file cost two of the files supplied beside it, so the
  // note names the edit that needs no read.
  const note = routingHandoffNote('verification-failure', { workspaceRevision: 'v1', modifiedPaths: [], returning: false, modelCalls: 4 });
  assert.match(note.content, /replace its exact text with old_text taken from its page/);
  assert.equal(routingHandoffNote('verification-failure', { workspaceRevision: 'v1', modifiedPaths: [], returning: false }).content.includes('old_text'), false);
});

test('the note of a bounded takeover asks for a first change before long deliberation', () => {
  // On the parser checkpoint GLM-5.4 reasoned for more than fifty seconds before its first change in
  // three of four recorded rounds, and the host ended each of those responses.
  const note = routingHandoffNote('verification-failure', { workspaceRevision: 'v1', modifiedPaths: [], returning: false, modelCalls: 4 });
  assert.match(note.content, /the host ends a response that has not begun a change in its first part/);
  assert.match(note.content, /Make one small edit that addresses the failing cases from what is in front of you/);
});

