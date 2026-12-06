// Minimal fake Pi host: just enough of ExtensionAPI/Context to exercise every path of the extension.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Environment the *host* injects when this suite itself runs inside a subagent (or under the async
 * runner). The extension deliberately refuses to register the tool there (`inChildProcess()`), which is
 * correct product behaviour — so the suite must run in a controlled "not a child" environment, otherwise
 * the same tests pass in a terminal and fail in an orchestrator.
 */
const HOST_ENV = [
	"PI_SUBAGENT_CHILD",
	"PI_SUBAGENT_DEPTH",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_RUN_ID",
	"PI_SUBAGENT_INDEX",
	"PI_ASYNC_NATIVE_RUNNER",
	"PI_FABRIC_DEPTH",
	"PI_FABRIC_AGENT_NAME",
];

const savedHostEnv = new Map(HOST_ENV.map((name) => [name, process.env[name]]));

/** Delete the host's subagent markers so the extension loads as it does in a human session. */
export function stripHostEnv() {
	for (const name of HOST_ENV) delete process.env[name];
}

/** Put the host's original values back (called on process exit; tests must not leak state). */
export function restoreHostEnv() {
	for (const [name, value] of savedHostEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

// Strip as soon as the harness loads, i.e. before any test imports the extension.
stripHostEnv();
process.on("exit", restoreHostEnv);

/**
 * Loads the extension with a fresh agent dir so module-level paths point into the temp dir.
 * `PI_CODING_AGENT_DIR` must be set before the module is evaluated, hence the cache-busting query.
 *
 * `asChild: true` keeps the host's child markers so a test can assert the extension registers nothing
 * in a subagent (then set `PI_SUBAGENT_CHILD=1` itself).
 */
export async function loadExtension(agentDir, { asChild = false } = {}) {
	if (!asChild) stripHostEnv();
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_AGENT_HANDOFF_CONFIG;
	const mod = await import(`../extensions/pi-agent-handoff.ts?agentDir=${encodeURIComponent(agentDir)}`);
	return mod;
}

export function createHost(extension, options = {}) {
	const notes = [];
	const sent = [];
	const registrations = { tools: {}, commands: {}, events: {} };
	const calls = { newSession: [], sendUserMessage: [] };

	const api = {
		registerTool: (def) => {
			registrations.tools[def.name] = def;
		},
		registerCommand: (name, def) => {
			registrations.commands[name] = def;
		},
		on: (event, handler) => {
			(registrations.events[event] ??= []).push(handler);
			return () => {};
		},
		sendUserMessage: (text, opts) => {
			sent.push({ text, opts });
		},
	};

	const sessionManager = {
		getSessionId: () => options.sessionId ?? "01234567-89ab-cdef-0123-456789abcdef",
		getSessionFile: () => options.sessionFile ?? "/tmp/parent-session.jsonl",
	};

	const makeCtx = () => {
		const ctx = {
			mode: options.mode ?? "tui",
			cwd: options.cwd ?? "/tmp/work",
			sessionManager,
			ui: {
				notify: (message, kind) => notes.push({ message: String(message), kind }),
			},
			waitForIdle: async () => options.idle ?? true,
		};
		if (options.withNewSession !== false) {
			ctx.newSession = async (opts) => {
				calls.newSession.push({ parentSession: opts.parentSession, duringAnswer: process.env.PI_SUBAGENTS_SWITCH_ANSWER });
				// `cancelled: true` vetoes every swap; `cancelled: N` vetoes the first N and lets the rest through.
				const vetoed = options.cancelled === true || (typeof options.cancelled === "number" && calls.newSession.length <= options.cancelled);
				// Pi contract: a `session_before_switch` handler that vetoes the swap means `withSession` never runs.
				if (vetoed) return { cancelled: true };
				const replacement = {
					ui: { notify: (message, kind) => notes.push({ message: `[new] ${message}`, kind }) },
					sendUserMessage: async (text, sendOpts) => {
						calls.sendUserMessage.push({ text, opts: sendOpts });
					},
				};
				await opts.withSession(replacement);
				return { cancelled: false };
			};
		}
		return ctx;
	};

	const ctx = makeCtx();
	extension(api);

	const emit = async (event, payload = {}, context = ctx) => {
		const handlers = registrations.events[event] ?? [];
		const results = [];
		for (const handler of handlers) results.push(await handler(payload, context));
		return results;
	};

	return {
		ctx,
		notes,
		sent,
		calls,
		registrations,
		emit,
		newCtx: makeCtx,
		tool: (args, context = ctx) => registrations.tools.session_handoff.execute("call-1", args, undefined, undefined, context),
		command: (args, context = ctx) => registrations.commands["handoff-new"].handler(args, context),
	};
}

export function makeAgentDir() {
	const dir = mkdtempSync(join(tmpdir(), "pi-agent-handoff-"));
	return {
		dir,
		writeConfig(config) {
			writeFileSync(join(dir, "agent-handoff.json"), JSON.stringify(config));
		},
		writeBundle(name, body) {
			const bundleDir = join(dir, "npm", "node_modules", "pi-subagents", "bundle");
			mkdirSync(bundleDir, { recursive: true });
			writeFileSync(join(bundleDir, name), body);
			return bundleDir;
		},
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Clears the env vars the extension mirrors its config into, so tests do not leak state. */
export function clearSwitchEnv() {
	for (const name of [
		"PI_SUBAGENTS_SWITCH_ANSWER",
		"PI_SUBAGENTS_SWITCH_POLICY",
		"PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS",
		"PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER",
		"PI_AGENT_HANDOFF_CONFIG",
		"PI_CODING_AGENT_DIR",
		"PI_AUTO_HANDOFF",
	]) {
		delete process.env[name];
	}
}
