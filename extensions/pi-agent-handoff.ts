/**
 * pi-agent-handoff — the agent decides when to hand the work to a fresh session.
 *
 * Why: a long loop accumulates context until reasoning degrades, while `/compact` keeps the same
 * session (and the same polluted history). The clean move is `/new` + a self-contained brief. But
 * `/new` is a human slash command: tools get `ExtensionToolContext`, which has no `newSession`, and
 * Pi refuses to replace a session while the agent is running. Pi's own
 * `examples/extensions/handoff.ts` generates a brief but stops in the editor for a human to submit.
 *
 * Mechanism (the only safe path documented by Pi):
 *   1. Tool `session_handoff(brief, goal?)` — persists the brief, records `pending`, returns
 *      `terminate: true` (this run ends here).
 *   2. On `agent_settled` (agent idle) the extension posts `/handoff-new` to itself with
 *      `pi.sendUserMessage(text, { expandPromptTemplates: true })`, so it dispatches as a command.
 *   3. The command has `ExtensionCommandContext`, so it can `ctx.newSession({ parentSession,
 *      withSession })`; inside `withSession` it calls `sendUserMessage(brief)` on the *replacement*
 *      context, which starts one turn in the new session with the brief as its first message.
 *   4. Lineage is recorded in the new session header (`parentSession`), so `--resume` can walk back.
 *
 * Boundaries:
 *   - Session replacement only happens in `ctx.mode === "tui"`; print/RPC modes get a clear error.
 *   - Subagent child processes do not register the tool (a child must never replace the parent).
 *   - One handoff per run, 15 s debounce, brief between `minBriefChars` and 32 KiB.
 *   - A session swap drops this process's scheduled continuations and foreground subagent bindings;
 *     background async subagents follow the work if `pi-subagents` lets them (see below).
 *
 * `pi-subagents` bridge: its session switch guard pops a TUI select ("Stay here / Switch and take the
 * work / Switch and leave the work here") whenever background subagent work exists. TUI has no
 * timeout, so an unattended handoff would block forever. Upstream option is proposed in
 * https://github.com/nicobailon/pi-subagents (session-switch policy); until it lands,
 * `bin/pi-agent-handoff-patch` teaches the installed bundle to honor `PI_SUBAGENTS_SWITCH_*`, and this
 * extension keeps those variables in sync with `agent-handoff.json`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
const STATE_DIR = path.join(AGENT_DIR, "state", "agent-handoff");
const BRIEF_DIR = path.join(STATE_DIR, "briefs");
const CONFIG_FILE = process.env.PI_AGENT_HANDOFF_CONFIG?.trim() || path.join(AGENT_DIR, "agent-handoff.json");
const SUBAGENTS_BUNDLE_DIR = path.join(AGENT_DIR, "npm", "node_modules", "pi-subagents", "bundle");
const PATCH_MARK = "pi-switch-policy patch";

const MAX_BRIEF_BYTES = 32 * 1024;
const DEFAULT_MIN_BRIEF = 40;
const DEBOUNCE_MS = 15_000;
const SWITCH_ANSWERS = ["take", "leave", "stay"] as const;
const SWITCH_POLICIES = ["ask", "take", "leave", "stay"] as const;

const LOOP_HINT =
	"\n\n---\n(This session was created by a handoff from the previous session; the brief above is the task. " +
	"If you need more autonomous rounds, keep the auto switch on yourself (`auto_switch`). Any continuation " +
	"scheduled in the previous session died with it.)";

export type HandoffConfig = {
	/** `ask` keeps pi-subagents' select; anything else answers it without a prompt. */
	switchPolicy: (typeof SWITCH_POLICIES)[number];
	/** TUI select timeout in ms; `0` disables (old behavior). */
	switchPromptTimeoutMs: number;
	switchTimeoutAnswer: (typeof SWITCH_ANSWERS)[number];
	minBriefChars: number;
};

const DEFAULTS: HandoffConfig = {
	switchPolicy: "ask",
	switchPromptTimeoutMs: 180_000,
	switchTimeoutAnswer: "take",
	minBriefChars: DEFAULT_MIN_BRIEF,
};

type Pending = {
	brief: string;
	goal?: string;
	from: string;
	briefFile?: string;
	/**
	 * `lastHandoffAt` as it was before this attempt stamped the debounce clock. Recording the brief
	 * starts the window, so a swap that is cancelled or fails must roll back to this value (not to the
	 * value it finds at swap time) or the documented "it can be retried" is a lie for 15 s.
	 */
	debounceBefore: number;
};

