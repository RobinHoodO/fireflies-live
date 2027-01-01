// Replay eval: feed a saved transcript through the real fetchFeed, turn by turn,
// and print a JSON score. The model is injected (`model(messages) -> raw text`), so
// tests and the default CLI run never reach a real provider.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchFeed } from "../v2/backend.ts";

const REPEAT_OVERLAP = 0.6; // Jaccard word overlap at which two items count as a repeat
const OPTS = { context: "", goal: "", bundleHint: "", meetingTitle: "Replay", meetingType: "neutral", hostName: "Robin", agenda: false, commands: false };

const words = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
function overlap(a, b) {
  const x = words(a), y = words(b);
  const shared = [...x].filter(w => y.has(w)).length;
  const union = x.size + y.size - shared;
  return union ? shared / union : 0;
}

export function scoreFeed({ items, durationSec, latenciesMs }) {
  const repeats = items.filter((item, i) => items.slice(0, i).some(prev => overlap(prev.text, item.text) >= REPEAT_OVERLAP)).length;
  const sum = latenciesMs.reduce((a, b) => a + b, 0);
  return {
    items: items.length,
    done: items.filter(i => i.done).length,
    repeats,
    doShare: items.length ? items.filter(i => i.type === "do").length / items.length : 0,
    itemsPerMin: durationSec > 0 ? items.length / (durationSec / 60) : 0,
    firstItemSec: items.length ? Math.min(...items.map(i => i.at)) : null,
    meanLatencyMs: latenciesMs.length ? sum / latenciesMs.length : 0,
  };
}

// fetchFeed reaches the model through global fetch, so the stub swaps that for one call.
// `maxPulses` spreads at most N model calls over the meeting (last turn always pulses);
// `shouldStop` is checked before every pulse (the real-model budget stop).
export async function replay(turns, { model, model_name = "replay/stub", maxPulses = Infinity, shouldStop = () => false }) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const raw = await model(body.messages, body);
    return new Response(JSON.stringify({ choices: [{ message: { content: raw } }] }), { status: 200 });
  };
  const feed = [];
  const latenciesMs = [];
  const step = Math.max(1, Math.ceil(turns.length / maxPulses));
  try {
    for (let i = 0; i < turns.length; i++) {
      if ((i + 1) % step !== 0 && i !== turns.length - 1) continue;
      if (shouldStop()) break;
      const ctx = turns.slice(0, i + 1).map(t => `[${t.speaker}]: ${t.text}`).join("\n");
      const started = performance.now();
      const result = await fetchFeed(ctx, "stub", OPTS, model_name, feed.map(f => ({ ...f, votes: 0, source: "ai" })));
      latenciesMs.push(performance.now() - started);
      for (const u of result?.items ?? []) {
        const hit = u.id === null ? null : feed.find(f => f.id === u.id);
        if (hit) { if (u.text) hit.text = u.text; if (u.status === "done") hit.done = true; }
        else if (u.id === null && u.type) feed.push({ id: feed.length + 1, type: u.type, text: u.text, at: turns[i].t });
      }
    }
  } finally { globalThis.fetch = realFetch; }
  return { ...scoreFeed({ items: feed, durationSec: turns.at(-1)?.t ?? 0, latenciesMs }), pulses: latenciesMs.length };
}

// CLI: node server/replay.mjs <transcript.json>. The file holds `turns` and `stub`
// (canned model replies, one per turn). A real-model run is a separate, approved step.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) { console.error("usage: node server/replay.mjs <transcript.json>"); process.exit(2); }
  const { turns, stub } = JSON.parse(readFileSync(file, "utf8"));
  if (stub.length < turns.length) { console.error(`stub has ${stub.length} replies for ${turns.length} turns`); process.exit(2); }
  let n = 0;
  console.log(JSON.stringify(await replay(turns, { model: async () => JSON.stringify(stub[n++]) }), null, 2));
}
