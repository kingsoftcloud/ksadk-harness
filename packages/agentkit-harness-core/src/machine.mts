import { advanceBalancedInputRecovery, balancedInputRecovery, balancedRepairToolChoice, beginBalancedInputRecovery, scopedEditToolChoice } from './balanced-input-recovery.mjs';
import { emptyUsage } from './contracts.mjs';
import { advanceDirectoryProgress } from './directory-progress.mjs';
import type { CommitBatch, EffectIntent, EffectReceipt, Message, ModelResult, ObjectValue, RunConfiguration, RunSnapshot, ToolCall, ToolDefinition, ToolResult, Usage } from './contracts.mjs';
import { copy, invariant, canonical } from './values.mjs';
import { prepareEffect, transition } from './transitions.mjs';
import { providerRetryBudget, providerRetryDeadline, retryDeadline, retryDelay } from './retry.mjs';
import { FINAL_SUBMISSION_TOOL, finalSubmissionTool, finalSubmissionFailure, submittedFinalText, normalizedFinalText, finalDeliveryChanges } from './final-submission.mjs';
import { currentHookState, pendingHookFeedback, planHook } from './hook-runtime.mjs';
import { projectToolResultContext, deferredToolContexts } from './tool-context.mjs';
import { validateWorkspaceChange, workspaceChangeUnobserved } from './workspace-change.mjs';
import { isolatedBrowserFailure, reduceBrowserReceipt } from './browser-runtime.mjs';
import { advanceInteractionObservation, browserTaskMessages, browserTaskTools, invalidatesBrowserObservation, webObservationDue, webVerificationOnly } from './task-policy.mjs';
import { boundWorkspaceReceiptDelivery, canRequestReasoningRepair, checkpointCandidate, commandOnlyFinalText, currentWorkspaceCheckNeedsRepair, deadlineAcceptanceReason, endReasoningPhase, finishCheckpoint, pendingAcceptanceTool, reasoningPhasePassed, routedLeadCommand, verifiedWorkspaceFinalText, workspaceAcceptanceCommand, workspaceReceiptDeliveryRequested, workspaceReceiptRepairPending, workspaceRepairTarget } from './verification.mjs';
import { effectiveGuidanceResponse } from './guidance.mjs';
import { rememberCommand } from './background-runtime.mjs';
import { admittedToolBudget, outstandingChildCalls, reduceChildBudget } from './child-budget.mjs';
import { prepareChildLifecycle, unsettledChildren } from './child-runtime.mjs';
import { toolResourceUsage, toolUsageIncomplete } from './tool-resource-usage.mjs';
import { completeContinuation, outputRecoveryMode, reasoningOnlyCutoff, reasoningStall, reasoningStallRetryTokens, reasoningWindowRoute, restartContinuation } from './output-recovery.mjs';
import { fullBudgetOutputRecovery, recoveryViewPending, responseBoundaryRecovery, responseContinuationPending, responseScopedOutputRestarts } from './response-continuation.mjs';
import { advanceDiagnosticRecovery, advanceObservedProgress, advanceToolErrorStreak, guardedToolErrorAction,
  refuseUndiagnosedToolAction, reserveDiagnosticTrial, toolErrorRecoveryBoundary, toolErrorRecoveryEnabled,
  toolErrorStreakExhausted } from './tool-error-recovery.mjs';
import { deliveryReadOutsidePaths, deliverySummaryAllowed, deliveryTaskMessages, observeExecutionBudget, reasoningRecoveryReserve, rememberDeliveryWrite, scopedDeliveryReader, workspacePathParameters, wallDeliveryOnly, workspaceRepairInDeliveryWindow } from './deadline-delivery.mjs';
import { CONTINUITY_STATE, executionContinuityView, nextContinuityState } from './context-planning.mjs';
import { currentReturnedRepairSource, failedAcceptanceRepairEvidence, hasCompletePagedWorkspaceSource, hasIncompletePagedWorkspaceSource,
  returnedToDefault } from './context-source-reuse.mjs';
import { currentPendingRepairAdvice } from './execution-routing-advisor.mjs';
import { discoveryModelTools, resolveDiscoveredCalls, discoveredCallExposed, discoverRejectedCalls, toolAdmissionRejection, TOOL_SEARCH } from './tool-discovery.mjs';
import { NativePolicyRegistry } from './policy-registry.mjs';
import { reduceCoordinatorResponses } from './coordinator-response.mjs';
import { RESULT_DELIVERY_POLICY } from './deliverables.mjs';
import { validateModelTransport } from './model-transport.mjs';
import { validateModelFailure } from './model-failure.mjs';
import { toolInputRejection } from './tool-input.mjs';
import { failedDeliveryCommands } from './delivery-command-checks.mjs';
import { TODO_WRITE, isTodoCall } from './todos.mjs';

export function objectValue(value: unknown): ObjectValue {
  invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'expected_json_object');
  return copy(value) as ObjectValue;
}
export function addUsage(left: Usage, right: Usage): Usage {
  const result = emptyUsage();
  for (const key of ['inputTokens', 'outputTokens', 'modelCalls', 'toolCalls', 'cost'] as const) {
    invariant(Number.isFinite(right[key]) && right[key] >= 0
      && (key === 'cost' || Number.isSafeInteger(right[key])), 'invalid_usage');
    result[key] = left[key] + right[key];
    invariant(Number.isFinite(result[key]) && (key === 'cost' || Number.isSafeInteger(result[key])), 'usage_overflow');
  }
  for (const key of ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens'] as const) {
    if (left[key] === undefined && right[key] === undefined) continue;
    const current = left[key] ?? 0, added = right[key] ?? 0;
    invariant(Number.isSafeInteger(current) && current >= 0 && Number.isSafeInteger(added) && added >= 0
      && Number.isSafeInteger(current + added), 'invalid_usage');
    result[key] = current + added;
  }
  return result;
}
export function modelRoom(snapshot: RunSnapshot, config: RunConfiguration): number {
  return config.limits.maxModelCalls === null ? Infinity
    : config.limits.maxModelCalls - snapshot.usage.modelCalls - snapshot.descendantUsage.modelCalls - outstandingChildCalls(snapshot, 'model');
}
export function toolRoom(snapshot: RunSnapshot, config: RunConfiguration): number {
  return config.limits.maxToolCalls === null ? Infinity
    : config.limits.maxToolCalls - snapshot.usage.toolCalls - snapshot.descendantUsage.toolCalls - outstandingChildCalls(snapshot, 'tool');
}
function finalizing(snapshot: RunSnapshot, outcome: RunSnapshot['outcome'], reason: string): CommitBatch {
  return transition(snapshot, { phase: 'finalizing', outcome, reason, pendingIntent: null }, [{ kind: 'run.finalizing', payload: { outcome, reason } }]);
}
export function finalizationOnly(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  const calls = modelRoom(snapshot, config);
  return calls <= config.limits.finalizationReserveModelCalls
    && (calls <= 0 || toolRoom(snapshot, config) <= 0 || !workspaceReceiptRepairPending(snapshot, config));
}
export function initialPlanPending(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  return config.initialPlanPolicy === 'plan-act-observe/v1' && !snapshot.initialPlanCompleted;
}
export function initialPlanMessages(snapshot: RunSnapshot, config: RunConfiguration, messages: Message[]): Message[] {
  if (!initialPlanPending(snapshot, config)) return messages;
  const instruction = responseContinuationPending(snapshot, config)
    ? 'Continue the unfinished execution plan. Return only its missing text suffix.'
    : 'First give a concise step-by-step execution plan for the current user request. Tools are unavailable in this step. The next step will execute the plan.';
  return [{ role: 'system', content: instruction }, ...messages];
}
// A path named only in acceptance evidence does not establish edit scope.
export function explicitRepairTargets(goal: string): string[] {
  const targets = new Set<string>();
  for (const line of goal.split(/\r?\n/)) {
    const match = /^(?:修改范围[：:]\s*(?:只改|仅修改)|(?:edit scope:\s*)?only (?:edit|modify)\s+|fix\s+)\s*[`"]?([^\s`"，。,;；]+?)[`"]?(?:[。.]?$|[，；;])/i.exec(line.trim());
    if (match?.[1]) targets.add(match[1]);
  }
  return [...targets];
}

export function namedRepairTarget(snapshot: Pick<RunSnapshot, 'goal' | 'workspaceModifiedPaths'>, path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\')
    || path.split('/').some(part => !part || part === '.' || part === '..')) return false;
  const targets = explicitRepairTargets(snapshot.goal);
  return targets.length ? targets.includes(path) : snapshot.workspaceModifiedPaths.includes(path);
}

function completeWorkspaceSource(message: Message, path: string): boolean {
  if (message.history || message.role !== 'tool' || message.name !== 'read_workspace_file' || message.toolOutcome !== 'ok') return false;
  try {
    const source = JSON.parse(message.content);
    return source?.ok === true && source.path === path && source.partial === false && source.truncated === false
      && typeof source.content === 'string' && !!source.content.trim();
  } catch { return false; }
}

/** One repair inference after the recovery view fetched a source named in the goal.
 * Bind it to the same failed checkpoint and the actual read receipts. */
function recoveryEditPaths(snapshot: RunSnapshot, requiresRejectedRecipient = false): string[] {
  const read = snapshot.context.recoveryRepairRead;
  if (!read || typeof read !== 'object' || Array.isArray(read) || read.goalRevision !== snapshot.goalRevision
    || read.workspaceRevision !== snapshot.workspaceRevision || read.modelCalls !== snapshot.usage.modelCalls
    || !Array.isArray(read.callIds) || !read.callIds.length || snapshot.queuedGuidance.length
    || requiresRejectedRecipient && read.afterRejectedRecipient !== true) return [];
  // A page the host showed at the opening and that still shows the file binds the last request
  // without being read once more.
  if (typeof read.shownSource === 'string') {
    const receipt = snapshot.messages.find(message => message.role === 'tool' && !message.history && message.callId === read.shownSource);
    const target = toolCallOf(snapshot, read.shownSource)?.arguments?.path;
    return receipt && (receipt.toolOutcome ?? 'ok') === 'ok' && typeof target === 'string' && namedRepairTarget(snapshot, target)
      && completeWorkspaceSource(receipt, target) ? [target] : [];
  }
  const ids = read.callIds;
  // Host reminders, continuity and route handoff frames leave the read bound.
  let end = snapshot.messages.length;
  while (end > 0 && snapshot.messages[end - 1]!.role === 'user'
    && !snapshot.messages[end - 1]!.history && snapshot.messages[end - 1]!.inputId === undefined
    && (snapshot.messages[end - 1]!.kind === 'todo_reminder' || snapshot.messages[end - 1]!.kind === CONTINUITY_STATE
      || read.afterRejectedRecipient === true && snapshot.messages[end - 1]!.kind === 'routing_handoff')) end--;
  if (end <= ids.length) return [];
  const receipts = snapshot.messages.slice(end - ids.length, end);
  const turn = snapshot.messages[end - ids.length - 1];
  if (turn?.role !== 'assistant' || turn.history || turn.toolCalls?.length !== ids.length
    || !receipts.every((receipt, i) => !receipt.history && receipt.role === 'tool'
      && receipt.callId === ids[i] && turn.toolCalls![i]!.callId === ids[i])) return [];
  if (Array.isArray(read.retryPaths) && receipts.every(receipt => receipt.kind === 'repair_edit_rejected')) {
    return read.retryPaths.filter((path): path is string => typeof path === 'string');
  }
  if (!receipts.every(receipt => receipt.name === 'read_workspace_file' && receipt.toolOutcome === 'ok')) return [];
  return [...new Set(turn.toolCalls.flatMap((call, index) => {
    const path = call.arguments.path;
    return namedRepairTarget(snapshot, path)
      && (read.completeSource !== true || completeWorkspaceSource(receipts[index]!, path)) ? [path] : [];
  }))];
}

/** A rejected inference produced no action. Preserve a complete current read
 * across that one attempt, so the final available call can use it to edit. */
export function retainRejectedRepairRead(snapshot: RunSnapshot, path: string | undefined): ObjectValue | undefined {
  const read = snapshot.context.recoveryRepairRead;
  if (!path || !read || typeof read !== 'object' || Array.isArray(read) || read.retryPaths !== undefined) return undefined;
  const complete = { ...read, completeSource: true };
  const beforeCall = { ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 },
    context: { ...snapshot.context, recoveryRepairRead: complete } };
  return recoveryEditPaths(beforeCall).includes(path)
    ? { ...complete, modelCalls: snapshot.usage.modelCalls, afterRejectedRecipient: true } : undefined;
}

/** A focused attempt can use the complete source read in this Run.
 * It never confers new write access or changes routing. */
export function scopedInitialEditAfterCutoff(snapshot: RunSnapshot, config: RunConfiguration): string | null {
  const retry = snapshot.context.scopedActionRetry;
  const repeated = snapshot.continuations === 2 && retry && typeof retry === 'object' && !Array.isArray(retry)
    && retry.goalRevision === snapshot.goalRevision && retry.workspaceRevision === snapshot.workspaceRevision;
  if (config.outputRecoveryPolicy !== 'response-boundary/v9' || !snapshot.reasoningStallRetry || snapshot.continuations !== 1 && !repeated
    || snapshot.goalRevision !== 0 || snapshot.planMode?.active || snapshot.queuedGuidance.length
    || snapshot.workspaceModifiedPaths.length || responseContinuationPending(snapshot, config)
    || (config.contract.allowedToolNames && !config.contract.allowedToolNames.includes('edit_workspace_file'))
    || !config.tools.some(tool => tool.name === 'edit_workspace_file' && !tool.readOnly)) return null;
  const owner = config.childOwnerBinding;
  let target = config.hostVerification?.executorTarget;
  if (!owner) {
    if (!boundWorkspaceReceiptDelivery(snapshot, config)) return null;
    const targets = explicitRepairTargets(snapshot.goal);
    if (targets.length !== 1) return null;
    [target] = targets;
  } else if (owner.role !== 'routemind-executor' || owner.deliveryMode !== 'foreground') return null;
  if (!target || target.startsWith('/') || target.includes('\\')
    || target.split('/').some(part => !part || part === '.' || part === '..') || repeated && retry.path !== target) return null;
  const read = snapshot.messages.some(message => completeWorkspaceSource(message, target))
    || hasCompletePagedWorkspaceSource(snapshot.messages, target);
  return read ? target : null;
}

export function scopedActionRetry(snapshot: RunSnapshot, config: RunConfiguration, tools: ToolDefinition[]): boolean {
  const retry = snapshot.context.scopedActionRetry;
  return !!retry && typeof retry === 'object' && !Array.isArray(retry) && retry.wireRejected !== true
    && retry.goalRevision === snapshot.goalRevision && retry.workspaceRevision === snapshot.workspaceRevision
    && snapshot.context.scopedThinkingOffIneffectiveProfile !== config.profile.compatibilityDigest
    && config.profile.providerFamily === 'openai-chat' && snapshot.continuations === (retry.continuation ?? 2)
    && tools.length === 1 && tools[0]?.name === 'edit_workspace_file' && !!scopedInitialEditAfterCutoff(snapshot, config);
}

export function focusedReceiptRepair(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  const active = snapshot.executionRoutingTakeover?.active;
  return workspaceRepairInDeliveryWindow(snapshot, config) || config.outputRecoveryPolicy === 'response-boundary/v9' && !snapshot.planMode?.active
    && (snapshot.reasoningStallRetry === true || active?.budgetRunId === snapshot.runId && active.repairModelCalls !== undefined
      || recoveryEditPaths(snapshot).length > 0) && workspaceReceiptRepairPending(snapshot, config);
}

export function recoveredEditRequired(snapshot: RunSnapshot, config: RunConfiguration, tools: ToolDefinition[]): boolean {
  return config.profile.providerFamily === 'openai-chat' && tools.length === 1 && tools[0]?.name === 'edit_workspace_file'
    && (snapshot.context.recoveredSourceRepairGoal === snapshot.goalRevision
      && snapshot.context.repeatedRepairReadAt === snapshot.usage.modelCalls
      || completedPagedRepairSource(snapshot, config.hostVerification?.workspaceScopePath)
      || !!returnedRepairEditPath(snapshot, config));
}

function returnedRepairEditPath(snapshot: RunSnapshot, config: RunConfiguration): string | undefined {
  const path = config.hostVerification?.workspaceScopePath;
  return path && returnedToDefault(snapshot) && currentReturnedRepairSource(snapshot)?.path === path
    && canRequestReasoningRepair(snapshot, config, config.tools) ? path : undefined;
}
// Bind the narrow request to the newly completed read. An older prepared
// request keeps its original tool catalog because it has no such marker.
function completedPagedRepairSource(snapshot: RunSnapshot, path?: string): boolean {
  const read = snapshot.context.recoveryRepairRead;
  return !!path && !!read && typeof read === 'object' && !Array.isArray(read) && read.pagedSource === true
    && recoveryEditPaths(snapshot).includes(path) && hasCompletePagedWorkspaceSource(snapshot.messages, path);
}
function currentScopedRepairPath(snapshot: RunSnapshot, config: RunConfiguration): string | undefined {
  const takeover = snapshot.executionRoutingTakeover?.active;
  const scopedRepair = snapshot.context.reasoningRepairGoalRevision === snapshot.goalRevision
    || takeover?.budgetRunId === snapshot.runId || balancedInputRecovery(snapshot, config)
    || currentPendingRepairAdvice(snapshot)?.focusNextAction === true;
  return scopedRepair && canRequestReasoningRepair(snapshot, config, config.tools)
    ? workspaceRepairTarget(config) : undefined;
}

export function scopedDraftEditPath(snapshot: RunSnapshot, config: RunConfiguration): string | undefined {
  if (config.profile.scopedDraftActionPolicy !== 'required-tool/v1' || config.childOwnerBinding || snapshot.continuations !== 1
    || snapshot.workspaceObservationStatus !== 'captured'
    || snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId) return undefined;
  const fragment = snapshot.messages.at(-2), boundary = snapshot.messages.at(-1);
  if (fragment?.role !== 'assistant' || fragment.kind !== 'continuation_fragment' || fragment.history
    || !fragment.content.trim() || !fragment.continuationResponseId || fragment.toolCalls?.length
    || boundary?.role !== 'user' || boundary.kind !== 'continuation_observation' || boundary.history
    || boundary.continuationResponseId !== fragment.continuationResponseId || boundary.continuationMode !== 'task_resume')
    return undefined;
  return currentScopedRepairPath(snapshot, config);
}

export function verifiedCutoffRepairToolChoice(snapshot: RunSnapshot, config: RunConfiguration, tools: ToolDefinition[]) {
  if (config.profile.providerFamily !== 'openai-chat' || !snapshot.preparedContext?.admission) return undefined;
  const repair = snapshot.context.verifiedCutoffRepair;
  if (!repair || typeof repair !== 'object' || Array.isArray(repair)
    || repair.goalRevision !== snapshot.goalRevision || repair.workspaceRevision !== snapshot.workspaceRevision
    || repair.modelCalls !== snapshot.usage.modelCalls || !snapshot.reasoningStallRetry || snapshot.continuations !== 1) return undefined;
  const path = currentScopedRepairPath(snapshot, config);
  return path ? scopedEditToolChoice(path, tools) : undefined;
}

function firstReceiptRepairPath(snapshot: RunSnapshot, config: RunConfiguration): string | undefined {
  return snapshot.reasoningStallRetry === true && snapshot.continuations === 1
    && canRequestReasoningRepair(snapshot, config, config.tools) ? config.hostVerification?.workspaceScopePath : undefined;
}

function workspaceFileMutation(name: string): boolean {
  return name === 'edit_workspace_file' || name === 'write_workspace_file';
}

