import type { Message, ObjectValue, RunConfiguration, RunSnapshot, ToolCall } from './contracts.mjs';
import { CAPTURED_SOURCE_MEDIA_TYPE } from './captured-source.mjs';
import { canonical, copy } from './values.mjs';
import { parseNativeJson } from './model-json.mjs';
import { workspaceAcceptanceCallId, workspaceAcceptanceCommand, workspaceReceiptRepairPending } from './verification.mjs';

const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);

export function returnedToDefault(snapshot: RunSnapshot): boolean {
  const route = snapshot.executionRoutingTakeover;
  return !!route && !route.active && !route.pending && !!(route.repairBudgetReturnAttempted || route.cutoffReturnAttempted);
}

function sourcePage(message: Message, call: ToolCall | undefined, path: string) {
  if (message.role !== 'tool' || message.history || message.name !== 'read_workspace_file' || message.toolOutcome !== 'ok'
    || message.persistent || message.media?.length || call?.name !== message.name || call.arguments.path !== path
    || message.content.length > 128_000) return null;
  try {
    const raw = parseNativeJson(message.content);
    const receipt = object(raw) && raw.status === 'ok' ? raw.content : raw;
    if (!object(receipt) || receipt.ok !== true || receipt.path !== path || receipt.source_state === 'unread'
      || typeof receipt.content !== 'string' || !object(receipt.read_range)) return null;
    const { start, end } = receipt.read_range;
    const total = receipt.total_lines;
    if (typeof start !== 'number' || typeof end !== 'number' || typeof total !== 'number'
      || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)
      || start < 1 || end < start || total < end) return null;
    const lines = receipt.content.split('\n');
    if (lines.length !== end - start + 1) return null;
    if (call.arguments.include_line_numbers !== false) for (const [index, line] of lines.entries()) {
      const prefix = `${start + index} | `;
      if (!line.startsWith(prefix)) return null;
      lines[index] = line.slice(prefix.length);
    }
    const hash = typeof receipt.source_sha256 === 'string' && /^[a-f0-9]{64}$/.test(receipt.source_sha256)
      ? receipt.source_sha256 : null;
    const mtime = receipt.mtime_ns;
    const stamp = (typeof mtime === 'bigint' || typeof mtime === 'number' && Number.isInteger(mtime))
      && typeof receipt.size_bytes === 'number' && Number.isSafeInteger(receipt.size_bytes) ? `${receipt.mtime_ns}:${receipt.size_bytes}` : null;
    return { start, end, total, lines, hash, stamp, complete: receipt.partial === false && receipt.truncated === false && start === 1 && end === total };
  } catch { return null; }
}

/** A planning hint from committed pages. The workspace port still verifies
 * the current file hash and edit authority before executing any mutation. */
export function hasCompletePagedWorkspaceSource(messages: Message[], path: string): boolean {
  return workspaceSourceCoverage(messages, path) === 'complete';
}

export function hasIncompletePagedWorkspaceSource(messages: Message[], path: string): boolean {
  return workspaceSourceCoverage(messages, path) === 'incomplete';
}

export function retainedTakeoverSource(snapshot: RunSnapshot, messages: Message[], path: string,
  digest: (value: unknown) => string): string | undefined {
  const route = snapshot.executionRoutingTakeover;
  const active = route?.active;
  if (!(route?.pending?.returnToDefault || route?.returnRequested) || !route.cutoffReturnAttempted || !active?.compactionDigest
    || active.startingWorkspaceRevision !== snapshot.workspaceRevision || snapshot.workspaceObservationStatus !== 'captured'
    || snapshot.workspaceDirtySinceCheckpoint) return undefined;
  const callId = 'takeover-source-' + digest([snapshot.runId, active.compactionDigest, path]).slice(0, 24);
  const call = messages.find(message => !message.history && message.role === 'assistant'
    && message.toolCalls?.some(item => item.callId === callId))?.toolCalls?.find(item => item.callId === callId);
  const receipt = messages.find(message => message.callId === callId);
  return receipt && sourcePage(receipt, call, path)?.complete ? callId : undefined;
}

