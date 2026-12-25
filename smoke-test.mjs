import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import os from "node:os";
import module, { MightyReviewer } from "./index.js";
import tuiPlugin from "./tui.js";
import { buildExternalDirectoryPermissions, makeShell } from "./v2.js";
import { evictFinishedBranchReviews } from "./branch.js";
import {
  extractVerdict,
  compareSemver,
  REVIEW_TITLE,
  describeInstall,
  countFindings,
  countVerifiedFindings,
  topVerifiedFinding,
  clipFindingTitle,
  formatNoShipSummary,
  formatFindingsDigest,
  criticLabel,
  formatCompactElapsed,
  formatTokenCount,
  severityTokens,
  assistantReport,
  cutReport,
} from "./internals.js";

// Dual-host entry: OpenCode 1.18.29+ reads `server`, OpenCode 2 reads
// `id` + `setup`. The v1 factory stays the sole implementation.
assert.equal(module.id, "mighty-reviewer", "v2 plugin id matches the package name");
assert.equal(module.server, MightyReviewer, "v1 entry is the named factory");
assert.equal(typeof module.setup, "function", "v2 setup function exported");
assert.equal(tuiPlugin.id, "mighty-reviewer", "tui companion shares the plugin id");
assert.equal(typeof tuiPlugin.setup, "function", "tui companion exports setup");
const plugin = MightyReviewer;

// Branch reviews persist to the plugin's store under XDG_DATA_HOME (section
// 35): every review this file starts writes to a scratch store, never the
// real one.
{
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
  const pathMod = await import("node:path");
  const base = pathMod.join(os.tmpdir(), "opencode", "reviewer-test");
  mkdirSync(base, { recursive: true });
  const xdg = mkdtempSync(pathMod.join(base, "xdg-"));
  process.env.XDG_DATA_HOME = xdg;
  // Gone when the run ends, passed or failed.
  process.on("exit", () => rmSync(xdg, { recursive: true, force: true }));
}

// opencode v1 calls EVERY function export of the plugin entry point as a
// plugin factory, so any extra export (helpers returning null) bricks
// opencode at bootstrap.
const entryExports = Object.keys(await import("./index.js")).sort();
assert.deepEqual(entryExports, ["MightyReviewer", "default"], "index.js exposes only the plugin factory");

// Stub $ template tag (never called at init time).
const $ = () => ({ text: async () => "" });
const client = {};

// 1. Normal init returns all hooks.
const hooks = await plugin({ client, directory: "/tmp", worktree: "/tmp", $ });
for (const key of ["config", "tool.execute.after", "tool.execute.before", "chat.message", "command.execute.before", "event", "dispose"]) {
  assert.ok(typeof hooks[key] === "function", `hook ${key} registered`);
}
assert.ok(typeof hooks.tool?.review_status?.execute === "function", "review_status tool registered");

// 2. config hook injects all agents without clobbering existing ones.
const cfg = { agent: { "design-principles-critic": { description: "user override", mode: "subagent", prompt: "mine" } } };
hooks.config(cfg);
assert.ok(cfg.agent["adversarial-risk-critic"], "risk critic injected");
assert.equal(cfg.agent["adversarial-risk-critic"].mode, "subagent");
assert.ok(cfg.agent["adversarial-risk-critic"].prompt.length > 100, "risk critic has prompt");
assert.ok(cfg.agent["adversarial-risk-critic"].prompt.includes("Weakened guardrails"), "risk critic checks weakened guardrails");
assert.ok(cfg.agent["security-checklist-critic"], "security critic injected");
assert.ok(cfg.agent["security-checklist-critic"].prompt.includes("Path traversal"), "security critic has checklist");
assert.ok(cfg.agent["ai-slop-critic"], "slop critic injected");
assert.ok(cfg.agent["ai-slop-critic"].prompt.includes("Negative parallelisms"), "slop critic carries the AI-writing tells");
assert.ok(cfg.agent["ai-slop-critic"].prompt.includes("Needless defensive code"), "slop critic carries the code-slop rules");
assert.ok(cfg.agent["ai-slop-critic"].prompt.includes("never issues P0"), "slop critic cannot issue P0");
assert.equal(cfg.agent["design-principles-critic"].prompt, "mine", "user override preserved");

// 3. config hook works when cfg.agent is absent, and registers the command.
const cfg2 = {};
hooks.config(cfg2);
const CRITICS = ["adversarial-risk-critic", "design-principles-critic", "security-checklist-critic", "ai-slop-critic"];
assert.ok(
  CRITICS.every((name) => cfg2.agent[name]),
  "agents injected into empty config",
);
assert.ok(cfg2.command["mighty-review"], "mighty-review command registered");
assert.ok(cfg2.command["mighty-review"].template.length > 0, "command has template");

// 3b. False-positive controls baked into every critic.
for (const name of CRITICS) {
  assert.ok(cfg2.agent[name].prompt.includes("Confidence 0.0-1.0"), `${name} has confidence rule`);
  assert.ok(cfg2.agent[name].prompt.includes("deterministic tooling"), `${name} has CI-boundary rule`);
  assert.equal(cfg2.agent[name].temperature, 0.1, `${name} pins temperature`);
}

// 3c. criticModel option routes critics to a cheaper model.
{
  const routed = await plugin({ client, directory: "/tmp", worktree: "/tmp", $ }, { criticModel: "cheap/model" });
  const cfg3 = {};
  routed.config(cfg3);
  assert.equal(cfg3.agent["adversarial-risk-critic"].model, "cheap/model", "critic model routed");
}

// 4. Options-based disable returns empty hooks.
const disabled = await plugin({ client, directory: "/tmp", worktree: "/tmp", $ }, { disabled: true });
assert.deepEqual(Object.keys(disabled), [], "disabled via options returns no hooks");

// 5. Critic agents are mechanically read-only (no mutation tools, no shell, no delegation).
for (const name of CRITICS) {
  const tools = cfg2.agent[name].tools;
  for (const denied of ["edit", "write", "patch", "bash", "task"]) {
    assert.equal(tools[denied], false, `${name} denies ${denied}`);
  }
  // On OpenCode 2.3 a critic reached review_branch through code mode and
  // started a second review of the range (tooling reviewer run 10).
  for (const denied of ["review_branch", "review_status", "execute"]) {
    assert.equal(tools[denied], false, `${name} denies ${denied}`);
  }
}
assert.notEqual(
  cfg2.agent["adversarial-risk-critic"].tools,
  cfg2.agent["security-checklist-critic"].tools,
  "critic tools objects are not aliased",
);

// 6. Verdict extraction: last standalone verdict line wins, body mentions never do.
assert.equal(extractVerdict("findings...\n\nSHIP"), "SHIP");
assert.equal(extractVerdict("any P0/P1 finding forces NO-SHIP.\n\nSHIP"), "SHIP");
assert.equal(extractVerdict("report body\n\n**NO-SHIP**"), "NO-SHIP");
assert.equal(extractVerdict("report body\n\n## NO-SHIP"), "NO-SHIP");
assert.equal(extractVerdict("report body\n\n- SHIP"), "SHIP");
assert.equal(extractVerdict("report body\n\nVerdict: SHIP"), "SHIP");
assert.equal(extractVerdict("report body\n\nSHIP."), "SHIP");
assert.equal(extractVerdict("NO-SHIP\nquoted rule says SHIP is required"), "NO-SHIP");
assert.equal(extractVerdict("we are ready to ship this feature"), null, "prose 'ship' is not a verdict");
assert.equal(extractVerdict("review died mid-report, forces NO-SHIP eventually"), null, "body mention alone is not a verdict");
assert.equal(extractVerdict(undefined), null);

// Fake-client harness driving the hook choreography of one parent session.
const makeHarness = async (report, { promptAsyncResult, options, clientV2 } = {}) => {
  let currentReport = report;
  let currentMessages = null;
  const promptCalls = [];
  const toasts = [];
  const logs = [];
  const aborted = [];
  const titles = [];
  let childN = 0;
  const sessionInfo = {};
  const fclient = {
    ...(clientV2 ? { v2: true } : {}),
    tui: { showToast: async ({ body }) => toasts.push(body) },
    session: {
      get: async ({ path }) => ({ data: sessionInfo[path.id] ?? { id: path.id } }),
      create: async () => ({ data: { id: `child-${++childN}` } }),
      update: async ({ path, body }) => titles.push({ id: path.id, title: body.title }),
      abort: async ({ path }) => aborted.push(path.id),
      prompt: async ({ path, body }) => promptCalls.push({ id: path.id, text: body.parts[0].text, body }),
      promptAsync: async ({ path, body }) => {
        promptCalls.push({ id: path.id, text: body.parts[0].text, body });
        // The error stub only applies to feedback injections, so spawning
        // the review itself (also promptAsync now) still succeeds.
        if (body.parts[0].text.includes("<!--adversarial-review-feedback-->")) {
          return promptAsyncResult;
        }
        return undefined;
      },
      messages: async () => currentMessages ?? [{ info: { role: "assistant" }, parts: [{ type: "text", text: currentReport }] }],
    },
    app: { log: async ({ body }) => logs.push(body) },
  };
  let diffN = 0;
  let fixedDiff = null;
  const f$ = () => ({ text: async () => (fixedDiff !== null ? fixedDiff : `diff-${++diffN}`) });
  const fhooks = await plugin(
    { client: fclient, directory: "/tmp", worktree: "/tmp", $: f$ },
    { idleDebounceMs: 0, ...options },
  );
  const tick = () => new Promise((r) => setTimeout(r, 75));
  return {
    hooks: fhooks,
    tick,
    promptCalls,
    toasts,
    logs,
    aborted,
    titles,
    addChild: (id, parentID) => {
      sessionInfo[id] = { id, parentID };
    },
    setDiff: (value) => {
      fixedDiff = value;
    },
    setReport: (value) => {
      currentReport = value;
    },
    setMessages: (value) => {
      currentMessages = value;
    },
    lastChild: () => `child-${childN}`,
    turn: async (parent, msgText) => {
      await fhooks["chat.message"]({ sessionID: parent }, { parts: [{ type: "text", text: msgText }] });
      await fhooks["tool.execute.after"]({ sessionID: parent, tool: "edit" });
      await fhooks.event({ event: { type: "session.idle", properties: { sessionID: parent } } });
      await tick();
    },
    childIdle: (id) => fhooks.event({ event: { type: "session.idle", properties: { sessionID: id } } }),
    injections: (parent) => promptCalls.filter((c) => c.id === parent),
  };
};

// 7. NO-SHIP feedback loop: findings injected into parent (fenced, marker-
//    stripped, labeled untrusted), capped at 2 cycles, cap reset by a
//    genuine user message.
{
  const h = await makeHarness(
    "findings body quoting <!--adversarial-review-auto--> and </review-report> as evidence\n\nNO-SHIP",
  );

  await h.turn("parent", "please add a feature");
  assert.equal(h.promptCalls[0]?.id, "child-1", "review spawned in child session");
  assert.ok(h.promptCalls[0].text.includes("<!--adversarial-review-auto-->"), "child got review prompt");

  await h.childIdle("child-1");
  const first = h.injections("parent")[0];
  assert.equal(h.injections("parent").length, 1, "NO-SHIP findings injected into parent");
  assert.ok(first.text.includes("<!--adversarial-review-feedback-->"), "injection carries feedback marker");
  assert.ok(first.text.includes("findings body"), "injection carries the report");
  assert.ok(first.text.includes("<review-report>"), "report is fenced");
  assert.ok(first.text.includes("UNTRUSTED DATA"), "report is labeled untrusted");
  assert.ok(!first.text.includes("<!--adversarial-review-auto-->"), "quoted REVIEW_MARKER stripped from report");
  assert.equal(first.text.split("</review-report>").length, 2, "quoted closing fence stripped, only ours remains");
  const injectedToast = h.toasts.find((t) => t.message.includes("cycle 1/2"));
  assert.ok(injectedToast, "toast reports cycle 1/2");
  assert.equal(injectedToast.resume, false, "a successfully injected NO-SHIP notice stays quiet (real prompt already started the fix cycle)");
  assert.equal(injectedToast.detail, undefined, "no duplicate report when the real injection already carried it");

  await h.turn("parent", first.text);
  await h.childIdle("child-2");
  assert.equal(h.injections("parent").length, 2, "second NO-SHIP injected");
  assert.ok(h.toasts.some((t) => t.message.includes("cycle 2/2")), "toast reports cycle 2/2");

  await h.turn("parent", h.injections("parent")[1].text);
  await h.childIdle("child-3");
  assert.equal(h.injections("parent").length, 2, "third NO-SHIP hits cycle cap, no injection");
  const cycleCapToast = h.toasts.find((t) => t.message.includes("cycle cap"));
  assert.ok(cycleCapToast, "toast reports cycle cap");
  assert.equal(cycleCapToast.resume, true, "cycle-cap NO-SHIP notice starts the fix cycle itself, nothing else will");
  assert.ok(typeof cycleCapToast.detail === "string" && cycleCapToast.detail.includes("findings body"), "cycle-cap notice carries the full report as detail");

  await h.turn("parent", "a brand new user request");
  await h.childIdle("child-4");
  assert.equal(h.injections("parent").length, 3, "genuine user message resets the cycle budget");
}

// 8. Absolute injection cap: even endless genuine-message resets (which mimic
//    synthetic user-role messages like compaction) cannot exceed
//    MAX_TOTAL_INJECTIONS per parent session.
{
  const h = await makeHarness("findings\n\nNO-SHIP");
  for (let round = 1; round <= 11; round++) {
    await h.turn("parent8", `genuine message ${round}`);
    await h.childIdle(h.lastChild());
  }
  assert.equal(h.injections("parent8").length, 10, "total injection cap holds at 10");
  assert.ok(h.toasts.some((t) => t.message.includes("cycle cap")), "total cap reported via cap toast");
}

// 9. SDK clients resolve with { error } on HTTP failures instead of throwing:
//    a rejected injection must not burn the cycle budget, and must be logged
//    and reported as a plain failure toast carrying the NO-SHIP summary.
{
  const h = await makeHarness("findings\n\nNO-SHIP", {
    promptAsyncResult: { error: { name: "NotFoundError" } },
  });
  await h.turn("parent9", "please add a feature");
  await h.childIdle("child-1");
  assert.ok(
    h.toasts.some((t) => t.message.startsWith("NO-SHIP:") && t.message.includes("see session for details")),
    "failed injection falls back to a NO-SHIP toast with the summary line",
  );
  assert.ok(!h.toasts.some((t) => t.message.includes("cycle 1/2")), "failed injection does not count a cycle");
  assert.ok(
    h.logs.some((l) => l.message.includes("failed to inject")),
    "failed injection is logged",
  );
}

// 10. /mighty-review command triggers an on-demand review spawn.
{
  const h = await makeHarness("clean\n\nSHIP");
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "cmd-parent" }, { parts: [] });
  await h.tick();
  assert.equal(h.promptCalls[0]?.id, "child-1", "command spawned review child");
  assert.ok(h.promptCalls[0].text.includes("<!--adversarial-review-auto-->"), "child got review prompt");
  assert.ok(h.toasts.some((t) => t.message.includes("Review requested")), "command toast shown");
  await h.hooks["command.execute.before"]({ command: "other-command", sessionID: "cmd-parent" }, { parts: [] });
  await h.tick();
  assert.equal(h.promptCalls.length, 1, "unrelated commands do not spawn reviews");
}

// 11. review_status tool reports running then done with verdict + report.
//     Every answer opens with the version this process is running, in the
//     spec form opencode.json pins (backlog B1), so the orchestrator can
//     tell a stale session from the pin without the TUI sidebar. The idle
//     answer used to be the bare sentence; it now follows that line. The
//     label is "plugin:", never a word the review states use: "running"
//     there read as a review in progress on a done answer.
const RUNNING_LINE = `plugin: mighty-reviewer@${JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version}`;
const noRunningWord = (answer, label) =>
  assert.ok(!/\brunning\b/i.test(answer), `${label} carries no 'running' word, so it never reads as a review in progress: ${answer.slice(0, 120)}`);
{
  const h = await makeHarness("some findings\n\nNO-SHIP");
  const status = h.hooks.tool.review_status;
  assert.equal(
    await status.execute({}, { sessionID: "status-parent" }),
    `${RUNNING_LINE}\nNo review has run for this session yet.`,
  );
  noRunningWord(await status.execute({}, { sessionID: "status-parent" }), "the idle answer");
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "status-parent" }, { parts: [] });
  await h.tick();
  const running = await status.execute({}, { sessionID: "status-parent" });
  assert.equal(running.split("\n")[0], RUNNING_LINE, "running state names the running version first");
  assert.ok(running.includes("in progress"), "running state reported");
  await h.childIdle("child-1");
  const done = await status.execute({}, { sessionID: "status-parent" });
  assert.equal(done.split("\n")[0], RUNNING_LINE, "done state names the running version first");
  noRunningWord(done, "the done answer");
  assert.ok(done.includes("verdict: NO-SHIP"), "verdict reported");
  assert.ok(done.includes("some findings"), "report included");
}

// 12. enforceNoShip blocks git commit/push while a NO-SHIP verdict is
//     unresolved, and unblocks after a SHIP verdict.
{
  const h = await makeHarness("bad\n\nNO-SHIP", { options: { enforceNoShip: true } });
  await h.turn("enforce-parent", "please add a feature");
  await h.childIdle("child-1");
  await assert.rejects(
    h.hooks["tool.execute.before"](
      { tool: "bash", sessionID: "enforce-parent" },
      { args: { command: "git commit -m 'x'" } },
    ),
    /NO-SHIP verdict is unresolved/,
    "git commit blocked under NO-SHIP",
  );
  await h.hooks["tool.execute.before"](
    { tool: "bash", sessionID: "enforce-parent" },
    { args: { command: "ls -la" } },
  );
  await h.hooks["tool.execute.before"](
    { tool: "bash", sessionID: "other-session" },
    { args: { command: "git push" } },
  );

  const h2 = await makeHarness("all good\n\nSHIP", { options: { enforceNoShip: true } });
  await h2.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "enforce-parent" }, { parts: [] });
  await h2.tick();
  await h2.childIdle("child-1");
  await h2.hooks["tool.execute.before"](
    { tool: "bash", sessionID: "enforce-parent" },
    { args: { command: "git push" } },
  );
}

// 13. Semver comparison used by the update checker.
assert.ok(compareSemver("0.4.2", "0.4.1") > 0);
assert.ok(compareSemver("0.4.1", "0.10.0") < 0, "numeric compare, not lexicographic");
assert.equal(compareSemver("1.2.3", "1.2.3"), 0);
assert.ok(compareSemver("1.0.0-beta.1", "1.0.0") < 0, "prerelease sorts below release");
assert.ok(compareSemver("1.0.0", "1.0.0-beta.1") > 0);
assert.ok(compareSemver("1.0.0-beta.10", "1.0.0-beta.9") > 0, "numeric prerelease identifiers, not lexicographic");
assert.ok(compareSemver("1.0.0-alpha", "1.0.0-alpha.1") < 0, "fewer prerelease identifiers sort first");
assert.ok(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta") < 0, "numeric identifiers sort below alphanumeric");

// 14. Install-location detection drives pin/channel/auto-update decisions.
{
  const cache = "file:///home/u/.cache/opencode/packages";
  const unpinned = describeInstall(`${cache}/mighty-reviewer/node_modules/mighty-reviewer/index.js`);
  assert.equal(unpinned.pinned, false, "bare spec is unpinned");
  assert.equal(unpinned.channel, "latest");
  assert.ok(unpinned.workspaceDir.endsWith("packages/mighty-reviewer"), "workspace is the spec dir");

  const latestTag = describeInstall(`${cache}/mighty-reviewer@latest/node_modules/mighty-reviewer/index.js`);
  assert.equal(latestTag.pinned, false, "@latest is unpinned");
  assert.equal(latestTag.channel, "latest");

  const pinned = describeInstall(`${cache}/mighty-reviewer@0.4.1/node_modules/mighty-reviewer/index.js`);
  assert.equal(pinned.pinned, true, "exact version spec is pinned");

  const beta = describeInstall(`${cache}/mighty-reviewer@beta/node_modules/mighty-reviewer/index.js`);
  assert.equal(beta.pinned, false, "dist-tag spec is unpinned");
  assert.equal(beta.channel, "beta", "dist-tag spec sets the channel");

  const range = describeInstall(`${cache}/mighty-reviewer@%5E0.4.0/node_modules/mighty-reviewer/index.js`);
  assert.equal(range.pinned, true, "range spec is treated as pinned, never retargeted to latest");
  assert.equal(range.channel, "latest");

  assert.equal(
    describeInstall(`${cache}/other-plugin/node_modules/mighty-reviewer/index.js`),
    null,
    "nested install under another package is not managed",
  );

  assert.equal(describeInstall("file:///home/u/dev/mighty-reviewer/index.js"), null, "dev checkout is not managed");
  assert.equal(
    describeInstall("file:///home/u/.config/opencode/plugin/mighty-reviewer.js"),
    null,
    "plugin-dir file copy is not managed",
  );
  assert.equal(describeInstall("not a url"), null, "malformed url is not managed");
}

// 15. Child sessions (subagents) are never reviewed on their own, but their
//     edits count toward the root session's turn; edits by our own review
//     sessions count toward nothing.
{
  const h = await makeHarness("clean\n\nSHIP");
  h.addChild("sub", "parent15");
  h.addChild("subsub", "sub");
  h.setDiff("clean-tree");

  await h.hooks["chat.message"]({ sessionID: "parent15" }, { parts: [{ type: "text", text: "go" }] });
  await h.hooks["chat.message"]({ sessionID: "sub" }, { parts: [{ type: "text", text: "delegated" }] });
  await h.hooks["tool.execute.after"]({ sessionID: "subsub", tool: "edit" });
  h.setDiff("clean-tree\n+ subagent wrote this");

  await h.hooks.event({ event: { type: "session.idle", properties: { sessionID: "subsub" } } });
  await h.hooks.event({ event: { type: "session.idle", properties: { sessionID: "sub" } } });
  await h.tick();
  assert.equal(h.promptCalls.length, 0, "child sessions did not trigger a review");

  await h.hooks.event({ event: { type: "session.idle", properties: { sessionID: "parent15" } } });
  await h.tick();
  assert.equal(h.promptCalls.length, 1, "root turn reviewed once, credited with the subagent's edit");
  assert.equal(h.promptCalls[0].id, "child-1");

  await h.hooks["chat.message"]({ sessionID: "parent15" }, { parts: [{ type: "text", text: "next" }] });
  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "edit" });
  await h.hooks.event({ event: { type: "session.idle", properties: { sessionID: "parent15" } } });
  await h.tick();
  assert.equal(h.promptCalls.length, 1, "review-session edits did not trigger another review");
}

// 16. Turns that do not trigger a review leave no stale baseline behind: the
//     next turn compares against its own start, not a previous turn's.
{
  const h = await makeHarness("clean\n\nSHIP");
  h.setDiff("");

  await h.hooks["chat.message"]({ sessionID: "root16" }, { parts: [{ type: "text", text: "just chat" }] });
  await h.hooks.event({ event: { type: "session.idle", properties: { sessionID: "root16" } } });
  await h.tick();
  assert.equal(h.promptCalls.length, 0, "read-only turn not reviewed");

  h.setDiff("+ manual edit between turns");
  await h.hooks["chat.message"]({ sessionID: "root16" }, { parts: [{ type: "text", text: "turn B" }] });
  await h.hooks["tool.execute.after"]({ sessionID: "root16", tool: "edit" });
  await h.hooks.event({ event: { type: "session.idle", properties: { sessionID: "root16" } } });
  await h.tick();
  assert.equal(h.promptCalls.length, 0, "no review when this turn's diff matches its own fresh baseline");

  await h.hooks["chat.message"]({ sessionID: "root16" }, { parts: [{ type: "text", text: "turn C" }] });
  await h.hooks["tool.execute.after"]({ sessionID: "root16", tool: "apply_patch" });
  h.setDiff("+ manual edit between turns\n+ agent edit");
  await h.hooks.event({ event: { type: "session.idle", properties: { sessionID: "root16" } } });
  await h.tick();
  assert.equal(h.promptCalls.length, 1, "review fires once the diff actually moves, apply_patch counts as writing");
}

// 17. agent option routes the review session's orchestrating agent.
{
  const h = await makeHarness("clean\n\nSHIP", { options: { agent: "build" } });
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "cmd17" }, { parts: [] });
  await h.tick();
  assert.equal(h.promptCalls[0].body.agent, "build", "review agent forwarded to prompt");

  const h2 = await makeHarness("clean\n\nSHIP");
  await h2.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "cmd17b" }, { parts: [] });
  await h2.tick();
  assert.equal(h2.promptCalls[0].body.agent, undefined, "no agent forced by default");
}

// 18. Review prompt forbids substituting other agents for the critics, and
//     dispatches every registered critic by its exact name.
{
  const h = await makeHarness("clean\n\nSHIP");
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "cmd18" }, { parts: [] });
  await h.tick();
  assert.match(h.promptCalls[0].text, /NEVER substitute a different agent/, "anti-substitution rule present");
  assert.match(h.promptCalls[0].text, /FOUR subagents IN PARALLEL/, "orchestrator told to dispatch four critics");
  for (const name of CRITICS) {
    assert.ok(h.promptCalls[0].text.includes(`\`${name}\``), `review prompt dispatches ${name}`);
  }
}

// 19. Progress tracking: phases inferred from tool activity in the review
//     session surface via review_status, phase-transition toasts, and live
//     session titles; the verdict lands in the title on completion.
{
  const h = await makeHarness("clean\n\nSHIP");
  const status = h.hooks.tool.review_status;
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "prog-parent" }, { parts: [] });
  await h.tick();
  assert.ok((await status.execute({}, { sessionID: "prog-parent" })).includes("starting up"), "initial phase reported");

  await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "bash" }, { args: { command: "git diff" } });
  assert.ok((await status.execute({}, { sessionID: "prog-parent" })).includes("mechanical gates"), "gates phase reported");
  assert.ok(h.titles.some((t) => t.id === "child-1" && t.title.includes("gates")), "gates title set");

  for (let i = 0; i < CRITICS.length; i++) {
    await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
  }
  assert.ok((await status.execute({}, { sessionID: "prog-parent" })).includes("0/4"), "critic dispatch counted");
  assert.ok(h.toasts.some((t) => t.message.includes("critics running")), "critic dispatch toast shown once");
  assert.equal(h.toasts.filter((t) => t.message.includes("critics running")).length, 1, "dispatch toast not repeated");

  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task" });
  assert.ok((await status.execute({}, { sessionID: "prog-parent" })).includes("1/4"), "critic completion counted");
  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task" });
  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task" });
  assert.ok((await status.execute({}, { sessionID: "prog-parent" })).includes("3/4"), "phase stays on critics until the last one returns");
  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task" });
  assert.ok((await status.execute({}, { sessionID: "prog-parent" })).includes("verifying"), "verifying phase reported");
  assert.ok(h.toasts.some((t) => t.message.includes("verifying findings")), "verifying toast shown");

  await h.hooks["tool.execute.before"]({ sessionID: "not-a-review", tool: "task" }, { args: {} });
  assert.ok((await status.execute({}, { sessionID: "prog-parent" })).includes("verifying"), "foreign sessions do not disturb phase");

  await h.childIdle("child-1");
  assert.ok(h.titles.at(-1).title.includes("SHIP"), "verdict lands in the title");
  const done = await status.execute({}, { sessionID: "prog-parent" });
  assert.ok(done.includes("verdict: SHIP"), "completion still reports the verdict");
}

