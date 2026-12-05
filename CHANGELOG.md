# Changelog

## Unreleased

- Use the delivery reserve to run declared acceptance once for the current workspace after a model yields at the recovery deadline. Reuse recorded results on resume.
- Give owned children a bounded cancellation window at the parent deadline. Keep the original cancellation and known receipts across reconnects.
- In RouteMind lead mode, wait for a merged patch before scheduling acceptance. A lead can repair after the child has settled with failure when time and existing permissions allow.

- Recover from empty output-limit responses within the actual time left for execution.
  Leave the verification reserve available and ignore incomplete recovery tool calls.
- Give context summaries their own admitted model route and context-fitted output allowance.
- Preview long successful historical tool results in summary input and keep full receipts available for recovery.

- Compact committed TodoWrite receipts across engine protocols and preserve bounded command exit evidence when output is archived.
- Keep the full objective in v2 continuity records and identify missing web roots in delivery validation feedback.
- Add local-development/v3 without per-command rlimits and use it for the engine. The 1 GiB
  address-space cap killed ordinary runtimes such as Node/npm before tests started. The
  wall-clock timeout, output cap, process-group cleanup and governed command pre-check stay;
  earlier profiles and explicit Host limits keep their values.
- New openai-chat Runs use split-after-history/v1: fixed run facts are sent once before history
  and only non-empty current state after it, so the fixed part stays in the provider prompt cache.
  Admitted Runs keep their placement.
- Omit repeated command text and private process-control details from local command results
  sent to the model. Preserve paging handles after completion, including the task ID and
  output cursors. Workspace results, external tool payloads, and stored receipts are preserved.

## 0.0.48 - 2026-12-04

- Use a consistent monochrome Kingsoft Cloud mark for thinking, model retries and context compaction. Show live reasoning beside the mark, keep retry information readable, and respect reduced-motion preferences.
- Keep live answer text visible until the committed answer replaces it. Closing a model request no longer briefly clears the response.

## 0.0.47 - 2026-12-04

- Show thinking with a monochrome Kingsoft Cloud mark and show verification status for runs with required checks.
- Resume output-truncated work within the remaining task deadline.
- Give new runs a 20,000-token recent-history budget and count image tokens separately from upload bytes.

## 0.0.46

- Reconcile repeated Responses argument prefixes against the sealed tool call.
- Apply queued text guidance in order at the first safe model boundary, without replaying tools or sending superseded requests.
- Expose the origin of desktop approval requirements for permission changes inside a running task.
- Show runnable HTML deliveries with a sidebar preview and a copyable browser link.

## 0.0.45

- Continue delivery after a later, equivalent local pytest command succeeds when the earlier launcher was missing.
- Show missing verification in the conversation and keep retry and compaction labels legible in both themes.
- Preserve explicit file and command approval denials so the model can continue without asking again for the denied action.
- Avoid a redundant journal read after ordinary tool calls and reuse a current, passed workspace-command checkpoint for the final draft.
- Set `AGENTKIT_ENGINE_TIMINGS=1` to log per-stage timings to the engine diagnostic stream.

## 0.0.44 - 2026-12-02

- Give new official Runs a short, bounded backoff for temporary provider rate
  limits in model requests and context compaction. Preserve upstream retry
  deadlines across restarts and keep the normal provider error budget separate.

## 0.0.29 - 2026-11-23

- Start Star Harness on Windows using ACL-validated private state paths while preserving file flushes and SQLite durability.
- Persist Windows workspace tool results with native filesystem paths, including approval receipts and Run recovery.
- Keep the POSIX command backend available on supported hosts and omit it from the Windows engine tool catalog.

## 0.0.28 - 2026-11-20

- Bound individual SSE frames and assembled model output so a valid long response can finish even when transport overhead exceeds 8 MiB.
- Report response size failures separately from protocol errors. Retry an oversized, unexecuted tool batch once with guidance to split edits when the model binding supports safe replay. Pause resumable Runs if that retry also exceeds the limit.
- Allow escaped SSE terminal snapshots without increasing assembled-content retention. Continue safe task requests within their output recovery budget when stream limits are reached.
- Preserve E2B command exit status and cursor access when foreground logs exceed the inline attachment budget.

## 0.0.27 - 2026-11-19

- Publish a signed Studio upgrade manifest with a matching engine and task UI.

## 0.0.26 - 2026-11-19

- Show final subagent outcomes after retries, preserving attempt details.
- Show settled subagent results and distinguish roles by color. Keep acceptance
  evidence in the ledger without adding acceptance badges to the conversation.
- Tighten DeepSeek DSML filtering so transport fragments stay out of replies.

## 0.0.25 - 2026-11-16

- Resume streaming DeepSeek reply text immediately after DSML closing tags.
- Apply the DSML filter to standard DeepSeek aliases and proxy model IDs that
  identify DeepSeek V3.2 or V4. Markup from an unclosed DSML block is suppressed
  through the end of the reply.