function planTakeoverSource(snapshot: RunSnapshot, config: RunConfiguration, policies: NativePolicyRegistry,
  digest: (value: unknown) => string): CommitBatch | null {
  const route = snapshot.executionRoutingTakeover, active = route?.active;
  if (snapshot.phase !== 'preparing_context' || active?.budgetRunId !== snapshot.runId
    || route?.pending || !active.compactionDigest
    || toolErrorStreakExhausted(snapshot) || policies.forRun(config).review.reviewPending(snapshot)) return null;
  const firstRequest = active.startedModelCalls === snapshot.usage.modelCalls;
  const finalRepair = (active.repairModelCalls ?? 0) > 0 && modelRoom(snapshot, config) === 1
    && toolRoom(snapshot, config) >= 3 && !snapshot.preparedContext
    && snapshot.workspaceObservationStatus === 'captured' && !snapshot.workspaceDirtySinceCheckpoint;
  if (firstRequest ? snapshot.context.takeoverSourceRead === active.compactionDigest : !finalRepair) return null;
  const path = currentScopedRepairPath(snapshot, config);
  const reader = advertisedTools(snapshot, config, policies)
    .find(tool => tool.name === 'read_workspace_file' && tool.readOnly && tool.contextRole === 'workspace_read');
  if (!path || !namedRepairTarget(snapshot, path) || !reader) return null;
  // A prior edit invalidates the opening read. Spend a read-only tool call
  // to ground the last available repair without rerunning the failed check.
  const subject = firstRequest ? [snapshot.runId, active.compactionDigest, path]
    : [snapshot.runId, active.compactionDigest, snapshot.goalRevision, snapshot.workspaceRevision, path];
  const callId = (firstRequest ? 'takeover-source-' : 'takeover-repair-source-') + digest(subject).slice(0, 24);
  if (!firstRequest) {
    if (snapshot.context.takeoverRepairSource === callId || recoveryEditPaths(snapshot).includes(path)) return null;
    // The page of the opening still shows an unchanged file. Reading it once more at the last call
    // would only push what the model read itself out of the bounded request. The page binds the
    // last request the way that read would.
    if (openingSourceShows(snapshot, path, digest, config)) {
      const shown = 'takeover-source-' + digest([snapshot.runId, active.compactionDigest, path]).slice(0, 24);
      const page = snapshot.messages.find(message => message.role === 'tool' && !message.history && message.callId === shown);
      const read = snapshot.context.recoveryRepairRead;
      // One attempt at each request: a page that does not bind gives way to the read below.
      const attempted = !!read && typeof read === 'object' && !Array.isArray(read) && typeof read.shownSource === 'string'
        && read.modelCalls === snapshot.usage.modelCalls;
      if (page && completeWorkspaceSource(page, path) && !attempted) return transition(snapshot, { preparedContext: null,
        context: { ...snapshot.context, recoveryRepairRead: { goalRevision: snapshot.goalRevision,
          workspaceRevision: snapshot.workspaceRevision, modelCalls: snapshot.usage.modelCalls,
          callIds: [shown], completeSource: true, shownSource: shown } } }, []);
    }
  }
  const call = focusedSourceCall(reader, callId, path, firstRequest ? active.limits?.maxInputTokens : 24_000);
  return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
    context: { ...snapshot.context, ...(firstRequest ? { takeoverSourceRead: active.compactionDigest,
      takeoverSupportRead: active.compactionDigest } : { takeoverRepairSource: callId }),
      recoveryRepairRead: { goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision,
        modelCalls: snapshot.usage.modelCalls, callIds: [call.callId], completeSource: true } },
    messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
  [{ kind: firstRequest ? 'routing.takeover_source_scheduled' : 'routing.takeover_repair_source_scheduled',
    payload: { callId: call.callId, workspaceRevision: snapshot.workspaceRevision } }]);
}

/** The rest of an opening source read that stopped before the end of the file. One more
 * page is read before the first request of the takeover model, so that it repairs from the
 * whole file instead of spending its own calls on the part that was left out. */
function planTakeoverSourceTail(snapshot: RunSnapshot, config: RunConfiguration, policies: NativePolicyRegistry,
  digest: (value: unknown) => string): CommitBatch | null {
  const route = snapshot.executionRoutingTakeover, active = route?.active;
  if (snapshot.phase !== 'preparing_context' || !active || active.budgetRunId !== snapshot.runId
    || route.pending || snapshot.context.takeoverSourceRead !== active.compactionDigest
    || active.startedModelCalls !== snapshot.usage.modelCalls || toolErrorStreakExhausted(snapshot)
    || toolRoom(snapshot, config) <= 0 || policies.forRun(config).review.reviewPending(snapshot)) return null;
  const path = currentScopedRepairPath(snapshot, config);
  const reader = advertisedTools(snapshot, config, policies)
    .find(tool => tool.name === 'read_workspace_file' && tool.readOnly && tool.contextRole === 'workspace_read');
  if (!path || !namedRepairTarget(snapshot, path) || !reader) return null;
  const subject = [snapshot.runId, active.compactionDigest, path];
  const opening = 'takeover-source-' + digest(subject).slice(0, 24);
  const callId = 'takeover-source-tail-' + digest(subject).slice(0, 24);
  if (snapshot.context.takeoverSourceTail === callId) return null;
  // Only the page that the opening read returned says where it stopped.
  let page: { read_range?: { end?: unknown }; total_lines?: unknown; content?: unknown } | null = null;
  for (let index = snapshot.messages.length - 1; index >= 0; index--) {
    const message = snapshot.messages[index]!;
    if (message.role !== 'tool' || message.history || message.callId !== opening || message.toolOutcome && message.toolOutcome !== 'ok') return null;
    try { page = JSON.parse(message.content); } catch { return null; }
    break;
  }
  if (!page || typeof page !== 'object') return null;
  const result = page.read_range ? page : page.content && typeof page.content === 'object' ? page.content as typeof page : null;
  const end = result?.read_range?.end, total = result?.total_lines;
  if (typeof end !== 'number' || typeof total !== 'number' || !(end >= 1) || !(total > end)) return null;
  const properties = reader.parameters.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)
    || !Object.hasOwn(properties, 'start_line')) return null;
  const call: ToolCall = { callId, name: reader.name, arguments: { path, start_line: end + 1,
    ...(Object.hasOwn(properties, 'include_line_numbers') ? { include_line_numbers: false } : {}) } };
  if (toolInputRejection(reader, call)) return null;
  return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
    context: { ...snapshot.context, takeoverSourceTail: callId },
    messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
  [{ kind: 'routing.takeover_source_tail_scheduled', payload: { callId, workspaceRevision: snapshot.workspaceRevision } }]);
}

/** Files this Run read whole before the handover, the most related last: the one the failure points at,
 * the other files its output reports, the ones the acceptance command names, the modules those import,
 * then the most recently read; a table of values after all of them. The file the takeover repairs is
 * left out; its page comes from the opening read. */
