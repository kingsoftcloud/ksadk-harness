import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { configure, canonical, NativeKernel, resolveEnginePreset } from '../../agentkit-harness-core/dist/index.mjs';
import { SqliteRunStore } from '../src/native/sqlite-store.mjs';
import { createNativeModelPort } from '../src/native/model-port.mjs';
import { projectEngineEvent } from '../src/native/engine-server.mjs';

const identity = {
  scope: { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' },
  sessionId: 'retry-session', runId: 'retry-run', turnId: 'turn', buildId: 'build',
  parentRunId: null, taskChainId: 'chain',
};
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');

async function setup(t, response, limits = {}, profile = {}, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'native-retry-budget-'));
  const requests = [], requestTimes = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    requestTimes.push(now);
    const next = response(requests.length);
    res.writeHead(next.status ?? 200, { 'content-type': 'application/json', ...next.headers });
    res.end(JSON.stringify(next.body ?? { error: { message: 'fixture failure' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const database = join(directory, 'runs.sqlite');
  const stores = [];
  t.after(async () => {
    for (const store of stores) store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  let now = 10_000;
  const config = configure({
    profile: { profileId: 'local', profileVersion: '1', providerFamily: 'openai-compatible',
      compatibilityDigest: 'a'.repeat(64), providerReplayMode: 'none', maxOutputTokens: 128,
      contextWindow: 4096, requestTimeoutMs: 3000, maxProviderRetries: 9, maxRetries: 9,
      retryInitialDelayMs: 100, retryMaxDelayMs: 100, rateLimitCooldownMs: 100, ...profile },
    contract: { objective: 'Exercise the shared task budget' },
    limits: { maxModelCalls: 3, finalizationReserveModelCalls: 0, maxWallMs: 60_000, ...limits },
    hostBindingDigest: 'local-http-retry-budget/v1', ...options.configuration,
  });
  const open = () => {
    const store = new SqliteRunStore(database); stores.push(store);
    const kernel = new NativeKernel({ store, owner: `worker-${stores.length}`, digest,
      now: () => now, random: () => 0,
      ports: { model: createNativeModelPort({ resolveProfile: async () => ({
        protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        apiKey: 'local-fixture-key', model: 'fixture',
      }) }), tools: { execute: async () => { throw Error('No tools admitted'); } }, ...options.ports },
    });
    return { store, kernel };
  };
  const step = kernel => kernel.runUntilIdle(identity.scope, identity.runId, { waitForRetry: false });
  return { open, step, requests, requestTimes, config, clock: () => now, advance: ms => { now += ms; } };
}

test('real HTTP retry kinds share one durable model-call budget across cold reopen', async t => {
  const fixture = await setup(t, attempt => attempt % 2
    ? { status: 429, headers: { 'retry-after': '0' } }
    : { body: { id: 'empty', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] } });
  let { store, kernel } = fixture.open();
  kernel.start(identity, fixture.config);
  let snapshot = await fixture.step(kernel);
  assert.equal(fixture.requests.length, 1, 'adapter does not retry behind the kernel');
  assert.equal(snapshot.usage.modelCalls, 1);
  assert.equal(snapshot.providerErrors, 1);
  assert.ok(snapshot.retryNotBefore > 10_000);
  const backoff = store.load(identity.scope, identity.runId).events.find(event => event.kind === 'model.retry_scheduled');
  assert.ok(backoff);
  const wait = projectEngineEvent(backoff);
  assert.equal(wait.attempt, 1);
  assert.equal(wait.httpStatus, 429);
  assert.equal(wait.retryAt, snapshot.retryNotBefore);
  store.close();
  ({ store, kernel } = fixture.open());
  snapshot = await fixture.step(kernel);
  assert.equal(fixture.requests.length, 1, 'cold worker honors persisted retry delay');
  fixture.advance(101);
  snapshot = await fixture.step(kernel);
  assert.equal(fixture.requests.length, 2);
  assert.equal(snapshot.modelErrors, 1, 'empty output is a distinct retry kind');
  fixture.advance(101);
  snapshot = await fixture.step(kernel);
  assert.equal(snapshot.usage.modelCalls, 3);
  fixture.advance(101);
  snapshot = await fixture.step(kernel);
  assert.equal(snapshot.phase, 'failed');
  assert.equal(snapshot.outcome, 'budget_exhausted');
  assert.equal(snapshot.reason, 'model_budget_exhausted');
  assert.equal(fixture.requests.length, 3, 'separate error counters cannot multiply the shared cap');
  assert.equal(store.load(identity.scope, identity.runId).snapshot.usage.modelCalls, 3);
});

test('long Retry-After survives a paused run, cold reopen and steering without sending early', async t => {
  const fixture = await setup(t, attempt => attempt === 1 ? { status: 429, headers: { 'retry-after': '600' } }
    : { body: { id: 'ok', choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] } },
  { maxWallMs: null }, { maxProviderRetries: 0 });
  const config = configure({ ...fixture.config, providerRecoveryPolicy: 'provider-recovery/v2' });
  let { store, kernel } = fixture.open();
  kernel.start(identity, config);
  const paused = await fixture.step(kernel);
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.retryNotBefore, 610_000);
  store.close();
  ({ store, kernel } = fixture.open());
  kernel.submit(identity.scope, identity.runId, { commandId: 'steer-after-limit', kind: 'steer',
    payload: { text: 'Continue the same task', expectedGoalRevision: paused.goalRevision } });
  kernel.submit(identity.scope, identity.runId, { commandId: 'resume-after-limit', kind: 'resume', payload: {} });
  await fixture.step(kernel);
  fixture.advance(599_999);
  await fixture.step(kernel);
  assert.equal(fixture.requests.length, 1);
  fixture.advance(1);
  const complete = await fixture.step(kernel);
  assert.equal(fixture.requests.length, 2, complete.reason);
  assert.equal(complete.usage.modelCalls, 2);
  assert.equal(complete.phase, 'completed', complete.reason);
});

test('shared wall budget wins over a provider Retry-After without another HTTP attempt', async t => {
  const fixture = await setup(t, () => ({ status: 429, headers: { 'retry-after': '30' } }), { maxWallMs: 500 });
  const { store, kernel } = fixture.open(); kernel.start(identity, fixture.config);
  const driving = kernel.runUntilIdle(identity.scope, identity.runId);
  const deadline = Date.now() + 3000;
  while (!store.load(identity.scope, identity.runId).snapshot.retryNotBefore && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(store.load(identity.scope, identity.runId).snapshot.retryNotBefore, 40_000);
  // Advance the active worker's monotonic clock while it owns the retry wait.
  fixture.advance(501);
  const done = await driving;
  assert.equal(done.phase, 'failed');
  assert.equal(done.outcome, 'budget_exhausted');
  assert.equal(fixture.requests.length, 1);
  assert.equal(done.usage.modelCalls, 1);
  assert.ok(!store.load(identity.scope, identity.runId).events.some(event => event.kind === 'effect.prepared' && event.payload.retry),
    'waiting for Retry-After is not a started retry');
});

test('cancelling a persisted provider wait does not dispatch another HTTP request', async t => {
  const fixture = await setup(t, () => ({ status: 503 }));
  const { kernel } = fixture.open(); kernel.start(identity, fixture.config);
  await fixture.step(kernel);
  kernel.submit(identity.scope, identity.runId, { commandId: 'user-stop', kind: 'cancel', payload: {} });
  const done = await fixture.step(kernel);
  assert.equal(done.phase, 'canceled');
  assert.equal(done.reason, 'user_canceled');
  assert.equal(fixture.requests.length, 1);
});

test('a Retry-After outside the remaining wall budget pauses immediately and persists the next retry time', async t => {
  const fixture = await setup(t, attempt => attempt === 1 ? { status: 429, headers: { 'retry-after': '30' } }
    : { body: { id: 'ok', choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] } },
  { maxWallMs: 1000 });
  const config = configure({ ...fixture.config, providerRecoveryPolicy: 'provider-recovery/v3' });
  let { store, kernel } = fixture.open();
  kernel.start(identity, config);
  const paused = await fixture.step(kernel);
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.reason, 'provider_unavailable');
  assert.equal(paused.retryNotBefore, 40_000);
  const exhausted = store.load(identity.scope, identity.runId).events.find(event => event.kind === 'model.retry_exhausted');
  assert.equal(projectEngineEvent(exhausted).retryAt, 40_000);
  assert.match(projectEngineEvent(exhausted).modelError, /429/);
  store.close();
  ({ kernel } = fixture.open());
  fixture.advance(30_000);
  kernel.submit(identity.scope, identity.runId, { commandId: 'resume-after-retry-time', kind: 'resume', payload: {} });
  const done = await fixture.step(kernel);
  assert.equal(done.phase, 'completed', done.reason);
  assert.equal(fixture.requests.length, 2);
});

test('a structured quota exhaustion carried as HTTP 429 does not trigger retries', async t => {
  const fixture = await setup(t, () => ({ status: 429, headers: { 'retry-after': '3' },
    body: { error: { code: 'insufficient_quota', type: 'rate_limit_error', message: 'private info' } } }));
  const { store, kernel } = fixture.open();
  kernel.start(identity, shortRetryConfiguration(fixture));
  const done = await fixture.step(kernel);
  assert.equal(done.phase, 'failed');
  assert.equal(done.reason, 'provider_terminal_error');
  assert.equal(fixture.requests.length, 1);
  const events = store.load(identity.scope, identity.runId).events;
  assert.ok(!events.some(event => event.kind === 'model.retry_scheduled'));
  assert.match(projectEngineEvent(events.at(-1)).modelError, /额度/);
  assert.doesNotMatch(JSON.stringify(events), /private info/);
});

const finalResponse = content => ({ body: { id: 'ok',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] } });
const { rateLimitRetryPolicy, providerRecoveryPolicy } = resolveEnginePreset().policies;
const official = { rateLimitRetryPolicy, providerRecoveryPolicy };
const command = {
  name: 'run_command', description: 'Count command dispatch',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  readOnly: false, concurrentSafe: false, permissions: [], timeoutMs: 1000,
  contextRole: 'none', observationRole: 'none', progressObservation: false, contextRetention: 'normal',
};
const commandResponse = { body: { id: 'tool',
  choices: [{ index: 0, message: { role: 'assistant',
    tool_calls: [{ id: 'command', type: 'function', function: { name: command.name, arguments: '{}' } }] },
  finish_reason: 'tool_calls' }] } };
