import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { replay, scoreFeed } from "./replay.mjs";

const sample = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/replay-sample.json", import.meta.url)), "utf8"));
const stubModel = () => { let i = 0; return async () => JSON.stringify(sample.stub[i++]); };

test("scoreFeed counts repeats, do share, items per minute and first-item timing", () => {
  const score = scoreFeed({
    items: [
      { text: "What does success look like for the pilot?", type: "ask", at: 0 },
      { text: "What does success look like for this pilot?", type: "ask", at: 30 },
      { text: "Send the timeline", type: "do", at: 30 },
      { text: "Budget noted", type: "note", at: 120 },
    ],
    durationSec: 120, latenciesMs: [10, 30],
  });
  assert.deepEqual(score, { items: 4, done: 0, repeats: 1, asks: 2, askRepeats: 1, doShare: 0.25, itemsPerMin: 2, firstItemSec: 0, meanLatencyMs: 20 });
});

test("scoreFeed of an empty feed is all zeros, no NaN", () => {
  assert.deepEqual(scoreFeed({ items: [], durationSec: 0, latenciesMs: [] }),
    { items: 0, done: 0, repeats: 0, asks: 0, askRepeats: 0, doShare: 0, itemsPerMin: 0, firstItemSec: null, meanLatencyMs: 0 });
});

test("replay runs the sample through fetchFeed with a stubbed model and scores it", async () => {
  const score = await replay(sample.turns, { model: stubModel() });
  // The stub also sends a repeat, two items with no real quote, and a third new item
  // in one pulse; the quote, dedupe and per-pulse cap rules drop all four.
  assert.equal(score.items, 4);
  assert.equal(score.done, 1);
  assert.equal(score.repeats, 0);
  assert.equal(score.doShare, 0.5);
  assert.equal(score.itemsPerMin, 2);
  assert.equal(score.firstItemSec, 0);
});

test("replay restores global fetch and survives a model that fails", async () => {
  const before = globalThis.fetch;
  const score = await replay(sample.turns, { model: async () => "not json" });
  assert.equal(globalThis.fetch, before);
  assert.equal(score.items, 0);
});

test("replay restores global fetch when the model throws", async () => {
  const before = globalThis.fetch;
  const score = await replay(sample.turns, { model: async () => { throw new Error("boom"); } });
  assert.equal(globalThis.fetch, before);
  assert.equal(score.items, 0);
});

test("#48: a broken transcript file exits 1 and prints no text from it", () => {
  const file = join(mkdtempSync(join(tmpdir(), "replay48-")), "bad.json");
  writeFileSync(file, '{"turns": [ hunter2-secret-word');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./replay.mjs", import.meta.url)), file], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr.trim(), "replay failed (error)");
  assert.ok(!(r.stdout + r.stderr).includes("hunter2"));
});
