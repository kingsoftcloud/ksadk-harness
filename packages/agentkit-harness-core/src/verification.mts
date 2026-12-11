import type { CompletionCandidate, RunConfiguration, RunSnapshot, ToolCall, ToolDefinition, ToolResult, VerificationReport, WorkspaceObservation } from './contracts.mjs';
import { fullBudgetOutputRecovery } from './response-continuation.mjs';
import { canonical, invariant } from './values.mjs';
import { toolInputRejection } from './tool-input.mjs';
import { outstandingChildCalls } from './child-budget.mjs';
import { NativePolicyRegistry } from './policy-registry.mjs';
import { deliveryScopeEnabled, currentDeliveryManifest } from './deliverables.mjs';
import { workspaceObservationSubject } from './workspace-subject.mjs';

function modelFeedbackItem(check: VerificationReport['checks'][number]) {
  return { id: check.id, status: check.status, safeSummary: check.safeSummary ?? '', repairable: check.repairable === true };
}

/** Missing observation is not a positive observation of change. Only two
 * observed revisions can establish that a candidate's workspace is stale. */
export function candidateWorkspaceContinuity(candidate: CompletionCandidate, observation: WorkspaceObservation,
  subject: string | null = null): 'same' | 'changed' | 'unobserved' {
  if (candidate.workspaceSubject !== undefined && candidate.workspaceSubject !== subject) return 'unobserved';
  if (observation.status !== 'ok' || !observation.revision || !candidate.workspaceRevision) return 'unobserved';
  return candidate.workspaceRevision === observation.revision ? 'same' : 'changed';
}

