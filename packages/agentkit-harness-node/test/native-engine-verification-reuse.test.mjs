import assert from 'node:assert/strict';
import test from 'node:test';
import { ENGINE_COMMAND_VERIFIER, ENGINE_VERIFICATION, engineVerificationPort, executorVerificationPort } from '../src/native/engine-verification.mjs';

test('a current command checkpoint verifies the final draft without another host request', async () => {
  const definition = { verifierRef: ENGINE_COMMAND_VERIFIER, verifierVersion: '1', contextSourceId: null, evidenceTools: [] };
  const item = { id: 'host_goal', required: true, verifierRef: definition.verifierRef,
    verifierVersion: definition.verifierVersion, verificationMethod: 'deterministic' };
  const report = { candidateId: 'run:checkpoint:0:2:3', status: 'passed', contractRevision: 'contract-v1',
    binding: { environmentDigest: 'environment', subjectDigest: 'checkpoint' },
    workspaceRevision: 'workspace-v1', workspaceDependency: 'required',
    checks: [{ id: item.id, verifierId: item.verifierRef, verifierVersion: item.verifierVersion,
      verificationMethod: item.verificationMethod, status: 'passed', evidenceRefs: ['committed-event'] }] };
  const request = { runId: 'run', operationKey: 'verify-final', scope: {}, signal: new AbortController().signal,
    snapshot: { goal: 'Verify the task', goalRevision: 0, verification: report, checkpointWorkspaceRevision: 'workspace-v1',
      verificationToolCalls: 3, usage: { toolCalls: 3 }, workspaceDirtySinceCheckpoint: false },
    contract: { revision: 'contract-v1', acceptance: [item] },
    candidate: { candidateId: 'final', goalRevision: 0, workspaceRevision: 'workspace-v1',
      binding: { environmentDigest: 'environment', subjectDigest: 'final' } } };
  let fullReads = 0, hostCalls = 0, revision = 'workspace-v1';
  const configuration = { hostVerification: definition, contextSources: [] };
  const store = {
    authority: () => ({ configuration }),
    load: () => { fullReads++; return { configuration, events: [], intents: [], receipts: [] }; },
  };
  const port = engineVerificationPort(store, async input => {
    hostCalls++;
    return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
      status: 'blocked', reason: 'acceptance_command_not_observed', safeSummary: 'No current observation.', evidenceRefs: [] };
  }, JSON.stringify, () => revision);
  const reused = await port.verify(request);
  assert.deepEqual(reused, { ...report, candidateId: 'final', binding: request.candidate.binding });
  assert.equal(fullReads, 0);
  assert.equal(hostCalls, 0);

  for (const change of [{ usage: { toolCalls: 4 } }, { workspaceDirtySinceCheckpoint: true },
    { verification: { ...report, candidateId: 'run:checkpoint:1:2:3' } }]) {
    const result = await port.verify({ ...request, snapshot: { ...request.snapshot, ...change } });
    assert.equal(result.status, 'unverified');
  }
  revision = 'workspace-v2';
  assert.equal((await port.verify(request)).status, 'unverified');
  assert.equal(fullReads, 4);
  assert.equal(hostCalls, 4);
});

