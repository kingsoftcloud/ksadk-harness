import test from 'node:test';
import assert from 'node:assert/strict';
import { canonical, contextMessageRef, planNativeContext, validateContextMessages } from '../dist/index.mjs';
import { acceptance, digest, fixture, tool } from './fixtures.mjs';

// A provider serves a request from its prompt cache up to the first message that
// differs from the request before it. Two switches keep that leading part unchanged
// when Host state changes and when a bounded takeover retires old history. Both are
// off unless the Host names them; these plans cover each switch on and off.
const policy = overrides => ({ tokenizerId: 'fixture-counter', tokenizerDigest: 'fixture-count/v1', enabled: true,
  triggerRatio: .72, targetRatio: .45, summaryMaxTokens: 80, maxCompactions: null,
  maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2, ...overrides });
const kind = 'execution_continuity_state';
const turn = callId => [
  { role: 'assistant', content: '', toolCalls: [{ callId, name: 'read', arguments: {} }] },
  { role: 'tool', name: 'read', callId, toolOutcome: 'ok', content: 'Evidence of ' + callId }];
const frame = todos => ({ role: 'user', kind, content: canonical({ type: kind, goalRevision: 0, part: 'current', todos }) });
const frames = messages => messages.filter(message => message.kind === kind);
const withoutFrames = messages => messages.filter(message => message.kind !== kind);
const counters = { countRequest: async (messages, tools) => Math.ceil(canonical({ messages, tools }).length / 4),
  countText: async text => Math.ceil(text.length / 4) };
// The engine entry pairs the journaled frames with the readable-evidence surface.
const modelSurface = { contract: 'bound-model-surface/v1', verificationProjection: 'readable-evidence/v1',
  environment: { workspaceRoot: '/workspace', cwd: '/workspace', platform: 'fixture', date: '2026-01-01',
    commandBackend: 'none', supportsImages: false } };

for (const [name, placement, afterHistory] of [['after the history', 'after-history/v1', true], ['at its journal position', undefined, false]])
test(`a new Host snapshot leaves the request prefix alone when the latest frame is sent ${name}`, async () => {
  const { config, snapshot } = fixture({ tools: [tool()], modelSurface,
    contextPolicy: policy({ continuityProjection: 'decision-input/v2',
      ...(placement === undefined ? {} : { continuityFramePlacement: placement }) }) });
  const planned = messages => planNativeContext({ ...snapshot, messages }, config, config.tools, counters, digest, false, true);
  const read = ['Read the fixture'], edit = [...read, 'Edit the module'], check = [...edit, 'Run the check'];
  const journal = [...snapshot.messages, frame(read), ...turn('read-1'), frame(edit), ...turn('read-2')];
  const first = await planned(journal);
  const second = await planned([...journal, frame(check), ...turn('edit-1')]);
  for (const plan of [first, second]) {
    assert.equal(plan.action, 'ready', plan.reason);
    validateContextMessages(plan.messages);
    // Only the latest snapshot is sent, and the evidence it refers to stays in the request.
    assert.deepEqual(frames(plan.messages).map(message => JSON.parse(message.content).todos), [plan === first ? edit : check]);
    assert.ok(plan.messages.some(message => message.callId === 'read-1'));
  }
  if (afterHistory) {
    for (const plan of [first, second]) assert.equal(plan.messages.at(-1).kind, kind);
    // The earlier request is the leading part of the later one.
    const before = withoutFrames(first.messages), after = withoutFrames(second.messages);
    assert.ok(after.length > before.length);
    assert.deepEqual(after.slice(0, before.length), before);
    assert.ok(after.slice(before.length).some(message => message.callId === 'edit-1'));
  } else {
    // The snapshot stays where the Host staged it, before the turns that followed it.
    assert.equal(first.messages.indexOf(frames(first.messages)[0]) + 1, first.messages.findIndex(message => message.toolCalls?.some(call => call.callId === 'read-2')));
    assert.notEqual(first.messages.at(-1).kind, kind);
    // A newer snapshot takes its place, so what followed the older one is sent after a different message.
    assert.equal(frames(second.messages)[0].content, frame(check).content);
    assert.equal(JSON.stringify(second.messages.slice(0, first.messages.length)) === JSON.stringify(first.messages), false);
  }
});

test('the frame placement belongs to the journaled frames alone', () => {
  assert.throws(() => fixture({ tools: [tool()], contextPolicy: policy({ continuityFramePlacement: 'after-history/v1' }) }),
    error => error.code === 'invalid_context_policy');
  assert.throws(() => fixture({ tools: [tool()], modelSurface,
    contextPolicy: policy({ continuityProjection: 'decision-input/v2', continuityFramePlacement: 'elsewhere/v1' }) }),
  error => error.code === 'invalid_context_policy');
});

async function boundedTakeover(overrides = {}) {
  const { config, snapshot } = fixture({ tools: [tool()], contextPolicy: policy(overrides) });
  // Counted tokens of each tool group; everything else in a request costs 400.
  const weights = { old: 200, older: 200, recent: 200, latest: 100, next: 150, later: 100, more: 200 };
  const counted = { countRequest: async messages => 400 + messages.reduce((total, message) => total + (weights[message.callId] ?? 0), 0),
    countText: async text => Math.ceil(text.length / 4) };
  // The goal survives the earlier compaction; every later group is optional.
  const history = { prefixCount: snapshot.messages.length, prefixDigest: digest(snapshot.messages), contractDigest: digest(config.contract),
    tokenizerDigest: config.contextPolicy.tokenizerDigest,
    retainedRefs: snapshot.messages.map((message, index) => contextMessageRef(message, index, digest)), summary: 'Previous repair summary' };
  const limits = { contextWindow: 2400, maxInputTokens: 1000, maxOutputTokens: 128, maxModelCalls: 6 };
  const bounded = (messages, contextState = { history, compaction: null, compactions: 1, compactionsWithoutProgress: 1,
    progressDigest: null, lastModelCall: 3 }) => ({ ...snapshot, phase: 'preparing_context', messages, contextState,
    executionRoutingTakeover: { evaluated: 'trial', active: { modelId: 'candidate', profileId: 'trial', budgetRunId: snapshot.runId,
      limits, compactionDigest: 'handoff', receiptKeys: [] } } });
  return { config, snapshot, counted, bounded, start: snapshot.messages.length,
    journal: [...snapshot.messages, ...turn('old'), ...turn('older'), ...turn('recent'), ...turn('latest')],
    planned: state => planNativeContext(state, config, config.tools, counted, digest, false, true) };
}

