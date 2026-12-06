// Fixed, reproducible bandwidth scenario for the rot.js "term" backend.
//
// Scene (as specified):
//   - terminal grid 100 columns x 30 rows (mocked on process.stdout)
//   - library RNG seeded with 3
//   - ROT.Map.Digger builds an 80 x 24 map
//   - ROT.FOV.PreciseShadowcasting, radius 8
//   - the player takes 100 deterministic steps on open ground
//   - every step redraws the whole map:
//       visible cells  -> distance shading (bright near player -> dark at edge)
//       seen, not visible -> uniform gray
//       never visited   -> blank space
//       player          -> drawn on top
//   - Chinese hint text via Display.drawText (double-width cells preserved)
//   - each redraw is followed by one Display refresh tick (flushed manually
//     so frame boundaries are deterministic and timer-free)
//
// The module is library-agnostic: pass the imported ROT namespace (from
// ./lib/index.js for the built library, or any compatible build).

export const SCENE = {
	cols: 100,
	rows: 30,
	seed: 3,
	mapW: 80,
	mapH: 24,
	radius: 8,
	steps: 100,
	// Display cell grid. Defaults to the library defaults (80x25); the term
	// backend centers this inside the 100x30 terminal ([10,2] offset).
	displayWidth: 80,
	displayHeight: 25,
	layout: "term",
	fg: "#cccccc",
	bg: "#000000",
	wallChar: "#",
	floorChar: ".",
	playerChar: "@",
	seenColor: "#6e6e6e",
	hint: "提示：方向键移动，地图随视野明暗变化，按 Q 退出",
	hintX: 0,
	hintY: 24,
	// Shade for visible cells: ring distance r in [0..radius] -> gray rgb.
	shade(r, radius) {
		const t = 1 - r / radius; // 1 next to the player, 0 at the edge
		const v = Math.round(78 + 177 * Math.pow(t, 0.9)); // 78..255
		return `rgb(${v},${v},${v})`;
	},
	// How the 100-step walk is chosen:
	//   "rng"    - library RNG among passable neighbours (no immediate reverse)
	//   "greedy" - deterministic momentum walk: keep going, otherwise take the
	//              first passable direction in fixed priority order.
	walk: "greedy"
};

// ---- stdout capture + deterministic scheduler ---------------------------

export function installTerminalCapture(cols, rows) {
	const out = process.stdout;
	Object.defineProperty(out, "columns", { value: cols, configurable: true });
	Object.defineProperty(out, "rows", { value: rows, configurable: true });

	let current = null;
	const frames = [];
	const originalWrite = out.write;

	out.write = function capturedWrite(chunk) {
		if (current) {
			current.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		}
		return true;
	};

	return {
		frames,
		beginFrame() { current = []; },
		endFrame(label) {
			const buf = Buffer.concat(current || []);
			current = null;
			const frame = { label, bytes: buf, length: buf.length };
			frames.push(frame);
			return frame;
		},
		restore() { out.write = originalWrite; }
	};
}

// Replace the Term backend's setTimeout scheduling with an explicit queue so
// each "wait for display refresh" is a deterministic, synchronous tick.
export function installManualScheduler(ROT) {
	const queue = [];
	const Term = ROT.Display.Term;
	const originalSchedule = Term.prototype.schedule;
	Term.prototype.schedule = function scheduleManual(cb) { queue.push(cb); };
	return {
		queue,
		flushTick() {
			const cb = queue.shift();
			if (!cb) throw new Error("no Display tick scheduled");
			cb();
		},
		restore() { Term.prototype.schedule = originalSchedule; }
	};
}

// ---- the scene -----------------------------------------------------------

