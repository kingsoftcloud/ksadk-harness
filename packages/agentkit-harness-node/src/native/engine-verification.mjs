import { CONTEXT_CONTRIBUTION_CONTRACT, canonical, invariant } from '@kingsoftcloud/agentkit-harness-core';
import { redactDiagnosticText } from '@kingsoftcloud/agentkit-harness-core/error-presentation';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUnsafeChildReceipt } from './owned-child.mjs';

export const ENGINE_VERIFICATION = 'agentkit.engine-verification/v1';
export const ENGINE_COMMAND_VERIFIER = 'engine.workspace-command-receipt';
const TIMEOUT_MS = 5000;
const EVIDENCE_BYTES = 256 * 1024;
const ID = /^[a-zA-Z0-9._-]{1,128}$/;

export function admitEngineVerification(input) {
  if (input === undefined) return undefined;
  invariant(input && input.contract === ENGINE_VERIFICATION
    && Object.keys(input).every(key => ['contract', 'verifierRef', 'verifierVersion', 'bindingDigest',
      'evidenceTools', 'contextSourceId'].includes(key))
    && typeof input.verifierRef === 'string' && ID.test(input.verifierRef)
    && typeof input.verifierVersion === 'string' && ID.test(input.verifierVersion)
    && typeof input.bindingDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(input.bindingDigest)
    && Array.isArray(input.evidenceTools) && input.evidenceTools.length <= 16
    && new Set(input.evidenceTools).size === input.evidenceTools.length
    && input.evidenceTools.every(name => typeof name === 'string' && ID.test(name))
    && (input.contextSourceId === null || typeof input.contextSourceId === 'string' && ID.test(input.contextSourceId)),
  'engine_verification_binding_invalid');
  const { contract: _contract, ...binding } = input;
  return binding;
}

