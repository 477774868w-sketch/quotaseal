// quotaseal-ignore-file: this file builds fake keys and wrong configurations on purpose.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { GITHUB_REPO, MCP_URL, SITE_URL } from "../src/config.js";
import { MODELS, findModel } from "../src/pricing.js";
import { score } from "../src/report.js";
import { publishedPorts, scanFiles } from "../src/scan.js";
import { InputError, auditUsage } from "../src/usage.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = path.join(ROOT, "bin", "quotaseal.mjs");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");

const folders = [];
after(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** Creates a temporary folder from { "path/to/file": "content" }. */
function project(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "quotaseal-"));
  folders.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function cli(args, { cwd = ROOT, node = [], env = {} } = {}) {
  const run = spawnSync(process.execPath, [...node, BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "", ...env } });
  return { code: run.status, out: run.stdout, err: run.stderr };
}
const json = (args, options) => JSON.parse(cli([...args, "--json"], options).out);
const scan = (kind, text, name = "file", status = "tracked") => scanFiles([{ path: name, kind, text, status }]).findings;
const rules = (findings) => findings.map((f) => f.rule).sort();

/** Random-looking but fixed characters. Assembled at run time, so no key-shaped string sits in the repository. */
const random = (length, alphabet = "aZ3kQ9xLm2Pw7TcR5vYb8NdH1sGf4JuE6") => Array.from({ length }, (_, i) => alphabet[(i * 7 + (i >> 3) * 5 + length) % alphabet.length]).join("");
const join = (...parts) => parts.join("");

/** Minimal .git/index listing the given paths, so that "committed" can be tested without the git binary. */
function gitIndex(paths) {
  const header = Buffer.alloc(12);
  header.write("DIRC");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(paths.length, 8);
  return Buffer.concat([header, ...paths.map((name) => {
    const entry = Buffer.alloc((62 + name.length + 8) & ~7);
    entry.writeUInt16BE(name.length, 60);
    entry.write(name, 62);
    return entry;
  })]);
}