test('a bounded takeover keeps each retirement of old history until the kept history no longer fits', async () => {
  const { config, snapshot, counted, bounded, planned, journal, start } = await boundedTakeover({ boundedRetirement: 'keep-until-overflow/v1' });

  // 1100 counted tokens do not fit under the ceiling of 1000. One group would be
  // enough for this request; two are retired so that the next turns leave the prefix alone.
  const first = await planned(bounded(journal));
  assert.equal(first.reason, 'context_retained_history_fitted');
  assert.equal(first.admission.countedInputTokens, 700);
  assert.ok(first.messages.some(message => message.callId === 'recent') && first.messages.some(message => message.callId === 'latest'));
  assert.ok(!first.messages.some(message => message.callId === 'old' || message.callId === 'older'));
  validateContextMessages(first.messages);
  assert.deepEqual(first.state.history.retiredGroups, [start, start + 2]);

  // The kept history still fits, so the following requests only append to it.
  const second = await planned(bounded([...journal, ...turn('next')], first.state));
  const third = await planned(bounded([...journal, ...turn('next'), ...turn('later')], second.state));
  for (const [plan, tokens] of [[second, 850], [third, 950]]) {
    assert.equal(plan.reason, 'context_retained_history_fitted');
    assert.equal(plan.admission.countedInputTokens, tokens);
    assert.ok(plan.messages.some(message => message.callId === 'recent'), 'an earlier retirement is not repeated');
    assert.deepEqual(plan.state.history.retiredGroups, [start, start + 2]);
  }
  const appended = (before, after, callId) => {
    assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages);
    assert.ok(after.messages.slice(before.messages.length).some(message => message.callId === callId));
    assert.ok(after.messages.length > before.messages.length);
  };
  appended(first, second, 'next');
  appended(second, third, 'later');

  // The kept history has outgrown the ceiling: one more retirement, again with room to grow.
  const fourth = await planned(bounded([...journal, ...turn('next'), ...turn('later'), ...turn('more')], third.state));
  assert.equal(fourth.reason, 'context_retained_history_fitted');
  assert.equal(fourth.admission.countedInputTokens, 700);
  assert.ok(!fourth.messages.some(message => ['recent', 'latest', 'next'].includes(message.callId)));
  assert.ok(fourth.messages.some(message => message.callId === 'more'));
  assert.deepEqual(fourth.state.history.retiredGroups, [start, start + 2, start + 4, start + 6, start + 8]);

  // A group too large to leave the working room is served by the exact fit, which then holds as well.
  const single = { ...counted, countRequest: async messages => 400 + messages.reduce((total, message) => total
    + (({ first: 300, large: 500, small: 50 })[message.callId] ?? 0), 0) };
  const exact = [...snapshot.messages, ...turn('first'), ...turn('large')];
  const fitted = await planNativeContext(bounded(exact), config, config.tools, single, digest, false, true);
  assert.equal(fitted.reason, 'context_retained_history_fitted');
  assert.equal(fitted.admission.countedInputTokens, 900);
  assert.deepEqual(fitted.state.history.retiredGroups, [start]);
  const held = await planNativeContext(bounded([...exact, ...turn('small')], fitted.state), config, config.tools, single, digest, false, true);
  assert.equal(held.admission.countedInputTokens, 950);
  assert.deepEqual(held.messages.slice(0, fitted.messages.length), fitted.messages);
  assert.deepEqual(held.state.history.retiredGroups, [start]);
});

test('a bounded takeover holds its retirements without a policy switch: what a request retires stays retired', async () => {
  // A fit made again at every request retired, one request later, files the model had just been shown.
  const { bounded, planned, journal, start } = await boundedTakeover();

  // Two groups are retired for this request, with room for the turns that follow.
  const first = await planned(bounded(journal));
  assert.equal(first.reason, 'context_retained_history_fitted');
  assert.equal(first.admission.countedInputTokens, 700);
  assert.ok(!first.messages.some(message => message.callId === 'old' || message.callId === 'older'));
  assert.deepEqual(first.state.history.retiredGroups, [start, start + 2]);

  // The next request only appends to it: nothing of it moves.
  const second = await planned(bounded([...journal, ...turn('next')], first.state));
  assert.equal(second.admission.countedInputTokens, 850);
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  assert.deepEqual(second.state.history.retiredGroups, [start, start + 2]);
});