let pending: Pending | undefined;
let usedThisRun = false;
let lastHandoffAt = 0;

function inChildProcess(): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		process.env.PI_SUBAGENT_CHILD === "1" ||
		depth(process.env.PI_SUBAGENT_DEPTH) ||
		depth(process.env.PI_FABRIC_DEPTH) ||
		Boolean(process.env.PI_FABRIC_AGENT_NAME)
	);
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	return (allowed as readonly string[]).includes(text) ? (text as T) : fallback;
}

/** Reads `agent-handoff.json`; unknown/invalid fields fall back to defaults (never throws). */
export function readConfig(): HandoffConfig {
	let raw: Record<string, unknown> = {};
	try {
		raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Record<string, unknown>;
	} catch {
		/* missing or broken config: defaults */
	}
	const timeout = Number(raw.switchPromptTimeoutMs ?? DEFAULTS.switchPromptTimeoutMs);
	const minBrief = Number(raw.minBriefChars ?? DEFAULTS.minBriefChars);
	return {
		switchPolicy: pick(raw.switchPolicy, SWITCH_POLICIES, DEFAULTS.switchPolicy),
		switchPromptTimeoutMs: Number.isFinite(timeout) && timeout >= 0 ? timeout : DEFAULTS.switchPromptTimeoutMs,
		switchTimeoutAnswer: pick(raw.switchTimeoutAnswer, SWITCH_ANSWERS, DEFAULTS.switchTimeoutAnswer),
		minBriefChars: Number.isFinite(minBrief) && minBrief > 0 ? minBrief : DEFAULTS.minBriefChars,
	};
}

/**
 * Mirrors the config into the environment variables the `pi-subagents` patch reads at call time, so a
 * `/reload` (not a restart) is enough to change policy.
 */
export function applySwitchPolicy(config: HandoffConfig = readConfig()): void {
	const set = (name: string, value: string | undefined) => {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	};
	set("PI_SUBAGENTS_SWITCH_POLICY", config.switchPolicy === "ask" ? undefined : config.switchPolicy);
	set(
		"PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS",
		config.switchPromptTimeoutMs > 0 ? String(config.switchPromptTimeoutMs) : undefined,
	);
	set("PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER", config.switchTimeoutAnswer);
}

/** Handoff itself always travels as "take the work"; restored (or deleted) afterwards. */
async function withTakeAnswer<T>(fn: () => Promise<T>): Promise<T> {
	const previous = process.env.PI_SUBAGENTS_SWITCH_ANSWER;
	process.env.PI_SUBAGENTS_SWITCH_ANSWER = "take";
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENTS_SWITCH_ANSWER;
		else process.env.PI_SUBAGENTS_SWITCH_ANSWER = previous;
	}
}

/** Writes the brief next to the state dir for audit/replay. Returns the path when it worked. */
export function saveBrief(
	brief: string,
	meta: { sessionId: string; sessionFile?: string; cwd: string; goal?: string },
	now: Date = new Date(),
): string | undefined {
	try {
		fs.mkdirSync(BRIEF_DIR, { recursive: true });
		const stamp = now.toISOString().replace(/[:.]/g, "-");
		const file = path.join(BRIEF_DIR, `${stamp}-${meta.sessionId.slice(0, 8)}.md`);
		const header = [
			`<!-- handoff ${now.toISOString()} -->`,
			`from-session: ${meta.sessionId}`,
			`from-file: ${meta.sessionFile ?? "-"}`,
			`cwd: ${meta.cwd}`,
			meta.goal ? `goal: ${meta.goal}` : "",
			"",
			"",
		].join("\n");
		fs.writeFileSync(file, header + brief + "\n");
		return file;
	} catch {
		return undefined;
	}
}

export function buildKickoff(brief: string, goal?: string): string {
	return (goal ? `# ${goal}\n\n${brief}` : brief) + LOOP_HINT;
}

/** True when an installed `pi-subagents` bundle carries the switch-policy patch. */
export function subagentsPatchState(bundleDir: string = SUBAGENTS_BUNDLE_DIR): "absent" | "unpatched" | "patched" {
	let names: string[] = [];
	try {
		names = fs.readdirSync(bundleDir).filter((name) => name.endsWith(".js"));
	} catch {
		return "absent";
	}
	let seesGuard = false;
	for (const name of names) {
		try {
			const text = fs.readFileSync(path.join(bundleDir, name), "utf8");
			if (text.includes("createSessionSwitchGuard")) {
				seesGuard = true;
				if (text.includes(PATCH_MARK)) return "patched";
			}
		} catch {
			/* unreadable bundle: ignore */
		}
	}
	return seesGuard ? "unpatched" : "absent";
}

