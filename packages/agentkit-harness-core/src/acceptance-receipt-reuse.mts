import type { RunConfiguration, RunSnapshot, StoredRun, ToolCall, ToolResult, WorkspaceObservation } from './contracts.mjs';
import { workspaceAcceptanceCallId, workspaceAcceptanceCommand, workspaceReceiptDeliveryRequested } from './verification.mjs';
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

export function acceptanceReuseCommand(snapshot: RunSnapshot, config: RunConfiguration, call: ToolCall): string | null {
  const report = snapshot.verification;
  if (config.outputRecoveryPolicy !== 'response-boundary/v9' || snapshot.planMode?.active || snapshot.workspaceDirtySinceCheckpoint
    || snapshot.workspaceObservationStatus !== 'captured' || !snapshot.workspaceRevision
    || snapshot.checkpointWorkspaceRevision !== snapshot.workspaceRevision || snapshot.pendingGuidanceIds?.length
    || snapshot.queuedGuidance.length || report?.workspaceDependency !== 'required'
    || report.contractRevision !== config.contract.revision || report.workspaceRevision !== snapshot.workspaceRevision
    || !acceptanceReceiptStatus(config, report) || !workspaceReceiptDeliveryRequested(snapshot, config)) return null;
  const command = workspaceAcceptanceCommand(snapshot, config);
  return command && rootAcceptanceArguments(call, config, command) ? command : null;
}

/** Resolve only an original terminal command receipt cited by the current verifier. */
export function acceptanceReceiptToReuse(record: StoredRun, call: ToolCall, command: string,
  digest: (value: unknown) => string): ToolResult | undefined {
  const { snapshot, configuration } = record;
  const args = rootAcceptanceArguments(call, configuration, command);
  if (!args || acceptanceReuseCommand(snapshot, configuration, call) !== command) return;
  const required = configuration.contract.acceptance.find(item => item.required);
  const report = snapshot.verification;
  const status = acceptanceReceiptStatus(configuration, report);
  const check = report?.checks.find(item => item.id === required?.id && item.verifierId === required?.verifierRef
    && item.verifierVersion === required?.verifierVersion && item.verificationMethod === 'deterministic'
    && item.status === status);
  if (!check) return;
  const cited = new Set(check.evidenceRefs);
  const initialCommandId = configuration.hostVerification?.executorInitialEvidence === 'declared-scope/v1'
    && snapshot.context.executorInitialRead === snapshot.workspaceRevision && args.timeout == null
    ? workspaceAcceptanceCallId(snapshot, command, digest) : undefined;
  for (const event of record.events) {
    if (event.kind !== 'effect.settled' || event.turnId !== snapshot.turnId || !cited.has(event.eventId)) continue;
    const operationKey = event.payload.operationKey;
    const original = record.intents.find(intent => intent.operationKey === operationKey && intent.kind === 'tool');
    const calls = original?.payload.calls as ToolCall[] | undefined;
    const previous = calls?.length === 1 ? calls[0] : undefined;
    const previousArgs = previous && rootAcceptanceArguments(previous, configuration, command);
    if (!previous || !previousArgs || previous.callId === call.callId
      || previousArgs.timeout !== args.timeout && previous.callId !== initialCommandId) continue;
    const receipt = record.receipts.find(item => item.operationKey === operationKey && item.status === 'committed');
    const results = receipt?.result.results as ToolResult[] | undefined;
    const result = results?.length === 1 ? results[0] : undefined;
    const observation = result?.workspaceChangeObservation;
    const content = result?.content;
    if (result?.status !== 'ok' || result.workspaceChangedPaths?.length !== 0 || observation?.status !== 'captured'
      || observation.revision !== snapshot.workspaceRevision || !content || typeof content !== 'object' || Array.isArray(content)
      || content.ok !== true || content.backend !== 'sandbox/local_process' || content.command !== command
      || content.evidence_incomplete !== false || !Number.isSafeInteger(content.exit_code)
      || (status === 'failed' ? content.status !== 'failed' || content.exit_code === 0
        : content.status !== 'completed' || content.exit_code !== 0)
      || typeof content.task_id !== 'string' || !content.task_id) continue;
    return { status: 'ok', workspaceChangedPaths: [], workspaceChangeObservation: observation,
      content: { code: 'workspace_acceptance_receipt_reused', status: 'reused', executed: false, command,
        exit_code: content.exit_code!, original_task_id: content.task_id, original_call_id: previous.callId,
        evidence_event_id: event.eventId, verification_summary: check.safeSummary ?? '',
        instruction: status === 'blocked'
          ? 'The command succeeded on this revision. Resolve the scope issue in the verification summary before delivering.'
          : 'This workspace revision already has a verified command result. Use the recorded test result. After editing the workspace, the next revision can be checked.' } };
  }
}

export function sameAcceptanceWorkspace(observed: WorkspaceObservation, result: ToolResult) {
  return observed.status === 'ok' && observed.changedPaths.length === 0
    && result.workspaceChangeObservation?.contract === WORKSPACE_CHANGE_CONTRACT
    && observed.revision === result.workspaceChangeObservation.revision;
}