test('files the Host supplied for the first request give way after other history and before what the model reads for itself, and leave room to grow', async () => {
  const source = read('takeover-source-fixture', 'evalbench/evaluate.py'), supplied = read('takeover-support-fixture', 'evalbench/scoring.py');
  // 1500 tokens of a limit of 2000 leave the room of a quarter of the limit: the request goes as it is.
  const roomy = await retainedTakeover({ other: 600, 'takeover-support-fixture': 100, 'takeover-source-fixture': 200, check: 200 }, 2000, {}, 3200);
  const whole = await roomy.planned(roomy.bounded([...roomy.snapshot.messages, ...turn('other'), ...source, ...supplied, ...failedCheck('check')]));
  assert.equal(whole.admission.countedInputTokens, 1500);
  for (const callId of ['other', 'takeover-support-fixture', 'takeover-source-fixture', 'check']) assert.ok(kept(whole, callId), callId);
  assert.equal(whole.state.history?.retiredGroups, undefined);

  const { snapshot, bounded, planned } = await retainedTakeover({ other: 600, 'takeover-support-fixture': 650, 'takeover-source-fixture': 200, check: 200,
    more: 300, later: 300 }, 2000, { boundedRetirement: 'keep-until-overflow/v1' }, 3200);
  const journal = [...snapshot.messages, ...turn('other'), ...source, ...supplied, ...failedCheck('check')];
  // 2050 tokens do not fit. The other history goes first and that is enough: the supplied file
  // stays, so the model's first edit does not push it out of the request.
  const first = await planned(bounded(journal));
  assert.equal(first.reason, 'context_retained_history_fitted');
  assert.equal(first.admission.countedInputTokens, 1450);
  assert.ok(!kept(first, 'other') && kept(first, 'takeover-support-fixture') && kept(first, 'takeover-source-fixture') && kept(first, 'check'));
  assert.deepEqual(first.state.history.retiredGroups, [snapshot.messages.length]);
  validateContextMessages(first.messages);

  // The room is used by the next turn; nothing else moves while it lasts.
  const second = await planned(bounded([...journal, ...turn('more')], first.state));
  assert.equal(second.admission.countedInputTokens, 1750);
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  assert.deepEqual(second.state.history.retiredGroups, first.state.history.retiredGroups);

  // The turn after that outgrows the limit. The file the host supplied has no relation to the failure
  // here: it is the least sure guess of what the repair needs and goes with the older turn of the
  // model, which leaves room to grow. The source and the failed check stay.
  const third = await planned(bounded([...journal, ...turn('more'), ...turn('later')], second.state));
  assert.equal(third.admission.countedInputTokens, 1100);
  assert.ok(!kept(third, 'more') && !kept(third, 'takeover-support-fixture') && kept(third, 'takeover-source-fixture') && kept(third, 'check') && kept(third, 'later'));
  assert.deepEqual(third.state.history.retiredGroups, [snapshot.messages.length, snapshot.messages.length + 4, snapshot.messages.length + 8]);

  // A file the failure reports is not a guess. In the same sequence the older turn of the model goes,
  // and that is enough: the file, the source and the failed check stay.
  const named = await retainedTakeover({ other: 600, 'takeover-support-fixture': 650, 'takeover-source-fixture': 200, check: 200,
    more: 300, later: 300 }, 2000, { boundedRetirement: 'keep-until-overflow/v1' }, 3200);
  const reporting = [...named.snapshot.messages, ...turn('other'), ...source, ...supplied, ...failedCheckNaming('check', 'evalbench/scoring.py')];
  const namedFirst = await named.planned(named.bounded(reporting));
  const namedThird = await named.planned(named.bounded([...reporting, ...turn('more'), ...turn('later')], namedFirst.state));
  assert.equal(namedThird.admission.countedInputTokens, 1750);
  assert.ok(!kept(namedThird, 'more') && kept(namedThird, 'takeover-support-fixture') && kept(namedThird, 'takeover-source-fixture')
    && kept(namedThird, 'check') && kept(namedThird, 'later'));
  assert.deepEqual(namedThird.state.history.retiredGroups, [named.snapshot.messages.length, named.snapshot.messages.length + 8]);

  // A file the takeover model read itself is kept longer than a file supplied because the Run had read it.
  const own = await retainedTakeover({ other: 100, 'takeover-support-fixture': 650, own: 600, 'takeover-source-fixture': 200, check: 200 }, 2000, {}, 3200);
  const fourth = await own.planned(own.bounded([...own.snapshot.messages, ...turn('other'), ...source, ...supplied, ...failedCheck('check'),
    ...read('own', 'evalbench/model.py')]));
  assert.equal(fourth.admission.countedInputTokens, 1400);
  assert.ok(!kept(fourth, 'other') && !kept(fourth, 'takeover-support-fixture') && kept(fourth, 'own') && kept(fourth, 'check'));

  // The Run's own earlier read of a file the Host read again is an older copy: it goes first, with the
  // other history, and the copy at the current revision stays.
  const copied = await retainedTakeover({ earlier: 650, other: 600, 'takeover-support-fixture': 650, 'takeover-source-fixture': 200, check: 200 }, 2000, {}, 3200);
  const fifth = await copied.planned(copied.bounded([...copied.snapshot.messages, ...read('earlier', 'evalbench/scoring.py'), ...turn('other'),
    ...source, ...supplied, ...failedCheck('check')]));
  assert.equal(fifth.admission.countedInputTokens, 1450);
  assert.ok(!kept(fifth, 'earlier') && !kept(fifth, 'other') && kept(fifth, 'takeover-support-fixture') && kept(fifth, 'check'));

  // A file the Host supplied that the takeover model read again afterwards is an older copy too: it
  // goes before another supplied file the model did not read again.
  const reread = await retainedTakeover({ other: 600, 'takeover-support-a': 300, 'takeover-support-b': 300, 'own-later': 300,
    'takeover-source-fixture': 200, check: 200 }, 2000, {}, 3200);
  const rereadPlan = await reread.planned(reread.bounded([...reread.snapshot.messages, ...read('takeover-support-a', 'evalbench/model.py'),
    ...read('takeover-support-b', 'evalbench/scoring.py'), ...turn('other'), ...source, ...failedCheck('check'),
    ...read('own-later', 'evalbench/scoring.py')]));
  // 2300 tokens do not fit. The older copy and the other history go, with room for the turns that
  // follow; the supplied file the model did not read again stays.
  assert.equal(rereadPlan.admission.countedInputTokens, 1400);
  assert.ok(kept(rereadPlan, 'takeover-support-a') && !kept(rereadPlan, 'takeover-support-b') && kept(rereadPlan, 'own-later')
    && kept(rereadPlan, 'takeover-source-fixture') && kept(rereadPlan, 'check') && !kept(rereadPlan, 'other'));

  // A supplied file the workspace no longer confirms is ordinary history: it goes before anything else.
  const stale = await retainedTakeover({ 'takeover-support-stale': 650, other: 600, check: 200, more: 300 }, 2000, {}, 3200);
  const sixth = await stale.planned(stale.bounded([...stale.snapshot.messages, ...read('takeover-support-stale', 'evalbench/stale.py'),
    ...turn('other'), ...failedCheck('check'), ...turn('more')]));
  assert.equal(sixth.admission.countedInputTokens, 1500);
  assert.ok(!kept(sixth, 'takeover-support-stale') && kept(sixth, 'other') && kept(sixth, 'check') && kept(sixth, 'more'));
});