/**
 * Can an unattended handoff (`PI_AUTO_HANDOFF=auto`, nobody at the TUI) proceed with this patch state?
 * This is a hard precondition, not a warning: without the patch the switch guard pops a TUI select
 * with no timeout and the replacement session never starts, so the run would hang instead of fail.
 */
export function handoffAutoReadiness(
	patchState: "absent" | "unpatched" | "patched",
): { ok: true } | { ok: false; reason: string } {
	if (patchState === "patched") return { ok: true };
	return {
		ok: false,
		reason:
			patchState === "absent"
				? "pi-subagents is not installed under the agent npm dir, so its session-switch guard cannot be patched; an unattended handoff would block forever on the guard's select. Install it (`pi install npm:pi-subagents`), then run `pi-agent-handoff-patch`."
				: "the installed pi-subagents bundle is unpatched (an install or upgrade rewrites it), so an unattended handoff would block forever on the guard's select. Run `pi-agent-handoff-patch` (`--check` inspects, `--revert` undoes).",
	};
}

/** `PI_AUTO_HANDOFF=auto` means no human is watching; mirrors pi-auto's `handoffMode()`. */
function inAutoMode(): boolean {
	return (process.env.PI_AUTO_HANDOFF ?? "").trim().toLowerCase() === "auto";
}

