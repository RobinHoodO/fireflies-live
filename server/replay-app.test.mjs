import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { FEED_MODEL, PULSE_SECS, WINDOW_LINES, ASK_REPEAT_OVERLAP, pulseSchedule, replay, scoreFeed } from "./replay.mjs";

const app = readFileSync(fileURLToPath(new URL("../v2/App.tsx", import.meta.url)), "utf8");

test("the replay settings are the ones v2/App.tsx uses (drift guard)", () => {
  assert.equal(PULSE_SECS, Number(app.match(/useState<string>\(SAVED\.rate \?\? "(\d+)s"\)/)?.[1]));
  assert.equal(WINDOW_LINES, Number(app.match(/const ctx = transcriptContext\(lines, (\d+)\);\s*\n\s*const existing = feedRef/)?.[1]));
  assert.equal(FEED_MODEL, app.match(/useState<string>\(\(\) => FAST_MODELS\.some\(m => m\.id === SAVED\.fastModel\) \? SAVED\.fastModel : "([^"]+)"\)/)?.[1]);
});

test("scoreFeed counts ask repeats at 45% word overlap, the app's near-dupe rule", () => {
  const ask = text => ({ type: "ask", text, at: 0 });
  // the shorter ask is fully inside the longer one, and the unrelated ask is not a repeat
  const a = scoreFeed({ items: [ask("what is your pilot budget"), ask("what is your budget"), ask("which risks block approval")], durationSec: 60, latenciesMs: [] });
  assert.equal(a.askRepeats, 1);
  // shared 3 / smaller set 6 = 0.5 (>= 0.45); Jaccard 3 / 9 = 0.33 (< 0.6)
  const b = scoreFeed({ items: [ask("alpha beta gamma delta epsilon zeta"), ask("alpha beta gamma one two three")], durationSec: 60, latenciesMs: [] });
  assert.equal(b.askRepeats, 1);
  assert.equal(b.repeats, 0);
  // a "do" that repeats an ask is not an ask repeat; asks only
  const c = scoreFeed({ items: [ask("alpha beta gamma delta"), { type: "do", text: "alpha beta gamma delta", at: 0 }], durationSec: 60, latenciesMs: [] });
  assert.equal(c.askRepeats, 0);
  assert.equal(c.asks, 1);
  assert.equal(ASK_REPEAT_OVERLAP, 0.45);
});

test("pulseSchedule pulses on a new line once pulseSecs passed; maxPulses thins it and keeps the last", () => {
  const turns = [0, 5, 12, 13, 30, 41, 60].map(t => ({ t, speaker: "A", text: "x" }));
  assert.deepEqual(pulseSchedule(turns), [0, 2, 4, 6]);
  assert.deepEqual(pulseSchedule(turns, { pulseSecs: 0 }), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(pulseSchedule(turns, { maxPulses: 2 }), [2, 6]);
});

test("replay sends the app's model id and only the last WINDOW_LINES lines, with no pulse cap", async () => {
  const turns = Array.from({ length: 60 }, (_, i) => ({ t: i * 20, speaker: "A", text: `line-number-${i}-end` }));
  const seen = [];
  const out = await replay(turns, { model: async (messages, body) => { seen.push({ body, user: messages.at(-1).content }); return JSON.stringify({ items: [] }); } });
  assert.equal(out.pulses, 60);
  assert.ok(seen.every(s => s.body.model === FEED_MODEL));
  assert.ok(seen.at(-1).user.includes("line-number-59-end"));
  assert.ok(seen.at(-1).user.includes("line-number-20-end"));
  assert.ok(!seen.at(-1).user.includes("line-number-19-end"));
});
