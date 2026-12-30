# QuotaSeal

**Your AI agent bill has cliffs, loops and leaks. Find them before the invoice does.**

`quotaseal` is a free command-line tool and GitHub Action. It reads your config files and your LLM usage export on your own machine, and tells you what to fix first. No account, no dependencies, no network calls.

```bash
npx quotaseal --demo
```

> **Gemini 3.8 Flash doubles in price on January 1, 2027**: input goes from $0.75 to $1.50 per million tokens, output from $3.75 to $7.50 ([Google's price list](https://aistudio.google.com/docs/pricing)). The scan shows which of your files use it, and the spend audit what your current traffic will cost.

## What you get

An excerpt of the demo, which runs on a fictional project and a fictional week of usage:

```text
QuotaSeal 1.0.0  local, read-only, no network

Score 18/100 (E)    Estimated waste: up to $244.53/month

CONFIG  4 files read in demo-project
  CRITICAL  .env:2  OpenAI API key committed to git: sk-proj-•••
            Revoke it now. Deleting the line is not enough: git history keeps it.
  HIGH      agents/crm_sync.py:14  Endless loop around LLM calls, no turn or budget cap
            Stop after a fixed number of turns (15 to 30 is a sane start) and a fixed spend.
  HIGH      docker-compose.yml:5  n8n port 5678 is open on every network interface
            Publish it as 127.0.0.1:5678:5678 and reach it through a VPN or an SSH tunnel.
  HIGH      litellm_config.yaml:4  Gemini 3.8 Flash price doubles on 2027-01-01
            $0.75/$3.75 becomes $1.50/$7.50 per 1M tokens. Test a cheaper model on your own evals.
  ...

SPEND  sample-usage.csv: 205 calls, 7 days, $81.40 at list price ($348.84/month)
  HIGH      $70.37/month  7 gpt-6.3-astra calls above 272,000 prompt tokens (input x2, output x1.5)
            Trim or split these prompts: 7 are less than 10% over the limit.
  HIGH      $63.29/month  52 near-identical claude-opus-5.6 calls in a row, session crm-sync-0417
            Stop after 15 similar calls. Only the calls after the 15th are counted here.
  MEDIUM    +$30.03/month  Gemini 3.8 Flash from 2027-01-01: $60.07/month instead of $30.03
            Same traffic, new price. Test a cheaper model on your own evals.
  MEDIUM    $28.37/month  claude-sonnet-5.6 reads 0% of its input from cache, over 5 sessions
            Keep the start of each prompt byte-identical. This amount is an upper bound.
  ...
```

## Run it

```bash
npx quotaseal                       # config files of the current folder
npx quotaseal --usage export.csv    # what an LLM usage export cost, and what was avoidable
npx quotaseal --dir . --usage export.csv --markdown > report.md
```

Node.js 20 or later is the only requirement. `--json` gives machine-readable output, `--fail-on high` exits with code 1 so that a script can stop, `--help` lists the rest.

### Config scan

Reads `.env*`, `docker-compose*.yml`, `mcp.json`, `litellm*.yaml` and your `.ts`, `.js` and `.py` files. Skips `node_modules`, `.git`, build folders and virtual environments.

| Rule | What it catches | Severity |
| --- | --- | --- |
| `clear-text-secret` | API keys, tokens and passwords: the formats of OpenAI, Anthropic, Google, AWS, GitHub, Stripe, Slack and others, or a variable named like a secret. Always masked in reports. | Critical if committed, high if git does not ignore the file, low if it does |
| `exposed-port` | n8n, LiteLLM, PostgreSQL, Redis, Ollama, MCP Inspector and other admin ports open on every interface, which is Docker's default | Critical to medium |
| `endless-agent-loop` | `while (true)` around LLM calls, with no turn or budget cap | High |
| `no-budget-cap` | LiteLLM without `max_budget`, or LLM calls with no hard cap anywhere | High or medium |
| `gemini-3.8-flash-price` | Every file that names the model | High |
| `no-idempotency` | Agent code that retries writes without an idempotency key | Medium |

False alarm? Put `quotaseal-ignore` in a comment on the line, or `quotaseal-ignore-file` at the top of the file. Skipped files are always counted in the report.

### Spend audit

Prices each request at list price, then measures three kinds of waste:

- **Runaway loops**: more than 15 near-identical calls in a row in one session.
- **Long-context cliffs**: at 100,001 prompt tokens, Claude Haiku 5.5 charges five times more, for the whole request. GPT-6 Luna and GPT-6.3 Astra have the same kind of cliff at 272,000.
- **Missed prompt caching**: input sent again and again at full price.

It accepts CSV, JSON and JSON Lines, one row per request. `model` and `input_tokens` are required. The rest makes the audit sharper:

| Column | Used for |
| --- | --- |
| `output_tokens` | Cost |
| `timestamp` (ISO 8601 or Unix) | Monthly figures, price changes, peak hours |
| `session_id` | Loops and caching |
| `cached_input_tokens`, or `cache_read_input_tokens` and `cache_creation_input_tokens` | Caching |
| `requests` | Rows that add up several calls |
| `batch` | Half-price batch requests |

The field names of the OpenAI, Anthropic and Gemini APIs are recognized as they are, nested `usage` objects included. See [`examples/sample-usage.csv`](examples/sample-usage.csv).

## On every pull request

```yaml
# .github/workflows/quotaseal.yml
name: QuotaSeal
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: 477774868w-sketch/quotaseal@v1
```

Already have a pull request workflow? One more step after the checkout is enough, plus the `pull-requests: write` permission.

The Action posts one comment with the score and the findings, then edits that same comment when the report changes, so the thread stays readable. Optional inputs:

| Input | Default | Values |
| --- | --- | --- |
| `fail-on` | `never` | `low`, `medium`, `high`, `critical` |
| `comment` | `always` | `on-findings`, `never` |
| `dir` | `.` | Folder to scan |
| `usage` | none | Usage export to audit in the same run |

Pull requests from forks get a read-only token from GitHub. In that case the report goes to the job summary instead.

## Hosted version: QuotaSeal MCP

The free tool tells you what is wrong. The [hosted MCP server](https://tokenguard-mcp.fhn82tjsds.workers.dev) gives your coding agent five audit tools, and writes the files that fix it.

| | CLI and Action | MCP Pro | MCP Team |
| --- | --- | --- | --- |
| Price | Free, MIT license | $49/month | $149/month |
| Runs | On your machine or CI runner | Inside Claude Code, Cursor, Codex, n8n | Same as Pro |
| What leaves your machine | Nothing. The Action posts its comment to GitHub | The usage rows, config text or inventory you ask it to audit | Same as Pro |
| Config and spend audit | Yes | Yes | Yes |
| Rows per spend audit | Files up to 256 MB | 1,000 | 1,000 |
| Model routing and two-stage gating simulations | | Yes | Yes |
| Generated fixes: `litellm_config.yaml` with HTTP 429 caps, guardrail code, idempotency table | | Yes | Yes |
| Cloud waste audit: AWS, GCP, Hetzner, Cloudflare | | Yes | Yes |
| Reports sealed with SHA-256 | | Yes | Yes |
| Kill-switch alerts on Slack or Telegram | | | Yes |

You do not need it to use the free tool, which has no account and no usage limit. The report ends with a short link to the hosted version, and `--no-cta` hides that link.

A kill-switch alert carries a link to your own stop endpoint. QuotaSeal does not stop your agent for you. Scan config files with the free tool first, or redact their keys before you send them to the server.

### Connect it

Your key is shown after checkout. Put it in the `QUOTASEAL_API_KEY` environment variable.

**Claude Code**

```bash
claude mcp add --transport http quotaseal https://tokenguard-mcp-v2.fhn82tjsds.workers.dev/mcp \
  --header 'Authorization: Bearer ${QUOTASEAL_API_KEY}'
```

Keep the single quotes: Claude Code then stores the name of the variable, not your key.

**Codex**

```bash
codex mcp add quotaseal --url https://tokenguard-mcp-v2.fhn82tjsds.workers.dev/mcp \
  --bearer-token-env-var QUOTASEAL_API_KEY
```

**Cursor**: [install in one click](https://cursor.com/en/install-mcp?name=quotaseal&config=eyJ1cmwiOiJodHRwczovL3Rva2VuZ3VhcmQtbWNwLXYyLmZobjgydGpzZHMud29ya2Vycy5kZXYvbWNwIiwiaGVhZGVycyI6eyJBdXRob3JpemF0aW9uIjoiQmVhcmVyICR7ZW52OlFVT1RBU0VBTF9BUElfS0VZfSJ9fQ%3D%3D), or add this to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "quotaseal": {
      "url": "https://tokenguard-mcp-v2.fhn82tjsds.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ${env:QUOTASEAL_API_KEY}" }
    }
  }
}
```

**n8n**: copy this node, paste it on the canvas, select a Bearer credential that holds your key, and connect it to an AI Agent node.

```json
{
  "nodes": [
    {
      "name": "QuotaSeal",
      "type": "@n8n/n8n-nodes-langchain.mcpClientTool",
      "typeVersion": 1.2,
      "position": [0, 0],
      "parameters": {
        "endpointUrl": "https://tokenguard-mcp-v2.fhn82tjsds.workers.dev/mcp",
        "serverTransport": "httpStreamable",
        "authentication": "bearerAuth",
        "options": {}
      }
    }
  ],
  "connections": {}
}
```

## How the numbers are computed

- **Loops**: same session, same model, answers of the same size, and a prompt that is repeated or grows by the same step each time. Only the calls after the 15th count as waste.
- **Cliffs**: what the request cost, minus what the same tokens cost below the threshold.
- **Caching**: assumes each call in a session extends the previous one, as chats and agents do. Cache writes are charged at the default cache lifetime, and an older prefix is not reused. Treat the amount as an upper bound.
- No dollar is counted twice: calls removed as loops leave the other two measures, and caching is measured at the short-context price.
- **Monthly** means the total of the export, times 30, divided by the days it covers. The report says so when it covers less than a week.
- Amounts with a `+` are price effects (Gemini's increase, DeepSeek's peak hours). They are not part of the waste.
- **Score**: starts at 100. Each finding removes a share of what is left: critical 30%, high 15%, medium 8%, low 3%, and half as much each time the same rule fires again. One critical finding caps the score at 40.

### Prices

List prices in USD per million tokens, checked on 2026-12-29. Your negotiated rates may differ. A model that is not in this table is reported as "not priced", never guessed.

| Model | Input | Output | Cached input | Worth knowing |
| --- | --- | --- | --- | --- |
| [claude-haiku-5.5](https://platform.claude.com/docs/en/about-claude/pricing) | $0.10 | $0.50 | $0.01 | Above 100,000 prompt tokens: $0.50 and $2.50 |
| [gpt-6-luna](https://developers.openai.com/api/docs/pricing) | $0.10 | $0.50 | $0.01 | Above 272,000 prompt tokens: $0.20 and $0.75 |
| [deepseek-v4.1-flash](https://api-docs.deepseek.com/quick_start/pricing) | $0.15 | $0.60 | $0.003 | Twice that at peak hours. The API calls it `deepseek-flash` |
| [claude-sonnet-5.6](https://platform.claude.com/docs/en/about-claude/pricing) | $2.00 | $10.00 | $0.10 | |
| [claude-opus-5.6](https://platform.claude.com/docs/en/about-claude/pricing) | $4.00 | $20.00 | $0.20 | |
| [gpt-6.3-astra](https://developers.openai.com/api/docs/pricing) | $8.00 | $40.00 | $0.40 | Above 272,000 prompt tokens: $16.00 and $60.00 |
| [gemini-3.8-flash](https://aistudio.google.com/docs/pricing) | $0.75 | $3.75 | $0.075 | From 2027-01-01: $1.50 and $7.50 |

A price changed? A pull request on [`src/pricing.js`](src/pricing.js) with a link to the official page is the most useful contribution you can make.

## What it cannot do

These are fixed rules, not a security audit. A clean report means none of the patterns above was found. A loop is a suspicion, not a proof. In source code, only known key formats are reported, because variable names alone raise too many false alarms. The spend audit leaves out taxes, tool fees and cache storage. DeepSeek charges off-peak prices on Chinese public holidays, and the audit does not know those dates.

## Privacy

The npm package contains no network code, starts no process and writes no file. You can check:

```bash
grep -rnE "fetch\(|node:(http|https|http2|net|tls|dgram|dns|child_process|worker_threads)|writeFile|appendFile" bin src
```

It prints nothing. The GitHub Action adds one file, [`action/index.mjs`](action/index.mjs), which calls the GitHub API to write the pull request comment, and nothing else.

## Develop

```bash
npm test          # Node's built-in test runner, nothing to install
npm run sync      # after changing a link in src/config.js
```

MIT license.
