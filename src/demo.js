// quotaseal-ignore-file: everything below is fictional and deliberately wrong.
//
// Project scanned by `quotaseal --demo`. It only exists in memory: nothing is written to disk.
const FAKE_KEY = ["sk", "proj", "T7hQ2mXv9LpR4nZs8WkB3yFd6JcG1aEu"].join("-"); // assembled here, so no key-shaped string sits in the repository

export const DEMO_FILES = [
  { path: ".env", kind: "env", status: "tracked", text: `NODE_ENV=production\nOPENAI_API_KEY=${FAKE_KEY}\nANTHROPIC_API_KEY=\${ANTHROPIC_API_KEY}\n` },
  {
    path: "docker-compose.yml", kind: "compose", status: "tracked", text: `services:
  n8n:
    image: n8nio/n8n:2.4.0
    ports:
      - "5678:5678"
  postgres:
    image: postgres:18
    ports:
      - "127.0.0.1:5432:5432"
`,
  },
  {
    path: "litellm_config.yaml", kind: "litellm", status: "tracked", text: `model_list:
  - model_name: summarizer
    litellm_params:
      model: gemini/gemini-3.8-flash
      api_key: os.environ/GEMINI_API_KEY
`,
  },
  {
    path: "agents/crm_sync.py", kind: "code", status: "tracked", text: `import requests
from anthropic import Anthropic
from tenacity import retry, stop_after_delay

client = Anthropic()


@retry(stop=stop_after_delay(60))
def update_deal(deal):
    requests.post("https://crm.example.com/deals", json=deal, timeout=10)


def run(messages):
    while True:
        reply = client.messages.create(model="claude-opus-5-6", messages=messages, max_tokens=1024)
        messages.append({"role": "assistant", "content": reply.content})
        update_deal(parse(reply))
`,
  },
];