export function currentReturnedRepairSource(snapshot: RunSnapshot): { path: string; callId: string } | undefined {
  const source = snapshot.context.returnedRepairSource;
  if (!(returnedToDefault(snapshot) || snapshot.executionRoutingTakeover?.pending?.returnToDefault)
    || !object(source) || source.goalRevision !== snapshot.goalRevision
    || source.workspaceRevision !== snapshot.workspaceRevision || source.modelCalls !== snapshot.usage.modelCalls
    || snapshot.queuedGuidance.length || snapshot.pendingGuidanceIds?.length
    || typeof source.path !== 'string' || typeof source.callId !== 'string') return undefined;
  return { path: source.path, callId: source.callId };
}

function workspaceSourceCoverage(messages: Message[], path: string): 'complete' | 'incomplete' | null {
  const calls = new Map<string, ToolCall>();
  const pages = messages.flatMap(message => {
    if (message.role === 'assistant' && !message.history)
      for (const call of message.toolCalls ?? []) if (call.name === 'read_workspace_file') calls.set(call.callId, call);
    if (!message.callId) return [];
    const page = sourcePage(message, calls.get(message.callId), path);
    return page ? [page] : [];
  });
  const latest = pages.at(-1);
  if (!latest) return null;
  if (!latest.hash && !latest.stamp) return latest.complete ? null : 'incomplete';
  const same = pages.filter(page => page.total === latest.total && (latest.hash ? page.hash === latest.hash
    : !page.hash && page.stamp === latest.stamp)).sort((left, right) => left.start - right.start || right.end - left.end);
  const lines: string[] = [];
  for (const page of same) {
    // Older receipts had only a file stat. Require overlapping source text to
    // join those pages instead of treating adjacent ranges as the same file.
    if (page.start > lines.length + (lines.length && !latest.hash ? 0 : 1)) break;
    for (const [index, line] of page.lines.entries()) {
      const offset = page.start - 1 + index;
      if (offset < lines.length && lines[offset] !== line) return 'incomplete';
      if (offset === lines.length) lines.push(line);
    }
  }
  return lines.length === latest.total ? 'complete' : 'incomplete';
}

function supersededTakeoverPages(snapshot: RunSnapshot, config: RunConfiguration, calls: ReadonlyMap<string, ToolCall>,
  digest: (value: unknown) => string): (messages: Message[]) => Message[] {
  const active = snapshot.executionRoutingTakeover?.active;
  const compactionDigest = snapshot.context.takeoverSourceRead;
  const path = config.hostVerification?.workspaceScopePath;
  const keep = (messages: Message[]) => messages;
  if (!path || typeof compactionDigest !== 'string' || !compactionDigest
    || !(active?.budgetRunId === snapshot.runId && active.compactionDigest === compactionDigest || returnedToDefault(snapshot))
    || !config.tools.some(tool => tool.name === 'read_workspace_file' && tool.readOnly && tool.contextRole === 'workspace_read'
      && tool.contextRetention !== 'persistent')) return keep;
  const anchorId = 'takeover-source-' + digest([snapshot.runId, compactionDigest, path]).slice(0, 24);
  const anchorIndex = snapshot.messages.findIndex(message => message.callId === anchorId);
  if (anchorIndex < 0) return keep;
  const anchor = snapshot.messages[anchorIndex]!, complete = sourcePage(anchor, calls.get(anchorId), path);
  if (!complete?.complete) return keep;
  const replacements = new Map<string, { original: string; reference: string }>();
  for (const message of snapshot.messages.slice(0, anchorIndex)) {
    if (!message.callId) continue;
    const page = sourcePage(message, calls.get(message.callId), path);
    if (!page || page.total !== complete.total
      || !page.lines.every((line, index) => line === complete.lines[page.start - 1 + index])) continue;
    const reference = canonical({ type: 'historical_source_reused', status: 'ok', path, retained_call_id: anchorId,
      read_range: { start: page.start, end: page.end },
      notice: 'These identical historical lines are included in the complete source read. This reference does not establish current file contents.' });
    if (reference.length < message.content.length) replacements.set(message.callId, { original: message.content, reference });
  }
  return messages => {
    if (!replacements.size || !messages.some(message => message.callId === anchorId && message.content === anchor.content)) return messages;
    return messages.map(message => {
      const replace = message.callId ? replacements.get(message.callId) : undefined;
      if (!replace || replace.original !== message.content) return message;
      const view = { ...message, content: replace.reference };
      delete view.presentation; delete view.providerReplay; delete view.replayToolIds;
      return view;
    });
  };
}