test('the declared check remains available after more than 64 unrelated command receipts', async () => {
  const definition = { verifierRef: ENGINE_COMMAND_VERIFIER, verifierVersion: '1', evidenceTools: ['run_command'], contextSourceId: null };
  const item = { id: 'check', required: true, verifierRef: definition.verifierRef, verifierVersion: '1', verificationMethod: 'deterministic' };
  const configuration = { hostVerification: definition, contextSources: [] };
  const record = { configuration, events: [], intents: [], receipts: [] };
  for (let index = 0; index < 70; index++) {
    const operationKey = 'op-' + index;
    record.intents.push({ operationKey, payload: { calls: [{ name: 'run_command', arguments: { command: index === 0 ? 'npm test' : 'ls ' + index } }] } });
    record.events.push({ eventId: 'event-' + index, kind: 'effect.settled', payload: { status: 'committed', operationKey, kind: 'tool' } });
    record.receipts.push({ operationKey, status: 'committed', result: { results: [{ status: 'ok',
      content: { exit_code: 0, status: 'completed', evidence_incomplete: false },
      workspaceChangeObservation: { status: 'captured', revision: 'same-workspace' } }] } });
  }
  const port = engineVerificationPort({ load: () => record }, async input => {
    assert.equal(input.evidence.calls.length, 64);
    const receipt = input.evidence.calls[0];
    assert.equal(receipt.call.arguments.command, 'npm test');
    assert.equal(receipt.workspaceChangeObservation.revision, input.workspaceRevision);
    return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
      status: 'passed', reason: 'acceptance_command_passed', safeSummary: 'Passed', evidenceRefs: [receipt.eventId] };
  }, JSON.stringify, () => 'same-workspace');
  const report = await port.verify({ scope: {}, runId: 'run', operationKey: 'verify', signal: new AbortController().signal,
    snapshot: { goal: '验收命令：`npm test`', goalRevision: 0 }, contract: { revision: 'contract', acceptance: [item] },
    candidate: { candidateId: 'final', workspaceRevision: 'same-workspace', binding: { environmentDigest: 'environment' } } });
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.checks[0].evidenceRefs, ['event-0']);
});

test('an unconfirmed acceptance command remains blocked after the host reports missing evidence', async () => {
  const definition = { verifierRef: ENGINE_COMMAND_VERIFIER, verifierVersion: '2', evidenceTools: ['run_command'], contextSourceId: null };
  const item = { id: 'check', required: true, verifierRef: definition.verifierRef, verifierVersion: '2', verificationMethod: 'deterministic' };
  const configuration = { hostVerification: definition, contextSources: [] };
  const operationKey = 'original-command';
  const result = { status: 'ok', content: { exit_code: null, status: 'unknown', evidence_incomplete: true } };
  const record = { configuration,
    events: [{ eventId: 'command-event', kind: 'effect.settled', payload: { status: 'committed', operationKey, kind: 'tool' } }],
    intents: [{ operationKey, payload: { calls: [{ name: 'run_command', arguments: { command: 'npm test' } }] } }],
    receipts: [{ operationKey, status: 'committed', result: { results: [result] } }],
  };
  const port = engineVerificationPort({ load: () => record }, async input => ({
    contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
    status: 'blocked', reason: 'acceptance_command_not_observed', safeSummary: 'Missing exit code', evidenceRefs: [],
  }), JSON.stringify, () => 'same-workspace');
  const request = { scope: {}, runId: 'run', operationKey: 'verify', signal: new AbortController().signal,
    snapshot: { goal: '运行 `npm test`', goalRevision: 0 }, contract: { revision: 'contract', acceptance: [item] },
    candidate: { candidateId: 'final', workspaceRevision: 'same-workspace', binding: { environmentDigest: 'environment' } } };
  const blocked = await port.verify(request);
  assert.equal(blocked.reason, 'acceptance_command_outcome_unconfirmed');
  assert.equal(blocked.checks[0].status, 'blocked');
  assert.equal(blocked.checks[0].repairable, false);
  result.content.executed = false;
  const safe = await port.verify(request);
  assert.equal(safe.checks[0].status, 'not_run');
  assert.equal(safe.checks[0].repairable, true);
});