const workspaceCommandVerifier = 'engine.workspace-command-receipt';
const declaredCommand = /^(?:验收命令|Acceptance command)\s*[:：]\s*`([^`\r\n]{1,1024})`[。.]?$/i;
const receiptDelivery = /^(?:交付方式[：:]\s*以工作区和验收回执交付|Delivery:\s*workspace and acceptance receipt)[。.]?$/i;
const standaloneCommand = /^(?:Run[ \t]+|运行[ \t]*)`((?:npm|pnpm|yarn|bun) test|node --test|python3? -m pytest)`[。.]?$/i;
const codeFence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const indentedCode = /^(?: {4}|\t)/;

export interface WorkspaceReceiptDeclaration { delivery: boolean; command: string | null; single: boolean; }

/** The declarations that end the user's goal: one acceptance command, optionally preceded by the
 * delivery line. Only lines outside code fences and indented code count, so an example in the
 * body, a fenced block left open, or a quoted line is never a declaration. Blank lines between
 * the two declarations are ignored. */
export function declaredWorkspaceReceipt(goal: string): WorkspaceReceiptDeclaration {
  const lines = goal.trimEnd().split(/\r\n|\r|\n/), fenced = new Set<number>();
  let fence: string | undefined;
  lines.forEach((line, index) => {
    const marker = codeFence.exec(line);
    if (fence === undefined) {
      if (!marker) return;
      fence = marker[1]!;
    } else if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
    fenced.add(index);
  });
  const trailing: string[] = [];
  for (let index = lines.length - 1; index >= 0 && trailing.length < 2; index--) {
    // A fenced or indented line ends the declarations; an empty line only separates them.
    if (fenced.has(index) || indentedCode.test(lines[index]!)) break;
    if (lines[index]!.trim()) trailing.push(lines[index]!.trim());
  }
  const command = declaredCommand.exec(trailing[0] ?? '')?.[1]?.trim() || null;
  // Two command lines declare two commands, which a single receipt cannot verify.
  const single = command !== null && !declaredCommand.test(trailing[1] ?? '');
  // Delivery is requested only together with a well-formed command to verify it.
  return { command, single, delivery: command !== null && receiptDelivery.test(trailing[1] ?? '') };
}

/** Exact command the routed lead's native command dispatcher admits at the workspace root. */
export function routedLeadCommand(goal: string): string | undefined {
  return declaredWorkspaceReceipt(goal).command ?? undefined;
}

function executorWorkspaceCommand(config: RunConfiguration): string | null {
  const owner = config.childOwnerBinding, verifier = config.hostVerification;
  return owner?.role === 'routemind-executor' && owner.deliveryMode === 'foreground'
    && verifier?.verifierRef === workspaceCommandVerifier && verifier.verifierVersion === '3'
    ? verifier.executorCommand ?? null : null;
}

export function workspaceRepairTarget(config: RunConfiguration): string | undefined {
  const verifier = config.hostVerification;
  if (!config.childOwnerBinding) return verifier?.workspaceScopePath;
  return executorWorkspaceCommand(config) && verifier?.executorInitialEvidence === 'declared-scope/v1'
    ? verifier.executorTarget : undefined;
}

export function workspaceAcceptanceCommand(snapshot: RunSnapshot, config: RunConfiguration): string | null {
  const binding = config.hostVerification, required = config.contract.acceptance.filter(check => check.required);
  if (binding?.verifierRef !== workspaceCommandVerifier || binding.contextSourceId !== null
    || required.length !== 1 || required[0]!.verifierRef !== binding.verifierRef
    || required[0]!.verifierVersion !== binding.verifierVersion || required[0]!.verificationMethod !== 'deterministic') return null;
  const executorCommand = executorWorkspaceCommand(config);
  if (executorCommand) return executorCommand;
  // The declaration bound at the engine entry wins. Only Runs stored without one are read from their goal.
  if (binding.acceptanceCommand !== undefined) return binding.acceptanceCommand;
  if (binding.verifierVersion !== '1') {
    return binding.verifierVersion === '2' && !/[\r\n]/.test(snapshot.goal.trim())
      ? standaloneCommand.exec(snapshot.goal.trim())?.[1]?.trim() || null : null;
  }
  const declared = declaredWorkspaceReceipt(snapshot.goal);
  return declared.single ? declared.command : null;
}

/** The names a source file imports its modules by: the last part of a Python module path, or the
 * name of a relative file a JavaScript source requires or imports. */
export function importedStems(content: string): string[] {
  const stems = new Set<string>();
  for (const match of content.matchAll(/^\s*(?:from\s+[\w.]+\s+import\s+[\w.,\s*]+|import\s+[\w.,\s]+)/gm))
    for (const name of match[0].match(/[\w.]+/g) ?? []) { const last = name.split('.').filter(Boolean).at(-1); if (last && last !== 'import' && last !== 'from') stems.add(last); }
  for (const match of content.matchAll(/(?:require\(\s*|from\s+)['"](\.[./][^'"]+)['"]/g)) {
    const last = match[1]!.split('/').filter(Boolean).at(-1); if (last) stems.add(last.replace(/\.[A-Za-z0-9]{1,6}$/, ''));
  }
  return [...stems];
}

/** Workspace files that the output of the failed check locates. A JavaScript stack names them as
 * `path:line`, a Python traceback as `File "<path>", line <n>`. The frames of a traceback come
 * first, the failing line before its callers. A path below the task directory is reduced to its
 * workspace-relative part. Frames of libraries elsewhere are left out when the traceback also
 * names a file of the task. */
export function positionLocator(config: RunConfiguration) {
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

export function failureLocatedPaths(snapshot: RunSnapshot, config: RunConfiguration): string[] {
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
export function failureReportedPaths(snapshot: RunSnapshot, config: RunConfiguration): string[] {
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

/** How closely a file relates to a failed check: 0 the source it locates, 1 a file it reports, 2 a file
 * the acceptance command names, 2.5 a module that imports one of those, 3 a module those import, 3.5 the
 * data of the check, 4 other code, 5 other tables of values. A table that a file of the first four kinds refers to by name is the data of the
 * check. The pages are what the Run has read of each file, by path. The modules come from the files the
 * failure names, or from the files named for it: the file under repair is one of them when the output
 * of the check names only its test. */
export function supportRelation(located: string[], reported: string[], command: string | null, pages: Map<string, string>,
  importers: string[] = reported.length ? reported : located): (path: string) => number {
  const bare = (path: string) => path.replace(/^\.\//, '');
  located = located.map(bare); reported = reported.map(bare);
  // The words of the acceptance command that are file names, such as the test it runs.
  const named = (command ?? '').split(/[\s'"`;&|<>()$]+/).map(bare).filter(token => token.includes('.'));
  // The modules the files the failure points at import are what a repair of them runs through.
  const stems = new Set<string>();
  for (const path of importers) for (const stem of importedStems(pages.get(bare(path)) ?? '')) stems.add(stem);
  const table = /\.(?:jsonl?|csv|tsv)$/i, base = (path: string) => bare(path).split('/').pop()!.toLowerCase();
  const stem = (path: string) => path.split('/').at(-1)!.replace(/\.[A-Za-z0-9]{1,6}$/, '');
  // The modules through which a check reaches those files: the entry point of the task imports the file
  // under repair, as the bridge of the parser checkpoint imports its solution. Ranked with the other
  // code the Run had read, it was left out of the first request, and the takeover models read it in
  // their first request in ten of twelve recorded rounds.
  const under = new Set(importers.map(path => stem(bare(path)))), entry = new Set<string>();
  for (const [path, content] of pages) if (importedStems(content).some(item => under.has(item))) entry.add(bare(path));
  const code = (path: string) => located.includes(bare(path)) ? 0 : reported.includes(bare(path)) ? 1 : named.includes(bare(path)) ? 2
    : stems.has(stem(path)) ? 3 : entry.has(bare(path)) ? 2.5 : table.test(path) ? 5 : 4;
  const data = new Set<string>();
  for (const [path, content] of pages) if (code(path) < 4)
    for (const match of content.matchAll(/[A-Za-z0-9_./-]+\.(?:jsonl?|csv|tsv)\b/gi)) data.add(match[0].split('/').pop()!.toLowerCase());
  return path => code(path) === 5 && data.has(base(path)) ? 3.5 : code(path);
}

export function deadlineAcceptanceReason(snapshot: RunSnapshot): string | null {
  const handoff = snapshot.context.deadlineAcceptance;
  return handoff && typeof handoff === 'object' && !Array.isArray(handoff)
    && handoff.goalRevision === snapshot.goalRevision && typeof handoff.reason === 'string' ? handoff.reason : null;
}

export function handoffToDeadlineAcceptance(snapshot: RunSnapshot, config: RunConfiguration,
  changes: Partial<RunSnapshot>, available: boolean): Partial<RunSnapshot> {
  if (!available || changes.phase !== 'paused' || !['output_recovery_deadline', 'routing_delivery_time_unavailable'].includes(changes.reason ?? '')
    || !workspaceAcceptanceCommand(snapshot, config)) return changes;
  return { ...changes, phase: 'preparing_context', reason: null, resumePhase: null, reasoningStallRetry: false,
    context: { ...(changes.context ?? snapshot.context), deadlineAcceptance: { goalRevision: snapshot.goalRevision, reason: changes.reason! } } };
}

