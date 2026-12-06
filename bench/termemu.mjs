// Minimal ANSI terminal emulator for byte-exact frame comparison.
// Models a COLS x ROWS cell grid where every cell carries:
//   ch  : the character displayed in the leading cell ('' for a wide-char trail)
//   fg  : resolved 256-color foreground index (null = terminal default)
//   bg  : resolved 256-color background index (null = terminal default)
//   trail: true for the second cell occupied by a double-width glyph
//
// The rot.js "term" layout encodes CJK chars as a double-width glyph plus a
// "\t" placeholder entry at the following cell; both the old and the new
// backend streams are parsed by this SAME emulator, so any systematic
// modeling choice cancels out in the comparison.

export const WIDE_TRAIL = "\u0000WIDE_TRAIL";

const BASIC_FG = { 30: 0, 31: 1, 32: 2, 33: 3, 34: 4, 35: 5, 36: 6, 37: 7,
	90: 8, 91: 9, 92: 10, 93: 11, 94: 12, 95: 13, 96: 14, 97: 15 };
const BASIC_BG = { 40: 0, 41: 1, 42: 2, 43: 3, 44: 4, 45: 5, 46: 6, 47: 7,
	100: 8, 101: 9, 102: 10, 103: 11, 104: 12, 105: 13, 106: 14, 107: 15 };