## 0.0.24 - 2026-11-16

- Remove DeepSeek DSML transport fragments before publishing streamed or buffered
  assistant text. Preserve literal code examples and existing structured tool calls.
- Route replies containing only leaked markup through the existing bounded
  empty-response recovery.

## 0.0.23 - 2026-11-15

- Retain the actual completed duration for direct answers, without an empty
  disclosure. Preserve sent image thumbnails, authorized reload and full preview,
  including image-only messages and receipt-based optimistic replacement.
- Wake live presentation readers when model text arrives rather than waiting for
  a fixed 250 ms poll; coalesce transient UI updates at the next paint.

## 0.0.22 - 2026-11-14

- Configure independent-service web search without reusing model credentials;
  omit unconfigured search tools and keep secrets out of public metadata.
- Render terminal failures as neutral, collapsed summaries with full reasons.
- Verify npm registry propagation before publishing the next package.

## 0.0.21 - 2026-11-14

- Stream bounded model body previews over an independent cursor, and retire
  provisional text on settlement, retry and cancellation. Keep the committed
  final answer and verification result authoritative across history replay.
- Show committed provider backoff separately from an active retry, and render
  pending inputs with the same user bubble as their durable counterpart.
  Deduplicate optimistic echoes by request receipt rather than message text.
- Honor an exact approved command at command-policy enforcement, reduce
  Workspace Write prompts for scoped safe operations, and bind formal
  acceptance reports to the actual delivered workspace revision.
- Preserve explicit GLM compatibility through proxies, exclude generated
  cache files from delivery evidence, and handle spaces in test paths.
- Document the service's explicit image-input declaration and its limits.

## 0.0.20 - 2026-11-13

- Preserve explicit approval denial reasons and redeliver an unacknowledged
  host callback to its original receiver without rerunning the tool.
- Recover from sustained reasoning repetition, retain bounded gateway
  diagnostics, and distinguish model retries from context compaction.
  Rate-limit recovery uses status and Retry-After without reading the body.
- Fold completed work, group search and file reads with expandable details,
  and keep retryable edit errors in history. Report net per-run file changes.
- Report engine startup errors through the client instead of crashing the host.

## 0.0.19 - 2026-11-12

- Stream live reasoning, tool drafts, and checklist progress in independent
  Runs. Fold completed work and keep recoverable edit diagnostics available
  inside the expanded history.
- Show web deliverables, file changes and screenshot evidence for completed
  Runs. Limit file evidence to committed effects of the current Run and
  serve interactive previews from a separate local origin.
- Let a read-only delivery status request preserve the running host's
  registered approval and tool callbacks.

## 0.0.18

- Run Harness as a separately installed HTTP service with its own model
  connection, workspace, command and Run journals, and task view. Studio and
  KSADK can continue a Run after replacing the service image within the
  supported protocol and journal versions.
- Persist child and tool approvals in the service and reconcile committed
  effects before resuming. Deliver managed commands, resumable event cursors
  and terminal receipts through the service protocol.
- Accept approved host tools, bound Skills and context contributions over the
  host protocol. Keep host identity and resource authorization at the
  integration boundary.
- Add the engine preset contract `agentkit.engine-preset/v1`. A host names a
  preset (`official`) and the engine resolves the recovery policy versions,
  output restart allowance, control tools and default per-request output budget
  for new Runs. Hosts no longer spell engine policy versions, so a policy
  improvement ships with an engine release only. Existing Runs keep the
  configuration frozen at their creation.
- The `official` preset keeps its 32000-token default request budget, bounded
  by the model limit and half the context window, for the initial call and up
  to two automatic continuations. Further truncation pauses the original Run
  with its committed effects intact. The opt-in `experimental-reasoning-stall`
  preset tests one shorter retry after a confirmed reasoning-only cutoff.
- Add engine-rendered instructions (`engine-instructions/v1`), now the policy
  new Runs are admitted with. The engine owns the base system prompt and places
  the Host's rendered contribution verbatim in a delimited slot. Recovery
  compares only the Host contribution, so a base wording change in a later
  engine release no longer invalidates Runs admitted earlier. Runs admitted
  under `native-owned-sections/v1..v3` keep their exact whole-prompt check.
- Add the engine process `agentkit-engine` speaking `agentkit.engine/v1`
  (JSON-RPC 2.0 over NDJSON stdio): `initialize` with capability negotiation,
  `run/start`, `run/status`, `run/events`, `run/resume`, `run/cancel` and the
  engine-to-host request `host/approveTool`. It composes workspace, command and
  web tools, the official preset and engine-rendered instructions from this
  package alone. `native/engine-client` is a thin client with no engine logic.
  Events are projected to the host-renderable `agentkit.engine-event/v1`.