function terminalCommandOutput(message: Message, taskId: string, minimumLength = 384): ObjectValue | null {
  if (message.history || message.content.length < minimumLength || message.content.length > 128_000) return null;
  try {
    const raw = parseNativeJson(message.content);
    const output = object(raw) && raw.status === 'ok' ? raw.content : raw;
    if (!object(output) || output.ok !== true || output.task_id !== taskId
      || !(output.status === 'completed' || output.status === 'failed')
      || output.evidence_incomplete !== false || output.output_may_be_truncated !== false
      || !Number.isSafeInteger(output.exit_code) || typeof output.stdout_cursor !== 'number' || output.stdout_cursor < 0
      || !Number.isSafeInteger(output.stdout_cursor) || typeof output.stderr_cursor !== 'number' || output.stderr_cursor < 0
      || !Number.isSafeInteger(output.stderr_cursor)
      || typeof output.stdout !== 'string' || typeof output.stderr !== 'string') return null;
    return output;
  } catch { return null; }
}

function acceptanceTaskId(message: Message, call: ToolCall | undefined, command: string,
  failedRevision?: string): string | null {
  if (message.role !== 'tool' || message.history || message.name !== 'run_command' || message.toolOutcome !== 'ok'
    || call?.name !== 'run_command' || call.arguments.command !== command || call.arguments.background || call.arguments.env
    || call.arguments.sandbox_permissions || call.arguments.cwd != null && call.arguments.cwd !== '.') return null;
  try {
    const raw = parseNativeJson(message.content);
    const result = object(raw) && raw.status === 'ok' ? raw.content : raw;
    return object(result) && result.command === command && result.backend === 'sandbox/local_process'
      && (result.status === 'completed' || result.status === 'failed') && result.evidence_incomplete === false
      && (failedRevision === undefined || result.status === 'failed' && object(result.workspace_observation)
        && result.workspace_observation.status === 'captured' && result.workspace_observation.revision === failedRevision)
      && Number.isSafeInteger(result.exit_code) && typeof result.task_id === 'string' && result.task_id ? result.task_id : null;
  } catch { return null; }
}

/** Count only complete log and source reads made after the current failed check.
 * A new revision, another edit attempt, or different source bytes invalidates older reads. */
export function failedAcceptanceRepairEvidence(snapshot: RunSnapshot, config: RunConfiguration, path: string) {
  const none = { outputRead: false, repeatedOutput: false, repeatedSource: false };
  const command = workspaceAcceptanceCommand(snapshot, config);
  if (!command || !snapshot.workspaceRevision || snapshot.workspaceDirtySinceCheckpoint
    || snapshot.backgroundCommands.some(item => !item.notified)) return none;
  const calls = new Map(snapshot.messages.filter(message => !message.history && message.role === 'assistant')
    .flatMap(message => (message.toolCalls ?? []).map(call => [call.callId, call] as const)));
  let checkedTask: string | null = null, checkIndex = -1;
  for (const [index, message] of snapshot.messages.entries()) {
    if (message.name !== 'run_command' || !message.callId || message.content.length > 128_000) continue;
    const task = acceptanceTaskId(message, calls.get(message.callId), command, snapshot.workspaceRevision);
    if (task) { checkedTask = task; checkIndex = index; }
  }
  if (!checkedTask) return none;
  const recent = snapshot.messages.slice(checkIndex + 1);
  const completeLogs = new Map<string, string>();
  let repeatedOutput = false;
  for (const message of recent) {
    if (message.role !== 'tool' || message.history) continue;
    repeatedOutput = false;
    if (message.name !== 'read_command_output' || message.toolOutcome !== 'ok' || !message.callId) continue;
    const log = calls.get(message.callId), task = log?.arguments.task_id;
    if (log?.name !== 'read_command_output' || typeof task !== 'string' || task !== checkedTask
      || (log.arguments.stdout_cursor ?? 0) !== 0 || (log.arguments.stderr_cursor ?? 0) !== 0) continue;
    const output = terminalCommandOutput(message, task, 0);
    if (!output) continue;
    const key = canonical([output.stdout, output.stderr, output.stdout_cursor, output.stderr_cursor, output.exit_code]);
    const previous = completeLogs.get(key);
    if (previous === undefined) completeLogs.set(key, message.callId);
    else repeatedOutput = previous !== message.callId;
  }
  if (!completeLogs.size) return none;
  let hash: string | null = null, completeReads = 0;
  for (const message of recent) {
    if (message.role !== 'tool' || message.history || !message.callId) continue;
    const call = calls.get(message.callId);
    if (call?.arguments.path !== path) continue;
    if (call.name === 'edit_workspace_file' || call.name === 'write_workspace_file') {
      hash = null;
      completeReads = 0;
      continue;
    }
    if (call.name !== 'read_workspace_file' || message.toolOutcome !== 'ok') continue;
    const page = sourcePage(message, call, path);
    if (!page?.hash || page.hash !== hash) {
      hash = page?.hash ?? null;
      completeReads = 0;
    }
    if (hash && page?.complete) completeReads++;
  }
  return { outputRead: true, repeatedOutput, repeatedSource: completeReads >= 2 };
}