const specFailedTest = /^\s*✖ (.+?) \(\d+(?:\.\d+)?(?:ms|s)\)\s*$/;
const diagnosticTestName = name => redactDiagnosticText(name.replace(/\s+#.*$/, ''), 120);

function failedTestNames(output) {
  if (typeof output !== 'string') return [];
  const names = new Set();
  for (const line of output.slice(0, 16384).split(/\r?\n/)) {
    const name = /^\s*not ok \d+ - (.+?)\s*$/.exec(line)?.[1]
      ?? specFailedTest.exec(line)?.[1];
    if (name) names.add(diagnosticTestName(name));
    if (names.size >= 4) break;
  }
  return [...names].sort();
}

function inspectedScalarType(literal) {
  if (/^(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|-?Infinity|NaN)$/i.test(literal)) return 'number';
  if (/^-?\d+n$/.test(literal)) return 'bigint';
  if (literal === 'true' || literal === 'false') return 'boolean';
  if (literal === 'null' || literal === 'undefined') return literal;
  return null;
}

function stringMismatch(actualLiteral, expectedLiteral) {
  // Admit only complete single-line literals in Node's inspect output.
  // Unknown quoting or escapes leave the existing diagnostic intact.
  const literal = /^(?:'([^'\\\r\n]{0,256})'|"([^"\\\r\n]{0,256})")$/;
  const actualMatch = literal.exec(actualLiteral);
  const expectedMatch = literal.exec(expectedLiteral);
  if (!actualMatch || !expectedMatch) {
    const actualType = actualMatch ? 'string' : inspectedScalarType(actualLiteral);
    const expectedType = expectedMatch ? 'string' : inspectedScalarType(expectedLiteral);
    return (actualMatch || expectedMatch) && actualType && expectedType
      ? 'type mismatch (actual ' + actualType + ', expected ' + expectedType + ')' : null;
  }
  const actual = actualMatch[1] ?? actualMatch[2];
  const expected = expectedMatch[1] ?? expectedMatch[2];
  if (actual === expected) return null;
  const actualChars = Array.from(actual), expectedChars = Array.from(expected);
  let shared = 0;
  while (shared < actualChars.length && actualChars[shared] === expectedChars[shared]) shared++;
  const relation = expected.startsWith(actual) ? 'actual is a strict prefix of expected'
    : actual.startsWith(expected) ? 'expected is a strict prefix of actual'
      : 'first difference at character ' + (shared + 1);
  return relation + ' (actual ' + actualChars.length + ', expected ' + expectedChars.length + ' characters)';
}

function testAssertionMismatches(output) {
  const mismatches = new Set(), byTest = new Map(), stringsByTest = new Map();
  if (typeof output !== 'string') return { mismatches: [], byTest: [], stringsByTest: [] };
  // Read bounded spec-reporter fields, never include the raw log or string values.
  const pattern = /^[ \t]+code: 'ERR_ASSERTION',\r?\n[ \t]+actual: (\d{1,4}),\r?\n[ \t]+expected: (\d{1,4}),\r?\n[ \t]+operator: 'strictEqual',?[ \t]*\r?$/gm;
  const textPattern = /^[ \t]+code: 'ERR_ASSERTION',\r?\n[ \t]+actual: ([^\r\n]{1,258}),\r?\n[ \t]+expected: ([^\r\n]{1,258}),\r?\n[ \t]+operator: '(?:deepStrictEqual|strictEqual)',?[ \t]*\r?$/gm;
  const prefix = output.slice(0, 16384);
  for (const [, actual, expected] of prefix.matchAll(pattern)) {
    mismatches.add(actual + ' !== ' + expected);
    if (mismatches.size >= 4) break;
  }
  const details = /^✖ failing tests:\r?$/m.exec(prefix);
  if (details) {
    for (const section of prefix.slice(details.index).split(/^test at .+\r?$/m).slice(1)) {
      const [header, ...body] = section.trimStart().split(/\r?\n/);
      const name = specFailedTest.exec(header)?.[1];
      if (!name) continue;
      const assertion = body.join('\n');
      const test = diagnosticTestName(name);
      const [comparison, ...extra] = assertion.matchAll(pattern);
      // Only associate a comparison that belongs to one detailed test block.
      if (comparison && !extra.length && byTest.size < 4) {
        const values = comparison[1] + ' !== ' + comparison[2];
        byTest.set(test + ' · ' + values, { test, values });
      }
      const [textComparison, ...otherText] = assertion.matchAll(textPattern);
      if (textComparison && !otherText.length && stringsByTest.size < 4) {
        const shape = stringMismatch(textComparison[1], textComparison[2]);
        if (shape) stringsByTest.set(test + ' · ' + shape, { test, shape });
      }
      if (byTest.size === 4 && stringsByTest.size === 4) break;
    }
  }
  return { mismatches: [...mismatches], byTest: [...byTest.values()], stringsByTest: [...stringsByTest.values()] };
}

function localFailurePath(path, workspaceRoot) {
  if (!isAbsolute(path)) return null;
  const local = relative(workspaceRoot, path);
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local) || local.length > 160) return null;
  return redactDiagnosticText(local.split(sep).join('/'), 160);
}

function localAssertionLocations(output, workspaceRoot) {
  if (typeof output !== 'string' || !workspaceRoot) return [];
  const locations = new Set();
  let linesRemaining = 0;
  for (const line of output.slice(0, 16384).split(/\r?\n/)) {
    if (/^\s*(?:#\s*)?AssertionError \[ERR_ASSERTION\]:/.test(line)) {
      linesRemaining = 12;
      continue;
    }
    if (!linesRemaining) continue;
    linesRemaining--;
    const stack = /^\s*(?:#\s*)?at\s+(.+)$/.exec(line)?.[1];
    if (!stack) continue;
    const frame = /(?:^| \()((?:file:\/\/|\/|[a-zA-Z]:[\\/]).+):(\d{1,7}):(\d{1,7})\)?\s*$/.exec(stack);
    if (!frame) continue;
    let path;
    try { path = frame[1].startsWith('file://') ? fileURLToPath(frame[1]) : frame[1]; }
    catch { continue; }
    const label = localFailurePath(path, workspaceRoot);
    if (!label) continue;
    locations.add(label + ':' + frame[2] + ':' + frame[3]);
    linesRemaining = 0;
    if (locations.size === 4) break;
  }
  return [...locations];
}

function commandFailureLocations(content, workspaceRoot) {
  return [...new Set([...localAssertionLocations(content?.stdout, workspaceRoot),
    ...localAssertionLocations(content?.stderr, workspaceRoot)])].slice(0, 4);
}

// The Python interpreter reports parse failures before application code can run.
// Keep only the workspace-relative frame and error class from the settled check.
function pythonSyntaxLocations(output, workspaceRoot) {
  if (typeof output !== 'string' || !workspaceRoot) return [];
  let location = null, linesRemaining = 0;
  const locations = new Set();
  for (const line of output.slice(0, 16384).split(/\r?\n/)) {
    const frame = /^ +File "([^"\r\n]+)", line ([1-9]\d{0,6})$/.exec(line);
    if (frame) {
      const path = localFailurePath(frame[1], workspaceRoot);
      location = path ? path + ':' + frame[2] : null;
      linesRemaining = 4;
      continue;
    }
    if (!location || linesRemaining-- <= 0) continue;
    const error = /^(SyntaxError|IndentationError|TabError):/.exec(line);
    if (error) {
      locations.add(location + ' (' + error[1] + ')');
      if (locations.size === 4) break;
      location = null;
    } else if (!/^ +\S/.test(line)) {
      location = null;
    }
  }
  return [...locations];
}

