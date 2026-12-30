// quotaseal-ignore-file: this file builds wrong configurations on purpose.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const COMPOSE = 'services:\n  n8n:\n    ports:\n      - "5678:5678"\n';

/** Stand-in for the GitHub API: stores comments, records calls, and can refuse to write. */
const api = { comments: [], calls: [], readOnly: false };
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const { pathname, searchParams } = new URL(request.url, "http://localhost");
    const answer = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    api.calls.push(`${request.method} ${pathname}`);
    if (request.headers.authorization !== "Bearer test-token") return answer(401, {});
    if (pathname === "/user") return answer(403, {});
    if (request.method === "GET") return answer(200, api.comments.slice((searchParams.get("page") - 1) * 100, searchParams.get("page") * 100));
    if (api.readOnly) return answer(403, {});
    if (request.method === "POST") { api.comments.push({ id: api.comments.length + 1, user: { type: "Bot", login: "github-actions[bot]" }, body: JSON.parse(body).body }); return answer(201, {}); }
    const comment = api.comments.find((c) => pathname === `/repos/acme/app/issues/comments/${c.id}`);
    comment.body = JSON.parse(body).body;
    answer(200, comment);
  });
});

describe("GitHub Action", () => {
  let dir;
  before(() => new Promise((ready) => { server.listen(0, "127.0.0.1", ready); }));
  after(() => server.close());
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "quotaseal-action-"));
    Object.assign(api, { comments: [], calls: [], readOnly: false });
    writeFileSync(path.join(dir, "docker-compose.yml"), COMPOSE);
    for (const name of ["summary.md", "output.txt"]) writeFileSync(path.join(dir, name), "");
    writeFileSync(path.join(dir, "event.json"), JSON.stringify({ pull_request: { number: 7 } }));
  });

  const run = (inputs = {}) => new Promise((done) => {
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_WORKSPACE: dir, GITHUB_REPOSITORY: "acme/app", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_EVENT_PATH: path.join(dir, "event.json"), GITHUB_STEP_SUMMARY: path.join(dir, "summary.md"), GITHUB_OUTPUT: path.join(dir, "output.txt"), "INPUT_GITHUB-TOKEN": "test-token",
    };
    for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
    const child = spawn(process.execPath, [path.join(ROOT, "action", "index.mjs")], { env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.on("close", (code) => done({ code, out }));
  });
  const writes = () => api.calls.filter((c) => !c.startsWith("GET"));

  it("creates one comment, leaves it alone when nothing changed, then edits it", async () => {
    assert.match((await run()).out, /comment: created/);
    assert.match(api.comments[0].body, /^<!-- quotaseal \. -->\n### QuotaSeal: 85\/100 \(B\)/);
    assert.match(api.comments[0].body, /\| High \| `docker-compose\.yml:4` \| n8n port `5678`/);
    assert.match((await run()).out, /already up to date/);
    assert.equal(writes().length, 1);
    writeFileSync(path.join(dir, "docker-compose.yml"), COMPOSE.replace("5678:", "127.0.0.1:5678:"));
    assert.match((await run()).out, /comment: updated/);
    assert.equal(api.comments.length, 1);
    assert.match(api.comments[0].body, /100\/100/);
  });

  it("finds its comment on a later page, and never takes over someone else's", async () => {
    api.comments = Array.from({ length: 130 }, (_, i) => ({ id: i + 1, user: { type: "User", login: "dev" }, body: i === 3 ? "<!-- quotaseal . -->\nfake report, 100/100" : `comment ${i}` }));
    api.comments[120] = { id: 121, user: { type: "Bot", login: "github-actions[bot]" }, body: "<!-- quotaseal . -->\r\nold report" };
    assert.match((await run()).out, /comment: updated/);
    assert.equal(api.comments.length, 130);
    assert.match(api.comments[120].body, /85\/100/);
    assert.match(api.comments[3].body, /fake report/);
  });

  it("falls back to the job summary when the token is read-only, as on forks", async () => {
    api.readOnly = true;
    const { code, out } = await run();
    assert.equal(code, 0);
    assert.match(out, /^::warning::Comment not posted: this token cannot write/m);
    assert.match(readFileSync(path.join(dir, "summary.md"), "utf8"), /QuotaSeal: 85\/100/);
    assert.equal(readFileSync(path.join(dir, "output.txt"), "utf8"), "score=85\nfindings=1\n");
  });

  it("obeys fail-on and comment, and rejects unknown values", async () => {
    assert.equal((await run({ "fail-on": "critical", comment: "never" })).code, 0);
    assert.equal(api.calls.length, 0);
    const failed = await run({ "fail-on": "high", comment: "never" });
    assert.equal(failed.code, 1);
    assert.match(failed.out, /^::error::1 finding/m);
    assert.match((await run({ "fail-on": "hihg" })).out, /::error::Input "fail-on" accepts never, critical, high, medium, low/);
    writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
    assert.match((await run({ comment: "on-findings" })).out, /nothing to report/);
    assert.equal(writes().length, 0);
  });

  it("stays silent outside pull requests, and when there is nothing to check", async () => {
    writeFileSync(path.join(dir, "event.json"), JSON.stringify({ ref: "refs/heads/main" }));
    assert.match((await run()).out, /not a pull request/);
    writeFileSync(path.join(dir, "event.json"), JSON.stringify({ pull_request: { number: 7 } }));
    rmSync(path.join(dir, "docker-compose.yml"));
    assert.match((await run()).out, /nothing to report/);
    assert.equal(writes().length, 0);
  });

  it("declares in action.yml exactly the inputs the script reads", () => {
    const yaml = readFileSync(path.join(ROOT, "action.yml"), "utf8");
    const script = readFileSync(path.join(ROOT, "action", "index.mjs"), "utf8");
    const declared = [.../^inputs:\n([\s\S]*?)^\S/m.exec(yaml)[1].matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]).sort();
    const used = [...new Set([...script.matchAll(/(?:input|choice)\("([\w-]+)"/g)].map((m) => m[1]))].sort();
    assert.deepEqual(used, declared);
    assert.match(yaml, /using: node24\n {2}main: action\/index\.mjs/);
  });
});
