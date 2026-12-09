#!/usr/bin/env node
// agentkit.engine/v1 — the Native engine as its own process.
//
// JSON-RPC 2.0 over NDJSON on stdio. One process serves one workspace and one
// session; the host starts it, speaks the protocol and never imports engine
// code. Upgrading the engine is replacing this executable.
//
// Host -> engine: initialize, run/start, run/status, run/events (cursor
//   long-poll), run/resume, run/approve (durable service approval), run/cancel, shutdown.
// Engine -> host: host/approveTool, only when the host declared the
//   `approvals` service during initialize (otherwise the startup `--approval`
//   policy decides), and host/callTool for tools the host passed in
//   run/start `hostTools`, only when the host declared the `tools` service.
//
// The protocol is additive: new methods, fields and event kinds may appear in
// any release. A host must ignore what it does not understand and decide by
// the capabilities returned from initialize, never by the engine version.
//
// Trusted startup configuration (arguments and environment) fixes the
// workspace, the state directory and the model binding. The protocol cannot
// widen them. The model API key is read from the environment per request and
// never enters stdout, events or the Run store. stdout carries protocol frames
// only; diagnostics go to stderr.
import { parseArgs } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as readline from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { canonical, currentDeliveryManifest, FINAL_SUBMISSION_TOOL, isApprovalDenialReason, isNativeError, TOOL_RECEIPT_OBSERVATION_CONTRACT,
  validateModelFailure } from '@kingsoftcloud/agentkit-harness-core';
import { publicErrorMessage } from '@kingsoftcloud/agentkit-harness-core/error-presentation';
import { createEngineRuntime, engineApprovalSubject, ENGINE_APPROVAL_CONTRACT, ENGINE_EXECUTION_POLICY,
  ENGINE_INPUT_IMAGES, studioRouteMindAuto, studioRouteMindBalanced } from './engine-runtime.mjs';
import { ENGINE_VIEW_CONTRACT } from './engine-view-store.mjs';
import { ENGINE_TOOL_POLICY } from './engine-tool-policy.mjs';
import { ENGINE_CONTEXT } from './engine-context.mjs';
import { ENGINE_HOOKS } from './engine-hooks.mjs';
import { ENGINE_HOST_EFFECT, RECEIPT_WAIT_MS, hostReceiptReply, hostReceiptSource, waitForHostReceipt } from './engine-host-effects.mjs';
import { ENGINE_COMMAND_VERIFIER, ENGINE_VERIFICATION } from './engine-verification.mjs';
import { nativeTodoPlan } from './activity-status.mjs';
import { nativeModelStopMessage } from './native-terminal-failure.mjs';
import { nativeChildRoles } from './children.mjs';
import { createDisplayWakeup } from './engine-display-wakeup.mjs';
export { ENGINE_VIEW_CONTRACT };

export const ENGINE_PROTOCOL = 'agentkit.engine/v1';
export const ENGINE_EVENT_SCHEMA = 'agentkit.engine-event/v1';
const THINKING_PAGE_CHARS = 8192;
const THINKING_HISTORY_CHARS = 128 * 1024;
const METHODS = ['initialize', 'run/start', 'run/status', 'run/events', 'run/resume', 'run/guide', 'run/cancel', 'ui/view', 'shutdown'];
const DURABLE_APPROVAL_METHOD = 'run/approve';
const GUIDE_BATCH_METHOD = 'run/guide-batch';
const HOST_OBSERVATIONS_METHOD = 'run/host-observations';
const ROUTING_ADVISOR = 'agentkit.engine-routing-advisor/v1';
const ERRORS = { parse: -32700, request: -32600, method: -32601, params: -32602, internalError: -32603,
  notInitialized: -32010, runNotFound: -32011, runBusy: -32012 };
