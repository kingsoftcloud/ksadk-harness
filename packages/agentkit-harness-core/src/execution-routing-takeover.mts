import { unsettledChildren } from './child-runtime.mjs';
import { canonical } from './values.mjs';
import { acceptanceTimedOut, canRequestReasoningRepair, workspaceReceiptRepairPending } from './verification.mjs';
import { reasoningOnlyCutoff } from './model-failure.mjs';
import type { ContextPlanningResult, Message, ModelResult, RunConfiguration, RunSnapshot, StoredRun, ToolCall, ToolResult } from './contracts.mjs';
import { routingTakeoverEvidence, type ExecutionRoutingEvidence } from './execution-routing-evidence.mjs';

export interface RoutingTakeoverSelection {
  modelId: string;
  profileId: string;
  limits?: { contextWindow: number; maxOutputTokens: number; maxInputTokens: number; maxModelCalls: number;
    disableSourceSummaryThinking?: true; firstActionMs?: number; deliveryReserveMs?: number;
    /** Extra steps gated by a bound verification failure and the outer Run limits.
     * Timed routes default to two. A host may explicitly set zero. */
    maxRepairModelCalls?: number };
}

export function admitRoutingLimits(limits: RoutingTakeoverSelection['limits']): boolean {
  return limits === undefined || !!limits && [limits.contextWindow, limits.maxOutputTokens, limits.maxInputTokens, limits.maxModelCalls]
    .every(value => Number.isSafeInteger(value) && value > 0)
    && limits.contextWindow >= 2048 && limits.maxOutputTokens < limits.contextWindow
    && limits.maxInputTokens < limits.contextWindow && limits.maxModelCalls <= 32
    && (limits.maxRepairModelCalls === undefined || Number.isSafeInteger(limits.maxRepairModelCalls)
      && limits.maxRepairModelCalls >= 0 && limits.maxRepairModelCalls <= 2)
    && (limits.disableSourceSummaryThinking === undefined || limits.disableSourceSummaryThinking === true)
    && (limits.firstActionMs === undefined && limits.deliveryReserveMs === undefined
      || [limits.firstActionMs, limits.deliveryReserveMs].every(value => Number.isSafeInteger(value) && value! > 0));
}

export function hasRoutingDeliveryTime(limits: RoutingTakeoverSelection['limits'], remainingMs: number): boolean {
  if (limits?.firstActionMs === undefined || limits.deliveryReserveMs === undefined) return true;
  return remainingMs >= limits.firstActionMs + limits.deliveryReserveMs;
}

export function returningWithinRun(snapshot: RunSnapshot): boolean {
  const route = snapshot.executionRoutingTakeover;
  return Boolean(route?.pending?.returnToDefault && (route.cutoffReturnAttempted || route.repairBudgetReturnAttempted));
}

export function routingConfiguration(snapshot: RunSnapshot, config: RunConfiguration): RunConfiguration {
  const route = snapshot.executionRoutingTakeover;
  const active = route?.active, selected = active?.limits;
  if (returningWithinRun(snapshot)) return config;
  if (!selected) return config;
  const maxModelCalls = active?.budgetRunId === snapshot.runId && active.startedModelCalls !== undefined
    ? Math.min(config.limits.maxModelCalls ?? Infinity, active.startedModelCalls + selected.maxModelCalls
      + (active.rateLimitedAttempts ?? 0) + (active.repairModelCalls ?? 0))
    : config.limits.maxModelCalls;
  return { ...config, limits: { ...config.limits, maxModelCalls,
    verificationReserveModelCalls: Math.max(config.limits.verificationReserveModelCalls, config.limits.finalizationReserveModelCalls + 1) },
    profile: { ...config.profile, contextWindow: selected.contextWindow,
      maxOutputTokens: selected.maxOutputTokens, maxContinuations: Math.min(1, config.profile.maxContinuations) } };
}

/** What the input of a request of a bounded takeover counts as for its limit. Until the provider has
 * counted a request of this budget the estimate stands as it is. From then on two bounds are used and
 * the smaller one holds. What the request adds to the one before it is estimated as before and added to
 * the count the provider gave that request: in a recorded round the estimate of the first request was
 * 19463 and the provider counted 15538, and a second request that added the reasoning of one turn and a
 * file was fitted to the estimate, which cost three of the files the host had supplied. What the
 * request keeps of earlier ones is read with the largest share of its estimate the provider has counted
 * so far and a margin for content a later request adds: in the recorded rounds of the parser checkpoint
 * the provider counted 0.786 of the estimate of each first request and at most 0.870 of a later one,
 * and no request of the three models exceeded its estimate. Never less than the provider's own count. */
