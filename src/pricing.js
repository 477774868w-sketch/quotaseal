// quotaseal-ignore-file: this file names the models it prices.
//
// List prices in USD per million tokens, read on the providers' own pricing pages on the date below.
// Prices change: open a pull request with a link to the official page if one of these is out of date.
export const PRICES_CHECKED_ON = "2026-12-29";

const usd = (input, output, cacheRead, cacheWrite) => ({ input, output, cacheRead, cacheWrite });

const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const DEEPSEEK = "https://api-docs.deepseek.com/quick_start/pricing";
const GOOGLE = "https://aistudio.google.com/docs/pricing";

/**
 * rates:     price of a standard request.
 * long:      above this many prompt tokens (cached tokens included), the WHOLE request pays these rates.
 * next:      announced price change. No provider states a time zone, so midnight UTC is used.
 * peak:      hours, UTC, Monday to Friday, during which every rate is multiplied.
 * batchable: the provider's batch API halves every rate.
 * names:     normalized identifiers, see normalizeModel().
 */
export const MODELS = [
  {
    id: "claude-haiku-5.5", names: ["claude-haiku-5-5"], source: ANTHROPIC, batchable: true,
    rates: usd(0.1, 0.5, 0.01, 0.125), long: { above: 100_000, rates: usd(0.5, 2.5, 0.05, 0.625) },
    cacheMinutes: 5, cacheMinTokens: 512,
  },
  {
    id: "gpt-6-luna", names: ["gpt-6-luna"], source: OPENAI, batchable: true,
    rates: usd(0.1, 0.5, 0.01, 0.125), long: { above: 272_000, rates: usd(0.2, 0.75, 0.02, 0.25) },
    cacheMinutes: 30, cacheMinTokens: 1024,
  },
  {
    // The API calls this model "deepseek-flash". The retired "deepseek-v4-flash" name is served and billed as V4.1.
    id: "deepseek-v4.1-flash", names: ["deepseek-flash", "deepseek-v4-1-flash", "deepseek-v4-flash"], source: DEEPSEEK, batchable: false,
    rates: usd(0.15, 0.6, 0.003, 0.15), peak: { hours: [[1, 4], [6, 10]], factor: 2 },
    cacheMinutes: 60, cacheMinTokens: 1024,
  },
  {
    id: "claude-sonnet-5.6", names: ["claude-sonnet-5-6"], source: ANTHROPIC, batchable: true,
    rates: usd(2, 10, 0.1, 2.5), cacheMinutes: 5, cacheMinTokens: 512,
  },
  {
    id: "claude-opus-5.6", names: ["claude-opus-5-6"], source: ANTHROPIC, batchable: true,
    rates: usd(4, 20, 0.2, 5), cacheMinutes: 5, cacheMinTokens: 512,
  },
  {
    id: "gpt-6.3-astra", names: ["gpt-6-3-astra"], source: OPENAI, batchable: true,
    rates: usd(8, 40, 0.4, 10), long: { above: 272_000, rates: usd(16, 60, 0.8, 20) },
    cacheMinutes: 30, cacheMinTokens: 1024,
  },
  {
    id: "gemini-3.8-flash", names: ["gemini-3-8-flash"], source: GOOGLE, batchable: true,
    rates: usd(0.75, 3.75, 0.075, 0.75), next: { from: "2027-01-01", rates: usd(1.5, 7.5, 0.15, 1.5) },
    cacheMinutes: 5, cacheMinTokens: 4096,
  },
];

export const GEMINI = MODELS.find((m) => m.id === "gemini-3.8-flash");

/** "anthropic/claude-haiku-5.5", "us.anthropic.claude-haiku-5-5-20261007-v1:0" and "Claude Haiku 5.5" all become "claude-haiku-5-5". */
export function normalizeModel(name) {
  return String(name).trim().toLowerCase()
    .replace(/^.*\//, "") // openrouter/anthropic/..., models/...
    .replace(/^(?:[a-z]{2,6}\.)?(?:anthropic|openai|deepseek|google)\./, "") // Bedrock prefixes
    .replace(/[@:].*$/, "") // Vertex @date, Bedrock :0, Ollama-style tags
    .replace(/[\s._]+/g, "-")
    .replace(/-v\d+$/, "")
    .replace(/-(?:latest|preview|\d{8}|\d{4}-\d{2}-\d{2}|\d{3,4})$/, "");
}

const INDEX = new Map(MODELS.flatMap((m) => m.names.map((n) => [n, m])));

/** Returns the registry entry, or null. An unknown model is never priced by analogy. */
export const findModel = (name) => INDEX.get(normalizeModel(name)) ?? null;

export function isPeak(model, time) {
  if (!model.peak || time === null) return false;
  const date = new Date(time);
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  return day >= 1 && day <= 5 && model.peak.hours.some(([from, to]) => hour >= from && hour < to);
}

const scale = (r, k) => ({ input: r.input * k, output: r.output * k, cacheRead: r.cacheRead * k, cacheWrite: r.cacheWrite * k });

/**
 * Rates that apply to one request.
 * `rates` is what the provider bills; `short` is the same request without the long-context surcharge.
 */
export function quote(model, time, promptTokens, { batch = false, peak = isPeak(model, time) } = {}) {
  const changed = model.next && time !== null && time >= Date.parse(model.next.from);
  const factor = (batch && model.batchable ? 0.5 : 1) * (peak ? model.peak.factor : 1);
  const short = scale(changed ? model.next.rates : model.rates, factor);
  const isLong = model.long !== undefined && promptTokens > model.long.above;
  return { rates: isLong ? scale(model.long.rates, factor) : short, short, isLong };
}