export function runScenario(ROT, overrides = {}) {
	const cfg = Object.assign({}, SCENE, overrides);
	const cap = installTerminalCapture(cfg.cols, cfg.rows);
	const sched = installManualScheduler(ROT);

	try {
		ROT.RNG.setSeed(cfg.seed);

		// Build the map and keep a copy (Digger drops its internal map after
		// create() unless a callback is supplied).
		const W = cfg.mapW, H = cfg.mapH;
		const grid = Array.from({ length: W }, () => new Array(H).fill(1));
		new ROT.Map.Digger(W, H).create((x, y, value) => { grid[x][y] = value; });

		const display = new ROT.Display({
			width: cfg.displayWidth,
			height: cfg.displayHeight,
			layout: cfg.layout,
			fg: cfg.fg,
			bg: cfg.bg
		});

		// Player starts on open ground: the center of the first (centered) room.
		let px = Math.floor(W / 2);
		let py = Math.floor(H / 2);
		if (grid[px][py] === 1) {
			search:
			for (let y = 0; y < H; y++) {
				for (let x = 0; x < W; x++) {
					if (grid[x][y] !== 1) { px = x; py = y; break search; }
				}
			}
		}

		const seen = new Set();
		const visible = new Map();
		const fov = new ROT.FOV.PreciseShadowcasting((x, y) => {
			if (x < 0 || y < 0 || x >= W || y >= H) return false;
			return grid[x][y] !== 1; // light passes through floor/doors
		});

		function computeFov() {
			visible.clear();
			fov.compute(px, py, cfg.radius, (x, y, r) => {
				visible.set(x + "," + y, r);
				seen.add(x + "," + y);
			});
		}

		function render() {
			for (let y = 0; y < H; y++) {
				for (let x = 0; x < W; x++) {
					const key = x + "," + y;
					const isWall = grid[x][y] === 1;
					const ch = isWall ? cfg.wallChar : cfg.floorChar;
					if (visible.has(key)) {
						display.draw(x, y, ch, cfg.shade(visible.get(key), cfg.radius), cfg.bg);
					} else if (seen.has(key)) {
						display.draw(x, y, ch, cfg.seenColor, cfg.bg);
					} else {
						// Never visited: blank cell (space), default palette.
						display.draw(x, y, " ", cfg.fg, cfg.bg);
					}
				}
			}
			if (cfg.hint) {
				display.drawText(cfg.hintX, cfg.hintY, cfg.hint);
			}
			// Player is painted last, on top of the terrain cell.
			display.draw(px, py, cfg.playerChar, "#ffffff", cfg.bg);
		}

		function refresh(label) {
			cap.beginFrame();
			sched.flushTick();
			return cap.endFrame(label);
		}

		const walk = []; // recorded positions for reproducibility/diagnostics

		// Frame 0: initial full-screen render (Display dirty === true path).
		computeFov();
		render();
		const initial = refresh("initial");
		walk.push([px, py]);

		// 100 steps on open ground.
		// Deterministic greedy momentum walk: prefer the current direction,
		// otherwise fall back to a fixed priority order. The "rng" variant
		// instead picks with the library RNG (seeded above for map generation).
		const PRIORITY = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // right, down, left, up
		let lastDir = null;
		for (let step = 1; step <= cfg.steps; step++) {
			const passable = (d) => {
				const nx = px + d[0], ny = py + d[1];
				return nx >= 0 && ny >= 0 && nx < W && ny < H && grid[nx][ny] !== 1;
			};
			let choice = null;
			if (cfg.walk === "rng") {
				const dirs = PRIORITY;
				const open = dirs.filter(passable);
				const forward = lastDir
					? open.filter(([dx, dy]) => !(dx === -lastDir[0] && dy === -lastDir[1]))
					: open;
				const pool = forward.length ? forward : open;
				choice = pool[ROT.RNG.getUniformInt(0, pool.length - 1)];
			} else {
				const ordered = lastDir ? [lastDir, ...PRIORITY.filter(d => d !== lastDir)] : PRIORITY;
				choice = ordered.find(passable) || PRIORITY.find(passable);
			}
			px += choice[0];
			py += choice[1];
			lastDir = choice;
			walk.push([px, py]);

			computeFov();
			render();
			refresh("step-" + step);
		}

		// Simulate a spectator joining mid-stream: the server asks the display
		// for a complete repaint. This single frame must reconstruct the whole
		// screen on a fresh terminal by itself.
		display.clear();
		computeFov();
		render();
		const join = refresh("join-redraw");

		return {
			cfg,
			frames: cap.frames,
			initial,
			stepFrames: cap.frames.filter(f => f.label.startsWith("step-")),
			joinFrame: join,
			walk,
			grid,
			display
		};
	} finally {
		sched.restore();
		cap.restore();
	}
}

export function summarize(result) {
	const steps = result.stepFrames.map(f => f.length);
	const avg = steps.reduce((a, b) => a + b, 0) / steps.length;
	const max = Math.max(...steps);
	return {
		initialBytes: result.initial.length,
		stepCount: steps.length,
		stepAvg: avg,
		stepMax: max,
		stepMin: Math.min(...steps),
		joinBytes: result.joinFrame.length,
		steps
	};
}
