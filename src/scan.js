// quotaseal-ignore-file: this file spells out the patterns it looks for.
//
// Config scan: reads local files, applies fixed rules, returns findings. No LLM, no network, no writes.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { openRepository } from "./git.js";
import { GEMINI, findModel } from "./pricing.js";
import { code as quoted, plural } from "./text.js";

const MAX_FILES = 20_000;
const MAX_CODE_BYTES = 500_000;
const MAX_CONFIG_BYTES = 2_000_000;
const MAX_SECRETS_PER_FILE = 50;
const SKIPPED_FOLDERS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", "coverage", "vendor", "site-packages",
  ".next", ".nuxt", ".turbo", ".cache", ".venv", "venv", "__pycache__", ".wrangler", ".terraform",
]);

function kindOf(name) {
  if (/^\.env/i.test(name)) return "env";
  if (/^(?:docker-)?compose.*\.ya?ml$/i.test(name)) return "compose";
  if (/^(?:\.?mcp|mcp_config|claude_desktop_config|cline_mcp_settings)\.json$/i.test(name)) return "mcp";
  if (/^litellm.*\.ya?ml$/i.test(name)) return "litellm";
  if (/\.(?:[cm]?[jt]s|[jt]sx|py)$/i.test(name) && !/\.min\.js$|\.d\.[cm]?ts$/i.test(name)) return "code";
  return null;
}

/** Yields the files worth reading, one at a time. Symbolic links are never followed. `notes` receives what was skipped. */
export function* walkFiles(dir, notes = []) {
  const root = path.resolve(dir);
  const statusOf = openRepository(root);
  const byName = (a, b) => (a.name < b.name ? -1 : 1);
  const folders = [root];
  let seen = 0, tooLarge = 0, unreadable = 0, optedOut = 0;
  while (folders.length > 0 && seen < MAX_FILES) {
    const folder = folders.pop();
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }).sort(byName); } catch { unreadable++; continue; }
    if (entries.some((e) => e.name === "pyvenv.cfg")) continue; // a Python virtual environment, whatever its name
    for (const e of entries.toReversed()) if (e.isDirectory() && !SKIPPED_FOLDERS.has(e.name)) folders.push(path.join(folder, e.name));
    for (const entry of entries) {
      const kind = entry.isFile() ? kindOf(entry.name) : null;
      if (kind === null) continue;
      const file = path.join(folder, entry.name);
      let text;
      try {
        if (statSync(file).size > (kind === "code" ? MAX_CODE_BYTES : MAX_CONFIG_BYTES)) { tooLarge++; continue; }
        text = readFileSync(file, "utf8");
      } catch { unreadable++; continue; }
      if (text.includes("\0")) { unreadable++; continue; } // binary, or not UTF-8
      if (text.slice(0, 500).includes("quotaseal-ignore-file")) { optedOut++; continue; }
      seen++;
      yield {
        path: path.relative(root, file).split(path.sep).join("/"), kind, text,
        get status() { return statusOf ? statusOf(file) : "no-git"; },
      };
    }
  }
  if (folders.length > 0) notes.push(`Stopped after ${MAX_FILES} files. Point --dir at a smaller folder to cover the rest.`);
  if (tooLarge > 0) notes.push(`${plural(tooLarge, "file")} skipped: too large.`);
  if (unreadable > 0) notes.push(`${plural(unreadable, "path")} skipped: not readable as text.`);
  if (optedOut > 0) notes.push(`${plural(optedOut, "file")} skipped by a quotaseal-ignore-file comment.`);
}

// ───────────────────────────── Secrets ─────────────────────────────