test('verification pairs failing assertions with their test and omits raw string values', async () => {
  const definition = { verifierRef: ENGINE_COMMAND_VERIFIER, verifierVersion: '1', evidenceTools: ['run_command'], contextSourceId: null };
  const item = { id: 'check', required: true, verifierRef: definition.verifierRef, verifierVersion: '1', verificationMethod: 'deterministic' };
  const workspaceRevision = 'same-workspace', operationKey = 'check-command';
  const numbers = (actual, expected) => ["    code: 'ERR_ASSERTION',", `    actual: ${actual},`,
    `    expected: ${expected},`, "    operator: 'strictEqual',"];
  const strings = (actual, expected) => ["    code: 'ERR_ASSERTION',", `    actual: ${actual},`,
    `    expected: ${expected},`, "    operator: 'deepStrictEqual',"];
  const failures = [
    { test: 'case 2 field value[1]', values: '20 !== 13' },
    { test: 'case 3 field value[1]', values: '8 !== 3' },
    { test: 'case 5 field value[1]', values: '8 !== 3' },
  ];
  const stringShapes = [
    { test: 'truncated content', shape: 'actual is a strict prefix of expected (actual 10, expected 24 characters)' },
    { test: 'changed content', shape: 'first difference at character 2 (actual 2, expected 3 characters)' },
    { test: 'numeric to text', shape: 'type mismatch (actual number, expected string)' },
    { test: 'text to boolean', shape: 'type mismatch (actual string, expected boolean)' },
  ];
  const stdout = [...numbers(42, 43), '✖ failing tests:', ...failures.flatMap(({ test, values }) => {
    const [actual, expected] = values.split(' !== ');
    return ['test at smoke.test.cjs:20:3', `✖ ${test} (0.5ms)`, '  Unrelated raw assertion body',
      ...numbers(actual, expected), '  }', ''];
  }),
  'test at smoke.test.cjs:24:3', '✖ truncated content (0.6ms)', ...strings("'RAW-ACTUAL'", "'RAW-ACTUAL-secret-suffix'"),
  'test at smoke.test.cjs:25:3', '✖ changed content (0.7ms)', ...strings("'甲乙'", "'甲丁戊'"),
  'test at smoke.test.cjs:26:3', '✖ ambiguous assertions (0.8ms)', ...strings("'first'", "'first tail'"), ...strings("'second'", "'second tail'"),
  'test at smoke.test.cjs:27:3', '✖ escaped literal (0.9ms)', ...strings("'first\\n'", "'first\\ntail'"),
  'test at smoke.test.cjs:28:3', '✖ incomplete inspect value (1.0ms)', ...strings('{ key: ... }', "'RAW-UNKNOWN'"),
  'test at smoke.test.cjs:29:3', '✖ numeric to text (1.1ms)', ...strings('3', "'3'"),
  'test at smoke.test.cjs:30:3', '✖ text to boolean (1.2ms)', ...strings("'RAW-MIXED'", 'false'),
  ].join('\r\n');
  const record = { configuration: { hostVerification: definition, contextSources: [] },
    events: [{ eventId: 'check-event', kind: 'effect.settled', payload: { status: 'committed', operationKey, kind: 'tool' } }],
    intents: [{ operationKey, payload: { calls: [{ name: 'run_command', arguments: { command: 'npm test' } }] } }],
    receipts: [{ operationKey, status: 'committed', result: { results: [{ status: 'ok',
      content: { exit_code: 1, status: 'failed', evidence_incomplete: false, stdout },
      workspaceChangeObservation: { status: 'captured', revision: workspaceRevision } }] } }],
  };
  const port = engineVerificationPort({ load: () => record }, async input => {
    assert.deepEqual(input.evidence.calls[0].content.testMismatches, failures);
    assert.deepEqual(input.evidence.calls[0].content.numericMismatches, ['42 !== 43', '20 !== 13', '8 !== 3']);
    assert.deepEqual(input.evidence.calls[0].content.stringMismatches, stringShapes);
    assert.doesNotMatch(JSON.stringify(input.evidence.calls[0].content), /RAW-|secret-suffix|甲乙|甲丁戊/);
    return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
      status: 'failed', reason: 'acceptance_command_failed', safeSummary: 'Check failed', evidenceRefs: ['check-event'] };
  }, JSON.stringify, () => workspaceRevision);
  const report = await port.verify({ scope: {}, runId: 'run', operationKey: 'verify', signal: new AbortController().signal,
    snapshot: { goal: '验收命令：`npm test`', goalRevision: 0 }, contract: { revision: 'contract', acceptance: [item] },
    candidate: { candidateId: 'final', workspaceRevision, binding: { environmentDigest: 'environment' } } });
  const { safeSummary } = report.checks[0];
  for (const { test, values } of failures) assert.ok(safeSummary.includes(test + ' · ' + values));
  for (const { test, shape } of stringShapes) assert.ok(safeSummary.includes(test + ' · ' + shape));
  assert.ok(safeSummary.includes('42 !== 43'));
  assert.doesNotMatch(safeSummary, /Unrelated raw assertion body|RAW-|secret-suffix|甲乙|甲丁戊/);
  assert.deepEqual(report.checks[0].evidenceRefs, ['check-event']);
});