export function boundedInputCount(snapshot: RunSnapshot, counted: number): number {
  const active = snapshot.executionRoutingTakeover?.active, measured = active?.measuredInput, last = active?.lastInput;
  if (!active?.limits || active.budgetRunId !== snapshot.runId || !measured || !(measured.counted > 0) || !(measured.measured > 0)) return counted;
  let bound = counted * Math.min(1, measured.measured / measured.counted * 1.15);
  if (last && last.measured > 0 && counted > last.counted) bound = Math.min(bound, last.measured + (counted - last.counted) + 256);
  return Math.max(Math.min(counted, bound), Math.floor(counted * .5));
}

/** Rejected physical requests are still journaled and count against the
 * outer Run budget, wall time and provider retries, but not execution steps. */
export function routingRateLimit(snapshot: RunSnapshot, result: ModelResult): RoutingTakeoverState | undefined {
  const state = snapshot.executionRoutingTakeover, active = state?.active;
  if (!state || !active?.limits || active.budgetRunId !== snapshot.runId
    || result.kind !== 'provider_retryable_error' || result.failureDiagnostic?.phase !== 'http-error'
    || result.failureDiagnostic.httpStatus !== 429 || result.text || result.toolCalls.length
    || result.usage.inputTokens || result.usage.outputTokens) return;
  return { ...state, active: { ...active, rateLimitedAttempts: (active.rateLimitedAttempts ?? 0) + 1 } };
}

function cutoffReturnWindow(snapshot: RunSnapshot, config: RunConfiguration) {
  const state = snapshot.executionRoutingTakeover, active = state?.active;
  const limits = active?.limits;
  if (!state || !active || active.budgetRunId !== snapshot.runId || state.pending || state.returnRequested
    || state.cutoffReturnAttempted || !limits?.firstActionMs || !limits.deliveryReserveMs
    || !canRequestReasoningRepair(snapshot, config, config.tools)) return;
  const reserve = Math.max(limits.deliveryReserveMs, config.limits.finalizationReserveWallMs);
  return { state, active, firstActionMs: limits.firstActionMs, repairWindow: reserve + limits.firstActionMs };
}

/** Bound reasoning before the first repair while a return still leaves time to act and verify. */
export function takeoverFirstActionMs(snapshot: RunSnapshot, config: RunConfiguration, remainingMs: number): number | undefined {
  const window = cutoffReturnWindow(snapshot, config);
  const startedModelCalls = window?.active.startedModelCalls;
  if (!window || startedModelCalls === undefined || !Number.isFinite(remainingMs)) return;
  const { active } = window;
  const firstCall = startedModelCalls + (active.rateLimitedAttempts ?? 0) + 1;
  // Reading the remainder of a large file does not change the failed checkpoint.
  // Existing handoffs without a revision seal retain the first-request bound.
  const beforeRepair = active.startingWorkspaceRevision
    ? active.startingWorkspaceRevision === snapshot.workspaceRevision
    : snapshot.usage.modelCalls === firstCall;
  if (!beforeRepair) return;
  const availableMs = remainingMs - window.repairWindow;
  if (availableMs > window.firstActionMs) return window.firstActionMs;
  // After the recipient has had an opportunity to act, leave room for both
  // settling its request and returning the untouched checkpoint. Otherwise a
  // later request can spend the entire remaining execution time on reasoning.
  if (active.startingWorkspaceRevision && snapshot.usage.modelCalls > firstCall && availableMs >= 2)
    return Math.floor(availableMs / 2);
}

/** Preserve a repair opportunity after a completed response with no usable action. */
export function requestCutoffReturn(snapshot: RunSnapshot, config: RunConfiguration, result: ModelResult,
  remainingMs: number): RoutingTakeoverState | undefined {
  const window = cutoffReturnWindow(snapshot, config), duration = result.transportObservation?.elapsedMs;
  if (!window || snapshot.phase !== 'preparing_context' || snapshot.reasoningStallRetry !== true
    || duration === undefined || !reasoningOnlyCutoff(result, true)) return;
  const { state, repairWindow } = window;
  if (remainingMs <= repairWindow || remainingMs >= duration + repairWindow) return;
  return { ...state, returnRequested: true, cutoffReturnAttempted: true };
}

