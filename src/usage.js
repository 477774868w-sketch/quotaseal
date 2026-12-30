// Spend audit: prices a local usage export at list price and measures what was avoidable.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { GEMINI, findModel, isPeak, quote } from "./pricing.js";
import { cents, code, dollars, integer, plural } from "./text.js";

export const LOOP_LIMIT = 15; // similar calls in a row, per session and model
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_PROMPT = 2_000_000; // no priced model accepts more, so a bigger row is a daily total
const DAY = 86_400_000;

/** A problem with what the user gave us. The message is shown as is, without a stack trace. */
export class InputError extends Error {}

// ───────────────────────────── Reading CSV and JSON ─────────────────────────────

/** Accepted column names, lowercase with underscores. "inputTokens" and "Input Tokens" are read as "input_tokens". */
const COLUMNS = {
  model: ["model", "model_name", "model_id", "model_version"],
  time: ["timestamp", "time", "date", "datetime", "created_at", "created", "start_time", "request_time", "usage_date_utc"],
  session: ["session_id", "session", "conversation_id", "thread_id", "trace_id", "run_id", "execution_id"],
  input: ["input_tokens", "prompt_tokens", "prompt_token_count", "usage_input_tokens_no_cache"],
  output: ["output_tokens", "completion_tokens", "candidates_token_count", "usage_output_tokens"],
  thoughts: ["thoughts_token_count"], // Gemini bills thinking on top of candidates_token_count
  cachedInside: ["cached_input_tokens", "cached_tokens", "input_cached_tokens", "cached_content_token_count", "prompt_cache_hit_tokens"],
  cachedApart: ["cache_read_input_tokens", "cache_read_tokens", "usage_input_tokens_cache_read"],
  written: ["cache_creation_input_tokens", "cache_write_tokens", "usage_input_tokens_cache_write_5m"],
  calls: ["requests", "calls", "num_model_requests", "request_count", "num_requests"],
  batch: ["batch", "service_tier", "tier", "usage_type"],
  hash: ["prompt_hash", "request_hash"],
  id: ["id", "request_id", "message_id"],
};
/** Identifiers that providers give to one response. Seen twice, they are the same call logged twice. */
const RESPONSE_ID = /^(?:msg_|req_|chatcmpl-|resp_|gen-)/;
const columnName = (name) => String(name).replace(/\(.*?\)/g, "").trim().replace(/([a-z\d])([A-Z])/g, "$1_$2").replace(/[\s\-./]+/g, "_").toLowerCase();
const FIELD_OF = new Map(Object.entries(COLUMNS).flatMap(([field, names]) => names.map((name) => [name, field])));

/** RFC 4180 parser, one row at a time: quoted fields, doubled quotes, line breaks inside quotes. */
export function* parseCsv(text) {
  const header = text.slice(0, text.search(/[\r\n]|$/));
  const separator = [",", ";", "\t"].sort((a, b) => header.split(b).length - header.split(a).length)[0];
  let row = [], field = "", quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i]; // undefined after the last character, which ends the last row
    if (quoted && c !== undefined) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === separator) { row.push(field); field = ""; }
    else if (c === "\n" || c === undefined) {
      row.push(field);
      if (row.length > 1 || field !== "") yield row;
      row = []; field = "";
    } else if (c !== "\r") field += c;
  }
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const known = (record) => Object.entries(record).some(([k, v]) => ["input", "output"].includes(FIELD_OF.get(columnName(k))) && !isObject(v));

/** Finds usage records at any depth: plain arrays, { data: [...] }, API responses with a nested `usage`, time buckets. */
function* jsonRecords(node, inherited = {}, depth = 0) {
  if (depth > 12) return;
  if (Array.isArray(node)) { for (const item of node) yield* jsonRecords(item, inherited, depth + 1); return; }
  if (!isObject(node)) return;
  const own = {};
  const flatten = (object, level) => {
    for (const [key, value] of Object.entries(object)) {
      if (!isObject(value) && !Array.isArray(value)) { if (level === 0 || !(key in own)) own[key] = value; }
      else if (isObject(value) && /usage|details|metadata/i.test(key) && level < 3) flatten(value, level + 1);
    }
  };
  flatten(node, 0);
  const record = { ...inherited, ...own };
  if (known(own)) { yield record; return; }
  for (const value of Object.values(node)) if (typeof value === "object" && value !== null) yield* jsonRecords(value, record, depth + 1);
}