test('an executor only schedules a missing check for its current scoped patch', () => {
  const binding = { verifierRef: ENGINE_COMMAND_VERIFIER, verifierVersion: '3', evidenceTools: ['run_command'],
    executorCommand: 'npm test', executorTarget: 'solution.js' };
  const snapshot = { workspaceRevision: 'patched', workspaceModifiedPaths: [binding.executorTarget] };
  const record = { configuration: { contextSources: [] }, snapshot, events: [], intents: [], receipts: [] };
  const verify = executorVerificationPort({ store: { load: () => record }, workspace: { capture: () => ({ revision: 'patched' }) },
    isolated: { root: '/workspace' }, verifyScope: path => path === binding.executorTarget, binding }).verify;
  const request = { signal: new AbortController().signal, candidate: { workspaceRevision: 'patched' }, snapshot,
    contract: { acceptance: [{ id: 'check' }] } };
  const check = () => verify(request).checks[0];
  assert.equal(check().status, 'not_run');
  assert.deepEqual(check().evidenceRefs, ['workspace-revision:patched']);
  assert.equal(verify({ ...request, candidate: { workspaceRevision: 'stale' } }).checks[0].status, 'blocked');
  const call = { name: 'run_command', arguments: { command: 'npm test' } };
  const settled = { status: 'ok', content: { exit_code: 0, evidence_incomplete: false, status: 'completed' },
    workspaceChangeObservation: { status: 'captured', revision: 'older-revision' } };
  record.intents.push({ operationKey: 'check', kind: 'tool', payload: { calls: [call] } });
  record.events.push({ eventId: 'checked', kind: 'effect.settled', payload: { operationKey: 'check', kind: 'tool', status: 'committed' } });
  const receipt = { operationKey: 'check', status: 'committed', result: { results: [settled] } };
  record.receipts.push(receipt);
  assert.equal(check().status, 'not_run');
  settled.workspaceChangeObservation.revision = 'patched';
  assert.equal(check().status, 'passed');
  settled.content = { exit_code: 124, evidence_incomplete: false, status: 'timed_out' };
  assert.equal(check().status, 'failed');
  assert.equal(check().repairable, true);
  assert.deepEqual(check().evidenceRefs, ['checked']);
  assert.match(check().safeSummary, /executor_workspace_check_timed_out/);
  settled.content = { exit_code: 1, evidence_incomplete: false, status: 'failed', stderr: [
    '  File "/workspace/solution.py", line 55',
    '    partial edit',
    '    ^',
    'IndentationError: private command output',
  ].join('\n') };
  assert.match(check().safeSummary, /solution\.py:55 \(IndentationError\)/);
  assert.doesNotMatch(check().safeSummary, /private command output|\/workspace/);
  settled.content.evidence_incomplete = true;
  assert.equal(check().status, 'blocked');
  receipt.result.results = [{ status: 'ok', content: { evidence_incomplete: true, status: 'unknown' } }];
  assert.equal(check().status, 'blocked');
  receipt.result.results = [{ status: 'error', content: { executed: false, retryable: false } }];
  assert.equal(check().status, 'blocked');
});