- Add host tools to `agentkit.engine/v1`. A host that declares the `tools`
  service may pass `hostTools` to `run/start`; the engine advertises them and
  forwards each call over `host/callTool`, where the host executes and
  authorizes it. Read-only host tools may be re-run after a crash; others are
  never replayed. `initialize` reports `reservedToolNames` and
  `hostToolNamePattern` so a host never hard-codes engine tool names.
- The engine's event wait reads only the journal suffix instead of rescanning
  every event on each poll.
- Add the engine's own task view (`agentkit.engine-view/v1`). The UI package
  bundles the shared timeline into one self-contained HTML document
  (`dist/engine-view.html`, no network access, strict CSP) and maps
  `agentkit.engine-event/v1` onto its event protocol. The engine delivers it
  through `ui/view` and advertises it in `initialize`. A host embeds it in a
  scripts-only sandboxed iframe and relays events by `postMessage`, so task
  presentation changes ship with the engine. Projected events now carry
  bounded tool calls and results for the view.
- `run/start` accepts earlier `conversation` turns; the engine renders them into
  the Run objective, newest first within a fixed budget. The engine view follows
  the host's color scheme sent with the `theme` message.

## 0.0.17 - 2026-11-10

- Keep live reasoning, text, and tool previews streaming after the persisted
  history reaches its size limit.
- Default to low reasoning before the first tool dispatch on the gateway's
  GLM-5.3-Flash route. Explicit settings and previously admitted Runs retain
  their behavior.

## 0.0.16 - 2026-11-10

- Expose child-owner shutdown through `ChildLifecyclePort.closeRun` and preserve
  committed approval waits even when the Host disposes at the approval checkpoint.
  Explicit cancellation still cancels the Run and its live descendants.
- Bound command history in model context and the activity view, giving priority
  to unaccounted completions while retaining durable output ownership.
- Clear the required context source error when its paused Run resumes.

## 0.0.15 - 2026-11-09

- Preserve scoped approval outcomes across tool dispatch and keep denied or
  cancelled effects suspended until the Host explicitly resumes the Run.
- Restore paused child joins and keep durable work intact when an idle child
  owner detaches.
- Bound provider diagnostics and preserve task tools across gateway compaction
  and truncated commentary. Guide deferred calls through admitted schemas.
- Show pending file arguments in the task timeline using the same redaction
  rules as settled tools, and stop retrying stale approval offers.
- Resolve an interrupted workspace mutation as unstarted when its original Run
  journal proves publication never began. Keep uncertain writes suspended.
- Preserve durable pending approvals when the DSH Host disposes the idle
  driver during shutdown, so restarting does not turn them into cancellation.

## 0.0.14 - 2026-11-04

- Add opt-in diagnose-before-repeat/v2 admission with a default ten-inference
  tool-diagnosis allowance, independent of unlimited task budgets. Smaller
  configured allowances and explicit null remain supported. Frozen v1 Runs
  retain their original settings; refused actions never dispatch a tool.
- Use one strict Python grammar boundary for command inspection and workspace
  syntax checks. Long Unicode documentation no longer enters Ruff's unsafe
  comment debug renderer; invalid grammar and restricted calls stay guarded.
- Expose committed retry deadlines to the read-only status projection and
  distinguish Host-confirmed model backoff from active context preparation.
  Expired deadlines and inactive owners do not claim a running retry.
- Expose an atomic, read-only SQLite trace view containing compact Run status
  and a cursor-bounded event suffix. Observability consumers no longer need
  to hydrate execution receipts or transcripts to refresh a trace. The view
  does not grant execution authority or change conversation delivery.
- Return scoped discovery guidance when a model calls a deferred tool before
  loading its definition. Rejected calls remain unexecuted, mixed batches do
  not partly dispatch, and unavailable tools never gain a discovery route.
  Feedback follows the admitted direct or wrapper calling convention and
  keeps the existing bounded repair budget.
- Add opt-in response-scoped output restart accounting. An admitted complete
  tool step ends the prior truncation streak; an unbroken truncated response
  remains bounded. Existing Runs retain their frozen accounting policy.
- Freeze the user-facing language preference and propagate it to child owners
  without changing tool permissions or exposing private reasoning.
- Coalesce transient timeline notifications without dropping authoritative
  events. Reuse completed tool rows and mount file diff bodies only when open.
- Hide whitespace-only model rows, retain write identity while arguments stream,
  and use readable task-panel line spacing.
- Fold contiguous file edits into a distinct-file summary, retaining every
  operation and failure in the expandable details. Collapsed edit groups do
  not mount their child rows or diff trees.
- Keep task-list previews within the viewport with usable scroll height and
  make the first click open the preview reliably.
