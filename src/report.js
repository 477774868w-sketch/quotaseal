// Turns findings into a score and into the three output formats: terminal text, Markdown and JSON.
import { SITE_URL } from "./config.js";
import { PRICES_CHECKED_ON } from "./pricing.js";
import { code, dollars, integer, plural, withoutTicks } from "./text.js";

export const SEVERITIES = ["critical", "high", "medium", "low"];
const SHARE_LOST = { critical: 0.3, high: 0.15, medium: 0.08, low: 0.03 };

/**
 * Starts at 100. Each finding takes a share of the points that are left, worst first, and each repetition of the same
 * rule weighs half as much as the one before: ten open ports do not hide everything else. A critical finding caps the score at 40.
 */
export function score(findings) {
  const seen = new Map();
  let points = 100;
  for (const { rule, severity } of [...findings].sort((a, b) => SHARE_LOST[b.severity] - SHARE_LOST[a.severity])) {
    const repeats = seen.get(rule) ?? 0;
    points *= 1 - SHARE_LOST[severity] / 2 ** repeats;
    seen.set(rule, repeats + 1);
  }
  return Math.min(Math.round(points), findings.some((f) => f.severity === "critical") ? 40 : 100);
}

const grade = (n) => (n >= 90 ? "A" : n >= 75 ? "B" : n >= 50 ? "C" : n >= 25 ? "D" : "E");
const rank = (f) => SEVERITIES.indexOf(f.severity);
const inOrder = (findings) => [...findings].sort((a, b) => rank(a) - rank(b) || (b.monthly_usd ?? 0) - (a.monthly_usd ?? 0)
  || (a.file ?? "").localeCompare(b.file ?? "", "en") || (a.line ?? 0) - (b.line ?? 0));

/** `config`: { name, scanned, findings, notes }. `usage`: { name, ...auditUsage() }. Either can be null. */
export function buildReport({ version, config = null, usage = null, demo = false }) {
  const measured = (config?.scanned ?? 0) > 0 || (usage?.summary.calls ?? 0) > 0;
  const value = measured ? score([...(config?.findings ?? []), ...(usage?.findings ?? [])]) : null; // nothing read: no score
  return {
    version, demo, score: value, grade: value === null ? null : grade(value),
    config: config && { ...config, findings: inOrder(config.findings) },
    usage: usage && { ...usage, findings: inOrder(usage.findings) },
  };
}

export const countFindings = (report) => (report.config?.findings.length ?? 0) + (report.usage?.findings.length ?? 0);
const waste = (report) => (report.usage?.summary.calls > 0 ? report.usage.summary.monthly_waste_usd : null);
const place = (f) => code(`${f.file}:${f.line}`, { keepEnd: true });
const perMonth = (f) => `${f.avoidable ? "" : "+"}${dollars(f.monthly_usd)}`; // "+": a price effect, not counted as waste

// ───────────────────────────── JSON ─────────────────────────────

export function toJson(report) {
  const plain = ({ rule, severity, title, fix, file, line, monthly_usd, avoidable }) => ({
    rule, severity, title: withoutTicks(title), fix: withoutTicks(fix),
    ...(file === undefined ? { monthly_usd, avoidable } : { file, line }),
  });
  const section = ({ findings, notes }) => ({ findings: findings.map(plain), notes: notes.map(withoutTicks) });
  return `${JSON.stringify({
    tool: "quotaseal", version: report.version, prices_checked_on: PRICES_CHECKED_ON, demo: report.demo,
    score: report.score, grade: report.grade, monthly_waste_usd: waste(report),
    config: report.config && { files_scanned: report.config.scanned, ...section(report.config) },
    usage: report.usage && { ...report.usage.summary, ...section(report.usage) },
  }, null, 2)}\n`;
}

// ───────────────────────────── Terminal ─────────────────────────────

const MAX_SHOWN = 25;

function wrap(text, width, indent = "") {
  const lines = [""];
  for (const word of text.split(" ")) {
    if (lines.at(-1) !== "" && lines.at(-1).length + word.length + 1 > width - indent.length) lines.push("");
    lines[lines.length - 1] += lines.at(-1) === "" ? word : ` ${word}`;
  }
  return lines.map((l) => indent + l);
}

