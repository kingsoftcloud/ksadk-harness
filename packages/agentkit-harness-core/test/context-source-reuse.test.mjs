import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, tool, digest, acceptance } from './fixtures.mjs';
import { canonical, artifactToolDefinitions, CAPTURED_SOURCE_MEDIA_TYPE, planNativeContext, validateContextMessages, projectSessionHistory } from '../dist/index.mjs';
import { sourceReuseProjector } from '../dist/context-source-reuse.mjs';
import { workspaceAcceptanceCallId } from '../dist/verification.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeKernel, MemoryRunStore, emptyUsage } from '../dist/index.mjs';
import { createNativeArtifactStore } from '../../agentkit-harness-node/src/native/artifact-store.mjs';

const policy={tokenizerId:'reuse-counter',tokenizerDigest:'reuse/v1',enabled:true,triggerRatio:.72,targetRatio:.45,summaryMaxTokens:80,
  maxCompactions:null,maxCompactionsWithoutProgress:4,minModelTurnsBetween:2,maxSummaryRetries:2,sourceReusePolicy:'captured-source/v1'};
function setup(){
  const read=tool({name:'read_workspace_file',contextRole:'workspace_read',sourceObservationPolicy:'workspace-source-model/v1',resultArchivePolicy:'archived-model-view/v5'});
  const {config,snapshot}=fixture({tools:[read,...artifactToolDefinitions()],artifactPolicy:'runtime-artifacts/v1',sourceReadPolicy:'studio-source-read/v1',contextPolicy:policy,
    profile:{profileId:'test',profileVersion:'1',providerFamily:'openai-chat',compatibilityDigest:'reuse/v1',contextWindow:128000,maxOutputTokens:1024}});
  const source='Actual source row.\n'.repeat(500),sourceDigest='sha256:'+digest(source),pairs=[];
  for(const id of ['first','duplicate','fresh']){
    const uri='artifact://scope/'+id,call={callId:id,name:read.name,arguments:{path:'source.txt'}};
    const content=canonical({status:'ok',artifact_uri:uri,artifact_state:'available',artifact_instruction:'Read granted artifact if needed.',
      content:{ok:true,path:'source.txt',content:source,start_line:1,end_line:500,line_count:500,total_lines:500,read_range:{start:1,end:500},partial:false,truncated:false}});
    pairs.push([{role:'assistant',content:'',toolCalls:[call]},{role:'tool',callId:id,name:read.name,content,toolOutcome:'ok'}]);
    snapshot.artifactRefs.push({uri,digest:sourceDigest,sizeBytes:source.length,mediaType:CAPTURED_SOURCE_MEDIA_TYPE,metadata:{policy:'runtime-artifacts/v1',toolName:read.name}});
  }
  snapshot.messages.push(...pairs.flat());return{config,snapshot,pairs};
}
const reused=messages=>messages.filter(message=>message.content.includes('historical_source_reused'));
test('only older duplicate text is folded; the first retained observation and entire fresh batch remain verbatim',()=>{
  const f=setup(),before=structuredClone(f.snapshot),view=sourceReuseProjector(f.snapshot,f.config,digest)(f.snapshot.messages);
  assert.equal(reused(view).length,1);assert.equal(view.at(-1).content,f.snapshot.messages.at(-1).content);
  assert.equal(view[2].content,f.snapshot.messages[2].content);
  const ref=JSON.parse(reused(view)[0].content);assert.equal(ref.retained_call_id,'first');assert.equal(ref.artifact_uri,'artifact://scope/duplicate');
  validateContextMessages(view);assert.deepEqual(f.snapshot,before);
});
for(const invalid of ['outcome','media','persistent','grant','digest','state','path','envelope','definition','disabled'])
  test(`unproven or different ${invalid} cannot fold a source observation`,()=>{
    const f=setup(),message=f.pairs[1][1];
    if(invalid==='outcome')delete message.toolOutcome;
    if(invalid==='media')message.media=[{type:'image_url',image_url:{url:'data:image/png;base64,AQ=='}}];
    if(invalid==='persistent')message.persistent=true;
    if(invalid==='grant')f.snapshot.artifactRefs.splice(1,1);
    if(invalid==='digest')f.snapshot.artifactRefs[1].digest='sha256:'+'b'.repeat(64);
    if(['state','path','envelope'].includes(invalid)){
      const content=JSON.parse(message.content);
      if(invalid==='state')content.artifact_state='unavailable';
      if(invalid==='path')content.content.path='other.txt';
      if(invalid==='envelope')content.content.partial=true;
      message.content=canonical(content);
    }
    if(invalid==='definition')f.config.tools[0].sourceObservationPolicy=undefined;
    if(invalid==='disabled')f.config.contextPolicy.enabled=false;
    assert.equal(reused(sourceReuseProjector(f.snapshot,f.config,digest)(f.snapshot.messages)).length,0);
  });
