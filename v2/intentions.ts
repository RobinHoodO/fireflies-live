// Intentions panel + three-questions close: pure helpers. The AI infers each
// party's intentions and unspoken assumptions; the host can add or edit his own
// (source:"you"), and the AI may never rewrite those. At the close each item is
// marked served / partly / not served.

export type Served = "served" | "partly" | "not";
export interface Intention { id: number; side: string; text: string; kind: "intention" | "assumption"; source: "ai" | "you"; served?: Served }
export interface IntentionUpdate { id: number | null; side: string; text: string; kind: "intention" | "assumption" }
export interface Mark { id: number; served: Served; note: string }
export interface CloseResult { arc: string; metaphor: string; marks: Mark[]; sides: { side: string; summary: string }[] }

export const INTENTION_CAP = 12;

function jsonObject(raw: string): Record<string, any> | null {
  const clean = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  try {
    const v = JSON.parse(clean.slice(clean.indexOf("{"), clean.lastIndexOf("}") + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

const str = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";
export const normText = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, "").replace(/\s+/g, " ").trim();

export function parseIntentions(raw: string): IntentionUpdate[] {
  const items = jsonObject(raw)?.items;
  if (!Array.isArray(items)) return [];
  const out: IntentionUpdate[] = [];
  for (const r of items) {
    if (!r || typeof r !== "object") continue;
    const text = str(r.text, 200), side = str(r.side, 40);
    if (!text || !side) continue;
    out.push({ id: Number.isInteger(r.id) ? r.id : null, side, text, kind: r.kind === "assumption" ? "assumption" : "intention" });
  }
  return out;
}

export interface MergeOpts { removed?: string[]; newId?: () => number }

// `removed` holds normalised texts the host deleted; the AI may not re-propose them.
// `newId` hands out ids that are never reused (default: max + 1, for tests).
export function mergeIntentions(prev: Intention[], updates: IntentionUpdate[], opts: MergeOpts = {}): Intention[] {
  const next = [...prev];
  let fallback = prev.reduce((m, i) => Math.max(m, i.id), 0);
  const newId = opts.newId ?? (() => ++fallback);
  const removed = new Set(opts.removed ?? []);
  for (const u of updates) {
    const idx = u.id == null ? -1 : next.findIndex(i => i.id === u.id);
    if (idx >= 0) {
      // The host's own wording is his — the AI never rewrites it.
      if (next[idx].source === "ai") next[idx] = { ...next[idx], side: u.side, text: u.text, kind: u.kind };
      continue;
    }
    if (u.id != null) continue; // refines an item the host has since removed
    if (next.length >= INTENTION_CAP || removed.has(normText(u.text)) || next.some(i => normText(i.text) === normText(u.text))) continue;
    next.push({ id: newId(), side: u.side, text: u.text, kind: u.kind, source: "ai" });
  }
  return next;
}

// One token counter per request kind, so a refine can never cancel a close.
export type RequestKind = "close" | "refine";
export function createRequestGuard() {
  const seq: Record<RequestKind, number> = { close: 0, refine: 0 };
  return {
    // A close supersedes any refine in flight: a late refine must not add unmarked items.
    begin: (k: RequestKind) => { if (k === "close") seq.refine++; return ++seq[k]; },
    isCurrent: (k: RequestKind, token: number) => seq[k] === token,
    reset: () => { seq.close++; seq.refine++; },
  };
}

// Saved sessions are untrusted: keep only the parts that have the right shape.
export function restoreIntentions(v: unknown): Intention[] {
  if (!Array.isArray(v)) return [];
  return v.filter((i: any) => i && Number.isInteger(i.id) && typeof i.text === "string" && typeof i.side === "string" && (i.source === "ai" || i.source === "you"))
    .map((i: any) => {
      const out: Intention = { id: i.id, side: i.side, text: i.text, kind: i.kind === "assumption" ? "assumption" : "intention", source: i.source };
      if (i.served === "served" || i.served === "partly" || i.served === "not") out.served = i.served;
      return out;
    });
}

export function restoreClose(v: any): CloseResult | null {
  if (!v || typeof v !== "object" || typeof v.arc !== "string" || typeof v.metaphor !== "string") return null;
  return {
    arc: v.arc, metaphor: v.metaphor,
    marks: (Array.isArray(v.marks) ? v.marks : []).filter((m: any) => m && Number.isInteger(m.id) && (m.served === "served" || m.served === "partly" || m.served === "not"))
      .map((m: any) => ({ id: m.id, served: m.served, note: typeof m.note === "string" ? m.note : "" })),
    sides: (Array.isArray(v.sides) ? v.sides : []).filter((s: any) => s && typeof s.side === "string" && typeof s.summary === "string")
      .map((s: any) => ({ side: s.side, summary: s.summary })),
  };
}

export function parseClose(raw: string): CloseResult | null {
  const o = jsonObject(raw);
  if (!o) return null;
  const arc = str(o.arc, 400), metaphor = str(o.metaphor, 200);
  if (!arc && !metaphor) return null;
  const marks: Mark[] = (Array.isArray(o.marks) ? o.marks : [])
    .filter((m: any) => m && Number.isInteger(m.id) && (m.served === "served" || m.served === "partly" || m.served === "not"))
    .map((m: any) => ({ id: m.id, served: m.served, note: str(m.note, 200) }));
  const sides = (Array.isArray(o.sides) ? o.sides : [])
    .map((s: any) => ({ side: str(s?.side, 40), summary: str(s?.summary, 300) })).filter((s: any) => s.side && s.summary);
  return { arc, metaphor, marks, sides };
}

export function applyMarks(list: Intention[], marks: Mark[]): Intention[] {
  return list.map(i => { const m = marks.find(x => x.id === i.id); return m ? { ...i, served: m.served } : i; });
}

export function sideTally(list: Intention[]): { side: string; served: number; partly: number; not: number }[] {
  const by = new Map<string, { side: string; served: number; partly: number; not: number }>();
  for (const i of list) {
    if (!i.served) continue;
    const row = by.get(i.side) ?? { side: i.side, served: 0, partly: 0, not: 0 };
    row[i.served]++;
    by.set(i.side, row);
  }
  return [...by.values()];
}
