// The live feed: suggestions (ask/do/note/command) and agenda points
// (topic/clarify/branch) are ONE list with one priority ladder.
// Pure helpers only — the React state lives in App.tsx.
// .ts extension: this module is also loaded directly by `node --test`.
import { type FeedType } from "./backend.ts";
import { hostNodeId, type GraphNode } from "./graph.ts";

// `live` only means something for possibilities (see below): true while the
// question could still naturally be asked, false once the moment has passed.
export type FeedItem = { id: number; type: FeedType; text: string; t: number; status?: "done"; outcome?: string; votes: number; source: "ai" | "you"; live?: boolean };
export type FeedSort = "priority" | "newest" | "oldest" | "type" | "open";

export const FEED_SORTS: FeedSort[] = ["priority", "newest", "oldest", "type", "open"];

// Priority is the blend of the two signals. Robin's votes are human intuition
// and win outright — an upvoted item floats back to the top through every later
// AI re-ranking. The AI's ranking (the incoming array order) only breaks ties.
// Handled items sink to the bottom.
export function prioritize(items: FeedItem[]) {
  return [...items].sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || b.votes - a.votes);
}

// Re-seat items into the AI's ranking; anything it didn't rank keeps its
// relative place after the ranked ones (it is never dropped).
export function applyOrder(items: FeedItem[], order: number[]) {
  const seen = new Set<number>();
  const ranked = order.reduce<FeedItem[]>((acc, id) => {
    const item = items.find(x => x.id === id);
    if (item && !seen.has(id)) { seen.add(id); acc.push(item); }
    return acc;
  }, []);
  return [...ranked, ...items.filter(x => !seen.has(x.id))];
}

// The AI paraphrases its own live suggestions constantly — "map ZK model to
// Robin" and "map ZK-proof model to Robin" arrive minutes apart as separate
// items. Exact-match dedupe never catches those, and each paraphrase costs a
// feed slot, which is how a real note gets pushed off the end. Word overlap
// against the shorter item (containment, so a restatement with extra preamble
// still matches) is enough; same type only, since a Note recording what was
// said is not the Ask that prompted it.
// ponytail: bag-of-words, no stemming — 0.6 was tuned against the 2026-08-07
// Max feed (8/60 dropped, all genuine); lowered to 0.45 on 2027-01-01 after
// 16 of 36 asks on the 23 Nov meeting overlapped an earlier one by 45%+. Reach for embeddings only if it misses.
const feedWords = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

export function isNearDupe(text: string, type: FeedType, items: Pick<FeedItem, "type" | "text">[], threshold = 0.45) {
  const a = feedWords(text);
  if (!a.size) return false;
  return items.some(item => {
    if (item.type !== type) return false;
    const b = feedWords(item.text);
    if (!b.size) return false;
    let shared = 0;
    for (const w of a) if (b.has(w)) shared++;
    return shared / Math.min(a.size, b.size) >= threshold;
  });
}

// Seat a new item at the AI's 1-based rank in the feed (clamped); no rank = top.
export function insertAt(items: FeedItem[], item: FeedItem, rank?: number) {
  const at = rank ? Math.min(Math.max(rank - 1, 0), items.length) : 0;
  return [...items.slice(0, at), item, ...items.slice(at)];
}

// Fireflies' realtime ASR auto-detects language per chunk and can lock a
// speaker to the wrong one. On 2026-08-07 Robin's entire side came through as
// Cyrillic fragments — 264 garbage words where the final transcript had 1616
// of English — so the copilot spent an hour advising on a one-sided
// conversation and re-asking questions Robin had already asked. Nothing
// client-side can fix the stream; the fix is to say so, loudly, while there is
// still time to restart the bot.
export function garbledSpeakers(lines: { speaker: string; text: string }[], minLines = 6) {
  const stats = new Map<string, { lines: number; bad: number }>();
  for (const l of lines) {
    const s = stats.get(l.speaker) ?? { lines: 0, bad: 0 };
    s.lines++;
    // Non-Latin script where the rest of the call is Latin = wrong language lock.
    if (/[\p{sc=Cyrillic}\p{sc=Greek}\p{sc=Arabic}\p{sc=Hebrew}]/u.test(l.text)) s.bad++;
    stats.set(l.speaker, s);
  }
  return [...stats].filter(([, s]) => s.lines >= minLines && s.bad / s.lines >= 0.3).map(([speaker]) => speaker);
}

