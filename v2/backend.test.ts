// Pins the pure LLM-output parsers and the shell escaper in v2/backend.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { __test, callAI, connectLive, fetchFeed, fetchKeys, fetchTurnProbability, fetchThreeQuestions, fetchSentiment, onAiState, resetAiState, proposeModes, streamLiveAnswer } from "./backend.ts";

const { modelJsonArray, modelJsonObject, shq } = __test;

test("modelJsonArray parses fenced json", () => {
  assert.deepEqual(modelJsonArray('```json\n[1,2]\n```'), [1, 2]);
});

test("modelJsonArray extracts array from surrounding prose", () => {
  assert.deepEqual(modelJsonArray('prose then [{"a":1}] trailing'), [{ a: 1 }]);
});

test("modelJsonArray returns null on garbage", () => {
  assert.equal(modelJsonArray("not json at all"), null);
});

test("modelJsonArray rejects a bare object", () => {
  assert.equal(modelJsonArray('{"a":1}'), null);
});

test("modelJsonObject parses fenced object", () => {
  assert.deepEqual(modelJsonObject('```\n{"x":1}\n```'), { x: 1 });
});

test("modelJsonObject rejects an array", () => {
  assert.equal(modelJsonObject("[1,2]"), null);
});

test("modelJsonObject returns null on garbage", () => {
  assert.equal(modelJsonObject("garbage"), null);
});

test("shq single-quote escapes for shell argv", () => {
  assert.equal(shq("it's"), "'it'\\''s'");
});

test("fetchKeys returns capability sentinels, never server credential fields", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ firefliesAvailable: true, openRouterAvailable: true, bridgeAvailable: true, ffKey: "secret" }));
  try {
    assert.deepEqual(await fetchKeys(), { ffKey: "server", orKey: "server", bridgeToken: "server", jevAvailable: false, providerPolicyError: "" });
  } finally { globalThis.fetch = original; }
});

test("fetchKeys makes a blocked provider policy observable without exposing details", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ firefliesAvailable: false, openRouterAvailable: false, bridgeAvailable: true, blockedProviders: ["fireflies", "openrouter"] }));
  try {
    const result = await fetchKeys();
    assert.equal(result.providerPolicyError, "Provider processing is locked pending explicit approval: fireflies, openrouter.");
    assert.equal(result.ffKey, "");
  } finally { globalThis.fetch = original; }
});

test("disabled command suggestions are filtered even if a model invents one", async () => {
  const original = globalThis.fetch;
  let body = "";
  globalThis.fetch = async (_url, init) => {
    body = String(init?.body || "");
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [
      { id: null, type: "command", text: "rm something" },
      { id: null, type: "note", text: "Keep listening", quote: "Robin: hello" },
    ] }) } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await fetchFeed("Robin: hello", "server", { context: "", goal: "", bundleHint: "", meetingTitle: "Test", meetingType: "neutral", hostName: "Robin", agenda: false, commands: false }, "model/test", []);
    assert.deepEqual(result?.items.map(item => item.type), ["note"]);
    const request = JSON.parse(body);
    assert.ok(!request.messages[0].content.includes('"command": an exact single runnable'));
  } finally { globalThis.fetch = original; }
});

test("fetchTurnProbability returns the server's probability", async () => {
  const original = globalThis.fetch;
  let body = "";
  globalThis.fetch = async (_url, init) => { body = String(init?.body || ""); return new Response(JSON.stringify({ ok: true, p: 0.87 })); };
  try {
    assert.equal(await fetchTurnProbability("[Robin]: hi"), 0.87);
    assert.deepEqual(JSON.parse(body), { transcript: "[Robin]: hi" });
  } finally { globalThis.fetch = original; }
});

test("fetchTurnProbability degrades to null on ok:false, a non-2xx, or a network error", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false }));
    assert.equal(await fetchTurnProbability("ctx"), null);
    globalThis.fetch = async () => new Response("", { status: 503 });
    assert.equal(await fetchTurnProbability("ctx"), null);
    globalThis.fetch = async () => { throw new Error("offline"); };
    assert.equal(await fetchTurnProbability("ctx"), null);
  } finally { globalThis.fetch = original; }
});