function earlierSupportReads(snapshot: RunSnapshot, config: RunConfiguration, exclude: string): { path: string; chars: number }[] {
  const calls = new Map<string, ToolCall>();
  for (const message of snapshot.messages) if (message.role === 'assistant')
    for (const call of message.toolCalls ?? []) calls.set(call.callId, call);
  const latest = new Map<string, { chars: number; order: number; content?: string }>(), opened = new Map<string, string>();
  const bare = (path: string) => path.replace(/^\.\//, '');
  for (const [index, message] of snapshot.messages.entries()) {
    const call = message.callId ? calls.get(message.callId) : undefined;
    const path = call?.arguments?.path;
    if (message.role !== 'tool' || call?.name !== 'read_workspace_file' || typeof path !== 'string') continue;
    // The source of the failure and the file of the opening are in the journal at the current
    // revision already; what they import is all the ranking takes from them.
    if (openingRead(call.callId)) {
      try { const page: unknown = JSON.parse(message.content); const result = page && typeof page === 'object' && (page as Record<string, unknown>).status === 'ok'
        ? (page as Record<string, unknown>).content as Record<string, unknown> : page as Record<string, unknown>;
        if (result?.ok === true && typeof result.content === 'string') opened.set(bare(path), result.content); } catch { /* Not a page. */ }
      continue;
    }
    if (bare(path) === bare(exclude)) continue;
    let page: Record<string, unknown> | null = null;
    try { const raw: unknown = JSON.parse(message.content); page = raw && typeof raw === 'object' && (raw as Record<string, unknown>).status === 'ok'
      ? (raw as Record<string, unknown>).content as Record<string, unknown> : raw as Record<string, unknown>; } catch { page = null; }
    const range = page?.read_range as { start?: unknown; end?: unknown } | undefined;
    // A file last seen cut off, unread or not found is not material the Run verified.
    if (!page || typeof page !== 'object' || page.ok !== true || typeof page.content !== 'string' || page.partial !== false
      || page.truncated !== false || range?.start !== 1 || range.end !== page.total_lines || (message.toolOutcome ?? 'ok') !== 'ok') {
      latest.delete(path);
      continue;
    }
    latest.set(path, { chars: message.content.length, order: index, content: page.content as string });
  }
  const located = failureLocatedPaths(snapshot, config).map(bare);
  const reported = failureReportedPaths(snapshot, config).map(bare);
  // The words of the acceptance command that are file names, such as the test it runs.
  const named = (workspaceAcceptanceCommand(snapshot, config) ?? '').split(/[\s'"`;&|<>()$]+/).map(bare).filter(token => token.includes('.'));
  // The modules the files the failure points at import are what a repair of them runs through.
  const stems = new Set<string>();
  for (const path of reported.length ? reported : located) {
    const content = opened.get(path) ?? latest.get(path)?.content;
    if (content) importedStems(content).forEach(stem => stems.add(stem));
  }
  const stem = (path: string) => path.split('/').at(-1)!.replace(/\.[A-Za-z0-9]{1,6}$/, '');
  const table = /\.(?:jsonl?|csv|tsv)$/i;
  const rank = (path: string) => located.includes(bare(path)) ? 0 : reported.includes(bare(path)) ? 1 : named.includes(bare(path)) ? 2
    : stems.has(stem(path)) ? 3 : table.test(path) ? 5 : 4;
  // The data of the check: a table of values that the source of the failure, the test the acceptance
  // command names or a module they import refers to by name. On the parser checkpoint the public test
  // reads its cases from such a file. Left for last as the least related file it did not fit the
  // share, and the takeover model spent its first request on reading it in every recorded round.
  const data = new Set<string>();
  for (const content of [...opened.values(), ...[...latest].filter(([path]) => rank(path) < 4).map(([, read]) => read.content ?? '')])
    for (const match of content.matchAll(/[A-Za-z0-9_./-]+\.(?:jsonl?|csv|tsv)\b/gi)) data.add(match[0].split('/').pop()!.toLowerCase());
  const order = (path: string) => rank(path) === 5 && data.has(bare(path).split('/').pop()!.toLowerCase()) ? 3.5 : rank(path);
  return [...latest].sort((left, right) => order(left[0]) - order(right[0]) || right[1].order - left[1].order)
    .map(([path, read]) => ({ path, chars: read.chars }));
}

/** Whether a read is one the host made to open a takeover: the file to repair, or the source of the
 * failure when the output of the check located it. */
function openingRead(callId: string): boolean {
  return callId.startsWith('takeover-source-') || callId.startsWith('takeover-failure-source-');
}

/** The names a source file imports its modules by: the last part of a Python module path, or the
 * name of a relative file a JavaScript source requires or imports. */
function importedStems(content: string): string[] {
  const stems = new Set<string>();
  for (const match of content.matchAll(/^\s*(?:from\s+[\w.]+\s+import\s+[\w.,\s*]+|import\s+[\w.,\s]+)/gm))
    for (const name of match[0].match(/[\w.]+/g) ?? []) { const last = name.split('.').filter(Boolean).at(-1); if (last && last !== 'import' && last !== 'from') stems.add(last); }
  for (const match of content.matchAll(/(?:require\(\s*|from\s+)['"](\.[./][^'"]+)['"]/g)) {
    const last = match[1]!.split('/').filter(Boolean).at(-1); if (last) stems.add(last.replace(/\.[A-Za-z0-9]{1,6}$/, ''));
  }
  return [...stems];
}

/** Before the first request of a takeover model, the files the Run read whole before the handover are
 * read once more at the current revision, the least related first, so that a request short of room
 * gives up the earliest of them first, and the files the failure reports that the Run never read whole
 * are read once. In the recorded rounds the model spent its first requests on reading the test, its
 * fixtures and the traceback's own files one at a time before its first change. */
function planTakeoverSupport(snapshot: RunSnapshot, config: RunConfiguration, policies: NativePolicyRegistry,
  digest: (value: unknown) => string): CommitBatch | null {
  const route = snapshot.executionRoutingTakeover, active = route?.active;
  if (snapshot.phase !== 'preparing_context' || !active || active.budgetRunId !== snapshot.runId
    || route.pending || !active.compactionDigest
    || active.startedModelCalls !== snapshot.usage.modelCalls) return null;
  // The opening has shown the file to repair: read for the first request, or read as the source of
  // the failure when the output of the check located it only afterwards.
  const opened = snapshot.context.takeoverSourceRead === active.compactionDigest
    || typeof snapshot.context.takeoverFailureSource === 'string';
  // The files were read by this Run already: a streak of refused commands before the handover does
  // not make reading them again fail.
  if (!opened || toolRoom(snapshot, config) <= 0 || policies.forRun(config).review.reviewPending(snapshot)) return null;
  const path = failedRepairSourcePath(snapshot, config) ?? currentScopedRepairPath(snapshot, config);
  const reader = advertisedTools(snapshot, config, policies)
    .find(tool => tool.name === 'read_workspace_file' && tool.readOnly && tool.contextRole === 'workspace_read');
  const ceiling = active.limits?.maxInputTokens;
  if (!path || !reader || typeof ceiling !== 'number' || !Number.isSafeInteger(ceiling) || !(ceiling > 0)) return null;
  // A sixth of the input limit, counted at under four characters per token; no single file above half of
  // it. The rest of the limit stays with what the model reads itself and with the repair and the check
  // that follow: a request filled by the host is over the limit as soon as the model reads.
  const budget = Math.floor(ceiling * 2 / 3), prefix = 'takeover-support-';
  const scheduled = new Set(snapshot.messages.flatMap(message => message.role === 'assistant' ? (message.toolCalls ?? [])
    .filter(call => call.callId.startsWith(prefix)).map(call => String(call.arguments?.path)) : []));
  // The share goes to the most related files first; they are read last, so that a request short of
  // room retires the least related of them first.
  const reads = earlierSupportReads(snapshot, config, path), known = new Set(reads.map(read => read.path));
  for (const message of snapshot.messages) for (const call of message.role === 'assistant' ? message.toolCalls ?? [] : [])
    if (openingRead(call.callId)) known.add(String(call.arguments?.path).replace(/^\.\//, ''));
  const selected: { path: string; chars: number }[] = [];
  let used = 0;
  for (const read of reads) {
    if (scheduled.has(read.path)) used += read.chars;
    else if (read.chars <= budget / 2 && used + read.chars <= budget) { used += read.chars; selected.push(read); }
  }
  // A file the failure reports that the Run never read whole is read for the first request as the
  // source of the failure is: on the parity checkpoint the model spent its first request on the
  // traceback's own files in every recorded round. At most six, each read once whether or not it exists.
  const unread = failureReportedPaths(snapshot, config).map(path => path.replace(/^\.\//, ''))
    .filter((reported, index, all) => reported !== path.replace(/^\.\//, '') && !known.has(reported)
      && !scheduled.has(reported) && all.indexOf(reported) === index).slice(0, 6);
  selected.push(...unread.map(reported => ({ path: reported, chars: 0 })));
  const read = selected.at(-1);
  if (!read) return null;
  const call = focusedSourceCall(reader, prefix + digest([snapshot.runId, active.compactionDigest, read.path]).slice(0, 24), read.path);
  if (toolInputRejection(reader, call)) return null;
  return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
    messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
  [{ kind: 'routing.takeover_support_scheduled', payload: { callId: call.callId, path: read.path, workspaceRevision: snapshot.workspaceRevision } }]);
}

/** The first request of a bounded takeover model has not been made yet. */
function takeoverOpening(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  const active = snapshot.executionRoutingTakeover?.active;
  return !!active?.limits && active.budgetRunId === snapshot.runId && active.startedModelCalls === snapshot.usage.modelCalls
    && workspaceAcceptanceCommand(snapshot, config) !== null;
}

/** Workspace files that the output of the failed check locates. A JavaScript stack names them as
 * `path:line`, a Python traceback as `File "<path>", line <n>`. The frames of a traceback come
 * first, the failing line before its callers. A path below the task directory is reduced to its
 * workspace-relative part. Frames of libraries elsewhere are left out when the traceback also
 * names a file of the task. */
function positionLocator(config: RunConfiguration) {
  const root = config.modelSurface?.environment?.workspaceRoot ?? config.modelSurface?.environment?.commandCwd ?? '';
  const paths: string[] = [];
  const locate = (text: string) => {
    for (const match of text.matchAll(/([A-Za-z0-9_][\w./-]*\.[A-Za-z0-9]{1,8}):\d{1,7}/g)) {
      const parts = match[1]!.split('/');
      let path = parts.every(part => part !== '.' && part !== '..') ? parts.join('/') : null;
      // The longest run of segments that ends the task directory leaves the exact workspace path. A
      // receipt preview may cut the start of an absolute path, so the run need not start the path.
      let longest = 0;
      for (let size = parts.length - 1; size > 0 && !longest; size--) for (let start = 0; start + size < parts.length; start++) {
        const head = parts.slice(start, start + size).join('/');
        if (root === '/' + head || root.endsWith('/' + head)) { path = parts.slice(start + size).join('/'); longest = size; break; }
      }
      if (path && !paths.includes(path)) paths.push(path);
    }
  };
  return { root, paths, locate };
}

function failureLocatedPaths(snapshot: RunSnapshot, config: RunConfiguration): string[] {
  const command = workspaceAcceptanceCommand(snapshot, config);
  const { root, paths, locate } = positionLocator(config);
  const add = (text: unknown) => {
    if (typeof text !== 'string') return;
    // Each failing test reports its own traceback. The first one that names a frame is the one located.
    const sections = text.slice(0, 60_000).split(/\n(?=test at |Traceback \(most recent call last\):)/);
    const reported = sections.find(section => /File\s+"[^"\n]+",\s+line\s+\d{1,7}/.test(section)) ?? '';
    const frames = [...reported.matchAll(/File\s+"([^"\n]+)",\s+line\s+(\d{1,7})/g)];
    // A frame of a library outside the task directory is not a file of this workspace.
    const task = root.replace(/\/$/, '') + '/';
    const inTask = frames.filter(frame => !root || !frame[1]!.startsWith('/') || frame[1]!.startsWith(task));
    for (const frame of (inTask.length ? inTask : frames).reverse()) locate(frame[1] + ':' + frame[2]);
    locate(text.slice(0, 30_000));
  };
  for (const check of snapshot.verification?.checks ?? []) if (check.status === 'failed') add(check.safeSummary);
  // The output the host read past the end of a receipt preview.
  for (const message of snapshot.messages) {
    if (message.role !== 'tool' || message.history || message.toolOutcome && message.toolOutcome !== 'ok'
      || !String(message.callId).startsWith('takeover-failure-output-')) continue;
    try { const raw = JSON.parse(message.content); add(raw?.status === 'ok' ? raw.content?.stdout : raw?.stdout); } catch { /* Not a command output. */ }
  }
  for (let index = snapshot.messages.length - 1; index >= 0 && !paths.length; index--) {
    const message = snapshot.messages[index]!;
    if (message.role !== 'tool' || message.history || message.name !== 'run_command') continue;
    try {
      const receipt = JSON.parse(message.content);
      if (receipt?.command === command && Number.isSafeInteger(receipt.exit_code)) { add(receipt.stdout); add(receipt.stderr); }
    } catch { /* A receipt that is not JSON carries no location. */ }
  }
  return paths;
}

/** Every file of the workspace the failed check reports, in the order its output names them: a frame
 * of the traceback of any failing test, not only of the first, and every position a test runner
 * reports. The repair of one failing test runs through the files the others name. */
function failureReportedPaths(snapshot: RunSnapshot, config: RunConfiguration): string[] {
  const command = workspaceAcceptanceCommand(snapshot, config);
  const { root, paths, locate } = positionLocator(config);
  const add = (text: unknown) => {
    if (typeof text !== 'string') return;
    const task = root.replace(/\/$/, '') + '/';
    // A frame of a library outside the task directory is not a file of this workspace.
    for (const [, file] of text.slice(0, 60_000).matchAll(/File\s+"([^"\n]+)",\s+line\s+\d{1,7}/g))
      if (!root || !file!.startsWith('/') || file!.startsWith(task)) locate(file + ':0');
    locate(text.slice(0, 30_000));
  };
  for (const check of snapshot.verification?.checks ?? []) if (check.status === 'failed') add(check.safeSummary);
  // The output the host read past the end of a receipt preview.
  for (const message of snapshot.messages) {
    if (message.role !== 'tool' || message.history || message.toolOutcome && message.toolOutcome !== 'ok'
      || !String(message.callId).startsWith('takeover-failure-output-')) continue;
    try { const raw = JSON.parse(message.content); add(raw?.status === 'ok' ? raw.content?.stdout : raw?.stdout); } catch { /* Not a command output. */ }
  }
  for (let index = snapshot.messages.length - 1; index >= 0 && !paths.length; index--) {
    const message = snapshot.messages[index]!;
    if (message.role !== 'tool' || message.history || message.name !== 'run_command') continue;
    try {
      const receipt = JSON.parse(message.content);
      if (receipt?.command === command && Number.isSafeInteger(receipt.exit_code)) { add(receipt.stdout); add(receipt.stderr); }
    } catch { /* A receipt that is not JSON carries no location. */ }
  }
  return paths;
}

/** A file that states or checks the expected behaviour of the task, as a test does. */
function testSourcePath(path: string): boolean {
  return /(?:^|\/)(?:test_[^/]*|[^/]*\.(?:test|spec)\.[A-Za-z0-9]+|[^/]*[-_.]test\.[A-Za-z0-9]+|smoke[^/]*)$/i.test(path);
}

/** The source a repair of the current revision needs: a file this Run edited that the failed
 * check locates, else the file of its latest committed edit. A Run that has not edited yet is
 * pointed at the implementation the failed check names, before the test that reports it.
 * Evidence alone never widens the choice. */
function failedRepairSourcePath(snapshot: RunSnapshot, config: RunConfiguration): string | undefined {
  for (const check of snapshot.verification?.checks ?? []) {
    if (check.status !== 'failed' || typeof check.safeSummary !== 'string') continue;
    for (const [, path] of check.safeSummary.matchAll(/([A-Za-z0-9_][\w./-]*\.[A-Za-z0-9]{1,8}):\d{1,7}/g)) {
      if (namedRepairTarget(snapshot, path)) return path;
    }
  }
  for (let index = snapshot.messages.length - 1; index > 0; index--) {
    const receipt = snapshot.messages[index]!;
    if (receipt.role !== 'tool' || receipt.history || !receipt.callId || receipt.toolOutcome && receipt.toolOutcome !== 'ok') continue;
    const call = snapshot.messages[index - 1]!.toolCalls?.find(item => item.callId === receipt.callId);
    if (call && workspaceFileMutation(call.name) && namedRepairTarget(snapshot, call.arguments?.path)) return call.arguments.path;
  }
  const located = failureLocatedPaths(snapshot, config);
  return located.find(path => !testSourcePath(path)) ?? located[0];
}

/** The opening read of the active takeover shows this file, and nothing has changed the file
 * since. Reading it a second time would only take room from the bounded request. */
function toolCallOf(snapshot: RunSnapshot, callId: string | undefined): ToolCall | undefined {
  if (!callId) return undefined;
  for (const message of snapshot.messages) if (message.role === 'assistant' && !message.history)
    for (const call of message.toolCalls ?? []) if (call.callId === callId) return call;
  return undefined;
}

/** Whether a tool call of the log ran. One refused before it ran has an error for its result, or none. */
function toolCallRan(snapshot: RunSnapshot, callId: string): boolean {
  const result = snapshot.messages.find(message => message.role === 'tool' && !message.history && message.callId === callId);
  if (!result || result.toolOutcome === 'error') return false;
  try { const content: unknown = JSON.parse(result.content);
    return !(content && typeof content === 'object' && ((content as Record<string, unknown>).status === 'error'
      || (content as Record<string, unknown>).executed === false)); } catch { return true; }
}

/** What a tool call that ran may have changed. A read and the declared check change nothing; an edit
 * or a write names its file; any other tool that is not a read may change any file. */
function callEffect(snapshot: RunSnapshot, config: RunConfiguration, call: ToolCall, path: string): 'none' | 'file' | 'other' | 'any' {
  if (!toolCallRan(snapshot, call.callId)) return 'none';
  if (workspaceFileMutation(call.name)) return call.arguments?.path === path ? 'file' : 'other';
  if (call.name === 'run_command' && call.arguments?.command === workspaceAcceptanceCommand(snapshot, config)) return 'none';
  const definition = config.tools.find(tool => tool.name === call.name);
  return definition?.readOnly || definition?.contextRole === 'task_planning' ? 'none' : 'any';
}

/** Whether the workspace may have changed a file since the message at `from` showed it: an edit or a
 * write of that file, a command other than the declared check, or any other tool that can change the
 * workspace. Reads and the declared check itself do not. */
function sourcePageStaleSince(snapshot: RunSnapshot, config: RunConfiguration, path: string, from: number): boolean {
  for (const message of snapshot.messages.slice(from + 1)) {
    if (message.role !== 'assistant' || message.history) continue;
    for (const call of message.toolCalls ?? []) {
      const effect = callEffect(snapshot, config, call, path);
      if (effect === 'file' || effect === 'any') return true;
    }
  }
  return false;
}

/** The takeover model changed this file itself after the host showed it, and nothing else may have
 * changed it since. Its own edit and the page it edited from are in the log, so the file need not be
 * read whole again for the next repair. */
function modelEditedShownSource(snapshot: RunSnapshot, config: RunConfiguration, path: string): boolean {
  let page = -1, edited = false;
  for (const [index, message] of snapshot.messages.entries()) {
    if (message.history) continue;
    if (message.role === 'tool' && /^takeover-(?:source|failure-source)-/.test(message.callId ?? '')
      && !(message.toolOutcome && message.toolOutcome !== 'ok')
      && toolCallOf(snapshot, message.callId)?.arguments?.path === path) { page = index; edited = false; continue; }
    if (index < page || message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      const effect = callEffect(snapshot, config, call, path);
      if (effect === 'file') edited = true;
      else if (effect === 'any') return false;
    }
  }
  return page >= 0 && edited;
}

function openingSourceShows(snapshot: RunSnapshot, path: string, digest: (value: unknown) => string,
  config: RunConfiguration): boolean {
  const active = snapshot.executionRoutingTakeover?.active;
  if (!active?.compactionDigest || snapshot.context.takeoverSourceRead !== active.compactionDigest) return false;
  const callId = 'takeover-source-' + digest([snapshot.runId, active.compactionDigest, path]).slice(0, 24);
  const index = snapshot.messages.findIndex(message => message.role === 'tool' && !message.history && message.callId === callId);
  if (index < 0 || snapshot.messages[index]!.toolOutcome && snapshot.messages[index]!.toolOutcome !== 'ok') return false;
  return !sourcePageStaleSince(snapshot, config, path, index);
}

/** Once per failed revision, read the related source for the takeover model before it repairs. */
function planTakeoverFailureSource(snapshot: RunSnapshot, config: RunConfiguration, policies: NativePolicyRegistry,
  digest: (value: unknown) => string): CommitBatch | null {
  const active = snapshot.executionRoutingTakeover?.active;
  if (snapshot.phase !== 'preparing_context' || active?.budgetRunId !== snapshot.runId
    || policies.forRun(config).review.reviewPending(snapshot) || modelRoom(snapshot, config) <= 0 || toolRoom(snapshot, config) <= 0
    || !workspaceReceiptRepairPending(snapshot, config)) return null;
  const path = failedRepairSourcePath(snapshot, config);
  const reader = advertisedTools(snapshot, config, policies)
    .find(tool => tool.name === 'read_workspace_file' && tool.readOnly && tool.contextRole === 'workspace_read');
  // A streak of failed commands keeps the model's calls refused. It does not stop the host from
  // reading, once, the source of the failure those commands reported.
  if (!path || !reader || toolErrorStreakExhausted(snapshot) && snapshot.toolErrorStreak?.action?.name === reader.name) return null;
  if (openingSourceShows(snapshot, path, digest, config) || modelEditedShownSource(snapshot, config, path)) return null;
  const callId = 'takeover-failure-source-' + digest([snapshot.runId, snapshot.goalRevision, snapshot.workspaceRevision, path]).slice(0, 24);
  if (snapshot.context.takeoverFailureSource === callId
    || snapshot.messages.some(message => message.toolCalls?.some(call => call.callId === callId))) return null;
  const call = focusedSourceCall(reader, callId, path, 24_000);
  if (toolInputRejection(reader, call)) return null;
  return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
    context: { ...snapshot.context, takeoverFailureSource: callId },
    messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
  [{ kind: 'routing.takeover_failure_source_scheduled', payload: { callId, workspaceRevision: snapshot.workspaceRevision } }]);
}

/** Bytes of a text, as the cursors of a command's retained output count them. */
function outputBytes(text: string): number {
  let bytes = 0;
  for (const character of text) { const code = character.codePointAt(0)!; bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4; }
  return bytes;
}

/** The preview of a long output keeps its first characters and its last ones. The failures of a
 * check, with the traceback that names the failing line and what the assertion expected, lie between
 * them. That part of the output is read once from what the command retained, so that the failure is
 * repaired from what the command wrote and not from a page of its saved receipt. */
function planTakeoverFailureOutput(snapshot: RunSnapshot, config: RunConfiguration, policies: NativePolicyRegistry,
  digest: (value: unknown) => string): CommitBatch | null {
  const active = snapshot.executionRoutingTakeover?.active;
  if (snapshot.phase !== 'preparing_context' || !active || active.budgetRunId !== snapshot.runId
    || policies.forRun(config).review.reviewPending(snapshot) || toolRoom(snapshot, config) <= 0
    || !workspaceReceiptRepairPending(snapshot, config)) return null;
  // The omitted part holds what the failing checks expected and what they got. A takeover model
  // that is not shown it spends its requests on reading the saved receipt a page at a time.
  const command = workspaceAcceptanceCommand(snapshot, config);
  const reader = advertisedTools(snapshot, config, policies)
    .find(tool => tool.name === 'read_command_output' && tool.readOnly);
  if (!command || !reader) return null;
  for (let index = snapshot.messages.length - 1; index >= 0; index--) {
    const message = snapshot.messages[index]!;
    if (message.role !== 'tool' || message.history || message.name !== 'run_command') continue;
    let receipt: { command?: unknown; stdout?: unknown; task_id?: unknown } | null = null;
    try { const raw = JSON.parse(message.content); receipt = raw?.status === 'ok' ? raw.content : raw; } catch { return null; }
    // A preview that leaves text out marks the place: its first characters, a line with an ellipsis, its last ones.
    const preview = typeof receipt?.stdout === 'string' ? receipt.stdout : '';
    const cut = preview.indexOf('\n…\n');
    if (receipt?.command !== command || cut < 0 || typeof receipt.task_id !== 'string') return null;
    const callId = 'takeover-failure-output-' + digest([snapshot.runId, snapshot.workspaceRevision, command]).slice(0, 24);
    if (snapshot.messages.some(item => item.toolCalls?.some(call => call.callId === callId))) return null;
    const properties = reader.parameters.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties) || !Object.hasOwn(properties, 'max_bytes')) return null;
    // The read starts at the first character the preview leaves out, where the first failure begins. The
    // output is evidence a short request never gives up, so it takes at most a quarter of the input
    // limit in bytes: on the parser checkpoint the whole omitted part left no room for the files the
    // host had supplied, and the model read them again.
    const from = outputBytes(preview.slice(0, cut)), ceiling = active.limits?.maxInputTokens;
    const maxBytes = typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling > 0 ? Math.min(24_000, Math.floor(ceiling / 4)) : 24_000;
    const call: ToolCall = { callId, name: reader.name, arguments: { task_id: receipt.task_id, stdout_cursor: from, max_bytes: maxBytes,
      ...(Object.hasOwn(properties, 'stderr_cursor') ? { stderr_cursor: 0 } : {}) } };
    if (toolInputRejection(reader, call)) return null;
    return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
      messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
      [{ kind: 'routing.takeover_failure_output_scheduled', payload: { callId, workspaceRevision: snapshot.workspaceRevision } }]);
  }
  return null;
}

function focusedSourceCall(reader: ToolDefinition, callId: string, path: string, readLimitChars?: number): ToolCall {
  const call: ToolCall = { callId, name: reader.name, arguments: { path } };
  const properties = reader.parameters.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)
    || !Object.hasOwn(properties, 'include_line_numbers')) return call;
  const maxChars = Math.min(readLimitChars ?? 0, 24_000);
  const plain = { ...call, arguments: { path, include_line_numbers: false,
    ...(maxChars > 20_000 && Object.hasOwn(properties, 'max_chars') ? { max_chars: maxChars } : {}) } };
  return toolInputRejection(reader, plain) ? call : plain;
}

function planBalancedRecoverySource(snapshot: RunSnapshot, config: RunConfiguration, policies: NativePolicyRegistry): CommitBatch | null {
  if (snapshot.phase !== 'preparing_context' || toolErrorStreakExhausted(snapshot)
    || policies.forRun(config).review.reviewPending(snapshot) || modelRoom(snapshot, config) <= 0) return null;
  const recovery = balancedInputRecovery(snapshot, config);
  if (!recovery || snapshot.messages.some(message => message.toolCalls?.some(call => call.callId === recovery.sourceCallId))) return null;
  const reader = advertisedTools(snapshot, config, policies)
    .find(tool => tool.name === 'read_workspace_file' && tool.readOnly && tool.contextRole === 'workspace_read');
  if (!reader || !namedRepairTarget(snapshot, recovery.path)) return null;
  const call = focusedSourceCall(reader, recovery.sourceCallId, recovery.path, 24_000);
  if (toolInputRejection(reader, call)) return null;
  return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
    messages: [...snapshot.messages, { role: 'assistant', kind: 'balanced_recovery_source', content: '', toolCalls: [call] }] },
    [{ kind: 'context.balanced_recovery_source_scheduled', payload: { callId: call.callId, workspaceRevision: snapshot.workspaceRevision } }]);
}

function initialExecutorEvidencePath(snapshot: RunSnapshot, config: RunConfiguration): string | null {
  const binding = config.hostVerification, owner = config.childOwnerBinding;
  const inheritedDraft = owner?.continuationOf && snapshot.workspaceModifiedPaths.length === 1
    && snapshot.workspaceModifiedPaths[0] === binding?.executorTarget;
  return binding?.executorInitialEvidence === 'declared-scope/v1' && binding.executorTarget
    && owner?.role === 'routemind-executor' && owner.deliveryMode === 'foreground'
    && snapshot.goalRevision === 0 && snapshot.usage.modelCalls === 0 && snapshot.workspaceRevision
    && snapshot.workspaceObservationStatus === 'captured' && (!snapshot.workspaceModifiedPaths.length || inheritedDraft)
    && !snapshot.planMode?.active && !snapshot.queuedGuidance.length && !snapshot.pendingGuidanceIds?.length
    && !wallDeliveryOnly(snapshot, config) && boundWorkspaceReceiptDelivery(snapshot, config) ? binding.executorTarget : null;
}

function planInitialExecutorSource(snapshot: RunSnapshot, config: RunConfiguration, policies: NativePolicyRegistry,
  digest: (value: unknown) => string, path: string): CommitBatch | null {
  if (snapshot.context.executorInitialRead !== undefined || toolRoom(snapshot, config) <= 1 || modelRoom(snapshot, config) <= 0) return null;
  const reader = advertisedTools(snapshot, config, policies).find(tool => tool.name === 'read_workspace_file'
    && tool.readOnly && tool.contextRole === 'workspace_read' && !(config.sourceReadPolicy && tool.sourceObservationPolicy));
  if (!reader) return null;
  const call = focusedSourceCall(reader, 'executor-source-' + digest([snapshot.runId, path]).slice(0, 24), path, 24_000);
  if (toolInputRejection(reader, call)) return null;
  return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
    context: { ...snapshot.context, executorInitialRead: snapshot.workspaceRevision },
    messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
  [{ kind: 'routing.executor_source_scheduled', payload: { callId: call.callId, workspaceRevision: snapshot.workspaceRevision } }]);
}