test('returning to a previous workspace revision reuses its exact receipt', async () => {
  const definition = { verifierRef: ENGINE_COMMAND_VERIFIER, verifierVersion: '1', evidenceTools: ['run_command'], contextSourceId: null };
  const item = { id: 'check', required: true, verifierRef: definition.verifierRef, verifierVersion: '1', verificationMethod: 'deterministic' };
  const record = { configuration: { hostVerification: definition, contextSources: [] }, events: [], intents: [], receipts: [] };
  const add = (operationKey, revision, exitCode, cwd = '.', stdout) => {
    record.intents.push({ operationKey, payload: { calls: [{ name: 'run_command', arguments: { command: 'npm test', cwd } }] } });
    record.events.push({ eventId: operationKey, kind: 'effect.settled', payload: { kind: 'tool', status: 'committed', operationKey } });
    record.receipts.push({ operationKey, status: 'committed', result: { results: [{ status: 'ok', content: {
      status: exitCode === null ? 'unknown' : exitCode ? 'failed' : 'completed',
      exit_code: exitCode, evidence_incomplete: exitCode === null, stdout,
    }, workspaceChangeObservation: revision && { status: 'captured', revision } }] } });
  };
  const specFailure = (actual, expected) => [
    "  code: 'ERR_ASSERTION',", "  actual: " + actual + ",",
    "  expected: " + expected + ",", "  operator: 'strictEqual',",
  ].join('\r\n');
  const stdout = [
    '✖ smoke.test.cjs (19.2ms)',
    'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '    at Object.<anonymous> (file:///workspace/tests/smoke.test.cjs:2:129)',
    '    at Object.main (/workspace/tests/helper.cjs:9:5)',
    specFailure(3, 8),
    'AssertionError [ERR_ASSERTION]: An unrelated failure',
    '    at external (/workspace-private/outside.cjs:4:2)',
    specFailure("'private-output'", "'private-expected'"),
    'Traceback (most recent call last):',
    '  File "/workspace/tests/check.py", line 7, in <module>',
    '    from solution import *',
    '  File "/workspace/solution.py", line 55',
    '    invalid line',
    '    ^',
    'SyntaxError: private error details',
    '  File "/workspace-private/hidden.py", line 91',
    '    invalid outside line',
    'TabError: another private detail',
  ].join('\n');
  add('initial-workspace-failed', 'original', 1, '.', stdout);
  add('repaired-workspace-passed', 'edited', 0);
  const port = engineVerificationPort({ load: () => record }, async input => {
    const match = input.evidence.calls.find(c => ['.', '/workspace'].includes(c.call.arguments.cwd));
    const exact = match?.workspaceChangeObservation?.revision === input.workspaceRevision;
    return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
      status: !exact ? 'blocked' : match.content.exit_code === 0 ? 'passed' : 'failed',
      reason: !exact ? 'acceptance_command_not_observed' : match.content.exit_code === 0 ? 'acceptance_command_passed' : 'acceptance_command_failed',
      safeSummary: 'Check the current file state', evidenceRefs: exact ? [match.eventId] : [] };
  }, JSON.stringify, () => 'original', undefined, '/workspace');
  const request = { scope: {}, runId: 'run', operationKey: 'verify', signal: new AbortController().signal,
    snapshot: { goal: '验收命令：`npm test`', goalRevision: 0 }, contract: { revision: 'contract', acceptance: [item] },
    candidate: { candidateId: 'final', workspaceRevision: 'original', binding: { environmentDigest: 'environment' } } };
  add('wrong-directory', 'original', 1, 'other', specFailure(0, 5));
  const restored = await port.verify(request);
  assert.equal(restored.checks[0].status, 'failed');
  assert.deepEqual(restored.checks[0].evidenceRefs, ['initial-workspace-failed']);
  assert.match(restored.checks[0].safeSummary, /smoke\.test\.cjs.*3 !== 8/);
  assert.match(restored.checks[0].safeSummary, /tests\/smoke\.test\.cjs:2:129/);
  assert.match(restored.checks[0].safeSummary, /solution\.py:55 \(SyntaxError\)/);
  assert.doesNotMatch(restored.checks[0].safeSummary,
    /private|0 !== 5|helper\.cjs|outside\.cjs|hidden\.py|check\.py|file:\/\/|\/workspace/);
  add('unknown-after-restore', null, null);
  const unknown = await port.verify(request);
  assert.equal(unknown.reason, 'acceptance_command_outcome_unconfirmed');
  assert.equal(unknown.checks[0].status, 'blocked');

  record.events.pop();
  record.intents.pop();
  record.receipts.pop();
  add('unknown-root-alias', null, null, '/workspace');
  add('even-newer-elsewhere', 'edited-twice', 0);
  const alias = await port.verify(request);
  assert.equal(alias.reason, 'acceptance_command_outcome_unconfirmed');
  assert.equal(alias.checks[0].status, 'blocked');
});