function acceptanceTiming(snapshot: RunSnapshot, commandDigest: string) {
  const timing = snapshot.context.workspaceAcceptanceTiming;
  return timing && typeof timing === 'object' && !Array.isArray(timing)
    && timing.goalRevision === snapshot.goalRevision && timing.commandDigest === commandDigest
    && typeof timing.maxElapsedMs === 'number' && typeof timing.lastWorkspaceRevision === 'string'
    && typeof timing.comparableRevisions === 'number'
    ? { maxElapsedMs: timing.maxElapsedMs, lastWorkspaceRevision: timing.lastWorkspaceRevision,
      comparableRevisions: timing.comparableRevisions } : null;
}

/** Learn the duration only from a settled foreground command at the nominated workspace revision. */
export function observeAcceptanceTiming(snapshot: RunSnapshot, config: RunConfiguration, changes: Partial<RunSnapshot>,
  calls: ToolCall[], results: ToolResult[], elapsedMs: number, digest: (value: unknown) => string): void {
  if (config.limits.maxWallMs === null || config.limits.finalizationReserveWallMs <= 0 || calls.length !== 1
    || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || !workspaceReceiptDeliveryRequested(snapshot, config)) return;
  const [call] = calls, [result] = results;
  if (!call || call.name !== 'run_command' || call.arguments.background || call.arguments.env
    || call.arguments.sandbox_permissions || call.arguments.timeout != null
    || call.arguments.cwd != null && call.arguments.cwd !== '.') return;
  const command = workspaceAcceptanceCommand(snapshot, config);
  if (!command || call.arguments.command !== command || result?.status !== 'ok') return;
  const { content, workspaceChangeObservation: observation } = result;
  if (!content || typeof content !== 'object' || Array.isArray(content) || content.backend !== 'sandbox/local_process'
    || content.command !== command || content.evidence_incomplete !== false || !Number.isSafeInteger(content.exit_code)
    || !(content.status === 'completed' || content.status === 'failed' && content.exit_code !== 0)
    || observation?.status !== 'captured' || !snapshot.workspaceRevision || observation.revision !== snapshot.workspaceRevision
    || result.workspaceChangedPaths?.length !== 0) return;
  const commandDigest = digest(command), previous = acceptanceTiming(snapshot, commandDigest);
  const comparableRevisions = previous && (previous.comparableRevisions >= 2 || previous.lastWorkspaceRevision !== observation.revision) ? 2 : 1;
  changes.context = { ...(changes.context ?? snapshot.context), workspaceAcceptanceTiming: { goalRevision: snapshot.goalRevision,
    commandDigest, comparableRevisions, lastWorkspaceRevision: observation.revision,
    maxElapsedMs: Math.max(previous?.maxElapsedMs ?? 0, elapsedMs) } };
}

/** The seconds a run of the declared check is allowed: twice the longest settled run beside the time kept
 * for delivery, once two revisions of the Run have been compared. */
export function acceptanceCommandTimeout(snapshot: RunSnapshot, config: RunConfiguration, command: string,
  digest: (value: unknown) => string): number | null {
  const reserve = config.limits.finalizationReserveWallMs;
  if (config.limits.maxWallMs === null || reserve <= 0) return null;
  const timing = acceptanceTiming(snapshot, digest(command));
  if (!timing || timing.comparableRevisions < 2) return null;
  return Math.ceil(Math.max(2 * timing.maxElapsedMs, reserve) / 1000);
}

/** A run of the declared check that did not end in the time the host allows for it. The content it ran
 * on keeps that result while the workspace stays as it is: a bounded takeover is not given that time
 * again for the same content. On the parser checkpoint a change of the takeover model kept the check
 * from ending: the host ran the check on the same content again at the final answer, waited as long as
 * before, and the Run ended with the time of a repair spent on waiting. The mark leaves with the next
 * change of the workspace or with a run of the check that ends. Only a bounded takeover is marked: a Run
 * that goes on without one runs the check on that content again, as it did before. */
export function observeAcceptanceTimeout(snapshot: RunSnapshot, config: RunConfiguration, changes: Partial<RunSnapshot>,
  calls: ToolCall[], results: ToolResult[]): void {
  if (snapshot.executionRoutingTakeover?.active?.budgetRunId !== snapshot.runId) return;
  const command = workspaceAcceptanceCommand(snapshot, config);
  if (!command || !workspaceReceiptDeliveryRequested(snapshot, config)) return;
  const call = calls[0], result = results[0], observation = result?.workspaceChangeObservation;
  const content = result?.content && typeof result.content === 'object' && !Array.isArray(result.content) ? result.content : null;
  const acceptance = calls.length === 1 && !!call && call.name === 'run_command' && call.arguments.command === command && result?.status === 'ok'
    && !!content && content.command === command && observation?.status === 'captured';
  const timedOut = acceptance && !!call && content.status === 'timed_out' && typeof observation.revision === 'string';
  if (results.some(item => item.workspaceChangedPaths?.length) || acceptance && !timedOut) {
    if (snapshot.context.workspaceAcceptanceTimeout === undefined) return;
    const { workspaceAcceptanceTimeout: _mark, ...context } = changes.context ?? snapshot.context;
    changes.context = context;
  } else if (timedOut && call) {
    changes.context = { ...(changes.context ?? snapshot.context), workspaceAcceptanceTimeout: { goalRevision: snapshot.goalRevision,
      command, callId: call.callId, revision: observation.revision as string, seconds: content.process_timeout_seconds ?? null } };
  }
}

