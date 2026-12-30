// Copies the links of src/config.js into the files that cannot import it: README.md, server.json, package.json...
// The previous links are read from server.json, so there is nothing else to edit when a domain changes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { GITHUB_REPO, MCP_URL, SITE_URL } from "../src/config.js";

const root = new URL("../", import.meta.url);
const FILES = ["README.md", "LISTINGS.md", "package.json", "skills/quotaseal/SKILL.md", "server.json"];

const manifest = JSON.parse(readFileSync(new URL("server.json", root), "utf8"));
const [oldOwner] = manifest.repository.url.replace("https://github.com/", "").split("/");
const owner = GITHUB_REPO.split("/")[0];

/** Cursor's install link carries the server address inside a base64 parameter. */
export const cursorConfig = (url) => encodeURIComponent(Buffer.from(JSON.stringify({ url, headers: { Authorization: "Bearer ${env:QUOTASEAL_API_KEY}" } })).toString("base64"));

const replacements = new Map([
  [cursorConfig(manifest.remotes[0].url), cursorConfig(MCP_URL)],
  [manifest.remotes[0].url, MCP_URL],
  [manifest.websiteUrl, SITE_URL],
  [manifest.repository.url.replace("https://", ""), `github.com/${GITHUB_REPO}`],
  [manifest.repository.url.replace("https://github.com/", ""), GITHUB_REPO],
  [`io.github.${oldOwner}/`, `io.github.${owner}/`],
]);
// One pass, longest first: a new link that contains an old one is never rewritten twice.
const found = new RegExp([...replacements.keys()].sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");

for (const file of FILES) {
  const url = new URL(file, root);
  if (!existsSync(url)) continue;
  const before = readFileSync(url, "utf8");
  const after = before.replace(found, (link) => replacements.get(link));
  if (after !== before) { writeFileSync(url, after); console.log(`updated ${file}`); }
}
