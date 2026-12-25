// Captures what one review_branch start sends and runs, with every path
// and commit replaced by a placeholder, so a branch start can be compared
// byte for byte with a recorded one (smoke-test.mjs section 34 compares the
// start without `worktree` with test/branch-plain.json, which this
// function recorded: on 0.12.0 first, and again for backlog B16's three
// prompt lines, for the critic's tightened wording of 2026-11-13 and for
// B21's unrun-gate rule, B17's trace and residual lines, and the critic's
// round on them (the branch critics' standing order, the closed list),
// and its round 2 (the stopped-check clause, read findings' severity),
// run 10's two lines (the critics' line ranges, the background wait) and
// the critic's round on them (step 3's order no longer says never to end
// the turn while a critique is pending); B24 runs its git directly and
// adds nothing when the base did not move; B33's line saying the verdict
// is otherwise SHIP and its unread-range exception; B37's wait line, which
// no longer names one host version's result tag,
// each diff checked to be exactly those lines).
// It takes the plugin factory and the shell
// maker as arguments, so the same capture runs on any version's files.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function captureBranchStart({ plugin, makeShell, scratch, args = {} }) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "capture-")));
  // A store of its own: a caller outside the smoke test (recording the pin)
  // runs with the owner's XDG_DATA_HOME, whose default store is his.
  const store = fs.mkdtempSync(path.join(scratch, "capture-store-"));
  let hooks;
  try {
    const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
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
    const baseSha = git("rev-parse", "base-x");
    const headSha = git("rev-parse", "HEAD");

    const created = [];
    const prompts = [];
    const commands = [];
    const client = {
      v2: true,
      tui: { showToast: async () => {} },
      app: { log: async () => {} },
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id } }),
        create: async ({ body }) => {
          created.push(body);
          return { data: { id: "capture-review" } };
        },
        update: async () => {},
        abort: async () => {},
        promptAsync: async ({ body }) => {
          prompts.push(body);
        },
        messages: async () => [],
      },
    };
    const shell = makeShell();
    const recording = (strings, ...values) => {
      commands.push(String.raw({ raw: strings }, ...values).replace(/\s+/g, " ").trim());
      return shell(strings, ...values);
    };
    hooks = await plugin({ client, directory: repo, worktree: repo, $: recording }, { idleDebounceMs: 0, updateCheck: false, branchStoreDir: store });
    const reply = await hooks.tool.review_branch.execute({ repo, base: "base-x", head: "lane/x", ...args }, { sessionID: "capture-orch" });
    const normalize = (value) =>
      JSON.parse(
        JSON.stringify(value)
          .split(repo)
          .join("<REPO>")
          .split(baseSha)
          .join("<BASE>")
          .split(headSha)
          .join("<HEAD>")
          .split(baseSha.slice(0, 12))
          .join("<BASE12>")
          .split(headSha.slice(0, 12))
          .join("<HEAD12>"),
      );
    return normalize({
      reply: reply.split("\n").slice(1).join("\n"),
      created,
      prompts,
      commands,
    });
  } finally {
    await hooks?.dispose?.();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
}
