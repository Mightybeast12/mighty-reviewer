/**
 * Internal helpers for mighty-reviewer, kept OUT of index.js on purpose:
 * opencode calls every export of a plugin module as a plugin factory and
 * registers the return value as a hooks object, so any helper exported from
 * the plugin entry point (returning null/objects that are not hooks) breaks
 * opencode's bootstrap. Test-only and shared helpers live here instead.
 */

import { fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

export const PKG_NAME = "mighty-reviewer";
// Shown in the sidebar header and on the first line of every review_status
// answer; read from package.json so it cannot drift from the published
// version. Empty when the lookup fails (odd loaders).
export const PKG_VERSION = readPackageVersion();

function readPackageVersion() {
  try {
    return createRequire(import.meta.url)("./package.json").version ?? "";
  } catch {
    return "";
  }
}

// Metadata key both the server side (index.js, v2.js) and the TUI side
// (tui.js, sidebar.js) read and write: notices queued as synthetic inbox
// items, and the review-progress snapshot kept on the review session itself.
export const METADATA_KEY = "mightyReviewer";

// ---------------------------------------------------------------- review sessions
//
// Shared by sidebar.js (the panel) and tui.js (the phase-toast watcher), so
// both read the review session's title the same way: the title index.js
// gives review sessions, with phase suffixes appended as
// "Adversarial review - <phase>" (setReviewTitle).

export const REVIEW_TITLE = "Adversarial review";

export function isReviewSession(info) {
  return typeof info?.title === "string" && info.title.startsWith(REVIEW_TITLE);
}

export function phaseOf(title) {
  const rest = title.slice(REVIEW_TITLE.length).replace(/^\s*-\s*/, "").trim();
  return rest || "starting";
}

export const TERMINAL_PHASES = new Set(["SHIP", "NO-SHIP", "done", "timed out"]);

// Final assistant text of a session, or null when there is none yet.
// `order` says whether `messages` is oldest-first or newest-first; either
// way the search walks newest-first so the latest assistant turn wins.
export function extractAssistantReport(messages, order) {
  const list = order === "asc" ? [...messages].reverse() : messages;
  for (const message of list) {
    if (message?.type !== "assistant" && message?.info?.role !== "assistant") continue;
    const parts = message.content ?? message.parts ?? [];
    const text = parts
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return null;
}

// A branch or automatic review's report read back (backlog B34). `newest` is
// the text of the newest assistant message: the verdict and the nudge read
// it alone. `report` runs from the newest assistant message that holds a
// gates or findings heading through the newest one, so a report written in a
// step that also called a tool, or before a nudge, is not lost to a closing
// line. A round that ended stays out (the critic's round 1 on B34): walking
// back, once the span crosses a user message with text (a critic's notice, a
// relaunched critic's report, a nudge), an assistant message that holds a
// verdict line ends the search. A heading inside a code fence or a quoted
// line is not the review's own. With no heading found, or the heading in the
// newest message, `report` is `newest`. `messages` is oldest first.
const REPORT_HEADING = /^\s*(?:#{1,6}\s*|\*\*\s*)(?:mechanical\s+gates?|gates?|(?:verified\s+)?findings)\b/i;
const FINDINGS_HEADING = /^\s*(?:#{1,6}\s*|\*\*\s*)(?:verified\s+)?findings\b/i;

function messageText(entry) {
  return (entry?.parts ?? [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

// The offset of the first line of `text`, outside code fences, that
// `pattern` matches; -1 when none does. A quoted line ("> ## Findings")
// never matches: the patterns are anchored at the line's start.
function headingOffset(text, pattern) {
  let fenced = false;
  let offset = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && pattern.test(line)) return offset;
    offset += line.length + 1;
  }
  return -1;
}

export function assistantReport(messages) {
  const steps = [];
  let newTurn = false;
  for (const entry of Array.isArray(messages) ? messages : []) {
    const role = entry?.info?.role;
    if (role === "assistant") {
      steps.push({ text: messageText(entry), newTurn });
      newTurn = false;
    } else if (messageText(entry).trim()) {
      newTurn = true;
    }
  }
  if (!steps.length) return { newest: null, report: null };
  const last = steps.length - 1;
  const newest = steps[last].text;
  let from = -1;
  let crossed = false;
  for (let i = last; i >= 0; i--) {
    if (i < last && steps[i + 1].newTurn) crossed = true;
    if (crossed && extractVerdict(steps[i].text)) break;
    if (headingOffset(steps[i].text, REPORT_HEADING) >= 0) {
      from = i;
      break;
    }
  }
  if (from < 0 || from === last) return { newest, report: newest };
  return {
    newest,
    report: steps
      .slice(from)
      .map((step) => step.text)
      .filter((text) => text.trim())
      .join("\n\n"),
  };
}

/**
 * `report` cut to `max` characters for a stored copy or an injected prompt,
 * ending "\n[report truncated]" when cut (the read back's guard reads that
 * ending). The cut drops the tail, and a report with a findings heading past
 * its start has the findings section and what follows it moved first, so
 * the P0 and P1 lines a toast counts are the ones kept (the critic's round 1
 * on B34, P2 2: the gates and narration before the findings could push them
 * past the cut). A report within `max` is returned as it is.
 */
export function cutReport(report, max) {
  if (typeof report !== "string" || report.length <= max) return report;
  const at = headingOffset(report, FINDINGS_HEADING);
  const ordered = at > 0 ? `${report.slice(at).trimEnd()}\n\n${report.slice(0, at).trimEnd()}` : report;
  return `${ordered.slice(0, max)}\n[report truncated]`;
}

// npm dist-tag names never contain range operators or whitespace; anything
// else ("^0.4.0", "~1.x") must not be silently retargeted to latest.
const DIST_TAG = /^[A-Za-z][0-9A-Za-z._-]*$/;

// The prompt requires the verdict as the single word SHIP or NO-SHIP on
// its own line, so take the last such line, tolerating markdown wrappers
// (**SHIP**, ## SHIP, - SHIP), a "Verdict:" prefix, and trailing
// punctuation. No substring fallback: the report body legitimately
// contains phrases like "forces NO-SHIP" that must never win; with no
// verdict line the caller shows a neutral toast instead of guessing.
export function extractVerdict(text) {
  if (typeof text !== "string") return null;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
      .replace(/[*_`]/g, "")
      .replace(/^\s*(?:#{1,6}|[->]|\d+\.)?\s*(?:verdict\s*:)?\s*/i, "")
      .replace(/[.:!\s]+$/, "");
    if (/^NO-SHIP$/i.test(line)) return "NO-SHIP";
    if (/^SHIP$/i.test(line)) return "SHIP";
  }
  return null;
}

/**
 * A line of `text` that is itself a bare verdict line for the opposite
 * verdict (read as extractVerdict reads one: list and emphasis marks, a
 * heading mark, a "Verdict:" prefix and trailing punctuation aside), as the
 * verdict reader leaves it; or null. extractVerdict reads the last such
 * line, so a report can state one verdict on a line of its own and end with
 * the other; this names that line for whoever reads the report. A line that
 * only starts with a verdict word is prose and never counts (backlog B30,
 * the owner's (a) of 2026-11-21: 35 of 36 notes on lane reviews since
 * 2026-11-17 were lines like "NO-SHIP is not triggered: ...").
 */
export function verdictConflict(text, verdict) {
  if (typeof text !== "string" || (verdict !== "SHIP" && verdict !== "NO-SHIP")) return null;
  const other = verdict === "SHIP" ? "NO-SHIP" : "SHIP";
  for (const line of text.split("\n")) if (extractVerdict(line) === other) return other;
  return null;
}

// Backlog B27 (benchmark case 17 on 2026-11-15 and lane C739's branch
// review on 2026-11-16, each NO-SHIP over a P2 and P3s with no gate failed,
// its own text saying no P0 or P1 survived). The review's rule makes
// NO-SHIP only on a mechanical gate that failed or a verified P0 or P1.
// A gate is recorded as failed by a sentence in the report's gates section
// (a "Mechanical gates", "Gates ...", "Diagnostics" or "Not run" heading, or
// a line led by a bold "Mechanical gates" label) with, outside a code span,
// a failure word (fail but not "fails closed" or "fail-safe", crash, timed
// out, aborted, killed, panicked), an exit status other than 0, a compiler
// error code or a count of errors, unless the words before it deny or
// suppose it ("not a failure", "would fail") or its clause says the gate
// never ran ("not installed (`which cargo` exited 1)"; a parenthetical
// belongs to its clause); or by a line there led by a P0 or P1 tag. Any
// doubt reads as failed: a missed note leaves the review as it is.
// A branch review that cannot read its range ends NO-SHIP by its own rule
// (buildReviewPrompt's step 1), which backs it too.
const RANGE_UNREAD = /\bcannot read the range\b/i;
const GATE_SECTION = /^(?:mechanical\s+gates?|gates?|diagnostics|not\s+run)\b/i;
const GATE_LABEL_LINE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)\s*mechanical\s+gates?\b/i;
const GATE_FAILURE =
  /\b(?:fail(?:ed|s|ing|ures?)?(?![- ](?:closed|open|safe|fast|soft)\b)|crash(?:ed|es|ing)?|timed\s+out|time-?outs?|aborted|killed|panicked|segfault(?:ed)?|segmentation\s+fault|non-?zero)\b|\bexit(?:ed)?(?:\s+with)?(?:\s+(?:code|status))?\s*[:=]?\s*[1-9]\d*\b|\bexit(?:ed)?\s+with\s+errors?\b|\b[1-9]\d*\s+(?:\w+\s+)?errors?\b|\berror\s*\[?[A-Z]{1,4}\d{2,5}\b/i;
const CLAUSE_BREAK = /[,;:]|\b(?:but|and|so|then|yet|while)\b/i;
const DENIED = /\b(?:no|not|none|never|nothing|neither|nor|zero|0|without)\b|n't\b/i;
const SUPPOSED = /\b(?:would|could|might|may|can|cannot|if|unless|whether|should)\b/i;
const NEVER_RAN = /\bnot\s+(?:be\s+|been\s+)?(?:run|installed|available|executed)\b|n't\s+(?:be\s+|been\s+)?(?:run|installed|available)\b|\bno\s+direct\s+tool\b|\bcommand\s+not\s+found\b|\bunavailable\b/i;

function gateRecordsFailure(line) {
  for (const sentence of line.replace(/[*_]/g, "").split(/(?<=[.;!?])\s+/)) {
    // A failure word inside a code span is a name (`timeout`, `clippy::panic`,
    // `SftpTransferState.error` on the benchmark), not a result.
    const match = GATE_FAILURE.exec(sentence.replace(/`[^`]*`/g, (span) => " ".repeat(span.length)));
    if (!match) continue;
    const clause = sentence.slice(0, match.index).replace(/`/g, "").split(CLAUSE_BREAK).pop();
    // Inside a parenthetical, only its own words deny or suppose.
    const words = clause.split(/[()]/).pop();
    if (DENIED.test(words) || SUPPOSED.test(words) || NEVER_RAN.test(clause)) continue;
    return true;
  }
  return false;
}

function reportRecordsFailedGate(report) {
  let inSection = false;
  let sectionLevel = 0;
  let fenced = false;
  for (const raw of report.split("\n")) {
    if (FENCE.test(raw)) {
      fenced = !fenced;
      continue;
    }
    // A gate's output pasted in a fence is still the gate's record.
    const label = fenced ? null : headingLabel(raw);
    if (label !== null) {
      const level = headingLevel(raw) || 99;
      if (GATE_SECTION.test(label.replace(/[`*_]/g, ""))) {
        inSection = true;
        sectionLevel = level;
        continue;
      }
      if (inSection && (level <= sectionLevel || VERIFIED_START_HEADING.test(label))) inSection = false;
    }
    if (inSection && !fenced && BLOCKING.has(lineSeverity(raw))) return true;
    if ((inSection || (!fenced && GATE_LABEL_LINE.test(raw))) && gateRecordsFailure(raw)) return true;
  }
  return false;
}

// A P0 or P1 the counter's line shapes miss: a Severity field ("Severity:
// P1", "**Severity:** high") or a table cell holding the tag alone, outside
// fences and refuted, dropped or skipped sections.
const BLOCKING = new Set(["P0", "P1"]);
const BLOCKING_FIELD = /^severity\b[\s*_]*[:=|-]?[\s*_]*[[(`]?\s*(?:P[01](?!\s*[-/\u2013]\s*P?[0-3])|critical|high|blocker)\b/i;
const BLOCKING_CELL = /\|\s*[*_`]*P[01][*_`]*\s*\|/i;

function namesBlockingSeverity(report) {
  let fenced = false;
  let skipLevel = null;
  for (const raw of report.split("\n")) {
    if (FENCE.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const label = headingLabel(raw);
    if (label !== null) {
      const level = headingLevel(raw) || 99;
      if (VERIFIED_STOP_HEADING.test(label) && !GATE_SECTION.test(label)) {
        skipLevel = level;
        continue;
      }
      if (skipLevel !== null && level <= skipLevel) skipLevel = null;
    }
    if (skipLevel !== null) continue;
    if (BLOCKING_FIELD.test(stripDecoration(raw)) || (/^\s*\|/.test(raw) && BLOCKING_CELL.test(raw))) return true;
  }
  return false;
}

function describeCounts(counts, severities) {
  const parts = severities.filter((severity) => counts[severity] > 0).map((severity) => `${counts[severity]} ${severity}`);
  return parts.length ? parts.join(", ") : null;
}

/**
 * A note line for a verdict the report's own findings do not back, or
 * null: a NO-SHIP whose findings hold no P0 or P1 and whose gates record
 * no failure, or a SHIP whose findings hold a P0 or P1 not marked
 * unverified, downgraded or refuted. Shadow: the verdict stays the
 * report's own.
 */
// A P0 or P1 line on a SHIP that says it no longer stands.
const NOT_STANDING = /\b(?:unverified|not\s+verified|downgraded|refuted|dropped|withdrawn|rejected)\b|\bP[01]\s*(?:->|=>|\u2192)\s*P[23]\b/i;

export function unbackedVerdictNote(report, verdict) {
  if (typeof report !== "string" || (verdict !== "SHIP" && verdict !== "NO-SHIP")) return null;
  const detail = verifiedFindingsDetail(report);
  if (!detail) return null;
  const { counts, lines } = detail;
  if (verdict === "NO-SHIP") {
    if (counts.P0 + counts.P1 > 0 || RANGE_UNREAD.test(report) || namesBlockingSeverity(report) || reportRecordsFailedGate(report)) return null;
    const listed = describeCounts(counts, ["P2", "P3"]);
    return `note: the verdict is NO-SHIP, but the report names no P0 or P1 finding and no gate that ran and failed (${listed ? `findings: ${listed}` : "no findings"}); by the review's rule only those make NO-SHIP.`;
  }
  const verified = { P0: 0, P1: 0 };
  for (const severity of ["P0", "P1"]) {
    verified[severity] = lines[severity].filter((line) => !NOT_STANDING.test(line)).length;
  }
  const listed = describeCounts(verified, ["P0", "P1"]);
  return listed ? `note: the verdict is SHIP, but the report's findings include ${listed}; by the review's rule a verified P0 or P1 makes NO-SHIP.` : null;
}

// Critics a review launched in the background that have not reported yet.
// On OpenCode 2.3 the subagent tool returns at once ("working in the
// background (sessionID: X)") and each result arrives later as a message
// carrying `<subagent sessionID="X" state="...">` (attributes in any order).
// The tag is read attribute by attribute, so a ">" inside a quoted value (a
// model-written description) does not end it.
// From 2.6 the result is a message whose text STARTS with
// `<background-result kind="subagent" sessionID="X" state="..."
// description="...">` (read on 2.6.7, 2026-12-25: with only the old tag
// read, no critic ever reported and every review ran to its deadline). The
// host writes the description last and raw, a double quote in it included,
// so the attributes are read up to `description` and the tag's end is not
// looked for; and nothing after the head is read, so a tag quoted in a
// critic's report or in a shell job's output is no result. The state is the
// tag's: an interim result (the child idle with background work of its own)
// says "running" there while the message's metadata says "completed".
// A report whose state is "running", or has no readable state, is no
// result. A critic whose result came back in its own tool call (a host that
// runs subagents in the foreground) is never pending, so on such a host
// nothing changes.
const BACKGROUND_LAUNCH = /working in the background \(sessionID: ([^)\s]+)\)/;
const CRITIC_NOTICE = /<subagent((?:\s+[A-Za-z_][\w-]*="[^"]*")*)\s*>/g;
const RESULT_HEAD = /^\s*<background-result((?:\s+(?!description=)[A-Za-z_][\w-]*="[^"]*")*)/;
const attributeOf = (attributes, name) => attributes.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;

function noticesIn(text) {
  const notices = [];
  const note = (attributes) => {
    const sessionID = attributeOf(attributes, "sessionID");
    if (sessionID) notices.push({ sessionID, state: attributeOf(attributes, "state") });
  };
  const head = text.match(RESULT_HEAD);
  if (head) {
    // 2.6's tag also carries other background jobs' results (kind="shell").
    if (attributeOf(head[1], "kind") === "subagent") note(head[1]);
    return notices;
  }
  for (const match of text.matchAll(CRITIC_NOTICE)) note(match[1]);
  return notices;
}

const textOfPart = (part) => (typeof part?.text === "string" ? part.text : "");
const outputOfState = (state) =>
  typeof state?.output === "string" ? state.output : Array.isArray(state?.content) ? state.content.map(textOfPart).join("\n") : "";

export function pendingBackgroundCritics(messages) {
  return backgroundCritics(messages).pending;
}

// The critics a review launched in the background (`launched`) and those of
// them that have not reported (`pending`), in launch order. Read in
// transcript order: a critic sent back to work in its own session after it
// reported (the task tool continuing that session id) is out again until
// its next report (lane C405's branch review, 2026-11-17, recorded its
// verdict with all four relaunched critics still running).
export function backgroundCritics(messages) {
  const launched = new Set();
  const reported = new Set();
  const noteReports = (text) => {
    for (const notice of noticesIn(text)) if (notice.state && notice.state !== "running") reported.add(notice.sessionID);
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    const fromAssistant = message?.info?.role === "assistant";
    for (const part of message?.parts ?? []) {
      const tool = part?.type === "tool" ? (part.name ?? part.tool) : null;
      if (tool === "subagent" || tool === "task") {
        const output = outputOfState(part.state);
        const launch = output.match(BACKGROUND_LAUNCH);
        const id = typeof part.state?.metadata?.sessionID === "string" ? part.state.metadata.sessionID : launch?.[1];
        if (launch && id) {
          launched.add(id);
          reported.delete(id);
        }
        noteReports(output);
      } else if (!fromAssistant && part?.type === "text") {
        noteReports(textOfPart(part));
      }
    }
  }
  return { launched: [...launched], pending: [...launched].filter((id) => !reported.has(id)) };
}

// True when the transcript's last message with any text is a critic's
// notice the review has not answered yet: the host is about to resume the
// review with it, so an idle read now is the previous turn's (the critic's
// round on 0218a3d..5605339).
export function endsWithCriticNotice(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    const text = (message?.parts ?? []).map(textOfPart).join("\n");
    if (!text.trim() && message?.info?.role !== "assistant") continue;
    return message?.info?.role !== "assistant" && noticesIn(text).length > 0;
  }
  return false;
}

export function compareSemver(a, b) {
  const parse = (v) => {
    const [core, ...pre] = String(v).split("-");
    const [major, minor, patch] = core.split(".").map((n) => parseInt(n, 10) || 0);
    return { major, minor, patch, pre: pre.join("-") };
  };
  const x = parse(a);
  const y = parse(b);
  for (const key of ["major", "minor", "patch"]) {
    if (x[key] !== y[key]) return x[key] - y[key];
  }
  if (!x.pre && y.pre) return 1;
  if (x.pre && !y.pre) return -1;
  if (!x.pre && !y.pre) return 0;
  return comparePrerelease(x.pre, y.pre);
}

// Semver 11.4: dot-separated identifiers compared left to right, numeric
// identifiers compared numerically and sorting below alphanumeric ones,
// fewer identifiers sorting first when all shared ones are equal.
function comparePrerelease(a, b) {
  const as = a.split(".");
  const bs = b.split(".");
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    if (as[i] === undefined) return -1;
    if (bs[i] === undefined) return 1;
    const aNum = /^\d+$/.test(as[i]);
    const bNum = /^\d+$/.test(bs[i]);
    if (aNum && bNum) {
      const diff = Number(as[i]) - Number(bs[i]);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (as[i] !== bs[i]) {
      return as[i] < bs[i] ? -1 : 1;
    }
  }
  return 0;
}

// opencode installs npm plugins into
// <cache>/packages/<spec>/node_modules/mighty-reviewer/, so the <spec>
// directory name carries the pin/channel signal ("mighty-reviewer",
// "mighty-reviewer@1.2.3", "mighty-reviewer@beta"). Local file installs
// return null; the user manages those.
export function describeInstall(moduleUrl) {
  let filePath;
  try {
    filePath = fileURLToPath(moduleUrl);
  } catch {
    return null;
  }
  const marker = `${path.sep}node_modules${path.sep}${PKG_NAME}${path.sep}`;
  const idx = filePath.lastIndexOf(marker);
  if (idx === -1) return null;
  const workspaceDir = filePath.slice(0, idx);
  const specDir = path.basename(workspaceDir);
  // Only opencode's own cache workspaces are managed. A nested install
  // (another package depending on us) has the parent package's name here,
  // and rewriting that parent's manifest would override its constraints.
  if (specDir !== PKG_NAME && !specDir.startsWith(`${PKG_NAME}@`)) return null;
  let pinned = false;
  let channel = "latest";
  if (specDir.startsWith(`${PKG_NAME}@`)) {
    const spec = specDir.slice(PKG_NAME.length + 1);
    if (DIST_TAG.test(spec)) channel = spec;
    else pinned = true;
  }
  return { workspaceDir, pinned, channel };
}

// ---------------------------------------------------------------- findings
//
// Lives here, not in sidebar.js, so smoke-test.mjs can exercise it directly:
// sidebar.js imports @opentui/solid at module load, which is only present
// inside the OpenCode TUI host and never installed for plain Node test runs.

export const SEVERITIES = ["P0", "P1", "P2", "P3"];

const DECORATION = /^(?:\s+|[#>*+|-]+|\d+[.)]|__|[[(`])/;
const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s*#/;
const TOP_LEVEL_ITEM = /^ ?(?:[-*+]|\d+[.)])\s/;
const STRUCTURAL = /^\s*(?:#|[-*+]\s|\d+[.)]\s|\|)/;
const LEADING_TAG = /^(P[0-3])\b/i;
const FIELD_TAG = /^severity\b[\s*_]*[:=-]?[\s*_]*[[(`]?\s*(P[0-3])\b/i;
const BRACKET_TAG = /[[(](P[0-3])[\])]/i;
// A bare severity label used as a group heading: "### P1", "**P2 findings**",
// "P1 - High:", "P3 (nits)". Items listed under it carry its severity.
const GROUP_LABEL =
  /^(P[0-3])\b[\s*_:\u2013-]*(?:\(?\s*(?:critical|high|medium|low|minor|major|nits?|findings?|issues?|blocking|none|n\/a|nothing)(?:\s+(?:findings?|issues?))?\s*\)?)?[\s*_:.\u2013-]*$/i;
const EMPTY_LABEL = /\b(?:none|n\/a|nothing)\b/i;
// After a tag on a plain paragraph line, only a separator marks a finding
// ("P1: foo.ts:3 ...", "P2 - ..."); "P1 is reserved for ..." is prose.
const PLAIN_SEPARATOR = /^[\])*_`]*\s*[:|\u2013-]/;
// What may follow a leading tag without it being a finding: a range or pair
// ("P0-P3", "P0/P1"), prose about the severity itself ("P1 findings must"),
// a summary of nothing ("P1: none"), or a bare tally ("P1: 2").
const NOT_A_FINDING =
  /^(?:\s*[-/\u2013]\s*P?[0-3]\b|[\s\])`*_:\u2013-]*findings?\b|[\s\])`*_:\u2013-]*(?:none|n\/a|nothing)\b|[\s\])`*_:=\u2013-]*\d+[\s*_.]*$)/i;

/**
 * Counts one report's (a critic's, or the review's own merged report)
 * findings by severity, and keeps the raw line each counted finding came
 * from so a detail view can show them.
 *
 * The critic prompts (index.js AGENT_DEFINITIONS) require a P0-P3 severity on
 * every finding but leave the layout free, so three shapes are recognized,
 * each only at the start of a line after markdown decoration
 * (#, -, *, 1., |, **):
 *   - a severity tag that opens the finding: "### [P1] ...", "- **P2** ...",
 *     "| P3 | file:line |", or a bracketed tag in a heading or list item;
 *   - a group heading that is only a severity label ("### P1", "**P2**"),
 *     where each top-level list item under it is one finding;
 *   - a severity field inside a finding block: "- Severity: P1".
 * A finding written in two shapes (tagged heading plus a Severity field)
 * must count once, so field lines are tallied separately and the larger
 * tally wins. Severity mentions inside prose, ranges like "P0-P3", and lines
 * like "P1: none" or "P1: 2" never count. Code fences are skipped.
 */
export function countFindings(report) {
  const tagged = emptyCounts();
  const fields = emptyCounts();
  const taggedLines = emptyLines();
  const fieldLines = emptyLines();
  let fenced = false;
  let section = null;
  let sectionLevel = 0;
  let sectionByHeadings = false;
  for (const raw of String(report ?? "").split("\n")) {
    if (FENCE.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !raw.trim()) continue;
    const line = stripDecoration(raw);
    const isItem = TOP_LEVEL_ITEM.test(raw);
    const structural = STRUCTURAL.test(raw);
    const level = headingLevel(raw);

    const group = isGroupLine(raw, isItem) ? GROUP_LABEL.exec(line) : null;
    if (group) {
      section = EMPTY_LABEL.test(line) ? null : group[1].toUpperCase();
      sectionLevel = level || 99;
      sectionByHeadings = false;
      continue;
    }
    // A deeper heading inside a severity group is one finding of that group;
    // a heading at the group's level or above ends the group.
    const subHeading = level > 0 && section !== null && level > sectionLevel;
    if (level > 0 && !subHeading) section = null;
    // Once a group lists its findings as sub-headings, list items below them
    // are details of those findings, not findings of their own.
    if (subHeading) sectionByHeadings = true;

    const field = FIELD_TAG.exec(line);
    if (field) {
      const severity = field[1].toUpperCase();
      fields[severity] += 1;
      fieldLines[severity].push(raw.trim());
      continue;
    }
    const lead = LEADING_TAG.exec(line);
    const rest = lead ? line.slice(lead[0].length) : "";
    const leadCounts = lead && !NOT_A_FINDING.test(rest) && (structural || PLAIN_SEPARATOR.test(rest));
    const bracket = lead || !structural ? null : BRACKET_TAG.exec(line);
    const tag = leadCounts ? lead[1] : bracket?.[1];
    if (tag) {
      const severity = tag.toUpperCase();
      tagged[severity] += 1;
      taggedLines[severity].push(raw.trim());
    } else if (!lead && section && (subHeading || (isItem && !sectionByHeadings))) {
      tagged[section] += 1;
      taggedLines[section].push(raw.trim());
    }
  }
  const useTagged = sumCounts(tagged) >= sumCounts(fields);
  return { counts: useTagged ? tagged : fields, lines: useTagged ? taggedLines : fieldLines };
}

// A heading named one of these starts a section that is never counted as
// findings: what the adversarial-verification step in index.js's review
// prompt refuted or dropped, an aside about what is not a finding, a
// mechanical-gates summary, or a skip note. It skips only that section
// (down to the next heading at its own level or shallower), not the rest
// of the report after it, since a model often puts a "Mechanical gates"
// aside as a bold line INSIDE the Findings section, ahead of the real
// findings, not after them. The review's final report is free-form (its
// prompt only mandates "the FULL findings report", not any particular
// heading), so these sections, when a model adds them for transparency,
// can list the very things that must NOT be counted again.
const VERIFIED_STOP_HEADING = /^(?:refuted|dropped|not\s+findings|verified\s+clean|skipped|mechanical\s+gates)\b/i;
// An explicit "Findings" heading marks where counting may start; without
// one (the common case, since it is not required), counting starts at the
// top of the report instead.
const VERIFIED_START_HEADING = /^findings\b/i;

/**
 * Counts the review session's own merged report (index.js's final SHIP /
 * NO-SHIP turn), which is shaped very differently from a single critic's
 * report: it is a flat, severity-ranked list of surviving findings,
 * sometimes followed by sections a model adds for transparency about what
 * it refuted, dropped, judged not a finding, found clean, or skipped
 * (VERIFIED_STOP_HEADING above, which can also show up as a bold aside
 * inside the Findings section rather than after it). Those sections, and
 * any sub-bullet detail line under a finding (file/fix/evidence lines),
 * must never be counted: a line counts as one finding either when it
 * itself starts with a P0-P3 tag, at the top level (a heading, a top-level
 * list item, or a table row, never an indented sub-bullet), or when it is
 * a top-level item listed under a bare severity group label ("**P1**",
 * "### P2", "P1:") that carries no tag of its own. The result is capped at
 * `rawTotal` (the critics' combined raw count), since the review can only
 * drop or merge findings, never invent new ones out of thin air, so
 * "verified N of M" can never show N > M. Returns null when `report` is
 * not a string, or parsing throws, so the caller can omit the suffix
 * instead of showing a wrong number.
 */
export function countVerifiedFindings(report, rawTotal) {
  const detail = verifiedFindingsDetail(report);
  if (!detail) return null;
  const count = sumCounts(detail.counts);
  return Number.isFinite(rawTotal) ? Math.min(count, Math.max(0, rawTotal)) : count;
}

/**
 * Same scoping as countVerifiedFindings (the Findings section only, the
 * same refuted/dropped/mechanical-gates asides excluded, sub-bullets never
 * counted), but keeping the per-severity counts and the raw line behind
 * each counted finding instead of collapsing them into one total. Used by
 * the NO-SHIP summary line (formatNoShipSummary) and by the TUI's phase
 * toast (tui.js), both of which need "how many of each severity" rather
 * than just "how many".
 */
export function topVerifiedFinding(report) {
  const detail = verifiedFindingsDetail(report);
  if (!detail) return null;
  const topLine = detail.lines.P0[0] ?? detail.lines.P1[0] ?? null;
  return { counts: detail.counts, topLine };
}

// A finding line's own text, with its markdown decoration, leading
// severity tag, and any leftover bold markers (from a grouped item like
// "1. **Title.** ...", whose closing "**" survives decoration stripping)
// removed, clipped to `max` characters (ellipsis on the end, never the
// middle) so a toast or synthetic-message summary line stays short
// regardless of how verbose the model's finding title was.
export function clipFindingTitle(line, max = 80) {
  if (typeof line !== "string" || !line) return "";
  const stripped = stripDecoration(line).trim();
  const withoutTag = stripped.replace(/^\[?P[0-3]\]?[\s:*_.\u2013-]*/i, "").trim();
  const text = (withoutTag || stripped).replace(/\*\*/g, "").replace(/ {2,}/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}\u2026` : text;
}

/**
 * The one-line NO-SHIP summary index.js leads its synthetic notice with:
 * the top finding (first P0, else first P1, from the Findings section)
 * plus the verified P0/P1/P2 counts. Null when `report` is not a usable
 * string, so the caller can fall back to a generic message instead of
 * showing "undefined".
 */
export function formatNoShipSummary(report) {
  const detail = topVerifiedFinding(report);
  if (!detail) return null;
  const { counts, topLine } = detail;
  const title = topLine ? clipFindingTitle(topLine) : "no finding details captured";
  return `NO-SHIP: ${title} (${counts.P0} P0, ${counts.P1} P1, ${counts.P2} P2) \u00b7 fixes requested`;
}

/**
 * The human-facing findings digest v2.js puts into a synthetic notice's
 * `description`, the only field the OpenCode 2 TUI renders for a notice
 * (it shows one chat row, "\u25c8 <description>", and never shows `text`); the
 * full report keeps living in `text` for the model. One line per verified
 * finding (verifiedFindingsDetail's scoping: the Findings section only,
 * refuted/dropped/mechanical-gates asides and sub-bullets excluded), in
 * severity order P0 then P1 then P2 then P3, preserving each finding's
 * original order within its severity. Each line reads
 * "  <severity>: <clipped title>". Capped at `max` lines; any remaining
 * findings collapse into one final "  +<remaining> more" line. Null when
 * verifiedFindingsDetail returns null (non-string report or parse failure)
 * or when there are no verified findings at all, so the caller can omit
 * the digest instead of showing an empty block.
 */
export function formatFindingsDigest(report, max = 6) {
  const detail = verifiedFindingsDetail(report);
  if (!detail) return null;
  const all = SEVERITIES.flatMap((severity) =>
    detail.lines[severity].map((line) => ({ severity, line })),
  );
  if (all.length === 0) return null;
  const shown = all.slice(0, max);
  const remaining = all.length - shown.length;
  const findingLines = shown.map(({ severity, line }) => `  ${severity}: ${clipFindingTitle(line)}`);
  if (remaining > 0) findingLines.push(`  +${remaining} more`);
  return findingLines.join("\n");
}

// Scans the review's own merged report for VERIFIED_START_HEADING scoping
// (see countVerifiedFindings' doc comment), then tags every top-level
// finding line from there to the end of the report with its severity,
// skipping any VERIFIED_STOP_HEADING section wherever it appears (its own
// heading's section only, not the rest of the report) and crediting items
// listed under a bare severity group label to that label's severity. Null
// when `report` is not a string, or parsing throws.
function verifiedFindingsDetail(report) {
  if (typeof report !== "string") return null;
  try {
    const lines = report.split("\n");
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      const label = headingLabel(lines[i]);
      if (label !== null && VERIFIED_START_HEADING.test(label)) {
        start = i + 1;
        break;
      }
    }
    let fenced = false;
    let skipLevel = null;
    let section = null;
    let sectionLevel = 0;
    const counts = emptyCounts();
    const findingLines = emptyLines();
    for (let i = start; i < lines.length; i++) {
      const raw = lines[i];
      if (FENCE.test(raw)) {
        fenced = !fenced;
        continue;
      }
      if (fenced || !raw.trim()) continue;

      const label = headingLabel(raw);
      let level = 0;
      if (label !== null) {
        level = headingLevel(raw) || 99;
        if (VERIFIED_STOP_HEADING.test(label)) {
          skipLevel = level;
          section = null;
          continue;
        }
        if (skipLevel !== null && level > skipLevel) continue;
        skipLevel = null;
      }

      const isItem = TOP_LEVEL_ITEM.test(raw);
      const line = stripDecoration(raw);
      const group = isGroupLine(raw, isItem) ? GROUP_LABEL.exec(line) : null;
      if (group) {
        section = EMPTY_LABEL.test(line) ? null : group[1].toUpperCase();
        sectionLevel = level || 99;
        continue;
      }
      // A non-group heading at the current group's level or above ends it;
      // one deeper than the group stays inside it (and may itself be a
      // tagged finding, caught below).
      if (label !== null && level <= sectionLevel) section = null;

      if (skipLevel !== null) continue;

      const severity = topLevelFindingSeverity(raw);
      if (severity) {
        counts[severity] += 1;
        findingLines[severity].push(raw.trim());
      } else if (section !== null && isItem && !isSubBullet(raw)) {
        counts[section] += 1;
        findingLines[section].push(raw.trim());
      }
    }
    return { counts, lines: findingLines };
  } catch {
    return null;
  }
}

// A heading's bare text, whether written as an ATX heading ("### Refuted")
// or a whole bold line ("**Refuted**"), stripped of its markdown markers
// and trailing colon; null when the line is neither (including a bold
// SPAN inside a list item, e.g. "- **P2** ...", which TOP_LEVEL_ITEM
// already recognizes as an item, not a heading).
function headingLabel(raw) {
  const atx = /^\s*#{1,6}\s+(.*)$/.exec(raw);
  if (atx) return atx[1].trim();
  if (TOP_LEVEL_ITEM.test(raw)) return null;
  const bold = /^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*:?\s*$/.exec(raw);
  return bold ? bold[1].trim() : null;
}

// A nested detail line (file/fix/evidence sub-bullets under a finding),
// indented two spaces or more, is never a finding of its own no matter
// what text it starts with.
function isSubBullet(raw) {
  return /^ {2,}(?:[-*+]|\d+[.)])\s/.test(raw);
}

// The simpler rule the review's own report needs, versus the critic-report
// parser above: a finding is a top-level line (heading, item, or table row,
// never a sub-bullet) whose own text leads with a P0-P3 tag, same shape as
// the critic parser's "tagged" lines, but without its Severity-field shape,
// which the review's report does not use. The group-heading shape (a bare
// "**P1**" label with untagged items under it) IS used by the review's
// report, but is handled by the caller, verifiedFindingsDetail, not here.
// Returns the severity ("P0".."P3") when `raw` is such a line, else null.
function topLevelFindingSeverity(raw) {
  if (isSubBullet(raw) || !STRUCTURAL.test(raw)) return null;
  return lineSeverity(raw);
}

// The severity a line leads with (or a bracketed tag in it), else null.
function lineSeverity(raw) {
  const line = stripDecoration(raw);
  const lead = LEADING_TAG.exec(line);
  if (lead) return NOT_A_FINDING.test(line.slice(lead[0].length)) ? null : lead[1].toUpperCase();
  const bracket = BRACKET_TAG.exec(line);
  return bracket ? bracket[1].toUpperCase() : null;
}

function headingLevel(raw) {
  const match = /^\s*(#+)\s/.exec(raw);
  return match ? match[1].length : 0;
}

// Group labels only come as headings, bold lines, or lines ending in ":".
function isGroupLine(raw, isItem) {
  if (isItem) return false;
  return HEADING.test(raw) || /^\s*(\*\*|__).*(\*\*|__)\s*:?\s*$/.test(raw) || /:\s*$/.test(raw);
}

function stripDecoration(line) {
  let rest = line;
  for (let previous = null; previous !== rest; ) {
    previous = rest;
    rest = rest.replace(DECORATION, "");
  }
  return rest;
}

function emptyCounts() {
  return { P0: 0, P1: 0, P2: 0, P3: 0 };
}

function emptyLines() {
  return { P0: [], P1: [], P2: [], P3: [] };
}

function sumCounts(counts) {
  return SEVERITIES.reduce((sum, severity) => sum + counts[severity], 0);
}

// ---------------------------------------------------------------- sidebar formatting

/**
 * Compact elapsed time for the sidebar's review row: "42s" under a minute,
 * "1m42" under an hour, "1h05" beyond that.
 */
export function formatCompactElapsed(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}`;
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}`;
  return `${seconds}s`;
}

/**
 * Compact token count for a critic row's right edge: "12k" at or above a
 * thousand, the bare digits below it, null when there is nothing to show.
 */
export function formatTokenCount(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 1000) return String(Math.round(n));
  return `${Math.round(n / 1000)}k`;
}