export function acceptanceTimedOut(snapshot: RunSnapshot, config: RunConfiguration): { callId: string; seconds: unknown } | undefined {
  const mark = snapshot.context.workspaceAcceptanceTimeout, command = workspaceAcceptanceCommand(snapshot, config);
  if (!command || !mark || typeof mark !== 'object' || Array.isArray(mark) || mark.goalRevision !== snapshot.goalRevision
    || mark.command !== command || typeof mark.callId !== 'string') return undefined;
  return { callId: mark.callId, seconds: mark.seconds };
}

/** The declared command to run for a revision whose required check has no receipt. A report
 * left by a repeated final answer already names the current revision, so that command can
 * be run before any checkpoint of the revision exists. */
export function pendingAcceptanceTool(snapshot: RunSnapshot, config: RunConfiguration, digest: (value: unknown) => string,
  repeatedFinalAnswer = false): ToolCall | null {
  const command = workspaceAcceptanceCommand(snapshot, config), report = snapshot.verification;
  const tool = config.tools.find(tool => tool.name === 'run_command');
  if (!command || !report || report.contractRevision !== config.contract.revision || report.workspaceDependency !== 'required'
    || !snapshot.workspaceRevision || report.workspaceRevision !== snapshot.workspaceRevision
    || !repeatedFinalAnswer && snapshot.workspaceDirtySinceCheckpoint
    // The check did not end on this content in the time the host allows for a run of it. A bounded
    // takeover repairs instead of waiting for the same result once more.
    || snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId && !!acceptanceTimedOut(snapshot, config)
    || !report.checks.some(check => check.status === 'not_run' && check.repairable && check.verifierId === workspaceCommandVerifier
      && check.evidenceRefs?.length)
    || !tool
    || config.contract.allowedToolNames !== null && !config.contract.allowedToolNames.includes('run_command')) return null;
  const callId = workspaceAcceptanceCallId(snapshot, command, digest);
  if (snapshot.messages.some(message => message.toolCalls?.some(call => call.callId === callId))) return null;
  const acceptance = { callId, name: 'run_command', arguments: { command } };
  const reserve = config.limits.finalizationReserveWallMs;
  const timeout = acceptanceCommandTimeout(snapshot, config, command, digest);
  // Keep room for the supervisor to settle the process and for the model to use the failed receipt.
  if (timeout === null || tool.workspaceChangePolicy !== 'observed-command/v1'
    || config.limits.maxWallMs! - snapshot.activeElapsedMs <= timeout * 1000 + reserve) return acceptance;
  const bounded = { ...acceptance, arguments: { command, timeout } };
  return toolInputRejection(tool, bounded) ? acceptance : bounded;
}

export function workspaceAcceptanceCallId(snapshot: Pick<RunSnapshot, 'goalRevision' | 'workspaceRevision'>,
  command: string, digest: (value: unknown) => string): string {
  return 'acceptance-' + digest([snapshot.goalRevision, snapshot.workspaceRevision, command]).slice(0, 32);
}

export function commandOnlyFinalText(snapshot: RunSnapshot, config: RunConfiguration): string | null {
  const command = workspaceAcceptanceCommand(snapshot, config);
  if (!command || !snapshot.goal.trim() || /[\r\n]/.test(snapshot.goal.trim()) || config.contract.constraints.length
    || config.contract.finalSubmissionSchema !== null || config.contract.finalOutputFormat !== 'text'
    || snapshot.todos?.items.some(item => item.status !== 'completed')
    || snapshot.browserReobservationRefs?.length || snapshot.pendingGuidanceIds?.length || snapshot.queuedGuidance.length
    || snapshot.verification?.status !== 'passed' || snapshot.verification.workspaceDependency !== 'required'
    || snapshot.verification.workspaceRevision !== snapshot.workspaceRevision
    || !snapshot.verification.checks.some(check => check.status === 'passed' && check.evidenceRefs?.length
      && check.verifierId === workspaceCommandVerifier)) return null;
  return /^(?:验收命令|运行)/.test(snapshot.goal.trim())
    ? `验收命令 \`${command}\` 已通过。` : `The required command \`${command}\` passed.`;
}

/** A passing checkpoint may close a workspace delivery when we already know
 * which result to deliver. A test receipt alone does not establish a required
 * model answer, undeclared artifacts, or external work. The delivery bound at
 * the engine entry is read first; a Run stored without it keeps its own declarations. */
export function workspaceReceiptDeliveryRequested(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  if (config.contract.constraints.length || config.contract.finalSubmissionSchema !== null
    || config.contract.finalOutputFormat !== 'text') return false;
  const bound = config.hostVerification?.workspaceReceiptDelivery;
  return executorWorkspaceCommand(config) !== null
    || (bound === undefined ? declaredWorkspaceReceipt(snapshot.goal).delivery : bound);
}

export function boundWorkspaceReceiptDelivery(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  return workspaceReceiptDeliveryRequested(snapshot, config) && workspaceAcceptanceCommand(snapshot, config) !== null;
}

/** Explicit receipt delivery can use the final available model call to repair
 * the workspace. A fresh independently verified receipt still gates delivery. */
export function workspaceReceiptRepairPending(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  return workspaceReceiptDeliveryRequested(snapshot, config) && currentWorkspaceCheckNeedsRepair(snapshot, config);
}

export function canRequestReasoningRepair(snapshot: RunSnapshot, config: RunConfiguration, tools: ToolDefinition[]): boolean {
  return config.outputRecoveryPolicy === 'response-boundary/v9' && !snapshot.planMode?.active
    && !snapshot.pendingGuidanceIds?.length && !snapshot.queuedGuidance.length && workspaceReceiptRepairPending(snapshot, config)
    && tools.some(tool => tool.name === 'edit_workspace_file' || tool.name === 'write_workspace_file');
}