function parseTime(value) {
  if (value === undefined || value === null || value === "") return { time: null, dateOnly: false };
  const text = String(value).trim();
  if (/^\d{10}(?:\.\d+)?$/.test(text)) return { time: Number(text) * 1000, dateOnly: false };
  if (/^\d{13}$/.test(text)) return { time: Number(text), dateOnly: false };
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?)\s*(Z|UTC|[+-]\d{2}:?\d{2})?)?$/i.exec(text);
  if (!m) return { time: null, dateOnly: false, bad: true };
  const zone = !m[3] || /^(?:z|utc)$/i.test(m[3]) ? "Z" : m[3].replace(/^(.\d{2})(\d{2})$/, "$1:$2");
  const time = Date.parse(m[2] ? `${m[1]}T${m[2].replace(",", ".")}${zone}` : m[1]); // no zone given: UTC
  return Number.isNaN(time) ? { time: null, dateOnly: false, bad: true } : { time, dateOnly: !m[2] };
}

/** "1234", "1,234", 1234.0 → number. Empty → 0. Anything else → NaN. */
function toCount(value) {
  if (value === undefined || value === null || value === "") return 0;
  const text = String(value).trim();
  const n = Number(/^\d{1,3}(?:,\d{3})+$/.test(text) ? text.replaceAll(",", "") : text);
  return n >= 0 && Number.isFinite(n) ? n : NaN;
}

/** Turns raw text into priced calls. Rows that cannot be read or priced are counted, never guessed. */
export function readUsage(text) {
  const content = text.replace(/^\uFEFF/, "").trim();
  if (content === "") throw new InputError("The usage file is empty.");
  let records;
  if (/^[[{]/.test(content)) {
    const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
    let root = parse(content);
    if (root === undefined) { // JSON Lines
      root = content.split(/\r?\n/).filter((l) => l.trim() !== "").map(parse);
      if (root.includes(undefined)) throw new InputError("The usage file is neither valid JSON nor valid JSON Lines.");
    }
    records = jsonRecords(root);
  } else {
    const rows = parseCsv(content);
    const header = rows.next().value;
    const fields = header.map((h) => FIELD_OF.get(columnName(h)));
    if (!fields.includes("model") || !fields.includes("input")) {
      throw new InputError("No model or input token column found. Expected a header such as: timestamp,session_id,model,input_tokens,cached_input_tokens,output_tokens");
    }
    records = (function* () { for (const row of rows) yield Object.fromEntries(header.map((h, i) => [h, row[i]])); })();
  }

  const calls = [];
  const unpriced = new Map();
  const logged = new Map(); // response id → position in `calls`
  let total = 0, invalid = 0, duplicates = 0, badTimes = 0, otherTiers = 0, hasCacheColumn = false;
  for (const record of records) {
    total++;
    const f = {};
    let promptIncludesCache = false;
    for (const [key, value] of Object.entries(record)) {
      const name = columnName(key);
      const field = FIELD_OF.get(name);
      if (!field || value === undefined || value === null || value === "") { if (field?.startsWith("cached")) hasCacheColumn = true; continue; }
      f[field] ??= value;
      if (field.startsWith("cached")) hasCacheColumn = true;
      // OpenAI, DeepSeek and Gemini count cached tokens inside the prompt; Anthropic reports them apart.
      if (field === "cachedInside" || name === "prompt_tokens" || name === "prompt_token_count") promptIncludesCache = true;
    }
    const input = toCount(f.input), cacheRead = toCount(f.cachedInside ?? f.cachedApart), written = toCount(f.written);
    const output = toCount(f.output) + toCount(f.thoughts), count = f.calls === undefined ? null : toCount(f.calls);
    if (!f.model || (f.input === undefined && f.output === undefined) || [input, cacheRead, written, output, count ?? 0].some(Number.isNaN)) { invalid++; continue; }
    if (count === 0) continue;
    const model = findModel(f.model);
    if (!model) { unpriced.set(String(f.model), (unpriced.get(String(f.model)) ?? 0) + (count ?? 1)); continue; }
    const inside = promptIncludesCache && input >= cacheRead + written;
    const uncached = inside ? input - cacheRead - written : input;
    const { time, dateOnly, bad } = parseTime(f.time);
    if (bad) badTimes++;
    const tier = String(f.batch ?? "").toLowerCase();
    if (/priority|fast|scale|provisioned/.test(tier)) otherTiers++;
    const prompt = uncached + cacheRead + written;
    const session = f.session === undefined ? null : String(f.session);
    // Without a request count, a row that no single request could produce is a daily total.
    const dailyTotal = count === null && (prompt > MAX_PROMPT || (dateOnly && session === null));
    const call = {
      row: total, model, time, session, uncached, cacheRead, written, output, prompt, count: count ?? 1,
      isTotal: dailyTotal || count > 1, // several requests in one row: loops and caching cannot be judged
      requestSize: dailyTotal ? 0 : prompt / (count ?? 1), // 0: unknown, so no long-context surcharge is assumed
      exactTime: time !== null && !dateOnly,
      batch: ["true", "1", "batch", "flex"].includes(tier), hash: f.hash === undefined ? null : String(f.hash),
    };
    if (RESPONSE_ID.test(f.id)) {
      const twin = logged.get(f.id);
      if (twin !== undefined) { // streamed answers can be logged once per block: keep the most complete line
        duplicates++;
        if (call.output > calls[twin].output) calls[twin] = call;
        continue;
      }
      logged.set(f.id, calls.length);
    }
    calls.push(call);
  }
  if (total === 0) throw new InputError("No usage records found in the file.");
  return { calls, total, invalid, duplicates, unpriced, badTimes, otherTiers, hasCacheColumn };
}

// ───────────────────────────── Costs ─────────────────────────────

const inputCost = (r, c) => (c.uncached * r.input + c.cacheRead * r.cacheRead + c.written * r.cacheWrite) / 1e6;
const cost = (r, c) => inputCost(r, c) + (c.output * r.output) / 1e6;
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);

function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) { const k = key(item); if (groups.has(k)) groups.get(k).push(item); else groups.set(k, [item]); }
  return [...groups.values()];
}

