import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NativeKernel, MemoryRunStore, emptyUsage, modelRoom, toolRoom, transition, prepareEffect, contextContinuity, reduceCommand,
  prepareChildLifecycle, childLifecycleRequest, reduceChildLifecycle } from '../dist/index.mjs';
import { SqliteRunStore } from '@kingsoftcloud/agentkit-harness-node/native/sqlite-store';
import { fixture, scope, digest, tool } from './fixtures.mjs';

const childTools = [tool({ name: 'start_child', concurrentSafe: false, readOnly: false, childBudgetPolicy: 'start/v1' }),
  tool({ name: 'collect_child', concurrentSafe: false, childBudgetPolicy: 'settle/v1' })];
const call = (callId, name) => ({ callId, name, arguments: {} });
const response = toolCalls => ({ kind: toolCalls ? 'tool_calls' : 'final_candidate', text: toolCalls ? '' : 'Done',
  toolCalls: toolCalls ?? [], usage: emptyUsage() });
const reservation = request => ({ childRunId: 'child', childScope: { ...scope, agentId: 'worker-agent' },
  parentOperationKey: request.operationKey, parentToolCallId: request.call.callId,
  childRequestDigest: digest('child-request'), configurationDigest: digest('child-config'),
  maxModelCalls: 2, maxToolCalls: 3, settledUsageDigest: null });

test('a resumed foreground child blocks the next model without waiting for an unrelated running background child', () => {
  const { config, snapshot } = fixture({ childLifecyclePolicy: 'owned-background/v2' });
  const foreground = { ...reservation({ operationKey: 'foreground-op', call: call('fg', 'start_child') }), deliveryMode: 'foreground' };
  const background = { ...reservation({ operationKey: 'background-op', call: call('bg', 'start_child') }), childRunId: 'background' };
  const waiting = { ...snapshot, phase: 'preparing_context', childRunIds: ['child', 'background'], childBudgetReservations: [foreground, background] };
  const batch = prepareChildLifecycle(waiting, config), intent = batch.intents[0];
  const request = childLifecycleRequest(batch.snapshot, intent, new AbortController().signal);
  assert.equal(request.action, 'wait'); assert.deepEqual(request.waitForChildRunIds, ['child']);
  const terminal = { status: 'ok', content: 'Foreground evidence', childRunIds: ['child'], resourceUsage: { ...emptyUsage(), modelCalls: 1 },
    childBudgetSettlement: { childRunId: 'child', parentOperationKey: 'foreground-op', childRequestDigest: foreground.childRequestDigest,
      terminalSnapshotDigest: digest('sealed-child') } };
  const result = { operationKey: request.operationKey, results: [terminal], pendingChildRunIds: ['background'], approvals: [], errorCode: null };
  const completed = reduceChildLifecycle(batch.snapshot, config, request, result, digest);
  assert.equal(completed.phase, 'preparing_context'); assert.equal(completed.childLifecycleFailure, null);
  assert.ok(completed.childBudgetReservations[0].settledUsageDigest);
  assert.equal(completed.childBudgetReservations[1].settledUsageDigest, null);
  assert.equal(completed.descendantUsage.modelCalls, 1);
  assert.throws(() => reduceChildLifecycle(batch.snapshot, config, { ...request, waitForChildRunIds: ['background'] }, result, digest),
    /child_foreground_wait_identity_conflict/);
});

test('recovering a lost child collector observes pending children without declaring their wait failed or settling their budget', () => {
  const { config, snapshot } = fixture({ childLifecyclePolicy: 'owned-background/v2' });
  const allocation = reservation({ operationKey: 'start', call: call('start', 'start_child') });
  const waiting = { ...snapshot, phase: 'verifying', childRunIds: ['child'], childBudgetReservations: [allocation] };
  const batch = prepareChildLifecycle(waiting, config), intent = batch.intents[0];
  const request = childLifecycleRequest(batch.snapshot, intent, new AbortController().signal);
  assert.equal(request.action, 'wait');
  const observed = { operationKey: request.operationKey, results: [], pendingChildRunIds: ['child'], approvals: [], errorCode: null };
  const recovered = reduceChildLifecycle(batch.snapshot, config, request, observed, digest, { observationOnly: true });
  assert.equal(recovered.phase, 'verifying'); assert.equal(recovered.pendingIntent, null);
  assert.equal(recovered.childLifecycleFailure, null); assert.deepEqual(recovered.childBudgetReservations, [allocation]);
  const next = prepareChildLifecycle(recovered, config);
  assert.equal(next.intents[0].payload.action, 'wait'); assert.notEqual(next.intents[0].operationKey, intent.operationKey);
  assert.deepEqual(next.intents[0].payload.reservations, [allocation]);
  // Normal execution still must finish its selected wait. A real unavailable
  // receipt remains a failure even when discovered by recovery.
  assert.equal(reduceChildLifecycle(batch.snapshot, config, request, observed, digest).reason, 'background_children_unsettled');
  assert.equal(reduceChildLifecycle(batch.snapshot, config, request, { ...observed, errorCode: 'child_receipt_unavailable' }, digest,
    { observationOnly: true }).reason, 'child_receipt_unavailable');
});

