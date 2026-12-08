import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, initialSnapshot, prepareEffect } from '@kingsoftcloud/agentkit-harness-core';
import { SqliteRunStore } from '../src/native/sqlite-store.mjs';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createEngineService, parseEngineSessionFrame } from '../src/native/engine-service.mjs';
import { engineStartupFromArgs, projectEngineEvent, serveEngine } from '../src/native/engine-server.mjs';
import { connectEngine } from '../src/native/engine-client.mjs';
import { createEngineViewStore } from '../src/native/engine-view-store.mjs';
import { ENGINE_CONTEXT } from '../src/native/engine-context.mjs';
import { ENGINE_HOST_EFFECT, waitForHostReceipt } from '../src/native/engine-host-effects.mjs';
import { createEngineRuntime, engineProviderCompatibilityRule, ENGINE_EXECUTION_POLICY } from '../src/native/engine-runtime.mjs';
import { admitProviderCompatibilityPolicy, applyProviderChatCompatibility } from '../src/native/model-provider-compat.mjs';
import { ENGINE_VERIFICATION } from '../src/native/engine-verification.mjs';
import { declaredWorkspaceScopePath, deliveryNetChanges, engineDeliveryEvidence } from '../src/native/engine-delivery-evidence.mjs';

test('the session frame boundary accepts RPC replies and host callbacks', () => {
  const result = { jsonrpc: '2.0', id: 'reply', result: null };
  const callback = { jsonrpc: '2.0', id: 'host', method: 'host/readToolReceipt', expiresAt: Date.now() + 1000 };
  assert.deepEqual(parseEngineSessionFrame(JSON.stringify(result)), result);
  assert.deepEqual(parseEngineSessionFrame(JSON.stringify(callback)), callback);
  for (const line of ['', '{', 'null', '{"jsonrpc":"2.0","id":"reply"}'])
    assert.equal(parseEngineSessionFrame(line), null);
});

test('a passing command cannot verify delivery with a new file outside the requested scope', async t => {
  const command = 'node --test smoke.test.cjs', checkPath = 'solution.cjs';
  const objective = '修改范围：只改 solution.cjs，可以局部编辑或整文件写入。\n交付方式：以工作区和验收回执交付。\n验收命令：`' + command + '`';
  assert.equal(declaredWorkspaceScopePath(objective), checkPath);
  assert.equal(declaredWorkspaceScopePath('Only edit `src/main.js`.'), 'src/main.js');
  assert.equal(declaredWorkspaceScopePath('Fix src/main.js.'), undefined);
  assert.equal(declaredWorkspaceScopePath('Only edit first.js and second.js.'), undefined);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'engine-workspace-scope-')));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace); mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(workspace, checkPath), 'module.exports = 1;');
  writeFileSync(join(workspace, 'smoke.test.cjs'), `
    const assert = require('node:assert/strict');
    const value = require('./solution.cjs');
    if (value === 2) require('node:fs').writeFileSync('_dbg.json', '{}');
    assert.ok(value === 2 || value === 3);
  `);
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  let mode = 'out-of-scope', requestCount = 0, checks = 0;
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'scope-fixture', scope,
    model: { name: 'fixture', protocol: 'openai-chat', baseUrl: 'https://model.invalid/v1', apiKey: async () => 'fixture' },
    authorize: async () => assert.fail('Approval belongs to the Run ledger.'),
    fetchImpl: async (_url, { body }) => {
      const current = ++requestCount, exitsScope = mode === 'out-of-scope';
      const final = JSON.parse(body).tools?.find(tool => tool.function.name === 'submit_final_output');
      const action = current === 1 ? { name: 'read_workspace_file', arguments: { path: checkPath } }
        : current === 2 ? { name: 'edit_workspace_file', arguments: { path: checkPath,
          old_text: 'module.exports = ' + (exitsScope ? '1' : '2') + ';',
          new_text: 'module.exports = ' + (exitsScope ? '2' : '3') + ';' } }
        : current === 3 ? { name: 'run_command', arguments: { command } }
        : final ? { name: final.function.name, arguments: { output: 'Done' } } : null;
      assert.ok(current <= 4);
      const frame = { id: 'response-' + mode + current, choices: [{ index: 0,
        delta: action ? { tool_calls: [{ index: 0, id: 'call-' + current, type: 'function',
          function: { name: action.name, arguments: JSON.stringify(action.arguments) } }] } : { content: 'Done' },
        finish_reason: action ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
    callHostVerification: async input => {
      assert.equal(input.definition.workspaceScopePath, undefined);
      const receipt = input.evidence.calls.find(call => call.call.arguments.command === command
        && call.content.exit_code === 0 && call.workspaceChangeObservation?.revision === input.workspaceRevision);
      checks++;
      return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
        status: receipt ? 'passed' : 'blocked', reason: receipt ? 'acceptance_command_passed' : 'acceptance_command_not_observed',
        safeSummary: 'Acceptance outcome', evidenceRefs: receipt ? [receipt.eventId] : [] };
    } });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  const verification = { contract: ENGINE_VERIFICATION, verifierRef: 'engine.workspace-command-receipt',
    verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64), evidenceTools: [], contextSourceId: null };
  async function execute(runId) {
    runtime.start({ runId, objective, hostVerification: verification, durableApprovals: true });
    let result = await runtime.run(runId);
    for (let index = 0; index < 3 && result.phase === 'awaiting_interaction'; index++) {
      const approval = runtime.pendingApproval(result, runtime.load(runId).configuration);
      assert.ok(approval.tool === 'edit_workspace_file' || approval.tool === 'run_command');
      runtime.submit(runId, { commandId: runId + '-approve-' + index, kind: 'submit_interaction',
        payload: { interactionId: approval.interactionId, decision: 'allow' } });
      result = await runtime.run(runId);
    }
    return result;
  }
  const rejected = await execute('extra-file');
  assert.equal(rejected.outcome, 'blocked', JSON.stringify({ phase: rejected.phase, reason: rejected.reason, requestCount, checks,
    verification: rejected.verification?.reason, tools: runtime.events('extra-file', 0).filter(event => event.kind === 'tool.completed')
      .map(({ payload }) => [payload.name, payload.status, payload.content?.code, payload.content?.exit_code]) }));
  assert.match(rejected.verification.checks[0].safeSummary, /passed.*_dbg\.json/);
  assert.equal(rejected.verification.reason, 'workspace_scope_changed');
  assert.equal(readFileSync(join(workspace, '_dbg.json'), 'utf8'), '{}');
  assert.equal((await runtime.run('extra-file')).outcome, 'blocked');
  assert.equal(runtime.events('extra-file', 0).filter(event => event.kind === 'tool.completed'
    && event.payload.name === 'run_command').length, 1);
  assert.ok(checks > 0);

  mode = 'already-present';
  requestCount = 0;
  assert.equal((await execute('within-scope')).outcome, 'verified');
  assert.equal(readFileSync(join(workspace, '_dbg.json'), 'utf8'), '{}');
});

test('stdio can cancel a cold Run without reissuing its original Host callbacks', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-stdio-cancel-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace);
  mkdirSync(stateDir, { mode: 0o700 });
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const sessionId = 'cold-cancel', runId = 'scoped-run';
  const model = { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'KEY' };
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId, scope,
    model: { ...model, apiKey: async () => 'fixture' }, authorize: async () => 'deny' });
  runtime.start({ runId, objective: 'Complete the fixture.', hostContext: { contract: ENGINE_CONTEXT,
    sources: [{ sourceId: 'fixture', bindingDigest: 'sha256:' + 'a'.repeat(64), maxTokens: 64, maxBytes: 256,
      timeoutMs: 1000, failureMode: 'fail', allowInstructions: false }] } });
  await runtime.close();
  const input = new PassThrough(), output = new PassThrough();
  let modelCalls = 0;
  const serving = serveEngine({ input, output, startup: { workspace, stateDir, sessionId, scope, model, approval: 'deny' },
    env: { KEY: 'fixture' }, fetchImpl() { modelCalls++; throw Error('unexpected model request'); } });
  t.after(async () => { input.end(); await serving; output.end(); await rm(root, { recursive: true, force: true }); });
  const engine = connectEngine({ input: output, output: input });
  await engine.initialize();
  await assert.rejects(engine.resume(runId), /requires its original host services/);
  await engine.cancel(runId);
  const terminal = await engine.follow(runId, undefined, { waitMs: 100 });
  assert.equal(terminal.phase, 'canceled');
  assert.equal(modelCalls, 0);
});

test('resuming a claimed local command recovers its ungranted approval without a full journal read or dispatch', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-approval-recovery-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace); mkdirSync(stateDir, { mode: 0o700 });
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const runId = 'approval-recovery';
  const store = new SqliteRunStore(join(stateDir, 'runs.sqlite'));
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'session', scope, runStore: store,
    model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKey: async () => 'fixture' },
    authorize: async () => assert.fail('A missing durable approval must stay local'),
    fetchImpl: async () => assert.fail('A recovered approval must precede any model request') });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  runtime.start({ runId, objective: 'Run the fixture.', durableApprovals: true });
  const { snapshot, configuration } = store.authority(scope, runId);
  assert.equal(configuration.rateLimitRetryPolicy, 'short-exponential/v2');
  assert.equal(configuration.profile.maxProviderRetries, 3);
  assert.equal(configuration.profile.maxRateLimitRetries, 10);
  assert.equal(configuration.tools.find(item => item.name === 'run_command').approvalPolicy, 'durable-preflight/v1');
  const call = { name: 'run_command', callId: 'call', arguments: { command: 'touch never.txt', background: true } };
  const batch = prepareEffect(snapshot, 'tool', 'executing_tools', { calls: [call], interaction: null }, {
    pendingTools: [call], messages: [...snapshot.messages, { role: 'assistant', content: '', toolCalls: [call] }],
  });
  const lease = store.acquire(scope, runId, 'previous-worker', 1, 1);
  store.commit(scope, runId, lease, 1, snapshot.revision, batch);
  store.claim(scope, runId, lease, 1, batch.snapshot.pendingIntent);
  store.release(scope, runId, lease);
  store.load = () => assert.fail('Local approval must use scoped evidence');
  runtime.ports.tools.execute = async () => assert.fail('An unapproved command must not dispatch during recovery');
  const resumed = await runtime.run(runId);
  assert.equal(resumed.phase, 'awaiting_interaction');
  assert.equal(runtime.pendingApproval(resumed, configuration).tool, 'run_command');
  assert.equal(existsSync(join(workspace, 'never.txt')), false);
});

for (const approval of [
  { name: 'write_workspace_file', args: { path: 'never.txt', content: 'denied' } },
  { name: 'run_command', args: { command: 'printf denied > never.txt' } },
]) test(`declining ${approval.name} tells the model why and leaves the file untouched`, {
  skip: approval.name === 'run_command' && !['darwin', 'linux'].includes(process.platform),
}, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-workspace-denial-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace); mkdirSync(stateDir, { mode: 0o700 });
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const requests = [];
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'session', scope,
    model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKey: async () => 'fixture' },
    authorize: async () => assert.fail('Durable decisions use the journal'),
    fetchImpl: async (_url, request) => {
      requests.push(JSON.parse(request.body));
      const first = requests.length === 1;
      const delta = first ? { tool_calls: [{ index: 0, id: 'write-call', type: 'function',
        function: { name: approval.name, arguments: JSON.stringify(approval.args) } }] }
        : { content: 'The write was declined.' };
      const frame = { id: 'fixture', choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  const runId = 'workspace-denial';
  runtime.start({ runId, objective: 'Write never.txt.', durableApprovals: true });
  const waiting = await runtime.run(runId);
  assert.equal(waiting.phase, 'awaiting_interaction');
  runtime.submit(runId, { commandId: 'decline-write', kind: 'submit_interaction',
    payload: { interactionId: waiting.pendingInteraction.interactionId, decision: 'deny', denialReason: 'approval_rejected' } });
  await runtime.run(runId);
  assert.equal(existsSync(join(workspace, 'never.txt')), false);
  const tool = requests[1].messages.findLast(message => message.role === 'tool');
  assert.match(tool.content, /approval_rejected/);
  assert.match(tool.content, /Do not retry/);
});

test('unavailable host receipts yield a bounded idle wait without fabricating a result', async () => {
  const call = { name: 'call_remote', callId: 'call-1', arguments: {} };
  const operationKey = 'operation-1';
  const record = {
    snapshot: { runId: 'run-1', phase: 'awaiting_reconciliation', pendingTools: [call],
      toolReconciliation: { operationKey, callId: call.callId } },
    configuration: { tools: [{ name: call.name, hostEffectProtocol: ENGINE_HOST_EFFECT,
      recoveryPolicy: 'receipt-observation/v1' }] },
    intents: [{ operationKey, kind: 'tool', status: 'running', claimedFence: 1, payload: { calls: [call] } }],
    receipts: [{ operationKey, status: 'uncertain' }],
    commands: [],
  };
  const signal = new AbortController().signal;
  let calls = 0;
  const answer = await waitForHostReceipt(record, { signal, waitMs: 25, assertCurrent() {},
    async read() { calls++; throw new Error('host unavailable'); } });
  assert.equal(answer, null);
  assert.equal(calls, 1);
  assert.equal(record.snapshot.phase, 'awaiting_reconciliation');
  const recovered = await waitForHostReceipt(record, { signal, waitMs: 1000, assertCurrent() {},
    async read() { return { token: 'a'.repeat(64), settled: true }; } });
  assert.equal(recovered.kind, 'reconcile_tool');
  assert.deepEqual(recovered.payload, { originalOperationKey: operationKey });
});

