import type { EffectIntent, Message, ModelResult, RunCommand, RunConfiguration, RunSnapshot } from './contracts.mjs';
import { invariant } from './values.mjs';

export function guidanceCanReplaceModel(snapshot: RunSnapshot, pending: EffectIntent | null): boolean {
  return snapshot.phase === 'requesting_model' && pending?.kind === 'model' && pending.status === 'prepared'
    && pending.operationKey === snapshot.pendingIntent && pending.payload.purpose === undefined;
}

export function guidanceCanInterruptModel(snapshot: RunSnapshot, config: RunConfiguration, pending: EffectIntent): boolean {
  return config.guidancePolicy === 'boundary-guide/v1' && config.modelRecoveryPolicy === 'pure-inference/v1'
    && pending.status === 'running' && !pending.payload.finalizationOnly
    && guidanceCanReplaceModel(snapshot, { ...pending, status: 'prepared' });
}

const MAX_GUIDANCE_BATCH = 8;
const MAX_GUIDANCE_CHARS = 32768;

function canAppendGuidance(snapshot: RunSnapshot, command: RunCommand): boolean {
  const active = snapshot.pendingGuidanceIds ?? [];
  if (!active.length) return true;
  if (command.payload.coalesce !== true || active.length >= MAX_GUIDANCE_BATCH || typeof command.payload.text !== 'string') return false;
  const ids = new Set(active);
  const size = snapshot.messages.reduce((total, message) => total
    + (!message.history && message.kind === 'guidance' && message.inputId && ids.has(message.inputId) ? message.content.length : 0), 0);
  return size + command.payload.text.length <= MAX_GUIDANCE_CHARS;
}

/** A model request that has not been claimed is still a safe boundary. */
export function guidanceRunnable(snapshot: RunSnapshot, command: RunCommand, config: RunConfiguration, pending: EffectIntent | null = null): boolean {
  if (command.kind !== 'guide' || config.guidancePolicy !== 'boundary-guide/v1') return true;
  if (snapshot.pendingIntent === null && snapshot.phase === 'finalizing') return true;
  if (snapshot.pendingTools.length || !canAppendGuidance(snapshot, command)) return false;
  return guidanceCanReplaceModel(snapshot, pending) || snapshot.pendingIntent === null
    && ['created', 'preparing_context', 'verifying'].includes(snapshot.phase);
}

export function guidanceReason(snapshot: RunSnapshot, command: RunCommand, config: RunConfiguration, pending: EffectIntent | null): string {
  if (typeof command.payload.text !== 'string' || !command.payload.text.trim() || command.payload.text.length > MAX_GUIDANCE_CHARS
    || !Number.isSafeInteger(command.payload.expectedGoalRevision) || Number(command.payload.expectedGoalRevision) < 0)
    return 'invalid_guidance';
  if (command.payload.expectedGoalRevision !== snapshot.goalRevision) return 'stale_goal_revision';
  if (snapshot.pendingGuidanceIds?.length && (snapshot.phase === 'finalizing' || !canAppendGuidance(snapshot, command)))
    return 'guidance_previous_unconsumed';
  if (['effect_outcome_unknown', 'recovery_retry_exhausted', 'browser_session_unavailable'].includes(snapshot.reason ?? '')) return 'recovery_required';
  if (snapshot.pendingTools.length) return 'guidance_not_at_boundary';
  return guidanceRunnable(snapshot, command, config, pending) ? 'applied' : 'guidance_not_at_boundary';
}

export function effectiveGuidanceResponse(result: ModelResult): boolean {
  return ['tool_calls', 'final_candidate', 'output_limit'].includes(result.kind)
    && (result.toolCalls.length > 0 || !!result.text.trim());
}

/** A pending requirement must survive even a Host context projection. */
export function assertGuidanceRetained(snapshot: RunSnapshot, messages: Message[]): void {
  for (const inputId of snapshot.pendingGuidanceIds ?? []) {
    const source = snapshot.messages.find(message => message.kind === 'guidance' && message.inputId === inputId && !message.history);
    invariant(source && messages.some(message => message.role === 'user' && message.kind === source.kind
      && message.inputId === inputId && message.inputGoalRevision === source.inputGoalRevision
      && message.content === source.content), 'context_guidance_missing');
  }
}