test('only the selected join pauses for a paused child; polling, cancellation and unknown receipts retain their own semantics', () => {
  const { config, snapshot } = fixture({ childLifecyclePolicy: 'owned-background/v2' });
  const foreground = { ...reservation({ operationKey: 'foreground-op', call: call('fg', 'start_child') }), deliveryMode: 'foreground' };
  const background = { ...reservation({ operationKey: 'background-op', call: call('bg', 'start_child') }), childRunId: 'background' };
  const children = [foreground, background].map(item => ({ runId: item.childRunId, sessionId: item.childRunId,
    operationKey: item.parentOperationKey, callId: item.parentToolCallId, state: 'paused', usage: emptyUsage(),
    reservedModelCalls: item.maxModelCalls, reservedToolCalls: item.maxToolCalls, notified: false, metadata: {} }));
  const held = { ...snapshot, phase: 'verifying', childRunIds: ['child', 'background'], childBudgetReservations: [foreground, background] };
  for (const scenario of ['join', 'recovered-join', 'poll', 'unselected', 'cancel', 'unknown']) {
    const initial = { ...held, phase: scenario === 'poll' ? 'preparing_context' : scenario === 'cancel' ? 'finalizing' : held.phase,
      ...(scenario === 'poll' ? { childBudgetReservations: [background], childRunIds: ['background'] } : {}) };
    const batch = prepareChildLifecycle(initial, config), intent = batch.intents[0];
    const request = childLifecycleRequest(batch.snapshot, intent, new AbortController().signal);
    if (scenario === 'unselected') request.waitForChildRunIds = ['child'];
    const result = { operationKey: request.operationKey, results: [], approvals: [],
      pendingChildRunIds: request.reservations.map(item => item.childRunId),
      children: children.filter(item => request.reservations.some(reservation => reservation.childRunId === item.runId))
        .map(item => scenario === 'unselected' && item.runId === 'child' ? { ...item, state: 'running' } : item),
      errorCode: scenario === 'unknown' ? 'child_receipt_unavailable' : null };
    const next = reduceChildLifecycle(batch.snapshot, config, request, result, digest, { observationOnly: scenario === 'recovered-join' });
    if (['join', 'recovered-join'].includes(scenario)) {
      assert.equal(next.phase, 'paused'); assert.equal(next.reason, 'child_paused'); assert.equal(next.outcome, null);
      assert.equal(next.resumePhase, 'verifying'); assert.equal(next.childLifecycleFailure, null);
    } else if (scenario === 'poll') {
      assert.equal(next.phase, 'preparing_context'); assert.equal(next.reason, null);
    } else {
      assert.equal(next.phase, 'finalizing'); assert.notEqual(next.reason, 'child_paused');
      assert.equal(next.reason, scenario === 'unknown' ? 'child_receipt_unavailable' : 'background_children_unsettled');
    }
    assert.deepEqual(next.childBudgetReservations, initial.childBudgetReservations); assert.equal(next.descendantUsage.modelCalls, 0);
  }
});

test('an explicit parent resume clears its child-wait reason so a subsequent manual pause stays manual', () => {
  const { config, snapshot } = fixture({ childLifecyclePolicy: 'owned-background/v2' });
  const paused = { ...snapshot, phase: 'paused', resumePhase: 'verifying', reason: 'child_paused',
    usage: { ...emptyUsage(), modelCalls: 2 }, continuations: 2, outputRestarts: 1 };
  const resumed = reduceCommand(paused, { commandId: 'resume-parent', kind: 'resume', payload: {} }, null,
    { configuration: config, digest }).snapshot;
  assert.equal(resumed.phase, 'verifying'); assert.equal(resumed.reason, null);
  assert.deepEqual(resumed.usage, paused.usage); assert.equal(resumed.continuations, 2); assert.equal(resumed.outputRestarts, 1);
  const manual = reduceCommand(resumed, { commandId: 'pause-parent', kind: 'pause', payload: {} }, null,
    { configuration: config, digest }).snapshot;
  assert.equal(manual.phase, 'paused'); assert.equal(manual.reason, null);
});