describe("config scan", () => {
  it("grades a clear-text key by what git knows about the file", () => {
    const key = `OPENAI_API_KEY=${join("sk", "-proj-", random(40))}\n`;
    const dir = project({ ".git/HEAD": "ref: refs/heads/main\n", ".gitignore": ".env.local\n", ".env": key, ".env.local": key, ".env.production": key });
    writeFileSync(path.join(dir, ".git", "index"), gitIndex([".env", ".gitignore"]));
    const found = Object.fromEntries(json(["--dir", dir]).config.findings.filter((f) => f.rule === "clear-text-secret").map((f) => [f.file, f.severity]));
    assert.deepEqual(found, { ".env": "critical", ".env.production": "high", ".env.local": "low" });
  });

  it("does not mistake placeholders, references and public values for secrets", () => {
    const env = ["OPENAI_API_KEY=your-api-key-here", "ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}", "GITHUB_TOKEN=", "MAX_TOKENS=4096", `STRIPE_PUBLISHABLE_KEY=${join("pk", "_live_", random(24))}`,
      "NEXT_PUBLIC_API_KEY=a1b2c3d4e5f6", "DB_PASSWORD=postgres", "SECRET_KEY=changeme-please", `GOOGLE_API_KEY=${join("AI", "za", "x".repeat(35))}`, "TOKEN_URL=https://example.com/token"].join("\n");
    assert.deepEqual(rules(scan("env", env)), ["no-budget-cap"]);
    assert.deepEqual(scan("litellm", "model_list:\n  - litellm_params:\n      api_key: os.environ/OPENAI_API_KEY\n      max_budget: 5\n"), []);
    assert.deepEqual(scan("code", 'const token = "next_page_token_value_1";\nconst API_KEY = process.env.API_KEY;\n'), []);
  });

  it("reads secrets hidden in compose files, MCP configs and connection strings", () => {
    const secret = random(24);
    assert.deepEqual(rules(scan("compose", `services:\n  db:\n    environment:\n      - "POSTGRES_PASSWORD=${secret}"\n      ADMIN_TOKEN: ${secret}\n`)), ["clear-text-secret", "clear-text-secret"]);
    assert.deepEqual(rules(scan("mcp", JSON.stringify({ mcpServers: { a: { headers: { Authorization: `Bearer ${secret}` } }, b: { args: ["-y", "server", "--api-key", secret] } } }))), ["clear-text-secret", "clear-text-secret"]);
    assert.match(scan("env", `DATABASE_URL=postgres://app:${secret}@db.example.net/app`)[0].title, /^Connection string password/);
  });

  it("finds admin ports open on every interface, Docker's default included", () => {
    const compose = `services:
  n8n:
    ports:
      - "5678:5678"
      - "127.0.0.1:5432:5432"
      - "\${BIND:-127.0.0.1}:6379:6379"
      - "80:80"
      - target: 11434
        published: 11434
      - target: 27017
        published: 27017
        host_ip: 127.0.0.1
    expose:
      - "9200"
  docker:
    ports: ["0.0.0.0:2375:2375", "0.0.0.0:3001:3001"]
`;
    assert.equal(publishedPorts(compose).length, 8);
    assert.deepEqual(scan("compose", compose).map((f) => [f.line, f.severity, f.title.split(" ")[0]]), [[4, "high", "n8n"], [8, "high", "Ollama"], [16, "critical", "Docker"], [16, "medium", "Container"]]);
    assert.deepEqual(rules(scan("mcp", '{"mcpServers":{"x":{"command":"x","args":["--host","0.0.0.0"]}}}')), ["exposed-port"]);
  });

  it("warns about Gemini 3.8 Flash wherever it is named, and only that model", () => {
    const [finding] = scan("code", 'const a = "gemini-3.8-flash";\nconst b = "models/gemini-3.8-flash-001";\n', "llm.ts");
    assert.equal(finding.rule, "gemini-3.8-flash-price");
    assert.match(finding.title, /2027-01-01, 2 references/);
    assert.match(finding.fix, /\$0\.75\/\$3\.75 becomes \$1\.50\/\$7\.50/);
    assert.deepEqual(scan("code", 'const a = "gemini-3.8-flash-lite";\n'), []);
  });

  it("asks for a hard budget cap, and a comment does not count as one", () => {
    const config = "model_list:\n  - litellm_params:\n      model: openai/gpt-6-luna\n";
    assert.deepEqual(rules(scan("litellm", `${config}# max_budget: 10\n`)), ["no-budget-cap"]);
    assert.deepEqual(scan("litellm", `${config}      max_budget: 10\n      budget_duration: 30d\n`), []);
    assert.deepEqual(rules(scan("code", 'import OpenAI from "openai";\n')), ["no-budget-cap"]);
    assert.deepEqual(scan("code", "import express from 'express';\nwhile (true) { }\n"), []);
  });

  it("spots endless agent loops and retried writes without idempotency", () => {
    const agent = (body) => `from anthropic import Anthropic\nMAX_BUDGET_USD = 5\n${body}`;
    assert.deepEqual(rules(scan("code", "from anthropic import Anthropic\nwhile True:\n    step()\n")), ["endless-agent-loop", "no-budget-cap"]);
    assert.deepEqual(scan("code", agent("while True:\n    step()\n")), []);
    assert.deepEqual(rules(scan("code", agent("for retry in range(3):\n    requests.post(url)\n"))), ["no-idempotency"]);
    assert.deepEqual(scan("code", agent('for retry in range(3):\n    requests.post(url, headers={"Idempotency-Key": key})\n')), []);
  });

  it("honours quotaseal-ignore, and says how many files were left out", () => {
    const line = `KEY = "${join("sk", "-ant-", random(40))}"`;
    const dir = project({ "a.py": `${line}  # quotaseal-ignore\n`, "b.py": `# quotaseal-ignore-file\n${line}\n`, "c.py": `${line}\n` });
    const { config } = json(["--dir", dir]);
    assert.deepEqual(config.findings.map((f) => f.file), ["c.py"]);
    assert.match(config.notes.join(), /1 file skipped by a quotaseal-ignore-file comment/);
  });

  it("skips dependencies and symbolic links, and gives no score when there is nothing to read", (t) => {
    const outside = project({ ".env": `API_KEY=${random(32)}\n` });
    const dir = project({ "node_modules/x/.env": `API_KEY=${random(32)}\n`, "notes.txt": "hello" });
    try { symlinkSync(path.join(outside, ".env"), path.join(dir, ".env")); } catch { t.diagnostic("symbolic links are not allowed on this machine"); }
    const report = json(["--dir", dir]);
    assert.equal(report.config.files_scanned, 0);
    assert.equal(report.score, null);
    assert.match(cli(["--dir", dir]).out, /Score n\/a: nothing to check/);
  });
});