test('a bounded request shows the receipt of the model’s own edit without the diff its own call already carries', async () => {
  const own = await retainedTakeover({ 'own-edit': 200, 'own-write': 200 }, 2000);
  const receiptOf = (callId, name, arguments_) => [
    { role: 'assistant', content: '', toolCalls: [{ callId, name, arguments: arguments_ }] },
    { role: 'tool', callId, name, toolOutcome: 'ok', content: canonical({ ok: true, path: 'evalbench/model.py',
      diff: '@@ -1 +1 @@\n-return 4\n+return 5', diff_additions: 1, diff_deletions: 1, replacements: 1 }) }];
  const plan = await own.planned(own.bounded([...own.snapshot.messages,
    ...receiptOf('own-edit', 'edit_workspace_file', { path: 'evalbench/model.py', old_text: 'return 4', new_text: 'return 5' }),
    ...receiptOf('own-write', 'write_workspace_file', { path: 'evalbench/model.py', content: 'def score():\n    return 5\n' })]));
  const receipt = callId => JSON.parse(plan.messages.find(message => message.callId === callId).content);
  assert.deepEqual(receipt('own-edit'), { ok: true, path: 'evalbench/model.py', diff_additions: 1, diff_deletions: 1, replacements: 1 });
  // The lines of a file written whole are not in the call as a diff is: that receipt stays whole.
  assert.equal(receipt('own-write').diff, '@@ -1 +1 @@\n-return 4\n+return 5');
  validateContextMessages(plan.messages);
});

// The output of a check that the Host read from what the command retained. Nothing in it is a file.
const outputRead = callId => [
  { role: 'assistant', content: '', toolCalls: [{ callId, name: 'read_command_output', arguments: { task_id: 'a'.repeat(64) } }] },
  { role: 'tool', callId, name: 'read_command_output', toolOutcome: 'ok', content: '{"stdout":"failing tests"}' }];
// An edit the takeover model made itself.
const ownEdit = callId => [
  { role: 'assistant', content: '', toolCalls: [{ callId, name: 'edit_workspace_file', arguments: { path: 'evalbench/old.py', old_text: 'a', new_text: 'b' } }] },
  { role: 'tool', callId, name: 'edit_workspace_file', toolOutcome: 'ok', content: '{"ok":true,"path":"evalbench/old.py"}' }];

test('of the outputs of several failed checks a bounded request keeps only the newest, before it gives up what the model read', async () => {
  // Each output describes the revision its check ran on. In a recorded parity round three older
  // ones took a third of the request and pushed out the files the model had read for its repair.
  const { snapshot, bounded, planned } = await retainedTakeover({ 'takeover-failure-output-older': 900, 'takeover-failure-output-newer': 300,
    'own-read': 500, check: 300 }, 2000, {}, 3200);
  const plan = await planned(bounded([...snapshot.messages, ...outputRead('takeover-failure-output-older'),
    ...outputRead('takeover-failure-output-newer'), ...failedCheck('check'), ...read('own-read', 'evalbench/model.py')]));
  assert.equal(plan.admission.countedInputTokens, 1500);
  assert.ok(!kept(plan, 'takeover-failure-output-older') && kept(plan, 'takeover-failure-output-newer')
    && kept(plan, 'own-read') && kept(plan, 'check'));
});

test('a page of a file edited after the Host read it gives way before what the model read; the page of the failing file stays', async () => {
  // The page shows a revision the workspace has left. The page of the file the failure points at
  // now is what the next repair is made from, although the model edited that file after an earlier page.
  const weights = { 'takeover-failure-source-old': 900, 'own-edit': 100, 'takeover-failure-source-new': 300, 'own-read': 500, check: 300 };
  // The workspace no longer confirms the page of the file that was edited since.
  const { snapshot, bounded, planned } = await retainedTakeover(weights, 2000, {}, 3200, ['evalbench/old.py']);
  const plan = await planned(bounded([...snapshot.messages, ...read('takeover-failure-source-old', 'evalbench/old.py'),
    ...ownEdit('own-edit'), ...read('takeover-failure-source-new', 'evalbench/new.py'), ...failedCheck('check'),
    ...read('own-read', 'evalbench/model.py')]));
  // The old page and the edit that superseded it are history: both go, with room for the turns that follow.
  assert.equal(plan.admission.countedInputTokens, 1500);
  assert.ok(!kept(plan, 'takeover-failure-source-old') && !kept(plan, 'own-edit') && kept(plan, 'takeover-failure-source-new')
    && kept(plan, 'own-read') && kept(plan, 'check'));

  const failing = await retainedTakeover({ ...weights, 'takeover-failure-source-new': 900 }, 2000, {}, 3200, ['evalbench/old.py']);
  const stays = await failing.planned(failing.bounded([...failing.snapshot.messages, ...read('takeover-failure-source-new', 'evalbench/old.py'),
    ...ownEdit('own-edit'), ...failedCheck('check'), ...read('own-read', 'evalbench/model.py')]));
  assert.equal(stays.admission.countedInputTokens, 1600);
  assert.ok(kept(stays, 'takeover-failure-source-new') && !kept(stays, 'own-read') && kept(stays, 'check'));
});