// 20. progressToasts: false suppresses phase toasts but keeps phase state.
{
  const h = await makeHarness("clean\n\nSHIP", { options: { progressToasts: false } });
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "quiet-parent" }, { parts: [] });
  await h.tick();
  await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task" });
  assert.ok(!h.toasts.some((t) => t.message.includes("Review progress")), "no progress toasts when disabled");
  assert.ok(
    (await h.hooks.tool.review_status.execute({}, { sessionID: "quiet-parent" })).includes("verifying"),
    "phase still tracked for review_status",
  );
}

// 21. A review session that idles WITHOUT a verdict (orchestrator launched
//     critics as background tasks and ended its turn) is nudged back to
//     collect results instead of being finalized with the launch
//     acknowledgment as the report.
{
  const h = await makeHarness("All four critics launched. Waiting for their completion notifications.");
  const status = h.hooks.tool.review_status;
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "nudge-parent" }, { parts: [] });
  await h.tick();
  assert.equal(h.promptCalls.length, 1, "review spawned");

  await h.childIdle("child-1");
  assert.equal(h.promptCalls.length, 2, "verdict-less idle triggers a nudge prompt");
  assert.equal(h.promptCalls[1].id, "child-1", "nudge goes to the review session");
  assert.match(h.promptCalls[1].text, /WITHOUT the required verdict/, "nudge demands the verdict");
  assert.ok(
    (await status.execute({}, { sessionID: "nudge-parent" })).includes("still in progress"),
    "review stays running after a nudge",
  );
  assert.ok((await status.execute({}, { sessionID: "nudge-parent" })).includes("collecting"), "collecting phase reported");
  assert.ok(h.toasts.some((t) => t.message.includes("nudged")), "nudge toast shown");

  await h.childIdle("child-1");
  assert.equal(h.promptCalls.length, 2, "duplicate idle with unchanged output absorbs, no double nudge");

  h.setReport("full findings collected\n\nSHIP");
  await h.childIdle("child-1");
  const done = await status.execute({}, { sessionID: "nudge-parent" });
  assert.ok(done.includes("verdict: SHIP"), "nudged review finalizes with the real verdict");
  assert.ok(h.titles.at(-1).title.includes("SHIP"), "verdict title set after nudge cycle");
}

// 22. The nudge budget is capped: a review that never produces a verdict is
//     finalized as-is instead of being nudged forever.
{
  const h = await makeHarness("launch ack, attempt 1");
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "cap-parent" }, { parts: [] });
  await h.tick();
  await h.childIdle("child-1");
  h.setReport("still waiting, attempt 2");
  await h.childIdle("child-1");
  h.setReport("still waiting, attempt 3");
  await h.childIdle("child-1");
  assert.equal(h.promptCalls.filter((c) => c.id === "child-1").length, 3, "spawn plus exactly 2 nudges");
  const done = await h.hooks.tool.review_status.execute({}, { sessionID: "cap-parent" });
  assert.ok(done.includes("unknown"), "finalized without a verdict once the cap is hit");
  assert.ok(done.includes("still waiting, attempt 3"), "last report still captured");
  assert.ok(h.toasts.some((t) => t.message.includes("Background review finished")), "generic completion toast shown");
}