/** The model reasoned past the window of its first action and nothing of its response was kept. It is
 * asked once more for the action itself while a request of its allowance remains and the time left
 * still holds a second window and, after a return, the time the original model needs to act and to
 * verify. A handoff without a revision seal bounds its first request only, so it is not repeated. */
export function retryAfterActionWindow(snapshot: RunSnapshot, config: RunConfiguration, remainingMs: number): RoutingTakeoverState | undefined {
  const state = snapshot.executionRoutingTakeover, active = state?.active, limits = active?.limits;
  if (!state || !active || !limits || active.budgetRunId !== snapshot.runId || state.pending || state.returnRequested
    || state.cutoffReturnAttempted || state.repairBudgetReturnAttempted || (active.actionWindowRetries ?? 0) >= 1
    || !active.startingWorkspaceRevision
    || limits.firstActionMs === undefined || limits.deliveryReserveMs === undefined || !Number.isFinite(remainingMs)) return;
  // The request that was dropped counts as a call; the repeated one needs one of the allowance.
  const left = active.startedModelCalls === undefined ? Infinity : active.startedModelCalls + limits.maxModelCalls
    + (active.rateLimitedAttempts ?? 0) + (active.repairModelCalls ?? 0) - snapshot.usage.modelCalls;
  if (left < 1) return;
  const repairWindow = Math.max(limits.deliveryReserveMs, config.limits.finalizationReserveWallMs) + limits.firstActionMs;
  // The second window may be the shorter one that the time left allows. The time of the original
  // model after a return is not spent on it.
  if (remainingMs - repairWindow < Math.min(limits.firstActionMs, 20_000)) return;
  return { ...state, active: { ...active, actionWindowRetries: 1 } };
}

/** The note that follows a request of the takeover model that ended without an action. */
export function routingActionWindowNote(continued = false): Message {
  return { role: 'user', kind: 'routing_handoff', content: canonical({ type: 'routing_handoff', blocker: 'action_window_exhausted',
    instruction: (continued
      ? 'The host ended your previous response at its time for a first action. The reasoning you had written is kept in your preceding message; nothing else of that response was kept.'
      : 'The previous request ended without an action and nothing of it was kept.')
      + ' Continue from that point and do not reason at length or read further unless a file you need is missing. Change the file the failure points at with one edit now; the host checks the new revision and a later request can repair it.' }) };
}

/** The end of the reasoning a takeover model had written when the host ended its response at the time
 * for a first action, handed back to it as its own preceding message. Asked again from nothing,
 * GLM-5.4 on the parser checkpoint reasoned at length again and the host ended the second response as
 * well. Replaying the ended request with the last 6000 characters of its reasoning, the model began a
 * change within the window in 7 of 10 tries (4 of them under 5 seconds); asking again from nothing did
 * so in 1 of 5. The message carries the reasoning the way the provider gives it back between tool
 * calls, bound to the profile of the takeover model as every replay is. Only the end is kept: it is
 * what fits beside the opening of a request limited to 20000 input tokens. */
export function routingCutReasoning(reasoning: string, profile: RunConfiguration['profile']): Message | undefined {
  const kept = reasoning.slice(-cutReasoningChars);
  if (!kept.trim() || profile.providerReplayMode !== 'reasoning_content') return undefined;
  return { role: 'assistant', kind: 'routing_cut_reasoning', content: '',
    providerReplay: { version: 'model-replay/v1',
      profileFingerprint: [profile.profileId, profile.profileVersion, profile.compatibilityDigest].map(part => String(part ?? '')).join('\0'),
      compatibilityDigest: String(profile.compatibilityDigest ?? ''), reasoningContent: kept } };
}
/** How much of the reasoning of an ended response is handed back, from its end. */
export const cutReasoningChars = 6_000;

/** Whether the next request is the one the note of an exhausted action window asks for: the note is
 * the last Host message and the takeover model has not answered it. */
export function actionWindowNotePending(snapshot: RunSnapshot): boolean {
  for (let index = snapshot.messages.length - 1; index >= 0; index--) {
    const message = snapshot.messages[index]!;
    if (message.role === 'assistant' || message.role === 'tool') return false;
    if (message.kind !== 'routing_handoff') continue;
    try { return (JSON.parse(message.content) as Record<string, unknown>)?.blocker === 'action_window_exhausted'; } catch { return false; }
  }
  return false;
}

