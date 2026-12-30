// GitHub Action entry point. The scan itself is local. This is the only file of the repository that uses
// the network, for one purpose: writing the pull request comment through the GitHub API.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { InputError, check } from "../src/check.js";
import { SEVERITIES, countFindings, toMarkdown } from "../src/report.js";

const { env } = process;
const API = env.GITHUB_API_URL ?? "https://api.github.com";
const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
const append = (file, text) => { if (file) appendFileSync(file, text); };
/** Workflow commands are plain text on stdout: escaped, so that a file name cannot forge one. */
const say = (level, text) => process.stdout.write(`::${level}::${text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}\n`);

function choice(name, allowed, fallback) {
  const value = input(name) || fallback;
  if (!allowed.includes(value)) throw new InputError(`Input "${name}" accepts ${allowed.join(", ")}, not "${value}".`);
  return value;
}

async function github(method, route, body) {
  const response = await fetch(`${API}${route}`, {
    method,
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${input("github-token")}`, "content-type": "application/json", "user-agent": "quotaseal" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw Object.assign(new Error(`GitHub answered HTTP ${response.status}`), { status: response.status });
  return response.json();
}

const sameText = (text) => String(text).replaceAll("\r\n", "\n").trim();

/** Finds the comment written by an earlier run. Anyone can paste the marker, so the author is checked too. */
async function findComment(issue, marker) {
  for (let page = 1; page <= 50; page++) {
    const batch = await github("GET", `${issue}/comments?per_page=100&page=${page}`);
    const marked = batch.filter((c) => sameText(c.body).startsWith(marker));
    const byBot = marked.find((c) => c.user?.type === "Bot");
    if (byBot) return byBot;
    if (marked.length > 0) { // a personal access token writes under its owner's name
      const me = await github("GET", "/user").catch(() => null);
      const mine = marked.find((c) => me !== null && c.user?.login === me.login);
      if (mine) return mine;
    }
    if (batch.length < 100) break;
  }
  return null;
}

/** Keeps one comment per pull request and scanned folder: created once, then edited only when the report changes. */
async function publish(marker, body, create) {
  const number = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request?.number;
  if (!Number.isInteger(number)) return "not a pull request";
  const issue = `/repos/${env.GITHUB_REPOSITORY}/issues/${number}`;
  const previous = await findComment(issue, marker);
  if (previous === null && !create) return "nothing to report";
  if (previous === null) { await github("POST", `${issue}/comments`, { body }); return "created"; }
  if (sameText(previous.body) === sameText(body)) return "already up to date";
  await github("PATCH", `/repos/${env.GITHUB_REPOSITORY}/issues/comments/${previous.id}`, { body });
  return "updated";
}

async function main() {
  const failOn = choice("fail-on", ["never", ...SEVERITIES], "never");
  const when = choice("comment", ["always", "on-findings", "never"], "always");
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
  const dir = input("dir") || ".";
  const usage = input("usage");
  const report = check({ dir: path.resolve(workspace, dir), usage: usage === "" ? null : path.resolve(workspace, usage) });
  const total = countFindings(report);
  const marker = `<!-- quotaseal ${encodeURIComponent(dir).replaceAll("-", "%2D")} -->`; // "--" is not allowed in an HTML comment
  const body = `${marker}\n${toMarkdown(report)}`;

  append(env.GITHUB_STEP_SUMMARY, body);
  append(env.GITHUB_OUTPUT, `score=${report.score ?? ""}\nfindings=${total}\n`);
  process.stdout.write(`Score: ${report.score ?? "nothing to check"}. Findings: ${total}.\n`);

  if (when !== "never" && env.GITHUB_EVENT_PATH) {
    try {
      const create = report.score !== null && (when === "always" || total > 0);
      process.stdout.write(`Pull request comment: ${await publish(marker, body, create)}.\n`);
    } catch (error) {
      // Pull requests from forks get a read-only token: the report stays available in the job summary.
      const reason = [403, 404].includes(error.status) ? "this token cannot write to the pull request. Add `pull-requests: write` to the job permissions (forks are always read-only)" : error.message;
      say("warning", `Comment not posted: ${reason}. The report is in the job summary.`);
    }
  }
  const findings = [...(report.config?.findings ?? []), ...(report.usage?.findings ?? [])];
  const blocking = failOn === "never" ? [] : findings.filter((f) => SEVERITIES.indexOf(f.severity) <= SEVERITIES.indexOf(failOn));
  if (blocking.length > 0) {
    say("error", `${blocking.length} finding(s) at severity "${failOn}" or above.`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  say("error", error instanceof InputError ? error.message : `Unexpected error: ${error.stack}`);
  process.exitCode = 1;
}