for (const backend of ['memory', 'sqlite']) {
  test(`${backend}: cancellation and compaction cannot discard allocations; the store fences model claims`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'native-child-budget-ledger-'));
    const store = backend === 'memory' ? new MemoryRunStore() : new SqliteRunStore(join(dir, 'run.sqlite'));
    t.after(() => { store.close?.(); rmSync(dir, { recursive: true, force: true }); });
    const { config, snapshot } = fixture({ limits: { maxModelCalls: 2 } });
    const allocation = reservation({ operationKey: 'parent-start', call: call('start', 'start_child') });
    const held = { ...snapshot, childBudgetReservations: [allocation], childRunIds: ['child'] };
    store.create(config, held);
    const lease = store.acquire(scope, 'run', 'worker', 10, 1000);
    for (const changes of [{ childBudgetReservations: [] }, { childRunIds: [] },
      { childBudgetReservations: [{ ...allocation, maxModelCalls: 1 }] }]) {
      assert.throws(() => store.commit(scope, 'run', lease, 20, 0, transition(held, changes)),
        /child_budget_reservation_is_immutable|child_run_ids_are_append_only/);
      assert.deepEqual(store.load(scope, 'run').snapshot, held);
    }
    const continuity = contextContinuity(held, config);
    assert.deepEqual(continuity.childBudgetReservations, [allocation]);
    assert.deepEqual(continuity.childRunIds, ['child']);
    const planned = prepareEffect(held, 'model', 'requesting_model', {});
    store.commit(scope, 'run', lease, 20, 0, planned);
    assert.throws(() => store.claim(scope, 'run', lease, 21, planned.snapshot.pendingIntent), { code: 'model_budget_exhausted' });
    assert.equal(store.load(scope, 'run').snapshot.usage.modelCalls, 0);
    assert.equal(store.load(scope, 'run').intents[0].status, 'prepared');
  });

  test(`${backend}: child reservation survives parent worker replacement; repeated collection charges actual usage once`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'native-child-budget-')), filename = join(dir, 'run.sqlite');
    let store = backend === 'memory' ? new MemoryRunStore() : new SqliteRunStore(filename);
    t.after(() => { store.close?.(); rmSync(dir, { recursive: true, force: true }); });
    const { config, snapshot } = fixture({ tools: childTools, limits: { maxModelCalls: 10, maxToolCalls: 12 } });
    let models = 0, starts = 0, collections = 0, allocated;
    const ports = { model: { generate: async () => {
      models++;
      if (models === 1) return response([call('start', 'start_child')]);
      if (models === 2) return response([call('collect-1', 'collect_child'), call('collect-2', 'collect_child')]);
      return response();
    } }, tools: { execute: async request => {
      if (request.call.name === 'start_child') {
        starts++;
        assert.deepEqual(request.budget, { maxModelCallsRemaining: 8, parentFinalizationReserved: true,
          maxToolCallsRemaining: 11, depth: 0, maxDepth: 3 });
        allocated = reservation(request);
        return { status: 'ok', content: { started: true }, childBudgetReservation: allocated };
      }
      collections++;
      assert.equal(request.budget.maxModelCallsRemaining, collections === 1 ? 5 : 6);
      return { status: 'ok', content: 'child complete', resourceUsage: { ...emptyUsage(), modelCalls: 1,
        toolCalls: 2, inputTokens: 11, outputTokens: 7, cachedInputTokens: 3, cost: 0.25 }, childRunIds: ['child'],
      childBudgetSettlement: { childRunId: 'child', parentOperationKey: allocated.parentOperationKey,
        childRequestDigest: allocated.childRequestDigest, terminalSnapshotDigest: digest('terminal-child') } };
    } } };
    let paused = false;
    const first = new NativeKernel({ store, ports, owner: 'worker-1', digest, onCheckpoint: async current => {
      if (!paused && current.childBudgetReservations.length) {
        paused = true;
        first.submit(scope, 'run', { commandId: 'pause-after-reservation', kind: 'pause', payload: {} });
      }
    } });
    first.start(snapshot, config);
    const held = await first.runUntilIdle(scope, 'run');
    assert.equal(held.phase, 'paused');
    assert.equal(held.childBudgetReservations.length, 1);
    assert.deepEqual(held.childRunIds, ['child']);
    assert.equal(modelRoom(held, config), 7);
    assert.equal(toolRoom(held, config), 8);
    if (backend === 'sqlite') { store.close(); store = new SqliteRunStore(filename); }
    const replacement = new NativeKernel({ store, ports, owner: 'worker-2', digest });
    replacement.submit(scope, 'run', { commandId: 'resume-parent', kind: 'resume', payload: {} });
    const final = await replacement.runUntilIdle(scope, 'run');
    assert.equal(final.phase, 'completed');
    assert.equal(starts, 1); assert.equal(collections, 2);
    assert.equal(final.usage.modelCalls, 3); assert.equal(final.usage.toolCalls, 3);
    assert.deepEqual(final.descendantUsage, { ...emptyUsage(), modelCalls: 1, toolCalls: 2,
      inputTokens: 11, outputTokens: 7, cachedInputTokens: 3, cost: 0.25 });
    assert.match(final.childBudgetReservations[0].settledUsageDigest, /^[0-9a-f]{64}$/);
    assert.equal(modelRoom(final, config), 6); assert.equal(toolRoom(final, config), 7);
  });

  test(`${backend}: an owner that exceeds its admitted allowance is interrupted without a second launch`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'native-child-budget-invalid-'));
    const store = backend === 'memory' ? new MemoryRunStore() : new SqliteRunStore(join(dir, 'run.sqlite'));
    t.after(() => { store.close?.(); rmSync(dir, { recursive: true, force: true }); });
    const { config, snapshot } = fixture({ tools: childTools, limits: { maxModelCalls: 4, maxToolCalls: 5 } });
    let starts = 0, models = 0;
    const kernel = new NativeKernel({ store, owner: 'worker', digest, ports: {
      model: { generate: async () => { models++; return response([call('start', 'start_child')]); } },
      tools: { execute: async request => {
        starts++;
        return { status: 'ok', content: {}, childBudgetReservation: { ...reservation(request), maxModelCalls: 3 } };
      } },
    } });
    kernel.start(snapshot, config);
    const result = await kernel.runUntilIdle(scope, 'run');
    assert.equal(result.phase, 'interrupted'); assert.equal(result.reason, 'effect_outcome_unknown');
    assert.equal(result.childBudgetReservations.length, 0);
    assert.equal(store.load(scope, 'run').receipts.at(-1).result.code, 'child_budget_start_exceeds_admission');
    assert.deepEqual(await kernel.runUntilIdle(scope, 'run'), result);
    assert.equal(starts, 1); assert.equal(models, 1);
  });
}