export function grantRoutingRepair(snapshot: RunSnapshot, config: RunConfiguration, remainingMs: number, resume = false): RoutingTakeoverState | undefined {
  const state = snapshot.executionRoutingTakeover, active = state?.active, limits = active?.limits;
  if (!state || !active || !limits || active.budgetRunId !== snapshot.runId || active.startedModelCalls === undefined
    || snapshot.pendingIntent || snapshot.pendingTools.length || unsettledChildren(snapshot).length
    // A check that did not end in the time the host allows for it leaves the revision without a result the
    // verifier reports as failed. The repair is needed all the same.
    || !workspaceReceiptRepairPending(snapshot, config) && !acceptanceTimedOut(snapshot, config)) return;
  if (resume ? snapshot.phase !== 'paused' || snapshot.reason !== 'delivery_repair_budget_exhausted'
    : snapshot.phase !== 'preparing_context' || active.repairModelCalls !== undefined) return;
  // No estimate means there is no evidence that extra inference leaves time
  // for a real workspace revision and its required verification.
  if (limits.firstActionMs === undefined || limits.deliveryReserveMs === undefined || !hasRoutingDeliveryTime(limits, remainingMs)) return;
  const previousRepairCalls = active.repairModelCalls ?? 0;
  const routeLimit = active.startedModelCalls + limits.maxModelCalls + (active.rateLimitedAttempts ?? 0) + previousRepairCalls;
  if (snapshot.usage.modelCalls < routeLimit) return;
  const remainingModelCalls = config.limits.maxModelCalls === null ? Infinity
    : config.limits.maxModelCalls - snapshot.usage.modelCalls - snapshot.descendantUsage.modelCalls;
  const repairModelCalls = Math.min(remainingModelCalls, limits.maxRepairModelCalls ?? 2);
  if (repairModelCalls <= 0) return;
  return { ...state, active: { ...active, repairModelCalls: previousRepairCalls + repairModelCalls } };
}

export interface RoutingTakeoverEnvelope {
  inputTokens: number;
  sourceOutputTokens: number;
  remainingMs: number | null;
  remainingModelCalls: number | null;
}

export interface RoutingTakeoverPort {
  enabled?(runId: string): boolean;
  returnsToDefault?(): boolean;
  returnsAfterCutoff?(): boolean;
  select(runId: string, evidence: ExecutionRoutingEvidence, signal: AbortSignal, envelope: RoutingTakeoverEnvelope): Promise<RoutingTakeoverSelection | null>;
}

export interface RoutingTakeoverState {
  evaluated: string;
  returnRequested?: true;
  cutoffReturnAttempted?: true;
  repairBudgetReturnAttempted?: true;
  pending?: RoutingTakeoverSelection & {
    workspaceRevision: string;
    goalRevision: number;
    returnToDefault?: true;
    previousCompactions: number;
    startedModelCalls?: number;
    previousContext: RunSnapshot['contextState'];
    previousPhase: 'preparing_context' | 'paused' | 'finalizing';
    previousOutcome?: RunSnapshot['outcome'];
    receiptKeys: string[];
  };
  active?: RoutingTakeoverSelection & {
    compactionDigest: string; receiptKeys: string[]; budgetRunId?: string; startedModelCalls?: number; rateLimitedAttempts?: number; repairModelCalls?: number;
    startingWorkspaceRevision?: string; actionWindowRetries?: number;
    /** The request of this budget for which the provider counted the largest share of its estimate, and
     * the one it answered last: both as the estimate the request was admitted with and the count the
     * provider gave. */
    measuredInput?: { counted: number; measured: number };
    lastInput?: { counted: number; measured: number };
  };
}

/** The note that hands the next request to another model. A takeover states the workspace revision it
 * continues on, the files changed so far and how the host opens its first request. A return to the
 * original model keeps the instruction that model already follows. */
