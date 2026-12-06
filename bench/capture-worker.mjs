// Child-process worker: run the fixed scenario against a given ROT entry
// module and write a JSON capture of every frame's raw bytes.
//
// usage: node bench/capture-worker.mjs <rot-entry-abs-path> <out-json>
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runScenario } from "./scenario.mjs";

const [entry, outPath] = process.argv.slice(2);
if (!entry || !outPath) {
	console.error("usage: capture-worker.mjs <rot-entry> <out.json>");
	process.exit(2);
}

const ROT = await import(pathToFileURL(entry).href);
const result = runScenario(ROT);

const capture = {
	format: "rot-term-frame-capture/v1",
	entry,
	cfg: result.cfg,
	frames: result.frames.map(f => ({ label: f.label, length: f.length, b64: f.bytes.toString("base64") }))
};
writeFileSync(outPath, JSON.stringify(capture));
process.stderr.write(`captured ${capture.frames.length} frames -> ${outPath}\n`);