/**
 * Signature of a stuck agent: answers of the same size, and a prompt that moves by the same step every time
 * (zero when the call is simply repeated). Comparing the step rather than the prompt size keeps long, healthy sessions out.
 */
function continuesRun(run, next) {
  const [first, second] = run; // compared with the start of the run, so that small drifts do not add up
  if (first.hash !== null && next.hash !== null) return first.hash === next.hash;
  if (Math.abs(next.output - first.output) > Math.max(32, first.output * 0.2)) return false;
  if (!second) return true;
  const step = second.prompt - first.prompt;
  return Math.abs(next.prompt - run.at(-1).prompt - step) <= Math.max(64, Math.abs(step) * 0.1);
}

function findLoops(session) {
  const loops = [];
  let run = [];
  const close = () => { if (run.length > LOOP_LIMIT) loops.push(run); };
  for (const call of session) {
    if (run.length > 0 && !continuesRun(run, call)) {
      close();
      const last = run.at(-1);
      run = continuesRun([last], call) ? [last] : [];
    }
    run.push(call);
  }
  close();
  return loops;
}

/**
 * Money lost by not caching, for one session: assumes each call extends the previous one, as chats and agents do.
 * That makes it an upper bound. Cache writes are charged, and a prefix older than the cache lifetime is not reused.
 */
function cacheGap(session) {
  const { cacheMinutes, cacheMinTokens } = session[0].model;
  const reusable = (a, b) => a && b && b.prompt >= a.prompt && a.prompt >= cacheMinTokens
    && (!a.exactTime || !b.exactTime || b.time - a.time <= cacheMinutes * 60_000);
  let actual = 0, best = 0;
  session.forEach((c, i) => {
    const r = c.quote.short;
    const read = reusable(session[i - 1], c) ? session[i - 1].prompt : 0;
    const write = reusable(c, session[i + 1]) ? c.prompt - read : 0;
    actual += inputCost(r, c);
    best += (read * r.cacheRead + write * r.cacheWrite + (c.prompt - read - write) * r.input) / 1e6;
  });
  return Math.max(0, actual - best);
}