export function shouldReviewReasoningRepair(snapshot: RunSnapshot, config: RunConfiguration, tools: ToolDefinition[]): boolean {
  const evidence = snapshot.executionRoutingEvidence;
  const failure = evidence?.failure;
  return snapshot.context.reasoningRepairGoalRevision === snapshot.goalRevision
    && snapshot.context.reasoningRepairReviewedGoalRevision !== snapshot.goalRevision
    && evidence?.goalRevision === snapshot.goalRevision && !!failure
    && failure.workspaceRevision === snapshot.workspaceRevision && failure.failedEdits >= 2
    && canRequestReasoningRepair(snapshot, config, tools);
}

export function currentWorkspaceCheckNeedsRepair(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  const report = snapshot.verification;
  return !!workspaceAcceptanceCommand(snapshot, config)
    && snapshot.workspaceRevision !== null && snapshot.checkpointWorkspaceRevision === snapshot.workspaceRevision
    && report?.workspaceDependency === 'required' && report.workspaceRevision === snapshot.workspaceRevision
    && report.contractRevision === config.contract.revision && snapshot.repairs < config.limits.maxRepairs
    && report.checks.some(check => check.status === 'failed' && check.repairable
      && check.verifierId === workspaceCommandVerifier && check.verificationMethod === 'deterministic' && check.evidenceRefs?.length);
}

export function verifiedWorkspaceFinalText(snapshot: RunSnapshot, config: RunConfiguration): string | null {
  const command = workspaceAcceptanceCommand(snapshot, config), candidate = snapshot.candidate, report = snapshot.verification;
  const [required] = config.contract.acceptance.filter(check => check.required);
  if (!command || candidate?.purpose !== 'checkpoint' || !candidate.binding
    || !snapshot.workspaceRevision || snapshot.workspaceObservationStatus !== 'captured'
    || candidate.goalRevision !== snapshot.goalRevision || candidate.workspaceRevision !== snapshot.workspaceRevision
    || !report || report.candidateId !== candidate.candidateId || report.status !== 'passed'
    || report.contractRevision !== config.contract.revision || report.workspaceDependency !== 'required'
    || report.workspaceRevision !== snapshot.workspaceRevision || canonical(report.binding ?? null) !== canonical(candidate.binding)
    || !report.checks.some(check => check.id === required?.id && check.status === 'passed'
      && check.verifierId === required.verifierRef && check.verifierVersion === required.verifierVersion
      && check.verificationMethod === 'deterministic' && check.evidenceRefs?.length)
    || config.contract.constraints.length || config.contract.finalSubmissionSchema !== null
    || config.contract.finalOutputFormat !== 'text' || snapshot.planMode
    || snapshot.verificationToolCalls !== snapshot.usage.toolCalls || snapshot.pendingTools.length
    || snapshot.pendingInteraction || snapshot.toolReconciliation || snapshot.backgroundCommands.some(command => !command.notified)
    || snapshot.todos?.items.some(item => item.status !== 'completed') || snapshot.deliveryReview
    || snapshot.browserSessionRefs?.length || snapshot.browserReobservationRefs?.length
    || snapshot.pendingGuidanceIds?.length || snapshot.queuedGuidance.length
    || snapshot.messages.some(message => !message.history && message.kind === 'guidance')) return null;

  const manifest = currentDeliveryManifest(snapshot);
  const artifacts = manifest?.artifacts ?? [];
  if (!workspaceReceiptDeliveryRequested(snapshot, config) || (manifest
    ? !candidate.workspaceSubject || candidate.workspaceSubject !== snapshot.workspaceObservationSubject
      || !artifacts.length || artifacts.some(artifact => artifact.kind !== 'file')
    : !snapshot.workspaceModifiedPaths.length)) return null;

  const quote = (value: string) => JSON.stringify(value);
  const result = /[\u3400-\u9fff]/.test(snapshot.goal)
    ? '当前工作区的验收命令 ' + quote(command) + ' 已通过。'
    : 'The acceptance command ' + quote(command) + ' passed on the current workspace.';
  return artifacts.length ? result + '\n\n' + artifacts.map(artifact => '- ' + quote(artifact.path)).join('\n') : result;
}

function hasNewRepositoryTestReceipt(snapshot: RunSnapshot, config: RunConfiguration): boolean {
  // The bound command verifier owns the exact command and checks
  // receipts against the actual workspace. This only picks a time to ask it.
  if (config.hostVerification?.verifierRef !== workspaceCommandVerifier
    || snapshot.verificationToolCalls === snapshot.usage.toolCalls) return false;
  const declared = workspaceAcceptanceCommand(snapshot, config);
  let index = snapshot.messages.length - 1;
  while (index >= 0 && (snapshot.messages[index]!.role !== 'assistant' || snapshot.messages[index]!.history)) index--;
  const calls = snapshot.messages[index]?.toolCalls;
  if (!calls?.length) return false;
  for (const result of snapshot.messages.slice(index + 1)) {
    if (result.role !== 'tool' || result.history || result.name !== 'run_command'
      || !result.callId || result.toolOutcome && result.toolOutcome !== 'ok') continue;
    const args = calls.find(call => call.callId === result.callId && call.name === 'run_command')?.arguments;
    if (typeof args?.command !== 'string' || args.background
      || args.env && Object.keys(args.env).length
      || !(args.command.trim() === declared || config.hostVerification.verifierVersion === '2'
        && /^(?:(?:npm|pnpm|yarn|bun) test|node --test|python3? -m pytest)(?: 2>&1)?$/.test(args.command.trim()))) continue;
    try {
      const receipt = JSON.parse(result.content);
      if (receipt?.backend === 'sandbox/local_process' && receipt.evidence_incomplete === false
        && Number.isSafeInteger(receipt.exit_code)) return true;
    } catch { /* A preview with no complete exit status cannot trigger verification. */ }
  }
  return false;
}

