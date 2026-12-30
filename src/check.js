// Ties the scanners and the report together. Shared by the command line and the GitHub Action.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DEMO_FILES } from "./demo.js";
import { buildReport } from "./report.js";
import { scanFiles, walkFiles } from "./scan.js";
import { InputError, auditUsageFile } from "./usage.js";

export { InputError };
export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const SAMPLE = new URL("../examples/sample-usage.csv", import.meta.url);

function checkFolder(dir) {
  const isFolder = statSync(dir, { throwIfNoEntry: false })?.isDirectory();
  if (!isFolder) throw new InputError(`${dir} is not a folder.`);
  const notes = [];
  return { name: path.basename(path.resolve(dir)) || dir, notes, ...scanFiles(walkFiles(dir, notes)) };
}

/** `dir` and `usage` are paths, or null to leave that half out. */
export const check = ({ dir = null, usage = null, days = null, today = new Date() }) => buildReport({
  version: VERSION,
  config: dir === null ? null : checkFolder(dir),
  usage: usage === null ? null : { name: path.basename(usage), ...auditUsageFile(usage, { days, today }) },
});

export const demo = () => buildReport({
  version: VERSION, demo: true,
  config: { name: "demo-project", notes: [], ...scanFiles(DEMO_FILES) },
  usage: { name: "sample-usage.csv", ...auditUsageFile(SAMPLE) },
});