// ───────────────────────────── Audit ─────────────────────────────

/** `days`: period covered by the file, when it has no timestamps. `today`: price date for rows without a timestamp. */
export function auditUsage(text, { days = null, today = new Date() } = {}) {
  const { calls, total, invalid, duplicates, unpriced, badTimes, otherTiers, hasCacheColumn } = readUsage(text);
  const notes = [];
  for (const c of calls) c.quote = quote(c.model, c.time ?? today.getTime(), c.requestSize, { batch: c.batch, peak: c.exactTime && isPeak(c.model, c.time) });
  const spend = sum(calls, (c) => cost(c.quote.rates, c));

  let first = Infinity, last = -Infinity;
  for (const c of calls) if (c.time !== null) { first = Math.min(first, c.time); last = Math.max(last, c.time); }
  const period = days ?? (first === Infinity ? 30 : Math.floor(last / DAY) - Math.floor(first / DAY) + 1);
  const monthly = (amount) => (amount * 30) / period;

  const findings = [];
  const add = (rule, amount, title, fix, extra = {}) => {
    const share = spend > 0 ? amount / spend : 0;
    findings.push({ rule, severity: share >= 0.15 ? "high" : share >= 0.03 ? "medium" : "low", title, fix, monthly_usd: monthly(amount), avoidable: true, ...extra });
  };

  // 1. Loops. Only the calls after the 15th count as waste, and they leave the other two measures: nothing is counted twice.
  const single = calls.filter((c) => !c.isTotal && c.session !== null);
  const bySession = groupBy(single, (c) => `${c.model.id}\n${c.session}`);
  for (const session of bySession) session.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.row - b.row);
  const excess = new Set();
  let loopWaste = 0;
  for (const loop of bySession.flatMap(findLoops)) {
    const extra = loop.slice(LOOP_LIMIT);
    const amount = sum(extra, (c) => cost(c.quote.rates, c));
    extra.forEach((c) => excess.add(c));
    loopWaste += amount;
    add("runaway-loop", amount, `${loop.length} near-identical ${loop[0].model.id} calls in a row, session ${code(loop[0].session)}`,
      `Stop after ${LOOP_LIMIT} similar calls. Only the calls after the ${LOOP_LIMIT}th are counted here.`);
    if (findings.at(-1).severity === "low") findings.at(-1).severity = "medium"; // cheap so far, but nothing stops it
  }
  const kept = calls.filter((c) => !excess.has(c));

  // 2. Long-context cliffs: what the surcharge added, at equal tokens.
  let cliffWaste = 0;
  for (const group of groupBy(kept.filter((c) => c.quote.isLong), (c) => c.model.id)) {
    const { id, long, rates } = group[0].model;
    const amount = sum(group, (c) => cost(c.quote.rates, c) - cost(c.quote.short, c));
    const near = sum(group.filter((c) => c.requestSize <= long.above * 1.1), (c) => c.count);
    cliffWaste += amount;
    add("long-context-cliff", amount, `${plural(sum(group, (c) => c.count), `${id} call`)} above ${integer(long.above)} prompt tokens (input x${long.rates.input / rates.input}, output x${long.rates.output / rates.output})`,
      `Trim or split these prompts${near > 0 ? `: ${integer(near)} ${near === 1 ? "is" : "are"} less than 10% over the limit` : " below the limit"}.`);
  }

  // 3. Prompt caching, at the short-context price so that cliffs are not counted again.
  let cacheWaste = 0;
  if (hasCacheColumn) {
    const gaps = bySession.map((s) => s.filter((c) => !excess.has(c) && !c.batch)).filter((s) => s.length > 1).map((s) => ({ id: s[0].model.id, calls: s, gap: cacheGap(s) }));
    for (const group of groupBy(gaps.filter((g) => g.gap > 0), (g) => g.id)) {
      const amount = sum(group, (g) => g.gap);
      const all = group.flatMap((g) => g.calls);
      cacheWaste += amount;
      const hit = Math.round((100 * sum(all, (c) => c.cacheRead)) / sum(all, (c) => c.prompt));
      add("prompt-cache-gap", amount, `${group[0].id} reads ${hit}% of its input from cache, over ${plural(group.length, "session")}`,
        "Keep the start of each prompt byte-identical. This amount is an upper bound.");
    }
  }

  // 4. Signals that are not waste, reported apart from the headline figure.
  const peak = kept.filter((c) => c.exactTime && isPeak(c.model, c.time));
  if (peak.length > 0) {
    const amount = sum(peak, (c) => cost(c.quote.rates, c) * (1 - 1 / c.model.peak.factor));
    add("peak-hour-price", amount, `${plural(peak.length, `${peak[0].model.id} call`)} at peak-hour price (x${peak[0].model.peak.factor})`,
      "Move batch work away from weekdays 01:00-04:00 and 06:00-10:00 UTC.", { avoidable: false });
  }
  const gemini = kept.filter((c) => c.model === GEMINI);
  if (gemini.length > 0) {
    const at = (time) => sum(gemini, (c) => cost(quote(GEMINI, time, 0, { batch: c.batch }).rates, c));
    const before = at(0), after = at(Date.parse(GEMINI.next.from));
    add("gemini-3.8-flash-price", after - before, `Gemini 3.8 Flash from ${GEMINI.next.from}: ${dollars(monthly(after))}/month instead of ${dollars(monthly(before))}`,
      "Same traffic, new price. Test a cheaper model on your own evals.", { avoidable: false });
  }

  if (invalid > 0) notes.push(`${plural(invalid, "row")} skipped: no model, or token counts that are not numbers.`);
  if (duplicates > 0) notes.push(`${plural(duplicates, "row")} skipped: same response id logged more than once.`);
  if (unpriced.size > 0) {
    const names = [...unpriced].sort((a, b) => b[1] - a[1]);
    notes.push(`Not priced, model missing from the registry: ${names.slice(0, 5).map(([name, n]) => `${code(name)} (${plural(n, "call")})`).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}.`);
  }
  if (calls.length > 0) {
    if (days === null && first === Infinity) notes.push("No timestamps: the file is assumed to cover 30 days. Use --days to set the real period.");
    else if (period < 7) notes.push(`Monthly figures are extrapolated from ${plural(period, "day")} only.`);
    if (badTimes > 0) notes.push(`${plural(badTimes, "timestamp")} not understood. Use ISO 8601, for example 2026-12-14T09:30:00Z.`);
    if (calls.some((c) => c.isTotal)) notes.push("Some rows are totals of several calls: loops and caching are not judged on them, and long-context surcharges only when a request count is given.");
    if (calls.every((c) => c.session === null)) notes.push("No session column: loops and caching cannot be judged.");
    else if (!hasCacheColumn) notes.push("No cached-token column: caching cannot be judged.");
    if (otherTiers > 0) notes.push(`${plural(otherTiers, "call")} on a premium service tier priced at the standard rate: the real cost is higher.`);
    if (calls.some((c) => c.model.peak && !c.exactTime)) notes.push("DeepSeek calls without a time of day are priced off-peak.");
  }

  const waste = loopWaste + cliffWaste + cacheWaste;
  return {
    findings: findings.map((f) => ({ ...f, monthly_usd: cents(f.monthly_usd) })), notes,
    summary: {
      rows: total, calls: sum(calls, (c) => c.count), period_days: period,
      spend_usd: cents(spend), monthly_spend_usd: cents(monthly(spend)), monthly_waste_usd: cents(monthly(waste)),
      waste_breakdown_usd: { runaway_loops: cents(monthly(loopWaste)), long_context_cliffs: cents(monthly(cliffWaste)), prompt_cache_gap: cents(monthly(cacheWaste)) },
      by_model: groupBy(calls, (c) => c.model.id).map((group) => ({ model: group[0].model.id, calls: sum(group, (c) => c.count), spend_usd: cents(sum(group, (c) => cost(c.quote.rates, c))) }))
        .sort((a, b) => b.spend_usd - a.spend_usd),
    },
  };
}

export function auditUsageFile(file, options) {
  let text;
  try {
    if (statSync(file).size > MAX_BYTES) throw new InputError(`${path.basename(file)} is larger than 256 MB. Split it by week.`);
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(`Cannot read ${file}: ${error.code === "ENOENT" ? "no such file" : error.code === "EISDIR" ? "it is a folder" : error.code}.`);
  }
  return auditUsage(text, options);
}