/** Keep the current check's evidence and preview only older accepted results.
 * The journal still owns every page and can return it again on request. */
function supersededAcceptanceOutputs(snapshot: RunSnapshot, config: RunConfiguration, calls: ReadonlyMap<string, ToolCall>,
  digest: (value: unknown) => string): (messages: Message[]) => Message[] {
  const keep = (messages: Message[]) => messages;
  if (config.outputRecoveryPolicy !== 'response-boundary/v9' || !config.hostVerification?.workspaceScopePath
    || snapshot.workspaceDirtySinceCheckpoint || !workspaceReceiptRepairPending(snapshot, config)) return keep;
  const command = workspaceAcceptanceCommand(snapshot, config);
  if (!command) return keep;
  const currentCallId = workspaceAcceptanceCallId(snapshot, command, digest);
  const currentIndex = snapshot.messages.findIndex(message => message.role === 'tool' && message.callId === currentCallId);
  if (currentIndex < 0) return keep;
  const current = snapshot.messages[currentIndex]!;
  const task = acceptanceTaskId(current, calls.get(currentCallId), command);
  const check = snapshot.messages.slice(currentIndex + 1).reverse().find(message =>
    message.role === 'user' && message.kind === 'verification_observation' && !message.history);
  if (!task || !check) return keep;
  const older = snapshot.messages.slice(0, currentIndex);
  const oldTasks = new Set(older.map(message => acceptanceTaskId(message, calls.get(message.callId ?? ''), command))
    .filter(id => id !== null && id !== task));
  if (!oldTasks.size) return keep;
  const previewInline = snapshot.executionRoutingTakeover?.active?.budgetRunId === snapshot.runId || returnedToDefault(snapshot);
  const replacements = new Map<string, { original: string; content: string }>();
  for (const message of older) {
    if (message.role !== 'tool' || message.toolOutcome !== 'ok'
      || !message.callId || message.media?.length || message.persistent) continue;
    const call = calls.get(message.callId);
    if (!call || call.name !== message.name) continue;
    const inline = previewInline && message.name === 'run_command';
    const id = inline ? acceptanceTaskId(message, call, command)
      : message.name === 'read_command_output' ? call.arguments.task_id : undefined;
    if (typeof id !== 'string' || !oldTasks.has(id)) continue;
    const output = terminalCommandOutput(message, id);
    if (!output) continue;
    const { task_id, exit_code, status, stdout_cursor, stderr_cursor } = output;
    const log = [output.stdout, output.stderr].filter(Boolean).join('\n');
    const head = inline && log.length > 720 ? log.slice(0, 240).replace(/[\uD800-\uDBFF]$/u, '') : undefined;
    const tail = log.slice(-480).replace(/^[\uDC00-\uDFFF]/u, '');
    const content = canonical({ type: 'earlier_acceptance_output', ok: true, task_id, status, exit_code, stdout_cursor, stderr_cursor,
      ...(head ? { head } : {}), tail,
      notice: 'Earlier output of the same acceptance command. Use the current workspace check for the next repair. The original output remains available by task ID.' });
    if (content.length < message.content.length) replacements.set(message.callId, { original: message.content, content });
  }
  return messages => {
    if (!replacements.size || !messages.some(message => message.callId === currentCallId && message.content === current.content)
      || !messages.some(message => message.kind === check.kind && message.content === check.content)) return messages;
    return messages.map(message => {
      const replacement = message.callId ? replacements.get(message.callId) : undefined;
      if (!replacement || replacement.original !== message.content) return message;
      const { presentation: _presentation, providerReplay: _replay, replayToolIds: _ids, ...view } = message;
      return { ...view, content: replacement.content };
    });
  };
}

