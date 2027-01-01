// Stub replies from a saved feed. The record is read at run time, from where it lives;
// it is never committed. Input shape (JSON):
//   { "items": [ { "kind": "ask"|"do"|"note"|..., "text": "<item text>", "at": <seconds into the meeting> } ] }
// Each item goes into the last pulse at or before its `at` (a pulse made it); an item before the first pulse goes into the first.
// Pass the same `opts` (pulseSecs, maxPulses) to replay() and here, or replies fall out of step.
// The quote comes from the turn the pulse starts on, so the quote rule sees a real phrase.
// Errors name a field and an index, never a value.
import { pulseSchedule } from "./replay.mjs";

export function parseFeedRecord(record) {
  const items = record?.items;
  if (!Array.isArray(items)) throw new Error("feed record: items must be an array");
  return items.map((x, i) => {
    if (typeof x?.kind !== "string" || !x.kind) throw new Error(`feed record: item ${i} has no kind`);
    if (typeof x.text !== "string" || !x.text.trim()) throw new Error(`feed record: item ${i} has no text`);
    if (!Number.isFinite(x.at) || x.at < 0) throw new Error(`feed record: item ${i} has no valid at`);
    return { kind: x.kind, text: x.text, at: x.at };
  });
}

export function stubReplies(record, turns, opts) {
  const items = parseFeedRecord(record);
  const due = pulseSchedule(turns, opts);
  const replies = due.map(() => ({ items: [] }));
  for (const item of items) {
    if (!due.length) break;
    const k = Math.max(0, due.findLastIndex(i => turns[i].t <= item.at));
    replies[k].items.push({ id: null, type: item.kind, text: item.text, quote: turns[due[k]].text.slice(0, 60) });
  }
  return replies;
}

// fetchFeed keeps at most 8 items per reply; the rest vanish. Count them so the numbers are not read as complete.
export const droppedOverflow = replies => replies.reduce((n, r) => n + Math.max(0, r.items.length - 8), 0);

// A model function for replay(): one reply per call, in order.
export function stubModel(record, turns, opts) {
  const replies = stubReplies(record, turns, opts);
  let n = 0;
  return async () => JSON.stringify(replies[n++] ?? { items: [] });
}
