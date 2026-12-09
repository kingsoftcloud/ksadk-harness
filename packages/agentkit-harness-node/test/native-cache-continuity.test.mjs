import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRunStore, NativeKernel, emptyUsage, validateContextMessages } from '../../agentkit-harness-core/dist/index.mjs';
import { fixture, digest, scope, tool } from '../../agentkit-harness-core/test/fixtures.mjs';
import { buildOpenAIRequest } from '../src/native/model-openai-chat.mjs';
import { buildResponsesRequest } from '../src/native/model-responses.mjs';
import { buildAnthropicRequest } from '../src/native/model-anthropic.mjs';
import { parseOpenAIUsage } from '../src/native/model-normalize.mjs';

const protocolBuilders = {
  'openai-chat': buildOpenAIRequest,
  'openai-responses': buildResponsesRequest,
  'anthropic-messages': buildAnthropicRequest,
};
const observation = 'execution_continuity_state';
const steering = 'Please keep the previous result and read the second fixture.';
const configOptions = protocol => ({
  instructions: 'Fixed host instructions.',
  tools: [tool()],
  guidancePolicy: 'boundary-guide/v1',
  contextPolicy: { tokenizerId: 'cache-test', tokenizerDigest: 'cache-test/v1', enabled: false,
    triggerRatio: .72, targetRatio: .45, summaryMaxTokens: 80, maxCompactions: null,
    maxCompactionsWithoutProgress: 4, minModelTurnsBetween: 2, maxSummaryRetries: 2,
    ...(protocol === 'openai-chat' ? { continuityPlacement: 'split-after-history/v1' } : {}),
  },
  profile: { ...fixture().config.profile, providerFamily: protocol, contextWindow: 32000, maxOutputTokens: 128 },
});

function wireHistory(payload, protocol) {
  if (protocol === 'openai-responses') return payload.input;
  if (protocol !== 'anthropic-messages') return payload.messages;
  // Messages coalesces adjacent user blocks, including tool results followed
  // by steering. Compare the blocks in order within their actual wire roles.
  return payload.messages.flatMap(({ role, content }) =>
    (Array.isArray(content) ? content : [content]).map(block => ({ role, block })));
}

for (const [protocol, build] of Object.entries(protocolBuilders)) {
  test(`${protocol}: task requests extend the last wire prompt across tool batches, steering and delivery`, async () => {
    const { config, snapshot } = fixture(configOptions(protocol));
    const store = new MemoryRunStore();
    const binding = { protocol, model: 'test-model', baseUrl: 'https://example.invalid/v1', apiKey: 'fixture' };
    const requests = [], counted = [];
    let executed = 0;
    const kernel = new NativeKernel({ owner: 'cache-test', store, digest, ports: {
      context: { tokens: { tokenizerId: 'cache-test', tokenizerDigest: 'cache-test/v1',
        countText: async ({ text }) => text.length,
        countRequest: async request => { counted.push(request.messages); return JSON.stringify(request.messages).length; },
      } },
      workspace: { observe: async () => ({ status: 'ok', revision: executed ? 'revision-2' : 'revision-1',
        changedPaths: executed ? ['fixture.txt'] : [] }) },
      model: { generate: async request => {
        requests.push(request);
        if (requests.length === 3) return { kind: 'final_candidate', text: 'Finished', toolCalls: [], usage: emptyUsage() };
        return { kind: 'tool_calls', text: '', toolCalls: [{ callId: `read-${requests.length}`, name: 'read', arguments: {} }], usage: emptyUsage() };
      } },
      tools: { execute: async () => {
        if (++executed === 1) kernel.submit(scope, 'run', { commandId: 'steering', kind: 'guide', payload: { text: steering, expectedGoalRevision: 0 } });
        return { status: 'ok', content: `Echo ${executed}` };
      } },
    } });
    kernel.start(snapshot, config);
    const finished = await kernel.runUntilIdle(scope, 'run');
    assert.equal(finished.phase, 'completed');
    assert.equal(executed, 2);
    assert.equal(requests.length, 3);
    assert.ok(requests[1].messages.some(message => message.content === steering));
    const facts = requests.map(request => request.messages.filter(message => message.kind === observation));
    assert.deepEqual(facts.map(frames => frames.length), [1, 2, 2]);
    assert.deepEqual(facts[0], facts[1].slice(0, 1));
    assert.deepEqual(facts[1], facts[2]);
    assert.deepEqual(facts[2].map(frame => JSON.parse(frame.content).workspaceRevision), ['revision-1', 'revision-2']);
    const body = requests.map(request => {
      assert.ok(counted.some(messages => digest(messages) === digest(request.messages)));
      validateContextMessages(request.messages);
      for (const frame of request.messages.filter(message => message.kind === observation)) {
        assert.equal(frame.role, 'user');
        assert.equal(Object.hasOwn(JSON.parse(frame.content), 'usage'), false);
      }
      return JSON.parse(build(binding, request).body);
    });
    for (let index = 1; index < body.length; index++) {
      const previous = body[index - 1], current = body[index];
      assert.deepEqual(current.tools, previous.tools);
      assert.equal(current.system, previous.system);
      assert.equal(current.instructions, previous.instructions);
      const history = wireHistory(previous, protocol);
      assert.deepEqual(wireHistory(current, protocol).slice(0, history.length), history);
    }
  });
}