test("connectLive consumes the same-origin relay without browser authorization", async () => {
  const original = globalThis.fetch;
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  globalThis.fetch = async (url, init) => {
    requestUrl = String(url); requestInit = init;
    const body = [
      JSON.stringify({ type: "status", status: "connected" }),
      JSON.stringify({ type: "line", speaker: "Robin", text: "hello", final: true, key: "c1" }),
      JSON.stringify({ type: "status", status: "disconnected" }),
      "",
    ].join("\n");
    return new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
  };
  const statuses: string[] = [];
  const lines: unknown[][] = [];
  try {
    const connection = connectLive((...args) => lines.push(args), status => statuses.push(status), "server", "meeting/id");
    await connection.connect();
    assert.equal(requestUrl, "/api/fireflies/live?meetingId=meeting%2Fid");
    assert.equal((requestInit?.headers as Record<string, string> | undefined)?.Authorization, undefined);
    assert.deepEqual(lines, [["Robin", "hello", true, "c1"]]);
    assert.deepEqual(statuses, ["connecting", "connected", "disconnected", "disconnected"]);
  } finally { globalThis.fetch = original; }
});

test("connectLive disconnect aborts an in-flight transcript stream", async () => {
  const original = globalThis.fetch;
  let aborted = false;
  globalThis.fetch = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener("abort", () => { aborted = true; controller.close(); }, { once: true });
    },
  }), { status: 200 });
  const statuses: string[] = [];
  try {
    const connection = connectLive(() => {}, status => statuses.push(status), "server", "meeting");
    const connecting = connection.connect();
    await new Promise(resolve => setTimeout(resolve, 0));
    connection.disconnect();
    await connecting;
    assert.equal(aborted, true);
    assert.equal(statuses.at(-1), "disconnected");
  } finally { globalThis.fetch = original; }
});

// ── feed quality (#28, #29) ──────────────────────────────────────────
const FEED_OPTS = { context: "", goal: "", bundleHint: "", meetingTitle: "Test", meetingType: "neutral", hostName: "Robin", agenda: false, commands: false };
const TRANSCRIPT = "[Sam]: We need the report export before we can start.\n[Robin]: What is your budget?";
async function feedWith(reply: unknown, existing: Parameters<typeof fetchFeed>[4] = [], ctx = TRANSCRIPT, opts: Partial<typeof FEED_OPTS & { summary: string }> = {}) {
  const original = globalThis.fetch;
  let system = "";
  globalThis.fetch = async (_url, init) => {
    system = JSON.parse(String(init?.body)).messages[0].content;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200 });
  };
  try { return { result: await fetchFeed(ctx, "server", { ...FEED_OPTS, ...opts }, "model/test", existing), system }; }
  finally { globalThis.fetch = original; }
}
const texts = (r: Awaited<ReturnType<typeof feedWith>>) => r.result?.items.map(i => i.text);

test("a new item needs a quote found in the transcript window", async () => {
  const { result } = await feedWith({ items: [
    { id: null, type: "do", text: "Send the export date", quote: "REPORT  export before we can start" },
    { id: null, type: "do", text: "Invent a task", quote: "never said this sentence" },
    { id: null, type: "do", text: "No quote at all" },
    { id: null, type: "do", text: "Too short quote", quote: "the" },
  ] });
  assert.deepEqual(result?.items.map(i => i.text), ["Send the export date"]);
});

test("a pulse may add no new item", async () => {
  const { result } = await feedWith({ items: [] });
  assert.deepEqual(result?.items, []);
});

test("at most 2 new items per pulse; updates to existing items do not count", async () => {
  const q = "report export before we can start";
  const existing = [{ id: 7, type: "ask" as const, text: "old ask about something", votes: 0, source: "ai" as const }];
  const { result } = await feedWith({ items: [
    { id: 7, text: "sharper ask about something" },
    { id: null, type: "do", text: "first task alpha", quote: q },
    { id: null, type: "do", text: "second task bravo", quote: q },
    { id: null, type: "do", text: "third task charlie", quote: q },
  ] }, existing);
  assert.deepEqual(result?.items.map(i => i.text), ["sharper ask about something", "first task alpha", "second task bravo"]);
});

test("a new item that repeats an existing or earlier item is dropped, done ones included", async () => {
  const q = "report export before we can start";
  const existing = [{ id: 1, type: "ask" as const, text: "What does success look like for the pilot?", done: true, votes: 0, source: "ai" as const }];
  const { result } = await feedWith({ items: [
    { id: null, type: "ask", text: "What does success look like for this pilot?", quote: q },
    { id: null, type: "do", text: "Send the export timeline today", quote: q },
    { id: null, type: "do", text: "Send export timeline today please", quote: q },
  ] }, existing);
  assert.deepEqual(result?.items.map(i => i.text), ["Send the export timeline today"]);
});

