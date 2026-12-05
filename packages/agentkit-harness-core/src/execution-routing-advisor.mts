import type { RunSnapshot, Usage } from './contracts.mjs';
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
};

export function routingConsultationEvidence(snapshot: RunSnapshot): RoutingAdvisorEvidence | null {
  const routing = snapshot.executionRoutingEvidence;
  const failure = routing?.failure;
  const report = snapshot.verification;
  if (!failure || !report || routing.goalRevision !== snapshot.goalRevision || routing.boundary !== 'verification-failure'
    || snapshot.phase !== 'preparing_context' || snapshot.pendingIntent || snapshot.pendingInteraction
    || snapshot.toolReconciliation || snapshot.workspaceRevision !== failure.workspaceRevision
    || report.failureFingerprint !== failure.fingerprint || report.workspaceRevision !== failure.workspaceRevision) return null;
  const checks = report.checks.filter(check => check.status === 'failed' && check.verificationMethod === 'deterministic'
    && (check.repairable || report.repairable) && check.evidenceRefs?.length && check.safeSummary?.trim())
    .slice(0, 4).map(check => ({ id: check.id, summary: check.safeSummary!.trim().slice(0, 900) }));
  if (!checks.length) return null;
  const objective = redactDiagnosticText(snapshot.goal.trim(), 1000);
  return { ...failure, goalRevision: routing.goalRevision, checks, ...(objective ? { objective } : {}) };
}