type RecordedWrite = { request: Message; call: ToolCall; receipt: Message };

function confirmedWholeFileWrite(request: Message, receipt: Message | undefined, path: string): RecordedWrite | undefined {
  if (request.role !== 'assistant' || request.history || request.kind || request.persistent || request.media?.length
    || request.toolCalls?.length !== 1 || !receipt || receipt.role !== 'tool' || receipt.history || receipt.persistent
    || receipt.media?.length || receipt.toolOutcome !== 'ok' || receipt.name !== 'write_workspace_file') return undefined;
  const [call] = request.toolCalls;
  if (!call || call.wireArgumentsInvalid || call.name !== receipt.name || call.callId !== receipt.callId || call.arguments.path !== path
    || typeof call.arguments.content !== 'string' || call.arguments.content.length < 1024) return undefined;
  try {
    const raw = parseNativeJson(receipt.content);
    const result = object(raw) && raw.status === 'ok' ? raw.content : raw;
    if (!object(result) || result.ok !== true || result.path !== path || !Number.isSafeInteger(result.size)) return undefined;
  } catch { return undefined; }
  return { request, call, receipt };
}

function scopedVerifiedRepair(snapshot: RunSnapshot, config: RunConfiguration, name: string) {
  const path = config.hostVerification?.workspaceScopePath;
  if (!path || config.outputRecoveryPolicy !== 'response-boundary/v9' || config.profile.providerFamily !== 'openai-chat'
    || config.childOwnerBinding || snapshot.planMode?.active || snapshot.workspaceObservationStatus !== 'captured'
    || snapshot.workspaceRevision !== snapshot.checkpointWorkspaceRevision
    || snapshot.workspaceDirtySinceCheckpoint || snapshot.pendingGuidanceIds?.length || snapshot.queuedGuidance.length
    || !workspaceReceiptRepairPending(snapshot, config)
    || !config.tools.some(tool => tool.name === name && !tool.readOnly
      && tool.hostApprovalRequired === true && tool.contextRetention !== 'persistent')) return null;
  let goal = snapshot.messages.length - 1;
  for (; goal >= 0; goal--) {
    const message = snapshot.messages[goal]!;
    if (message.role === 'user' && !message.history && message.content === snapshot.goal) break;
  }
  return goal < 0 ? null : { path, goal };
}

/** Drop obsolete source bodies only while the view contains the exact later
 * whole-file write. A later edit can still make that write's contents stale. */
function readsBeforeReturnedWrite(snapshot: RunSnapshot, config: RunConfiguration, calls: ReadonlyMap<string, ToolCall>):
  (messages: Message[]) => Message[] {
  const keep = (messages: Message[]) => messages;
  if (!returnedToDefault(snapshot) || !config.tools.some(tool => tool.name === 'read_workspace_file' && tool.readOnly
    && tool.contextRole === 'workspace_read' && tool.contextRetention !== 'persistent')) return keep;
  const scope = scopedVerifiedRepair(snapshot, config, 'write_workspace_file');
  if (!scope) return keep;
  const { path, goal } = scope;
  let write: RecordedWrite | undefined, writeIndex = -1;
  for (let index = snapshot.messages.length - 2; index > goal; index--) {
    write = confirmedWholeFileWrite(snapshot.messages[index]!, snapshot.messages[index + 1], path);
    if (write) { writeIndex = index; break; }
  }
  if (!write) return keep;
  const anchor = write;
  const obsolete = new Map<string, { original: string; preview: string }>();
  for (const message of snapshot.messages.slice(goal + 1, writeIndex)) {
    if (!message.callId || message.content.length < 1024) continue;
    const page = sourcePage(message, calls.get(message.callId), path);
    if (!page) continue;
    const preview = canonical({ type: 'historical_workspace_read', status: 'ok', path,
      read_range: { start: page.start, end: page.end }, superseded_by: anchor.call.callId,
      notice: 'This read predates a committed whole-file write. Use the write and later observations, or read the current file when exact text is needed.' });
    obsolete.set(message.callId, { original: message.content, preview });
  }
  return messages => {
    if (!obsolete.size || !messages.some((message, index) => message.role === 'assistant' && message.toolCalls?.length === 1
      && message.toolCalls[0]?.callId === anchor.call.callId && canonical(message.toolCalls[0]) === canonical(anchor.call)
      && messages[index + 1]?.role === 'tool'
      && messages[index + 1]?.callId === anchor.call.callId && messages[index + 1]?.content === anchor.receipt.content)) return messages;
    return messages.map(message => {
      const previous = message.callId ? obsolete.get(message.callId) : undefined;
      if (!previous || previous.original !== message.content) return message;
      const { presentation: _presentation, providerReplay: _replay, replayToolIds: _ids, ...view } = message;
      return { ...view, content: previous.preview };
    });
  };
}