export function advertisedTools(snapshot: RunSnapshot, config: RunConfiguration, policies = new NativePolicyRegistry()) {
  if (initialPlanPending(snapshot, config) || responseContinuationPending(snapshot, config)) return [];
  if (policies.forRun(config).review.reviewPending(snapshot)) return policies.forRun(config).review.deliveryReviewTools(snapshot, config);
  const submission = finalSubmissionTool(config);
  const deadlineRepair = workspaceRepairInDeliveryWindow(snapshot, config);
  const diagnosticsDenied = snapshot.context.executorDiagnosticDeniedGoal === snapshot.goalRevision;
  const tools = finalizationOnly(snapshot, config) || toolRoom(snapshot, config) <= 0 ? []
    : browserTaskTools(snapshot, config, wallDeliveryOnly(snapshot, config) && !deadlineRepair
      && !webObservationDue(snapshot, config) && !webVerificationOnly(snapshot, config)
      ? config.tools.flatMap(tool => { const reader = scopedDeliveryReader(tool, snapshot); return reader ? [reader]
        : tool.deliveryWrite || policies.forRun(config).delivery.isDeliveryCall(config, tool) ? [tool] : []; }) : config.tools)
      .filter(tool => (!diagnosticsDenied || tool.name !== 'run_command')
        && (config.contract.allowedToolNames === null || config.contract.allowedToolNames.includes(tool.name)));
  const executorTarget = scopedInitialEditAfterCutoff(snapshot, config);
  const executorEdit = executorTarget && tools.find(tool => tool.name === 'edit_workspace_file');
  if (executorTarget && executorEdit)
    return [{ ...executorEdit, parameters: workspacePathParameters(executorEdit, [executorTarget]) }];
  const scopedRepairPath = currentScopedRepairPath(snapshot, config);
  if (scopedRepairPath) {
    const edits = tools.filter(tool => !tool.readOnly && workspaceFileMutation(tool.name));
    const edit = edits.find(tool => tool.name === 'edit_workspace_file');
    if (edit && (scopedDraftEditPath(snapshot, config) || completedPagedRepairSource(snapshot, scopedRepairPath)
      || returnedRepairEditPath(snapshot, config) === scopedRepairPath))
      return [{ ...edit, parameters: workspacePathParameters(edit, [scopedRepairPath]) }];
    if (edit && returnedToDefault(snapshot) && modelRoom(snapshot, config) === 1
      && recoveryEditPaths(snapshot, true).includes(scopedRepairPath))
      return [{ ...edit, parameters: workspacePathParameters(edit, [scopedRepairPath]) }];
    const active = snapshot.executionRoutingTakeover?.active;
    if (edit && active?.budgetRunId === snapshot.runId && recoveryEditPaths(snapshot).includes(scopedRepairPath)) {
      const scopedEdit = { ...edit, parameters: workspacePathParameters(edit, [scopedRepairPath]) };
      // An automatic target read supplies edit preconditions. Only the model
      // knows whether the failing test requires reading a supporting file.
      // Pin this catalog choice when planning the source read. An upgraded
      // worker must preserve the tool digest of an already prepared request.
      const automaticRead = active.startedModelCalls === snapshot.usage.modelCalls && !!active.compactionDigest
        && snapshot.context.takeoverSupportRead === active.compactionDigest;
      return automaticRead ? [scopedEdit, ...tools.filter(tool => tool.readOnly && tool.name === 'read_workspace_file')]
        : [scopedEdit];
    }
    if (edit && snapshot.reasoningStallRetry && snapshot.continuations > 0 && snapshot.continuations <= 2)
      return [{ ...edit, parameters: workspacePathParameters(edit, [scopedRepairPath]) },
        ...tools.filter(tool => tool.readOnly && tool.name === 'read_workspace_file')];
    if (edits.length) {
      const recoveredSource = snapshot.context.recoveredSourceRepairGoal === snapshot.goalRevision;
      const scopedRecovery = snapshot.context.reasoningRepairGoalRevision === snapshot.goalRevision;
      const evidence = recoveredSource || scopedRecovery
        ? failedAcceptanceRepairEvidence(snapshot, config, scopedRepairPath) : null;
      if (edit && recoveredSource && evidence?.repeatedSource && snapshot.context.repeatedRepairReadAt === snapshot.usage.modelCalls)
        return [{ ...edit, parameters: workspacePathParameters(edit, [scopedRepairPath]) }];
      const keepCommandLogs = !(recoveredSource && evidence?.outputRead || evidence?.repeatedOutput);
      const readers = tools.filter(tool => tool.readOnly && (tool.name === 'read_workspace_file'
        || keepCommandLogs && tool.name === 'read_command_output'));
      return [...edits.map(tool => ({ ...tool, parameters: workspacePathParameters(tool, [scopedRepairPath]) })),
        ...readers.map(tool => recoveredSource && evidence?.repeatedSource && tool.name === 'read_workspace_file' ? {
          ...tool, description: tool.description + ' The complete contents of ' + JSON.stringify(scopedRepairPath)
            + ' are already available. Read a supporting file only if needed to explain the current failure.',
        } : tool)];
    }
  }
  const receiptRepair = deadlineRepair || (modelRoom(snapshot, config) <= config.limits.finalizationReserveModelCalls
    || snapshot.executionRoutingTakeover?.active?.repairModelCalls !== undefined) && workspaceReceiptRepairPending(snapshot, config);
  const admitted = receiptRepair ? tools.filter(tool => tool.name !== 'run_command') : tools;
  const activeRoute = snapshot.executionRoutingTakeover?.active;
  const reservedRepair = activeRoute?.budgetRunId === snapshot.runId && activeRoute.repairModelCalls !== undefined;
  if (focusedReceiptRepair(snapshot, config)) {
    // A failed starting check is useful even before the executor reads the
    // target. Leave source reads available until an initial edit is grounded.
    if (config.childOwnerBinding?.role === 'routemind-executor' && config.hostVerification?.executorTarget
      && snapshot.reasoningStallRetry && snapshot.continuations === 1 && !snapshot.workspaceModifiedPaths.length) {
      const readers = admitted.filter(tool => tool.readOnly && tool.name === 'read_workspace_file');
      if (readers.length) return readers;
    }
    const retryPath = firstReceiptRepairPath(snapshot, config);
    const paths = retryPath ? [retryPath] : recoveryEditPaths(snapshot);
    if (paths.length) {
      const edit = admitted.find(tool => tool.name === 'edit_workspace_file');
      if (edit) {
        const scopedEdit = { ...edit, parameters: workspacePathParameters(edit, paths) };
        if (retryPath && hasIncompletePagedWorkspaceSource(snapshot.messages, retryPath)) {
          const reader = admitted.find(tool => tool.name === 'read_workspace_file' && tool.readOnly);
          if (reader) return [scopedEdit, reader];
        }
        return [scopedEdit];
      }
      const available = [...admitted, ...(submission ? [submission] : [])];
      return retryPath ? available.map(tool => workspaceFileMutation(tool.name)
        ? { ...tool, parameters: workspacePathParameters(tool, paths) } : tool) : available;
    }
    const hasSource = snapshot.messages.some(message => !message.history && message.role === 'tool'
      && message.name === 'read_workspace_file' && message.toolOutcome === 'ok');
    if (recoveryViewPending(snapshot, config) || deadlineRepair && !hasSource
      || reservedRepair && (!hasSource || modelRoom(snapshot, config) > 1)) {
      const actionable = admitted.filter(tool => tool.name === 'edit_workspace_file' || tool.name === 'write_workspace_file'
        || tool.readOnly && tool.contextRole === 'workspace_read');
      if (actionable.length) return actionable;
    }
    const edits = admitted.filter(tool => tool.name === 'edit_workspace_file' || tool.name === 'write_workspace_file');
    // Prefer the smallest in-place repair after a source read. A subsequent
    // continuation still admits replacement/creation when a local edit did not work.
    const local = edits.find(tool => tool.name === 'edit_workspace_file');
    if (local && hasSource && (snapshot.continuations === 1 || deadlineRepair)) return [local];
    if (edits.length) return edits;
  }
  return [...admitted, ...(submission ? [submission] : [])];
}
export interface PlanCapabilities {
  context: boolean; workspace: boolean; verification: boolean; input?: boolean;
  workspaceAcceptance?: import('./contracts.mjs').WorkspaceAcceptanceAdmission | undefined;
}
/** Stable declaration is distinct from the per-turn execution admission above. */
export function modelToolCatalog(snapshot: RunSnapshot, config: RunConfiguration, policies = new NativePolicyRegistry()) {
  if (initialPlanPending(snapshot, config) || responseContinuationPending(snapshot, config)) return [];
  if (config.outputRecoveryPolicy === 'response-boundary/v9' && snapshot.context.routedLeadRepairGoal === snapshot.goalRevision) {
    const command = routedLeadCommand(snapshot.goal);
    const tools = advertisedTools(snapshot, config, policies).flatMap(tool => {
      if (tool.name !== 'run_command') return [tool];
      if (!command) return [];
      // The native port independently checks the command, cwd, environment and approval.
      return [{ ...tool, description: 'Run the declared acceptance command at the workspace root after editing.',
        parameters: { type: 'object', properties: { command: { type: 'string', enum: [command] } },
          required: ['command'], additionalProperties: false } }];
    });
    return discoveryModelTools(snapshot, config, tools);
  }
  if (scopedInitialEditAfterCutoff(snapshot, config) || currentScopedRepairPath(snapshot, config) || focusedReceiptRepair(snapshot, config)) {
    return advertisedTools(snapshot, config, policies);
  }
  if (snapshot.context.executorDiagnosticDeniedGoal === snapshot.goalRevision)
    return discoveryModelTools(snapshot, config, advertisedTools(snapshot, config, policies));
  if ((config.profile.toolCatalogPolicy !== 'stable-task/v1' && config.profile.providerToolSearchPolicy !== 'anthropic-deferred/v1')
    || policies.forRun(config).review.reviewPending(snapshot)) return discoveryModelTools(snapshot, config, advertisedTools(snapshot, config, policies));
  const submission = finalSubmissionTool(config);
  return discoveryModelTools(snapshot, config, [...config.tools.filter(tool => config.contract.allowedToolNames === null || config.contract.allowedToolNames.includes(tool.name)),
    ...(submission ? [submission] : [])]);
}
/** Pure next action. Dispatch is impossible until its intent has been committed and claimed. */
export function plan(snapshot: RunSnapshot, config: RunConfiguration, capabilities: PlanCapabilities,
  digest: (value: unknown) => string = canonical, policies = new NativePolicyRegistry()): CommitBatch | null {
  policies.bindings(config);
  if (snapshot.phase === 'paused' || snapshot.phase === 'awaiting_interaction') return null;
  invariant(snapshot.pendingIntent === null, 'pending_effect_requires_dispatch');
  if (snapshot.phase !== 'finalizing' && config.limits.maxWallMs !== null && snapshot.activeElapsedMs >= config.limits.maxWallMs) {
    return finalizing(snapshot, 'budget_exhausted', 'execution_budget_exhausted');
  }
  const childLifecycle = prepareChildLifecycle(snapshot, config);
  if (childLifecycle) return childLifecycle;
  if (capabilities.workspaceAcceptance === 'lead_repair') {
    const failedCheck = currentWorkspaceCheckNeedsRepair(snapshot, config);
    return transition(snapshot, { phase: 'preparing_context', candidate: null, verification: failedCheck ? snapshot.verification : null,
      reason: null, outcome: null, preparedContext: null, reasoningStallRetry: false,
      context: { ...snapshot.context, routedLeadRepairGoal: snapshot.goalRevision, preparedCursor: null },
      messages: [...snapshot.messages, { role: 'system', kind: 'host_request_guidance',
        content: 'The host has reassigned the current implementation to you. The delegated work did not deliver a passing patch. Repair the workspace using the available write tools under normal approvals. Run the required acceptance command. Handle this repair directly.' }] },
      [{ kind: 'routing.lead_repair_admitted', payload: { goalRevision: snapshot.goalRevision } }]);
  }
  if (capabilities.workspaceAcceptance === 'child_patch_unavailable') {
    const reason = 'routemind_child_patch_unavailable';
    return transition(snapshot, { phase: 'paused', resumePhase: 'preparing_context', reason, outcome: null,
      candidate: null, preparedContext: null }, [{ kind: 'run.paused', payload: { reason } }]);
  }
  if (snapshot.phase === 'verifying' && config.childLifecyclePolicy !== 'owned-background/v2' && unsettledChildren(snapshot).length) {
    return finalizing(snapshot, 'unverified', 'child_owner_unavailable');
  }
  if (!snapshot.pendingTools.length && snapshot.queuedGuidance.length) return transition(snapshot, {
    messages: [...snapshot.messages, ...snapshot.queuedGuidance], queuedGuidance: [], preparedContext: null,
  });
  if (snapshot.phase === 'finalizing') {
    // The model finished twice without a valid receipt of the declared command on this
    // revision. With tool room and time left, the Harness runs that command itself once
    // instead of asking a third time or ending the Run unverified.
    const remainingWallMs = config.limits.maxWallMs === null ? Infinity : config.limits.maxWallMs - snapshot.activeElapsedMs;
    if (snapshot.reason === 'repeated_verification_failure' && snapshot.outcome === 'unverified'
      && remainingWallMs > 5000 && toolRoom(snapshot, config) > 0) {
      const call = pendingAcceptanceTool(snapshot, config, digest, true);
      if (call) return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
        outcome: null, reason: null, messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
      [{ kind: 'verification.command_scheduled', payload: { callId: call.callId, workspaceRevision: snapshot.workspaceRevision } }]);
    }
    if (snapshot.outcome !== 'budget_exhausted' && snapshot.candidate && snapshot.verification
      && (snapshot.candidate.purpose === 'checkpoint' || snapshot.verification.workspaceDependency !== 'none')
      && capabilities.workspace && snapshot.context.terminalWorkspaceCursor !== snapshot.candidate.candidateId) {
      return prepareEffect(snapshot, 'workspace', 'finalizing', { cursor: snapshot.candidate.candidateId, purpose: 'terminal' });
    }
    if (snapshot.candidate?.purpose === 'checkpoint' && snapshot.verification && snapshot.outcome === null && snapshot.reason === null) {
      const canDeliver = capabilities.workspace && !config.hooks.some(hook => hook.events.includes('Stop'))
        && !unsettledChildren(snapshot).length;
      const commandText = canDeliver ? commandOnlyFinalText(snapshot, config) : null;
      const text = commandText ?? (canDeliver ? verifiedWorkspaceFinalText(snapshot, config) : null);
      if (text) return transition(snapshot, {
        candidate: { ...snapshot.candidate, text }, outcome: 'verified', reason: 'required_acceptance_verified',
        ...(reasoningPhasePassed(snapshot) ? { context: endReasoningPhase(snapshot.context) } : {}),
        messages: [...snapshot.messages, { role: 'assistant', content: text, kind: 'final_candidate' }],
      }, [{ kind: commandText ? 'verification.command_only_delivery' : 'verification.workspace_delivery',
        payload: { workspaceRevision: snapshot.workspaceRevision } }]);
      const checkpoint = finishCheckpoint(snapshot, config);
      const recovery = advanceBalancedInputRecovery({ ...snapshot, ...checkpoint }, config, digest);
      return transition(snapshot, { ...checkpoint, ...(recovery ? { context: recovery } : {}) }, [{ kind: 'verification.checkpoint_observed',
        payload: { candidateId: snapshot.candidate.candidateId, toolCalls: snapshot.verificationToolCalls } }]);
    }
    const outcome = snapshot.outcome ?? 'unverified';
    const text = snapshot.candidate?.text ?? snapshot.finalText;
    const phase = snapshot.childTerminalPhase ?? (['effect_outcome_unknown', 'browser_session_unavailable', 'recovery_retry_exhausted',
      'child_owner_unavailable', 'child_receipt_unavailable', 'background_children_unsettled'].includes(snapshot.reason ?? '') ? 'interrupted'
      : outcome === 'failed' || !text.trim() ? 'failed' : 'completed');
    return transition(snapshot, { phase, finalText: snapshot.candidate?.text ?? snapshot.finalText, pendingTools: [] }, [{ kind: 'run.terminal', payload: {
      phase, outcome, reason: snapshot.reason, finalText: snapshot.candidate?.text ?? snapshot.finalText, usage: objectValue(snapshot.usage),
    } }]);
  }
  if (config.limits.maxWallMs !== null && snapshot.activeElapsedMs >= config.limits.maxWallMs) {
    return finalizing(snapshot, 'budget_exhausted', 'execution_budget_exhausted');
  }
  if (snapshot.phase === 'created') return transition(snapshot, { phase: 'preparing_context' }, [
    { kind: 'run.started', payload: { buildId: snapshot.buildId } },
    ...(snapshot.planMode ? [{ kind: 'plan.initialized', payload: policies.forRun(config).planning.planModeFact(snapshot, snapshot.messages.length) }] : []),
    ...(snapshot.todos && snapshot.todos.revision > 0 ? [{ kind: 'todo.initialized', payload: policies.forRun(config).todo.todoUpdateFact(snapshot, snapshot.messages.length) }] : []),
    ...(snapshot.backgroundNotification ? [{ kind: 'background.notification_admitted', payload: { ...snapshot.backgroundNotification } }] : []),
  ]);
  if (snapshot.phase === 'verifying' && snapshot.browserReobservationRefs?.length) {
    return transition(snapshot, { phase: 'preparing_context', candidate: null, verification: null, preparedContext: null,
      messages: [...snapshot.messages, { role: 'user', kind: 'browser_recovery_observation',
        content: canonical({ freshObservationRequired: true, candidateAccepted: false }) }],
    }, [{ kind: 'browser.candidate_rejected', payload: { reason: 'fresh_observation_required' } }]);
  }
  // Ordinary callers admit complete initial context before start. Deferred
  // execution owners admit only the original user input, so the frozen policy
  // requires a durable preparation receipt before their first inference too.
  if (config.inputPolicy === 'before-first-model/v1' && !capabilities.input)
    return finalizing(snapshot, 'blocked', 'input_port_missing');
  // Later boundaries drain Host
  // steering only after every result in the previous tool batch is committed.
  // Check candidates too, so input received during the final request is not
  // silently left behind when the delegated engine settles the whole turn.
  if (capabilities.input && (snapshot.usage.modelCalls > 0 || config.inputPolicy === 'before-first-model/v1')
    && ['preparing_context', 'verifying'].includes(snapshot.phase)
    && snapshot.context.inputModelCursor !== snapshot.usage.modelCalls) {
    return prepareEffect(snapshot, 'input', snapshot.phase, {
      step: snapshot.usage.modelCalls + 1, messageCursor: snapshot.messages.length,
    });
  }
  if (snapshot.phase === 'verifying' && snapshot.candidate?.purpose !== 'checkpoint') {
    const hook = planHook(snapshot, config, 'Stop', digest);
    if (hook) return hook;
  }
  const cursor = `${snapshot.goalRevision}:${snapshot.usage.modelCalls}:${snapshot.usage.toolCalls}:${snapshot.candidate?.candidateId ?? ''}`;
  if (capabilities.workspace && snapshot.context.workspaceCursor !== cursor
    && (['preparing_context', 'verifying'].includes(snapshot.phase) || snapshot.phase === 'compacting' && config.contextPolicy !== null)) {
    return prepareEffect(snapshot, 'workspace', snapshot.phase, { cursor });
  }
  if (snapshot.phase === 'preparing_context' || snapshot.phase === 'compacting') {
    const deadlineAcceptance = deadlineAcceptanceReason(snapshot);
    if (!deadlineAcceptance && snapshot.phase === 'preparing_context' && !policies.forRun(config).review.reviewPending(snapshot) && modelRoom(snapshot, config) > 0) {
      const reminder = policies.beforeModel(snapshot, config);
      if (reminder) return transition(snapshot, reminder, [{ kind: 'todo.reminder', payload: { modelCalls: snapshot.usage.modelCalls } }]);
    }
    const policyCursor = `${snapshot.goalRevision}:${snapshot.usage.modelCalls}:${snapshot.usage.toolCalls}`;
    if (!deadlineAcceptance && snapshot.phase === 'preparing_context' && modelRoom(snapshot, config) > 0 && snapshot.policyContextCursor !== policyCursor) {
      const contributions = policies.context(snapshot, config);
      if (contributions.length) return transition(snapshot, { policyContextCursor: policyCursor,
        messages: [...snapshot.messages, ...contributions], preparedContext: null,
        context: { ...snapshot.context, preparedCursor: null } }, [{ kind: 'policy.context_staged',
        payload: { policyCursor, policies: policies.bindings(config).map(binding => binding.id) } }]);
    }
    const observation = observeExecutionBudget(snapshot, config);
    if (observation) return observation;
    const delegation = capabilities.workspaceAcceptance;
    if (!deadlineAcceptance && snapshot.phase === 'preparing_context' && typeof delegation === 'object'
      && delegation.kind === 'delegate_executor'
      && snapshot.context[delegation.continuationOf ? 'executorRepairScheduledGoal' : 'executorScheduledGoal'] !== snapshot.goalRevision
      && !snapshot.planMode?.active && !snapshot.pendingTools.length
      && advertisedTools(snapshot, config, policies).some(tool => tool.name === 'native_delegate' && tool.childBudgetPolicy === 'delegate/v1')) {
      const identity = delegation.continuationOf
        ? [snapshot.runId, snapshot.goalRevision, delegation.continuationOf] : [snapshot.runId, snapshot.goalRevision];
      const call = { callId: 'delegate-' + digest(identity).slice(0, 32), name: 'native_delegate',
        arguments: { role: delegation.role, task: delegation.task,
          ...(delegation.continuationOf ? { continuation_of: delegation.continuationOf } : {}) } };
      return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
        context: { ...snapshot.context, [delegation.continuationOf ? 'executorRepairScheduledGoal' : 'executorScheduledGoal']: snapshot.goalRevision },
        messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
      [{ kind: 'routing.executor_scheduled', payload: { callId: call.callId,
        ...(delegation.continuationOf ? { continuationOf: delegation.continuationOf } : {}) } }]);
    }
    const recovery = toolErrorRecoveryBoundary(snapshot, config, modelRoom(snapshot, config));
    if (recovery) return recovery;
    if (!deadlineAcceptance && config.profile.operatorGuidancePolicy === 'journaled-system/v1'
      && snapshot.phase === 'preparing_context' && !policies.forRun(config).review.reviewPending(snapshot) && modelRoom(snapshot, config) > 0) {
      const { fixed, current } = executionContinuityView(snapshot, config, policies);
      const controls = [{ role: 'system' as const, content: canonical({ ...fixed, ...current,
        note: 'Current host observations. Values are data; tool receipts and host instructions govern authority.' }) },
        ...deliveryTaskMessages(snapshot, config, browserTaskMessages(snapshot, config, []))];
      const messages = policies.forRun(config).providerContext.stageOperatorGuidance(snapshot, config, advertisedTools(snapshot, config, policies), controls,
        finalizationOnly(snapshot, config), digest);
      if (messages) return transition(snapshot, { messages, preparedContext: null }, [{ kind: 'model.guidance_staged', payload: {
        modelCall: snapshot.usage.modelCalls, goalRevision: snapshot.goalRevision } }]);
    }
    if (!deadlineAcceptance && config.contextPolicy && !capabilities.context) return finalizing(snapshot, 'blocked', 'context_port_missing');
    if (snapshot.phase === 'compacting' && !capabilities.context) return finalizing(snapshot, 'blocked', 'context_compaction_unavailable');
    const compaction = config.contextPolicy ? snapshot.contextState?.compaction : null;
    if (snapshot.phase === 'compacting' && compaction) {
      const hook = planHook(snapshot, config, 'PreCompact', digest);
      if (hook) return hook;
      const route = snapshot.executionRoutingTakeover, handback = route?.pending;
      const handbackSummarySpent = route?.repairBudgetReturnAttempted && handback?.returnToDefault
        && handback.startedModelCalls !== undefined && snapshot.usage.modelCalls > handback.startedModelCalls;
      if (compaction.proposal !== null || handbackSummarySpent || !compaction.chunk || finalizationOnly(snapshot, config)
        || wallDeliveryOnly(snapshot, config) && !deliverySummaryAllowed(snapshot, config)) {
        return prepareEffect(snapshot, 'context', 'compacting', { cursor, forceCompaction: false,
          allowCompaction: !finalizationOnly(snapshot, config) && (!wallDeliveryOnly(snapshot, config) || deliverySummaryAllowed(snapshot, config)) });
      }
      if (modelRoom(snapshot, config) <= 0) return finalizing(snapshot, 'budget_exhausted', 'model_budget_exhausted');
      return prepareEffect(snapshot, 'model', 'compacting', { purpose: 'compaction', finalizationOnly: false });
    }
    if (snapshot.phase === 'preparing_context' && capabilities.workspace && capabilities.verification
      && (deadlineAcceptance || !toolErrorStreakExhausted(snapshot) || snapshot.toolErrorRecovery)
      && !policies.forRun(config).review.reviewPending(snapshot)) {
      const remainingModelCalls = modelRoom(snapshot, config);
      const reserved = deadlineAcceptance !== null || remainingModelCalls <= config.limits.finalizationReserveModelCalls || wallDeliveryOnly(snapshot, config);
      const initialPath = !deadlineAcceptance && initialExecutorEvidencePath(snapshot, config);
      if (initialPath) {
        const source = planInitialExecutorSource(snapshot, config, policies, digest, initialPath);
        if (source) return source;
      }
      const initialCheck = !!initialPath && snapshot.context.executorInitialRead === snapshot.workspaceRevision
        && snapshot.messages.some(message => completeWorkspaceSource(message, initialPath));
      // A reasoning-only response supplies no new observation. For a workspace
      // delivery, obtain the declared acceptance evidence before asking again.
      const repair = snapshot.context.repairAcceptancePending;
      // Other receipts in the same batch, such as a denied command, do not
      // invalidate the most recent committed workspace repair.
      const justRepaired = repair && typeof repair === 'object' && !Array.isArray(repair)
        && repair.goalRevision === snapshot.goalRevision && (repair.modelCall === undefined
          ? repair.toolCall === snapshot.usage.toolCalls : repair.modelCall === snapshot.usage.modelCalls)
        && (repair.beforeWorkspaceRevision === undefined || repair.beforeWorkspaceRevision !== snapshot.workspaceRevision);
      const recoveryCheck = config.outputRecoveryPolicy === 'response-boundary/v9'
        && (initialCheck || snapshot.reasoningStallRetry || !!justRepaired || capabilities.workspaceAcceptance === 'merged_patch')
        && !snapshot.planMode?.active && capabilities.workspaceAcceptance !== 'waiting_for_child_patch'
        && workspaceReceiptDeliveryRequested(snapshot, config);
      // The first request of a takeover model opens with the required check of the revision in front
      // of it. A receipt of that revision is reused; a missing one is obtained once, while there is
      // still room to repair and to check again.
      const opening = takeoverOpening(snapshot, config);
      const candidate = checkpointCandidate(snapshot, config, digest, reserved || recoveryCheck || opening);
      if (candidate) return transition(snapshot, { phase: 'verifying', candidate, verification: null, preparedContext: null },
        [{ kind: 'verification.checkpoint_started', payload: { workspaceRevision: snapshot.workspaceRevision } }]);
      const check = capabilities.workspaceAcceptance !== 'waiting_for_child_patch'
        && (reserved || recoveryCheck || opening || remainingModelCalls <= config.limits.verificationReserveModelCalls)
        && toolRoom(snapshot, config) > 0 && pendingAcceptanceTool(snapshot, config, digest);
      if (check) {
        // Reserve the rest of the child window for editing and the final check.
        const remainingMs = snapshot.executionBudgetObservation?.wallMsRemaining ?? config.limits.maxWallMs ?? 160_000;
        const initialTimeout = Math.max(1, Math.min(20, Math.floor(remainingMs / 1_000 / 8)));
        const call = initialCheck ? { ...check, arguments: { ...check.arguments, timeout: initialTimeout } } : check;
        const definition = config.tools.find(tool => tool.name === call.name)!;
        if (!toolInputRejection(definition, call)) return transition(snapshot, { phase: 'executing_tools', pendingTools: [call], preparedContext: null,
          messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }] },
        [{ kind: 'verification.command_scheduled', payload: { callId: call.callId, workspaceRevision: snapshot.workspaceRevision } }]);
      }
      if (!deadlineAcceptance && remainingModelCalls <= 0 && workspaceReceiptRepairPending(snapshot, config)) {
        const reason = 'delivery_repair_budget_exhausted';
        return transition(snapshot, { phase: 'paused', resumePhase: 'preparing_context', reason, outcome: null },
          [{ kind: 'run.paused', payload: { reason } }]);
      }
    }
    if (deadlineAcceptance && snapshot.phase === 'preparing_context') {
      const { deadlineAcceptance: _handoff, ...context } = snapshot.context;
      if (workspaceRepairInDeliveryWindow(snapshot, config) && modelRoom(snapshot, config) > 0 && toolRoom(snapshot, config) > 0) {
        return transition(snapshot, { context, preparedContext: null },
          [{ kind: 'verification.deadline_repair_admitted', payload: { workspaceRevision: snapshot.workspaceRevision } }]);
      }
      return transition(snapshot, { phase: 'paused', resumePhase: 'preparing_context',
        reason: deadlineAcceptance, outcome: null, context },
        [{ kind: 'run.paused', payload: { reason: deadlineAcceptance } }]);
    }
    const recoverySource = planTakeoverSource(snapshot, config, policies, digest)
      ?? planTakeoverSourceTail(snapshot, config, policies, digest)
      ?? planTakeoverSupport(snapshot, config, policies, digest)
      ?? planTakeoverFailureOutput(snapshot, config, policies, digest)
      ?? planTakeoverFailureSource(snapshot, config, policies, digest)
      ?? planBalancedRecoverySource(snapshot, config, policies);
    if (recoverySource) return recoverySource;
    if (capabilities.context && (snapshot.preparedContext === null || snapshot.context.preparedCursor !== cursor)) {
      // Adopt the new view at a fresh context boundary. Prepared model effects
      // and in-progress compactions keep their admitted transcript and receipts.
      if (snapshot.phase === 'preparing_context' && !compaction && config.contextPolicy
        && config.profile.operatorGuidancePolicy !== 'journaled-system/v1'
        && !policies.forRun(config).review.reviewPending(snapshot) && modelRoom(snapshot, config) > 0) {
        const state = nextContinuityState(snapshot, config, policies);
        if (state) return transition(snapshot, { messages: [...snapshot.messages, state], preparedContext: null },
          [{ kind: 'model.continuity_staged', payload: { goalRevision: snapshot.goalRevision, modelCall: snapshot.usage.modelCalls } }]);
      }
      return prepareEffect(snapshot, 'context', snapshot.phase, { cursor, forceCompaction: snapshot.phase === 'compacting',
        allowCompaction: !finalizationOnly(snapshot, config) && !wallDeliveryOnly(snapshot, config) });
    }
    if (toolErrorStreakExhausted(snapshot) && !snapshot.toolErrorRecovery) {
      return finalizing(snapshot, 'blocked', 'repeated_tool_error_no_progress');
    }
    if (modelRoom(snapshot, config) <= 0) return finalizing(snapshot, 'budget_exhausted', 'model_budget_exhausted');
    if (initialPlanPending(snapshot, config)) return prepareEffect(snapshot, 'model', 'requesting_model',
      { purpose: 'initial_plan', finalizationOnly: false });
    return prepareEffect(snapshot, 'model', 'requesting_model', policies.forRun(config).review.reviewPending(snapshot)
      ? { purpose: 'delivery_review', finalizationOnly: false } : { finalizationOnly: finalizationOnly(snapshot, config) },
      policies.forRun(config).review.reviewPending(snapshot) ? {} : policies.forRun(config).providerContext.captureAnthropicContext(snapshot, config, modelToolCatalog(snapshot, config, policies), digest));
  }
  if (snapshot.phase === 'executing_tools') {
    const post = planHook(snapshot, config, 'PostToolUse', digest);
    if (post) return post;
    if (!snapshot.pendingTools.length) return transition(snapshot, { phase: 'preparing_context', interaction: null,
      messages: [...snapshot.messages, ...pendingHookFeedback(snapshot), ...snapshot.queuedGuidance], queuedGuidance: [], preparedContext: null,
    });
    const first = snapshot.pendingTools[0]!;
    const refused = refuseUndiagnosedToolAction(snapshot, first, digest, config);
    if (refused) return refused;
    const definition = config.tools.find(tool => tool.name === first.name);
    if (!definition || config.contract.allowedToolNames !== null && !config.contract.allowedToolNames.includes(first.name)) {
      return transition(snapshot, { pendingTools: snapshot.pendingTools.slice(1), messages: [...snapshot.messages,
        { role: 'tool', content: canonical(toolAdmissionRejection(snapshot, config, first,
          advertisedTools(snapshot, config, policies))), callId: first.callId, name: first.name }] },
      [{ kind: 'tool.rejected', payload: { callId: first.callId, name: first.name, reason: 'tool_not_advertised' } }]);
    }
    if (toolRoom(snapshot, config) <= 0) {
      const messages: Message[] = snapshot.pendingTools.map(call => ({ role: 'tool', callId: call.callId, name: call.name,
        content: canonical({ status: 'error', code: 'tool_budget_exhausted' }) }));
      return transition(snapshot, { phase: 'preparing_context', pendingTools: [], messages: [...snapshot.messages, ...messages] },
        [{ kind: 'tools.budget_exhausted', payload: {} }]);
    }
    let calls: ToolCall[] = [first];
    if (definition.readOnly && definition.concurrentSafe && !definition.approvalPolicy && !definition.delegatedReadOnly && !guardedToolErrorAction(snapshot, first, digest)) {
      calls = [];
      for (const call of snapshot.pendingTools.slice(0, Math.min(config.limits.maxParallelTools, toolRoom(snapshot, config)))) {
        const tool = config.tools.find(item => item.name === call.name);
        if (!tool?.readOnly || !tool.concurrentSafe || tool.approvalPolicy || tool.delegatedReadOnly || tool.observationRole !== 'none') break;
        if (guardedToolErrorAction(snapshot, call, digest)) break;
        calls.push(call);
      }
    }
    const pre = planHook(snapshot, config, 'PreToolUse', digest, calls);
    if (pre) return pre;
    return reserveDiagnosticTrial(snapshot, first,
      prepareEffect(snapshot, 'tool', 'executing_tools', { calls: calls.map(objectValue), interaction: snapshot.interaction },
        { interaction: null }), digest, config);
  }
  if (snapshot.phase === 'verifying') {
    invariant(snapshot.candidate, 'verification_candidate_missing');
    if (!capabilities.verification) {
      const remaining = snapshot.todos?.items.filter(item => item.status !== 'completed') ?? [];
      const canRepairDelivery = config.todoPolicy === 'session-todos/v1' && snapshot.candidate.purpose !== 'checkpoint'
        && snapshot.lastWorkspaceMutationToolCall != null;
      const failedCommands = canRepairDelivery ? failedDeliveryCommands(snapshot.messages) : [];
      // Use observed failures directly instead of asking for an extra review
      // model call to rediscover the same checks.
      if (!failedCommands.length) {
        const review = policies.forRun(config).review.scheduleDeliveryReview(snapshot, config, 'verification_report_missing', digest);
        if (review) return transition(snapshot, review, [{ kind: 'completion.delivery_review_started', payload: {} }]);
      }
      if (canRepairDelivery && (remaining.length || failedCommands.length)) {
        const progress = digest({ goal: snapshot.goalRevision, workspace: snapshot.workspaceRevision,
          checks: remaining.map(item => item.content).sort(),
          ...(failedCommands.length ? { failedCommands: failedCommands.map(canonical).sort() } : {}) });
        const reason = snapshot.deliveryContinuationDigest === progress ? 'delivery_no_progress'
          : snapshot.repairs >= config.limits.maxRepairs || finalizationOnly(snapshot, config)
            || toolRoom(snapshot, config) <= 0 || wallDeliveryOnly(snapshot, config) ? 'delivery_repair_budget_exhausted' : null;
        if (reason) return transition(snapshot, { phase: 'paused', resumePhase: 'preparing_context', candidate: null, reason, outcome: null },
          [{ kind: 'run.paused', payload: { reason } }]);
        const issue = failedCommands.length ? 'delivery_checks_failed' : 'delivery_todos_incomplete';
        return transition(snapshot, { phase: 'preparing_context', candidate: null, preparedContext: null,
          repairs: snapshot.repairs + 1, deliveryContinuationDigest: progress, messages: [...snapshot.messages,
            { role: 'user', kind: 'verification_observation', content: canonical({ reason: issue,
              remaining: remaining.map(item => item.content),
              ...(failedCommands.length ? { failedCommands: failedCommands.map(check => ({
                command: check.command.slice(0, 320), cwd: check.cwd.slice(0, 240), exitCode: check.exitCode,
              })) } : {}),
              instruction: 'The preceding draft was a progress report. Continue from the current workspace. Use committed tool results to identify and repair failures, run the remaining checks, and update the checklist only with observed results. If a concrete blocker requires the user, ask for the required input.' }) }] },
          [{ kind: 'completion.continued', payload: { reason: issue } }]);
      }
      return finalizing(snapshot, 'unverified', 'verification_report_missing');
    }
    return prepareEffect(snapshot, 'verify', 'verifying', { candidate: objectValue(snapshot.candidate) });
  }
  invariant(false, 'unsupported_phase');
}
function boundReplay(result: ModelResult, config: RunConfiguration): ObjectValue | undefined {
  if (result.providerReplay === undefined) return undefined;
  invariant(config.profile.providerReplayMode !== 'none'
    && result.providerReplay.compatibilityDigest === config.profile.compatibilityDigest, 'provider_replay_binding_mismatch');
  return result.providerReplay;
}
export function validateModelResult(input: ModelResult): ModelResult {
  const result = copy(input);
  validateModelTransport(result.transportObservation);
  validateModelFailure(result.failureDiagnostic);
  const failure = result.failureDiagnostic;
  invariant(!failure || ['provider_terminal_error', 'provider_retryable_error', 'policy_abort', 'malformed_tool_call'].includes(result.kind)
    || result.kind === 'output_limit' && result.outputBoundary === 'no-visible-output/v1'
      && failure.phase === 'stream' && failure.code === 'reasoning_repetition'
    || result.kind === 'output_limit' && result.reasoningOutputObserved === 'provider-thinking/v1'
      && result.usageReported === false && failure.phase === 'stream' && failure.code === 'reasoning_window_elapsed'
    || result.kind === 'output_limit' && failure.phase === 'stream'
      && ['stream_frame_limit', 'stream_output_limit'].includes(failure.code)
    || result.kind === 'context_overflow' && failure.httpStatus === 400
      && (failure.gateway?.code === 'context_length_exceeded' || failure.gateway?.type === 'context_length_exceeded'),
    'model_failure_diagnostic_requires_failure');
  invariant(['tool_calls', 'final_candidate', 'output_limit', 'context_overflow', 'empty_response', 'malformed_tool_call',
    'provider_retryable_error', 'provider_terminal_error', 'policy_abort', 'user_abort'].includes(result.kind)
    && typeof result.text === 'string' && Array.isArray(result.toolCalls), 'invalid_model_result');
  addUsage(emptyUsage(), result.usage);
  invariant(result.usageReported === undefined || typeof result.usageReported === 'boolean', 'invalid_usage_report_status');
  invariant(result.outputBoundary === undefined || result.kind === 'output_limit'
    && result.textCommitVersion === 'provider-finished-text/v1'
    && ['assistant-text/v1', 'tool-call/v1', 'no-visible-output/v1'].includes(result.outputBoundary)
    && (result.outputBoundary !== 'assistant-text/v1' || !!result.text.trim() && result.toolCalls.length === 0)
    && (result.outputBoundary !== 'no-visible-output/v1' || !result.text.trim() && result.toolCalls.length === 0), 'invalid_output_boundary');
  invariant(result.reasoningOutputObserved === undefined
    || result.reasoningOutputObserved === 'provider-thinking/v1' && result.outputBoundary === 'no-visible-output/v1',
    'invalid_reasoning_output_observation');
  invariant(result.scopedThinkingOffIneffective === undefined || result.scopedThinkingOffIneffective === true
    && result.kind === 'output_limit' && result.textCommitVersion === 'provider-finished-text/v1'
    && (result.reasoningOutputObserved === 'provider-thinking/v1'
      || result.usageReported === true && (result.usage.reasoningTokens ?? 0) > 0), 'invalid_scoped_thinking_observation');
  const ids = new Set<string>();
  for (const call of result.toolCalls) {
    invariant(typeof call.callId === 'string' && call.callId.trim() && typeof call.name === 'string' && call.name.trim()
      && !ids.has(call.callId), 'invalid_tool_call');
    ids.add(call.callId); objectValue(call.arguments);
    invariant(call.modelCallWrapper === undefined, 'model_must_not_set_call_wrapper');
    invariant(call.wireArgumentsInvalid === undefined || typeof call.wireArgumentsInvalid === 'boolean', 'invalid_tool_call');
    invariant(!call.wireArgumentsInvalid || canonical(call.arguments) === '{}', 'invalid_wire_arguments_must_be_empty');
  }
  invariant(result.kind !== 'tool_calls' || result.toolCalls.length > 0, 'empty_tool_batch');
  invariant(result.kind !== 'final_candidate' || result.text.trim(), 'empty_final_candidate');
  return result;
}
export function reduceModel(snapshot: RunSnapshot, input: ModelResult, config: RunConfiguration, now: number, random: number,
  digest: (value: unknown) => string = canonical, responseId = `${snapshot.runId}:review:${snapshot.usage.modelCalls}`, policies = new NativePolicyRegistry(),
  timing?: { elapsedMs: number; modelElapsedMs?: number }): Partial<RunSnapshot> {
  const validated = validateModelResult(input);
  const result = validated.kind === 'tool_calls' && !policies.forRun(config).review.reviewPending(snapshot)
    ? { ...validated, toolCalls: resolveDiscoveredCalls(snapshot, config, validated.toolCalls) } : validated;
  const replay = boundReplay(result, config);
  const usage = addUsage(snapshot.usage, { ...result.usage, modelCalls: 0, toolCalls: 0 });
  const base: Partial<RunSnapshot> = { pendingIntent: null, preparedContext: null, usage,
    // provider-recovery/v2: any provider response ends the consecutive-failure streak.
    ...(['provider-recovery/v2', 'provider-recovery/v3'].includes(config.providerRecoveryPolicy ?? '') && result.kind !== 'provider_retryable_error'
      && snapshot.providerErrors ? { providerErrors: 0, ...(snapshot.rateLimitErrors ? { rateLimitErrors: 0 } : {}) } : {}),
    ...(snapshot.pendingGuidanceIds?.length && effectiveGuidanceResponse(result) ? { pendingGuidanceIds: [] } : {}),
    ...(result.usageReported === false || result.failureDiagnostic || snapshot.diagnostics.lastModelFailure
      ? { diagnostics: { ...snapshot.diagnostics,
        ...(result.usageReported === false ? { providerUsageIncomplete: true } : {}),
        ...(result.failureDiagnostic || snapshot.diagnostics.lastModelFailure
          ? { lastModelFailure: result.failureDiagnostic ? objectValue(result.failureDiagnostic) : null } : {}) } } : {}) };
  if (policies.forRun(config).review.reviewPending(snapshot) && result.kind !== 'provider_retryable_error') {
    const beforeCall = { ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 } };
    const readers = policies.forRun(config).review.deliveryReviewReaders(beforeCall, config);
    if (result.kind === 'tool_calls' && result.toolCalls.length && readers.length
      && result.toolCalls.every(call => readers.some(tool => tool.name === call.name))) return { ...base, phase: 'executing_tools',
      pendingTools: result.toolCalls, modelErrors: 0, continuations: 0,
      deliveryReview: { ...snapshot.deliveryReview!, readRounds: snapshot.deliveryReview!.readRounds + 1, continuationMessages: [] },
      messages: [...snapshot.messages, { role: 'assistant', kind: 'delivery_review_source', content: '', toolCalls: result.toolCalls,
        ...(replay ? { providerReplay: replay, ...(result.replayToolIds ? { replayToolIds: result.replayToolIds } : {}) } : {}) }] };
    if (result.kind === 'context_overflow') return { ...base, ...policies.forRun(config).review.unavailableReview(snapshot, 'review_context_budget_unavailable') };
    if (!['provider_retryable_error', 'provider_terminal_error', 'policy_abort', 'user_abort'].includes(result.kind))
      return { ...base, ...policies.forRun(config).review.reduceDeliveryReview({ ...snapshot, usage }, result, config, digest, responseId) };
  }
  // Only a meaningful sealed task response acknowledges delivery. Provider
  // errors, malformed calls and context-overflow retries keep this input debt.
  if (snapshot.hookState && ['tool_calls', 'final_candidate', 'output_limit'].includes(result.kind)
    && (result.toolCalls.length > 0 || result.text.trim())) base.hookState = { ...currentHookState(snapshot), feedback: [] };
  const fullBudgetRecovery = fullBudgetOutputRecovery(config);
  if (result.scopedThinkingOffIneffective && config.profile.providerFamily === 'openai-chat')
    base.context = { ...(base.context ?? snapshot.context), scopedThinkingOffIneffectiveProfile: config.profile.compatibilityDigest };
  const observedThinkingRecovery = fullBudgetRecovery || config.outputRecoveryPolicy === 'response-boundary/v7';
  const adaptiveRecovery = observedThinkingRecovery || config.outputRecoveryPolicy === 'response-boundary/v6';
  const repetitionRecovery = adaptiveRecovery || config.outputRecoveryPolicy === 'response-boundary/v5';
  const emptyCutoff = result.kind === 'output_limit' && result.outputBoundary === 'no-visible-output/v1'
    && !result.text.trim() && !result.toolCalls.length;
  // A sealed thinking frame identifies a local recovery opportunity even
  // when the gateway omits usage. Routing escalation still requires metering.
  const sealedUnmeteredThinking = config.outputRecoveryPolicy === 'response-boundary/v9' && emptyCutoff
    && result.textCommitVersion === 'provider-finished-text/v1' && result.usageReported === false
    && result.reasoningOutputObserved === 'provider-thinking/v1' && !result.failureDiagnostic;
  const yieldedReasoning = config.outputRecoveryPolicy === 'response-boundary/v9'
    && result.failureDiagnostic?.code === 'reasoning_window_elapsed';
  const stalled = config.outputRecoveryPolicy === 'response-boundary/v4' && reasoningStall(result)
    || repetitionRecovery && result.failureDiagnostic?.code === 'reasoning_repetition'
    || adaptiveRecovery && (reasoningOnlyCutoff(result, observedThinkingRecovery) || snapshot.reasoningStallRetry && emptyCutoff)
    || sealedUnmeteredThinking || yieldedReasoning;
  const truncatedToolArguments = config.outputRecoveryPolicy === 'response-boundary/v9'
    && result.outputBoundary === 'tool-call/v1' && result.toolCalls.length === 0;
  const scopedToolRecovery = truncatedToolArguments && snapshot.continuations < 2
    && advertisedTools(snapshot, config, policies).some(tool => tool.name === 'edit_workspace_file' && !tool.readOnly)
    ? currentScopedRepairPath(snapshot, config) ?? (snapshot.continuations === 0
      ? scopedInitialEditAfterCutoff({ ...snapshot, reasoningStallRetry: true, continuations: 1 }, config) : null)
    : undefined;
  const toolFragmentOnly = truncatedToolArguments && (!result.text.trim() || !!scopedToolRecovery);
  // Keep the stall marker through transport errors and context preparation.
  // A truncated tool fragment without committed output is not progress.
  if (snapshot.reasoningStallRetry && (result.kind === 'tool_calls' || result.kind === 'final_candidate'
    || result.kind === 'output_limit' && !stalled && !toolFragmentOnly)) base.reasoningStallRetry = false;
  const message: Message = { role: 'assistant', content: result.text,
    ...(config.contextPolicy?.pruneIdleThresholdMinutes !== undefined && Number.isSafeInteger(now) && now >= 0
      && ['tool_calls', 'final_candidate', 'output_limit'].includes(result.kind) ? { completedAtMs: now } : {}),
    ...(replay ? { providerReplay: replay, ...(result.replayToolIds ? { replayToolIds: result.replayToolIds } : {}) } : {}) };
  switch (result.kind) {
    case 'tool_calls':
      if (initialPlanPending(snapshot, config)) {
        const errors = snapshot.modelErrors + 1, exhausted = errors > config.profile.maxRetries;
        return { ...base, phase: exhausted ? 'finalizing' : 'preparing_context', pendingTools: [],
          modelErrors: errors, outcome: exhausted ? 'blocked' : null, reason: exhausted ? 'initial_plan_invalid' : null };
      }
      if (responseContinuationPending(snapshot, config)) {
        const errors = snapshot.modelErrors + 1, exhausted = errors > config.profile.maxRetries;
        return { ...base, pendingTools: [], modelErrors: errors, phase: exhausted ? 'finalizing' : 'preparing_context',
          outcome: exhausted ? 'unverified' : null, reason: exhausted ? 'response_continuation_tool_call' : null,
          messages: [...snapshot.messages, { role: 'user', kind: 'response_continuation_feedback',
            content: 'The interrupted text response is still being continued. Tool calls were not dispatched. Return its missing text suffix only.' }] };
      }
      if (deliveryReadOutsidePaths(snapshot, config, result.toolCalls)) return { ...base, phase: 'preparing_context', pendingTools: [],
        messages: [...snapshot.messages, { ...message, toolCalls: result.toolCalls }, ...result.toolCalls.map(call => ({ role: 'tool' as const,
          callId: call.callId, name: call.name, content: canonical({ status: 'error', content: { reason: 'delivery_read_path_not_written', executed: false } }) }))] };
      if (finalSubmissionTool(config) && result.toolCalls.some(call => call.name === FINAL_SUBMISSION_TOOL)) {
        const text = result.toolCalls.length === 1 ? submittedFinalText(result.toolCalls[0]!, config) : null;
        const receipt = text === null ? { status: 'not_dispatched', ...finalSubmissionFailure(result.toolCalls, config) }
          : { status: 'accepted', reason: 'final_submission_candidate' };
        const messages: Message[] = [...snapshot.messages, { ...message, toolCalls: result.toolCalls },
          ...result.toolCalls.map(call => ({ role: 'tool' as const, callId: call.callId, name: call.name,
            content: canonical(receipt) }))];
        if (text !== null) {
          if (config.deliveryScopePolicy === RESULT_DELIVERY_POLICY) messages[snapshot.messages.length] = {
            ...messages[snapshot.messages.length]!, content: text, kind: 'final_candidate' };
          return { ...base, ...finalDeliveryChanges(snapshot, config, result.toolCalls[0]),
          phase: 'verifying', messages, pendingTools: [], modelErrors: 0, continuations: 0,
          candidate: { candidateId: `${snapshot.runId}:candidate:${snapshot.usage.modelCalls}`, text,
            goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision } };
        }
        const errors = snapshot.modelErrors + 1, exhausted = errors > config.profile.maxRetries;
        return { ...base, messages, pendingTools: [], modelErrors: errors, phase: exhausted ? 'finalizing' : 'preparing_context',
          outcome: exhausted ? 'unverified' : null, reason: exhausted ? 'final_submission_retry_exhausted' : null };
      }
      if (toolRoom(snapshot, config) <= 0) return { ...base, phase: 'finalizing', outcome: 'budget_exhausted', reason: 'tool_call_after_budget_exhaustion' };
      if (finalizationOnly({ ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 } }, config)) {
        return { ...base, phase: 'finalizing', outcome: 'budget_exhausted', reason: 'tool_call_after_finalization_reserve' };
      }
      const beforeCall = { ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 } };
      const tools = advertisedTools(beforeCall, config, policies);
      const keepScopedRepair = beforeCall.reasoningStallRetry === true && !!config.hostVerification?.workspaceScopePath
        && result.toolCalls.every(call => call.name === 'run_command')
        && canRequestReasoningRepair(beforeCall, config, tools);
      if (keepScopedRepair)
        base.context = { ...(base.context ?? snapshot.context), reasoningRepairGoalRevision: snapshot.goalRevision };
      const executorTarget = scopedInitialEditAfterCutoff(beforeCall, config);
      const scopedRepairPath = currentScopedRepairPath(beforeCall, config) ?? firstReceiptRepairPath(beforeCall, config);
      const paths = executorTarget ? [executorTarget] : scopedRepairPath ? [scopedRepairPath]
        : config.outputRecoveryPolicy === 'response-boundary/v9' && workspaceReceiptRepairPending(snapshot, config)
          ? recoveryEditPaths(beforeCall) : [];
      if (scopedRepairPath && beforeCall.context.recoveredSourceRepairGoal === beforeCall.goalRevision
        && beforeCall.context.repeatedRepairReadAt !== beforeCall.usage.modelCalls
        && tools.some(tool => tool.name === 'edit_workspace_file' && !tool.readOnly)
        && result.toolCalls.every(call => !call.wireArgumentsInvalid
          && call.name === 'read_workspace_file' && call.arguments.path === scopedRepairPath)
        && failedAcceptanceRepairEvidence(beforeCall, config, scopedRepairPath).repeatedSource) {
        return { ...base, phase: 'preparing_context', pendingTools: [],
          context: { ...beforeCall.context, repeatedRepairReadAt: snapshot.usage.modelCalls },
          messages: [...snapshot.messages, { ...message, toolCalls: result.toolCalls }, ...result.toolCalls.map(call => ({
            role: 'tool' as const, callId: call.callId, name: call.name, content: canonical({
              status: 'not_dispatched', executed: false, reason: 'repair_source_already_read',
              instruction: 'The complete source and failed check are already recorded. Use them for one scoped edit now.',
            }),
          }))] };
      }
      if (paths.length && result.toolCalls.some(call => (call.name === 'edit_workspace_file'
        || scopedRepairPath && workspaceFileMutation(call.name)) && !paths.includes(String(call.arguments.path)))) {
        const errors = snapshot.modelErrors + 1;
        return { ...base, pendingTools: [], modelErrors: errors, phase: errors > config.profile.maxRetries ? 'paused' : 'preparing_context',
          context: { ...snapshot.context, recoveryRepairRead: { goalRevision: snapshot.goalRevision,
            workspaceRevision: snapshot.workspaceRevision, modelCalls: snapshot.usage.modelCalls,
            callIds: result.toolCalls.map(call => call.callId), retryPaths: paths } },
          ...(errors > config.profile.maxRetries ? { resumePhase: 'preparing_context', reason: 'repair_edit_outside_target' } : {}),
          messages: [...snapshot.messages, { ...message, toolCalls: result.toolCalls }, ...result.toolCalls.map(call => ({
            role: 'tool' as const, kind: 'repair_edit_rejected', callId: call.callId, name: call.name, content: canonical({ status: 'not_dispatched',
              reason: 'repair_edit_outside_target', targetPaths: paths, instruction: 'No edits ran. Reissue only the repair for the named target.' }) }))] };
      }
      const discovery = discoverRejectedCalls(snapshot, config, result.toolCalls, tools);
      const discovered = discovery ? { ...snapshot, toolDiscovery: discovery.state } : snapshot;
      if (discovery || result.toolCalls.some(call => !tools.some(tool => tool.name === call.name)
        || !discoveredCallExposed(snapshot, config, call))) {
        const scopedRepairCommandUnavailable = (!!scopedRepairPath || keepScopedRepair) && !tools.some(tool => tool.name === 'run_command');
        const unbound = result.toolCalls.some(call => !(config.toolAdmissionPolicy ? tools : config.tools).some(tool => tool.name === call.name)
          || !discoveredCallExposed(discovered, config, call));
        const errors = snapshot.modelErrors + Number(unbound), exhausted = errors > config.profile.maxRetries;
        return { ...base, phase: exhausted ? 'finalizing' : 'preparing_context', pendingTools: [], modelErrors: errors,
          ...(discovery ? { toolDiscovery: discovery.state } : {}),
          outcome: exhausted ? 'blocked' : null, reason: exhausted ? 'tool_call_not_advertised_retry_exhausted' : null, messages: [...snapshot.messages,
          { ...message, toolCalls: result.toolCalls }, ...result.toolCalls.map(call => ({ role: 'tool' as const,
            callId: call.callId, name: call.name, content: canonical({ ...toolAdmissionRejection(discovered, config, call, tools),
              ...(discovery ? { loaded_tool_names: discovery.names,
                instruction: 'The whole batch was not executed. Complete definitions for the listed tools are loaded in the next request. Resubmit valid calls by their exact names; normal permissions and approvals still apply.' }
                : scopedRepairCommandUnavailable && call.name === 'run_command' ? {
                  instruction: 'The current repair step has no shell tool. The host already observed the required check on this revision and schedules it again after a committed edit. Use the reported failure and the available file tools to repair the implementation.',
                } : {}) }) }))] };
      }
      const routeRepair = config.outputRecoveryPolicy === 'response-boundary/v9'
        && snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId;
      const pagedSource = !routeRepair && config.outputRecoveryPolicy === 'response-boundary/v9'
        && !snapshot.workspaceDirtySinceCheckpoint && scopedRepairPath !== undefined
        && scopedRepairPath === config.hostVerification?.workspaceScopePath
        && (beforeCall.reasoningStallRetry || beforeCall.context.reasoningRepairGoalRevision === beforeCall.goalRevision)
        && result.toolCalls.length === 1 && result.toolCalls[0]!.name === 'read_workspace_file'
        && result.toolCalls[0]!.arguments.path === scopedRepairPath
        && hasIncompletePagedWorkspaceSource(snapshot.messages, scopedRepairPath);
      if ((pagedSource || recoveryViewPending(snapshot, config) || routeRepair || workspaceRepairInDeliveryWindow(snapshot, config))
        && !snapshot.planMode?.active && workspaceReceiptRepairPending(snapshot, config)
        && result.toolCalls.length && result.toolCalls.every(call => call.name === 'read_workspace_file')
        && result.toolCalls.some(call => namedRepairTarget(snapshot, call.arguments.path))) {
        base.context = { ...snapshot.context, recoveryRepairRead: { goalRevision: snapshot.goalRevision,
          workspaceRevision: snapshot.workspaceRevision, modelCalls: snapshot.usage.modelCalls,
          ...(pagedSource ? { pagedSource: true } : {}),
          callIds: result.toolCalls.map(call => call.callId) } };
      }
      const recoveredSourceEdit = !executorTarget && !scopedRepairPath
        && beforeCall.context.reasoningRecoveryViewGoal === beforeCall.goalRevision
        && paths.includes(config.hostVerification?.workspaceScopePath ?? '')
        && result.toolCalls.every(call => call.name === 'edit_workspace_file');
      if (recoveredSourceEdit || (executorTarget || scopedRepairPath) && result.toolCalls.every(call => workspaceFileMutation(call.name))) {
        base.context = { ...snapshot.context, ...(recoveredSourceEdit ? { recoveredSourceRepairGoal: snapshot.goalRevision } : {}),
          repairAcceptancePending: { goalRevision: snapshot.goalRevision,
          modelCall: snapshot.usage.modelCalls, beforeWorkspaceRevision: snapshot.workspaceRevision } };
      }
      if ((recoveredSourceEdit || !keepScopedRepair && beforeCall.reasoningStallRetry && beforeCall.continuations === 1)
        && canRequestReasoningRepair(beforeCall, config, tools)) {
        // An admitted action ends the cutoff streak. Keep the repair request
        // policy while the corrected workspace is still failing verification.
        base.context = { ...(base.context ?? snapshot.context), reasoningRepairGoalRevision: snapshot.goalRevision };
      }
      return { ...base, phase: 'executing_tools', pendingTools: result.toolCalls,
        messages: [...snapshot.messages, { ...message, toolCalls: result.toolCalls }],
        continuations: 0, modelErrors: 0,
        ...(responseScopedOutputRestarts(config) ? { outputRestarts: 0 } : {}) };
    case 'final_candidate': {
      if (initialPlanPending(snapshot, config)) {
        const text = completeContinuation(snapshot.messages, result.text, digest).trim();
        if (!text) {
          const errors = snapshot.modelErrors + 1, exhausted = errors > config.profile.maxRetries;
          return { ...base, phase: exhausted ? 'finalizing' : 'preparing_context', modelErrors: errors,
            outcome: exhausted ? 'failed' : null, reason: exhausted ? 'initial_plan_empty' : null };
        }
        return { ...base, phase: 'preparing_context', initialPlanCompleted: true, modelErrors: 0,
          continuations: 0, outputRestarts: 0,
          messages: [...snapshot.messages, { role: 'assistant', kind: 'initial_plan', content: text }] };
      }
      if (config.contract.finalSubmissionSchema) {
        const errors = snapshot.modelErrors + 1;
        const exhausted = errors > config.profile.maxRetries || modelRoom(snapshot, config) <= 0;
        const reason = 'final_submission_missing';
        return { ...base, phase: exhausted ? 'finalizing' : 'preparing_context', modelErrors: errors,
          outcome: exhausted ? 'unverified' : null, reason: exhausted ? reason : null,
          messages: [...snapshot.messages, { ...message, kind: 'unstructured_final_draft' },
            { role: 'user', kind: 'final_submission_required', content: 'Submit the complete final answer through submit_final_output.' }] };
      }
      const beforeCall = { ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 } };
      const repairPath = currentScopedRepairPath(beforeCall, config);
      // The dirty flag is cleared by a checkpoint, but a sealed final verifier
      // can observe the same revision after a tool has marked it dirty.
      const checkedSinceMutation = snapshot.workspaceObservationStatus === 'captured' && snapshot.verificationToolCalls !== null
        && snapshot.verificationToolCalls >= (snapshot.lastWorkspaceMutationToolCall ?? 0);
      if (repairPath && checkedSinceMutation && snapshot.context.repairDraftRetryGoalRevision !== snapshot.goalRevision
        && !responseContinuationPending(snapshot, config)
        && modelRoom(snapshot, config) > 0 && toolRoom(snapshot, config) > 0
        && advertisedTools(beforeCall, config, policies).some(tool => !tool.readOnly && workspaceFileMutation(tool.name))) {
        // A prose draft on a known failing revision cannot supply new evidence.
        // Give the current repair one actionable continuation before verifying another draft.
        return { ...base, phase: 'preparing_context', modelErrors: 0, preparedContext: null,
          context: { ...snapshot.context, repairDraftRetryGoalRevision: snapshot.goalRevision },
          messages: [...snapshot.messages, { ...message, kind: 'unstructured_final_draft' },
            { role: 'user', kind: 'verification_feedback', content: canonical({
              instruction: 'The required check still fails on this workspace revision. The last response was a draft. Use the recorded failure and make one focused edit now. The host runs the required check after a committed edit. If a concrete blocker requires user action, report it.',
              path: repairPath,
            }) }] };
      }
      const text = normalizedFinalText(completeContinuation(snapshot.messages, result.text, digest), config.contract.finalOutputFormat);
      return { ...base, ...finalDeliveryChanges(snapshot, config), phase: 'verifying', modelErrors: 0, candidate: { candidateId: `${snapshot.runId}:candidate:${snapshot.usage.modelCalls}`,
        text, goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision },
        messages: [...snapshot.messages, { ...message, content: text, kind: 'final_candidate' }] };
    }
    case 'output_limit': {
      const resumable = config.outputRestartPolicy === 'per-response/v2';
      const boundedRecovery = config.outputRecoveryPolicy === 'response-boundary/v4' || repetitionRecovery;
      // Honor stricter caller limits. The experimental retry spends the same
      // continuation allowance as the ordinary retry.
      const continuationLimit = boundedRecovery ? Math.min(config.profile.maxContinuations, 2) : config.profile.maxContinuations;
      const continuation = () => {
        const mode = result.text ? outputRecoveryMode({ ...snapshot, ...base }, config,
          advertisedTools({ ...snapshot, ...base }, config, policies).length > 0, result) : 'empty_output';
        const responseId = snapshot.pendingIntent ?? `${snapshot.runId}:model:${snapshot.usage.modelCalls}`;
        const repairInstruction = scopedToolRecovery
          ? 'The last tool call was cut off and was not executed. Make one small in-place edit in ' + JSON.stringify(scopedToolRecovery)
            + ' using the last committed workspace and any current verification result. If exact source is missing, read only the needed range. The host will check the new revision.'
          : undefined;
        const messages: Message[] = [...snapshot.messages,
          ...(result.text ? [{ ...message, kind: 'continuation_fragment', continuationResponseId: responseId }] : []),
          { role: 'user', kind: 'continuation_observation', continuationMode: mode, continuationResponseId: responseId,
            ...(responseBoundaryRecovery(config) && config.contract.finalOutputFormat === 'text' && mode === 'suffix'
              ? { continuationPolicy: 'response-boundary/v2' as const } : {}),
            continuationFragmentDigest: digest(result.text), content: mode === 'task_resume'
              ? repairInstruction ?? 'The previous output was interrupted while task tools remain available. It is work in progress, not a completed delivery. Continue from the last committed state using the available tools as needed; break remaining work into smaller actions. Incomplete tool calls were not executed. Give a fresh final answer only after the task is complete.'
              : result.text ? 'The last response hit its output limit. Return only the exact missing suffix of that response. '
                + (responseBoundaryRecovery(config) ? 'You may replay the final incomplete line verbatim before continuing; the Host joins this exact overlap. Do not replay any complete line. ' : '')
                + 'Incomplete tool calls were not executed.'
                : toolFragmentOnly
                  ? repairInstruction ?? 'The last tool call was cut off. Incomplete tool calls were not executed. Keep all committed work and request one smaller, complete action from the current state.'
                  : 'The last response hit its output limit without visible content or a committed tool call. Continue from the last committed state in smaller steps; answer only if the task is complete.' }];
        return { mode, messages };
      };
      const exhausted = (): Partial<RunSnapshot> => resumable
        ? { phase: 'paused', resumePhase: 'preparing_context', outcome: null, reason: 'output_budget_exhausted',
          messages: result.text ? continuation().messages : snapshot.messages }
        : { phase: 'finalizing', outcome: 'unverified', reason: 'continuation_budget_exhausted' };
      const timedEmptyCutoff = fullBudgetRecovery && resumable && emptyCutoff
        && result.textCommitVersion === 'provider-finished-text/v1' && !responseContinuationPending(snapshot, config)
        && timing !== undefined && config.limits.maxWallMs !== null;
      // The last response duration is not the cost of a smaller next action.
      // Admit recovery inside the actual execution window and enforce its
      // deadline when the model call is dispatched.
      if (timedEmptyCutoff && config.limits.maxWallMs !== null && (snapshot.continuations < continuationLimit || config.outputRecoveryPolicy === 'response-boundary/v9')
        && timing.elapsedMs + reasoningRecoveryReserve(snapshot, config) >= config.limits.maxWallMs)
        return { ...base, ...exhausted(), reason: snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId
          ? 'routing_delivery_time_unavailable' : 'output_recovery_deadline', messages: continuation().messages };
      // A provider may clamp generation to the remaining window and report
      // length, even though the local estimate admitted a much larger output.
      const admission = snapshot.preparedContext?.admission;
      const measuredContextLimit = fullBudgetRecovery && config.contextPolicy?.enabled
        && emptyCutoff && result.usageReported === true && !result.failureDiagnostic
        && admission && result.usage.inputTokens > admission.countedInputTokens
        && result.usage.outputTokens > 0 && result.usage.outputTokens < admission.maxOutputTokens
        && result.usage.inputTokens + result.usage.outputTokens >= admission.contextWindow;
      if (measuredContextLimit) {
        if (snapshot.continuations >= continuationLimit) return { ...base, ...exhausted() };
        return { ...base, phase: 'compacting', continuations: snapshot.continuations + 1,
          context: { ...(base.context ?? snapshot.context), preparedCursor: null }, messages: continuation().messages };
      }
      if (stalled || timedEmptyCutoff) {
        const attemptedBudget = adaptiveRecovery
          ? snapshot.preparedContext?.admission?.maxOutputTokens ?? config.profile.maxOutputTokens : config.profile.maxOutputTokens;
        // Only spend the caller's third continuation on a materially different
        // request. The context planner must prove that useful input was removed.
        if (config.outputRecoveryPolicy === 'response-boundary/v9' && resumable && stalled && emptyCutoff
          && config.contextPolicy?.enabled && snapshot.reasoningStallRetry && snapshot.continuations === 2
          && config.profile.maxContinuations >= 3 && snapshot.context.reasoningRecoveryViewGoal !== snapshot.goalRevision
          && !responseContinuationPending(snapshot, config) && !finalizationOnly(snapshot, config)
          && snapshot.messages.some(message => message.role === 'tool' && message.toolOutcome === 'ok')) {
          return { ...base, phase: 'preparing_context', continuations: 3, reasoningStallRetry: true,
            context: { ...(base.context ?? snapshot.context), preparedCursor: null, reasoningRecoverySourceRefs: [], reasoningRecoveryViewGoal: snapshot.goalRevision },
            messages: [...snapshot.messages, { role: 'user', kind: 'output_limit_reasoning_observation',
              content: 'Earlier source reads may appear as previews. Use the recorded failure and fix one concrete part of the implementation. If an exact excerpt is missing, read just that range. Keep the original task scope and reuse command receipts.' }] };
        }
        if (fullBudgetRecovery ? snapshot.continuations >= Math.min(continuationLimit, 2)
          : snapshot.reasoningStallRetry || snapshot.continuations >= continuationLimit
            || reasoningStallRetryTokens(attemptedBudget) >= attemptedBudget)
          return { ...base, ...exhausted(), messages: snapshot.messages };
        const suffix = responseContinuationPending(snapshot, config);
        const repeat = snapshot.reasoningStallRetry && fullBudgetRecovery;
        const focusedAction = repeat && config.outputRecoveryPolicy === 'response-boundary/v9' && !suffix;
        const repeatInitialPath = focusedAction && config.profile.providerFamily === 'openai-chat'
          && snapshot.continuations === 1 && reasoningOnlyCutoff(result, true)
          ? scopedInitialEditAfterCutoff(snapshot, config) : null;
        const repeatRepairPath = focusedAction ? repeatInitialPath ?? currentScopedRepairPath(snapshot, config) : undefined;
        const initialRepairTarget = !repeat && scopedInitialEditAfterCutoff({ ...snapshot, reasoningStallRetry: true, continuations: 1 }, config);
        const scopedRepairReady = config.childOwnerBinding
          ? config.hostVerification?.executorInitialEvidence === 'declared-scope/v1'
            && snapshot.context.executorInitialRead === snapshot.workspaceRevision
          : config.profile.scopedDraftActionPolicy === undefined && config.hostVerification?.workspaceScopePath === initialRepairTarget;
        // Use the existing direct-action adapter as soon as the scoped repair
        // has complete source and a failed check for the current revision.
        const earlyScopedAction = initialRepairTarget && snapshot.continuations === 0 && scopedRepairReady
          && config.profile.providerFamily === 'openai-chat' && config.profile.providerCompatibilityPolicy?.rule === 'kspmas-gateway'
          && config.profile.thinkingMode === undefined && reasoningOnlyCutoff(result, false)
          && result.usageReported === true && result.usage.outputTokens === attemptedBudget && currentWorkspaceCheckNeedsRepair(snapshot, config);
        const previousScopedAction = snapshot.context.scopedActionRetry;
        const alreadyTried = previousScopedAction && typeof previousScopedAction === 'object' && !Array.isArray(previousScopedAction)
          && previousScopedAction.continuation === 1 && previousScopedAction.goalRevision === snapshot.goalRevision
          && previousScopedAction.workspaceRevision === snapshot.workspaceRevision;
        const directActionPath = earlyScopedAction ? initialRepairTarget : alreadyTried ? null : repeatInitialPath;
        const messages: Message[] = focusedAction ? [...snapshot.messages, { role: 'user',
          kind: 'output_limit_reasoning_observation',
          content: repeatInitialPath ? 'Use the complete source already read from ' + JSON.stringify(repeatInitialPath)
            + '. Make one concrete edit and complete its arguments. Reuse the recorded checks and leave other files unchanged.'
            : repeatRepairPath
            ? 'Use the latest required check result and make one small in-place edit in ' + JSON.stringify(repeatRepairPath)
              + '. Finish its arguments in this response. If the exact source is missing, read only the required range. The host will check the new revision.'
            : 'Two responses have used the output budget without producing an action. Work on just one part of the original request in this response. Use the latest committed observations. If you already read the target and a repair is due, emit a small localized edit within the requested scope now. If essential evidence is missing, request only that evidence. For an answer-only task give the first concrete answer now.' }] : repeat ? snapshot.messages
          : [...snapshot.messages, { role: 'user',
            kind: suffix ? 'response_continuation_feedback' : 'output_limit_reasoning_observation',
            content: suffix ? 'Continue with only the missing text suffix now.'
              : initialRepairTarget ? 'Use the complete source already read from ' + JSON.stringify(initialRepairTarget)
                + '. Make one concrete, scoped edit now. The required check can run after the edit is committed.'
              : config.outputRecoveryPolicy === 'response-boundary/v9' && workspaceReceiptRepairPending(snapshot, config)
                ? 'Start with the first concrete failure reported by the current workspace check. Compare its actual and expected results when available. Make one small edit using exact source text. Keep the original requirements and other behavior intact. Do not create diagnostic scripts or change the acceptance checks. The host will check the resulting revision.'
                : timedEmptyCutoff
                ? 'The previous response spent its output budget without taking action. Start from the last committed state. Take only the next concrete step now and finish its tool arguments. If an existing check failed, use its evidence to repair the workspace before checking again. Leave completed commands untouched. If the task needs no tool, provide the answer directly.'
                : snapshot.executionRoutingTakeover?.active
                  ? 'Start with one executable step toward the first unmet requirement. Use the retained evidence and make one tool call now. Leave the rest for later.'
                : 'The previous response stopped during reasoning before taking action. '
                + (fullBudgetRecovery ? 'Continue from the last committed state. ' : '')
                + 'Take the next useful tool action now, or answer directly if the task is complete.' }];
        const repairTarget = workspaceRepairTarget(config);
        const meteredScopedCutoff = config.outputRecoveryPolicy === 'response-boundary/v9' && reasoningOnlyCutoff(result, false)
          && !!repairTarget && canRequestReasoningRepair(snapshot, config, config.tools);
        const previousWindow = snapshot.context.reasoningWindow;
        const route = meteredScopedCutoff || yieldedReasoning ? reasoningWindowRoute(snapshot, config, digest) : null;
        const previous = previousWindow && typeof previousWindow === 'object' && !Array.isArray(previousWindow)
          && previousWindow.goalRevision === snapshot.goalRevision && previousWindow.route === route ? previousWindow : null;
        const sampleMs = meteredScopedCutoff ? timing?.modelElapsedMs : previous?.sampleMs;
        const reasoningWindow = meteredScopedCutoff || yieldedReasoning
          ? { goalRevision: snapshot.goalRevision, route,
            ...(typeof sampleMs === 'number' && Number.isFinite(sampleMs) && sampleMs > 0 ? { sampleMs } : {}),
            ...(yieldedReasoning || previous?.yieldedRevision === snapshot.workspaceRevision
              ? { yieldedRevision: snapshot.workspaceRevision } : {}) } : undefined;
        const verifiedCutoffRepair = config.outputRecoveryPolicy === 'response-boundary/v9'
          && config.profile.providerFamily === 'openai-chat' && config.contextPolicy?.enabled
          && !snapshot.continuations && (reasoningStall(result) || yieldedReasoning)
          && snapshot.context.reasoningRepairGoalRevision === snapshot.goalRevision
          && !config.childOwnerBinding && !snapshot.executionRoutingTakeover?.pending
          && snapshot.executionRoutingTakeover?.active?.budgetRunId !== snapshot.runId
          && snapshot.workspaceObservationStatus === 'captured' && !snapshot.workspaceDirtySinceCheckpoint
          && canRequestReasoningRepair(snapshot, config, config.tools)
          && snapshot.workspaceModifiedPaths.includes(config.hostVerification?.workspaceScopePath ?? '')
          ? { goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision, modelCalls: snapshot.usage.modelCalls }
          : undefined;
        return { ...base, phase: 'preparing_context', reasoningStallRetry: true, continuations: snapshot.continuations + 1, messages,
          // The repair that follows a reasoning cutoff stays without thinking until the required check
          // passes on the workspace revision in front of the model.
          context: { ...(base.context ?? snapshot.context), reasoningOffGoalRevision: snapshot.goalRevision,
            ...(reasoningWindow ? { reasoningWindow } : {}),
            ...(yieldedReasoning && repairTarget && canRequestReasoningRepair(snapshot, config, config.tools)
              ? { reasoningRepairGoalRevision: snapshot.goalRevision } : {}),
            ...(verifiedCutoffRepair ? { verifiedCutoffRepair } : {}),
            ...(directActionPath ? { scopedActionRetry: {
              goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision, path: directActionPath,
              ...(earlyScopedAction ? { continuation: 1 } : {}),
            } } : {}),
          } };
      }
      if (snapshot.continuations >= continuationLimit) {
        // Committed answer text stays a suffix contract even when the first
        // response has no remaining continuation allowance. It is not a tool
        // fragment that may be discarded for an output restart.
        if (boundedRecovery || responseContinuationPending(snapshot, config) || resumable && continuation().mode === 'suffix')
          return { ...base, ...exhausted() };
        if (snapshot.outputRestarts < config.limits.maxOutputRestarts) {
          try { return { ...base, ...restartContinuation(snapshot, config, result.text, digest), phase: 'preparing_context',
            continuations: 0, outputRestarts: snapshot.outputRestarts + 1 }; }
          catch (error) { if (!(error instanceof Error) || !('code' in error)) throw error;
            return { ...base, phase: 'finalizing', outcome: 'blocked', reason: String(error.code) }; }
        }
        return { ...base, ...exhausted() };
      }
      if (!result.text && responseContinuationPending(snapshot, config)) return { ...base, phase: 'preparing_context',
        continuations: snapshot.continuations + 1,
        messages: [...snapshot.messages, { role: 'user', kind: 'response_continuation_feedback',
          content: 'No visible continuation was returned. The interrupted text response is still pending. Return only its missing text suffix.' }] };
      const next = continuation();
      return { ...base, phase: 'preparing_context', continuations: snapshot.continuations + 1,
        ...(scopedToolRecovery && next.mode !== 'suffix' ? { reasoningStallRetry: true } : {}), messages: next.messages };
    }
    case 'context_overflow':
      return { ...base, phase: 'compacting', context: { ...snapshot.context, preparedCursor: null } };
    case 'empty_response':
    case 'malformed_tool_call':
    case 'provider_retryable_error': {
      const provider = result.kind === 'provider_retryable_error';
      const attempts = (provider ? snapshot.providerErrors : snapshot.modelErrors) + 1;
      const oversizedTool = result.kind === 'malformed_tool_call' && result.failureDiagnostic?.code === 'tool_argument_limit';
      const budget = provider ? providerRetryBudget(result, attempts, snapshot.rateLimitErrors ?? 0, config) : null;
      const modelLimit = oversizedTool ? Math.min(config.profile.maxRetries, 1) : config.profile.maxRetries;
      const exhausted = budget?.exhausted ?? attempts > modelLimit;
      const delay = retryDelay(result, budget?.delayAttempt ?? attempts, config, random);
      const providerRetryNotBefore = providerRetryDeadline(result, now, config, delay);
      const providerWait = providerRetryNotBefore === undefined ? {} : { providerRetryNotBefore };
      const recoveryContext = beginBalancedInputRecovery(snapshot, config, result, digest);
      if (recoveryContext) base.context = recoveryContext;
      // An unavailable provider is not a task failure: pause with a fresh budget so the Host can resume later.
      if (provider && exhausted && ['provider-recovery/v2', 'provider-recovery/v3'].includes(config.providerRecoveryPolicy ?? '')) return { ...base, phase: 'paused',
        resumePhase: 'preparing_context', outcome: null, reason: 'provider_unavailable', providerErrors: 0,
        ...(budget?.rateLimitErrors === undefined ? {} : { rateLimitErrors: 0 }),
        retryNotBefore: config.providerRecoveryPolicy === 'provider-recovery/v3' ? retryDeadline(now, delay) : providerRetryNotBefore ?? 0,
        ...providerWait,
        ...(config.providerRecoveryPolicy === 'provider-recovery/v3' ? { providerRetryNotBefore: retryDeadline(now, delay) } : {}) };
      const messages: Message[] = provider ? snapshot.messages : [...snapshot.messages, { role: 'user', kind: responseContinuationPending(snapshot, config)
          ? 'response_continuation_feedback' : 'model_feedback',
          content: oversizedTool
            ? 'The last tool batch exceeded the tool input size limit and was not executed. Continue the task with smaller tool calls, splitting large file changes into separate edits. Keep all earlier tool results.'
            : result.kind === 'empty_response' ? 'The last response was empty. Continue the task or provide a complete answer.'
              : 'The last tool call was malformed and was not executed. Return complete valid tool arguments.' }];
      if (oversizedTool && exhausted && config.outputRestartPolicy === 'per-response/v2') return { ...base,
        phase: 'paused', resumePhase: 'preparing_context', outcome: null, reason: 'output_budget_exhausted',
        modelErrors: 0, retryNotBefore: 0, messages };
      return { ...base, phase: exhausted ? 'finalizing' : 'preparing_context', outcome: exhausted ? 'failed' : null,
        reason: exhausted ? `${result.kind}_retry_exhausted` : null,
        providerErrors: provider ? attempts : base.providerErrors ?? snapshot.providerErrors,
        ...(budget?.rateLimitErrors === undefined ? {} : { rateLimitErrors: budget.rateLimitErrors }),
        modelErrors: provider ? snapshot.modelErrors : attempts, retryNotBefore: exhausted ? 0 : retryDeadline(now, delay),
        ...(!exhausted ? providerWait : {}), messages };
    }
    case 'policy_abort': return { ...base, phase: 'finalizing', outcome: 'blocked', reason: 'model_policy_abort' };
    case 'user_abort': return { ...base, phase: 'finalizing', outcome: 'unverified', reason: 'model_user_abort' };
    case 'provider_terminal_error': {
      const beforeCall = { ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 } };
      if (result.failureDiagnostic?.phase === 'http-error' && result.failureDiagnostic.httpStatus === 400
        && !result.text.trim() && !result.toolCalls.length && snapshot.modelErrors < config.profile.maxRetries) {
        const tools = modelToolCatalog(beforeCall, config, policies);
        const retry = snapshot.context.scopedActionRetry;
        const scoped = scopedActionRetry(beforeCall, config, tools) && retry && typeof retry === 'object' && !Array.isArray(retry);
        const recovered = recoveredEditRequired(beforeCall, config, tools)
          && snapshot.context.automaticRepairToolChoiceAt !== beforeCall.usage.modelCalls;
        if (!scopedDraftEditPath(snapshot, config) && !balancedRepairToolChoice(beforeCall, config, tools) && !recovered
          && !verifiedCutoffRepairToolChoice(beforeCall, config, tools) && !scoped)
          return { ...base, phase: 'finalizing', outcome: 'failed', reason: 'provider_terminal_error' };
        // No tool ran on this rejected request. Keep the authorized scope and let the model choose the next tool.
        return { ...base, phase: 'preparing_context', modelErrors: snapshot.modelErrors + 1,
          context: { ...(base.context ?? snapshot.context), automaticRepairToolChoiceAt: snapshot.usage.modelCalls,
            ...(scoped ? { scopedActionRetry: { ...retry, wireRejected: true } } : {}) },
          messages: [...snapshot.messages, { role: 'user', kind: 'model_feedback',
            content: 'The gateway rejected the focused tool request before executing anything. Continue with the available repair tools.' }] };
      }
      return { ...base, phase: 'finalizing', outcome: 'failed', reason: 'provider_terminal_error' };
    }
  }
}
export function reduceTools(snapshot: RunSnapshot, results: ToolResult[], calls: ToolCall[], intent: EffectIntent, config: RunConfiguration,
  digest: (value: unknown) => string = canonical, policies = new NativePolicyRegistry()): Partial<RunSnapshot> {
  invariant(results.length === calls.length && calls.length > 0
    && canonical(snapshot.pendingTools.slice(0, calls.length)) === canonical(calls), 'tool_receipt_mismatch');
  const resources = results.map(toolResourceUsage);
  if (results.length === 1 && results[0]!.status === 'uncertain'
    && config.tools.find(tool => tool.name === calls[0]!.name)?.recoveryPolicy === 'receipt-observation/v1') {
    return { pendingIntent: null, phase: 'awaiting_reconciliation', outcome: null, reason: 'effect_outcome_unknown',
      toolReconciliation: { contract: 'agentkit.tool-receipt-observation/v1', operationKey: intent.operationKey, callId: calls[0]!.callId },
      usage: { ...snapshot.usage, toolCalls: snapshot.usage.toolCalls + 1 },
      descendantUsage: addUsage(snapshot.descendantUsage, resources[0]!),
      diagnostics: { ...snapshot.diagnostics, descendantUsageIncomplete: true } };
  }
  let browserIsolated = false;
  let updated = { ...copy(snapshot), browserSessionRefs: copy(snapshot.browserSessionRefs ?? []),
    backgroundCommands: copy(snapshot.backgroundCommands),
    browserReobservationRefs: copy(snapshot.browserReobservationRefs ?? []), lastBrowserObservation: snapshot.lastBrowserObservation ?? null,
    lastBrowserAttemptToolCall: snapshot.lastBrowserAttemptToolCall ?? null,
    lastWebMutationToolCall: snapshot.lastWebMutationToolCall ?? null,
    workspaceDirtySinceCheckpoint: snapshot.workspaceDirtySinceCheckpoint ?? false,
    lastWorkspaceMutationToolCall: snapshot.lastWorkspaceMutationToolCall ?? null,
    unresolvedInteractionObservation: snapshot.unresolvedInteractionObservation ?? null };
  for (const [index, call] of calls.entries()) {
    const result = copy(results[index]!);
    invariant(['ok', 'error', 'approval_required', 'uncertain'].includes(result.status), 'invalid_tool_result');
    const definition = config.tools.find(tool => tool.name === call.name);
    const workspaceChange = validateWorkspaceChange(result, definition);
    if (calls.length > 1 && (result.status === 'approval_required' || result.status === 'uncertain'
      || result.workspaceChangedPaths?.length || result.childRunIds?.length || result.childBudgetReservation || result.childBudgetSettlement || result.browserSessionRef || result.browserObservation || result.backgroundCommandRef
      || (result.resourceUsage?.modelCalls ?? 0) > 0)) {
      return { pendingIntent: null, phase: 'finalizing', outcome: 'blocked', reason: 'parallel_readonly_contract_violation',
        usage: { ...snapshot.usage, toolCalls: snapshot.usage.toolCalls + calls.length },
        descendantUsage: resources.reduce(addUsage, snapshot.descendantUsage),
        diagnostics: { ...snapshot.diagnostics, ...(results.some(toolUsageIncomplete) ? { descendantUsageIncomplete: true } : {}) } };
    }
    if (result.status === 'approval_required') {
      invariant(result.backgroundCommandRef === undefined, 'background_command_before_approval');
      invariant(!result.childBudgetReservation && !result.childBudgetSettlement, 'child_budget_before_approval');
      invariant(!toolUsageIncomplete(result) && Object.values(resources[index]!).every(value => value === 0), 'tool_resource_usage_before_approval');
      invariant(typeof result.interactionId === 'string' && result.interactionId.trim(), 'approval_identity_missing');
      invariant(result.approvalPolicy === undefined || result.approvalPolicy === 'durable-preflight/v1'
        && config.tools.find(tool => tool.name === call.name)?.approvalPolicy === result.approvalPolicy,
      'tool_approval_policy_mismatch');
      return { pendingIntent: null, phase: 'awaiting_interaction', pendingInteraction: {
        interactionId: `${intent.operationKey}:approval`, hostInteractionId: result.interactionId, callId: call.callId, operationKey: intent.operationKey,
        ...(result.approvalPolicy ? { approvalPolicy: result.approvalPolicy } : {}) } };
    }
    updated.usage.toolCalls += 1;
    Object.assign(updated, policies.reduceTool(updated, config, call, result));
    if (result.workspaceChangedPaths?.length || workspaceChangeUnobserved(result)) {
      updated.workspaceDirtySinceCheckpoint = true;
      updated.lastWorkspaceMutationToolCall = updated.usage.toolCalls;
      const initialExecutorPatch = config.hostVerification?.executorInitialEvidence === 'declared-scope/v1'
        && snapshot.context.executorInitialRead === snapshot.workspaceRevision && result.workspaceChangedPaths?.length === 1
        && result.workspaceChangedPaths[0] === config.hostVerification.executorTarget;
      if (config.outputRecoveryPolicy === 'response-boundary/v9' && result.status === 'ok'
        && workspaceFileMutation(call.name) && (initialExecutorPatch || workspaceReceiptRepairPending(snapshot, config)))
        updated.context = { ...updated.context, repairAcceptancePending: { goalRevision: snapshot.goalRevision,
          modelCall: updated.usage.modelCalls } };
    }
    if (workspaceChange) {
      updated.workspaceRevision = workspaceChange.revision;
      updated.workspaceObservationStatus = workspaceChange.status;
    }
    Object.assign(updated, rememberDeliveryWrite(updated, call, result, definition));
    const childBudget = reduceChildBudget(updated, result, definition, intent.operationKey, call,
      admittedToolBudget(snapshot, config, calls.length), digest);
    updated.childBudgetReservations = childBudget.childBudgetReservations;
    updated.childRunIds = childBudget.childRunIds;
    if (result.coordinatorResponses !== undefined) {
      invariant(definition?.childBudgetPolicy && (result.childBudgetReservation || result.childBudgetSettlement), 'coordinator_response_not_owned');
      Object.assign(updated, reduceCoordinatorResponses(updated, config, result.coordinatorResponses,
        [result.childBudgetSettlement?.childRunId ?? result.childBudgetReservation!.childRunId], digest));
    }
    updated.descendantUsage = addUsage(updated.descendantUsage, childBudget.usage);
    if (toolUsageIncomplete(result)) updated.diagnostics.descendantUsageIncomplete = true;
    updated.backgroundCommands = rememberCommand(updated, result, definition);
    if (invalidatesBrowserObservation(result, config, updated)) updated.lastWebMutationToolCall = updated.usage.toolCalls;
    if (definition) {
      updated.unresolvedInteractionObservation = advanceInteractionObservation(updated.unresolvedInteractionObservation,
        definition, updated.usage.toolCalls, result, digest);
      Object.assign(updated, reduceBrowserReceipt(updated, result, definition, call, digest));
    }
    const browserFields = { backgroundCommands: updated.backgroundCommands,
      browserSessionRefs: updated.browserSessionRefs, browserReobservationRefs: updated.browserReobservationRefs,
      lastBrowserObservation: updated.lastBrowserObservation, lastBrowserAttemptToolCall: updated.lastBrowserAttemptToolCall,
      lastWebMutationToolCall: updated.lastWebMutationToolCall, unresolvedInteractionObservation: updated.unresolvedInteractionObservation,
      descendantUsage: updated.descendantUsage, diagnostics: updated.diagnostics,
      childBudgetReservations: updated.childBudgetReservations, childRunIds: updated.childRunIds };
    if (updated.phase === 'finalizing') return { ...browserFields, pendingIntent: null, phase: 'finalizing',
      outcome: updated.outcome, reason: updated.reason, preparedContext: updated.preparedContext, contextState: updated.contextState,
      candidate: updated.candidate, verification: updated.verification, finalText: updated.finalText, usage: updated.usage };
    if (result.status === 'uncertain') {
      const isolation = isolatedBrowserFailure(updated, result, definition, intent.operationKey);
      if (!isolation || snapshot.recoveryRetriesUsed >= config.limits.maxRecoveryRetries) return {
        ...browserFields, ...(isolation ?? {}), pendingIntent: null, phase: 'finalizing', outcome: 'unverified',
        reason: isolation ? 'recovery_retry_exhausted' : 'effect_outcome_unknown', usage: updated.usage,
        recoveryRetriesUsed: snapshot.recoveryRetriesUsed };
      Object.assign(updated, isolation);
      browserIsolated = true;
      // Preserve this tool result and the remainder of the admitted tool batch.
      // The next model request sees a failed observation, never a successful action.
    }
    updated.toolErrorStreak = advanceToolErrorStreak(updated, call, result, definition, config, digest);
    if (toolErrorRecoveryEnabled(config)) {
      if (result.sourceObservationState !== 'unread') Object.assign(updated, advanceObservedProgress(updated, result, definition, digest));
      Object.assign(updated, advanceDiagnosticRecovery(updated, updated, call, result, definition, digest));
    }
    if (result.sourceObservationState === 'unread' && call.name === 'read_workspace_file' && updated.context.recoveryRepairRead) {
      delete updated.context.recoveryRepairRead;
    }
    const boundExecutor = config.childOwnerBinding?.role === 'routemind-executor'
      && config.childOwnerBinding.deliveryMode === 'foreground'
      && config.hostVerification?.executorInitialEvidence === 'declared-scope/v1';
    const commandReceipt = result.content;
    const deniedCommand = call.name === 'run_command' && result.status === 'error'
      && commandReceipt && typeof commandReceipt === 'object' && !Array.isArray(commandReceipt)
      && (commandReceipt.error_type === 'policy_denied' || (commandReceipt.executed === false
        && ['approval_unavailable', 'approval_rejected', 'policy_denied'].includes(String(commandReceipt.code))));
    if (deniedCommand && boundExecutor && call.arguments.command !== config.hostVerification?.executorCommand) {
      if (updated.context.executorDiagnosticDeniedGoal !== snapshot.goalRevision)
        updated.context.executorDiagnosticDeniedModelCalls = snapshot.usage.modelCalls;
      updated.context.executorDiagnosticDeniedGoal = snapshot.goalRevision;
    }
    if (deniedCommand && commandReceipt.executed === false && typeof call.arguments.command === 'string'
      && !config.childOwnerBinding && !snapshot.executionRoutingTakeover?.active
      && !!config.hostVerification?.workspaceScopePath && snapshot.workspaceObservationStatus === 'captured'
      && !snapshot.workspaceDirtySinceCheckpoint && snapshot.context.reasoningRepairGoalRevision !== snapshot.goalRevision
      && canRequestReasoningRepair(snapshot, config, config.tools)) {
      const acceptanceCommand = workspaceAcceptanceCommand(snapshot, config);
      const command = call.arguments.command.trim();
      if (acceptanceCommand && command !== acceptanceCommand && command !== acceptanceCommand + ' 2>&1')
        updated.context.deniedRepairDiagnosticGoal = snapshot.goalRevision;
    }
    updated.messages.push({ ...projectToolResultContext(result, config),
      role: 'tool', callId: call.callId, name: call.name,
      ...(config.contextPolicy?.pruneToolResults || config.contextPolicy?.sourceReusePolicy
        || call.name === 'read_workspace_file' && updated.context.recoveryRepairRead
        || call.name === TODO_WRITE && isTodoCall(config, call) && config.modelSurface?.verificationProjection === 'readable-evidence/v1'
        ? { toolOutcome: result.status } : {}),
      ...(definition?.contextRetention === 'persistent' ? { persistent: true } : {}) });
    if (updated.toolDiscovery && call.name === TOOL_SEARCH && result.status === 'ok'
      && result.content && typeof result.content === 'object' && !Array.isArray(result.content)) {
      const names = result.content.tool_names;
      invariant(Array.isArray(names) && names.length <= 20 && names.every(name => typeof name === 'string'
        && config.tools.some(tool => tool.name === name && tool.discovery?.deferred)
        && (config.contract.allowedToolNames === null || config.contract.allowedToolNames.includes(name))), 'invalid_tool_discovery_receipt');
      updated.toolDiscovery.discovered = [...new Set([...updated.toolDiscovery.discovered, ...names as string[]])];
      updated.messages.at(-1)!.discoveredToolNames = names as string[];
    }
    if (definition?.deliveryWrite && !definition.readOnly && result.status === 'ok' && result.content && typeof result.content === 'object'
      && !Array.isArray(result.content) && result.content.ok === true && result.content.path === call.arguments.path
      && result.workspaceChangedPaths?.includes(String(call.arguments.path)))
      updated.context.lastDeliveryWriteReceipt = { runId: updated.runId, goalRevision: updated.goalRevision,
        toolCalls: updated.usage.toolCalls, callId: call.callId, receiptDigest: canonical(updated.messages.at(-1)) };
    updated.queuedGuidance.push(...deferredToolContexts(result.additionalContexts));
    const directoryProgress = advanceDirectoryProgress(updated, call, result, definition, intent);
    if (directoryProgress) updated.context = { ...updated.context, directoryProgress };
    if (result.status === 'ok' && result.sourceObservationState !== 'unread' && definition && ['workspace_read', 'workspace_search', 'workspace_list', 'artifact_read'].includes(definition.contextRole)) {
      const prior = updated.context.observedSourceDigests;
      const observed: ObjectValue = prior && typeof prior === 'object' && !Array.isArray(prior) ? copy(prior) : {};
      const key = digest({ name: call.name, arguments: call.arguments }), value = config.artifactPolicy === 'runtime-artifacts/v1'
        && result.artifactObservationDigest ? result.artifactObservationDigest : digest({ content: result.content, artifacts: result.artifactRefs ?? [] });
      if (observed[key] !== value) {
        observed[key] = value;
        if (Object.keys(observed).length > 128) delete observed[Object.keys(observed)[0]!];
        updated.context = { ...updated.context, observedSourceDigests: observed,
          observedSourceRevision: Number(updated.context.observedSourceRevision ?? 0) + 1 };
      }
    }
    updated.workspaceModifiedPaths = [...new Set([...updated.workspaceModifiedPaths, ...(result.workspaceChangedPaths ?? [])])];
    for (const artifact of result.artifactRefs ?? []) {
      const previous = updated.artifactRefs.find(item => item.uri === artifact.uri);
      invariant(!previous || canonical(previous) === canonical(artifact), 'artifact_reference_conflict');
      if (!previous) updated.artifactRefs.push(artifact);
    }
  }
  const pendingTools = snapshot.pendingTools.slice(calls.length);
  // A provider tool-call message must be followed by all of its receipts
  // before an instruction can enter the transcript.
  if (!pendingTools.length && updated.context.executorDiagnosticDeniedGoal === snapshot.goalRevision
    && updated.context.executorDiagnosticFeedbackGoal !== snapshot.goalRevision) {
    updated.context.executorDiagnosticFeedbackGoal = snapshot.goalRevision;
    updated.messages.push({ role: 'user', kind: 'model_feedback',
      content: 'The isolated executor cannot run that diagnostic command. Use permitted file reads or edits for the repair. '
        + 'The host will run the declared acceptance command for the changed revision.' });
  }
  if (!pendingTools.length && updated.context.deniedRepairDiagnosticGoal === snapshot.goalRevision) {
    delete updated.context.deniedRepairDiagnosticGoal;
    updated.context.reasoningRepairGoalRevision = snapshot.goalRevision;
    updated.messages.push({ role: 'user', kind: 'model_feedback',
      content: 'That diagnostic command was not executed. Use the recorded check failure and source to repair the declared file. '
        + 'Read only any missing source. The host will run the declared acceptance command after a committed edit.' });
  }
  return { pendingIntent: null, pendingTools, usage: updated.usage,
    ...(updated.recoveryRetriesUsed !== snapshot.recoveryRetriesUsed ? { recoveryRetriesUsed: updated.recoveryRetriesUsed } : {}),
    ...(browserIsolated ? { preparedContext: updated.preparedContext, contextState: updated.contextState,
      candidate: updated.candidate, verification: updated.verification, finalText: updated.finalText } : {}),
    ...(updated.workspaceObservationStatus ? { workspaceObservationStatus: updated.workspaceObservationStatus,
      workspaceRevision: updated.workspaceRevision } : {}),
    ...(updated.toolDiscovery ? { toolDiscovery: updated.toolDiscovery } : {}),
    ...(updated.todos ? { todos: updated.todos } : {}),
    ...(updated.deliveryManifest ? { deliveryManifest: updated.deliveryManifest } : {}),
    ...(config.deliveryScopePolicy ? { verification: updated.verification, verificationToolCalls: updated.verificationToolCalls } : {}),
    ...(updated.planMode ? { planMode: updated.planMode } : {}),
    ...(updated.childResponseCursors ? { childResponseCursors: updated.childResponseCursors } : {}),
    context: updated.context,
    ...(updated.deliveryArtifacts ? { deliveryArtifacts: updated.deliveryArtifacts } : {}),
    descendantUsage: updated.descendantUsage, messages: updated.messages, artifactRefs: updated.artifactRefs,
    childBudgetReservations: updated.childBudgetReservations, childRunIds: updated.childRunIds,
    diagnostics: updated.diagnostics,
    backgroundCommands: updated.backgroundCommands,
    queuedGuidance: updated.queuedGuidance,
    browserSessionRefs: updated.browserSessionRefs, browserReobservationRefs: updated.browserReobservationRefs,
    lastBrowserObservation: updated.lastBrowserObservation, lastBrowserAttemptToolCall: updated.lastBrowserAttemptToolCall,
    lastWebMutationToolCall: updated.lastWebMutationToolCall, unresolvedInteractionObservation: updated.unresolvedInteractionObservation,
    workspaceDirtySinceCheckpoint: updated.workspaceDirtySinceCheckpoint, lastWorkspaceMutationToolCall: updated.lastWorkspaceMutationToolCall,
    workspaceModifiedPaths: updated.workspaceModifiedPaths, interaction: null, toolErrorStreak: updated.toolErrorStreak,
    ...(toolErrorRecoveryEnabled(config) ? { toolErrorRecovery: updated.toolErrorRecovery ?? null,
      observedProgressRevision: updated.observedProgressRevision ?? 0,
      observedProgressFingerprints: updated.observedProgressFingerprints ?? [] } : {}) };
}
export function settle(snapshot: RunSnapshot, intent: EffectIntent, receipt: EffectReceipt, changes: Partial<RunSnapshot>, elapsedMs: number, facts: { kind: string; payload: ObjectValue }[] = []): CommitBatch {
  invariant(receipt.operationKey === intent.operationKey && snapshot.pendingIntent === intent.operationKey, 'effect_receipt_mismatch');
  return transition(snapshot, { ...changes, activeElapsedMs: snapshot.activeElapsedMs + elapsedMs }, [
    { kind: 'effect.settled', payload: { operationKey: intent.operationKey, kind: intent.kind, status: receipt.status } }, ...facts,
    ...(intent.kind === 'model' && intent.payload.purpose !== 'compaction' && changes.pendingGuidanceIds?.length === 0
      ? (snapshot.pendingGuidanceIds ?? []).map(inputId => ({ kind: 'input.guidance_consumed', payload: {
        inputId, operationKey: intent.operationKey, goalRevision: snapshot.goalRevision } })) : []),
  ], { receipts: [receipt] });
}
