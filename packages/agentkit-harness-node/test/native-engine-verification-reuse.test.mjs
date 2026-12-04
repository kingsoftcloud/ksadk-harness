import assert from 'node:assert/strict';
import test from 'node:test';
import { ENGINE_COMMAND_VERIFIER, ENGINE_VERIFICATION, engineVerificationPort } from '../src/native/engine-verification.mjs';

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