test('a table of values gives way before a source file the model read before it', async () => {
  // A table takes as much room as several source files and tells less about a repair.
  const { snapshot, bounded, planned } = await retainedTakeover({ 'own-source': 600, table: 900, other: 200, check: 600 }, 2000, {}, 3200);
  const plan = await planned(bounded([...snapshot.messages, ...read('own-source', 'evalbench/model.py'), ...read('table', 'data/public.json'),
    ...turn('other'), ...failedCheck('check')]));
  assert.equal(plan.admission.countedInputTokens, 1600);
  assert.ok(kept(plan, 'own-source') && kept(plan, 'check') && !kept(plan, 'table') && !kept(plan, 'other'));
});

test('a table of values gives way first, also one the takeover model read itself; what the fit gave up is reported by name', async () => {
  // Kept like a source file, the tables a model reads crowd out the source it read for its repair:
  // in two recorded parity rounds the model read 39 and 45 times and changed nothing.
  const note = { role: 'user', kind: 'routing_handoff', content: canonical({ type: 'routing_handoff', blocker: 'reasoning_cutoff',
    workspaceRevision: revision, modifiedPaths: [], instruction: 'Continue.' }) };
  const { snapshot, bounded, planned } = await retainedTakeover({ 'own-table': 900, other: 300, 'own-source': 900, check: 300 }, 2000, {}, 3200);
  const plan = await planned(bounded([...snapshot.messages, note, ...read('own-table', 'data/public.json'),
    ...turn('other'), ...read('own-source', 'evalbench/scoring.py'), ...failedCheck('check')]));
  assert.equal(plan.admission.countedInputTokens, 1600);
  assert.ok(!kept(plan, 'own-table') && kept(plan, 'own-source') && kept(plan, 'check') && !kept(plan, 'other'));
  // What the request gave up is reported by name, with what it counted before.
  assert.deepEqual(plan.retirement, { held: 0, before: 2800, newly: [{ tool: 'read_workspace_file', path: 'data/public.json' }, { tool: 'read' }] });
});

test('a table of values the takeover model read itself gives way after the files the Host supplied and before the source the model read', async () => {
  // On the parser checkpoint such a table was retired by the next fit as soon as the model had read
  // it, and the model read the same table three times in a round. On the parity checkpoint, kept like
  // the source the model read, the tables it read crowded that source out.
  const note = { role: 'user', kind: 'routing_handoff', content: canonical({ type: 'routing_handoff', blocker: 'reasoning_cutoff',
    workspaceRevision: revision, modifiedPaths: [], instruction: 'Continue.' }) };
  const supplied = await retainedTakeover({ 'own-table': 600, other: 200, 'takeover-support-fixture': 600, 'own-source': 600, check: 400 }, 2000, {}, 3200);
  const first = await supplied.planned(supplied.bounded([...supplied.snapshot.messages, ...read('takeover-support-fixture', 'evalbench/scoring.py'),
    note, ...read('own-table', 'data/public.json'), ...turn('other'), ...read('own-source', 'evalbench/model.py'), ...failedCheck('check')]));
  assert.equal(first.admission.countedInputTokens, 2000);
  assert.ok(kept(first, 'own-table') && kept(first, 'own-source') && kept(first, 'check') && !kept(first, 'takeover-support-fixture') && !kept(first, 'other'));

  const crowded = await retainedTakeover({ 'own-table': 900, 'own-source': 600, check: 300 }, 2000, {}, 3200);
  const second = await crowded.planned(crowded.bounded([...crowded.snapshot.messages, note, ...read('own-table', 'data/public_runtime.jsonl'),
    ...read('own-source', 'evalbench/model.py'), ...failedCheck('check')]));
  assert.equal(second.admission.countedInputTokens, 1300);
  assert.ok(!kept(second, 'own-table') && kept(second, 'own-source') && kept(second, 'check'));
});

test('the notes the host addresses to a bounded takeover model stay in each of its requests', async () => {
  // Retired with the other history after the first request, the note that states how few requests
  // the takeover allows was missing from every later request of the takeover model in the recorded
  // parser rounds. The room a shorter request needs comes from the turn nothing needs any more.
  const note = { role: 'user', kind: 'routing_handoff', content: canonical({ type: 'routing_handoff', blocker: 'verification-failure',
    workspaceRevision: revision, modifiedPaths: [], modelCalls: 6, instruction: 'Continue.' }) };
  const { snapshot, bounded, planned } = await retainedTakeover({ 'own-source': 600, other: 300, check: 300 }, 1500);
  const plan = await planned(bounded([...snapshot.messages, note, ...turn('other'), ...read('own-source', 'evalbench/model.py'), ...failedCheck('check')]));
  assert.equal(plan.admission.countedInputTokens, 1300);
  assert.ok(plan.messages.some(message => message.kind === 'routing_handoff') && !kept(plan, 'other') && kept(plan, 'own-source') && kept(plan, 'check'));
});

