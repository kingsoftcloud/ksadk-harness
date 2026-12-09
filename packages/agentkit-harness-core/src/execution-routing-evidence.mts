import type { ModelResult, RunConfiguration, RunSnapshot, VerificationReport } from './contracts.mjs';
import { reasoningOnlyCutoff } from './output-recovery.mjs';
import { boundWorkspaceReceiptDelivery } from './verification.mjs';
import { routingAdvisorChecks } from './execution-routing-advisor.mjs';

export interface ExecutionRoutingEvidence {
  goalRevision: number;
  operationKey: string;
  boundary: 'reasoning-cutoff' | 'verification-failure' | 'progress';
  pureCutoffsWithoutProgress: number;
  inputTokens?: number;
  cutoffIncident?: string;
  repeatedVerificationFailure?: true;
  passedChecks: string[];
  failure: { fingerprint: string; workspaceRevision: string; failedEdits: number;
    advisorDiagnostic?: { digest: string; repeated: boolean } } | null;
}

function current(snapshot: RunSnapshot) {
  const evidence = snapshot.executionRoutingEvidence;
  return evidence?.goalRevision === snapshot.goalRevision ? evidence : undefined;
}

function needsVerifiedProgress(snapshot: RunSnapshot, config: RunConfiguration | undefined): boolean {
  return config?.outputRecoveryPolicy === 'response-boundary/v9' && boundWorkspaceReceiptDelivery(snapshot, config);
}

export function modelRoutingEvidence(snapshot: RunSnapshot, result: ModelResult, operationKey: string,
  config?: RunConfiguration): ExecutionRoutingEvidence | undefined {
  const previous = current(snapshot);
  if (result.kind === 'provider_retryable_error' || result.kind === 'provider_terminal_error'
    || result.kind === 'user_abort' || result.kind === 'policy_abort') return undefined;
  const inputTokens = Number.isSafeInteger(result.usage.inputTokens) && result.usage.inputTokens > 0
    ? result.usage.inputTokens : previous?.inputTokens;
  if (reasoningOnlyCutoff(result, true)) {
    return { goalRevision: snapshot.goalRevision, operationKey, boundary: 'reasoning-cutoff',
      pureCutoffsWithoutProgress: (previous?.pureCutoffsWithoutProgress ?? 0) + 1,
      ...(inputTokens === undefined ? {} : { inputTokens }),
      cutoffIncident: previous?.pureCutoffsWithoutProgress ? previous.cutoffIncident ?? previous.operationKey : operationKey,
      passedChecks: previous?.passedChecks ?? [], failure: previous?.failure ?? null };
  }
  // A proposed edit or another read is not evidence that a failed check
  // improved. Preserve the incident while the authorized verifier catches up.
  if (previous?.pureCutoffsWithoutProgress && needsVerifiedProgress(snapshot, config))
    return inputTokens === undefined || inputTokens === previous.inputTokens ? undefined : { ...previous, inputTokens };
  if (inputTokens === undefined && !previous?.pureCutoffsWithoutProgress) return undefined;
  if (inputTokens === previous?.inputTokens && !previous?.pureCutoffsWithoutProgress) return undefined;
  return { goalRevision: snapshot.goalRevision, operationKey, boundary: 'progress', pureCutoffsWithoutProgress: 0,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    passedChecks: previous?.passedChecks ?? [], failure: previous?.failure ?? null };
}

export function verificationRoutingEvidence(snapshot: RunSnapshot, config: RunConfiguration, report: VerificationReport,
  changes: Partial<RunSnapshot>, operationKey: string, digest: (value: unknown) => string): ExecutionRoutingEvidence | undefined {
  if (changes.verificationToolCalls !== snapshot.usage.toolCalls) return undefined;
  const required = new Set(config.contract.acceptance.filter(item => item.required).map(item => item.id));
  const checks = report.checks.filter(check => required.has(check.id)
    && check.verificationMethod === 'deterministic' && check.evidenceRefs?.length);
  const previous = current(snapshot);
  const passedChecks = checks.filter(check => check.status === 'passed').map(check => check.id).sort();
  if (passedChecks.some(id => !previous?.passedChecks.includes(id)) || changes.outcome === 'verified') {
    return { goalRevision: snapshot.goalRevision, operationKey, boundary: 'progress',
      pureCutoffsWithoutProgress: 0, ...(previous?.inputTokens === undefined ? {} : { inputTokens: previous.inputTokens }),
      passedChecks, failure: null };
  }
  const fingerprint = report.failureFingerprint;
  const workspaceRevision = report.workspaceRevision;
  if (!fingerprint?.trim() || !workspaceRevision || report.status !== 'failed'
    || !checks.some(check => check.status === 'failed' && (check.repairable || report.repairable) && check.safeSummary?.trim()))
    return undefined;
  const priorFailure = previous?.failure;
  const sameRevision = priorFailure?.workspaceRevision === workspaceRevision;
  const sameFailure = priorFailure?.fingerprint === fingerprint;
  if (sameRevision && sameFailure) return undefined;
  const diagnostic = digest(routingAdvisorChecks(report));
  const cutoffs = needsVerifiedProgress(snapshot, config) ? previous?.pureCutoffsWithoutProgress ?? 0 : 0;
  return { goalRevision: snapshot.goalRevision, operationKey, boundary: 'verification-failure',
    pureCutoffsWithoutProgress: cutoffs,
    ...(cutoffs && previous?.cutoffIncident ? { cutoffIncident: previous.cutoffIncident } : {}),
    ...(previous?.inputTokens === undefined ? {} : { inputTokens: previous.inputTokens }),
    // A different failed test still means the edited revision did not pass.
    // Keep exact diagnostic repetition separate from the failed-edit count.
    passedChecks, failure: { fingerprint, workspaceRevision,
      failedEdits: priorFailure ? priorFailure.failedEdits + Number(!sameRevision) : 0,
      advisorDiagnostic: { digest: diagnostic,
        repeated: sameFailure && priorFailure?.advisorDiagnostic?.digest === diagnostic } } };
}

/** Project the persisted verifier diagnostic into the RouteMind policy request. */
export function routingTakeoverEvidence(evidence: ExecutionRoutingEvidence): ExecutionRoutingEvidence {
  return evidence.boundary === 'verification-failure' && evidence.failure?.advisorDiagnostic?.repeated === true
    ? { ...evidence, repeatedVerificationFailure: true } : evidence;
}