const shortRetryConfiguration = fixture => configure({ ...fixture.config, ...official,
  profile: { ...fixture.config.profile, maxProviderRetries: 3, maxRateLimitRetries: 10 } });

test('official HTTP 429 backoff survives a cold reopen and stops after ten retries', async t => {
  const fixture = await setup(t, () => ({ status: 429 }), { maxModelCalls: null, maxWallMs: null });
  let { store, kernel } = fixture.open();
  kernel.start(identity, shortRetryConfiguration(fixture));
  const schedule = [2000, 4000, 8000, ...Array(7).fill(10000)];
  for (const [index, delay] of schedule.entries()) {
    const waiting = await fixture.step(kernel);
    assert.equal(waiting.retryNotBefore - fixture.clock(), delay);
    const event = store.load(identity.scope, identity.runId).events.findLast(event => event.kind === 'model.retry_scheduled');
    assert.equal(projectEngineEvent(event).attempt, index + 1);
    if (index === 3) {
      store.close();
      ({ store, kernel } = fixture.open());
      assert.equal((await fixture.step(kernel)).retryNotBefore, waiting.retryNotBefore);
      assert.equal(fixture.requests.length, index + 1);
    }
    fixture.advance(delay);
  }
  const paused = await fixture.step(kernel);
  assert.equal(paused.phase, 'paused');
  assert.equal(fixture.requests.length, 11);
  assert.equal(fixture.clock() - fixture.requestTimes[0], 84_000);
  const failure = store.load(identity.scope, identity.runId).events.findLast(event => event.kind === 'model.retry_exhausted');
  assert.match(projectEngineEvent(failure).modelError, /429/);
  assert.equal(projectEngineEvent(failure).retryAt, paused.retryNotBefore);
});

