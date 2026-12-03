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
