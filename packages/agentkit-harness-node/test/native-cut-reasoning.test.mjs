import test from 'node:test';
import assert from 'node:assert/strict';
import { routingCutReasoning } from '../../agentkit-harness-core/dist/execution-routing-takeover.mjs';
import { openAIReplayFields, profileFingerprint } from '../src/native/model-replay.mjs';
import { emptyUsage } from '@kingsoftcloud/agentkit-harness-core';

// The reasoning the host hands back to a takeover model after it ended a response at the time for a
// first action travels as the provider's own replay of an assistant message. The adapter passes a replay
// to the provider only when it is bound to the profile of the request exactly as the adapter binds one.
test('the reasoning of an ended response is bound to the profile the way the adapter binds a replay', () => {
  const profile = { profileId: 'glm', profileVersion: '5.4-2', compatibilityDigest: 'sha256:compat', providerReplayMode: 'reasoning_content' };
  const message = routingCutReasoning('The failing case is the empty fragment. ', profile);
  assert.equal(message.role, 'assistant');
  assert.equal(message.kind, 'routing_cut_reasoning');
  assert.equal(message.providerReplay.profileFingerprint, profileFingerprint(profile));
  assert.deepEqual(openAIReplayFields(message, profile), { reasoning_content: 'The failing case is the empty fragment. ' });
  // Another profile never receives it, and a provider that takes no reasoning gets no message.
  assert.deepEqual(openAIReplayFields(message, { ...profile, profileId: 'kimi' }), {});
  assert.equal(routingCutReasoning('reasoning', { ...profile, providerReplayMode: 'none' }), undefined);
  assert.equal(routingCutReasoning('  \n ', profile), undefined);
  assert.equal(emptyUsage().modelCalls, 0);
});