test('a run of the declared command with an environment override or in the background is named when its receipt is missing', async () => {
  const definition = { verifierRef: ENGINE_COMMAND_VERIFIER, verifierVersion: '1', evidenceTools: ['run_command'], contextSourceId: null };
  const item = { id: 'check', required: true, verifierRef: definition.verifierRef, verifierVersion: '1', verificationMethod: 'deterministic' };
  const record = { configuration: { hostVerification: definition, contextSources: [] }, events: [], intents: [], receipts: [] };
  const add = (operationKey, args) => {
    record.intents.push({ operationKey, payload: { calls: [{ name: 'run_command', arguments: args }] } });
    record.events.push({ eventId: 'event-' + operationKey, kind: 'effect.settled', payload: { status: 'committed', operationKey, kind: 'tool' } });
    record.receipts.push({ operationKey, status: 'committed', result: { results: [{ status: 'ok',
      content: { exit_code: 0, status: 'completed', evidence_incomplete: false },
      workspaceChangeObservation: { status: 'captured', revision: 'same-workspace' } }] } });
  };
  // The parity round that ended unverified: the model's own runs of the declared command
  // carried an environment override, and nothing told it why those runs did not count.
  add('with-env', { command: 'npm test', env: { OMP_NUM_THREADS: '1' } });
  add('background', { command: 'npm test', background: true });
  add('other-command', { command: 'npm run lint', env: { A: '1' } });
  const port = engineVerificationPort({ load: () => record }, async input => ({
    contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
    status: 'blocked', reason: 'acceptance_command_not_observed', safeSummary: 'No current observation.', evidenceRefs: [],
  }), JSON.stringify, () => 'same-workspace');
  const report = await port.verify({ scope: {}, runId: 'run', operationKey: 'verify', signal: new AbortController().signal,
    snapshot: { goal: '验收命令：`npm test`', goalRevision: 0 }, contract: { revision: 'contract', acceptance: [item] },
    candidate: { candidateId: 'final', workspaceRevision: 'same-workspace', binding: { environmentDigest: 'environment' } } });
  assert.equal(report.status, 'unverified');
  assert.equal(report.checks[0].status, 'not_run');
  assert.match(report.checks[0].safeSummary, /^No current observation\. 当前版本上的验收命令/);
  assert.match(report.checks[0].safeSummary, /在后台运行（background）、带有环境变量覆盖（env），不能作为验收依据。请不带 env、不使用 background/);
  assert.match(report.checks[0].safeSummary, /请不带 env、不使用 background/);
  assert.doesNotMatch(report.checks[0].safeSummary, /lint/);
});