export function toText(report, { color = false, cta = true, columns = 100 } = {}) {
  const width = Math.min(110, Math.max(50, columns));
  const indent = " ".repeat(12);
  const paint = (style, text) => (color ? `\x1b[${style}m${text}\x1b[0m` : text);
  const tint = { critical: "1;31", high: "31", medium: "33", low: "36" };
  const out = [`${paint("1", `QuotaSeal ${report.version}`)}  ${paint("2", "local, read-only, no network")}`];
  if (report.demo) out.push("DEMO: fictional project, fictional usage data.");
  const headline = report.score === null ? "Score n/a: nothing to check" : `Score ${report.score}/100 (${report.grade})`;
  const amount = waste(report) !== null ? `Estimated waste: up to ${dollars(waste(report))}/month`
    : `Estimated waste: ${report.usage ? "n/a, no call could be priced" : "add --usage <export.csv> to measure it"}`;
  out.push("", `${paint("1", headline)}    ${paint("1", amount)}`);

  const section = (title, { findings, notes }, where) => {
    out.push("", paint("1", title));
    if (findings.length === 0) out.push("  No findings.");
    for (const f of findings.slice(0, MAX_SHOWN)) {
      const label = f.severity.toUpperCase().padEnd(8);
      const [head, ...rest] = wrap(withoutTicks(`${where(f)}  ${f.title}`), width, indent);
      out.push(`  ${paint(tint[f.severity], label)}  ${head.trimStart()}`, ...rest, ...wrap(withoutTicks(f.fix), width, indent).map((l) => paint("2", l)));
    }
    if (findings.length > MAX_SHOWN) out.push(`  ${findings.length - MAX_SHOWN} more findings: use --json to list them all.`);
    for (const note of notes) out.push(...wrap(`Note: ${withoutTicks(note)}`, width, "  ").map((l) => paint("2", l)));
  };
  if (report.config) section(`CONFIG  ${plural(report.config.scanned, "file")} read in ${withoutTicks(code(report.config.name))}`, report.config, place);
  if (report.usage) {
    const { summary } = report.usage;
    section(`SPEND  ${withoutTicks(code(report.usage.name))}: ${plural(summary.calls, "call")}, ${plural(summary.period_days, "day")}, ${dollars(summary.spend_usd)} at list price (${dollars(summary.monthly_spend_usd)}/month)`,
      report.usage, (f) => `${perMonth(f)}/month`);
    if (summary.by_model.length > 0) {
      out.push("", `  ${"Model".padEnd(24)}${"Calls".padStart(9)}${"Spend".padStart(14)}`);
      for (const m of summary.by_model) out.push(`  ${m.model.padEnd(24)}${integer(m.calls).padStart(9)}${dollars(m.spend_usd).padStart(14)}`);
    }
  }
  if (cta) {
    out.push("", ...wrap("Hosted version: QuotaSeal MCP, for Claude Code, Cursor, Codex and n8n. 5 audit tools, SHA-256 sealed reports, paste-ready litellm_config.yaml, cloud waste audit (AWS, GCP, Hetzner), Slack/Telegram kill-switch alerts.", width).map((l) => paint("2", l)),
      `${SITE_URL}  ${paint("2", "(hide with --no-cta)")}`);
  }
  return `${out.join("\n")}\n`;
}

// ───────────────────────────── Markdown ─────────────────────────────

const MAX_ROWS = 40; // a GitHub comment is limited to 65,536 characters
const capital = (word) => word[0].toUpperCase() + word.slice(1);

export function toMarkdown(report, { cta = true } = {}) {
  const total = countFindings(report);
  const out = [`### QuotaSeal: ${report.score === null ? "nothing to check" : `${report.score}/100 (${report.grade})`}`, ""];
  if (report.demo) out.push("_Demo: fictional project, fictional usage data._", "");
  const facts = [total === 0 ? "No findings" : `**${plural(total, "finding")}**`];
  if (report.config) facts.push(`${plural(report.config.scanned, "file")} read`);
  if (waste(report) !== null) facts.push(`estimated waste up to **${dollars(waste(report))}/month**`);
  out.push(`${facts.join(" · ")}`);

  const table = (title, { findings, notes }, column, where) => {
    if (findings.length > 0) {
      out.push("", `| Severity | ${column} | ${title} | Fix |`, "| --- | --- | --- | --- |");
      for (const f of findings.slice(0, MAX_ROWS)) out.push(`| ${f.severity === "critical" ? "**Critical**" : capital(f.severity)} | ${where(f)} | ${f.title} | ${f.fix} |`);
      if (findings.length > MAX_ROWS) out.push("", `${findings.length - MAX_ROWS} more findings not shown.`);
    }
    if (notes.length > 0) out.push("", ...notes.map((note) => `- ${note}`));
  };
  if (report.config) table("Config finding", report.config, "Where", place);
  if (report.usage) table("Spend finding", report.usage, "Per month", perMonth);
  out.push("", `<sub>Scanned locally, file contents were not sent anywhere.${cta ? ` Paste-ready fixes, sealed reports and cloud audits: <a href="${SITE_URL}">QuotaSeal MCP</a>.` : ""}</sub>`);
  return `${out.join("\n")}\n`;
}