test('a module the file under repair imports is a file the failure relates to, although the output of the check names the test alone', async () => {
  // The same relation decides which files the host supplies and the order in which a bounded request gives
  // them up. The page of the file under repair is the host's source read; its imports count.
  const source = readText('takeover-source-fixture', 'evalbench/evaluate.py', 'import run\nfrom helper import score\n');
  const supplied = read('takeover-support-helper', 'evalbench/helper.js');
  const { snapshot, bounded, planned } = await retainedTakeover({ 'takeover-support-helper': 700, 'own-table': 300, 'own-source': 500, check: 400 }, 2000);
  const plan = await planned(bounded([...snapshot.messages, ...source, ...supplied, ...read('own-table', 'data/public.json'),
    ...read('own-source', 'evalbench/model.py'), ...failedCheckNaming('check', 'smoke.test.cjs')]));
  assert.equal(plan.admission.countedInputTokens, 2000);
  assert.ok(kept(plan, 'takeover-support-helper') && !kept(plan, 'own-table') && kept(plan, 'own-source') && kept(plan, 'check'));
});

test('the output of the check the host read at the opening gives way once the check the model asked for has run', async () => {
  // Each output of a check describes the revision it ran on. On the parser checkpoint the output the
  // host read at the opening stayed in the request beside the output of the model's own check, and the
  // two together pushed out the file the model had read for its repair.
  const { snapshot, bounded, planned } = await retainedTakeover({ 'takeover-failure-output-opening': 600, 'own-read': 500, check: 600 }, 2000);
  const plan = await planned(bounded([...snapshot.messages, ...outputRead('takeover-failure-output-opening'), ...read('own-read', 'evalbench/model.py'),
    ...failedCheck('check'), ...turn('after')]));
  assert.equal(plan.reason, 'context_retained_history_fitted');
  assert.equal(plan.admission.countedInputTokens, 1500);
  assert.ok(!kept(plan, 'takeover-failure-output-opening') && kept(plan, 'own-read') && kept(plan, 'check'));
  // Until the model has run a check of its own, the output the host read is the evidence of the failure.
  const opening = await planned(bounded([...snapshot.messages, ...outputRead('takeover-failure-output-opening'), ...read('own-read', 'evalbench/model.py'),
    ...turn('after')]));
  assert.ok(kept(opening, 'takeover-failure-output-opening') && kept(opening, 'own-read'));
  // The receipt of the check that failed before the handover is an older output as well: it gives way
  // to the one the host read at the opening, and not to the file the model read.
  const older = await retainedTakeover({ 'old-check': 600, 'takeover-failure-output-opening': 600, 'own-read': 500 }, 2000);
  const superseded = await older.planned(older.bounded([...older.snapshot.messages, ...failedCheck('old-check'),
    ...outputRead('takeover-failure-output-opening'), ...read('own-read', 'evalbench/model.py'), ...turn('after')]));
  assert.equal(superseded.admission.countedInputTokens, 1500);
  assert.ok(!kept(superseded, 'old-check') && kept(superseded, 'takeover-failure-output-opening') && kept(superseded, 'own-read'));

  // A message that calls nothing after the check does not take the place of its output: the check stays
  // the evidence, and an older output and a file the model read give way before it.
  const followed = await retainedTakeover({ 'takeover-failure-output-opening': 100, 'own-read': 500, check: 600, 'own-source': 900 }, 2000);
  const last = await followed.planned(followed.bounded([...followed.snapshot.messages, ...outputRead('takeover-failure-output-opening'),
    ...read('own-read', 'evalbench/model.py'), ...failedCheck('check'), ...read('own-source', 'evalbench/scoring.py'), { role: 'assistant', content: 'Done.' }]));
  assert.equal(last.admission.countedInputTokens, 1900);
  assert.ok(!kept(last, 'takeover-failure-output-opening') && !kept(last, 'own-read') && kept(last, 'check') && kept(last, 'own-source'));
});

test('a file the host supplied that the failure does not relate to gives way before a table the model read itself; a file the failure reports gives way after it', async () => {
  // The files the host supplies are its guess of what the repair runs through. On the parser checkpoint
  // the model never read one of them itself, and kept ahead of its own reads they stayed while the table
  // it had read gave way. A file the failure reports is not a guess: it gives way after what the model
  // read itself, as before.
  const note = { role: 'user', kind: 'routing_handoff', content: canonical({ type: 'routing_handoff', blocker: 'reasoning_cutoff',
    workspaceRevision: revision, modifiedPaths: [], instruction: 'Continue.' }) };
  const guessed = await retainedTakeover({ 'takeover-support-guessed': 300, 'own-table': 500, 'own-source': 500, check: 400 }, 2000);
  const first = await guessed.planned(guessed.bounded([...guessed.snapshot.messages, ...read('takeover-support-guessed', 'evalbench/scoring.py'),
    note, ...read('own-table', 'data/public.json'), ...read('own-source', 'evalbench/model.py'), ...failedCheck('check')]));
  assert.equal(first.admission.countedInputTokens, 1800);
  assert.ok(!kept(first, 'takeover-support-guessed') && kept(first, 'own-table') && kept(first, 'own-source') && kept(first, 'check'));

  const reported = await retainedTakeover({ 'takeover-support-reported': 700, 'own-table': 300, 'own-source': 300, check: 400 }, 2000);
  const second = await reported.planned(reported.bounded([...reported.snapshot.messages, ...read('takeover-support-reported', 'smoke.test.cjs'),
    note, ...read('own-table', 'data/public.json'), ...read('own-source', 'evalbench/model.py'), ...failedCheck('check')]));
  assert.equal(second.admission.countedInputTokens, 1800);
  assert.ok(kept(second, 'takeover-support-reported') && !kept(second, 'own-table') && kept(second, 'own-source') && kept(second, 'check'));

  // Room for the turns that follow comes from the history nothing needs first, and from such a file only after that.
  const ordered = await retainedTakeover({ 'takeover-support-guessed': 650, other: 300, 'own-source': 700 }, 2000);
  const third = await ordered.planned(ordered.bounded([...ordered.snapshot.messages, ...read('takeover-support-guessed', 'evalbench/scoring.py'),
    ...turn('other'), ...read('own-source', 'evalbench/model.py')]));
  assert.equal(third.admission.countedInputTokens, 1100);
  assert.ok(!kept(third, 'takeover-support-guessed') && !kept(third, 'other') && kept(third, 'own-source'));

  // The same when the file is the last complete read, which the working set would otherwise keep.
  const last = await retainedTakeover({ 'own-source': 1200, 'takeover-support-guessed': 600 }, 2000, { readWorkingSetCount: 4, readWorkingSetMaxTokens: 2000, readWorkingSetTotalMaxTokens: 4000 }, 3200);
  const fourth = await last.planned(last.bounded([...last.snapshot.messages, ...read('own-source', 'evalbench/model.py'),
    ...read('takeover-support-guessed', 'evalbench/scoring.py')]));
  assert.equal(fourth.admission.countedInputTokens, 1600);
  assert.ok(kept(fourth, 'own-source') && !kept(fourth, 'takeover-support-guessed'));
});

