import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { retryDelay, emptyUsage } from '../dist/index.mjs';
import { fixture } from './fixtures.mjs';

test('retry timing matches the captured Python floor, explicit server wait and rate-limit semantics', () => {
  const oracle = JSON.parse(readFileSync(new URL('../../../tests/fixtures/native-reference.json', import.meta.url)))
    .scenarios.find(scenario => scenario.id === 'retry_delay_pure').normalized_output;
  const { config } = fixture();
  Object.assign(config.profile, { retryInitialDelayMs: 1000, retryMaxDelayMs: 8000,
    retryBackoffMultiplier: 2, rateLimitCooldownMs: 5000 });
  const response = { kind: 'provider_retryable_error', text: '', toolCalls: [], usage: emptyUsage(), failureKind: 'rate_limit' };
  assert.equal(retryDelay(response, 1, config, 0.5) / 1000, oracle.rate_limit_with_cooldown);
  assert.equal(retryDelay({ ...response, retryAfterMs: 12000 }, 1, config, 1) / 1000, oracle.explicit_server_wait_preserved);
  assert.equal(retryDelay({ ...response, kind: 'final_candidate' }, 1, config, 1), oracle.non_retryable_delay);
  const regular = { ...response, failureKind: 'transport' };
  assert.equal(retryDelay(regular, 2, config, 0), 2000);
  assert.equal(retryDelay(regular, 2, config, 1), 2500);
  assert.equal(retryDelay(regular, 2, config, 0.5), 2250);
  assert.equal(retryDelay(regular, Number.MAX_SAFE_INTEGER, config, 1), 8000);
  assert.equal(retryDelay({ ...regular, retryAfterMs: 3000 }, 1, config, 0.9), 3000);
  assert.equal(retryDelay({ ...response, retryAfterMs: 600_000 }, 1, config, 0.9), 600_000);
  assert.equal(retryDelay({ ...regular, retryAfterMs: 120_000 }, 1, config, 0.9), 120_000);
});

test('the short rate-limit schedule adds bounded jitter and honors the upstream minimum', () => {
  const { config } = fixture({ rateLimitRetryPolicy: 'short-exponential/v1' });
  const limited = { kind: 'provider_retryable_error', text: '', toolCalls: [], usage: emptyUsage(), failureKind: 'rate_limit' };
  assert.deepEqual([1, 2, 3, 4, 10].map(attempt => retryDelay(limited, attempt, config, 1)), [2500, 5000, 10000, 12500, 12500]);
  assert.equal(retryDelay({ ...limited, retryAfterMs: 500 }, 3, config, 1), 8000);
  assert.equal(retryDelay({ ...limited, retryAfterMs: 901_000 }, 10, config, 1), 901_000);
});

test('reported minute token quota backs off after two probes while honoring an explicit provider wait', () => {
  const { config } = fixture({ rateLimitRetryPolicy: 'short-exponential/v2' });
  const limited = { kind: 'provider_retryable_error', failureKind: 'rate_limit', text: '', toolCalls: [], usage: emptyUsage(),
    failureDiagnostic: { contract: 'model-failure-diagnostic/v5', phase: 'http-error', protocol: 'openai-chat',
      code: 'http_rate_limit', httpStatus: 429, gateway: { rateLimitUnit: 'tokens_per_minute' } } };
  assert.deepEqual([1, 2, 3, 4, 10].map(attempt => retryDelay(limited, attempt, config, 0)), [2000, 4000, 18000, 12000, 12000]);
  assert.equal(retryDelay({ ...limited, retryAfterMs: 60000 }, 3, config, 1), 60000);
  assert.equal(retryDelay({ ...limited, retryAfterMs: 500 }, 3, config, 1), 8000);
  assert.equal(retryDelay({ ...limited, failureDiagnostic: undefined }, 3, config, 0), 8000);
  const oldConfig = { ...config, rateLimitRetryPolicy: 'short-exponential/v1' };
  assert.equal(retryDelay(limited, 3, oldConfig, 0), 8000);
  const simulate = policy => {
    let elapsed = 0, attempt = 0;
    while (elapsed < 47000) elapsed += retryDelay(limited, ++attempt, policy, 0);
    return { attempt, elapsed };
  };
  assert.deepEqual(simulate(oldConfig), { attempt: 7, elapsed: 54000 });
  assert.deepEqual(simulate(config), { attempt: 5, elapsed: 48000 });
});
