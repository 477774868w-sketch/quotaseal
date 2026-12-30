#!/usr/bin/env node
import { parseArgs } from "node:util";
import { InputError, VERSION, check, demo } from "../src/check.js";
import { GITHUB_REPO } from "../src/config.js";
import { SEVERITIES, toJson, toMarkdown, toText } from "../src/report.js";

const HELP = `quotaseal ${VERSION}
Finds LLM price cliffs, runaway agents, clear-text keys and exposed ports. Local, read-only, no network.

Usage
  npx quotaseal                       scan the config files of the current folder
  npx quotaseal --usage export.csv    audit an LLM usage export (CSV, JSON or JSON Lines)
  npx quotaseal --demo                see both reports on fictional data

Options
  --dir <folder>          folder to scan (default: current folder)
  --usage <file>          usage export to audit; add --dir to scan a folder in the same run
  --days <n>              days covered by the export (default: read from its timestamps)
  --json, --markdown      machine-readable or pull-request-ready output
  --fail-on <severity>    exit with code 1 at this severity or above: low, medium, high, critical
  --no-cta                hide the link to the hosted version
  --no-color              plain text (the NO_COLOR variable works too)
  --help, --version

Exit codes: 0 done, 1 --fail-on threshold reached, 2 invalid input.
Docs: https://github.com/${GITHUB_REPO}
`;

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string" }, usage: { type: "string" }, days: { type: "string" }, demo: { type: "boolean" },
      json: { type: "boolean" }, markdown: { type: "boolean" }, "fail-on": { type: "string" },
      "no-cta": { type: "boolean" }, "no-color": { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) return HELP;
  if (values.version) return `${VERSION}\n`;
  if (values.json && values.markdown) throw new InputError("Choose either --json or --markdown.");
  if (positionals.length > 1 || (positionals.length === 1 && values.dir !== undefined)) throw new InputError("Only one folder can be scanned at a time.");
  const failOn = values["fail-on"];
  if (failOn !== undefined && !SEVERITIES.includes(failOn)) throw new InputError(`--fail-on accepts ${SEVERITIES.join(", ")}.`);
  const days = values.days === undefined ? null : Number(values.days);
  if (days !== null && !(days > 0 && days <= 3660)) throw new InputError("--days expects a number of days, for example --days 30.");

  const usage = values.usage ?? null;
  const dir = values.dir ?? positionals[0] ?? (usage === null ? "." : null);
  const report = values.demo ? demo() : check({ dir, usage, days });

  const findings = [...(report.config?.findings ?? []), ...(report.usage?.findings ?? [])];
  if (failOn !== undefined && findings.some((f) => SEVERITIES.indexOf(f.severity) <= SEVERITIES.indexOf(failOn))) process.exitCode = 1;
  const cta = !values["no-cta"];
  if (values.json) return toJson(report);
  if (values.markdown) return toMarkdown(report, { cta });
  const terminal = Boolean(process.stdout.isTTY);
  return toText(report, { cta, columns: terminal ? process.stdout.columns : 100, color: terminal && !values["no-color"] && !process.env.NO_COLOR });
}

process.stdout.on("error", (error) => { if (error.code !== "EPIPE") throw error; }); // `| head` closed the pipe
try {
  process.stdout.write(main());
} catch (error) {
  const expected = error instanceof InputError || String(error.code).startsWith("ERR_PARSE_ARGS");
  if (!expected) throw error;
  process.stderr.write(`quotaseal: ${error.message}\nRun with --help to see the options.\n`);
  process.exitCode = 2;
}