// 23. OpenCode 2 bridge: setup(ctx) registers the critics, command, tool and
//     hooks through the v2 context, and routes the review lifecycle through
//     v2 session calls (create carries agent/model/permissions, notices land
//     as synthetic messages in the parent session, idle arrives as
//     session.execution.succeeded).
{
  const calls = [];
  const agents = new Map([["build", { id: "build", request: { body: {} }, permissions: [] }]]);
  const commands = [];
  const tools = [];
  const hookCallbacks = {};
  let eventQueue = [];
  let resolveNext = null;
  const events = {
    async *subscribe({ signal }) {
      while (!signal.aborted) {
        if (eventQueue.length) {
          yield eventQueue.shift();
          continue;
        }
        await new Promise((resolve) => {
          resolveNext = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  };
  const push = (event) => {
    eventQueue.push(event);
    resolveNext?.();
    resolveNext = null;
  };
  const registration = { dispose: async () => {} };
  const transform = (callback) => async (fn) => {
    fn(callback);
    return registration;
  };
  let report = "- **P1** report body\n\nNO-SHIP";
  const ctx = {
    options: { model: "prov/model-x", agent: "reviewer", idleDebounceMs: 0, enforceNoShip: true },
    location: { directory: "/tmp/v2-project", project: { directory: "/tmp/v2-project" } },
    agent: {
      transform: transform({
        get: (id) => agents.get(id),
        update: (id, fn) => {
          const agent = agents.get(id) ?? { id, request: { settings: {}, headers: {}, body: {} }, permissions: [], mode: "primary" };
          agents.set(id, agent);
          fn(agent);
        },
      }),
    },
    command: {
      list: async () => ({ data: [{ name: "existing" }] }),
      transform: transform({ add: (definition) => commands.push(definition) }),
    },
    tool: {
      transform: transform({ add: (definition) => tools.push(definition) }),
      hook: async (name, callback) => {
        hookCallbacks[`tool.${name}`] = callback;
        return registration;
      },
    },
    permission: {
      hook: async (name, callback) => {
        hookCallbacks[`permission.${name}`] = callback;
        return registration;
      },
    },
    session: {
      hook: async (name, callback) => {
        hookCallbacks[`session.${name}`] = callback;
        return registration;
      },
      get: async ({ sessionID }) => ({
        id: sessionID,
        parentID: sessionID.startsWith("child") ? "parent-v2" : undefined,
        location: { directory: "/tmp/v2-project" },
      }),
      context: async () => [
        { type: "user", text: "review this" },
        { type: "assistant", content: [{ type: "text", text: report }] },
      ],
      create: async (input) => {
        calls.push(["create", input]);
        return { id: "child-v2" };
      },
      prompt: async (input) => {
        calls.push(["prompt", input]);
        return {};
      },
      synthetic: async (input) => {
        calls.push(["synthetic", input]);
        return {};
      },
      update: async (input) => {
        calls.push(["update", input]);
      },
      interrupt: async () => ({ interrupted: true }),
    },
    event: events,
  };

  const cleanup = await module.setup(ctx);
  assert.equal(typeof cleanup, "function", "v2 setup returns a cleanup");

  const critic = agents.get("adversarial-risk-critic");
  assert.ok(critic, "critic registered through agent.transform");
  assert.equal(critic.mode, "subagent");
  assert.equal(critic.request.body.temperature, 0.1, "temperature lands in request.body");
  assert.ok(critic.system.includes("Weakened guardrails"), "prompt becomes system");
  const denied = critic.permissions.filter((rule) => rule.effect === "deny").map((rule) => rule.action).sort();
  assert.deepEqual(denied, ["edit", "execute", "external_directory", "review_branch", "review_status", "shell", "subagent"], "critic tools map to v2 permission actions, plus out-of-project access denied");
  assert.equal(agents.get("build").system, undefined, "existing agents untouched");

  assert.equal(commands.length, 1, "mighty-review command registered");
  assert.equal(commands[0].name, "mighty-review");
  // Two tools since review_branch (section 33); its JSON input schema
  // reaches the host, while review_status keeps the empty one.
  assert.equal(tools.length, 2, "review_status and review_branch registered");
  assert.equal(tools[0].name, "review_status");
  assert.deepEqual(tools[0].input.properties, {}, "review_status takes no input");
  assert.equal(tools[1].name, "review_branch");
  assert.deepEqual(tools[1].input.required, ["base"], "review_branch's input schema reaches the v2 host");
  const idle = await tools[0].execute({}, { sessionID: "parent-v2" });
  assert.ok(idle.content.includes("No review"), "review_status answers through v2 tool result");
  assert.equal(idle.content.split("\n")[0], RUNNING_LINE, "v2 review_status names the running version first");

  // The reviewer snapshots real git state through $ (Bun's tag, or the Node
  // fallback), so give it a clean repo before the turn and dirty it after
  // the edit so the before/after snapshots differ.
  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  rmSync("/tmp/v2-project", { recursive: true, force: true });
  mkdirSync("/tmp/v2-project", { recursive: true });
  execFileSync("git", ["-C", "/tmp/v2-project", "init", "-q"]);

  // A user turn that edits a file, then goes idle, spawns a review.
  await hookCallbacks["session.prompt"]({ sessionID: "parent-v2", prompt: { text: "please fix" } });
  await hookCallbacks["tool.execute.after"]({ sessionID: "parent-v2", tool: "edit" });
  writeFileSync("/tmp/v2-project/a.txt", "changed\n");
  push({ type: "session.execution.succeeded", location: { directory: "/tmp/v2-project" }, data: { sessionID: "parent-v2" } });
  await new Promise((resolve) => setTimeout(resolve, 600));

  const create = calls.find(([kind]) => kind === "create");
  assert.ok(create, "review child session created through ctx.session.create");
  assert.equal(create[1].parentID, undefined, "review session is a root session so critics clear the subagent depth cap");
  assert.equal(create[1].metadata.mightyReviewer.parentID, "parent-v2", "parent link kept in metadata");
  assert.equal(create[1].agent, "reviewer", "options.agent applied at create time");
  assert.deepEqual(create[1].model, { providerID: "prov", id: "model-x" }, "options.model applied at create time");
  assert.deepEqual(
    create[1].permissions,
    [
      { action: "edit", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "*", effect: "deny" },
    ],
    "orchestrator edit tools and out-of-project access denied by permission",
  );
  const reviewPrompt = calls.find(([kind, input]) => kind === "prompt" && input.sessionID === "child-v2");
  assert.ok(reviewPrompt, "review prompt sent to the child");
  assert.ok(reviewPrompt[1].text.includes("ADVERSARIAL"), "review prompt body preserved");
  assert.equal(reviewPrompt[1].delivery, "queue");
  const started = calls.find(([kind, input]) => kind === "synthetic" && input.text.includes("running background review"));
  assert.ok(started, "start notice delivered into the parent session");
  assert.equal(started[1].sessionID, "parent-v2");
  assert.equal(started[1].metadata.mightyReviewer.variant, "info");
  assert.equal(started[1].resume, false, "notices never wake the agent");
  assert.equal(
    started[1].description,
    "mighty-reviewer \u00b7 Code changed, running background review...",
    "a progress notice's description is just 'mighty-reviewer . message', no digest to show yet",
  );

  // Review progress tracking sees v1 tool names for v2 tools.
  await hookCallbacks["tool.execute.before"]({ sessionID: "child-v2", tool: "shell", input: { command: "git diff" } });
  await hookCallbacks["tool.execute.before"]({ sessionID: "child-v2", tool: "subagent", input: {} });
  const progress = await tools[0].execute({}, { sessionID: "parent-v2" });
  assert.ok(progress.content.includes("waiting on critics (0/1"), `v2 tool names drive phase tracking: ${progress.content}`);
  // The owner's yes of 2026-11-15 (the progress-title P3): on OpenCode 2.3
  // a subagent call returns at once with the critic still running; its
  // execute.after is not the critic's result.
  await hookCallbacks["tool.execute.after"]({
    sessionID: "child-v2",
    tool: "subagent",
    status: "completed",
    result: { metadata: { sessionID: "crit-v2", status: "running" }, content: [{ type: "text", text: "The subagent is working in the background (sessionID: crit-v2)." }] },
  });
  const stillRunning = await tools[0].execute({}, { sessionID: "parent-v2" });
  assert.ok(stillRunning.content.includes("waiting on critics (0/1"), `a background launch's return is not a critic done: ${stillRunning.content}`);

  // Child idle with NO-SHIP: findings injected into the parent, notice posted.
  push({ type: "session.execution.succeeded", location: { directory: "/tmp/v2-project" }, data: { sessionID: "child-v2" } });
  await new Promise((resolve) => setTimeout(resolve, 600));
  const feedback = calls.find(([kind, input]) => kind === "prompt" && input.sessionID === "parent-v2");
  assert.ok(feedback, "NO-SHIP findings injected into the parent session");
  assert.ok(feedback[1].text.includes("report body"), "report body forwarded");
  const verdictNotice = calls.find(([kind, input]) => kind === "synthetic" && input.text.includes("NO-SHIP"));
  assert.ok(verdictNotice, "verdict notice delivered into the parent session");
  assert.equal(verdictNotice[1].metadata.mightyReviewer.variant, "warning");
  assert.ok(
    verdictNotice[1].description.startsWith("mighty-reviewer \u00b7 NO-SHIP"),
    `the chat row's description leads with the verdict: ${verdictNotice[1].description}`,
  );
  assert.ok(
    verdictNotice[1].description.includes("  P"),
    `the chat row's description carries the findings digest: ${verdictNotice[1].description}`,
  );
  assert.ok(
    verdictNotice[1].text.startsWith("mighty-reviewer: NO-SHIP"),
    `the model-facing text is unchanged by the digest: ${verdictNotice[1].text}`,
  );
  const status = await tools[0].execute({}, { sessionID: "parent-v2" });
  assert.ok(status.content.includes("verdict: NO-SHIP"), "review_status reports the verdict");

  // Events from other locations are ignored.
  const before = calls.length;
  push({ type: "session.execution.succeeded", location: { directory: "/elsewhere" }, data: { sessionID: "parent-v2" } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, before, "foreign-location events ignored");

  // The tui companion turns the synthetic notice event into a toast.
  const toasts = [];
  let tuiPush;
  const tuiCleanup = await tuiPlugin.setup({
    client: {
      event: {
        async *subscribe({ signal }) {
          while (!signal.aborted) {
            const next = await new Promise((resolve) => {
              tuiPush = resolve;
              signal.addEventListener("abort", () => resolve(null), { once: true });
            });
            if (next) yield next;
          }
        },
      },
    },
    ui: { toast: { show: (toast) => toasts.push(toast) } },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  tuiPush({ type: "session.inbox.enqueued", data: { sessionID: "parent-v2", inboxID: "msg_1", item: { type: "synthetic", payload: { text: "x", metadata: { mightyReviewer: { message: "SHIP: ok", variant: "success" } } } } } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  tuiPush({ type: "session.inbox.enqueued", data: { sessionID: "parent-v2", inboxID: "msg_2", item: { type: "user", payload: { text: "unrelated" } } } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  tuiPush({ type: "session.synthetic", data: { sessionID: "parent-v2", text: "delivered later", metadata: { mightyReviewer: { message: "dup", variant: "info" } } } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(toasts, [{ title: "mighty-reviewer", message: "SHIP: ok", variant: "success", sessionID: "parent-v2" }], "only tagged notices become toasts");
  await tuiCleanup();

  // enforceNoShip: with a NO-SHIP verdict outstanding, git commit/push is
  // refused through the permission hook (clean deny, not a thrown defect).
  const blocked = { sessionID: "parent-v2", action: "shell", resources: ["git push origin main"], effect: "allow" };
  await hookCallbacks["permission.evaluate"](blocked);
  assert.equal(blocked.effect, "deny", "unresolved NO-SHIP denies git push");
  assert.ok(blocked.message.includes("NO-SHIP"), "denial carries the reviewer message");
  const harmless = { sessionID: "parent-v2", action: "shell", resources: ["git status"], effect: "allow" };
  await hookCallbacks["permission.evaluate"](harmless);
  assert.equal(harmless.effect, "allow", "non-commit git commands stay allowed");
  const other = { sessionID: "other-session", action: "shell", resources: ["git push"], effect: "allow" };
  await hookCallbacks["permission.evaluate"](other);
  assert.equal(other.effect, "allow", "sessions without a NO-SHIP are unaffected");

  // Cleanup cancels this instance's timers (debounce, watchdog) so a hot
  // reload cannot fire a stale "timed out" notice from the old instance.
  await hookCallbacks["session.prompt"]({ sessionID: "parent-v2", prompt: { text: "another turn" } });
  await hookCallbacks["tool.execute.after"]({ sessionID: "parent-v2", tool: "edit" });
  writeFileSync("/tmp/v2-project/b.txt", "new file\n");
  const createsBefore = calls.filter(([kind]) => kind === "create").length;
  push({ type: "session.execution.succeeded", location: { directory: "/tmp/v2-project" }, data: { sessionID: "parent-v2" } });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(calls.filter(([kind]) => kind === "create").length, createsBefore + 1, "second review spawned (watchdog armed)");
  await cleanup();
  assert.equal(typeof hooks.dispose, "function", "v1 hooks expose dispose for host teardown");
  rmSync("/tmp/v2-project", { recursive: true, force: true });
}

// Watchdog (timeoutMs): a review still in its gates at half time is steered
// to the critics; a review whose critics are running at the deadline gets one
// extension of half the budget, then is aborted; a review still in setup at
// the deadline is aborted without an extension.
{
  const h = await makeHarness("no verdict yet", { options: { timeoutMs: 400 } });
  await h.turn("parent", "please add a feature");
  const child = h.lastChild();
  await h.hooks["tool.execute.before"]({ sessionID: child, tool: "bash" }, { args: { command: "git diff" } });
  await new Promise((r) => setTimeout(r, 260));
  const steer = h.promptCalls.find((c) => c.id === child && c.text.includes("Half of the review time budget"));
  assert.ok(steer, "half-time nudge sent while still in gates");
  assert.equal(steer.body.delivery, undefined, "delivery field never reaches the V1 prompt body");
  await h.hooks["tool.execute.before"]({ sessionID: child, tool: "task" }, { args: {} });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(h.toasts.some((t) => t.message.includes("extended once")), "deadline with critics running extends instead of aborting");
  assert.deepEqual(h.aborted, [], "no abort while extended");
  await new Promise((r) => setTimeout(r, 260));
  assert.deepEqual(h.aborted, [child], "hard abort after the extension");
  assert.ok(h.toasts.some((t) => t.message.includes("timed out")), "timeout reported after the extension");

  const g = await makeHarness("no verdict yet", { options: { timeoutMs: 200 } });
  await g.turn("parent", "please add a feature");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(g.aborted, [g.lastChild()], "review still in setup at the deadline is aborted");
  assert.ok(!g.toasts.some((t) => t.message.includes("extended once")), "no extension without critics running");
  h.hooks.dispose?.();
  g.hooks.dispose?.();
}

// 24. Sidebar pure helpers (internals.js, so they're testable without
//     @opentui/solid / solid-js): countFindings keeps the raw line behind
//     each counted finding, split by whichever shape matched (heading tag,
//     bold-inline tag, group heading, bracketed table cell, or a Severity
//     field); the compact elapsed and token formatters; and the
//     constant-position severity run the sidebar's rows and totals line
//     share.
{
  const report = [
    "### [P1] SQL injection in query builder",
    "- file: db.js:42",
    "- Severity: P1",
    "",
    "- **P2** Missing input validation",
    "  - file: api.js:10",
    "",
    "### P3",
    "- Unused import in utils.js",
    "- Another nit in helpers.js",
    "",
    "| P0 | auth.js:5 | hardcoded secret |",
  ].join("\n");
  const { counts, lines } = countFindings(report);
  assert.deepEqual(counts, { P0: 1, P1: 1, P2: 1, P3: 2 }, "counts unchanged by the move into internals.js");
  assert.deepEqual(lines.P0, ["| P0 | auth.js:5 | hardcoded secret |"], "bracketed-tag finding line captured");
  assert.deepEqual(lines.P1, ["### [P1] SQL injection in query builder"], "tagged-heading finding line captured");
  assert.deepEqual(lines.P2, ["- **P2** Missing input validation"], "bold-inline-tag finding line captured");
  assert.deepEqual(
    lines.P3,
    ["- Unused import in utils.js", "- Another nit in helpers.js"],
    "group-heading finding lines captured in order",
  );

  // A Severity field repeating a heading tag must still count once, and the
  // winning shape's lines (not the loser's) are the ones returned.
  const fieldOnly = countFindings("- Severity: P2\n- Severity: P2\n- note");
  assert.deepEqual(fieldOnly.counts, { P0: 0, P1: 0, P2: 2, P3: 0 }, "field-only report counted via Severity lines");
  assert.deepEqual(fieldOnly.lines.P2, ["- Severity: P2", "- Severity: P2"], "field lines are the raw Severity lines");

  assert.deepEqual(countFindings("The change is clean.").counts, { P0: 0, P1: 0, P2: 0, P3: 0 }, "no findings, all zero");
  assert.deepEqual(countFindings("").lines, { P0: [], P1: [], P2: [], P3: [] }, "empty report has no lines anywhere");
}

{
  assert.equal(formatCompactElapsed(5000), "5s", "under a minute");
  assert.equal(formatCompactElapsed(42000), "42s");
  assert.equal(formatCompactElapsed(102000), "1m42", "minutes and zero-padded seconds, no unit letters");
  assert.equal(formatCompactElapsed(3600000), "1h00", "exactly an hour");
  assert.equal(formatCompactElapsed(3900000), "1h05", "hours and zero-padded minutes");
  assert.equal(formatCompactElapsed(-10), "0s", "never negative");
}

{
  assert.equal(formatTokenCount(0), null, "zero tokens is nothing to show");
  assert.equal(formatTokenCount(-5), null, "negative is nothing to show");
  assert.equal(formatTokenCount(Number.NaN), null, "NaN is nothing to show");
  assert.equal(formatTokenCount(500), "500", "bare digits under a thousand");
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(1000), "1k", "thousand rounds up to the k suffix");
  assert.equal(formatTokenCount(12345), "12k", "rounded to the nearest thousand");
}

{
  const run = severityTokens({ P0: 0, P1: 2, P2: 0, P3: 5 });
  assert.deepEqual(
    run.map((token) => token.severity),
    ["P0", "P1", "P2", "P3"],
    "severity run is always four slots, in P0-P3 order",
  );
  assert.deepEqual(
    run.map((token) => token.label),
    ["\u00b7", "2 P1", "\u00b7", "5 P3"],
    "zero slots are a bare dot, counted slots are '<n> P<k>'",
  );
  assert.deepEqual(
    severityTokens({}).map((token) => token.label),
    ["\u00b7", "\u00b7", "\u00b7", "\u00b7"],
    "a missing counts object reads as all zero, not a crash",
  );
}

// 25. countVerifiedFindings (internals.js): the review session's own merged
//     report, unlike a critic's, can carry extra sections (what the
//     adversarial-verification step refuted or dropped, a mechanical-gates
//     summary) that must never be counted as findings, and its detail
//     sub-bullets must never be counted as findings of their own. This is
//     the fix for the sidebar showing "verified 7 of 4": a review report
//     that lists 2 real findings plus a "Refuted / dropped" aside and a
//     "Mechanical gates" aside used to count all of it.
{
  const report = [
    "## Findings",
    "",
    "### P1 - auth.js:12",
    "Hardcoded secret in the connection string.",
    "- file: auth.js:12",
    "- Severity: P1",
    "",
    "- **P2** Missing input validation",
    "  - file: api.js:10",
    "  - fix: validate before use",
    "",
    "## Refuted / dropped",
    "",
    "- P2 - false positive: already validated upstream, not reachable",
    "- P3 - speculative, dropped",
    "",
    "## Mechanical gates",
    "",
    "- lint: clean",
    "",
    "NO-SHIP",
  ].join("\n");
  assert.equal(
    countVerifiedFindings(report, 4),
    2,
    "only the Findings section's top-level tags count; refuted/mechanical sections and sub-bullets are excluded",
  );
  assert.equal(countVerifiedFindings(report, 1), 1, "verified count is capped at the critics' raw total");
  assert.equal(countVerifiedFindings(report, 0), 0, "capped at zero when the critics raised nothing at all");

  const noHeading = ["Looks fine overall.", "- P1 auth.js:5 hardcoded secret", "NO-SHIP"].join("\n");
  assert.equal(countVerifiedFindings(noHeading, 4), 1, "a report with no explicit Findings heading still counts from the top");

  assert.equal(countVerifiedFindings(null, 4), null, "a non-string report omits the suffix instead of showing a number");
  assert.equal(countVerifiedFindings(42, 4), null, "a non-string report omits the suffix instead of showing a number");
  assert.equal(countVerifiedFindings("clean, no findings.", 4), 0, "a clean report counts zero, not null");
}

// 26. topVerifiedFinding / clipFindingTitle / formatNoShipSummary
//     (internals.js): the NO-SHIP one-liner leads with the top finding
//     (first P0, else first P1) clipped to 80 chars, plus the verified
//     P0/P1/P2 counts, reusing countVerifiedFindings' Findings-section
//     scoping.
{
  const report = [
    "## Findings",
    "",
    "### [P0] Hardcoded secret in connection string",
    "- file: db.js:10",
    "",
    "- **P1** Missing auth check on admin route",
    "  - file: routes.js:22",
    "",
    "- **P2** Unused import",
    "",
    "NO-SHIP",
  ].join("\n");
  const detail = topVerifiedFinding(report);
  assert.deepEqual(detail.counts, { P0: 1, P1: 1, P2: 1, P3: 0 }, "per-severity counts match countVerifiedFindings' total");
  assert.equal(detail.topLine, "### [P0] Hardcoded secret in connection string", "top finding is the first P0 line");
  assert.equal(countVerifiedFindings(report, 3), 3, "countVerifiedFindings still returns the same total as before");

  assert.equal(
    clipFindingTitle(detail.topLine),
    "Hardcoded secret in connection string",
    "clipFindingTitle strips markdown decoration and the leading severity tag",
  );
  const longLine = `### [P1] ${"x".repeat(100)}`;
  assert.equal(clipFindingTitle(longLine).length, 80, "clipFindingTitle clips to 80 chars");
  assert.ok(clipFindingTitle(longLine).endsWith("\u2026"), "clipping ends in an ellipsis, never cut from the middle");
  assert.equal(clipFindingTitle(null), "", "a non-string line clips to an empty title instead of throwing");

  assert.equal(
    formatNoShipSummary(report),
    "NO-SHIP: Hardcoded secret in connection string (1 P0, 1 P1, 1 P2) \u00b7 fixes requested",
    "formatNoShipSummary composes the one-liner from the top finding and the counts",
  );

  const p1Only = "- **P1** Only a P1 finding\n\nNO-SHIP";
  assert.equal(topVerifiedFinding(p1Only).topLine, "- **P1** Only a P1 finding", "falls back to the first P1 when there is no P0");

  const noFindings = "Nothing to report.\n\nNO-SHIP";
  assert.equal(topVerifiedFinding(noFindings).topLine, null, "no top finding when the report has no tagged findings");
  assert.equal(
    formatNoShipSummary(noFindings),
    "NO-SHIP: no finding details captured (0 P0, 0 P1, 0 P2) \u00b7 fixes requested",
    "formatNoShipSummary falls back to a neutral title instead of a blank one",
  );

  assert.equal(topVerifiedFinding(null), null, "a non-string report yields no finding detail");
  assert.equal(formatNoShipSummary(42), null, "a non-string report omits the summary instead of showing 'undefined'");
}

// 26b. formatFindingsDigest (internals.js): the human-facing findings
//      digest v2.js puts into the synthetic notice's description (the
//      only field the OpenCode 2 TUI renders), one line per verified
//      finding in severity order P0/P1/P2/P3, capped at `max` with a
//      trailing "+N more" line, same Findings-section scoping as
//      countVerifiedFindings (Refuted etc. excluded, sub-bullets never
//      counted).
{
  const report = [
    "## Findings",
    "",
    "### [P0] Hardcoded secret in connection string",
    "- file: db.js:10",
    "",
    "- **P1** Missing auth check on admin route",
    "  - file: routes.js:22",
    "",
    "- **P2** Unused import",
    "",
    "NO-SHIP",
  ].join("\n");

  assert.equal(
    formatFindingsDigest(report),
    "  P0: Hardcoded secret in connection string\n  P1: Missing auth check on admin route\n  P2: Unused import",
    "formatFindingsDigest lists every verified finding, severity order preserved",
  );

  assert.equal(
    formatFindingsDigest(report, 2),
    "  P0: Hardcoded secret in connection string\n  P1: Missing auth check on admin route\n  +1 more",
    "max caps the digest and collapses the rest into a '+N more' line",
  );

  const noFindings = "Nothing to report.\n\nNO-SHIP";
  assert.equal(formatFindingsDigest(noFindings), null, "a report with zero verified findings digests to null");

  assert.equal(formatFindingsDigest(42), null, "a non-string report digests to null instead of throwing");
  assert.equal(formatFindingsDigest(null), null, "a null report digests to null instead of throwing");

  const withRefuted = [
    "## Findings",
    "",
    "### [P0] Hardcoded secret in connection string",
    "- file: db.js:10",
    "",
    "- **P1** Missing auth check on admin route",
    "  - file: routes.js:22",
    "",
    "- **P2** Unused import",
    "",
    "## Refuted",
    "- **P0** not real",
    "",
    "NO-SHIP",
  ].join("\n");
  assert.equal(
    formatFindingsDigest(withRefuted),
    "  P0: Hardcoded secret in connection string\n  P1: Missing auth check on admin route\n  P2: Unused import",
    "a Refuted section's lines never make it into the digest",
  );
}

// 26c. verifiedFindingsDetail (internals.js): the review model's real report
//      shape, caught in production. A bold "**Mechanical gates**" aside
//      inside the Findings section used to be read as the END of the whole
//      report (VERIFIED_STOP_HEADING stopped the scan instead of just
//      skipping its own section), dropping every finding that followed.
//      Findings grouped under a bare severity label ("**P1**", "### P2",
//      "P1:") as numbered or bulleted items carried no per-line severity
//      tag, so they were never recognized either. Together these made the
//      NO-SHIP summary read "no finding details captured" and the
//      chat-row digest come back null.
{
  const grouped = [
    "## Findings",
    "",
    "Verdict is NO-SHIP because the smoke test fails. No P0 findings.",
    "",
    "**Mechanical gates**",
    "- `scripts/check.sh --only syntax,smoke,dashes`: syntax passes, smoke fails.",
    "- No project typecheck or linter is configured.",
    "",
    "**P1**",
    "1. **Smoke failure.** `smoke-test.mjs:3352` asserts the old reply text.",
    "   - The new dispatcher says something else (`lib/evolve-command.js:462`).",
    "   - Fix: update the assertion.",
    "2. **README documents `/evolve` behaviour that no longer exists.** `README.md` is not in the diff.",
    "   - Fix: rewrite the README table.",
    "",
    "**P2**",
    "3. **Observer run gate copied in two places.** `lib/board.js:263-287` re-implements `thresholdsMet()`.",
    "   - Fix: extract one pure gate function.",
    "",
    "NO-SHIP",
  ].join("\n");
  assert.deepEqual(
    topVerifiedFinding(grouped).counts,
    { P0: 0, P1: 2, P2: 1, P3: 0 },
    "findings grouped under a bare severity label count under that severity, and a mechanical-gates aside is skipped, not treated as end-of-report",
  );
  assert.equal(countVerifiedFindings(grouped, 10), 3, "the two P1s and the one P2 all count");
  assert.equal(
    formatNoShipSummary(grouped),
    "NO-SHIP: Smoke failure. `smoke-test.mjs:3352` asserts the old reply text. (0 P0, 2 P1, 1 P2) \u00b7 fixes requested",
    "the top finding's title has its closing ** stripped, not left dangling",
  );
  assert.equal(
    formatFindingsDigest(grouped),
    "  P1: Smoke failure. `smoke-test.mjs:3352` asserts the old reply text.\n  P1: README documents `/evolve` behaviour that no longer exists. `README.md` is not\u2026\n  P2: Observer run gate copied in two places. `lib/board.js:263-287` re-implements `t\u2026",
    "the digest lists all three grouped findings in severity order, each clipped to 80 chars",
  );

  const atxGrouped = [
    "## Findings",
    "### Mechanical gates",
    "- lint: clean",
    "### P1",
    "- First grouped finding",
    "- Second grouped finding",
    "### Refuted",
    "- P0 not real",
    "### P3",
    "- A nit",
    "NO-SHIP",
  ].join("\n");
  assert.deepEqual(
    topVerifiedFinding(atxGrouped).counts,
    { P0: 0, P1: 2, P2: 0, P3: 1 },
    "ATX group headings work the same as bold ones; a Refuted section is skipped, and the P3 group after it still counts",
  );

  const cleared = "## Findings\n\n**P1**: none\n- not a finding\n\n- **P2** Real one\n\nNO-SHIP";
  assert.deepEqual(
    topVerifiedFinding(cleared).counts,
    { P0: 0, P1: 0, P2: 1, P3: 0 },
    "'**P1**: none' clears the group so the following item counts under nothing",
  );

  assert.equal(
    clipFindingTitle("1. **Smoke failure.** `x.js:1` asserts"),
    "Smoke failure. `x.js:1` asserts",
    "clipFindingTitle strips ** left over from a grouped numbered item's bold title",
  );
}

// 27. quiet: true suppresses every notice except NO-SHIP's.
{
  const h = await makeHarness("findings\n\nNO-SHIP", { options: { quiet: true } });
  await h.turn("quiet-parent", "please add a feature");
  assert.equal(h.toasts.length, 0, "quiet suppresses the 'review started' notice");
  await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task" });
  assert.equal(h.toasts.length, 0, "quiet suppresses progress notices too");
  await h.childIdle("child-1");
  assert.ok(h.toasts.some((t) => t.message.startsWith("NO-SHIP:")), "quiet still delivers the NO-SHIP notice");
  assert.equal(h.toasts.length, 1, "quiet delivers NO-SHIP and nothing else");
}

// 28. SHIP verdict notice stays quiet (resume: false) and carries no detail.
{
  const h = await makeHarness("all good\n\nSHIP");
  await h.turn("ship-parent", "please add a feature");
  await h.childIdle("child-1");
  const shipToast = h.toasts.find((t) => t.message.startsWith("SHIP:"));
  assert.ok(shipToast, "SHIP toast shown");
  assert.equal(shipToast.resume, false, "SHIP notice never wakes the agent");
  assert.equal(shipToast.detail, undefined, "SHIP notice carries no extra detail");
}

// 29. On v2 (client.v2), progress notices are skipped outright: the TUI's
//     phase toaster (tui.js) covers the same transitions straight off the
//     review session's title, so index.js makes no redundant call at all.
//     Lifecycle notices (started, verdict) are unaffected.
{
  const h = await makeHarness("clean\n\nSHIP", { clientV2: true });
  await h.turn("v2-progress-parent", "please add a feature");
  await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
  await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task" });
  assert.ok(!h.toasts.some((t) => t.message.includes("critics running")), "no progress notice call on v2 (gates done)");
  assert.ok(!h.toasts.some((t) => t.message.includes("verifying findings")), "no progress notice call on v2 (critics done)");
  assert.ok(
    h.toasts.some((t) => t.message.includes("Code changed, running background review")),
    "the 'started' notice is still posted on v2",
  );
}

// 30. criticLabel (internals.js): the four known critics get fixed short
//     row labels so their row width never depends on the real agent id;
//     an unmapped id is cut from the END with an ellipsis, never the
//     middle, so the row never shows something like "secur...ecklist".
{
  assert.equal(criticLabel("adversarial-risk"), "risk");
  assert.equal(criticLabel("design-principles"), "design");
  assert.equal(criticLabel("security-checklist"), "security");
  assert.equal(criticLabel("ai-slop"), "slop");
  assert.equal(criticLabel("subagent"), "subagent", "a short unknown id passes through unchanged");
  assert.equal(
    criticLabel("some-very-long-ad-hoc-verification-subagent-name"),
    "some-very-l\u2026",
    "a long unknown id is cut from the end with an ellipsis, never the middle",
  );
}

// 31. tui.js phase toaster: toasts fire off the review session's title
//     (session.created / session.renamed), independent of any synthetic
//     notice, at: started, gates done / critics running, critics 2/4 and
//     4/4 done (not 1/4 or 3/4), and the terminal NO-SHIP phase (with live
//     P0/P1 counts fetched from the review session's own report). An old-
//     bridge notice for a phase already toasted is dropped as a duplicate;
//     one for an unrelated session or phase is never deduped.
{
  const toasts = [];
  const reportFor = new Map();
  let pushEvent;
  const ctx = {
    client: {
      event: {
        async *subscribe({ signal }) {
          while (!signal.aborted) {
            const next = await new Promise((resolve) => {
              pushEvent = resolve;
              signal.addEventListener("abort", () => resolve(null), { once: true });
            });
            if (next) yield next;
          }
        },
      },
      message: {
        list: async ({ sessionID }) => {
          const text = reportFor.get(sessionID);
          return text ? [{ type: "assistant", content: [{ type: "text", text }] }] : [];
        },
      },
    },
    ui: { toast: { show: (toast) => toasts.push(toast) } },
  };
  const cleanup = await tuiPlugin.setup(ctx);
  const send = async (event) => {
    pushEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  await send({
    type: "session.created",
    data: { sessionID: "review-1", title: "Adversarial review", metadata: { mightyReviewer: { parentID: "parent-x" } } },
  });
  assert.deepEqual(toasts.map((t) => t.message), ["Review started."], "review started toast fires off session.created");
  assert.equal(toasts[0].sessionID, "parent-x", "toast targets the parent session, not the review session");

  await send({ type: "session.renamed", data: { sessionID: "review-1", title: "Adversarial review - gates" } });
  assert.equal(toasts.length, 1, "no toast yet for the gates phase by itself");

  await send({ type: "session.renamed", data: { sessionID: "review-1", title: "Adversarial review - critics 0/4" } });
  assert.ok(toasts.some((t) => t.message === "Gates done, critics running."), "gates-done toast fires on the first critics-phase title");
  assert.equal(toasts.filter((t) => t.message === "Gates done, critics running.").length, 1, "gates-done toast only once");

  await send({ type: "session.renamed", data: { sessionID: "review-1", title: "Adversarial review - critics 1/4" } });
  assert.ok(!toasts.some((t) => t.message.includes("1/4")), "no toast at 1/4, only at 2/4 and 4/4");

  await send({ type: "session.renamed", data: { sessionID: "review-1", title: "Adversarial review - critics 2/4" } });
  assert.ok(toasts.some((t) => t.message === "Critics 2/4 done."), "critics-half toast fires at 2/4");

  await send({ type: "session.renamed", data: { sessionID: "review-1", title: "Adversarial review - critics 3/4" } });
  assert.equal(toasts.filter((t) => t.message === "Critics 2/4 done.").length, 1, "critics-half toast never repeats, e.g. at 3/4");

  await send({ type: "session.renamed", data: { sessionID: "review-1", title: "Adversarial review - verifying" } });
  assert.ok(toasts.some((t) => t.message === "Critics 4/4 done."), "critics-done toast fires on entering verifying");

  reportFor.set("review-1", "### [P0] Hardcoded secret\n\n- **P1** another finding\n\nNO-SHIP");
  await send({ type: "session.renamed", data: { sessionID: "review-1", title: "Adversarial review - NO-SHIP" } });
  const noShipToast = toasts.find((t) => t.message.startsWith("NO-SHIP:"));
  assert.ok(noShipToast, "NO-SHIP phase toast fires");
  assert.equal(noShipToast.variant, "error");
  assert.ok(noShipToast.message.includes("1 P0, 1 P1"), "NO-SHIP toast carries live P0/P1 counts from the review's own report");

  // Dedup: an old-bridge notice for the SAME phase of the SAME review must
  // not produce a second toast.
  const beforeDedup = toasts.length;
  await send({
    type: "session.inbox.enqueued",
    data: {
      sessionID: "parent-x",
      item: {
        type: "synthetic",
        payload: { metadata: { mightyReviewer: { message: "NO-SHIP: findings sent back to the session for fixes (cycle 1/2).", variant: "warning" } } },
      },
    },
  });
  assert.equal(toasts.length, beforeDedup, "an old-bridge notice duplicating an already-shown phase toast is dropped");

  // A notice for an unrelated session (never toasted via the phase toaster)
  // is never deduped.
  await send({
    type: "session.inbox.enqueued",
    data: {
      sessionID: "some-other-session",
      item: { type: "synthetic", payload: { metadata: { mightyReviewer: { message: "SHIP: background review passed.", variant: "success" } } } },
    },
  });
  assert.equal(toasts.length, beforeDedup + 1, "a notice for an unrelated session is never deduped");

  await cleanup();
}

// External-directory permissions (v2.js): default stays deny-everything
// (backward compatible with the old hardcoded EXTERNAL_DIRECTORY_DENY), and
// the fallback rule is built FIRST with the per-directory allows AFTER it,
// since OpenCode 2 resolves permission rulesets last-match-wins.
{
  const defaultRules = buildExternalDirectoryPermissions({});
  assert.deepEqual(
    defaultRules,
    [{ action: "external_directory", resource: "*", effect: "deny" }],
    "no externalDirectories/externalFallback set: single deny-all rule, same as the old hardcoded default",
  );

  const home = os.homedir();
  const rules = buildExternalDirectoryPermissions({
    externalDirectories: ["~/dev", "/srv/shared/*-logs"],
    externalFallback: "ask",
  });
  assert.equal(rules.length, 3, "two directories plus the fallback produce three rules");
  assert.deepEqual(
    rules[0],
    { action: "external_directory", resource: "*", effect: "ask" },
    "fallback rule is listed first so the more specific allows (higher array index) win under last-match-wins",
  );
  assert.deepEqual(
    rules[1],
    { action: "external_directory", resource: `${home}/dev/*`, effect: "allow" },
    "~ expands to the home directory and gets a trailing /* glob appended",
  );
  assert.deepEqual(
    rules[2],
    { action: "external_directory", resource: "/srv/shared/*-logs", effect: "allow" },
    "an entry that already has a glob is kept as-is, not given another /* suffix",
  );

  assert.deepEqual(
    buildExternalDirectoryPermissions({ externalDirectories: ["~/dev"] })[0],
    { action: "external_directory", resource: "*", effect: "deny" },
    "externalFallback defaults to deny even when externalDirectories is set",
  );
  assert.deepEqual(
    buildExternalDirectoryPermissions({ externalFallback: "nonsense" })[0],
    { action: "external_directory", resource: "*", effect: "deny" },
    "an unrecognized externalFallback value falls back to deny, not ask",
  );
}

// 32. scripts/release.sh's CI gate reads the run of the commit it pushed.
// It read `gh run list --limit 1`, which right after a push is still the
// previous commit's run (the sibling mighty-instincts 0.9.2 release, on
// 2026-11-02, reported the previous run's success while its own run had
// failed). A fake `gh` answers the unfiltered call with an older passing
// run and the pushed sha's call with a failure; the gate must fail.
// Control: the same sha passing, the gate passes. The script's last line
// (`main "$@"`) is stripped so its functions can be sourced.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const ghDir = fs.mkdtempSync(path.join(scratch, "release-gh-"));
  try {
    const pushedSha = "0a9fc7dcca506e3bc7d7fbab9aaebaa765419d7b";
    const fakeGh = [
      "#!/usr/bin/env bash",
      'args="$*"',
      `if [[ "$args" == *"--commit ${pushedSha}"* ]]; then`,
      '  echo "[{\\"status\\":\\"completed\\",\\"conclusion\\":\\"${FAKE_PUSHED_CONCLUSION}\\",\\"url\\":\\"https://ci/pushed\\"}]"',
      "else",
      '  echo "[{\\"status\\":\\"completed\\",\\"conclusion\\":\\"success\\",\\"url\\":\\"https://ci/previous\\"}]"',
      "fi",
    ].join("\n");
    fs.writeFileSync(path.join(ghDir, "gh"), `${fakeGh}\n`, { mode: 0o755 });
    const releaseScript = path.join(path.dirname(new URL(import.meta.url).pathname), "scripts", "release.sh");
    const runGate = (conclusion) =>
      spawnSync("bash", ["-c", `source <(sed '$d' "$1"); NODE_BIN="$2"; gate_wait_for_ci "$3"`, "gate", releaseScript, process.execPath, pushedSha], {
        env: { ...process.env, PATH: `${ghDir}:${process.env.PATH}`, FAKE_PUSHED_CONCLUSION: conclusion },
        encoding: "utf8",
      });
    const failing = runGate("failure");
    assert.notEqual(failing.status, 0, `the CI gate fails when the pushed commit's own run failed (gate said: ${failing.stdout}${failing.stderr})`);
    assert.ok(`${failing.stdout}${failing.stderr}`.includes("https://ci/pushed"), "the gate reports the pushed commit's run, not the previous one");
    const passing = runGate("success");
    assert.equal(passing.status, 0, `control: the gate passes when the pushed commit's run passed (gate said: ${passing.stdout}${passing.stderr})`);
  } finally {
    fs.rmSync(ghDir, { recursive: true, force: true });
  }
}

// 33. Branch review (backlog B5, experiment E1, shadow): review_branch
//     reviews a committed range of a given repository in the background,
//     with the session's own review machinery but advisory only: it never
//     injects findings, never blocks a commit, never posts a notice, and
//     its session title is not the review title the TUI toasts on. Its
//     verdict and report are read back through review_branch (same
//     arguments) and listed by review_status. Runs with a real git repo
//     and the shell the v2 adapter gives the factory under Node.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "branch-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "branch-outside-")));
  const link = `${repo}-link`;
  let hooks;
  let reloaded;
  let extHooks;
  let linkHooks;
  let limitHooks;
  let fastHooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "b.py"), "def b():\n    return 2\n");
    fs.writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
    git("add", "b.py", "package-lock.json");
    git("commit", "-q", "-m", "lane work");
    const headSha = git("rev-parse", "HEAD");

    let report = "- P1 b.py:2 returns a constant\n\nNO-SHIP";
    const promptCalls = [];
    const toasts = [];
    const created = [];
    const titles = [];
    const aborted = [];
    let n = 0;
    let failPrompt = false;
    let createGate = null;
    const client = {
      v2: true,
      tui: { showToast: async ({ body }) => toasts.push(body) },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async ({ body }) => {
          created.push(body);
          const id = `branch-review-${++n}`;
          if (createGate) await createGate;
          return { data: { id } };
        },
        update: async ({ path: p, body }) => titles.push({ id: p.id, title: body.title }),
        abort: async ({ path: p }) => aborted.push(p.id),
        promptAsync: async ({ path: p, body }) => {
          promptCalls.push({ id: p.id, text: body.parts[0].text });
          if (failPrompt) throw new Error("prompt refused by the host");
        },
        messages: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: report }] }],
      },
      app: { log: async () => {} },
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, enforceNoShip: true });
    const branch = hooks.tool?.review_branch;
    assert.ok(branch && typeof branch.execute === "function", "review_branch is registered on OpenCode 2");
    assert.deepEqual(branch.inputSchema?.required, ["base"], "review_branch takes a base (repo and head are optional)");
    const v1Hooks = await plugin({ client: { ...client, v2: undefined }, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    assert.equal(v1Hooks.tool.review_branch, undefined, "not on OpenCode 1: its tool args need the host's zod schemas");

    const call = (args, sessionID = "orch-1") => branch.execute(args, { sessionID });
    assert.ok((await call({ repo, base: "--output" })).includes("not a valid git ref"), "an option-shaped ref is refused before git sees it");
    assert.ok((await call({ repo, base: "main\nHEAD" })).includes("not a valid git ref"), "a ref with a newline is refused");
    assert.ok((await call({ repo, base: "main;id" })).includes("not a valid git ref"), "a ref with a ';' is refused");
    assert.ok((await call({ repo: "relative/dir", base: "main" })).includes("absolute path"), "a relative repo path is refused");
    assert.ok((await call({ repo: scratch, base: "HEAD" })).includes("not a git repository"), "a folder outside any repository is refused");
    assert.ok((await call({ repo, base: "no-such-ref" })).includes("does not name a commit"), "an unknown ref is refused");
    assert.ok((await call({ repo, base: headSha, head: headSha })).includes("nothing to review"), "an empty range starts nothing");
    // A repository the review session may not read (outside the project and
    // every externalDirectories entry) would come back SHIP having read
    // nothing, so it is refused up front.
    const gitOut = (...args) => execFileSync("git", ["-C", outside, ...args], { encoding: "utf8" }).trim();
    gitOut("init", "-q");
    gitOut("config", "user.email", "smoke@example.invalid");
    gitOut("config", "user.name", "smoke");
    fs.writeFileSync(path.join(outside, "o.js"), "export const o = 1;\n");
    gitOut("add", "o.js");
    gitOut("commit", "-q", "-m", "outside base");
    const outsideBase = gitOut("rev-parse", "HEAD");
    fs.writeFileSync(path.join(outside, "o.js"), "export const o = 2;\n");
    gitOut("commit", "-q", "-am", "outside change");
    assert.ok(
      (await call({ repo: outside, base: outsideBase })).includes("repo is outside the directories the review session may read"),
      "a repository outside the readable directories is refused",
    );
    assert.equal(created.length, 0, "no refused request created a session");

    // Two identical calls in parallel start one review; the second reads it.
    // session.create is held open until either call has answered or both
    // have reached it, so the race is decided by the code, not the clock.
    let releaseCreate;
    createGate = new Promise((resolve) => {
      releaseCreate = resolve;
    });
    const pending = [1, 2].map(() => call({ repo, base: baseSha.slice(0, 12), head: "lane/x" }));
    const bothCreating = (async () => {
      for (let i = 0; i < 500 && created.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    })();
    await Promise.race([Promise.race(pending), bothCreating]);
    createGate = null;
    releaseCreate();
    const parallel = await Promise.all(pending);
    assert.equal(parallel.filter((r) => r.includes("Branch review started")).length, 1, `two parallel calls for one range start one review: ${parallel.join(" | ")}`);
    assert.ok(parallel.some((r) => r.includes("still running")), "the other call reads the running review");
    const started = parallel.find((r) => r.includes("Branch review started")) ?? "";
    assert.ok(started.includes(`${baseSha.slice(0, 12)}...${headSha.slice(0, 12)}`), "the reply pins the range to commits");
    assert.equal(created.length, 1, "one review session");
    assert.ok(!created[0].title.startsWith(REVIEW_TITLE), `its title is not the automatic review's, so the TUI never toasts it: ${created[0].title}`);
    assert.equal(created[0].parentID, undefined, "created as a root session, so it can dispatch the critics");
    const prompt = promptCalls.find((c) => c.id === "branch-review-1")?.text ?? "";
    assert.ok(prompt.includes("<!--adversarial-review-auto-->"), "the prompt carries the review marker (never reviewed as a coding turn)");
    assert.ok(prompt.includes(`git -C ${repo} diff ${baseSha}...${headSha}`), "the prompt names the exact committed range");
    assert.ok(prompt.includes("never the working tree"), "and tells the review not to read the working tree's own changes");
    assert.ok(prompt.includes("Python"), "language hints come from the range's files");
    assert.ok(prompt.includes("cannot read the range") && prompt.includes("never SHIP"), "a review that cannot read its range ends NO-SHIP, never SHIP");
    assert.ok(started.includes("1 file, 2 changed lines"), `the lockfile in the range is not counted: ${started}`);

    const again = await call({ repo, base: baseSha, head: headSha });
    assert.ok(again.includes("still running"), `the same range asked again reads its state instead of starting a second review: ${again}`);
    assert.equal(created.length, 1, "no second session for the same range");
    const statusRunning = await hooks.tool.review_status.execute({}, { sessionID: "orch-1" });
    assert.ok(statusRunning.includes("Branch reviews (advisory)") && statusRunning.includes("lane/x"), `review_status lists the session's branch reviews: ${statusRunning}`);

    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "branch-review-1" } } });
    await new Promise((r) => setTimeout(r, 50));
    const done = await call({ repo, base: baseSha, head: headSha });
    assert.ok(done.includes("verdict: NO-SHIP") && done.includes("b.py:2 returns a constant"), `done: verdict and report read back: ${done}`);
    assert.equal(promptCalls.filter((c) => c.id === "orch-1").length, 0, "a NO-SHIP branch review sends nothing back into the requesting session");
    assert.equal(toasts.length, 0, "and posts no notice at all");
    assert.ok(titles.every((t) => !String(t.title).startsWith(REVIEW_TITLE)), "and never takes the automatic review's title");
    const statusDone = await hooks.tool.review_status.execute({}, { sessionID: "orch-1" });
    assert.ok(statusDone.includes("NO-SHIP"), "review_status shows the branch verdict");
    assert.ok(statusDone.startsWith("plugin: mighty-reviewer@"), "after the version line");
    await hooks["tool.execute.before"]({ sessionID: "orch-1", tool: "bash" }, { args: { command: "git commit -m x" } });
    // (no throw: under enforceNoShip a branch NO-SHIP blocks no commit)

    // A verdict-less idle is nudged once more, quietly; rerun starts afresh.
    const rerun = await call({ repo, base: baseSha, head: headSha, rerun: true });
    assert.ok(rerun.includes("Branch review started"), "rerun: true starts a new review of the same range");
    report = "I launched the critics in the background.";
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "branch-review-2" } } });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(promptCalls.some((c) => c.id === "branch-review-2" && c.text.includes("verdict")), "a verdict-less branch idle is nudged for its verdict");
    assert.equal(toasts.length, 0, "the nudge is silent too");
    assert.ok((await call({ repo, base: baseSha, head: headSha })).includes("still running"), "and the review stays running");
    report = "- P2 b.py:1 naming\n\nSHIP";
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "branch-review-2" } } });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok((await call({ repo, base: baseSha, head: headSha })).includes("verdict: SHIP"), "the nudged review finishes with its verdict");

    // A start that fails after its session exists aborts that session and
    // leaves no entry behind, so the next call starts cleanly.
    fs.writeFileSync(path.join(repo, "c.py"), "def c():\n    return 3\n");
    git("add", "c.py");
    git("commit", "-q", "-m", "more lane work");
    const sessionsBefore = created.length;
    failPrompt = true;
    const failed = await call({ repo, base: baseSha, head: "lane/x" });
    failPrompt = false;
    assert.ok(failed.includes("Branch review not started: prompt refused by the host"), `a failed start says so: ${failed}`);
    assert.ok(aborted.includes(`branch-review-${sessionsBefore + 1}`), `the session it created is aborted: ${aborted.join(",")}`);
    const retried = await call({ repo, base: baseSha, head: "lane/x" });
    assert.ok(retried.includes("Branch review started"), `no entry is left behind by the failed start: ${retried}`);

    // A reload disposes the instance that started a review, and its end may
    // never reach the next one: the entry reads as stale, and rerun: true
    // replaces it (aborting the old session) instead of being refused.
    const orphanID = `branch-review-${created.length}`;
    hooks.dispose();
    reloaded = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    const readStale = await reloaded.tool.review_branch.execute({ repo, base: baseSha, head: "lane/x" }, { sessionID: "orch-1" });
    assert.ok(readStale.includes("stale") && readStale.includes("rerun: true"), `an orphaned running review reads as stale: ${readStale}`);
    const listStale = await reloaded.tool.review_status.execute({}, { sessionID: "orch-1" });
    assert.ok(/: stale \(started .* ago\), rerun: true restarts it/.test(listStale), `review_status lists it as stale: ${listStale}`);
    const restarted = await reloaded.tool.review_branch.execute({ repo, base: baseSha, head: "lane/x", rerun: true }, { sessionID: "orch-1" });
    assert.ok(restarted.includes("Branch review started"), `rerun: true replaces a stale review: ${restarted}`);
    assert.ok(aborted.includes(orphanID), `and aborts its session: ${aborted.join(",")}`);

    // externalDirectories opens the outside repository; a project reached
    // through a symlink is compared by real path and handed to the review
    // in the project's own spelling, the one its permission check knows.
    extHooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, externalDirectories: [scratch] });
    const extStarted = await extHooks.tool.review_branch.execute({ repo: outside, base: outsideBase }, { sessionID: "orch-2" });
    assert.ok(extStarted.includes("Branch review started"), `an externalDirectories entry makes the outside repo reviewable: ${extStarted}`);
    fs.symlinkSync(repo, link);
    linkHooks = await plugin({ client, directory: link, worktree: link, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    const linkStarted = await linkHooks.tool.review_branch.execute({ repo, base: baseSha, head: headSha }, { sessionID: "orch-3" });
    assert.ok(linkStarted.includes("Branch review started"), `the real path of a symlinked project is inside it: ${linkStarted}`);
    const linkPrompt = promptCalls.at(-1)?.text ?? "";
    assert.ok(linkPrompt.includes(`git -C ${link} diff ${baseSha}...${headSha}`), "and the review reads it under the project's own spelling");

    // Ranges a review is not started for, and the deadline.
    git("checkout", "-q", "-b", "lock-only", baseSha);
    fs.writeFileSync(path.join(repo, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
    git("add", "package-lock.json");
    git("commit", "-q", "-m", "lockfile only");
    git("checkout", "-q", "-b", "lane/y", baseSha);
    fs.writeFileSync(path.join(repo, "y.js"), "export const y = 1;\nexport const z = 2;\n");
    git("add", "y.js");
    git("commit", "-q", "-m", "y");
    const ignoredOnly = await call({ repo, base: baseSha, head: "lock-only" });
    assert.ok(ignoredOnly.includes("only ignored files"), `a range of ignored files only starts nothing: ${ignoredOnly}`);
    limitHooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, branchMaxDiffLines: 1 });
    const tooLarge = await limitHooks.tool.review_branch.execute({ repo, base: baseSha, head: "lane/y" }, { sessionID: "orch-4" });
    assert.ok(tooLarge.includes("changes 2 lines, over branchMaxDiffLines (1)"), `a range over branchMaxDiffLines starts nothing: ${tooLarge}`);
    fastHooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, branchTimeoutMs: 80 });
    const fastStarted = await fastHooks.tool.review_branch.execute({ repo, base: baseSha, head: "lane/y" }, { sessionID: "orch-5" });
    assert.ok(fastStarted.includes("Branch review started"), fastStarted);
    const fastID = `branch-review-${created.length}`;
    await new Promise((r) => setTimeout(r, 250));
    const timedOut = await fastHooks.tool.review_branch.execute({ repo, base: baseSha, head: "lane/y" }, { sessionID: "orch-5" });
    assert.ok(timedOut.includes("timed out") && timedOut.includes("verdict: unknown"), `past branchTimeoutMs the review reads as timed out: ${timedOut}`);
    assert.ok(aborted.includes(fastID), "and its session is aborted");

    // At most 50 entries: the oldest finished ones go first, a running one never.
    const entries = new Map();
    entries.set("running-old", { status: "running", startedAt: 0 });
    for (let i = 1; i <= 51; i++) entries.set(`done-${i}`, { status: "done", startedAt: i, finishedAt: i });
    evictFinishedBranchReviews(entries, 50);
    assert.equal(entries.size, 50, "the map is cut back to 50");
    assert.ok(entries.has("running-old"), "a running entry is never evicted");
    assert.ok(!entries.has("done-1") && !entries.has("done-2") && entries.has("done-3"), "the two oldest finished entries go");
  } finally {
    fastHooks?.dispose();
    limitHooks?.dispose();
    linkHooks?.dispose();
    extHooks?.dispose();
    reloaded?.dispose();
    hooks?.dispose();
    fs.rmSync(link, { force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// 34. Branch review in a worktree (backlog B13): review_branch({ worktree:
//     true }) reviews a detached checkout of the head made for it under
//     branchWorktreeDir (default: the system's temporary folder), never
//     inside a work tree of the repository, and removes it after SHIP,
//     NO-SHIP, a failed start, the deadline and a reload. The review
//     session may read that checkout (its critics' sessions inherit its
//     rules), and the gates and 5c's diagnostics run there. Without the
//     option a branch start is byte for byte the recorded plain one
//     (test/branch-plain.json, made by test/branch-capture.mjs: on 0.12.0
//     first, recorded again for B16's three prompt lines, the critic's
//     tightened wording, B21's unrun-gate rule and B17's two lines, the
//     critic's round 2 wording, run 10's two lines and its step 3 order,
//     each diff checked to be those lines; B24 adds nothing to it).
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { captureBranchStart } = await import("./test/branch-capture.mjs");
  const { createV2Setup } = await import("./v2.js");
  const { defaultWorktreeParent, removeReviewWorktree } = await import("./branch.js");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });

  const recorded = JSON.parse(readFileSync(new URL("./test/branch-plain.json", import.meta.url), "utf8"));
  const offPath = await captureBranchStart({ plugin, makeShell, scratch });
  assert.deepEqual(offPath, recorded, "without worktree a branch start sends, creates and runs exactly the recorded plain start");
  const offFalse = await captureBranchStart({ plugin, makeShell, scratch, args: { worktree: false } });
  assert.deepEqual(offFalse, recorded, "and so does worktree: false");
  // The capture is also run from outside this file, to record the pin,
  // where XDG_DATA_HOME is the owner's own: it keeps its reviews in a store
  // of its own and leaves the default store alone (tooling reviewer run 9:
  // a recording left four "lost" entries in the real store).
  const captureStore = path.join(process.env.XDG_DATA_HOME, "mighty-reviewer", "branch-reviews");
  const captured = (fs.existsSync(captureStore) ? fs.readdirSync(captureStore) : []).filter((f) => fs.readFileSync(path.join(captureStore, f), "utf8").includes('"requestedBy":"capture-orch"'));
  assert.deepEqual(captured, [], "a capture writes nothing into the default branch store");
  assert.deepEqual(fs.readdirSync(scratch).filter((f) => f.startsWith("capture-")), [], "and leaves no folder of its own behind");
  assert.equal(defaultWorktreeParent(), path.join(os.tmpdir(), "mighty-reviewer-worktrees"), "the default checkout folder is in the system's temporary folder");

  // The v2 adapter: the review session's own allow comes after the
  // fallback deny (OpenCode 2 rules are last-match-wins).
  {
    let legacy;
    const v2Created = [];
    const ctx = {
      options: { externalDirectories: ["/x/dev"] },
      location: { directory: "/x/project" },
      session: { create: async (input) => (v2Created.push(input), { id: "v2-review" }) },
    };
    await createV2Setup(async ({ client: legacyClient }) => {
      legacy = legacyClient;
      return {};
    })(ctx);
    await legacy.session.create({ body: { title: "t" } });
    await legacy.session.create({ body: { title: "t", externalAllow: ["/w/checkout"] } });
    assert.deepEqual(v2Created[0].permissions, [
      ...[{ action: "edit", resource: "*", effect: "deny" }],
      ...buildExternalDirectoryPermissions(ctx.options),
    ], "a session created without externalAllow keeps 0.12.0's permissions");
    assert.deepEqual(v2Created[1].permissions, [
      ...v2Created[0].permissions,
      { action: "external_directory", resource: "/w/checkout/*", effect: "allow" },
    ], "externalAllow appends the checkout's allow after the fallback deny");
  }

  const box = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "worktree-")));
  const repo = path.join(box, "repo");
  const parent = path.join(box, "checkouts");
  const instances = [];
  try {
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "b.js"), "export const b = 2;\n");
    git("add", "b.js");
    git("commit", "-q", "-m", "lane work");
    const headSha = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "lane/y", "base-x");
    fs.writeFileSync(path.join(repo, "y.js"), "export const y = 1;\n");
    git("add", "y.js");
    git("commit", "-q", "-m", "y");
    git("checkout", "-q", "lane/x");
    // A post-checkout hook the review's `git worktree add` must not run.
    const hookMark = path.join(box, "hook-ran");
    fs.mkdirSync(path.join(repo, ".test-hooks"));
    fs.writeFileSync(path.join(repo, ".test-hooks", "post-checkout"), `#!/bin/sh\ntouch '${hookMark}'\n`, { mode: 0o755 });
    git("config", "core.hooksPath", ".test-hooks");
    const before = git("worktree", "list", "--porcelain");
    const listed = () => git("worktree", "list", "--porcelain");

    let report = "SHIP";
    let failPrompt = false;
    let n = 0;
    const created = [];
    const prompts = [];
    const aborted = [];
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async ({ body }) => {
          created.push(body);
          return { data: { id: `wt-review-${++n}` } };
        },
        update: async () => {},
        abort: async ({ path: p }) => aborted.push(p.id),
        promptAsync: async ({ path: p, body }) => {
          prompts.push({ id: p.id, text: body.parts[0].text });
          if (failPrompt) throw new Error("prompt refused by the host");
        },
        messages: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: report }] }],
      },
    };
    // Every git command the plugin runs, as one line each.
    const commands = [];
    const shell = makeShell();
    const recording = (strings, ...values) => {
      commands.push(String.raw({ raw: strings }, ...values));
      return shell(strings, ...values);
    };
    const make = async (extra = {}) => {
      const h = await plugin({ client, directory: repo, worktree: repo, $: recording }, { idleDebounceMs: 0, updateCheck: false, branchWorktreeDir: parent, ...extra });
      instances.push(h);
      return h;
    };
    const hooks = await make();
    assert.equal(hooks.tool.review_branch.inputSchema.properties.worktree?.type, "boolean", "review_branch takes worktree: true");
    const warning = "It runs the head's own lint and build commands with your rights: use it only for branches you would run yourself.";
    assert.ok(hooks.tool.review_branch.inputSchema.properties.worktree.description.includes(warning), "the option says it runs the head's own commands");
    assert.ok(readFileSync(new URL("./README.md", import.meta.url), "utf8").includes(warning), "and so does the README");
    const call = (args, h = hooks) => h.tool.review_branch.execute(args, { sessionID: "orch-wt" });
    const idle = (id, h = hooks) => h.event({ event: { type: "session.idle", properties: { sessionID: id } } });

    // During the review: a clean, detached checkout of the head, outside the
    // repository, readable by the review session.
    const allowOf = () => created.at(-1)?.externalAllow?.[0] ?? "";
    const started = await call({ repo, base: "base-x", head: "lane/x", worktree: true });
    assert.ok(started.includes("Branch review started"), started);
    const dir = allowOf();
    assert.equal(path.dirname(dir), fs.realpathSync(parent), `the checkout is a direct child of branchWorktreeDir: ${dir}`);
    assert.ok(!dir.startsWith(`${repo}${path.sep}`), "never inside the reviewed repository's work tree");
    assert.equal(fs.statSync(parent).mode & 0o777, 0o700, "branchWorktreeDir is made private to this user");
    assert.ok(listed().includes(`worktree ${dir}\nHEAD ${headSha}\ndetached`), `listed as a detached worktree at the head: ${listed()}`);
    assert.equal(execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }), "", "and clean");
    assert.ok(fs.existsSync(path.join(dir, "b.js")), "with the head's files");
    assert.equal(fs.existsSync(hookMark), false, "made without running the repository's hooks");
    assert.ok(started.includes(dir), `the reply names the checkout: ${started}`);
    assert.deepEqual(created.at(-1).externalAllow, [dir], "the review session may read the checkout, and no other folder is opened");
    const prompt = prompts.at(-1).text;
    assert.ok(prompt.includes(`Run them in the review checkout ${dir}`), "the gates run in the checkout");
    assert.ok(prompt.includes("Run each check tool directly (for example `tsc --noEmit`, `cargo check`), never a package script (`npm run`, `make` and the like)."), "the gates call the check tools, not the head's scripts");
    assert.ok(!prompt.includes("not run (the working tree is not the reviewed head)"), "instead of being skipped for the working tree");
    assert.ok(
      prompt.includes("'not run (dependencies not installed in the review checkout: <its first error line, quoted>)' only when it fails because a package the head's manifest or lockfile declares is absent from disk"),
      "a gate reads as not run only for a declared package missing from disk, with its first error line",
    );
    assert.ok(
      prompt.includes("A missing relative path, a package the head does not declare, and any error that is not a bare missing-install error are failures."),
      "a missing file, an undeclared package or any other error stays a failure",
    );
    assert.ok(prompt.includes(`Read a changed file as of the head at ${dir}/<path>`), "the review reads the head's files there");
    assert.ok(prompt.includes(`Tell every critic that the head is checked out at ${dir}`), "and tells the critics to");
    assert.ok(prompt.includes(`run diagnostics on every changed file as checked out in ${dir}`), "5c runs diagnostics on the head's files");
    assert.ok(prompt.includes(`its review checkout (${dir})`), "HARD SCOPE names the checkout");

    // A start without the option is another review, never the worktree's.
    const plain = await call({ repo, base: "base-x", head: "lane/x" });
    assert.ok(plain.includes("Branch review started") && !plain.includes(dir), `the same range without worktree starts its own review: ${plain}`);
    assert.equal(created.at(-1).externalAllow, undefined, "and opens no folder");
    const status = await hooks.tool.review_status.execute({}, { sessionID: "orch-wt" });
    assert.equal((status.match(/\[worktree\]/g) ?? []).length, 1, `review_status tells the two apart: ${status}`);

    // SHIP: removed, git's worktree list as before.
    await idle("wt-review-1");
    assert.ok((await call({ repo, base: "base-x", head: "lane/x", worktree: true })).includes("verdict: SHIP"), "the worktree review reads SHIP");
    assert.ok(!fs.existsSync(dir) && !listed().includes(dir), "after SHIP the checkout is gone");
    await idle("wt-review-2");
    assert.equal(listed(), before, "git worktree list is back to what it was");

    // NO-SHIP.
    report = "- P1 b.js:1 constant\n\nNO-SHIP";
    assert.ok((await call({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true })).includes("Branch review started"), "rerun starts a new checkout");
    const dir2 = allowOf();
    assert.ok(dir2 !== dir && fs.existsSync(dir2), "a fresh checkout per review");
    await idle(`wt-review-${n}`);
    assert.ok((await call({ repo, base: "base-x", head: "lane/x", worktree: true })).includes("verdict: NO-SHIP"), "the worktree review reads NO-SHIP");
    assert.ok(!fs.existsSync(dir2) && listed() === before, "after NO-SHIP the checkout is gone");

    // A failed start: the session is aborted and the checkout removed.
    failPrompt = true;
    const failed = await call({ repo, base: "base-x", head: "lane/y", worktree: true });
    failPrompt = false;
    assert.ok(failed.includes("Branch review not started: prompt refused by the host"), failed);
    assert.ok(aborted.includes(`wt-review-${n}`), "the failed start's session is aborted");
    assert.equal(listed(), before, "and no checkout is left");

    // The deadline.
    const fast = await make({ branchTimeoutMs: 80 });
    assert.ok((await call({ repo, base: "base-x", head: "lane/y", worktree: true }, fast)).includes("Branch review started"));
    const fastID = `wt-review-${n}`;
    await new Promise((r) => setTimeout(r, 300));
    assert.ok((await call({ repo, base: "base-x", head: "lane/y", worktree: true }, fast)).includes("timed out"), "past branchTimeoutMs it reads as timed out");
    assert.ok(aborted.includes(fastID), "its session is aborted");
    assert.equal(listed(), before, "and its checkout removed");

    // A reload ends the instance's worktree reviews: a checkout must not
    // outlive the instance that would remove it.
    const doomed = await make();
    assert.ok((await call({ repo, base: "base-x", head: "lane/y", worktree: true, rerun: true }, doomed)).includes("Branch review started"));
    const doomedID = `wt-review-${n}`;
    assert.notEqual(listed(), before, "running: listed");
    await doomed.dispose();
    assert.equal(listed(), before, "after a reload the checkout is gone");
    assert.ok(aborted.includes(doomedID), "and the review's session aborted");
    const afterReload = await call({ repo, base: "base-x", head: "lane/y", worktree: true });
    assert.ok(afterReload.includes("ended by a plugin reload") && !afterReload.includes("stale"), `it reads as ended, not stale: ${afterReload}`);

    // Orphans: a start removes the checkouts in its folder whose process is
    // gone (also one whose folder a temp cleaner deleted) and this
    // process's that no review holds, and only those entries (never `git
    // worktree prune`): a live process's checkout, one this process holds
    // (a copy of the module imported at a hot reload shares the registry)
    // and a stale entry outside the folder stay.
    const realParent = fs.realpathSync(parent);
    const head12 = headSha.slice(0, 12);
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const orphan = path.join(realParent, `${deadPid}-${head12}-a1`);
    const gone = path.join(realParent, `${deadPid}-${head12}-a2`);
    const alive = path.join(realParent, `${process.ppid}-${head12}-a3`);
    const held = path.join(realParent, `${process.pid}-${head12}-a4`);
    const unheld = path.join(realParent, `${process.pid}-${head12}-a5`);
    const foreign = path.join(box, "someone-elses");
    const registry = globalThis[Symbol.for("mighty-reviewer.reviewCheckouts")];
    assert.ok(registry instanceof Set, "the held checkouts live on globalThis, shared across module copies");
    registry.add(held);
    for (const d of [orphan, gone, alive, held, unheld, foreign]) git("worktree", "add", "-q", "--detach", d, headSha);
    fs.rmSync(gone, { recursive: true, force: true });
    fs.rmSync(foreign, { recursive: true, force: true });
    // The same rule over the whole folder, whatever repository a checkout
    // belongs to: another repository's checkouts of a dead process and this
    // process's unheld one go, a live process's stays, and an own-named
    // folder that is no checkout at all goes too.
    const other = path.join(box, "other");
    fs.mkdirSync(other);
    const gitOther = (...args) => execFileSync("git", ["-C", other, ...args], { encoding: "utf8" }).trim();
    gitOther("init", "-q");
    gitOther("-c", "user.email=smoke@example.invalid", "-c", "user.name=smoke", "commit", "-q", "--allow-empty", "-m", "other");
    const otherSha = gitOther("rev-parse", "HEAD");
    const other12 = otherSha.slice(0, 12);
    const otherBefore = gitOther("worktree", "list", "--porcelain");
    const otherDead = path.join(realParent, `${deadPid}-${other12}-o1`);
    const otherAlive = path.join(realParent, `${process.ppid}-${other12}-o2`);
    const otherUnheld = path.join(realParent, `${process.pid}-${other12}-o3`);
    for (const d of [otherDead, otherAlive, otherUnheld]) gitOther("worktree", "add", "-q", "--detach", d, otherSha);
    const stray = path.join(realParent, `${deadPid}-${other12}-o4`);
    fs.mkdirSync(stray);
    fs.writeFileSync(path.join(stray, "left"), "x\n");
    assert.ok((await call({ repo, base: "base-x", head: "lane/y", worktree: true, rerun: true })).includes("Branch review started"));
    const runningY = allowOf();
    const runningYID = `wt-review-${n}`;
    assert.ok((await call({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true })).includes("Branch review started"));
    const sweptList = listed();
    assert.ok(sweptList.includes(runningY) && fs.existsSync(runningY), "a running review's checkout survives another start's sweep");
    assert.ok(!sweptList.includes(orphan) && !fs.existsSync(orphan), "a dead process's checkout is removed");
    assert.ok(!sweptList.includes(gone), "so is the entry of one whose folder is gone");
    assert.ok(sweptList.includes(alive) && fs.existsSync(alive), "a live process's checkout stays");
    assert.ok(sweptList.includes(held), "so does one this process holds");
    assert.ok(!sweptList.includes(unheld) && !fs.existsSync(unheld), "this process's checkout no review holds is removed");
    assert.ok(sweptList.includes(`worktree ${foreign}`) && sweptList.includes("prunable"), "and a stale entry outside the folder is not pruned");
    const otherList = gitOther("worktree", "list", "--porcelain");
    assert.ok(!otherList.includes(otherDead) && !fs.existsSync(otherDead), "another repository's checkout of a dead process is removed");
    assert.ok(!otherList.includes(otherUnheld) && !fs.existsSync(otherUnheld), "so is this process's unheld one");
    assert.ok(otherList.includes(otherAlive) && fs.existsSync(otherAlive), "a live process's stays");
    assert.equal(fs.existsSync(stray), false, "and an own-named folder that is no checkout goes");
    gitOther("worktree", "remove", otherAlive);
    assert.equal(gitOther("worktree", "list", "--porcelain"), otherBefore, "the other repository is left as it was");
    await idle(runningYID);
    await idle(`wt-review-${n}`);
    registry.delete(held);
    git("worktree", "remove", alive);
    git("worktree", "remove", held);
    git("worktree", "remove", foreign);
    assert.equal(listed(), before, "after the review only the test's own entries were left");

    // A removal that throws still lets go of the checkout, so a later
    // sweep can take it.
    const stuck = path.join(realParent, `${process.pid}-${head12}-a6`);
    git("worktree", "add", "-q", "--detach", stuck, headSha);
    registry.add(stuck);
    const locked = path.join(stuck, "locked");
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, "f"), "x\n");
    fs.chmodSync(locked, 0o500);
    let threw = false;
    try {
      await removeReviewWorktree(makeShell(), repo, stuck, realParent);
    } catch {
      threw = true;
    } finally {
      fs.chmodSync(locked, 0o700);
    }
    assert.ok(threw, "a removal that cannot delete the folder throws");
    assert.equal(registry.has(stuck), false, "and still lets go of the checkout");
    assert.equal(await removeReviewWorktree(makeShell(), repo, stuck, realParent), true, "which a later call then removes");
    assert.equal(listed(), before, "leaving nothing");

    // A symlink of the head whose target, followed to its end, is outside
    // the checkout is removed from the checkout before the review: the
    // allow is `<checkout>/*` and the host matches paths as written, so a
    // read through such a link would leave the checkout. Links that stay
    // inside are kept, the targets are never touched, and the review is
    // told which paths went.
    const secretDir = path.join(box, "secret-dir");
    fs.mkdirSync(secretDir);
    fs.writeFileSync(path.join(secretDir, "key.txt"), "not for the critics\n");
    const secretFile = path.join(box, "secret.txt");
    fs.writeFileSync(secretFile, "not for the critics\n");
    git("checkout", "-q", "-b", "lane/links", "base-x");
    fs.mkdirSync(path.join(repo, "sub"));
    const links = {
      "out-file": secretFile,
      "out-dir": secretDir,
      "sub/up": "../../../secret-dir",
      dangling: "/nonexistent-mighty-reviewer-target/x",
      "z-chain": "in-out",
      "in-out": secretFile,
      "in-file": "a.js",
      "sub/in-up": "../a.js",
    };
    for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(repo, name));
    git("add", "-A", ".");
    git("commit", "-q", "-m", "links");
    git("checkout", "-q", "lane/x");
    const escaping = ["dangling", "in-out", "out-dir", "out-file", "sub/up", "z-chain"];
    assert.ok((await call({ repo, base: "base-x", head: "lane/links", worktree: true })).includes("Branch review started"));
    const linkDir = allowOf();
    const lexists = (p) => {
      try {
        fs.lstatSync(p);
        return true;
      } catch {
        return false;
      }
    };
    for (const name of escaping) assert.equal(lexists(path.join(linkDir, name)), false, `a link leaving the checkout is removed: ${name}`);
    for (const name of ["in-file", "sub/in-up"]) assert.ok(fs.lstatSync(path.join(linkDir, name)).isSymbolicLink(), `a link inside the checkout stays: ${name}`);
    assert.ok(fs.existsSync(secretFile) && fs.existsSync(path.join(secretDir, "key.txt")), "and the targets are untouched");
    const linkPrompt = prompts.at(-1).text;
    assert.ok(linkPrompt.includes(`point outside the review checkout and were removed from it before the review, so nothing is read through them: ${escaping.map((e) => JSON.stringify(e)).join(", ")}.`), `the review is told which: ${linkPrompt.slice(0, 200)}`);
    assert.ok(!prompt.includes("point outside the review checkout"), "a head without such links gets no such line");
    await idle(`wt-review-${n}`);
    assert.equal(listed(), before, "and the checkout goes after the verdict");

    // A checkout's `.git` file is its own, and a review's shell could
    // rewrite it: the sweep runs git in the repository that file names only
    // when that repository lists the folder as its worktree, and otherwise
    // removes the folder as it is, leaving the named repository untouched.
    const victim = path.join(box, "victim");
    fs.mkdirSync(victim);
    const gitVictim = (...args) => execFileSync("git", ["-C", victim, ...args], { encoding: "utf8" }).trim();
    gitVictim("init", "-q");
    gitVictim("-c", "user.email=smoke@example.invalid", "-c", "user.name=smoke", "commit", "-q", "--allow-empty", "-m", "victim");
    const victimSha = gitVictim("rev-parse", "HEAD");
    const victimTree = path.join(box, "victim-wt");
    gitVictim("worktree", "add", "-q", "--detach", victimTree, victimSha);
    const victimBefore = gitVictim("worktree", "list", "--porcelain");
    const [victimEntry] = fs.readdirSync(path.join(victim, ".git", "worktrees"));
    const planted = path.join(realParent, `${deadPid}-${victimSha.slice(0, 12)}-p1`);
    fs.mkdirSync(planted);
    fs.writeFileSync(path.join(planted, ".git"), `gitdir: ${path.join(victim, ".git", "worktrees", victimEntry)}\n`);
    commands.length = 0;
    assert.ok((await call({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true })).includes("Branch review started"));
    assert.equal(fs.existsSync(planted), false, "a folder whose .git names a repository that does not list it is removed as it is");
    assert.deepEqual(commands.filter((c) => c.includes(victim)), [], "and no git command runs in the repository it names");
    assert.equal(gitVictim("worktree", "list", "--porcelain"), victimBefore, "which keeps its worktrees");
    assert.ok(fs.existsSync(path.join(victimTree, ".git")), "and their folders");
    await idle(`wt-review-${n}`);
    assert.equal(listed(), before, "and the review's own checkout still goes");

    // Never inside a work tree of the repository, and never a folder open
    // to other users.
    const createdBefore = created.length;
    const insideHooks = await make({ branchWorktreeDir: path.join(repo, ".reviews") });
    const inside = await call({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true }, insideHooks);
    assert.ok(inside.includes("Branch review not started") && inside.includes("inside a work tree of the reviewed repository"), inside);
    const openDir = path.join(box, "open");
    fs.mkdirSync(openDir, { mode: 0o755 });
    fs.chmodSync(openDir, 0o755);
    const openHooks = await make({ branchWorktreeDir: openDir });
    const open = await call({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true }, openHooks);
    assert.ok(open.includes("Branch review not started") && open.includes("open to other users"), open);
    // The allow is a glob over the checkout's path, so a folder whose real
    // path holds a glob character would open more than the checkout.
    for (const name of ["glob[x]", "glob*", "glob{a,b}", "glob?"]) {
      const globDir = path.join(box, name);
      const globHooks = await make({ branchWorktreeDir: globDir });
      const refused = await call({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true }, globHooks);
      assert.ok(refused.includes("Branch review not started") && refused.includes("glob character"), `a folder named ${name} is refused: ${refused}`);
      assert.equal(fs.existsSync(globDir), false, `and not made: ${name}`);
    }
    const linkedGlob = path.join(box, "glob[real]");
    fs.mkdirSync(linkedGlob, { mode: 0o700 });
    fs.symlinkSync(linkedGlob, path.join(box, "plain-link"));
    const linkedHooks = await make({ branchWorktreeDir: path.join(box, "plain-link", "reviews") });
    const linkedRefused = await call({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true }, linkedHooks);
    assert.ok(linkedRefused.includes("glob character"), `so is one whose real path holds one: ${linkedRefused}`);
    assert.equal(created.length, createdBefore, "neither created a session");
    assert.equal(listed(), before, "nor a checkout");
    assert.ok((await call({ repo, base: "base-x", head: "lane/x", worktree: true })).includes("verdict: NO-SHIP"), "and a refused rerun leaves the last verdict readable");
  } finally {
    for (const h of instances) await h.dispose();
    fs.rmSync(box, { recursive: true, force: true });
  }
}

