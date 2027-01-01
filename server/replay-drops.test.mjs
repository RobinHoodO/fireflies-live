import { test } from "node:test";
import assert from "node:assert/strict";
import { replay } from "./replay.mjs";
import { parseFeedRecord, stubModel } from "./replay-stub.mjs";

// Hand-made data only. Never a real meeting.
const turns = [{ t: 0, speaker: "A", text: "We need the report export first before the pilot starts." }];
const item = (text, quote = "report export first", extra = {}) => ({ id: null, type: "ask", text, quote, ...extra });

test("replay splits dropped items by cause, measured through the real fetchFeed", async () => {
  const reply = { items: [
    item("Who owns the export work", "this phrase is not in the window"), // no quote in window
    item("What does success look like for the pilot"), // kept
    item("What does success look like for the pilot"), // near dupe of the one above
    item("Which risks could block approval", "pilot starts"), // kept (2nd new)
    item("When can the team start", "before the pilot"), // past 2 new per pulse
    { id: "x", type: "ask", text: "bad id" }, // refused by the first filter
  ] };
  const out = await replay(turns, { model: async () => JSON.stringify(reply) });
  assert.equal(out.items, 2);
  assert.equal(out.dropped, 4);
  assert.deepEqual(out.droppedBy, { nearDupe: 1, maxPerPulse: 1, noQuote: 1, other: 1 });
});

test("a feedFn without the stats argument puts every drop under other", async () => {
  const reply = { items: [item("Who owns the export work", "this phrase is not in the window")] };
  const { fetchFeed } = await import("../v2/backend.ts");
  const out = await replay(turns, { model: async () => JSON.stringify(reply), feedFn: (ctx, key, opts, model, existing) => fetchFeed(ctx, key, opts, model, existing) });
  assert.deepEqual(out.droppedBy, { nearDupe: 0, maxPerPulse: 0, noQuote: 0, other: 1 });
});

test("loader lowercases kind and refuses an unknown kind with a code and no item text", () => {
  assert.equal(parseFeedRecord({ items: [{ kind: "ASK", text: "x y", at: 0 }] })[0].kind, "ask");
  assert.throws(() => parseFeedRecord({ items: [{ kind: "idea", text: "SECRET-TEXT", at: 0 }] }), e => e.code === "UNKNOWN_KIND" && !e.message.includes("SECRET"));
  assert.throws(() => stubModel({ items: [{ kind: "idea", text: "SECRET-TEXT", at: 0 }] }, turns), e => e.code === "UNKNOWN_KIND");
});