const PROVIDER_KEYS = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenRouter API key", /sk-or-v\d-[A-Za-z0-9]{32,}/],
  ["OpenAI API key", /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/],
  ["LLM provider API key", /sk-[A-Za-z0-9]{32,}/],
  ["Google API key", /AIza[A-Za-z0-9_-]{35}/],
  ["AWS access key", /AKIA[A-Z0-9]{16}/],
  ["GitHub token", /github_pat_[A-Za-z0-9_]{40,}|gh[pousr]_[A-Za-z0-9]{36,}/],
  ["Stripe live key", /[sr]k_live_[A-Za-z0-9]{16,}/],
  ["Stripe webhook secret", /whsec_[A-Za-z0-9+/=]{24,}/],
  ["Slack token", /xox[abeoprs]-[A-Za-z0-9-]{20,}/],
  ["Slack webhook", /hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/],
  ["Telegram bot token", /\d{8,10}:AA[A-Za-z0-9_-]{33}/],
  ["Hugging Face token", /hf_[A-Za-z0-9]{30,}/],
  ["Groq API key", /gsk_[A-Za-z0-9]{40,}/],
  ["xAI API key", /xai-[A-Za-z0-9]{60,}/],
  ["Supabase secret key", /sb_secret_[A-Za-z0-9_-]{20,}/],
  ["QuotaSeal API key", /tg_live_[A-Za-z0-9_-]{43}/],
  ["Private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:\\n|\s)+[A-Za-z0-9+/=]{40,}/],
].map(([label, pattern]) => [label, new RegExp(`(?<![A-Za-z0-9_-])(?:${pattern.source})`, "g")]);

/** Cheap test that spares most files the patterns above. */
const MAY_HOLD_KEY = /sk-|AIza|AKIA|github_pat_|gh[pousr]_|k_live_|whsec_|xox|hooks\.slack|:AA|hf_|gsk_|xai-|sb_secret_|tg_live_|PRIVATE KEY|eyJ/;

/** The only part of a secret a report may show: the vendor prefix, which is public and the same for everyone. */
const VENDOR_PREFIX = /^(?:sk-(?:ant|proj|svcacct|admin|or-v\d)-|sk-|AIza|AKIA|github_pat_|gh[pousr]_|[sr]k_live_|whsec_|xox[abeoprs]-|hooks\.slack\.com\/|hf_|gsk_|xai-|sb_secret_|tg_live_)/;

