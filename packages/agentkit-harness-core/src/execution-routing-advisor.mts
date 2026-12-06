import type { Message, RunSnapshot, Usage, VerificationReport } from './contracts.mjs';
import type { ExecutionRoutingEvidence } from './execution-routing-evidence.mjs';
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
  select(runId: string, evidence: RoutingAdvisorEvidence & { priorConsultations: number; priorAdvisorModelId?: string }, signal: AbortSignal):
    Promise<{ modelId: string; firstAdviceMs?: number } | null>;
  consult(request: { runId: string; modelId: string; consultationId: string; evidence: RoutingAdvisorEvidence; signal: AbortSignal }):
    Promise<{ diagnosis: string; usage: Usage | null }>;
}

export const MAX_ADVISOR_FIRST_ADVICE_MS = 2500;

export type RoutingConsultation = {
  id: string;
  modelId: string;
  status: 'dispatched' | 'completed' | 'unconfirmed';
  staleDiagnostic?: string;
};

export function routingAdvisorSubject(snapshot: RunSnapshot, digest: (value: unknown) => string) {
  const report = snapshot.verification;
  if (snapshot.workspaceDirtySinceCheckpoint || !snapshot.workspaceRevision || report?.status !== 'failed'
    || report.workspaceRevision !== snapshot.workspaceRevision || !report.failureFingerprint) return null;
  return { goalRevision: snapshot.goalRevision, workspaceRevision: snapshot.workspaceRevision,
    failureFingerprint: report.failureFingerprint, diagnosticDigest: digest(routingAdvisorChecks(report)) };
}

export function currentPendingRepairAdvice(snapshot: RunSnapshot) {
  const advice = snapshot.context.pendingRepairAdvice;
  if (!advice || typeof advice !== 'object' || Array.isArray(advice) || snapshot.workspaceDirtySinceCheckpoint
    || advice.goalRevision !== snapshot.goalRevision || advice.workspaceRevision !== snapshot.workspaceRevision
    || snapshot.verification?.status !== 'failed' || snapshot.verification.workspaceRevision !== snapshot.workspaceRevision
    || advice.fingerprint !== snapshot.verification.failureFingerprint) return undefined;
  return advice;
}

export function currentRoutingAdvisorObservation(snapshot: RunSnapshot, message: Message, digest: (value: unknown) => string): boolean {
  if (message.kind !== 'routing_advisor_observation') return true;
  if (message.role !== 'user' || message.history) return false;
  const current = routingAdvisorSubject(snapshot, digest);
  if (!current) return false;
  try {
    const record = JSON.parse(message.content);
    const subject = record?.subject;
    if (subject !== undefined) return subject?.goalRevision === current.goalRevision && subject.workspaceRevision === current.workspaceRevision
      && subject.failureFingerprint === current.failureFingerprint && subject.diagnosticDigest === current.diagnosticDigest;
  } catch { return false; }
  // Earlier runtimes only bound pending scoped repair advice to its subject.
  const pending = snapshot.context.pendingRepairAdvice;
  return !!pending && typeof pending === 'object' && !Array.isArray(pending) && pending.goalRevision === current.goalRevision
    && pending.workspaceRevision === current.workspaceRevision && pending.fingerprint === current.failureFingerprint
    && pending.messageDigest === digest(message.content);
}

export function routingAdvisorChecks(report: VerificationReport): RoutingAdvisorEvidence['checks'] {
  return report.checks.filter(check => check.status === 'failed' && check.verificationMethod === 'deterministic'
    && (check.repairable || report.repairable) && check.evidenceRefs?.length && check.safeSummary?.trim())
    .slice(0, 4).map(check => ({ id: check.id, summary: check.safeSummary!.trim().slice(0, 900) }));
}

export function routingAdvisorInferenceStalled(evidence: ExecutionRoutingEvidence): boolean {
  return evidence.pureCutoffsWithoutProgress >= 2
    || evidence.pureCutoffsWithoutProgress === 1 && (evidence.failure?.failedEdits ?? 0) > 0;
}

export function routingAdvisorHasStalled(snapshot: RunSnapshot, diagnosticDigest: string): boolean {
  const routing = snapshot.executionRoutingEvidence;
  if (!routing || routing.goalRevision !== snapshot.goalRevision) return false;
  const diagnostic = routing.failure?.advisorDiagnostic;
  return routing.pureCutoffsWithoutProgress >= 2 || diagnostic?.digest === diagnosticDigest
    && (diagnostic.repeated || routingAdvisorInferenceStalled(routing));
}

export function routingConsultationEvidence(snapshot: RunSnapshot): RoutingAdvisorEvidence | null {
  const routing = snapshot.executionRoutingEvidence;
  const failure = routing?.failure;
  const report = snapshot.verification;
  // A stalled inference leaves the independently checked revision intact.
  // Waiting for another edit and failed check defeats advice at this boundary.
  const stalledOnCurrentCheck = routing?.boundary === 'reasoning-cutoff' && routingAdvisorInferenceStalled(routing);
  if (!failure || report?.status !== 'failed' || routing.goalRevision !== snapshot.goalRevision
    || routing.boundary !== 'verification-failure' && !stalledOnCurrentCheck
    || snapshot.phase !== 'preparing_context' || snapshot.pendingIntent || snapshot.pendingInteraction
    || snapshot.toolReconciliation || snapshot.pendingTools.length || snapshot.workspaceDirtySinceCheckpoint
    || snapshot.workspaceRevision !== failure.workspaceRevision
    || report.failureFingerprint !== failure.fingerprint || report.workspaceRevision !== failure.workspaceRevision) return null;
  const checks = routingAdvisorChecks(report);
  if (!checks.length) return null;
  const objective = redactDiagnosticText(snapshot.goal.trim(), 1000);
  return { fingerprint: failure.fingerprint, workspaceRevision: failure.workspaceRevision, failedEdits: failure.failedEdits,
    goalRevision: routing.goalRevision, checks, ...(objective ? { objective } : {}) };
}
