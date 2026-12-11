import type { RunConfiguration, RunSnapshot, StoredRun, ToolCall, ToolDefinition, ToolResult, WorkspaceObservation } from './contracts.mjs';
import { acceptanceCommandTimeout, workspaceAcceptanceCallId, workspaceAcceptanceCommand, workspaceReceiptDeliveryRequested } from './verification.mjs';
import { toolInputRejection } from './tool-input.mjs';
import { WORKSPACE_CHANGE_CONTRACT } from './workspace-change.mjs';

function rootAcceptanceArguments(call: ToolCall, configuration: RunConfiguration, command: string) {
  if (call.name !== 'run_command' || call.wireArgumentsInvalid || call.arguments.command !== command
    || Object.keys(call.arguments).some(key => !['command', 'cwd', 'timeout'].includes(key))) return null;
  const cwd = call.arguments.cwd;
  const environment = configuration.modelSurface?.environment;
  if (cwd !== undefined && cwd !== '.' && !(typeof cwd === 'string' && cwd === environment?.workspaceRoot
    && cwd === environment.commandCwd && environment.commandBackend === 'local_process')) return null;
  return { timeout: call.arguments.timeout };
}

/** The declared check that the model runs itself is given the time the host allows its own run of it, and
 * no more. The port ends the process at that time and the Run goes on to the model and to the next check.
 * On the parser checkpoint a takeover model asked for fifteen minutes for a check that hung on its own
 * change: the command ran up to the wall limit of the Run, which then ended without a result of the check.
 * Only a bounded takeover is given that time. A Run that goes on without one keeps the time the model asked for. */
export function boundedAcceptanceRun(snapshot: RunSnapshot, config: RunConfiguration, tool: ToolDefinition, call: ToolCall,
  digest: (value: unknown) => string): { call: ToolCall; timeout: number | null } {
  if (snapshot.executionRoutingTakeover?.active?.budgetRunId !== snapshot.runId) return { call, timeout: null };
  const command = workspaceAcceptanceCommand(snapshot, config);
  const args = command ? rootAcceptanceArguments(call, config, command) : null;
  const timeout = command && args ? acceptanceCommandTimeout(snapshot, config, command, digest) : null;
  if (!args || timeout === null || tool.workspaceChangePolicy !== 'observed-command/v1'
    || typeof args.timeout === 'number' && args.timeout <= timeout) return { call, timeout: null };
  const bounded = { ...call, arguments: { ...call.arguments, timeout } };
  return toolInputRejection(tool, bounded) ? { call, timeout: null } : { call: bounded, timeout };
}

function acceptanceReceiptStatus(config: RunConfiguration, report: RunSnapshot['verification']) {
  if (report?.status === 'passed' || report?.status === 'failed') return report.status;
  // The executor's check may succeed before the patch itself qualifies for
  // delivery. Only its verification port can cite this blocked receipt.
  if (report?.status === 'unverified' && config.childOwnerBinding?.role === 'routemind-executor'
    && config.hostVerification?.verifierVersion === '3' && config.hostVerification.executorCommand) return 'blocked';
  return null;
}

function verifierConfirmsAcceptance(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  const report = snapshot.verification;
  if (config.outputRecoveryPolicy !== 'response-boundary/v9' || snapshot.planMode?.active || snapshot.workspaceDirtySinceCheckpoint
    || snapshot.workspaceObservationStatus !== 'captured' || !snapshot.workspaceRevision
    || snapshot.checkpointWorkspaceRevision !== snapshot.workspaceRevision || snapshot.pendingGuidanceIds?.length
    || snapshot.queuedGuidance.length || report?.workspaceDependency !== 'required'
    || report.contractRevision !== config.contract.revision || report.workspaceRevision !== snapshot.workspaceRevision
    || !acceptanceReceiptStatus(config, report) || !workspaceReceiptDeliveryRequested(snapshot, config)) return false;
  return true;
}