/** Verify changed work while there is still model room to consume the observation. */
export function checkpointCandidate(snapshot: RunSnapshot, config: RunConfiguration,
  digest: (value: unknown) => string, finalizationBoundary = false): CompletionCandidate | null {
  const receiptBoundary = hasNewRepositoryTestReceipt(snapshot, config);
  const remaining = config.limits.maxModelCalls === null ? Infinity
    : config.limits.maxModelCalls - snapshot.usage.modelCalls - snapshot.descendantUsage.modelCalls - outstandingChildCalls(snapshot, 'model');
  const reserve = config.limits.verificationReserveModelCalls, idle = config.limits.verificationIdleToolCalls ?? 0;
  const budgetBoundary = reserve > 0 && Number.isFinite(remaining) && remaining <= reserve;
  const mustCheckBeforeFinalization = (finalizationBoundary || budgetBoundary) && !!workspaceAcceptanceCommand(snapshot, config)
    && snapshot.workspaceRevision !== snapshot.checkpointWorkspaceRevision;
  // A declared command verifies the workspace, even when the final delivery
  // artifacts have not been selected. Other checkpoints need their subjects.
  if (!receiptBoundary && !mustCheckBeforeFinalization && deliveryScopeEnabled(config) && !currentDeliveryManifest(snapshot)) return null;
  const idleBoundary = idle > 0 && snapshot.lastWorkspaceMutationToolCall != null
    && snapshot.usage.toolCalls - snapshot.lastWorkspaceMutationToolCall >= idle;
  const browserBoundary = !!config.workspaceObservationPolicy && snapshot.lastWebMutationToolCall != null
    && snapshot.lastWebMutationToolCall > (snapshot.checkpointWebMutationToolCall ?? 0)
    && snapshot.lastBrowserObservation?.toolCall === snapshot.usage.toolCalls
    && snapshot.usage.toolCalls >= snapshot.lastWebMutationToolCall;
  const workspaceBoundary = snapshot.workspaceDirtySinceCheckpoint && snapshot.workspaceRevision !== snapshot.checkpointWorkspaceRevision
    && (budgetBoundary || idleBoundary || browserBoundary);
  if (snapshot.browserReobservationRefs?.length || snapshot.workspaceRevision === null
    || !(receiptBoundary || mustCheckBeforeFinalization || remaining > 0 && snapshot.usage.toolCalls && workspaceBoundary)) return null;
  return sealCandidate({ candidateId: `${snapshot.runId}:checkpoint:${snapshot.goalRevision}:${snapshot.usage.modelCalls}:${snapshot.usage.toolCalls}`,
    text: '', purpose: 'checkpoint', goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision }, snapshot, config, digest);
}

/** A checkpoint only gives bounded repair feedback; even a pass cannot finish the Run. */
export function finishCheckpoint(snapshot: RunSnapshot, config?: RunConfiguration): Partial<RunSnapshot> {
  invariant(snapshot.candidate?.purpose === 'checkpoint' && snapshot.verification, 'checkpoint_report_missing');
  const checks = snapshot.verification.checks;
  const required = config && fullBudgetOutputRecovery(config)
    ? config.contract.acceptance.filter(check => check.required) : [];
  const verified = required.length > 0 && snapshot.verification.status === 'passed'
    && required.every(item => checks.some(check => check.id === item.id && check.status === 'passed'
      && check.verificationMethod === 'deterministic' && check.evidenceRefs?.length));
  const context = { ...snapshot.context };
  if (verified) delete context.reasoningRepairGoalRevision;
  if (verified && reasoningPhasePassed(snapshot)) delete context.reasoningOffGoalRevision;
  const checkpoint = { ...snapshot, checkpointWorkspaceRevision: snapshot.workspaceRevision };
  // What the instruction says of the host holds for a bounded takeover only: outside one the host runs
  // the check on that content again, and the model keeps the instruction it had.
  const timedOut = config && snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId
    ? acceptanceTimedOut(checkpoint, config) : undefined;
  const repairInstruction = config && shouldReviewReasoningRepair(checkpoint, config, config.tools)
    ? 'Two successive repairs still failed the required check. Use the recorded failure and source to reconsider the implementation, then make one focused correction. Keep the declared edit scope. Do not rerun the failing command against the same revision. The host verifies the next workspace revision.'
    : 'The required check failed on the current workspace. Take one concrete action to repair the reported failure in the next tool call. Reuse exact source already read; read again only if necessary. Do not rerun the failing command against the same revision. The host verifies the next workspace revision before delivery.';
  // A check that did not end may be reported by the verifier as not observed, which reads to a model
  // like a missing record. The cause is the content of the revision, and the repair is the model's to
  // make. Where the verifier reports the check as failed, its own repair instruction stands.
  const timedOutInstruction = 'The declared check did not end within the ' + String(timedOut?.seconds)
    + ' seconds the host allows for a run of it on the current workspace revision. A revision on which the check does not end cannot be delivered, and the host does not run the check again on the same content. Change the source so that the check ends, in the next tool call; the host checks the next workspace revision.';
  return { phase: 'preparing_context', candidate: null, preparedContext: null, outcome: null, reason: null,
    ...(verified && (snapshot.context.reasoningRepairGoalRevision !== undefined
      || snapshot.context.reasoningOffGoalRevision !== undefined) ? { context } : {}),
    ...(snapshot.providerRetryNotBefore === undefined ? {} : { retryNotBefore: Math.max(snapshot.retryNotBefore, snapshot.providerRetryNotBefore) }),
    checkpointWorkspaceRevision: snapshot.workspaceRevision, checkpointWebMutationToolCall: snapshot.lastWebMutationToolCall,
    workspaceDirtySinceCheckpoint: false,
    messages: checks.length ? [...snapshot.messages, { role: 'user', kind: 'verification_observation', content: canonical({
      instruction: verified
        ? 'The host has verified all required acceptance checks for the current workspace revision. Reuse this evidence. If the requested work is complete, deliver the final answer now. Only use tools for work or checks the user still needs.'
        : timedOut && snapshot.verification.status === 'unverified' && !config?.childOwnerBinding
          ? timedOutInstruction
          : config && workspaceReceiptRepairPending(checkpoint, config)
          ? repairInstruction
          : 'Repair observed failures and complete remaining acceptance checks before final delivery. Blocked checks were not verified; inspect their reported cause before treating them as passed.',
      ...(verified ? { passed: required.map(item => item.id) } : {}),
      contractRevision: snapshot.verification.contractRevision,
      failed: checks.filter(check => check.status === 'failed').map(modelFeedbackItem), blocked: checks.filter(check => check.status === 'blocked').map(modelFeedbackItem),
      notRun: checks.filter(check => check.status === 'not_run').map(modelFeedbackItem),
    }) }] : snapshot.messages };
}

