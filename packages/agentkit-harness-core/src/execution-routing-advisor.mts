import type { RunSnapshot, Usage, VerificationReport } from './contracts.mjs';
import { redactDiagnosticText } from './error-presentation.mjs';

export interface RoutingAdvisorEvidence {
  fingerprint: string;
  goalRevision: number;
  workspaceRevision: string;
  failedEdits: number;
  objective?: string;
  checks: { id: string; summary: string }[];
}

export interface RoutingAdvisorPort {
  enabled?(runId: string): boolean;
  select(runId: string, evidence: RoutingAdvisorEvidence, signal: AbortSignal): Promise<{ modelId: string } | null>;
  consult(request: { runId: string; modelId: string; consultationId: string; evidence: RoutingAdvisorEvidence; signal: AbortSignal }):
    Promise<{ diagnosis: string; usage: Usage | null }>;
}

export type RoutingConsultation = {
  id: string;
  modelId: string;
  status: 'dispatched' | 'completed' | 'unconfirmed';
  staleDiagnostic?: string;
};

export function routingAdvisorChecks(report: VerificationReport): RoutingAdvisorEvidence['checks'] {
  return report.checks.filter(check => check.status === 'failed' && check.verificationMethod === 'deterministic'
    && (check.repairable || report.repairable) && check.evidenceRefs?.length && check.safeSummary?.trim())
    .slice(0, 4).map(check => ({ id: check.id, summary: check.safeSummary!.trim().slice(0, 900) }));
}

export function routingAdvisorHasStalled(snapshot: RunSnapshot, diagnosticDigest: string): boolean {
  const routing = snapshot.executionRoutingEvidence;
  if (!routing || routing.goalRevision !== snapshot.goalRevision) return false;
  const diagnostic = routing.failure?.advisorDiagnostic;
  return routing.pureCutoffsWithoutProgress >= 2 || diagnostic?.repeated === true && diagnostic.digest === diagnosticDigest;
}

export function routingConsultationEvidence(snapshot: RunSnapshot): RoutingAdvisorEvidence | null {
  const routing = snapshot.executionRoutingEvidence;
  const failure = routing?.failure;
  const report = snapshot.verification;
  if (!failure || !report || routing.goalRevision !== snapshot.goalRevision || routing.boundary !== 'verification-failure'
    || snapshot.phase !== 'preparing_context' || snapshot.pendingIntent || snapshot.pendingInteraction
    || snapshot.toolReconciliation || snapshot.workspaceRevision !== failure.workspaceRevision
    || report.failureFingerprint !== failure.fingerprint || report.workspaceRevision !== failure.workspaceRevision) return null;
  const checks = routingAdvisorChecks(report);
  if (!checks.length) return null;
  const objective = redactDiagnosticText(snapshot.goal.trim(), 1000);
  return { fingerprint: failure.fingerprint, workspaceRevision: failure.workspaceRevision, failedEdits: failure.failedEdits,
    goalRevision: routing.goalRevision, checks, ...(objective ? { objective } : {}) };
}
