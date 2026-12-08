import test from 'node:test';
import assert from 'node:assert/strict';
import { canonical, contextMessageRef, planNativeContext, validateContextMessages } from '../dist/index.mjs';
import { digest, fixture, tool } from './fixtures.mjs';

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

test('without the switch each overflowing request retires only what it needs, which moves the prefix', async () => {
  const { bounded, planned, journal } = await boundedTakeover();

  // Only the oldest group is retired, although the next turn will need more room.
  const first = await planned(bounded(journal));
  assert.equal(first.reason, 'context_retained_history_fitted');
  assert.equal(first.admission.countedInputTokens, 900);
  assert.ok(!first.messages.some(message => message.callId === 'old') && first.messages.some(message => message.callId === 'older'));
  assert.equal(first.state.history.retiredGroups, undefined);

  // The next request retires another group, so the request before it is no longer its leading part.
  const second = await planned(bounded([...journal, ...turn('next')], first.state));
  assert.equal(second.admission.countedInputTokens, 850);
  assert.ok(!second.messages.some(message => message.callId === 'older'));
  assert.equal(JSON.stringify(second.messages.slice(0, first.messages.length)) === JSON.stringify(first.messages), false);
  assert.equal(second.state.history.retiredGroups, undefined);
});