function confirmedCommandOutcome(result) {
  const content = result?.content;
  return result?.status === 'ok' && content?.evidence_incomplete === false
    && Number.isSafeInteger(content.exit_code)
    && (content.status === 'completed' || ['failed', 'timed_out'].includes(content.status) && content.exit_code !== 0);
}

function capturedCommandRevision(entry) {
  const observation = entry?.workspaceChangeObservation;
  return confirmedCommandOutcome(entry) && observation?.status === 'captured' ? observation.revision ?? null : null;
}

// How runs of the commands named in the goal departed from the declared one on this
// revision. The host verifier leaves such runs out, so the model is told why.
function alteredDeclaredRuns(calls, goal, workspaceRevision) {
  const declared = new Set(Array.from(goal.matchAll(/`([^`\r\n]{1,1024})`/g), match => match[1].trim()));
  return calls.filter(call => call.call?.name === 'run_command' && typeof call.call.arguments?.command === 'string'
    && declared.has(call.call.arguments.command.trim()) && capturedCommandRevision(call) === workspaceRevision)
    .flatMap(call => [call.call.arguments.hasEnvironmentOverride ? '带有环境变量覆盖（env）' : '',
      call.call.arguments.background ? '在后台运行（background）' : '']).filter(Boolean);
}

function verificationEvidence(record, definition, goal, workspaceRevision, workspaceRoot) {
  const { configuration, events, intents, receipts } = record;
  const commandVerifier = definition.verifierRef === ENGINE_COMMAND_VERIFIER;
  const tools = new Set(definition.evidenceTools);
  const source = configuration.contextSources.find(item => item.sourceId === definition.contextSourceId);
  const intentByKey = new Map(intents.map(intent => [intent.operationKey, intent]));
  const receiptByKey = new Map(receipts.map(receipt => [receipt.operationKey, receipt]));
  const calls = [], context = [], declaredCalls = new Map();
  let unknownDeclaredCommand = false;
  // Give the host evidence for commands named in the original task even
  // after a long run. The host still owns command, cwd and revision matching.
  const namedCommands = commandVerifier ? new Set(Array.from(goal.matchAll(/`([^`\r\n]{1,1024})`/g), match => match[1].trim())) : null;
  if (definition.executorCommand) namedCommands?.add(definition.executorCommand);
  let available = EVIDENCE_BYTES, contextSeen = false;
  const append = (target, item) => {
    const size = Buffer.byteLength(canonical(item));
    if (size > available) return;
    available -= size;
    target.push(item);
  };
  for (let index = events.length - 1; index >= 0 && (available > 0 || namedCommands?.size); index--) {
    const event = events[index];
    if (event.kind !== 'effect.settled' || event.payload.status !== 'committed') continue;
    const { operationKey, kind } = event.payload;
    const receipt = receiptByKey.get(operationKey);
    if (receipt?.status !== 'committed') continue;
    if (source && !contextSeen && kind === 'context' && receipt.result.action === 'ready') {
      contextSeen = true;
      for (const message of receipt.result.messages ?? []) {
        if (message.kind !== 'context_contribution') continue;
        let fragment;
        try { fragment = JSON.parse(message.content); } catch { continue; }
        if (fragment.schemaVersion === CONTEXT_CONTRIBUTION_CONTRACT
          && fragment.sourceId === source.sourceId && fragment.bindingDigest === source.bindingDigest
          && fragment.purpose === 'context_only' && (fragment.expiresAt === undefined || fragment.expiresAt > Date.now())) {
          append(context, { sourceId: source.sourceId, item: fragment.item });
        }
      }
    }
    if (kind !== 'tool') continue;
    const admitted = intentByKey.get(operationKey)?.payload.calls, results = receipt.result.results;
    if (!Array.isArray(admitted) || !Array.isArray(results) || admitted.length !== results.length) continue;
    for (let offset = 0; offset < admitted.length; offset++) {
      const call = admitted[offset], result = results[offset];
      if (!tools.has(call.name) || !result || result.status === 'approval_required'
        || call.name === 'run_command' && result.content?.code === 'workspace_acceptance_receipt_reused'
          && result.content.executed === false) continue;
      // A command-based verifier needs the exact admitted arguments and the
      // observed workspace revision, not model-authored output or a preview.
      const boundCommand = commandVerifier && call.name === 'run_command';
      if (boundCommand && typeof call.arguments.command !== 'string') continue;
      const rawCommand = boundCommand ? call.arguments.command.trim() : null;
      const named = rawCommand !== null && (namedCommands.has(rawCommand)
        || rawCommand.endsWith(' 2>&1') && namedCommands.has(rawCommand.slice(0, -5)));
      if (!named && (calls.length >= 64 || available <= 0)) continue;
      const failedCommand = boundCommand && result.content?.exit_code > 0;
      const assertions = failedCommand ? testAssertionMismatches(result.content.stdout) : null;
      const syntaxLocations = failedCommand
        ? [...new Set([...pythonSyntaxLocations(result.content.stdout, workspaceRoot),
          ...pythonSyntaxLocations(result.content.stderr, workspaceRoot)])].slice(0, 4) : [];
      const entry = { operationKey: admitted.length > 1 ? `${operationKey}:call:${offset + 1}` : operationKey,
        eventId: event.eventId, call: boundCommand ? { name: call.name, arguments: {
          command: call.arguments.command,
          ...(call.arguments.cwd === undefined ? {} : { cwd: call.arguments.cwd }),
          ...(call.arguments.background === undefined ? {} : { background: call.arguments.background }),
          ...(call.arguments.env && Object.keys(call.arguments.env).length ? { hasEnvironmentOverride: true } : {}),
        } } : call, status: result.status,
        content: boundCommand ? { exit_code: result.content?.exit_code ?? null,
          status: result.content?.status ?? null, evidence_incomplete: result.content?.evidence_incomplete ?? true,
          ...(failedCommand ? { failedChecks: failedTestNames(result.content.stdout),
            numericMismatches: assertions.mismatches,
            ...(assertions.byTest.length ? { testMismatches: assertions.byTest } : {}),
            ...(assertions.stringsByTest.length ? { stringMismatches: assertions.stringsByTest } : {}),
            failedLocations: commandFailureLocations(result.content, workspaceRoot),
            ...(syntaxLocations.length ? { syntaxLocations } : {}) } : {}),
          ...(result.content?.executed === false && result.content?.retryable === false ? { execution_denied: true } : {}) }
          : result.content ?? null,
        ...(boundCommand ? { workspaceChangeObservation: result.workspaceChangeObservation ?? null } : {}) };
      if (named) {
        const key = canonical(entry.call.arguments);
        const prior = declaredCalls.get(key);
        const priorRevision = capturedCommandRevision(prior?.entry);
        const unknown = result.content?.executed !== false && !confirmedCommandOutcome(result);
        // A restored file state may match an earlier command receipt. Only
        // bypass a newer, fully confirmed receipt from a different revision.
        if ((!prior && declaredCalls.size < 64) || (workspaceRevision && priorRevision && priorRevision !== workspaceRevision
          && (unknown || capturedCommandRevision(entry) === workspaceRevision))) {
          declaredCalls.set(key, { entry, index });
          unknownDeclaredCommand ||= unknown;
        }
      } else append(calls, entry);
    }
  }
  if (!declaredCalls.size) return { calls, context, unknownDeclaredCommand };
  const ordered = [];
  available = EVIDENCE_BYTES;
  for (const item of context) available -= Buffer.byteLength(canonical(item));
  const declared = [...declaredCalls.values()].sort((left, right) => right.index - left.index).map(row => row.entry);
  for (const item of [...declared, ...calls]) {
    if (ordered.length >= 64) break;
    append(ordered, item);
  }
  return { calls: ordered, context, unknownDeclaredCommand };
}

