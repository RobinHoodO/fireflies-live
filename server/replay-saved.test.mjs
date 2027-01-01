import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const CLI = new URL("./replay-saved.mjs", import.meta.url).pathname;
const run = (d, feed) => spawnSync(process.execPath, [CLI, "--dir", join(d, "t"), "--index", "1", "--feed", feed], { encoding: "utf8" });
const setup = () => {
  const d = mkdtempSync(join(tmpdir(), "leak-")); mkdirSync(join(d, "t"));
  writeFileSync(join(d, "t", "a.md"), "**Alice** [0:01]\nhello SECRETWORD\n");
  return d;
};

test("replay-saved prints no secret word on broken input", () => {
  const d = setup();
  const bad = { "bad.json": '{"items":[{"text":"SECRETWORD", oops', "neg.json": '{"items":[{"kind":"ask","text":"SECRETWORD","at":-1}]}', "shape.json": '{"items":"SECRETWORD"}', "SECRETWORD-missing.json": null };
  for (const [n, body] of Object.entries(bad)) {
    if (body !== null) writeFileSync(join(d, n), body);
    const r = run(d, join(d, n));
    assert.equal(r.status, 1, n);
    assert.ok(!(r.stdout + r.stderr).includes("SECRETWORD"), n);
    assert.match(r.stderr, /^replay failed \([A-Za-z_]+\)\n$/, n);
  }
});

test("replay-saved reports dropped (a number) for 10 items in one pulse", () => {
  const d = setup();
  const items = Array.from({ length: 10 }, (_, i) => ({ kind: "note", text: `Note ${i}`, at: 0 }));
  writeFileSync(join(d, "f.json"), JSON.stringify({ items }));
  const r = run(d, join(d, "f.json"));
  assert.equal(r.status, 0, r.stderr);
  const dropped = JSON.parse(r.stdout).dropped;
  assert.ok(Number.isInteger(dropped) && dropped > 0 && dropped <= 10, String(dropped));
});