describe("secret masking", () => {
  const keys = {
    "sk-ant-": [join("sk", "-ant-"), random(80)], "sk-or-v1-": [join("sk", "-or-v1-"), random(64, "0123456789abcdef")], "sk-proj-": [join("sk", "-proj-"), random(60)],
    "sk-": [join("sk", "-"), random(48)], AIza: [join("AI", "za"), random(35)], AKIA: [join("AK", "IA"), random(16, "ABCDEFGHIJKLMNOP234567QRSTUVWXYZ")],
    ghp_: [join("gh", "p_"), random(36)], github_pat_: [join("github", "_pat_"), random(60)], sk_live_: [join("sk", "_live_"), random(24)], whsec_: [join("wh", "sec_"), random(32)],
    "xoxb-": [join("xo", "xb-"), random(40, "0123456789abcdefghijkl")], "hooks.slack.com/": [join("hooks.slack", ".com/"), join("services", "/T0", random(8, "ABCDEFGH23456789"), "/B0", random(8, "ABCDEFGH23456789"), "/", random(24))],
    hf_: [join("hf", "_"), random(34)], gsk_: [join("gs", "k_"), random(52)], "xai-": [join("xa", "i-"), random(70)], sb_secret_: [join("sb", "_secret_"), random(31)], tg_live_: [join("tg", "_live_"), random(43)],
    telegram: ["", join("8123456789", ":A", "A", random(33))], "private key": ["", join("-----BEGIN ", "PRIVATE KEY-----\n", random(64))],
    "named variable": ["", random(30)],
  };

  it("recognizes every format and never prints a piece of the secret, in any output", () => {
    const samples = Object.entries(keys);
    const dir = project(Object.fromEntries(samples.map(([, [prefix, body]], i) => [`.env.${i}`, `SERVICE_TOKEN=${prefix}${body}\n`])));
    const { findings } = json(["--dir", dir]).config;
    for (const [name, [prefix]] of samples) {
      const found = findings.filter((f) => f.rule === "clear-text-secret" && f.file === `.env.${Object.keys(keys).indexOf(name)}`);
      assert.equal(found.length, 1, `${name} not found`);
      assert.ok(found[0].title.endsWith(`: ${prefix}•••`), `${name} is not masked as expected`);
    }
    for (const format of ["--json", "--markdown", "--no-color"]) {
      const { out, err } = cli(["--dir", dir, format]);
      for (const [name, [, body]] of samples) {
        const secret = body.replace("-----BEGIN PRIVATE KEY-----\n", "").replace("services/T0", "");
        for (let i = 0; i + 6 <= secret.length; i++) assert.ok(!(out + err).includes(secret.slice(i, i + 6)), `${name} leaks in ${format}`);
      }
    }
  });
});

