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

export function beginBalancedInputRecovery(snapshot: RunSnapshot, config: RunConfiguration, result: ModelResult,
  digest: (value: unknown) => string): RunSnapshot['context'] | undefined {
  const counted = snapshot.preparedContext?.admission?.countedInputTokens;
  if (result.kind !== 'provider_retryable_error' || result.failureKind !== 'rate_limit'
    || result.failureDiagnostic?.gateway?.type !== 'IPM Ratelimit' || !counted
    || balancedInputRecovery(snapshot, config) || !recoveryPath(snapshot, config)) return undefined;
  const revision = snapshot.workspaceRevision!;
  const sourceCallId = 'balanced-recovery-source-' + digest([snapshot.runId, snapshot.goalRevision, revision]).slice(0, 24);
  return { ...snapshot.context, balancedInputRecovery: { goalRevision: snapshot.goalRevision, revision, sourceCallId,
    modelCallsBeforeRepair: snapshot.usage.modelCalls } };
}

export function balancedInputRecovery(snapshot: RunSnapshot, config: RunConfiguration) {
  const path = recoveryPath(snapshot, config);
  const current = snapshot.context.balancedInputRecovery;
  if (!path || !current || typeof current !== 'object' || Array.isArray(current)
    || current.goalRevision !== snapshot.goalRevision || current.revision !== snapshot.workspaceRevision
    || typeof current.sourceCallId !== 'string') return undefined;
  return { path, sourceCallId: current.sourceCallId, modelCallsBeforeRepair: current.modelCallsBeforeRepair };
}

/** Spend at most one model call on a specific edit using the confirmed source and check.
 * Keep the ordinary tool catalog so a provider rejection can fall back to auto. */
export function balancedRepairToolChoice(snapshot: RunSnapshot, config: RunConfiguration,
  tools: ToolDefinition[]): ModelRequest['toolChoice'] {
  if (!snapshot.preparedContext?.balancedRepair || config.profile.providerFamily !== 'openai-chat') return undefined;
  const repair = balancedInputRecovery(snapshot, config);
  if (!repair || repair.modelCallsBeforeRepair !== snapshot.usage.modelCalls) return undefined;
  return tools.some(tool => tool.name === 'edit_workspace_file' && !tool.readOnly)
    ? { type: 'function', function: { name: 'edit_workspace_file' } } : undefined;
}