test('ordinary requests automatically recover after thirty seconds of 429 and keep the original command receipt', async t => {
  let executions = 0;
  const fixture = await setup(t, attempt => {
    if (attempt === 1) return commandResponse;
    return fixture.clock() < 40_000 ? { status: 429, headers: { 'retry-after': 'invalid' } } : finalResponse('Done');
  }, { maxModelCalls: null, maxWallMs: null }, {}, {
    configuration: { tools: [command] },
    ports: { tools: { execute: async () => { executions++; return { status: 'ok', content: 'command ran' }; } } },
  });
  const { store, kernel } = fixture.open();
  kernel.start(identity, shortRetryConfiguration(fixture));
  let snapshot;
  for (const delay of [2000, 4000, 8000, 10000, 10000]) {
    snapshot = await fixture.step(kernel);
    assert.equal(snapshot.retryNotBefore - fixture.clock(), delay);
    fixture.advance(delay);
  }
  snapshot = await fixture.step(kernel);
  assert.equal(snapshot.phase, 'completed', snapshot.reason);
  assert.equal(snapshot.runId, identity.runId);
  assert.equal(executions, 1);
  assert.equal(store.load(identity.scope, identity.runId).events.filter(event => event.kind === 'tool.completed').length, 1);
  assert.equal(fixture.requestTimes.at(-1), 44_000);
});