// The engine entry journals each Host snapshot as a user frame and sends only the
// latest one. With the frame placement switch on, the frame closes the request, so a
// new snapshot changes only the end.
for (const [protocol, build] of Object.entries(protocolBuilders)) {
  test(`${protocol}: with the switch on, a new Host snapshot changes only the end of a request that keeps the latest frame`, async () => {
    const options = configOptions(protocol);
    const { config, snapshot } = fixture({ ...options,
      // The engine entry pairs the journaled frames with the readable-evidence surface.
      modelSurface: { contract: 'bound-model-surface/v1', verificationProjection: 'readable-evidence/v1',
        environment: { workspaceRoot: '/workspace', cwd: '/workspace', platform: 'fixture', date: '2026-01-01',
          commandBackend: 'none', supportsImages: false } },
      contextPolicy: { ...options.contextPolicy, continuityProjection: 'decision-input/v2',
        continuityFramePlacement: 'after-history/v1' } });
    const store = new MemoryRunStore();
    const binding = { protocol, model: 'test-model', baseUrl: 'https://example.invalid/v1', apiKey: 'fixture' };
    const requests = [];
    let executed = 0;
    const kernel = new NativeKernel({ owner: 'cache-test', store, digest, ports: {
      context: { tokens: { tokenizerId: 'cache-test', tokenizerDigest: 'cache-test/v1',
        countText: async ({ text }) => text.length,
        countRequest: async request => JSON.stringify(request.messages).length } },
      workspace: { observe: async () => ({ status: 'ok', revision: executed ? 'revision-2' : 'revision-1',
        changedPaths: executed ? ['fixture.txt'] : [] }) },
      model: { generate: async request => {
        requests.push(request);
        if (requests.length === 3) return { kind: 'final_candidate', text: 'Finished', toolCalls: [], usage: emptyUsage() };
        return { kind: 'tool_calls', text: '', toolCalls: [{ callId: `read-${requests.length}`, name: 'read', arguments: {} }], usage: emptyUsage() };
      } },
      tools: { execute: async () => { executed++; return { status: 'ok', content: `Echo ${executed}` }; } },
    } });
    kernel.start(snapshot, config);
    assert.equal((await kernel.runUntilIdle(scope, 'run')).phase, 'completed');
    assert.equal(requests.length, 3);
    const frames = requests.map(request => request.messages.filter(message => message.kind === observation));
    assert.deepEqual(frames.map(items => items.length), [1, 1, 1]);
    assert.deepEqual(frames.map(items => JSON.parse(items[0].content).workspaceRevision), ['revision-1', 'revision-2', 'revision-2']);
    assert.deepEqual(frames[1], frames[2]);
    for (const request of requests) {
      assert.equal(request.messages.at(-1).kind, observation);
      validateContextMessages(request.messages);
    }
    const body = requests.map(request => JSON.parse(build(binding, request).body));
    for (let index = 1; index < body.length; index++) {
      const previous = wireHistory(body[index - 1], protocol), current = wireHistory(body[index], protocol);
      assert.deepEqual(current.tools, previous.tools);
      assert.equal(current.system, previous.system);
      assert.match(JSON.stringify(previous.at(-1)), /revision-\d/);
      // Everything sent before the snapshot is sent again, unchanged and in the same order.
      assert.deepEqual(current.slice(0, previous.length - 1), previous.slice(0, -1));
      assert.ok(current.length > previous.length);
    }
  });
}

test('compatible Chat usage preserves cache hits, explicit zero and a missing metric separately', () => {
  const base = { prompt_tokens: 42, completion_tokens: 1 };
  assert.equal(parseOpenAIUsage(base).cachedInputTokens, undefined);
  assert.equal(parseOpenAIUsage({ ...base, prompt_cache_hit_tokens: 0 }).cachedInputTokens, 0);
  assert.equal(parseOpenAIUsage({ ...base, prompt_cache_hit_tokens: 10 }).cachedInputTokens, 10);
  assert.equal(parseOpenAIUsage({ ...base, prompt_cache_hit_tokens: 10, prompt_tokens_details: { cached_tokens: 20 } }).cachedInputTokens, 20);
});