/** Keep recent source and every independent check in the request. Older full
 * writes to the scoped file retain their exact payloads in the journal. */
function supersededWorkspaceWrites(snapshot: RunSnapshot, config: RunConfiguration): (messages: Message[]) => Message[] {
  const keep = (messages: Message[]) => messages;
  const scope = scopedVerifiedRepair(snapshot, config, 'write_workspace_file');
  if (!scope) return keep;
  const { path, goal } = scope;
  const writes = snapshot.messages.flatMap((message, index) => {
    if (index <= goal) return [];
    const write = confirmedWholeFileWrite(message, snapshot.messages[index + 1], path);
    return write ? [write] : [];
  });
  if (writes.length < 4) return keep;
  const retained = writes.slice(-2);
  const retired = new Map(writes.slice(0, -2).map(write => [write.call.callId, write]));
  const samePair = (request: Message | undefined, receipt: Message | undefined, write: RecordedWrite) => {
    const call = request?.toolCalls?.[0];
    return request?.role === 'assistant' && request.toolCalls?.length === 1 && request.content === write.request.content
      && call?.callId === write.call.callId && call.name === write.call.name && call.arguments.path === path
      && call.arguments.content === write.call.arguments.content && receipt?.role === 'tool'
      && receipt.callId === write.call.callId && receipt.content === write.receipt.content;
  };
  return messages => {
    // A selected view can omit parts of the ledger. Do not retire a write
    // unless the selected view still carries both later complete versions.
    if (!retained.every(write => messages.some((message, index) => samePair(message, messages[index + 1], write)))) return messages;
    const view: Message[] = [];
    for (let index = 0; index < messages.length; index++) {
      const request = messages[index]!;
      const old = retired.get(request.toolCalls?.[0]?.callId ?? '');
      if (!old || !samePair(request, messages[index + 1], old)) { view.push(request); continue; }
      view.push({ role: 'user', kind: 'historical_workspace_write', content: canonical({
        type: 'historical_workspace_write', status: 'ok', path, call_id: old.call.callId,
        superseded_by: retained.at(-1)!.call.callId,
        ...(request.content ? { previous_assistant_note: request.content } : {}),
      }) });
      index++;
    }
    return view;
  };
}

/** Keep the exact edit arguments and recent receipts. Only shorten the diff
 * displayed in older receipts when the selected context still has the check. */
