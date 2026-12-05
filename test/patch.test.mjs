// The patcher's contract: it applies to the guard's bundle layout, is idempotent, and can be checked/reverted.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "pi-agent-handoff-patch");

// Verbatim shape of the relevant slice of pi-subagents' bundled guard (0.90.0).
const BUNDLE = `var STAY = "Stay here";
var TAKE = "Switch and take the work";
var LEAVE = "Switch and leave the work here";
var RPC_PROMPT_TIMEOUT_MS = 6e4;
function createSessionSwitchGuard(deps) {
  return {
    async beforeSwitch(reason, ctx) {
      const runs = activeRunCount(sessionId);
        if (runs === 0 && !nested && !results && !questions) return;
      const title = ["pi-subagents: switch sessions?"].join("\\n");
        const choice = await ctx.ui.select(title, [STAY, TAKE, LEAVE], { signal: lifetime.signal, timeout: ctx.mode === "rpc" ? RPC_PROMPT_TIMEOUT_MS : void 0 });
        if (lifetime.signal.aborted || deps.state.currentSessionId !== sessionId) return { cancel: true };
      if (choice === TAKE) return;
      return { cancel: true };
    }
  };
}
`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-handoff-patch-"));
  const bundleDir = join(dir, "npm", "node_modules", "pi-subagents", "bundle");
  mkdirSync(bundleDir, { recursive: true });
  const file = join(bundleDir, "chunk-guard.js");
  writeFileSync(file, BUNDLE);
  return {
    dir,
    file,
    env: { ...process.env, PI_CODING_AGENT_DIR: dir },
    run: (args = []) => spawnSync(SCRIPT, args, { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("patches the guard, then stays idempotent and checkable", () => {
  const f = fixture();
  try {
    const applied = f.run();
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /patched/);

    const text = readFileSync(f.file, "utf8");
    assert.ok(text.includes("/* pi-switch-policy patch */"));
    assert.ok(text.includes("const promptedAt = Date.now();"), "records when the prompt was shown");
    assert.ok(text.includes("piSwitchForcedAnswer()"), "policy/one-shot answer");
    assert.ok(text.includes("Date.now() - promptedAt >= boundedMs - 250"), "only an elapsed deadline answers");
    assert.ok(text.includes("PI_SUBAGENTS_SWITCH_TIMEOUT_ANSWER"), "expiry answer");

    const again = f.run();
    assert.equal(again.status, 0);
    assert.match(again.stdout, /already/, "idempotent");

    const check = f.run(["--check"]);
    assert.equal(check.status, 0);
    assert.match(check.stdout, /PASS/);

    assert.ok(existsSync(join(f.dir, "state", "agent-handoff", "pi-subagents-backup", "chunk-guard.js")));
  } finally {
    f.cleanup();
  }
});

test("check fails and revert restores when unpatched", () => {
  const f = fixture();
  try {
    assert.equal(f.run(["--check"]).status, 1, "unpatched bundle fails the check");
    assert.equal(f.run().status, 0);
    const reverted = f.run(["--revert"]);
    assert.equal(reverted.status, 0);
    assert.equal(readFileSync(f.file, "utf8"), BUNDLE, "byte-identical to the original");
    assert.equal(f.run(["--check"]).status, 1);
  } finally {
    f.cleanup();
  }
});

test("reports a bundle-layout change instead of writing a half patch", () => {
  const f = fixture();
  try {
    writeFileSync(f.file, "function createSessionSwitchGuard(deps) { /* rewritten upstream */ }\n");
    const result = f.run();
    assert.equal(result.status, 3);
    assert.match(result.stdout, /anchor-mismatch/);
    assert.equal(readFileSync(f.file, "utf8"), "function createSessionSwitchGuard(deps) { /* rewritten upstream */ }\n");
  } finally {
    f.cleanup();
  }
});

test("exits quietly when pi-subagents is not installed", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-handoff-patch-none-"));
  try {
    const result = spawnSync(SCRIPT, [], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stdout, /not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revert verifies the bundle file set and fails loudly on a leftover chunk", () => {
  const f = fixture();
  try {
    assert.equal(f.run().status, 0);
    // A version upgrade adds a chunk after the patch was applied; a plain revert would leave it behind.
    writeFileSync(join(f.dir, "npm", "node_modules", "pi-subagents", "bundle", "chunk-next-version.js"), "// new chunk\n");

    const reverted = f.run(["--revert"]);
    assert.equal(reverted.status, 4, reverted.stdout);
    assert.match(reverted.stdout, /does not match the backup set/);
    assert.match(reverted.stdout, /chunk-next-version\.js/, "names the file to remove");
    assert.equal(readFileSync(f.file, "utf8"), BUNDLE, "the target itself was still restored");
  } finally {
    f.cleanup();
  }
});

test("revert reports an unchanged bundle set as verified", () => {
  const f = fixture();
  try {
    assert.equal(f.run().status, 0);
    const reverted = f.run(["--revert"]);
    assert.equal(reverted.status, 0, reverted.stdout);
    assert.match(reverted.stdout, /PASS: bundle file set matches the backup set/);
  } finally {
    f.cleanup();
  }
});