test('429 and 503 share a total budget while 503 keeps its own smaller allowance', async t => {
  const statuses = [429, 503, 429, 503, 429, 503, 429, 503];
  const fixture = await setup(t, attempt => ({ status: statuses[attempt - 1] }), { maxModelCalls: null, maxWallMs: null });
  const { kernel } = fixture.open();
  kernel.start(identity, shortRetryConfiguration(fixture));
  for (const delay of [2000, 100, 4000, 100, 8000, 100, 10000]) {
    const snapshot = await fixture.step(kernel);
    assert.equal(snapshot.retryNotBefore - fixture.clock(), delay);
    fixture.advance(delay);
  }
  assert.equal((await fixture.step(kernel)).reason, 'provider_unavailable');
  assert.equal(fixture.requests.length, 8);
});

test('an explicit zero disables automatic 429 retries under the official policy', async t => {
  const fixture = await setup(t, () => ({ status: 429 }), { maxModelCalls: null }, { maxProviderRetries: 0 });
  const { kernel } = fixture.open();
  kernel.start(identity, configure({ ...fixture.config, ...official }));
  assert.equal((await fixture.step(kernel)).phase, 'paused');
  assert.equal(fixture.requests.length, 1);
});

test('context compaction recovers from the same thirty-second limit without rerunning its preceding command', async t => {
  let executions = 0;
  const countText = text => Math.ceil(text.length / 4);
  const fixture = await setup(t, attempt => attempt === 1 ? commandResponse
    : fixture.clock() < 40_000 ? { status: 429 } : finalResponse('The command has already run.'),
  { maxModelCalls: null, maxWallMs: null }, { contextWindow: 2400 }, {
    configuration: {
      tools: [command],
      contextPolicy: {
        tokenizerId: 'fixture-counter', tokenizerDigest: 'fixture-count/v1', enabled: true,
        triggerRatio: .72, targetRatio: .45, summaryMaxTokens: 80, maxCompactions: null,
        maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2,
      },
    },
    ports: {
      tools: { execute: async () => { executions++; return { status: 'ok', content: 'Observed '.repeat(1300) }; } },
      context: { tokens: {
        tokenizerId: 'fixture-counter', tokenizerDigest: 'fixture-count/v1',
        countRequest: async ({ messages, tools }) => countText(canonical({ messages, tools })),
        countText: async ({ text }) => countText(text),
      } },
    },
  });
  const { kernel, store } = fixture.open();
  kernel.start(identity, shortRetryConfiguration(fixture));
  for (const [index, delay] of [2000, 4000, 8000, 10000, 10000].entries()) {
    const waiting = await fixture.step(kernel);
    assert.equal(waiting.phase, 'compacting', waiting.reason);
    assert.equal(waiting.retryNotBefore - fixture.clock(), delay);
    const event = store.load(identity.scope, identity.runId).events.findLast(event => event.kind === 'model.retry_scheduled');
    const projected = projectEngineEvent(event);
    assert.equal(projected.purpose, 'compaction');
    assert.equal(projected.attempt, index + 1);
    fixture.advance(delay);
  }
  const done = await fixture.step(kernel);
  assert.equal(done.phase, 'completed', done.reason);
  assert.ok(done.contextState.compactions > 0);
  assert.equal(executions, 1);
  assert.equal(fixture.requestTimes[6], 44_000);
});

for (const [format, maxRateLimitRetries] of [['seconds', 0], ['http-date', 10]]) {
  test(`official 429 preserves the ${format} Retry-After through resume and cold reopen`, async t => {
    const header = format === 'seconds' ? '90' : new Date(Date.now() + 92_000).toUTCString();
    const fixture = await setup(t, attempt => attempt === 1 ? { status: 429, headers: { 'retry-after': header } } : finalResponse('Done'),
      { maxWallMs: 1000 }, { maxProviderRetries: 3, maxRateLimitRetries });
    let { kernel, store } = fixture.open();
    kernel.start(identity, configure({ ...fixture.config, ...official }));
    const paused = await fixture.step(kernel);
    assert.equal(paused.reason, 'provider_unavailable');
    assert.ok(paused.retryNotBefore - fixture.clock() >= 90_000);
    store.close();
    ({ kernel } = fixture.open());
    kernel.submit(identity.scope, identity.runId, { commandId: 'resume', kind: 'resume', payload: {} });
    assert.equal((await fixture.step(kernel)).phase, 'paused', 'remaining wall allowance still cannot fit the wait');
    fixture.advance(paused.retryNotBefore - fixture.clock() - 1);
    await fixture.step(kernel);
    assert.equal(fixture.requests.length, 1);
    fixture.advance(1);
    kernel.submit(identity.scope, identity.runId, { commandId: 'resume-when-ready', kind: 'resume', payload: {} });
    assert.equal((await fixture.step(kernel)).phase, 'completed');
    assert.equal(fixture.requests.length, 2);
  });
}