function executorCommandEvidence(record, command, workspaceRoot) {
  const revision = record.snapshot.workspaceRevision;
  if (!command || !revision || hasUnsafeChildReceipt(record)) return { receipt: null, safeToSchedule: false };
  const { calls, unknownDeclaredCommand } = verificationEvidence(record, {
    verifierRef: ENGINE_COMMAND_VERIFIER, evidenceTools: ['run_command'], contextSourceId: null, executorCommand: command,
  }, '', revision, workspaceRoot);
  if (unknownDeclaredCommand) return { receipt: null, safeToSchedule: false };
  const matching = calls.filter(entry => {
    const args = entry.call.arguments;
    return args.command === command && !args.background && !args.hasEnvironmentOverride
      && resolve(workspaceRoot, args.cwd ?? '.') === workspaceRoot;
  });
  const latest = matching.find(entry => capturedCommandRevision(entry) === revision);
  if (!latest) return { receipt: null, safeToSchedule: matching.every(entry => capturedCommandRevision(entry) !== null) };
  const { exit_code, status, failedChecks, numericMismatches, failedLocations, syntaxLocations, testMismatches,
    stringMismatches } = latest.content;
  return { safeToSchedule: false, receipt: { command, workspace_revision: revision, event_id: latest.eventId, exit_code,
    ...(status === 'timed_out' ? { timed_out: true } : {}),
    ...(exit_code !== 0 ? { failed_checks: failedChecks ?? [], numeric_mismatches: numericMismatches ?? [],
      failed_locations: failedLocations ?? [], ...(syntaxLocations?.length ? { syntax_locations: syntaxLocations } : {}),
      ...(testMismatches?.length ? { test_mismatches: testMismatches } : {}),
      ...(stringMismatches?.length ? { string_mismatches: stringMismatches } : {}) } : {}) } };
}