/** Bind verification to the candidate, committed model context and host environment. */
export function sealCandidate(candidate: CompletionCandidate, snapshot: RunSnapshot, configuration: RunConfiguration,
  digest: (value: unknown) => string): CompletionCandidate {
  if (configuration.workspaceCapturePolicy === 'declared-subjects/v1') {
    const subject = workspaceObservationSubject(snapshot, configuration), key = subject ? digest(subject) : null;
    candidate = { ...candidate, workspaceSubject: key,
      workspaceRevision: key === (snapshot.workspaceObservationSubject ?? null) ? candidate.workspaceRevision : null };
  }
  return { ...candidate, binding: {
    subjectDigest: digest({ text: candidate.text, workspaceRevision: candidate.workspaceRevision,
      ...(candidate.workspaceSubject !== undefined ? { workspaceSubject: candidate.workspaceSubject } : {}),
      ...(candidate.purpose === 'checkpoint' ? { purpose: 'checkpoint' } : {}) }),
    subjectContextDigest: digest({ messages: snapshot.messages, goalRevision: candidate.goalRevision,
      configDigest: snapshot.configDigest, artifactRefs: snapshot.artifactRefs,
      ...(deliveryScopeEnabled(configuration) ? { deliveryManifest: snapshot.deliveryManifest ?? null } : {}),
      ...(snapshot.taskContract ? { taskContractDigest: snapshot.taskContractDigest } : {}),
      ...(snapshot.browserSessionRefs?.length || snapshot.lastBrowserObservation ? {
        browserSessionRefs: snapshot.browserSessionRefs, browserObservation: snapshot.lastBrowserObservation,
      } : {}) }),
    environmentDigest: configuration.hostBindingDigest,
  } };
}

/** Only a pass on the workspace revision in front of the model ends the repair phase without thinking. */
export function reasoningPhasePassed(snapshot: Pick<RunSnapshot, 'context' | 'workspaceRevision' | 'verification'>): boolean {
  return snapshot.context.reasoningOffGoalRevision !== undefined && snapshot.verification?.status === 'passed'
    && snapshot.verification.workspaceRevision === snapshot.workspaceRevision;
}

/** The repair phase without thinking has ended; every other context field is kept. */
export function endReasoningPhase(context: RunSnapshot['context']): RunSnapshot['context'] {
  const { reasoningOffGoalRevision: _ended, ...rest } = context;
  return rest;
}