test("a new item keeps the rank the model gave it", async () => {
  const { result } = await feedWith({ items: [{ id: null, type: "do", text: "Rank me third", quote: "report export", rank: 3 }, { id: null, type: "do", text: "Bad rank here", quote: "report export", rank: 0 }] });
  assert.deepEqual(result?.items.map(i => i.rank), [3, undefined]);
});

test("every open item reaches the prompt, done ones are capped", async () => {
  const existing = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, type: "note" as const, text: `open item number ${i + 1}`, votes: 0, source: "ai" as const }))
    .concat(Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, type: "note" as const, text: `finished item ${i}`, done: true, votes: 0, source: "ai" as const })));
  const { system } = await feedWith({ items: [] }, existing);
  assert.ok(system.includes("open item number 40"));
  assert.ok(system.includes("finished item 4"));
  assert.ok(!system.includes("finished item 5"));
});

test("the prompt asks for quotes, allows zero items, and carries the rolling summary", async () => {
  const { system } = await feedWith({ items: [] }, [], TRANSCRIPT, { summary: "Pilot scope agreed earlier." });
  assert.ok(system.includes('"quote"'));
  assert.ok(system.includes("at most 2 new items"));
  assert.ok(system.includes("Pilot scope agreed earlier."));
});

test("a returned summary is trimmed and passed back; a missing one is null", async () => {
  assert.equal((await feedWith({ items: [], summary: "  Budget is ten thousand.  " })).result?.summary, "Budget is ten thousand.");
  assert.equal((await feedWith({ items: [] })).result?.summary, null);
});

test("AI failures reach onAiState: HTTP error, empty reply, unreadable feed reply; success clears", async () => {
  const original = globalThis.fetch;
  const states: string[] = [];
  const off = onAiState(msg => states.push(msg));
  const opts = { context: "", goal: "", bundleHint: "", meetingTitle: "T", meetingType: "neutral", hostName: "Robin", agenda: false, commands: false };
  const reply = (content: string, status = 200) => async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "bad slug" } }), { status: 404 });
    await callAI([{ role: "user", content: "x" }], "", "m", 400, "feed");
    assert.match(states.at(-1)!, /HTTP 404/);
    globalThis.fetch = reply("");
    await callAI([{ role: "user", content: "x" }], "", "m", 400, "feed");
    assert.match(states.at(-1)!, /empty/i);
    globalThis.fetch = reply("not json at all");
    assert.equal(await fetchFeed("ctx", "", opts, "m", []), null);
    assert.match(states.at(-1)!, /unreadable/i);
    globalThis.fetch = reply('{"items":[]}');
    await fetchFeed("ctx", "", opts, "m", []);
    assert.equal(states.at(-1), "");
  } finally { off(); globalThis.fetch = original; }
});

test("an unreadable close reply shows the AI-failure banner; a good one clears it", async () => {
  const original = globalThis.fetch;
  const states: string[] = [];
  const off = onAiState(msg => states.push(msg));
  const reply = (content: string) => async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  try {
    globalThis.fetch = reply("sorry, no json here");
    assert.equal(await fetchThreeQuestions("ctx", "", "m", "Robin", []), null);
    assert.match(states.at(-1)!, /unreadable/i);
    globalThis.fetch = reply('{"arc":"a","metaphor":"m"}');
    assert.ok(await fetchThreeQuestions("ctx", "", "m", "Robin", []));
    assert.equal(states.at(-1), "");
  } finally { off(); globalThis.fetch = original; }
});

// ── #44: AI-failure banner follow-ups ─────────────────────────────────
const chatReply = (content: string) => async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
async function withBanner(fn: (states: string[]) => Promise<void>) {
  const original = globalThis.fetch;
  const states: string[] = [];
  const off = onAiState(msg => states.push(msg));
  try { await fn(states); } finally { off(); globalThis.fetch = original; }
}

test("a stream HTTP failure and a network failure show the banner; a finished stream clears it", () => withBanner(async states => {
  globalThis.fetch = async () => new Response("nope", { status: 502 });
  assert.equal(await streamLiveAnswer("ctx", "", "", "m", "", () => {}), "");
  assert.match(states.at(-1)!, /HTTP 502/);
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(streamLiveAnswer("ctx", "", "", "m", "", () => {}));
  assert.match(states.at(-1)!, /unreachable/i);
  globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { status: 200 });
  assert.equal(await streamLiveAnswer("ctx", "", "", "m", "", () => {}), "hi");
  assert.equal(states.at(-1), "");
}));

test("aborting a stream (Stop, a superseding draft) never shows the banner", () => withBanner(async states => {
  const controller = new AbortController();
  globalThis.fetch = async (_url, init) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
  const pending = streamLiveAnswer("ctx", "", "", "m", "", () => {}, controller.signal);
  controller.abort();
  await assert.rejects(pending);
  assert.deepEqual(states, []);
}));