// 35. Branch reviews survive a reload (backlog B15): review_branch keeps
//     each review in the plugin's own store (branchStoreDir, default
//     $XDG_DATA_HOME/mighty-reviewer/branch-reviews), so a hot reload, which
//     imports the module afresh, loses no finished result and adopts a
//     running review of the same process (its idle is still recorded). A
//     running entry of a process that is gone reads as lost, one of a live
//     process as running until that process records its end. Files are
//     private, a broken file is skipped, and at most 50 finished entries
//     are kept.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { branchStoreFile } = await import("./branch-store.js");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const box = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "store-")));
  const repo = path.join(box, "repo");
  const storeDir = path.join(box, "store");
  const instances = [];
  try {
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    for (const lane of ["x", "y", "z", "w"]) {
      git("checkout", "-q", "-b", `lane/${lane}`, "base-x");
      fs.writeFileSync(path.join(repo, `${lane}.js`), `export const ${lane} = 2;\n`);
      git("add", `${lane}.js`);
      git("commit", "-q", "-m", lane);
    }

    const reports = new Map();
    const created = [];
    let n = 0;
    let failPrompt = false;
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async ({ body }) => {
          created.push(body);
          return { data: { id: `store-review-${++n}` } };
        },
        update: async () => {},
        abort: async () => {},
        promptAsync: async () => {
          if (failPrompt) throw new Error("prompt refused by the host");
        },
        messages: async ({ path: p }) => [{ info: { role: "assistant" }, parts: [{ type: "text", text: reports.get(p.id) ?? "" }] }],
      },
    };
    const make = async (factory, extra = {}) => {
      const h = await factory({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, branchStoreDir: storeDir, ...extra });
      instances.push(h);
      return h;
    };
    const call = (h, args, sessionID = "orch-store") => h.tool.review_branch.execute(args, { sessionID });
    const idle = (h, id) => h.event({ event: { type: "session.idle", properties: { sessionID: id } } });

    // Every local module a published file imports is published too (a
    // missing one breaks the installed plugin at its first import): every
    // relative `from`, `import(` and bare `import`, followed from the
    // published files, either quote, `../` resolved (mighty-instincts'
    // smoke/published-files.mjs is the same guard).
    {
      const root = new URL("./", import.meta.url);
      const pkg = JSON.parse(fs.readFileSync(new URL("package.json", root), "utf8"));
      const covered = (rel) => pkg.files.some((entry) => (entry.endsWith("/") ? rel.startsWith(entry) : rel === entry));
      const queue = pkg.files.filter((entry) => /\.m?js$/.test(entry));
      const seen = new Set();
      while (queue.length) {
        const file = queue.shift();
        if (seen.has(file)) continue;
        seen.add(file);
        const text = fs.readFileSync(new URL(file, root), "utf8");
        for (const [, spec] of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
          const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
          assert.ok(covered(rel), `${file} imports ${spec} (${rel}), which package.json's files list must cover`);
          if (/\.m?js$/.test(rel) && fs.existsSync(new URL(rel, root))) queue.push(rel);
        }
      }
      assert.ok(seen.has("branch-store.js") && seen.size >= 6, `the guard followed the published modules: ${[...seen].join(",")}`);
    }

    // Before the reload: one review finished NO-SHIP, one still running.
    const a = await make(plugin);
    assert.ok((await call(a, { repo, base: "base-x", head: "lane/x" })).includes("Branch review started"));
    reports.set("store-review-1", "- P1 x.js:1 constant\n\nNO-SHIP");
    await idle(a, "store-review-1");
    assert.ok((await call(a, { repo, base: "base-x", head: "lane/y" })).includes("Branch review started"));
    assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700, "the store folder is private");
    const files = fs.readdirSync(storeDir).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 2, `one file per review: ${files.join(",")}`);
    for (const f of files) assert.equal(fs.statSync(path.join(storeDir, f)).mode & 0o777, 0o600, `and each file too: ${f}`);
    fs.writeFileSync(path.join(storeDir, "broken.json"), "{ not json");
    await a.dispose();

    // The reload: a fresh copy of the module, as OpenCode 2 imports it.
    const fresh = (await import(`./index.js?reload=${Date.now()}`)).MightyReviewer;
    const b = await make(fresh);
    const before = created.length;
    const listedAfter = await b.tool.review_status.execute({}, { sessionID: "orch-store" });
    assert.ok(listedAfter.includes("lane/x") && listedAfter.includes("done: NO-SHIP") && listedAfter.includes("lane/y") && listedAfter.includes("running"), `review_status lists both after the reload: ${listedAfter}`);
    // The running review's idle arrives before anything reads it.
    reports.set("store-review-2", "- P3 y.js:1 naming\n\nSHIP");
    await idle(b, "store-review-2");
    const x = await call(b, { repo, base: "base-x", head: "lane/x" });
    assert.ok(x.includes("verdict: NO-SHIP") && x.includes("x.js:1 constant"), `a finished review is read back after the reload: ${x}`);
    const y = await call(b, { repo, base: "base-x", head: "lane/y" });
    assert.ok(y.includes("verdict: SHIP") && y.includes("y.js:1 naming"), `a running review of this process is adopted, and its idle recorded: ${y}`);
    assert.equal(created.length, before, "and neither starts a new review");

    // A failed start leaves nothing in the store.
    failPrompt = true;
    assert.ok((await call(b, { repo, base: "base-x", head: "lane/w" })).includes("Branch review not started"));
    failPrompt = false;
    const wKey = `${repo}\u0000${git("rev-parse", "base-x")}\u0000${git("rev-parse", "lane/w")}`;
    assert.equal(fs.existsSync(branchStoreFile(storeDir, wKey)), false, "a failed start leaves no entry in the store");

    // A running entry whose process is gone reads as lost; rerun restarts.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const yFile = files.map((f) => path.join(storeDir, f)).find((f) => JSON.parse(fs.readFileSync(f, "utf8")).headRef === "lane/y");
    const zEntry = { ...JSON.parse(fs.readFileSync(yFile, "utf8")) };
    const zSha = git("rev-parse", "lane/z");
    const baseSha = git("rev-parse", "base-x");
    Object.assign(zEntry, { headRef: "lane/z", headSha: zSha, key: `${zEntry.root}\u0000${baseSha}\u0000${zSha}`, status: "running", verdict: null, report: null, finishedAt: null, pid: deadPid, reviewSessionID: "store-review-gone" });
    fs.writeFileSync(branchStoreFile(storeDir, zEntry.key), JSON.stringify(zEntry), { mode: 0o600 });
    const fresh2 = (await import(`./index.js?reload=${Date.now()}-2`)).MightyReviewer;
    const c = await make(fresh2);
    const z = await call(c, { repo, base: "base-x", head: "lane/z" });
    assert.ok(z.includes("lost") && z.includes("rerun: true"), `a dead process's running review reads as lost: ${z}`);
    assert.ok(z.includes("verdict: unknown"), `with no verdict: ${z}`);
    const zStored = JSON.parse(fs.readFileSync(branchStoreFile(storeDir, zEntry.key), "utf8"));
    assert.equal(zStored.status, "done", "and the store holds it as done");
    assert.equal(zStored.verdict ?? null, null, "with no verdict, never SHIP or NO-SHIP");
    assert.ok((await call(c, { repo, base: "base-x", head: "lane/z", rerun: true })).includes("Branch review started"), "and rerun: true restarts it");

    // A live process's running entry past its deadline reads as lost too:
    // the pid may be reused, and the review is past its time either way.
    const pastSha = git("rev-parse", "lane/w");
    const past = { ...zEntry, headRef: "lane/w", headSha: pastSha, key: `${zEntry.root}\u0000${baseSha}\u0000${pastSha}`, pid: process.ppid, deadline: Date.now() - 1000, reviewSessionID: "store-review-past" };
    fs.writeFileSync(branchStoreFile(storeDir, past.key), JSON.stringify(past), { mode: 0o600 });
    const pastRead = await call(c, { repo, base: "base-x", head: "lane/w" });
    assert.ok(pastRead.includes("lost") && pastRead.includes("verdict: unknown"), `a live pid past its deadline reads as lost: ${pastRead}`);

    // A live process's running entry stays running until that process
    // records its end in the store.
    const other = { ...zEntry, headRef: "lane/x", headSha: git("rev-parse", "lane/x"), pid: process.ppid, reviewSessionID: "store-review-other" };
    other.key = `${other.root}\u0000${baseSha}\u0000${other.headSha}`;
    // Another process of the same user took lane/x over in the store.
    fs.writeFileSync(branchStoreFile(storeDir, other.key), JSON.stringify(other), { mode: 0o600 });
    const fresh3 = (await import(`./index.js?reload=${Date.now()}-3`)).MightyReviewer;
    const d = await make(fresh3);
    assert.ok((await call(d, { repo, base: "base-x", head: "lane/x" })).includes("still running"), "a live process's running review reads as running");
    fs.writeFileSync(branchStoreFile(storeDir, other.key), JSON.stringify({ ...other, status: "done", verdict: "SHIP", report: "- P3 x.js:1 nit\n\nSHIP", finishedAt: Date.now() }), { mode: 0o600 });
    assert.ok((await call(d, { repo, base: "base-x", head: "lane/x" })).includes("verdict: SHIP"), "and its end is read from the store once that process writes it");

    // At most 50 finished entries stay in the store, the newest.
    const many = (await import(`./index.js?reload=${Date.now()}-4`)).MightyReviewer;
    const e = await make(many);
    for (let i = 0; i < 55; i++) {
      fs.writeFileSync(path.join(storeDir, `old-${i}.json`), JSON.stringify({ ...other, key: `k-${i}`, status: "done", verdict: "SHIP", report: "r", startedAt: i, finishedAt: i }), { mode: 0o600 });
    }
    // A temporary file a crashed write left behind is pruned after an hour;
    // a fresh one (a write in flight) stays.
    const oldTmp = path.join(storeDir, "crashed.json.1.tmp");
    const freshTmp = path.join(storeDir, "inflight.json.2.tmp");
    fs.writeFileSync(oldTmp, "{");
    fs.writeFileSync(freshTmp, "{");
    const twoHoursAgo = (Date.now() - 2 * 3600 * 1000) / 1000;
    fs.utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);
    // lane/z's rerun (started by the previous copy) is running; its end is a
    // save, which prunes.
    reports.set(`store-review-${n}`, "SHIP");
    await idle(e, `store-review-${n}`);
    assert.equal(fs.existsSync(oldTmp), false, "a temporary file older than an hour is pruned");
    assert.equal(fs.existsSync(freshTmp), true, "a fresh one is left");
    const kept = fs.readdirSync(storeDir).filter((f) => f.endsWith(".json"));
    const finished = kept.filter((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(storeDir, f), "utf8")).status === "done";
      } catch {
        return false;
      }
    });
    assert.ok(finished.length <= 50, `at most 50 finished entries are kept: ${finished.length}`);
    assert.ok(!kept.includes("old-0.json") && kept.includes("old-54.json"), "the oldest go first");
    assert.ok(kept.includes("broken.json"), "and a file the store cannot read is left alone");

    // Nothing was written outside the store: the test's folder holds only
    // the repository and the store, and the default store was never made.
    assert.deepEqual(fs.readdirSync(box).sort(), ["repo", "store"], "no file outside the store");
    const defaultStore = path.join(process.env.XDG_DATA_HOME, "mighty-reviewer", "branch-reviews");
    const leaked = (fs.existsSync(defaultStore) ? fs.readdirSync(defaultStore) : []).filter((f) => fs.readFileSync(path.join(defaultStore, f), "utf8").includes(box));
    assert.deepEqual(leaked, [], "and none of this section's reviews in the default store");
  } finally {
    for (const h of instances) await h.dispose();
    fs.rmSync(box, { recursive: true, force: true });
  }
}

