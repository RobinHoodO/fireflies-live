// Replay eval: feed a saved transcript through the real fetchFeed, turn by turn,
// and print a JSON score. The model is injected (`model(messages) -> raw text`), so
// tests and the default CLI run never reach a real provider.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchFeed } from "../v2/backend.ts";
import { isNearDupe, transcriptContext } from "../v2/feed.ts";
import { FAST_MODELS } from "../v2/data.ts";

// The app's own pulse settings. App.tsx keeps them as inline literals (v2/ is off limits
// to this lane), so replay-app.test.mjs reads App.tsx and fails if these drift.
export const PULSE_SECS = 12; // App.tsx: rate default "12s"
export const WINDOW_LINES = 40; // App.tsx: transcriptContext(lines, 40)
export const FEED_MODEL = FAST_MODELS[0].id; // App.tsx: fastModel default; the feed pulse uses it

const REPEAT_OVERLAP = 0.6; // Jaccard word overlap at which two items count as a repeat
export const ASK_REPEAT_OVERLAP = 0.45; // the diagnosis measure: the app's near-dupe rule (shared / smaller word set)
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
  const asks = items.filter(i => i.type === "ask");
  const askRepeats = asks.filter((item, i) => isNearDupe(item.text, "ask", asks.slice(0, i), ASK_REPEAT_OVERLAP)).length;
  const sum = latenciesMs.reduce((a, b) => a + b, 0);
  return {
    items: items.length,
    done: items.filter(i => i.done).length,
    repeats,
    asks: asks.length,
    askRepeats,
    doShare: items.length ? items.filter(i => i.type === "do").length / items.length : 0,
    itemsPerMin: durationSec > 0 ? items.length / (durationSec / 60) : 0,
    firstItemSec: items.length ? Math.min(...items.map(i => i.at)) : null,
    meanLatencyMs: latenciesMs.length ? sum / latenciesMs.length : 0,
  };
}

// Which turns start a pulse. Like the app: a pulse needs a new line and `pulseSecs` since the
// last pulse. `maxPulses` (a cost cap, off by default) thins them; the last pulse is kept.
export function pulseSchedule(turns, { pulseSecs = PULSE_SECS, maxPulses = Infinity } = {}) {
  const due = [];
  let last = -Infinity;
  turns.forEach((t, i) => { if (t.t - last >= pulseSecs) { due.push(i); last = t.t; } });
  if (due.length <= maxPulses) return due;
  const step = Math.ceil(due.length / maxPulses);
  const thin = due.filter((_, k) => (k + 1) % step === 0);
  return thin.at(-1) === due.at(-1) ? thin : [...thin, due.at(-1)];
}

// fetchFeed reaches the model through global fetch, so the stub swaps that for one call.
// `feedFn` lets a run use another copy of fetchFeed (the pre-#38 code in a worktree).
// `shouldStop` is checked before every pulse (the real-model budget stop).
export async function replay(turns, { model, model_name = FEED_MODEL, maxPulses = Infinity, pulseSecs = PULSE_SECS, shouldStop = () => false, feedFn = fetchFeed }) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const raw = await model(body.messages, body);
    try { offered = JSON.parse(raw).items.length; } catch { offered = 0; }
    return new Response(JSON.stringify({ choices: [{ message: { content: raw } }] }), { status: 200 });
  };
  const feed = [];
  const latenciesMs = [];
  let offered = 0;
  let dropped = 0;
  const causes = { nearDupe: 0, maxPerPulse: 0, noQuote: 0 }; // filled by fetchFeed; another copy of it may not fill it
  try {
    for (const i of pulseSchedule(turns, { pulseSecs, maxPulses })) {
      if (shouldStop()) break;
      const ctx = transcriptContext(turns.slice(0, i + 1), WINDOW_LINES);
      const started = performance.now();
      const result = await feedFn(ctx, "stub", OPTS, model_name, feed.map(f => ({ ...f, votes: 0, source: "ai" })), causes);
      latenciesMs.push(performance.now() - started);
      dropped += Math.max(0, offered - (result?.items?.length ?? 0)); // items the model sent that fetchFeed did not keep
      for (const u of result?.items ?? []) {
        const hit = u.id === null ? null : feed.find(f => f.id === u.id);
        if (hit) { if (u.text) hit.text = u.text; if (u.status === "done") hit.done = true; }
        else if (u.id === null && u.type) feed.push({ id: feed.length + 1, type: u.type, text: u.text, at: turns[i].t });
      }
    }
  } finally { globalThis.fetch = realFetch; }
  return { ...scoreFeed({ items: feed, durationSec: turns.at(-1)?.t ?? 0, latenciesMs }), pulses: latenciesMs.length, dropped, droppedBy: { ...causes, other: dropped - causes.nearDupe - causes.maxPerPulse - causes.noQuote } };
}

// CLI: node server/replay.mjs <transcript.json>. The file holds `turns` and `stub`
// (canned model replies, one per turn). A real-model run is a separate, approved step.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) { console.error("usage: node server/replay.mjs <transcript.json>"); process.exit(2); }
  let turns, stub;
  try { ({ turns, stub } = JSON.parse(readFileSync(file, "utf8"))); }
  catch (e) { console.error(`replay failed (${e?.code ?? "error"})`); process.exit(1); } // never print e.message: it can hold file text
  if (stub.length < turns.length) { console.error(`stub has ${stub.length} replies for ${turns.length} turns`); process.exit(2); }
  let n = 0;
  console.log(JSON.stringify(await replay(turns, { model: async () => JSON.stringify(stub[n++]) }), null, 2));
}