export function observedExecutorCommand(record, command, workspaceRoot) {
  return executorCommandEvidence(record, command, workspaceRoot).receipt;
}

/** The delegated check approves the isolated revision only. Parent publication
 * and verification have their own authorization and evidence. */
export function executorVerificationPort({ store, workspace, isolated, verifyScope, binding, priorFailure }) {
  return {
    available: configuration => canonical(configuration.hostVerification ?? null) === canonical(binding),
    verify(request) {
      const { candidate, contract, snapshot, scope, runId, signal } = request;
      const item = contract.acceptance[0];
      const command = binding.executorCommand;
      signal.throwIfAborted();
      const record = store.load(scope, runId);
      const workspaceRevision = workspace.capture(request).revision;
      const currentRevision = workspaceRevision && workspaceRevision === candidate.workspaceRevision;
      const { receipt: currentReceipt, safeToSchedule } = currentRevision
        ? executorCommandEvidence(record, command, isolated.root) : { receipt: null, safeToSchedule: false };
      // The failed check is evidence for the exact draft revision. It never
      // certifies a new edit or schedules the original command again.
      const receipt = currentReceipt ?? (currentRevision && priorFailure?.workspace_revision === workspaceRevision ? priorFailure : null);
      const [path] = snapshot.workspaceModifiedPaths;
      const scopedPatch = snapshot.workspaceModifiedPaths.length === 1 && currentRevision && verifyScope(path, workspaceRevision);
      // After a cutoff, a delegated repair may need to observe the failure on
      // its starting revision before it can produce the first scoped patch.
      const initial = binding.executorInitialEvidence === 'declared-scope/v1' && snapshot.usage.modelCalls === 0
        && snapshot.context.executorInitialRead === workspaceRevision;
      const inheritedDraft = priorFailure?.workspace_revision === workspaceRevision && scopedPatch;
      const baseline = candidate.purpose === 'checkpoint' && (initial || snapshot.reasoningStallRetry && snapshot.continuations === 1)
        && typeof binding.executorTarget === 'string' && (snapshot.workspaceModifiedPaths.length === 0 || inheritedDraft) && currentRevision;
      const passed = receipt?.exit_code === 0 && scopedPatch;
      const failed = receipt != null && receipt.exit_code !== 0;
      const needsCheck = safeToSchedule && (baseline || binding.executorTarget === path && scopedPatch);
      signal.throwIfAborted();
      const status = passed ? 'passed' : failed ? 'failed' : needsCheck ? 'not_run' : 'blocked';
      const successfulCommand = receipt?.exit_code === 0;
      const reason = receipt?.timed_out ? 'executor_workspace_check_timed_out'
        : successfulCommand && !passed ? baseline ? 'executor_workspace_baseline_passed_without_patch'
          : 'executor_workspace_patch_outside_review_scope' : 'executor_workspace_check_' + status;
      const summary = failed
        ? [reason, ...(receipt.syntax_locations ?? []),
          ...(receipt.string_mismatches ?? []).map(({ test, shape }) => test + ' · ' + shape),
          ...receipt.failed_checks.filter(name => !receipt.string_mismatches?.some(item => item.test === name)),
          ...receipt.failed_locations,
          ...(receipt.test_mismatches ?? []).map(({ test, values }) => test + ' · ' + values),
          ...receipt.numeric_mismatches.filter(values => !receipt.test_mismatches?.some(item => item.values === values)),
        ].join(' · ').slice(0, 1000) : reason;
      return { candidateId: candidate.candidateId, contractRevision: contract.revision, binding: candidate.binding,
        workspaceRevision: candidate.workspaceRevision, workspaceDependency: 'required',
        status: passed ? 'passed' : failed ? 'failed' : 'unverified', reason,
        checks: [{ id: item.id, status, verifierId: item.verifierRef, verifierVersion: item.verifierVersion,
          verificationMethod: item.verificationMethod, safeSummary: summary, repairable: failed || needsCheck,
          evidenceRefs: successfulCommand || failed ? [receipt.event_id] : needsCheck ? [`workspace-revision:${workspaceRevision}`] : [] }] };
    },
  };
}