test('session capacity reclaims an idle session and reopens its durable Run', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-session-capacity-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const token = 'session-capacity-fixture-token';
  const reached = Promise.withResolvers(), finish = Promise.withResolvers();
  const service = createEngineService({ token, maxSessions: 1,
    startup: { workspace, stateDir: join(root, 'state'), scope: { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' },
      approval: 'deny', model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'FIXTURE_KEY' } },
    env: { FIXTURE_KEY: 'fixture-value' },
    async fetchImpl() {
      reached.resolve();
      await finish.promise;
      const frame = { id: 'fixture', choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  t.after(async () => { finish.resolve(); await service.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + service.server.address().port;
  let id = 0;
  const rpc = (session, method, params) => fetch(origin + '/v1/sessions/' + session + '/rpc', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: String(++id), method, params }),
  });
  const initialize = session => rpc(session, 'initialize', { protocolVersions: ['agentkit.engine/v1'] });
  assert.equal((await initialize('first')).status, 200);
  const run = { runId: 'durable-run' };
  assert.equal((await rpc('first', 'run/start', { ...run, objective: 'Complete the fixture.' })).status, 200);
  await reached.promise;
  assert.equal((await initialize('second')).status, 503);
  finish.resolve();
  for (let i = 0; i < 30; i++) {
    if (!(await (await rpc('first', 'run/status', run)).json()).result.running) break;
    await sleep(25);
  }
  assert.equal((await initialize('second')).status, 200);
  assert.equal((await rpc('first', 'run/status', run)).status, 404);
  assert.equal((await initialize('first')).status, 200);
  const { result } = await (await rpc('first', 'run/status', run)).json();
  assert.equal(result.phase, 'completed');
  assert.equal(result.finalText, 'Done.');
});

test('oversized workspace observations retain actual read ranges and bounded search locations', () => {
  const project = (name, content) => projectEngineEvent({ kind: 'tool.completed', seq: 1,
    payload: { name, callId: 'fixture', status: 'ok', content } }).result;
  const read = project('read_workspace_file', { ok: true, content: 'x'.repeat(10000),
    read_range: { start: 7, end: 24 }, line_count: 18 });
  assert.equal(read.truncated, true);
  assert.deepEqual([read.start_line, read.end_line, read.line_count], [7, 24, 18]);

  const search = project('search_workspace_files', { ok: true, searched_path: 'src', match_count: 50,
    results: Array.from({ length: 50 }, (_, index) => ({ path: 'src/a.ts', line: index + 1, text: 'x'.repeat(1000) })) });
  assert.equal(search.truncated, true);
  assert.equal(search.searched_path, 'src');
  assert.equal(search.match_count, 50);
  assert.equal(search.results.length, 12);
  assert.deepEqual(search.results[0], { path: 'src/a.ts', line: 1 });
});

test('delivery evidence uses committed effects from the current Run, not inherited paths', () => {
  const tools = ['write_workspace_file', 'run_command', 'browser_inspect_workspace'];
  const receipt = (operationKey, content) => ({ operationKey, status: 'committed', result: { results: [{ status: 'ok', ...content }] } });
  const record = {
    snapshot: { goalRevision: 1, workspaceModifiedPaths: ['previous.txt'],
      deliveryManifest: { goalRevision: 1, artifacts: [{ kind: 'file', path: 'declared.png' }] } },
    intents: tools.map((name, index) => ({ operationKey: String(index), kind: 'tool', payload: { calls: [{ name }] } })),
    receipts: [
      receipt('0', { workspaceChangedPaths: ['app.js'], content: { path: 'app.js', diff_additions: 10, diff_deletions: 0 } }),
      receipt('1', { workspaceChangedPaths: ['app.js', 'index.html', '../outside', '__pycache__/module.cpython-312.pyc',
        'nested/__pycache__/source.py', 'nested/__pycache__'] }),
      receipt('2', { content: { screenshot_path: '.artifacts/preview.png' } }),
    ],
  };
  assert.deepEqual(engineDeliveryEvidence(record), { files: [{ path: 'app.js' }, { path: 'index.html' },
    { path: 'nested/__pycache__/source.py' }, { path: 'nested/__pycache__' }],
    screenshots: ['declared.png', '.artifacts/preview.png'], truncated: false });
});

test('the engine binds GLM proxy compatibility without guessing Z.ai from the model name', () => {
  const model = 'glm-5.3-flash';
  for (const [baseUrl, compatibilityRule, expected, thinking, effort] of [
    ['https://proxy.example/kspmas/v1', undefined, 'permissive', undefined, undefined],
    ['https://proxy.example/v1', 'kspmas-gateway', 'kspmas-gateway', undefined, 'low'],
    ['https://kspmas.ksyun.com/v1', undefined, 'kspmas-gateway', undefined, 'low'],
    ['https://open.bigmodel.cn/api/paas/v4', undefined, 'zai', { type: 'disabled' }, undefined],
  ]) {
    const rule = engineProviderCompatibilityRule({ protocol: 'openai-chat', modelName: model, baseUrl, compatibilityRule });
    assert.equal(rule, expected);
    const payload = applyProviderChatCompatibility({ model, stream: true, max_tokens: 8192, messages: [],
      tools: [{ type: 'function', function: { name: 'read_workspace_file' } }] },
    { beforeFirstTool: true, profile: { providerCompatibilityPolicy: admitProviderCompatibilityPolicy(rule) } }, { model, baseUrl });
    assert.deepEqual(payload.thinking, thinking);
    assert.equal(payload.reasoning_effort, effort);
  }
});

test('delivery line counts compare the opening and final content and omit reverted paths', () => {
  const file = text => ({ text, digest: createHash('sha256').update(text).digest('hex') });
  const net = deliveryNetChanges({
    'a.txt': file('unchanged\nold\n'), 'reverted.txt': file('same\n'),
    'deleted.txt': file('gone\n'), 'binary.png': { digest: 'old' },
  }, {
    'a.txt': file('unchanged\nnew\n'), 'reverted.txt': file('same\n'),
    'binary.png': { digest: 'new' }, 'created.txt': file('one\ntwo'),
  });
  assert.deepEqual(net('a.txt'), { path: 'a.txt', added: 1, removed: 1 });
  assert.equal(net('reverted.txt'), null);
  assert.deepEqual(net('deleted.txt'), { path: 'deleted.txt', added: 0, removed: 1, deleted: true });
  assert.deepEqual(net('binary.png'), { path: 'binary.png' });
  assert.deepEqual(net('created.txt'), { path: 'created.txt', added: 2, removed: 0 });
});

test('a live cursor delivers reasoning and tool drafts, and accepts guidance for the next model step', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-engine-thinking-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const reasoning = 'first\n' + 'a'.repeat(10000) + '\nlast';
  const encoder = new TextEncoder();
  let stream, nextStream, modelCalls = 0;
  const modelRequests = [];
  const frame = (delta, finish_reason = null) => encoder.encode(`data: ${JSON.stringify({
    id: 'thinking-fixture', choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  const token = 'fixture-thinking-service-token';
  const service = createEngineService({ token, startup: { workspace, stateDir: join(root, 'ledger'), approval: 'deny',
    scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
    model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'FIXTURE_KEY' } },
    env: { FIXTURE_KEY: 'fixture-key' }, fetchImpl: async (_url, req) => {
      modelRequests.push(JSON.parse(req.body));
      return new Response(new ReadableStream({
      start(controller) {
        if (modelCalls++ === 0) {
          stream = controller;
          controller.enqueue(frame({ reasoning_content: reasoning }));
        } else {
          nextStream = controller;
          controller.enqueue(frame({ content: 'Finished.' }));
        }
      },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + service.server.address().port + '/v1/sessions/thinking/rpc';
  let id = 0;
  async function rpc(method, params) {
    const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: String(++id), method, params }) });
    const reply = await response.json();
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  }
  await rpc('initialize', { protocolVersions: ['agentkit.engine/v1'] });
  const runId = 'thinking-run';
  await rpc('run/start', { runId, objective: 'Answer the fixture.' });
  let cursor = 0, thinkingCursor = '', toolDraftCursor = '', textCursor = '', received = '', requestId;
  const textByRequest = new Map();
  const body = () => textByRequest.get(requestId) ?? '';
  async function poll() {
    const page = await rpc('run/events', { runId, cursor, thinkingCursor, toolDraftCursor, textCursor, waitMs: 500 });
    cursor = page.cursor;
    if (page.thinking) { thinkingCursor = page.thinking.cursor; received += page.thinking.text; }
    if (page.toolDraft) toolDraftCursor = page.toolDraft.cursor;
    if (page.text) {
      textCursor = page.text.cursor;
      const { requestId: textRequestId, text } = page.text;
      textByRequest.set(textRequestId, (textByRequest.get(textRequestId) ?? '') + text);
    }
    requestId ??= page.events.find(event => event.kind === 'effect.prepared' && event.category === 'model')?.requestId;
    return page;
  }
  for (let n = 0; n < 10 && received.length < reasoning.length; n++) await poll();
  assert.equal(received, reasoning);
  const before = cursor;
  assert.equal((await poll()).thinking, undefined, 'an acknowledged live chunk is not repeated');
  assert.equal(cursor, before);
  stream.enqueue(frame({ content: 'Checking ' }));
  for (let n = 0; n < 10 && !body(); n++) await poll();
  assert.equal(body(), 'Checking ');
  assert.equal((await poll()).text, undefined, 'acknowledged text is not repeated');
  stream.enqueue(frame({ content: 'file.' }));
  for (let n = 0; n < 10 && body() === 'Checking '; n++) await poll();
  assert.equal(body(), 'Checking file.');
  assert.equal(modelRequests.length, 1, 'visible body arrives before the model finishes');
  stream.enqueue(frame({ tool_calls: [{ index: 0, id: 'call-fixture', type: 'function',
    function: { name: 'read_workspace_file', arguments: '{"path":"fixture.txt' } }] }));
  const { toolDraft } = await poll();
  assert.equal(cursor, before);
  assert.deepEqual(toolDraft, { cursor: toolDraftCursor, requestId, tools: [{ index: 0, name: 'read_workspace_file' }] });
  const guide = { runId, inputId: 'guide-' + 'a'.repeat(64), text: 'Confirm the file check before finishing.' };
  assert.equal((await rpc('run/guide', guide)).status, 'accepted');
  assert.equal((await rpc('run/guide', guide)).status, 'duplicate');
  assert.equal(modelRequests.length, 1, 'guidance does not interrupt the in-flight tool draft');
  stream.enqueue(frame({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] }));
  stream.enqueue(frame({}, 'tool_calls'));
  stream.enqueue(encoder.encode('data: [DONE]\n\n'));
  stream.close();
  const events = [];
  for (let n = 0; n < 10 && textByRequest.size < 2; n++) events.push(...(await poll()).events);
  const nextRequest = events.find(event => event.kind === 'effect.prepared' && event.category === 'model' && event.requestId !== requestId);
  assert.ok(nextRequest);
  assert.deepEqual([...textByRequest], [[requestId, 'Checking file.'], [nextRequest.requestId, 'Finished.']]);
  nextStream.enqueue(frame({}, 'stop'));
  nextStream.enqueue(encoder.encode('data: [DONE]\n\n'));
  nextStream.close();
  for (let n = 0; n < 10 && !events.some(event => event.kind === 'run.terminal'); n++)
    events.push(...(await poll()).events);
  const completed = events.find(event => event.kind === 'model.completed');
  assert.match(requestId, /^[a-f0-9]{64}$/);
  assert.equal(completed?.requestId, requestId);
  assert.equal(completed?.thinking, reasoning);
  assert.deepEqual(events.filter(event => event.kind === 'input.guidance_applied').map(event => event.inputId), [guide.inputId]);
  assert.equal(modelRequests.length, 2);
  assert.ok(modelRequests[1].messages.some(message => message.content === guide.text));
});

test('required verification repairs an unsupported answer, survives restart and rejects an unbound reply', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-host-verification-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const token = 'fixture-required-verification-token', observed = [];
  const options = {
    token, startup: { workspace, stateDir: join(root, 'ledger'), approval: 'deny',
      scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
      model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'FIXTURE_KEY' },
    },
    env: { FIXTURE_KEY: 'fixture-model-key' },
    fetchImpl: async (_url, req) => {
      observed.push(JSON.parse(req.body).messages);
      const frame = { id: 'fixture', choices: [{ index: 0, delta: { content: 'Claimed completion.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  };
  let service, base;
  async function startService() {
    service = createEngineService(options);
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + service.server.address().port + '/v1/sessions/verification/';
  }
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  await startService();
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  let next = 0;
  const post = async (endpoint, frame) => (await fetch(base + endpoint, { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 'fixture-' + ++next, ...frame }) })).json();
  const rpc = (method, params) => post('rpc', { method, params });
  const runId = 'verification-run', objective = 'Verify a fixture.';
  const hostVerification = { contract: ENGINE_VERIFICATION, verifierRef: 'fixture.owner',
    verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64), contextSourceId: null, evidenceTools: [] };
  const protocolVersions = ['agentkit.engine/v1'];
  await rpc('initialize', { protocolVersions });
  assert((await rpc('run/start', { runId, objective, hostVerification })).error);
  const initialize = () => rpc('initialize', { protocolVersions, services: { verification: ENGINE_VERIFICATION } });
  const { result: hello } = await initialize();
  assert.equal(hello.capabilities.hostVerification, ENGINE_VERIFICATION);
  assert.equal((await rpc('run/start', { runId, objective, hostVerification })).result.running, false);
  await rpc('run/events', { runId, cursor: 0, follow: true });

  async function claim() {
    const { requests } = await (await fetch(base + 'host-requests?waitMs=3000&runId=' + runId, { headers })).json();
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'host/verifyGoal');
    assert.deepEqual(request.params.evidence, { calls: [], context: [] });
    return request;
  }
  async function reply(request, status, mismatch = false) {
    const { operationKey, inputDigest } = request.params;
    assert.deepEqual(await post('host-reply', { id: request.id, result: {
      contract: ENGINE_VERIFICATION, operationKey, inputDigest: mismatch ? 'other' : inputDigest,
      status, reason: 'fixture_result', safeSummary: 'The owner did not observe the requested effect. token=fixture-summary-secret',
      evidenceRefs: ['fixture:observation'],
    } }), { accepted: true });
  }
  await reply(await claim(), 'failed');
  const interrupted = await claim();
  await service.close();
  await startService();
  await initialize();
  await rpc('run/events', { runId, cursor: 0, follow: true });
  const resumed = await claim();
  assert.equal(resumed.params.candidateId, interrupted.params.candidateId);
  assert.notEqual(resumed.params.operationKey, interrupted.params.operationKey);
  await reply(resumed, 'passed', true);
  let result;
  for (let i = 0; i < 80; i++) {
    ({ result } = await rpc('run/status', { runId }));
    if (result.terminal) break;
    await sleep(25);
  }
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.finalText, null);
  assert.equal(observed.length, 2);
  assert(JSON.stringify(observed[1]).includes('owner did not observe'));
  const { result: events } = await rpc('run/events', { runId, cursor: 0 });
  assert.deepEqual(events.events.filter(event => event.category === 'verification' && event.status).map(event =>
    [event.kind, event.status, event.checks?.[0]?.status]), [
    ['effect.prepared', 'checking', undefined],
    ['verification.observed', 'continuing', 'failed'],
    ['effect.prepared', 'checking', undefined],
    ['effect.prepared', 'checking', undefined],
    ['verification.observed', 'observed', 'blocked'],
  ]);
  assert.match(events.events.find(event => event.status === 'continuing').checks[0].summary, /token=\[redacted\]/);
  assert(!JSON.stringify(events).includes('fixture-summary-secret'));
  const terminal = events.events.at(-1);
  assert.equal(terminal.requiredVerification, true);
  assert.equal(terminal.detail, undefined);
  assert(!JSON.stringify(events).includes('Claimed completion.'));
});

test('a committed initial plan survives a service restart and remains distinct from the final answer', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-plan-execute-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const token = 'fixture-execution-plan-token', taskStarted = Promise.withResolvers();
  const startup = { workspace, stateDir: join(root, 'ledger'), approval: 'deny',
    scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
    model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'FIXTURE_KEY' } };
  let service, base, next = 0, calls = 0;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const rpc = async (method, params) => (await fetch(base + 'rpc', { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 'fixture-' + ++next, method, params }) })).json();
  async function start() {
    service = createEngineService({ token, startup, env: { FIXTURE_KEY: 'fixture-model-key' },
      fetchImpl: async (_url, request) => {
        const call = ++calls, body = JSON.parse(request.body);
        const text = JSON.stringify(body.messages);
        if (call <= 2) {
          assert(!body.tools?.length);
          assert(text.includes('Tools are unavailable in this step'));
        } else {
          assert(body.tools?.some(tool => tool.function.name === 'read_workspace_file'));
          assert(text.includes('First check the fixture.'));
          assert(!text.includes('Tools are unavailable in this step'));
        }
        if (call === 3) {
          taskStarted.resolve();
          return new Promise((_resolve, reject) => {
            const abort = () => reject(request.signal.reason);
            if (request.signal.aborted) abort();
            else request.signal.addEventListener('abort', abort, { once: true });
          });
        }
        const delta = call === 1 ? { tool_calls: [{ index: 0, id: 'forged-tool', type: 'function',
          function: { name: 'read_workspace_file', arguments: '{"path":"should-not-be-read.txt"}' } }] }
          : { content: call === 2 ? 'First check the fixture.' : 'Verified result.' };
        const frame = { id: 'fixture', choices: [{ index: 0, delta, finish_reason: call === 1 ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 } };
        return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + service.server.address().port + '/v1/sessions/plan/';
    const { result } = await rpc('initialize', { protocolVersions: ['agentkit.engine/v1'] });
    assert.equal(result.capabilities.executionPolicy, ENGINE_EXECUTION_POLICY);
  }
  await start();
  const runId = 'planned-run', objective = 'Inspect a fixture.';
  const policy = { contract: ENGINE_EXECUTION_POLICY, strategy: 'plan-act-observe',
    maxWallMs: 20000, maxModelCalls: 5, maxToolCalls: 1 };
  assert((await rpc('run/start', { runId, objective, executionPolicy: { ...policy, maxToolCalls: -1 } })).error);
  assert((await rpc('run/start', { runId, objective, executionPolicy: policy })).result);
  await Promise.race([taskStarted.promise, sleep(4000, 'timeout', { ref: false })]).then(value =>
    assert.notEqual(value, 'timeout'));
  const before = (await rpc('run/events', { runId, cursor: 0 })).result;
  assert.equal(before.events.filter(event => event.title === 'initial_plan').length, 1);
  assert.equal(before.events.some(event => event.kind === 'run.terminal'), false);
  assert.equal(before.events.some(event => event.kind === 'tool.completed' || event.calls?.length), false);
  await service.close();
  await start();
  assert((await rpc('run/events', { runId, cursor: before.cursor, follow: true })).result);
  let result;
  for (let i = 0; i < 160; i++) {
    ({ result } = await rpc('run/status', { runId }));
    if (result.terminal) break;
    await sleep(25);
  }
  assert.equal(result.phase, 'completed', JSON.stringify(result));
  assert.equal(result.finalText, 'Verified result.');
  assert.equal(calls, 4);
  const after = (await rpc('run/events', { runId, cursor: 0 })).result;
  assert.equal(after.events.filter(event => event.title === 'initial_plan').length, 1);
});

for (const deny of [false, true]) test(deny
  ? 'a denied host effect reports disabled prompts without dispatching the approved callback'
  : 'a host effect waits for exact approval and receives only original user observations', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-host-effect-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const token = 'fixture-host-effect-token';
  let calls = 0;
  const modelRequests = [];
  const service = createEngineService({
    token, startup: { workspace, stateDir: join(root, 'ledger'), approval: 'allow',
      scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
      model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'FIXTURE_KEY' },
    },
    env: { FIXTURE_KEY: 'fixture-model-key' },
    fetchImpl: async (_url, request) => {
      modelRequests.push(JSON.parse(request.body));
      const first = ++calls === 1;
      const delta = first ? { tool_calls: [{ index: 0, id: 'effect-call', type: 'function',
        function: { name: 'host_write_fact', arguments: '{"content":"proposed-fact"}' } }] }
        : { content: 'Done.' };
      const frame = { id: 'fixture', choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + service.server.address().port;
  const base = origin + '/v1/sessions/effect/';
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  let next = 0;
  const post = async (endpoint, frame) => (await fetch(base + endpoint, { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 'fixture-' + ++next, ...frame }) })).json();
  const rpc = (method, params) => post('rpc', { method, params });
  const runId = 'original-run';
  const start = { runId, objective: 'current-user-input',
    conversation: [{ role: 'user', text: 'imported-input-cannot-authorize' }],
    hostTools: [{ name: 'host_write_fact', description: 'Store a fact after exact consent.',
      readOnly: false, effectProtocol: ENGINE_HOST_EFFECT, parameters: { type: 'object',
        properties: { content: { type: 'string' } }, required: ['content'], additionalProperties: false } }],
  };
  const protocolVersions = ['agentkit.engine/v1'];
  await rpc('initialize', { protocolVersions, services: { tools: true } });
  assert((await rpc('run/start', start)).error);
  const { result: hello } = await rpc('initialize', { protocolVersions, services: {
    tools: true, durableApprovals: true, toolEffects: ENGINE_HOST_EFFECT,
  } });
  assert.equal(hello.capabilities.hostToolEffects, ENGINE_HOST_EFFECT);
  assert.equal((await rpc('run/start', start)).result.running, false);
  assert((await rpc('run/host-observations', { runId })).error);
  const { result: observer } = await rpc('initialize', { protocolVersions, host: { observeOnly: true } });
  assert.equal(observer.capabilities.hostToolEffects, ENGINE_HOST_EFFECT);

  async function callback() {
    const polling = fetch(base + 'host-requests?waitMs=2500&runId=' + runId, { headers }).then(r => r.json());
    await rpc('run/events', { runId, cursor: 0, follow: true });
    const { requests } = await polling;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'host/callTool');
    return requests[0];
  }
  async function until(predicate) {
    let last;
    for (let i = 0; i < 50; i++) {
      const { result } = await rpc('run/status', { runId });
      last = result;
      if (predicate(result)) return result;
      await sleep(25);
    }
    assert.fail('Run did not reach the expected state: ' + JSON.stringify(last));
  }
  const first = deny ? await (async () => {
    const receiver = 'c34f85e0-e381-4884-aba9-5619573d7981';
    const poll = async (id, waitMs = '0') => (await (await fetch(base + 'host-requests?' + new URLSearchParams({
      runId, waitMs, receiver: id,
    }), { headers })).json()).requests;
    const firstDelivery = poll(receiver, '2500');
    await rpc('run/events', { runId, cursor: 0, follow: true });
    const [lost] = await firstDelivery;
    assert.equal(lost.method, 'host/callTool');
    await sleep(550);
    assert.deepEqual(await poll('57b94515-d068-49b0-9f1a-c1b9d2ebd6a2'), []);
    assert.deepEqual(await poll(receiver), [lost]);
    return lost;
  })() : await callback();
  const observations = first.params.effect.observations;
  assert.deepEqual(observations.map(item => [item.sourceRunId, item.content]), [[runId, 'current-user-input']]);
  assert.equal(first.params.effect.approved, false);
  assert.equal(first.params.effect.canRequestApproval, true);
  assert.deepEqual(await post('host-reply', { id: first.id, result: { status: 'approval_required' } }), { accepted: true });
  const { pendingApproval } = await until(state => state.pendingApproval);
  assert.equal(pendingApproval.requiresUserApproval, true);
  if (deny) {
    const exact = { runId, interactionId: pendingApproval.interactionId };
    for (const invalid of [{ decision: 'allow', denialReason: 'approval_prompts_disabled' },
      { decision: 'deny', denialReason: 'unrecognized' }]) {
      assert.equal((await rpc('run/approve', { ...exact, ...invalid })).error?.code, -32602);
    }
    const reply = { ...exact, decision: 'deny', denialReason: 'approval_prompts_disabled' };
    assert.equal((await rpc('run/approve', reply)).result.status, 'accepted');
    await rpc('run/events', { runId, cursor: 0, follow: true });
    assert.equal((await until(state => state.terminal)).phase, 'completed');
    assert.equal((await rpc('run/approve', reply)).result.status, 'duplicate');
    const projected = (await rpc('run/events', { runId, cursor: 0 })).result.events
      .find(event => event.kind === 'tool.completed' && event.callId === 'effect-call');
    assert.equal(projected.status, 'error');
    assert.equal(projected.result.code, 'approval_prompts_disabled');
    assert.equal(projected.result.executed, false);
    assert.equal(projected.result.retryable, false);
    assert.match(projected.result.message, /Do not retry/);
    assert.match(JSON.stringify(modelRequests[1].messages), /approval_prompts_disabled/);
    assert.match(JSON.stringify(modelRequests[1].messages), /Changing the arguments cannot grant permission/);
    assert.deepEqual((await (await fetch(base + 'host-requests?waitMs=0&runId=' + runId, { headers })).json()).requests, []);
    return;
  }
  assert.equal((await rpc('run/approve', { runId, interactionId: pendingApproval.interactionId, decision: 'allow' })).result.status, 'accepted');
  const approved = await callback();
  assert.equal(approved.params.effect.approved, true);
  assert.deepEqual(approved.params.effect.observations, observations);
  assert.deepEqual(await post('host-reply', { id: approved.id, result: { status: 'ok', content: { committed: true } } }), { accepted: true });
  assert.equal((await until(state => state.terminal)).phase, 'completed');
  const { result } = await rpc('run/host-observations', { runId });
  assert.deepEqual(result, { contract: ENGINE_HOST_EFFECT, runId, effectTools: ['host_write_fact'], observations });
  assert.equal(calls, 2);
});

test('the engine reads frozen host Context through Run-scoped callbacks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-engine-context-'));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  const token = 'fixture-context-credential', observed = [];
  const service = createEngineService({
    token, startup: { workspace, stateDir: join(root, 'ledger'), approval: 'deny',
      scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
      model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'FIXTURE_KEY' },
    },
    env: { FIXTURE_KEY: 'fixture-model-key' },
    fetchImpl: async (_url, req) => {
      observed.push(JSON.parse(req.body));
      const frame = { id: 'fixture', choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + service.server.address().port + '/v1/sessions/context/';
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  let next = 0;
  const post = async (path, body) => (await fetch(base + path, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 'fixture-' + ++next, ...body }),
  })).json();
  const rpc = (method, params) => post('rpc', { method, params });
  const protocolVersions = ['agentkit.engine/v1'];
  const definition = { sourceId: 'fixture.context', bindingDigest: 'sha256:' + 'a'.repeat(64),
    maxTokens: 1024, maxBytes: 8000, timeoutMs: 3000, failureMode: 'fail', allowInstructions: false };
  const run = (runId, allowInstructions = false, failureMode = 'fail') => rpc('run/start', {
    runId, objective: 'only-current-goal',
    conversation: [{ role: 'user', text: 'earlier-imported-chat' }],
    hostContext: { contract: ENGINE_CONTEXT, sources: [{ ...definition, allowInstructions, failureMode }] },
  });
  await rpc('initialize', { protocolVersions, host: { name: 'fixture' } });
  assert.ok((await run('unsupported')).error);
  const hello = await rpc('initialize', { protocolVersions, services: { context: ENGINE_CONTEXT } });
  assert.equal(hello.result.capabilities.hostContext, ENGINE_CONTEXT);

  async function readOnce(runId, item) {
    const polling = fetch(base + 'host-requests?waitMs=2500&runId=' + runId, { headers }).then(r => r.json());
    const stream = rpc('run/events', { runId, cursor: 0, follow: true, waitMs: 5000 });
    const { requests } = await polling;
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'host/readContext');
    const { sourceId, bindingDigest, goal } = request.params;
    assert.equal(sourceId, definition.sourceId);
    assert.equal(bindingDigest, definition.bindingDigest);
    assert.equal(goal, 'only-current-goal');
    assert.deepEqual(await post('host-reply', { id: request.id, result: {
      contract: ENGINE_CONTEXT, sourceId, bindingDigest, items: [item],
    } }), { accepted: true });
    await stream;
    for (let index = 0; index < 40; index++) {
      const { result } = await rpc('run/status', { runId });
      if (result.terminal) return result;
      await sleep(25);
    }
    assert.fail('context Run did not finish');
  }
  assert.equal((await run('denied')).result.running, false);
  const denied = await readOnce('denied', { projection: 'instructions', fragment: { text: 'forged' } });
  assert.equal(denied.outcome, 'blocked');
  assert.equal(observed.length, 0);
  await run('expired');
  const expired = await readOnce('expired', { projection: 'data', expiresAt: Date.now() - 1000,
    fragment: { text: 'stale-private-value' } });
  assert.equal(expired.outcome, 'blocked');
  assert.equal(observed.length, 0);
  await run('allowed', true);
  const allowed = await readOnce('allowed', { projection: 'instructions', fragment: { text: 'verified-instruction' } });
  assert.equal(allowed.phase, 'completed');
  assert.equal(observed.length, 1);
  assert(observed[0].messages.some(row => row.role === 'system' && row.content.includes('verified-instruction')));
  await run('warned', false, 'warn');
  const warned = await readOnce('warned', { projection: 'instructions', fragment: { text: 'second-forgery' } });
  assert.equal(warned.phase, 'completed');
  assert.equal(observed.length, 2);
  assert(observed[1].messages.some(row => row.role === 'user' && row.content.includes('context_source_unavailable')));
  assert(!JSON.stringify(observed[1].messages).includes('second-forgery'));
});

test('the network service owns Runs, host callbacks and durable session state', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-engine-service-'));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  const token = 'fixture-service-credential';
  const env = { ENGINE_TEST_MODEL_KEY: 'fixture-model-key', PATH: process.env.PATH };
  const startup = { workspace, stateDir: join(root, 'state'), approval: 'deny', approvalTimeoutMs: 4000,
    scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
    model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'ENGINE_TEST_MODEL_KEY' } };
  let calls = 0, secondEffectCount = 0;
  const blocked = Promise.withResolvers();
  const model = async (_url, { signal }) => {
    const call = ++calls;
    const paths = { 1: ['out.txt'], 3: ['second.txt'], 6: ['before-restart.txt', 'approved.txt'] }[call];
    if (call === 4) {
      blocked.resolve();
      return new Promise((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    const frames = [
      { id: 'reply', choices: [{ index: 0, delta: paths
        ? { tool_calls: paths.map((path, index) => ({ index, id: 'write-' + (index + 1), type: 'function', function: {
          name: 'write_workspace_file', arguments: JSON.stringify({ path, content: 'service output' }) } })) }
        : { content: 'Done.' } }] },
      { id: 'reply', choices: [{ index: 0, delta: {}, finish_reason: paths ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    ];
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
  let service, origin, next = 0;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  async function start() {
    service = createEngineService({ startup, token, env, fetchImpl: model });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + service.server.address().port;
  }
  const request = (session, endpoint, frame) => fetch(origin + '/v1/sessions/' + session + '/' + endpoint, {
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(frame ? { method: 'POST', body: JSON.stringify(frame) } : {}),
  });
  const rpc = async (session, method, params) => {
    const response = await request(session, 'rpc', { jsonrpc: '2.0', id: 'request-' + ++next, method, params });
    assert.equal(response.status, 200);
    return response.json();
  };
  const initialize = (session, services = { approvals: true }) => rpc(session, 'initialize', { protocolVersions: ['agentkit.engine/v1'],
    host: { name: 'fixture' }, services });

  await start();
  const health = await (await fetch(origin + '/healthz')).json();
  assert.equal(health.ready, true);
  assert.equal(health.capabilities.scopedHostRequests, true);
  const unauth = await fetch(origin + '/v1/sessions/first/host-requests');
  assert.equal(unauth.status, 401);
  const hello = (await initialize('first')).result;
  assert.equal(hello.protocolVersion, 'agentkit.engine/v1');
  assert.equal(health.capabilities.toolPolicy, hello.capabilities.toolPolicy);
  assert.equal(hello.capabilities.inputImages, undefined);
  const view = hello.capabilities.ui;
  assert.match(view.sha256, /^[a-f0-9]{64}$/);
  const viewUrl = () => origin + '/v1/views/' + view.sha256;
  const auth = { authorization: 'Bearer ' + token };
  assert.equal((await fetch(viewUrl())).status, 401);
  async function assertView() {
    const response = await fetch(viewUrl(), { headers: auth });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /sandbox allow-scripts/);
    assert.equal(createHash('sha256').update(await response.text()).digest('hex'), view.sha256);
  }
  await assertView();
  const { result } = await rpc('first', 'run/start', { runId: 'run-1', objective: 'Write out.txt and confirm.' });
  assert.equal(result.runId, 'run-1');
  assert.deepEqual(result.view, view);
  async function approveNext(runId) {
    let approval;
    for (let attempt = 0; !approval && attempt < 40; ++attempt) {
      if (runId) {
        const wrong = await request('first', 'host-requests?runId=unrelated');
        assert.deepEqual(await wrong.json(), { requests: [] });
      }
      const { requests } = await (await request('first',
        runId ? `host-requests?runId=${runId}` : 'host-requests')).json();
      approval = requests[0];
      if (!approval) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(approval?.method, 'host/approveTool');
    if (runId) assert.equal(approval.params.runId, runId);
    if (approval.params.arguments.path === 'second.txt') secondEffectCount++;
    const reply = await request('first', 'host-reply', { jsonrpc: '2.0', id: approval.id, result: { decision: 'allow' } });
    assert.equal(reply.status, 200);
  }
  async function awaitTerminal(runId) {
    let state;
    for (let attempt = 0; attempt < 40; ++attempt) {
      state = (await rpc('first', 'run/status', { runId })).result;
      if (state.terminal) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return state;
  }
  await approveNext('run-1');
  const state = await awaitTerminal('run-1');
  assert.equal(state.phase, 'completed');
  assert.equal(readFileSync(join(workspace, 'out.txt'), 'utf8'), 'service output');
  await initialize('other');
  assert.equal((await rpc('other', 'run/status', { runId: 'run-1' })).error.code, -32011);

  await service.close();
  await start();
  await initialize('first');
  const restored = (await rpc('first', 'run/status', { runId: 'run-1', deliveryPresentation: true })).result;
  assert.deepEqual(restored.deliveryEvidence, { files: [{ path: 'out.txt', added: 1, removed: 0 }],
    screenshots: [], truncated: false, basis: 'run-net-diff/v1' });
  assert.equal(restored.finalText, 'Done.');
  assert.deepEqual(restored.view, view);
  await assertView();
  assert.equal(calls, 2);

  const nextRun = (await rpc('first', 'run/start', { runId: 'run-2', objective: 'Write second.txt and confirm.' })).result;
  assert.equal(nextRun.runId, 'run-2');
  await approveNext();
  await blocked.promise;
  assert.equal(readFileSync(join(workspace, 'second.txt'), 'utf8'), 'service output');
  await service.close();
  await start();
  await initialize('first');
  const interrupted = (await rpc('first', 'run/status', { runId: 'run-2' })).result;
  assert.equal(interrupted.terminal, false);
  const readOnly = (await rpc('first', 'run/events', { runId: 'run-2', cursor: interrupted.cursor })).result;
  assert.equal(readOnly.running, false);
  assert.equal(calls, 4);
  const following = (await rpc('first', 'run/events', { runId: 'run-2', cursor: interrupted.cursor, follow: true })).result;
  assert.equal(following.running, true);
  assert.equal((await awaitTerminal('run-2')).phase, 'completed');
  assert.equal(calls, 5);
  assert.equal(secondEffectCount, 1);
  assert.deepEqual((await (await request('first', 'host-requests')).json()).requests, []);

  const durable = { durableApprovals: true };
  assert.equal((await initialize('first', durable)).result.capabilities.approvals, 'durable');
  const runId = 'run-3';
  await rpc('first', 'run/start', { runId, objective: 'Write approved.txt and confirm.' });
  async function waitForApproval(path) {
    for (let attempt = 0; attempt < 80; ++attempt) {
      const pending = (await rpc('first', 'run/status', { runId })).result;
      if (pending.pendingApproval?.subject === path && !pending.running) return pending.pendingApproval;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(`missing pending approval for ${path}`);
  }
  const firstFile = join(workspace, 'before-restart.txt');
  const firstApproval = await waitForApproval('before-restart.txt');
  assert.equal(existsSync(firstFile), false);
  const firstDecision = { runId, interactionId: firstApproval.interactionId, decision: 'allow' };
  assert.equal((await rpc('first', 'run/approve', firstDecision)).result.status, 'accepted');
  const approval = await waitForApproval('approved.txt');
  const firstStamp = statSync(firstFile, { bigint: true }).mtimeNs;
  assert.equal(approval?.tool, 'write_workspace_file');
  assert.equal(approval.subject, 'approved.txt');
  assert.equal(existsSync(join(workspace, 'approved.txt')), false);
  assert.deepEqual((await (await request('first', 'host-requests')).json()).requests, []);
  await service.close();
  await start();
  await initialize('first', durable);
  assert.deepEqual((await rpc('first', 'run/status', { runId })).result.pendingApproval, approval);
  assert.equal((await rpc('first', 'run/events', { runId, follow: true })).result.running, false);
  const decision = { runId, interactionId: approval.interactionId, decision: 'allow' };
  assert.equal((await rpc('first', 'run/approve', { ...decision, interactionId: 'wrong' })).error.message, 'interaction_mismatch');
  assert.equal((await rpc('first', 'run/approve', decision)).result.status, 'accepted');
  assert.equal((await awaitTerminal(runId)).phase, 'completed');
  assert.equal(readFileSync(join(workspace, 'approved.txt'), 'utf8'), 'service output');
  assert.equal(statSync(firstFile, { bigint: true }).mtimeNs, firstStamp);
  assert.equal((await rpc('first', 'run/approve', decision)).result.status, 'duplicate');
  assert.equal((await rpc('first', 'run/approve', { ...decision, decision: 'deny' })).error.message, 'command_replay_conflict');
  const { events } = (await rpc('first', 'run/events', { runId })).result;
  assert.equal(events.filter(event => event.kind === 'approval.resolved' && event.interactionId === approval.interactionId).length, 1);
  assert.equal(events.filter(event => event.kind === 'tool.completed' && event.callId === approval.callId).length, 1);
  assert.equal(events.filter(event => event.kind === 'tool.completed' && event.callId === firstApproval.callId).length, 1);
  assert.equal(calls, 7);
});

for (const mode of ['original policy', 'custom policy', 'RouteMind leadership'])
  test(`a child keeps its original approval and committed effects when the service restarts (${mode})`, { timeout: 30000 }, async t => {
  const restricted = mode === 'custom policy', leadership = mode === 'RouteMind leadership';
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'native-engine-child-')));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  const stateDir = join(root, 'state');
  const token = 'fixture-child-service-credential';
  const startup = { workspace, stateDir, approval: 'deny', approvalTimeoutMs: 4000,
    scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
    ...(leadership ? { studioChildRoles: true } : {}),
    model: { name: leadership ? 'glm-5.3' : 'fixture', protocol: 'openai-chat',
      baseUrl: leadership ? 'http://127.0.0.1:12345/agentkit/models/routemind-role%3Alead/v1' : 'https://example.test/v1',
      apiKeyEnv: 'ENGINE_TEST_MODEL_KEY' },
    subAgents: [{ name: 'writer', instructions: 'Perform the fixture child writes.', tools: ['write_workspace_file', 'read_workspace_file', ...(leadership ? ['list_workspace_files',
        'search_workspace_files', 'edit_workspace_file', 'run_command', 'read_command_output'] : [])],
      maxTurns: 4, ...(leadership ? { modelProfileId: 'routemind-role:executor|glm-5.3-flash' } : {}) }] };
  let service, origin, childRunId, next = 0, parentCalls = 0, childCalls = 0;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  const call = (id, name, args) => ({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const model = async (url, options) => {
    const request = JSON.parse(options.body);
    const child = request.messages.some(message => typeof message.content === 'string' && message.content.includes('Perform the fixture child writes.'));
    if (leadership) {
      assert.match(url, child ? /routemind-role%3Aexecutor\/v1/ : /routemind-role%3Alead\/v1/);
      assert.equal(request.model, child ? 'glm-5.3-flash' : 'glm-5.3');
      assert.notEqual(request.thinking?.type, 'disabled');
    }
    if (child) assert.equal(request.tools.some(tool => tool.function.name === 'read_workspace_file'), !restricted);
    const step = child ? ++childCalls : ++parentCalls;
    if (leadership && !child && step === 1) assert.equal(request.tool_choice, 'required');
    let delta;
    if (child && step <= 2) delta = call('child-write-' + step, 'write_workspace_file', { path: `child-${step}.txt`, content: `saved ${step}` });
    else if (leadership && !child && step === 1)
      delta = call('bad-delegate', 'native_delegate', { role: 'writer', task: 'Write the two files.', output_contract: 'parent' });
    else if (!child && step === (leadership ? 2 : 1)) delta = call('delegate', 'native_delegate', { role: 'writer', task: 'Write the two files.' });
    else if (leadership && !child && step === 3) delta = call('merge', 'native_child_merge', { child_run_id: childRunId });
    else delta = { content: child ? 'Child finished.' : 'Parent finished.' };
    const frames = [{ id: 'reply', choices: [{ index: 0, delta }] },
      { id: 'reply', choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }];
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
  const runId = 'parent-run', deadlineAt = Date.now() + 25_000;
  async function rpc(method, params) {
    const response = await fetch(origin + '/v1/sessions/child-proof/rpc', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'request-' + ++next, method, params }) });
    assert.equal(response.status, 200);
    const frame = await response.json();
    assert.equal(frame.error, undefined, JSON.stringify(frame.error));
    return frame.result;
  }
  async function start() {
    service = createEngineService({ startup, token, env: { ENGINE_TEST_MODEL_KEY: 'fixture-key' }, fetchImpl: model });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + service.server.address().port;
    const hello = await rpc('initialize', { protocolVersions: ['agentkit.engine/v1'], services: { durableApprovals: true } });
    assert.equal(hello.capabilities.toolPolicy, 'agentkit.native-agent-policy/v1');
  }
  async function waitFor(predicate) {
    let status;
    for (let attempt = 0; attempt < 150; ++attempt) {
      status = await rpc('run/status', { runId });
      if (!status.running && predicate(status)) return status;
      if (status.terminal && !status.running) break;
      await sleep(20);
    }
    assert.fail(`unexpected Run state: ${JSON.stringify(status)}; parent calls ${parentCalls}, child calls ${childCalls}`);
  }
  const approve = interactionId => rpc('run/approve', { runId, interactionId, decision: 'allow' });
  await start();
  await rpc('run/start', { runId, objective: 'Delegate file writing to the child.',
    ...(leadership ? { executionPolicy: { contract: 'agentkit.engine-execution-policy/v1',
      strategy: 'direct', maxWallMs: 25_000, maxModelCalls: null, maxToolCalls: null, deadlineAt } } : {}), ...(restricted ? { toolPolicy: {
    contract: 'agentkit.native-agent-policy/v1', mode: 'custom',
    rules: { native_delegate: 'inherit', write_workspace_file: 'ask', read_workspace_file: 'deny' },
  } } : {}) });
  const first = (await waitFor(status => status.pendingApproval?.subject === 'child-1.txt')).pendingApproval;
  assert.ok(first.childRunId);
  childRunId = first.childRunId;
  assert.equal(first.requiresUserApproval, restricted ? true : undefined);
  assert.equal((await approve(first.interactionId)).status, 'accepted');
  const second = (await waitFor(status => status.pendingApproval?.subject === 'child-2.txt')).pendingApproval;
  assert.equal(second.childRunId, first.childRunId);
  const state = join(stateDir, createHash('sha256').update('child-proof').digest('hex'));
  const { SqliteRunStore } = await import('../src/native/sqlite-store.mjs');
  const inspectChild = () => {
    const ledger = new SqliteRunStore(join(state, 'runs.sqlite'));
    try { return ledger.load({ ...startup.scope, agentId: 'agent:child:writer' }, first.childRunId); }
    finally { ledger.close(); }
  };
  const firstChild = inspectChild();
  const recovery = ({ configuration }) => [configuration.outputRecoveryPolicy, configuration.outputRestartPolicy,
    configuration.providerRecoveryPolicy, configuration.rateLimitRetryPolicy];
  assert.deepEqual(recovery(firstChild), ['response-boundary/v9', 'per-response/v2', 'provider-recovery/v3', 'short-exponential/v2']);
  if (leadership) {
    assert.equal(firstChild.configuration.limits.deadlineAt, deadlineAt - 10_000);
    const [brief] = firstChild.configuration.inputMessages;
    assert.equal(brief.role, 'user');
    assert.ok(brief.content.includes('Assigned implementation plan:\nWrite the two files.'));
    assert.ok(!firstChild.configuration.instructions.includes('Original user goal and constraints:'));
  }
  const childBinding = firstChild.configuration.hostRecoveryBinding.childWorkspace;
  const { createStudioNativeChildWorkspaces } = await import('../src/native/child-workspace-binding.mjs');
  const childRoot = createStudioNativeChildWorkspaces({ workspaceRoot: workspace, stateDir: state }).files.load(childBinding.isolationId).root;
  const firstFile = join(childRoot, 'child-1.txt');
  assert.equal(readFileSync(firstFile, 'utf8'), 'saved 1');
  const firstStamp = statSync(firstFile, { bigint: true }).mtimeNs;
  assert.equal(existsSync(join(childRoot, 'child-2.txt')), false);
  await service.close();
  await start();
  assert.deepEqual((await rpc('run/status', { runId })).pendingApproval, second);
  const { events } = await rpc('run/events', { runId, follow: true });
  assert.equal(events.find(event => event.interactionId === second.interactionId)?.approvalContract, 'agentkit.engine-approval/v1');
  assert.equal((await approve(second.interactionId)).status, 'accepted');
  if (leadership) {
    const merge = (await waitFor(status => status.pendingApproval?.tool === 'native_child_merge')).pendingApproval;
    assert.equal(existsSync(join(workspace, 'child-1.txt')), false);
    assert.equal((await approve(merge.interactionId)).status, 'accepted');
  }
  assert.equal((await waitFor(status => status.terminal)).phase, 'completed');
  assert.equal((await approve(second.interactionId)).status, 'duplicate');
  assert.equal(readFileSync(join(childRoot, 'child-2.txt'), 'utf8'), 'saved 2');
  assert.deepEqual(recovery(inspectChild()), recovery(firstChild));
  assert.equal(statSync(firstFile, { bigint: true }).mtimeNs, firstStamp);
  if (leadership) assert.equal(readFileSync(join(workspace, 'child-1.txt'), 'utf8'), 'saved 1');
  else assert.equal(existsSync(join(workspace, 'child-1.txt')), false);
  const restoredChild = inspectChild();
  assert.equal(restoredChild.snapshot.phase, 'completed');
  assert.equal(restoredChild.snapshot.pendingInteraction, null);
  assert.deepEqual(restoredChild.events.filter(event => event.kind === 'tool.completed')
    .map(event => event.payload.callId), ['child-write-1', 'child-write-2']);
  assert.equal(childCalls, 3);
});

test('a newer view bundle does not replace a previous Run view', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'native-engine-view-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'session');
  const makeView = (html, version) => ({
    contract: 'agentkit.engine-view/v1', version, html, contentType: 'text/html; charset=utf-8',
    sha256: createHash('sha256').update(html).digest('hex'),
  });
  const first = makeView('<!doctype html><title>First</title>', '1');
  const second = makeView('<!doctype html><title>Second</title>', '2');
  const oldService = createEngineViewStore(join(root, 'archive'));
  oldService.pin(stateDir, 'old-run', oldService.archive(first));

  const newService = createEngineViewStore(join(root, 'archive'));
  newService.pin(stateDir, 'new-run', newService.archive(second));
  newService.pin(stateDir, 'old-run', newService.archive(second));

  assert.equal(newService.reference(stateDir, 'old-run').sha256, first.sha256);
  assert.equal(newService.get(first.sha256).html, first.html);
  assert.equal(newService.reference(stateDir, 'new-run').sha256, second.sha256);
  assert.equal(newService.get(second.sha256).html, second.html);
});

test('image-capable independent service admits bounded current-turn media and projects it only to the model', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-engine-input-'));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  const token = 'fixture-image-service-token';
  const startup = { workspace, stateDir: join(root, 'state'), approval: 'deny',
    scope: { tenantId: 'fixture', workspaceId: 'workspace', userId: 'user', agentId: 'agent' },
    model: { name: 'fixture', baseUrl: 'https://example.test/v1', apiKeyEnv: 'IMAGE_KEY', images: true } };
  const requests = [];
  const service = createEngineService({ token, startup, env: { IMAGE_KEY: 'fixture-model-key' }, fetchImpl: async (_url, request) => {
    requests.push(JSON.parse(request.body));
    const reply = { id: 'reply', choices: [{ index: 0, delta: { content: 'Image received.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } };
    return new Response(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  let id = 0;
  const rpc = async (method, params) => {
    const response = await fetch('http://127.0.0.1:' + service.server.address().port + '/v1/sessions/image/rpc', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: String(++id), method, params }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const hello = (await rpc('initialize', { protocolVersions: ['agentkit.engine/v1'] })).result;
  assert.equal(hello.capabilities.inputImages.maxCount, 8);
  const start = (runId, url) => rpc('run/start', {
    runId, objective: 'Describe the current image.', inputImages: [{ type: 'image_url', image_url: { url } }],
  });
  const invalid = await start('remote', 'https://example.test/file.png');
  assert.equal(invalid.error.message, 'engine_input_image_must_be_inline');
  assert.equal((await rpc('run/status', { runId: 'remote' })).error.code, -32011);
  const tooMany = await rpc('run/start', { runId: 'oversized', objective: 'Inspect images.',
    inputImages: Array.from({ length: 9 }, () => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } })) });
  assert.equal(tooMany.error.message, 'engine_input_images_invalid');
  assert.equal(requests.length, 0);

  const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=';
  assert.equal((await start('image-run', url)).result.runId, 'image-run');
  let cursor = 0, terminal = false;
  for (let attempt = 0; attempt < 30 && !terminal; attempt++) {
    const { result } = await rpc('run/events', { runId: 'image-run', cursor, waitMs: 1000, follow: true });
    assert.ok(result);
    assert.doesNotMatch(JSON.stringify(result), /data:image/);
    cursor = result.cursor;
    terminal = result.events.some(event => event.kind === 'run.terminal');
  }
  assert.equal(terminal, true);
  assert.equal(requests.length, 1);
  const user = requests[0].messages.find(message => message.role === 'user'
    && Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
  assert.deepEqual(user.content, [{ type: 'text', text: 'Describe the current image.' },
    { type: 'image_url', image_url: { url, detail: 'auto' } }]);
});

test('Studio session roles add built-ins, stay private to their session and survive a worker restart', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-session-child-roles-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace);
  const token = 'studio-session-roles-fixture-token';
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const custom = [{ name: 'reviewer', instructions: 'Review evidence.', tools: ['read_workspace_file'], concurrentSafe: true }];
  const routeMindExecutor = [{ name: 'routemind-executor', instructions: 'Implement the delegated plan.',
    tools: ['read_workspace_file'], modelProfileId: 'routemind-role:executor|fixture-executor' }];
  const catalogs = [];
  let service, origin, id = 0;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  async function start(baseUrl = 'https://example.test/v1') {
    service = createEngineService({ token, startup: { studioChildRoles: true, workspace, stateDir, scope, approval: 'deny',
      model: { name: 'fixture', protocol: 'openai-chat', baseUrl, apiKeyEnv: 'TEST_KEY' } },
    env: { TEST_KEY: 'fixture-value' }, fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const role = body.tools?.find(tool => tool.function?.name === 'native_delegate')?.function.parameters.properties.role;
      catalogs.push(role?.enum ?? []);
      const frame = { id: 'fixture', choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 16, completion_tokens: 2 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + service.server.address().port;
  }
  const rpc = async (session, method, params) => {
    const response = await fetch(origin + '/v1/sessions/' + session + '/rpc', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: String(++id), method, params }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const initialize = (session, extra) => rpc(session, 'initialize', {
    protocolVersions: ['agentkit.engine/v1'], services: { approvals: true, durableApprovals: true }, ...extra,
  });
  async function run(session, runId, expected) {
    const before = catalogs.length;
    const response = await rpc(session, 'run/start', { runId, objective: 'Write a short status.' });
    assert.equal(response.error, undefined);
    for (let attempt = 0; attempt < 50; attempt++) {
      const { result } = await rpc(session, 'run/status', { runId });
      if (result.terminal) break;
      await sleep(25);
    }
    assert.deepEqual(catalogs[before], expected);
  }

  await start();
  await initialize('custom', { host: { observeOnly: true } });
  const hello = await initialize('custom', { childRoles: custom });
  assert.equal(hello.result.capabilities.sessionChildRoles, 'agentkit.session-child-roles/v1');
  assert.match((await initialize('custom', { childRoles: [{ ...custom[0], name: 'different' }] })).error.message, /roles_changed/);
  await run('custom', 'custom-run', ['explore', 'general', 'reviewer']);
  await initialize('ordinary');
  await run('ordinary', 'ordinary-run', ['explore', 'general']);
  await service.close();
  service = undefined;

  await start();
  await initialize('custom');
  await run('custom', 'after-restart', ['explore', 'general', 'reviewer']);
  await service.close();
  service = undefined;

  const leadUrl = 'http://127.0.0.1:12345/agentkit/models/routemind-role%3Alead/v1';
  await start(leadUrl);
  assert.equal((await initialize('routed', { childRoles: routeMindExecutor })).error, undefined);
  await run('routed', 'auto-turn', ['routemind-executor']);
  await service.close();
  service = undefined;

  await start();
  assert.equal((await initialize('routed')).error, undefined);
  await run('routed', 'fixed-turn', ['explore', 'general']);
  await service.close();
  service = undefined;

  await start(leadUrl);
  assert.equal((await initialize('routed', { childRoles: routeMindExecutor })).error, undefined);
  await run('routed', 'return-to-auto', ['routemind-executor']);
});

test('compaction uses its admitted provider and budget while task requests use the primary binding', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-summary-model-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace);
  mkdirSync(stateDir, { mode: 0o700 });
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const store = new SqliteRunStore(join(stateDir, 'runs.sqlite'));
  const requests = [];
  const summary = JSON.stringify({ objective: ['Continue setup'], constraints: [], completed: ['Read fixture'],
    pending: ['Finish task'], evidence: [], failures: [], artifacts: [], nextSteps: [] });
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'session', scope, runStore: store,
    model: { name: 'primary', baseUrl: 'https://primary.example.test/v1', contextWindow: 24000, maxOutputTokens: 2048,
      reasoningEffort: 'high', apiKey: async () => 'primary-fixture' },
    summaryModel: { name: 'summarizer', protocol: 'anthropic-messages', baseUrl: 'https://summary.example.test/v1',
      contextWindow: 128000, maxOutputTokens: 16000, apiKey: async () => 'summary-fixture' },
    summaryReasoningEffort: 'low',
    authorize: async () => assert.fail('History must never execute old tools'),
    fetchImpl: async (url, options) => {
      const payload = JSON.parse(options.body), headers = new Headers(options.headers);
      requests.push({ url: String(url), payload, authorization: headers.get('authorization'), key: headers.get('x-api-key') });
      if (payload.model === 'summarizer')
        return Response.json({ type: 'message', role: 'assistant', id: 'summary', model: 'summarizer',
          content: [{ type: 'text', text: summary }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 30 } });
      return Response.json({ id: 'primary', object: 'chat.completion', model: 'primary',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Task complete.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 4 } });
    } });
  t.after(async () => { await runtime.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const { identity, configuration } = runtime.prepareRun({ runId: 'summary-run', objective: 'Complete the fixture.' });
  const snapshot = initialSnapshot(identity, configuration, createHash('sha256').update(canonical(configuration)).digest('hex'));
  const oldContent = `FIRST_OBSERVATION\n${'discardable historical detail '.repeat(300)}\nLAST_OBSERVATION`;
  for (let index = 0; index < 24; index++) {
    const callId = `read-${index}`, name = 'read_workspace_file';
    snapshot.messages.push(
      { role: 'assistant', content: '', toolCalls: [{ callId, name, arguments: { path: `fixture-${index}.txt` } }] },
      { role: 'tool', callId, name, toolOutcome: 'ok', content: oldContent },
    );
  }
  store.create(configuration, snapshot);
  await runtime.run(identity.runId);
  const compacted = requests.find(request => request.payload.model === 'summarizer');
  const task = requests.find(request => request.payload.model === 'primary');
  assert.ok(compacted && task, requests.map(request => request.payload.model).join(','));
  assert.match(compacted.url, /^https:\/\/summary\.example\.test\/v1\/messages$/);
  assert.equal(compacted.key, 'summary-fixture');
  assert.equal(compacted.authorization, null);
  assert.equal(compacted.payload.max_tokens, 16000);
  assert.equal(compacted.payload.output_config.effort, 'low');
  const compactionInput = JSON.stringify(compacted.payload.messages);
  assert.match(compactionInput, /historical_tool_result_preview/);
  assert.match(compactionInput, /FIRST_OBSERVATION/);
  assert.match(compactionInput, /LAST_OBSERVATION/);
  assert.match(task.url, /^https:\/\/primary\.example\.test\/v1\/chat\/completions$/);
  assert.equal(task.authorization, 'Bearer primary-fixture');
  assert.equal(task.payload.reasoning_effort, 'high');
  assert.ok(task.payload.max_tokens <= 2048);
  assert.equal(store.load(scope, identity.runId).snapshot.messages.find(message => message.callId === 'read-0').content, oldContent);
});

test('explicit summary endpoint uses its own credential reference', () => {
  const primary = { AGENTKIT_ENGINE_MODEL_NAME: 'primary', AGENTKIT_ENGINE_MODEL_BASE_URL: 'https://primary.example.test/v1',
    AGENTKIT_ENGINE_MODEL_API_KEY_ENV: 'PRIMARY_KEY' };
  const args = ['--workspace', '.', '--state-dir', '.state'];
  assert.equal(engineStartupFromArgs(args, primary).summaryModel, undefined);
  const same = engineStartupFromArgs(args, { ...primary, AGENTKIT_ENGINE_SUMMARY_MODEL_NAME: 'summary' });
  assert.equal(same.summaryModel.apiKeyEnv, 'PRIMARY_KEY');
  const different = engineStartupFromArgs(args, { ...primary, AGENTKIT_ENGINE_SUMMARY_MODEL_NAME: 'summary',
    AGENTKIT_ENGINE_SUMMARY_MODEL_BASE_URL: 'https://summary.example.test/v1', AGENTKIT_ENGINE_SUMMARY_REASONING_EFFORT: 'low' });
  assert.equal(different.summaryModel.apiKeyEnv, 'AGENTKIT_ENGINE_SUMMARY_MODEL_API_KEY');
  assert.equal(different.summaryReasoningEffort, 'low');
});

test('request-assembly switches are off unless the engine is told their admitted value', () => {
  const primary = { AGENTKIT_ENGINE_MODEL_NAME: 'primary', AGENTKIT_ENGINE_MODEL_BASE_URL: 'https://primary.example.test/v1',
    AGENTKIT_ENGINE_MODEL_API_KEY_ENV: 'PRIMARY_KEY' };
  const args = ['--workspace', '.', '--state-dir', '.state'];
  const off = engineStartupFromArgs(args, primary);
  assert.equal(off.continuityFramePlacement, undefined);
  assert.equal(off.boundedRetirement, undefined);
  const on = engineStartupFromArgs(args, { ...primary, AGENTKIT_ENGINE_CONTINUITY_FRAME_PLACEMENT: 'after-history/v1',
    AGENTKIT_ENGINE_BOUNDED_RETIREMENT: 'keep-until-overflow/v1' });
  assert.equal(on.continuityFramePlacement, 'after-history/v1');
  assert.equal(on.boundedRetirement, 'keep-until-overflow/v1');
  assert.throws(() => engineStartupFromArgs(args, { ...primary, AGENTKIT_ENGINE_CONTINUITY_FRAME_PLACEMENT: 'elsewhere/v1' }),
    /AGENTKIT_ENGINE_CONTINUITY_FRAME_PLACEMENT must be after-history\/v1/);
  assert.throws(() => engineStartupFromArgs(args, { ...primary, AGENTKIT_ENGINE_BOUNDED_RETIREMENT: 'after-history/v1' }),
    /AGENTKIT_ENGINE_BOUNDED_RETIREMENT must be keep-until-overflow\/v1/);
});

test('new engine Runs freeze the default recent budget and use the bound route image accounting', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'native-context-retention-'));
  const workspaceRoot = join(root, 'workspace');
  mkdirSync(workspaceRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const official = { name: 'deepseek-flash', protocol: 'anthropic-messages', baseUrl: 'https://api.deepseek.com/anthropic',
    contextWindow: 1_000_000, images: true, apiKey: async () => 'fixture' };
  const relay = { ...official, baseUrl: 'https://model.example.test/anthropic', contextWindow: 128_000 };
  const prepare = async (sessionId, model, options = {}) => {
    const runtime = await createEngineRuntime({ scope, sessionId, workspaceRoot, stateDir: join(root, sessionId),
      model, authorize: async () => 'deny', ...options });
    try { return runtime.prepareRun({ runId: sessionId, objective: 'Inspect the workspace' }).configuration; }
    finally { await runtime.close(); }
  };
  const large = await prepare('large', official, { summaryModel: relay });
  assert.equal(large.contextPolicy.keepRecentTokens, 20_000);
  assert.equal(large.profile.maxTokensPerImage, 1024);
  assert.equal(large.contextPolicy.summaryProfile.maxTokensPerImage, 1372);
  const small = await prepare('small', relay, { summaryModel: official });
  assert.equal(small.contextPolicy.keepRecentTokens, 20_000);
  assert.equal(small.profile.maxTokensPerImage, 1372);
  assert.equal(small.contextPolicy.summaryProfile.maxTokensPerImage, 1024);
  const override = await prepare('override', { ...relay, maxTokensPerImage: 2048 }, { keepRecentTokens: 15_000 });
  assert.equal(override.contextPolicy.keepRecentTokens, 15_000);
  assert.equal(override.profile.maxTokensPerImage, 2048);
});

for (const [modelName, throttleSummary] of [['auto', false], ['auto', 'repeat'], ['auto', 'beyond-window'], ['glm-5.4', false]]) test(
  throttleSummary === 'beyond-window' ? 'RouteMind defers a summary whose Retry-After exceeds the repair window'
    : throttleSummary ? 'RouteMind defers a repeatedly throttled takeover summary and continues on the source endpoint'
    : modelName === 'auto' ? 'RouteMind compacts on the original endpoint before sending a compatible request to the incoming model'
    : 'a fixed model on the same proxy recovers from truncation without consulting RouteMind', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-route-compaction-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace);
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(workspace, 'notes.txt'), 'A recorded observation. '.repeat(50));
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const runId = 'route-compaction';
  let selections = 0, summaries = 0;
  const store = new SqliteRunStore(join(stateDir, 'runs.sqlite'));
  const baseUrl = 'http://127.0.0.1:12345/agentkit/models/routemind-balanced%3Astarflow%7Cep-balanced-test/v1';
  const requests = [];
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'session', scope, runStore: store,
    model: { name: modelName, baseUrl, compatibilityRule: 'kspmas-gateway', maxOutputTokens: 128, apiKey: async () => 'fixture' },
    authorize: async () => 'deny', routingAdvisor: { enabled: () => modelName !== 'auto',
      select: async () => { selections++; return null; } },
    routingTakeover: { async select(id, evidence) {
      selections++;
      assert.equal(modelName, 'auto');
      assert.equal(id, runId);
      if (evidence.pureCutoffsWithoutProgress < 2) return null;
      assert.equal(evidence.pureCutoffsWithoutProgress, 2);
      return { modelId: 'glm-5.3', profileId: 'glm-production', ...(throttleSummary ? { limits: {
        contextWindow: 128000, maxInputTokens: 80000, maxOutputTokens: 128,
        maxModelCalls: 6, firstActionMs: 1000, deliveryReserveMs: 2000,
      } } : {}) };
    } }, fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body);
      requests.push({ url, body, observedAt: Date.now() });
      let finish = 'stop', delta = { content: 'The verification task is finished.' }, reasoningTokens = 0;
      if (body.model === 'glm-5.3') {
        assert.match(url, /routemind-role%3Aglm-production\/v1\//);
        assert.notEqual(body.thinking?.type, 'disabled');
        assert.ok(body.messages.some(message => message.content?.includes('Observations retained across compaction.')));
        assert.ok(store.events(scope, runId).some(event => event.kind === 'routing.takeover_activated'));
      } else if (!body.tools?.length) {
        assert.equal(url, baseUrl + '/chat/completions');
        summaries++;
        if (throttleSummary) return Response.json({ error: { code: 'rate_limit_error', message: 'Fixture throttle' } },
          { status: 429, headers: { 'retry-after': throttleSummary === 'beyond-window' ? '60' : '1' } });
        delta = { content: JSON.stringify({ objective: ['Summarize notes'], constraints: [], completed: [], pending: [],
          evidence: ['Observations retained across compaction.'], failures: [], artifacts: [], nextSteps: [] }) };
      } else if (requests.length <= 2) {
        finish = 'tool_calls';
        delta = { ...(throttleSummary ? { content: 'Read the file before interpreting the recorded observation. '.repeat(18) } : {}),
          tool_calls: [{ index: 0, id: 'read-' + requests.length, type: 'function',
          function: { name: 'read_workspace_file', arguments: JSON.stringify({ path: 'notes.txt' }) } }] };
      } else if (modelName === 'auto' && !throttleSummary || requests.length <= 4) {
        finish = 'length';
        reasoningTokens = 128;
        delta = { reasoning_content: 'Working through the requested reasoning.' };
      }
      const frame = { id: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }],
        usage: { prompt_tokens: 100, completion_tokens: reasoningTokens || 10,
          completion_tokens_details: { reasoning_tokens: reasoningTokens } } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  runtime.start({ runId, objective: 'Read the recorded observations and report a summary.',
    ...(throttleSummary === 'beyond-window' ? { executionPolicy: {
      contract: 'agentkit.engine-execution-policy/v1', strategy: 'direct', maxWallMs: 30_000, maxToolCalls: null, maxModelCalls: null,
    } } : {}) });
  assert.equal(runtime.load(runId).configuration.profile.scopedDraftActionPolicy,
    modelName === 'auto' ? 'required-tool/v1' : undefined);
  const snapshot = await runtime.run(runId);
  assert.equal(snapshot.phase, throttleSummary === 'beyond-window' ? 'paused' : 'completed',
    JSON.stringify({ reason: snapshot.reason, requests: requests.map(({body}) => ({ model:body.model, tools: body.tools?.length, messages: body.messages.length })), events: store.events(scope, runId).map(event => [event.kind, event.payload.reason]) }));
  if (modelName !== 'auto') {
    assert.ok(requests.length >= 5);
    assert.ok(requests.every(({url, body}) => body.model === modelName && url === baseUrl + '/chat/completions'));
    assert.ok(!snapshot.executionRoutingTakeover?.active);
    assert.equal(selections, 0);
    return;
  }
  if (throttleSummary) {
    const events = store.events(scope, runId);
    const deferrals = events.filter(event => event.kind === 'routing.takeover_deferred' && event.payload.reason === 'summary_rate_limited');
    assert.equal(deferrals.length, 1);
    const expectedAttempts = throttleSummary === 'beyond-window' ? 1 : 2;
    assert.equal(deferrals[0].payload.attempt, expectedAttempts);
    assert.equal(summaries, expectedAttempts);
    assert.ok(requests.every(({ url }) => url === baseUrl + '/chat/completions'));
    if (throttleSummary === 'beyond-window') {
      assert.equal(snapshot.reason, 'provider_unavailable');
      assert.equal(snapshot.providerRetryNotBefore, deferrals[0].payload.retryAt);
      assert.ok(!requests.at(-1).body.tools?.length);
    } else assert.ok(requests.at(-1).observedAt >= deferrals[0].payload.retryAt);
    assert.equal(events.filter(event => event.kind === 'tool.completed' && event.payload.name === 'read_workspace_file').length, 2);
    assert.equal(snapshot.executionRoutingTakeover.active, undefined);
    assert.equal(snapshot.executionRoutingTakeover.pending, undefined);
    return;
  }
  assert.equal(snapshot.executionRoutingTakeover.active.modelId, 'glm-5.3');
  const target = requests.findIndex(row => row.body.model === 'glm-5.3');
  assert.ok(target > 4);
  assert.ok(requests.slice(0, target).some(row => !row.body.tools?.length));
});

// One stall, run with the Host's RouteMind service off and then on. Off, the
// engine keeps the source endpoint for the whole run and asks for nothing.
for (const routeEnabled of [false, true]) test(routeEnabled
  ? 'control for the disabled RouteMind service: the same stall takes over once the Host enables it'
  : 'RouteMind Auto recovers from truncation without asking for a takeover while the Host keeps its RouteMind service off',
async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-route-disabled-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace);
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(workspace, 'notes.txt'), 'A recorded observation. '.repeat(50));
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const runId = 'route-disabled';
  let selections = 0;
  const store = new SqliteRunStore(join(stateDir, 'runs.sqlite'));
  const baseUrl = 'http://127.0.0.1:12345/agentkit/models/routemind-balanced%3Astarflow%7Cep-balanced-test/v1';
  const requests = [];
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'session', scope, runStore: store,
    model: { name: 'auto', baseUrl, compatibilityRule: 'kspmas-gateway', maxOutputTokens: 128, apiKey: async () => 'fixture' },
    authorize: async () => 'deny',
    routingAdvisor: { enabled: () => routeEnabled, select: async () => { selections++; return null; } },
    routingTakeover: { enabled: () => routeEnabled, async select(id, evidence) {
      selections++;
      return evidence.pureCutoffsWithoutProgress < 2 ? null : { modelId: 'glm-5.3', profileId: 'glm-production' };
    } },
    fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body);
      requests.push({ url, body });
      let finish = 'stop', delta = { content: 'The verification task is finished.' }, reasoningTokens = 0;
      if (body.model === 'glm-5.3') {
        assert.match(url, /routemind-role%3Aglm-production\/v1\//);
      } else if (!body.tools?.length) {
        // The compaction that precedes a takeover summarizes on the source endpoint.
        delta = { content: JSON.stringify({ objective: ['Summarize notes'], constraints: [], completed: [], pending: [],
          evidence: ['Observations retained across compaction.'], failures: [], artifacts: [], nextSteps: [] }) };
      } else if (requests.length <= 2) {
        finish = 'tool_calls';
        delta = { tool_calls: [{ index: 0, id: 'read-' + requests.length, type: 'function',
          function: { name: 'read_workspace_file', arguments: JSON.stringify({ path: 'notes.txt' }) } }] };
      } else if (requests.length <= 4) {
        finish = 'length';
        reasoningTokens = 128;
        delta = { reasoning_content: 'Working through the requested reasoning.' };
      }
      const frame = { id: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }],
        usage: { prompt_tokens: 100, completion_tokens: reasoningTokens || 10,
          completion_tokens_details: { reasoning_tokens: reasoningTokens } } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  runtime.start({ runId, objective: 'Read the recorded observations and report a summary.' });
  const snapshot = await runtime.run(runId);
  const events = store.events(scope, runId);
  // The rest of the Auto policy does not depend on the RouteMind service.
  assert.equal(runtime.load(runId).configuration.profile.scopedDraftActionPolicy, 'required-tool/v1');
  assert.equal(events.filter(event => event.kind === 'tool.completed' && event.payload.name === 'read_workspace_file').length, 2);
  if (routeEnabled) {
    assert.equal(snapshot.executionRoutingTakeover?.active.modelId, 'glm-5.3');
    assert.ok(selections >= 1);
    return;
  }
  assert.equal(snapshot.phase, 'completed', JSON.stringify({ reason: snapshot.reason, requests: requests.length }));
  assert.equal(selections, 0);
  assert.deepEqual(events.filter(event => event.kind.startsWith('routing.')), []);
  assert.equal(snapshot.executionRoutingTakeover, undefined);
  assert.ok(requests.every(({ url, body }) => body.model === 'auto' && url === baseUrl + '/chat/completions'));
});

for (const scenario of [20_000, 22_000, 100_000, 120_000, 'declared-scope-list']) test(`RouteMind executor failure resolves before acceptance (${scenario})`, {
  skip: !['darwin', 'linux'].includes(process.platform),
}, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-lead-repair-'));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace); mkdirSync(stateDir, { mode: 0o700 });
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const store = new SqliteRunStore(join(stateDir, 'runs.sqlite'));
  const command = 'node --test smoke.test.cjs';
  writeFileSync(join(workspace, 'smoke.test.cjs'),
    "require('node:test')('uses repaired result', () => require('node:assert/strict').equal(require('./solution.cjs'), 42));");
  writeFileSync(join(workspace, 'solution.cjs'), 'module.exports = 41;');
  const declaredScopeList = scenario === 'declared-scope-list';
  const remaining = declaredScopeList ? 120_000 : scenario;
  const plansAfterRead = scenario === 120_000;
  const fallbackAfterFailedRead = remaining === 22_000;
  const role = plansAfterRead || fallbackAfterFailedRead || declaredScopeList ? 'routemind-executor' : 'executor';
  const delegationBrief = 'Replace the exported 41 with 42, using the approved test to verify.';
  let models = 0, childCalls = 0, checks = 0;
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'session', scope, runStore: store,
    model: { name: 'glm-5.4', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:12345/agentkit/models/routemind-role%3Alead/v1',
      apiKey: async () => 'fixture-key' }, authorize: async () => assert.fail('Normal durable approvals must stay in the ledger'),
    defaultChildRoles: true,
    subAgents: [{ name: role, instructions: 'Repair the fixture.', tools: ['read_workspace_file', 'write_workspace_file'],
      modelProfileId: 'routemind-role:executor|glm-5.3-flash', maxTurns: 4 }],
    async fetchImpl(url, options) {
      if (url.includes('%3Aexecutor/')) {
        childCalls++;
        if (plansAfterRead) assert.ok(JSON.parse(options.body).messages.some(message => String(message.content).includes(delegationBrief)));
        return Response.json({ error: { message: 'Fixture provider HTTP 400' } }, { status: 400 });
      }
      const request = JSON.parse(options.body);
      const step = ++models;
      const action = step - Number(plansAfterRead);
      const [name, args] = declaredScopeList && step === 1 ? ['list_workspace_files', {}]
        : fallbackAfterFailedRead && step === 1 ? ['read_workspace_file', { path: 'missing.cjs' }]
        : action === 0 ? ['read_workspace_file', { path: 'solution.cjs' }]
        : action === 1 ? ['native_delegate', { role, task: delegationBrief }]
        : action === 2 ? ['read_workspace_file', { path: 'solution.cjs' }]
        : action === 3 && plansAfterRead ? ['run_command', { command: 'node diagnostic.cjs' }]
        : action === (plansAfterRead ? 4 : 3) ? ['write_workspace_file', { path: 'solution.cjs', content: 'module.exports = 42;', overwrite: true }]
        : ['run_command', { command }];
      assert.ok(action <= (plansAfterRead ? 5 : 4));
      if (plansAfterRead && action === 1) {
        assert.ok(request.messages.some(message => message.role === 'tool' && String(message.content).includes('module.exports = 41;')));
        assert.deepEqual(request.tools.map(tool => tool.function.name), ['native_delegate']);
        assert.equal(request.tool_choice, 'required');
      }
      if (plansAfterRead && action === 4) {
        const last = request.messages.findLast(message => message.role === 'tool');
        const failure = JSON.parse(last.content);
        assert.equal(failure.code, 'routemind_lead_repair_scope');
        assert.equal(failure.acceptanceCommand, command);
        assert.equal(failure.executed, false);
      }
      if (action > 1) {
        assert.ok(request.messages.some(message => String(message.content).includes('reassigned the current implementation')));
        const shell = request.tools.find(tool => tool.function.name === 'run_command');
        assert.deepEqual(shell.function.parameters.properties.command.enum, [command]);
        assert.deepEqual(Object.keys(shell.function.parameters.properties), ['command']);
      }
      const delta = { tool_calls: [{ index: 0, id: 'fixture-' + step, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] };
      const frame = { id: 'fixture-' + step, choices: [{ index: 0, delta, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    async callHostVerification(input) {
      const receipt = input.evidence.calls.find(observation => observation.call.arguments.command === command
        && observation.content.evidence_incomplete === false && observation.content.exit_code === 0);
      if (receipt) checks++;
      return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
        status: receipt ? 'passed' : 'blocked', reason: receipt ? 'acceptance_command_passed' : 'acceptance_command_not_observed',
        safeSummary: receipt ? 'Passed' : 'Missing receipt', evidenceRefs: receipt ? [receipt.eventId] : [] };
    } });
  t.after(async () => { await runtime.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const scopeLine = declaredScopeList ? '\nOnly edit solution.cjs' : '';
  runtime.start({ runId: 'lead', objective: 'Fix the exported number.' + scopeLine + '\nDelivery: workspace and acceptance receipt\nAcceptance command: `' + command + '`',
    durableApprovals: true, hostVerification: { contract: ENGINE_VERIFICATION, verifierRef: 'engine.workspace-command-receipt',
      verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64), evidenceTools: [], contextSourceId: null },
    executionPolicy: { contract: ENGINE_EXECUTION_POLICY, strategy: 'direct', maxWallMs: remaining,
      maxModelCalls: null, maxToolCalls: null } });
  let result = await runtime.run('lead');
  if (remaining < 25_000) {
    assert.equal(result.phase, 'paused');
    assert.equal(result.reason, 'routemind_child_patch_unavailable');
    assert.equal(models, 1);
    assert.equal(checks, 0);
  } else {
    for (const expected of ['write_workspace_file', 'run_command']) {
      assert.equal(result.phase, 'awaiting_interaction', result.reason);
      assert.equal(result.pendingTools[0].name, expected);
      runtime.submit('lead', { commandId: 'approve-' + expected, kind: 'submit_interaction', payload: {
        interactionId: result.pendingInteraction.interactionId, decision: 'allow',
      } });
      result = await runtime.run('lead');
    }
    assert.equal(result.outcome, 'verified', result.verification?.reason ?? result.reason);
    assert.equal(checks, 1);
    assert.equal(readFileSync(join(workspace, 'solution.cjs'), 'utf8'), 'module.exports = 42;');
  }
  assert.equal(childCalls, 1);
  const events = store.events(scope, 'lead');
  assert.equal(events.filter(event => event.kind === 'routing.executor_scheduled').length,
    Number(fallbackAfterFailedRead || declaredScopeList));
  assert.equal(events.filter(event => event.kind === 'routing.lead_repair_admitted').length, Number(remaining >= 25_000));
  assert.equal(events.filter(event => event.kind === 'tool.completed' && event.payload.name === 'run_command' && event.payload.status === 'ok').length, Number(remaining >= 25_000));
});

test('only an eligible repair retry on the RouteMind balanced endpoint turns off thinking', async () => {
  const { projectBalancedActionRecovery } = await import('../src/native/engine-runtime.mjs');
  const base = 'http://127.0.0.1:1234/agentkit/models/';
  const model = { name: 'auto', baseUrl: base + 'routemind-balanced%3Afirst%7Cep-first/v1' };
  const request = { reasoningActionRecovery: true, reasoningCutoffRetry: true, profile: { reasoningEffort: 'low', maxOutputTokens: 8192 } };
  assert.deepEqual(projectBalancedActionRecovery(request, model).profile, { thinkingMode: 'disabled', maxOutputTokens: 8192 });
  const advised = { ...request, reasoningCutoffRetry: undefined, advisedRepairRetry: true };
  assert.deepEqual(projectBalancedActionRecovery(advised, model).profile, { thinkingMode: 'disabled', maxOutputTokens: 8192 });
  for (const destination of [{ ...model, name: 'glm-5.4' }, { ...model, baseUrl: base + 'bound/v1' }]) {
    assert.equal(projectBalancedActionRecovery(request, destination), request);
    assert.equal(projectBalancedActionRecovery(advised, destination), advised);
  }
  for (const other of [{ ...request, reasoningCutoffRetry: undefined },
    { ...request, routingModel: { modelId: 'glm-5.4', profileId: 'glm' } },
    { ...request, profile: { ...request.profile, thinkingMode: 'enabled' } }]) {
    assert.equal(projectBalancedActionRecovery(other, model), other);
  }
});

test('only an Auto binding on the Studio RouteMind gateway admits routing callbacks', async () => {
  const { studioRouteMindAuto } = await import('../src/native/engine-runtime.mjs');
  const bound = 'http://127.0.0.1:1234/agentkit/models/bound/v1';
  assert.equal(studioRouteMindAuto({ name: 'auto', baseUrl: bound }), true);
  for (const name of ['glm-5.4', 'kimi-k3.1-pro-highspeed', 'deepseek-flash', 'custom-model']) {
    assert.equal(studioRouteMindAuto({ name, baseUrl: bound }), false);
  }
  assert.equal(studioRouteMindAuto({ name: 'auto', baseUrl: 'https://example.test/v1' }), false);
  assert.equal(studioRouteMindAuto({ name: 'auto', baseUrl: bound, protocol: 'anthropic-messages' }), false);
});

for (const [passes, longResult, childFails, wrongCwd, cutoffSource, cutoffRepair, reviewRead, secondCutoff, baselinePassing, largePatch, initialEvidence, duplicateDelegate] of [
  [false, false, false, false], [true, false, false, false], [true, true, false, false],
  [false, false, true, false], [false, false, 'outsideScope', false], [true, false, false, true],
  [true, false, false, false, 'solution.cjs'], [true, false, false, false, 'smoke.test.cjs'],
  [true, false, false, false, 'solution.cjs', true],
  [true, false, false, false, undefined, undefined, true],
  [true, false, false, false, 'solution.cjs', false, false, true],
  [true, false, false, false, 'solution.cjs', false, false, 'rejected'],
  [true, false, false, false, 'solution.cjs', false, false, false, true],
  [true, false, false, false, undefined, false, false, false, false, true],
  [false, false, true, false, undefined, false, false, false, false, true],
  [true, false, false, false, undefined, false, false, false, false, true, true],
  [true, false, false, false, undefined, false, false, false, true, false, true],
  [true, false, false, false, undefined, false, false, false, false, false, 'reused'],
  [true, false, false, false, undefined, false, false, false, false, false, false, true],
  [true, false, false, false, 'solution.cjs', false, false, false, false, false, 'early-accepted'],
  [true, false, false, false, 'solution.cjs', false, false, false, false, false, 'early-rejected'],
  [true, false, false, false, 'solution.cjs', false, false, false, false, false, 'early-ignored'],
  [true, false, false, false, undefined, false, false, false, false, false, 'headers-timeout'],
  [true, false, false, false, undefined, false, false, false, false, false, 'draft-resume'],
  [false, false, true, false, undefined, false, false, false, false, false, 'baseline-rejected'],
  [false, false, true, false, undefined, false, false, false, true, false, 'baseline-rejected'],
])
test(`a settled executor patch is checked before the next lead request (passes=${passes}, longResult=${longResult}, childFails=${childFails}, wrongCwd=${wrongCwd}, cutoffSource=${cutoffSource}, cutoffRepair=${cutoffRepair}, reviewRead=${reviewRead}, secondCutoff=${secondCutoff}, baselinePassing=${baselinePassing}, largePatch=${largePatch}, initialEvidence=${initialEvidence}, duplicateDelegate=${duplicateDelegate})`, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-patch-check-')));
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  mkdirSync(workspace); mkdirSync(stateDir, { mode: 0o700 });
  const command = 'node --test smoke.test.cjs';
  const source = n => (largePatch ? '// stable source padding\n'.repeat(720)
    + ('// changed block value ' + n + '\n').repeat(220) : '') + 'module.exports = ' + n + ';';
  writeFileSync(join(workspace, 'solution.cjs'), source(1));
  writeFileSync(join(workspace, 'smoke.test.cjs'), baselinePassing
    ? "require('node:assert/strict').ok([1,42].includes(require('./solution.cjs')));"
    : "require('node:assert/strict').equal(require('./solution.cjs'),42);");
  if (wrongCwd) {
    mkdirSync(join(workspace, 'nested'));
    writeFileSync(join(workspace, 'nested', 'smoke.test.cjs'), 'process.exit(0);');
  }
  const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
  const outsideScope = childFails === 'outsideScope';
  const earlyAction = typeof initialEvidence === 'string' && initialEvidence.startsWith('early-');
  const stalledHeaders = initialEvidence === 'headers-timeout';
  const retryDraft = initialEvidence === 'draft-resume';
  const failedBeforePatch = initialEvidence === 'baseline-rejected';
  function reasoningCutoff() {
    const frame = { id: 'child-cutoff', choices: [{ index: 0, delta: { reasoning_content: 'Analysis' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 128, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } } };
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }
  let childRunId, parentCalls = 0, childCalls = 0;
  let review, trimmedNarrative, patchPages = '';
  const write = n => ['write_workspace_file', { path: 'solution.cjs', content: source(n), overwrite: true }];
  const runtime = await createEngineRuntime({ workspaceRoot: workspace, stateDir, sessionId: 'session', scope,
    model: { name: 'glm-5.4', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:12345/agentkit/models/routemind-role%3Alead/v1',
      ...(cutoffSource ? { maxOutputTokens: 8192 } : {}), apiKey: async () => 'fixture' },
    authorize: async () => assert.fail('approval must be durable'), defaultChildRoles: true,
    subAgents: [{ name: 'routemind-executor', instructions: 'Implement the change.',
      tools: ['read_workspace_file', 'write_workspace_file', 'run_command', ...(cutoffSource ? ['edit_workspace_file'] : [])],
      modelProfileId: 'routemind-role:executor|executor-model', maxTurns: wrongCwd || cutoffSource || outsideScope ? 6 : 4,
      ...(stalledHeaders ? { timeoutSeconds: 12 } : {}),
      ...(longResult ? { outputSchema: { type: 'object' } } : {}) }],
    async fetchImpl(url, options) {
      const child = url.includes('%3Aexecutor/');
      let action;
      if (child) {
        childCalls++;
        if (childCalls === 1) {
          const messages = JSON.parse(options.body).messages;
          assert.equal(messages.some(message => ['system', 'developer'].includes(message.role)
            && message.content?.includes?.('The host runs the declared acceptance check after each scoped edit.')), Boolean(initialEvidence));
        }
        if (initialEvidence) {
          const request = JSON.parse(options.body);
          if (childCalls === 1) {
            assert.ok(request.messages.some(message => {
              if (message.role !== 'tool') return false;
              const receipt = JSON.parse(message.content);
              return receipt.path === 'solution.cjs' && receipt.partial === false && receipt.content === source(1);
            }));
            assert.ok(request.messages.some(message => message.content?.includes?.(baselinePassing
              ? 'executor_workspace_baseline_passed_without_patch' : '1 !== 42')));
            if (failedBeforePatch)
              return Response.json({ error: { message: 'Fixture provider rejected the first edit request.' } }, { status: 400 });
            if (stalledHeaders) return new Promise((_, reject) => {
              options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            });
            if (earlyAction) return reasoningCutoff();
            action = initialEvidence === 'reused' ? ['run_command', { command }] : write(retryDraft ? 2 : 42);
          } else if (earlyAction) {
            assert.ok(childCalls === 2 || childCalls === 3 && initialEvidence !== 'early-accepted');
            assert.equal(request.max_tokens ?? request.max_completion_tokens, 8192);
            assert.deepEqual(request.tools.map(tool => tool.function.name), ['edit_workspace_file']);
            assert.deepEqual(request.thinking, childCalls === 2 ? { type: 'disabled' } : undefined);
            assert.equal(request.tool_choice, childCalls === 3 && initialEvidence === 'early-rejected' ? 'auto' : 'required');
            if (childCalls === 2 && initialEvidence === 'early-ignored') return reasoningCutoff();
            if (childCalls === 2 && initialEvidence === 'early-rejected')
              return Response.json({ error: { message: 'Fixture gateway rejected the switch.' } }, { status: 400 });
            action = ['edit_workspace_file', { path: 'solution.cjs', old_text: source(1), new_text: source(42) }];
          } else if (stalledHeaders) {
            assert.equal(childCalls, 2);
            assert.ok(request.messages.some(message => message.content?.includes?.('1 !== 42')));
            action = write(42);
          } else if (retryDraft) {
            assert.ok(request.messages.some(message => message.content?.includes?.('2 !== 42')));
            if (childCalls === 2) return Response.json({ error: { message: 'Provider rejected the first executor repair.' } }, { status: 400 });
            if (childCalls === 3) {
              assert.ok(request.messages.some(message => {
                if (message.role !== 'tool') return false;
                const receipt = JSON.parse(message.content);
                return receipt.path === 'solution.cjs' && receipt.partial === false && receipt.content === source(2);
              }));
              action = ['run_command', { command: 'node diagnostic.cjs' }];
            } else {
              assert.equal(childCalls, 4);
              const feedback = request.messages.findIndex(message => message.content?.includes?.(
                'The isolated executor cannot run that diagnostic command.'));
              assert.ok(feedback >= 3);
              const [issued, denied, read] = request.messages.slice(feedback - 3, feedback);
              assert.deepEqual(issued.tool_calls.map(call => call.function.name), ['run_command', 'read_workspace_file']);
              assert.deepEqual([denied.tool_call_id, read.tool_call_id], issued.tool_calls.map(call => call.id));
              assert.equal(JSON.parse(read.content).path, 'solution.cjs');
              assert.ok(!request.tools.some(tool => tool.function.name === 'run_command'));
              action = write(42);
            }
          } else {
            assert.equal(initialEvidence, 'reused');
            assert.equal(childCalls, 2);
            assert.ok(request.messages.some(message => message.content?.includes?.('workspace_acceptance_receipt_reused')));
            action = write(42);
          }
        } else if (childCalls === 1) action = ['read_workspace_file', { path: cutoffSource ?? 'solution.cjs',
          ...(largePatch ? { max_chars: 60_000, include_line_numbers: false } : {}) }];
        else if (outsideScope) {
          action = [write(42), ['write_workspace_file', { path: 'extra.txt', content: 'outside scope' }],
            ['run_command', { command }], ['run_command', { command }]][childCalls - 2];
          if (childCalls === 6) {
            const request = JSON.parse(options.body);
            assert.ok(request.messages.some(message => message.content?.includes?.('workspace_acceptance_receipt_reused')));
            assert.ok(request.messages.some(message => message.content?.includes?.('executor_workspace_patch_outside_review_scope')));
          }
        }
        else if (cutoffSource && (childCalls === 2 || secondCutoff && childCalls === 3)) {
          const request = JSON.parse(options.body);
          assert.equal(request.thinking, undefined);
          if (childCalls === 3) {
            assert.deepEqual(request.tools.map(tool => tool.function.name), ['edit_workspace_file']);
            assert.ok(request.messages.some(message => message.content?.includes?.('1 !== 42')));
          }
          return reasoningCutoff();
        } else if (cutoffSource && childCalls === (secondCutoff ? 4 : 3) || secondCutoff === 'rejected' && childCalls === 5) {
          const request = JSON.parse(options.body);
          assert.equal(request.max_tokens ?? request.max_completion_tokens, 8192);
          const restored = secondCutoff === 'rejected' && childCalls === 5;
          assert.deepEqual(request.thinking, secondCutoff && !restored ? { type: 'disabled' } : undefined);
          assert.ok(request.messages.some(message => message.content?.includes?.(baselinePassing
            ? 'executor_workspace_baseline_passed_without_patch' : '1 !== 42')));
          if (cutoffSource === 'solution.cjs') {
            assert.equal(request.tool_choice, restored ? 'auto' : 'required');
            assert.deepEqual(request.tools.map(tool => tool.function.name), ['edit_workspace_file']);
            assert.deepEqual(request.tools[0].function.parameters.properties.path.enum, ['solution.cjs']);
          } else {
            assert.equal(request.tool_choice, 'auto');
            assert.ok(request.tools.some(tool => tool.function.name === 'read_workspace_file'));
          }
          if (secondCutoff === 'rejected' && !restored) return Response.json({ error: { message: 'Fixture gateway rejected the switch.' } }, { status: 400 });
          action = cutoffSource === 'solution.cjs'
            ? ['edit_workspace_file', { path: 'solution.cjs', old_text: 'module.exports = 1;',
                new_text: cutoffRepair ? 'module.exports = 2;' : 'module.exports = 42;' }]
            : ['read_workspace_file', { path: 'solution.cjs' }];
        } else if (cutoffRepair && childCalls === 4) {
          const request = JSON.parse(options.body);
          assert.ok(request.messages.some(message => message.content?.includes?.('2 !== 42')));
          action = ['edit_workspace_file', { path: 'solution.cjs', old_text: 'module.exports = 2;', new_text: 'module.exports = 42;' }];
        } else if (cutoffSource === 'smoke.test.cjs' && childCalls === 4)
          action = ['edit_workspace_file', { path: 'solution.cjs', old_text: 'module.exports = 1;', new_text: 'module.exports = 42;' }];
        else if (childCalls === 2) action = write(passes ? 42 : 2);
        else if (childCalls === 3) action = ['run_command', { command, ...(wrongCwd ? { cwd: 'nested' } : {}) }];
        else if (wrongCwd && childCalls === 4) action = ['run_command', { command }];
        else if (longResult) action = ['submit_final_output', { output: { summary: 'Patch available. '.repeat(600) } }];
        else if (passes) assert.fail('A passing isolated revision does not require a final model call.');
        else if (childFails) return Response.json({ error: { message: 'Fixture provider rejected final reply.' } }, { status: 400 });
      } else {
        const request = JSON.parse(options.body);
        if (parentCalls === 1) {
          assert.equal(readFileSync(join(workspace, 'solution.cjs'), 'utf8'), source(1));
          const result = request.messages.findLast(message => message.role === 'user'
            && typeof message.content === 'string' && message.content.includes('"source":"child_result"'));
          const observation = JSON.parse(result.content);
          const delegate = JSON.parse(observation.result);
          assert.equal(observation.childRunId, childRunId);
          assert.equal(observation.parentAcceptance, 'not_evaluated');
          if (outsideScope) {
            assert.equal(delegate.status, 'completed');
            assert.equal(delegate.outcome, 'blocked');
            assert.equal(delegate.workspace_review, undefined);
          } else if (childFails) assert.equal(delegate.status, 'failed');
          if (passes && !longResult) assert.equal(delegate.outcome, 'verified');
          if (failedBeforePatch && !baselinePassing) {
            const baseline = delegate.workspace_baseline;
            assert.equal(baseline.path, 'solution.cjs');
            assert.equal(baseline.child_check.command, command);
            assert.equal(baseline.child_check.exit_code, 1);
            assert.deepEqual(baseline.child_check.numeric_mismatches, ['1 !== 42']);
            assert.equal(baseline.child_check.workspace_revision, runtime.load('parent').snapshot.workspaceRevision);
            assert.equal(baseline.diff, undefined);
            assert.equal(delegate.workspace_review, undefined);
          } else assert.equal(delegate.workspace_baseline, undefined);
          review = delegate.workspace_review;
          trimmedNarrative = delegate.result_truncated;
          const tools = request.tools.map(tool => tool.function.name);
          if (passes && review?.child_check?.exit_code === 0) {
            assert.deepEqual(tools, ['native_child_merge', 'read_workspace_file', ...(largePatch ? ['native_child_result'] : [])]);
            assert.equal(request.tool_choice, 'auto');
          } else {
            assert.ok(tools.includes('edit_workspace_file'));
          }
        }
        if (reviewRead && parentCalls === 2)
          assert.ok(request.tools.some(tool => tool.function.name === 'list_workspace_files'));
        if (largePatch && parentCalls > 0
          && (parentCalls === 1 || patchPages.length < review.patch.total_chars)) {
          if (parentCalls > 1) {
            const message = request.messages.findLast(message => message.role === 'tool');
            const receipt = JSON.parse(message.content);
            const page = (receipt.content ?? receipt).workspace_patch;
            assert.equal(page.workspace_revision, review.child_check.workspace_revision);
            assert.equal(page.diff_digest, review.patch.diff_digest);
            assert.equal(page.offset_chars, patchPages.length);
            assert.equal(page.draft_only, passes ? undefined : true);
            patchPages += page.diff;
            assert.equal(page.next_offset_chars, patchPages.length);
          }
          action = patchPages.length < review.patch.total_chars
            ? ['native_child_result', { child_run_id: childRunId, offset_chars: patchPages.length }]
            : passes ? ['native_child_merge', { child_run_id: childRunId }]
              : ['read_workspace_file', { path: 'solution.cjs', max_chars: 60_000, include_line_numbers: false }];
          if (!passes && patchPages.length === review.patch.total_chars)
            assert.equal(readFileSync(join(workspace, 'solution.cjs'), 'utf8'), source(1));
          parentCalls++;
        } else if (largePatch && !passes && parentCalls > 0) {
          const index = parentCalls++ - Math.ceil(review.patch.total_chars / 4_000) - 2;
          action = [write(42), ['run_command', { command }]][index];
          assert.ok(action, 'The corrected parent revision should have passed its declared check.');
        } else {
          action = [['native_delegate', { role: 'routemind-executor', task: 'Fix the exported answer.' }],
            ...(reviewRead ? [['read_workspace_file', { path: 'smoke.test.cjs' }]] : []),
            ...(childFails ? [] : [['native_child_merge', { child_run_id: childRunId }]]),
            ...(!passes ? [['read_workspace_file', { path: 'solution.cjs' }], write(42), ['run_command', { command }]] : [])][parentCalls++];
          assert.ok(action, 'The parent check is verified before any extra model request.');
        }
      }
      const id = (child ? 'child-' : 'parent-') + (child ? childCalls : parentCalls);
      const delta = action ? { tool_calls: [{ index: 0, type: 'function', id,
        function: { name: action[0], arguments: JSON.stringify(action[1]) } }] } : {
          content: 'Patch available.' };
      if (duplicateDelegate && action?.[0] === 'native_delegate')
        delta.tool_calls.push({ ...delta.tool_calls[0], index: 1, id: id + '-duplicate' });
      if (retryDraft && child && childCalls === 3)
        delta.tool_calls.push({ index: 1, type: 'function', id: id + '-read',
          function: { name: 'read_workspace_file', arguments: JSON.stringify({ path: 'solution.cjs' }) } });
      const frame = { id, choices: [{ index: 0, delta, finish_reason: action ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
    async callHostVerification(input) {
      const receipt = input.evidence.calls.find(item => item.call.arguments.command === command
        && item.workspaceChangeObservation?.status === 'captured' && item.workspaceChangeObservation.revision === input.workspaceRevision
        && item.content.evidence_incomplete === false);
      const status = !receipt ? 'blocked' : receipt.content.exit_code === 0 ? 'passed' : 'failed';
      return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
        status, reason: receipt ? 'acceptance_command_' + status : 'acceptance_command_not_observed', safeSummary: status, evidenceRefs: receipt ? [receipt.eventId] : [] };
    } });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  const goal = initialEvidence ? 'Only modify solution.cjs.' : 'Fix solution.cjs.';
  runtime.start({ runId: 'parent', objective: goal + '\nDelivery: workspace and acceptance receipt\nAcceptance command: `' + command + '`',
    durableApprovals: true, hostVerification: { contract: ENGINE_VERIFICATION, verifierRef: 'engine.workspace-command-receipt',
      verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64), evidenceTools: [], contextSourceId: null } });
  let result = await runtime.run('parent');
  const approvals = [];
  while (result.phase === 'awaiting_interaction' && approvals.length < 8) {
    const approval = runtime.pendingApproval(result, runtime.load('parent').configuration);
    if (approval.childRunId) childRunId = approval.childRunId;
    approvals.push(approval.tool);
    const deniedDiagnostic = retryDraft && approval.tool === 'run_command' && approval.subject === 'node diagnostic.cjs';
    runtime.submit('parent', { commandId: 'approve-' + approvals.length, kind: 'submit_interaction',
      payload: { interactionId: approval.interactionId, decision: deniedDiagnostic ? 'deny' : 'allow' } });
    result = await runtime.run('parent');
  }
  assert.equal(result.outcome, 'verified', JSON.stringify({ reason: result.reason, phase: result.phase, approvals, parentCalls, childCalls,
    ...(retryDraft ? { routing: runtime.events('parent', 0).filter(event => event.kind.startsWith('routing.')
      || event.kind === 'tool.completed' || event.kind === 'effect.failure_observed')
      .map(event => [event.kind, event.payload.name, event.payload.status,
        event.payload.status === 'error' ? event.payload.content : null, event.payload.cause, event.payload.continuationOf]),
    childDelivery: result.messages.filter(message => message.kind === 'background_child_observation').map(message => JSON.parse(message.content)) } : {}) }));
  if (passes) {
    assert.ok(review);
    assert.equal(review.path, 'solution.cjs');
    if (largePatch) {
      assert.ok(review.patch.before_bytes > 16_384);
      assert.ok(review.patch.total_chars > 8_192);
      assert.equal(review.diff, undefined);
      assert.equal(patchPages.length, review.patch.total_chars);
    }
    assert.match(largePatch ? patchPages : review.diff, /-module\.exports = 1;[\s\S]*\+module\.exports = 42;/);
    assert.equal(review.child_check.command, command);
    assert.ok(review.child_check.workspace_revision);
    assert.equal(trimmedNarrative === true, longResult);
    assert.equal(childCalls, retryDraft ? 4 : earlyAction ? (initialEvidence === 'early-accepted' ? 2 : 3)
      : initialEvidence === 'reused' || stalledHeaders ? 2 : initialEvidence ? 1 : secondCutoff === 'rejected' ? 5
      : longResult || wrongCwd || cutoffRepair || secondCutoff || cutoffSource === 'smoke.test.cjs' ? 4 : 3);
  } else if (outsideScope) {
    assert.equal(childCalls, 6);
    assert.equal(existsSync(join(workspace, 'extra.txt')), false);
  } else if (failedBeforePatch) {
    assert.equal(childCalls, 1);
    assert.equal(review, undefined);
  } else {
    assert.equal(review.path, 'solution.cjs');
    assert.equal(review.draft_only, true);
    if (largePatch) {
      assert.equal(review.diff, undefined);
      assert.equal(patchPages.length, review.patch.total_chars);
    }
    assert.match(largePatch ? patchPages : review.diff, /-module\.exports = 1;[\s\S]*\+module\.exports = 2;/);
    assert.equal(review.child_check.command, command);
    assert.equal(review.child_check.exit_code, 1);
    assert.ok(review.child_check.workspace_revision);
    assert.ok(review.child_check.event_id);
    assert.deepEqual(review.child_check.numeric_mismatches, ['2 !== 42']);
    assert.match(review.instruction, /declared check failed on the isolated child revision/);
  }
  assert.deepEqual(approvals, retryDraft ? [
    'run_command', 'write_workspace_file', 'run_command', 'run_command', 'write_workspace_file', 'run_command', 'native_child_merge', 'run_command',
  ] : failedBeforePatch ? ['run_command', 'write_workspace_file', 'run_command']
    : [...(cutoffSource || initialEvidence ? ['run_command'] : []), cutoffSource ? 'edit_workspace_file' : 'write_workspace_file',
    ...(outsideScope ? ['write_workspace_file'] : []), 'run_command', ...(wrongCwd ? ['run_command'] : []),
    ...(cutoffRepair ? ['edit_workspace_file', 'run_command'] : []),
    ...(childFails ? [] : ['native_child_merge', ...(passes ? ['run_command'] : [])]),
    ...(!passes ? ['write_workspace_file', 'run_command'] : [])]);
  assert.equal(parentCalls, largePatch ? Math.ceil(review.patch.total_chars / 4_000) + (passes ? 2 : 4)
    : passes ? reviewRead ? 3 : 2 : childFails ? 4 : 5);
  assert.equal(readFileSync(join(workspace, 'solution.cjs'), 'utf8'), source(42));
  const events = runtime.events('parent', 0);
  if (retryDraft) {
    const childRuns = runtime.load('parent').snapshot.childRunIds;
    assert.equal(childRuns.length, 2);
    const resume = events.filter(event => event.kind === 'routing.executor_scheduled' && event.payload.continuationOf);
    assert.equal(resume.length, 1);
    assert.equal(resume[0].payload.continuationOf, childRuns[0]);
  }
  if (duplicateDelegate) {
    const delegated = events.filter(event => event.kind === 'tool.completed' && event.payload.name === 'native_delegate');
    assert.deepEqual(delegated.map(event => event.payload.content.status), ['started', 'already_delegated']);
    assert.ok(delegated.every(event => event.payload.content.child_run_id === childRunId));
    assert.deepEqual(runtime.load('parent').snapshot.childRunIds, [childRunId]);
  }
  assert.equal(events.filter(event => event.kind === 'routing.lead_repair_admitted').length, passes ? 0 : 1);
  if (!passes && !childFails) {
    assert.equal(events.find(event => event.kind === 'tool.completed' && event.payload.name === 'native_child_merge')
      ?.payload.content.error_code, 'child_merge_unavailable');
  }
  assert.deepEqual(events.filter(event => event.kind === 'tool.completed' && event.payload.name === 'run_command')
    .map(event => event.payload.content.exit_code), [0]);
  assert.equal((await runtime.run('parent')).outcome, 'verified');
  assert.equal(runtime.events('parent', 0).length, events.length);
});
