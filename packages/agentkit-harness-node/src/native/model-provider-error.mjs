// Shared OpenAI-compatible provider error classification for JSON and SSE.
// HTTP transport status is handled separately. Never infer retries from raw
// messages or retain provider bytes; unknown/malformed envelopes fail closed.
import { createHash } from 'node:crypto';
import { canonical, MODEL_PROVIDER_ERROR_CODES, MODEL_PROVIDER_ERROR_TYPES } from '@kingsoftcloud/agentkit-harness-core';
const RETRYABLE_ERROR_CODES = new Set([
  'rate_limit_error', 'rate_limit_exceeded', 'overloaded_error', 'server_error',
  'api_error', 'service_unavailable_error', 'server_is_overloaded', 'timeout_error',
  'MODEL_PROVIDER_RATE_LIMIT', 'MODEL_PROVIDER_UNAVAILABLE',
]);
const QUOTA_ERROR_CODES = new Set(['insufficient_quota', 'billing_error', 'MODEL_PROVIDER_QUOTA_EXHAUSTED']);
export const isProviderQuotaError = error => QUOTA_ERROR_CODES.has(error?.code) || QUOTA_ERROR_CODES.has(error?.type);

const TERMINAL_ERROR_CODES = new Set([
  'invalid_request_error', 'invalid_api_key', 'authentication_error',
  'permission_error', 'not_found_error', 'request_too_large', 'billing_error',
  'insufficient_quota', 'MODEL_PROVIDER_AUTHENTICATION', 'MODEL_PROVIDER_PERMISSION',
  'MODEL_PROVIDER_INVALID_REQUEST', 'MODEL_PROVIDER_NOT_FOUND',
  'MODEL_PROVIDER_QUOTA_EXHAUSTED',
]);

export function classifyOpenAIProviderError(error) {
  const decision = classifyError(error);
  // Classification and evidence are separate: evidence never authorizes a retry.
  // Unknown message/code/type bytes remain outside the durable result. Their
  // fingerprint supports grouping repeated failures without copying credentials.
  let fingerprint;
  try { fingerprint = `sha256:${createHash('sha256').update(canonical(error)).digest('hex')}`; }
  catch { return decision; }
  const object = error && typeof error === 'object' && !Array.isArray(error) ? error : {};
  return { ...decision, diagnostic: { category: decision.failureKind, fingerprint,
    ...(MODEL_PROVIDER_ERROR_CODES.includes(object.code) ? { code: object.code } : {}),
    ...(MODEL_PROVIDER_ERROR_TYPES.includes(object.type) ? { type: object.type } : {}),
    ...(Number.isInteger(object.code) && object.code >= 400 && object.code <= 599 ? { status: object.code } : {}),
  } };
}

function classifyError(error) {
  const invalid = { kind: 'provider_terminal_error', failureKind: 'invalid_response' };
  if (!error || typeof error !== 'object' || Array.isArray(error)) return invalid;
  if (error.type != null && typeof error.type !== 'string') return invalid;
  // vLLM ErrorInfo encodes the HTTP rejection status in error.code even
  // when the response headers have already committed HTTP 200 for SSE.
  // https://docs.vllm.ai/en/v0.16.0/api/vllm/entrypoints/openai/engine/serving/
  const status = typeof error.code === 'number' ? error.code : null;
  if (status != null && (!Number.isInteger(status) || status < 400 || status > 599)) return invalid;
  const codes = [status == null ? error.code : null, error.type].filter(value => value != null);
  if (codes.some(value => typeof value !== 'string')) return invalid;
  // A permanent quota/auth/request failure must never be retried just because
  // a generic outer type also says rate_limit_error or server_error.
  if (codes.some(value => TERMINAL_ERROR_CODES.has(value))) {
    return { kind: 'provider_terminal_error', failureKind: 'client_error' };
  }
  if (status != null) {
    if (status === 408) return { kind: 'provider_retryable_error', failureKind: 'request_timeout' };
    if (status === 429) return { kind: 'provider_retryable_error', failureKind: 'rate_limit' };
    return { kind: status >= 500 ? 'provider_retryable_error' : 'provider_terminal_error',
      failureKind: status >= 500 ? 'server_error' : 'client_error' };
  }
  const code = codes.find(value => RETRYABLE_ERROR_CODES.has(value));
  if (code) return { kind: 'provider_retryable_error',
    failureKind: ['rate_limit_error', 'rate_limit_exceeded', 'MODEL_PROVIDER_RATE_LIMIT'].includes(code) ? 'rate_limit'
      : code === 'timeout_error' ? 'request_timeout' : 'server_error' };
  return invalid;
}