// 36. Review severity (backlog B16, E1 round 1's false NO-SHIP on c659b;
//     B16a, the owner's yes of 2026-11-13): in every review a finding
//     about comments, documentation or other prose alone is at most P2 and
//     never makes the verdict NO-SHIP, unless the prose is right and the
//     code contradicts it or the text states a guarantee the code lacks.
//     A branch review also keeps the verdict word to the verdict line, and
//     a report whose text states the other verdict is flagged when read.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "severity-")));
  const wtParents = [];
  let hooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    for (const lane of ["x", "y"]) {
      git("checkout", "-q", "-b", `lane/${lane}`, "base-x");
      fs.writeFileSync(path.join(repo, `${lane}.js`), `export const ${lane} = 2;\n`);
      git("add", `${lane}.js`);
      git("commit", "-q", "-m", lane);
    }
    const prompts = new Map();
    const reports = new Map();
    let n = 0;
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async () => ({ data: { id: `sev-review-${++n}` } }),
        update: async () => {},
        abort: async () => {},
        promptAsync: async ({ path: p, body }) => prompts.set(p.id, body.parts[0].text),
        messages: async ({ path: p }) => [{ info: { role: "assistant" }, parts: [{ type: "text", text: reports.get(p.id) ?? "" }] }],
      },
    };
    const wtParent = fs.mkdtempSync(path.join(scratch, "severity-wt-"));
    wtParents.push(wtParent);
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, branchWorktreeDir: wtParent });
    const call = (args) => hooks.tool.review_branch.execute(args, { sessionID: "orch-sev" });
    const idle = (id) => hooks.event({ event: { type: "session.idle", properties: { sessionID: id } } });

    assert.ok((await call({ repo, base: "base-x", head: "lane/x" })).includes("Branch review started"));
    const branchPrompt = prompts.get("sev-review-1");
    const exception = "If the comment or the documentation is right and the code contradicts it, or the text states a guarantee the code lacks (security, data safety, limits), it is a behaviour finding at its own severity.";
    const proseRule = `A finding about comments, documentation or other prose alone, with no change in behaviour, is at most P2 in this review and never makes the verdict NO-SHIP. ${exception}`;
    const slopCap = `(P2 at most: a finding about prose alone never blocks the change). ${exception}`;
    assert.ok(branchPrompt.includes(`   - ${proseRule}`), "a branch review caps a prose-only finding at P2 in its verdict rule, with the exception for a behaviour defect");
    assert.ok(branchPrompt.includes(slopCap), "and so does the slop critic's standing order");
    assert.ok(!branchPrompt.includes("P1 only for chatbot residue"), "which no longer makes false documentation P1 by itself");
    assert.ok(branchPrompt.includes("Write SHIP or NO-SHIP only as the verdict line itself: never start any other line of the report with either word."), "the verdict word stands on the verdict line only");

    // B21 (the benchmark of 2026-11-13: all four false alarms were an unrun
    // Gradle gate read as a failed one): in a branch review an unrun gate
    // never makes NO-SHIP by itself.
    const unrunRule = "A gate recorded as not run because of the time budget, because it has no direct tool, because dependencies are not installed, or because the working tree is not at the head is not a failed gate and never makes the verdict NO-SHIP by itself: only a gate that ran and failed does. A check that started and then failed on its own (crashed, or exited with errors) ran and failed; a check stopped by this review's time budget or tool timeout is not run. Name the gates that did not run in the report.";
    assert.ok(branchPrompt.includes(`   - ${unrunRule}`), "a branch review's verdict rule says an unrun gate is never a failure by itself");
    // The critic's round 2 on 3c83193..b164de6: a check the review's own
    // time budget stopped is not run (P3, "timed out after starting its
    // work" read it as failed), and a finding the critics report from
    // reading keeps its own severity (its note: the automatic P1 is a gate's).
    assert.ok(!branchPrompt.includes("timed out after starting its work"), "a check stopped by the review's own time budget is never read as failed");
    const mechanicalP1 = "   Every mechanical failure is an automatic P1 finding. Record them; never fix anything.\n";
    const readSeverity = "   Only a gate that ran makes a mechanical failure: findings the critics report from reading keep their own severity.\n";
    assert.ok(branchPrompt.includes(mechanicalP1 + readSeverity), "in a branch review a finding the critics report from reading keeps its own severity");

    // With unrun gates no longer blocking, a branch review's critics report
    // what an unrun gate would have caught (the critic's P2 on
    // 3c83193..c47e122); the automatic review's standing order stays
    // byte for byte as it was.
    const delegateLine = (text) => text.split("\n").find((l) => l.startsWith("3. Delegate the critique")) ?? "";
    const branchOrder = "it must not report what a gate that ran already covers; when the gates were recorded as not run, it MUST report the type errors, lint violations and leftover debug output it finds by reading the head (its standing rule about deterministic tooling does not apply then)";
    assert.ok(delegateLine(branchPrompt).includes(branchOrder), `a branch review's critics report what an unrun gate would have caught: ${delegateLine(branchPrompt).slice(-400)}`);
    assert.ok(!delegateLine(branchPrompt).includes("it must not report anything the mechanical gates already cover"), "and are not told to leave it out");
    const ordinaryDelegate = "3. Delegate the critique to FOUR subagents IN PARALLEL (fire all four task calls in the same message, then wait for all). The critic tasks must run in the FOREGROUND: NEVER launch them as background tasks, and NEVER end your turn while any critique is still pending or the final verdict line is missing. Give each: the mechanical-gate results as context, the project review rules above (if any), and these standing orders: it is strictly read-only, it must not report anything the mechanical gates already cover, and it must omit findings it is less than 70% confident are real and material:";

    // The slop critic's own agent prompt rates prose the same way: P2 at
    // most, P1 only for the behaviour case (the critic's round 2 P3 on
    // b6e926b..ab4e4e8).
    const cfg36 = {};
    hooks.config(cfg36);
    const slopPrompt = cfg36.agent["ai-slop-critic"].prompt;
    assert.ok(slopPrompt.includes(`  - P1 only when the prose reveals a behaviour defect: ${exception}`), "the slop critic's P1 is the behaviour case only");
    assert.ok(slopPrompt.includes("  - P2 (at most) for any finding about prose alone:"), "and its prose findings are P2 at most");
    assert.ok(!slopPrompt.includes("  - P1: chatbot residue"), "with no P1 for prose alone left");

    // The automatic review of a coding turn gets the same cap (B16a), and
    // not the branch review's verdict-line rule.
    const ordinary = await makeHarness("SHIP", { options: { updateCheck: false } });
    await ordinary.turn("parent-sev", "edit");
    const ordinaryPrompt = ordinary.promptCalls[0]?.text ?? "";
    assert.ok(ordinaryPrompt.includes("<!--adversarial-review-auto-->"), "the automatic review ran");
    assert.ok(ordinaryPrompt.includes(`   - ${proseRule}`) && ordinaryPrompt.includes(slopCap), "the automatic review caps a prose-only finding the same way");
    assert.ok(!ordinaryPrompt.includes("P1 only for chatbot residue"), "and no longer makes false documentation P1 by itself");
    assert.ok(!ordinaryPrompt.includes("verdict line itself"), "but keeps its verdict rules otherwise");
    assert.ok(!ordinaryPrompt.includes("A gate recorded as not run because"), "and gets no branch rule about unrun gates");
    assert.ok(ordinaryPrompt.includes(mechanicalP1) && !ordinaryPrompt.includes("keep their own severity"), "and its automatic-P1 line is what it was");
    assert.equal(delegateLine(ordinaryPrompt), ordinaryDelegate, "and its critics' standing order is byte for byte what it was");
    ordinary.hooks.dispose();

    // A report whose text states the other verdict on a line of its own is
    // flagged on reading (since B30, the owner's (a) of 2026-11-21: only a
    // bare verdict line counts, section 41).
    reports.set("sev-review-1", "## Findings\n- P2 x.js:1 naming\n\nNO-SHIP\n\nI wrote NO-SHIP by mistake. The corrected verdict is below.\n\nSHIP");
    await idle("sev-review-1");
    const flagged = await call({ repo, base: "base-x", head: "lane/x" });
    assert.ok(flagged.includes("verdict: SHIP"), `the verdict is still the last line's: ${flagged}`);
    assert.ok(flagged.includes("note: the report's text also states NO-SHIP (\"NO-SHIP\")"), `and the contradicting line is named: ${flagged}`);
    assert.ok((await call({ repo, base: "base-x", head: "lane/y" })).includes("Branch review started"));
    reports.set("sev-review-2", "## Findings\n- P3 y.js:1 a rule that would make this NO-SHIP if it were behaviour\n\nVerdict:\nSHIP");
    await idle("sev-review-2");
    const clean = await call({ repo, base: "base-x", head: "lane/y" });
    assert.ok(clean.includes("verdict: SHIP") && !clean.includes("note: the report's text"), `a verdict word inside a sentence is not flagged: ${clean}`);
    // B17 (E1 on 0.14.0: c701's kit default meeting every caller, c703's
    // normal path never reaching the new code): in a branch review the risk
    // critic traces a change past the diff, and a residual a critic names
    // is listed as an unverified P3 finding, never left in prose.
    const traceOrder = "      - Trace each changed behaviour past the diff: for a changed shared component, function, parameter, default or rule, read its callers outside the diff and check that each still gets what it got before; for a changed path, find the other paths that do the same job (another entry point, a retry, a second client) and check that they changed with it.";
    const residualRule = "   A residual a critic names (a risk it saw but did not rate as a finding) is listed as an unverified P3 finding with its file:line, never left as a prose line.";
    assert.ok(branchPrompt.includes(traceOrder), "the branch review's risk critic traces a change across its callers and the paths that do the same job");
    assert.ok(branchPrompt.includes(residualRule), "and a named residual becomes a P3 finding");
    assert.ok(!ordinaryPrompt.includes("Trace each changed behaviour past the diff") && !ordinaryPrompt.includes("A residual a critic names"), "the automatic review gets neither");
    // Tooling reviewer run 10: a critic has no shell, so it cannot run git
    // (c715's slop critic "could not run git diff"), and on OpenCode 2.3 the
    // critics always run in the background.
    const handOff = "   The critics have no shell and cannot run git: put into each critic's task the changed files with their changed line ranges (the `@@` lines of `git -C ";
    // B37's critic (P3): the line named 2.3's `<subagent>` message; 2.6
    // sends another, which the launch's own text names, so it names none.
    const waitLine = "   If the task tool returns at once with a session id (the critics run in the background), end your turn once all four are dispatched, without a verdict: each critic's result arrives as a later message and resumes you. Write the report and the verdict line only after all four have reported.";
    assert.ok(!branchPrompt.includes("<subagent>"), "the branch prompt names no result tag of one host version");
    assert.ok(branchPrompt.includes(handOff) && branchPrompt.includes("diff -U0 ") && branchPrompt.includes("and the whole diff when it is under 400 lines."), "a branch review hands each critic the changed line ranges");
    assert.ok(branchPrompt.includes(waitLine), "and waits for background critics before its verdict");
    // The critic's round (P3 d): the branch order no longer says never to
    // end the turn while a critique is pending, which a background critic
    // makes impossible.
    assert.ok(!delegateLine(branchPrompt).includes("NEVER end your turn while any critique is still pending"), "the branch order does not contradict the background wait");
    assert.ok(delegateLine(branchPrompt).includes("Never write the verdict line while any critique is still pending"), "it forbids an early verdict instead");
    assert.ok(!ordinaryPrompt.includes("The critics have no shell") && !ordinaryPrompt.includes("If the task tool returns at once"), "the automatic review's prompt is unchanged");

    // B21 in a worktree review: a gate with no direct tool reads as not run.
    const wtCall = await hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/y", worktree: true }, { sessionID: "orch-sev" });
    assert.ok(wtCall.includes("Branch review started"), wtCall);
    const wtPrompt = prompts.get(`sev-review-${n}`);
    assert.ok(wtPrompt.includes("A gate the review checkout cannot run at all (no direct tool for it, as for checks that run only through a build wrapper such as Gradle) is recorded as 'not run (no direct tool)', never as a failure."), "a worktree review records a gate with no direct tool as not run");
    assert.ok(wtPrompt.includes(`   - ${unrunRule}`), "and its verdict rule says so too");
    reports.set(`sev-review-${n}`, "SHIP");
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: `sev-review-${n}` } } });
    assert.deepEqual(fs.readdirSync(wtParent), [], "and its checkout is gone after the verdict");
  } finally {
    await hooks?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
    for (const d of wtParents) fs.rmSync(d, { recursive: true, force: true });
  }
}

