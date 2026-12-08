// A complete Native engine composed only from this package and Core.
//
// A host that runs the engine out of process does not assemble tools, policy
// versions or prompts. It gives the engine a workspace, a model binding, its
// own instructions and an approval callback; everything else is engine-owned
// and can change with an engine release alone.
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { NativeKernel, configure, initialSnapshot, canonical, terminal, invariant, todoToolDefinitions, toolDiscoveryDefinitions,
  currentWorkspaceCheckNeedsRepair, declaredWorkspaceReceipt, routedLeadCommand, resolveEnginePreset, enginePresetToolDefinitions, presetRequestOutputTokens, FINAL_SUBMISSION_TOOL, REVIEW_SUBMISSION_TOOL } from '@kingsoftcloud/agentkit-harness-core';

/** Control tools the kernel adds while a Run executes, beyond those listed in its configuration. */
const KERNEL_TOOL_NAMES = [FINAL_SUBMISSION_TOOL, REVIEW_SUBMISSION_TOOL];
import { SqliteRunStore } from './sqlite-store.mjs';
import { createNativeModelPort, nativeModelRecoveryPolicy } from './model-port.mjs';
import { admitChatUsagePolicy } from './model-chat-usage.mjs';
import { validateMediaBlock } from './model-media.mjs';
import { admitProviderCompatibilityPolicy, resolveProviderCompatibility } from './model-provider-compat.mjs';
import { isProviderCompatibilityRule } from './model-inline-reasoning.mjs';
import { createNativeContextPort } from './context-counter.mjs';
import { bindNativeContext, nativeContextDefaults } from './context-profile.mjs';
import { privateDirectory } from './local-command-state.mjs';
import { createEngineDeliveryJournal, declaredWorkspaceScopePath, engineDeliveryEvidence } from './engine-delivery-evidence.mjs';
import { createNativeWorkspaceTools } from './workspace-tools.mjs';
import { createNativeLocalCommandTools } from './local-command-tools.mjs';
import { createOwnedCommandResolver } from './owned-command.mjs';
import { createBackgroundCommandPort } from './background-command-port.mjs';
import { createNativeArtifactStore } from './artifact-store.mjs';
import { nativeLocalExecutionMethods } from './local-execution-profile.mjs';
import { bindNativeModelSurface } from './model-surface-host.mjs';
import { nativeToolModelGuidance } from './tool-guidance.mjs';
import { createNativeWebTools } from './web-tools.mjs';
import { engineWebConfig } from './engine-web-config.mjs';
import { createNativeChildren, nativeChildRoles } from './children.mjs';
import { NATIVE_CHILD_WORKSPACE_TOOLS, NATIVE_CHILD_COMMAND_TOOLS } from './child-workspace-tools.mjs';
import { nativeChildToolDefinitions } from './child-tools.mjs';
import { nativeChildReaderDefinitions } from './child-readers.mjs';
import { nativeChildMergeDefinition } from './child-merge.mjs';
import { childCommandResource } from './child-command-resource.mjs';
import { createStudioNativeChildWorkspaces } from './child-workspace-binding.mjs';
import { NATIVE_ENGINE_INSTRUCTION_ASSEMBLY, engineBaseInstructions, renderEngineInstructions } from './instruction-assembly.mjs';
import { redactDiagnosticText } from '@kingsoftcloud/agentkit-harness-core/error-presentation';
import { admitEngineToolPolicy, restrictEngineTools } from './engine-tool-policy.mjs';
import { admitEngineContextSources, engineContextPort } from './engine-context.mjs';
import { admitEngineHooks, engineHookPort } from './engine-hooks.mjs';
import { ENGINE_HOST_EFFECT, completedHostObservations, engineUserObservations } from './engine-host-effects.mjs';
import { admitEngineVerification, ENGINE_COMMAND_VERIFIER, engineVerificationPort } from './engine-verification.mjs';

export const ENGINE_RUNTIME_CONTRACT = 'agentkit.engine-runtime/v1';
export const ENGINE_EXECUTION_POLICY = 'agentkit.engine-execution-policy/v1';
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const text = value => typeof value === 'string' && value.trim().length > 0;
const DURABLE_APPROVAL = 'durable-preflight/v1';
export const ENGINE_APPROVAL_CONTRACT = 'agentkit.engine-approval/v1';
export const engineApprovalSubject = ({ arguments: args = {} }) => {
  const subject = [args.command, args.path, args.url, args.task_id].find(text);
  return subject ? redactDiagnosticText(subject, 500) : null;
};

const approvalDenialMessages = {
  approval_prompts_disabled: 'This action requires one-time authorization, but approval prompts are disabled in this session. Changing the arguments cannot grant permission. Do not retry the denied action or try to bypass approval; continue with permitted work, or tell the user to enable approval prompts before trying again.',
  approval_rejected: 'The user declined this action. Do not retry it with different arguments or use another tool to bypass the decision.',
  approval_unavailable: 'No approval responder is available for this action. Changing the arguments cannot grant permission. Continue with permitted work and report the limitation.',
  approval_cancelled: 'This approval was cancelled. The action did not run. Do not request it again unless the user asks to continue.',
};

function durableDecision(record, request, explainDenial = false, workspaceWriteSafe = false, sandboxEscalation = false) {
  const { call, operationKey } = request;
  const interactionId = `engine-permission-${digest({ runId: request.runId, call, definition: request.definition })}`;
  // Walk backward only within the lifetime of this call. A reused provider
  // call ID cannot inherit a grant after its previous invocation completed.
  for (let index = record.events.length - 1; index >= 0; index--) {
    const { kind, payload } = record.events[index];
    if (payload.callId !== call.callId) continue;
    if (kind === 'tool.completed') break;
    if (kind !== 'approval.resolved') continue;
    const intentKey = payload.interactionId?.slice(0, -':approval'.length);
    if (!intentKey || intentKey === operationKey) continue;
    const receipt = record.receipts.find(row => row.operationKey === intentKey && row.status === 'committed');
    if (receipt?.result.results?.some(result => result.status === 'approval_required' && result.interactionId === interactionId)) {
      if (payload.decision === 'allow') return 'allow';
      if (explainDenial && Object.hasOwn(approvalDenialMessages, payload.denialReason))
        return { status: 'error', content: { code: payload.denialReason, executed: false, retryable: false,
          message: approvalDenialMessages[payload.denialReason] } };
      return 'deny';
    }
  }
  return { status: 'approval_required', approvalPolicy: DURABLE_APPROVAL, interactionId,
    content: { contract: ENGINE_APPROVAL_CONTRACT, code: 'approval_required', argumentDigest: digest(call.arguments),
      subject: engineApprovalSubject(call), ...(workspaceWriteSafe ? { workspaceWriteSafe } : {}),
      ...(sandboxEscalation ? { sandboxEscalation } : {}) } };
}

function admitExecutionPolicy(policy, legacyMaxModelCalls) {
  if (policy === undefined) return { maxWallMs: null, maxModelCalls: legacyMaxModelCalls, maxToolCalls: null };
  const limit = (value, minimum) => value === null || Number.isSafeInteger(value) && value >= minimum;
  invariant(policy && typeof policy === 'object' && legacyMaxModelCalls === null
    && Object.keys(policy).every(key => ['contract', 'strategy', 'maxWallMs', 'maxModelCalls', 'maxToolCalls', 'deadlineAt'].includes(key))
    && policy.contract === ENGINE_EXECUTION_POLICY && ['direct', 'plan-act-observe'].includes(policy.strategy)
    && limit(policy.maxWallMs, 1) && limit(policy.maxModelCalls, 1) && limit(policy.maxToolCalls, 0)
    && (policy.deadlineAt === undefined || Number.isSafeInteger(policy.deadlineAt) && policy.deadlineAt > 0),
  'engine_execution_policy_invalid');
  return { maxWallMs: policy.maxWallMs, maxModelCalls: policy.maxModelCalls, maxToolCalls: policy.maxToolCalls,
    ...(policy.deadlineAt === undefined ? {} : { deadlineAt: policy.deadlineAt }) };
}

export function studioRouteMindGateway(baseUrl) {
  const url = new URL(baseUrl);
  return url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
    && /^\/agentkit\/models\/(?:bound|routemind-balanced%3A[a-zA-Z0-9._-]+%7Cep-[a-zA-Z0-9-]+)\/v1$/i.test(url.pathname);
}

