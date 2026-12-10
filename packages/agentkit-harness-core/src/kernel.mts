import { balancedInputRecovery, balancedRepairToolChoice, confirmedBalancedInputRecovery } from './balanced-input-recovery.mjs';
import { recoveryViewPending } from './response-continuation.mjs';
import { NativePolicyRegistry } from './policy-registry.mjs';
import type { NativePolicyModule } from './policy-registry.mjs';
import { emptyUsage, terminal } from './contracts.mjs';
import type { CommitBatch, EffectIntent, EffectReceipt, Lease, Message, ModelRequest, ModelResult, ModelStreamEvent, ModelStreamRecord, NativePorts, ObjectValue, PortContext,
  RunCommand, RunConfiguration, RunDrivingState, RunIdentity, RunScope, RunSnapshot, RunStore, ToolCall, ToolDefinition, ToolResult, VerificationReport, WorkspaceObservation,
  HookInvocation, HookInvocationResult, ContextPlanningResult } from './contracts.mjs';
import { initialSnapshot } from './configuration.mjs';
import { discoveryAfterCleanup } from './tool-discovery.mjs';
import { executeArtifactTool, governArtifactResult, isArtifactTool, RUNTIME_ARTIFACT_POLICY } from './artifact-runtime.mjs';
import { coordinatorResponseFacts, isCoordinatorResponse, COORDINATOR_RESPONSE_POLICY } from './coordinator-response.mjs';
import { runnableCommands } from './store.mjs';
import { NativeError, isNativeError, canonical, copy, invariant, runKey } from './values.mjs';
import { executeTimedTool } from './tool-execution.mjs';
import { executeKernelTool, kernelToolPolicy } from './kernel-tool-staging.mjs';
import type { ToolDispatchProof, ToolFailureObservation } from './tool-execution.mjs';
import { reduceCommand, transition } from './transitions.mjs';
import { addUsage, scopedInitialEditAfterCutoff, focusedReceiptRepair, initialPlanMessages, initialPlanPending, modelToolCatalog, modelRoom, objectValue, plan, reduceModel, scopedActionRetry, toolRoom,
  recoveredEditRequired, reduceTools, retainRejectedRepairRead, scopedDraftEditPath, settle, validateModelResult, verifiedCutoffRepairToolChoice } from './machine.mjs';
import { browserTaskMessages } from './task-policy.mjs';
import { normalizeToolIdentities, projectSessionHistory } from './history.mjs';
import { prepareSourceReadQuote, sourceReadBudgetFor, SOURCE_READ_POLICY } from './source-read-budget.mjs';
import { quoteArtifactRequestCapacity, quoteSingleArtifactReadAdmission, selectArtifactRequestResults } from './artifact-request-capacity.mjs';
import { boundWorkspaceReceiptDelivery, canRequestReasoningRepair, workspaceAcceptanceCommand, shouldReviewReasoningRepair, reduceVerification, sealCandidate, candidateWorkspaceContinuity, deadlineAcceptanceReason, handoffToDeadlineAcceptance, observeAcceptanceTiming, observeAcceptanceTimeout, workspaceRepairTarget } from './verification.mjs';
import { acceptanceReceiptToReuse, acceptanceReuseCommand, boundedAcceptanceRun, sameAcceptanceWorkspace } from './acceptance-receipt-reuse.mjs';
import { redactDiagnosticText } from './error-presentation.mjs';
import { modelRoutingEvidence, routingTakeoverEvidence, verificationRoutingEvidence } from './execution-routing-evidence.mjs';
import { currentPendingRepairAdvice, MAX_ADVISOR_FIRST_ADVICE_MS, routingAdvisorChecks, routingAdvisorHasStalled, routingAdvisorInferenceStalled, routingAdvisorSubject, routingConsultationEvidence } from './execution-routing-advisor.mjs';
import type { RoutingAdvisorEvidence, RoutingAdvisorPort } from './execution-routing-advisor.mjs';
import { abortRoutingCompaction, admitRoutingLimits, canRouteTakeover, completedRoutingHandoff, grantRoutingRepair, hasRoutingDeliveryTime, requestCutoffReturn,
  actionWindowNotePending, retryAfterActionWindow, routingActionWindowNote, routingCutReasoning, boundedInputCount, returningWithinRun, routingConfiguration, routingHandoffNote, routingRateLimit, routingTakeoverIncident, takeoverFirstActionMs, takeoverReceiptKeys } from './execution-routing-takeover.mjs';
import type { RoutingTakeoverPort } from './execution-routing-takeover.mjs';
import { returnToolErrorRecovery } from './tool-error-recovery.mjs';
import { workspaceObservationSubject } from './workspace-subject.mjs';
import { effectiveRunConfiguration } from './task-contract.mjs';
import { prepareToolReceipt, reduceToolReceipt, toolReceiptRequest, waitingToolReceipt } from './tool-receipt.mjs';
import { prepareWorkspaceRepair, reduceWorkspaceRepair, workspaceRepairRequest } from './workspace-repair.mjs';
import { recoverClaimed, safeReadRecoveryCalls } from './recovery.mjs';
import { observedEffectFailure } from './effect-diagnostics.mjs';
import { toolInputRejection } from './tool-input.mjs';
import { contextSourceDigest, modelContextMessages, validateContextMessages } from './context-view.mjs';
import { retainedTakeoverSource, returnedToDefault } from './context-source-reuse.mjs';
import { assertHookFeedbackRetained, deniedByHook, reduceHook, stagePostHooks } from './hook-runtime.mjs';
import { hookBytes, hookResult } from './hook-contract.mjs';
import { contextSummaryProfile, fitContextOutputTokens, planNativeContext, reduceContextModel } from './context-planning.mjs';
import type { ContextCounters } from './context-planning.mjs';
import { collectContextContributions, contextSourceUnavailable, expiredHostContribution } from './context-contributions.mjs';
import { validateInstructionScopes } from './instruction-scopes.mjs';
import { refreshContextSources } from './context-source-refresh.mjs';
import { outputRestartPayload, reasoningStallRetryTokens, reasoningWindowRoute } from './output-recovery.mjs';
import { fullBudgetOutputRecovery, responseContinuationPending } from './response-continuation.mjs';
import { reduceTurnInput } from './turn-input.mjs';
import { modelStreamCapture } from './model-stream.mjs';
import { browserRecoveryTransition } from './browser-runtime.mjs';
import { validateBrowserSessionRef } from './browser-contract.mjs';
import type { BrowserRecovery } from './browser-contract.mjs';
import { commandObservations, commandProbe, stageCommandObservations, unavailableCommands } from './background-runtime.mjs';
import { assertGuidanceRetained, guidanceCanInterruptModel, guidanceReason } from './guidance.mjs';
import { BACKGROUND_COMMAND_CONTRACT } from './background-contract.mjs';
import { admittedToolBudget } from './child-budget.mjs';
import { admitChildPromotion, childLifecycleRequest, childReadyProbe, childUsageFacts, isChildCleanup, reduceChildLifecycle, stageChildReady, stageUnavailableChildReadiness, unsettledChildren } from './child-runtime.mjs';
import type { ChildLifecycleResult, ChildTaskControlState } from './child-contract.mjs';
import { childControlDelivery } from './child-control.mjs';
import type { BackgroundCommandObservation, BackgroundCommandRequest } from './background-contract.mjs';
import { toolResourceUsageFacts, unknownToolResourceUsageFacts } from './tool-resource-usage.mjs';
import { deliverySummaryAllowed, deliveryTaskMessages, reasoningRecoveryReserve, wallBudgetStop, workspaceRepairCanUseReserve, workspaceRepairInDeliveryWindow } from './deadline-delivery.mjs';

export interface RunTiming {
  runId: string;
  stage: 'state_read' | 'plan' | 'claim' | 'commit' | 'effect' | 'retry_wait' | 'tool_preflight' | 'tool_execution';
  durationMs: number;
  effect?: EffectIntent['kind'];
}

export interface KernelOptions {
  policyModules?: readonly NativePolicyModule[];
  store: RunStore; ports: NativePorts; owner: string;
  digest: (value: unknown) => string;
  now?: () => number; monotonicNow?: () => number; random?: () => number;
  onStream?: (identity: PortContext, event: ModelStreamEvent, record: ModelStreamRecord) => void;
  /** Await durable event delivery before dispatching another effect. Failure leaves the ledger resumable. */
  onCheckpoint?: (snapshot: RunSnapshot) => Promise<void>;
  onTiming?: (timing: RunTiming) => void;
  routingAdvisor?: RoutingAdvisorPort;
  routingTakeover?: RoutingTakeoverPort;
  yieldToHost?: () => Promise<void>;
}
type PendingRoutingConsultation = {
  id: string;
  evidence: Pick<RoutingAdvisorEvidence, 'goalRevision' | 'workspaceRevision' | 'fingerprint'>;
  revalidationDigest?: string;
  controller: AbortController;
  firstAdvice?: { deadline: number; messageStart: number; modelCalls: number; toolCalls: number; beforeStalledRepair: boolean; waited?: true };
  waitingForAdvice?: true;
  result?: Awaited<ReturnType<RoutingAdvisorPort['consult']>> | null;
};