export function routingHandoffNote(blocker: string, handoff: { workspaceRevision: string | null;
  modifiedPaths: string[]; returning: boolean; modelCalls?: number }): Message {
  const { workspaceRevision, modifiedPaths, returning, modelCalls } = handoff;
  return { role: 'user', kind: 'routing_handoff', content: canonical({ type: 'routing_handoff', blocker,
    ...(returning ? {} : { workspaceRevision, modifiedPaths }),
    // The allowance of the takeover model, so that it can keep requests for the repair after a failed check.
    ...(returning || modelCalls === undefined ? {} : { modelCalls }),
    instruction: returning
      ? 'Use retained observations as verified facts. Do not repeat completed reads or effects unless the workspace changed. Take one concrete action toward the first unmet requirement now.'
      : 'You continue this task on the stated workspace revision. Before your first request the host runs the declared check on that revision, or reuses its existing result, and reads the source the failure points to. Start from that failure: establish its cause from the check output and the source in front of you, then change the related source with the edit tools; the host checks the new revision. Read only what the cause requires. Do not repeat a completed read or effect unless the workspace changed.'
        // On the parser checkpoint GLM-5.4 reasoned for more than fifty seconds before its first change in
        // three of four recorded rounds, and the host ended each of those responses: a change has to
        // begin within a short time of the start of a response.
        + ' Act before you work the whole task out: the host ends a response that has not begun a change in its first part.'
          + ' Make one small edit that addresses the failing cases from what is in front of you, and think through what remains after the check.'
        + (modelCalls === undefined ? '' : ' This takeover allows at most ' + modelCalls + ' model requests in all. A request spent on reading leaves fewer for changing the source and for repairing it after a failed check.'
          // On the parser checkpoint the takeover model read again, in its second request, a file the
          // host had read for its first request.
          + ' The read_workspace_file results at the end of your first request are files the host read for you at this revision: the source the failure points to, the files the check names or imports, and the data the check reads. Use them as they are; read one again only when it is no longer in front of you.'
          // Before its first change on the parser checkpoint GLM-5.4 wrote that it needed line numbers and
          // read the file under repair again, although its page was in front of the model.
          + ' Until you read or change the source the failure points to, its page shows line numbers and its source_sha256: they are what an edit by line_range takes, so change it from the page without reading it again.') }) };
}

export function routingTakeoverIncident(evidence: ExecutionRoutingEvidence): string {
  // Reconsider only after the runtime has observed new evidence for this incident.
  return evidence.boundary === 'reasoning-cutoff'
    ? JSON.stringify([evidence.cutoffIncident ?? evidence.operationKey, evidence.pureCutoffsWithoutProgress])
    : JSON.stringify([evidence.goalRevision, evidence.failure?.fingerprint, evidence.failure?.workspaceRevision,
        evidence.repeatedVerificationFailure === true]);
}

export function canRouteTakeover(snapshot: RunSnapshot): snapshot is RunSnapshot & {
  phase: 'preparing_context' | 'paused' | 'finalizing'; executionRoutingEvidence: ExecutionRoutingEvidence; workspaceRevision: string;
} {
  const evidence = snapshot.executionRoutingEvidence && routingTakeoverEvidence(snapshot.executionRoutingEvidence);
  const repeated = snapshot.phase === 'finalizing' && snapshot.reason === 'repeated_verification_failure'
    && evidence?.repeatedVerificationFailure === true && (evidence.failure?.failedEdits ?? 0) >= 1;
  return Boolean(evidence && evidence.goalRevision === snapshot.goalRevision
    && (evidence.boundary === 'reasoning-cutoff'
      || evidence.boundary === 'verification-failure' && evidence.failure?.workspaceRevision === snapshot.workspaceRevision)
    && (snapshot.phase === 'preparing_context' || snapshot.phase === 'paused' && snapshot.reason === 'output_budget_exhausted' || repeated)
    && snapshot.workspaceRevision && !snapshot.pendingIntent && !snapshot.pendingTools.length
    && !snapshot.pendingInteraction && !snapshot.toolReconciliation && !snapshot.contextState?.compaction
    && !snapshot.executionRoutingTakeover?.active && !snapshot.executionRoutingTakeover?.pending
    && !snapshot.executionRoutingTakeover?.cutoffReturnAttempted && !snapshot.executionRoutingTakeover?.repairBudgetReturnAttempted
    && snapshot.executionRoutingTakeover?.evaluated !== routingTakeoverIncident(evidence)
    && !snapshot.backgroundCommands.some(command => !command.notified)
    && !unsettledChildren(snapshot).length);
}

/** Keep tool authority in the same Run. The recipient gets receipt references
 * from its original ledger, never permission to retry an unresolved operation. */