test('selection and earlier cleanup cannot remove the anchor or resurrect a cleared body',()=>{
  const f=setup(),project=sourceReuseProjector(f.snapshot,f.config,digest);
  const selected=[f.snapshot.messages[0],...f.pairs[1],...f.pairs[2]];
  assert.equal(reused(project(selected)).length,0,'The first actually retained body becomes the anchor');
  const cleared=structuredClone(f.snapshot.messages);cleared[2].content='{"type":"historical_tool_result_cleared"}';
  const view=project(cleared);assert.equal(reused(view).length,0);assert.equal(view[2].content,cleared[2].content);
});
test('only identical complete terminal command pages refer to an output already retained in the request', () => {
  const { config, snapshot } = setup();
  const name = 'read_command_output', task = 'a'.repeat(64);
  config.tools.push(tool({ name, recoveryPolicy: 'safe-read/v1' }));
  const output = {
    ok: true, task_id: task, status: 'failed', exit_code: 1, evidence_incomplete: false, output_may_be_truncated: false,
    stdout: 'failure details\n'.repeat(120), stderr: '', stdout_cursor: 1920, stderr_cursor: 0,
  };
  const pair = (callId, changes = {}, args = {}) => [
    { role: 'assistant', content: '', toolCalls: [{ callId, name, arguments: { task_id: task, ...args } }] },
    { role: 'tool', callId, name, toolOutcome: 'ok', content: canonical({ ...output, ...changes }) },
  ];
  const first = pair('first-page'), duplicate = pair('duplicate-page');
  const distinct = [
    ...pair('pending', { status: 'running' }), ...pair('still-pending', { status: 'running' }),
    ...pair('truncated', { output_may_be_truncated: true }), ...pair('still-truncated', { output_may_be_truncated: true }),
    ...pair('uncertain', { evidence_incomplete: true }), ...pair('still-uncertain', { evidence_incomplete: true }),
    ...pair('next-page', { stdout: 'A distinct page\n'.repeat(110), stdout_cursor: 3680 }, { stdout_cursor: 1920 }),
  ];
  snapshot.messages = [snapshot.messages[0], ...first, ...distinct, ...duplicate];
  const before = structuredClone(snapshot);
  const project = sourceReuseProjector(snapshot, config, digest);
  const view = project(snapshot.messages);
  assert.equal(view[2].content, first[1].content);
  assert.deepEqual(view.slice(3, -2), distinct);
  const reused = JSON.parse(view.at(-1).content);
  assert.equal(reused.type, 'terminal_command_output_reused');
  assert.equal(reused.retained_call_id, first[1].callId);
  assert.equal(reused.exit_code, 1);
  assert.equal(reused.stdout_cursor, output.stdout_cursor);
  assert.equal(project([snapshot.messages[0], ...duplicate]).at(-1).content, duplicate[1].content);
  assert.deepEqual(snapshot, before);
  validateContextMessages(view);
});
test('a current required workspace check supersedes old acceptance logs in the model view only', () => {
  const verifierRef = 'engine.workspace-command-receipt', command = 'npm test';
  const objective = 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9', artifactPolicy: 'runtime-artifacts/v1',
    sourceReadPolicy: 'studio-source-read/v1', contextPolicy: policy,
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'openai-chat', compatibilityDigest: 'reuse/v1' },
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      contextSourceId: null, evidenceTools: ['run_command'], workspaceScopePath: 'module.js' },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false }),
      tool({ name: 'read_command_output', recoveryPolicy: 'safe-read/v1' }), ...artifactToolDefinitions()],
  });
  Object.assign(snapshot, { goal: objective, workspaceRevision: 'newer', checkpointWorkspaceRevision: 'newer',
    workspaceDirtySinceCheckpoint: false, verification: { status: 'failed', workspaceDependency: 'required',
      contractRevision: config.contract.revision, workspaceRevision: 'newer',
      checks: [{ status: 'failed', repairable: true, verificationMethod: 'deterministic', verifierId: verifierRef, evidenceRefs: ['receipt'] }] } });
  const current = workspaceAcceptanceCallId(snapshot, command, digest);
  const pair = (callId, name, args, content) => [
    { role: 'assistant', content: '', toolCalls: [{ callId, name, arguments: args }] },
    { role: 'tool', callId, name, toolOutcome: 'ok', content: canonical(content) },
  ];
  const completed = (id, task, cmd = command, flags = {}) => pair(id, 'run_command', { command: cmd }, { command: cmd,
    task_id: task, backend: 'sandbox/local_process', status: 'failed', exit_code: 1, evidence_incomplete: false,
    ok: true, output_may_be_truncated: false, stdout: 'First assertion\n' + id.repeat(400),
    stderr: 'diagnostic tail', stdout_cursor: id.length * 400 + 16, stderr_cursor: 15, ...flags });
  const page = (id, task, flags = {}) => pair(id, 'read_command_output', { task_id: task }, {
    ok: true, task_id: task, status: 'failed', exit_code: 1, evidence_incomplete: false, output_may_be_truncated: false,
    stdout: id.repeat(400), stderr: 'diagnostic tail', stdout_cursor: id.length * 400, stderr_cursor: 15, ...flags,
  });
  const historical = page('historical-output', 'old-task'), pending = page('incomplete-page', 'old-task', { evidence_incomplete: true });
  const extra = page('unrelated-output', 'other-task'), reread = page('fresh-older-output', 'old-task');
  const recent = page('current-output', 'current-task');
  const check = { role: 'user', kind: 'verification_observation', content: 'The current workspace check failed at line 42.' };
  const oldCommand = completed('old-acceptance', 'old-task');
  const incompleteCommand = completed('incomplete-inline', 'incomplete-task', command, { output_may_be_truncated: true });
  const currentCommand = completed(current, 'current-task');
  snapshot.messages.push(...oldCommand, ...incompleteCommand, ...historical, ...pending,
    ...completed('unrelated-command', 'other-task', 'npm run lint'), ...extra,
    ...currentCommand, check, ...recent, ...reread);
  const before = structuredClone(snapshot);
  const project = sourceReuseProjector(snapshot, config, digest);
  const view = project(snapshot.messages);
  const get = (list, id) => list.find(message => message.callId === id);
  const replaced = JSON.parse(get(view, 'historical-output').content);
  assert.equal(replaced.type, 'earlier_acceptance_output');
  assert.equal(replaced.task_id, 'old-task');
  assert.match(replaced.tail, /diagnostic tail$/);
  assert.ok(get(view, 'historical-output').content.length < 1000);
  for (const [_, message] of [pending, extra, recent, reread]) assert.deepEqual(get(view, message.callId), message);
  assert.deepEqual(snapshot, before);
  validateContextMessages(view);
  const withoutCheck = snapshot.messages.filter(message => message !== check);
  assert.deepEqual(project(withoutCheck), withoutCheck);
  const withoutCurrent = snapshot.messages.filter(message => message.callId !== current && !message.toolCalls?.some(call => call.callId === current));
  assert.deepEqual(project(withoutCurrent), withoutCurrent);
  const stale = { ...snapshot, workspaceRevision: 'unverified' };
  assert.deepEqual(sourceReuseProjector(stale, config, digest)(snapshot.messages), snapshot.messages);
  assert.deepEqual(get(view, 'old-acceptance'), oldCommand[1]);

  const takeover = { ...snapshot, executionRoutingTakeover: { active: { budgetRunId: snapshot.runId } } };
  const cascadeProject = sourceReuseProjector(takeover, config, digest);
  const cascade = cascadeProject(snapshot.messages);
  const earlier = JSON.parse(get(cascade, 'old-acceptance').content);
  assert.equal(earlier.type, 'earlier_acceptance_output');
  assert.equal(earlier.task_id, 'old-task');
  assert.match(earlier.head, /^First assertion/);
  assert.match(earlier.tail, /diagnostic tail$/);
  for (const [_, message] of [incompleteCommand, currentCommand, recent, reread])
    assert.deepEqual(get(cascade, message.callId), message);
  assert.ok(cascade.includes(check));
  assert.deepEqual(cascadeProject(withoutCheck), withoutCheck);
  assert.deepEqual(cascadeProject(withoutCurrent), withoutCurrent);
  const returned = { ...snapshot, executionRoutingTakeover: { repairBudgetReturnAttempted: true } };
  assert.deepEqual(sourceReuseProjector(returned, config, digest)(snapshot.messages), cascade);
  assert.deepEqual(snapshot, before);
  validateContextMessages(cascade);
});
test('omitted historical bodies are not inspected by the per-view source index',()=>{
  const f=setup(),message=f.pairs[1][1],body=message.content;let visits=0;
  Object.defineProperty(message,'content',{get(){visits++;return body;},enumerable:true});
  const project=sourceReuseProjector(f.snapshot,f.config,digest);
  const selected=[f.snapshot.messages[0],...f.pairs[0],...f.pairs[2]];
  project(selected);project(selected);assert.equal(visits,0);
});
test('superseded scoped full-file writes keep their receipts in the journal and recent source in the request', async () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const objective = 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`';
  const name = 'write_workspace_file';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9', artifactPolicy: 'runtime-artifacts/v1',
    sourceReadPolicy: 'studio-source-read/v1', contextPolicy: policy,
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'openai-chat', compatibilityDigest: 'reuse/v1' },
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      contextSourceId: null, evidenceTools: ['run_command'], workspaceScopePath: 'module.js' },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false }),
      tool({ name, readOnly: false, concurrentSafe: false, hostApprovalRequired: true, approvalPolicy: 'durable-preflight/v1' }),
      tool({ name: 'read_workspace_file', contextRole: 'workspace_read' }), ...artifactToolDefinitions()],
  });
  Object.assign(snapshot, { goal: objective, workspaceRevision: 'checked', checkpointWorkspaceRevision: 'checked',
    workspaceObservationStatus: 'captured', workspaceDirtySinceCheckpoint: false,
    verification: { status: 'failed', workspaceDependency: 'required', contractRevision: config.contract.revision,
      workspaceRevision: 'checked', checks: [{ status: 'failed', repairable: true, verificationMethod: 'deterministic',
        verifierId: verifierRef, evidenceRefs: ['required-check'] }] } });
  const write = (callId, path = 'module.js', outcome = 'ok') => {
    const content = (callId + '\n').repeat(240);
    return [{ role: 'assistant', content: 'Decision ' + callId, toolCalls: [{ callId, name, arguments: { path, content } }] },
      { role: 'tool', name, callId, toolOutcome: outcome, content: canonical({ ok: outcome === 'ok', path, size: content.length }) }];
  };
  const first = write('superseded-1'), second = write('superseded-2'), recent = write('recent-version'), current = write('current-version');
  const rejected = write('rejected-write', 'module.js', 'error'), outside = write('different-file', 'other.js');
  const read = (callId, path = 'module.js') => [{ role: 'assistant', content: '', toolCalls: [
    { callId, name: 'read_workspace_file', arguments: { path, include_line_numbers: false } },
  ] }, { role: 'tool', name: 'read_workspace_file', callId, toolOutcome: 'ok', content: canonical({
    ok: true, path, content: callId.repeat(130), total_lines: 1, read_range: { start: 1, end: 1 }, partial: false, truncated: false,
  }) }];
  const oldSource = read('source-before-write'), currentSource = read('source-after-write'), support = read('support-source', 'other.js');
  const check = { role: 'user', kind: 'verification_observation', content: 'The current required check failed.' };
  const commandId = workspaceAcceptanceCallId(snapshot, 'npm test', digest);
  const receipt = { role: 'tool', name: 'run_command', callId: commandId, toolOutcome: 'ok', content: canonical({
    backend: 'sandbox/local_process', command: 'npm test', status: 'failed', task_id: 'current-check', exit_code: 1, evidence_incomplete: false,
  }) };
  snapshot.messages.push(...oldSource, ...support, ...first, ...second, ...outside, ...rejected, ...recent, ...current, ...currentSource,
    { role: 'assistant', content: '', toolCalls: [{ callId: commandId, name: 'run_command', arguments: { command: 'npm test' } }] }, receipt, check);
  const before = structuredClone(snapshot);
  const project = sourceReuseProjector(snapshot, config, digest);
  const view = project(snapshot.messages);
  const retired = view.filter(message => message.kind === 'historical_workspace_write').map(message => JSON.parse(message.content));
  assert.deepEqual(retired.map(record => record.call_id), ['superseded-1', 'superseded-2']);
  assert.equal(retired[0].previous_assistant_note, first[0].content);
  assert.equal(retired[0].superseded_by, 'current-version');
  for (const message of [...recent, ...current, ...rejected, ...outside, receipt, check]) assert.ok(view.includes(message));
  assert.ok(canonical(view).length < canonical(snapshot.messages).length - 3000);
  validateContextMessages(view);
  assert.deepEqual(snapshot, before);
  const withoutAnchor = snapshot.messages.filter(message => !current.includes(message));
  assert.deepEqual(project(withoutAnchor), withoutAnchor);
  const returned = { ...snapshot, executionRoutingTakeover: { repairBudgetReturnAttempted: true } };
  const projectReturned = sourceReuseProjector(returned, config, digest);
  const returnedView = projectReturned(snapshot.messages);
  assert.equal(JSON.parse(returnedView.find(message => message.callId === oldSource[1].callId).content).superseded_by,
    'current-version');
  for (const message of [...current, ...currentSource, ...support, receipt, check]) assert.ok(returnedView.includes(message));
  assert.ok(projectReturned(withoutAnchor).includes(oldSource[1]));
  const mutatedAnchor = snapshot.messages.map(message => message === current[1] ? { ...message, content: '{}' } : message);
  assert.ok(projectReturned(mutatedAnchor).includes(oldSource[1]));
  validateContextMessages(returnedView);
  assert.deepEqual(snapshot, before);
  for (const state of [{ workspaceDirtySinceCheckpoint: true }, { workspaceRevision: 'unverified' }, { pendingGuidanceIds: ['new'] }]) {
    assert.deepEqual(sourceReuseProjector({ ...snapshot, ...state }, config, digest)(snapshot.messages), snapshot.messages);
  }
  const counters = { countRequest: async messages => Math.ceil(canonical(messages).length / 4), countText: async text => text.length };
  const planned = await planNativeContext(snapshot, config, config.tools, counters, digest, false, true);
  assert.equal(planned.action, 'ready');
  assert.equal(planned.messages.filter(message => message.kind === 'historical_workspace_write').length, 2);
  assert.equal(planned.admission.countedInputTokens, await counters.countRequest(planned.messages));
});
test('all calls in the most recent parallel batch remain full observations',()=>{
  const f=setup(),parallel=[...f.snapshot.messages.slice(0,3),{role:'assistant',content:'',toolCalls:[...f.pairs[1][0].toolCalls,...f.pairs[2][0].toolCalls]},f.pairs[1][1],f.pairs[2][1]];
  assert.equal(reused(sourceReuseProjector(f.snapshot,f.config,digest)(parallel)).length,0);validateContextMessages(parallel);
});

test('older scoped edit receipts preview the diff while keeping the checks and exact tool arguments', async () => {
  const verifierRef = 'engine.workspace-command-receipt';
  const objective = 'Fix module.js.\nDelivery: workspace and acceptance receipt\nAcceptance command: `npm test`';
  const name = 'edit_workspace_file';
  const { config, snapshot } = fixture({
    outputRecoveryPolicy: 'response-boundary/v9', artifactPolicy: 'runtime-artifacts/v1',
    sourceReadPolicy: 'studio-source-read/v1', contextPolicy: policy,
    profile: { profileId: 'test', profileVersion: '1', providerFamily: 'openai-chat', compatibilityDigest: 'reuse/v1' },
    contract: { objective, acceptance: [acceptance({ verifierRef })] },
    hostVerification: { verifierRef, verifierVersion: '1', bindingDigest: 'sha256:' + 'a'.repeat(64),
      contextSourceId: null, evidenceTools: ['run_command'], workspaceScopePath: 'module.js' },
    tools: [tool({ name: 'run_command', readOnly: false, concurrentSafe: false }),
      tool({ name, readOnly: false, concurrentSafe: false, hostApprovalRequired: true, approvalPolicy: 'durable-preflight/v1' }),
      ...artifactToolDefinitions()],
  });
  Object.assign(snapshot, { goal: objective, workspaceRevision: 'checked', checkpointWorkspaceRevision: 'checked',
    workspaceObservationStatus: 'captured', workspaceDirtySinceCheckpoint: false,
    verification: { status: 'failed', workspaceDependency: 'required', contractRevision: config.contract.revision,
      workspaceRevision: 'checked', checks: [{ status: 'failed', repairable: true, verificationMethod: 'deterministic',
        verifierId: verifierRef, evidenceRefs: ['current-check'] }] } });
  const edit = (callId, path = 'module.js', outcome = 'ok', wrap = false) => {
    const call = { callId, name, arguments: { path, old_text: 'before', new_text: callId } };
    const details = { ok: outcome === 'ok', path, diff: '--- head\n' + callId.repeat(1000) + '\n+++ tail',
      diff_sha256: 'b'.repeat(64), diff_additions: 1, diff_deletions: 1 };
    return [call, { role: 'tool', name, callId, toolOutcome: outcome,
      content: canonical(wrap ? { status: 'ok', content: details, artifact_uri: 'artifact://archived-edit' } : details) }];
  };
  const first = edit('early-edit', undefined, undefined, true), outside = edit('other-file', 'other.js');
  const rejected = edit('denied-edit', undefined, 'error'), second = edit('second-edit'), recent = edit('recent-edit'), current = edit('current-edit');
  const check = { role: 'user', kind: 'verification_observation', content: 'The current required check failed.' };
  const batch = (first, ...rest) => [{ role: 'assistant', content: '', toolCalls: [first[0], ...rest.map(edit => edit[0])] },
    first[1], ...rest.map(edit => edit[1])];
  snapshot.messages.push(...batch(first, outside), ...batch(rejected), ...batch(second), ...batch(recent), ...batch(current), check);
  const before = structuredClone(snapshot);
  const project = sourceReuseProjector(snapshot, config, digest);
  const view = project(snapshot.messages);
  const shortened = view.filter(message => message.role === 'tool' && message.content.includes('"diff_truncated":true'));
  assert.deepEqual(shortened.map(message => message.callId), [first[0].callId, second[0].callId]);
  const archived = JSON.parse(shortened[0].content);
  assert.equal(archived.artifact_uri, 'artifact://archived-edit');
  assert.equal(archived.content.diff_sha256, 'b'.repeat(64));
  assert.match(archived.content.diff_preview, /^--- head[\s\S]*\+\+\+ tail$/);
  assert.equal(archived.content.diff, undefined);
  for (const [, message] of [outside, rejected, recent, current]) assert.ok(view.includes(message));
  assert.deepEqual(view.flatMap(message => message.toolCalls ?? []), snapshot.messages.flatMap(message => message.toolCalls ?? []));
  assert.ok(view.includes(check));
  validateContextMessages(view);
  assert.deepEqual(snapshot, before);
  const withoutCheck = snapshot.messages.slice(0, -1);
  assert.deepEqual(project(withoutCheck), withoutCheck);
  const withoutRecent = snapshot.messages.filter(message => message !== recent[1] && message.toolCalls?.[0] !== recent[0]);
  assert.deepEqual(project(withoutRecent), withoutRecent);
  const dirty = { ...snapshot, workspaceDirtySinceCheckpoint: true };
  assert.deepEqual(sourceReuseProjector(dirty, config, digest)(snapshot.messages), snapshot.messages);
  const counters = { countRequest: async messages => Math.ceil(canonical(messages).length / 4), countText: async text => text.length };
  const planned = await planNativeContext(snapshot, config, config.tools, counters, digest, false, false);
  assert.equal(planned.action, 'ready', planned.reason);
  assert.equal(planned.admission.countedInputTokens, await counters.countRequest(planned.messages));
  assert.ok(planned.admission.countedInputTokens < await counters.countRequest(snapshot.messages));
});

test('the planner counts and admits the reused view while the canonical source transcript stays unchanged',async()=>{
  const f=setup(),before=structuredClone(f.snapshot);
  const counters={countRequest:async(messages,tools)=>Math.ceil(canonical({messages,tools}).length/4),countText:async text=>Math.ceil(text.length/4)};
  const planned=await planNativeContext(f.snapshot,f.config,f.config.tools,counters,digest,false,true);
  assert.equal(planned.action,'ready');assert.equal(reused(planned.messages).length,1);
  assert.equal(planned.admission.countedInputTokens,await counters.countRequest(planned.messages,f.config.tools));
  assert.deepEqual(f.snapshot,before);validateContextMessages(planned.messages);
});

test('a scoped takeover fits the original support batch beside its complete target read', async () => {
  const { config, snapshot } = setup();
  const path = 'solution.py', compactionDigest = 'handoff';
  config.hostVerification = { workspaceScopePath: path };
  snapshot.context.takeoverSourceRead = compactionDigest;
  snapshot.executionRoutingTakeover = { active: { budgetRunId: snapshot.runId, compactionDigest } };
  const anchorId = 'takeover-source-' + digest([snapshot.runId, compactionDigest, path]).slice(0, 24);
  const lines = Array.from({ length: 90 }, (_, index) => `source line ${index + 1} with an illustrative test fixture`);
  const page = lines.slice(0, 60).map((line, index) => `${index + 1} | ${line}`).join('\n');
  const read = (callId, path, content, start, end, total, numbered = true) => {
    const name = 'read_workspace_file', partial = start !== 1 || end !== total;
    return [{ name, callId, arguments: { path, include_line_numbers: numbered } },
      { role: 'tool', name, callId, toolOutcome: 'ok', content: canonical({
        ok: true, content, path, partial, truncated: partial, total_lines: total, read_range: { start, end },
      }) }];
  };
  const [older, earlierReceipt] = read('partial', path, page, 1, 60, 90);
  const [support, supportReceipt] = read('support', 'public.json', 'Public test cases', 1, 1, 1, false);
  const [anchor, anchorReceipt] = read(anchorId, path, lines.join('\n'), 1, 90, 90, false);
  snapshot.messages = [snapshot.messages[0],
    { role: 'assistant', content: '', toolCalls: [older, support] }, earlierReceipt, supportReceipt,
    { role: 'assistant', content: '', toolCalls: [anchor] }, anchorReceipt];

  const before = structuredClone(snapshot);
  const project = sourceReuseProjector(snapshot, config, digest);
  const view = project(snapshot.messages);
  assert.equal(JSON.parse(view[2].content).retained_call_id, anchorId);
  assert.equal(view[3].content, supportReceipt.content);
  assert.equal(view[5].content, anchorReceipt.content);
  assert.equal(project(snapshot.messages.slice(0, -2))[2].content, earlierReceipt.content);
  const returned = { ...snapshot, executionRoutingTakeover: { repairBudgetReturnAttempted: true } };
  assert.deepEqual(sourceReuseProjector(returned, config, digest)(snapshot.messages), view);
  assert.deepEqual(snapshot, before);
  validateContextMessages(view);

  const counters = { countRequest: async (messages, tools) => Math.ceil(canonical({ messages, tools }).length / 4),
    countText: async text => Math.ceil(text.length / 4) };
  const unconstrained = await planNativeContext(snapshot, config, config.tools, counters, digest, false, false);
  assert.equal(unconstrained.action, 'ready', unconstrained.reason);
  const inputBudget = { request: unconstrained.admission.countedInputTokens };
  assert.ok(await counters.countRequest(snapshot.messages, config.tools) > inputBudget.request);
  const planned = await planNativeContext(snapshot, config, config.tools, counters, digest, false, false, [], undefined, inputBudget);
  assert.equal(planned.action, 'ready', planned.reason);
  assert.ok(planned.messages.some(message => message.callId === support.callId));
  assert.ok(planned.admission.countedInputTokens <= inputBudget.request);
  for (const scenario of ['changed lines', 'invalid numbering', 'different run']) {
    const changed = structuredClone(snapshot);
    const original = JSON.parse(changed.messages[2].content);
    if (scenario === 'different run') changed.executionRoutingTakeover.active.budgetRunId = 'another run';
    if (scenario === 'changed lines') original.content = page.replace('illustrative', 'different');
    if (scenario === 'invalid numbering') original.content = page.replace('1 | ', '2 | ');
    changed.messages[2].content = canonical(original);
    assert.equal(reused(sourceReuseProjector(changed, config, digest)(changed.messages)).length, 0, scenario);
  }
});

test('legacy immediate history is enriched only by the exact committed receipt, never status prose or older ancestry',()=>{
  for(const kind of ['known','error','different-view','older-ancestry']){
    const f=setup(),messages=f.pairs.slice(0,1).flat();delete messages[1].toolOutcome;
    if(kind==='older-ancestry')messages[1].history={sourceRunId:'older',sourceIndex:2};
    const parent={configuration:f.config,snapshot:{...f.snapshot,phase:'completed',messages,queuedGuidance:[],finalText:''},
      intents:[{operationKey:'op',kind:'tool',payload:{calls:messages[0].toolCalls}}],receipts:[{operationKey:'op',status:'committed',result:{results:[{
        status:kind==='error'?'error':'ok',content:{private:'not used'},context:{content:kind==='different-view'?'different':messages[1].content}}]}}]};
    const before=structuredClone(parent),history=projectSessionHistory(parent,f.config,digest),result=history.find(message=>message.role==='tool');
    assert.equal(result.toolOutcome,kind==='known'?'ok':undefined);assert.deepEqual(parent,before);
  }
});

test('actual file reads and runtime-issued archives produce a smaller counted view without rewriting any receipt',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'native-source-reuse-')),workspace=join(directory,'workspace');mkdirSync(workspace);
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const source='Actual source row.\n'.repeat(500);writeFileSync(join(workspace,'source.txt'),source);
  const f=setup(),store=new MemoryRunStore(),artifacts=await createNativeArtifactStore({directory:join(directory,'artifacts'),scope:f.snapshot.scope});
  f.snapshot.messages=f.snapshot.messages.slice(0,1);f.snapshot.artifactRefs=[];
  let models=0,reads=0,observedSavings=0;const counted=[];
  const kernel=new NativeKernel({store,digest,owner:'worker',ports:{artifacts,
    context:{tokens:{tokenizerId:'reuse-counter',tokenizerDigest:'reuse/v1',countText:async request=>Math.ceil(request.text.length/4),
      countMessage:async request=>Math.ceil(canonical(request.message).length/4),
      countRequest:async request=>{counted.push(structuredClone(request.messages));return Math.ceil(canonical({messages:request.messages,tools:request.tools}).length/4);}}},
    model:{generate:async request=>{
      validateContextMessages(request.messages);assert.ok(counted.some(messages=>canonical(messages)===canonical(request.messages)));
      if(++models<=3)return{kind:'tool_calls',text:'',toolCalls:[{callId:'read-'+models,name:'read_workspace_file',arguments:{path:'source.txt'}}],usage:emptyUsage()};
      const reusedRows=reused(request.messages);assert.equal(reusedRows.length,1);
      const original=store.load(f.snapshot.scope,'run').snapshot.messages.find(message=>message.callId===reusedRows[0].callId&&message.role==='tool');
      observedSavings=original.content.length-reusedRows[0].content.length;assert.ok(observedSavings>8000);
      return{kind:'final_candidate',text:'Actual file observations retained.',toolCalls:[],usage:emptyUsage()};
    }},tools:{execute:async()=>{
      reads++;const content=readFileSync(join(workspace,'source.txt'),'utf8');
      return{status:'ok',content:{ok:true,path:'source.txt',content,start_line:1,end_line:500,line_count:500,total_lines:500,
        read_range:{start:1,end:500},partial:false,truncated:false,requested_source:{path:'source.txt',content,read_range:{start:1,end:500}}}};
    }}}});
  kernel.start(f.snapshot,f.config);const result=await kernel.runUntilIdle(f.snapshot.scope,'run');
  const record=store.load(f.snapshot.scope,'run');
  assert.equal(result.phase,'completed',JSON.stringify({reason:result.reason,models,reads,refs:result.artifactRefs,
    tools:record.snapshot.messages.filter(message=>message.role==='tool').map(message=>({outcome:message.toolOutcome,content:message.content.slice(0,400)}))}));
  assert.equal(reads,3);assert.ok(observedSavings>8000);
  const original=store.load(f.snapshot.scope,'run');assert.equal(original.snapshot.contextState.compactions,0);
  const sources=original.snapshot.messages.filter(message=>message.role==='tool');assert.equal(sources.length,3);
  assert.ok(sources.every(message=>message.content.includes(source.split('\n')[0])&&!message.content.includes('historical_source_reused')));
  assert.ok(original.receipts.filter(receipt=>receipt.result.results).every(receipt=>receipt.result.results.every(result=>result.content.content===source)));
});