// A bounded takeover has a small input ceiling. When a request must shrink, a whole source file the
// model read goes after cut-off reads such as large data files, and the failed check and the source
// the Host scheduled go after both.
const command = 'node --test smoke.test.cjs', revision = 'sha256:' + 'b'.repeat(64);
const read = (callId, path, cut = false) => [
  { role: 'assistant', content: '', toolCalls: [{ callId, name: 'read_workspace_file', arguments: { path } }] },
  { role: 'tool', name: 'read_workspace_file', callId, toolOutcome: 'ok', content: canonical({ ok: true, path,
    content: cut ? 'Part of ' + path : 'Source of ' + path, partial: cut, truncated: cut,
    read_range: cut ? { start: 1, end: 1 } : { start: 1, end: 2 }, total_lines: cut ? 9 : 2 }) }];
// Whole files read in one batch with a listing of the directory.
const listedWithRead = (callId, path) => [
  { role: 'assistant', content: '', toolCalls: [{ callId: callId + '-read', name: 'read_workspace_file', arguments: { path } },
    { callId: callId + '-list', name: 'list_workspace_files', arguments: {} }] },
  ...read(callId + '-read', path).slice(1),
  { role: 'tool', name: 'list_workspace_files', callId: callId + '-list', toolOutcome: 'ok', content: canonical({ entries: [] }) }];
const failedCheck = callId => [
  { role: 'assistant', content: '', toolCalls: [{ callId, name: 'run_command', arguments: { command } }] },
  { role: 'tool', name: 'run_command', callId, toolOutcome: 'ok', content: canonical({ backend: 'sandbox/local_process', command,
    status: 'failed', exit_code: 1, evidence_incomplete: false, stdout: '1 failing',
    workspace_observation: { contract: 'agentkit.workspace-change-observation/v1', status: 'captured', revision } }) }];
const kept = (plan, callId) => plan.messages.some(message => message.callId === callId);
// A whole read of a file whose page holds the given text.
const readText = (callId, path, content) => [
  { role: 'assistant', content: '', toolCalls: [{ callId, name: 'read_workspace_file', arguments: { path } }] },
  { role: 'tool', name: 'read_workspace_file', callId, toolOutcome: 'ok', content: canonical({ ok: true, path, content, partial: false, truncated: false,
    read_range: { start: 1, end: 2 }, total_lines: 2 }) }];
// A failed check whose output names a file of the workspace.
const failedCheckNaming = (callId, path) => [
  { role: 'assistant', content: '', toolCalls: [{ callId, name: 'run_command', arguments: { command } }] },
  { role: 'tool', name: 'run_command', callId, toolOutcome: 'ok', content: canonical({ backend: 'sandbox/local_process', command,
    status: 'failed', exit_code: 1, evidence_incomplete: false, stdout: '    at ' + path + ':12:5)',
    workspace_observation: { contract: 'agentkit.workspace-change-observation/v1', status: 'captured', revision } }) }];

async function retainedTakeover(weights, maxInputTokens, overrides = {}, contextWindow = 2400, unconfirmed = []) {
  const verifier = { verifierRef: 'engine.workspace-command-receipt', verifierVersion: '1' };
  const { config, snapshot } = fixture({ tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false }),
    tool({ name: 'edit_workspace_file', readOnly: false, concurrentSafe: false }),
    tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }), tool({ name: 'list_workspace_files', contextRole: 'workspace_list' }), tool()],
    contract: { objective: 'Repair the evaluator.', acceptance: [acceptance(verifier)] },
    hostVerification: { ...verifier, bindingDigest: 'sha256:' + 'a'.repeat(64), evidenceTools: ['run_command'], contextSourceId: null,
      workspaceReceiptDelivery: true, acceptanceCommand: command },
    contextPolicy: policy(overrides) });
  // The workspace confirms every earlier read except the one of the file that changed since.
  const counted = { countRequest: async messages => 400 + messages.reduce((total, message) => total + (weights[message.callId] ?? 0), 0),
    countText: async text => Math.ceil(text.length / 4), confirmReadViews: async views => views.every(view => view.path !== 'evalbench/stale.py' && !unconfirmed.includes(view.path)) };
  const history = { prefixCount: snapshot.messages.length, prefixDigest: digest(snapshot.messages), contractDigest: digest(config.contract),
    tokenizerDigest: config.contextPolicy.tokenizerDigest,
    retainedRefs: snapshot.messages.map((message, index) => contextMessageRef(message, index, digest)), summary: 'Previous repair summary' };
  const bounded = (messages, contextState = { history, compaction: null, compactions: 1, compactionsWithoutProgress: 1,
    progressDigest: null, lastModelCall: 3 }) => ({ ...snapshot, phase: 'preparing_context', messages, workspaceRevision: revision,
    contextState,
    executionRoutingTakeover: { evaluated: 'trial', active: { modelId: 'candidate', profileId: 'trial', budgetRunId: snapshot.runId,
      limits: { contextWindow, maxInputTokens, maxOutputTokens: 128, maxModelCalls: 6 }, compactionDigest: 'handoff', receiptKeys: [] } } });
  return { snapshot, bounded, planned: state => planNativeContext(state, config, config.tools, counted, digest, false, true) };
}

