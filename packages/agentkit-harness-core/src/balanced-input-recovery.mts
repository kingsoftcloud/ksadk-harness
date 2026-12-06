import type { ModelRequest, ModelResult, RunConfiguration, RunSnapshot, ToolDefinition } from './contracts.mjs';
import { workspaceReceiptRepairPending } from './verification.mjs';
import { responseContinuationPending } from './response-continuation.mjs';
import { unsettledChildren } from './child-runtime.mjs';

function recoveryPath(snapshot: RunSnapshot, config: RunConfiguration): string | undefined {
  const path = config.hostVerification?.workspaceScopePath;
  if (config.profile.scopedDraftActionPolicy !== 'required-tool/v1' || config.childOwnerBinding
    || !config.contextPolicy?.enabled || !path || snapshot.workspaceObservationStatus !== 'captured'
    || snapshot.workspaceDirtySinceCheckpoint || snapshot.planMode?.active
    || snapshot.pendingGuidanceIds?.length || snapshot.queuedGuidance.length
    || snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId || snapshot.executionRoutingTakeover?.pending
    || snapshot.browserSessionRefs?.length || snapshot.browserReobservationRefs?.length
    || snapshot.backgroundCommands.some(command => !command.notified) || unsettledChildren(snapshot).length
    || responseContinuationPending(snapshot, config) || !workspaceReceiptRepairPending(snapshot, config)) return undefined;
  return path;
}

function recoveryForRevision(snapshot: RunSnapshot, digest: (value: unknown) => string) {
  const revision = snapshot.workspaceRevision!;
  return { goalRevision: snapshot.goalRevision, revision,
    sourceCallId: 'balanced-recovery-source-' + digest([snapshot.runId, snapshot.goalRevision, revision]).slice(0, 24) };
}

export function beginBalancedInputRecovery(snapshot: RunSnapshot, config: RunConfiguration, result: ModelResult,
  digest: (value: unknown) => string): RunSnapshot['context'] | undefined {
  const counted = snapshot.preparedContext?.admission?.countedInputTokens;
  const throttle = result.failureDiagnostic?.gateway;
  if (result.kind !== 'provider_retryable_error' || result.failureKind !== 'rate_limit'
    || (throttle?.type !== 'IPM Ratelimit' && throttle?.rateLimitUnit !== 'tokens_per_minute') || !counted
    || balancedInputRecovery(snapshot, config) || !recoveryPath(snapshot, config)) return undefined;
  return { ...snapshot.context, balancedInputRecovery: { ...recoveryForRevision(snapshot, digest),
    modelCallsBeforeRepair: snapshot.usage.modelCalls } };
}

function recordedRecovery(snapshot: RunSnapshot) {
  const current = snapshot.context.balancedInputRecovery;
  return current && typeof current === 'object' && !Array.isArray(current) && current.goalRevision === snapshot.goalRevision
    ? current : undefined;
}

export function balancedInputRecovery(snapshot: RunSnapshot, config: RunConfiguration) {
  const path = recoveryPath(snapshot, config), current = recordedRecovery(snapshot);
  if (!path || !current || current.revision !== snapshot.workspaceRevision || typeof current.sourceCallId !== 'string')
    return undefined;
  return { path, sourceCallId: current.sourceCallId, modelCallsBeforeRepair: current.modelCallsBeforeRepair };
}

export function confirmedBalancedInputRecovery(snapshot: RunSnapshot, config: RunConfiguration) {
  const recovery = balancedInputRecovery(snapshot, config), current = recordedRecovery(snapshot);
  if (!recovery || !current) return undefined;
  return { ...current, confirmedPath: recovery.path, profileId: config.profile.profileId,
    compatibilityDigest: config.profile.compatibilityDigest };
}

/** If an automatic repair produced only a truncated draft, focus the first
 * request on the next verified failing revision. This allowance is per goal. */
export function markBalancedDraftFollowup(snapshot: RunSnapshot, config: RunConfiguration): RunSnapshot['context'] | undefined {
  const recovery = balancedInputRecovery(snapshot, config);
  const current = recordedRecovery(snapshot);
  if (!recovery || !current || !snapshot.preparedContext?.balancedRepair
    || recovery.modelCallsBeforeRepair === snapshot.usage.modelCalls - 1
    || snapshot.context.balancedDraftFollowupGoalRevision === snapshot.goalRevision) return undefined;
  return { ...snapshot.context, balancedDraftFollowupGoalRevision: snapshot.goalRevision,
    balancedInputRecovery: { ...current, focusNextFailedRevision: true } };
}

/** A fresh failed check needs a fresh source view and a new tool admission. */
export function advanceBalancedInputRecovery(snapshot: RunSnapshot, config: RunConfiguration,
  digest: (value: unknown) => string): RunSnapshot['context'] | undefined {
  const path = recoveryPath(snapshot, config), current = recordedRecovery(snapshot);
  if (!path || !current || current.revision === snapshot.workspaceRevision || current.confirmedPath !== path
    || current.profileId !== config.profile.profileId || current.compatibilityDigest !== config.profile.compatibilityDigest)
    return undefined;
  return { ...snapshot.context, balancedInputRecovery: {
    ...recoveryForRevision(snapshot, digest),
    ...(current.focusNextFailedRevision === true ? { modelCallsBeforeRepair: snapshot.usage.modelCalls } : {}),
  } };
}

/** Spend at most one model call on a specific edit using the confirmed source and check.
 * Keep the ordinary tool catalog so a provider rejection can fall back to auto. */
export function balancedRepairToolChoice(snapshot: RunSnapshot, config: RunConfiguration,
  tools: ToolDefinition[]): ModelRequest['toolChoice'] {
  if (!snapshot.preparedContext?.balancedRepair || config.profile.providerFamily !== 'openai-chat') return undefined;
  const repair = balancedInputRecovery(snapshot, config);
  if (!repair || repair.modelCallsBeforeRepair !== snapshot.usage.modelCalls) return undefined;
  return scopedEditToolChoice(repair.path, tools);
}

export function scopedEditToolChoice(target: string, tools: ToolDefinition[]): ModelRequest['toolChoice'] {
  const edit = tools.find(tool => tool.name === 'edit_workspace_file' && !tool.readOnly);
  const properties = edit?.parameters.properties;
  const path = properties && typeof properties === 'object' && !Array.isArray(properties) ? properties.path : undefined;
  const paths = path && typeof path === 'object' && !Array.isArray(path) ? path.enum : undefined;
  return Array.isArray(paths) && paths.length === 1 && paths[0] === target
    ? { type: 'function', function: { name: 'edit_workspace_file' } } : undefined;
}
