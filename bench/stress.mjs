// Stress workload: synthetic turn frames with ~N cells changing per frame and
// a multi-color palette, to bound the differential encoder under a workload
// denser than the Digger/FOV scene. Also used to cross-check old vs new lib.
//
//   node bench/stress.mjs [--frames 100] [--changes 180] [--out file.json]
//   ROT_ENTRY=/path/to/lib/index.js node bench/stress.mjs ...
import { writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installTerminalCapture, installManualScheduler } from "./scenario.mjs";
import { compareFrameStreams } from "./termemu.mjs";

const args = process.argv.slice(2);
function arg(name, def) {
	const i = args.indexOf(name);
	return i !== -1 ? args[i + 1] : def;
}
const FRAMES = parseInt(arg("--frames", "100"), 10);
const CHANGES = parseInt(arg("--changes", "180"), 10);
const OUT = arg("--out", null);
const ROT_ENTRY = process.env.ROT_ENTRY || path.join(process.cwd(), "lib", "index.js");

const ROT = await import(pathToFileURL(ROT_ENTRY).href);
const COLS = 100, ROWS = 30;
const cap = installTerminalCapture(COLS, ROWS);
const sched = installManualScheduler(ROT);

// Palette spread across many 6-cube indices (like a colored distance ramp).
const PALETTE = [16, 59, 102, 145, 188, 231, 196, 202, 208, 214, 220, 226, 34, 40, 46, 21, 27, 33];

try {
	const display = new ROT.Display({ width: COLS, height: ROWS, layout: "term", fg: "#ccc", bg: "#000" });

	// Static base grid: every cell has a character + color (full screen).
	const state = [];
	for (let y = 0; y < ROWS; y++) {
		const row = [];
		for (let x = 0; x < COLS; x++) {
			row.push({ ch: (x + y) % 3 === 0 ? "#" : ".", fg: PALETTE[(x + y) % PALETTE.length], bg: 16 });
		}
		state.push(row);
	}

	function renderAll() {
		for (let y = 0; y < ROWS; y++)
			for (let x = 0; x < COLS; x++) {
				const c = state[y][x];
				// Emit colors as rgb() strings that quantize to the chosen index
				// is hard for arbitrary cube indices; instead pass hex that maps
				// to the same cube index via the backend quantizer. We simply use
				// the ANSI index indirectly: the backend only accepts color
				// strings, so use the cube's representative rgb values.
				display.draw(x, y, c.ch, cubeColor(c.fg), "#000000");
			}
		display.drawText(0, 29, "中文提示文字：压力测试 CJK 双格");
	}

	// Map a 6x6x6 cube index back to an rgb() string the quantizer maps to it.
	function cubeColor(idx) {
		if (idx < 16) return "#000000";
		const n = idx - 16;
		const b = n % 6, g = Math.floor(n / 6) % 6, r = Math.floor(n / 36);
		return `rgb(${Math.round(r * 255 / 5)},${Math.round(g * 255 / 5)},${Math.round(b * 255 / 5)})`;
	}

	function refresh(label) {
		cap.beginFrame();
		sched.flushTick();
		return cap.endFrame(label);
	}

	renderAll();
	refresh("initial");

	// Deterministic LCG to pick CHANGES cells per frame, clustered into runs
	// by mutating a moving band plus random scatter.
	let seed = 123456789;
	const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };

	const lengths = [];
	for (let f = 1; f <= FRAMES; f++) {
		// Moving band (FOV-like): shift a vertical strip, changing ~half the
		// requested cells in contiguous runs.
		const bx = 10 + (f % 70);
		for (let k = 0; k < CHANGES; k++) {
			let x, y;
			if (k < CHANGES * 0.6) {
				y = 2 + Math.floor(rnd() * 25);
				x = Math.max(0, Math.min(COLS - 1, bx + Math.floor(rnd() * 12) - 6));
			} else {
				x = Math.floor(rnd() * COLS);
				y = Math.floor(rnd() * (ROWS - 1));
			}
			const c = state[y][x];
			c.ch = rnd() < 0.5 ? "@" : (rnd() < 0.5 ? "#" : ".");
			c.fg = PALETTE[Math.floor(rnd() * PALETTE.length)];
		}
		renderAll(); // game redraws the whole screen each turn
		const fr = refresh("step-" + f);
		lengths.push(fr.length);
	}

	const avg = lengths.reduce((a, b) => a + b, 0) / lengths.length;
	const max = Math.max(...lengths);
	process.stderr.write(JSON.stringify({ entry: ROT_ENTRY, frames: FRAMES, changes: CHANGES, avg: Math.round(avg * 100) / 100, max, min: Math.min(...lengths), initial: cap.frames[0].length }) + "\n");

	if (OUT) {
		writeFileSync(OUT, JSON.stringify({
			format: "rot-term-frame-capture/v1", entry: ROT_ENTRY,
			cfg: { cols: COLS, rows: ROWS },
			frames: cap.frames.map(f => ({ label: f.label, length: f.length, b64: f.bytes.toString("base64") }))
		}));
	}

	// If a baseline capture is supplied via env, compare live.
	const BASE = process.env.STRESS_BASELINE;
	if (BASE) {
		const base = JSON.parse(readFileSync(BASE, "utf8"));
		const bf = base.frames.map(f => Buffer.from(f.b64, "base64"));
		const nf = cap.frames.map(f => f.bytes);
		const cmp = compareFrameStreams(bf, nf, COLS, ROWS);
		process.stderr.write("stress compare mismatched frames: " + cmp.mismatchFrames + " / " + cmp.compared + "\n");
		if (cmp.mismatchFrames) process.exitCode = 1;
	}
} finally {
	sched.restore();
	cap.restore();
}