test('a bounded takeover retires cut-off reads before the source and the failed check the model still needs', async () => {
  const { snapshot, bounded, planned } = await retainedTakeover({ 'bulk-1': 300, 'source-1': 150, 'bulk-2': 300, check: 100, latest: 100 }, 1000);
  const start = snapshot.messages.length;
  const first = await planned(bounded([...snapshot.messages, ...read('bulk-1', 'data/public_runtime.jsonl', true),
    ...read('source-1', 'evalbench/model.py'), ...read('bulk-2', 'model/weights.json', true), ...failedCheck('check'),
    ...read('latest', 'evalbench/spans.py')]));
  assert.equal(first.reason, 'context_retained_history_fitted');
  // The oldest-first order would retire the cut-off read and the source beside it; 900 tokens would remain.
  assert.equal(first.admission.countedInputTokens, 750);
  for (const callId of ['source-1', 'check', 'latest']) assert.ok(kept(first, callId), callId);
  assert.ok(!kept(first, 'bulk-1') && !kept(first, 'bulk-2'));
  validateContextMessages(first.messages);

  // Whole source reads give way before the failed check and the source the Host scheduled for the repair.
  const older = await retainedTakeover({ check: 100, 'source-1': 150 }, 600);
  const second = await older.planned(older.bounded([...older.snapshot.messages, ...failedCheck('check'), ...read('source-1', 'evalbench/model.py')]));
  assert.equal(second.admission.countedInputTokens, 500);
  assert.ok(kept(second, 'check') && !kept(second, 'source-1'));
  const scheduled = await retainedTakeover({ 'takeover-source-fixture': 100, 'source-1': 150 }, 600);
  const third = await scheduled.planned(scheduled.bounded([...scheduled.snapshot.messages,
    ...read('takeover-source-fixture', 'evalbench/model.py'), ...read('source-1', 'evalbench/scoring.py')]));
  assert.ok(kept(third, 'takeover-source-fixture') && !kept(third, 'source-1'));

  // Whole files read together with a listing of their directory count as source, whatever comes after them.
  const mixed = await retainedTakeover({ 'mixed-read': 150, 'mixed-list': 50, bulk: 300 }, 800);
  const beside = await mixed.planned(mixed.bounded([...mixed.snapshot.messages, ...listedWithRead('mixed', 'evalbench/model.py'),
    ...read('bulk', 'data/public_runtime.jsonl', true)]));
  assert.equal(beside.admission.countedInputTokens, 600);
  assert.ok(kept(beside, 'mixed-read') && kept(beside, 'mixed-list') && !kept(beside, 'bulk'));

  // A read whose file changed since is not kept as source, whatever was read beside it.
  const changed = await retainedTakeover({ stale: 150, 'source-1': 150, check: 100 }, 700);
  const fifth = await changed.planned(changed.bounded([...changed.snapshot.messages, ...read('stale', 'evalbench/stale.py'),
    ...read('source-1', 'evalbench/model.py'), ...failedCheck('check')]));
  assert.equal(fifth.admission.countedInputTokens, 650);
  assert.ok(!kept(fifth, 'stale') && kept(fifth, 'source-1') && kept(fifth, 'check'));

  // A file read again makes the earlier copy of it unnecessary, not the other files read with it.
  const again = await retainedTakeover({ older: 150, newer: 150, other: 150 }, 800);
  const fourth = await again.planned(again.bounded([...again.snapshot.messages, ...read('older', 'evalbench/model.py'),
    ...read('newer', 'evalbench/model.py'), ...read('other', 'evalbench/scoring.py')]));
  assert.equal(fourth.admission.countedInputTokens, 700);
  assert.ok(!kept(fourth, 'older') && kept(fourth, 'newer') && kept(fourth, 'other'));
  validateContextMessages(fourth.messages);

  // A file the Host showed twice is evidence once: the older copy gives way before what the model read itself.
  const twice = await retainedTakeover({ 'takeover-source-fixture': 150, 'takeover-failure-source-fixture': 150, own: 150 }, 800);
  const sixth = await twice.planned(twice.bounded([...twice.snapshot.messages, ...read('takeover-source-fixture', 'evalbench/model.py'),
    ...read('takeover-failure-source-fixture', 'evalbench/model.py'), ...read('own', 'evalbench/scoring.py')]));
  assert.equal(sixth.admission.countedInputTokens, 700);
  assert.ok(!kept(sixth, 'takeover-source-fixture') && kept(sixth, 'takeover-failure-source-fixture') && kept(sixth, 'own'));
  validateContextMessages(sixth.messages);
  assert.equal(start > 0, true);
});