const text = value => typeof value === 'string' && value.trim().length > 0;
const toolName = /^[A-Za-z][A-Za-z0-9_.:/-]{0,127}$/;
const publicRequestId = operationKey => createHash('sha256').update(operationKey).digest('hex');
const modelUsageFields = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens'];
function modelUsage(usage) {
  return Object.fromEntries(modelUsageFields.filter(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
    .map(key => [key, usage[key]]));
}

/** The engine's own task view, built by agentkit-harness-ui into this package's dist. */
let viewCache;
export function engineView() {
  if (viewCache !== undefined) return viewCache;
  try {
    const html = readFileSync(new URL('../../dist/engine-view.html', import.meta.url), 'utf8');
    viewCache = { contract: ENGINE_VIEW_CONTRACT, version: packageVersion(), contentType: 'text/html; charset=utf-8',
      sha256: createHash('sha256').update(html).digest('hex'), html };
  } catch { viewCache = null; }
  return viewCache;
}

function packageVersion() {
  try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { return 'unknown'; }
}

/** Stable, host-renderable projection. Engine-internal payloads stay in the Run
 * store; a host renders `kind`, `title` and `detail` without knowing each kind. */
export function projectEngineEvent(event, requiredVerification = false, thinkingPresentation = false) {
  const payload = event.payload ?? {}, base = { schema: ENGINE_EVENT_SCHEMA, seq: event.seq, kind: event.kind };
  const modelRequest = thinkingPresentation && typeof payload.operationKey === 'string'
    ? { requestId: publicRequestId(payload.operationKey) } : {};
  switch (event.kind) {
    case 'todo.initialized':
    case 'todo.updated':
      return { ...base, category: 'todo',
        ...(thinkingPresentation && Array.isArray(payload.todos) ? { plan: nativeTodoPlan(payload.todos) } : {}) };
    case 'effect.prepared':
    case 'effect.settled':
      if (requiredVerification && event.kind === 'effect.prepared' && payload.kind === 'verify' && payload.verification === 'final')
        return { ...base, category: 'verification', status: 'checking' };
      return payload.kind === 'model' ? { ...base, category: 'model', title: 'request', ...modelRequest,
        ...(event.kind === 'effect.prepared' && payload.retry === true ? { retry: true } : {}),
        ...(event.kind === 'effect.prepared' && payload.purpose === 'compaction' ? { purpose: 'compaction' } : {}) }
        : { ...base, category: 'effect' };
    case 'verification.observed':
      return requiredVerification ? { ...base, category: 'verification', status: payload.continuing ? 'continuing' : 'observed',
        checks: payload.checks } : { ...base, category: 'verification' };
    case 'model.completed':
    case 'model.stream_interrupted': {
      let thinking = '';
      for (const { event: display } of thinkingPresentation ? payload.displayStream?.records ?? [] : []) {
        if (display?.kind !== 'thinking' || typeof display.text !== 'string') continue;
        thinking += display.text.slice(0, THINKING_HISTORY_CHARS - thinking.length);
        if (thinking.length === THINKING_HISTORY_CHARS) break;
      }
      if (event.kind === 'model.stream_interrupted') return { ...base, category: 'model', ...(text(thinking) ? { thinking, ...modelRequest } : {}) };
      return { ...base, category: 'model', title: payload.kind ?? 'model',
      ...modelRequest, ...(text(thinking) ? { thinking } : {}),
      ...(text(payload.text) && !(requiredVerification && payload.kind === 'final_candidate') ? { detail: payload.text } : {}),
      ...(Array.isArray(payload.toolCalls) && payload.toolCalls.length ? { tools: payload.toolCalls.map(call => call.name),
        calls: payload.toolCalls.map(call => ({ callId: call.callId, name: call.name, arguments: bounded(call.arguments) })) } : {}),
      ...(payload.usage ? { usage: modelUsage(payload.usage) } : {}) };
    }
    case 'model.retry_scheduled':
      return { ...base, category: 'model', title: 'waiting',
        ...(Number.isSafeInteger(payload.retryAt) && payload.retryAt > 0 ? { retryAt: payload.retryAt } : {}),
        ...(Number.isSafeInteger(payload.attempt) && payload.attempt > 0 ? { attempt: payload.attempt } : {}),
        ...(payload.purpose === 'compaction' ? { purpose: 'compaction' } : {}),
        ...(Number.isSafeInteger(payload.failure?.httpStatus) ? { httpStatus: payload.failure.httpStatus } : {}) };
    case 'context.summary_completed':
    case 'completion.delivery_review_completed':
      return { ...base, category: 'model', ...(payload.usage ? { usage: modelUsage(payload.usage) } : {}) };
    case 'tool.completed': return { ...base, category: 'tool', title: payload.name, status: payload.status,
      ...(text(payload.callId) ? { callId: payload.callId } : {}),
      ...(payload.content === undefined ? {} : { result: boundedToolResult(payload.name, payload.content) }) };
    case 'routing.advisor_started':
    case 'routing.advisor_completed':
    case 'routing.advisor_unconfirmed':
    case 'routing.return_compaction_started':
    case 'routing.return_activated':
    case 'routing.return_deferred':
    case 'routing.takeover_compaction_started':
    case 'routing.takeover_activated':
    case 'routing.takeover_deferred':
      return { ...base, category: 'model', title: event.kind, detail: payload.modelId ?? payload.previousModelId ?? payload.reason };
    case 'approval.requested': return { ...base, category: 'approval', title: payload.name, status: 'pending',
      callId: payload.callId, interactionId: payload.interactionId,
      ...(payload.source === 'child_tool' ? { approvalContract: ENGINE_APPROVAL_CONTRACT,
        childRunId: payload.childRunId, detail: engineApprovalSubject(payload) } : {}),
      ...(payload.content?.contract === ENGINE_APPROVAL_CONTRACT ? { approvalContract: ENGINE_APPROVAL_CONTRACT,
        ...(text(payload.content.subject) ? { detail: payload.content.subject } : {}) } : {}) };
    case 'approval.resolved': return { ...base, category: 'approval', status: payload.decision,
      callId: payload.callId, interactionId: payload.interactionId };
    case 'input.guidance_applied':
      return { ...base, category: 'input', inputId: payload.inputId };
    case 'command.applied':
      return payload.kind === 'guide' ? { ...base, category: 'command', inputId: payload.commandId, status: payload.reason }
        : { ...base, category: 'command' };
    case 'model.failure_observed': {
      try { validateModelFailure(payload); } catch { return { ...base, category: 'model', title: 'model_failure' }; }
      return { ...base, category: 'model', title: 'model_failure', detail: payload.code,
        ...(payload.httpStatus === undefined ? {} : { httpStatus: payload.httpStatus }),
        ...(payload.gateway ? { gateway: payload.gateway } : {}) };
    }
    case 'model.retry_exhausted': return { ...base, category: 'model', reason: 'provider_unavailable',
      modelError: nativeModelStopMessage('provider_unavailable', payload.failure),
      ...(Number.isSafeInteger(Math.ceil(payload.retryAt)) ? { retryAt: Math.ceil(payload.retryAt) } : {}) };
    case 'run.started': return { ...base, category: 'run', title: 'started' };
    case 'run.paused': return { ...base, category: 'run', title: 'paused', reason: payload.reason,
      ...modelStopFields(payload.reason) };
    case 'run.terminal': return { ...base, category: 'run', title: payload.phase, status: payload.outcome,
      ...(requiredVerification ? { requiredVerification: true } : {}),
      ...(payload.reason ? { reason: payload.reason } : {}),
      ...modelStopFields(payload.reason, payload.modelFailure),
      ...(text(payload.finalText) && (!requiredVerification || payload.outcome === 'verified') ? { detail: payload.finalText } : {}) };
    default: return { ...base, category: event.kind.split('.')[0] };
  }
}

function modelStopFields(reason, failure) {
  const modelError = nativeModelStopMessage(reason, failure);
  return modelError ? { modelError } : {};
}

/** Bound a value carried in a projected event: views show previews, never whole files. */
const PREVIEW_CHARS = 4000;
function bounded(value) {
  if (value === undefined || value === null) return value ?? null;
  const encoded = typeof value === 'string' ? value : JSON.stringify(value);
  if (encoded.length <= PREVIEW_CHARS) return typeof value === 'string' ? value : JSON.parse(encoded);
  return { truncated: true, preview: encoded.slice(0, PREVIEW_CHARS), chars: encoded.length };
}

function boundedToolResult(name, value) {
  const result = bounded(value);
  if (typeof result?.preview !== 'string' || value?.ok !== true) return result;
  // Keep the actual range and match locations when the raw result exceeds the
  // event budget. Source lines can otherwise crowd out all of that metadata.
  let observation;
  if (name === 'read_workspace_file') {
    const range = value.read_range;
    observation = {
      start_line: Number.isSafeInteger(range?.start) ? range.start : undefined,
      end_line: Number.isSafeInteger(range?.end) ? range.end : undefined,
      line_count: Number.isSafeInteger(value.line_count) ? value.line_count : undefined,
    };
  } else if (name === 'search_workspace_files' && Array.isArray(value.results)) {
    const locations = [];
    let locationBudget = 2200;
    for (const hit of value.results.slice(0, 12)) {
      if (typeof hit?.path !== 'string' || !Number.isSafeInteger(hit.line)) continue;
      const location = { path: hit.path, line: hit.line };
      const size = JSON.stringify(location).length + 1;
      if (size > locationBudget) continue;
      locations.push(location);
      locationBudget -= size;
    }
    observation = {
      searched_path: typeof value.searched_path === 'string' && value.searched_path.length <= 512 ? value.searched_path : undefined,
      match_count: Number.isSafeInteger(value.match_count) ? value.match_count : undefined,
      results: locations,
      locations_truncated: value.truncated === true || locations.length < value.results.length,
    };
  } else return result;
  return { ...result, ...observation, preview: result.preview.slice(0, PREVIEW_CHARS - JSON.stringify(observation).length) };
}

export async function serveEngine({ input, output, log = () => {}, startup, env = process.env, fetchImpl = fetch, detachOnShutdown = false, viewStore, onActivity = () => {} }) {
  const frames = readline.createInterface({ input, crlfDelay: Infinity });
  const send = frame => output.write(`${JSON.stringify(frame)}\n`);
  const pending = new Map(), active = new Map(), driven = new Set(), receiptWaits = new Map();
  const handlersInFlight = new Set(), lifetime = new AbortController();
  const reportActivity = () => onActivity(handlersInFlight.size > 0 || active.size > 0);
  const liveModelDisplay = new Map();
  const displayWakeup = createDisplayWakeup();
  function captureModelDisplay({ runId, operationKey }, event) {
    if (!['text', 'thinking', 'tool_delta'].includes(event.kind)) return;
    let current = liveModelDisplay.get(runId);
    if (current?.operationKey !== operationKey) {
      current = { operationKey, id: randomUUID(), text: '', end: 0, body: '', bodyEnd: 0, tools: new Map(), draftRevision: 0 };
      liveModelDisplay.set(runId, current);
    }
    if (event.kind === 'thinking') {
      current.end += event.text.length;
      current.text = (current.text + event.text).slice(-THINKING_HISTORY_CHARS);
      displayWakeup.notify(runId);
      return;
    }
    if (event.kind === 'text') {
      current.bodyEnd += event.text.length;
      current.body = (current.body + event.text).slice(-THINKING_HISTORY_CHARS);
      displayWakeup.notify(runId);
      return;
    }
    // A draft has no call ID, argument data, or authority to execute.
    const { index, name } = event.metadata ?? {};
    if (!Number.isSafeInteger(index) || index < 0 || !current.tools.has(index) && current.tools.size >= 16) return;
    if (name === FINAL_SUBMISSION_TOOL) return;
    const label = typeof name === 'string' && toolName.test(name) ? name : current.tools.get(index) ?? 'tool';
    if (current.tools.get(index) === label) return;
    current.tools.set(index, label);
    current.draftRevision++;
    displayWakeup.notify(runId);
  }
  let host = null, runtime = null, runtimePromise, closing = false;
  const studioChildRoles = detachOnShutdown && startup.studioChildRoles === true;
  const rolePath = studioChildRoles ? join(startup.stateDir, 'studio-child-roles.json') : null;
  let assignedRoles, pendingRoles, initialization = Promise.resolve();
  function storedChildRoles() {
    try { return JSON.parse(readFileSync(rolePath, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  function pinChildRoles(roles) {
    const temp = rolePath + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(roles), { mode: 0o600, flag: 'wx' });
      renameSync(temp, rolePath);
    } finally { rmSync(temp, { force: true }); }
  }

  const viewRef = viewStore ? viewStore.archive(engineView()) : null;

  const callHost = (method, params, timeoutMs, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = `engine-${randomUUID()}`;
    const finish = () => { pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const fail = error => { finish(); reject(error); };
    const abort = () => fail(signal.reason);
    const timer = setTimeout(() => fail(new Error('host request timed out')), timeoutMs);
    pending.set(id, { resolve: value => { finish(); resolve(value); }, reject: fail });
    signal?.addEventListener('abort', abort, { once: true });
    send({ jsonrpc: '2.0', id, method, params, expiresAt: Date.now() + timeoutMs });
  });
  const authorize = async request => {
    if (!host?.services?.approvals) return startup.approval === 'allow' ? 'allow' : 'deny';
    try {
      const reply = await callHost('host/approveTool', { tool: request.call?.name ?? null, arguments: request.call?.arguments ?? {},
        runId: request.runId ?? null }, startup.approvalTimeoutMs);
      return reply?.decision === 'allow' ? 'allow' : 'deny';
    } catch (error) { log(`approval unavailable: ${publicErrorMessage(error)}`); return 'deny'; }
  };
  const callHostTool = async ({ runId, callId, name, arguments: args, timeoutMs, signal, effect }) => {
    if (!host?.services?.tools) return { status: 'error', content: { code: 'host_tools_unavailable', message: 'The host did not declare tool execution.' } };
    return callHost('host/callTool', { runId, callId, name, arguments: args, ...(effect ? { effect } : {}) },
      timeoutMs + 5000, effect ? signal : undefined);
  };
  async function readHostReceipt(runId, call, originalOperationKey, signal, observationId) {
    if (!host?.services?.toolReceipts) throw new Error('host receipt service unavailable');
    const reply = await callHost('host/readToolReceipt', { runId, callId: call.callId, name: call.name, arguments: call.arguments,
      originalOperationKey, ...(observationId ? { observationId } : {}) }, observationId ? 12000 : 3000, signal);
    return hostReceiptReply(reply, observationId);
  }
  const callHostReceipt = async request => ({
    contract: request.contract, originalOperationKey: request.originalOperationKey, callId: request.call.callId,
    result: await readHostReceipt(request.runId, request.call, request.originalOperationKey, request.signal, request.operationKey),
  });
  const callHostContext = async (params, timeoutMs, signal) => {
    if (!host?.services?.context) throw new Error('host context service unavailable');
    return callHost('host/readContext', params, timeoutMs, signal);
  };
  const callHostHook = async (params, timeoutMs, signal) => {
    if (!host?.services?.hooks) throw new Error('host Hook service unavailable');
    return callHost('host/invokeHook', params, timeoutMs, signal);
  };
  const callHostVerification = async (params, timeoutMs, signal) => {
    if (!host?.services?.verification) throw new Error('host verification unavailable');
    return callHost('host/verifyGoal', params, timeoutMs, signal);
  };

  // Highest event seq seen per Run, so status never rescans the whole journal.
  const seen = new Map();
  const tail = runId => {
    const events = runtime.events(runId, seen.get(runId) ?? 0);
    if (events.length) seen.set(runId, events.at(-1).seq);
    return seen.get(runId) ?? 0;
  };
  const status = runId => {
    const { snapshot, configuration } = runtime.authority(runId);
    const pendingApproval = runtime.pendingApproval(snapshot, configuration);
    return { runId, phase: snapshot.phase, outcome: snapshot.outcome ?? null, reason: snapshot.reason ?? null,
      terminal: runtime.terminal(snapshot), running: active.has(runId), usage: snapshot.usage,
      ...(['paused', 'failed', 'completed'].includes(snapshot.phase)
        ? modelStopFields(snapshot.reason, snapshot.diagnostics.lastModelFailure) : {}),
      finalText: configuration.hostVerification && snapshot.outcome !== 'verified' ? null
        : snapshot.finalText ?? snapshot.candidate?.text ?? null, cursor: tail(runId),
      ...(pendingApproval ? { pendingApproval } : {}),
      ...(viewStore ? { view: viewStore.reference(startup.stateDir, runId) } : {}) };
  };
  const drive = runId => {
    if (closing || active.has(runId)) return;
    driven.add(runId);
    const controller = new AbortController();
    const runOptions = detachOnShutdown ? { detachSignal: controller.signal } : { signal: controller.signal };
    const execute = async () => {
      let deadline, receiptDeadline;
      for (;;) {
        try {
          const snapshot = await runtime.run(runId, runOptions);
          if (snapshot.phase !== 'awaiting_reconciliation' || !snapshot.toolReconciliation || !host?.services?.toolReceipts) return snapshot;
          const record = runtime.load(runId);
          if (!hostReceiptSource(record)) return snapshot;
          if (runtime.pendingCommands(runId).length) continue;
          receiptDeadline ??= Date.now() + RECEIPT_WAIT_MS;
          const waitMs = receiptDeadline - Date.now();
          if (waitMs <= 0) return snapshot;
          const idle = new AbortController();
          receiptWaits.set(runId, idle);
          const signal = AbortSignal.any([idle.signal, controller.signal]);
          try {
            const command = await waitForHostReceipt(record, {
              read: (call, operationKey, receiptSignal) => readHostReceipt(runId, call, operationKey, receiptSignal),
              signal, waitMs, assertCurrent: () => signal.throwIfAborted(),
            });
            if (!command) return snapshot;
            runtime.submit(runId, command);
          } catch (error) {
            if (controller.signal.aborted || !idle.signal.aborted) throw error;
          } finally { receiptWaits.delete(runId); }
        }
        catch (error) {
          if (!detachOnShutdown || !isNativeError(error) || error.code !== 'lease_busy') throw error;
          // After an unclean shutdown, let the previous lease expire. A
          // healthy owner that renews its lease still wins.
          deadline ??= Date.now() + runtime.authority(runId).configuration.limits.leaseMs + 500;
          if (Date.now() >= deadline) throw error;
          await wait(250, undefined, { signal: controller.signal });
        }
      }
    };
    const done = execute()
      .catch(error => {
        if (!detachOnShutdown || !controller.signal.aborted)
          log(`run ${runId} stopped: ${isNativeError(error) ? error.code : publicErrorMessage(error)}`);
      })
      .finally(() => { active.delete(runId); liveModelDisplay.delete(runId); reportActivity(); });
    active.set(runId, { controller, done });
    reportActivity();
  };
  function guidanceCommands(record, runId, inputs, coalesce = false, interruptModel = false) {
    const original = new Map(runtime.load(runId).commands.map(row => [row.command.commandId, row.command]));
    return inputs.map(({ inputId, text: input }) => {
      const previous = original.get(inputId)?.payload;
      // Replaying an admitted input must preserve the revision and delivery mode.
      return { commandId: inputId, kind: 'guide', payload: {
        text: input, expectedGoalRevision: previous?.expectedGoalRevision ?? record.snapshot.goalRevision,
        ...((previous ? previous.coalesce : coalesce) ? { coalesce: true } : {}),
        ...((previous ? previous.interruptModel : interruptModel) ? { interruptModel: true } : {}),
      } };
    });
  }
  const lookup = runId => {
    try { return runtime.authority(runId); }
    catch (error) {
      if (isNativeError(error) && error.code === 'run_not_found') return null;
      throw error;
    }
  };
  const hasScopedCallbacks = record => record.configuration.hooks.length > 0
    || !!record.configuration.hostVerification
    || record.configuration.contextSources.some(source => source.hostProjection)
    || record.configuration.tools.some(tool => tool.hostEffectProtocol === ENGINE_HOST_EFFECT);
  const continueOnSubscription = (runId, record) => {
    if (detachOnShutdown && hasScopedCallbacks(record)) driven.delete(runId);
    else drive(runId);
  };
  function requireLocalCallbacks(record) {
    if (detachOnShutdown) return;
    if (record.configuration.hooks.length > 0 && !host.services.hooks
      || record.configuration.contextSources.some(source => source.hostProjection) && !host.services.context
      || record.configuration.hostVerification && !host.services.verification)
      throw rpcError(ERRORS.params, 'the Run requires its original host services');
  }

  const handlers = {
    async initialize(params) {
      const offered = Array.isArray(params?.protocolVersions) ? params.protocolVersions : [];
      if (!offered.includes(ENGINE_PROTOCOL)) throw rpcError(ERRORS.params, 'no common protocol version', { supported: [ENGINE_PROTOCOL] });
      const observeOnly = params.host?.observeOnly === true;
      let roles, pin = false;
      if (params.childRoles !== undefined && (!studioChildRoles || observeOnly))
        throw rpcError(ERRORS.params, 'session_child_roles_unavailable');
      if (studioChildRoles) {
        assignedRoles ??= storedChildRoles();
        const selected = params.childRoles === undefined ? undefined : nativeChildRoles({ subAgents: params.childRoles });
        if (assignedRoles !== undefined && selected !== undefined && canonical(selected) !== canonical(assignedRoles))
          throw rpcError(ERRORS.params, 'session_child_roles_changed');
        roles = assignedRoles ?? selected ?? nativeChildRoles({ subAgents: startup.subAgents });
        pin = !observeOnly && assignedRoles === undefined;
        // A cold observation can have loaded the ledger before the first task attaches.
        if (runtimePromise && canonical(roles) !== canonical(pendingRoles)) {
          if (!pin || active.size) throw rpcError(ERRORS.params, 'session_child_roles_changed');
          const previous = runtime;
          runtime = null;
          runtimePromise = null;
          await previous?.close();
        }
        pendingRoles = roles;
      }
      // A history reader can open a cold session without replacing the
      // callbacks and approval authority of a concurrent execution owner.
      if (params.host?.observeOnly !== true || !host) host = { name: text(params.host?.name) ? params.host.name : 'unknown',
        services: { approvals: params.services?.approvals === true, tools: params.services?.tools === true,
          context: params.services?.context === ENGINE_CONTEXT,
          hooks: params.services?.hooks === ENGINE_HOOKS,
          verification: params.services?.verification === ENGINE_VERIFICATION,
          routingAdvisor: !observeOnly && params.services?.routingAdvisor === ROUTING_ADVISOR && studioRouteMindAuto(startup.model),
          toolEffects: detachOnShutdown && params.services?.toolEffects === ENGINE_HOST_EFFECT,
          toolReceipts: detachOnShutdown && params.services?.toolEffects === ENGINE_HOST_EFFECT
            && params.services?.toolReceipts === TOOL_RECEIPT_OBSERVATION_CONTRACT,
          durableApprovals: detachOnShutdown && params.services?.durableApprovals === true } };
      runtimePromise ??= createEngineRuntime({ workspaceRoot: startup.workspace, stateDir: startup.stateDir, sessionId: startup.sessionId,
        scope: startup.scope, authorize, callHostTool, callHostContext, callHostHook, callHostVerification, callHostReceipt, fetchImpl, sourceEnv: env,
        routingAdvisor: {
          enabled: () => host?.services?.routingAdvisor === true,
          select: (runId, evidence, signal) => callHost('host/routingAdvisor', { runId, phase: 'select',
            evidence: { failedEdits: evidence.failedEdits, priorConsultations: evidence.priorConsultations,
              priorAdvisorModelId: evidence.priorAdvisorModelId } }, 1800, signal),
          consult: ({ signal, ...request }) => callHost('host/routingAdvisor',
            { ...request, phase: 'consult' }, 28000, signal),
        },
        routingTakeover: {
          returnsToDefault: () => host?.services?.routingAdvisor === true && studioRouteMindAuto(startup.model),
          returnsAfterCutoff: () => host?.services?.routingAdvisor === true && studioRouteMindBalanced(startup.model),
          enabled: () => host?.services?.routingAdvisor === true,
          select: (runId, evidence, signal, envelope) => callHost('host/routingAdvisor', { runId, phase: 'takeover',
            envelope: { ...envelope, explicitOutputTokens: startup.model.requestOutputTokens ?? null },
            evidence: { boundary: evidence.boundary, failedEdits: evidence.failure?.failedEdits ?? 0,
              ...(evidence.repeatedVerificationFailure ? { repeatedVerificationFailure: true } : {}),
              pureCutoffsWithoutProgress: evidence.pureCutoffsWithoutProgress } }, 4500, signal),
        },
        commandSandbox: startup.commandSandbox, keepRecentTokens: startup.keepRecentTokens, onStream: captureModelDisplay,
        continuityFramePlacement: startup.continuityFramePlacement, boundedRetirement: startup.boundedRetirement,
        ...(env.AGENTKIT_ENGINE_TIMINGS === '1' ? { onTiming: sample => log('native-timing ' + JSON.stringify(sample)) } : {}),
        subAgents: studioChildRoles ? roles : detachOnShutdown ? startup.subAgents : undefined,
        defaultChildRoles: studioChildRoles,
        summaryReasoningEffort: startup.summaryReasoningEffort,
        ...(startup.summaryModel ? { summaryModel: { ...startup.summaryModel, apiKey: async () => env[startup.summaryModel.apiKeyEnv] ?? '' } } : {}),
        model: { ...startup.model, apiKey: async () => env[startup.model.apiKeyEnv] ?? '' } })
        .catch(error => { runtimePromise = null; throw error; });
      runtime = await runtimePromise;
      if (pin) {
        pinChildRoles(roles);
        assignedRoles = roles;
      }
      return { protocolVersion: ENGINE_PROTOCOL, engine: { name: '@kingsoftcloud/agentkit-harness-node', version: packageVersion(), ...runtime.info() },
        capabilities: { methods: [...METHODS, ...(runtime.submitGuidanceBatch ? [GUIDE_BATCH_METHOD] : []),
          ...(detachOnShutdown ? [DURABLE_APPROVAL_METHOD, ...(host.services.toolEffects ? [HOST_OBSERVATIONS_METHOD] : [])] : [])],
          ...(runtime.submitGuidanceBatch ? { interruptModelForGuidance: true } : {}),
          eventSchema: ENGINE_EVENT_SCHEMA, liveThinking: true, liveToolDrafts: true, liveText: true, hostServices: ['approvals', 'tools'],
          approvals: host.services.durableApprovals ? 'durable' : host.services.approvals ? 'host' : startup.approval,
          hostTools: host.services.tools, toolPolicy: ENGINE_TOOL_POLICY, executionPolicy: ENGINE_EXECUTION_POLICY, executionDeadline: true,
          ...(detachOnShutdown ? { scopedHostRequests: true, livePermissionApprovals: true } : {}),
          ...(studioChildRoles ? { sessionChildRoles: 'agentkit.session-child-roles/v1' } : {}),
          ...(host.services.context ? { hostContext: ENGINE_CONTEXT } : {}),
          ...(host.services.hooks ? { hostHooks: ENGINE_HOOKS } : {}),
          ...(host.services.routingAdvisor ? { routingAdvisor: ROUTING_ADVISOR } : {}),
          ...(host.services.verification ? { hostVerification: ENGINE_VERIFICATION, workspaceCommandVerification: ENGINE_COMMAND_VERIFIER } : {}),
          ...(host.services.toolEffects ? { hostToolEffects: ENGINE_HOST_EFFECT } : {}),
          ...(host.services.toolReceipts ? { hostToolReceipts: TOOL_RECEIPT_OBSERVATION_CONTRACT } : {}),
          ...(runtime.info().model.images ? { inputImages: ENGINE_INPUT_IMAGES } : {}),
          ...(engineView() ? { ui: { contract: ENGINE_VIEW_CONTRACT, sha256: engineView().sha256 } } : {}) } };
    },
    async 'run/start'(params) {
      if (!text(params?.objective)) throw rpcError(ERRORS.params, 'objective is required');
      if (params.hostTools?.length && !host.services.tools) throw rpcError(ERRORS.params, 'hostTools require the tools host service');
      if (params.hostContext !== undefined && !host.services.context)
        throw rpcError(ERRORS.params, 'hostContext requires a negotiated context host service');
      if (params.hostHooks !== undefined && !host.services.hooks)
        throw rpcError(ERRORS.params, 'hostHooks requires a negotiated Hook host service');
      if (params.hostVerification !== undefined && !host.services.verification)
        throw rpcError(ERRORS.params, 'hostVerification requires a negotiated verification service');
      const hostEffects = Array.isArray(params.hostTools) && params.hostTools.some(tool => tool?.effectProtocol !== undefined);
      if (hostEffects && !host.services.toolEffects)
        throw rpcError(ERRORS.params, 'host tool effects require a negotiated host service');
      if (Array.isArray(params.hostTools) && params.hostTools.some(tool => tool?.receiptObservation !== undefined) && !host.services.toolReceipts)
        throw rpcError(ERRORS.params, 'host receipt observation requires a negotiated host service');
      const runId = text(params.runId) ? params.runId : `run-${createHash('sha256').update(randomUUID()).digest('hex').slice(0, 24)}`;
      const existing = lookup(runId);
      if (existing) {
        if (!runtime.terminal(existing.snapshot)) {
          requireLocalCallbacks(existing);
          if (!detachOnShutdown || !hasScopedCallbacks(existing)) drive(runId);
        }
        return { ...status(runId), existing: true };
      }
      viewStore?.pin(startup.stateDir, runId, viewRef);
      const started = runtime.start({ runId, objective: params.objective, conversation: params.conversation, inputImages: params.inputImages, hostInstructions: params.hostInstructions ?? '', hostTools: params.hostTools, toolPolicy: params.toolPolicy,
        durableApprovals: host.services.durableApprovals, hostContext: params.hostContext, hostHooks: params.hostHooks,
        hostVerification: params.hostVerification,
        executionPolicy: params.executionPolicy,
        ...(params.preset === undefined ? {} : { preset: params.preset }), maxModelCalls: params.maxModelCalls ?? null });
      // HTTP needs a subscriber to serve run-scoped callbacks. The owned stdio
      // pipe already has the necessary callback handlers on the other end.
      if (!detachOnShutdown || !params.hostContext?.sources?.length && !params.hostHooks?.hooks?.length && !hostEffects && !params.hostVerification)
        drive(runId);
      return { ...status(runId), preset: started.preset, hostTools: started.hostTools, existing: false };
    },
    async 'run/status'(params) {
      requireRun(params);
      const rest = status(params.runId);
      return params.deliveryPresentation === true && rest.phase === 'completed' && text(rest.finalText)
        ? { ...rest, deliveryEvidence: runtime.deliveryEvidence(params.runId) } : rest;
    },
    async [HOST_OBSERVATIONS_METHOD](params) {
      if (!host.services.toolEffects) throw rpcError(ERRORS.method, 'host observations unavailable');
      requireRun(params);
      const result = runtime.completedHostObservations(runtime.load(params.runId));
      if (!result) throw rpcError(ERRORS.params, 'host observations unavailable for this Run');
      return result;
    },
    async 'run/events'(params) {
      const { runId } = params;
      const { snapshot, configuration } = requireRun(params);
      if (detachOnShutdown && params.follow === true && !driven.has(runId) && !runtime.terminal(snapshot)) {
        const idle = ['paused', 'awaiting_interaction', 'awaiting_reconciliation'].includes(snapshot.phase);
        const hasReceipt = snapshot.phase === 'awaiting_reconciliation' && snapshot.toolReconciliation
          && host.services.toolReceipts && hostReceiptSource(runtime.load(runId));
        if (!idle || hasReceipt || runtime.pendingCommands(runId).length) drive(runId);
      }
      const cursor = Number.isSafeInteger(params.cursor) && params.cursor >= 0 ? params.cursor : 0;
      const thinkingPresentation = typeof params.thinkingCursor === 'string';
      const draftPresentation = typeof params.toolDraftCursor === 'string';
      const textPresentation = typeof params.textCursor === 'string';
      const textCursor = textPresentation ? /^([\da-f-]{36}):(\d{1,16})$/.exec(params.textCursor) : null;
      const thinkingCursor = thinkingPresentation ? /^([\da-f-]{36}):(\d{1,16})$/.exec(params.thinkingCursor) : null;
      const deadline = Date.now() + Math.min(Math.max(Number(params.waitMs) || 0, 0), 30000);
      // The wait reads only the journal suffix; the Run record is loaded once, on return.
      for (;;) {
        lifetime.signal.throwIfAborted();
        const running = active.has(params.runId), events = runtime.events(params.runId, cursor);
        const live = (thinkingPresentation || draftPresentation || textPresentation) && running ? liveModelDisplay.get(runId) : null;
        let thinking, toolDraft, body;
        if (live) {
          const first = live.end - live.text.length;
          const after = thinkingCursor?.[1] === live.id ? Number(thinkingCursor[2]) : first;
          const start = Math.max(first, after);
          const draftCursor = `${live.id}:${live.draftRevision}`;
          const hasThinking = thinkingPresentation && start < live.end;
          const hasDraft = draftPresentation && live.draftRevision > 0 && draftCursor !== params.toolDraftCursor;
          const bodyFirst = live.bodyEnd - live.body.length;
          const bodyAfter = textCursor?.[1] === live.id ? Number(textCursor[2]) : bodyFirst;
          const bodyStart = Math.max(bodyFirst, bodyAfter);
          const hasText = textPresentation && bodyStart < live.bodyEnd;
          if ((hasThinking || hasDraft || hasText) && runtime.authority(runId).snapshot.pendingIntent === live.operationKey) {
            if (hasText) {
              const chunk = live.body.slice(bodyStart - bodyFirst, bodyStart - bodyFirst + THINKING_PAGE_CHARS);
              body = { requestId: publicRequestId(live.operationKey), cursor: `${live.id}:${bodyStart + chunk.length}`, offset: bodyStart, text: chunk };
            }
            if (hasThinking) {
              const chunk = live.text.slice(start - first, start - first + THINKING_PAGE_CHARS);
              thinking = { id: live.id, cursor: `${live.id}:${start + chunk.length}`, text: chunk };
            }
            if (hasDraft) toolDraft = { cursor: draftCursor, requestId: publicRequestId(live.operationKey),
              tools: [...live.tools].map(([index, name]) => ({ index, name })) };
          }
        }
        if (events.length || thinking || toolDraft || body || !running || Date.now() >= deadline) {
          const next = events.length ? events.at(-1).seq : cursor;
          if (next > (seen.get(params.runId) ?? 0)) seen.set(params.runId, next);
          const { snapshot } = runtime.authority(runId);
          return { events: events.map(event => {
            const projected = projectEngineEvent(event, !!configuration.hostVerification, thinkingPresentation || draftPresentation || textPresentation);
            if (projected.kind !== 'run.terminal' || projected.title !== 'completed' || !text(projected.detail)) return projected;
            const artifacts = currentDeliveryManifest(snapshot)?.artifacts;
            return { ...projected, ...(artifacts?.length ? { deliverables: artifacts } : {}),
              ...((thinkingPresentation || draftPresentation) ? { deliveryEvidence: runtime.deliveryEvidence(runId) } : {}) };
          }), cursor: next,
            ...(thinking ? { thinking } : {}),
            ...(toolDraft ? { toolDraft } : {}),
            ...(body ? { text: body } : {}),
            terminal: runtime.terminal(snapshot), running: active.has(runId) };
        }
        await displayWakeup.wait(runId, Math.min(250, Math.max(1, deadline - Date.now())), lifetime.signal);
      }
    },
    async 'run/resume'(params) {
      const record = requireRun(params);
      if (active.has(params.runId)) throw rpcError(ERRORS.runBusy, 'run is already running');
      const before = status(params.runId);
      if (!before.terminal) requireLocalCallbacks(record);
      if (before.phase === 'paused') runtime.submit(params.runId, { commandId: `resume-${randomUUID()}`, kind: 'resume', payload: {} });
      if (!before.terminal) continueOnSubscription(params.runId, record);
      return status(params.runId);
    },
    async 'run/guide'(params) {
      const record = requireRun(params);
      const { runId, inputId, text: input } = params;
      if (record.configuration.guidancePolicy !== 'boundary-guide/v1') return { status: 'unsupported' };
      if (!/^guide-[a-f0-9]{64}$/.test(inputId ?? '') || !text(input) || input.length > 32768)
        throw rpcError(ERRORS.params, 'invalid run guidance');
      const [command] = guidanceCommands(record, runId, [{ inputId, text: input }]);
      return runtime.submit(runId, command);
    },
    async [GUIDE_BATCH_METHOD](params) {
      const record = requireRun(params);
      if (!runtime.submitGuidanceBatch || record.configuration.guidancePolicy !== 'boundary-guide/v1')
        return { status: 'unsupported' };
      const { runId, inputs, interruptModel } = params;
      if (interruptModel !== undefined && typeof interruptModel !== 'boolean'
        || !Array.isArray(inputs) || !inputs.length || inputs.length > 8
        || inputs.some(item => !/^guide-[a-f0-9]{64}$/.test(item?.inputId ?? '') || !text(item?.text))
        || new Set(inputs.map(item => item.inputId)).size !== inputs.length
        || inputs.reduce((total, item) => total + item.text.length, 0) > 32768)
        throw rpcError(ERRORS.params, 'invalid run guidance batch');
      const commands = guidanceCommands(record, runId, inputs, true, interruptModel === true);
      return { items: runtime.submitGuidanceBatch(runId, commands) };
    },
    async [DURABLE_APPROVAL_METHOD](params) {
      requireRun(params);
      if (!detachOnShutdown || !text(params.interactionId) || !['allow', 'deny'].includes(params.decision))
        throw rpcError(ERRORS.params, 'interactionId and approval decision are required');
      const { runId, interactionId, decision, denialReason } = params;
      if (denialReason !== undefined && (decision !== 'deny' || !isApprovalDenialReason(denialReason)))
        throw rpcError(ERRORS.params, 'invalid approval denial reason');
      const commandId = `approval-${createHash('sha256').update(interactionId).digest('hex')}`;
      const record = runtime.load(runId);
      if (!record.commands.some(row => row.command.commandId === commandId)
        && runtime.pendingApproval(record.snapshot, record.configuration)?.interactionId !== interactionId)
        throw rpcError(ERRORS.params, 'interaction_mismatch');
      const receipt = runtime.submit(runId, { commandId, kind: 'submit_interaction',
        payload: { interactionId, decision, ...(denialReason === undefined ? {} : { denialReason }) } });
      if (receipt.status !== 'rejected') {
        const continueRun = () => { if (!closing && !status(runId).terminal) continueOnSubscription(runId, record); };
        const running = active.get(runId);
        if (running) {
          if (receipt.status === 'accepted') void running.done.then(continueRun);
        } else continueRun();
      }
      return receipt;
    },
    async 'run/cancel'(params) {
      requireRun(params);
      runtime.submit(params.runId, { commandId: `cancel-${randomUUID()}`, kind: 'cancel', payload: {} });
      receiptWaits.get(params.runId)?.abort();
      if (!active.has(params.runId) && !status(params.runId).terminal) drive(params.runId);
      return status(params.runId);
    },
    async 'ui/view'(params) {
      const view = params.sha256 === undefined ? engineView() : viewStore?.get(params.sha256);
      if (!view) throw rpcError(ERRORS.method, 'this engine build ships no task view');
      return view;
    },
    async shutdown() { closing = true; return { ok: true }; },
  };
  function requireRun(params) {
    if (!text(params?.runId)) throw rpcError(ERRORS.params, 'runId is required');
    const record = lookup(params.runId);
    if (!record) throw rpcError(ERRORS.runNotFound, 'run not found');
    return record;
  }

  for await (const line of frames) {
    if (!line.trim()) continue;
    let frame;
    try { frame = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: ERRORS.parse, message: 'Parse error' } }); continue; }
    if (frame && frame.method === undefined && pending.has(frame.id)) {
      const waiter = pending.get(frame.id); pending.delete(frame.id);
      if (frame.error) waiter.reject(new Error(String(frame.error.message ?? 'host error'))); else waiter.resolve(frame.result);
      continue;
    }
    if (!frame || frame.jsonrpc !== '2.0' || !text(frame.method)) {
      send({ jsonrpc: '2.0', id: frame?.id ?? null, error: { code: ERRORS.request, message: 'Invalid Request' } }); continue;
    }
    // Requests run concurrently so a long poll never blocks a cancel or an approval reply.
    const task = (async () => {
      const reply = body => { if (frame.id !== undefined) send({ jsonrpc: '2.0', id: frame.id, ...body }); };
      try {
        if (!Object.hasOwn(handlers, frame.method)) throw rpcError(ERRORS.method, 'Method not found');
        if (frame.method !== 'initialize' && !runtime) throw rpcError(ERRORS.notInitialized, 'initialize first');
        const invoke = () => handlers[frame.method](frame.params ?? {});
        if (frame.method === 'initialize') {
          const result = initialization.then(invoke);
          initialization = result.catch(() => {});
          reply({ result: await result });
        } else {
          reply({ result: await invoke() });
        }
      } catch (error) {
        reply({ error: error.rpc ?? { code: isNativeError(error) ? ERRORS.params : ERRORS.internalError,
          message: isNativeError(error) ? error.code : publicErrorMessage(error) } });
      }
      if (closing) frames.close();
    })().finally(() => {
      handlersInFlight.delete(task);
      reportActivity();
    });
    handlersInFlight.add(task);
    reportActivity();
  }
  closing = true;
  lifetime.abort();
  for (const { controller } of active.values()) controller.abort();
  for (const waiter of pending.values()) waiter.reject(new Error('engine closing'));
  await Promise.allSettled([...handlersInFlight, ...[...active.values()].map(item => item.done)]);
  await (await runtimePromise?.catch(() => null))?.close();
}
function rpcError(code, message, data) { return Object.assign(new Error(message), { rpc: { code, message, ...(data ? { data } : {}) } }); }

