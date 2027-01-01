import { test } from "node:test";
import assert from "node:assert/strict";
import { replay } from "./replay.mjs";
import { droppedOverflow, parseFeedRecord, stubModel, stubReplies } from "./replay-stub.mjs";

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

test("droppedOverflow counts saved items beyond 8 in one pulse", () => {
  const ten = { items: Array.from({ length: 10 }, (_, i) => ({ kind: "note", text: `Note ${i}`, at: 0 })) };
  assert.equal(droppedOverflow(stubReplies(ten, turns)), 2);
  assert.equal(droppedOverflow(stubReplies(record, turns)), 0);
});