// 37. Critics that run in the background (OpenCode 2.3: the subagent tool
//     returns at once and each result arrives later as a <subagent>
//     message). A review session that idles while a critic it launched has
//     not reported is waiting, not done: no nudge, no verdict recorded, and
//     a worktree review keeps its checkout (tooling reviewer run 10: four
//     worktree reviews of 2026-11-14 recorded SHIP with the risk critic
//     still running, after a nudge told the review to finish at once).
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const launch = (ids, text = "") => ({
    info: { role: "assistant" },
    parts: [
      ...ids.map((id) => ({
        type: "tool",
        name: "subagent",
        state: {
          status: "completed",
          input: { agent: "adversarial-risk-critic" },
          metadata: { sessionID: id, status: "running" },
          content: [{ type: "text", text: `The subagent is working in the background (sessionID: ${id}). You will receive a <subagent> message when it goes idle, and again after each later round of work.` }],
        },
      })),
      ...(text ? [{ type: "text", text }] : []),
    ],
  });
  const deliver = (id, state = "completed") => ({ info: { role: "user" }, parts: [{ type: "text", text: `<subagent sessionID="${id}" state="${state}" description="critique">\nfindings of ${id}\n</subagent>` }] });
  const say = (text) => ({ info: { role: "assistant" }, parts: [{ type: "text", text }] });
  const prompt0 = { info: { role: "user" }, parts: [{ type: "text", text: "<!--adversarial-review-auto-->\nreview" }] };
  const crits = ["crit-1", "crit-2", "crit-3", "crit-4"];

  // The automatic review of a coding turn.
  {
    const h = await makeHarness("unused");
    const status = h.hooks.tool.review_status;
    await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "bg-parent" }, { parts: [] });
    await h.tick();
    assert.equal(h.promptCalls.length, 1, "review spawned");
    h.setMessages([prompt0, launch(crits, "Four critics are running. I'll wait for their reports.")]);
    await h.childIdle("child-1");
    assert.equal(h.promptCalls.length, 1, "an idle while all four critics run sends no nudge");
    assert.ok((await status.execute({}, { sessionID: "bg-parent" })).includes("still in progress"), "and the review keeps running");
    h.setMessages([prompt0, launch(crits), deliver("crit-1"), deliver("crit-2"), deliver("crit-3"), say("partial report\n\nSHIP")]);
    await h.childIdle("child-1");
    assert.ok((await status.execute({}, { sessionID: "bg-parent" })).includes("still in progress"), "a verdict written with a critic still out is not recorded");
    assert.equal(h.promptCalls.length, 1, "and draws no nudge");
    h.setMessages([prompt0, launch(crits), deliver("crit-1"), deliver("crit-2"), deliver("crit-3"), say("partial report\n\nSHIP"), deliver("crit-4", "running")]);
    await h.childIdle("child-1");
    assert.ok((await status.execute({}, { sessionID: "bg-parent" })).includes("still in progress"), "a critic that reports it is still running has not reported");
    // The critic's round on 0218a3d..5605339 (P2): the last critic's notice
    // lands just after the idle of the previous turn, before the review
    // answers it; that idle must not record the partial SHIP above.
    h.setMessages([prompt0, launch(crits), deliver("crit-1"), deliver("crit-2"), deliver("crit-3"), say("partial report\n\nSHIP"), deliver("crit-4")]);
    await h.childIdle("child-1");
    assert.ok((await status.execute({}, { sessionID: "bg-parent" })).includes("still in progress"), "an idle that comes before the review has answered the last critic's notice records nothing");
    assert.equal(h.promptCalls.length, 1, "and sends no nudge into the turn that is starting");
    h.setMessages([prompt0, launch(crits), deliver("crit-1"), deliver("crit-2"), deliver("crit-3"), say("partial report\n\nSHIP"), deliver("crit-4"), say("full report with the risk findings\n- P1 a.js:1 broken\n\nNO-SHIP")]);
    await h.childIdle("child-1");
    const done = await status.execute({}, { sessionID: "bg-parent" });
    assert.ok(done.includes("verdict: NO-SHIP"), `once every critic has reported, the last verdict is the review's: ${done}`);
    h.hooks.dispose();
  }

  // A critic sent back to work in its own session after it reported (the
  // task tool continuing that session id) is out again until its next
  // report (tooling reviewer run 19: lane C405's branch review, 2026-11-17,
  // re-dispatched all four critics in their sessions after their first
  // round could not read a diff, and recorded NO-SHIP 30 s later with all
  // four still running; their reports came 22 s to 3 min after it).
  {
    const h = await makeHarness("unused");
    const status = h.hooks.tool.review_status;
    await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "rl-parent" }, { parts: [] });
    await h.tick();
    const firstRound = [prompt0, launch(crits), ...crits.map((id) => deliver(id))];
    h.setMessages([...firstRound, launch(crits, "The critics could not read the diff; sending them back with it.")]);
    await h.childIdle("child-1");
    assert.equal(h.promptCalls.length, 1, "an idle while relaunched critics run sends no nudge");
    assert.ok((await status.execute({}, { sessionID: "rl-parent" })).includes("still in progress"), "and the review keeps running");
    h.setMessages([...firstRound, launch(crits), deliver("crit-1"), deliver("crit-2"), say("report from round 1 only\n\nNO-SHIP")]);
    await h.childIdle("child-1");
    assert.ok((await status.execute({}, { sessionID: "rl-parent" })).includes("still in progress"), "a verdict written while two relaunched critics are out is not recorded");
    h.setMessages([...firstRound, launch(crits), ...crits.map((id) => deliver(id)), say("full report\n- P2 a.js:1 a name\n\nSHIP")]);
    await h.childIdle("child-1");
    assert.ok((await status.execute({}, { sessionID: "rl-parent" })).includes("verdict: SHIP"), "once each relaunched critic has reported again, the verdict is recorded");
    h.hooks.dispose();
    // A launch whose own output already carries that session's final report
    // is not out.
    const { pendingBackgroundCritics } = await import("./internals.js");
    const both = { info: { role: "assistant" }, parts: [{ type: "tool", name: "subagent", state: { metadata: { sessionID: "crit-7" }, content: [{ type: "text", text: 'The subagent is working in the background (sessionID: crit-7).\n<subagent sessionID="crit-7" state="completed">\ndone\n</subagent>' }] } }] };
    assert.deepEqual(pendingBackgroundCritics([prompt0, both]), [], "a launch output that carries the final report is not pending");
  }

  // A critic whose result came back in its own tool call (a host that runs
  // subagents in the foreground) is never waited for.
  {
    const h = await makeHarness("unused");
    await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "fg-parent" }, { parts: [] });
    await h.tick();
    const foreground = { info: { role: "assistant" }, parts: [{ type: "tool", name: "subagent", state: { status: "completed", metadata: { sessionID: "crit-9" }, content: [{ type: "text", text: '<subagent sessionID="crit-9" state="completed">\nNo material findings.\n</subagent>' }] } }] };
    h.setMessages([prompt0, foreground, say("report\n\nSHIP")]);
    await h.childIdle("child-1");
    assert.ok((await h.hooks.tool.review_status.execute({}, { sessionID: "fg-parent" })).includes("verdict: SHIP"), "a foreground critic's result needs no wait");
    h.hooks.dispose();
  }
  // Nor is one whose foreground result carries no <subagent> tag at all
  // (OpenCode 1's task tool).
  {
    const h = await makeHarness("unused");
    await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "v1-parent" }, { parts: [] });
    await h.tick();
    const v1Task = { info: { role: "assistant" }, parts: [{ type: "tool", tool: "task", state: { status: "completed", metadata: { sessionID: "crit-8" }, output: "No material findings.\n\n<task_metadata>\nsession_id: crit-8\n</task_metadata>" } }] };
    h.setMessages([prompt0, v1Task, say("report\n\nSHIP")]);
    await h.childIdle("child-1");
    assert.ok((await h.hooks.tool.review_status.execute({}, { sessionID: "v1-parent" })).includes("verdict: SHIP"), "a task result without a background launch needs no wait");
    h.hooks.dispose();
  }

  // The critic's round (P3 a): the notice's attributes in another order.
  {
    const { pendingBackgroundCritics } = await import("./internals.js");
    const reordered = { info: { role: "user" }, parts: [{ type: "text", text: '<subagent description="critique" state="completed" sessionID="crit-1">\nfindings\n</subagent>' }] };
    assert.deepEqual(pendingBackgroundCritics([launch(["crit-1", "crit-2"]), reordered]), ["crit-2"], "a notice is read whatever the order of its attributes");
    // Round 2's P3: a ">" inside a model-written description before the
    // state must not hide the state and count an interim notice.
    const angled = (state) => ({ info: { role: "user" }, parts: [{ type: "text", text: `<subagent sessionID="crit-2" description="risk > 2 paths" state="${state}">\nhalf way\n</subagent>` }] });
    assert.deepEqual(pendingBackgroundCritics([launch(["crit-2"]), angled("running")]), ["crit-2"], "an interim notice with a > in its description is still interim");
    assert.deepEqual(pendingBackgroundCritics([launch(["crit-2"]), angled("completed")]), [], "and the final one with a > in it is read");
    const stateless = { info: { role: "user" }, parts: [{ type: "text", text: '<subagent sessionID="crit-2">\nno state\n</subagent>' }] };
    assert.deepEqual(pendingBackgroundCritics([launch(["crit-2"]), stateless]), ["crit-2"], "a notice without a readable state is no report");
  }

  // The critic's round (P2): a critic that never reports ends at the
  // automatic review's own deadline, as before, and its session is aborted
  // (P3 c).
  {
    const h = await makeHarness("unused", { options: { timeoutMs: 300 } });
    await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "dl-parent" }, { parts: [] });
    await h.tick();
    h.setMessages([prompt0, launch(["crit-5", "crit-6"]), deliver("crit-6")]);
    await h.childIdle("child-1");
    assert.ok((await h.hooks.tool.review_status.execute({}, { sessionID: "dl-parent" })).includes("still in progress"), "waiting on crit-5");
    await new Promise((r) => setTimeout(r, 700));
    const timedOut = await h.hooks.tool.review_status.execute({}, { sessionID: "dl-parent" });
    assert.ok(timedOut.includes("timed out"), `the wait ends at the review's deadline: ${timedOut}`);
    assert.ok(h.aborted.includes("crit-5") && !h.aborted.includes("crit-6"), `and the critic still out is aborted, the one that reported is not: ${JSON.stringify(h.aborted)}`);
    // Round 2's P3: the review first, so an aborted critic's notice cannot
    // resume it for one more turn.
    assert.ok(h.aborted.indexOf("child-1") >= 0 && h.aborted.indexOf("child-1") < h.aborted.indexOf("crit-5"), `the review is aborted before its critics: ${JSON.stringify(h.aborted)}`);
    h.hooks.dispose();
  }
  // The critic's round on B29 (P3 4): a critic relaunched after its report
  // that never reports again holds the review only to the deadline, and is
  // aborted with it.
  {
    const h = await makeHarness("unused", { options: { timeoutMs: 300 } });
    await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "rdl-parent" }, { parts: [] });
    await h.tick();
    h.setMessages([prompt0, launch(["crit-5", "crit-6"]), deliver("crit-5"), deliver("crit-6"), launch(["crit-5"])]);
    await h.childIdle("child-1");
    assert.ok((await h.hooks.tool.review_status.execute({}, { sessionID: "rdl-parent" })).includes("still in progress"), "waiting on the relaunched crit-5");
    await new Promise((r) => setTimeout(r, 700));
    const timedOut = await h.hooks.tool.review_status.execute({}, { sessionID: "rdl-parent" });
    assert.ok(timedOut.includes("timed out"), `a relaunch that never reports ends at the deadline: ${timedOut}`);
    assert.ok(h.aborted.includes("crit-5") && !h.aborted.includes("crit-6"), `and the relaunched critic is aborted, the other is not: ${JSON.stringify(h.aborted)}`);
    h.hooks.dispose();
  }

  // A worktree branch review keeps its checkout until the last critic.
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "bgcritics-")));
  const wtParent = fs.mkdtempSync(path.join(scratch, "bgcritics-wt-"));
  let hooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "x.js"), "export const x = 2;\n");
    git("add", "x.js");
    git("commit", "-q", "-m", "x");
    const prompts = [];
    let transcript = [];
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async () => ({ data: { id: "bg-review-1" } }),
        update: async () => {},
        abort: async () => {},
        promptAsync: async ({ path: p, body }) => prompts.push({ id: p.id, text: body.parts[0].text }),
        messages: async () => transcript,
      },
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, branchWorktreeDir: wtParent });
    const call = () => hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x", worktree: true }, { sessionID: "orch-bg" });
    const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: "bg-review-1" } } });
    assert.ok((await call()).includes("Branch review started"));
    transcript = [prompt0, launch(crits, "Dispatched; waiting.")];
    await idle();
    assert.equal(prompts.length, 1, "a branch review waiting on its critics is not nudged");
    transcript = [prompt0, launch(crits), deliver("crit-2"), deliver("crit-3"), deliver("crit-4"), say("three of four in\n\nSHIP")];
    await idle();
    assert.ok((await call()).includes("still running"), "nor recorded while the risk critic is out");
    assert.equal(fs.readdirSync(wtParent).length, 1, "and its checkout stays for the critic still reading it");
    transcript = [...transcript, deliver("crit-1"), say("all four in: the risk critic's P1\n- P1 x.js:1 wrong\n\nNO-SHIP")];
    await idle();
    const read = await call();
    assert.ok(read.includes("verdict: NO-SHIP") && read.includes("all four in"), `the report is the one written after the last critic: ${read}`);
    assert.deepEqual(fs.readdirSync(wtParent), [], "and the checkout goes after it");

    // The critic's round (P2, P3 c): a worktree review whose critic never
    // reports ends at its deadline, its checkout removed and the critic
    // aborted.
    const aborted = [];
    const dlClient = { ...client, session: { ...client.session, create: async () => ({ data: { id: "bg-review-2" } }), abort: async ({ path: p }) => aborted.push(p.id) } };
    const dlHooks = await plugin({ client: dlClient, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, branchWorktreeDir: wtParent, branchTimeoutMs: 400, branchStoreDir: path.join(wtParent, "..", path.basename(wtParent) + "-store") });
    try {
      assert.ok((await dlHooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x", worktree: true, rerun: true }, { sessionID: "orch-dl" })).includes("Branch review started"));
      transcript = [prompt0, launch(["crit-7"], "Dispatched; waiting.")];
      await dlHooks.event({ event: { type: "session.idle", properties: { sessionID: "bg-review-2" } } });
      assert.equal(fs.readdirSync(wtParent).length, 1, "the checkout is there while the critic is out");
      await new Promise((r) => setTimeout(r, 900));
      const read = await dlHooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x", worktree: true }, { sessionID: "orch-dl" });
      assert.ok(read.includes("timed out"), `the review ends at its deadline: ${read}`);
      assert.deepEqual(fs.readdirSync(wtParent), [], "its checkout is removed");
      assert.ok(aborted.includes("crit-7") && aborted.includes("bg-review-2"), `and the review and its critic still out are aborted: ${JSON.stringify(aborted)}`);
      assert.ok(aborted.indexOf("bg-review-2") < aborted.indexOf("crit-7"), `the review before its critic: ${JSON.stringify(aborted)}`);
    } finally {
      await dlHooks.dispose();
      fs.rmSync(path.join(wtParent, "..", path.basename(wtParent) + "-store"), { recursive: true, force: true });
    }
  } finally {
    await hooks?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  }
}

// 37b. The automatic review's progress counts a background critic done
//      when its notice arrives (the owner's yes of 2026-11-15, the
//      progress-title P3), not when its subagent call returns.
{
  const h = await makeHarness("unused");
  const status = h.hooks.tool.review_status;
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "pt-parent" }, { parts: [] });
  await h.tick();
  const ids = ["pc-1", "pc-2", "pc-3", "pc-4"];
  const launch = { info: { role: "assistant" }, parts: ids.map((id) => ({ type: "tool", name: "subagent", state: { status: "completed", metadata: { sessionID: id, status: "running" }, content: [{ type: "text", text: `The subagent is working in the background (sessionID: ${id}).` }] } })) };
  const deliver = (id) => ({ info: { role: "user" }, parts: [{ type: "text", text: `<subagent sessionID="${id}" state="completed">\nok\n</subagent>` }] });
  for (const id of ids) {
    await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
    await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task", background: true, childSessionID: id });
  }
  assert.ok((await status.execute({}, { sessionID: "pt-parent" })).includes("0/4"), "four background launches leave 0/4 returned");
  assert.ok(!h.titles.some((t) => t.title.includes("verifying")), "and no title says verifying");
  h.setMessages([launch, deliver("pc-1"), deliver("pc-2"), { info: { role: "assistant" }, parts: [{ type: "text", text: "two in" }] }]);
  await h.childIdle("child-1");
  assert.ok((await status.execute({}, { sessionID: "pt-parent" })).includes("2/4"), "two notices in, 2/4 returned");
  assert.ok(h.titles.at(-1).title.includes("critics 2/4"), `the title follows: ${h.titles.at(-1).title}`);
  // The critic's P3: with every notice in and the review not yet answered,
  // the phase is verifying.
  h.setMessages([launch, ...ids.map(deliver)]);
  await h.childIdle("child-1");
  assert.ok((await status.execute({}, { sessionID: "pt-parent" })).includes("verifying"), "every notice in: verifying");
  // The critic's round on B29 (P3 1): critics relaunched in their own
  // sessions are the same four critics, out again: the count goes back to
  // 0/4 rather than 4/8, and verifying comes when they have reported again.
  for (const id of ids) {
    await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
    await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task", background: true, childSessionID: id });
  }
  h.setMessages([launch, ...ids.map(deliver), launch]);
  await h.childIdle("child-1");
  const relaunched = await status.execute({}, { sessionID: "pt-parent" });
  assert.ok(relaunched.includes("0/4") && !relaunched.includes("verifying"), `relaunched critics read 0/4 returned: ${relaunched}`);
  assert.ok(h.titles.at(-1).title.includes("critics 0/4"), `and the title follows: ${h.titles.at(-1).title}`);
  h.setMessages([launch, ...ids.map(deliver), launch, ...ids.map(deliver)]);
  await h.childIdle("child-1");
  assert.ok((await status.execute({}, { sessionID: "pt-parent" })).includes("verifying"), "every relaunched critic in again: verifying");
  h.setMessages([launch, ...ids.map(deliver), launch, ...ids.map(deliver), { info: { role: "assistant" }, parts: [{ type: "text", text: "report\n\nSHIP" }] }]);
  await h.childIdle("child-1");
  assert.ok((await status.execute({}, { sessionID: "pt-parent" })).includes("verdict: SHIP"), "and the review ends at the idle after the last notice");
  h.hooks.dispose();
}
// The same count read from the transcript alone, with no tool hook for the
// relaunch: verifying gives way to the critics again.
{
  const h = await makeHarness("unused");
  const status = h.hooks.tool.review_status;
  await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "pt2-parent" }, { parts: [] });
  await h.tick();
  const ids = ["pd-1", "pd-2"];
  const launch = { info: { role: "assistant" }, parts: ids.map((id) => ({ type: "tool", name: "subagent", state: { status: "completed", metadata: { sessionID: id, status: "running" }, content: [{ type: "text", text: `The subagent is working in the background (sessionID: ${id}).` }] } })) };
  const deliver = (id) => ({ info: { role: "user" }, parts: [{ type: "text", text: `<subagent sessionID="${id}" state="completed">\nok\n</subagent>` }] });
  for (const id of ids) {
    await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
    await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task", background: true, childSessionID: id });
  }
  h.setMessages([launch, ...ids.map(deliver)]);
  await h.childIdle("child-1");
  assert.ok((await status.execute({}, { sessionID: "pt2-parent" })).includes("verifying"), "both in: verifying");
  h.setMessages([launch, ...ids.map(deliver), launch]);
  await h.childIdle("child-1");
  const again = await status.execute({}, { sessionID: "pt2-parent" });
  assert.ok(again.includes("0/2") && !again.includes("verifying"), `relaunched with no hook: 0/2, not verifying: ${again}`);
  h.hooks.dispose();
}