/**
 * One entry per severity, in a fixed P0-P3 order, for the sidebar's
 * constant-position severity run: a counted label ("2 P3") where the count
 * is positive, a zero marker ("\u00b7") the caller renders faint otherwise.
 */
export function severityTokens(counts) {
  return SEVERITIES.map((severity) => {
    const count = counts?.[severity] ?? 0;
    return { severity, count, label: count > 0 ? `${count} ${severity}` : "\u00b7" };
  });
}

// index.js AGENT_DEFINITIONS, "-critic" suffix already dropped by the
// caller, mapped to the short label the sidebar row shows.
const CRITIC_LABELS = {
  "adversarial-risk": "risk",
  "design-principles": "design",
  "security-checklist": "security",
  "ai-slop": "slop",
};

// Long enough that none of the four known critics above ever need it.
const CRITIC_LABEL_MAX = 12;

/**
 * Maps a critic's agent id to the sidebar row's short label. The four known
 * critics get fixed short names, so their row width never depends on their
 * (much longer) real id. Anything else, such as an ad hoc verification
 * subagent the review spawns outside the four critics, keeps its own id
 * unless that would not fit the row, in which case it is cut from the END
 * and marked with an ellipsis, never from the middle, so the start of the
 * name, the part most likely to say what it is, survives.
 */
export function criticLabel(name) {
  const mapped = CRITIC_LABELS[name];
  if (mapped) return mapped;
  const label = String(name ?? "");
  if (label.length <= CRITIC_LABEL_MAX) return label;
  return `${label.slice(0, CRITIC_LABEL_MAX - 1)}\u2026`;
}