export function studioRouteMindAuto(model) {
  return model.name === 'auto' && (model.protocol ?? 'openai-chat') === 'openai-chat'
    && studioRouteMindGateway(model.baseUrl);
}

export function studioRouteMindBalanced(model) {
  return studioRouteMindAuto(model)
    && new URL(model.baseUrl).pathname.toLowerCase().startsWith('/agentkit/models/routemind-balanced%3a');
}

/** The StarFlow balanced endpoint implements this switch before routing. */
export function projectBalancedActionRecovery(request, model) {
  if (!(request.reasoningCutoffRetry || request.advisedRepairRetry) || request.routingModel || request.finalizationOnly
    || request.profile.thinkingMode !== undefined || !studioRouteMindBalanced(model)) return request;
  const { reasoningEffort: _effort, ...profile } = request.profile;
  return { ...request, profile: { ...profile, thinkingMode: 'disabled' } };
}

/** Keep visual estimation separate from encoded payload size. Pi uses an
 * estimated 4,800 characters at 3.5 characters per token for each image. */
function engineImageBudget(description) {
  if (!description.input.includes('image')) return {};
  if (description.maxTokensPerImage !== undefined) return { maxTokensPerImage: description.maxTokensPerImage };
  const officialDeepSeekFlash = URL.canParse(description.baseUrl)
    && new URL(description.baseUrl).origin === 'https://api.deepseek.com'
    && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(description.modelName);
  return { maxTokensPerImage: officialDeepSeekFlash ? 1024 : Math.ceil(4800 / 3.5) };
}

/** Validate the model binding a host supplies. The API key never enters a Run. */
export function admitEngineModel(model) {
  invariant(model && typeof model === 'object' && text(model.name) && text(model.baseUrl)
    && ['openai-chat', 'anthropic-messages', 'openai-responses'].includes(model.protocol ?? 'openai-chat')
    && (model.contextWindow === undefined || Number.isSafeInteger(model.contextWindow) && model.contextWindow >= 2048)
    && (model.maxOutputTokens == null || Number.isSafeInteger(model.maxOutputTokens) && model.maxOutputTokens > 0)
    && (model.requestOutputTokens == null || Number.isSafeInteger(model.requestOutputTokens) && model.requestOutputTokens > 0)
    && (model.images === undefined || typeof model.images === 'boolean')
    && (model.maxTokensPerImage === undefined || model.images === true
      && Number.isSafeInteger(model.maxTokensPerImage) && model.maxTokensPerImage > 0)
    && (model.compatibilityRule === undefined || isProviderCompatibilityRule(model.compatibilityRule))
    && (model.reasoningEffort === undefined || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(model.reasoningEffort))
    && typeof model.apiKey === 'function', 'engine_model_invalid');
  const contextWindow = model.contextWindow ?? 128000;
  return { protocol: model.protocol ?? 'openai-chat', modelName: model.name, baseUrl: model.baseUrl, parameters: {},
    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
    ...(model.maxTokensPerImage === undefined ? {} : { maxTokensPerImage: model.maxTokensPerImage }),
    ...(model.compatibilityRule === undefined ? {} : { compatibilityRule: model.compatibilityRule }),
    input: model.images ? ['text', 'image'] : ['text'], contextWindow,
    maxOutputTokens: presetRequestOutputTokens({ configured: model.requestOutputTokens ?? null,
      modelMaxOutputTokens: model.maxOutputTokens ?? null, contextWindow }),
    requestTimeoutMs: model.requestTimeoutMs ?? 180000 };
}

export function engineProviderCompatibilityRule(description) {
  if (description.compatibilityRule || description.protocol !== 'openai-chat'
    || description.modelName.trim().toLowerCase() !== 'glm-5.3-flash') return description.compatibilityRule;
  const hostname = new URL(description.baseUrl).hostname;
  if (/(^|\.)kspmas(?:-internal)?\.ksyun\.com$/.test(hostname)) return 'kspmas-gateway';
  if (/(^|\.)(z\.ai|bigmodel\.cn)$/.test(hostname)) return 'zai';
  return 'permissive';
}

const CONVERSATION_TURNS = 64, CONVERSATION_CHARS = 60000;
export const ENGINE_INPUT_IMAGES = Object.freeze({ maxCount: 8, maxEncodedBytes: 6 * 1024 * 1024 });

function engineInputMedia(inputImages, supportsImages) {
  if (inputImages === undefined) return [];
  invariant(Array.isArray(inputImages) && inputImages.length <= ENGINE_INPUT_IMAGES.maxCount, 'engine_input_images_invalid');
  if (!inputImages.length) return [];
  invariant(supportsImages, 'engine_input_images_unsupported');
  let encodedBytes = 0;
  return inputImages.map(block => {
    const url = block?.image_url?.url;
    invariant(typeof url === 'string' && url.startsWith('data:image/'), 'engine_input_image_must_be_inline');
    encodedBytes += Buffer.byteLength(url, 'utf8');
    invariant(encodedBytes <= ENGINE_INPUT_IMAGES.maxEncodedBytes, 'engine_input_images_too_large');
    try { return validateMediaBlock(block, ENGINE_INPUT_IMAGES.maxEncodedBytes); }
    catch { invariant(false, 'engine_input_images_invalid'); }
  });
}

/** Earlier turns of the conversation a new Run continues. The engine decides how
 * they reach the model; the host only supplies role and text. Newest turns win
 * when the history exceeds the budget. */
function engineConversation(conversation) {
  invariant(conversation === undefined || Array.isArray(conversation) && conversation.every(turn => turn && typeof turn === 'object'
    && ['user', 'assistant'].includes(turn.role) && typeof turn.text === 'string'), 'engine_conversation_invalid');
  const turns = [];
  let used = 0;
  for (const turn of [...(conversation ?? [])].reverse()) {
    const body = turn.text.trim();
    if (!body) continue;
    if (turns.length >= CONVERSATION_TURNS || used + body.length > CONVERSATION_CHARS) break;
    turns.unshift(`${turn.role === 'user' ? 'User' : 'Assistant'}: ${body}`); used += body.length;
  }
  return turns;
}

export function renderEngineObjective(objective, conversation) {
  const turns = engineConversation(conversation);
  if (!turns.length) return objective;
  return ['This Run continues an existing conversation. Earlier turns, oldest first:', '', ...turns, '',
    'The current request, which is your task:', objective].join('\n');
}

const HOST_TOOL_LIMIT = 128;
const HOST_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Admit tools the host implements (MCP servers, knowledge bases, Skills).
 * The engine only advertises them and forwards calls; the host executes and
 * authorizes. A read-only tool may be re-run after a crash; any other tool is
 * never replayed by the engine. */
export function admitHostTools(tools, reserved, durableApprovals = false, hostReceipts = false) {
  invariant(tools === undefined || Array.isArray(tools) && tools.length <= HOST_TOOL_LIMIT, 'engine_host_tools_invalid');
  const seen = new Set();
  return (tools ?? []).map(tool => {
    invariant(tool && typeof tool === 'object' && !Array.isArray(tool)
      && Object.keys(tool).every(key => ['name', 'description', 'parameters', 'readOnly', 'timeoutMs', 'deferred', 'effectProtocol', 'receiptObservation'].includes(key))
      && typeof tool.name === 'string' && HOST_TOOL_NAME.test(tool.name) && !reserved.has(tool.name) && !seen.has(tool.name)
      && typeof tool.description === 'string' && tool.description.length <= 4000
      && tool.parameters && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters) && tool.parameters.type === 'object'
      && (tool.readOnly === undefined || typeof tool.readOnly === 'boolean')
      && (tool.deferred === undefined || typeof tool.deferred === 'boolean')
      && (tool.effectProtocol === undefined || tool.effectProtocol === ENGINE_HOST_EFFECT && tool.readOnly !== true)
      && (tool.receiptObservation === undefined || hostReceipts && tool.receiptObservation === true && tool.effectProtocol === ENGINE_HOST_EFFECT)
      && (tool.timeoutMs === undefined || Number.isSafeInteger(tool.timeoutMs) && tool.timeoutMs >= 1000 && tool.timeoutMs <= 600000),
    'engine_host_tools_invalid');
    seen.add(tool.name);
    const readOnly = tool.readOnly === true;
    return { name: tool.name, description: tool.description || `Host tool ${tool.name}`, parameters: structuredClone(tool.parameters),
      readOnly, concurrentSafe: readOnly, permissions: [], timeoutMs: tool.timeoutMs ?? 120000,
      contextRole: 'none', observationRole: 'none', progressObservation: false, contextRetention: 'normal',
      recoveryPolicy: readOnly ? 'safe-read/v1' : tool.receiptObservation ? 'receipt-observation/v1' : 'manual',
      ...(tool.effectProtocol ? { hostEffectProtocol: tool.effectProtocol,
        ...(durableApprovals && !(tool.name === 'web_search' && tool.readOnly === true) ? { approvalPolicy: DURABLE_APPROVAL } : {}) } : {}),
      ...(tool.deferred ? { discovery: { deferred: true } } : {}) };
  });
}