export function takeoverReceiptKeys(record: StoredRun): string[] | null {
  const receipts = new Map(record.receipts.map(receipt => [receipt.operationKey, receipt]));
  const reconciled = new Set<string>();
  for (const intent of record.intents) if (intent.kind === 'tool_receipt' || intent.kind === 'workspace_repair') {
    const receipt = receipts.get(intent.operationKey);
    const original = intent.payload.originalOperationKey;
    const result = receipt?.result.result as ToolResult | undefined;
    if (typeof original === 'string' && receipt?.status === 'committed'
      && (result?.status === 'ok' || result?.status === 'error')) reconciled.add(original);
  }
  const completed: string[] = [], resolvedCalls = new Set<string>();
  for (const intent of [...record.intents].reverse()) if (intent.kind === 'tool') {
    if (reconciled.has(intent.operationKey)) {
      completed.push(intent.operationKey);
      continue;
    }
    const receipt = receipts.get(intent.operationKey);
    if (!receipt || receipt.status === 'uncertain') return null;
    if (receipt.status === 'not_dispatched') continue;
    const calls = intent.payload.calls as unknown as ToolCall[];
    const results = receipt.result.results as ToolResult[] | undefined;
    if (receipt.status !== 'committed' || !Array.isArray(calls) || !Array.isArray(results)
      || calls.length !== results.length) return null;
    for (const [index, result] of results.entries()) {
      const call = canonical(calls[index]);
      if (result.status === 'uncertain') return null;
      if (result.status === 'approval_required') {
        // The original preflight never dispatched. A later committed receipt
        // for the exact same call closes it without replaying the effect.
        if (!resolvedCalls.has(call)) return null;
      } else if (result.status === 'ok' || result.status === 'error') resolvedCalls.add(call);
      else return null;
    }
    if (results.some(result => result.status !== 'approval_required'))
      completed.push(intent.operationKey);
  }
  return completed.reverse().slice(-24);
}

export function completedRoutingHandoff(snapshot: RunSnapshot, plan: ContextPlanningResult,
  digest: (value: unknown) => string): RoutingTakeoverState | null {
  const state = snapshot.executionRoutingTakeover, pending = state?.pending;
  if (!pending || plan.action !== 'ready'
    || pending.goalRevision !== snapshot.goalRevision || pending.workspaceRevision !== snapshot.workspaceRevision) return null;
  const checkedReturn = returningWithinRun(snapshot)
    && plan.reason === 'routing_return_context_readmitted' && plan.admission !== null
    && !plan.state.compaction && plan.state.compactions === pending.previousCompactions;
  const history = plan.state.history;
  if (!checkedReturn && (!history?.summary?.trim() || plan.state.compactions <= pending.previousCompactions
    || history.prefixCount <= (pending.previousContext?.history?.prefixCount ?? 0)
    || history.prefixDigest !== digest(snapshot.messages.slice(0, history.prefixCount)))) return null;
  if (pending.returnToDefault) return { evaluated: state.evaluated,
    ...(state.cutoffReturnAttempted ? { cutoffReturnAttempted: true } : {}),
    ...(state.repairBudgetReturnAttempted ? { repairBudgetReturnAttempted: true } : {}) };
  if (!history || pending.limits && (!plan.admission || history.routingInputCeiling === undefined
    || plan.admission.countedInputTokens > history.routingInputCeiling
    || plan.admission.countedInputTokens + 256 > pending.limits.maxInputTokens)) return null;
  return { evaluated: state.evaluated, active: { profileId: pending.profileId, modelId: pending.modelId,
    startingWorkspaceRevision: pending.workspaceRevision,
    ...(pending.limits ? { limits: pending.limits, budgetRunId: snapshot.runId, startedModelCalls: snapshot.usage.modelCalls } : {}),
    receiptKeys: pending.receiptKeys, compactionDigest: digest(history) } };
}

export function abortRoutingCompaction(snapshot: RunSnapshot): Partial<RunSnapshot> {
  const state = snapshot.executionRoutingTakeover, pending = state?.pending;
  if (!pending) return {};
  const userPaused = snapshot.phase === 'paused' && snapshot.resumePhase === 'compacting' && snapshot.reason === null;
  const paused = userPaused || pending.previousPhase === 'paused';
  const finalizing = !userPaused && pending.previousPhase === 'finalizing';
  return { pendingIntent: null, executionRoutingTakeover: { evaluated: state.evaluated, ...(state.active ? { active: state.active } : {}),
      ...(state.cutoffReturnAttempted ? { cutoffReturnAttempted: true } : {}),
      ...(state.repairBudgetReturnAttempted ? { repairBudgetReturnAttempted: true } : {}) },
    phase: paused ? 'paused' : finalizing ? 'finalizing' : 'preparing_context', resumePhase: paused ? 'preparing_context' : null,
    reason: userPaused ? snapshot.reason : paused ? 'output_budget_exhausted' : finalizing ? 'repeated_verification_failure' : null,
    outcome: finalizing ? pending.previousOutcome ?? 'unverified' : null,
    preparedContext: null, contextState: pending.previousContext,
    context: { ...snapshot.context, preparedCursor: null }, retryNotBefore: 0 };
}
