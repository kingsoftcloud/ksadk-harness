import type { Message, ToolCall } from './contracts.mjs';

type CommandCheck = { command: string; cwd: string; exitCode: number };
type CommandObservation = { check: CommandCheck; directLocalLauncher: boolean; fallbackCommand?: string };

// Recognize explicit check invocations. Shell pipelines and arbitrary command
// chains can hide a failing exit code, so their outer status cannot qualify.
const checkRunners = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test(?::[\w-]+)?|lint|check)(?:\s|$)/,
  /^(?:node|bun|deno)\s+(?:--test\b|(?:[\w./-]+\/)?(?:test[-\w.]*|[\w.-]+\.test)\.[cm]?[jt]s)(?:\s|$)/,
  /^(?:python3?\s+-m\s+)?pytest(?:\s|$)/,
  /^(?:npx\s+(?:--no-install\s+)?)?playwright\s+test(?:\s|$)/,
];
const explicitExit = /^([^;&|<>\r\n]+)[ \t]+>[ \t]*[\w./-]+[ \t]+2>&1[ \t]*;[ \t]*echo "EXIT=\$\?"(?:[ \t]*;[^\r\n]*)?$/;

function observedCheck(call: ToolCall, message: Message): CommandObservation | null {
  const value = call.arguments.command;
  if (typeof value !== 'string' || value.length > 4096 || call.arguments.background === true
    || message.toolOutcome && message.toolOutcome !== 'ok') return null;
  let receipt;
  try { receipt = JSON.parse(message.content); } catch { return null; }
  if (!receipt || !['sandbox/local_process', 'sandbox/e2b'].includes(receipt.backend)
    || receipt.ok !== true || receipt.evidence_incomplete !== false || receipt.command !== value
    || (receipt.status !== undefined && !['completed', 'failed'].includes(receipt.status))
    || !Number.isSafeInteger(receipt.exit_code) || receipt.exit_code < 0) return null;

  const cd = /^cd[ \t]+([-\w./]+)[ \t]*&&[ \t]*/.exec(value.trim());
  const shell = value.trim().slice(cd?.[0].length ?? 0);
  const captured = explicitExit.exec(shell);
  const command = captured ? captured[1]!.trim() : shell;
  if (/[;&|<>\r\n\x60$]/.test(command) || !checkRunners.some(pattern => pattern.test(command))) return null;
  const exitCode = captured
    ? Number(typeof receipt.stdout === 'string' ? /^EXIT=(\d+)\r?(?:\n|$)/.exec(receipt.stdout)?.[1] : undefined)
    : receipt.exit_code;
  if (!Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) return null;
  const cwd = cd?.[1] ?? (typeof call.arguments.cwd === 'string' ? call.arguments.cwd : '.');
  const directLocalLauncher = !cd && !captured && receipt.backend === 'sandbox/local_process'
    && call.arguments.env == null && call.arguments.sandbox_permissions == null;
  const observation: CommandObservation = { check: { command, cwd, exitCode }, directLocalLauncher };
  // A failed assertion and a missing launcher are different. Only retire a
  // shell-confirmed launcher failure after the same check actually ran.
  if (exitCode === 127 && directLocalLauncher) {
    const match = /^(python3?)([ \t]+-m[ \t]+pytest(?:[ \t].*)?)$/.exec(command);
    const missing = typeof receipt.stderr === 'string'
      ? /^(?:\/[^:\r\n]+\/)?bash:(?: line \d+:)? (python3?): command not found\r?\n?$/.exec(receipt.stderr)
      : null;
    if (match && missing?.[1] === match[1]) {
      observation.fallbackCommand = (match[1] === 'python' ? 'python3' : 'python') + match[2];
    }
  }
  return observation;
}

/** These are repair signals from committed tool results. They never qualify
 * formal acceptance or infer a failed check from assistant prose. */
export function failedDeliveryCommands(messages: Message[]): CommandCheck[] {
  const pending = new Map<string, ToolCall>();
  const latest = new Map<string, { observation: CommandObservation; order: number }>();
  const commandKey = (cwd: string, command: string) => JSON.stringify([cwd, command]);
  let order = 0;
  for (const message of messages) {
    // A fresh turn may point at another task, even in the same workspace.
    // Durable resume of the current Run retains these original messages.
    if (message.history) continue;
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) if (call.name === 'run_command') pending.set(call.callId, call);
    } else if (message.role === 'tool' && message.name === 'run_command' && message.callId) {
      const call = pending.get(message.callId);
      if (!call) continue;
      pending.delete(message.callId);
      const observation = observedCheck(call, message);
      if (observation) {
        const { cwd, command } = observation.check;
        latest.set(commandKey(cwd, command), { observation, order: order++ });
      }
    }
  }
  const failures = [];
  for (const entry of latest.values()) {
    const { check, fallbackCommand } = entry.observation;
    if (check.exitCode === 0) continue;
    const fallback = fallbackCommand ? latest.get(commandKey(check.cwd, fallbackCommand)) : undefined;
    if (fallback && fallback.order > entry.order && fallback.observation.directLocalLauncher
      && fallback.observation.check.exitCode === 0) continue;
    failures.push(check);
  }
  return failures.slice(-8);
}