- Commit ownership for persisted foreground command output so its advertised
  task ID can be paged through the normal authorized reader, including after
  a cold restore. Settled foreground commands do not emit a second completion
  notification, and cursor reads never relaunch the process.
- Project confirmed foreground completion from its exact committed launch
  receipt instead of showing an unknown terminal. Rebuild older display caches
  once; unknown or incomplete execution evidence remains unknown.

- Classify known provider error envelopes consistently across Chat, Responses
  and Anthropic JSON/SSE entries. Transient failures use the existing kernel
  retry budget; permanent or unknown failures remain terminal, and partial tool
  arguments never execute. An observed refusal cannot be reopened by a later
  transient error. Provider message bodies are not persisted.
- Add a frozen, opt-in timeout recovery recipe for read-only context sources.
  Retry a timed-out read within the admitted effect budget, discard late data,
  and pause after required-source exhaustion so the same Run can resume with
  fresh context. Permanent binding errors and caller cancellation do not retry;
  source recipes without this policy retain their historical behavior. Workspace
  instruction readers and child restoration bind the same explicit recipe.

## 0.0.13 - 2026-11-04

- Publish the aligned 0.0.13 version across Core, Node and UI. All three
  registry packages identify source commit
  `3687a3bd9f0854d5b7106dc18d9e1c0f24cf47da`.
- This is the published baseline for 0.0.14 and retains the model and runtime
  integration described below.

## 0.0.12 - 2026-11-04

- Integrate the 0.0.10 model compatibility, consecutive retry recovery,
  adaptive compaction and shared resource profiles with the current main line.
- Retain the already merged 0.0.11 history-delivery implementation unchanged.
  Align Core, Node and UI and their internal dependencies on a new version so
  consumers need not choose between the two previously published lineages.

## 0.0.10 - 2026-11-03

- Admit provider-compat/v3 for new Runs: tolerate empty streamed identity deltas,
  accept known MiniMax clean EOF only with finish and usage evidence, preserve
  required GLM reasoning, and project literal types for strict tool-schema dialects.
  Earlier admitted compatibility policies retain their wire behavior.
- Add opt-in adaptive summary budgets and smaller quotes after output exhaustion;
  exhausted summaries pause with their source history intact and can resume.
- Add local-development/v2 with a 900-second CPU budget; explicit Host limits and
  earlier resource profiles retain their values. Allow up to ten provider retries.
- Keep Core, Node and UI package versions aligned; this release has no UI changes.

- Add opt-in `providerRecoveryPolicy: 'provider-recovery/v2'`. Provider
  retries count consecutive failures (any provider response resets the
  streak) instead of accumulating over the whole Run, and exhaustion pauses the
  Run with `reason: 'provider_unavailable'` so the Host can `resume` it with a
  fresh budget. Runs without the policy keep the existing behaviour.

## 0.0.9

- Apply shared diagnostic projection to public Skill disclosure, approval and uncertain tool results, including related Web, command, Memory, A2A and child boundaries; preserve successful output and execution identities.
- Redact bare credentials by structured field/header names, including nested objects and arrays.
- Fail publishing retries when existing npm package source or archive integrity differs from the tested release; verify all packages before publishing and retain release receipts.
- Bind runtime and peer dependency archives to lockfile and registry integrity, verify installed hoisted/nested files, and reject missing evidence or modified dependencies.

## 0.0.8 - 2026-11-02

- Preserve absent optional diagnostic codes when projecting nested failures, so
  uncertain Skill event evidence remains unchanged. Add a portable adapter
  regression for the consumer integration case found while validating 0.0.7.
- Includes the Workspace diagnostic, archive validation and release guard fixes
  from 0.0.7. Studio should consume this revision.

## 0.0.7 - 2026-11-02

- Sanitize every Workspace failure result, including authorization, filesystem
  and parser diagnostics. Preserve successful file data and execution evidence.
- Recursively project nested failure diagnostics and Error causes/stacks, with
  bounded traversal for cyclic or excessively deep payloads.
- Validate tar member types, canonical paths, duplicates, checksums and the full
  npm file set before extracting release archives.
- Restrict npm publishing and manual retries to a published version-tag Release
  identifying the exact source commit and all three package versions.

## 0.0.6 - 2026-11-01

- Add shared diagnostic projection and public package-integrity verification.
- Recover RPC terminal receipts without executing an operation twice; tolerate
  transient SQLite sidecar unlinking while rejecting unsafe links or main-file drift.
- Verify exports, executable entries, installed archive contents and package boundaries.
- Move portable Core/Node implementation regressions into this repository and
  remove the reverse synchronization of implementation sources from Studio.

## 0.0.2 - 2026-10-30

Switch npm publishing to GitHub Actions Trusted Publisher (OIDC) and publish
the three packages without a long-lived npm token.

## 0.0.1 - 2026-10-30

Initial public release of the Native Harness Core, Node adapters, and React
task UI packages.