function builtInChildRoles(workspaceTools, commandTools) {
  const available = workspaceTools.filter(tool => NATIVE_CHILD_WORKSPACE_TOOLS.includes(tool.name));
  const commands = commandTools.filter(tool => NATIVE_CHILD_COMMAND_TOOLS.includes(tool.name));
  const [explore, general] = nativeChildRoles({ subAgents: [{
    name: 'explore',
    description: 'Read-only exploration of files, code, and test evidence. Use for targeted research without editing.',
    instructions: 'Inspect the workspace with read-only tools. Return evidence with file paths and exact next steps.',
    tools: available.filter(tool => tool.readOnly).map(tool => tool.name),
    concurrentSafe: true, inheritSkills: false,
  }, {
    name: 'general',
    description: 'Carry out a self-contained implementation or verification in an isolated workspace.',
    instructions: 'Implement and verify the assigned work within the specified files. Report changes and how you checked them.',
    tools: [...available, ...commands].filter(tool => !/rewind|checkpoint|delete/.test(tool.name)).map(tool => tool.name),
    inheritSkills: false,
  }] }, { childAllocationPolicy: 'parent-shared/v1' });
  return [explore, general];
}

/** Build one engine bound to a workspace and a session. `authorize(request)`
 * resolves to 'allow' or 'deny' for every mutating or command tool call.
 * `callHostTool({ runId, callId, name, arguments, signal })` executes a host
 * tool and resolves to `{ status: 'ok' | 'error', content }`. */
