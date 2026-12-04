// @kingsoftcloud/agentkit-harness-ui — styles
//
// A single CSS string exported for hosts that want the built-in look. It uses
// only the stable class names produced by the view model and adapts to light
// and dark color schemes via `prefers-color-scheme`. Hosts can omit it
// (styleSheet={null}) and own styling entirely, or pass their own string.

export const styles = `
.harness-timeline-shell {
  --harness-fg: currentColor;
  --harness-fg-muted: color-mix(in srgb, currentColor 60%, transparent);
  --harness-bg: transparent;
  --harness-border: color-mix(in srgb, currentColor 14%, transparent);
  --harness-running: #0969da;
  --harness-agent-role: #0369a1;
  --harness-error: #cf222e;
  --harness-added: #1a7f37;
  --harness-removed: #cf222e;
  --harness-thought: color-mix(in srgb, currentColor 40%, transparent);
  --harness-thinking-filter: grayscale(1) contrast(2) invert(1) brightness(1.2);
  --harness-thinking-blend: multiply;
  --harness-thinking-highlight: brightness(.15);
  --harness-verification-warning: #875718;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  font-size: var(--ui-font-size, 14px);
  color: var(--harness-fg);
  background: transparent;
  border: 0;
  overflow: visible;
  box-sizing: border-box;
  padding-block: 0 20px;
  container: harness-process / inline-size;
}
.harness-timeline-shell[data-theme="dark"] {
  --harness-thinking-filter: grayscale(1) contrast(2) brightness(.83);
  --harness-thinking-blend: screen;
  --harness-thinking-highlight: brightness(1.8);
  --harness-verification-warning: #dfbe8c;
}
@media (prefers-color-scheme: dark) {
  .harness-timeline-shell:not([data-theme="light"]) {
    --harness-thinking-filter: grayscale(1) contrast(2) brightness(.83);
    --harness-thinking-blend: screen;
    --harness-thinking-highlight: brightness(1.8);
    --harness-verification-warning: #dfbe8c;
  }
}
.harness-timeline-shell[data-has-user-input="true"] { padding-block-start: 56px; }
@media (prefers-color-scheme: dark) {
  .harness-timeline-shell {
    --harness-running: #4493f8;
    --harness-agent-role: #7dd3fc;
    --harness-error: #ff7b72;
    --harness-added: #4ac26b;
    --harness-removed: #ff7b72;
    --harness-thought: color-mix(in srgb, currentColor 30%, transparent);
  }
}
.harness-timeline-shell[data-theme="dark"] { --harness-running: #4493f8; --harness-agent-role: #7dd3fc; --harness-error: #ff7b72; --harness-added: #4ac26b; --harness-removed: #ff7b72; --harness-thought: color-mix(in srgb, currentColor 30%, transparent); }
.harness-timeline-shell[data-theme="light"] { --harness-running: #0969da; --harness-agent-role: #0369a1; --harness-error: #cf222e; --harness-added: #1a7f37; --harness-removed: #cf222e; --harness-thought: color-mix(in srgb, currentColor 40%, transparent); }
.harness-timeline {
  display: flex;
  flex-direction: column;
  gap: var(--harness-section-gap, 20px);
  padding: 0;
}
.harness-plan-dock {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--harness-border);
  font-size: 0.85rem;
}
.harness-plan-count { font-weight: 600; }
.harness-plan-label { color: var(--harness-fg-muted); }
.harness-plan-current { color: var(--harness-running); }
.harness-thinking-placeholder { color: var(--harness-fg-muted); padding: 4px 2px; }
@keyframes harness-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
.harness-text { white-space: pre-wrap; word-break: break-word; line-height: 1.5; }
.harness-thought, .harness-tool {
  border: 0;
  padding: 0;
  background: transparent;
}
.harness-thought-details, .harness-tool-details { margin: 0; }
.harness-thought-summary, .harness-tool-summary {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.harness-thought-summary::-webkit-details-marker, .harness-tool-summary::-webkit-details-marker { display: none; }
.harness-model-activity { cursor: default; }
/* Inline SVG icons (Lucide, ISC — see NOTICE) are sized by font-size so they
   sit on the text baseline; stroke is currentColor so they inherit the line
   color and dim with the muted/failure tokens. */
.harness-icon { width: 16px; height: 16px; display: inline-block; flex: 0 0 auto; vertical-align: -0.15em; }
.harness-tool-kind-icon, .harness-file-icon { color: var(--harness-fg-muted); }
.harness-thought-icon { color: var(--harness-thought); }
.harness-thinking-mark-frame { position: relative; }
.harness-thinking-mark-frame > img {
  /* The original artwork includes space around its cloud silhouette. */
  position: absolute; width: 23px; height: 23px; top: 50%; left: 50%;
  transform: translate(-50%, -50%);
  mix-blend-mode: var(--harness-thinking-blend);
}
.harness-thinking-mark { filter: var(--harness-thinking-filter); }
.harness-thinking-sweep {
  filter: var(--harness-thinking-filter) var(--harness-thinking-highlight);
  animation: harness-thinking-sweep 1.8s ease-in-out infinite;
}
@keyframes harness-thinking-sweep {
  0% { clip-path: inset(0 100% 0 0); }
  16% { clip-path: inset(0 80% 0 0); }
  62%, 100% { clip-path: inset(0 0 0 100%); }
}
.harness-tool-chevron, .harness-thought-chevron {
  color: var(--harness-fg-muted); flex: 0 0 auto; transition: transform 0.2s ease-out, opacity 0.2s ease-out;
  opacity: 0;
}
.harness-tool-summary:hover .harness-tool-chevron,
.harness-thought-summary:hover .harness-thought-chevron { opacity: 1; }
.harness-tool-read .harness-tool-chevron { opacity: 0.65; }
.harness-tool-read .harness-tool-summary:is(:hover, :focus-visible) .harness-tool-chevron { opacity: 1; }
.harness-tool-details[open] .harness-tool-chevron,
.harness-thought-details[open] .harness-thought-chevron { transform: rotate(90deg); opacity: 1; }
@media (prefers-reduced-motion: reduce) {
  .harness-tool-chevron, .harness-thought-chevron { transition: none; }
}
.harness-thought-label { color: var(--harness-thought); font-weight: 500; flex-shrink: 0; white-space: nowrap; }
.harness-thought-preview { color: var(--harness-fg-muted); font-style: normal; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60ch; }
.harness-thought-body { margin: 12px 0 0 8px; white-space: pre-wrap; word-break: break-word; max-height: 240px; overflow: auto; padding-left: 14px; border-left: 1px solid var(--harness-border); color: var(--harness-thought); }
.harness-thought-label-streaming { color: var(--harness-running); }
.harness-retry-caret {
  display: inline-block; flex: 0 0 auto; width: 2px; height: .85em;
  border-radius: 1px; background: var(--harness-running);
  animation: harness-retry-blink 1s step-end infinite;
}
@keyframes harness-retry-blink { 50% { opacity: .2; } }
@media (prefers-reduced-motion: reduce) {
  .harness-thinking-sweep { display: none; animation: none; }
  .harness-retry-caret { animation: none; }
}
.harness-timeline-shell[data-reduced-motion="true"] .harness-thinking-sweep { display: none; animation: none; }
.harness-timeline-shell[data-reduced-motion="true"] .harness-retry-caret { animation: none; }
.harness-thought-preview {
  color: var(--harness-fg-muted); font-style: normal; overflow: hidden; white-space: nowrap;
  text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; max-width: 60ch;
}
.harness-thought-preview-text { display: inline-block; min-width: 100%; }
.harness-tool-title { font-weight: 500; color: var(--harness-fg-muted); flex-shrink: 0; white-space: nowrap; }
/* Running tool kind/title takes the streaming gradient text (matches the
   desktop ToolLayout running kindLabel); reduced-motion falls back to the
   running color without the sweep. */
.harness-tool-title-streaming {
  background: linear-gradient(90deg, var(--harness-fg-muted), var(--harness-running), var(--harness-fg-muted));
  background-size: 200% 100%;
  -webkit-background-clip: text; background-clip: text; color: transparent;
  animation: harness-shimmer 1.4s linear infinite;
}
@media (prefers-reduced-motion: reduce) {
  .harness-tool-title-streaming { animation: none; color: var(--harness-running); }
}
.harness-search-primary, .harness-tool-primary { color: var(--harness-fg); font-weight: 400; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.harness-tool-command-summary {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem;
  color: var(--harness-fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  max-width: 50ch;
}
.harness-tool-secondary { font-size: 0.8rem; color: var(--harness-fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40ch; }
.harness-tool-status { flex-shrink: 0; white-space: nowrap; font-size: 0.8rem; color: var(--harness-fg-muted); text-transform: lowercase; }
.harness-tool-status-running { color: var(--harness-running); }
.harness-tool-status-completed { display: none; }
.harness-tool-details-static > summary { cursor: default; list-style: none; }
.harness-tool-details-static > summary::-webkit-details-marker { display: none; }
.harness-tool-action {
  border: 1px solid var(--harness-border); background: transparent; color: var(--harness-fg-muted);
  border-radius: 6px; padding: 2px 8px; font-size: 0.75rem; cursor: pointer;
}
.harness-tool-action:hover { border-color: var(--harness-running); color: var(--harness-running); }
.harness-inspect-action { padding: 1px 6px; }
.harness-copy-action { font-family: ui-sans-serif, system-ui, sans-serif; }
.harness-tool-detail { margin: 6px 0 0; display: flex; flex-direction: column; gap: 2px; font-size: 0.85rem; }
.harness-tool-detail-line { display: flex; gap: 6px; }
.harness-tool-detail-line dt { color: var(--harness-fg-muted); min-width: 8ch; }
.harness-tool-detail-line dd { margin: 0; word-break: break-all; }
.harness-search-matches { margin: 6px 0; padding-inline-start: 1.5em; font-size: 0.85rem; overflow-wrap: anywhere; }
.harness-search-legacy-result { margin: 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.85rem; }
.harness-tool-progress { color: var(--harness-running); font-size: 0.85rem; }
.harness-tool-error { color: var(--harness-fg-muted); font-size: 0.85rem; }
.harness-tool-error-inline { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.harness-tool-result { margin-top: 6px; }
.harness-tool-result > summary { cursor: pointer; color: var(--harness-fg-muted); font-size: 0.8rem; }

/* ── execute / terminal ─────────────────────────────────────────────── */
.harness-execute-detail { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; }
.harness-execute-command { min-width: 0; }
.harness-execute-command-row { display: flex; align-items: flex-start; gap: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.harness-execute-prompt { color: var(--harness-fg-muted); flex: 0 0 auto; }
.harness-execute-command-text {
  margin: 0; min-width: 0; flex: 1 1 auto; white-space: pre-wrap; overflow-wrap: anywhere;
  font-size: inherit; line-height: 20px;
}
.harness-command-viewport { max-height: 3lh; overflow: hidden; line-height: 20px; }
.harness-command-viewport[data-expanded="true"] { max-height: 10lh; overflow-y: auto; }
.harness-command-toggle { border: 0; padding: 4px 0 0; margin-left: 2ch; background: transparent; color: var(--harness-fg-muted); font: inherit; font-size: 12px; cursor: pointer; }
.harness-execute-command-actions { display: flex; gap: 6px; margin-top: 4px; flex-wrap: wrap; }
.harness-execute-output-block { display: flex; flex-direction: column; gap: 4px; }
.harness-execute-output {
  margin: 0; min-width: 0; max-height: 5lh; overflow: auto; padding: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: inherit;
  white-space: pre-wrap; overflow-wrap: anywhere; line-height: 20px; color: var(--harness-fg-muted);
}
.harness-execute-stdout { background: transparent; }
.harness-execute-stderr { color: var(--harness-error); background: color-mix(in srgb, var(--harness-error) 8%, transparent); }
.harness-execute-no-output { color: var(--harness-fg-muted); font-size: 0.8rem; margin: 0; }
.harness-execute-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 0.75rem; }
.harness-execute-exit { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 1px 6px; border-radius: 4px; }
.harness-execute-exit-ok { color: var(--harness-added); background: color-mix(in srgb, var(--harness-added) 12%, transparent); }
.harness-execute-exit-err { color: var(--harness-error); background: color-mix(in srgb, var(--harness-error) 12%, transparent); }
.harness-execute-cwd { color: var(--harness-fg-muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }

/* ── file chips (read / edit) ───────────────────────────────────────── */
.harness-edit-chips { display: inline-flex; flex-wrap: wrap; gap: 2px; align-items: center; min-width: 0; }
.harness-edit-chip-wrap { display: inline-flex; min-width: 0; align-items: center; }
.harness-edit-chip-sep { color: var(--harness-fg-muted); margin: 0 2px; }
.harness-file-chip {
  display: inline-flex; min-width: 0; max-width: 100%; align-items: center; gap: 4px;
  color: var(--harness-fg-muted); background: transparent; border: 0; cursor: pointer; padding: 0;
}
.harness-file-chip:hover { color: var(--harness-running); text-decoration: underline; }
.harness-file-chip-static { cursor: default; }
.harness-file-chip-static:hover { color: var(--harness-fg-muted); text-decoration: none; }
.harness-file-icon { font-size: 0.85rem; }
.harness-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ── diff count + inline diff (edit) ─────────────────────────────────── */
.harness-diff-count { display: inline-flex; gap: 4px; align-items: center; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; }
.harness-diff-added { color: var(--harness-added); }
.harness-diff-removed { color: var(--harness-removed); }
.harness-edit-diff { margin-top: 6px; border-top: 1px solid var(--harness-border); padding-top: 6px; }
.harness-diff-header { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.harness-diff-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; color: var(--harness-fg); word-break: break-all; }
.harness-diff-actions { display: inline-flex; gap: 6px; margin-left: auto; }
.harness-diff-view { margin-top: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; }
.harness-diff-line { display: grid; grid-template-columns: 3ch 3ch 1.5ch 1fr; white-space: pre; }
.harness-diff-gutter { color: var(--harness-fg-muted); text-align: right; padding-right: 4px; user-select: none; opacity: 0.7; }
.harness-diff-marker { text-align: center; user-select: none; opacity: 0.7; }
.harness-diff-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.harness-diff-line:hover .harness-diff-text { overflow: visible; text-overflow: clip; }
.harness-diff-added > .harness-diff-text, .harness-diff-added { color: var(--harness-added); background: color-mix(in srgb, var(--harness-added) 10%, transparent); }
.harness-diff-removed > .harness-diff-text, .harness-diff-removed { color: var(--harness-removed); background: color-mix(in srgb, var(--harness-removed) 10%, transparent); }
.harness-diff-truncated { color: var(--harness-fg-muted); padding: 2px 0; }

/* Split view: default hidden on narrow viewports, shown alongside unified on wide. */
.harness-diff-split { display: none; }
.harness-diff-split-col { min-width: 0; overflow: auto; }
@container harness-process (min-width: 720px) {
  .harness-timeline-shell.wide-diff .harness-diff-unified,
  .harness-timeline-shell:has(.harness-diff-split) .harness-diff-unified { display: none; }
  .harness-diff-split { display: grid; grid-template-columns: 1fr 1fr; gap: 1px; }
  .harness-diff-split-col { border: 1px solid var(--harness-border); }
}

.harness-jump-latest {
  align-self: center; border: 1px solid var(--harness-border); background: var(--harness-bg);
  color: var(--harness-fg); border-radius: 999px; padding: 4px 12px; cursor: pointer;
}
.harness-jump-latest:hover { border-color: var(--harness-running); color: var(--harness-running); }

.harness-user-message { margin: 0 0 0 auto; padding: .8rem 1rem; max-width: 85%; border-radius: 14px; background: color-mix(in srgb, currentColor 7%, transparent); white-space: pre-wrap; overflow-wrap: anywhere; }
.harness-user-input { display:flex; flex-direction:column; align-items:flex-end; gap:8px; }
.harness-user-images { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; margin-bottom:8px; }
.harness-user-image { display:inline-flex; max-width:100%; }
.harness-image-preview { padding:0; border:1px solid var(--harness-border); border-radius:8px; overflow:hidden; background:transparent; cursor:zoom-in; }
.harness-image-preview img { display:block; max-width:240px; max-height:160px; width:auto; height:auto; object-fit:contain; }
.harness-image-dialog { max-width:90vw; max-height:90vh; border:1px solid var(--harness-border); border-radius:10px; padding:16px; background:var(--harness-bg, Canvas); color:inherit; }
.harness-image-dialog::backdrop { background:rgb(0 0 0 / .6); }
.harness-image-dialog > button { display:block; margin-left:auto; margin-bottom:8px; }
.harness-image-dialog img { display:block; max-width:80vw; max-height:75vh; object-fit:contain; }

.harness-summary-roll { position: relative; display: inline-grid; vertical-align: middle; overflow: hidden; }
.harness-summary-roll > span { grid-area: 1 / 1; white-space: nowrap; }
.harness-summary-in { animation: harness-summary-in 300ms cubic-bezier(.4,0,.2,1) both; }
.harness-summary-out { position: absolute; left: 0; top: 0; animation: harness-summary-out 300ms cubic-bezier(.4,0,.2,1) both; }
@keyframes harness-summary-in { from { transform: translateY(.8em); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
@keyframes harness-summary-out { from { transform: translateY(0); opacity: 1; } to { transform: translateY(-.8em); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .harness-summary-in, .harness-summary-out { position: absolute; left: 0; top: 0; animation: none; } }

.harness-context-marker { display: flex; align-items: center; gap: 10px; padding: 8px 0; color: var(--harness-fg-muted); font-size: var(--ui-font-size, 14px); }
.harness-context-rule { height: 1px; min-width: 24px; flex: 1; background: var(--harness-border); opacity: .5; }
.harness-context-marker > svg { flex-shrink: 0; }

button.harness-tool-summary { border: 0; background: none; color: inherit; font: inherit; text-align: left; padding: 0; cursor: pointer; max-width: 100%; }
.harness-agent-name {
  display: inline-flex; align-items: center; flex-shrink: 0; max-width: 9rem;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  color: var(--harness-agent-role); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-weight: 500; line-height: 1.5;
}
.harness-agent-name[data-role-color="violet"] { color: #6d28d9; }
.harness-agent-name[data-role-color="teal"] { color: #0f766e; }
.harness-agent-name[data-role-color="amber"] { color: #92400e; }
.harness-agent-name[data-role-color="green"] { color: #166534; }
.harness-agent-name[data-role-color="indigo"] { color: #4338ca; }
@media (prefers-color-scheme: dark) {
  .harness-timeline-shell:not([data-theme="light"]) .harness-agent-name[data-role-color="violet"] { color: #d8b4fe; }
  .harness-timeline-shell:not([data-theme="light"]) .harness-agent-name[data-role-color="teal"] { color: #5eead4; }
  .harness-timeline-shell:not([data-theme="light"]) .harness-agent-name[data-role-color="amber"] { color: #fcd34d; }
  .harness-timeline-shell:not([data-theme="light"]) .harness-agent-name[data-role-color="green"] { color: #86efac; }
  .harness-timeline-shell:not([data-theme="light"]) .harness-agent-name[data-role-color="indigo"] { color: #a5b4fc; }
}
[data-theme="dark"] .harness-agent-name[data-role-color="violet"] { color: #d8b4fe; }
[data-theme="dark"] .harness-agent-name[data-role-color="teal"] { color: #5eead4; }
[data-theme="dark"] .harness-agent-name[data-role-color="amber"] { color: #fcd34d; }
[data-theme="dark"] .harness-agent-name[data-role-color="green"] { color: #86efac; }
[data-theme="dark"] .harness-agent-name[data-role-color="indigo"] { color: #a5b4fc; }
.harness-agent-title { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--harness-fg-muted); }
.harness-tool-summary:has(.harness-agent-title) .harness-tool-status { flex-shrink: 0; white-space: nowrap; }
.harness-tool-details:has(.harness-agent-title) > .harness-tool-error { margin: 6px 0 0 24px; overflow-wrap: anywhere; }
.harness-tool-details:has(.harness-agent-title) > summary .harness-tool-chevron { opacity: 1; }
.harness-agent-separator { flex: 0 0 auto; color: var(--harness-fg-muted); }

.harness-subagent-pane { padding: 16px; height: 100%; min-height: 0; overflow: auto; }
.harness-subagent-window-notice { font-size: 12px; color: var(--harness-fg-muted, #888); }
.harness-work-items { display: flex; flex-direction: column; gap: var(--harness-work-gap, 16px); }
.harness-work-history { margin: 0; }
.harness-turn { width: 100%; min-width: 0; }
.harness-turn + .harness-turn { margin-top: 24px; }
.harness-turn-error { color: color-mix(in srgb, currentColor 60%, transparent); margin: 8px 0 0; }
.harness-turn-error > summary { cursor: pointer; }
.harness-turn-error > p { white-space: pre-wrap; overflow-wrap: anywhere; }
.harness-delivery { display: flex; align-items: center; gap: 12px; padding: 10px 12px; margin-top: 12px; border-radius: 10px;
  border: 1px solid color-mix(in srgb, currentColor 16%, transparent); background: color-mix(in srgb, currentColor 6%, transparent);
  font-size: var(--ui-font-size, 14px); }
.harness-delivery-icon { display: grid; place-items: center; flex: 0 0 34px; height: 34px; border-radius: 7px;
  background: color-mix(in srgb, currentColor 8%, transparent); }
.harness-delivery-name { display: grid; gap: 2px; flex: 1; min-width: 0; }
.harness-delivery-name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.harness-delivery-name small { color: var(--dsh-fg-muted, GrayText); }
.harness-delivery :is(a, button, summary) { flex: none; padding: 4px 10px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  border-radius: 6px; color: inherit; text-decoration: none; }
.harness-delivery :is(a, button, summary):is(:hover, :focus-visible) { background: color-mix(in srgb, currentColor 9%, transparent); }
.harness-delivery-actions { display: flex; align-items: center; gap: 4px; }
.harness-delivery button { background: transparent; font: inherit; cursor: pointer; }
.harness-delivery-menu { position: relative; }
.harness-delivery-menu summary { display: flex; align-items: center; height: 28px; box-sizing: border-box; cursor: pointer; list-style: none; }
.harness-delivery-menu summary::-webkit-details-marker { display: none; }
.harness-delivery-menu-options { position: absolute; z-index: 1; inset-inline-end: 0; margin-top: 4px; width: max-content;
  display: grid; gap: 4px; padding: 4px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  border-radius: 8px; background: var(--color-popover, Canvas); }
.harness-delivery-changes { margin-top: 12px; border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  border-radius: 10px; background: color-mix(in srgb, currentColor 6%, transparent); font-size: var(--ui-font-size, 14px); }
.harness-delivery-changes summary { padding: 10px 12px; cursor: pointer; }
.harness-delivery-delta { display: inline-flex; gap: 6px; margin-inline-start: 8px; }
.harness-delivery-delta span:first-child { color: light-dark(#1a7f37, #4ac26b); }
.harness-delivery-delta span:last-child { color: light-dark(#cf222e, #ff7b72); }
.harness-delivery-changes ul { list-style: none; margin: 0; padding: 0 12px 8px; }
.harness-delivery-changes li { display: flex; align-items: center; justify-content: space-between; min-width: 0; }
.harness-delivery-changes li :is(button, span) { overflow-wrap: anywhere; }
.harness-delivery-changes li button { padding: 4px 0; text-align: start; background: transparent; color: inherit;
  border: 0; font: inherit; cursor: pointer; }
.harness-delivery-changes li button:hover { text-decoration: underline; }
.harness-delivery-image { display: block; width: fit-content; max-width: 100%; margin-top: 12px; }
.harness-delivery-image img { display: block; max-width: min(100%, 480px); height: auto; border-radius: 10px; }
.harness-reply-actions { display: flex; align-items: center; gap: 10px; margin-top: 10px; color: var(--dsh-fg-muted, GrayText); font-size: 12px; }
.harness-reply-actions button { display: inline-grid; place-items: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 5px; color: inherit; background: transparent; cursor: pointer; }
.harness-reply-actions button:hover, .harness-reply-actions button:focus-visible { background: color-mix(in srgb, currentColor 12%, transparent); }
.harness-work-history-summary { display: flex; align-items: center; gap: 8px; padding-bottom: 8px; border-bottom: 1px solid var(--harness-border); color: var(--harness-fg-muted); cursor: pointer; list-style: none; }
.harness-work-history-summary::-webkit-details-marker { display: none; }
.harness-work-duration { cursor:default; }
.harness-work-history-chevron { opacity: .7; }
.harness-work-history[open] > summary .harness-work-history-chevron { transform: rotate(90deg); }
.harness-work-history-content { padding-top: var(--harness-section-gap, 20px); }
.harness-verification { border-bottom: 1px solid var(--harness-border); color: var(--harness-fg-muted); padding-block: 5px 9px; }
.harness-verification[data-tone="success"] { color: var(--harness-added); }
.harness-verification[data-tone="warning"] { color: var(--harness-verification-warning); }
.harness-verification > summary { display: flex; align-items: center; gap: 6px; list-style: none; cursor: pointer; width: fit-content; }
.harness-verification > summary::-webkit-details-marker { display: none; }
.harness-verification[open] .harness-verification-chevron { transform: rotate(90deg); }
.harness-verification-details { margin: 6px 0 0; padding-inline-start: 17px; color: var(--harness-fg-muted); overflow-wrap: anywhere; }
.harness-activity-summary { display: flex; align-items: center; gap: 8px; min-width: 0; cursor: pointer; color: var(--harness-fg-muted); list-style: none; }
.harness-activity-summary::-webkit-details-marker { display: none; }
.harness-activity-summary > svg { flex-shrink: 0; }
.harness-activity-summary .harness-tool-chevron { opacity: 0; }
.harness-activity-summary:hover .harness-tool-chevron, .harness-activity-summary:focus-visible .harness-tool-chevron { opacity: 1; }
.harness-activity-details[open] > summary .harness-tool-chevron { transform: rotate(90deg); opacity: 1; }
.harness-activity-children { border-left: 1px solid var(--harness-border); margin: 8px 0 8px 7px; padding-left: 16px; display: flex; flex-direction: column; gap: 8px; }
`;
