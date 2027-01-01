import { test } from "node:test";
import assert from "node:assert/strict";
import { replay } from "./replay.mjs";
import { fetchFeed } from "../v2/backend.ts";
import { parseFeedRecord, stubModel, stubReplies } from "./replay-stub.mjs";

// Hand-made data only. Never a real meeting.
const turns = [
  { t: 0, speaker: "A", text: "We should agree the pilot scope today." },
  { t: 20, speaker: "B", text: "We need the report export first." },
  { t: 40, speaker: "A", text: "What is the budget for the pilot?" },
];
const record = { items: [
  { kind: "ask", text: "What does success look like for the pilot", at: 0 },
  { kind: "do", text: "Send the export timeline", at: 15 },
  { kind: "note", text: "Budget still open", at: 999 },
] };

test("stubReplies puts each saved item into the last pulse at or before its time", () => {
  const replies = stubReplies({ items: [...record.items, { kind: "do", text: "Second task", at: 25 }] }, turns);
  assert.deepEqual(replies.map(r => r.items.map(i => i.type)), [["ask", "do"], ["do"], ["note"]]);
  assert.equal(replies[1].items[0].id, null);
  assert.equal(replies[1].items[0].quote, "We need the report export first.");
});

test("a saved feed replayed through fetchFeed gives back the saved items", async () => {
  const out = await replay(turns, { model: stubModel(record, turns) });
  assert.equal(out.pulses, 3);
  assert.equal(out.items, 3);
  assert.equal(out.asks, 1);
  assert.equal(out.doShare, 1 / 3);
});

test("parseFeedRecord rejects bad records with a field name and never the value", () => {
  assert.throws(() => parseFeedRecord({}), /items must be an array/);
  assert.throws(() => parseFeedRecord({ items: [{ kind: "ask", text: "SECRET-TEXT", at: -1 }] }), e => /item 0 has no valid at/.test(e.message) && !e.message.includes("SECRET"));
  assert.throws(() => parseFeedRecord({ items: [{ kind: "ask", text: " ", at: 1 }] }), /item 0 has no text/);
  assert.throws(() => parseFeedRecord({ items: [{ text: "x", at: 1 }] }), /item 0 has no kind/);
});

test("dropped = offered - kept per pulse, measured through the real fetchFeed (no copied limit)", async () => {
  const texts = ["Confirm pricing tiers", "Plan staged rollout", "Agree budget ceiling", "Check legal terms", "Schedule hiring round", "Review security audit", "Share product roadmap", "Book training sessions", "Assign support owner", "Set launch date"];
  const ten = { items: texts.map(text => ({ kind: "note", text, at: 0 })) };
  let kept = 0;
  const feedFn = async (...a) => { const r = await fetchFeed(...a); kept += r?.items?.length ?? 0; return r; };
  const out = await replay(turns, { model: stubModel(ten, turns), feedFn });
  assert.ok(kept > 0 && kept < 10, `kept ${kept}`);
  assert.equal(out.dropped, 10 - kept);
  assert.equal((await replay(turns, { model: stubModel(record, turns) })).dropped, 0);
});
