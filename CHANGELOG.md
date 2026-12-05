# Changelog

## 0.2.0 — 2026-12-05

- Fix (loud failure): `PI_AUTO_HANDOFF=auto` (unattended) now treats "the `pi-subagents` patch is in
  place" as a hard precondition instead of a session-start warning. New exported
  `handoffAutoReadiness(patchState)` (`absent`/`unpatched` → `{ok:false, reason}`, `patched` → `{ok:true}`)
  drives both entry points: the `session_handoff` tool returns `isError` with the reason (and leaves the
  one-handoff-per-run budget untouched, so the caller can fall back to `remind`), and `/handoff-new`
  notifies the reason and never swaps the session.
- `npm run validate` now runs `bin/pi-agent-handoff-patch --check || [ $? -eq 2 ]`: rc=1 (installed but
  unpatched) fails the gate, rc=2 (pi-subagents not installed) is allowed.
- `pi-agent-handoff-patch --revert` records the bundle file set at patch time and verifies it after
  restoring; a chunk left over from another version exits 4 with the file names to remove.

## 0.1.1

- Fix (bridge): `pi-agent-handoff-patch` no longer turns a dismissed `pi-subagents` prompt into an answer.
  `ui.select` resolves `undefined` for Escape/ctrl+c *and* for its countdown, so an expiry is now only
  honoured when the configured deadline actually passed (250 ms slack); a dismissal before it cancels the
  switch, as the unpatched build does. The built-in RPC one-minute bound keeps cancelling too — only an
  operator-set `switchPromptTimeoutMs` answers. Same fix as nicobailon/pi-subagents#3383 review finding.
- Adds patcher tests: applies to the guard's bundle layout, idempotent, `--check` fails when unpatched,
  `--revert` restores byte-identical content, and a changed upstream layout reports `anchor-mismatch`
  instead of writing a half patch.

## 0.1.0

- Initial release: `session_handoff` tool plus `/handoff-new` command. The agent writes a
  self-contained brief, the run ends, a `/new`-equivalent session starts with `parentSession` lineage,
  and the brief is sent there as its first message so work continues unattended.
- `agent-handoff` skill for discovery and brief-writing guidance.
- `pi-agent-handoff-patch`: idempotent bridge that teaches the installed `pi-subagents` session-switch
  guard to honor `PI_SUBAGENTS_SWITCH_*`, so an unattended handoff no longer blocks on its TUI select
  (`--check` / `--revert` supported; backups under `state/agent-handoff/pi-subagents-backup/`).
- Config file `agent-handoff.json` (`switchPolicy`, `switchPromptTimeoutMs`, `switchTimeoutAnswer`,
  `minBriefChars`), mirrored into the environment on load and on every `session_start`.
- Upstream proposal for the same knob: nicobailon/pi-subagents#3382 (issue) and #3383 (PR, config
  `sessionSwitch.policy` / `promptTimeoutMs` / `timeoutAnswer`). The bundled patcher stays until that
  lands, then `sessionSwitch.policy: "take"` replaces it.
- Guards: TUI-only, one handoff per run, 15 s debounce, brief 40 chars – 32 KiB, subagent children
  excluded, and a session-start warning when the `pi-subagents` patch is missing.