export function engineStartupFromArgs(argv, env) {
  const { values } = parseArgs({ args: argv, options: { workspace: { type: 'string' }, 'state-dir': { type: 'string' },
    session: { type: 'string' }, approval: { type: 'string' }, tenant: { type: 'string' }, user: { type: 'string' }, agent: { type: 'string' } } });
  const need = (value, name) => { if (!text(value)) throw new Error(`${name} is required`); return value; };
  const number = name => env[name] === undefined ? undefined : Number(env[name]);
  const recent = env.AGENTKIT_ENGINE_KEEP_RECENT_TOKENS;
  const keepRecentTokens = recent === undefined ? undefined : Number(recent);
  if (recent !== undefined && (!/^\d+$/.test(recent) || !Number.isSafeInteger(keepRecentTokens)))
    throw new Error('AGENTKIT_ENGINE_KEEP_RECENT_TOKENS must be a non-negative safe integer');
  // Two request-assembly switches stay off unless the Host names their only admitted value.
  const switched = (name, admitted) => {
    if (env[name] !== undefined && env[name] !== admitted) throw new Error(`${name} must be ${admitted}`);
    return env[name];
  };
  const continuityFramePlacement = switched('AGENTKIT_ENGINE_CONTINUITY_FRAME_PLACEMENT', 'after-history/v1');
  const boundedRetirement = switched('AGENTKIT_ENGINE_BOUNDED_RETIREMENT', 'keep-until-overflow/v1');
  const approval = values.approval ?? 'deny';
  if (!['allow', 'deny'].includes(approval)) throw new Error('--approval must be allow or deny');
  let subAgents;
  if (env.AGENTKIT_ENGINE_CHILD_ROLES !== undefined) {
    try { subAgents = JSON.parse(env.AGENTKIT_ENGINE_CHILD_ROLES); }
    catch { throw new Error('AGENTKIT_ENGINE_CHILD_ROLES must be a JSON array'); }
    if (!Array.isArray(subAgents)) throw new Error('AGENTKIT_ENGINE_CHILD_ROLES must be a JSON array');
  }
  let summaryModel;
  if (env.AGENTKIT_ENGINE_SUMMARY_MODEL_NAME !== undefined) {
    summaryModel = {
      name: need(env.AGENTKIT_ENGINE_SUMMARY_MODEL_NAME, 'AGENTKIT_ENGINE_SUMMARY_MODEL_NAME'),
      protocol: env.AGENTKIT_ENGINE_SUMMARY_MODEL_PROTOCOL ?? env.AGENTKIT_ENGINE_MODEL_PROTOCOL ?? 'openai-chat',
      baseUrl: env.AGENTKIT_ENGINE_SUMMARY_MODEL_BASE_URL ?? need(env.AGENTKIT_ENGINE_MODEL_BASE_URL, 'AGENTKIT_ENGINE_MODEL_BASE_URL'),
      apiKeyEnv: env.AGENTKIT_ENGINE_SUMMARY_MODEL_API_KEY_ENV ?? (env.AGENTKIT_ENGINE_SUMMARY_MODEL_BASE_URL === undefined
        ? env.AGENTKIT_ENGINE_MODEL_API_KEY_ENV ?? 'AGENTKIT_ENGINE_MODEL_API_KEY' : 'AGENTKIT_ENGINE_SUMMARY_MODEL_API_KEY'),
      compatibilityRule: env.AGENTKIT_ENGINE_SUMMARY_MODEL_COMPAT_RULE,
      contextWindow: number('AGENTKIT_ENGINE_SUMMARY_MODEL_CONTEXT_WINDOW'),
      maxOutputTokens: number('AGENTKIT_ENGINE_SUMMARY_MODEL_MAX_OUTPUT_TOKENS'),
      maxTokensPerImage: number('AGENTKIT_ENGINE_SUMMARY_MODEL_MAX_TOKENS_PER_IMAGE'),
      images: env.AGENTKIT_ENGINE_SUMMARY_MODEL_IMAGES === '1',
    };
  }
  return { workspace: need(values.workspace, '--workspace'), stateDir: need(values['state-dir'], '--state-dir'),
    subAgents, ...(summaryModel ? { summaryModel } : {}),
    ...(env.AGENTKIT_ENGINE_SUMMARY_REASONING_EFFORT === undefined ? {} : { summaryReasoningEffort: env.AGENTKIT_ENGINE_SUMMARY_REASONING_EFFORT }),
    ...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
    ...(continuityFramePlacement === undefined ? {} : { continuityFramePlacement }),
    ...(boundedRetirement === undefined ? {} : { boundedRetirement }),
    ...(env.AGENTKIT_ENGINE_STUDIO_CHILD_ROLES === '1' ? { studioChildRoles: true } : {}),
    sessionId: values.session ?? 'engine-session', approval, approvalTimeoutMs: number('AGENTKIT_ENGINE_APPROVAL_TIMEOUT_MS') ?? 600000,
    scope: { tenantId: values.tenant ?? 'local', workspaceId: 'local', userId: values.user ?? 'local-user', agentId: values.agent ?? 'engine' },
    ...(env.AGENTKIT_ENGINE_DESKTOP_WORKSPACE_SANDBOX === '1' && process.platform === 'darwin'
      ? { commandSandbox: 'seatbelt-workspace/v1' } : {}),
    model: { protocol: env.AGENTKIT_ENGINE_MODEL_PROTOCOL ?? 'openai-chat', name: need(env.AGENTKIT_ENGINE_MODEL_NAME, 'AGENTKIT_ENGINE_MODEL_NAME'),
      compatibilityRule: env.AGENTKIT_ENGINE_MODEL_COMPAT_RULE ?? env.KSADK_MODEL_COMPAT_RULE,
      baseUrl: need(env.AGENTKIT_ENGINE_MODEL_BASE_URL, 'AGENTKIT_ENGINE_MODEL_BASE_URL'),
      apiKeyEnv: env.AGENTKIT_ENGINE_MODEL_API_KEY_ENV ?? 'AGENTKIT_ENGINE_MODEL_API_KEY',
      reasoningEffort: env.AGENTKIT_ENGINE_MODEL_REASONING_EFFORT,
      contextWindow: number('AGENTKIT_ENGINE_MODEL_CONTEXT_WINDOW'), maxOutputTokens: number('AGENTKIT_ENGINE_MODEL_MAX_OUTPUT_TOKENS'),
      maxTokensPerImage: number('AGENTKIT_ENGINE_MODEL_MAX_TOKENS_PER_IMAGE'),
      requestOutputTokens: number('AGENTKIT_ENGINE_MODEL_REQUEST_OUTPUT_TOKENS'), images: env.AGENTKIT_ENGINE_MODEL_IMAGES === '1' } };
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); }
  catch { return false; }
}

if (isMain()) {
  let startup;
  try { startup = engineStartupFromArgs(process.argv.slice(2), process.env); }
  catch (error) { process.stderr.write(`agentkit-engine: ${error.message}\n`); process.exit(2); }
  serveEngine({ input: process.stdin, output: process.stdout, startup, log: message => process.stderr.write(`agentkit-engine: ${message}\n`) })
    .then(() => process.exit(0), error => { process.stderr.write(`agentkit-engine: ${publicErrorMessage(error)}\n`); process.exit(1); });
}
