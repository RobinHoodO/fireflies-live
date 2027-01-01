// Replay a saved meeting with stub replies built from its saved feed. No model call, numbers only.
//   node server/replay-saved.mjs --dir <transcripts dir> --index N --feed <saved feed.json> [--backend <path to another v2/backend.ts>]
// `--index` is 1-based over the sorted directory listing, so output never names a file.
// `--backend` runs another copy of fetchFeed (the pre-#38 code in a worktree) with the same stub.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { replay } from "./replay.mjs";
import { parseTranscript } from "./replay-real.mjs";
import { droppedOverflow, stubModel, stubReplies } from "./replay-stub.mjs";

const flag = name => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, index, feedFile, backend] = [flag("dir"), Number(flag("index")), flag("feed"), flag("backend")];
  if (!dir || !Number.isInteger(index) || index < 1 || !feedFile) { console.error("usage: node server/replay-saved.mjs --dir D --index N --feed F [--backend B]"); process.exit(2); }
  try {
    const file = readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && /\.(md|txt)$/.test(e.name)).map(e => e.name).sort()[index - 1];
    if (!file) { console.error("no transcript at that index"); process.exit(2); }
    const turns = parseTranscript(readFileSync(join(dir, file), "utf8"));
    const record = JSON.parse(readFileSync(feedFile, "utf8"));
    const feedFn = backend ? (await import(pathToFileURL(resolve(backend)).href)).fetchFeed : undefined;
    console.log(JSON.stringify({ transcript: `T${index}`, backend: backend ? "other" : "this", turns: turns.length, droppedOverflow: droppedOverflow(stubReplies(record, turns)), ...await replay(turns, { model: stubModel(record, turns), ...(feedFn ? { feedFn } : {}) }) }));
  } catch (e) { console.error(`replay failed (${e?.code ?? "error"})`); process.exit(1); } // never print e.message: it can hold a path or text
}