for (const outcome of ['settled', 'pending', 'lost claim']) test(`hard deadline admits one owned child cleanup (${outcome})`, async () => {
  const loseClaim = outcome === 'lost claim';
  const { config, snapshot } = fixture({ childLifecyclePolicy: 'owned-background/v2', limits: { maxWallMs: 240_000 } });
  const allocation = reservation({ operationKey: 'start', call: call('start', 'start_child') });
  const expired = { ...snapshot, phase: 'finalizing', activeElapsedMs: 240_000, outcome: 'budget_exhausted',
    reason: 'wall_time_hard_limit', childBudgetReservations: [allocation], childRunIds: ['child'] };
  const store = new MemoryRunStore();
  store.create(config, snapshot);
  const lease = store.acquire(scope, 'run', 'expired-worker', 1, 10);
  const closed = transition(snapshot, expired);
  store.commit(scope, 'run', lease, 2, snapshot.revision, closed);
  if (loseClaim) {
    const batch = prepareChildLifecycle(closed.snapshot, config);
    store.commit(scope, 'run', lease, 3, closed.snapshot.revision, batch);
    store.claim(scope, 'run', lease, 4, batch.intents[0].operationKey);
  }
  let cancels = 0;
  const kernel = new NativeKernel({ store, owner: 'child-cleanup', digest, now: () => 100,
    ports: {
      model: { generate: () => assert.fail('No model after deadline') },
      tools: { execute: () => assert.fail('No task tools after deadline') },
      children: { async collect(request) {
        cancels++;
        assert.equal(request.action, 'cancel');
        assert.deepEqual(request.reservations, [allocation]);
        const results = outcome === 'settled' ? [{ status: 'error', content: { status: 'canceled' }, childRunIds: ['child'],
          resourceUsage: emptyUsage(), childBudgetSettlement: { childRunId: 'child', parentOperationKey: allocation.parentOperationKey,
            childRequestDigest: allocation.childRequestDigest, terminalSnapshotDigest: digest('canceled') } }] : [];
        return { operationKey: request.operationKey, results, approvals: [], pendingChildRunIds: results.length ? [] : ['child'], errorCode: null };
      }, reconcile: async () => null },
    },
  });
  const result = await kernel.runUntilIdle(scope, 'run', { signal: AbortSignal.timeout(2000) });
  assert.equal(result.phase, outcome === 'settled' ? 'failed' : 'interrupted');
  assert.equal(result.childLifecycleFailure, outcome === 'settled' ? null : 'cancel');
  assert.equal(Boolean(result.childBudgetReservations[0].settledUsageDigest), outcome === 'settled');
  assert.equal(cancels, loseClaim ? 0 : 1);
  const saved = store.load(scope, 'run');
  assert.equal(saved.intents.filter(intent => intent.kind === 'child' && intent.payload.action === 'cancel').length, 1);
  assert.deepEqual(await kernel.runUntilIdle(scope, 'run'), result);
});