// Every transcript we hand a model goes through here, so a speaker the stream
// is mangling never reaches one. Dropping their lines beats sending them:
// Cyrillic noise reads to the model BOTH as Robin being silent and as Robin
// having said something, which is how the 2026-08-07 call produced 26 Asks
// aimed at questions he had already asked. The header says the side is unheard
// so the model stops inferring from its absence.
// ponytail: whole-transcript detection, per-window filter — nothing here can
// repair the stream, only keep it from poisoning the advice.
export function transcriptContext(lines: { speaker: string; text: string }[], window: number) {
  const bad = garbledSpeakers(lines);
  const usable = bad.length ? lines.filter(l => !bad.includes(l.speaker)) : lines;
  const body = usable.slice(-window).map(l => `[${l.speaker}]: ${l.text}`).join("\n");
  if (!bad.length) return body;
  // 2026-07-31: every speaker garbled, so `body` is empty. The header alone is
  // the honest input — better than handing the model an hour of noise.
  const head = `[TRANSCRIPTION FAILING]: ${bad.join(", ")} ${bad.length > 1 ? "are" : "is"} talking, but the service is returning their audio in the wrong language, so their words are missing below. Treat that side as UNHEARD, not silent — never state what they said, and never propose asking something they may already have asked.`;
  return body ? `${head}\n${body}` : head;
}

export function sortFeed(items: FeedItem[], sort: FeedSort) {
  if (sort === "priority") return items; // already in priority order
  return [...items].sort((a, b) => {
    if (sort === "oldest") return a.t - b.t;
    if (sort === "type") return a.type.localeCompare(b.type) || b.t - a.t;
    if (sort === "open") return Number(a.status === "done") - Number(b.status === "done") || b.t - a.t;
    return b.t - a.t;
  });
}

// Which item types each filter chip covers. "Agenda" groups the points to
// cover; "Branch" is its own chip because a direction worth steering into is a
// different decision from a point to get through.
export const FILTER_TYPES: Record<string, FeedType[]> = {
  ask: ["ask"], do: ["do"], note: ["note"], command: ["command"],
  agenda: ["topic", "clarify"], branch: ["branch"],
};

export function matchesFilter(type: FeedType, filter: string) {
  return (FILTER_TYPES[filter] ?? []).includes(type);
}

// Two kinds of item, and the map treats them differently:
//
//   RECORD      — notes, tasks, commands, anything done. These happened at a
//                 point in the conversation and stay nailed to it. History.
//   POSSIBILITY — asks, clarifies, branches. These are options still open, so
//                 while they're live they travel with the conversation and sit
//                 at wherever we are NOW. The moment we've talked past one, it
//                 falls back to where it first came up and becomes history too.
export const POSSIBILITY_TYPES: FeedType[] = ["ask", "clarify", "branch"];

export const isOpenPossibility = (item: FeedItem) =>
  item.status !== "done" && POSSIBILITY_TYPES.includes(item.type) && item.live !== false;

// Which topic an item hangs off right now.
export function anchorFor(item: FeedItem, nodes: GraphNode[], tipId: number | null): number | null {
  if (isOpenPossibility(item) && tipId != null && nodes.some(n => n.id === tipId)) return tipId;
  return hostNodeId(item.t, nodes);
}

// Lower case, straight quotes, dashes and punctuation gone, one space between words.
const words = (s: string) => s.toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/[-‐-―]/g, " ").replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);

// A dropped negation flips the meaning ("we can start" vs "we can't start"): never forgivable.
// `words` has already stripped the apostrophe, so "can't" is "cant" here.
const NEGATION = /^(not|no|never|cannot|(ca|wo|do|did|does|is|are|was|were|have|has|had|should|would|could|need|must|ain)nt)$/;

// Does the model's quote really come from the transcript window? Tolerant: a 5+ word
// quote may miss one word; the rest must sit in order inside a span just a bit longer.
export function quoteInWindow(quote: string, window: string): boolean {
  const q = words(quote.replace(/^\s*[\p{L}][\p{L}\p{N} .'’-]{0,30}:\s*/u, ""));
  const w = words(window);
  const need = q.length >= 5 ? q.length - 1 : q.length;
  if (!q.length) return false;
  for (let i = 0; i < w.length; i++) {
    let at = 0, skipped = 0;
    for (let j = i; j < Math.min(w.length, i + q.length + 2) && at < q.length; j++) {
      if (w[j] === q[at]) at++;
      else if (q.length - need > skipped && w[j] === q[at + 1] && !NEGATION.test(q[at])) { skipped++; at += 2; }
    }
    if (at - skipped >= need) return true;
  }
  return false;
}
