import type { ModelResult, RunConfiguration, RunSnapshot, VerificationReport } from './contracts.mjs';
import { reasoningOnlyCutoff } from './output-recovery.mjs';

export interface ExecutionRoutingEvidence {
  goalRevision: number;
  operationKey: string;
  boundary: 'reasoning-cutoff' | 'verification-failure' | 'progress';
  pureCutoffsWithoutProgress: number;
  inputTokens?: number;
  cutoffIncident?: string;
  repeatedVerificationFailure?: true;
  passedChecks: string[];
  failure: { fingerprint: string; workspaceRevision: string; failedEdits: number } | null;
}

function current(snapshot: RunSnapshot) {
  const evidence = snapshot.executionRoutingEvidence;
  return evidence?.goalRevision === snapshot.goalRevision ? evidence : undefined;
}

export function modelRoutingEvidence(snapshot: RunSnapshot, result: ModelResult, operationKey: string): ExecutionRoutingEvidence | undefined {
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
  if (inputTokens === undefined && !previous?.pureCutoffsWithoutProgress) return undefined;
  if (inputTokens === previous?.inputTokens && !previous?.pureCutoffsWithoutProgress) return undefined;
  return { goalRevision: snapshot.goalRevision, operationKey, boundary: 'progress', pureCutoffsWithoutProgress: 0,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    passedChecks: previous?.passedChecks ?? [], failure: previous?.failure ?? null };
}

export function verificationRoutingEvidence(snapshot: RunSnapshot, config: RunConfiguration, report: VerificationReport,
  changes: Partial<RunSnapshot>, operationKey: string): ExecutionRoutingEvidence | undefined {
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
  const priorFailure = previous?.failure?.fingerprint === fingerprint ? previous.failure : null;
  if (priorFailure?.workspaceRevision === workspaceRevision) return undefined;
  return { goalRevision: snapshot.goalRevision, operationKey, boundary: 'verification-failure',
    pureCutoffsWithoutProgress: 0, ...(previous?.inputTokens === undefined ? {} : { inputTokens: previous.inputTokens }),
    passedChecks, failure: { fingerprint, workspaceRevision, failedEdits: priorFailure ? priorFailure.failedEdits + 1 : 0 } };
}
