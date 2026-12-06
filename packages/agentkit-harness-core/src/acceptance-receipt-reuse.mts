import type { RunConfiguration, RunSnapshot, StoredRun, ToolCall, ToolResult, WorkspaceObservation } from './contracts.mjs';
import { canRequestReasoningRepair, workspaceAcceptanceCallId, workspaceAcceptanceCommand, workspaceReceiptDeliveryRequested } from './verification.mjs';
import { parseNativeJson } from './model-json.mjs';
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

export function acceptanceReuseCommand(snapshot: RunSnapshot, config: RunConfiguration, call: ToolCall): string | null {
  const command = workspaceAcceptanceCommand(snapshot, config);
  if (!command || !rootAcceptanceArguments(call, config, command)) return null;
  return verifierConfirmsAcceptance(snapshot, config) || precedingAcceptanceIds(snapshot, config, call, command)
    ? command : null;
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
  if (!previousInBatch && !verifierAllowsReuse) return;
  const required = configuration.contract.acceptance.find(item => item.required);
  const report = snapshot.verification;
  const status = acceptanceReceiptStatus(configuration, report);
  const check = verifierAllowsReuse ? report?.checks.find(item => item.id === required?.id && item.verifierId === required?.verifierRef
    && item.verifierVersion === required?.verifierVersion && item.verificationMethod === 'deterministic'
    && item.status === status) : undefined;
  if (!check && !previousInBatch) return;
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
  for (const event of record.events) {
    if (event.kind !== 'effect.settled' || event.turnId !== snapshot.turnId) continue;
    const operationKey = event.payload.operationKey;
    const citedByVerifier = cited.has(event.eventId);
    const batchEvidence = typeof operationKey === 'string' && batchOperations.has(operationKey);
    if (!citedByVerifier && !batchEvidence) continue;
    const original = record.intents.find(intent => intent.operationKey === operationKey && intent.kind === 'tool');
    const calls = original?.payload.calls as ToolCall[] | undefined;
    const previous = calls?.length === 1 ? calls[0] : undefined;
    const previousArgs = previous && rootAcceptanceArguments(previous, configuration, command);
    if (!previous || !previousArgs || previous.callId === call.callId
      || previousArgs.timeout !== args.timeout && (!citedByVerifier || previous.callId !== initialCommandId)) continue;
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
      || citedByVerifier && (status === 'failed') !== (content.exit_code !== 0)
      || typeof content.task_id !== 'string' || !content.task_id) continue;
    return { status: 'ok', workspaceChangedPaths: [], workspaceChangeObservation: observation,
      content: { code: 'workspace_acceptance_receipt_reused', status: 'reused', executed: false, command,
        exit_code: content.exit_code!, original_task_id: content.task_id, original_call_id: previous.callId,
        evidence_event_id: event.eventId, verification_summary: citedByVerifier ? check?.safeSummary ?? '' : '',
        instruction: !citedByVerifier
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

function currentOutputRepair(snapshot: RunSnapshot) {
  const recovery = snapshot.context.acceptanceOutputRepair;
  return recovery && typeof recovery === 'object' && !Array.isArray(recovery)
    && recovery.goalRevision === snapshot.goalRevision && recovery.workspaceRevision === snapshot.workspaceRevision
    ? recovery : undefined;
}

export function acceptanceOutputRepairFocused(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  return currentOutputRepair(snapshot)?.nextModelCall === snapshot.usage.modelCalls
    && !!config.hostVerification?.workspaceScopePath && verifierConfirmsAcceptance(snapshot, config)
    && canRequestReasoningRepair(snapshot, config, config.tools) && snapshot.backgroundCommands.every(row => row.notified);
}

/** A short, complete output already in this Run can answer two repeated reads
 * without making the next repair depend on a third read of the same log. */
export function observeCoveredAcceptanceOutput(snapshot: RunSnapshot, config: RunConfiguration, call: ToolCall, result: ToolResult) {
  if (call.name !== 'read_command_output' || call.wireArgumentsInvalid || result.status !== 'ok') return undefined;
  const command = workspaceAcceptanceCommand(snapshot, config), prior = currentOutputRepair(snapshot);
  if (!command || prior?.nextModelCall !== undefined || !config.hostVerification?.workspaceScopePath
    || !verifierConfirmsAcceptance(snapshot, config) || !canRequestReasoningRepair(snapshot, config, config.tools)
    || snapshot.backgroundCommands.some(row => !row.notified)) return undefined;
  const taskId = call.arguments.task_id, page = result.content;
  if (typeof taskId !== 'string' || !snapshot.backgroundCommands.some(row => row.ref.taskId === taskId
    && row.ref.sourceRunId === snapshot.runId)
    || !page || typeof page !== 'object' || Array.isArray(page) || page.ok !== true || page.task_id !== taskId
    || page.status !== 'failed' || page.evidence_incomplete !== false) return undefined;
  const encoder = new TextEncoder();
  const complete = snapshot.messages.some(message => {
    if (message.history || message.role !== 'tool' || message.name !== 'run_command' || message.toolOutcome !== 'ok'
      || message.content.length > 12_000) return false;
    try {
      const raw = parseNativeJson(message.content);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const output = raw.status === 'ok' ? raw.content : raw;
      if (!output || typeof output !== 'object' || Array.isArray(output) || output.ok !== true
        || output.task_id !== taskId || output.command !== command || output.status !== 'failed'
        || output.backend !== 'sandbox/local_process' || output.evidence_incomplete !== false
        || output.output_may_be_truncated !== false || output.output_budget != null
        || typeof output.stdout !== 'string' || typeof output.stderr !== 'string') return false;
      const observed = output.workspace_observation;
      const stdoutBytes = encoder.encode(output.stdout).length, stderrBytes = encoder.encode(output.stderr).length;
      return !!observed && typeof observed === 'object' && !Array.isArray(observed) && observed.status === 'captured'
        && observed.revision === snapshot.workspaceRevision
        && stdoutBytes + stderrBytes <= 4096 && output.stdout_cursor === stdoutBytes && output.stderr_cursor === stderrBytes
        && typeof page.stdout_cursor === 'number' && Number.isSafeInteger(page.stdout_cursor)
        && page.stdout_cursor >= 0 && page.stdout_cursor <= stdoutBytes
        && typeof page.stderr_cursor === 'number' && Number.isSafeInteger(page.stderr_cursor)
        && page.stderr_cursor >= 0 && page.stderr_cursor <= stderrBytes;
    } catch { return false; }
  });
  if (!complete) return undefined;
  return { goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision, taskId,
    ...(prior?.taskId === taskId ? { nextModelCall: snapshot.usage.modelCalls } : {}) };
}