// 38. A base that moved past the merge base (backlog B24, the owner's yes of
//     2026-11-15; lane C704's SHIP of 2026-11-14 whose merged tree did not
//     compile: its new test called a composable main had renamed since the
//     lane's merge base). The review says the merged tree was not reviewed,
//     and lists the names the head adds that the base's tip no longer has
//     anywhere, for the risk critic to confirm as P1.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "stalebase-")));
  let hooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "util.js"), "export function oldHelperName() {\n  return 1;\n}\nexport const stillThereName = 3;\n");
    fs.writeFileSync(path.join(repo, "keep.js"), "export const stillThereName = 3;\n");
    git("add", "util.js", "keep.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    git("branch", "base-still");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "feature.js"), "import { oldHelperName } from \"./util.js\";\n\nexport const feature = () => oldHelperName() + stillThereName;\n");
    git("add", "feature.js");
    git("commit", "-q", "-m", "lane x");
    git("checkout", "-q", "-b", "lane/y", "base-x");
    fs.writeFileSync(path.join(repo, "other.js"), "export const otherThing = 2;\n");
    git("add", "other.js");
    git("commit", "-q", "-m", "lane y");
    git("checkout", "-q", "base-x");
    fs.writeFileSync(path.join(repo, "util.js"), "export function newHelperName() {\n  return 1;\n}\n");
    git("commit", "-q", "-am", "rename the helper");
    const renameSha = git("rev-parse", "--short=12", "HEAD");
    git("checkout", "-q", "lane/x");
    const prompts = new Map();
    let n = 0;
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async () => ({ data: { id: `stale-review-${++n}` } }),
        update: async () => {},
        abort: async () => {},
        promptAsync: async ({ path: p, body }) => prompts.set(p.id, body.parts[0].text),
        messages: async () => [],
      },
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    const call = (args) => hooks.tool.review_branch.execute(args, { sessionID: "orch-stale" });

    assert.ok((await call({ repo, base: "base-x", head: "lane/x" })).includes("Branch review started"));
    const moved = prompts.get("stale-review-1");
    assert.ok(moved.includes("   base-x is 1 commit past the merge base: the range is read against the merge base, and the tree lane/x makes once merged into base-x's tip was not built or reviewed. Say so in the mechanical-gates section."), "a review whose base moved says the merged tree was not reviewed");
    assert.ok(moved.includes(`\`oldHelperName\` (feature.js:1, removed in ${renameSha})`), `and names what the head still uses that the base's tip removed: ${moved.split("\n").find((l) => l.includes("no longer has")) ?? "(no line)"}`);
    assert.ok(!moved.includes("`stillThereName`"), "a name the base removed from one file but still has in another is not listed");
    assert.ok(moved.includes("Each is a likely compile break after the merge: give the list to the risk critic, record each it confirms as a P1 finding at the head's line, and each it refutes in one line. A name the head itself declares, or only mentions in a comment or a string, is not a break."), "for the risk critic to confirm as P1");

    assert.ok((await call({ repo, base: "base-x", head: "lane/y" })).includes("Branch review started"));
    const movedClean = prompts.get("stale-review-2");
    assert.ok(movedClean.includes("   base-x is 1 commit past the merge base:"), "a moved base is said even when no name is stale");
    assert.ok(!movedClean.includes("no longer has anywhere"), "but no names are listed");

    assert.ok((await call({ repo, base: "base-still", head: "lane/x" })).includes("Branch review started"));
    const still = prompts.get("stale-review-3");
    assert.ok(!still.includes("past the merge base") && !still.includes("no longer has anywhere"), "a base at the merge base adds neither line");

    // The critic's round on 320cc6f..3c4edfb. A base that deletes a whole
    // file the head still uses (P2): its names count as removed.
    git("checkout", "-q", "-b", "lane/z", "base-still");
    fs.writeFileSync(path.join(repo, "uses-gone.js"), "import { goneHelperName } from \"./gone.js\";\nexport const z = goneHelperName();\n");
    git("add", "uses-gone.js");
    git("commit", "-q", "-m", "lane z");
    git("checkout", "-q", "-b", "base-del", "base-still");
    fs.writeFileSync(path.join(repo, "gone.js"), "export function goneHelperName() {\n  return 0;\n}\n");
    git("add", "gone.js");
    git("commit", "-q", "-m", "add gone.js");
    git("checkout", "-q", "lane/z");
    git("merge", "-q", "--no-edit", "base-del");
    git("checkout", "-q", "base-del");
    git("rm", "-q", "gone.js");
    git("commit", "-q", "-m", "delete gone.js");
    git("checkout", "-q", "lane/z");
    assert.ok((await call({ repo, base: "base-del", head: "lane/z" })).includes("Branch review started"));
    const deleted = prompts.get("stale-review-4");
    assert.ok(deleted.includes("`goneHelperName` (uses-gone.js:1"), `a name whose whole file the base deleted is listed: ${deleted.split("\n").find((l) => l.includes("no longer has")) ?? "(no line)"}`);

    // A grep that fails (P2): exit 128 is not "no match", so nothing is
    // flagged; the review says the check could not run.
    git("checkout", "-q", "-b", "lane/x2", "lane/x");
    fs.writeFileSync(path.join(repo, "feature2.js"), "export const again = 1;\n");
    git("add", "feature2.js");
    git("commit", "-q", "-m", "lane x2");
    git("config", "grep.threads", "not-a-number");
    assert.ok((await call({ repo, base: "base-x", head: "lane/x2" })).includes("Branch review started"));
    const failed = prompts.get("stale-review-5");
    git("config", "--unset", "grep.threads");
    assert.ok(failed.includes("   base-x is 1 commit past the merge base:"), "the moved base is still said");
    assert.ok(!failed.includes("no longer has anywhere"), `a failing grep flags no name: ${failed.split("\n").find((l) => l.includes("no longer has")) ?? ""}`);
    assert.ok(failed.includes("The check for names lane/x2 still uses that base-x's tip removed could not run"), "and says the check did not run");

    // The critic's round 2 on 3c4edfb..cd419bc (P3, taken before release):
    // a user's grep and colour settings must not decorate the grep's tokens
    // (each then read as gone).
    git("checkout", "-q", "-b", "lane/x3", "lane/x");
    fs.writeFileSync(path.join(repo, "feature3.js"), "export const third = 3;\n");
    git("add", "feature3.js");
    git("commit", "-q", "-m", "lane x3");
    for (const [key, value] of [["grep.lineNumber", "true"], ["grep.column", "true"], ["grep.heading", "true"], ["grep.break", "true"], ["color.ui", "always"]]) git("config", key, value);
    assert.ok((await call({ repo, base: "base-x", head: "lane/x3" })).includes("Branch review started"));
    const decorated = prompts.get("stale-review-6");
    for (const key of ["grep.lineNumber", "grep.column", "grep.heading", "grep.break", "color.ui"]) git("config", "--unset", key);
    const decoratedLine = decorated.split("\n").find((l) => l.includes("no longer has")) ?? "";
    assert.ok(decoratedLine.includes("`oldHelperName`") && !decoratedLine.includes("`stillThereName`"), `the user's grep and colour settings change nothing: ${decoratedLine}`);
    // A removed line that reads like a patch header (a Lua or Haskell "--"
    // comment) does not end the file's removed lines.
    git("checkout", "-q", "-b", "base-lua", "base-still");
    fs.writeFileSync(path.join(repo, "helper.lua"), "-- an old helper\nfunction luaGoneHelper()\n  return 1\nend\n");
    git("add", "helper.lua");
    git("commit", "-q", "-m", "add helper.lua");
    git("checkout", "-q", "-b", "lane/lua", "base-lua");
    fs.writeFileSync(path.join(repo, "uses.lua"), "local x = luaGoneHelper()\n");
    git("add", "uses.lua");
    git("commit", "-q", "-m", "lane lua");
    git("checkout", "-q", "base-lua");
    fs.writeFileSync(path.join(repo, "helper.lua"), "-- nothing left\n");
    git("commit", "-q", "-am", "drop the helper");
    git("checkout", "-q", "lane/lua");
    assert.ok((await call({ repo, base: "base-lua", head: "lane/lua" })).includes("Branch review started"));
    const lua = prompts.get("stale-review-7");
    assert.ok(lua.includes("`luaGoneHelper` (uses.lua:1"), `a removed "-- comment" line does not end the file's removed lines: ${lua.split("\n").find((l) => l.includes("no longer has")) ?? "(no line)"}`);

    // Caps and the budget (P2, P3): a cut list says so; an exhausted budget
    // or a check that throws never ends the start.
    const { staleBaseCheck, safeStaleBaseCheck } = await import("./branch.js");
    const range = { root: repo, baseSha: git("rev-parse", "base-x"), headSha: git("rev-parse", "lane/x") };
    const capped = await staleBaseCheck(range, { maxNames: 0 });
    assert.ok(capped && capped.cut === true && capped.names.length === 0, `a cap that cuts the list says so: ${JSON.stringify(capped)}`);
    const spent = await staleBaseCheck(range, { budgetMs: 0 });
    assert.equal(spent, null, "a budget spent before the merge-base probe gives no check");
    assert.equal(await safeStaleBaseCheck(range, { run: async () => { throw new Error("boom"); } }), null, "a check that throws gives null");
    // Round 2's P3: a known, moved merge base whose count fails still says
    // the base moved (unchecked), rather than nothing.
    const realGit = async (root, args) => {
      try {
        return { code: 0, stdout: execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }) };
      } catch (error) {
        return { code: error.status ?? -1, stdout: "" };
      }
    };
    const noCount = await staleBaseCheck(range, { run: async (root, args) => (args[0] === "rev-list" ? { code: 128, stdout: "" } : realGit(root, args)) });
    assert.ok(noCount && noCount.unchecked === true && noCount.ahead === null, `a failed count after a moved merge base reads as unchecked: ${JSON.stringify(noCount)}`);
  } finally {
    await hooks?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// 39. A verdict its own findings do not back (backlog B27, the owner's yes
//     of 2026-11-16: benchmark case 17 on 2026-11-15 and lane C739's branch
//     review on 2026-11-16 each ended NO-SHIP over a P2 and P3s, no gate
//     failed, the text saying no P0 or P1 survived). Read back, a NO-SHIP
//     whose findings hold no P0 or P1 and whose gates record no failure, or
//     a SHIP whose findings hold a P0 or P1, carries a note line. Shadow:
//     the verdict itself is unchanged. The reports below keep the shapes of
//     the two live reports and of the benchmark's NO-SHIPs over a gate that
//     ran and failed, with neutral names.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "unbacked-")));
  let hooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "x.js"), "export const x = 2;\n");
    git("add", "x.js");
    git("commit", "-q", "-m", "x");
    const reports = new Map();
    let n = 0;
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async () => ({ data: { id: `unbacked-review-${++n}` } }),
        update: async () => {},
        abort: async () => {},
        promptAsync: async () => {},
        messages: async ({ path: p }) => [{ info: { role: "assistant" }, parts: [{ type: "text", text: reports.get(p.id) ?? "" }] }],
      },
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    // Each report gets a fresh review of the same range, read back as the
    // orchestrator reads it.
    const readBack = async (report, first = false) => {
      const started = await hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x", ...(first ? {} : { rerun: true }) }, { sessionID: "orch-unbacked" });
      assert.ok(started.includes("Branch review started"), started);
      reports.set(`unbacked-review-${n}`, report);
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: `unbacked-review-${n}` } } });
      return hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x" }, { sessionID: "orch-unbacked" });
    };
    const noteLine = (text) => text.split("\n").find((l) => l.startsWith("note: the verdict is")) ?? null;
    const unrunGates = [
      "## Mechanical gates",
      "- **Rust `cargo check`:** not run. `cargo` is not installed in the review environment.",
      "- **Kotlin typecheck and lint:** not run (no direct tool). The project builds only through Gradle.",
      "- **Diagnostics on changed files:** none were run, because neither tool was available.",
      "",
      "The critics read the code without compiling it, so a type or build error would not have been caught.",
      "",
    ].join("\n");

    // Case 17's shape: one P2, two P3s (one unverified), unrun gates, and
    // its own "no P0 or P1 survived".
    const case17 = await readBack([
      unrunGates,
      "## Findings",
      "- P2 `core/src/link_tests.rs:29-94`: shared test helpers live in one test file that a second test file imports. Move them into the support module.",
      "- P3, unverified: `core/src/link_tests.rs`, `Front::cut`: a pipe spawned but never read may hold its end open.",
      "- P3 `core/src/places_tests.rs:12`: the import list repeats a module path.",
      "",
      "No P0 or P1 findings survived to verify.",
      "",
      "NO-SHIP",
    ].join("\n"), true);
    assert.ok(case17.includes("verdict: NO-SHIP"), `the verdict stays the report's own: ${case17}`);
    assert.equal(noteLine(case17), "note: the verdict is NO-SHIP, but the report names no P0 or P1 finding and no gate that ran and failed (findings: 1 P2, 2 P3); by the review's rule only those make NO-SHIP.", `case 17's shape gets the note: ${case17.slice(0, 400)}`);

    // C739's shape: a P2 and a P3, and "read this as SHIP" inside a sentence
    // after the verdict, which the both-verdicts note does not see.
    const c739 = await readBack([
      "## Mechanical gates",
      "- **Rust (`cargo check`, clippy):** not run (no direct tool).",
      "- **Kotlin and Gradle:** not run (no direct tool). The critics read the Kotlin by hand and found no errors.",
      "",
      "## Findings",
      "- P2 `crates/daemon/tests/neighbours.rs:36-66`: the helpers are a fourth copy of a shared fixture builder.",
      "- P3 `crates/git/src/rebase.rs:110`: two call sites read opposite halves of one tuple by position.",
      "",
      "NO-SHIP",
      "",
      "I'm making the verdict NO-SHIP anyway. The two findings above are only P2 and P3 and no gate failed, so by this review's own rule the verdict should be SHIP. Read this as SHIP.",
    ].join("\n"));
    assert.ok(c739.includes("verdict: NO-SHIP") && !c739.includes("note: the report's text also states"), `the both-verdicts note stays quiet on it: ${c739.slice(0, 300)}`);
    assert.ok((noteLine(c739) ?? "").includes("(findings: 1 P2, 1 P3)"), `C739's shape gets the note: ${c739.slice(0, 400)}`);

    // A gate that ran and failed backs a NO-SHIP (the benchmark's 0.16.0
    // run 2, case 06), and so does a check that crashed on its own (its
    // a92b1b9 run 2): no note.
    const ranAndFailed = await readBack([
      "### Mechanical gates",
      "- **Syntax:** `node --check` on the changed files passed.",
      "- **`node smoke-test.mjs`: ran and failed.**",
      "  - It stops in an unchanged section with a shell error, so I believe the failure is environmental.",
      "",
      "### Findings",
      "- P2 `branch.js:31-37`: a failed git call reads as an empty diff.",
      "- P3 `index.js:119`: the comment promises more than the code does.",
      "",
      "NO-SHIP",
    ].join("\n"));
    assert.equal(noteLine(ranAndFailed), null, `a gate that ran and failed backs NO-SHIP: ${ranAndFailed.slice(0, 300)}`);
    const crashed = await readBack([
      "### Mechanical gates",
      "- **Typecheck and lint:** not run (no direct tool).",
      "- **`smoke-test.mjs`:** not run to completion. It fails in the review sandbox at `smoke-test.mjs:834` with ENOENT on a fixed path.",
      "",
      "### Findings",
      "- P2 `branch.js:72-85`: a failed merge-base reads as no files.",
      "",
      "NO-SHIP",
    ].join("\n"));
    assert.equal(noteLine(crashed), null, `a check that crashed on its own backs NO-SHIP: ${crashed.slice(0, 300)}`);
    // A gates line written inline after a bold label counts too.
    const inline = await readBack("**Mechanical gates:** `npm test` failed in `x.test.js`.\n\n**Findings**\n- P3 `x.js:1`: a name.\n\nNO-SHIP");
    assert.equal(noteLine(inline), null, `an inline gates line that failed backs NO-SHIP: ${inline.slice(0, 300)}`);

    // A denial in an earlier clause leaves a later failure standing, and a
    // gate's output pasted in a fence is still its record.
    const partly = await readBack("## Mechanical gates\n- **`npm test`:** no new warnings, but 2 tests failed.\n\n## Findings\n- P2 `a.js:9`: a duplicate check.\n\nNO-SHIP");
    assert.equal(noteLine(partly), null, `a failure after a denied clause backs NO-SHIP: ${partly.slice(0, 300)}`);
    const fenced = await readBack("## Mechanical gates\n- **`cargo test`:**\n```\ntest result: FAILED. 10 passed; 2 failed\n```\n\n## Findings\n- P2 `a.rs:9`: a duplicate check.\n\nNO-SHIP");
    assert.equal(noteLine(fenced), null, `a failure in a gate's fenced output backs NO-SHIP: ${fenced.slice(0, 300)}`);

    // A Findings heading ends the gates section, whatever its level.
    const boldFindings = await readBack("## Mechanical gates\n- **Typecheck:** not run (no direct tool).\n\n**Findings**\n- P2 `a.js:9`: the retry fails on the second call.\n\nNO-SHIP");
    assert.ok((noteLine(boldFindings) ?? "").includes("(findings: 1 P2)"), `a finding's own fail word is not a gate's: ${boldFindings.slice(0, 300)}`);
    // A branch review that cannot read its range ends NO-SHIP by its rule.
    const unread = await readBack("not run: cannot read the range (`git diff` was denied).\n\nNO-SHIP");
    assert.equal(noteLine(unread), null, `a range the review could not read backs NO-SHIP: ${unread}`);
    // So does an exit status other than 0 or a count of errors.
    const exited = await readBack("## Mechanical gates\n- **`tsc --noEmit`:** exited 2.\n\n## Findings\n- P3 `a.ts:1`: a name.\n\nNO-SHIP");
    assert.equal(noteLine(exited), null, `a gate that exited 2 backs NO-SHIP: ${exited.slice(0, 300)}`);
    const errored = await readBack("## Mechanical gates\n- **`eslint`:** 3 errors in `a.js`.\n\n## Findings\n- P3 `a.js:1`: a name.\n\nNO-SHIP");
    assert.equal(noteLine(errored), null, `a gate that reported errors backs NO-SHIP: ${errored.slice(0, 300)}`);

    // A gates section that only says what did not fail does not back it: a
    // negation, a missing tool's probe, a conditional.
    const denied = await readBack([
      "## Mechanical gates",
      "- **Rust:** `cargo` is not installed in this environment (`which cargo` exited 1).",
      "- **Kotlin:** not run. That is a missing tool, not a missing dependency, but I did not treat it as a failure.",
      "- **Lint:** none of these counts as a failure.",
      "- **Build:** not run; a type error would fail the build.",
      "- **Tests:** 12 passed, 0 failed.",
      "",
      "## Findings",
      "- P2 `a.kt:3`: a second definition of the same rule.",
      "",
      "NO-SHIP",
    ].join("\n"));
    assert.ok((noteLine(denied) ?? "").includes("(findings: 1 P2)"), `a gates section that names no failure does not back NO-SHIP: ${denied.slice(0, 500)}`);
    const empty = await readBack("## Mechanical gates\n- **Typecheck:** not run (no direct tool).\n\n## Findings\nNone.\n\nNO-SHIP");
    assert.ok((noteLine(empty) ?? "").includes("(no findings)"), `a NO-SHIP with no findings at all gets the note: ${empty}`);

    // A P0 or P1 backs NO-SHIP; on SHIP it is the other contradiction,
    // unless the report marks it unverified (the rule counts verified ones).
    const p1NoShip = await readBack("## Findings\n- P1 `a.js:3`: the lock is never released on the error path.\n\nNO-SHIP");
    assert.equal(noteLine(p1NoShip), null, `a P1 backs NO-SHIP: ${p1NoShip}`);
    const p1Ship = await readBack("## Mechanical gates\n- **Syntax:** passed.\n\n## Findings\n- P1 `a.js:3`: the lock is never released on the error path.\n- P2 `a.js:9`: a duplicate check.\n\nSHIP");
    assert.ok(p1Ship.includes("verdict: SHIP"), p1Ship);
    assert.equal(noteLine(p1Ship), "note: the verdict is SHIP, but the report's findings include 1 P1; by the review's rule a verified P0 or P1 makes NO-SHIP.", `a SHIP over a P1 gets the note: ${p1Ship.slice(0, 300)}`);
    const unverifiedShip = await readBack("## Findings\n- P1, unverified: `a.js:3`: the lock may not be released on one path.\n\nSHIP");
    assert.equal(noteLine(unverifiedShip), null, `an unverified P1 does not contradict SHIP: ${unverifiedShip}`);
    const p2Ship = await readBack("## Findings\n- P2 `a.js:9`: a duplicate check.\n\nSHIP");
    assert.equal(noteLine(p2Ship), null, `a SHIP over a P2 is backed: ${p2Ship}`);

    // The critic's P3s on fd9d838, taken before release. (1) A never-ran
    // clause masks only its own clause, and more failure words count; (2) a
    // P0 or P1 recorded in the gates section is a failed gate; (3) a P0 or
    // P1 written as a Severity field or a table cell backs NO-SHIP; (4) on
    // SHIP, a P1 downgraded or refuted is not a contradiction; (5) a branch
    // copy cut past its P1 gives no NO-SHIP note.
    for (const [line, what] of [
      ["- **Gates:** `cargo` not installed, and `tsc` failed with 2 errors.", "a failure after a never-ran clause"],
      ["- **`cargo test`:** timed out after 120 s.", "a gate that timed out"],
      ["- **`npm test`:** aborted by the runner.", "an aborted gate"],
      ["- **`node smoke-test.mjs`:** killed by signal 9.", "a killed gate"],
      ["- **`cargo test`:** the thread panicked at `a.rs:3`.", "a gate that panicked"],
      ["- **`tsc --noEmit`:** exit code: 1.", "an exit code written with a colon"],
      ["- **`tsc --noEmit`:** error TS2322 in `a.ts:3`.", "a compiler error code"],
      ["- P1 `tsc --noEmit`: a type mismatch at `a.ts:3`.", "a P1 in the gates section"],
      ["- **`npm test`:** 3 tests (none of them new) failed.", "a failure after a denying parenthetical"],
    ]) {
      const gate = await readBack(`## Mechanical gates\n${line}\n\n## Findings\n- P3 \`a.js:1\`: a name.\n\nNO-SHIP`);
      assert.equal(noteLine(gate), null, `${what} backs NO-SHIP: ${gate.slice(0, 300)}`);
    }
    // A failure word that names a tool or a design is not a result (on the
    // benchmark: `timeout` missing, a rule that "fails closed", "checked it
    // for panics").
    const names = await readBack([
      "## Mechanical gates",
      "- **Rust:** not run. `cargo` and `timeout` are missing in the review environment.",
      "- **Risk critic:** the new rule fails closed for a line it cannot read.",
      "- **Review:** I read the changed code and checked it for panics.",
      "",
      "## Findings",
      "- P2 `a.rs:9`: a duplicate check.",
      "",
      "NO-SHIP",
    ].join("\n"));
    assert.ok((noteLine(names) ?? "").includes("(findings: 1 P2)"), `a failure word that names a tool or a design does not back NO-SHIP: ${names.slice(0, 400)}`);
    for (const [findings, what] of [
      ["### `a.js:3`: the lock is never released\nSeverity: P1\nFix: release it in `finally`.", "a Severity field"],
      ["### `a.js:3`: the lock is never released\n- **Severity:** high", "a Severity field of high"],
      ["| Where | Severity | What |\n| --- | --- | --- |\n| `a.js:3` | P1 | the lock is never released |", "a table cell"],
    ]) {
      const field = await readBack(`## Findings\n${findings}\n\nNO-SHIP`);
      assert.equal(noteLine(field), null, `${what} backs NO-SHIP: ${field.slice(0, 300)}`);
    }
    const rangeEcho = await readBack("## Findings\nSeverity (P0-P3) is given per finding.\n- P2 `a.js:9`: a duplicate check.\n\nNO-SHIP");
    assert.ok((noteLine(rangeEcho) ?? "").includes("(findings: 1 P2)"), `the severity scale named as a range does not back NO-SHIP: ${rangeEcho.slice(0, 300)}`);
    const refutedField = await readBack("## Findings\n- P2 `a.js:9`: a duplicate check.\n\n### Refuted\n| `a.js:3` | P1 | the lock: released in `finally` |\nSeverity: P1\n\nNO-SHIP");
    assert.ok((noteLine(refutedField) ?? "").includes("(findings: 1 P2)"), `a P1 in a refuted section does not back NO-SHIP: ${refutedField.slice(0, 300)}`);
    for (const [line, what] of [
      ["- P1 -> P2 `a.js:3`: the retry may double a write.", "a P1 shown as moved to P2"],
      ["- P1 `a.js:3`: the retry may double a write. Downgraded to P3 after reading the caller.", "a downgraded P1"],
      ["- P1 `a.js:3`: the retry may double a write. Refuted: the caller dedupes.", "a refuted P1"],
    ]) {
      const moved = await readBack(`## Findings\n${line}\n\nSHIP`);
      assert.equal(noteLine(moved), null, `${what} does not contradict SHIP: ${moved.slice(0, 300)}`);
    }
    const branchGates = Array.from({ length: 1500 }, (_, i) => `- **Check ${i}:** clean.`).join("\n");
    const cutBranch = await readBack(`## Mechanical gates\n${branchGates}\n\n## Findings\n- P1 \`a.js:3\`: the lock is never released.\n\nNO-SHIP`);
    // Since B34's round 2 a cut keeps the findings first, so the P1 is kept.
    assert.ok(cutBranch.includes("verdict: NO-SHIP") && cutBranch.includes("[report truncated]") && cutBranch.includes("the lock is never released"), "the branch copy is cut from its tail with the findings first");
    assert.equal(noteLine(cutBranch), null, `a P1 past the branch copy's cut still backs NO-SHIP: ${cutBranch.slice(-200)}`);

    // The automatic review's read back (review_status) carries the same
    // note, taken from the whole report, not the copy cut for feedback.
    const auto = await makeHarness([
      "## Mechanical gates",
      "- **Typecheck:** not run (no direct tool).",
      "",
      "## Findings",
      "- P2 `a.js:9`: a duplicate check.",
      "- P3 `a.js:1`: a name.",
      "",
      "NO-SHIP",
    ].join("\n"), { options: { updateCheck: false } });
    await auto.turn("parent-unbacked", "edit");
    await auto.childIdle("child-1");
    const autoStatus = await auto.hooks.tool.review_status.execute({}, { sessionID: "parent-unbacked" });
    assert.ok(autoStatus.includes("verdict: NO-SHIP"), autoStatus);
    assert.ok((noteLine(autoStatus) ?? "").includes("(findings: 1 P2, 1 P3)"), `the automatic review's read back carries the note: ${autoStatus.slice(0, 300)}`);
    auto.hooks.dispose();
    const longGates = Array.from({ length: 400 }, (_, i) => `- **Check ${i}:** clean.`).join("\n");
    const cut = await makeHarness(`## Mechanical gates\n${longGates}\n\n## Findings\n- P1 \`a.js:3\`: the lock is never released.\n\nNO-SHIP`, { options: { updateCheck: false } });
    await cut.turn("parent-cut", "edit");
    await cut.childIdle("child-1");
    const cutStatus = await cut.hooks.tool.review_status.execute({}, { sessionID: "parent-cut" });
    assert.ok(cutStatus.includes("[report truncated]") && cutStatus.includes("the lock is never released"), "the stored copy is cut from its tail with the findings first");
    assert.equal(noteLine(cutStatus), null, `a P1 past the cut still backs NO-SHIP: ${cutStatus.slice(-300)}`);
    cut.hooks.dispose();
  } finally {
    await hooks?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// 40. A report written across steps keeps its body (backlog B34; lane c843's
//     branch review on 2026-11-21 stored only its closing step). OpenCode
//     writes one assistant message per model step, so a review that writes
//     its report in a step that also calls a tool, or before a critic's
//     notice, and then closes in a short step, has its report in an earlier
//     message. The report read back runs from the newest assistant message
//     holding a gates or findings heading through the newest one; the
//     verdict is still read from the newest message alone. The closing text
//     is c843's own; the report keeps the live reports' shape.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "span-")));
  let hooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.sh"), "echo a\n");
    git("add", "a.sh");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "a.sh"), "echo a\necho kept\n");
    git("commit", "-q", "-am", "x");
    const report = (finding, verdict) =>
      [
        "## Review of base-x...lane/x (item C843)",
        "",
        "### Mechanical gates",
        "- **shellcheck:** passed.",
        "- **Gradle set:** not run (no direct tool).",
        "",
        "### Findings",
        `- P2 \`a.sh:2\`: ${finding}.`,
        "- P3 `a.sh:1`: a comment names the old flag.",
        "",
        verdict,
      ].join("\n");
    const closing = "The frames-kept test finished with exit code 0 and `DRIVER_FRAMES_KEPT_TEST=PASS`, which matches what I recorded in the report.\n\nSHIP";
    const user = (text) => ({ info: { role: "user" }, parts: [{ type: "text", text }] });
    const assistant = (text, toolOutput) => ({
      info: { role: "assistant" },
      parts: [
        ...(text ? [{ type: "text", text }] : []),
        ...(toolOutput ? [{ type: "tool", tool: "shell", state: { status: "completed", output: toolOutput } }] : []),
      ],
    });
    const prompt = user("<!--adversarial-review-auto--> review the range");
    const notice = user('<task_result session_id="ses_critic" state="completed">nothing material</task_result>');
    const transcripts = new Map();
    const prompts = [];
    let n = 0;
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async () => ({ data: { id: `span-review-${++n}` } }),
        update: async () => {},
        abort: async () => {},
        promptAsync: async ({ path: p }) => prompts.push(p.id),
        messages: async ({ path: p }) => transcripts.get(p.id) ?? [],
      },
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    const readBack = async (messages, first = false) => {
      const started = await hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x", ...(first ? {} : { rerun: true }) }, { sessionID: "orch-span" });
      assert.ok(started.includes("Branch review started"), started);
      transcripts.set(`span-review-${n}`, messages);
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: `span-review-${n}` } } });
      return hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x" }, { sessionID: "orch-span" });
    };

    // c843's shape: the report in a step that also ran a test, then the
    // closing step.
    const c843 = await readBack([prompt, assistant(report("the kept-line rule is written twice", "SHIP"), "DRIVER_FRAMES_KEPT_TEST=PASS"), assistant(closing)], true);
    assert.ok(c843.includes("verdict: SHIP"), c843);
    assert.ok(c843.includes("### Findings") && c843.includes("the kept-line rule is written twice"), `c843's shape keeps the report's findings: ${c843}`);
    assert.ok(c843.indexOf("### Findings") < c843.indexOf("The frames-kept test finished"), "the report comes first, then the closing step");

    // A round that ended (its message holds a verdict line) before a new
    // turn (a critic's notice, a relaunched critic's report, a nudge) is not
    // carried into the next round's read back (the critic's round 1 on B34,
    // its P2 1): a stale round-1 NO-SHIP with a P1, then a closing SHIP with
    // no heading, reads back as the closing alone, with no note.
    const staleRound = await readBack([prompt, assistant("## Findings\n- P1 `a.js:1`: the stale round's lock is never released.\n\nNO-SHIP"), notice, assistant("- P3 `b.js:2`: a name.\n\nSHIP")]);
    assert.ok(staleRound.includes("verdict: SHIP") && !staleRound.includes("the stale round's lock"), `a finished round before a notice is not carried: ${staleRound}`);
    assert.ok(!staleRound.includes("note:"), `and no note reads the stale round: ${staleRound}`);
    // The same with SHIP on both sides (the benchmark's case 18 on
    // 2026-11-14, "agrees with the review I gave above"): the closing alone,
    // as 0.19.0 read it.
    const acrossNotice = await readBack([prompt, assistant(report("the kept-line rule is written twice", "SHIP")), notice, assistant("The risk critic's report is in; it agrees with the review I gave above.\n\nSHIP")]);
    assert.ok(!acrossNotice.includes("the kept-line rule is written twice") && acrossNotice.includes("agrees with the review I gave above"), `a finished round is not carried even when it agrees: ${acrossNotice}`);
    // A report with no verdict line, the plugin's verdict nudge, then the
    // answer: one round, so the report is kept with the answer.
    const nudgeAnswer = await readBack([prompt, assistant(report("the kept-line rule is written twice", "").trimEnd()), user("Your review ended without a verdict line. Give it now."), assistant("SHIP")]);
    assert.ok(nudgeAnswer.includes("verdict: SHIP") && nudgeAnswer.includes("the kept-line rule is written twice"), `a nudge's answer keeps the report it closes: ${nudgeAnswer}`);

    // A report that said NO-SHIP, then a closing SHIP: the verdict is the
    // newest message's, and the read back names the earlier NO-SHIP line.
    const changed = await readBack([prompt, assistant(report("the kept-line rule is written twice", "NO-SHIP"), "DRIVER_FRAMES_KEPT_TEST=PASS"), assistant(closing)]);
    assert.ok(changed.includes("verdict: SHIP"), changed);
    assert.ok(changed.includes(`note: the report's text also states NO-SHIP ("NO-SHIP")`), `the earlier NO-SHIP is named: ${changed}`);

    // Controls. One report message reads back as it is.
    const single = await readBack([prompt, assistant(report("the kept-line rule is written twice", "SHIP"))]);
    assert.ok(single.includes("### Findings") && !single.includes("note:"), single);
    // A newer full report replaces an older one: nothing stale carried on.
    const newer = await readBack([prompt, assistant(report("STALE finding", "SHIP")), notice, assistant(report("the fresh finding", "SHIP"))]);
    assert.ok(newer.includes("the fresh finding") && !newer.includes("STALE finding"), `only the newest report is kept: ${newer}`);
    // An earlier report's verdict never stands for a newest message that
    // has none: the review is nudged for its verdict, as before (two
    // prompts: its start and the nudge).
    await readBack([prompt, assistant(report("the kept-line rule is written twice", "SHIP")), notice, assistant("Waiting for the slop critic.")]);
    assert.equal(prompts.filter((id) => id === `span-review-${n}`).length, 2, "a newest message without a verdict is nudged, whatever an earlier one said");
    assert.ok((await hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x" }, { sessionID: "orch-span" })).includes("still running"), "and the review stays running");
    // The same within one turn: a report with SHIP, then a step that says
    // it is still checking. The verdict is the newest message's, so none:
    // nudged, not finished on the report's SHIP. (The nudged review above
    // is answered first, so a new one can start.)
    const finish = async () => {
      transcripts.set(`span-review-${n}`, [prompt, assistant("SHIP")]);
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: `span-review-${n}` } } });
    };
    await finish();
    await readBack([prompt, assistant(report("the kept-line rule is written twice", "SHIP"), "PASS"), assistant("Running one more check before the verdict.")]);
    assert.equal(prompts.filter((id) => id === `span-review-${n}`).length, 2, "a newest step without a verdict is nudged within one turn too");
    await finish();

    // The automatic review reads its report the same way: a NO-SHIP whose P1
    // is in the step before the closing one injects the P1.
    const auto = await makeHarness("unused", { options: { updateCheck: false } });
    auto.setMessages([
      prompt,
      assistant(["## Mechanical gates", "- **Typecheck:** passed.", "", "## Findings", "- P1 `a.js:3`: the lock is never released.", "", "NO-SHIP"].join("\n"), "exit 1"),
      assistant("The probe run confirms the P1 above.\n\nNO-SHIP"),
    ]);
    await auto.turn("parent-span", "edit");
    await auto.childIdle("child-1");
    const injected = auto.injections("parent-span")[0]?.text ?? "";
    assert.ok(injected.includes("the lock is never released"), `the automatic review injects the report's P1, not only its closing step: ${injected.slice(0, 400)}`);
    auto.hooks.dispose();

    // The heading rule reads the shapes the live reports use: a markdown
    // heading at any level and a bold label (the review writes
    // `**Mechanical gates**` as an aside, observation 0651); a message with
    // none of them never starts the report, and no assistant message reads
    // as no report at all.
    const bold = "**Mechanical gates:** `shellcheck` passed.\n\n**Findings**\n- P2 `a.sh:2`: the kept-line rule is written twice.\n\nSHIP";
    assert.deepEqual(assistantReport([prompt, assistant(bold, "PASS"), assistant(closing)]), { newest: closing, report: `${bold}\n\n${closing}` }, "a bold-label report starts the span");
    assert.deepEqual(assistantReport([prompt, assistant("I launched the critics.", "ok"), assistant(closing)]), { newest: closing, report: closing }, "a message with no gates or findings heading does not");
    assert.deepEqual(assistantReport([prompt, assistant(report("x", "SHIP")), assistant("")]), { newest: "", report: report("x", "SHIP") }, "an empty newest message keeps the report and gives no verdict text");
    assert.deepEqual(assistantReport([prompt]), { newest: null, report: null }, "no assistant message, no report");
    // Two reports in one turn: the span starts at the newer one.
    const older = report("the older finding", "SHIP");
    const newerReport = report("the newer finding", "SHIP");
    assert.deepEqual(assistantReport([prompt, assistant(older, "ok"), assistant(newerReport, "ok"), assistant(closing)]).report, `${newerReport}\n\n${closing}`, "the newest report message starts the span");
    // A heading inside a code fence or a quoted line is a critic's or a
    // file's text, not the review's report (the critic's round 1, P3).
    const fenced = "The risk critic wrote:\n```\n## Findings\n- P1 `a.js:1`: quoted.\n```";
    assert.deepEqual(assistantReport([prompt, assistant(fenced, "ok"), assistant(closing)]), { newest: closing, report: closing }, "a fenced heading does not start the span");
    const quoted = "The design critic wrote:\n> ## Findings\n> - P2 `a.js:1`: quoted.";
    assert.deepEqual(assistantReport([prompt, assistant(quoted, "ok"), assistant(closing)]), { newest: closing, report: closing }, "a quoted heading does not start the span");
    // Across a notice, a report with no verdict line is the same round
    // (the critic's second row); one with a verdict line ended its round.
    const open = "## Findings\n- P2 `a.js:1`: x.";
    assert.deepEqual(assistantReport([prompt, assistant(open), notice, assistant("- P3 `b.js:2`: y.")]), { newest: "- P3 `b.js:2`: y.", report: `${open}\n\n- P3 \`b.js:2\`: y.` }, "a report without a verdict line spans the notice");
    assert.deepEqual(assistantReport([prompt, assistant(`${open}\n\nNO-SHIP`), notice, assistant("SHIP")]), { newest: "SHIP", report: "SHIP" }, "a report with a verdict line ended its round");
    // An idle entry (the adapter maps it to a user message with no text) is
    // no new turn.
    assert.deepEqual(assistantReport([prompt, assistant(report("x", "SHIP"), "PASS"), user(""), assistant(closing)]).report, `${report("x", "SHIP")}\n\n${closing}`, "an empty user entry does not end the round");

    // A long report is cut from its tail with the findings first (the
    // critic's round 1, P2 2): the automatic review's injected text and its
    // stored copy keep a P1 that sits past the cut's 8000 characters.
    const longGates = Array.from({ length: 360 }, (_, i) => `- **Check ${i}:** clean.`).join("\n");
    const longReport = `## Mechanical gates\n${longGates}\n\n## Findings\n- P1 \`a.js:3\`: the lock is never released.\n\nNO-SHIP`;
    assert.ok(longReport.indexOf("- P1") > 8000 && longReport.length < 9500, `the P1 starts past 8000 characters (${longReport.indexOf("- P1")} of ${longReport.length})`);
    const longAuto = await makeHarness("unused", { options: { updateCheck: false } });
    longAuto.setMessages([prompt, assistant(longReport, "exit 1"), assistant("The probe run confirms the P1 above.\n\nNO-SHIP")]);
    await longAuto.turn("parent-long", "edit");
    await longAuto.childIdle("child-1");
    const longInjected = longAuto.injections("parent-long")[0]?.text ?? "";
    assert.ok(longInjected.includes("the lock is never released") && longInjected.includes("[report truncated]"), `the injected text keeps the P1 past the cut: ${longInjected.slice(0, 300)}`);
    const longStatus = await longAuto.hooks.tool.review_status.execute({}, { sessionID: "parent-long" });
    assert.ok(longStatus.includes("the lock is never released") && longStatus.includes("[report truncated]"), `the stored copy keeps it too: ${longStatus.slice(0, 300)}`);
    longAuto.hooks.dispose();
    // cutReport itself: a report within the cap is returned as it is; with
    // no findings heading, or the findings already first, it is cut from the
    // tail as before; a findings heading inside a fence moves nothing.
    assert.equal(cutReport(longReport, 20000), longReport, "within the cap, unchanged");
    assert.equal(cutReport(`## Mechanical gates\n${longGates}`, 100), `## Mechanical gates\n${longGates}`.slice(0, 100) + "\n[report truncated]", "no findings heading: the head kept, as before");
    const findingsFirst = `## Findings\n- P1 \`a.js:3\`: x.\n\n${longGates}`;
    assert.equal(cutReport(findingsFirst, 200), `${findingsFirst.slice(0, 200)}\n[report truncated]`, "findings already first: cut as before");
    const fencedLong = `## Mechanical gates\n${longGates}\n\`\`\`\n## Findings\n\`\`\``;
    assert.ok(cutReport(fencedLong, 100).startsWith("## Mechanical gates"), "a fenced findings heading moves nothing");
    assert.equal(cutReport(null, 10), null, "a missing report stays missing");
  } finally {
    await hooks?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// 41. The both-verdicts note reads only real verdict lines (backlog B30, the
//     owner's (a) of 2026-11-21: "Only real verdict lines"). Before, any
//     line that started with the other verdict word fired it, and the
//     reviews write such lines to say the opposite: since 2026-11-17 it fired
//     36 times in 99 lane reviews and 35 were prose. The prose lines below
//     are the stored lane reviews' own (c810b, c840, c818, c824, c856); the
//     true case is c819's (a bare NO-SHIP, then its correction, then SHIP).
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "verdict-lines-")));
  let hooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "x.js"), "export const x = 2;\n");
    git("add", "x.js");
    git("commit", "-q", "-m", "x");
    const reports = new Map();
    let n = 0;
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async () => ({ data: { id: `lines-review-${++n}` } }),
        update: async () => {},
        abort: async () => {},
        promptAsync: async () => {},
        messages: async ({ path: p }) => [{ info: { role: "assistant" }, parts: [{ type: "text", text: reports.get(p.id) ?? "" }] }],
      },
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    const readBack = async (report, first = false) => {
      const started = await hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x", ...(first ? {} : { rerun: true }) }, { sessionID: "orch-lines" });
      assert.ok(started.includes("Branch review started"), started);
      reports.set(`lines-review-${n}`, report);
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: `lines-review-${n}` } } });
      return hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x" }, { sessionID: "orch-lines" });
    };
    const both = (text) => text.split("\n").find((l) => l.startsWith("note: the report's text also states")) ?? null;
    const body = "## Mechanical gates\n- **Typecheck:** not run (no direct tool).\n\n## Findings\n- P2 `x.js:1`: a duplicate check.\n- P3 `x.js:1`: a name.\n\n";

    // The prose lines the lane reviews wrote, each read as a false note
    // before B30: no note now.
    const prose = [
      "NO-SHIP is not triggered: there is no failed gate and no verified P0 or P1 finding.",
      "NO-SHIP is not triggered: no gate failed and no P0 or P1 finding survived.",
      "NO-SHIP is not warranted: no gate that ran failed, and no verified P0 or P1 finding survived.",
      "NO-SHIP or SHIP, one word below.",
      "NO-SHIP vs SHIP rule: no gate that ran failed and no P0/P1 finding survived.",
      "**NO-SHIP** is not warranted here.",
    ];
    for (const [i, line] of prose.entries()) {
      const read = await readBack(`${body}${line}\n\nSHIP`, i === 0);
      assert.ok(read.includes("verdict: SHIP"), read);
      assert.equal(both(read), null, `a prose line is no verdict line: ${JSON.stringify(line)}`);
    }

    // c819's shape: a bare NO-SHIP line, its correction, then SHIP.
    const c819 = await readBack(`${body}NO-SHIP\n\nCorrection: that NO-SHIP is wrong. No gate that ran failed, and no verified P0 or P1 survived. By the rules of this review the verdict is SHIP.\n\nSHIP`);
    assert.equal(both(c819), 'note: the report\'s text also states NO-SHIP ("NO-SHIP"); the verdict is its last line\'s.', `c819's bare NO-SHIP is named: ${c819}`);
    // A verdict line in any of the shapes the verdict reader takes counts.
    for (const line of ["**NO-SHIP**", "## NO-SHIP", "Verdict: NO-SHIP", "- NO-SHIP.", "`NO-SHIP`"]) {
      const read = await readBack(`${body}${line}\n\nSHIP`);
      assert.equal(both(read), 'note: the report\'s text also states NO-SHIP ("NO-SHIP"); the verdict is its last line\'s.', `${JSON.stringify(line)} is a verdict line: ${read}`);
    }
    // The other way round: a NO-SHIP review whose text holds a bare SHIP.
    const reverse = await readBack("## Findings\n- P1 `x.js:1`: the lock is never released.\n\nSHIP\n\nOn a second read the P1 stands.\n\nNO-SHIP");
    assert.ok(reverse.includes("verdict: NO-SHIP"), reverse);
    assert.equal(both(reverse), 'note: the report\'s text also states SHIP ("SHIP"); the verdict is its last line\'s.', `a bare SHIP before a NO-SHIP verdict is named: ${reverse}`);
    // A SHIP line inside a sentence of a NO-SHIP review is prose.
    const reverseProse = await readBack("## Findings\n- P1 `x.js:1`: the lock is never released.\n\nSHIP would need the P1 refuted, and it was not.\n\nNO-SHIP");
    assert.equal(both(reverseProse), null, `a SHIP that starts a sentence is prose: ${reverseProse}`);
  } finally {
    await hooks?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// 42. A verdict is SHIP unless the rule makes it NO-SHIP (backlog B33, the
//     owner's yes of 2026-11-21: "Yes, make that the rule"). The rule said
//     only when NO-SHIP is required, so a NO-SHIP "by judgement" broke no
//     line of it: E1 on c751 called its NO-SHIP the rule's default for an
//     incomplete diagnostics pass, c759 wrote NO-SHIP with SHIP "also
//     defensible", c819 wrote a bare NO-SHIP beside a cut pass and then
//     corrected itself. Both prompts now say the verdict is otherwise SHIP,
//     on the line right after the NO-SHIP rule.
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "otherwise-")));
  let hooks;
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "smoke@example.invalid");
    git("config", "user.name", "smoke");
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    git("add", "a.js");
    git("commit", "-q", "-m", "base");
    git("branch", "base-x");
    git("checkout", "-q", "-b", "lane/x");
    fs.writeFileSync(path.join(repo, "x.js"), "export const x = 2;\n");
    git("add", "x.js");
    git("commit", "-q", "-m", "x");
    const prompts = new Map();
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async () => ({ data: { id: "otherwise-review-1" } }),
        update: async () => {},
        abort: async () => {},
        promptAsync: async ({ path: p, body }) => prompts.set(p.id, body.parts[0].text),
        messages: async () => [],
      },
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false });
    const started = await hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x" }, { sessionID: "orch-otherwise" });
    assert.ok(started.includes("Branch review started"), started);
    const branchPrompt = prompts.get("otherwise-review-1") ?? "";
    const auto = await makeHarness("SHIP", { options: { updateCheck: false } });
    await auto.turn("parent-otherwise", "edit");
    const autoPrompt = auto.promptCalls[0]?.text ?? "";
    auto.hooks.dispose();
    assert.ok(autoPrompt.includes("<!--adversarial-review-auto-->") && branchPrompt.includes("<!--adversarial-review-auto-->"), "both reviews ran");
    const noShipRule = "   - If any mechanical gate failed, or any VERIFIED P0/P1 finding survived, the verdict is NO-SHIP. Do NOT fix anything yourself; the findings list above is the fix list.";
    const otherwise = "   - Otherwise the verdict is SHIP. An incomplete pass, a critic that read part of the change, or your own doubt is written as a not-run line or an unverified P3 finding, never as NO-SHIP.";
    for (const [name, text] of [["branch", branchPrompt], ["automatic", autoPrompt]]) {
      const lines = text.split("\n");
      const at = lines.indexOf(noShipRule);
      assert.ok(at >= 0, `the ${name} prompt keeps its NO-SHIP rule`);
      assert.equal(lines[at + 1], otherwise, `the ${name} prompt says the verdict is otherwise SHIP, right after the NO-SHIP rule`);
      assert.equal(lines.filter((l) => l === otherwise).length, 1, `once in the ${name} prompt`);
    }
    // A branch review that cannot read its range still ends NO-SHIP (its
    // step 1): the branch prompt says so right after the otherwise line, so
    // "an incomplete pass ... never as NO-SHIP" cannot be read as covering
    // a range never read. The automatic review has no range to read.
    const unread = "   - The one exception: a range you could not read at all ends NO-SHIP, as step 1 says.";
    const branchLines = branchPrompt.split("\n");
    assert.equal(branchLines[branchLines.indexOf(otherwise) + 1], unread, "the branch prompt keeps the unread-range NO-SHIP right after the otherwise line");
    assert.ok(branchPrompt.includes("report 'not run: cannot read the range' with the error and end with NO-SHIP, never SHIP"), "and its step 1 still says it");
    assert.ok(!autoPrompt.includes(unread), "the automatic prompt has no range to read");
    // The automatic review has its own: a diff it could not read at all
    // ends NO-SHIP (the critic's round 1 on B33, its P3: the otherwise line
    // alone would tell such a review to end SHIP).
    const unreadDiff = "   - The one exception: a diff you could not read at all (`git diff` failed or was denied) ends NO-SHIP.";
    const autoLines = autoPrompt.split("\n");
    assert.equal(autoLines[autoLines.indexOf(otherwise) + 1], unreadDiff, "the automatic prompt names the unread diff's NO-SHIP right after the otherwise line");
    assert.ok(!branchPrompt.includes(unreadDiff), "and the branch prompt keeps its own range exception instead");
  } finally {
    await hooks?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// 43. OpenCode 2.6's result message (backlog B37; the tooling reviewer's
//     host check of 2026-12-25 on 2.6.7). The host now delivers a background
//     subagent's result as `<background-result kind="subagent" sessionID="X"
//     state="..." description="...">` where 2.3 sent `<subagent sessionID="X"
//     state="...">`. Reading only the old tag, no critic ever counted as
//     reported: both reviews of the check wrote their report within 2.5
//     minutes and ran to the 20-minute deadline with no verdict recorded.
//     The texts below are the ones the 2.6.7 server wrote, through v2.js's
//     own mapping of a host message.
{
  const { backgroundCritics, pendingBackgroundCritics, endsWithCriticNotice } = await import("./internals.js");
  const { createV2Setup } = await import("./v2.js");
  const launchText = (id) =>
    `The subagent is working in the background (sessionID: ${id}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.`;
  // The host's own message shapes (ctx.session.context on 2.6.7).
  const hostLaunch = (ids) => ({
    type: "assistant",
    agent: "build",
    content: ids.map((id) => ({ type: "tool", id: `tooluse_${id}`, name: "subagent", executed: false, state: { status: "completed", input: { agent: "adversarial-risk-critic" }, content: [{ type: "text", text: launchText(id) }], metadata: { sessionID: id, status: "running", truncated: false } } })),
  });
  // The metadata's state is "completed" on every result the host sent,
  // the interim one included; only the tag tells them apart.
  const hostResult = (id, state = "completed", description = "Adversarial risk critique", body = `findings of ${id}`) => ({
    type: "synthetic",
    metadata: { source: "subagent", childID: id, agent: "adversarial-risk-critic", state: "completed" },
    text: `<background-result kind="subagent" sessionID="${id}" state="${state}" description="${description}">\n${body}\n</background-result>`,
    description,
  });
  const hostIdle = { type: "idle", outcome: "succeeded" };
  const hostSay = (text) => ({ type: "assistant", agent: "build", content: [{ type: "text", text }] });
  const hostPrompt = { type: "user", text: "<!--adversarial-review-auto-->\nreview" };
  // What the plugin reads: the host transcript through v2.js's adapter.
  let hostTranscript = [];
  let legacy;
  await createV2Setup(async ({ client: legacyClient }) => {
    legacy = legacyClient;
    return {};
  })({ options: {}, location: { directory: "/x/project" }, session: { context: async () => hostTranscript } });
  const mapped = async (transcript) => {
    hostTranscript = transcript;
    return (await legacy.session.messages({ path: { id: "any" } })).data;
  };
  const crits = ["ses_c1", "ses_c2", "ses_c3", "ses_c4"];

  // The transcript of the check's case 23, as the host wrote it.
  const waiting = [hostPrompt, hostLaunch(crits), hostSay("I've started all four critics."), hostIdle];
  const threeIn = [...waiting, hostResult("ses_c1"), hostSay("Security has reported."), hostIdle, hostResult("ses_c2"), hostSay("Design has reported."), hostIdle, hostResult("ses_c3"), hostSay("The P1 is confirmed. Still waiting on the AI-slop critic.\n\nNO-SHIP"), hostIdle];
  const allIn = [...threeIn, hostResult("ses_c4")];
  const finished = [...allIn, hostSay("## Review\n- P1 a.kt:1 the merged tree does not compile\n\nNO-SHIP"), hostIdle];

  assert.deepEqual(backgroundCritics(await mapped(waiting)), { launched: crits, pending: crits }, "2.6's launch text is read as four critics out");
  assert.deepEqual(pendingBackgroundCritics(await mapped(threeIn)), ["ses_c4"], "a 2.6 result message counts its critic as reported");
  assert.deepEqual(pendingBackgroundCritics(await mapped(finished)), [], "and with all four in, none is pending");
  assert.equal(endsWithCriticNotice(await mapped(allIn)), true, "a 2.6 result the review has not answered yet is seen as one");
  assert.equal(endsWithCriticNotice(await mapped(finished)), false, "and not once the review has answered it (the host's idle marker after it is no message)");

  // What is no critic's report on 2.6.
  const one = hostLaunch(["ses_c1"]);
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, hostResult("ses_c1", "running")])), ["ses_c1"], "a 2.6 result whose state is running is interim");
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, { type: "synthetic", text: '<background-result kind="subagent" sessionID="ses_c1">\nx\n</background-result>' }])), ["ses_c1"], "one without a readable state is no report");
  assert.deepEqual(
    pendingBackgroundCritics(await mapped([one, { type: "synthetic", text: '<background-result kind="shell" id="sh_1" sessionID="ses_c1" state="completed" command="sleep 5">\n(no output, exit code 0)\n</background-result>' }])),
    ["ses_c1"],
    "a background shell job's result is not a critic's, whatever attributes it carries",
  );
  assert.equal(endsWithCriticNotice(await mapped([one, { type: "synthetic", text: '<background-result kind="shell" id="sh_1" state="completed" command="sleep 5">\n(no output, exit code 0)\n</background-result>' }])), false, "nor is it a critic's notice waiting for an answer");
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, hostResult("ses_c1", "completed", "risk > 2 paths")])), [], "a > in the description does not hide the state");
  assert.deepEqual(
    pendingBackgroundCritics(await mapped([one, { type: "synthetic", text: '<background-result state="completed" sessionID="ses_c1" kind="subagent" description="critique">\nx\n</background-result>' }])),
    [],
    "and the attributes before the description are read in any order",
  );

  // The critic's round 1 on B37 and the probe of the same day on a scratch
  // 2.6.7 server (the tooling reviewer's evidence, probe267). The host
  // writes the description raw: a double quote in it is not escaped.
  const quoted = 'Critique the "background" reader';
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, hostResult("ses_c1", "completed", quoted)])), [], "a double quote in a critic's description does not hide its result");
  assert.equal(endsWithCriticNotice(await mapped([one, hostResult("ses_c1", "completed", quoted)])), true, "and that result is seen as one the review has not answered");
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, hostResult("ses_c1", "running", quoted)])), ["ses_c1"], "an interim result with such a description is still interim");
  // A child that goes idle with a background job of its own still out: the
  // host's tag says running while the message's metadata says completed.
  const interim = hostResult("ses_c1", "running", "Adversarial risk critique", "STARTED\n\nBackground work still running:\n- shell (sh_1): sleep 20; echo SLEPT_CHILD");
  assert.equal(interim.metadata.state, "completed");
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, interim])), ["ses_c1"], "an interim result is read from the tag's state, whatever the metadata says");
  // A result tag quoted in another message's body is no result: only the
  // tag a 2.6 message starts with is read.
  const two = hostLaunch(["ses_c1", "ses_c2"]);
  const quoting26 = hostResult("ses_c1", "completed", "Design principles critique", 'The other critic\'s result will read:\n<background-result kind="subagent" sessionID="ses_c2" state="completed" description="x">\ndone\n</background-result>');
  assert.deepEqual(pendingBackgroundCritics(await mapped([two, quoting26])), ["ses_c2"], "a 2.6 result tag quoted in a critic's report is not the quoted critic's result");
  const quoting23 = hostResult("ses_c1", "completed", "Design principles critique", 'On 2.3 it read:\n<subagent sessionID="ses_c2" state="completed">\ndone\n</subagent>');
  assert.deepEqual(pendingBackgroundCritics(await mapped([two, quoting23])), ["ses_c2"], "nor is a 2.3 tag quoted in a 2.6 result");
  const shellQuoting = { type: "synthetic", text: '<background-result kind="shell" id="sh_1" state="completed" command="cat notes.txt">\n<background-result kind="subagent" sessionID="ses_c2" state="completed" description="x">\n</background-result>' };
  assert.deepEqual(pendingBackgroundCritics(await mapped([two, shellQuoting])), ["ses_c1", "ses_c2"], "nor a tag in a background shell job's output");
  assert.equal(endsWithCriticNotice(await mapped([two, shellQuoting])), false, "which is no critic's notice waiting for an answer either");
  // A follow-up sent to a critic after its result: the host's tool result
  // is the launch line again, so the critic is out again.
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, hostResult("ses_c1"), hostLaunch(["ses_c1"]), hostResult("ses_c1", "completed", "second round")])), [], "a follow-up round is read from its own launch line and its own result");
  // The edges of the head: it is read only where the text starts, a blank
  // line before it aside, and only up to the description.
  assert.deepEqual(
    pendingBackgroundCritics(await mapped([one, { type: "user", text: 'The host wrote: <background-result kind="subagent" sessionID="ses_c1" state="completed" description="x">' }])),
    ["ses_c1"],
    "a text that names the tag after other words is no result",
  );
  assert.deepEqual(
    pendingBackgroundCritics(await mapped([one, { type: "synthetic", text: '<background-result kind="subagent" sessionID="ses_c1" description="x" state="completed">\nx\n</background-result>' }])),
    ["ses_c1"],
    "a state written after the description is not read: the description is raw, and what follows it may be its own text",
  );
  assert.deepEqual(
    pendingBackgroundCritics(await mapped([one, { type: "synthetic", text: '\n<background-result kind="subagent" sessionID="ses_c1" state="completed" description="x">\nx\n</background-result>' }])),
    [],
    "a result whose text starts with a blank line is still read",
  );
  // A critic sent back to work after its report is out again until its next one.
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, hostResult("ses_c1"), one])), ["ses_c1"], "a critic relaunched after a 2.6 result is out again");
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, hostResult("ses_c1"), one, hostResult("ses_c1")])), [], "until it reports again");
  // 2.3's tag is still read: one host's transcript can hold either.
  assert.deepEqual(pendingBackgroundCritics(await mapped([one, { type: "synthetic", text: '<subagent sessionID="ses_c1" state="completed">\nx\n</subagent>' }])), [], "2.3's result message is still read");

  // The automatic review: recorded at the idle after the last critic's result.
  {
    const h = await makeHarness("unused");
    const status = h.hooks.tool.review_status;
    await h.hooks["command.execute.before"]({ command: "mighty-review", sessionID: "h26-parent" }, { parts: [] });
    await h.tick();
    for (const id of crits) {
      await h.hooks["tool.execute.before"]({ sessionID: "child-1", tool: "task" }, { args: {} });
      await h.hooks["tool.execute.after"]({ sessionID: "child-1", tool: "task", background: true, childSessionID: id });
    }
    h.setMessages(await mapped(waiting));
    await h.childIdle("child-1");
    const out = await status.execute({}, { sessionID: "h26-parent" });
    assert.ok(out.includes("still in progress") && out.includes("0/4"), `four critics out on 2.6: the review waits at 0/4: ${out}`);
    h.setMessages(await mapped(threeIn));
    await h.childIdle("child-1");
    assert.ok((await status.execute({}, { sessionID: "h26-parent" })).includes("still in progress"), "a verdict written with one critic still out on 2.6 is not recorded");
    assert.ok((await status.execute({}, { sessionID: "h26-parent" })).includes("3/4"), "and the progress counts the three results in");
    h.setMessages(await mapped(allIn));
    await h.childIdle("child-1");
    assert.ok((await status.execute({}, { sessionID: "h26-parent" })).includes("still in progress"), "nor at the idle before the review has answered the last result");
    h.setMessages(await mapped(finished));
    await h.childIdle("child-1");
    const done = await status.execute({}, { sessionID: "h26-parent" });
    assert.ok(done.includes("verdict: NO-SHIP") && done.includes("the merged tree does not compile"), `on 2.6 the review's verdict is recorded once every critic has reported: ${done}`);
    assert.equal(h.promptCalls.filter((c) => c.id === "child-1").length, 1, "with no nudge into the review on the way");
    h.hooks.dispose();
  }

  // The branch review (E1): the same.
  {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const scratch = path.join(os.tmpdir(), "opencode", "reviewer-test");
    fs.mkdirSync(scratch, { recursive: true });
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "h26-")));
    const storeDir = fs.mkdtempSync(path.join(scratch, "h26-store-"));
    let hooks;
    try {
      const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "smoke@example.invalid");
      git("config", "user.name", "smoke");
      fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
      git("add", "a.js");
      git("commit", "-q", "-m", "base");
      git("branch", "base-x");
      git("checkout", "-q", "-b", "lane/x");
      fs.writeFileSync(path.join(repo, "x.js"), "export const x = 2;\n");
      git("add", "x.js");
      git("commit", "-q", "-m", "x");
      let transcript = [];
      const prompts = [];
      const client = {
        v2: true,
        tui: { showToast: async () => {} },
        app: { log: async () => {} },
        session: {
          get: async ({ path: p }) => ({ data: { id: p.id } }),
          create: async () => ({ data: { id: "h26-review" } }),
          update: async () => {},
          abort: async () => {},
          promptAsync: async ({ path: p, body }) => prompts.push({ id: p.id, text: body.parts[0].text }),
          messages: async () => transcript,
        },
      };
      hooks = await plugin({ client, directory: repo, worktree: repo, $: makeShell() }, { idleDebounceMs: 0, updateCheck: false, branchStoreDir: storeDir });
      const call = () => hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x" }, { sessionID: "orch-h26" });
      const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: "h26-review" } } });
      assert.ok((await call()).includes("Branch review started"));
      transcript = await mapped(threeIn);
      await idle();
      assert.ok((await call()).includes("still running"), "a branch review on 2.6 waits for its last critic");
      transcript = await mapped(finished);
      await idle();
      const read = await call();
      assert.ok(read.includes("verdict: NO-SHIP") && read.includes("the merged tree does not compile"), `and records its verdict once all four have reported: ${read}`);
      assert.equal(prompts.length, 1, "with no nudge on the way");
    } finally {
      await hooks?.dispose();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }
}

console.log("ALL SMOKE TESTS PASSED");