export async function createEngineRuntime({ workspaceRoot, stateDir, sessionId, scope, model, summaryModel, summaryReasoningEffort, authorize, callHostTool,
  callHostContext, callHostHook, callHostVerification, callHostReceipt, owner = `engine-${process.pid}`,
  fetchImpl = fetch, sourceEnv = process.env, commandSandbox, keepRecentTokens, continuityFramePlacement, boundedRetirement, subAgents, defaultChildRoles = false, runStore, onStream, onTiming, routingAdvisor, routingTakeover } = {}) {
  invariant(text(workspaceRoot) && text(stateDir) && text(sessionId) && typeof authorize === 'function'
    && scope && ['tenantId', 'workspaceId', 'userId', 'agentId'].every(key => text(scope[key])), 'engine_runtime_invalid');
  const root = realpathSync(resolve(workspaceRoot));
  mkdirSync(stateDir, { recursive: true });
  const windows = process.platform === 'win32';
  if (windows) privateDirectory(realpathSync(stateDir));
  const startingUrl = new URL(model.baseUrl);
  const studioRolePath = /^\/agentkit\/models\/routemind-role%3A[a-zA-Z0-9._-]+\/v1$/i;
  const isRouteMindRole = role => /^routemind-role:[a-zA-Z0-9._-]+\|/.test(role.modelProfileId ?? '');
  const configuredRoles = nativeChildRoles({ subAgents });
  const leadership = configuredRoles.some(isRouteMindRole)
    && defaultChildRoles && startingUrl.protocol === 'http:' && model.protocol === 'openai-chat'
    && ['127.0.0.1', '[::1]'].includes(startingUrl.hostname) && studioRolePath.test(startingUrl.pathname);
  // A reopened Studio session can still have roles pinned from an Auto turn.
  const customRoles = defaultChildRoles && !leadership
    ? configuredRoles.filter(role => !isRouteMindRole(role)) : configuredRoles;
  const description = admitEngineModel(leadership ? { ...model, compatibilityRule: 'kspmas-gateway' } : model);
  const summaryDescription = summaryModel ? admitEngineModel(summaryModel) : description;
  invariant(!description.input.includes('image') || summaryDescription.input.includes('image'), 'engine_summary_model_images_unsupported');
  invariant(summaryReasoningEffort === undefined || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(summaryReasoningEffort),
    'engine_summary_reasoning_effort_invalid');
  const supportsImages = description.input.includes('image');
  const store = runStore ?? new SqliteRunStore(join(stateDir, 'runs.sqlite'));
  const approvalEvidence = request => store.toolApprovalEvidence?.(request.scope, request.runId, request.call.callId)
    ?? store.load(request.scope, request.runId);
  const decide = async (request, explainDenial = false, workspaceWriteSafe = false, sandboxEscalation = false) => {
    if (request.definition?.approvalPolicy === DURABLE_APPROVAL)
      return durableDecision(approvalEvidence(request), request, explainDenial, workspaceWriteSafe, sandboxEscalation);
    return await authorize(request) === 'allow' ? 'allow' : 'deny';
  };
  const artifacts = await createNativeArtifactStore({ directory: join(stateDir, 'artifacts'), scope });
  const execution = nativeLocalExecutionMethods({ enabled: true, settings: {}, sourceEnv, workspaceRoot: root, commandBackend: 'local_process' });
  const executionOptions = { modern: true, resourceProfile: 'local-development/v3' };
  const local = execution.localExecution(executionOptions);
  const workspace = createNativeWorkspaceTools({ workspaceRoot: root, stateDir: join(stateDir, 'workspace'), sessionId,
    authorize: request => decide(request, true) });
  const deliveries = createEngineDeliveryJournal(join(stateDir, 'delivery'), () => workspace.captureDelivery(), () => workspace.captureScope());
  const commands = windows ? null : createNativeLocalCommandTools({ workspaceRoot: root, stateRoot: join(stateDir, 'commands'), sessionId,
    settings: local.settings, sourceEnv: local.environment, outputPolicy: local.outputPolicy, environmentPolicy: local.environmentPolicy,
    shellPolicy: commandSandbox,
    artifacts, authorize: (request, info) => request.definition.readOnly && !request.definition.approvalPolicy ? 'allow' : decide(request, true,
      !info?.escalation && (info?.readOnlyCommand || info?.sandboxedCommand), info?.escalation),
    classifyApproval: true, captureWorkspace: request => workspace.capture(request), onTiming,
    resolveOwnedCommand: createOwnedCommandResolver({ scope, store }) });
  const search = engineWebConfig(sourceEnv);
  const web = createNativeWebTools({ fetch: fetchImpl, providerConfig: search.providerConfig, authorize: decide, sessionId, inlineMaxChars: 6000 });
  // Do not advertise a search which can only return provider_not_configured.
  // Public page fetching remains available independently of search credentials.
  if (!search.configured) web.definitions = web.definitions.filter(tool => tool.name !== 'web_search');
  const owners = [workspace, ...(commands ? [commands] : []), web];
  const route = new Map(owners.flatMap(port => port.definitions.map(definition => [definition.name, port])));
  // Anything a Run advertises that the engine does not own was admitted as a host tool.
  const hostPort = {
    async execute(request) {
      if (typeof callHostTool !== 'function') return { status: 'error', content: { code: 'host_tools_unavailable', message: 'The host did not provide tool execution.' } };
      try {
        const effectBound = request.definition?.hostEffectProtocol === ENGINE_HOST_EFFECT;
        const record = effectBound ? store.load(request.scope, request.runId) : null;
        const decision = record && request.definition.approvalPolicy === DURABLE_APPROVAL
          ? durableDecision(record, request, true) : null;
        if (decision === 'deny') return { status: 'error', content: { code: 'policy_denied', executed: false } };
        if (decision?.status === 'error') return decision;
        const effect = record ? {
          contract: ENGINE_HOST_EFFECT, operationKey: request.operationKey,
          sourceEventId: record.events.at(-1)?.eventId ?? null,
          goal: record.snapshot.goal, goalRevision: record.snapshot.goalRevision,
          observations: engineUserObservations(store, request.scope, record.snapshot),
          approved: decision === 'allow', canRequestApproval: decision?.status === 'approval_required',
        } : undefined;
        const reply = await callHostTool({ runId: request.runId, callId: request.call.callId, name: request.call.name,
          arguments: request.call.arguments ?? {}, signal: request.signal, timeoutMs: request.definition?.timeoutMs ?? 120000, effect });
        if (effectBound && reply?.status === 'approval_required') {
          return decision?.status === 'approval_required' ? decision
            : { status: 'error', content: { code: 'host_tool_approval_unavailable', executed: false } };
        }
        if (effectBound && reply?.status === 'uncertain')
          return { status: 'uncertain', content: { code: 'host_tool_outcome_unknown' } };
        if (effectBound && !['ok', 'error'].includes(reply?.status))
          return { status: 'uncertain', content: { code: 'host_tool_outcome_unknown' } };
        const status = reply?.status === 'ok' ? 'ok' : 'error';
        return { status, content: reply?.content === undefined ? null : JSON.parse(JSON.stringify(reply.content)) };
      } catch (error) {
        if (request.definition?.hostEffectProtocol === ENGINE_HOST_EFFECT) {
          request.signal.throwIfAborted();
          return { status: 'uncertain', content: { code: 'host_tool_outcome_unknown' } };
        }
        return { status: 'error', content: { code: 'host_tool_failed', message: String(error?.message ?? error).slice(0, 2000) } };
      }
    },
  };
  const ownerOf = request => route.get(request?.call?.name ?? request?.name) ?? hostPort;
  const bound = owners.flatMap(port => port.definitions).map(definition => {
    const media = definition.name === 'read_workspace_file' && supportsImages ? { ...definition, workspaceMediaPolicy: 'bounded-image-read/v1' } : definition;
    const guidance = nativeToolModelGuidance(media, { commandBackend: 'local_process' });
    return guidance.length ? { ...media, modelGuidance: guidance } : media;
  });
  // Some owners do their own preflight, including validating the workspace
  // before requesting approval. Gate read-only workspace calls and externally
  // owned callbacks here when the Run's policy explicitly requires it.
  const preflight = async (request, dispatch) => {
    if (request.definition.approvalPolicy === DURABLE_APPROVAL
      && (!request.definition.hostEffectProtocol || request.definition.hostApprovalRequired)) {
      const decision = await decide(request, true);
      if (decision === 'deny') return { status: 'error', content: { code: 'policy_denied', executed: false } };
      if (decision !== 'allow') return decision;
    }
    return dispatch();
  };
  const leadsRepair = run => run.context.routedLeadRepairGoal === run.goalRevision;
  const leadPatchPublished = event => event.kind === 'tool.completed' && event.payload.name === 'native_child_merge'
    && event.payload.status === 'ok';
  function settledLeadDelivery(run, observation) {
    if (!observation) return null;
    try {
      const item = JSON.parse(observation.content);
      const result = JSON.parse(item.result);
      return item.source === 'child_result' && !item.textTruncated && item.childRunId === result.child_run_id
        && run.childBudgetReservations.some(child => child.childRunId === item.childRunId
          && child.childScope.agentId === run.scope.agentId + ':child:routemind-executor'
          && child.settledUsageDigest !== null) ? result : null;
    } catch { return null; }
  }
  function workspaceAcceptance(run, configuration) {
    if (leadsRepair(run)) return 'ready';
    if (run.pendingTools.length) return 'waiting_for_child_patch';
    const { maxWallMs, finalizationReserveWallMs } = configuration.limits;
    const executionTime = maxWallMs === null ? Infinity
      : maxWallMs - run.activeElapsedMs - finalizationReserveWallMs;
    if (!run.childRunIds.length && executionTime > 0) {
      // A directory listing adds no repair scope when the goal already names
      // the only target and its verification command.
      const declaredRepair = !!declaredWorkspaceScopePath(run.goal) && !!routedLeadCommand(run.goal);
      const canUseObservation = run.usage.modelCalls === 1 && executionTime >= 25_000
        && run.messages.some(message => !message.history && message.role === 'tool' && message.toolOutcome === 'ok'
          && (!declaredRepair || message.name !== 'list_workspace_files'));
      if (!canUseObservation && run.phase === 'preparing_context' && run.usage.modelCalls > 0 && customRoles.length === 1
        && customRoles[0].name === 'routemind-executor'
        && !run.messages.some(message => !message.history && message.toolCalls?.some(call => call.name === 'native_delegate'))) {
        return { kind: 'delegate_executor', role: customRoles[0].name,
          task: 'Implement the original user goal in the isolated workspace and validate the patch against the requested checks.' };
      }
      return 'waiting_for_child_patch';
    }
    const events = store.events(run.scope, run.runId);
    const merged = events.some(leadPatchPublished);
    if (merged && !currentWorkspaceCheckNeedsRepair(run, configuration)) return 'merged_patch';
    const delegate = events.findLast(event => event.kind === 'tool.completed' && event.payload.name === 'native_delegate');
    const child = run.children.find(item => item.runId === delegate?.payload.content?.child_run_id);
    const delivery = settledLeadDelivery(run, run.messages.findLast(message => !message.history && message.kind === 'background_child_observation'));
    const failed = child?.state === 'failed' || delegate?.payload.status === 'error'
      && delegate.payload.content?.status === 'failed' && typeof delegate.payload.content.child_run_id === 'string'
      || delivery?.status === 'completed' && delivery.outcome !== 'verified'
        && (!delivery.workspace_review || delivery.workspace_review.draft_only === true);
    if ((merged || failed) && !run.childBudgetReservations.some(item => item.settledUsageDigest === null)) {
      const executor = customRoles.find(role => role.name === 'routemind-executor');
      const review = delivery?.workspace_review;
      const supportsFollowup = configuration.tools.some(tool => tool.name === 'native_delegate'
        && tool.parameters.properties?.continuation_of);
      // A follow-up still needs time in its own window, with room after it
      // for parent review and independent verification.
      if (!merged && run.phase === 'preparing_context' && !run.planMode?.active && !run.queuedGuidance.length
        && !run.pendingGuidanceIds?.length && !run.workspaceModifiedPaths.length
        && run.context.executorRepairScheduledGoal !== run.goalRevision && executionTime >= 135_000
        && supportsFollowup && executor && declaredWorkspaceScopePath(run.goal) === review?.path
        && review?.draft_only === true && review.child_check?.exit_code > 0
        && !review.child_check.timed_out && (review.diff || review.patch?.diff_digest)) {
        return { kind: 'delegate_executor', role: executor.name, continuationOf: delivery.child_run_id,
          task: 'Repair the existing isolated draft using the recorded failed check. Keep the changes that work, edit only the requested file, and verify the changed revision.' };
      }
      const writeAdmitted = configuration.tools.some(tool => ['write_workspace_file', 'edit_workspace_file'].includes(tool.name)
        && (configuration.contract.allowedToolNames === null || configuration.contract.allowedToolNames.includes(tool.name)));
      if (writeAdmitted && executionTime >= 25_000) return 'lead_repair';
      return merged ? 'ready' : 'child_patch_unavailable';
    }
    return executionTime <= 0 ? 'child_patch_unavailable' : 'waiting_for_child_patch';
  }
  const tools = {
    approvalPolicy: DURABLE_APPROVAL,
    execute(request, lifecycle) {
      const owner = ownerOf(request);
      if (leadership && owner === children && request.call.name === 'native_delegate'
        && request.call.arguments.role === 'routemind-executor') {
        const run = store.authority(request.scope, request.runId).snapshot;
        const continuation = request.call.arguments.continuation_of;
        if (continuation !== undefined && !store.events(run.scope, run.runId).some(event => event.kind === 'routing.executor_scheduled'
          && event.payload.callId === request.call.callId && event.payload.continuationOf === continuation))
          return { status: 'error', content: { error_code: 'child_followup_not_scheduled', executed: false } };
        const declaration = run.messages.findLast(message => message.role === 'assistant'
          && message.toolCalls?.some(call => call.callId === request.call.callId));
        const first = declaration?.toolCalls?.find(call => call.name === 'native_delegate'
          && call.arguments.role === 'routemind-executor' && !call.wireArgumentsInvalid);
        const active = run.childBudgetReservations.find(child => child.settledUsageDigest === null
          && child.childScope.agentId === run.scope.agentId + ':child:routemind-executor'
          && child.parentToolCallId !== request.call.callId);
        if (active || first && first.callId !== request.call.callId) {
          const executor = active ?? run.childBudgetReservations.find(child => child.parentToolCallId === first?.callId);
          return { status: 'ok', content: { status: 'already_delegated', executed: false,
            ...(executor ? { child_run_id: executor.childRunId } : {}),
            instruction: 'This reply already assigned the executor. Use the existing child result before requesting more work.' } };
        }
      }
      if (leadership && (owner === workspace || owner === commands) && !request.definition.readOnly) {
        const run = store.authority(request.scope, request.runId).snapshot;
        const leadRepair = leadsRepair(run);
        const args = request.call.arguments;
        const verifiesPatch = request.call.name === 'run_command' && args.command === routedLeadCommand(run.goal) && !args.background
          && (!args.cwd || args.cwd === '.' || typeof args.cwd === 'string' && isAbsolute(args.cwd) && resolve(args.cwd) === root)
          && (!args.env || !Object.keys(args.env).length)
          && (leadRepair || store.events(request.scope, request.runId).some(leadPatchPublished));
        const repairsPatch = leadRepair && owner === workspace && ['write_workspace_file', 'edit_workspace_file'].includes(request.call.name);
        if (leadRepair && !verifiesPatch && !repairsPatch) return { status: 'error', content: {
          code: 'routemind_lead_repair_scope', executed: false, acceptanceCommand: routedLeadCommand(run.goal) ?? null,
          message: 'You own the repair now. Read and edit the target directly. Only the declared acceptance command can run, in the foreground at the workspace root with its default environment.' } };
        if (!verifiesPatch && !repairsPatch) return { status: 'error', content: { code: 'routemind_delegate_implementation', executed: false,
            message: 'Delegate implementation to the authorized executor and publish the reviewed patch before acceptance.' } };
      }
      const dispatch = () => owner.execute(request, lifecycle);
      return owner === hostPort || owner === children || owner === workspace && request.definition.readOnly
        ? preflight(request, dispatch) : dispatch();
    },
    checkPlanMode: async request => (ownerOf(request).checkPlanMode ?? (async () => true))(request),
    recoverApproval(request) {
      const { call, definition } = request;
      // Only the local governed launcher uses this proof. A prior grant means
      // the process may have started, so continue through ordinary reconciliation.
      if (!commands || route.get(call.name) !== commands || call.name !== 'run_command'
        || call.arguments.background !== true || call.arguments.sandbox_permissions === 'danger-full-access'
        || definition.approvalPolicy !== DURABLE_APPROVAL) return null;
      const decision = durableDecision(approvalEvidence(request), request);
      return decision?.status === 'approval_required' ? decision : null;
    },
    observeReceipt(request) {
      if (ownerOf(request) === hostPort && request.definition?.hostEffectProtocol === ENGINE_HOST_EFFECT
        && request.definition.recoveryPolicy === 'receipt-observation/v1') return callHostReceipt?.(request);
      return (route.get(request?.call?.name) ?? workspace).observeReceipt?.(request);
    },
    repairWorkspace: request => workspace.repairWorkspace(request),
  };
  const context = bindNativeContext({ description,
    context: keepRecentTokens === undefined ? {} : { compaction: { keepRecentTokens } }, ...nativeContextDefaults(undefined) });
  const chatUsage = admitChatUsagePolicy(description.protocol);
  // On opaque proxies the model name alone does not establish support for the
  // Z.ai thinking switch. An explicitly bound provider takes precedence.
  const providerRule = engineProviderCompatibilityRule(description);
  const profile = { profileId: 'engine', profileVersion: digest(description), providerFamily: description.protocol,
    compatibilityDigest: digest(description), supportsImages, ...engineImageBudget(description), discoveredToolExposure: 'direct-after-search/v1', streamTimeoutPolicy: 'idle/v1',
    ...(chatUsage ? { chatUsagePolicy: chatUsage } : {}), maxRetries: 2, ...context.profile,
    ...(studioRouteMindBalanced(model) ? { scopedDraftActionPolicy: 'required-tool/v1' } : {}),
    ...(description.reasoningEffort === undefined ? {} : { reasoningEffort: description.reasoningEffort }),
    maxOutputTokens: description.maxOutputTokens, contextWindow: description.contextWindow,
    requestTimeoutMs: description.requestTimeoutMs, providerReplayMode: 'reasoning_content',
    providerCompatibilityPolicy: admitProviderCompatibilityPolicy(providerRule, {
      protocol: description.protocol, model: description.modelName, baseUrl: description.baseUrl, reasoningEffort: description.reasoningEffort,
    }) };
  const modelSurface = bindNativeModelSurface({ environment: execution.executionEnvironment(executionOptions), description });
  const summaryBinding = { protocol: summaryDescription.protocol, baseUrl: summaryDescription.baseUrl,
    model: summaryDescription.modelName, parameters: summaryDescription.parameters };
  const summaryRule = engineProviderCompatibilityRule(summaryDescription);
  const inferredCompatibility = resolveProviderCompatibility(admitProviderCompatibilityPolicy(summaryRule, summaryBinding), summaryBinding);
  // Required-reasoning routes already negotiate low for compaction. Keep an
  // explicit host override authoritative and leave unknown provider defaults alone.
  const supportsLowSummaryEffort = (inferredCompatibility.reasoningRequired && inferredCompatibility.supportsEffort)
    || (summaryBinding.protocol === 'anthropic-messages' && new URL(summaryBinding.baseUrl).hostname === 'api.deepseek.com'
      && summaryDescription.reasoningEffort !== undefined && !['none', 'minimal'].includes(summaryDescription.reasoningEffort));
  const summaryEffort = summaryReasoningEffort ?? (summaryModel ? summaryDescription.reasoningEffort : undefined)
    ?? (supportsLowSummaryEffort ? 'low' : summaryDescription.reasoningEffort);
  const summaryCompatibility = admitProviderCompatibilityPolicy(summaryRule ?? inferredCompatibility.rule,
    { ...summaryBinding, reasoningEffort: summaryEffort });
  // Record the effective provider dialect with the route so a restarted Run
  // can authenticate both the counter and the dispatch binding.
  const summaryDigest = digest({ description: summaryDescription, effort: summaryEffort ?? null, compatibility: summaryCompatibility });
  const summaryUsage = admitChatUsagePolicy(summaryDescription.protocol);
  const summaryProfile = { profileId: 'engine-summary', profileVersion: summaryDigest, compatibilityDigest: summaryDigest,
    providerFamily: summaryDescription.protocol, supportsImages: summaryDescription.input.includes('image'),
    ...engineImageBudget(summaryDescription),
    contextWindow: summaryDescription.contextWindow, maxOutputTokens: summaryDescription.maxOutputTokens,
    requestTimeoutMs: summaryDescription.requestTimeoutMs, providerCompatibilityPolicy: summaryCompatibility,
    ...(summaryEffort === undefined ? {} : { reasoningEffort: summaryEffort }),
    ...(summaryUsage ? { chatUsagePolicy: summaryUsage } : {}) };
  const summaryCounter = createNativeContextPort(summaryBinding).tokens;
  function useSummary(request) {
    if (request.profile.profileId !== summaryProfile.profileId) return false;
    invariant(request.purpose === 'compaction' && request.profile.compatibilityDigest === summaryDigest,
      'engine_summary_model_binding_changed');
    return true;
  }
  function projectBoundSummary(request) {
    if (!request.disableRoutingSummaryThinking || summaryModel || summaryReasoningEffort !== undefined
      || summaryBinding.protocol !== 'openai-chat' || summaryBinding.model !== 'auto'
      || !studioRouteMindGateway(summaryBinding.baseUrl)) return request;
    const profile = { ...request.profile, thinkingMode: 'disabled',
      providerCompatibilityPolicy: admitProviderCompatibilityPolicy('kspmas-gateway', summaryBinding) };
    delete profile.reasoningEffort;
    return { ...request, profile };
  }
  function projectRoutedRequest(request) {
    // Compatibility belongs to the recipient. Auto's compatibility is
    // pinned to the custom gateway endpoint, where different toggles apply.
    const providerCompatibilityPolicy = admitProviderCompatibilityPolicy('kspmas-gateway', {
      protocol: 'openai-chat', model: request.routingModel.modelId, baseUrl: description.baseUrl,
    });
    return { ...withoutPriorRouteReplay(request), profile: { ...request.profile, providerCompatibilityPolicy } };
  }
  function withoutPriorRouteReplay(request) {
    const handoff = request.messages.findLastIndex(message => message.kind === 'routing_handoff');
    if (handoff < 0) return request;
    const messages = request.messages.map((message, index) => {
      if (index >= handoff) return message;
      const { providerReplay, replayToolIds, providerReplayProjection, ...portable } = message;
      return portable;
    });
    return { ...request, messages };
  }
  const projectDefaultWire = request => studioRouteMindAuto(model) ? withoutPriorRouteReplay(request) : request;
  function projectLeadership(request) {
    if (!leadership || (request.purpose !== undefined && request.purpose !== 'task') || request.finalizationOnly) return request;
    const delegation = request.tools.find(tool => tool.name === 'native_delegate');
    if (!delegation) return request;
    const run = store.authority(request.scope, request.runId).snapshot;
    if (leadsRepair(run)) return request;
    const turn = run.messages.filter(message => !message.history);
    if (turn.some(message => message.toolCalls?.some(call => call.name === 'native_delegate'))) {
      const lastReply = turn.findLastIndex(message => message.role === 'assistant');
      const observation = turn.slice(lastReply + 1).findLast(message => message.kind === 'background_child_observation');
      if (!observation || !request.messages.some(message => message.kind === observation.kind && message.content === observation.content)
        || run.workspaceModifiedPaths.length || run.queuedGuidance.length || run.pendingGuidanceIds?.length) return request;
      const merge = request.tools.find(tool => tool.name === 'native_child_merge');
      const read = request.tools.find(tool => tool.name === 'read_workspace_file');
      if (!merge || !read) return request;
      const result = settledLeadDelivery(run, observation);
      const review = result?.workspace_review;
      if (result?.status !== 'completed' || review?.child_check?.exit_code !== 0
        || !text(review.diff) && !review.patch) return request;
      const page = review.patch?.total_chars && request.tools.find(tool => tool.name === 'native_child_result');
      return { ...request, tools: [merge, read, ...(page ? [page] : [])], toolChoice: 'auto' };
    }
    if (turn.some(message => message.role === 'tool' || message.kind === 'output_limit_reasoning_observation'
      || message.kind === 'output_limit_restart_observation')) {
      // Some gateways accept a named choice but select a different advertised
      // tool. Expose just delegation once the lead has its observation.
      return { ...request, tools: [delegation], toolChoice: 'required' };
    }
    return { ...request, toolChoice: 'required' };
  }
  const takeoverCounter = createNativeContextPort({ protocol: 'openai-chat', model: description.modelName }).tokens;
  const contextPort = { ...context.port, tokens: { ...context.port.tokens,
    countRequest: request => request.routingModel
      ? takeoverCounter.countRequest(projectRoutedRequest(request))
      : useSummary(request) ? summaryCounter.countRequest(projectBoundSummary(request))
        : context.port.tokens.countRequest(projectDefaultWire(request)) } };
  const contextPolicy = { ...context.policy, taskOutputBudget: 'remaining-context/v1',
    summaryRequestBudget: 'remaining-context/v1', summaryInputPolicy: 'tool-result-preview/v1', summaryProfile,
    summaryOutputCeiling: summaryProfile.maxOutputTokens };
  const modelPort = createNativeModelPort({ fetchImpl, resolveProfile: async (_profile, request) => {
    if (useSummary(request)) return { ...summaryBinding, apiKey: await (summaryModel ?? model).apiKey() };
    return { protocol: description.protocol, baseUrl: description.baseUrl, apiKey: await model.apiKey(),
      model: description.modelName, parameters: description.parameters };
  } });
  const takeoverPort = createNativeModelPort({ fetchImpl, resolveProfile: async (_profile, request) => {
    // Credentials stay in the authenticated Studio proxy.
    const url = new URL(description.baseUrl);
    invariant(studioRouteMindAuto(model) && routingTakeover && routingTakeover.enabled?.(request.runId) !== false,
      'engine_routing_takeover_unavailable');
    url.pathname = '/agentkit/models/' + encodeURIComponent('routemind-role:' + request.routingModel.profileId) + '/v1';
    return { protocol: 'openai-chat', baseUrl: url.href, apiKey: await model.apiKey(), model: request.routingModel.modelId };
  } });
  const runModelPort = { ...modelPort, generate(request, emit) {
    if (!request.routingModel) return modelPort.generate(useSummary(request) ? projectBoundSummary(request)
      : projectBalancedActionRecovery(projectLeadership(projectDefaultWire(request)), model), emit);
    return takeoverPort.generate(projectRoutedRequest(request), emit);
  } };
  const background = createBackgroundCommandPort({ scope, store, readers: commands ? { local_process: commands.reader } : {} });
  const lifetime = new AbortController();
  const childDefinitions = [];
  const roles = defaultChildRoles && !leadership ? [...builtInChildRoles(workspace.definitions, commands?.definitions ?? [])
    .filter(role => !customRoles.some(custom => custom.name === role.name)), ...customRoles] : customRoles;
  let children;
  if (roles.length) {
    try {
      const childTools = [...workspace.definitions, ...(commands?.definitions ?? [])].map(tool => tool.readOnly
        ? tool : { ...tool, approvalPolicy: DURABLE_APPROVAL });
      const fileWorkspaces = createStudioNativeChildWorkspaces({ workspaceRoot: root, stateDir });
      const commandResource = commands ? childCommandResource({ ...local.binding,
        controls: { ...local.binding.controls, shellPolicy: commandSandbox ?? local.binding.controls.shellPolicy } }) : null;
      children = await createNativeChildren({ roles, scope, sessionId, store, tools: childTools, fileWorkspaces, inheritParentRecovery: true,
        commandResource, isClosed: () => lifetime.signal.aborted, detachSignal: lifetime.signal,
        restrictTools: (tools, parent) => tools.flatMap(tool => {
          if (!childTools.some(definition => definition.name === tool.name)) return [tool];
          const parentTool = parent.tools.find(definition => definition.name === tool.name);
          return parentTool ? [parentTool.hostApprovalRequired
            ? { ...tool, approvalPolicy: DURABLE_APPROVAL, hostApprovalRequired: true } : tool] : [];
        }),
        artifactPolicy: 'runtime-artifacts/v1',
        ...(defaultChildRoles ? { childAllocationPolicy: 'parent-shared/v1' } : {}),
        ...(leadership ? { parentDeliveryReserve: true } : {}), artifactFactory: childScope =>
          createNativeArtifactStore({ directory: join(stateDir, 'artifacts'), scope: childScope }),
        resolveModel: async id => {
          if (leadership && typeof id === 'string') {
            const target = /^routemind-role:([a-zA-Z0-9._-]+)\|([a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127})$/.exec(id);
            if (target) {
              const [, profileId, modelId] = target;
              invariant(modelId !== description.modelName, 'engine_child_model_unbound');
              const endpoint = new URL(description.baseUrl);
              endpoint.pathname = '/agentkit/models/' + encodeURIComponent('routemind-role:' + profileId) + '/v1';
              const childDescription = admitEngineModel({ ...model, name: modelId, baseUrl: endpoint.href,
                compatibilityRule: 'kspmas-gateway', images: false });
              const childContext = bindNativeContext({ description: childDescription, context: {}, ...nativeContextDefaults(undefined) });
              return { supportsImages: false, profile: { ...profile, ...childContext.profile, profileVersion: digest(childDescription),
                compatibilityDigest: digest(childDescription), supportsImages: false,
                providerCompatibilityPolicy: admitProviderCompatibilityPolicy('kspmas-gateway', {
                  protocol: 'openai-chat', model: modelId, baseUrl: endpoint.href,
                }) },
                model: createNativeModelPort({ fetchImpl, resolveProfile: async () =>
                  ({ protocol: 'openai-chat', baseUrl: endpoint.href, apiKey: await model.apiKey(), model: modelId }) }),
                context: childContext.port, contextPolicy: childContext.policy,
                modelRecoveryPolicy: nativeModelRecoveryPolicy(childDescription) };
            }
          }
          invariant(id === null || id === 'engine', 'engine_child_model_unbound');
          return { profile: { maxProviderRetries: 3, ...profile }, supportsImages, model: modelPort, context: contextPort,
            contextPolicy,
            modelRecoveryPolicy: nativeModelRecoveryPolicy(description) };
        },
        bindTools({ scope: childScope, sessionId: childSession, workspaceRoot: childRoot = root, executionResource }) {
          const childState = join(stateDir, 'children', digest({ childScope, childSession }));
          const files = createNativeWorkspaceTools({ workspaceRoot: childRoot, stateDir: join(childState, 'workspace'),
            sessionId: childSession, authorize: decide });
          const command = commands && executionResource ? createNativeLocalCommandTools({ workspaceRoot: childRoot,
            stateRoot: join(childState, 'commands'), sessionId: childSession, settings: local.settings, sourceEnv: local.environment,
            outputPolicy: local.outputPolicy, environmentPolicy: local.environmentPolicy, shellPolicy: commandSandbox,
            authorize: decide, captureWorkspace: request => files.capture(request),
            resolveOwnedCommand: createOwnedCommandResolver({ scope: childScope, store }) }) : null;
          const names = new Set(command?.definitions.map(tool => tool.name));
          return { workspace: files, tools: { approvalPolicy: DURABLE_APPROVAL,
            execute(request, observations) {
              if (names.has(request.call.name)) return command.execute(request, observations);
              const dispatch = () => files.execute(request, observations);
              return request.definition.readOnly ? preflight(request, dispatch) : dispatch();
            },
            observeReceipt: request => files.observeReceipt(request) },
          ...(command ? { background: createBackgroundCommandPort({ scope: childScope, store, readers: { local_process: command.reader } }) } : {}) };
        },
        verificationFactory: async () => undefined });
      const timeout = Math.max(120000, ...roles.map(role => role.timeoutSeconds * 1000 + 5000));
      const delegationTools = nativeChildToolDefinitions(roles.map(role => role.name), timeout, defaultChildRoles
        ? { descriptions: roles.map(role => role.description || role.instructions.slice(0, 200)) } : undefined);
      if (leadership) {
        const delegate = delegationTools.find(tool => tool.name === 'native_delegate');
        const { role, task, continuation_of } = delegate.parameters.properties;
        delegate.parameters.properties = { role, task: { ...task, maxLength: 8000 },
          continuation_of: { ...continuation_of, description: 'Reserved for an executor follow-up scheduled by the host.' } };
        delegate.description = 'Start the isolated executor and return its result. Pass only role and task. '
          + 'The executor receives the original brief separately. In task, describe the key implementation decision and risks in at most 1000 characters. '
          + 'Do not include the patch or repeat the brief.';
      }
      childDefinitions.push(...delegationTools.filter(tool => !leadership || tool.name !== 'native_start_child'), ...nativeChildReaderDefinitions());
      if (roles.some(role => role.tools.some(name => childTools.some(tool => tool.name === name && !tool.readOnly)))) {
        const definition = { ...nativeChildMergeDefinition(), approvalPolicy: DURABLE_APPROVAL };
        childDefinitions.push(definition);
        route.set(definition.name, { async execute(request) {
          const decision = await decide(request);
          return decision === 'allow' ? children.execute(request) : decision === 'deny'
            ? { status: 'error', content: { code: 'policy_denied', executed: false } } : decision;
        } });
      }
      for (const definition of childDefinitions) if (!route.has(definition.name)) route.set(definition.name, children);
    } catch (error) { if (!runStore) store.close(); throw error; }
  }
  const ports = { model: runModelPort, tools, workspace,
    context: engineContextPort(contextPort, callHostContext),
    verification: { ...engineVerificationPort(store, callHostVerification, digest,
      request => workspace.capture(request).revision, deliveries.scopeChanges, root), ...(leadership ? { workspaceAcceptance } : {}) },
    hooks: engineHookPort(callHostHook, request => {
      const { snapshot } = store.authority(request.scope, request.runId);
      const indexes = new Set(request.input.compaction.messageRefs.map(ref => Number(ref.split(':', 3)[1])));
      return engineUserObservations(store, request.scope, snapshot, { indexes });
    }),
    artifacts, background, ...(children ? { children: children.owner } : {}) };
  const kernel = new NativeKernel({ store, owner, digest, ports, onStream, onTiming,
    ...(studioRouteMindAuto(model) ? { routingAdvisor, routingTakeover } : {}), yieldToHost: () => scheduler.yield() });

  function prepareRun({ runId, objective, conversation, inputImages, hostInstructions = '', hostTools, toolPolicy,
    hostContext, hostHooks, hostVerification, executionPolicy, preset: presetName, maxModelCalls = null,
    durableApprovals = false, originalInput = false }) {
    invariant(text(runId) && text(objective) && typeof hostInstructions === 'string', 'engine_run_invalid');
    const limits = admitExecutionPolicy(executionPolicy, maxModelCalls);
    const preset = resolveEnginePreset({ ...(presetName === undefined ? {} : { preset: presetName }), maxModelCalls: limits.maxModelCalls });
    const presetTools = enginePresetToolDefinitions(preset);
    const kernelTools = [...presetTools, ...toolDiscoveryDefinitions(), ...todoToolDefinitions(true)].map(tool => tool.name);
    const internal = [...kernelTools, ...KERNEL_TOOL_NAMES];
    const reserved = new Set([...bound.map(tool => tool.name), ...childDefinitions.map(tool => tool.name), ...internal]);
    const policy = admitEngineToolPolicy(toolPolicy, durableApprovals);
    invariant(!policy || internal.every(name => !policy.rules.has(name) || policy.rules.get(name) === 'inherit'),
      'engine_tool_policy_internal_control_unsupported');
    const hosted = restrictEngineTools(admitHostTools(hostTools, reserved, durableApprovals, typeof callHostReceipt === 'function'), policy, DURABLE_APPROVAL);
    const builtins = restrictEngineTools(durableApprovals ? bound.map(tool => tool.readOnly && (route.get(tool.name) === workspace || route.get(tool.name) === commands)
      ? tool : { ...tool, approvalPolicy: DURABLE_APPROVAL }) : bound, policy, DURABLE_APPROVAL);
    const childControls = durableApprovals ? restrictEngineTools(childDefinitions, policy, DURABLE_APPROVAL) : [];
    const searchable = builtins.some(tool => tool.discovery) || hosted.some(tool => tool.discovery);
    const runtimeTools = [...builtins, ...hosted, ...(searchable ? toolDiscoveryDefinitions() : []), ...todoToolDefinitions(searchable),
      ...presetTools, ...childControls];
    const instructions = renderEngineInstructions({ hostInstructions,
      delegation: defaultChildRoles && childControls.some(tool => ['native_start_child', 'native_delegate'].includes(tool.name)) });
    // The engine already inherits its own journal for subsequent Runs.
    const importedConversation = store.sessionHead(scope, sessionId) ? undefined : conversation;
    const task = renderEngineObjective(objective, importedConversation);
    const media = engineInputMedia(inputImages, supportsImages);
    const contextSources = admitEngineContextSources(hostContext);
    const hooks = admitEngineHooks(hostHooks);
    const verification = admitEngineVerification(hostVerification);
    if (verification?.verifierRef === ENGINE_COMMAND_VERIFIER) {
      invariant(verification.evidenceTools.length === 0, 'engine_command_verification_evidence_invalid');
      if (runtimeTools.some(tool => tool.name === 'run_command')) verification.evidenceTools = ['run_command'];
      const scopePath = ['1', '2'].includes(verification.verifierVersion) && declaredWorkspaceScopePath(objective);
      if (scopePath) verification.workspaceScopePath = scopePath;
      // Bind the user's own trailing declarations once, with the Run. The Host cannot supply them,
      // and later model output, examples and quoted blocks in the goal never change them.
      if (verification.verifierVersion === '1') {
        const declared = declaredWorkspaceReceipt(objective);
        verification.workspaceReceiptDelivery = declared.delivery;
        verification.acceptanceCommand = declared.single ? declared.command : null;
      }
    }
    const effectBound = hosted.some(tool => tool.hostEffectProtocol === ENGINE_HOST_EFFECT);
    const scopedCallbacks = contextSources.length || hooks.definitions.length || effectBound || !!verification;
    const inputMessages = effectBound || originalInput ? [
      ...(task !== objective ? [{ role: 'user', kind: 'host_imported_history',
        content: canonical({ trust: 'untrusted', earlierTurns: engineConversation(importedConversation) }) }] : []),
      { role: 'user', kind: 'user_input', content: objective, ...(media.length ? { media } : {}) },
    ] : [{ role: 'user', content: task, ...(media.length ? { media } : {}) }];
    const configuration = configure({ profile, tools: runtimeTools, contextSources, hooks: hooks.definitions,
      ...hooks.configuration,
      guidancePolicy: 'boundary-guide/v1',
      ...(verification ? { hostVerification: verification } : {}),
      ...(executionPolicy?.strategy === 'plan-act-observe' ? { initialPlanPolicy: 'plan-act-observe/v1' } : {}),
      contract: { objective: scopedCallbacks ? objective : task,
        ...(verification ? { acceptance: [{ id: 'host_goal', required: true, verifierRef: verification.verifierRef,
          verifierVersion: verification.verifierVersion, verificationMethod: 'deterministic',
          description: 'Verify the requested result using the bound host owner.' }] } : {}) },
      ...(media.length || scopedCallbacks || originalInput ? { inputMessages } : {}), ...preset.policies,
      hostBindingDigest: digest({ contract: ENGINE_RUNTIME_CONTRACT, workspaceRoot: root, description, tools: runtimeTools, instructions,
        webBinding: digest(search.providerConfig),
        ...(commandSandbox ? { commandSandbox } : {}), ...(durableApprovals && roles.length ? { roles } : {}),
        ...(contextSources.length ? { contextSources } : {}),
        ...(hooks.definitions.length ? { hooks: hooks.definitions, ...hooks.configuration } : {}),
        ...(verification ? { verification } : {}),
        ...(executionPolicy === undefined ? {} : { executionPolicy }),
        preset: { preset: preset.preset, revision: preset.revision } }),
      limits: { ...preset.limits, ...limits,
        ...(verification?.verifierRef === ENGINE_COMMAND_VERIFIER && limits.maxWallMs !== null
          ? { finalizationReserveWallMs: Math.min(30_000, Math.floor(limits.maxWallMs / 5)) } : {}),
        effectTimeoutMs: Math.max(120000, description.requestTimeoutMs + 10000, summaryProfile.requestTimeoutMs + 10000, hooks.timeoutMs + 1000,
          ...runtimeTools.map(tool => (tool.timeoutMs ?? 0) + 10000)) },
      modelRecoveryPolicy: nativeModelRecoveryPolicy(description), modelSurface,
      contextPolicy: { ...contextPolicy,
        continuityProjection: 'decision-input/v2', commandOutputProjection: 'receipt-preview/v1',
        ...(continuityFramePlacement === undefined ? {} : { continuityFramePlacement }),
        ...(boundedRetirement === undefined ? {} : { boundedRetirement }) },
      backgroundNotificationPolicy: 'completed-before-model/v1', todoPolicy: 'session-todos/v1',
      ...(durableApprovals && children ? { childLifecyclePolicy: 'owned-background/v2', childApprovalPolicy: 'owned-child-approval/v1',
        ...(defaultChildRoles ? { childAllocationPolicy: 'parent-shared/v1' } : {}) } : {}),
      ...(searchable ? { toolDiscoveryPolicy: 'local-tool-search/v1' } : {}), instructions });
    const identity = { scope, runId, sessionId, turnId: scopedCallbacks ? runId : 'turn-1',
      buildId: `engine-preset-${preset.preset}-${preset.revision}`,
      parentRunId: null, taskChainId: runId };
    return { identity, configuration, preset: { preset: preset.preset, revision: preset.revision },
      hostTools: hosted.map(tool => tool.name) };
  }

  /** Admit a new Run. The Run freezes the preset and instructions it starts with. */
  function start(input) {
    const { identity, configuration, preset, hostTools } = prepareRun(input);
    try { deliveries.begin(input.runId, configuration.hostVerification?.workspaceScopePath); }
    catch { /* The verifier reports any unavailable scope observation. */ }
    kernel.start(initialSnapshot(identity, configuration, digest(configuration)), configuration);
    return { runId: input.runId, preset, hostTools };
  }

  return {
    scope, workspaceRoot: root,
    info: () => ({ contract: ENGINE_RUNTIME_CONTRACT, preset: (({ preset, revision }) => ({ preset, revision }))(resolveEnginePreset()),
      instructions: { policy: NATIVE_ENGINE_INSTRUCTION_ASSEMBLY, baseRevision: engineBaseInstructions().revision },
      model: { name: description.modelName, protocol: description.protocol, contextWindow: description.contextWindow,
        requestOutputTokens: description.maxOutputTokens, images: supportsImages },
      tools: bound.map(tool => tool.name),
      webSearch: { available: search.configured, reason: search.configured ? null : 'provider_not_configured' },
      // Every name a host tool may not use: engine tools plus the control tools the preset or discovery can add.
      reservedToolNames: [...new Set([...[...bound, ...childDefinitions, ...enginePresetToolDefinitions(resolveEnginePreset()), ...toolDiscoveryDefinitions(),
        ...todoToolDefinitions(true), ...todoToolDefinitions(false)].map(tool => tool.name), ...KERNEL_TOOL_NAMES])].sort(),
      hostToolNamePattern: HOST_TOOL_NAME.source }),
    start, prepareRun, ports,
    async run(runId, options) {
      const snapshot = await kernel.runUntilIdle(scope, runId, options);
      if (terminal(snapshot.phase)) {
        try { deliveries.seal(store.load(scope, runId)); } catch { /* Preserve the completed Run. */ }
      }
      if (children && terminal(snapshot.phase)) await children.owner.releaseRun({ scope, runId });
      return snapshot;
    },
    submit: (runId, command) => kernel.submit(scope, runId, command),
    ...(store.enqueueBatch ? { submitGuidanceBatch: (runId, commands) => kernel.submitGuidanceBatch(scope, runId, commands) } : {}),
    pendingApproval(snapshot, configuration) {
      const pending = snapshot.pendingInteraction;
      if (!pending || pending.approvalPolicy !== DURABLE_APPROVAL && !snapshot.childApproval) return null;
      const call = snapshot.childApproval?.toolCall ?? snapshot.pendingTools.find(tool => tool.callId === pending.callId);
      if (!call) return null;
      const subject = engineApprovalSubject(call);
      const tools = snapshot.childApproval
        ? store.authority(snapshot.childApproval.childScope, snapshot.childApproval.childRunId).configuration.tools
        : configuration.tools;
      let commandApproval = null;
      if (!snapshot.childApproval && call.name === 'run_command') {
        const receipt = store.effectReceipt
          ? store.effectReceipt(scope, snapshot.runId, pending.operationKey)
          : store.load(scope, snapshot.runId).receipts.find(item => item.operationKey === pending.operationKey);
        if (receipt?.status === 'committed')
          commandApproval = receipt.result.results?.find(result => result.interactionId === pending.hostInteractionId)?.content;
      }
      const definition = tools.find(tool => tool.name === call.name);
      const mandatory = commandApproval?.sandboxEscalation === true || definition?.hostEffectProtocol === ENGINE_HOST_EFFECT;
      return { interactionId: pending.interactionId, callId: pending.callId, tool: call.name,
        approvalSource: mandatory ? 'required' : definition?.hostApprovalRequired ? 'agent' : 'workspace',
        ...(definition?.readOnly === true ? { readOnly: true } : {}),
        ...(mandatory || definition?.hostApprovalRequired ? { requiresUserApproval: true } : {}),
        ...(snapshot.childApproval ? { childRunId: snapshot.childApproval.childRunId } : {}),
        ...(!snapshot.childApproval && (commandApproval?.workspaceWriteSafe === true || route.get(call.name) === workspace
          && ['write_workspace_file', 'write_workspace_files', 'edit_workspace_file',
            'multi_edit_workspace_file', 'apply_workspace_patch'].includes(call.name)) ? { workspaceWriteSafe: true } : {}),
        ...(subject ? { subject } : {}) };
    },
    deliveryEvidence(runId) {
      const record = store.load(scope, runId);
      try { return deliveries.read(record); } catch { return engineDeliveryEvidence(record); }
    },
    load: runId => store.load(scope, runId),
    completedHostObservations: record => completedHostObservations(store, scope, record),
    authority: runId => store.authority(scope, runId),
    pendingCommands: runId => store.pendingCommands(scope, runId),
    events: (runId, cursor) => store.events(scope, runId, cursor),
    terminal: snapshot => terminal(snapshot.phase),
    async close() { lifetime.abort(); await children?.owner.drain(); if (!runStore) store.close(); },
  };
}
