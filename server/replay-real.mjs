// Real-model replay: the adapter sends the request fetchFeed makes to OpenRouter and
// keeps a hard spend budget. Output is numbers only: no transcript text, no key.
// CLI (run through oprun so the key is in the environment, never on the command line):
//   node server/replay-real.mjs --dir <transcripts dir> --index N --model <slug> --budget 0.3 [--max-pulses 20]
// `--index` is 1-based over the sorted directory listing, so output never names a file.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { replay } from "./replay.mjs";

const URL_ = "https://openrouter.ai/api/v1/chat/completions";

// Stop before a call that could pass the limit: assume it costs 1.5x the dearest call so far
// (the prompt grows every pulse). A call whose cost is unknown halts the run for good.
// shortcut: the first call is never blocked, so a run can pass a budget smaller than one call.
export function createBudget(limit) {
  let spent = 0, calls = 0, maxCost = 0, halted = false;
  return {
    halt() { halted = true; },
    add(cost) { spent += cost; calls++; maxCost = Math.max(maxCost, cost); },
    spent: () => spent,
    calls: () => calls,
    stopped: () => halted || spent + maxCost * 1.5 > limit,
  };
}

export function openRouterModel({ apiKey, budget, fetchImpl = fetch }) {
  return async (messages, body = {}) => {
    if (budget.stopped()) throw new Error("budget stop");
    const res = await fetchImpl(URL_, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: body.model, messages, max_tokens: body.maxTokens ?? 400, temperature: body.temperature ?? 0.7, usage: { include: true } }),
    });
    // Status only: a provider error body could echo the prompt.
    if (!res.ok) { budget.halt(); throw new Error(`OpenRouter HTTP ${res.status}`); }
    const data = await res.json().catch(() => null);
    const cost = data?.usage?.cost;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) { budget.halt(); throw new Error("reply has no usage.cost; cannot keep the budget"); }
    budget.add(cost);
    return data?.choices?.[0]?.message?.content ?? "";
  };
}

// "**Name** *[mm:ss]*: text", "Name: text". No timestamp: 5 s per turn.
export function parseTranscript(raw) {
  const turns = [];
  let open = null; // "**Name** [m:ss]" header line: the text follows on the next lines
  for (const line of raw.split("\n")) {
    const h = line.match(/^\s*\*\*([^*]{1,40})\*\*\s*\[(?:(\d+):)?(\d+):(\d+)\]\s*$/);
    if (h) { open = { t: Number(h[2] ?? 0) * 3600 + Number(h[3]) * 60 + Number(h[4]), speaker: h[1].trim(), text: "" }; turns.push(open); continue; }
    if (open && line.trim() && !/^\s*\**[^:*\[\]#][^:*\[\]]{0,40}?\**\s*(?:\*?\[[\d:]+\]\*?)?\s*:\**\s+\S/.test(line) && !/^\s*#/.test(line)) { open.text = (open.text + " " + line.trim()).trim(); continue; }
    const m = line.match(/^\s*\**([^:*\[\]#][^:*\[\]]{0,40}?)\**\s*(?:\*?\[(?:(\d+):)?(\d+):(\d+)\]\*?)?\s*:\**\s+(\S.*)$/);
    if (!m || /^https?$/i.test(m[1].trim())) continue;
    const t = m[4] === undefined ? turns.length * 5 : Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
    open = null;
    turns.push({ t, speaker: m[1].trim(), text: m[5].trim() });
  }
  return turns.filter(t => t.text);
}

const flag = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  const [dir, index, model, budgetUsd] = [flag("dir"), Number(flag("index")), flag("model"), Number(flag("budget"))];
  const maxPulses = Number(flag("max-pulses", Infinity));
  if (!apiKey || !dir || !Number.isInteger(index) || index < 1 || !model || !(budgetUsd > 0) || !(maxPulses >= 1)) { console.error("usage: OPENROUTER_API_KEY=... node server/replay-real.mjs --dir D --index N --model M --budget USD [--max-pulses N]"); process.exit(2); }
  try {
    const file = readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && /\.(md|txt)$/.test(e.name)).map(e => e.name).sort()[index - 1];
    if (!file) { console.error("no transcript at that index"); process.exit(2); }
    const turns = parseTranscript(readFileSync(join(dir, file), "utf8"));
    const budget = createBudget(budgetUsd);
    const score = await replay(turns, { model: openRouterModel({ apiKey, budget }), model_name: model, maxPulses, shouldStop: budget.stopped });
    console.log(JSON.stringify({ transcript: `T${index}`, model, turns: turns.length, ...score, calls: budget.calls(), spentUsd: Number(budget.spent().toFixed(4)), budgetStop: budget.stopped() }));
  } catch (e) { console.error(`replay failed (${e?.code ?? "error"})`); process.exit(1); } // never print e.message: it can hold a path
}