function passedCommandCheckpoint(request, definition, workspaceRevision) {
  const { snapshot, contract, candidate, runId } = request;
  const report = snapshot.verification;
  const item = contract.acceptance[0];
  const check = report?.checks[0];
  // The workspace-command verifier checks receipts independently of the
  // candidate's answer. Other verifiers may inspect the final answer itself.
  if (definition.verifierRef !== ENGINE_COMMAND_VERIFIER || !['1', '2'].includes(definition.verifierVersion)
    || definition.contextSourceId !== null || candidate.purpose === 'checkpoint'
    || contract.acceptance.length !== 1 || !item.required || item.verificationMethod !== 'deterministic'
    || !workspaceRevision || workspaceRevision !== candidate.workspaceRevision
    || workspaceRevision !== snapshot.checkpointWorkspaceRevision || snapshot.workspaceDirtySinceCheckpoint
    || snapshot.verificationToolCalls !== snapshot.usage.toolCalls
    || !report || report.status !== 'passed' || report.checks.length !== 1
    || report.contractRevision !== contract.revision || report.workspaceDependency !== 'required'
    || report.workspaceRevision !== workspaceRevision
    || !report.candidateId?.startsWith(`${runId}:checkpoint:${candidate.goalRevision}:`)
    || report.binding?.environmentDigest !== candidate.binding.environmentDigest
    || check?.id !== item.id || check.status !== 'passed' || !check.evidenceRefs?.length
    || check.verifierId !== item.verifierRef || check.verifierVersion !== item.verifierVersion
    || check.verificationMethod !== item.verificationMethod) return null;
  return report;
}

