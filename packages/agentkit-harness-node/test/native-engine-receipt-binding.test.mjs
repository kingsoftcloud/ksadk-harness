import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { boundWorkspaceReceiptDelivery, canonical } from '@kingsoftcloud/agentkit-harness-core';
import { createEngineRuntime } from '../src/native/engine-runtime.mjs';
import { ENGINE_VERIFICATION } from '../src/native/engine-verification.mjs';

const command = 'node --test smoke.test.cjs';
const scope = { tenantId: 't', workspaceId: 'w', userId: 'u', agentId: 'a' };
const verification = { contract: ENGINE_VERIFICATION, verifierRef: 'engine.workspace-command-receipt', verifierVersion: '1',
  bindingDigest: 'sha256:' + 'a'.repeat(64), evidenceTools: [], contextSourceId: null };
// The way a Host joins the lines of a goal: every line is followed by a blank line.
const goal = lines => lines.join('\n\n');

async function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'engine-receipt-binding-')));
  const paths = { workspaceRoot: join(root, 'workspace'), stateDir: join(root, 'state') };
  mkdirSync(paths.workspaceRoot); mkdirSync(paths.stateDir, { mode: 0o700 });
  writeFileSync(join(paths.workspaceRoot, 'solution.cjs'), 'module.exports = 1;');
  writeFileSync(join(paths.workspaceRoot, 'smoke.test.cjs'), "require('node:assert/strict').equal(require('./solution.cjs'), 2);");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return paths;
}

async function open(paths, calls) {
  return createEngineRuntime({ workspaceRoot: paths.workspaceRoot, stateDir: paths.stateDir, sessionId: 'receipt-binding', scope,
    model: { name: 'fixture', protocol: 'openai-chat', baseUrl: 'https://model.invalid/v1', apiKey: async () => 'fixture' },
    authorize: async () => 'allow',
    fetchImpl: async (_url, { body }) => {
      const current = ++calls.count;
      const final = JSON.parse(body).tools?.find(tool => tool.function.name === 'submit_final_output');
      const action = current === 1 ? { name: 'read_workspace_file', arguments: { path: 'solution.cjs' } }
        : current === 2 ? { name: 'edit_workspace_file', arguments: { path: 'solution.cjs',
          old_text: 'module.exports = 1;', new_text: 'module.exports = 2;' } }
        : current === 3 ? { name: 'run_command', arguments: { command } }
        : final ? { name: final.function.name, arguments: { output: 'Done' } }
        : { name: 'read_workspace_file', arguments: { path: 'solution.cjs' } };
      assert.ok(current <= 6, 'the fixture run must settle');
      const frame = { id: 'response-' + current, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-' + current,
        type: 'function', function: { name: action.name, arguments: JSON.stringify(action.arguments) } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
    callHostVerification: async input => {
      const receipt = input.evidence.calls.find(call => call.call.arguments.command === command
        && call.content.exit_code === 0 && call.workspaceChangeObservation?.revision === input.workspaceRevision);
      return { contract: ENGINE_VERIFICATION, operationKey: input.operationKey, inputDigest: input.inputDigest,
        status: receipt ? 'passed' : 'blocked', reason: receipt ? 'acceptance_command_passed' : 'acceptance_command_not_observed',
        safeSummary: 'Acceptance outcome', evidenceRefs: receipt ? [receipt.eventId] : [] };
    } });
}

test('the engine entry binds the delivery and command of a goal whose declarations are separated by blank lines', async t => {
  const paths = await workspace(t), calls = { count: 0 };
  let runtime = await open(paths, calls);
  t.after(async () => runtime.close());
  runtime.start({ runId: 'blank-lines', objective: goal(['Repair the module.', 'Delivery: workspace and acceptance receipt',
    'Acceptance command: `' + command + '`']), hostVerification: verification });
  const stored = () => runtime.load('blank-lines');
  assert.deepEqual([stored().configuration.hostVerification.workspaceReceiptDelivery, stored().configuration.hostVerification.acceptanceCommand],
    [true, command]);
  const result = await runtime.run('blank-lines');
  assert.equal(result.outcome, 'verified', result.verification?.reason ?? result.reason);
  assert.equal(readFileSync(join(paths.workspaceRoot, 'solution.cjs'), 'utf8'), 'module.exports = 2;');

  // The binding belongs to the stored Run, so a restarted engine keeps it without the Host asking again.
  await runtime.close();
  runtime = await open(paths, calls);
  assert.equal(stored().configuration.hostVerification.acceptanceCommand, command);
  assert.equal(boundWorkspaceReceiptDelivery(stored().snapshot, stored().configuration), true);
  assert.equal((await runtime.run('blank-lines')).outcome, 'verified');

  // A Run stored before the binding existed is still read from its own declarations.
  await runtime.close();
  const database = readdirSync(paths.stateDir, { recursive: true }).find(file => file.endsWith('runs.sqlite'));
  assert.ok(database, 'the engine keeps its Run ledger in the state directory');
  const sqlite = new DatabaseSync(join(paths.stateDir, database));
  try {
    const update = sqlite.prepare('update native_runs set data = ? where key = ?');
    for (const { key, data } of sqlite.prepare('select key, data from native_runs').all()) {
      const record = JSON.parse(data);
      delete record.configuration.hostVerification.workspaceReceiptDelivery;
      delete record.configuration.hostVerification.acceptanceCommand;
      // An older engine stored the same Run with a digest of exactly that configuration.
      record.snapshot.configDigest = createHash('sha256').update(canonical(record.configuration)).digest('hex');
      update.run(JSON.stringify(record), key);
    }
  } finally { sqlite.close(); }
  runtime = await open(paths, calls);
  assert.deepEqual([stored().configuration.hostVerification.workspaceReceiptDelivery, stored().configuration.hostVerification.acceptanceCommand],
    [undefined, undefined]);
  assert.equal(boundWorkspaceReceiptDelivery(stored().snapshot, stored().configuration), true);
  assert.equal((await runtime.run('blank-lines')).outcome, 'verified');
});

test('an example inside a code block is not bound as the acceptance command', async t => {
  for (const [index, objective] of [
    'Repair the module. An earlier task ended like this:\n\n```\nDelivery: workspace and acceptance receipt\n\nAcceptance command: `' + command + '`\n',
    'Repair the module.\n\n```\nDelivery: workspace and acceptance receipt\nAcceptance command: `' + command + '`\n```\n',
  ].entries()) {
    const runtime = await open(await workspace(t), { count: 0 });
    t.after(async () => runtime.close());
    const runId = 'fenced-example-' + index;
    runtime.start({ runId, objective, hostVerification: verification });
    const record = runtime.load(runId);
    assert.deepEqual([record.configuration.hostVerification.workspaceReceiptDelivery, record.configuration.hostVerification.acceptanceCommand],
      [false, null]);
    assert.equal(boundWorkspaceReceiptDelivery(record.snapshot, record.configuration), false);
    await runtime.close();
  }
});