function precedingAcceptanceIds(snapshot: RunSnapshot, config: RunConfiguration, call: ToolCall, command: string): Set<string> | undefined {
  if (config.outputRecoveryPolicy !== 'response-boundary/v9' || snapshot.planMode?.active
    || snapshot.workspaceObservationStatus !== 'captured' || !snapshot.workspaceRevision || snapshot.pendingGuidanceIds?.length
    || snapshot.queuedGuidance.length || !workspaceReceiptDeliveryRequested(snapshot, config)) return;
  const args = rootAcceptanceArguments(call, config, command);
  if (!args) return;
  for (let index = snapshot.messages.length - 1; index >= 0; index--) {
    const message = snapshot.messages[index]!;
    if (message.role !== 'assistant' || message.history || !message.toolCalls?.length) continue;
    const position = message.toolCalls.findIndex(item => item.callId === call.callId);
    if (position < 1) return;
    const ids = new Set<string>();
    for (let previousIndex = position - 1; previousIndex >= 0; previousIndex--) {
      const previous = message.toolCalls[previousIndex]!;
      const previousArgs = rootAcceptanceArguments(previous, config, command);
      if (!previousArgs || previousArgs.timeout !== args.timeout) break;
      ids.add(previous.callId);
    }
    return ids.size ? ids : undefined;
  }
}

/** The workspace is on a revision this Run may have checked before. A file changed back to an
 * earlier content puts it there; whether a receipt of that revision exists is read from the record. */
function earlierRevisionPossible(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  return config.outputRecoveryPolicy === 'response-boundary/v9' && !snapshot.planMode?.active
    && snapshot.workspaceObservationStatus === 'captured' && !!snapshot.workspaceRevision
    && !snapshot.pendingGuidanceIds?.length && !snapshot.queuedGuidance.length
    && workspaceReceiptDeliveryRequested(snapshot, config);
}

export function acceptanceReuseCommand(snapshot: RunSnapshot, config: RunConfiguration, call: ToolCall): string | null {
  const command = workspaceAcceptanceCommand(snapshot, config);
  if (!command || !rootAcceptanceArguments(call, config, command)) return null;
  return verifierConfirmsAcceptance(snapshot, config) || precedingAcceptanceIds(snapshot, config, call, command)
    || earlierRevisionPossible(snapshot, config) ? command : null;
}

/** Resolve committed evidence from the current verifier or preceding identical calls
 * in the same model response. The host checks the workspace again before reuse. */