export function charWidth(cp) {
	// East Asian Wide / Fullwidth and common emoji ranges -> 2 columns.
	if (cp >= 0x1100 && (
		cp <= 0x115f || // Hangul Jamo
		cp === 0x2329 || cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK radicals .. Yi
		(cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
		(cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) || // Fullwidth forms
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	)) { return 2; }
	return 1;
}

function blankCell(fg = null, bg = null) {
	return { ch: " ", fg, bg, trail: false };
}

export class Terminal {
	constructor(cols = 100, rows = 30) {
		this.cols = cols;
		this.rows = rows;
		this.grid = [];
		for (let y = 0; y < rows; y++) {
			const row = [];
			for (let x = 0; x < cols; x++) { row.push(blankCell()); }
			this.grid.push(row);
		}
		this.cx = 0;
		this.cy = 0;
		this.fg = null;
		this.bg = null;
	}

	reset() {
		for (let y = 0; y < this.rows; y++) {
			for (let x = 0; x < this.cols; x++) { this.grid[y][x] = blankCell(this.fg, this.bg); }
		}
		this.cx = 0; this.cy = 0;
	}

	// Feed a raw frame (Buffer or string) into the terminal.
	feed(input) {
		const s = Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
		let i = 0;
		while (i < s.length) {
			const c = s[i];
			if (c === "\x1b" && s[i + 1] === "[") {
				i += 2;
				let params = "";
				while (i < s.length && !(s[i] === "H" || s[i] === "f" || s[i] === "m" || s[i] === "J" || s[i] === "K")) {
					params += s[i];
					i++;
				}
				const final = s[i++];
				this._csi(params, final);
				continue;
			}
			if (c === "\x1b") { // unknown escape: skip the ESC and next char
				i += 2;
				continue;
			}
			this._putChar(c);
			i++;
		}
		return this;
	}

	_csi(params, final) {
		const parts = params.split(";").map(p => (p === "" ? null : parseInt(p, 10)));
		if (final === "H" || final === "f") {
			const row = (parts[0] ?? 1) - 1;
			const col = (parts[1] ?? 1) - 1;
			this.cy = Math.max(0, Math.min(this.rows - 1, row));
			this.cx = Math.max(0, Math.min(this.cols - 1, col));
			return;
		}
		if (final === "J") {
			const mode = parts[0] ?? 0;
			if (mode === 2 || mode === 3) {
				for (let y = 0; y < this.rows; y++)
					for (let x = 0; x < this.cols; x++)
						this.grid[y][x] = blankCell(this.fg, this.bg);
			} else if (mode === 0) {
				for (let x = this.cx; x < this.cols; x++) this.grid[this.cy][x] = blankCell(this.fg, this.bg);
				for (let y = this.cy + 1; y < this.rows; y++)
					for (let x = 0; x < this.cols; x++) this.grid[y][x] = blankCell(this.fg, this.bg);
			} else if (mode === 1) {
				for (let x = 0; x <= this.cx; x++) this.grid[this.cy][x] = blankCell(this.fg, this.bg);
				for (let y = 0; y < this.cy; y++)
					for (let x = 0; x < this.cols; x++) this.grid[y][x] = blankCell(this.fg, this.bg);
			}
			return;
		}
		if (final === "K") {
			const mode = parts[0] ?? 0;
			if (mode === 0) for (let x = this.cx; x < this.cols; x++) this.grid[this.cy][x] = blankCell(this.fg, this.bg);
			else if (mode === 1) for (let x = 0; x <= this.cx; x++) this.grid[this.cy][x] = blankCell(this.fg, this.bg);
			else if (mode === 2) for (let x = 0; x < this.cols; x++) this.grid[this.cy][x] = blankCell(this.fg, this.bg);
			return;
		}
		if (final === "m") {
			if (parts.length === 0 || (parts.length === 1 && parts[0] === 0)) {
				this.fg = null; this.bg = null;
				return;
			}
			for (let k = 0; k < parts.length; k++) {
				const p = parts[k];
				if (p === 0) { this.fg = null; this.bg = null; }
				else if (p === 39) { this.fg = null; }
				else if (p === 49) { this.bg = null; }
				else if (p === 38 && parts[k + 1] === 5) { this.fg = parts[k + 2] | 0; k += 2; }
				else if (p === 48 && parts[k + 1] === 5) { this.bg = parts[k + 2] | 0; k += 2; }
				else if (p === 38 && parts[k + 1] === 2) { this.fg = null; k += 4; } // truecolor: keep as default-ish
				else if (p === 48 && parts[k + 1] === 2) { this.bg = null; k += 4; }
				else if (BASIC_FG[p] !== undefined) { this.fg = BASIC_FG[p]; }
				else if (BASIC_BG[p] !== undefined) { this.bg = BASIC_BG[p]; }
				// unknown attributes (bold/underlined/...) do not affect cell colors
			}
		}
	}

	_putChar(c) {
		const cp = c.codePointAt(0);
		const w = charWidth(cp);
		if (this.cy < 0 || this.cy >= this.rows) return;
		if (this.cx >= this.cols) { // pending wrap
			this.cx = 0; this.cy++;
			if (this.cy >= this.rows) return;
		}
		const x = this.cx, y = this.cy;
		this.grid[y][x] = { ch: c, fg: this.fg, bg: this.bg, trail: false };
		if (w === 2 && x + 1 < this.cols) {
			this.grid[y][x + 1] = { ch: WIDE_TRAIL, fg: this.fg, bg: this.bg, trail: true };
		}
		this.cx += w;
	}

	// Canonical comparable signature for one cell.
	static sig(cell) {
		return cell.ch + "\u0001" + (cell.fg === null ? "-" : cell.fg) + "\u0001" + (cell.bg === null ? "-" : cell.bg);
	}

	snapshot() {
		const out = new Array(this.rows);
		for (let y = 0; y < this.rows; y++) {
			const row = new Array(this.cols);
			for (let x = 0; x < this.cols; x++) row[x] = Terminal.sig(this.grid[y][x]);
			out[y] = row;
		}
		return out;
	}
}

// Compare two snapshots; returns mismatch list (capped).
export function diffSnapshots(a, b, limit = 20) {
	const mismatches = [];
	const rows = Math.max(a.length, b.length);
	for (let y = 0; y < rows; y++) {
		const ra = a[y] || [], rb = b[y] || [];
		const cols = Math.max(ra.length, rb.length);
		for (let x = 0; x < cols; x++) {
			if (ra[x] !== rb[x]) {
				mismatches.push({ x, y, old: ra[x], now: rb[x] });
				if (mismatches.length >= limit) return mismatches;
			}
		}
	}
	return mismatches;
}

// Run two frame arrays through fresh terminals and compare at every boundary.
// Returns { totalMismatchFrames, perFrame: [{frame, count, first}] }.
export function compareFrameStreams(baselineFrames, newFrames, cols, rows) {
	const tOld = new Terminal(cols, rows);
	const tNew = new Terminal(cols, rows);
	const perFrame = [];
	let mismatchFrames = 0;
	const n = Math.min(baselineFrames.length, newFrames.length);
	for (let f = 0; f < n; f++) {
		tOld.feed(baselineFrames[f]);
		tNew.feed(newFrames[f]);
		const mo = tOld.snapshot(), mn = tNew.snapshot();
		const diffs = diffSnapshots(mo, mn, 50);
		let count = diffs.length;
		if (count === 50) { // recount exactly
			count = 0;
			const all = diffSnapshots(mo, mn, Infinity);
			count = all.length;
		}
		if (count) { mismatchFrames++; perFrame.push({ frame: f, count, first: diffs.slice(0, 8) }); }
		else perFrame.push({ frame: f, count: 0 });
	}
	return { mismatchFrames, compared: n, perFrame };
}