/** Only a pinned required check with host-owned evidence can qualify completion. */
export function reduceVerification(snapshot: RunSnapshot, report: VerificationReport, config: RunConfiguration,
  digest: (value: unknown) => string = canonical, policies = new NativePolicyRegistry()): Partial<RunSnapshot> {
  invariant(['passed', 'failed', 'unverified'].includes(report.status) && Array.isArray(report.checks), 'invalid_verification_report');
  invariant(new Set(report.checks.map(check => check.id)).size === report.checks.length
    && report.checks.every(check => ['passed', 'failed', 'not_run', 'blocked', 'unverified'].includes(check.status)), 'invalid_verification_checks');
  let reportBound = false;
  const finish = (outcome: RunSnapshot['outcome'], reason: string): Partial<RunSnapshot> => ({
    pendingIntent: null, phase: 'finalizing', verification: report, outcome,
    verificationToolCalls: reportBound ? snapshot.usage.toolCalls : null,
    reason: snapshot.candidate?.purpose === 'checkpoint' ? `checkpoint_${reason}` : reason,
    // A pass on the workspace in front of the model ends the repair phase without thinking.
    ...(outcome === 'verified' && reasoningPhasePassed({ ...snapshot, verification: report })
      ? { context: endReasoningPhase(snapshot.context) } : {}),
    ...policies.forRun(config).review.scheduleDeliveryReview({ ...snapshot, verification: report,
      verificationToolCalls: reportBound ? snapshot.usage.toolCalls : null }, config, reason, digest),
  });
  const candidate = snapshot.candidate;
  invariant(candidate, 'verification_candidate_missing');
  const items = new Map(config.contract.acceptance.map(item => [item.id, item]));
  invariant(report.checks.every(check => items.has(check.id)), 'unknown_verification_check');
  if (report.candidateId !== candidate.candidateId) return finish('unverified', 'candidate_mismatch');
  if (report.contractRevision !== config.contract.revision) return finish('unverified', 'contract_revision_mismatch');
  if (!candidate.binding || !report.binding) return finish('unverified', 'subject_context_digest_missing');
  for (const key of ['subjectDigest', 'subjectContextDigest', 'environmentDigest'] as const) {
    if (report.binding[key] !== candidate.binding[key]) return finish('unverified', `${key}_mismatch`);
  }
  if (report.workspaceDependency === 'required' && (!candidate.workspaceRevision || !snapshot.workspaceRevision))
    return finish('unverified', 'workspace_observation_unavailable');
  if (report.workspaceDependency !== 'none' && config.workspaceCapturePolicy === 'declared-subjects/v1'
    && candidate.workspaceSubject !== (snapshot.workspaceObservationSubject ?? null))
    return finish('unverified', 'workspace_subject_mismatch');
  if (report.workspaceDependency !== 'none' && report.workspaceRevision !== candidate.workspaceRevision) return finish('unverified', 'candidate_workspace_changed');
  for (const check of report.checks) {
    const item = items.get(check.id)!;
    if (check.verifierId !== item.verifierRef || check.verifierVersion !== item.verifierVersion
      || check.verificationMethod !== item.verificationMethod) return finish('unverified', 'verifier_identity_mismatch');
    invariant(check.evidenceRefs === undefined || Array.isArray(check.evidenceRefs)
      && check.evidenceRefs.every(ref => typeof ref === 'string' && ref.trim()), 'invalid_verification_evidence');
  }
  reportBound = true;
  if (candidate.purpose === 'checkpoint' && deliveryScopeEnabled(config)
    && report.checks.some(check => check.status === 'blocked' && items.get(check.id)?.required))
    return finish('blocked', 'required_acceptance_blocked');
  if (candidate.purpose === 'checkpoint') return { pendingIntent: null, phase: 'finalizing', verification: report,
    verificationToolCalls: snapshot.usage.toolCalls, outcome: null, reason: null };
  const required = config.contract.acceptance.filter(item => item.required);
  if (!required.length) return finish('unverified', 'required_acceptance_empty');
  const results = new Map(report.checks.map(check => [check.id, check]));
  const observations = required.map(item => results.get(item.id));
  const qualified = observations.filter(check => check?.status === 'passed' && check.evidenceRefs?.length
    && check.verificationMethod !== 'model_assisted');
  if (qualified.length === required.length) return finish('verified', 'required_acceptance_verified');
  if (observations.some(check => check?.status === 'blocked')) return finish('blocked', 'required_acceptance_blocked');
  const outcome = qualified.length ? 'partial' : 'unverified';
  if (observations.some(check => !check)) return finish(outcome, 'required_verification_incomplete');
  if (observations.some(check => check?.status === 'passed'
    && (!check.evidenceRefs?.length || check.verificationMethod === 'model_assisted'))) return finish(outcome, 'qualified_evidence_missing');
  const actionable = observations.some(check => check && ['failed', 'not_run'].includes(check.status)
    && (report.repairable || check.repairable) && check.safeSummary?.trim() && check.evidenceRefs?.length);
  if (!actionable) return finish(outcome, observations.some(check => check?.status === 'not_run' || check?.status === 'unverified')
    ? 'required_verification_incomplete' : 'required_acceptance_failed');
  if (snapshot.repairs >= config.limits.maxRepairs) return finish(outcome, 'repair_budget_exhausted');
  if (!report.failureFingerprint?.trim()) return finish(outcome, 'failure_fingerprint_missing');
  // Changing an artifact locator is not progress on the verified subject.
  const workspaceCommandOnly = config.hostVerification?.verifierRef === 'engine.workspace-command-receipt'
    && report.workspaceDependency === 'required' && report.workspaceRevision !== null
    && report.checks.every(check => check.verificationMethod === 'deterministic'
      && check.verifierId === config.hostVerification!.verifierRef);
  const evidenceDigest = digest({ subject: workspaceCommandOnly ? {
    workspaceRevision: report.workspaceRevision, goalRevision: snapshot.goalRevision, contractRevision: report.contractRevision,
  } : report.binding.subjectDigest, environment: report.binding.environmentDigest,
    items: report.checks.map(check => ({ id: check.id, status: check.status, verifierId: check.verifierId ?? '',
      verifierVersion: check.verifierVersion ?? '', safeSummary: check.safeSummary ?? '' }))
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0) });
  if (snapshot.failureFingerprint === report.failureFingerprint && snapshot.failureEvidenceDigest === evidenceDigest) {
    return finish(outcome, 'repeated_verification_failure');
  }
  return { pendingIntent: null, phase: 'preparing_context', verification: report, repairs: snapshot.repairs + 1,
    verificationToolCalls: snapshot.usage.toolCalls,
    candidate: null, preparedContext: null, outcome: null, reason: null, continuations: 0,
    failureFingerprint: report.failureFingerprint, failureEvidenceDigest: evidenceDigest,
    messages: [...snapshot.messages, { role: 'user', kind: 'verification_feedback', content: canonical({
      instruction: 'Repair failed required items and host-marked actionable unobserved items, then verify again. Unobserved is not passed.',
      contractRevision: config.contract.revision, candidateStatus: 'rejected',
      failed: report.checks.filter(check => check.status === 'failed').map(modelFeedbackItem),
      notRun: report.checks.filter(check => check.status === 'not_run').map(modelFeedbackItem),
    }) }] };
}