const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g;
const URL_PASSWORD = /[a-z][a-z0-9+.-]{1,20}:\/\/[^/\s:@"']{1,100}:([^@\s/"']{8,200})@/gi;
const SECRET_NAME = /(?:password|passwd|secret|token|credentials?|(?:api|access|private|master|signing|encryption|auth|service_?role)[_-]?key)$/i;
const PUBLIC_NAME = /public|publishable|anon/i;
const PLACEHOLDER = /^[<$%{[]|\$\{|\{\{|os\.environ|process\.env|secrets?[.:/]|your|example|placeholder|change[_-]?me|replace|dummy|fake|anything|not[_-]needed|redacted|xxxx|\.\.\.|…|\*\*\*|(.)\1{7,}/i;
const HARMLESS = /^(?:\d+|true|false|null|none|https?:\/\/.*|\/.*|[*&][a-z_][\w-]*|admin|root|password|postgres|guest|user|test|secret|minioadmin|123456\w*)$/i;
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
/** A lowercase word is a default or a placeholder far more often than a real secret. */
const looksRandom = (value) => value.length >= 20 || /\d/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value));

/** Secrets of one file: [{ index, label, shown }]. `shown` never contains any part of the secret. */
function findSecrets({ kind, path: name, text }) {
  const found = [];
  const push = (index, value, label) => {
    const end = index + value.length;
    if (found.length >= MAX_SECRETS_PER_FILE || found.some((s) => index < s.end && end > s.index)) return;
    found.push({ index, end, label, shown: `${VENDOR_PREFIX.exec(value)?.[0] ?? ""}•••` });
  };
  for (const [label, pattern] of MAY_HOLD_KEY.test(text) ? PROVIDER_KEYS : []) {
    for (const m of text.matchAll(pattern)) {
      if (!PLACEHOLDER.test(m[0]) && new Set(m[0].replace(VENDOR_PREFIX, "")).size >= 8) push(m.index, m[0], label);
    }
  }
  for (const m of text.matchAll(JWT)) {
    try {
      if (JSON.parse(Buffer.from(m[1], "base64url")).role === "service_role") push(m.index, m[0], "Supabase service_role key");
    } catch { /* not a JWT */ }
  }
  // Elsewhere, only known key formats are reported: variable names alone are too noisy in code and templates.
  if (kind === "code" || /example|sample|template|\.dist$/i.test(name)) return found;

  const named = (index, key, raw) => {
    const value = raw.replace(/^Bearer\s+/i, "");
    if (value.length < 8 || /\s/.test(value) || PUBLIC_NAME.test(key) || PLACEHOLDER.test(value) || HARMLESS.test(value)) return;
    if (!CONSTANT_NAME.test(value) && looksRandom(value)) push(index + raw.length - value.length, value, `Value of ${quoted(key)}`);
  };
  if (kind === "mcp") {
    for (const m of text.matchAll(/"([^"\\\n]{1,80})"\s*:\s*"([^"\\\n]{8,1000})"/g)) {
      if (SECRET_NAME.test(m[1]) || /^(?:authorization|x-api-key)$/i.test(m[1])) named(m.index + m[0].length - 1 - m[2].length, m[1], m[2]);
    }
    for (const m of text.matchAll(/"--?([a-z-]{0,40}(?:api-?key|token|secret|password))(?:=|"\s*,\s*")([^"\\\n]{8,1000})"/gi)) {
      named(m.index + m[0].length - 1 - m[2].length, `--${m[1]}`, m[2]);
    }
  } else {
    for (const m of text.matchAll(/^[ \t]*(?:-[ \t]+)?(?:export[ \t]+)?["']?([A-Za-z0-9_.-]{1,80})["']?[ \t]*[:=][ \t]*["']?([^\s"'#][^\s"']{7,999})["']?[ \t]*(?:#.*)?$/gm)) {
      if (SECRET_NAME.test(m[1])) named(m.index + m[0].lastIndexOf(m[2]), m[1], m[2]);
    }
  }
  for (const m of text.matchAll(URL_PASSWORD)) {
    if (!PLACEHOLDER.test(m[1]) && !HARMLESS.test(m[1])) push(m.index + m[0].length - 1 - m[1].length, m[1], "Connection string password");
  }
  return found.sort((a, b) => a.index - b.index);
}

/** How bad a clear-text secret is depends on where the file lives: [severity, end of the title, fix]. */
const SECRET_CONTEXT = {
  tracked: ["critical", "committed to git", "Revoke it now. Deleting the line is not enough: git history keeps it."],
  untracked: ["high", "in a file git does not ignore", "Add the file to .gitignore before your next commit."],
  "no-git": ["high", "in clear text", "Load it from the environment or from a secret manager."],
  ignored: ["low", "in clear text, ignored by git", "Safe from git, not from agents: any coding agent running in this folder can read it."],
};

// ───────────────────────────── Exposed ports ─────────────────────────────

/** Services that should never face the internet, by container port. */
const ADMIN_PORTS = {
  2375: ["Docker API", "critical"], 9222: ["Chrome DevTools", "critical"],
  2376: ["Docker API", "high"], 3306: ["MySQL", "high"], 4000: ["LiteLLM", "high"], 5432: ["PostgreSQL", "high"], 5601: ["Kibana", "high"],
  5678: ["n8n", "high"], 5900: ["VNC", "high"], 6274: ["MCP Inspector", "high"], 6277: ["MCP Inspector", "high"], 6333: ["Qdrant", "high"],
  6379: ["Redis", "high"], 8123: ["ClickHouse", "high"], 8888: ["Jupyter", "high"], 9000: ["Portainer or MinIO", "high"], 9200: ["Elasticsearch", "high"],
  9443: ["Portainer", "high"], 11434: ["Ollama", "high"], 15672: ["RabbitMQ", "high"], 27017: ["MongoDB", "high"],
  9090: ["Prometheus", "medium"],
};
const ANY_ADDRESS = /^(?:0\.0\.0\.0|\[?::\]?)$/;

/** Reads the `ports:` lists of a compose file, short and long syntax: [{ line, host, published, target }]. */
export function publishedPorts(text) {
  const ports = [];
  let list = null; // indentation of the current `ports:` key
  let long = null;
  const close = () => { if (long?.target && long.published) ports.push(long); long = null; };
  const short = (raw, line) => {
    const item = raw.trim().replace(/^["']|["']$/g, "").replace(/\$\{\w+:?-([^}]*)\}/g, "$1").replace(/\/(?:tcp|udp)$/i, "");
    const m = /^(?:(\[[0-9a-f:]*\]|[\w.-]*|\$\{?\w+\}?):)?(\d+(?:-\d+)?|\$\{?\w+\}?):(\d+)(?:-\d+)?$/i.exec(item);
    if (m) ports.push({ line, host: m[1] ?? "", published: m[2], target: m[3] });
  };
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trimEnd();
    if (line === "") return;
    const indent = line.length - line.trimStart().length;
    const key = /^\s*["']?ports["']?\s*:\s*(.*)$/.exec(line);
    if (key) {
      close();
      const inline = /^\[(.*)\]$/.exec(key[1]);
      if (inline) inline[1].split(",").forEach((item) => short(item, i + 1));
      list = key[1] === "" ? indent : null;
      return;
    }
    if (list === null) return;
    const isItem = /^\s*-\s/.test(line);
    if (indent < list || (indent === list && !isItem)) { close(); list = null; return; }
    if (isItem) close();
    const body = line.replace(/^\s*-\s+/, "").trim();
    const field = /^(target|published|host_ip|protocol|mode|name|app_protocol)\s*:\s*["']?([^"']*)["']?$/.exec(body);
    if (!field) { if (isItem) short(body, i + 1); return; }
    long ??= { line: i + 1, host: "", published: "", target: "" };
    if (field[1] === "host_ip") long.host = field[2];
    else if (field[1] === "target" || field[1] === "published") long[field[1]] = field[2];
  });
  close();
  return ports;
}

// ───────────────────────────── Agent guardrails ─────────────────────────────

const LLM_SDK = /(?:from|import|require\s*\()\s*["']?(?:openai|anthropic|litellm|langchain|langgraph|crewai|google\.gen(?:ai|erativeai)|google\s+import\s+genai|ai["']|@ai-sdk\/|@anthropic-ai\/|@google\/genai|@langchain\/|@openai\/)/;
const LLM_ENV = /^[ \t]*(?:export[ \t]+)?(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE_GENERATIVE_AI|DEEPSEEK|OPENROUTER|LITELLM_MASTER)[A-Z_]*KEY[ \t]*=/m;
const BUDGET = /max_?budget|budget_?(?:limit|usd|cap)|max_?(?:cost|spend)|(?:spend|cost)_?(?:limit|cap)|provider_budget/i;
const TURN_CAP = /max_?(?:iterations?|turns|steps|loops|rounds|attempts|tool_?calls)|recursion_?limit|stepCountIs|stopWhen/i;
const ENDLESS = /\bwhile\s*(?:\(\s*(?:true|1)\s*\)|(?:True|1)\s*:)|\bfor\s*\(\s*;\s*;\s*\)/;
const RETRIES = /\bretry\b|retries|tenacity|backoff/i;
const SIDE_EFFECT = /\b(?:requests|httpx|axios|session|client)\.(?:post|put|patch)\s*\(|method\s*:\s*["'](?:POST|PUT|PATCH)["']|stripe\.\w+(?:\.\w+)?\.create\s*\(/;
const IDEMPOTENT = /idempot|dedup|exactly_?once/i;
const LISTENS_ANYWHERE = { mcp: /0\.0\.0\.0/, env: /^[ \t]*(?:export[ \t]+)?(?=\w{0,60}(?:HOST|BIND|LISTEN|ADDRESS))\w{1,80}[ \t]*=[ \t]*["']?0\.0\.0\.0/ };

/** Blanks out comment-only lines: a cap that is only mentioned in a comment is not a cap. Line numbers are kept. */
const withoutComments = (text) => text.replace(/^[ \t]*(?:#|\/\/|\*|\/\*).*$/gm, "");
const usd = (rates) => `$${rates.input.toFixed(2)}/$${rates.output.toFixed(2)}`;
const GEMINI_CHANGE = `${usd(GEMINI.rates)} becomes ${usd(GEMINI.next.rates)}`;

/**
 * Applies every rule to `files`: walkFiles() on disk, or plain { path, kind, text, status } objects.
 * Returns { findings, scanned }.
 */
export function scanFiles(files) {
  const findings = [];
  let scanned = 0, hasBudget = false, isIdempotent = false;
  let proxy = null, consumer = null, writer = null; // first file concerned by each project-wide rule
  const add = (severity, rule, file, line, title, fix) => findings.push({ rule, severity, file, line, title, fix });

  for (const file of files) {
    scanned++;
    const text = file.text.includes("\r") ? file.text.replace(/\r\n?/g, "\n") : file.text;
    const lines = text.split("\n");
    const code = withoutComments(text);
    const muted = (line) => lines[line - 1]?.includes("quotaseal-ignore") ?? false;
    const lineOf = (index) => { let n = 1; for (let i = text.indexOf("\n"); i >= 0 && i < index; i = text.indexOf("\n", i + 1)) n++; return n; };
    const lineMatching = (pattern) => code.split("\n").findIndex((l) => pattern.test(l) && !l.includes("quotaseal-ignore")) + 1;

    for (const secret of findSecrets({ ...file, status: undefined, text })) {
      const line = lineOf(secret.index);
      if (muted(line)) continue;
      const [severity, where, fix] = SECRET_CONTEXT[file.status];
      add(severity, "clear-text-secret", file.path, line, `${secret.label} ${where}: ${secret.shown}`, fix);
    }

    const references = !/gemini-3[.-]8-flash/i.test(text) ? [] : lines.flatMap((l, i) => ((l.match(/gemini-3[.-]8-flash[\w.-]*/gi) ?? []).some((name) => findModel(name) === GEMINI) && !muted(i + 1) ? [i + 1] : []));
    if (references.length > 0) {
      add("high", "gemini-3.8-flash-price", file.path, references[0],
        `Gemini 3.8 Flash price doubles on ${GEMINI.next.from}${references.length > 1 ? `, ${references.length} references` : ""}`,
        `${GEMINI_CHANGE} per 1M tokens. Test a cheaper model on your own evals.`);
    }

    if (file.kind === "compose") {
      for (const port of publishedPorts(text)) {
        const everywhere = port.host === "" || ANY_ADDRESS.test(port.host); // Docker's default is 0.0.0.0
        const [service, severity] = ADMIN_PORTS[port.target] ?? (port.host !== "" && !/^(?:80|443)$/.test(port.target) ? ["Container", "medium"] : []);
        if (!everywhere || !service || muted(port.line)) continue;
        add(severity, "exposed-port", file.path, port.line, `${service} port ${quoted(port.published)} is open on every network interface`,
          `Publish it as ${quoted(`127.0.0.1:${port.published}:${port.target}`)} and reach it through a VPN or an SSH tunnel.`);
      }
    }
    const open = LISTENS_ANYWHERE[file.kind] ? lineMatching(LISTENS_ANYWHERE[file.kind]) : 0;
    if (open > 0) {
      add(file.kind === "mcp" ? "high" : "medium", "exposed-port", file.path, open, `${file.kind === "mcp" ? "MCP server" : "Service"} bound to 0.0.0.0, open on every network interface`,
        "Use 127.0.0.1. If another machine must connect, require authentication.");
    }

    const usesLlm = file.kind === "code" ? LLM_SDK.test(code) : file.kind === "env" && LLM_ENV.test(code);
    const endless = file.kind === "code" && usesLlm && !TURN_CAP.test(code) && !BUDGET.test(code) ? lineMatching(ENDLESS) : 0;
    if (endless > 0) {
      add("high", "endless-agent-loop", file.path, endless, "Endless loop around LLM calls, no turn or budget cap",
        "Stop after a fixed number of turns (15 to 30 is a sane start) and a fixed spend.");
    }
    hasBudget ||= BUDGET.test(code);
    isIdempotent ||= IDEMPOTENT.test(code);
    if (file.kind === "litellm" && !BUDGET.test(code)) proxy ??= { path: file.path, line: 1 };
    if (usesLlm) consumer ??= { path: file.path, line: lineMatching(file.kind === "code" ? LLM_SDK : LLM_ENV) || 1 };
    if (file.kind === "code" && RETRIES.test(code) && SIDE_EFFECT.test(code)) writer ??= { path: file.path, line: lineMatching(SIDE_EFFECT) || 1 };
  }

  if (proxy) {
    add("high", "no-budget-cap", proxy.path, proxy.line, "LiteLLM proxy without a budget cap",
      "Set max_budget and budget_duration in litellm_params: calls then stop with HTTP 429.");
  } else if (consumer && !hasBudget) {
    add("medium", "no-budget-cap", consumer.path, consumer.line, "This folder uses an LLM API, and no hard budget cap was found",
      "Use a gateway that answers HTTP 429 once the budget is spent. Email alerts arrive too late.");
  }
  if (writer && consumer && !isIdempotent) {
    add("medium", "no-idempotency", writer.path, writer.line, "Writes are retried without an idempotency key",
      "Send an idempotency key, so a retry cannot pay, email or post twice.");
  }
  return { findings, scanned };
}