/** Durable, single-owner driver. Host ports receive no writable ledger capability. */
export class NativeKernel {
  readonly store: RunStore;
  private readonly policies: NativePolicyRegistry;
  private readonly ports: NativePorts;
  private readonly owner: string;
  private readonly digest: KernelOptions['digest'];
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly random: () => number;
  private readonly onStream: NonNullable<KernelOptions['onStream']>;
  private readonly onCheckpoint: KernelOptions['onCheckpoint'];
  private readonly onTiming: KernelOptions['onTiming'];
  private readonly routingAdvisor: KernelOptions['routingAdvisor'];
  private readonly routingTakeover: KernelOptions['routingTakeover'];
  private readonly yieldToHost: NonNullable<KernelOptions['yieldToHost']>;
  private readonly active = new Map<string, AbortController>();
  private readonly modelGuidanceInterrupts = new Map<string, (commands: RunCommand[]) => void>();
  private readonly retryWaiters = new Map<string, () => void>();
  private readonly clockAnchors = new Map<string, number>();
  private readonly childObservers = new Map<string, { controller: AbortController; canPause: boolean }>();
  private readonly approvalConsultations = new Map<string, PendingRoutingConsultation>();
  constructor(options: KernelOptions) {
    invariant(options.owner.trim(), 'worker_identity_missing');
    this.policies = new NativePolicyRegistry(options.policyModules);
    this.store = options.store; this.ports = options.ports; this.owner = options.owner;
    this.digest = options.digest; this.now = options.now ?? Date.now; this.random = options.random ?? Math.random;
    this.monotonicNow = options.monotonicNow ?? options.now ?? (() => performance.now());
    this.onStream = options.onStream ?? (() => {});
    this.onCheckpoint = options.onCheckpoint;
    this.onTiming = options.onTiming;
    this.routingAdvisor = options.routingAdvisor;
    this.routingTakeover = options.routingTakeover;
    this.yieldToHost = options.yieldToHost ?? (() => new Promise<void>(resolve => setTimeout(resolve, 0)));
  }
  private startTiming(runId: string, stage: RunTiming['stage'], effect?: EffectIntent['kind']): (() => void) | undefined {
    const observe = this.onTiming;
    if (!observe) return undefined;
    const started = performance.now();
    return () => {
      try { observe({ runId, stage, durationMs: performance.now() - started, ...(effect ? { effect } : {}) }); }
      catch { /* Timing observers cannot influence a Run. */ }
    };
  }
  start(identity: RunIdentity, configuration: RunConfiguration,
    options: { expectedParentRunId?: string | null } = {}): RunSnapshot {
    invariant(!configuration.coordinatorResponsePolicy || configuration.childOwnerBinding, 'coordinator_response_parent_unavailable');
    this.policies.bindings(configuration);
    const configDigest = this.digest(configuration);
    let existing: RunSnapshot | null = null;
    try { existing = this.store.load(identity.scope, identity.runId).snapshot; }
    catch (error) { if (!(isNativeError(error) && error.code === 'run_not_found')) throw error; }
    if (existing) {
      invariant(identity.parentRunId === null || identity.parentRunId === existing.parentRunId, 'session_head_conflict');
      return this.store.create(configuration, initialSnapshot({ ...identity, parentRunId: existing.parentRunId }, configuration, configDigest));
    }
    const head = this.store.sessionHead(identity.scope, identity.sessionId);
    if (Object.hasOwn(options, 'expectedParentRunId')) {
      invariant((head?.runId ?? null) === options.expectedParentRunId, 'session_head_conflict');
    }
    invariant(!head || terminal(head.phase), 'session_already_active');
    invariant(identity.parentRunId === null || identity.parentRunId === head?.runId, 'session_head_conflict');
    const parent = head ? this.store.load(identity.scope, head.runId) : null;
    const rewind = configuration.conversationRewind;
    invariant(!rewind || head && rewind.expectedHeadRunId === head.runId
      && rewind.generation > (head.conversationBranch?.generation ?? 0), 'conversation_rewind_head_conflict');
    invariant(!parent || configuration.conversationSeed === undefined || rewind, 'conversation_seed_requires_new_session');
    invariant(!rewind?.retainedBackgroundCommands?.some(row => !head?.backgroundCommands.some(original => canonical(original) === canonical(row))),
      'conversation_rewind_command_not_owned');
    const initial = initialSnapshot({ ...identity, parentRunId: head?.runId ?? null }, configuration, configDigest);
    const inherited = rewind ? null : parent;
    const branch = rewind ? { commandId: rewind.commandId, generation: rewind.generation } : head?.conversationBranch;
    if (branch) initial.conversationBranch = copy(branch);
    if (initial.planMode && inherited?.snapshot.planMode) initial.planMode = { ...copy(inherited.snapshot.planMode),
      active: initial.planMode.active, revision: inherited.snapshot.planMode.revision + (initial.planMode.active === inherited.snapshot.planMode.active ? 0 : 1) };
    if (initial.planMode && !configuration.contextPolicy) initial.messages.push({ role: 'user', kind: 'plan_mode',
      content: canonical({ authority: 'host_record', planMode: initial.planMode, instructions: this.policies.forRun(configuration).planning.planModeGuidance(initial, configuration) }) });
    if (initial.todos && inherited?.snapshot.todos) {
      initial.todos = copy(inherited.snapshot.todos);
      if (initial.todos.revision > 0 && !configuration.contextPolicy) initial.messages.splice(1, 0, { role: 'user', kind: 'todo_state',
        content: canonical({ authority: 'session_task_state', todos: initial.todos.items, revision: initial.todos.revision }) });
    }
    if (initial.toolDiscovery && inherited?.snapshot.toolDiscovery) {
      const names = inherited.snapshot.toolDiscovery.discovered.filter(name => configuration.tools.some(tool => tool.name === name && tool.discovery)
        && (configuration.contract.allowedToolNames === null || configuration.contract.allowedToolNames.includes(name)));
      initial.toolDiscovery = { discovered: names, promoted: [...names] };
    }
    const scopes = inherited?.snapshot.context.instructionScopes;
    if (scopes && typeof scopes === 'object' && !Array.isArray(scopes)
      && configuration.contextSources.some(source => source.instructionPolicy === 'current-files/v1'
        && source.sourceId === scopes.sourceId && source.bindingDigest === scopes.bindingDigest))
      initial.context.instructionScopes = validateInstructionScopes(scopes, configuration);
    const previousRoute = inherited?.snapshot.executionRoutingTakeover?.active;
    const history = projectSessionHistory(inherited, configuration, this.digest);
    if (previousRoute) for (const message of history) {
      delete message.providerReplay;
      delete message.replayToolIds;
      delete message.providerReplayProjection;
    }
    const snapshot: RunSnapshot = { ...initial,
      messages: [...initial.messages.filter(message => message.role === 'system'), ...history,
        ...initial.messages.filter(message => message.role !== 'system')],
      workspaceRevision: head?.workspaceRevision ?? null,
      workspaceModifiedPaths: copy(head?.workspaceModifiedPaths ?? []), artifactRefs: copy(inherited?.snapshot.artifactRefs ?? []),
      backgroundCommands: copy(rewind ? rewind.retainedBackgroundCommands ?? [] : inherited?.snapshot.backgroundCommands ?? []),
    };
    if (previousRoute && this.routingTakeover?.returnsToDefault?.()) {
      // The first request after a completed takeover still has the old
      // writer. A new user turn is enough to try returning to default, but
      // only after that writer has compacted the inherited ledger.
      snapshot.executionRoutingTakeover = { evaluated: '', returnRequested: true, active: copy(previousRoute) };
    }
    return this.store.create(configuration, snapshot);
  }
  attach(scope: RunScope, runId: string, configuration?: RunConfiguration): RunSnapshot {
    const record = this.store.load(scope, runId);
    invariant(!configuration || this.digest(configuration) === record.snapshot.configDigest, 'configuration_mismatch');
    invariant(this.digest(record.configuration) === record.snapshot.configDigest, 'stored_configuration_mismatch');
    this.policies.bindings(effectiveRunConfiguration(record.snapshot, record.configuration, this.digest));
    return record.snapshot;
  }
  submit(scope: RunScope, runId: string, command: RunCommand) {
    const result = this.store.enqueue(scope, runId, command);
    const key = runKey(scope, runId);
    if (result.status === 'accepted') this.retryWaiters.get(key)?.();
    if (result.status !== 'rejected' && ['cancel', 'policy_revoked'].includes(command.kind)) {
      this.active.get(key)?.abort(new NativeError('command_interrupt'));
    }
    if (result.status === 'accepted' && ['pause', 'promote_child', 'message_child', 'cancel_child', 'resume_child'].includes(command.kind)) {
      const observer = this.childObservers.get(runKey(scope, runId));
      if (observer && (command.kind !== 'pause' || observer.canPause)) observer.controller.abort(
        new NativeError(command.kind === 'pause' ? 'child_observation_paused' : 'child_observation_promoted'));
    }
    return result;
  }
  submitGuidanceBatch(scope: RunScope, runId: string, commands: RunCommand[]) {
    invariant(this.store.enqueueBatch && commands.every(command => command.kind === 'guide'), 'invalid_guidance_batch');
    const receipts = this.store.enqueueBatch(scope, runId, commands);
    const accepted = commands.filter((_, index) => receipts[index]?.status === 'accepted');
    if (accepted.length) {
      const key = runKey(scope, runId);
      this.retryWaiters.get(key)?.();
      this.modelGuidanceInterrupts.get(key)?.(accepted);
    }
    return receipts;
  }
  reconcileTool(scope: RunScope, runId: string, originalOperationKey: string, commandId: string) {
    return this.submit(scope, runId, { commandId, kind: 'reconcile_tool', payload: { originalOperationKey } });
  }
  childTasks(scope: RunScope, runId: string): ChildTaskControlState[] {
    const record = this.store.load(scope, runId);
    invariant(record.configuration.childLifecyclePolicy === 'owned-background/v2' && this.ports.children?.tasks, 'child_controls_unavailable');
    return this.childTaskStates(record.snapshot);
  }
  promoteChild(scope: RunScope, runId: string, childRunId: string, commandId: string) {
    invariant(this.store.load(scope, runId).configuration.childPromotionPolicy === 'owned-child-promotion/v1', 'child_promotion_unavailable');
    return this.submit(scope, runId, { commandId, kind: 'promote_child', payload: { childRunId } });
  }
  sendChildInput(scope: RunScope, runId: string, childRunId: string, text: string, expectedGoalRevision: number, commandId: string) {
    return this.submitChildControl(scope, runId, { commandId, kind: 'message_child', payload: { childRunId, text, expectedGoalRevision } });
  }
  cancelChild(scope: RunScope, runId: string, childRunId: string, commandId: string) {
    return this.submitChildControl(scope, runId, { commandId, kind: 'cancel_child', payload: { childRunId } });
  }
  resumeChild(scope: RunScope, runId: string, childRunId: string, commandId: string) {
    return this.submitChildControl(scope, runId, { commandId, kind: 'resume_child', payload: { childRunId } });
  }
  private submitChildControl(scope: RunScope, runId: string, command: RunCommand) {
    const record = this.store.load(scope, runId), send = command.kind === 'message_child';
    // Stable retries retain the original target, even after it becomes terminal.
    if (record.commands.some(row => row.command.commandId === command.commandId)) return this.submit(scope, runId, command);
    invariant(record.configuration.childLifecyclePolicy === 'owned-background/v2' && this.ports.children?.controlTarget
      && this.ports.children.wakeControl && (!send || record.configuration.childInputPolicy === 'owned-child-input/v1'), 'child_controls_unavailable');
    const target = this.ports.children.controlTarget(record.snapshot, String(command.payload.childRunId));
    invariant(target, 'child_control_not_owned');
    childControlDelivery(record.snapshot, command, target);
    const task = this.childTaskStates(record.snapshot).find(task => task.childRunId === target.runId);
    invariant(task && (send ? task.canSendInput : command.kind === 'resume_child' ? task.canResume === true : task.canCancel), 'child_control_unavailable');
    return this.submit(scope, runId, command);
  }
  private childTaskStates(snapshot: RunSnapshot): ChildTaskControlState[] {
    const config = this.drivingState(snapshot.scope, snapshot.runId).configuration;
    const controls = Boolean(this.ports.children?.controlTarget && this.ports.children.wakeControl);
    return copy(this.ports.children?.tasks?.({ scope: copy(snapshot.scope), runId: snapshot.runId, sessionId: snapshot.sessionId,
      turnId: snapshot.turnId, buildId: snapshot.buildId, parentRunId: snapshot.parentRunId, taskChainId: snapshot.taskChainId }) ?? [])
      .map(task => ({ ...task, canCancel: task.canCancel && controls,
        ...(task.canResume === undefined ? {} : { canResume: task.canResume && controls }),
        canSendInput: task.canSendInput && controls && config.childInputPolicy === 'owned-child-input/v1' }));
  }
  private async consumeChildControl(snapshot: RunSnapshot, config: RunConfiguration, command: RunCommand, lease: Lease): Promise<void> {
    const port = this.ports.children, id = String(command.payload.childRunId), send = command.kind === 'message_child';
    let batch: CommitBatch;
    try {
      invariant(config.childLifecyclePolicy === 'owned-background/v2' && port?.controlTarget && port.wakeControl
        && (!send || config.childInputPolicy === 'owned-child-input/v1'), 'child_controls_unavailable');
      const target = port.controlTarget(snapshot, id);
      invariant(target, 'child_control_not_owned');
      const delivery = childControlDelivery(snapshot, command, target), changes: Partial<RunSnapshot> = { childLifecycleCursor: null };
      const facts: { kind: string; payload: ObjectValue }[] = [{ kind: send ? 'child.input_queued'
        : command.kind === 'resume_child' ? 'child.resume_requested' : 'child.cancel_requested',
        payload: { childRunId: id, commandId: command.commandId } }];
      if (['resume_child', 'cancel_child'].includes(command.kind) && snapshot.phase === 'paused' && snapshot.reason === 'child_paused') {
        Object.assign(changes, { phase: snapshot.resumePhase ?? 'preparing_context', resumePhase: null, reason: null });
      }
      if (command.kind === 'cancel_child' && snapshot.childApproval?.childRunId === id) {
        facts.push({ kind: 'approval.resolved', payload: { interactionId: snapshot.pendingInteraction?.interactionId ?? '',
          callId: snapshot.childApproval.toolCall.callId, decision: 'canceled', reason: 'child_cancel_requested' } });
        Object.assign(changes, { childApproval: null, pendingInteraction: null, interaction: null,
          ...(snapshot.phase === 'awaiting_interaction' ? { phase: snapshot.resumePhase ?? 'preparing_context', resumePhase: null }
            : snapshot.phase === 'paused' && snapshot.resumePhase === 'awaiting_interaction' ? { resumePhase: 'preparing_context' } : {}) });
      }
      facts.push({ kind: 'command.applied', payload: { kind: command.kind, commandId: command.commandId, reason: 'queued' } });
      batch = { ...transition(snapshot, changes, facts, { commandId: command.commandId, requireNoPendingCommands: false }), childControlDelivery: delivery };
      this.commit(snapshot, lease, batch);
    } catch (error) {
      const code = isNativeError(error) ? error.code : '';
      if (!['child_controls_unavailable', 'child_control_not_owned', 'invalid_child_control', 'child_control_unavailable',
        'child_control_origin_changed', 'child_control_delivery_changed', 'child_control_result_unknown',
        'parent_control_preempts_child_control', 'child_control_preempts_input', 'stale_child_goal_revision'].includes(code)) throw error;
      this.commit(snapshot, lease, transition(snapshot, {}, [{ kind: 'command.applied', payload: {
        kind: command.kind, commandId: command.commandId, reason: code } }], { commandId: command.commandId, requireNoPendingCommands: false }));
      return;
    }
    // The child inbox is already durable. A failed wake leaves it for the
    // original owner's ordinary recovery/collection path; never re-enqueue it.
    await port!.wakeControl!(this.drivingState(snapshot.scope, snapshot.runId).snapshot, batch.childControlDelivery!);
  }
  private drivingState(scope: RunScope, runId: string): RunDrivingState {
    const stopTiming = this.startTiming(runId, 'state_read');
    try {
      if (this.store.drivingState) return this.store.drivingState(scope, runId);
      const record = this.store.load(scope, runId);
      return { configuration: record.configuration, snapshot: record.snapshot, lease: record.lease, fence: record.fence,
        pendingIntent: record.intents.find(item => item.operationKey === record.snapshot.pendingIntent) ?? null,
        pendingCommands: record.commands.filter(row => !row.consumed).map(row => row.command) };
    } finally { stopTiming?.(); }
  }
  private drivingCommands(state: RunDrivingState): RunCommand[] {
    return runnableCommands({ configuration: state.configuration, snapshot: state.snapshot,
      commands: state.pendingCommands.map(command => ({ command, consumed: false })) }, state.pendingIntent);
  }
  private startupPromotion(snapshot: RunSnapshot, config: RunConfiguration, results: ToolResult[], changes: Partial<RunSnapshot>) {
    if (results.length !== 1 || results[0]?.childBudgetSettlement
      || results[0]?.childBudgetReservation?.deliveryMode !== 'foreground') return null;
    const command = this.drivingCommands(this.drivingState(snapshot.scope, snapshot.runId))[0];
    if (command?.kind !== 'promote_child') return null;
    const promotion = admitChildPromotion({ ...snapshot, ...changes }, config, command, this.childTaskStates(snapshot));
    return promotion.reason === 'applied' ? { ...promotion, commandId: command.commandId } : null;
  }
  async runUntilIdle(scope: RunScope, runId: string, { signal, detachSignal, waitForRetry = true }: {
    signal?: AbortSignal; detachSignal?: AbortSignal; waitForRetry?: boolean;
  } = {}): Promise<RunSnapshot> {
    detachSignal?.throwIfAborted();
    const initial = this.drivingState(scope, runId);
    invariant(this.digest(initial.configuration) === initial.snapshot.configDigest, 'stored_configuration_mismatch');
    this.policies.bindings(effectiveRunConfiguration(initial.snapshot, initial.configuration, this.digest));
    if (terminal(initial.snapshot.phase)) {
      await this.onCheckpoint?.(copy(initial.snapshot));
      return initial.snapshot;
    }
    const key = runKey(scope, runId);
    invariant(!this.active.has(key), 'worker_already_driving');
    let controller = new AbortController();
    this.active.set(key, controller);
    let lease: Lease;
    try { lease = this.store.acquire(scope, runId, this.owner, this.now(), initial.configuration.limits.leaseMs); }
    catch (error) { this.active.delete(key); throw error; }
    if (!['paused', 'awaiting_interaction', 'awaiting_reconciliation'].includes(initial.snapshot.phase)) this.clockAnchors.set(key, this.monotonicNow());
    const externalAbort = () => this.submit(scope, runId, { commandId: `${key}:signal-cancel`, kind: 'cancel', payload: {} });
    if (signal?.aborted) externalAbort();
    signal?.addEventListener('abort', externalAbort, { once: true });
    // Worker shutdown releases ownership without submitting a user cancel.
    // A claimed effect with no committed receipt follows normal lease recovery.
    const detach = () => controller.abort(new NativeError('worker_detached'));
    detachSignal?.addEventListener('abort', detach, { once: true });
    if (detachSignal?.aborted) detach();
    let leaseError: unknown;
    const heartbeat = setInterval(() => {
      try {
        lease = this.store.renew(scope, runId, lease, this.now(), initial.configuration.limits.leaseMs);
        const commands = this.store.pendingCommands?.(scope, runId)
          ?? runnableCommands(this.store.load(scope, runId));
        if (commands.some(command => ['cancel', 'policy_revoked'].includes(command.kind)))
          controller.abort(new NativeError('command_interrupt'));
      } catch (error) { leaseError = error; controller.abort(new NativeError('lease_lost')); }
    }, Math.max(10, Math.floor(initial.configuration.limits.leaseMs / 3)));
    let deliveredRevision = -1;
    const heldConsultation = this.approvalConsultations.get(key);
    const advisory: { pending?: PendingRoutingConsultation } = heldConsultation ? { pending: heldConsultation } : {};
    this.approvalConsultations.delete(key);
    let awaitingApproval = false;
    let recoveredChildControls = false;
    const wokenChildControls = new Set<string>();
    let browserChecked = !(initial.snapshot.browserSessionRefs?.length || initial.snapshot.lastBrowserObservation);
    try {
      while (true) {
        // Immediate ports and synchronous storage can otherwise form an
        // unbounded microtask chain that starves lease renewal and cancellation.
        await this.yieldToHost();
        detachSignal?.throwIfAborted();
        if (leaseError) throw leaseError;
        if (this.onCheckpoint) {
          const checkpoint = (this.store.authority?.(scope, runId) ?? this.store.load(scope, runId)).snapshot;
          if (checkpoint.revision !== deliveredRevision) {
            await this.onCheckpoint(copy(checkpoint));
            deliveredRevision = checkpoint.revision;
          }
          if (leaseError) throw leaseError;
        }
        const record = this.drivingState(scope, runId), snapshot = record.snapshot;
        const admittedConfiguration = effectiveRunConfiguration(snapshot, record.configuration, this.digest);
        let config = routingConfiguration(snapshot, admittedConfiguration);
        if (config.limits.deadlineAt !== undefined) {
          // Translate the durable clock deadline to the driver's active-time
          // budget again after every pause, reconnect or lease transfer.
          const remaining = Math.max(0, config.limits.deadlineAt - this.now());
          const maxWallMs = Math.min(config.limits.maxWallMs ?? Infinity, this.elapsed(snapshot) + remaining);
          config = { ...config, limits: { ...config.limits, maxWallMs } };
        }
        this.policies.bindings(config);
        if (terminal(snapshot.phase)) return snapshot;
        const commands = this.drivingCommands(record);
        const command = commands[0];
        if (command) {
          if (command.kind === 'reconcile_tool' || command.kind === 'repair_workspace') {
            this.commit(snapshot, lease, command.kind === 'repair_workspace'
              ? prepareWorkspaceRepair(this.store.load(scope, runId), command)
              : prepareToolReceipt(this.store.load(scope, runId), command));
            continue;
          }
          if (['message_child', 'cancel_child', 'resume_child'].includes(command.kind)) {
            await this.consumeChildControl(snapshot, config, command, lease);
            wokenChildControls.add(command.commandId);
            continue;
          }
          const intent = record.pendingIntent;
          // A lost claim must be classified before steering can invalidate any
          // request. An undispatched intent can instead be retired definitively.
          if (intent?.status === 'running' && (command.kind === 'steer'
            || command.kind === 'guide' && (command.payload.expectedGoalRevision === undefined || command.payload.expectedGoalRevision === snapshot.goalRevision)
            || ['cancel', 'policy_revoked'].includes(command.kind) && config.childLifecyclePolicy === 'owned-background/v2' && unsettledChildren(snapshot).length)) {
            this.commit(snapshot, lease, await this.recoverEffect(snapshot, config, intent));
            continue;
          }
          const retryReceiptRepair = command.kind === 'resume' && snapshot.reason === 'delivery_repair_budget_exhausted'
            && snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId;
          const reduced = reduceCommand(snapshot, command, intent, { configuration: config, digest: this.digest,
            ...(retryReceiptRepair ? { routingRepair: grantRoutingRepair(snapshot, admittedConfiguration,
              config.limits.maxWallMs === null ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot), true) ?? null } : {}),
            ...(command.kind === 'promote_child' ? { childTasks: this.childTaskStates(snapshot) } : {}) });
          this.commit(snapshot, lease, reduced);
          if (reduced.snapshot.childTerminalPhase && controller.signal.aborted) {
            controller = new AbortController(); this.active.set(key, controller);
          }
          continue;
        }
        if (this.settleRoutingAdvisor(snapshot, lease, advisory)) continue;
        if (!recoveredChildControls) {
          recoveredChildControls = true;
          // The pair transaction may have committed immediately before a
          // process died, leaving a paused child with an existing resume inbox
          // entry but no wake. Recover notification, never re-enqueue a command
          // or infer permission from a child's phase. The owner authenticates
          // the exact inbox entry before it can drive the original child.
          const children = this.ports.children;
          if (config.childLifecyclePolicy === 'owned-background/v2' && snapshot.childRunIds.length
            && snapshot.phase !== 'finalizing' && !snapshot.childTerminalPhase
            && children?.controlTarget && children.wakeControl) {
            const saved = this.store.load(scope, runId);
            const delivered = new Set(saved.events.filter(event => event.kind === 'child.resume_requested')
              .map(event => event.payload.commandId));
            for (const row of saved.commands) if (row.consumed && row.command.kind === 'resume_child'
              && delivered.has(row.command.commandId) && !wokenChildControls.has(row.command.commandId)) {
              const target = children.controlTarget(snapshot, String(row.command.payload.childRunId));
              if (target) await children.wakeControl(snapshot, childControlDelivery(snapshot, row.command, target));
            }
            if (controller.signal.aborted || this.drivingCommands(this.drivingState(scope, runId)).length) continue;
          }
        }
        if (!browserChecked) {
          const pending = record.pendingIntent;
          // Resource loss must not conceal an already claimed effect. Classify
          // its uncertainty before any continuity report can stop the run.
          if (pending?.status === 'running') {
            this.commit(snapshot, lease, await this.recoverEffect(snapshot, config, pending));
            continue;
          }
          const probeStarted = this.monotonicNow();
          const reports = await this.inspectBrowserResources(snapshot, config, controller.signal);
          if (leaseError) throw leaseError;
          if (controller.signal.aborted || this.drivingCommands(this.drivingState(scope, runId)).length) continue;
          const batch = browserRecoveryTransition(snapshot, reports, pending, Math.max(0, this.monotonicNow() - probeStarted));
          browserChecked = true;
          if (batch) {
            try { this.commit(snapshot, lease, batch); }
            catch (error) {
              if (isNativeError(error) && error.code === 'pending_command_conflict') { browserChecked = false; continue; }
              throw error;
            }
            continue;
          }
        }
        const route = snapshot.executionRoutingTakeover;
        const repairBudgetReturn = route?.active?.budgetRunId === runId && !!route.active.limits
          && snapshot.phase === 'paused' && snapshot.reason === 'delivery_repair_budget_exhausted'
          && !route.cutoffReturnAttempted && !route.repairBudgetReturnAttempted
          && this.routingTakeover?.returnsToDefault?.() === true && this.routingTakeover.enabled?.(runId) !== false
          && modelRoom(snapshot, config) <= 0 && canRequestReasoningRepair(snapshot, config, config.tools)
          && toolRoom(snapshot, config) >= 2 && (config.limits.maxWallMs === null
            || route.active.limits.firstActionMs !== undefined && route.active.limits.deliveryReserveMs !== undefined
              && hasRoutingDeliveryTime(route.active.limits, config.limits.maxWallMs - this.elapsed(snapshot)));
        if (route?.active && (repairBudgetReturn || route.returnRequested && snapshot.phase === 'preparing_context') && !route.pending
          && !snapshot.pendingIntent && !snapshot.pendingInteraction && !snapshot.pendingTools.length
          && !snapshot.toolReconciliation && !snapshot.contextState?.compaction
          && snapshot.workspaceRevision && config.contextPolicy?.enabled
          // A return continues the Run with the original model, so its room is the Run's own and not
          // the allowance the takeover model has left.
          && modelRoom(snapshot, admittedConfiguration) >= 2
          && !snapshot.backgroundCommands.some(command => !command.notified) && !unsettledChildren(snapshot).length) {
          const sameRun = repairBudgetReturn || route.cutoffReturnAttempted;
          const sourceRun = sameRun ? runId : snapshot.parentRunId;
          const returnAvailable = !route.cutoffReturnAttempted
            || this.routingTakeover?.returnsAfterCutoff?.() === true && this.routingTakeover.enabled?.(runId) !== false
              && canRequestReasoningRepair(snapshot, config, config.tools)
              && hasRoutingDeliveryTime(route.active.limits, config.limits.maxWallMs === null
                ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot));
          const receiptKeys = returnAvailable && sourceRun ? takeoverReceiptKeys(this.store.load(scope, sourceRun)) : null;
          const pending = receiptKeys ? { ...route.active, returnToDefault: true as const, receiptKeys,
            ...(sameRun ? { startedModelCalls: snapshot.usage.modelCalls } : {}),
            workspaceRevision: snapshot.workspaceRevision, goalRevision: snapshot.goalRevision,
            previousCompactions: snapshot.contextState?.compactions ?? 0, previousContext: snapshot.contextState,
            previousPhase: 'preparing_context' as const } : null;
          if (repairBudgetReturn && !pending) return snapshot;
          const { returnRequested: _request, ...retainedRoute } = route;
          const repairPath = pending && config.hostVerification?.workspaceScopePath;
          const repairRead = repairPath && retainedTakeoverSource(snapshot, snapshot.messages, repairPath, this.digest);
          const batch = transition(snapshot, {
            executionRoutingTakeover: { ...retainedRoute, ...(pending ? { pending } : {}),
              ...(repairBudgetReturn ? { repairBudgetReturnAttempted: true as const } : {}) },
            ...(pending ? { phase: 'compacting', preparedContext: null,
              ...(repairBudgetReturn ? { resumePhase: null, reason: null } : {}),
              context: { ...snapshot.context, preparedCursor: null,
                ...(sameRun ? { reasoningRepairGoalRevision: snapshot.goalRevision } : {}),
                ...(repairRead ? { returnedRepairSource: { path: repairPath, callId: repairRead, goalRevision: snapshot.goalRevision,
                  workspaceRevision: snapshot.workspaceRevision, modelCalls: snapshot.usage.modelCalls } } : {}) } } : {}),
          }, pending ? [{ kind: 'routing.return_compaction_started', payload: { previousModelId: route.active.modelId } }] : [],
          { requireNoPendingCommands: true });
          try { this.commit(snapshot, lease, batch); }
          catch (error) {
            if (isNativeError(error) && error.code === 'pending_command_conflict') continue;
            throw error;
          }
          continue;
        }
        if (snapshot.executionRoutingTakeover?.pending && snapshot.pendingIntent === null && snapshot.phase !== 'compacting') {
          this.commit(snapshot, lease, transition(snapshot, abortRoutingCompaction(snapshot),
            [{ kind: snapshot.executionRoutingTakeover.pending.returnToDefault ? 'routing.return_deferred' : 'routing.takeover_deferred',
              payload: { reason: 'compaction_not_committed' } }]));
          continue;
        }
        if (snapshot.phase === 'paused' && snapshot.reason === 'output_budget_exhausted'
          && this.routingTakeover && await this.considerRoutingTakeover(snapshot, config, () => lease, controller.signal)) continue;
        if (snapshot.phase === 'paused' || snapshot.phase === 'awaiting_interaction' || snapshot.phase === 'awaiting_reconciliation') {
          awaitingApproval = snapshot.phase === 'awaiting_interaction';
          return snapshot;
        }
        const wallExpired = config.limits.maxWallMs !== null && this.elapsed(snapshot) >= config.limits.maxWallMs;
        if (wallExpired && snapshot.pendingIntent === null && snapshot.phase !== 'finalizing') {
          this.commit(snapshot, lease, transition(snapshot, { phase: 'finalizing', outcome: 'budget_exhausted', reason: 'execution_budget_exhausted' },
            [{ kind: 'budget.exhausted', payload: { reason: 'wall_time_hard_limit' } }]));
          continue;
        }
        if (route?.active?.budgetRunId === snapshot.runId) {
          const repair = grantRoutingRepair(snapshot, admittedConfiguration, config.limits.maxWallMs === null
            ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot));
          if (repair) {
            this.commit(snapshot, lease, transition(snapshot, { executionRoutingTakeover: repair,
              ...(config.outputRecoveryPolicy === 'response-boundary/v9' ? { preparedContext: null,
                messages: [...snapshot.messages, { role: 'system' as const, kind: 'host_request_guidance',
                  content: 'The current workspace failed its required check. The remaining takeover calls are reserved for a concrete repair. Use the source already read and change the requested implementation. The host will check the new revision.' }] } : {}) },
              [{ kind: 'routing.repair_budget_reserved', payload: { modelCalls: repair.active!.repairModelCalls! } }]));
            continue;
          }
        }
        if (route?.active?.budgetRunId === snapshot.runId && snapshot.phase === 'preparing_context'
          && snapshot.pendingIntent === null && !snapshot.pendingTools.length
          && snapshot.usage.modelCalls === route.active.startedModelCalls
          && !hasRoutingDeliveryTime(route.active.limits, config.limits.maxWallMs === null
            ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot))) {
          this.commit(snapshot, lease, transition(snapshot, { phase: 'paused', resumePhase: 'preparing_context',
            outcome: null, reason: 'routing_delivery_time_unavailable' },
          [{ kind: 'routing.takeover_paused', payload: { reason: 'insufficient_time_to_act_and_verify' } }]));
          continue;
        }
        if (!wallExpired && snapshot.retryNotBefore > this.now()) {
          const wallRemaining = config.limits.maxWallMs === null ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot);
          const providerAttempts = snapshot.phase === 'compacting'
            ? snapshot.contextState?.compaction?.providerErrors ?? 0 : snapshot.providerErrors;
          const providerWaiting = providerAttempts > 0 || config.rateLimitRetryPolicy != null
            && (snapshot.providerRetryNotBefore ?? 0) > this.now();
          const recoveryReserve = snapshot.reasoningStallRetry && fullBudgetOutputRecovery(config)
            && snapshot.phase === 'preparing_context' && !responseContinuationPending(snapshot, config)
            ? reasoningRecoveryReserve(snapshot, config) : 0;
          if (config.providerRecoveryPolicy === 'provider-recovery/v3' && providerWaiting
            && snapshot.pendingIntent === null && snapshot.retryNotBefore - this.now() >= wallRemaining - recoveryReserve) {
            this.commit(snapshot, lease, transition(snapshot, { phase: 'paused', resumePhase: snapshot.phase,
              reason: 'provider_unavailable', providerRetryNotBefore: snapshot.retryNotBefore },
              [{ kind: 'model.retry_exhausted', payload: { reason: 'provider_unavailable', retryAt: snapshot.retryNotBefore,
                boundary: 'wall_budget', ...(snapshot.diagnostics.lastModelFailure
                  ? { failure: snapshot.diagnostics.lastModelFailure } : {}) } }]));
            continue;
          }
          if (!waitForRetry) return snapshot;
          // Locally submitted controls wake the wait immediately. The bounded
          // poll also notices control rows enqueued by a different worker.
          const stopTiming = this.startTiming(runId, 'retry_wait');
          try {
            await this.waitForRunWake(key, Math.max(0, Math.min(500, wallRemaining, snapshot.retryNotBefore - this.now())),
              controller.signal);
          } finally { stopTiming?.(); }
          continue;
        }
        const adviceWait = advisory.pending && this.advisorJoinWait(snapshot, config, advisory.pending);
        if (adviceWait && advisory.pending?.firstAdvice) {
          const pending = advisory.pending;
          advisory.pending.firstAdvice.waited = true;
          pending.waitingForAdvice = true;
          try { await this.waitForRunWake(key, adviceWait, controller.signal); }
          finally { delete pending.waitingForAdvice; }
          continue;
        }
        if (!wallExpired && !deadlineAcceptanceReason(snapshot) && this.routingAdvisor
          && await this.considerRoutingAdvisor(snapshot, config, () => lease, controller.signal, advisory)) continue;
        if (!wallExpired && !deadlineAcceptanceReason(snapshot) && this.routingTakeover
          && await this.considerRoutingTakeover(snapshot, config, () => lease, controller.signal)) continue;
        const backgroundIntent = record.pendingIntent;
        const childProbe = childReadyProbe(snapshot, config, backgroundIntent);
        const remainingBeforeProbe = config.limits.maxWallMs === null ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot);
        const readyChildren = this.ports.children?.readyChildren;
        if (childProbe && readyChildren && remainingBeforeProbe > 0) {
          let ready: { childRunIds: string[] } | null = null;
          try {
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const timeout = AbortSignal.timeout(Math.min(1000, config.limits.effectTimeoutMs, Math.ceil(remainingBeforeProbe / 2)));
                const signal = AbortSignal.any([controller.signal, timeout]);
                ready = await withinSignal(signal, () => readyChildren.call(this.ports.children, { ...childProbe, signal }));
                break;
              } catch (error) {
                if (controller.signal.aborted || !transientChildReadinessError(error)) throw error;
              }
            }
          } catch (error) {
            if (controller.signal.aborted || this.drivingCommands(this.drivingState(scope, runId)).length) continue;
            throw error;
          }
          if (leaseError) throw leaseError;
          if (controller.signal.aborted || this.drivingCommands(this.drivingState(scope, runId)).length) continue;
          const batch = ready ? stageChildReady(snapshot, config, backgroundIntent!, childProbe, ready.childRunIds)
            : stageUnavailableChildReadiness(snapshot, config, backgroundIntent!);
          if (batch) {
            try { this.commit(snapshot, lease, batch); }
            catch (error) { if (isNativeError(error) && error.code === 'pending_command_conflict') continue; throw error; }
            continue;
          }
        }
        const backgroundRequest = commandProbe(snapshot, config, backgroundIntent);
        if (backgroundRequest) {
          const started = this.monotonicNow();
          const observations = await this.inspectBackgroundCommands(backgroundRequest, snapshot, config, controller.signal);
          if (leaseError) throw leaseError;
          if (controller.signal.aborted || this.drivingCommands(this.drivingState(scope, runId)).length) continue;
          const elapsed = Math.max(0, this.monotonicNow() - started);
          let batch: CommitBatch;
          try { batch = stageCommandObservations(snapshot, config, backgroundRequest, observations, backgroundIntent, elapsed); }
          catch { batch = stageCommandObservations(snapshot, config, backgroundRequest, unavailableCommands(backgroundRequest), backgroundIntent, elapsed); }
          try { this.commit(snapshot, lease, batch); }
          catch (error) { if (isNativeError(error) && error.code === 'pending_command_conflict') continue; throw error; }
          continue;
        }
        const refreshed = refreshContextSources(snapshot, config, backgroundIntent, lease.fence);
        if (refreshed) {
          this.commit(snapshot, lease, refreshed);
          continue;
        }
        if (snapshot.pendingIntent !== null) {
          const intent = record.pendingIntent;
          invariant(intent, 'pending_intent_missing');
          if (intent.status === 'running') {
            this.commit(snapshot, lease, await this.recoverEffect(snapshot, config, intent));
            continue;
          }
          if (config.limits.maxWallMs !== null && this.elapsed(snapshot) >= config.limits.maxWallMs
            && !isChildCleanup(snapshot, config, intent)) {
            this.commit(snapshot, lease, wallBudgetStop(snapshot, intent));
            continue;
          }
          let claimed: EffectIntent;
          const stopClaimTiming = this.startTiming(runId, 'claim', intent.kind);
          try { claimed = this.store.claim(scope, runId, lease, this.now(), intent.operationKey); }
          catch (error) { if (isNativeError(error) && error.code === 'pending_command_conflict') continue; throw error; }
          finally { stopClaimTiming?.(); }
          const claimedSnapshot = (this.store.authority?.(scope, runId) ?? this.store.load(scope, runId)).snapshot;
          const stopEffectTiming = this.startTiming(runId, 'effect', claimed.kind);
          let batch: CommitBatch;
          try { batch = await this.execute(claimedSnapshot, config, admittedConfiguration, claimed, controller.signal, lease.fence, detachSignal); }
          finally { stopEffectTiming?.(); }
          this.commit(claimedSnapshot, lease, batch);
          continue;
        }
        const stopPlanTiming = this.startTiming(runId, 'plan');
        let next: CommitBatch | null;
        try {
          const current = { ...snapshot, activeElapsedMs: this.elapsed(snapshot) };
          const workspaceAcceptance = ['preparing_context', 'verifying'].includes(snapshot.phase)
            ? this.ports.verification?.workspaceAcceptance?.(current, config) : undefined;
          next = plan(current, config, { context: !!this.ports.context, workspace: !!this.ports.workspace,
            verification: !!this.ports.verification && this.ports.verification.available?.(config) !== false,
            input: !!this.ports.input, workspaceAcceptance }, this.digest, this.policies);
        } finally { stopPlanTiming?.(); }
        if (!next) return snapshot;
        try { this.commit(snapshot, lease, next); }
        catch (error) { if (isNativeError(error) && error.code === 'pending_command_conflict') continue; throw error; }
      }
    } finally {
      // An approval yields the driver without ending the run. Retain the
      // existing host request for the next lease on this worker.
      if (awaitingApproval && advisory.pending) this.approvalConsultations.set(key, advisory.pending);
      else advisory.pending?.controller.abort();
      clearInterval(heartbeat); this.active.delete(key); this.clockAnchors.delete(key);
      signal?.removeEventListener('abort', externalAbort);
      detachSignal?.removeEventListener('abort', detach);
      try { this.store.release(scope, runId, lease); }
      catch (error) { if (!(isNativeError(error) && error.code === 'stale_fence')) throw error; }
    }
  }
  private waitForRunWake(key: string, delay: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer); signal.removeEventListener('abort', wake); this.retryWaiters.delete(key); resolve();
      };
      const timer = setTimeout(wake, delay);
      this.retryWaiters.set(key, wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }
  private async inspectBackgroundCommands(request: BackgroundCommandRequest, snapshot: RunSnapshot, config: RunConfiguration, signal: AbortSignal): Promise<unknown> {
    const remaining = config.limits.maxWallMs === null ? config.limits.effectTimeoutMs
      : Math.min(config.limits.effectTimeoutMs, Math.max(0, config.limits.maxWallMs - this.elapsed(snapshot)));
    if (remaining <= 0) return [];
    const port = this.ports.background;
    const unavailable = unavailableCommands(request);
    if (port?.contract !== BACKGROUND_COMMAND_CONTRACT) return unavailable;
    const expires = this.monotonicNow() + remaining, attempts = 3;
    const settled = new Map<string, BackgroundCommandObservation>();
    let latest = unavailable;
    for (let attempt = 0; attempt < attempts && !signal.aborted; attempt++) {
      const left = expires - this.monotonicNow();
      if (left <= 0) break;
      const timeout = new AbortController(), probeSignal = AbortSignal.any([signal, timeout.signal]);
      const timer = setTimeout(() => timeout.abort(new NativeError('background_command_probe_timeout')),
        Math.min(2_147_483_647, Math.ceil(left / (attempts - attempt))));
      let onAbort = () => {};
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(probeSignal.reason);
        if (probeSignal.aborted) onAbort(); else probeSignal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        // Re-observe the sealed request. This port cannot dispatch a command.
        const result = await Promise.race([port.observe({ ...copy(request), signal: probeSignal }), aborted]);
        probeSignal.throwIfAborted();
        latest = commandObservations(request, result);
      } catch { latest = unavailable; }
      finally { clearTimeout(timer); probeSignal.removeEventListener('abort', onAbort); }
      for (const entry of latest) if (entry.status !== 'unavailable') settled.set(entry.ref.taskId, entry);
      latest = latest.filter(entry => entry.status === 'unavailable' && !settled.has(entry.ref.taskId));
      if (!latest.length) break;
      if (attempt + 1 < attempts && !signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, Math.min(50 * (attempt + 1), Math.max(0, expires - this.monotonicNow()))));
      }
    }
    for (const entry of latest) settled.set(entry.ref.taskId, entry);
    return request.refs.flatMap(ref => settled.get(ref.taskId) ?? []).slice(0, 8);
  }
  private commit(snapshot: RunSnapshot, lease: Lease, batch: CommitBatch): RunSnapshot {
    const now = this.now(), measuredAt = this.monotonicNow(), key = runKey(snapshot.scope, snapshot.runId);
    const elapsed = Math.max(batch.snapshot.activeElapsedMs, this.elapsed(snapshot, measuredAt));
    const accounted = Math.floor(elapsed);
    const stopTiming = this.startTiming(snapshot.runId, 'commit');
    let committed: RunSnapshot;
    try {
      committed = this.store.commit(snapshot.scope, snapshot.runId, lease, now, snapshot.revision,
        { ...batch, snapshot: { ...batch.snapshot, activeElapsedMs: accounted } });
    } finally { stopTiming?.(); }
    if (this.active.has(key) && !terminal(committed.phase) && !['paused', 'awaiting_interaction', 'awaiting_reconciliation'].includes(committed.phase))
      // Preserve sub-millisecond consumption locally while the ledger and
      // inherited millisecond limits retain their existing integer contract.
      this.clockAnchors.set(key, measuredAt - (elapsed - accounted));
    else this.clockAnchors.delete(key);
    return committed;
  }
  private elapsed(snapshot: RunSnapshot, now = this.monotonicNow()): number {
    const anchor = this.clockAnchors.get(runKey(snapshot.scope, snapshot.runId));
    return snapshot.activeElapsedMs + (anchor === undefined ? 0 : Math.max(0, now - anchor));
  }
  private async inspectBrowserResources(snapshot: RunSnapshot, configuration: RunConfiguration, signal: AbortSignal): Promise<BrowserRecovery[]> {
    const refs = (snapshot.browserSessionRefs ?? []).map(validateBrowserSessionRef);
    invariant(refs.every(ref => canonical(ref.scope) === canonical(snapshot.scope) && ref.runId === snapshot.runId), 'persisted_browser_scope_mismatch');
    if (!refs.length) return [];
    const unavailable = (reason: string): BrowserRecovery[] => refs.map(sessionRef => ({ status: 'lost', sessionRef,
      lastActionSeq: 0, reason, reobserveAvailable: false }));
    if (!this.ports.browser) return unavailable('browser_port_unbound');
    const deadline = new AbortController(), probeSignal = AbortSignal.any([signal, deadline.signal]);
    const remainingWall = configuration.limits.maxWallMs === null ? Infinity : Math.max(1, configuration.limits.maxWallMs - this.elapsed(snapshot));
    const timer = setTimeout(() => deadline.abort(new NativeError('browser_recovery_timeout')), Math.min(configuration.limits.effectTimeoutMs, remainingWall));
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(probeSignal.reason);
      if (probeSignal.aborted) onAbort(); else probeSignal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const reports = await Promise.race([this.ports.browser.recoverSessions({
        scope: copy(snapshot.scope), runId: snapshot.runId, sessionId: snapshot.sessionId, turnId: snapshot.turnId,
        buildId: snapshot.buildId, parentRunId: snapshot.parentRunId, taskChainId: snapshot.taskChainId,
        operationKey: `${runKey(snapshot.scope, snapshot.runId)}:browser-probe:${snapshot.revision}`, signal: probeSignal, refs: copy(refs),
      }), aborted]);
      probeSignal.throwIfAborted();
      return reports;
    } catch { return unavailable('browser_recovery_probe_failed'); }
    finally { clearTimeout(timer); probeSignal.removeEventListener('abort', onAbort); }
  }
  private async recoverEffect(snapshot: RunSnapshot, config: RunConfiguration, intent: EffectIntent, elapsedMs = 0,
    observedFacts: { kind: string; payload: ObjectValue }[] = []): Promise<CommitBatch> {
    const stagedCalls = intent.payload.calls as unknown as ToolCall[] | undefined;
    if (intent.kind === 'tool' && stagedCalls?.length && stagedCalls.every(call => config.toolExecutionPolicy === 'owner-execution/v1'
      ? kernelToolPolicy(config, call, this.policies) : this.policies.stagedToolPolicy(config, call) || isCoordinatorResponse(config, call))) {
      // These controls stage pure values. The fenced receipt commit is the only
      // state mutation, so a lost claim cannot have changed external state.
      const results = stagedCalls.map(call => deniedByHook(snapshot, call)
        ? { status: 'error' as const, content: { code: 'pre_tool_hook_denied', executed: false } }
        : executeKernelTool(snapshot, config, call, (intent.payload.interaction ?? null) as ObjectValue | null, this.digest, this.policies)!);
      const changes = stagePostHooks(snapshot, reduceTools(snapshot, results, stagedCalls, intent, config, this.digest, this.policies), config, stagedCalls, results);
      const recoveryPolicy = config.toolExecutionPolicy === 'owner-execution/v1' ? 'kernel-tool-staging/v1'
        : stagedCalls.some(call => isCoordinatorResponse(config, call)) ? COORDINATOR_RESPONSE_POLICY
        : this.policies.stagedToolRecoveryPolicy(config, stagedCalls);
      return settle(snapshot, intent, { operationKey: intent.operationKey, status: 'committed',
        result: { results: results as never, recoveryPolicy } }, changes, elapsedMs,
      [...observedFacts, { kind: 'effect.reconciled', payload: { operationKey: intent.operationKey, policy: recoveryPolicy } },
        ...coordinatorResponseFacts(snapshot, config, stagedCalls, results, this.digest),
        ...stagedCalls.map((call, index) => ({ kind: results[index]!.status === 'approval_required' ? 'approval.requested' : 'tool.completed', payload: { callId: call.callId,
          name: call.name, status: results[index]!.status, content: results[index]!.content,
          ...(results[index]!.status === 'approval_required' ? { interactionId: `${intent.operationKey}:approval` } : {}) } })),
        ...(changes.planMode && changes.planMode.revision !== snapshot.planMode?.revision
          ? [{ kind: 'plan.mode_changed', payload: this.policies.forRun(config).planning.planModeFact({ ...snapshot, ...changes }, changes.messages!.length) }] : []),
        ...(changes.todos && changes.todos.revision !== snapshot.todos?.revision
          ? [{ kind: 'todo.updated', payload: this.policies.forRun(config).todo.todoUpdateFact({ ...snapshot, ...changes }, changes.messages!.length) }] : [])]);
    }
    if (intent.kind === 'tool' && stagedCalls?.length === 1 && this.ports.tools.recoverApproval) {
      const call = stagedCalls[0]!;
      const definition = config.tools.find(tool => tool.name === call.name);
      if (definition?.approvalPolicy === 'durable-preflight/v1') {
        const result = this.ports.tools.recoverApproval({ scope: copy(snapshot.scope), runId: snapshot.runId,
          operationKey: intent.operationKey, call: copy(call), definition: copy(definition) });
        if (result) {
          const results = [result];
          const changes = reduceTools(snapshot, results, [call], intent, config, this.digest, this.policies);
          const policy = 'durable-preflight/v1';
          return settle(snapshot, intent, { operationKey: intent.operationKey, status: 'committed',
            result: { results: results as never, recoveryPolicy: policy } }, changes, elapsedMs,
          [...observedFacts, { kind: 'effect.reconciled', payload: { operationKey: intent.operationKey, policy } },
            { kind: 'approval.requested', payload: { callId: call.callId, name: call.name,
              status: result.status, content: result.content, interactionId: changes.pendingInteraction!.interactionId } }]);
        }
      }
    }
    if (intent.kind === 'child' && config.childLifecyclePolicy === 'owned-background/v2' && this.ports.children?.reconcile) {
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => {
          abort.abort(new NativeError('child_recovery_probe_timeout')); reject(abort.signal.reason);
        }, Math.min(config.limits.effectTimeoutMs, 5000)); });
        const request = childLifecycleRequest(snapshot, intent, abort.signal);
        const result = await Promise.race([this.ports.children.reconcile(request), timeout]);
        if (result !== null) {
          // A lost collector is an observation, not an unfinished child. Seal
          // its known facts first; a fresh fenced collect can wait on those
          // same children without replaying their external effects. Ordinary
          // collect results still require the requested wait/cancel to finish.
          const changes = reduceChildLifecycle(snapshot, config, request, result, this.digest, { observationOnly: true });
          return settle(snapshot, intent, { operationKey: intent.operationKey, status: 'committed',
            result: { ...objectValue(result), recoveryPolicy: 'owned-child-observation/v1' } }, changes, 0,
          [...observedFacts, { kind: 'effect.reconciled', payload: { operationKey: intent.operationKey, policy: 'owned-child-observation/v1' } },
            { kind: 'child.lifecycle_observed', payload: { action: request.action,
              settledChildRunIds: result.results.map(item => item.childBudgetSettlement!.childRunId), pendingChildRunIds: result.pendingChildRunIds } },
            ...childUsageFacts(snapshot, intent.operationKey, result.results)]);
        }
      } catch { /* Unsealed or unavailable facts require explicit recovery, never effect replay. */ }
      finally { clearTimeout(timer); }
    }
    const calls = intent.payload.calls as unknown as ToolCall[] | undefined;
    if (intent.kind === 'tool' && config.childLifecyclePolicy === 'owned-background/v2' && calls?.length === 1
      && ['start/v1', 'delegate/v1'].includes(config.tools.find(tool => tool.name === calls[0]!.name)?.childBudgetPolicy ?? '')
      && this.ports.children?.interruptedReceipts) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new NativeError('child_recovery_probe_timeout')),
          Math.min(config.limits.effectTimeoutMs, 5000)); });
        const receipts = await Promise.race([this.ports.children.interruptedReceipts({ scope: copy(snapshot.scope), runId: snapshot.runId,
          parentOperationKey: intent.operationKey }), timeout]);
        if (receipts.length) {
          invariant(receipts.length === 1 && receipts[0]!.parentOperationKey === intent.operationKey
            && receipts[0]!.parentToolCallId === calls[0]!.callId && receipts[0]!.result.childBudgetReservation,
          'child_interrupted_receipt_identity_conflict');
          const results = [copy(receipts[0]!.result)];
          const changes = stagePostHooks(snapshot, reduceTools(snapshot, results, calls, intent, config, this.digest, this.policies), config, calls, results);
          const promotion = this.startupPromotion(snapshot, config, results, changes);
          return { ...settle(snapshot, intent, { operationKey: intent.operationKey, status: 'committed', result: {
            results: results as never, recoveryPolicy: 'owned-child-start/v1' } }, { ...changes, ...promotion?.changes }, elapsedMs,
          [...observedFacts, ...promotion?.facts ?? [], { kind: 'effect.reconciled', payload: { operationKey: intent.operationKey, policy: 'owned-child-start/v1' } },
            ...childUsageFacts(snapshot, intent.operationKey, results), ...toolResourceUsageFacts(intent.operationKey, calls, results),
            ...(promotion ? [{ kind: 'command.applied', payload: { commandId: promotion.commandId, kind: 'promote_child', reason: 'applied' } }] : []),
            { kind: 'tool.completed', payload: { callId: calls[0]!.callId, name: calls[0]!.name, status: results[0]!.status, content: results[0]!.content } }]),
          consumedCommandId: promotion?.commandId ?? null };
        }
      } catch { /* Missing or invalid owner proof remains unknown; no start is repeated. */ }
      finally { clearTimeout(timer); }
    }
    return recoverClaimed(snapshot, config, intent, this.now(), observedFacts);
  }
  private canCheckWorkspace(config: RunConfiguration): boolean {
    return !!this.ports.workspace && !!this.ports.verification && this.ports.verification.available?.(config) !== false;
  }
  private async execute(snapshot: RunSnapshot, configuration: RunConfiguration, defaultConfiguration: RunConfiguration,
    intent: EffectIntent, signal: AbortSignal,
    executionFence: number, detachSignal?: AbortSignal): Promise<CommitBatch> {
    const started = this.monotonicNow(), abort = new AbortController();
    const effectSignal = AbortSignal.any([signal, abort.signal]);
    const context: PortContext = { scope: copy(snapshot.scope), runId: snapshot.runId, sessionId: snapshot.sessionId,
      turnId: snapshot.turnId, buildId: snapshot.buildId, parentRunId: snapshot.parentRunId, taskChainId: snapshot.taskChainId,
      operationKey: intent.operationKey, signal: effectSignal, executionFence };
    const dispatchProofs = new Map<string, ToolDispatchProof>();
    if (intent.kind === 'tool' && this.ports.tools.executionLifecycle === 'dispatch/v1') {
      for (const call of intent.payload.calls as unknown as ToolCall[])
        if (configuration.tools.find(tool => tool.name === call.name)?.executionTimeoutPolicy === 'dispatch/v2')
          dispatchProofs.set(call.callId, { dispatched: false });
    }
    const modelProfile = intent.payload.purpose === 'compaction' ? contextSummaryProfile(configuration) : configuration.profile;
    const idleModel = intent.kind === 'model' && modelProfile.streaming !== false
      && modelProfile.streamTimeoutPolicy === 'idle/v1';
    const remaining = configuration.limits.maxWallMs === null ? Infinity : Math.max(0, configuration.limits.maxWallMs - this.elapsed(snapshot));
    // An expired parent may close owned children through the existing fenced
    // collector. This short cleanup cannot dispatch any parent work.
    const childCleanup = remaining === 0 && isChildCleanup(snapshot, configuration, intent);
    const portTimeout = intent.kind === 'model' && !idleModel ? modelProfile.requestTimeoutMs
      : childCleanup ? Math.min(2000, configuration.limits.effectTimeoutMs) : configuration.limits.effectTimeoutMs;
    const wallRemaining = childCleanup ? Infinity : remaining;
    const reserve = configuration.limits.finalizationReserveWallMs;
    const handoff = intent.kind === 'model' && configuration.modelRecoveryPolicy === 'pure-inference/v1'
      && intent.payload.purpose !== 'delivery_review' && !intent.payload.finalizationOnly
      && reserve > 0 && Number.isFinite(wallRemaining) && wallRemaining > reserve;
    const takeover = snapshot.executionRoutingTakeover, routing = takeover?.active;
    const pendingSummary = intent.kind === 'model' && intent.payload.purpose === 'compaction' ? takeover?.pending : undefined;
    const summaryLimits = pendingSummary?.limits;
    const summaryReserve = summaryLimits?.firstActionMs
      ? summaryLimits.firstActionMs + Math.max(summaryLimits.deliveryReserveMs ?? 0, reserve) : 0;
    const taskRecovery = intent.kind === 'model' && (intent.payload.purpose === undefined || intent.payload.purpose === 'task')
      && intent.payload.finalizationOnly !== true && fullBudgetOutputRecovery(configuration)
      && snapshot.reasoningStallRetry && !responseContinuationPending(snapshot, configuration) && Number.isFinite(wallRemaining);
    // A cutoff handback can need a summary before the original model can act.
    const outerModelRoom = routing ? modelRoom(snapshot, defaultConfiguration) : 0;
    const roomToReturn = outerModelRoom >= 2;
    let routingReserve = intent.kind === 'model' && (intent.payload.purpose === undefined || intent.payload.purpose === 'task')
      && intent.payload.finalizationOnly !== true && routing?.budgetRunId === snapshot.runId && Number.isFinite(wallRemaining)
      ? routing.limits?.deliveryReserveMs ?? 0 : 0;
    const firstActionMs = routingReserve && idleModel && !responseContinuationPending(snapshot, configuration)
      && this.routingTakeover?.returnsAfterCutoff?.() === true && this.routingTakeover.enabled?.(snapshot.runId) !== false
      && roomToReturn ? takeoverFirstActionMs(snapshot, configuration, wallRemaining) : undefined;
    const allowWorkspaceRepair = taskRecovery ? workspaceRepairCanUseReserve(snapshot, configuration)
      : workspaceRepairInDeliveryWindow(snapshot, configuration);
    const normalReserve = (handoff || taskRecovery) && !allowWorkspaceRepair ? reserve : 0;
    const wallBoundary = () => started + Math.max(0, wallRemaining - Math.max(routingReserve, normalReserve, summaryReserve));
    const boundaryCode = () => summaryReserve > 0 ? 'routing_summary_time_unavailable'
      : routingReserve > 0 && routingReserve >= normalReserve ? 'routing_delivery_time_unavailable'
      : taskRecovery && normalReserve > 0 ? 'output_recovery_deadline'
        : handoff ? 'wall_finalization_reserved' : 'wall_time_hard_limit';
    const timeoutMs = Math.min(portTimeout, wallBoundary() - started);
    // A provider can stream heartbeat bytes without emitting any reasoning
    // or action. Start the action clock without depending on those frames.
    let firstActionDeadline = firstActionMs === undefined ? Infinity : started + firstActionMs;
    let deadline = Math.min(started + timeoutMs, firstActionDeadline);
    let timeoutCode = firstActionDeadline <= deadline ? 'routing_first_action_unavailable'
      : wallBoundary() <= started + portTimeout ? boundaryCode() : 'effect_timeout';
    let timer = setTimeout(() => abort.abort(new NativeError(timeoutCode)), Math.ceil(deadline - started));
    const renewActivity = (event: ModelStreamEvent) => {
      if (!idleModel) return;
      const valid = event && typeof event.text === 'string' && (event.kind === 'activity'
        ? event.text === '' && event.metadata === undefined : ['text', 'thinking', 'tool_delta'].includes(event.kind));
      if (!valid) return;
      const now = this.monotonicNow();
      // Late progress cannot revive the expired attempt or its wall allowance.
      if (now >= deadline) { abort.abort(new NativeError(timeoutCode)); return; }
      const producedAction = (event.kind === 'tool_delta' || event.kind === 'text') && !!event.text.trim();
      if (!taskRecovery && producedAction) routingReserve = 0;
      if (producedAction) firstActionDeadline = Infinity;
      const wallDeadline = wallBoundary(), hardDeadline = Math.min(wallDeadline, firstActionDeadline);
      deadline = Math.min(now + portTimeout, hardDeadline);
      timeoutCode = firstActionDeadline <= deadline ? 'routing_first_action_unavailable'
        : wallDeadline <= deadline ? boundaryCode() : 'effect_timeout';
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(new NativeError(timeoutCode)), Math.ceil(Math.max(0, deadline - now)));
    };
    let abortListener: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(effectSignal.reason ?? new NativeError('effect_aborted'));
      if (effectSignal.aborted) abortListener();
      else effectSignal.addEventListener('abort', abortListener, { once: true });
    });
    // A checkpoint command may have canceled this claimed effect before we
    // enter the dispatch race. Observe that rejection immediately; the race
    // below still receives the original rejection and settles it normally.
    void aborted.catch(() => {});
    let raw: ObjectValue, status: EffectReceipt['status'] = 'committed', changes: Partial<RunSnapshot>;
    let consumedCommandId: string | null = null;
    const facts: { kind: string; payload: ObjectValue }[] = [];
    const capture = intent.kind === 'model' && intent.payload.purpose !== 'compaction' && intent.payload.purpose !== 'delivery_review'
      && configuration.contract.finalSubmissionSchema === null
      ? modelStreamCapture(configuration.limits.maxModelStreamBytes ?? 1024 * 1024, this.now,
        (event, record) => this.onStream({ ...context, scope: copy(context.scope) }, event, record)) : null;
    let receiving = true;
    const key = runKey(snapshot.scope, snapshot.runId);
    const interruptibleModel = guidanceCanInterruptModel(snapshot, configuration, intent);
    let modelStreaming = false, immediateGuidanceAccepted = false;
    // The reasoning of a response the host may end at the time for a first action, to hand back to the model.
    let cutReasoning = '';
    const interruptForGuidance = () => {
      if (modelStreaming && immediateGuidanceAccepted && !effectSignal.aborted)
        abort.abort(new NativeError('model_interrupted_for_guidance'));
    };
    if (interruptibleModel) this.modelGuidanceInterrupts.set(key, commands => {
      immediateGuidanceAccepted ||= commands.some(command => command.payload.interruptModel === true
        && guidanceReason(snapshot, command, configuration, { ...intent, status: 'prepared' }) === 'applied');
      interruptForGuidance();
    });
    try {
      if (timeoutMs <= 0) abort.abort(new NativeError(timeoutCode));
      effectSignal.throwIfAborted();
      const operation = this.dispatch(context, snapshot, configuration, intent, event => {
        if (!receiving || effectSignal.aborted) return;
        renewActivity(event);
        if (firstActionMs !== undefined && event.kind === 'thinking' && typeof event.text === 'string') cutReasoning += event.text;
        // Liveness has no transcript, display, or execution authority.
        if (!effectSignal.aborted && event.kind !== 'activity') {
          capture?.emit(event);
          // Only interrupt after a successful streaming response produces output.
          // Before that, the adapter may be reading an HTTP 429 and Retry-After.
          if (interruptibleModel && !modelStreaming && typeof event.text === 'string'
            && ['text', 'thinking', 'tool_delta'].includes(event.kind)) {
            modelStreaming = true;
            interruptForGuidance();
          }
        }
      }, dispatchProofs, (call, observation) => {
        if (receiving) facts.push({ kind: 'tool.failure_observed', payload: { contract: 'agentkit.tool-failure/v1',
          operationKey: intent.operationKey, callId: call.callId, name: call.name,
          ...observation, observedAtMs: this.now() } });
      });
      raw = objectValue(await Promise.race([operation, aborted]));
      effectSignal.throwIfAborted();
      if (this.monotonicNow() >= deadline) {
        abort.abort(new NativeError(timeoutCode));
        throw abort.signal.reason;
      }
      switch (intent.kind) {
        case 'child': {
          const request = childLifecycleRequest(snapshot, intent, effectSignal);
          changes = reduceChildLifecycle(snapshot, configuration, request, raw as unknown as ChildLifecycleResult, this.digest);
          facts.push(...childUsageFacts(snapshot, intent.operationKey, (raw as unknown as ChildLifecycleResult).results));
          facts.push({ kind: 'child.lifecycle_observed', payload: { action: request.action,
            settledChildRunIds: (raw as unknown as ChildLifecycleResult).results.map(item => item.childBudgetSettlement!.childRunId),
            pendingChildRunIds: (raw as unknown as ChildLifecycleResult).pendingChildRunIds } });
          if (changes.pendingInteraction && changes.childApproval) facts.push({ kind: 'approval.requested', payload: {
            interactionId: changes.pendingInteraction.interactionId, callId: changes.childApproval.toolCall.callId,
            name: changes.childApproval.toolCall.name, source: 'child_tool', childRunId: changes.childApproval.childRunId,
            arguments: changes.childApproval.toolCall.arguments } });
          break;
        }
        case 'model': {
          if (intent.payload.purpose === 'compaction') {
            const result = validateModelResult(raw as unknown as ModelResult);
            const now = this.now();
            changes = reduceContextModel(snapshot, result, configuration,
              addUsage(snapshot.usage, { ...result.usage, modelCalls: 0, toolCalls: 0 }), now, this.random());
            if (result.failureDiagnostic || snapshot.diagnostics.lastModelFailure) changes.diagnostics = {
              ...(changes.diagnostics ?? snapshot.diagnostics),
              lastModelFailure: result.failureDiagnostic ? objectValue(result.failureDiagnostic) : null,
            };
            if (result.failureDiagnostic) facts.push({ kind: 'model.failure_observed', payload: objectValue(result.failureDiagnostic) });
            const summaryAttempts = changes.contextState?.compaction?.providerErrors ?? 0;
            const retryAt = changes.retryNotBefore ?? 0;
            const retryDelay = Math.max(0, retryAt - now);
            if (summaryLimits && result.kind === 'provider_retryable_error' && result.failureDiagnostic?.httpStatus === 429
              && (summaryAttempts >= 2 || changes.phase === 'paused' || this.monotonicNow() + retryDelay >= wallBoundary())) {
              // A handoff is optional. A second throttle ends its summary work;
              // the previous executor continues against its existing checkpoint.
              // For an outbound handoff, preserve the source's provider cooldown.
              changes = { ...changes, ...abortRoutingCompaction(snapshot),
                ...(pendingSummary?.returnToDefault ? { providerRetryNotBefore: snapshot.providerRetryNotBefore ?? 0 }
                  : { retryNotBefore: retryAt }) };
              facts.push({ kind: pendingSummary?.returnToDefault ? 'routing.return_deferred' : 'routing.takeover_deferred',
                payload: { reason: 'summary_rate_limited', attempt: summaryAttempts,
                  ...(retryAt > now && !pendingSummary?.returnToDefault ? { retryAt: Math.ceil(retryAt) } : {}) } });
            }
            if (changes.phase === 'paused' && changes.reason === 'provider_unavailable')
              facts.push({ kind: 'model.retry_exhausted', payload: { reason: changes.reason,
                retryAt: Math.ceil(changes.retryNotBefore ?? 0),
                ...(result.failureDiagnostic ? { failure: objectValue(result.failureDiagnostic) } : {}) } });
            facts.push({ kind: 'context.summary_completed', payload: { kind: result.kind, usage: objectValue(result.usage),
              messageCursor: snapshot.messages.length, usageReported: result.usageReported !== false,
              proposalAvailable: !!changes.contextState?.compaction?.proposal } });
            if (changes.phase !== 'paused' && typeof changes.retryNotBefore === 'number' && changes.retryNotBefore > 0)
              facts.push({ kind: 'model.retry_scheduled', payload: { retryAt: Math.ceil(changes.retryNotBefore),
                purpose: changes.phase === 'compacting' ? 'compaction' : 'task',
                attempt: result.kind === 'provider_retryable_error' ? changes.contextState?.compaction?.providerErrors ?? 1
                  : changes.contextState?.compaction?.errors ?? 1,
                ...(result.failureDiagnostic ? { failure: objectValue(result.failureDiagnostic) } : {}) } });
            break;
          }
          const request = this.taskModelRequest(context, snapshot, configuration, intent);
          const result = normalizeToolIdentities(snapshot, this.policies.forRun(configuration).providerContext.bindAnthropicReplayInput(raw as unknown as ModelResult,
            request.messages, request.tools, request.profile, this.digest), this.digest);
          const settledAt = this.monotonicNow();
          changes = reduceModel(snapshot, result, configuration, this.now(), this.random(), this.digest, intent.operationKey, this.policies,
            { elapsedMs: this.elapsed(snapshot, settledAt), modelElapsedMs: settledAt - started });
          changes = handoffToDeadlineAcceptance(snapshot, configuration, changes, this.canCheckWorkspace(configuration));
          if (['tool_calls', 'final_candidate', 'output_limit', 'empty_response', 'malformed_tool_call'].includes(result.kind)) {
            if (request.reasoningActionRecovery && this.hasCurrentRepairAdvice(snapshot, request.messages)) {
              if (currentPendingRepairAdvice(snapshot)?.focusNextAction !== true) {
                const { pendingRepairAdvice: _used, ...context } = changes.context ?? snapshot.context;
                changes.context = context;
              }
            } else if (this.isReasoningRepairReview(snapshot, configuration, intent, request.tools)) {
              changes.context = { ...(changes.context ?? snapshot.context), reasoningRepairReviewedGoalRevision: snapshot.goalRevision };
            }
          }
          const limitedRoute = routingRateLimit(snapshot, result);
          if (limitedRoute) changes.executionRoutingTakeover = limitedRoute;
          // A rejected inference has no new tool intent. Restore the original
          // route and re-admit its request from the same journal. When the
          // context fits, the last outer call can still edit and host-verify.
          if (changes.phase === 'finalizing' && changes.reason === 'provider_terminal_error'
            && (intent.payload.purpose === undefined || intent.payload.purpose === 'task') && !intent.payload.finalizationOnly
            && result.failureDiagnostic?.phase === 'http-error' && result.failureDiagnostic.httpStatus === 400
            && !result.text && !result.toolCalls.length && !result.usage.inputTokens && !result.usage.outputTokens && !result.usage.reasoningTokens
            && routing?.budgetRunId === snapshot.runId && takeover && !takeover.pending
            && !takeover.cutoffReturnAttempted && !takeover.repairBudgetReturnAttempted
            && this.routingTakeover?.returnsToDefault?.() === true && this.routingTakeover.enabled?.(snapshot.runId) !== false
            && outerModelRoom > 0 && wallRemaining - (settledAt - started) > reserve
            && configuration.contextPolicy?.enabled && !snapshot.contextState?.compaction
            && !snapshot.pendingTools.length && !snapshot.pendingInteraction && !snapshot.toolReconciliation
            && !snapshot.backgroundCommands.some(command => !command.notified) && !unsettledChildren(snapshot).length
            && takeoverReceiptKeys(this.store.load(snapshot.scope, snapshot.runId))) {
            const recoveryRepairRead = outerModelRoom === 1 && canRequestReasoningRepair(snapshot, defaultConfiguration, defaultConfiguration.tools)
              ? retainRejectedRepairRead(snapshot, defaultConfiguration.hostVerification?.workspaceScopePath) : undefined;
            changes = { ...changes, phase: 'preparing_context', reason: null, outcome: null, preparedContext: null,
              executionRoutingTakeover: { evaluated: takeover.evaluated, repairBudgetReturnAttempted: true },
              context: { ...(changes.context ?? snapshot.context), preparedCursor: null,
                reasoningRepairGoalRevision: snapshot.goalRevision, ...(recoveryRepairRead ? { recoveryRepairRead } : {}) },
              messages: [...(changes.messages ?? snapshot.messages), { role: 'user', kind: 'routing_handoff',
                content: canonical({ type: 'routing_handoff', blocker: 'recipient_request_rejected',
                  instruction: recoveryRepairRead
                    ? 'Use the complete current source and its failed acceptance receipt to make one scoped edit. The host runs the bound acceptance after the edit.'
                    : 'The original model has resumed. Use the current workspace and committed receipts. Take the next action without repeating completed effects.' }) }] };
            facts.push({ kind: 'routing.return_activated', payload: { previousModelId: routing.modelId,
              reason: 'recipient_request_rejected', contextReused: true } });
          }
          if (configuration.sourceReadPolicy === SOURCE_READ_POLICY) {
            // Counting cannot discard a known model result or trigger a second
            // generation. Cancellation/timeout closes this read-only quote only.
            changes.sourceReadQuote = await Promise.race([prepareSourceReadQuote(snapshot, { ...snapshot, ...changes }, configuration,
              this.taskModelRequest(context, snapshot, configuration, intent), this.ports.context?.tokens, this.digest), aborted]).catch(() => null);
          }
          if (intent.payload.purpose === 'delivery_review') {
            const offset = changes.messages?.slice(snapshot.messages.length).findIndex(message => message.kind === 'delivery_review_source') ?? -1;
            facts.push({ kind: 'completion.delivery_review_completed', payload: { kind: result.kind,
              messageIndex: offset < 0 ? null : snapshot.messages.length + offset,
              messageCursor: changes.messages?.length ?? snapshot.messages.length, text: '',
              toolCalls: offset < 0 ? [] : result.toolCalls.map(objectValue), usage: objectValue(result.usage), usageReported: result.usageReported !== false,
              status: changes.deliveryReview?.status ?? snapshot.deliveryReview!.status } });
            break;
          }
          if (intent.payload.purpose !== 'initial_plan') {
            const evidence = modelRoutingEvidence(snapshot, result, intent.operationKey, configuration);
            if (evidence) changes.executionRoutingEvidence = evidence;
            if (this.routingTakeover?.returnsAfterCutoff?.() && this.routingTakeover.enabled?.(snapshot.runId) !== false
              && roomToReturn) {
              const remaining = configuration.limits.maxWallMs === null ? Infinity
                : configuration.limits.maxWallMs - this.elapsed(snapshot, settledAt);
              const returning = requestCutoffReturn({ ...snapshot, ...changes }, configuration, result, remaining);
              if (returning) {
                changes.executionRoutingTakeover = returning;
                facts.push({ kind: 'routing.return_requested', payload: { reason: 'slow_reasoning_cutoff',
                  remainingMs: Math.floor(remaining), previousModelId: returning.active!.modelId } });
              }
            }
          }
          if (changes.outputRestarts === snapshot.outputRestarts + 1)
            facts.push({ kind: 'output.restarted', payload: outputRestartPayload(snapshot, { ...snapshot, ...changes }) });
          if (changes.candidate) changes.candidate = sealCandidate(changes.candidate, { ...snapshot, ...changes }, configuration, this.digest);
          if (result.transportObservation) facts.push({ kind: 'model.transport_observed', payload: objectValue(result.transportObservation) });
          if (result.failureDiagnostic) facts.push({ kind: 'model.failure_observed', payload: objectValue(result.failureDiagnostic) });
          if (changes.phase === 'paused' && changes.reason === 'provider_unavailable')
            facts.push({ kind: 'model.retry_exhausted', payload: { reason: changes.reason,
              retryAt: Math.ceil(changes.retryNotBefore ?? 0),
              ...(result.failureDiagnostic ? { failure: objectValue(result.failureDiagnostic) } : {}) } });
          if (changes.phase === 'paused' && changes.reason === 'routing_delivery_time_unavailable')
            facts.push({ kind: 'routing.takeover_paused', payload: { reason: 'insufficient_time_to_retry_and_verify' } });
          const rejectedDraft = configuration.contract.finalSubmissionSchema !== null && result.kind === 'final_candidate';
          const appended = changes.messages?.slice(snapshot.messages.length) ?? [];
          const assistantOffset = appended.findIndex(message => message.role === 'assistant');
          if (snapshot.todos && assistantOffset >= 0) {
            const assistantTurns = snapshot.todos.assistantTurns + 1;
            changes.todos = { ...copy(snapshot.todos), assistantTurns,
              ...(result.toolCalls.some(call => call.name === this.policies.forRun(configuration).todo.TODO_WRITE) ? { lastWriteAssistantTurn: assistantTurns } : {}) };
          }
          const planning = intent.payload.purpose === 'initial_plan';
          const planText = planning && changes.initialPlanCompleted && assistantOffset >= 0 ? appended[assistantOffset]!.content : null;
          facts.push({ kind: 'model.completed', payload: { kind: planText === null ? result.kind : 'initial_plan',
            text: planning ? planText ?? '' : rejectedDraft ? '' : result.text,
            ...(!planning && rejectedDraft ? { candidateStatus: 'rejected' } : {}),
            messageIndex: assistantOffset < 0 ? null : snapshot.messages.length + assistantOffset,
            messageCursor: changes.messages?.length ?? snapshot.messages.length,
            usageReported: result.usageReported !== false,
            toolCalls: planning ? [] : result.toolCalls.map(objectValue), usage: objectValue(result.usage) } });
          if (changes.phase !== 'paused' && typeof changes.retryNotBefore === 'number' && changes.retryNotBefore > 0)
            facts.push({ kind: 'model.retry_scheduled', payload: { retryAt: Math.ceil(changes.retryNotBefore),
              attempt: result.kind === 'provider_retryable_error' ? changes.providerErrors ?? 1 : changes.modelErrors ?? 1,
              ...(result.failureDiagnostic ? { failure: objectValue(result.failureDiagnostic) } : {}) } });
          break;
        }
        case 'input':
          changes = reduceTurnInput(snapshot, raw, configuration);
          if (changes.planMode) facts.push({ kind: 'plan.mode_changed', payload: this.policies.forRun(configuration).planning.planModeFact({ ...snapshot, ...changes }, changes.messages?.length ?? snapshot.messages.length) });
          facts.push({ kind: 'input.completed', payload: { step: intent.payload.step!, status: raw.status!,
            messageCursor: changes.messages?.length ?? snapshot.messages.length } });
          break;
        case 'workspace_repair':
        case 'tool_receipt': {
          const observation = raw as unknown as import('./contracts.mjs').ToolReceiptObservation;
          const record = this.store.load(snapshot.scope, snapshot.runId);
          changes = intent.kind === 'workspace_repair'
            ? reduceWorkspaceRepair(record, intent, raw as unknown as import('./contracts.mjs').WorkspaceRepairResult, this.digest)
            : reduceToolReceipt(record, intent, observation, this.digest);
          facts.push({ kind: intent.kind === 'workspace_repair'
            ? changes.toolReconciliation === null ? 'workspace.repair_completed' : 'workspace.repair_unavailable'
            : changes.toolReconciliation === null ? 'tool.receipt_reconciled' : 'tool.receipt_unavailable',
            payload: { originalOperationKey: intent.payload.originalOperationKey!, callId: intent.payload.callId! } });
          if (changes.toolReconciliation === null) facts.push(...toolResourceUsageFacts(intent.operationKey,
            [snapshot.pendingTools[0]!], [observation.result!]));
          if (changes.toolReconciliation === null) facts.push({ kind: 'tool.completed', payload: {
            callId: intent.payload.callId!, name: snapshot.pendingTools[0]!.name,
            status: observation.result!.status, content: observation.result!.content,
            originalOperationKey: intent.payload.originalOperationKey! } });
          break;
        }
        case 'tool': {
          const calls = intent.payload.calls as unknown as ToolCall[];
          const results = raw.results as unknown as ToolResult[];
          changes = stagePostHooks(snapshot, reduceTools(snapshot, results, calls, intent, configuration, this.digest, this.policies), configuration, calls, results);
          if (changes.workspaceDirtySinceCheckpoint && currentPendingRepairAdvice(snapshot)?.focusNextAction === true) {
            const { pendingRepairAdvice: _used, ...context } = changes.context ?? snapshot.context;
            changes.context = context;
          }
          observeAcceptanceTiming(snapshot, configuration, changes, calls, results, this.monotonicNow() - started, this.digest);
          observeAcceptanceTimeout(snapshot, configuration, changes, calls, results);
          for (const [index, result] of results.entries()) if (result.browserIsolation
            && configuration.tools.find(tool => tool.name === calls[index]!.name)?.recoveryPolicy === 'ephemeral-browser/v1') {
            facts.push({ kind: 'browser.isolated', payload: { operationKey: intent.operationKey, callId: calls[index]!.callId,
              sessionId: result.browserIsolation.sessionRef.sessionId, generation: result.browserIsolation.sessionRef.generation,
              originalActionOutcome: 'unknown', oldActionsReplayed: false, freshObservationRequired: true,
              continued: changes.phase !== 'finalizing', retriesUsed: changes.recoveryRetriesUsed ?? snapshot.recoveryRetriesUsed } });
          }
          facts.push(...coordinatorResponseFacts(snapshot, configuration, calls, results, this.digest));
          if (changes.todos && changes.todos.revision !== snapshot.todos?.revision)
            facts.push({ kind: 'todo.updated', payload: this.policies.forRun(configuration).todo.todoUpdateFact({ ...snapshot, ...changes }, changes.messages!.length) });
          if (changes.planMode && changes.planMode.revision !== snapshot.planMode?.revision)
            facts.push({ kind: 'plan.mode_changed', payload: this.policies.forRun(configuration).planning.planModeFact({ ...snapshot, ...changes }, changes.messages!.length) });
          const promotion = this.startupPromotion(snapshot, configuration, results, changes);
          if (promotion) {
            Object.assign(changes, promotion.changes); consumedCommandId = promotion.commandId;
            facts.push(...promotion.facts, { kind: 'command.applied', payload: {
              commandId: promotion.commandId, kind: 'promote_child', reason: 'applied' } });
          }
          facts.push(...childUsageFacts(snapshot, intent.operationKey, results), ...toolResourceUsageFacts(intent.operationKey, calls, results));
          for (const [index, result] of results.entries()) facts.push({ kind: result.status === 'approval_required' ? 'approval.requested' : 'tool.completed',
            payload: { callId: calls[index]!.callId, name: calls[index]!.name, status: result.status,
              ...(result.status === 'uncertain' ? {} : { content: result.content }),
              ...(result.interactionId ? { interactionId: `${intent.operationKey}:approval` } : {}) } });
          break;
        }
        case 'workspace': {
          let observation = raw as unknown as WorkspaceObservation;
          invariant(['ok', 'unavailable'].includes(observation.status) && Array.isArray(observation.changedPaths), 'invalid_workspace_observation');
          const scoped = configuration.workspaceCapturePolicy === 'declared-subjects/v1';
          const subject = workspaceObservationSubject(snapshot, configuration), subjectKey = subject ? this.digest(subject) : null;
          if (scoped && canonical(observation.subject ?? null) !== canonical(subject))
            observation = { revision: null, changedPaths: [], status: 'unavailable', reason: 'workspace_subject_mismatch',
              ...(subject ? { subject } : {}) };
          const revisionChanged = snapshot.usage.toolCalls > 0 && snapshot.workspaceRevision !== null
            && (!scoped || (snapshot.workspaceObservationSubject ?? null) === subjectKey)
            && observation.revision !== null && observation.revision !== snapshot.workspaceRevision;
          const browserArtifactOnly = !observation.changedPaths.length
            && snapshot.lastBrowserObservation?.toolCall === snapshot.usage.toolCalls
            && snapshot.lastWorkspaceMutationToolCall !== snapshot.usage.toolCalls;
          changes = { pendingIntent: null, workspaceRevision: observation.revision,
            ...(scoped ? { workspaceObservationSubject: subjectKey } : {}),
            workspaceObservationStatus: observation.status === 'ok' && observation.revision ? 'captured' as const : 'unavailable' as const,
            workspaceDirtySinceCheckpoint: snapshot.workspaceDirtySinceCheckpoint || observation.changedPaths.length > 0
              || revisionChanged && !browserArtifactOnly,
            lastWorkspaceMutationToolCall: revisionChanged && !browserArtifactOnly ? snapshot.usage.toolCalls : snapshot.lastWorkspaceMutationToolCall,
            ...(snapshot.workspaceRevision !== observation.revision ? { preparedContext: null } : {}),
            context: { ...snapshot.context, [intent.payload.purpose === 'terminal' ? 'terminalWorkspaceCursor' : 'workspaceCursor']: intent.payload.cursor ?? null },
            workspaceModifiedPaths: [...new Set([...snapshot.workspaceModifiedPaths, ...observation.changedPaths])] };
          // A new declaration has no baseline in the previous scope. Seal its
          // first observation before any verifier, never after an established
          // revision or a report has already been committed.
          let candidate = snapshot.candidate;
          if (scoped && subject && snapshot.phase === 'verifying' && !snapshot.verification && candidate
            && candidate.workspaceRevision === null && candidate.workspaceSubject === subjectKey
            && observation.status === 'ok' && observation.revision) {
            candidate = sealCandidate({ ...candidate, workspaceRevision: observation.revision }, { ...snapshot, ...changes }, configuration, this.digest);
            changes.candidate = candidate;
            facts.push({ kind: 'verification.subject_observed', payload: { candidateId: candidate.candidateId,
              subjectDigest: subjectKey, workspaceRevision: observation.revision } });
          }
          const continuity = candidate ? candidateWorkspaceContinuity(candidate, observation, subjectKey) : null;
          if (observation.status !== 'ok' || !observation.revision) facts.push({ kind: 'workspace.observation_unavailable', payload: {
            reason: typeof observation.reason === 'string' && /^[a-z0-9_:-]{1,128}$/.test(observation.reason)
              ? observation.reason : 'workspace_observation_unavailable',
            candidateId: snapshot.candidate?.candidateId ?? null, changeEstablished: false,
          } });
          if (snapshot.candidate && ['verifying', 'finalizing'].includes(snapshot.phase) && continuity === 'unobserved') {
            if (snapshot.candidate.purpose === 'checkpoint') {
              changes = { ...changes, phase: 'preparing_context', candidate: null, verification: null,
                preparedContext: null, outcome: null, reason: null };
              facts.push({ kind: 'verification.checkpoint_unavailable', payload: {
                candidateId: snapshot.candidate.candidateId, reason: 'workspace_observation_unavailable' } });
            } else if (snapshot.phase === 'finalizing' && snapshot.verification?.workspaceDependency !== 'none') {
              changes = { ...changes, outcome: 'unverified', reason: 'workspace_observation_unavailable' };
            }
            // A final candidate still reaches its verifier. Only the trusted
            // verifier can declare a check independent of workspace state.
            // A missing capture cannot request a model repair or prove a pass.
          } else if (snapshot.candidate && ['verifying', 'finalizing'].includes(snapshot.phase)
            && continuity === 'changed') {
            const repair = snapshot.repairs < configuration.limits.maxRepairs
              && (configuration.limits.maxModelCalls === null
                || modelRoom(snapshot, configuration) > 0);
            changes = { ...changes, phase: repair ? 'preparing_context' : 'finalizing', candidate: null,
              ...(snapshot.deliveryReview ? { deliveryReview: { ...snapshot.deliveryReview, status: 'unavailable' as const, reason: 'review_subject_changed' } } : {}),
              verification: null, outcome: repair ? null : 'unverified', reason: repair ? null : 'candidate_workspace_changed',
              repairs: snapshot.repairs + (repair ? 1 : 0), finalText: repair ? '' : snapshot.candidate.text,
              messages: [...snapshot.messages, { role: 'user', kind: 'verification_feedback',
                content: 'The workspace changed after the candidate was prepared. Recheck actual state before proposing a new final answer.' }] };
          }
          break;
        }
        case 'context':
          if (configuration.contextPolicy) {
            const result = raw as unknown as ContextPlanningResult;
            invariant(['ready', 'compact', 'blocked'].includes(result.action), 'invalid_context_plan');
            changes = { pendingIntent: null, contextState: result.state, preparedContext: null,
              phase: result.action === 'compact' ? 'compacting' : result.action === 'blocked' ? 'finalizing' : 'preparing_context',
              ...(result.action === 'blocked' ? { outcome: 'blocked' as const, reason: result.reason } : {}),
              context: { ...snapshot.context, preparedCursor: intent.payload.cursor ?? null,
                ...(raw.contributions ? { contributions: objectValue(raw.contributions) } : {}) } };
            if (result.action === 'blocked' && result.reason === 'reasoning_recovery_view_unchanged')
              changes = { ...changes, phase: 'paused', outcome: null, reason: 'output_budget_exhausted', resumePhase: 'preparing_context' };
            if (this.policies.forRun(configuration).review.reviewPending(snapshot) && result.action !== 'ready') changes = { ...changes, ...this.policies.forRun(configuration).review.unavailableReview(snapshot, 'review_context_budget_unavailable') };
            if (result.action === 'ready') {
              invariant(result.admission && result.admission.sourceDigest === contextSourceDigest(snapshot, this.digest)
                && result.admission.countedInputTokens + result.admission.maxOutputTokens <= configuration.profile.contextWindow, 'context_admission_invalid');
              changes.preparedContext = { messages: validateContextMessages(result.messages), sourceDigest: result.admission.sourceDigest,
                admission: result.admission,
                ...(result.reason === 'balanced_rate_limit_repair_context' && this.ports.workspace?.confirmReadViews
                  ? { balancedRepair: true as const } : {}),
                ...(result.toolResultPruning ? { toolResultPruning: result.toolResultPruning } : {}),
                ...(configuration.contextSources.length ? { sourceFence: executionFence } : {}) };
              const confirmedRecovery = changes.preparedContext.balancedRepair
                ? confirmedBalancedInputRecovery(snapshot, configuration) : undefined;
              if (confirmedRecovery) changes.context = { ...changes.context, balancedInputRecovery: confirmedRecovery };
              if (result.toolResultPruning?.trigger === 'reasoning_recovery'
                && (result.reason === 'reasoning_recovery_scoped_source_previews' || recoveryViewPending(snapshot, configuration))) {
                changes.context = { ...changes.context, reasoningRecoveryViewGoal: snapshot.goalRevision,
                  reasoningRecoverySourceRefs: result.toolResultPruning.sourceMessageRefs };
              }
              assertHookFeedbackRetained(snapshot, changes.preparedContext.messages);
              assertGuidanceRetained(snapshot, changes.preparedContext.messages);
            }
            if (result.toolResultPruning) facts.push({ kind: 'context.tool_results_pruned',
              payload: result.toolResultPruning as unknown as ObjectValue });
            const discovery = discoveryAfterCleanup(snapshot, result);
            if (discovery) {
              changes.toolDiscovery = discovery;
              changes.preparedContext = null;
              changes.context = { ...changes.context, preparedCursor: null };
              facts.push({ kind: 'tools.discovery_promoted', payload: { names: discovery.promoted } });
            }
            facts.push({ kind: 'context.planned', payload: { action: result.action, reason: result.reason,
              admission: result.admission as unknown as ObjectValue | null, compactions: result.state.compactions,
              ...(result.retirement ? { retirement: objectValue(result.retirement) } : {}),
              ...(raw.contributions ? { contributions: objectValue(raw.contributions) } : {}) } });
            if (snapshot.executionRoutingTakeover?.pending && result.action !== 'compact') {
              const admitted = completedRoutingHandoff(snapshot, result, this.digest);
              if (admitted) {
                const pending = snapshot.executionRoutingTakeover.pending;
                changes.executionRoutingTakeover = admitted;
                if (pending.returnToDefault) Object.assign(changes, returnToolErrorRecovery(snapshot));
                if (!pending.returnToDefault) {
                  changes.continuations = 0;
                  changes.reasoningStallRetry = false;
                  if (pending.previousPhase === 'finalizing') changes.candidate = null;
                }
                // Rebuild the next request with the admitted checkpoint and the
                // handoff note at the tail. Existing effects remain in this Run.
                changes.messages = [...snapshot.messages, routingHandoffNote(snapshot.executionRoutingEvidence?.boundary ?? 'new turn',
                  { workspaceRevision: snapshot.workspaceRevision, modifiedPaths: snapshot.workspaceModifiedPaths,
                    returning: pending.returnToDefault === true,
                    // The allowance of the takeover model, so that it keeps requests to repair after a failed check.
                    ...(pending.returnToDefault === true || !admitted.active?.limits ? {} : {
                      modelCalls: admitted.active.limits.maxModelCalls + (admitted.active.limits.maxRepairModelCalls ?? 0) }) })];
                changes.preparedContext = null;
                const path = configuration.hostVerification?.workspaceScopePath;
                const retainedSource = path && retainedTakeoverSource(snapshot, result.messages, path, this.digest);
                const { returnedRepairSource: _repairSource, ...context } = changes.context ?? snapshot.context;
                changes.context = { ...context, preparedCursor: null,
                  ...(retainedSource ? { returnedRepairSource: { path, callId: retainedSource, goalRevision: snapshot.goalRevision,
                    workspaceRevision: snapshot.workspaceRevision, modelCalls: snapshot.usage.modelCalls } } : {}) };
                facts.push({ kind: pending.returnToDefault ? 'routing.return_activated' : 'routing.takeover_activated', payload: {
                  ...(admitted.active ? { modelId: admitted.active.modelId } : { previousModelId: pending.modelId }),
                  ...(result.reason === 'routing_return_context_readmitted' ? { contextReused: true }
                    : { compactionDigest: this.digest(result.state.history) }),
                } });
              } else {
                changes = { ...changes, ...abortRoutingCompaction(snapshot) };
                facts.push({ kind: snapshot.executionRoutingTakeover.pending.returnToDefault ? 'routing.return_deferred' : 'routing.takeover_deferred',
                  payload: { reason: 'compaction_not_committed' } });
              }
            }
            break;
          }
          assertHookFeedbackRetained(snapshot, validateContextMessages(raw.messages));
          assertGuidanceRetained(snapshot, raw.messages as unknown as Message[]);
          changes = { pendingIntent: null, phase: 'preparing_context',
            preparedContext: { messages: validateContextMessages(raw.messages), sourceDigest: contextSourceDigest(snapshot, this.digest) },
            context: { ...snapshot.context, adapter: objectValue(raw.context), preparedCursor: intent.payload.cursor ?? null } };
          facts.push({ kind: 'context.prepared', payload: { sourceDigest: changes.preparedContext!.sourceDigest,
            messageCount: changes.preparedContext!.messages.length, forceCompaction: intent.payload.forceCompaction === true } });
          break;
        case 'verify': {
          const report = raw as unknown as VerificationReport;
          changes = reduceVerification(snapshot, report, configuration, this.digest, this.policies);
          if (configuration.hostVerification && snapshot.candidate?.purpose !== 'checkpoint'
            && changes.verificationToolCalls != null) {
            const required = new Set(configuration.contract.acceptance.filter(item => item.required).map(item => item.id));
            const checks = report.checks.filter(check => required.has(check.id)).slice(0, 8).map(check => ({
              status: check.status,
              summary: redactDiagnosticText(check.safeSummary, 300),
            }));
            facts.push({ kind: 'verification.observed', payload: {
              checks, continuing: changes.phase === 'preparing_context' && changes.candidate === null,
            } });
          }
          const evidence = verificationRoutingEvidence(snapshot, configuration, report, changes, intent.operationKey, this.digest);
          if (evidence) changes.executionRoutingEvidence = evidence;
          break;
        }
        case 'hook': {
          const result = raw as unknown as HookInvocationResult;
          changes = reduceHook(snapshot, intent, result, configuration);
          if (changes.messages && snapshot.candidate && changes.phase !== 'finalizing' && changes.phase !== 'preparing_context') {
            changes.candidate = sealCandidate(snapshot.candidate, { ...snapshot, ...changes }, configuration, this.digest);
          }
          if (result.status !== 'ok') status = result.status === 'uncertain' ? 'uncertain' : 'failed';
          facts.push({ kind: 'hook.completed', payload: { event: result.event, hookId: result.hookId,
            status: result.status, reason: result.reason, action: result.output?.action ?? null } });
          break;
        }
        default: throw new NativeError('effect_port_not_implemented');
      }
    } catch (error) {
      // Leave an unsettled claim for fenced recovery when the worker shuts down.
      detachSignal?.throwIfAborted();
      const code = isNativeError(error) ? error.code : 'effect_port_error';
      const unavailableSource = contextSourceUnavailable(error, configuration);
      const interruptedForGuidance = interruptibleModel && abort.signal.reason === error && code === 'model_interrupted_for_guidance';
      if (!interruptedForGuidance) facts.push(observedEffectFailure({ operationKey: intent.operationKey, kind: intent.kind, code,
        nativeError: isNativeError(error), signalAborted: effectSignal.aborted,
        elapsedMs: this.monotonicNow() - started, initialTimeoutMs: timeoutMs, observedAtMs: this.now(),
        proofs: [...dispatchProofs.values()] }));
      // Revoke every late callback before reading the live dispatch proofs.
      // v1 and crash recovery keep their original conservative classification.
      if (dispatchProofs.size) abort.abort(error);
      // Cancellation or timeout may win after a child was durably created but
      // before its startup result reached this transaction. Recover that same
      // ownership before a terminal command can discard its budget liability.
      const calls = intent.payload.calls as unknown as ToolCall[] | undefined;
      if (intent.kind === 'tool' && configuration.childLifecyclePolicy === 'owned-background/v2' && calls?.length === 1
        && ['start/v1', 'delegate/v1'].includes(configuration.tools.find(tool => tool.name === calls[0]!.name)?.childBudgetPolicy ?? '')
        && this.ports.children?.interruptedReceipts) {
        return await this.recoverEffect(snapshot, configuration, intent, Math.max(0, this.monotonicNow() - started), facts);
      }
      const preflightOnly = intent.kind === 'tool' && calls!.length > 0
        && calls!.every(call => dispatchProofs.has(call.callId) && !dispatchProofs.get(call.callId)!.dispatched);
      if (preflightOnly) {
        const results: ToolResult[] = calls!.map(() => ({ status: 'error',
          content: { code: 'tool_preflight_aborted', executed: false } }));
        raw = { results: results as never, settlementPolicy: 'dispatch/v2' };
        changes = stagePostHooks(snapshot, reduceTools(snapshot, results, calls!, intent, configuration, this.digest, this.policies), configuration, calls!, results);
        facts.push({ kind: 'tool.preflight_aborted', payload: { operationKey: intent.operationKey, reason: code } },
          ...calls!.map(call => ({ kind: 'tool.completed', payload: { callId: call.callId, name: call.name,
            status: 'error', content: { code: 'tool_preflight_aborted', executed: false } } })));
        if (code === 'wall_time_hard_limit') {
          Object.assign(changes, { phase: 'finalizing', outcome: 'budget_exhausted', reason: code });
          facts.push({ kind: 'budget.exhausted', payload: { reason: code } });
        }
      } else if (intent.kind === 'tool_receipt' || intent.kind === 'workspace_repair') {
        raw = { code }; status = 'failed'; changes = { pendingIntent: null, phase: 'awaiting_reconciliation' };
        facts.push({ kind: intent.kind === 'workspace_repair' ? 'workspace.repair_unavailable' : 'tool.receipt_unavailable',
          payload: { originalOperationKey: intent.payload.originalOperationKey!, reason: code } });
      } else if (intent.kind === 'child') {
        if (['child_observation_paused', 'child_observation_promoted'].includes(code) && configuration.childLifecyclePolicy === 'owned-background/v2'
          && ['poll', 'wait'].includes(String(intent.payload.action)) && (code === 'child_observation_promoted' || !intent.payload.interaction)) {
          raw = { reason: code }; status = 'failed';
          changes = { pendingIntent: null, childLifecycleCursor: null };
          facts.push({ kind: code === 'child_observation_promoted' ? 'child.observation_yielded' : 'child.observation_paused',
            payload: { operationKey: intent.operationKey } });
        } else {
          raw = { code }; status = 'uncertain';
          changes = { pendingIntent: null, phase: 'finalizing', candidate: null, verification: null, finalText: '',
            childLifecycleFailure: intent.payload.action as 'poll' | 'wait' | 'cancel', outcome: 'unverified', reason: 'child_owner_unavailable' };
        }
      } else if (interruptedForGuidance) {
        // The inference was dispatched and may be billed. Its output has no
        // authority to schedule tools, and the accepted input stays in the inbox.
        raw = { code }; status = 'failed';
        changes = { pendingIntent: null, phase: 'preparing_context', preparedContext: null,
          diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true } };
      } else if (intent.kind === 'model' && error instanceof RequiredContextExpired && !effectSignal.aborted) {
        const retry = snapshot.recoveryRetriesUsed < configuration.limits.maxRecoveryRetries;
        raw = { code, executed: false, sourceId: error.sourceId }; status = 'failed';
        changes = { pendingIntent: null, preparedContext: null, outcome: null,
          phase: retry ? 'preparing_context' : 'paused', reason: retry ? null : 'context_source_unavailable',
          ...(retry ? { recoveryRetriesUsed: snapshot.recoveryRetriesUsed + 1 } : { resumePhase: 'preparing_context' }),
          context: { ...snapshot.context, preparedCursor: null } };
        facts.push({ kind: 'context.sources_invalidated', payload: { reason: code, executionFence, sourceId: error.sourceId } });
      } else if (intent.kind === 'context' && !effectSignal.aborted && code === 'context_source_unavailable'
        && unavailableSource
        && ['preparing_context', 'compacting'].includes(snapshot.phase)) {
        raw = { code }; status = 'failed';
        changes = { pendingIntent: null, preparedContext: null, phase: 'paused', resumePhase: snapshot.phase,
          outcome: null, reason: code, context: { ...snapshot.context, preparedCursor: null } };
        facts.push({ kind: 'context.source_unavailable', payload: { ...unavailableSource, reason: code, operationKey: intent.operationKey } });
      } else if (intent.kind === 'context' && configuration.contextPolicy || ['invalid_context_messages', 'invalid_context_tool_pairing', 'context_binding_mismatch', 'context_hook_feedback_missing', 'context_guidance_missing'].includes(code)) {
        raw = { code }; status = 'failed';
        changes = { pendingIntent: null, preparedContext: null, phase: 'finalizing', outcome: 'blocked', reason: code };
        if (this.policies.forRun(configuration).review.reviewPending(snapshot)) changes = this.policies.forRun(configuration).review.unavailableReview(snapshot, code);
      } else if (taskRecovery && abort.signal.aborted && error === abort.signal.reason && !signal.aborted
        && code === 'output_recovery_deadline') {
        raw = { code }; status = 'failed';
        changes = { pendingIntent: null, preparedContext: null, phase: 'paused', resumePhase: 'preparing_context',
          outcome: null, reason: code, diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true } };
        changes = handoffToDeadlineAcceptance(snapshot, configuration, changes, this.canCheckWorkspace(configuration));
        facts.push(changes.phase === 'paused' ? { kind: 'run.paused', payload: { reason: code } }
          : { kind: 'model.yielded_for_finalization', payload: { operationKey: intent.operationKey, reason: code } });
      } else if (handoff && abort.signal.aborted && error === abort.signal.reason && !signal.aborted
        && code === 'wall_finalization_reserved') {
        raw = { code }; status = 'failed';
        changes = { pendingIntent: null, preparedContext: null,
          phase: intent.payload.purpose === 'compaction' ? 'compacting' : 'preparing_context',
          diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true } };
        facts.push({ kind: 'model.yielded_for_finalization', payload: { operationKey: intent.operationKey } });
      } else if (code === 'routing_first_action_unavailable' && firstActionMs !== undefined && takeover && routing
        && abort.signal.aborted && error === abort.signal.reason && !signal.aborted) {
        raw = { code }; status = 'failed';
        // Nothing of the response was kept. While a request of the takeover remains and the time
        // left holds a second window beside the time the original model needs after a return, the
        // takeover model is asked once more for the action itself.
        const remainingMs = Math.floor(Math.max(0, wallRemaining - (this.monotonicNow() - started)));
        const again = retryAfterActionWindow(snapshot, configuration, remainingMs);
        if (again) {
          // The reasoning the ended response wrote is the model's own head start on the change it is asked for.
          const kept = routingCutReasoning(cutReasoning, configuration.profile);
          changes = { pendingIntent: null, preparedContext: null, phase: 'preparing_context',
            diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true },
            executionRoutingTakeover: again,
            messages: [...snapshot.messages, ...(kept ? [kept] : []), routingActionWindowNote(!!kept)] };
          facts.push({ kind: 'routing.action_window_retry', payload: { remainingMs, previousModelId: routing.modelId } });
        } else {
          changes = { pendingIntent: null, preparedContext: null, phase: 'preparing_context',
            continuations: 1, reasoningStallRetry: true, diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true },
            executionRoutingTakeover: { ...takeover, returnRequested: true, cutoffReturnAttempted: true } };
          facts.push({ kind: 'routing.return_requested', payload: { reason: 'first_action_window_exhausted',
            remainingMs, previousModelId: routing.modelId } });
        }
      } else if (code === 'routing_summary_time_unavailable' && intent.kind === 'model') {
        raw = { code }; status = 'failed';
        changes = { ...abortRoutingCompaction(snapshot), diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true } };
        facts.push({ kind: pendingSummary?.returnToDefault ? 'routing.return_deferred' : 'routing.takeover_deferred', payload: { reason: code } });
      } else if (code === 'routing_delivery_time_unavailable' && intent.kind === 'model') {
        raw = { code }; status = 'failed';
        changes = { pendingIntent: null, preparedContext: null, phase: 'paused', resumePhase: 'preparing_context',
          outcome: null, reason: code, diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true } };
        changes = handoffToDeadlineAcceptance(snapshot, configuration, changes, this.canCheckWorkspace(configuration));
        facts.push(changes.phase === 'paused' ? { kind: 'routing.takeover_paused', payload: { reason: 'execution_reserve_reached_without_action' } }
          : { kind: 'model.yielded_for_finalization', payload: { operationKey: intent.operationKey, reason: code } });
      } else if (code === 'wall_time_hard_limit' && intent.kind !== 'tool') {
        raw = { code }; status = 'uncertain';
        changes = { pendingIntent: null, phase: 'finalizing', outcome: 'budget_exhausted', reason: code,
          ...(intent.kind === 'model' ? { diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true } } : {}) };
        facts.push({ kind: 'budget.exhausted', payload: { reason: code } });
      } else if (intent.kind === 'model' && !signal.aborted && ['effect_timeout', 'effect_port_error'].includes(code)) {
        const result: ModelResult = { kind: 'provider_retryable_error', text: '', toolCalls: [], usage: emptyUsage(), usageReported: false,
          failureKind: code === 'effect_timeout' ? 'request_timeout' : 'host_error' };
        raw = objectValue(result);
        changes = intent.payload.purpose === 'compaction' ? reduceContextModel(snapshot, result, configuration,
          addUsage(snapshot.usage, { ...result.usage, modelCalls: 0, toolCalls: 0 }), this.now(), this.random())
          : reduceModel(snapshot, result, configuration, this.now(), this.random(), this.digest, undefined, this.policies);
        status = 'failed';
      } else {
        raw = { code };
        changes = { phase: 'finalizing', pendingIntent: null, outcome: 'unverified', reason: 'effect_outcome_unknown',
          // A claimed tool batch has spent its attempt even when cancellation
          // wins the outer effect race before reduceTools receives results.
          ...(intent.kind === 'tool' ? { usage: { ...snapshot.usage,
            toolCalls: snapshot.usage.toolCalls + (intent.payload.calls as unknown as ToolCall[]).length },
            diagnostics: { ...snapshot.diagnostics, descendantUsageIncomplete: true } } : {}) };
        if (intent.kind === 'tool') {
          changes = waitingToolReceipt(snapshot, configuration, intent) ?? changes;
          facts.push(...unknownToolResourceUsageFacts(intent.operationKey, calls!));
        }
        status = 'uncertain';
      }
    } finally {
      receiving = false;
      if (interruptibleModel) this.modelGuidanceInterrupts.delete(key);
      clearTimeout(timer); effectSignal.removeEventListener('abort', abortListener);
    }
    if (intent.kind === 'model') {
      if (intent.payload.purpose === 'delivery_review' && !facts.some(fact => fact.kind === 'completion.delivery_review_completed'))
        facts.push({ kind: 'completion.delivery_review_completed', payload: { kind: 'provider_retryable_error', text: '', toolCalls: [],
          messageIndex: null, messageCursor: changes.messages?.length ?? snapshot.messages.length, usage: objectValue(emptyUsage()), usageReported: false,
          status: changes.deliveryReview?.status ?? snapshot.deliveryReview!.status } });
      // Port-supplied display envelopes are never trusted. Only this driver's
      // accepted prefix is bound to the durable effect receipt and event.
      delete raw.displayStream;
      const display = capture?.close();
      if (display) {
        raw.displayStream = objectValue(display);
        const completed = facts.find(fact => fact.kind === 'model.completed');
        if (completed) Object.assign(completed.payload, { operationKey: intent.operationKey, displayStream: objectValue(display) });
        else if (display.records.length || display.truncated || display.discarded) facts.push({ kind: 'model.stream_interrupted', payload: {
          operationKey: intent.operationKey, messageCursor: snapshot.messages.length, displayStream: objectValue(display),
        } });
      }
    }
    return { ...settle(snapshot, intent, { operationKey: intent.operationKey, status, result: raw }, changes, Math.max(0, this.monotonicNow() - started), facts),
      consumedCommandId };
  }
  private async considerRoutingTakeover(snapshot: RunSnapshot, config: RunConfiguration, currentLease: () => Lease,
    signal: AbortSignal): Promise<boolean> {
    const port = this.routingTakeover;
    if (!port || port.enabled?.(snapshot.runId) === false || !config.contextPolicy?.enabled
      || modelRoom(snapshot, config) < 2 || !canRouteTakeover(snapshot)) return false;
    const remaining = config.limits.maxWallMs === null ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot);
    if (remaining <= 5000) return false;
    const receiptKeys = takeoverReceiptKeys(this.store.load(snapshot.scope, snapshot.runId));
    if (!receiptKeys) return false;
    const decisionSignal = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
    let unavailable = false;
    const remainingCalls = modelRoom(snapshot, config);
    const evidence = routingTakeoverEvidence(snapshot.executionRoutingEvidence);
    const envelope = { inputTokens: snapshot.preparedContext?.admission?.countedInputTokens
      ?? evidence.inputTokens ?? 0,
      sourceOutputTokens: config.profile.maxOutputTokens, remainingMs: Number.isFinite(remaining) ? Math.floor(remaining) : null,
      remainingModelCalls: Number.isFinite(remainingCalls) ? remainingCalls : null };
    const selection = await port.select(snapshot.runId, evidence, decisionSignal, envelope).catch(() => {
      unavailable = true;
      return null;
    });
    if (signal.aborted) return true;
    const timeAfterDecision = config.limits.maxWallMs === null ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot);
    const valid = !decisionSignal.aborted && selection && admitRoutingLimits(selection.limits)
      && hasRoutingDeliveryTime(selection.limits, timeAfterDecision) && [selection.modelId, selection.profileId]
      .every(value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(value));
    const evaluated = routingTakeoverIncident(evidence);
    const pending = valid ? { ...selection, startedModelCalls: snapshot.usage.modelCalls,
      workspaceRevision: snapshot.workspaceRevision, goalRevision: snapshot.goalRevision,
      previousCompactions: snapshot.contextState?.compactions ?? 0, previousContext: snapshot.contextState,
      previousPhase: snapshot.phase, previousOutcome: snapshot.outcome, receiptKeys } : null;
    const batch = transition(snapshot, pending ? { executionRoutingTakeover: { evaluated, pending },
      phase: 'compacting', resumePhase: null, reason: null, preparedContext: null,
      context: { ...snapshot.context, preparedCursor: null } } : { executionRoutingTakeover: { evaluated } },
    pending ? [{ kind: 'routing.takeover_compaction_started', payload: { modelId: pending.modelId } }]
      : [{ kind: 'routing.takeover_deferred', payload: { reason: unavailable || decisionSignal.aborted
          ? 'policy_unavailable' : 'policy_not_selected' } }],
    { requireNoPendingCommands: true });
    try { this.commit(snapshot, currentLease(), batch); }
    catch (error) {
      if (isNativeError(error) && error.code === 'pending_command_conflict') return true;
      throw error;
    }
    return true;
  }

  private settleRoutingAdvisor(snapshot: RunSnapshot, lease: Lease,
    advisory: { pending?: PendingRoutingConsultation }): boolean {
    const ledger = snapshot.executionRoutingAdvisor;
    if (!ledger) return false;
    const outstanding = ledger.consultations.at(-1);
    if (outstanding?.status !== 'dispatched') return false;
    const pending = advisory.pending?.id === outstanding.id ? advisory.pending : undefined;
    const halted = snapshot.phase === 'paused' || snapshot.phase === 'awaiting_reconciliation';
    const report = snapshot.verification;
    const sameGoal = pending && pending.evidence.goalRevision === snapshot.goalRevision;
    const sameSubject = sameGoal && pending.evidence.workspaceRevision === snapshot.workspaceRevision;
    const revalidated = sameGoal && pending.revalidationDigest && report?.status === 'failed'
      && report.workspaceRevision === snapshot.workspaceRevision
      && this.digest(routingAdvisorChecks(report)) === pending.revalidationDigest;
    const subject = routingAdvisorSubject(snapshot, this.digest);
    const current = subject && pending && (pending.revalidationDigest ? revalidated : sameSubject)
      && pending.evidence.fingerprint === subject.failureFingerprint;
    // Keep observing an already-billable consultation through its bounded
    // host window. A changed workspace may discard advice but not its usage.
    if (pending && !halted && pending.result === undefined) return false;
    const result = pending?.result;
    const awaitingVerification = snapshot.workspaceDirtySinceCheckpoint || snapshot.phase === 'verifying' && !report
      || report && (report.workspaceRevision !== snapshot.workspaceRevision
        || report.status === 'unverified' && report.workspaceDependency === 'required'
          && report.checks.some(check => check.status === 'not_run' && check.verificationMethod === 'deterministic'));
    if (result?.diagnosis && pending?.revalidationDigest && sameGoal && !halted
      && awaitingVerification) return false;
    const diagnosis = typeof result?.diagnosis === 'string' ? result.diagnosis.trim() : '';
    const advice = current && !halted ? diagnosis : '';
    if (advice && (snapshot.phase !== 'preparing_context' || snapshot.pendingIntent)) return false;
    // Settle under the driver's lease. An orphaned reservation may already
    // have been billed, so only the original in-flight observer can supply usage.
    const status = advice ? 'completed' as const : 'unconfirmed' as const;
    const staleDiagnostic = diagnosis && sameGoal && !halted && !current ? pending?.revalidationDigest : undefined;
    const consultations = [...ledger.consultations.slice(0, -1),
      { ...outstanding, status, ...(staleDiagnostic ? { staleDiagnostic } : {}) }];
    const message: Message | null = advice ? { role: 'user', kind: 'routing_advisor_observation', content: canonical({
      type: 'routing_advisor_observation', trust: 'untrusted', diagnosis: advice.slice(0, 4000),
      subject,
    }) } : null;
    const batch = transition(snapshot, {
      executionRoutingAdvisor: { ...ledger, consultations },
      ...(result?.usage ? { usage: addUsage(snapshot.usage, { ...result.usage, modelCalls: 0, toolCalls: 0 }) }
        : { diagnostics: { ...snapshot.diagnostics, providerUsageIncomplete: true } }),
      ...(message ? { preparedContext: null, messages: [...snapshot.messages, message],
        ...(pending?.revalidationDigest ? { context: { ...snapshot.context, pendingRepairAdvice: {
          goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision,
          fingerprint: pending.evidence.fingerprint, messageDigest: this.digest(message.content), focusNextAction: true,
          ...(sameSubject && pending.firstAdvice?.beforeStalledRepair ? { repairAtModelCall: snapshot.usage.modelCalls } : {}),
        } } } : {}) } : {}),
    }, [{ kind: advice ? 'routing.advisor_completed' : 'routing.advisor_unconfirmed', payload: {
      modelId: outstanding.modelId,
      ...(!advice ? { reason: halted ? 'run_held' : pending && !sameSubject ? 'evidence_changed'
        : !result ? 'response_unavailable' : !current ? 'evidence_changed' : 'no_diagnosis' } : {}),
    } }],
    { requireNoPendingCommands: !!advice });
    try { this.commit(snapshot, lease, batch); }
    catch (error) {
      if (isNativeError(error) && error.code === 'pending_command_conflict') return true;
      throw error;
    }
    pending?.controller.abort();
    delete advisory.pending;
    return true;
  }

  /** Overlap a read-only or uneventful step unless reasoning has already
   * stalled repeatedly. Join only at a matching verified repair boundary. */
  private advisorJoinWait(snapshot: RunSnapshot, config: RunConfiguration, pending: PendingRoutingConsultation): number {
    const firstAdvice = pending.firstAdvice;
    if (!firstAdvice || firstAdvice.waited || pending.result !== undefined || snapshot.phase !== 'preparing_context'
      || snapshot.pendingIntent || snapshot.pendingTools.length || snapshot.pendingInteraction
      || snapshot.queuedGuidance.length || snapshot.pendingGuidanceIds?.length || deadlineAcceptanceReason(snapshot)
      || snapshot.usage.modelCalls <= firstAdvice.modelCalls && !firstAdvice.beforeStalledRepair
      || config.contextPolicy && !snapshot.preparedContext) return 0;
    const subject = routingAdvisorSubject(snapshot, this.digest);
    if (!subject || subject.goalRevision !== pending.evidence.goalRevision || subject.workspaceRevision !== pending.evidence.workspaceRevision
      || subject.failureFingerprint !== pending.evidence.fingerprint || subject.diagnosticDigest !== pending.revalidationDigest) return 0;
    const toolCalls = snapshot.usage.toolCalls - firstAdvice.toolCalls;
    if (toolCalls > 0) {
      const reads = snapshot.messages.slice(firstAdvice.messageStart).filter(message => message.role === 'tool'
        && message.toolOutcome === 'ok' && !message.history && config.tools.some(tool => tool.name === message.name && tool.readOnly));
      if (reads.length !== toolCalls) return 0;
    }
    const available = config.limits.maxWallMs === null ? Infinity
      : config.limits.maxWallMs - this.elapsed(snapshot) - config.limits.finalizationReserveWallMs;
    return Math.max(0, Math.floor(Math.min(firstAdvice.deadline - this.monotonicNow(), available)));
  }

  private async considerRoutingAdvisor(snapshot: RunSnapshot, config: RunConfiguration, currentLease: () => Lease,
    signal: AbortSignal, advisory: { pending?: PendingRoutingConsultation }): Promise<boolean> {
    const ledger = snapshot.executionRoutingAdvisor ?? { evaluated: '', consultations: [] };
    const advisor = this.routingAdvisor;
    if (!advisor || advisory.pending || advisor.enabled?.(snapshot.runId) === false
      || modelRoom(snapshot, config) < 2 || ledger.consultations.length >= 8) return false;
    const evidence = routingConsultationEvidence(snapshot);
    if (!evidence) return false;
    const routing = snapshot.executionRoutingEvidence!;
    const scoped = !!config.hostVerification?.workspaceScopePath && boundWorkspaceReceiptDelivery(snapshot, config);
    const diagnostic = this.digest(evidence.checks);
    // A failing preflight alone does not justify paying for a consultation
    // while the executor is improving the check on its own.
    if (scoped && !routingAdvisorHasStalled(snapshot, diagnostic)) return false;
    const cursor = routing.operationKey;
    if (ledger.evaluated === cursor) return false;
    const originalId = this.digest({ goalRevision: evidence.goalRevision, fingerprint: evidence.fingerprint });
    const original = ledger.consultations.find(row => row.id === originalId);
    // A verifier can keep the same failure fingerprint as its diagnosis changes.
    // Replace stale advice once, after the new diagnostic is independently repeated.
    if (original && (!scoped || !original.staleDiagnostic || original.staleDiagnostic === diagnostic
      || routing.failure?.advisorDiagnostic?.repeated !== true || routing.failure.advisorDiagnostic.digest !== diagnostic)) return false;
    const consultationId = original ? this.digest({ replacementFor: originalId }) : originalId;
    if (ledger.consultations.some(row => row.id === consultationId)) return false;
    const remainingMs = config.limits.maxWallMs === null ? Infinity : config.limits.maxWallMs - this.elapsed(snapshot);
    if (remainingMs <= 1000) return false;
    const operationSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(30_000, Math.floor(remainingMs)))]);
    const selectionSignal = AbortSignal.any([operationSignal, AbortSignal.timeout(1800)]);
    const priorAdvisorModelId = ledger.consultations[0]?.modelId;
    const selection = await withinSignal(selectionSignal, () => advisor.select(snapshot.runId,
      { ...evidence, priorConsultations: ledger.consultations.length,
        ...(priorAdvisorModelId === undefined ? {} : { priorAdvisorModelId }) }, selectionSignal)).catch(() => null);
    if (signal.aborted) return true;
    const validSelection = selection && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(selection.modelId)
      && !selectionSignal.aborted;
    const entry = validSelection ? { id: consultationId, modelId: selection.modelId, status: 'dispatched' as const } : null;
    const evaluated = { evaluated: cursor, consultations: entry ? [...ledger.consultations, entry] : ledger.consultations };
    // While advice is in flight, an already verified scoped failure can still
    // use the next request to read relevant source or make a repair.
    const focus = entry && scoped ? { goalRevision: evidence.goalRevision, workspaceRevision: evidence.workspaceRevision,
      fingerprint: evidence.fingerprint, focusNextAction: true } : null;
    const batch = transition(snapshot, { executionRoutingAdvisor: evaluated,
      ...(entry ? { usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls + 1 } } : {}),
      ...(focus ? { preparedContext: null, context: { ...snapshot.context, pendingRepairAdvice: focus } } : {}) },
      entry ? [{ kind: 'routing.advisor_started', payload: { modelId: entry.modelId } }] : [],
      { requireNoPendingCommands: true });
    try { this.commit(snapshot, currentLease(), batch); }
    catch (error) {
      if (isNativeError(error) && error.code === 'pending_command_conflict') return true;
      throw error;
    }
    if (!entry) return true;
    const { goalRevision, workspaceRevision, fingerprint } = evidence;
    const firstAdviceMs = selection?.firstAdviceMs;
    const pending: PendingRoutingConsultation = { id: consultationId,
      evidence: { goalRevision, workspaceRevision, fingerprint }, controller: new AbortController(),
      ...(scoped ? { revalidationDigest: diagnostic } : {}),
      ...(scoped && typeof firstAdviceMs === 'number' && Number.isSafeInteger(firstAdviceMs)
        && firstAdviceMs > 0 && firstAdviceMs <= MAX_ADVISOR_FIRST_ADVICE_MS
        ? { firstAdvice: { deadline: this.monotonicNow() + firstAdviceMs, messageStart: snapshot.messages.length,
          modelCalls: batch.snapshot.usage.modelCalls, toolCalls: snapshot.usage.toolCalls,
          beforeStalledRepair: routingAdvisorInferenceStalled(routing) } } : {}) };
    advisory.pending = pending;
    const consultSignal = AbortSignal.any([operationSignal, pending.controller.signal]);
    const capture = (result: Exclude<PendingRoutingConsultation['result'], undefined>) => {
      pending.result = result;
      if (pending.waitingForAdvice) this.retryWaiters.get(runKey(snapshot.scope, snapshot.runId))?.();
    };
    // Start after the reservation commits. Read-only advice can arrive at a
    // later planning boundary while the executor continues on its own.
    void withinSignal(consultSignal, () => advisor.consult({
      runId: snapshot.runId, modelId: entry.modelId, consultationId, evidence, signal: consultSignal,
    })).then(capture, () => capture(null));
    return true;
  }

  private isReasoningRepairReview(snapshot: RunSnapshot, configuration: RunConfiguration, intent: EffectIntent, tools: ToolDefinition[]): boolean {
    return intent.payload.purpose === undefined && !intent.payload.finalizationOnly
      && shouldReviewReasoningRepair(snapshot, configuration, tools);
  }

  private hasCurrentRepairAdvice(snapshot: RunSnapshot, messages: Message[]): boolean {
    const advice = currentPendingRepairAdvice(snapshot);
    return !!advice && messages.some(message => message.kind === 'routing_advisor_observation' && !message.history
        && this.digest(message.content) === advice.messageDigest);
  }

  private taskModelRequest(context: PortContext, snapshot: RunSnapshot, configuration: RunConfiguration, intent: EffectIntent): ModelRequest {
    const review = intent.payload.purpose === 'delivery_review';
    const beforeCall = { ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 } };
    const profile = copy(configuration.profile);
    profile.maxOutputTokens = snapshot.preparedContext?.admission?.maxOutputTokens ?? profile.maxOutputTokens;
    // A short retry can narrow the admitted request without changing the Run.
    if (!review && snapshot.reasoningStallRetry
      && ['response-boundary/v4', 'response-boundary/v5', 'response-boundary/v6', 'response-boundary/v7'].includes(configuration.outputRecoveryPolicy ?? ''))
      profile.maxOutputTokens = reasoningStallRetryTokens(profile.maxOutputTokens);
    const messages = review ? snapshot.preparedContext ? modelContextMessages(snapshot, this.digest) : this.policies.forRun(configuration).review.deliveryReviewMessages(snapshot)
        : configuration.profile.operatorGuidancePolicy === 'journaled-system/v1' ? modelContextMessages(snapshot, this.digest)
          : deliveryTaskMessages(beforeCall, configuration, browserTaskMessages(beforeCall, configuration, modelContextMessages(snapshot, this.digest)));
    const tools = modelToolCatalog(beforeCall, configuration, this.policies);
    const initialEditPath = scopedInitialEditAfterCutoff(beforeCall, configuration);
    // Messages can reject forced selection with thinking enabled. Keep the focused catalog in that case.
    const actionRequired = !review && !intent.payload.finalizationOnly && profile.providerFamily !== 'anthropic-messages'
      && (initialEditPath || focusedReceiptRepair(beforeCall, configuration)
        || scopedDraftEditPath(beforeCall, configuration) || recoveredEditRequired(beforeCall, configuration, tools))
      && tools.length > 0 && tools.every(tool => tool.name === 'edit_workspace_file' || tool.name === 'write_workspace_file');
    const firstCutoffRetry = beforeCall.reasoningStallRetry === true && beforeCall.continuations === 1;
    const hasAdvice = this.hasCurrentRepairAdvice(beforeCall, messages);
    const firstAdvisedRepair = hasAdvice
      && currentPendingRepairAdvice(beforeCall)?.repairAtModelCall === beforeCall.usage.modelCalls;
    const reasoningActionRecovery = !review && !intent.payload.finalizationOnly
      && !(beforeCall.continuations === 2 && initialEditPath)
      && (firstCutoffRetry || firstAdvisedRepair || beforeCall.context.reasoningRepairGoalRevision === beforeCall.goalRevision)
      && canRequestReasoningRepair(beforeCall, configuration, tools)
      && (!this.isReasoningRepairReview(beforeCall, configuration, intent, tools) || hasAdvice);
    // A reasoning cutoff of a cascade Run opens a repair phase of a task with a declared check. Every
    // request of the phase, the reconsideration of two failed repairs included, is sent without thinking
    // until that check passes on the current workspace revision. Runs outside the cascade keep the
    // single retry without thinking that precedes this phase.
    const cutoffPhase = !!this.routingTakeover && this.routingTakeover.enabled?.(beforeCall.runId) !== false
      && !review && !intent.payload.finalizationOnly
      && beforeCall.context.reasoningOffGoalRevision === beforeCall.goalRevision
      && !beforeCall.planMode?.active && workspaceAcceptanceCommand(beforeCall, configuration) !== null;
    const taskRequest = !review && !intent.payload.finalizationOnly && intent.payload.purpose === undefined;
    const toolChoice = taskRequest
      ? balancedRepairToolChoice(beforeCall, configuration, tools) ?? verifiedCutoffRepairToolChoice(beforeCall, configuration, tools)
      : undefined;
    // The request that follows the note of an exhausted action window is the model's last chance to
    // act before a handback: on an endpoint that honours the choice, it ends in a tool call.
    const windowAction = taskRequest && actionWindowNotePending(beforeCall);
    const automaticRepair = !review && !intent.payload.finalizationOnly
      && beforeCall.context.automaticRepairToolChoiceAt === beforeCall.usage.modelCalls;
    return { ...context, profile, ...(reasoningActionRecovery ? { reasoningActionRecovery: true as const } : {}),
      ...(reasoningActionRecovery && firstCutoffRetry || cutoffPhase ? { reasoningCutoffRetry: true as const } : {}),
      ...(reasoningActionRecovery && firstAdvisedRepair ? { advisedRepairRetry: true as const } : {}),
      ...(!review && !intent.payload.finalizationOnly && scopedActionRetry(beforeCall, configuration, tools) ? { scopedActionRetry: true as const } : {}),
      ...(automaticRepair ? {} : toolChoice ? { toolChoice } : actionRequired || windowAction ? { toolChoice: 'required' as const } : {}),
      ...(review ? { purpose: 'delivery_review' as const } : {}),
      ...(!review && snapshot.usage.toolCalls === 0 ? { beforeFirstTool: true as const } : {}),
      messages: intent.payload.purpose === 'initial_plan' ? initialPlanMessages(snapshot, configuration, messages) : messages,
      tools: copy(tools), finalizationOnly: intent.payload.finalizationOnly === true,
      maxInlineImageBytes: configuration.limits.maxInlineImageBytes };
  }
  private async dispatch(context: PortContext, snapshot: RunSnapshot, configuration: RunConfiguration, intent: EffectIntent,
    emit: (event: ModelStreamEvent) => void, dispatchProofs?: Map<string, ToolDispatchProof>,
    onToolFailure?: (call: ToolCall, observation: ToolFailureObservation) => void): Promise<unknown> {
    context.signal.throwIfAborted();
    switch (intent.kind) {
      case 'workspace_repair': {
        invariant(this.ports.tools.repairWorkspace, 'workspace_repair_port_missing');
        const request = workspaceRepairRequest(context, this.store.load(snapshot.scope, snapshot.runId), intent);
        const result = await this.ports.tools.repairWorkspace(request);
        return result.result === null ? result : { ...result, result: await governArtifactResult({ ...context,
          operationKey: request.originalOperationKey }, request.definition, result.result, configuration, this.ports.artifacts) };
      }
      case 'tool_receipt': {
        invariant(this.ports.tools.observeReceipt, 'tool_receipt_port_missing');
        const request = toolReceiptRequest(context, this.store.load(snapshot.scope, snapshot.runId), intent);
        const observation = await this.ports.tools.observeReceipt(request);
        return observation.result === null ? observation : { ...observation, result: await governArtifactResult({ ...context,
          operationKey: request.originalOperationKey }, request.definition, observation.result, configuration, this.ports.artifacts) };
      }
      case 'child': {
        invariant(this.ports.children, 'child_owner_unavailable');
        const observer = new AbortController(), key = runKey(snapshot.scope, snapshot.runId);
        const request = childLifecycleRequest(snapshot, intent, AbortSignal.any([context.signal, observer.signal]));
        const waiting = { controller: observer, canPause: !request.interaction };
        if (request.action !== 'cancel') this.childObservers.set(key, waiting);
        try { return await this.ports.children.collect(request); }
        finally { if (this.childObservers.get(key) === waiting) this.childObservers.delete(key); }
      }
      case 'model': {
        const review = intent.payload.purpose === 'delivery_review';
        const compaction = intent.payload.purpose === 'compaction';
        invariant(compaction || review === this.policies.forRun(configuration).review.reviewPending(snapshot)
          && (intent.payload.purpose === 'initial_plan') === initialPlanPending(snapshot, configuration), 'model_purpose_changed');
        if (configuration.contextPolicy) {
          invariant(this.ports.context?.tokens?.tokenizerId === configuration.contextPolicy.tokenizerId
            && this.ports.context.tokens.tokenizerDigest === configuration.contextPolicy.tokenizerDigest, 'context_tokenizer_binding_mismatch');
        }
        if (compaction) {
          const chunk = snapshot.contextState?.compaction?.chunk;
          const takeover = snapshot.executionRoutingTakeover;
          const summarizeOnDefault = (takeover?.cutoffReturnAttempted || takeover?.repairBudgetReturnAttempted)
            && takeover.pending?.returnToDefault;
          invariant(chunk && chunk.projectionDigest === this.digest(chunk.messages), 'context_summary_quote_changed');
          return this.ports.model.generate({ ...context, profile: { ...copy(contextSummaryProfile(configuration)), maxOutputTokens: chunk.maxOutputTokens },
            purpose: 'compaction', messages: copy(chunk.messages), tools: [], finalizationOnly: false,
            ...(snapshot.executionRoutingTakeover?.pending?.limits?.disableSourceSummaryThinking
              ? { disableRoutingSummaryThinking: true as const } : {}),
            ...(takeover?.active && !summarizeOnDefault ? { routingModel: {
              profileId: takeover.active.profileId, modelId: takeover.active.modelId,
            } } : {}), maxInlineImageBytes: configuration.limits.maxInlineImageBytes }, emit);
        }
        assertGuidanceRetained(snapshot, modelContextMessages(snapshot, this.digest));
        const beforeCall = { ...snapshot, usage: { ...snapshot.usage, modelCalls: snapshot.usage.modelCalls - 1 } };
        if (configuration.contextPolicy) {
          const admission = snapshot.preparedContext?.admission;
          invariant(admission && admission.toolsDigest === this.digest(modelToolCatalog(beforeCall, configuration, this.policies))
            && admission.tokenizerDigest === configuration.contextPolicy.tokenizerDigest
            && admission.maxOutputTokens > 0
            && boundedInputCount(snapshot, admission.countedInputTokens) <= (snapshot.executionRoutingTakeover?.active?.limits?.maxInputTokens ?? Infinity)
            && admission.maxOutputTokens === fitContextOutputTokens(configuration, admission.countedInputTokens)
            && admission.countedInputTokens + admission.maxOutputTokens <= configuration.profile.contextWindow, 'context_admission_invalid');
        }
        const request = this.taskModelRequest(context, snapshot, configuration, intent);
        const observedWindow = snapshot.context.reasoningWindow;
        const window = observedWindow && typeof observedWindow === 'object' && !Array.isArray(observedWindow)
          && observedWindow.goalRevision === snapshot.goalRevision
          && observedWindow.route === reasoningWindowRoute(snapshot, configuration, this.digest) ? observedWindow : undefined;
        // An observed full reasoning cutoff can also bound the immediate
        // continuation, provided another continuation is still available.
        const firstReasoningRetry = snapshot.continuations === 1 && request.reasoningCutoffRetry;
        // The executor has a shorter deadline than the parent. Its rejected
        // diagnostic left the checked draft intact and a known repair to try.
        const afterExecutorDenial = configuration.childOwnerBinding?.role === 'routemind-executor'
          && configuration.limits.maxWallMs !== null && snapshot.context.executorDiagnosticDeniedGoal === snapshot.goalRevision
          && snapshot.context.executorDiagnosticDeniedModelCalls === beforeCall.usage.modelCalls;
        if (!review && intent.payload.purpose === undefined && !request.finalizationOnly
          && configuration.outputRecoveryPolicy === 'response-boundary/v9' && request.profile.streaming !== false
          && (snapshot.continuations === 0 || firstReasoningRetry)
          && configuration.profile.maxContinuations > snapshot.continuations
          && !request.scopedActionRetry && !request.advisedRepairRetry
          && modelRoom(snapshot, configuration) > 0
          && (window || afterExecutorDenial) && window?.yieldedRevision !== snapshot.workspaceRevision
          && !!workspaceRepairTarget(configuration) && snapshot.workspaceObservationStatus === 'captured'
          && !snapshot.workspaceDirtySinceCheckpoint && canRequestReasoningRepair(snapshot, configuration, request.tools)) {
          // Keep most of the available time for the next concrete action and its check.
          const limit = configuration.limits.maxWallMs;
          const thinkingWindow = limit === null
            ? Math.floor(typeof window?.sampleMs === 'number' ? window.sampleMs / 2 : 0)
            : Math.floor((limit - this.elapsed(snapshot) - reasoningRecoveryReserve(snapshot, configuration)) / 3);
          if (thinkingWindow >= 10_000) request.reasoningOnlyWindowMs = thinkingWindow;
        }
        if (!review && !request.finalizationOnly && snapshot.providerErrors === 0
          && configuration.childOwnerBinding?.role === 'routemind-executor'
          && configuration.childOwnerBinding.deliveryMode === 'foreground'
          && configuration.hostVerification?.executorInitialEvidence === 'declared-scope/v1'
          && configuration.limits.maxWallMs !== null && modelRoom(snapshot, configuration) > 0) {
          // Keep a retry opportunity when the first connection never starts
          // responding. A started stream keeps its usual idle and wall limits.
          const time = configuration.limits.maxWallMs - this.elapsed(snapshot) - reasoningRecoveryReserve(snapshot, configuration);
          if (time > 1) request.responseHeadersTimeoutMs = Math.floor(time / 2);
        }
        const now = Date.now();
        request.messages = request.messages.filter(message => {
          const expired = expiredHostContribution(message, configuration, now);
          if (expired?.required) throw new RequiredContextExpired(expired.sourceId);
          return !expired;
        });
        const selected = snapshot.executionRoutingTakeover?.active;
        if (selected) request.routingModel = { profileId: selected.profileId, modelId: selected.modelId };
        return this.ports.model.generate(request, emit);
      }
      case 'tool': {
        const calls = intent.payload.calls as unknown as ToolCall[];
        const singleReadAdmission = quoteSingleArtifactReadAdmission(context, snapshot, configuration, intent, this.ports.context?.tokens, this.digest);
        const artifactCapacity = calls.every(call => call.name === 'ArtifactRead' || call.name === 'ArtifactSearch')
          ? await quoteArtifactRequestCapacity(context, snapshot, configuration, intent, this.ports.context?.tokens, this.digest) : null;
        const results = await Promise.all(calls.map(async call => {
          const definition = configuration.tools.find(tool => tool.name === call.name);
          invariant(definition, 'unbound_tool');
          const rejection = toolInputRejection(definition, call);
          if (rejection) return { status: 'error' as const, content: rejection };
          if (definition.approvalPolicy && this.ports.tools.approvalPolicy !== definition.approvalPolicy)
            return { status: 'error' as const, content: { code: 'tool_approval_protocol_unavailable', executed: false } };
          if (deniedByHook(snapshot, call)) return { status: 'error' as const,
            content: { code: 'pre_tool_hook_denied', executed: false } };
          const planDenied = this.policies.forRun(configuration).planning.planModeDenial(snapshot, configuration, call, definition);
          if (planDenied) return planDenied;
          if (calls.length === 1 && !intent.payload.interaction && definition.workspaceChangePolicy === 'observed-command/v1'
            && this.ports.workspace) {
            const command = acceptanceReuseCommand(snapshot, configuration, call);
            const reuse = command && acceptanceReceiptToReuse(this.store.load(snapshot.scope, snapshot.runId), call, command, this.digest);
            if (reuse) {
              const current = await this.ports.workspace.observe(context).catch(() => null);
              context.signal.throwIfAborted();
              if (current && sameAcceptanceWorkspace(current, reuse)) return reuse;
            }
          }
          // A run of the declared check by the model itself lasts no longer than the host's own run of it.
          const bounded = calls.length === 1 ? boundedAcceptanceRun(snapshot, configuration, definition, call, this.digest)
            : { call, timeout: null as number | null };
          const sourceReadBudget = sourceReadBudgetFor(snapshot, configuration, call, this.digest);
          if (configuration.sourceReadPolicy === SOURCE_READ_POLICY && (definition.sourceObservationPolicy || call.name === 'ArtifactRead')
            && !sourceReadBudget) return { status: 'error' as const, content: { code: call.name === 'ArtifactRead'
              ? 'artifact_page_budget_unavailable' : 'source_read_budget_unavailable' } };
          const ownerExecution = configuration.toolExecutionPolicy === 'owner-execution/v1';
          const callContext = { ...context, operationKey: calls.length > 1
            ? `${context.operationKey}:call:${calls.indexOf(call) + 1}` : context.operationKey };
          if (ownerExecution && kernelToolPolicy(configuration, call, this.policies)) {
            context.signal.throwIfAborted();
            const staged = executeKernelTool(snapshot, configuration, call,
              (intent.payload.interaction ?? null) as ObjectValue | null, this.digest, this.policies)!;
            context.signal.throwIfAborted();
            return governArtifactResult(callContext, definition, staged, configuration, this.ports.artifacts);
          }
          const result = await executeTimedTool({ signal: context.signal, timeoutMs: definition.timeoutMs,
            ...(this.onTiming ? { startTiming: stage => this.startTiming(snapshot.runId, stage, 'tool') } : {}),
            onFailure: observation => onToolFailure?.(call, observation),
            safeRead: safeReadRecoveryCalls([call], configuration),
            dispatchTimed: definition.executionTimeoutPolicy === 'dispatch/v1' || definition.executionTimeoutPolicy === 'dispatch/v2',
            dispatchProof: dispatchProofs?.get(call.callId),
            lifecycleAvailable: this.ports.tools.executionLifecycle === 'dispatch/v1', now: this.monotonicNow,
            execute: async (toolSignal, lifecycle) => {
            toolSignal.throwIfAborted();
            const childWorkDeadlineAt = definition.childBudgetPolicy === 'delegate/v1' && configuration.limits.maxWallMs !== null
              ? this.now() + Math.floor(configuration.limits.maxWallMs - this.elapsed(snapshot) - configuration.limits.finalizationReserveWallMs)
              : undefined;
            const request = { ...context, signal: toolSignal,
              ...(childWorkDeadlineAt === undefined ? {} : { childWorkDeadlineAt }),
              ...(this.policies.forRun(configuration).planning.activePlanMode(snapshot, configuration)
                && definition.planModeCommandPolicy ? { planMode: 'session-plan/v1' as const } : {}),
              ...(configuration.artifactPolicy === RUNTIME_ARTIFACT_POLICY ? { resultGovernance: RUNTIME_ARTIFACT_POLICY } : {}),
              ...(sourceReadBudget ? { sourceReadBudget } : {}),
              operationKey: calls.length > 1 ? `${context.operationKey}:call:${calls.indexOf(call) + 1}` : context.operationKey,
              call: copy(bounded.call), definition: copy(definition), budget: admittedToolBudget(snapshot, configuration, calls.length),
              interaction: intent.payload.interaction as ObjectValue | null };
            const execute = async (): Promise<ToolResult> => {
              if (this.policies.forRun(configuration).planning.activePlanMode(snapshot, configuration) && this.policies.forRun(configuration).planning.isPlanChildCall(configuration, call, definition)
                && (!this.ports.children?.admitPlan || await this.ports.children.admitPlan(request) !== true))
                return this.policies.forRun(configuration).planning.planModeWriteDenial(configuration);
              if (request.planMode && (!this.ports.tools.checkPlanMode || await this.ports.tools.checkPlanMode(request) !== true))
                return this.policies.forRun(configuration).planning.planModeWriteDenial(configuration);
              toolSignal.throwIfAborted();
              const internal = executeKernelTool(snapshot, configuration, call,
                (intent.payload.interaction ?? null) as ObjectValue | null, this.digest, this.policies);
              return internal ? Promise.resolve(internal)
              : configuration.artifactPolicy === RUNTIME_ARTIFACT_POLICY && isArtifactTool(call.name)
              ? executeArtifactTool(request, call, snapshot, configuration, this.ports.artifacts, this.ports.context?.tokens
                && (!sourceReadBudget || this.ports.context.tokens.tokenizerId === sourceReadBudget.counterId
                  && this.ports.context.tokens.tokenizerDigest === sourceReadBudget.tokenizerDigest)
                ? { ...(sourceReadBudget ? { budget: sourceReadBudget } : {}),
                  countText: text => this.ports.context!.tokens!.countText({ ...request, text }),
                  ...(singleReadAdmission ? { admitCompleteRead: singleReadAdmission } : {}),
                  ...(artifactCapacity ? { resultMessageUnits: artifactCapacity.resultMessageUnits,
                    countResult: result => artifactCapacity.countResult(call, result) } : {}) } : undefined)
              : this.ports.tools.execute(request, lifecycle);
            };
            const result = await execute();
            toolSignal.throwIfAborted();
            // The model is told when the host shortened the time it asked for.
            const shown: ToolResult = bounded.timeout !== null && result.status === 'ok' && result.content
              && typeof result.content === 'object' && !Array.isArray(result.content)
              ? { ...result, content: { ...result.content, instruction: String((result.content as Record<string, unknown>).instruction ?? '')
                + ` The host ran this declared check with at most ${bounded.timeout} seconds, the time it allows its own run of it.` } }
              : result;
            return ownerExecution ? shown : await governArtifactResult(request, definition, shown, configuration, this.ports.artifacts);
          } });
          // Projection/archiving is outside the tool's I/O deadline. The
          // enclosing effect still enforces cancellation, wall budget and
          // fencing without renewing them or granting an external replay.
          return ownerExecution ? governArtifactResult(callContext, definition, result, configuration, this.ports.artifacts) : result;
        }));
        if (!artifactCapacity || results.length === 1 && singleReadAdmission && await singleReadAdmission(results[0]!)) return { results };
        const selected = await selectArtifactRequestResults(artifactCapacity, calls, results, this.digest);
        if (selected === results) return { results };
        return { results: await Promise.all(selected.map((result, index) => result === results[index] ? result
          : governArtifactResult(context, configuration.tools.find(tool => tool.name === calls[index]!.name)!, result,
            configuration, this.ports.artifacts))) };
      }
      case 'input':
        invariant(this.ports.input && Number.isSafeInteger(intent.payload.step)
          && (Number(intent.payload.step) > 1 || intent.payload.step === 1
            && configuration.inputPolicy === 'before-first-model/v1' && snapshot.usage.modelCalls === 0), 'input_port_missing');
        return this.ports.input.prepare({ ...context, step: Number(intent.payload.step) });
      case 'workspace': {
        invariant(this.ports.workspace, 'workspace_port_missing');
        const subject = workspaceObservationSubject(snapshot, configuration);
        return this.ports.workspace.observe({ ...context, ...(subject ? { subject } : {}) });
      }
      case 'context': {
        invariant(this.ports.context, 'context_port_missing');
        if (configuration.contextPolicy) {
          const counter = this.ports.context.tokens, policy = configuration.contextPolicy;
          const assertBinding = () => invariant(counter && counter.tokenizerId === policy.tokenizerId && counter.tokenizerDigest === policy.tokenizerDigest, 'context_tokenizer_binding_mismatch');
          assertBinding();
          invariant(counter, 'context_tokenizer_binding_mismatch');
          const tools = modelToolCatalog(snapshot, configuration, this.policies);
          const takeover = snapshot.executionRoutingTakeover;
          const returning = returningWithinRun(snapshot);
          const counters: ContextCounters = {
            ...(policy.pruneIdleThresholdMinutes === undefined ? {} : { nowMs: this.now() }),
            ...(this.ports.workspace?.confirmReadViews
              && (takeover?.pending?.limits || takeover?.active?.limits || balancedInputRecovery(snapshot, configuration)
                || returnedToDefault(snapshot))
              ? { confirmReadViews: async views => {
                try { return await this.ports.workspace!.confirmReadViews!({ ...context, views: copy(views) }); }
                catch { context.signal.throwIfAborted(); return false; }
              } } : {}),
            ...(counter.countMessage ? { countMessage: async (message: Message) => {
              context.signal.throwIfAborted(); assertBinding();
              const count = await counter.countMessage!({ ...context, profile: copy(configuration.profile), message: copy(message),
                ...(configuration.profile.providerToolSearchPolicy === 'anthropic-deferred/v1'
                  ? { tools: copy(tools) } : {}),
                purpose: 'task', maxInlineImageBytes: configuration.limits.maxInlineImageBytes });
              context.signal.throwIfAborted(); assertBinding(); return count;
            } } : {}),
            countRequest: async (messages, tools, purpose, maxOutputTokens) => {
              context.signal.throwIfAborted(); assertBinding();
              const projected = purpose === 'task' ? configuration.profile.operatorGuidancePolicy === 'journaled-system/v1'
                  ? this.policies.forRun(configuration).providerContext.projectAnthropicReplay(this.policies.forRun(configuration).providerContext.operatorInputView(this.policies.forRun(configuration).providerContext.anthropicTaskFeedback(snapshot, configuration, messages), configuration.profile, this.digest), tools,
                    configuration.profile, snapshot.abandonedReplayDigests ?? [], this.digest).messages
                  : deliveryTaskMessages(snapshot, configuration, browserTaskMessages(snapshot, configuration, messages)) : messages;
              const profile = purpose === 'compaction' ? contextSummaryProfile(configuration) : configuration.profile;
              const count = await counter.countRequest({ ...context, profile: { ...copy(profile), maxOutputTokens },
                messages: purpose === 'task' ? initialPlanMessages(snapshot, configuration, projected) : projected, tools, purpose, maxOutputTokens,
                ...(purpose === 'task' && scopedActionRetry(snapshot, configuration, tools)
                  ? { scopedActionRetry: true as const, toolChoice: 'required' as const } : {}),
                ...(takeover?.active && !returning
                  ? { routingModel: takeover.active } : {}),
                ...(purpose === 'compaction' && snapshot.executionRoutingTakeover?.pending?.limits?.disableSourceSummaryThinking
                  ? { disableRoutingSummaryThinking: true as const } : {}),
                maxInlineImageBytes: configuration.limits.maxInlineImageBytes });
              context.signal.throwIfAborted(); assertBinding(); return count;
            },
            countText: async (text: string) => { context.signal.throwIfAborted(); assertBinding(); const count = await counter.countText({ ...context, text });
              context.signal.throwIfAborted(); assertBinding(); return count; },
          };
          const collected = await collectContextContributions(context, snapshot, configuration, this.ports.context,
            messages => counters.countRequest(messages, [], 'task', configuration.profile.maxOutputTokens));
          const pendingRoute = snapshot.executionRoutingTakeover?.pending;
          // The original executor can reuse its admitted journal plus the
          // takeover's committed effects when that projection fits. Spend a
          // summary call only if the original executor actually needs it.
          const retainedReturn = returning && !snapshot.contextState?.compaction
            ? await planNativeContext(snapshot, configuration, tools, counters, this.digest, false, false, collected.messages, this.policies)
            : undefined;
          // An intervention gets one paid summary attempt. A refused, partial
          // or multi-chunk summary leaves the current executor in charge.
          const routingSummarySpent = pendingRoute?.limits && pendingRoute.startedModelCalls !== undefined
            && snapshot.usage.modelCalls > pendingRoute.startedModelCalls && snapshot.contextState?.compaction?.proposal == null;
          let planned = retainedReturn?.action === 'ready'
            ? { ...retainedReturn, reason: 'routing_return_context_readmitted' }
            : routingSummarySpent
            ? { action: 'blocked' as const, reason: 'routing_summary_budget_exhausted',
              state: snapshot.contextState!, messages: [], admission: null }
            : await planNativeContext(snapshot, configuration, tools, counters,
              this.digest, intent.payload.forceCompaction === true, intent.payload.allowCompaction !== false, collected.messages, this.policies);
          if (pendingRoute?.limits && planned.action === 'compact' && pendingRoute.startedModelCalls !== undefined
            && snapshot.usage.modelCalls > pendingRoute.startedModelCalls)
            planned = { ...planned, action: 'blocked', reason: planned.state.compaction?.errors
              ? 'routing_compaction_summary_rejected' : 'routing_summary_budget_exhausted' };
          if (planned.action === 'blocked' && planned.reason === 'context_finalization_budget_unavailable' && deliverySummaryAllowed(snapshot, configuration))
            planned = await planNativeContext(snapshot, configuration, tools, counters,
              this.digest, intent.payload.forceCompaction === true, true, collected.messages, this.policies);
          return configuration.contextSources.length ? { ...planned, contributions: { sources: collected.diagnostics.map(source => ({
            ...source, budgeted: source.admitted ?? 0, admitted: planned.messages.filter(message => message.kind === 'context_contribution'
              && JSON.parse(message.content).sourceId === source.sourceId).length,
          })) } } : planned;
        }
        invariant(this.ports.context.prepare, 'context_prepare_port_missing');
        const prepared = await this.ports.context.prepare({ ...context, snapshot: copy(snapshot), configuration: copy(configuration), forceCompaction: intent.payload.forceCompaction === true });
        return this.policies.forRun(configuration).review.reviewPending(snapshot) ? { ...prepared, messages: this.policies.forRun(configuration).review.deliveryReviewMessages(snapshot, prepared.messages) } : prepared;
      }
      case 'verify': invariant(this.ports.verification && snapshot.candidate, 'verification_port_missing'); return this.ports.verification.verify({ ...context,
        snapshot: copy(snapshot), contract: copy(configuration.contract), candidate: copy(snapshot.candidate) });
      case 'hook': {
        const request = copy(intent.payload.request) as unknown as HookInvocation;
        if (hookBytes(request.input) > request.definition.maxInputBytes) return hookResult(request, 'failed', null, 'input_budget_exceeded');
        if (!this.ports.hooks) return hookResult(request, 'failed', null, 'binding_unavailable');
        return this.ports.hooks.invoke({ ...request, signal: context.signal });
      }
      default: throw new NativeError('effect_port_not_implemented');
    }
  }
}

/** Raised only when the driver can prove it has not called the model port. */
class RequiredContextExpired extends NativeError {
  constructor(readonly sourceId: string) { super('context_source_expired'); }
}

function transientChildReadinessError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  if (!error || typeof error !== 'object') return false;
  const { code, errcode } = error as { code?: string; errcode?: number };
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
    || code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && [5, 6].includes(errcode & 255);
}

async function withinSignal<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }), stopped]);
  }
  finally { signal.removeEventListener('abort', abort); }
}
