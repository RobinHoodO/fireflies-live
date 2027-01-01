import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIntentions, mergeIntentions, parseClose, applyMarks, sideTally, type Intention } from "./intentions.ts";

const ai = (id: number, text: string, side = "Dana"): Intention => ({ id, side, text, kind: "intention", source: "ai" });
const mine = (id: number, text: string): Intention => ({ id, side: "Robin", text, kind: "intention", source: "you" });

test("parseIntentions reads fenced JSON and drops malformed rows", () => {
  const raw = '```json\n{"items":[{"id":null,"side":"Dana","text":"Get a fixed price","kind":"intention"},{"id":2,"side":"Dana","text":"Assumes legal signs off","kind":"assumption"},{"text":""},{"side":"x"},7]}\n```';
  assert.deepEqual(parseIntentions(raw), [
    { id: null, side: "Dana", text: "Get a fixed price", kind: "intention" },
    { id: 2, side: "Dana", text: "Assumes legal signs off", kind: "assumption" },
  ]);
});

test("parseIntentions gives [] for garbage and for an error banner", () => {
  assert.deepEqual(parseIntentions("not json"), []);
  assert.deepEqual(parseIntentions('⚠ Model "x" returned no response (HTTP 500).'), []);
});

test("merge never rewrites a host-written item, but keeps its served mark", () => {
  const prev = [{ ...mine(1, "Close the deal today"), served: "partly" as const }];
  const out = mergeIntentions(prev, [{ id: 1, side: "Dana", text: "AI rewrite", kind: "assumption" }]);
  assert.deepEqual(out, prev);
});

test("merge refines an AI item in place and adds new ones with fresh ids", () => {
  const out = mergeIntentions([ai(1, "old")], [
    { id: 1, side: "Dana", text: "new wording", kind: "intention" },
    { id: null, side: "Sam", text: "Keep the team small", kind: "assumption" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].text, "new wording");
  assert.equal(out[1].id, 2);
  assert.equal(out[1].source, "ai");
});

test("merge skips an AI restatement of an existing item and caps the list", () => {
  assert.equal(mergeIntentions([mine(1, "Close the deal")], [{ id: null, side: "Robin", text: " close the DEAL. ", kind: "intention" }]).length, 1);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: null, side: "A", text: `thing ${i}`, kind: "intention" as const }));
  assert.equal(mergeIntentions([], many).length, 12);
});

test("parseClose keeps only valid marks and trims the three answers", () => {
  const raw = '{"arc":" tense, then warm ","metaphor":"A slow handshake","marks":[{"id":1,"served":"partly","note":"half"},{"id":2,"served":"maybe"},{"id":"x","served":"served"}],"sides":[{"side":"Dana","summary":"Mostly heard"},{"side":""}]}';
  assert.deepEqual(parseClose(raw), {
    arc: "tense, then warm", metaphor: "A slow handshake",
    marks: [{ id: 1, served: "partly", note: "half" }],
    sides: [{ side: "Dana", summary: "Mostly heard" }],
  });
  assert.equal(parseClose("nope"), null);
  assert.equal(parseClose('{"arc":"","metaphor":""}'), null);
});

test("applyMarks sets served on host and AI items without touching text", () => {
  const out = applyMarks([ai(1, "a"), mine(2, "b")], [{ id: 1, served: "served", note: "" }, { id: 2, served: "not", note: "" }]);
  assert.deepEqual(out.map(i => [i.text, i.served]), [["a", "served"], ["b", "not"]]);
});

test("sideTally counts marks per side and leaves unmarked out", () => {
  const list = [{ ...ai(1, "a"), served: "served" as const }, { ...ai(2, "b"), served: "not" as const }, ai(3, "c"), { ...mine(4, "d"), served: "partly" as const }];
  assert.deepEqual(sideTally(list), [
    { side: "Dana", served: 1, partly: 0, not: 1 },
    { side: "Robin", served: 0, partly: 1, not: 0 },
  ]);
});

test("merge does not bring back an item the host removed", () => {
  assert.deepEqual(mergeIntentions([], [{ id: 5, side: "Dana", text: "gone", kind: "intention" }]), []);
});

test("merge tells apart different non-Latin items", () => {
  const out = mergeIntentions([], [
    { id: null, side: "Иван", text: "Получить цену", kind: "intention" },
    { id: null, side: "Иван", text: "Закрыть сделку", kind: "intention" },
  ]);
  assert.equal(out.length, 2);
});