describe("spend audit", () => {
  const HEADER = "timestamp,session_id,model,input_tokens,cached_input_tokens,output_tokens\n";
  const minute = (n) => new Date(Date.UTC(2026, 11, 16, 12, n)).toISOString();
  const spend = (model, input, output, { cached = 0, time = minute(0) } = {}) => auditUsage(`${HEADER}${time},s,${model},${input},${cached},${output}\n`).summary.spend_usd;
  const finding = (report, rule) => report.findings.find((f) => f.rule === rule);

  it("applies each provider's price, cliff and calendar", () => {
    const M = 1_000_000;
    assert.equal(spend("claude-haiku-5-5", 100_000, M), 0.51); // 0.01 + 0.50
    assert.equal(spend("claude-haiku-5-5", 100_001, M), 2.55); // whole request x5: 0.05 + 2.50
    assert.equal(spend("gpt-6-luna", 272_000, M), 0.53);
    assert.equal(spend("gpt-6-luna", 272_001, M), 0.80); // input x2, output 0.75
    assert.equal(spend("gpt-6.3-astra", 272_000, M), 42.18);
    assert.equal(spend("gpt-6.3-astra", 272_001, M), 64.35);
    assert.equal(spend("claude-sonnet-5.6", M, M), 12);
    assert.equal(spend("anthropic/claude-opus-5.6", M, M, { cached: M }), 20.2);
    assert.equal(spend("deepseek-flash", M, M, { time: "2026-12-16T12:00:00Z" }), 0.75);
    assert.equal(spend("deepseek-flash", M, M, { time: "2026-12-16T01:00:00Z" }), 1.5); // Wednesday, peak
    assert.equal(spend("deepseek-flash", M, M, { time: "2026-12-16T04:00:00Z" }), 0.75);
    assert.equal(spend("deepseek-flash", M, M, { time: "2026-12-19T02:00:00Z" }), 0.75); // Saturday
    assert.equal(spend("gemini-3.8-flash", M, M, { time: "2026-12-31T23:59:59Z" }), 4.5);
    assert.equal(spend("gemini-3.8-flash", M, M, { time: "2027-01-01T00:00:00Z" }), 9);
  });

  it("flags the 16th similar call, and counts only the calls after the 15th", () => {
    const loop = (n, step = 0) => auditUsage(HEADER + Array.from({ length: n }, (_, i) => `${minute(i)},s,claude-sonnet-5-6,${20_000 + i * step},0,${500 + (i % 3)}`).join("\n"));
    assert.equal(finding(loop(15), "runaway-loop"), undefined);
    // 16th call: 20,000 x $2 + 500 x $10 per million = $0.045, over one day, so $1.35 a month.
    assert.equal(finding(loop(16), "runaway-loop").monthly_usd, 1.35);
    assert.equal(finding(loop(20), "runaway-loop").monthly_usd, 6.75);
    assert.ok(finding(loop(20, 1_300), "runaway-loop"), "a prompt growing by the same step is a loop too");
  });

  it("leaves a long healthy conversation alone", () => {
    let prompt = 15_000;
    const rows = Array.from({ length: 60 }, (_, i) => {
      const output = 60 + ((i * 7919) % 900);
      const row = `${minute(i)},s,claude-sonnet-5-6,${prompt},0,${output}`;
      prompt += output + 100 + ((i * 104_729) % 3_400);
      return row;
    });
    assert.equal(finding(auditUsage(HEADER + rows.join("\n")), "runaway-loop"), undefined);
    const steady = Array.from({ length: 40 }, (_, i) => `${minute(i)},s,claude-sonnet-5-6,${20_000 + i * i * 200},0,300`);
    assert.equal(finding(auditUsage(HEADER + steady.join("\n")), "runaway-loop"), undefined, "answers of the same size are not enough");
  });

  it("measures the caching gap net of cache writes, and respects the cache lifetime", () => {
    const two = (gap, cached = 0) => auditUsage(`${HEADER}${minute(0)},s,claude-sonnet-5-6,100000,0,1\n${minute(gap)},s,claude-sonnet-5-6,120000,${cached},1\n`).summary.waste_breakdown_usd.prompt_cache_gap;
    // Paid: 220,000 x $2 = $0.44. Cached: write 100,000 x $2.50, read 100,000 x $0.10, 20,000 x $2 = $0.30. Gap $0.14 a day.
    assert.equal(two(4), 4.2);
    assert.equal(two(6), 0, "the five-minute cache has expired");
    assert.equal(two(4, 100_000), 0, "already cached");
  });

  it("never counts the same dollar twice", () => {
    // 20 identical Haiku calls above the cliff: $0.06 each instead of $0.012. Five are a loop, fifteen pay the surcharge.
    const both = auditUsage(HEADER + Array.from({ length: 20 }, (_, i) => `${minute(i * 9)},s,claude-haiku-5-5,120000,0,0`).join("\n")).summary;
    assert.equal(both.spend_usd, 1.2);
    assert.deepEqual(both.waste_breakdown_usd, { runaway_loops: 9, long_context_cliffs: 21.6, prompt_cache_gap: 0 });
    const { usage } = json(["--usage", "examples/sample-usage.csv"]);
    const parts = Object.values(usage.waste_breakdown_usd).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(parts - usage.monthly_waste_usd) < 0.02);
    assert.ok(usage.monthly_waste_usd > 0 && usage.monthly_waste_usd < usage.monthly_spend_usd);
  });

  it("reads provider payloads as they are, with cached tokens inside or apart from the prompt", () => {
    const usd = (records) => auditUsage(JSON.stringify(records)).summary.spend_usd;
    const M = 1_000_000;
    assert.equal(usd([{ model: "claude-opus-5-6", usage: { input_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: M, output_tokens: 0 } }]), 9.2);
    assert.equal(usd({ data: [{ model: "gpt-6-luna", usage: { prompt_tokens: 200_000, prompt_tokens_details: { cached_tokens: 200_000 }, completion_tokens: 2 * M } }] }), 1);
    assert.equal(usd([{ modelVersion: "gemini-3.8-flash", usageMetadata: { promptTokenCount: M, candidatesTokenCount: 0, thoughtsTokenCount: M }, timestamp: "2026-12-20T00:00:00Z" }]), 4.5);
    assert.equal(usd({ data: [{ start_time: 1_797_000_000, results: [{ model: "gpt-6-luna", input_tokens: M, output_tokens: 0, num_model_requests: 10, batch: true }] }] }), 0.05);
    const twice = ["", ""].map(() => JSON.stringify({ sessionId: "a", message: { id: "msg_1", model: "claude-opus-5-6", usage: { input_tokens: M, output_tokens: 0 } } })).join("\n");
    assert.equal(auditUsage(twice).summary.spend_usd, 4, "a response logged twice is billed once");
  });

  it("reports what it cannot price instead of guessing", () => {
    const { summary, notes } = auditUsage(`${HEADER}${minute(0)},s,my-local-model,1000,0,10\n${minute(1)},s,claude-haiku-5-5,abc,0,10\n${minute(2)},s,gpt-6-luna,1000000,0,0\n`);
    assert.equal(summary.calls, 1);
    assert.match(notes.join(), /1 row skipped/);
    assert.match(notes.join(), /`my-local-model` \(1 call\)/);
    const daily = auditUsage("date,model,input_tokens,output_tokens\n2026-12-16,claude-haiku-5-5,50000000,0\n");
    assert.equal(daily.summary.spend_usd, 5, "a daily total is not one 50M-token prompt");
    assert.equal(daily.findings.length, 0);
    for (const bad of ["", "hello", "{", "[]", "{}", "a,b\n1,2"]) assert.throws(() => auditUsage(bad), InputError);
  });
});