/** Readiness gate applied at the two places a handoff actually starts. */
function autoReadiness(): { ok: true } | { ok: false; reason: string } {
	return inAutoMode() ? handoffAutoReadiness(subagentsPatchState()) : { ok: true };
}

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;

	pi.registerTool({
		name: "session_handoff",
		label: "Session Handoff",
		description:
			"Hand the work to a brand-new session: pass a self-contained brief, this run ends, a /new-equivalent " +
			"session starts, and the brief is sent there as its first message so work continues without a human. " +
			"Use when the context is nearly full or the remaining work is scattered enough to want a clean context " +
			"(e.g. to fan out subagents). Irreversible: the current session is not resumed automatically.",
		parameters: Type.Object({
			brief: Type.String({
				description:
					"Self-contained brief for the new session: background and decisions already made, absolute file/dir " +
					"paths, the to-do list, and how each item is verified. The new session does not see this conversation.",
			}),
			goal: Type.Optional(Type.String({ description: "One-line goal, stored in the brief header and shown as the kickoff title." })),
		}),
		promptSnippet: "Hand the work to a fresh session with a self-contained brief (context full / work scattered).",
		promptGuidelines: [
			"Use session_handoff when the context is nearly full or the remaining work is scattered enough that a clean context (and fresh subagent fan-out) beats continuing here; the brief must be self-contained (background, absolute paths, to-dos, acceptance checks) because the new session cannot see this conversation.",
			"session_handoff ends this run and drops process-local scheduled continuations and foreground subagent bindings; background async subagents follow the work when pi-subagents allows it. Do not use it for work that this run can finish.",
		],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const config = readConfig();
			const brief = String(params.brief ?? "").trim();
			const goal = params.goal ? String(params.goal).trim() : undefined;
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			const readiness = autoReadiness();
			if (!readiness.ok) {
				// Hard precondition (D5): fall back to remind instead of starting a handoff that cannot finish.
				return fail(
					`Unattended handoff (PI_AUTO_HANDOFF=auto) is blocked: ${readiness.reason} ` +
						"Falling back to remind mode: write the brief yourself and hand off with a human present, or patch and retry.",
				);
			}
			if (brief.length < config.minBriefChars) {
				return fail(
					`Brief is too short (< ${config.minBriefChars} chars) to be self-contained. Include background, paths, to-dos and acceptance checks.`,
				);
			}
			if (Buffer.byteLength(brief, "utf8") > MAX_BRIEF_BYTES) {
				return fail(`Brief is too large (> ${MAX_BRIEF_BYTES / 1024} KiB). Write the long part to a file and reference its path.`);
			}
			if (ctx.mode !== "tui") {
				return fail(`session_handoff needs an interactive session (current mode=${ctx.mode}); session replacement is TUI-only.`);
			}
			if (usedThisRun) return fail("A handoff already happened in this run; refusing a second one (no session ping-pong).");
			if (Date.now() - lastHandoffAt < DEBOUNCE_MS) {
				return fail(`Less than ${DEBOUNCE_MS / 1000}s since the last handoff; refusing.`);
			}

			const debounceBefore = lastHandoffAt;
			usedThisRun = true;
			lastHandoffAt = Date.now();
			const briefFile = saveBrief(brief, {
				sessionId: ctx.sessionManager.getSessionId(),
				sessionFile: ctx.sessionManager.getSessionFile(),
				cwd: ctx.cwd,
				goal,
			});
			pending = { brief, goal, from: ctx.sessionManager.getSessionId(), briefFile, debounceBefore };
			return {
				content: [
					{
						type: "text" as const,
						text: `Brief recorded${briefFile ? ` (${briefFile})` : ""}. The new session starts as soon as this run ends.`,
					},
				],
				details: { briefFile, goal },
				terminate: true,
			};
		},
	});

	pi.registerCommand("handoff-new", {
		description: "Hand the work to a fresh session: /handoff-new [brief text] (no argument = the brief the model just wrote)",
		handler: async (args, ctx) => {
			const text = args.trim() || pending?.brief || "";
			if (!text) {
				ctx.ui.notify("No brief available: call the session_handoff tool first, or pass /handoff-new <brief text>", "error");
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify(`Session replacement is TUI-only (current mode=${ctx.mode})`, "error");
				return;
			}
			const readiness = autoReadiness();
			if (!readiness.ok) {
				ctx.ui.notify(
					`Handoff blocked (PI_AUTO_HANDOFF=auto): ${readiness.reason} Staying in this session; fix it and retry, or hand off with a human present.`,
					"error",
				);
				return;
			}
			await ctx.waitForIdle();

			const parentSession = ctx.sessionManager.getSessionFile();
			// Snapshot before clearing: a cancelled or failing swap must put the brief, this run's handoff
			// budget and the debounce clock back, otherwise the brief only sits on disk, the new session never
			// receives it, and the model can only get "already happened" (or "less than 15s") if it retries
			// (an unattended run stalls silently). The clock baseline comes from the attempt itself: the tool
			// stamped it when the brief was recorded, which is earlier than this point.
			const attempt = pending;
			const goal = attempt?.goal;
			const previousLastHandoffAt = attempt?.debounceBefore ?? lastHandoffAt;
			pending = undefined;
			lastHandoffAt = Date.now();
			const kickoff = buildKickoff(text, goal);
			const rollback = () => {
				pending = attempt;
				usedThisRun = false;
				lastHandoffAt = previousLastHandoffAt;
			};

			try {
				const result = await withTakeAnswer(() =>
					ctx.newSession({
						parentSession,
						withSession: async (replacementCtx) => {
							replacementCtx.ui.notify("Handoff done: the new session is starting", "info");
							await replacementCtx.sendUserMessage(kickoff);
						},
					}),
				);
				if (result.cancelled) {
					rollback();
					ctx.ui.notify(
						"Handoff cancelled by a session_before_switch handler; the brief, this run's handoff budget and the 15 s debounce clock are all restored, so it can be retried right away (run /handoff-new again)",
						"error",
					);
				}
			} catch (error) {
				rollback();
				ctx.ui.notify(
					`Handoff failed (${error instanceof Error ? error.message : String(error)}); the brief, this run's handoff budget and the 15 s debounce clock are restored, so it can be retried right away (run /handoff-new again)`,
					"error",
				);
				throw error;
			}
		},
	});

	// The tool cannot replace a session while the agent runs; do it once the run has settled.
	pi.on("agent_settled", () => {
		if (!pending) return;
		// `expandPromptTemplates` makes this dispatch as a command instead of reaching the model.
		pi.sendUserMessage("/handoff-new", { expandPromptTemplates: true });
	});

	// A new user turn re-arms the one-handoff-per-run budget.
	pi.on("before_agent_start", () => {
		usedThisRun = false;
	});

	pi.on("session_start", (_event, ctx) => {
		applySwitchPolicy();
		const patchState = subagentsPatchState();
		if (patchState !== "patched") {
			const readiness = handoffAutoReadiness(patchState);
			const lead = inAutoMode()
				? "PI_AUTO_HANDOFF=auto is blocked until the pi-subagents patch is in place:"
				: "an unattended handoff can block on the pi-subagents switch guard:";
			try {
				ctx.ui.notify(`${lead} ${readiness.reason}`, "warning");
			} catch {
				/* no UI: nothing to warn with */
			}
		}
	});
	applySwitchPolicy();
}