export function engineVerificationPort(store, callHostVerification, digest, captureWorkspaceRevision, scopeChanges, workspaceRoot) {
  return {
    available: configuration => !!configuration.hostVerification,
    async verify(request) {
      const { scope, runId } = request;
      const authority = request.snapshot.verification ? store.authority?.(scope, runId) : undefined;
      const record = authority ?? store.load(scope, runId);
      const bound = record.configuration.hostVerification;
      const item = request.contract.acceptance[0];
      const candidate = request.candidate;
      invariant(bound && item?.verifierRef === bound.verifierRef
        && item.verifierVersion === bound.verifierVersion && candidate.binding, 'engine_verification_unbound');
      const { workspaceScopePath, ...definition } = bound;
      const commandVerifier = definition.verifierRef === ENGINE_COMMAND_VERIFIER;
      let workspaceRevision = null;
      if (commandVerifier) {
        try { workspaceRevision = captureWorkspaceRevision(request); }
        catch { request.signal.throwIfAborted(); }
      }
      function requireWorkspaceScope(report) {
        if (report.status !== 'passed' || workspaceScopePath === undefined) return report;
        let outside = null;
        try {
          const changed = scopeChanges?.(runId, workspaceScopePath);
          if (workspaceRevision && workspaceRevision === captureWorkspaceRevision(request)) outside = changed ?? null;
        } catch { request.signal.throwIfAborted(); }
        if (outside?.length === 0) return report;
        const reason = outside === null ? 'workspace_scope_unconfirmed' : 'workspace_scope_changed';
        const safeSummary = outside === null
          ? 'The acceptance command passed, but the current workspace cannot be compared with its initial scope.'
          : 'The acceptance command passed. Changes remain outside the requested file '
            + JSON.stringify(workspaceScopePath) + ': ' + outside.slice(0, 4).map(path =>
              JSON.stringify(redactDiagnosticText(path, 192))).join(', ')
            + (outside.length > 4 ? ' and ' + (outside.length - 4) + ' other paths.' : '.');
        return { ...report, status: 'unverified', reason, failureFingerprint: digest([reason, workspaceScopePath]),
          checks: report.checks.map(check => ({ ...check, status: 'blocked', repairable: false,
            safeSummary, evidence: { reason, commandPassed: true } })) };
      }
      const checkpoint = commandVerifier && passedCommandCheckpoint(request, definition, workspaceRevision);
      if (checkpoint) {
        request.signal.throwIfAborted();
        return requireWorkspaceScope({ ...checkpoint, candidateId: candidate.candidateId, binding: candidate.binding });
      }
      const { unknownDeclaredCommand, ...evidence } = verificationEvidence(authority ? store.load(scope, runId) : record,
        definition, request.snapshot.goal, workspaceRevision, workspaceRoot);
      const input = { contract: ENGINE_VERIFICATION, runId: request.runId,
        operationKey: request.operationKey, definition, candidateId: candidate.candidateId,
        contractRevision: request.contract.revision, candidateBinding: candidate.binding,
        goal: request.snapshot.goal, goalRevision: request.snapshot.goalRevision,
        evidence,
        ...(commandVerifier ? { workspaceRevision } : {}) };
      const inputDigest = digest(input);
      const base = { candidateId: candidate.candidateId, contractRevision: request.contract.revision,
        binding: candidate.binding, workspaceRevision: candidate.workspaceRevision,
        workspaceDependency: commandVerifier ? 'required' : 'none' };
      const unavailable = { status: 'blocked', reason: 'host_verification_unavailable',
        safeSummary: 'The bound host could not verify the requested result.', evidenceRefs: [] };
      let result = unavailable, needsCommandEvidence = false;
      try {
        const reply = await callHostVerification({ ...input, inputDigest }, TIMEOUT_MS, request.signal);
        if (reply?.contract === ENGINE_VERIFICATION && reply.operationKey === request.operationKey
          && reply.inputDigest === inputDigest && ['passed', 'failed', 'blocked'].includes(reply.status)
          && typeof reply.reason === 'string' && ID.test(reply.reason)
          && typeof reply.safeSummary === 'string' && reply.safeSummary.length <= 2048
          && Array.isArray(reply.evidenceRefs) && reply.evidenceRefs.length <= 16
          && reply.evidenceRefs.every(ref => typeof ref === 'string' && ref.trim() && ref.length <= 256)
          && (reply.status === 'blocked' || reply.evidenceRefs.length > 0)) {
          if (!commandVerifier || reply.status === 'blocked'
            || workspaceRevision && workspaceRevision === captureWorkspaceRevision(request)) {
            result = reply;
            // The verifier's full-workspace revision and the candidate's
            // delivery-subject revision are separate observations.
            const missingCommand = commandVerifier && ['1', '2'].includes(definition.verifierVersion)
              && reply.status === 'blocked' && reply.reason === 'acceptance_command_not_observed';
            if (missingCommand && unknownDeclaredCommand) result = { ...reply, reason: 'acceptance_command_outcome_unconfirmed',
              safeSummary: 'An earlier acceptance command has no confirmed outcome. Inspect the original execution before scheduling another check.' };
            else needsCommandEvidence = missingCommand && !!workspaceRevision && workspaceRevision === captureWorkspaceRevision(request);
          }
        }
      } catch {
        request.signal.throwIfAborted();
      }
      const failedReceipts = commandVerifier && workspaceRevision && result.status === 'failed' ? input.evidence.calls.filter(call =>
        result.evidenceRefs.includes(call.eventId) && capturedCommandRevision(call) === workspaceRevision && call.content.exit_code !== 0) : [];
      // A run of the declared command that replaced the environment or ran in the
      // background is not acceptance evidence. Name that, or the model repeats the run.
      const alteredRuns = needsCommandEvidence
        ? alteredDeclaredRuns(input.evidence.calls, request.snapshot.goal, workspaceRevision) : [];
      const failedChecks = [...new Set(failedReceipts.flatMap(call => call.content.failedChecks ?? []))].sort();
      const locations = [...new Set(failedReceipts.flatMap(call => call.content.failedLocations ?? []))].slice(0, 4);
      const testMismatches = [...new Set(failedReceipts.flatMap(call => (call.content.testMismatches ?? [])
        .map(({ test, values }) => test + ' · ' + values)))].slice(0, 4);
      const stringDetails = new Map(failedReceipts.flatMap(call => call.content.stringMismatches ?? [])
        .map(({ test, shape }) => [test + ' · ' + shape, test]));
      const stringMismatches = [...stringDetails.keys()].slice(0, 4);
      const otherFailures = failedChecks.filter(name => !stringMismatches.some(detail => stringDetails.get(detail) === name));
      const mismatches = [...new Set(failedReceipts.flatMap(call => (call.content.numericMismatches ?? [])
        .filter(values => !call.content.testMismatches?.some(item => item.values === values))))].slice(0, 4);
      const syntax = [...new Set(failedReceipts.flatMap(call => call.content.syntaxLocations ?? []))].slice(0, 4);
      const safeSummary = (result.safeSummary
        + (alteredRuns.length ? ' 当前版本上的验收命令' + [...new Set(alteredRuns)].join('、')
          + '，不能作为验收依据。请不带 env、不使用 background，在工作区根目录前台重新运行该命令。' : '')
        + (syntax.length ? ' 语法错误：' + syntax.join('、') : '')
        + (stringMismatches.length ? ' 字符串断言：' + stringMismatches.join('、') : '')
        + (otherFailures.length ? ' 失败测试：' + otherFailures.join('、') : '')
        + (locations.length ? ' 断言位置：' + locations.join('、') : '')
        + (testMismatches.length ? ' 各用例数值断言（实际值 ≠ 期望值）：' + testMismatches.join('、') : '')
        + (mismatches.length ? ' 数值断言（实际值 ≠ 期望值）：' + mismatches.join('、') : '')).slice(0, 2048);
      return requireWorkspaceScope({ ...base, status: result.status === 'blocked' ? 'unverified' : result.status,
        reason: result.reason, failureFingerprint: digest([definition, result.status, result.reason, failedChecks]),
        checks: [{ id: item.id, status: needsCommandEvidence ? 'not_run' : result.status, verifierId: item.verifierRef, verifierVersion: item.verifierVersion,
          verificationMethod: item.verificationMethod, evidence: { reason: result.reason },
          evidenceRefs: needsCommandEvidence ? [`workspace-revision:${workspaceRevision}`] : result.evidenceRefs,
          safeSummary, repairable: needsCommandEvidence || result.status === 'failed' }] });
    },
  };
}
