---
name: agent-handoff
description: Hand work to a fresh Pi session with a self-contained brief when context is full or work is scattered.
---

# Agent handoff（把活交给一个全新会话）

Tool: `session_handoff(brief, goal?)`. It ends the current run, opens a brand-new session
(`/new` equivalent, lineage recorded in the session header as `parentSession`), and sends `brief`
there as the first message — the replacement session starts working on its own. Human entry point:
`/handoff-new [brief text]`.

## When to use it

1. **Context is nearly full** and a large independent chunk of work remains (a handoff beats
   compaction: the new session starts clean instead of carrying a lossy summary).
2. **Work becomes scattered**: next steps are unrelated cleanups/debugs that want a clean context to
   fan out subagents.
3. **The thread already converged**: conclusions and files are written down, and continuing here only
   adds noise.

Do **not** use it when this run can finish the job, when a continuation is already scheduled in this
process, or while foreground subagents are bound to this session — a session swap drops those
scheduled continuations and foreground bindings. Background async subagents follow the work when
`pi-subagents` allows it (see below).

## Writing the brief

The new session cannot see this conversation, so the brief must be self-contained:

- background and decisions already made (including rejected approaches, so they are not retried)
- absolute paths of files/directories, current branch and HEAD, uncommitted changes
- to-do list, and how each item is verified (command / acceptance check)
- boundaries: what must not be touched, where drafts and artifacts live

If it does not fit, write the long form to a file and pass the path. Limits: `minBriefChars`
(default 40) up to 32 KiB; every brief is also persisted under
`$PI_CODING_AGENT_DIR/state/agent-handoff/briefs/` for audit.

## After the handoff

The replacement session gets one kickoff message that ends with a reminder: schedule your own
continuation (e.g. `grow_loop`) if more autonomous rounds are needed — the previous session's timers
died with it. Do not write to the old session again.

## The `pi-subagents` deadlock (important)

When a session switch has outstanding subagent work, `pi-subagents` shows a TUI select
("Stay here" / "Switch and take the work" / "Switch and leave the work here"). Only RPC mode passes a
timeout, so an unattended handoff would block forever on that prompt.

`pi-agent-handoff` handles this two ways:

- it always announces `take` for its own swaps, so a handoff never prompts;
- `pi-agent-handoff-patch` (this package's `bin/`) teaches the installed bundle to honor
  `PI_SUBAGENTS_SWITCH_*`, and the extension mirrors `agent-handoff.json`
  (`switchPolicy` / `switchPromptTimeoutMs` / `switchTimeoutAnswer`) into those variables.

`pi install npm:pi-subagents` rewrites `node_modules` and wipes the patch — re-run
`pi-agent-handoff-patch` after any upgrade. The extension warns at session start when it detects an
unpatched guard.