function historicalEditDiffs(snapshot: RunSnapshot, config: RunConfiguration, calls: ReadonlyMap<string, ToolCall>):
  (messages: Message[]) => Message[] {
  const keep = (messages: Message[]) => messages;
  const name = 'edit_workspace_file';
  const scope = scopedVerifiedRepair(snapshot, config, name);
  if (!scope) return keep;
  const { path, goal } = scope;
  const edits = snapshot.messages.slice(goal + 1).filter(message => {
    const call = message.callId && calls.get(message.callId);
    return message.role === 'tool' && !message.history && !message.persistent && !message.media?.length
      && message.name === name && message.toolOutcome === 'ok' && call && call.name === name
      && !call.wireArgumentsInvalid && call.arguments.path === path;
  });
  if (edits.length < 3) return keep;
  const recent = edits.slice(-2);
  const check = snapshot.messages.slice(snapshot.messages.indexOf(recent[1]!) + 1)
    .reverse().find(message => message.role === 'user' && message.kind === 'verification_observation' && !message.history);
  if (!check) return keep;
  const previews = new Map<string, { original: string; preview: string }>();
  for (const receipt of edits.slice(0, -2)) {
    if (receipt.content.length < 4096 || receipt.content.length > 128_000) continue;
    try {
      const raw = parseNativeJson(receipt.content);
      const wrapped = object(raw) && raw.status === 'ok';
      const result = wrapped ? raw.content : raw;
      if (!object(result) || result.ok !== true || result.path !== path || typeof result.diff !== 'string'
        || result.diff.length < 4096 || typeof result.diff_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(result.diff_sha256)) continue;
      const { diff, ...details } = result;
      const head = diff.slice(0, 480).replace(/[\uD800-\uDBFF]$/u, '');
      const tail = diff.slice(-480).replace(/^[\uDC00-\uDFFF]/u, '');
      const view = { ...details, diff_preview: head + '\n…\n' + tail, diff_truncated: true,
        notice: 'Historical edit preview. Use the current workspace and verification for further edits.' };
      const preview = canonical(wrapped ? { ...raw, content: view } : view);
      if (preview.length < receipt.content.length) previews.set(receipt.callId!, { original: receipt.content, preview });
    } catch { continue; }
  }
  return messages => {
    if (!previews.size || !recent.every(receipt => messages.some(message =>
      message.role === 'tool' && message.callId === receipt.callId && message.content === receipt.content))
      || !messages.some(message => message.role === 'user' && message.kind === check.kind
        && message.content === check.content)) return messages;
    return messages.map(message => {
      const entry = message.callId ? previews.get(message.callId) : undefined;
      if (!entry || message.content !== entry.original) return message;
      const { presentation: _presentation, providerReplay: _replay, replayToolIds: _ids, ...view } = message;
      return { ...view, content: entry.preview };
    });
  };
}

/** Index once per planning call. Each selected view chooses its own retained
 * anchor, so pruning or summary selection cannot leave a dangling text-only
 * reference. Immutable receipts and canonical history are never changed.
 */
