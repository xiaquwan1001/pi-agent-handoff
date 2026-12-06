import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";

import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Ship the release notes for pi-agent-handoff 0.1.0: read /home/me/pi-agent-handoff/CHANGELOG.md, " +
	"add the 0.1.0 section, then verify with `npm run validate` and report the exit code.";

async function setup({ config, bundle, ...options } = {}) {
	const agent = makeAgentDir();
	if (config) agent.writeConfig(config);
	if (bundle) agent.writeBundle("chunk-test.js", bundle);
	const mod = await loadExtension(agent.dir);
	const host = createHost((pi) => mod.default(pi), options);
	return { agent, mod, host };
}

test("registers the tool, the command and the session hooks", async () => {
	const { agent, host } = await setup();
	try {
		assert.deepEqual(Object.keys(host.registrations.tools), ["session_handoff"]);
		assert.ok(host.registrations.commands["handoff-new"]);
		for (const event of ["agent_settled", "before_agent_start", "session_start"]) {
			assert.equal(host.registrations.events[event]?.length, 1, `${event} handler`);
		}
		const tool = host.registrations.tools.session_handoff;
		assert.ok(tool.promptSnippet && tool.promptGuidelines.length >= 2, "model-visible discovery fields");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- brief validation

test("rejects a brief that is too short", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ brief: "do the thing" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /too short/);
		assert.equal(host.sent.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("rejects a brief above 32 KiB and points at the file escape hatch", async () => {
	const { agent, host } = await setup();
	try {
		const result = await host.tool({ brief: "x".repeat(40 * 1024) });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /too large/);
		assert.match(result.content[0].text, /reference its path/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("refuses non-interactive modes (session replacement is TUI-only)", async () => {
	const { agent, host } = await setup({ mode: "rpc" });
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /interactive session/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- happy path

test("records the brief, ends the run, and dispatches the command once settled", async () => {
	const { agent, host } = await setup({ sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
	try {
		const result = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);

		const briefFile = result.details.briefFile;
		assert.ok(briefFile && existsSync(briefFile), "brief persisted for audit");
		const saved = readFileSync(briefFile, "utf8");
		assert.match(saved, /from-session: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/);
		assert.match(saved, /goal: ship 0\.1\.0/);
		assert.ok(saved.includes(BRIEF));

		// Nothing happens until the run settles; then the command is dispatched, not model input.
		assert.equal(host.calls.newSession.length, 0);
		await host.emit("agent_settled", {});
		assert.deepEqual(host.sent, [{ text: "/handoff-new", opts: { expandPromptTemplates: true } }]);
		assert.equal(host.calls.newSession.length, 0, "dispatching the command does not itself switch");

		// The command performs the swap and kicks the replacement session.
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.equal(host.calls.newSession[0].parentSession, "/tmp/parent-session.jsonl");
		assert.equal(host.calls.newSession[0].duringAnswer, "take", "handoff always travels as take");
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_ANSWER, undefined, "one-shot answer restored");

		assert.equal(host.calls.sendUserMessage.length, 1);
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.startsWith("# ship 0.1.0\n\n"), "goal becomes the kickoff title");
		assert.ok(kickoff.includes(BRIEF));
		assert.match(kickoff, /handoff from the previous session/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("one handoff per run; a new user turn re-arms the per-run budget (debounce still applies)", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		const second = await host.tool({ brief: BRIEF });
		assert.equal(second.isError, true);
		assert.match(second.content[0].text, /second one/);

		await host.emit("before_agent_start", {});
		const third = await host.tool({ brief: BRIEF });
		assert.equal(third.isError, true, "still inside the 15 s debounce window");
		assert.match(third.content[0].text, /since the last handoff/, "re-armed: the per-run limit is gone, the debounce is what remains");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("debounces handoffs that are closer than 15 s", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("before_agent_start", {});
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /since the last handoff/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("command without a brief fails loudly and does not switch", async () => {
	const { agent, host } = await setup();
	try {
		await host.command("");
		assert.match(host.notes.at(-1).message, /No brief available/);
		assert.equal(host.calls.newSession.length, 0);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("command reports a cancelled switch (another extension vetoed it)", async () => {
	const { agent, host } = await setup({ cancelled: true });
	try {
		await host.command("a brief long enough to be accepted by the command path, no tool involved");
		assert.match(host.notes.at(-1).message, /cancelled/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a cancelled switch keeps the brief (goal included), so /handoff-new can replay it at once", async () => {
	const { agent, host } = await setup({ sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", cancelled: 1 });
	try {
		const first = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(first.isError, undefined);
		await host.emit("agent_settled", {});

		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.match(host.notes.at(-1).message, /cancelled/);
		assert.match(host.notes.at(-1).message, /retried/, "the message says the handoff is retryable");
		assert.equal(host.calls.sendUserMessage.length, 0, "a vetoed swap never kicks off the replacement session");

		// The restored snapshot keeps the brief and the goal, so a bare /handoff-new replays it.
		await host.command("");
		assert.equal(host.calls.newSession.length, 2);
		assert.equal(host.calls.sendUserMessage.length, 1, "the retry reaches the replacement session");
		const kickoff = host.calls.sendUserMessage[0].text;
		assert.ok(kickoff.startsWith("# ship 0.1.0\n\n"), "the restored snapshot keeps the goal too");
		assert.ok(kickoff.includes(BRIEF), "the restored snapshot keeps the brief");

		// The brief file written by the tool is untouched, so a later retry (or /handoff-new <brief>) can replay it.
		assert.ok(first.details.briefFile && existsSync(first.details.briefFile));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a cancelled switch also rolls the debounce clock back: the tool retry is accepted immediately", async () => {
	const { agent, host } = await setup({ cancelled: 1 });
	try {
		await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.match(host.notes.at(-1).message, /cancelled/);

		// Recording the brief stamped the 15 s debounce clock; the veto must put it back, otherwise the
		// "so it can be retried" notification is wrong for the next 15 s (the run just stalls).
		const retry = await host.tool({ brief: BRIEF, goal: "ship 0.1.0" });
		assert.equal(
			retry.isError,
			undefined,
			`a cancelled attempt must restore the debounce clock, got: ${retry.content?.[0]?.text}`,
		);
		assert.equal(retry.terminate, true);

		await host.command("");
		assert.equal(host.calls.newSession.length, 2);
		assert.equal(host.calls.sendUserMessage.length, 1, "the immediate retry reaches the replacement session");
		assert.ok(host.calls.sendUserMessage[0].text.includes(BRIEF));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a failing swap keeps the brief too (the error is re-thrown, not swallowed)", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});

		const healthy = host.ctx.newSession;
		host.ctx.newSession = async () => {
			throw new Error("switch hook exploded");
		};
		await assert.rejects(host.command(""), /switch hook exploded/, "the failure still surfaces");
		assert.match(host.notes.at(-1).message, /retried/);

		host.ctx.newSession = healthy;
		const retry = await host.tool({ brief: BRIEF });
		assert.equal(retry.isError, undefined, "a failed attempt must not consume the budget or the debounce clock");
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1, "the retry still carries the brief");
		assert.ok(host.calls.sendUserMessage[0].text.includes(BRIEF));
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a completed swap does not roll the debounce clock back: a second handoff inside 15 s is still refused", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.equal(host.calls.sendUserMessage.length, 1, "the swap succeeded");
		assert.match(host.notes.at(-1).message, /Handoff done/);

		// A new turn re-arms the per-run budget; the 15 s window must still be in the way, otherwise the
		// cancelled/retry rollback would have turned the debounce off.
		await host.emit("before_agent_start", {});
		const second = await host.tool({ brief: BRIEF });
		assert.equal(second.isError, true);
		assert.doesNotMatch(second.content[0].text, /already happened/);
		assert.match(second.content[0].text, /since the last handoff/, "a successful swap keeps the debounce window");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("a completed handoff still consumes the budget: no brief left for a second command", async () => {
	const { agent, host } = await setup();
	try {
		await host.tool({ brief: BRIEF });
		await host.emit("agent_settled", {});
		await host.command("");
		assert.equal(host.calls.newSession.length, 1);
		assert.equal(host.calls.sendUserMessage.length, 1);

		const second = await host.tool({ brief: BRIEF });
		assert.equal(second.isError, true);
		assert.match(second.content[0].text, /already happened/, "a swap that did happen keeps the one-per-run budget");

		await host.command("");
		assert.equal(host.calls.newSession.length, 1, "a successful swap does not leave a brief behind");
		assert.match(host.notes.at(-1).message, /No brief available/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- config surface

test("readConfig: defaults, overrides, and invalid values", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		assert.deepEqual(mod.readConfig(), {
			switchPolicy: "ask",
			switchPromptTimeoutMs: 180_000,
			switchTimeoutAnswer: "take",
			minBriefChars: 40,
		});

		agent.writeConfig({ switchPolicy: "TAKE", switchPromptTimeoutMs: 0, switchTimeoutAnswer: "leave", minBriefChars: 12 });
		assert.deepEqual(mod.readConfig(), {
			switchPolicy: "take",
			switchPromptTimeoutMs: 0,
			switchTimeoutAnswer: "leave",
			minBriefChars: 12,
		});

		agent.writeConfig({ switchPolicy: "nonsense", switchPromptTimeoutMs: -5, switchTimeoutAnswer: "wait", minBriefChars: 0 });
		assert.deepEqual(mod.readConfig(), {
			switchPolicy: "ask",
			switchPromptTimeoutMs: 180_000,
			switchTimeoutAnswer: "take",
			minBriefChars: 40,
		});
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("applySwitchPolicy mirrors the config into PI_SUBAGENTS_SWITCH_* env", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);

		mod.applySwitchPolicy({ switchPolicy: "ask", switchPromptTimeoutMs: 0, switchTimeoutAnswer: "take", minBriefChars: 40 });
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_POLICY, undefined);
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS, undefined);
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER, "take");

		mod.applySwitchPolicy({ switchPolicy: "take", switchPromptTimeoutMs: 90_000, switchTimeoutAnswer: "leave", minBriefChars: 40 });
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_POLICY, "take");
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_PROMPT_TIMEOUT_MS, "90000");
		assert.equal(process.env.PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER, "leave");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- pi-subagents bridge

test("subagentsPatchState distinguishes absent / unpatched / patched bundles", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		assert.equal(mod.subagentsPatchState(), "absent");

		const bundleDir = agent.writeBundle("chunk-guard.js", "function createSessionSwitchGuard(deps) {}");
		assert.equal(mod.subagentsPatchState(), "unpatched");

		agent.writeBundle("chunk-guard.js", "/* pi-switch-policy patch */\nfunction createSessionSwitchGuard(deps) {}");
		assert.equal(mod.subagentsPatchState(bundleDir), "patched");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("session_start warns when the pi-subagents guard is unpatched, stays quiet otherwise", async () => {
	const { agent, host } = await setup({ bundle: "function createSessionSwitchGuard(deps) {}" });
	try {
		await host.emit("session_start", {}, host.newCtx());
		assert.equal(host.notes.at(-1).kind, "warning");
		assert.match(host.notes.at(-1).message, /unpatched/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}

	const patched = await setup({ bundle: "/* pi-switch-policy patch */\nfunction createSessionSwitchGuard(deps) {}" });
	try {
		const before = patched.host.notes.length;
		await patched.host.emit("session_start", {}, patched.host.newCtx());
		assert.equal(patched.host.notes.length, before, "no warning when patched");
	} finally {
		patched.agent.cleanup();
		clearSwitchEnv();
	}
});

test("subagent child processes never register the tool", async () => {
	const agent = makeAgentDir();
	const previous = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		// `asChild` keeps the marker this test just set (the harness otherwise strips host markers).
		const mod = await loadExtension(agent.dir, { asChild: true });
		const host = createHost((pi) => mod.default(pi));
		assert.deepEqual(Object.keys(host.registrations.tools), []);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
		agent.cleanup();
		clearSwitchEnv();
	}
});

// ---------------------------------------------------------------- unattended (PI_AUTO_HANDOFF=auto)

test("handoffAutoReadiness: only a patched bundle may start an unattended handoff", async () => {
	const agent = makeAgentDir();
	try {
		const mod = await loadExtension(agent.dir);
		const patched = mod.handoffAutoReadiness("patched");
		assert.deepEqual(patched, { ok: true });
		for (const state of ["unpatched", "absent"]) {
			const blocked = mod.handoffAutoReadiness(state);
			assert.equal(blocked.ok, false, state);
			assert.match(blocked.reason, /pi-agent-handoff-patch/, `${state} must say what to run`);
		}
		assert.match(mod.handoffAutoReadiness("absent").reason, /install/i, "absent names the install step");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto mode: the tool refuses with the reason instead of starting a handoff that would hang", async () => {
	const { agent, host } = await setup({ bundle: "function createSessionSwitchGuard(deps) {}" });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		const blocked = await host.tool({ brief: BRIEF });
		assert.equal(blocked.isError, true);
		assert.match(blocked.content[0].text, /PI_AUTO_HANDOFF=auto/);
		assert.match(blocked.content[0].text, /unpatched/);
		assert.match(blocked.content[0].text, /remind/);
		assert.equal(host.sent.length, 0, "no kickoff message");
		assert.equal(host.calls.newSession.length, 0);

		// The blocked attempt must not consume the one-handoff-per-run budget.
		delete process.env.PI_AUTO_HANDOFF;
		const allowed = await host.tool({ brief: BRIEF });
		assert.equal(allowed.isError, undefined);
		assert.equal(allowed.terminate, true);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto mode: the /handoff-new command notifies the reason and never swaps the session", async () => {
	const { agent, host } = await setup({ bundle: "function createSessionSwitchGuard(deps) {}" });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		await host.command(BRIEF);
		assert.equal(host.calls.newSession.length, 0, "no session swap");
		assert.equal(host.notes.at(-1).kind, "error");
		assert.match(host.notes.at(-1).message, /PI_AUTO_HANDOFF=auto/);
		assert.match(host.notes.at(-1).message, /pi-agent-handoff-patch/);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});

test("auto mode is satisfied once the bundle is patched", async () => {
	const { agent, host } = await setup({ bundle: "/* pi-switch-policy patch */\nfunction createSessionSwitchGuard(deps) {}" });
	process.env.PI_AUTO_HANDOFF = "auto";
	try {
		const result = await host.tool({ brief: BRIEF });
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
	} finally {
		agent.cleanup();
		clearSwitchEnv();
	}
});
