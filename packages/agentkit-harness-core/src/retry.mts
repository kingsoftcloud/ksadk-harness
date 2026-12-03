import type { ModelResult, RunConfiguration } from './contracts.mjs';
import { invariant } from './values.mjs';

/** All transient provider failures spend one shared allowance. An opted-in
 * rate-limit budget also tracks 429s separately from other provider failures. */
export function providerRetryBudget(result: ModelResult, attempts: number, priorRateLimits: number, config: RunConfiguration) {
  const maxProviderRetries = config.profile.maxProviderRetries;
  if (config.rateLimitRetryPolicy == null) {
    return { exhausted: attempts > maxProviderRetries, delayAttempt: attempts };
  }
  const rateLimited = result.failureKind === 'rate_limit';
  const rateLimitErrors = priorRateLimits + Number(rateLimited);
  const otherErrors = attempts - rateLimitErrors;
  const maxRateLimitRetries = maxProviderRetries === 0 ? 0 : config.profile.maxRateLimitRetries ?? maxProviderRetries;
  return {
    exhausted: attempts > Math.max(maxProviderRetries, maxRateLimitRetries)
      || rateLimitErrors > maxRateLimitRetries || otherErrors > maxProviderRetries,
    delayAttempt: rateLimited ? rateLimitErrors : otherErrors,
    rateLimitErrors,
  };
}

/** Resolve once per committed retry. Explicit provider waits are never jittered. */
export function retryDelay(result: ModelResult, attempts: number, config: RunConfiguration, random: number): number {
  if (!['provider_retryable_error', 'empty_response', 'malformed_tool_call'].includes(result.kind)) return 0;
  invariant(Number.isSafeInteger(attempts) && attempts > 0, 'invalid_retry_counter');
  invariant(Number.isFinite(random) && random >= 0 && random <= 1, 'invalid_random_source');
  const retryAfter = result.retryAfterMs;
  if (retryAfter !== undefined) {
    invariant(Number.isFinite(retryAfter) && retryAfter >= 0, 'invalid_retry_after');
  }
  if (result.kind === 'provider_retryable_error' && result.failureKind === 'rate_limit'
    && config.rateLimitRetryPolicy != null) {
    const tokenWindow = config.rateLimitRetryPolicy === 'short-exponential/v2' && retryAfter === undefined
      && result.failureDiagnostic?.gateway?.rateLimitUnit === 'tokens_per_minute';
    // Probe short throttles as before. After two unsuccessful probes, skip
    // the early retries and sample the remainder of the quota minute.
    if (tokenWindow && attempts >= 3) return (attempts === 3 ? 18000 : 12000) + 1000 * random;
    const floor = 1000 * Math.min(10, 2 ** Math.min(attempts, 4));
    return retryAfter === undefined ? floor + floor * 0.25 * random : Math.max(floor, retryAfter);
  }
  const profile = config.profile, cap = Math.min(profile.retryMaxDelayMs, 60_000);
  let floor = profile.retryInitialDelayMs;
  for (let index = 1; index < Math.min(attempts, 129); index++) {
    floor = Math.min(cap, floor * profile.retryBackoffMultiplier);
    if (floor >= cap) break;
  }
  if (retryAfter !== undefined) {
    // The provider's wait is a lower bound. The local cap applies only to
    // our own backoff. A run deadline may end the wait, but cannot send early.
    return Math.max(floor, retryAfter);
  }
  const limit = result.failureKind === 'rate_limit' ? 300_000 : cap;
  if (result.failureKind === 'rate_limit') floor = Math.max(floor, profile.rateLimitCooldownMs);
  return floor <= 0 || floor >= limit ? floor : Math.min(limit, floor + floor * 0.25 * random);
}

export function retryDeadline(now: number, delay: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, now + delay);
}

export function providerRetryDeadline(result: ModelResult, now: number, config?: RunConfiguration, delay?: number): number | undefined {
  if (result.kind === 'provider_retryable_error' && result.failureKind === 'rate_limit'
    && config?.rateLimitRetryPolicy != null && delay !== undefined) return retryDeadline(now, delay);
  return result.kind === 'provider_retryable_error' && result.retryAfterMs !== undefined
    ? retryDeadline(now, result.retryAfterMs) : undefined;
}