test("proposeModes with an unreadable reply shows the banner", () => withBanner(async states => {
  globalThis.fetch = chatReply("sorry, no json");
  assert.deepEqual(await proposeModes("ctx", "", "m"), []);
  assert.match(states.at(-1)!, /unreadable/i);
  globalThis.fetch = chatReply('[{"label":"Demo","context":"Show the product."}]');
  assert.equal((await proposeModes("ctx", "", "m")).length, 1);
  assert.equal(states.at(-1), "");
}));

test("a success of another call kind does not clear a failure banner; the same kind does", () => withBanner(async states => {
  globalThis.fetch = chatReply("not json at all");
  await fetchFeed("ctx", "", FEED_OPTS, "m", []);
  assert.match(states.at(-1)!, /unreadable/i);
  globalThis.fetch = chatReply('{"score":0.2,"label":"warm"}');
  assert.ok(await fetchSentiment("ctx", "", "m"));
  assert.match(states.at(-1)!, /unreadable/i); // sentiment is fine, the feed is still broken
  globalThis.fetch = chatReply('{"items":[]}');
  await fetchFeed("ctx", "", FEED_OPTS, "m", []);
  assert.equal(states.at(-1), "");
}));

test("a stream that dies halfway shows the banner; an abort mid-read does not", () => withBanner(async states => {
  const dying = (err: Error) => async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')); },
    pull() { throw err; },
  }), { status: 200 });
  globalThis.fetch = dying(new TypeError("connection reset"));
  await assert.rejects(streamLiveAnswer("ctx", "", "", "m", "", () => {}));
  assert.match(states.at(-1)!, /interrupted/i);
  resetAiState();
  states.length = 0;
  const controller = new AbortController();
  globalThis.fetch = dying(new DOMException("aborted", "AbortError"));
  controller.abort();
  await assert.rejects(streamLiveAnswer("ctx", "", "", "m", "", () => {}, controller.signal));
  assert.deepEqual(states, []);
}));

test("resetAiState clears a failure left over from the last meeting", () => withBanner(async states => {
  globalThis.fetch = chatReply("not json at all");
  await fetchFeed("ctx", "", FEED_OPTS, "m", []);
  assert.match(states.at(-1)!, /unreadable/i);
  resetAiState();
  assert.equal(states.at(-1), "");
}));

test("#48: a failure from an older meeting never sets the banner; one in the current meeting does", async () => {
  const original = globalThis.fetch;
  const states: string[] = [];
  const off = onAiState(msg => states.push(msg));
  try {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    globalThis.fetch = async () => { await gate; return new Response("{}", { status: 500 }); };
    const old = callAI([{ role: "user", content: "x" }], "", "m", 400, "feed");
    resetAiState();
    release();
    await old;
    assert.equal(states.filter(s => s).length, 0);
    globalThis.fetch = async () => new Response("{}", { status: 500 });
    await callAI([{ role: "user", content: "x" }], "", "m", 400, "feed");
    assert.match(states.at(-1)!, /HTTP 500/);
  } finally { off(); globalThis.fetch = original; resetAiState(); }
});

test("#48: an unreadable reply or a stream result from an older meeting never touches the banner", async () => {
  const original = globalThis.fetch;
  const states: string[] = [];
  const off = onAiState(msg => states.push(msg));
  const opts = { context: "", goal: "", bundleHint: "", meetingTitle: "T", meetingType: "neutral", hostName: "Robin", agenda: false, commands: false };
  try {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    globalThis.fetch = async () => { await gate; return new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }), { status: 200 }); };
    const oldFeed = fetchFeed("ctx", "", opts, "m", []);
    resetAiState();
    release();
    assert.equal(await oldFeed, null);
    assert.equal(states.filter(s => s).length, 0);
    let release2!: () => void;
    const gate2 = new Promise<void>(r => { release2 = r; });
    globalThis.fetch = async () => { await gate2; return new Response("{}", { status: 500 }); };
    const oldStream = streamLiveAnswer("ctx", "", "", "m", "", () => {});
    resetAiState();
    release2();
    await oldStream;
    assert.equal(states.filter(s => s).length, 0);
    globalThis.fetch = async () => new Response("{}", { status: 500 });
    await streamLiveAnswer("ctx", "", "", "m", "", () => {});
    assert.match(states.at(-1)!, /stream failed \(HTTP 500\)/);
  } finally { off(); globalThis.fetch = original; resetAiState(); }
});
