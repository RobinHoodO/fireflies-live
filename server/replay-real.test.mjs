import { test } from "node:test";
import assert from "node:assert/strict";
import { replay } from "./replay.mjs";
import { createBudget, openRouterModel, parseTranscript } from "./replay-real.mjs";

const SECRET = "SECRET-KEY-123";
const turns = Array.from({ length: 10 }, (_, i) => ({ t: i * 10, speaker: "A", text: "zebra-unique-line-" + i }));
const reply = cost => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [] }) } }], usage: { cost } }), { status: 200 });

function stubFetch(costs) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return reply(costs[calls.length - 1] ?? 0.1); };
  return { fn, calls };
}

test("adapter posts the fetchFeed request to OpenRouter with usage.include and sums usage.cost", async () => {
  const { fn, calls } = stubFetch([0.25, 0.5]);
  const budget = createBudget(10);
  const model = openRouterModel({ apiKey: SECRET, budget, fetchImpl: fn });
  await model([{ role: "user", content: "x" }], { model: "vendor/m", maxTokens: 300, temperature: 0.7 });
  await model([{ role: "user", content: "x" }], { model: "vendor/m" });
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer " + SECRET);
  assert.deepEqual(calls[0].body.usage, { include: true });
  assert.equal(calls[0].body.model, "vendor/m");
  assert.equal(calls[0].body.max_tokens, 300);
  assert.equal(budget.spent(), 0.75);
  assert.equal(budget.calls(), 2);
});

test("budget stop: no call is made once the next call could pass the budget", async () => {
  const { fn, calls } = stubFetch([0.4, 0.4, 0.4, 0.4]);
  const budget = createBudget(1);
  const model = openRouterModel({ apiKey: SECRET, budget, fetchImpl: fn });
  const score = await replay(turns, { model, model_name: "vendor/m", shouldStop: budget.stopped });
  assert.equal(calls.length, 2); // 0.8 spent; a third call could reach 1.2 > 1
  assert.ok(budget.spent() <= 1);
  assert.equal(budget.stopped(), true);
  assert.equal(score.pulses, 2);
});

test("a reply with no usage.cost halts the run after that one call", async () => {
  let calls = 0;
  const fn = async () => { calls++; return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 }); };
  const budget = createBudget(1);
  const model = openRouterModel({ apiKey: SECRET, budget, fetchImpl: fn });
  await assert.rejects(() => model([], { model: "m" }), /cost/);
  assert.equal(budget.stopped(), true);
  const b2 = createBudget(1);
  const score = await replay(turns, { model: openRouterModel({ apiKey: SECRET, budget: b2, fetchImpl: fn }), model_name: "m", shouldStop: b2.stopped });
  assert.equal(calls, 2); // one above, one here: the run stopped after its first unpriced call
  assert.equal(score.pulses, 1);
});

test("max pulses cap: a long meeting gets at most N model calls, last turn included", async () => {
  const { fn, calls } = stubFetch([]);
  const budget = createBudget(100);
  const score = await replay(turns, { model: openRouterModel({ apiKey: SECRET, budget, fetchImpl: fn }), model_name: "vendor/m", maxPulses: 3, pulseSecs: 0, shouldStop: budget.stopped });
  assert.equal(calls.length, 3);
  assert.equal(score.pulses, 3);
  assert.ok(calls.at(-1).body.messages.at(-1).content.includes("zebra-unique-line-9"));
});

test("score output and errors hold no transcript text and no key", async () => {
  const { fn } = stubFetch([0.1]);
  const budget = createBudget(5);
  const score = await replay(turns, { model: openRouterModel({ apiKey: SECRET, budget, fetchImpl: fn }), model_name: "vendor/m", maxPulses: 2, shouldStop: budget.stopped });
  const out = JSON.stringify({ ...score, spentUsd: budget.spent() });
  assert.ok(!out.includes("zebra") && !out.includes(SECRET));
  const onlyNumbers = v => v === null || typeof v === "number" || (typeof v === "object" && Object.values(v).every(onlyNumbers));
  assert.ok(Object.values(score).every(onlyNumbers));
  const bad = openRouterModel({ apiKey: SECRET, budget, fetchImpl: async () => new Response("echo zebra " + SECRET, { status: 500 }) });
  await assert.rejects(() => bad([], { model: "m" }), e => !e.message.includes("zebra") && !e.message.includes(SECRET) && /500/.test(e.message));
});

test("parseTranscript reads the real layouts into turns", () => {
  const md = "# Title\n\n**Ann B** *[01:05]*: hello there\n**Cy D** *[01:30]*: hi\nnot a turn\n";
  assert.deepEqual(parseTranscript(md), [{ t: 65, speaker: "Ann B", text: "hello there" }, { t: 90, speaker: "Cy D", text: "hi" }]);
  assert.deepEqual(parseTranscript("**Ann B:** one\n"), [{ t: 0, speaker: "Ann B", text: "one" }]);
  assert.deepEqual(parseTranscript("Ann B: one\nCy D: two\n").map(x => x.text), ["one", "two"]);
  assert.equal(parseTranscript("Ann B: one\nCy D: two\n")[1].t, 5);
  assert.deepEqual(parseTranscript("**Ann B** [1:05]\nhello\nCy D: hi\nMeeting at 10:30 tomorrow\n").map(x => x.text), ["hello", "hi"]);
  assert.deepEqual(parseTranscript("**Ann B** [1:05]\nhello\nthere\n\n**Cy D** [1:30]\nhi\n"), [{ t: 65, speaker: "Ann B", text: "hello there" }, { t: 90, speaker: "Cy D", text: "hi" }]);
});