export function acceptanceReceiptToReuse(record: StoredRun, call: ToolCall, command: string,
  digest: (value: unknown) => string): ToolResult | undefined {
  const { snapshot, configuration } = record;
  const args = rootAcceptanceArguments(call, configuration, command);
  if (!args || workspaceAcceptanceCommand(snapshot, configuration) !== command) return;
  const previousInBatch = precedingAcceptanceIds(snapshot, configuration, call, command);
  const verifierAllowsReuse = verifierConfirmsAcceptance(snapshot, configuration);
  // A receipt of the revision the workspace is on now, from whatever came before: the same command
  // on the same content has the same result.
  const earlierRevision = earlierRevisionPossible(snapshot, configuration);
  if (!previousInBatch && !verifierAllowsReuse && !earlierRevision) return;
  const required = configuration.contract.acceptance.find(item => item.required);
  const report = snapshot.verification;
  const status = acceptanceReceiptStatus(configuration, report);
  const check = verifierAllowsReuse ? report?.checks.find(item => item.id === required?.id && item.verifierId === required?.verifierRef
    && item.verifierVersion === required?.verifierVersion && item.verificationMethod === 'deterministic'
    && item.status === status) : undefined;
  if (!check && !previousInBatch && !earlierRevision) return;
  const cited = new Set(check?.evidenceRefs);
  const initialCommandId = configuration.hostVerification?.executorInitialEvidence === 'declared-scope/v1'
    && snapshot.context.executorInitialRead === snapshot.workspaceRevision && args.timeout == null
    ? workspaceAcceptanceCallId(snapshot, command, digest) : undefined;
  const batchOperations = new Set<string>();
  if (previousInBatch) for (const intent of record.intents) {
    const calls = intent.payload.calls as ToolCall[] | undefined;
    if (intent.kind === 'tool' && calls?.length === 1 && calls[0] && previousInBatch.has(calls[0].callId))
      batchOperations.add(intent.operationKey);
  }
  // A failure that settled on the content the workspace is on now is the same result whatever time
  // that run was given. On the parser checkpoint the original model, back at its task, undid its last
  // change; the host ran the declared check again on content that had a settled result because the
  // recorded run and its own run were not given the same time.
  const settledFailure = earlierRevision && !verifierAllowsReuse;
  for (const event of record.events) {
    if (event.kind !== 'effect.settled' || event.turnId !== snapshot.turnId && !earlierRevision) continue;
    const operationKey = event.payload.operationKey;
    const citedByVerifier = cited.has(event.eventId);
    const batchEvidence = typeof operationKey === 'string' && batchOperations.has(operationKey);
    if (!citedByVerifier && !batchEvidence && !earlierRevision) continue;
    const original = record.intents.find(intent => intent.operationKey === operationKey && intent.kind === 'tool');
    const calls = original?.payload.calls as ToolCall[] | undefined;
    const previous = calls?.length === 1 ? calls[0] : undefined;
    const previousArgs = previous && rootAcceptanceArguments(previous, configuration, command);
    const sameTime = previousArgs?.timeout === args.timeout;
    if (!previous || !previousArgs || previous.callId === call.callId
      || !sameTime && !settledFailure && (!citedByVerifier || previous.callId !== initialCommandId)) continue;
    const receipt = record.receipts.find(item => item.operationKey === operationKey && item.status === 'committed');
    const results = receipt?.result.results as ToolResult[] | undefined;
    const result = results?.length === 1 ? results[0] : undefined;
    const observation = result?.workspaceChangeObservation;
    const content = result?.content;
    if (result?.status !== 'ok' || result.workspaceChangedPaths?.length !== 0 || observation?.status !== 'captured'
      || observation.revision !== snapshot.workspaceRevision || !content || typeof content !== 'object' || Array.isArray(content)
      || content.ok !== true || content.backend !== 'sandbox/local_process' || content.command !== command
      || content.evidence_incomplete !== false || !Number.isSafeInteger(content.exit_code)
      || (content.exit_code === 0 ? content.status !== 'completed' : content.status !== 'failed')
      || !sameTime && content.status !== 'failed'
      || citedByVerifier && (status === 'failed') !== (content.exit_code !== 0)
      || typeof content.task_id !== 'string' || !content.task_id) continue;
    return { status: 'ok', workspaceChangedPaths: [], workspaceChangeObservation: observation,
      content: { code: 'workspace_acceptance_receipt_reused', status: 'reused', executed: false, command,
        exit_code: content.exit_code!, original_task_id: content.task_id, original_call_id: previous.callId,
        evidence_event_id: event.eventId, verification_summary: citedByVerifier ? check?.safeSummary ?? '' : '',
        instruction: batchEvidence
          ? 'This exact check already ran in the current tool batch. Use the recorded result. Required verification still applies.'
          : status === 'blocked'
            ? 'The command succeeded on this revision. Resolve the scope issue in the verification summary before delivering.'
            : 'This workspace revision already has a verified command result. Use the recorded test result. After editing the workspace, the next revision can be checked.' } };
  }
}

export function sameAcceptanceWorkspace(observed: WorkspaceObservation, result: ToolResult) {
  return observed.status === 'ok' && observed.changedPaths.length === 0
    && result.workspaceChangeObservation?.contract === WORKSPACE_CHANGE_CONTRACT
    && observed.revision === result.workspaceChangeObservation.revision;
}