export function sourceReuseProjector(snapshot: RunSnapshot, config: RunConfiguration, digest: (value: unknown) => string):
  (messages: Message[]) => Message[] {
  if (!config.contextPolicy?.enabled || config.contextPolicy.sourceReusePolicy !== 'captured-source/v1') return messages => messages;
  const definitions = new Map(config.tools.map(tool => [tool.name, tool]));
  const commandReader = definitions.get('read_command_output');
  const reuseCommandOutput = commandReader?.readOnly === true && commandReader.contextRetention !== 'persistent'
    && commandReader.recoveryPolicy === 'safe-read/v1';
  const artifacts = new Map(snapshot.artifactRefs.map(ref => [ref.uri, ref]));
  type Entry = { original: string; key: string; ref: string; digest: string; path: string };
  const entries = new Map<string, Entry | null>();
  const commandOutputs = new Map<string, ObjectValue | null>();
  const calls = new Map(snapshot.messages.flatMap(message => message.toolCalls ?? []).map(call => [call.callId, call]));
  const replaceSupersededPages = supersededTakeoverPages(snapshot, config, calls, digest);
  const previewObsoleteReads = readsBeforeReturnedWrite(snapshot, config, calls);
  const replaceSupersededWrites = supersededWorkspaceWrites(snapshot, config);
  const previewEdits = historicalEditDiffs(snapshot, config, calls);
  const replaceSupersededOutputs = reuseCommandOutput ? supersededAcceptanceOutputs(snapshot, config, calls, digest)
    : (messages: Message[]) => messages;
  const originals = new Map(snapshot.messages.filter(message => message.role === 'tool' && message.callId).map(message => [message.callId!, message]));
  const inspect = (message: Message): Entry | null => {
    const call = message.callId ? calls.get(message.callId) : undefined, definition = call ? definitions.get(call.name) : undefined;
    if (message.role !== 'tool' || !call || message.name !== call.name || message.toolOutcome !== 'ok'
      || message.persistent || message.media?.length || definition?.contextRetention === 'persistent'
      || definition?.readOnly !== true || definition.contextRole !== 'workspace_read'
      || definition.sourceObservationPolicy !== 'workspace-source-model/v1' || definition.resultArchivePolicy !== 'archived-model-view/v5') return null;
    try {
      const value = parseNativeJson(message.content);
      if (!object(value) || value.status !== 'ok' || value.artifact_state !== 'available' || typeof value.artifact_uri !== 'string'
        || !object(value.content) || value.content.ok !== true || typeof value.content.content !== 'string' || !value.content.content
        || value.content.source_state === 'unread' || typeof value.content.path !== 'string' || value.content.path !== call.arguments.path) return null;
      const ref = artifacts.get(value.artifact_uri);
      if (!ref || ref.mediaType !== CAPTURED_SOURCE_MEDIA_TYPE || ref.metadata?.policy !== 'runtime-artifacts/v1'
        || ref.metadata.toolName !== call.name || !/^sha256:[a-f0-9]{64}$/.test(ref.digest)) return null;
      // Every model-visible field except the separately issued URI must match.
      // This includes line ranges, partial flags and post-policy source text.
      const { artifact_uri: _uri, ...observation } = value;
      return { original: message.content, key: digest({ name: call.name, source: ref.digest, observation }),
        ref: ref.uri, digest: ref.digest, path: value.content.path };
    } catch { return null; }
  };
  return messages => {
    let latestCalls: string[] = [];
    for (const message of messages) if (message.role === 'assistant' && message.toolCalls?.length)
      latestCalls = message.toolCalls.map(call => call.callId);
    const fresh = new Set(latestCalls), anchors = new Map<string, string>();
    const commandAnchors = new Map<string, string>();
    const projected = messages.map(message => {
      const original = message.callId ? originals.get(message.callId) : undefined;
      if (!original || message.content !== original.content || message.role !== 'tool' || message.toolOutcome !== 'ok'
        || message.persistent || message.media?.length) return message;
      if (reuseCommandOutput && message.name === 'read_command_output' && message.callId) {
        const call = calls.get(message.callId);
        if (call?.name !== message.name || typeof call.arguments.task_id !== 'string') return message;
        if (!commandOutputs.has(message.callId)) commandOutputs.set(message.callId, terminalCommandOutput(original, call.arguments.task_id));
        const output = commandOutputs.get(message.callId);
        if (!output) return message;
        const anchor = commandAnchors.get(message.content);
        if (!anchor) { commandAnchors.set(message.content, message.callId); return message; }
        const { task_id, status, exit_code, stdout_cursor, stderr_cursor } = output;
        const content = canonical({ type: 'terminal_command_output_reused', ok: true, task_id, status, exit_code,
          stdout_cursor, stderr_cursor, output_may_be_truncated: false, retained_call_id: anchor,
          notice: 'This finished command returned the same output page as the referenced tool call. Use that output to continue.' });
        if (content.length >= message.content.length) return message;
        const view = { ...message, content };
        delete view.presentation; delete view.providerReplay; delete view.replayToolIds;
        return view;
      }
      // Summarized/omitted source bodies are not parsed or hashed again.
      if (!entries.has(message.callId!)) entries.set(message.callId!, inspect(original));
      const entry = entries.get(message.callId!);
      if (!entry || message.content !== entry.original) return message;
      const anchor = anchors.get(entry.key);
      if (!anchor) { anchors.set(entry.key, message.callId!); return message; }
      if (fresh.has(message.callId!)) return message;
      const content = canonical({ type: 'historical_source_reused', status: 'ok', path: entry.path,
        retained_call_id: anchor, artifact_uri: entry.ref, source_digest: entry.digest,
        notice: 'Identical historical source observation is retained in the referenced tool call. The immutable artifact is retained; use only admitted readers. This reference grants no current-file freshness, edit precondition, approval or verification.' });
      if (content.length >= message.content.length) return message;
      const view = { ...copy(message), content }; delete view.presentation; delete view.providerReplay; delete view.replayToolIds;
      return view;
    });
    const commandView = replaceSupersededOutputs(projected);
    const sourceView = replaceSupersededPages(previewObsoleteReads(commandView));
    return previewEdits(replaceSupersededWrites(sourceView));
  };
}