describe("command line", () => {
  const demo = cli(["--demo"]);

  it("--demo shows both reports in one command", () => {
    assert.equal(demo.code, 0);
    assert.equal(demo.err, "");
    for (const part of ["DEMO: fictional", "Score ", "/month", "OpenAI API key committed to git", "n8n port 5678", "near-identical", "272,000", "100,000", "Gemini 3.8 Flash from 2027-01-01", SITE_URL]) assert.ok(demo.out.includes(part), part);
    assert.ok(!demo.out.includes("\x1b["), "no colour codes when the output is not a terminal");
  });

  it("--markdown prints tables that hostile names cannot break", () => {
    const dir = project({ "usage.csv": `timestamp,session_id,model,input_tokens,cached_input_tokens,output_tokens\n${Array.from({ length: 20 }, (_, i) => `2026-12-16T12:${10 + i}:00Z,"x | \`@everyone\` \x1b[31m\n<img src=x>",claude-opus-5-6,50000,0,100`).join("\n")}\n` });
    const { out, code } = cli(["--usage", path.join(dir, "usage.csv"), "--markdown"]);
    assert.equal(code, 0);
    assert.match(out, /^### QuotaSeal: \d+\/100 \([A-E]\)$/m);
    const rows = out.split("\n").filter((l) => l.startsWith("|"));
    assert.ok(rows.length >= 3);
    for (const row of rows) assert.equal(row.split("|").length, 6, row);
    assert.ok(out.includes("`x ? ?@everyone? ?[31m?<img src=x>`"), "the session name stays inside a code span");
  });

  it("--json is valid, and carries no advertising", () => {
    const report = JSON.parse(cli(["--demo", "--json"]).out);
    assert.equal(report.monthly_waste_usd, report.usage.monthly_waste_usd);
    assert.ok(report.config.findings.length > 0 && report.usage.findings.length > 0);
    assert.ok(!JSON.stringify(report).includes(SITE_URL));
    assert.ok(!cli(["--demo", "--no-cta"]).out.includes(SITE_URL));
  });

  it("--fail-on sets the exit code, and bad input exits with 2 and a readable message", () => {
    assert.equal(cli(["--demo", "--fail-on", "critical"]).code, 1);
    assert.equal(cli(["--dir", "examples", "--fail-on", "low"]).code, 0);
    const high = project({ "docker-compose.yml": 'services:\n  n8n:\n    ports: ["5678:5678"]\n' });
    assert.deepEqual(["low", "medium", "high", "critical"].map((level) => cli([high, "--fail-on", level]).code), [1, 1, 1, 0]);
    for (const args of [["--nope"], ["--fail-on", "x"], ["--dir", "missing"], ["--usage", "missing.csv"], ["--usage", "src"], ["--days=-1"], ["--json", "--markdown"], ["a", "b"]]) {
      const { code, out, err } = cli(args);
      assert.equal(code, 2, args.join(" "));
      assert.equal(out, "");
      assert.match(err, /^quotaseal: .+\nRun with --help/);
    }
    assert.match(cli(["--help"]).out, /Usage/);
    assert.equal(cli(["--version"]).out.trim(), JSON.parse(read("package.json")).version);
  });

  it("scores from 100 down, and caps the score at 40 on a critical finding", () => {
    const f = (rule, severity) => ({ rule, severity });
    assert.equal(score([]), 100);
    assert.equal(score([f("a", "high")]), 85);
    assert.equal(score([f("a", "high"), f("a", "high")]), 79); // 100 x 0.85 x 0.925
    assert.equal(score([f("a", "critical")]), 40);
  });
});

describe("guarantees", () => {
  const TRAP = `data:text/javascript,${encodeURIComponent(`import net from "node:net"; import dgram from "node:dgram"; import dns from "node:dns";
    const deny = () => { process.stderr.write("NETWORK USED"); process.exit(99); };
    net.Socket.prototype.connect = deny; dgram.Socket.prototype.send = deny; dns.lookup = deny; globalThis.fetch = deny;`)}`;

  it("makes no network call", () => {
    const control = spawnSync(process.execPath, ["--import", TRAP, "-e", 'require("node:https").get("https://example.com")'], { encoding: "utf8" });
    assert.equal(control.status, 99, "the trap itself must work");
    for (const args of [["--demo"], ["--dir", "."], ["--usage", "examples/sample-usage.csv"]]) assert.equal(cli(args, { node: ["--import", TRAP] }).code, 0);
  });

  it("runs with read access only: no write, no child process", { skip: !process.allowedNodeEnvironmentFlags.has("--permission") }, () => {
    const { code, out, err } = cli(["--dir", ".", "--usage", "examples/sample-usage.csv"], { node: ["--permission", "--allow-fs-read=*", "--no-warnings"] });
    assert.equal(code, 0, err);
    assert.match(out, /Score/);
  });

  it("ships without dependencies, network modules or write calls", () => {
    const pkg = JSON.parse(read("package.json"));
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies", "bundledDependencies"]) assert.equal(pkg[field], undefined, field);
    const shipped = ["bin", "src"].flatMap((dir) => readdirSync(path.join(ROOT, dir)).map((file) => `${dir}/${file}`));
    for (const file of shipped) assert.doesNotMatch(read(file), /fetch\(|node:(?:http|https|http2|net|tls|dgram|dns|child_process|worker_threads)|writeFile|appendFile|\bfrom "(?!node:|\.)/, file);
  });

  it("passes its own check", () => {
    const { findings } = json(["--dir", "."]).config;
    assert.deepEqual(findings.filter((f) => ["critical", "high"].includes(f.severity)), []);
  });
});

describe("published files agree with the code", () => {
  const readme = read("README.md").replaceAll("\r\n", "\n");
  const manifest = JSON.parse(read("server.json"));

  it("every link comes from src/config.js (run `npm run sync` if this fails)", () => {
    assert.equal(manifest.websiteUrl, SITE_URL);
    assert.equal(manifest.remotes[0].url, MCP_URL);
    assert.equal(manifest.repository.url, `https://github.com/${GITHUB_REPO}`);
    assert.equal(manifest.name, `io.github.${GITHUB_REPO}`);
    assert.equal(JSON.parse(read("package.json")).homepage, SITE_URL);
    assert.ok(read("package.json").includes(`github.com/${GITHUB_REPO}.git`));
    assert.ok(readme.includes(`uses: ${GITHUB_REPO}@v1`));
    const cursor = /cursor\.com\/en\/install-mcp\?name=quotaseal&config=([^)]+)\)/.exec(readme)[1];
    assert.deepEqual(JSON.parse(Buffer.from(decodeURIComponent(cursor), "base64")), { url: MCP_URL, headers: { Authorization: "Bearer ${env:QUOTASEAL_API_KEY}" } });
    for (const file of ["README.md", "LISTINGS.md", "skills/quotaseal/SKILL.md"].filter((f) => existsSync(path.join(ROOT, f)))) {
      const strangers = read(file).match(/https:\/\/[a-z0-9.-]+\.workers\.dev[^\s"')`,]*/g)?.filter((url) => ![SITE_URL, MCP_URL].includes(url)) ?? [];
      assert.deepEqual(strangers, [], file);
    }
  });

  it("server.json follows the MCP Registry schema of 2025-12-11", () => {
    assert.equal(manifest.$schema, "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
    assert.match(manifest.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    assert.ok(manifest.description.length <= 100 && manifest.title.length <= 100);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    const [remote] = manifest.remotes;
    assert.equal(remote.type, "streamable-http");
    assert.deepEqual(remote.headers.map((h) => [h.name, h.isRequired, h.isSecret]), [["Authorization", true, true]]);
    for (const [, name] of remote.headers[0].value.matchAll(/\{(\w+)\}/g)) assert.ok(remote.headers[0].variables[name], name);
  });

  it("the README shows real output and current prices", () => {
    const output = cli(["--demo"]).out.split("\n");
    const excerpt = /```text\n([\s\S]*?)```/.exec(readme)[1].split("\n").filter((l) => l.trim() !== "" && l.trim() !== "...");
    assert.ok(excerpt.length > 15);
    for (const line of excerpt) assert.ok(output.includes(line), `not in the demo output: ${line}`);
    const cell = (n) => `$${n.toFixed(n * 100 === Math.round(n * 100) ? 2 : 3)}`;
    for (const m of MODELS) {
      const row = readme.split("\n").find((l) => l.startsWith(`| [${m.id}](${m.source})`));
      assert.ok(row, m.id);
      assert.deepEqual(row.split("|").slice(2, 5).map((c) => c.trim()), [m.rates.input, m.rates.output, m.rates.cacheRead].map(cell), m.id);
      const second = m.long?.rates ?? m.next?.rates;
      if (second) assert.ok(row.includes(`${cell(second.input)} and ${cell(second.output)}`), m.id);
      assert.equal(findModel(m.id), m);
    }
  });
});
