import Backend from "./backend.js";
import * as Color from "../color.js";
function clearToAnsi(bg) {
    return `\x1b[0;48;5;${bg}m\x1b[2J`;
}
function colorToAnsi(fg, bg) {
    return `\x1b[0;38;5;${fg};48;5;${bg}m`;
}
function positionToAnsi(x, y) {
    return `\x1b[${y + 1};${x + 1}H`;
}
/**
 * Quantize a CSS color to an xterm 256-color palette index, using the same
 * 6x6x6 color cube mapping as the legacy terminal output. Two different
 * color spellings that map to the same index are the same on screen.
 */
export function termcolor(color) {
    const SRC_COLORS = 256.0;
    const DST_COLORS = 6.0;
    const COLOR_RATIO = DST_COLORS / SRC_COLORS;
    let rgb = Color.fromString(color);
    let r = Math.floor(rgb[0] * COLOR_RATIO);
    let g = Math.floor(rgb[1] * COLOR_RATIO);
    let b = Math.floor(rgb[2] * COLOR_RATIO);
    return r * 36 + g * 6 + b * 1 + 16;
}
/** Display column width of a string (East Asian wide / fullwidth = 2). */
function stringWidth(str) {
    let width = 0;
    for (const ch of str) {
        const cp = ch.codePointAt(0);
        const wide = cp >= 0x1100 && (cp <= 0x115f ||
            cp === 0x2329 || cp === 0x232a ||
            (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
            (cp >= 0xac00 && cp <= 0xd7a3) ||
            (cp >= 0xf900 && cp <= 0xfaff) ||
            (cp >= 0xfe10 && cp <= 0xfe19) ||
            (cp >= 0xfe30 && cp <= 0xfe6f) ||
            (cp >= 0xff00 && cp <= 0xff60) ||
            (cp >= 0xffe0 && cp <= 0xffe6) ||
            (cp >= 0x1f300 && cp <= 0x1f64f) ||
            (cp >= 0x1f900 && cp <= 0x1f9ff) ||
            (cp >= 0x20000 && cp <= 0x3fffd));
        width += wide ? 2 : 1;
    }
    return width;
}
/**
 * Terminal backend for the "term" layout.
 *
 * The game redraws every cell of the map on each turn, but the terminal only
 * needs the slots whose state actually changed. This backend memoizes the
 * last emitted state per grid slot and, once per refresh tick (flush()),
 * emits a compact diff:
 *   - changed slots are walked in draw order,
 *   - contiguous slots share one cursor move and one SGR run,
 *   - unchanged slots produce zero bytes.
 *
 * A full redraw (Display dirty === true, i.e. the first frame or a
 * spectator-join repaint) starts with the full-screen clear sequence and is
 * encoded with the same cursor/color bookkeeping as the historical backend,
 * so the emitted frame is self-contained and its terminal effect is identical
 * to the previous implementation.
 */
export default class Term extends Backend {
    constructor() {
        super();
        this._offset = [0, 0];
        this._cursor = [-1, -1];
        this._lastFg = -1;
        this._lastBg = -1;
        this._shadow = new Map();
        this._pending = new Map();
        this._fullFrame = false;
    }
    schedule(cb) { setTimeout(cb, 1000 / 60); }
    setOptions(options) {
        super.setOptions(options);
        let size = [options.width, options.height];
        let avail = this.computeSize();
        this._offset = avail.map((val, index) => Math.floor((val - size[index]) / 2));
    }
    clear() {
        const bg = termcolor(this._options.bg);
        process.stdout.write(clearToAnsi(bg));
        // The clear sequence is SGR reset + background followed by ED 2J:
        // the whole grid becomes spaces on the new background and the active
        // foreground returns to the terminal default. Reset the encoder's
        // caches accordingly so the repaint always emits explicit colors.
        this._lastFg = -1;
        this._lastBg = bg;
        this._cursor = [-1, -1];
        this._shadow.clear();
        this._pending.clear();
        this._fullFrame = true;
    }
    draw(data, clearBefore) {
        // determine where to draw what with what colors
        let [x, y, ch, fg, bg] = data;
        // terminal coordinates (display grid + centering offset)
        let dx = this._offset[0] + x;
        let dy = this._offset[1] + y;
        let size = this.computeSize();
        if (dx < 0 || dx >= size[0]) {
            return;
        }
        if (dy < 0 || dy >= size[1]) {
            return;
        }
        const fgIndex = termcolor(fg);
        const bgIndex = termcolor(bg);
        // Match the legacy glyph resolution: a string is written verbatim, an
        // array contributes its first element, null writes nothing unless the
        // caller asked to clear the cell (then a space is used).
        let glyph;
        if (ch == null) {
            glyph = null;
        }
        else if (Array.isArray(ch)) {
            glyph = ch.length ? String(ch[0]) : null;
        }
        else {
            glyph = ch;
        }
        if (glyph == null) {
            if (clearBefore) {
                glyph = " ";
            }
            else {
                return;
            }
        }
        const key = dx + "," + dy;
        this._pending.set(key, { x: dx, y: dy, glyph, fg: fgIndex, bg: bgIndex });
    }
    /**
     * Encode the tick's collected slots as a compact diff and write one frame.
     * Called once by Display._tick after all draw() calls.
     */
    flush() {
        if (this._pending.size === 0) {
            this._fullFrame = false;
            return;
        }
        const [cols] = this.computeSize();
        const out = [];
        if (this._fullFrame) {
            // Full repaint: every cached slot is (re)painted using the exact
            // historical cursor bookkeeping (+1 slot per draw, tabs included)
            // and color-cache rules. This keeps the frame's terminal effect
            // (including the library's double-width CJK convention) identical
            // to the legacy backend while still batching the writes.
            this._encodeFullFrame(out, cols);
        }
        else {
            this._encodeDiff(out);
        }
        process.stdout.write(out.join(""));
        // Commit the emitted slot states to the shadow.
        for (const p of this._pending.values()) {
            this._shadow.set(p.x + "," + p.y, { glyph: p.glyph, fg: p.fg, bg: p.bg });
        }
        this._pending.clear();
        this._fullFrame = false;
    }
    /**
     * Legacy-faithful encoding of a complete repaint. Mirrors the control flow
     * of the original Term.draw() for the whole ordered slot batch.
     */
    _encodeFullFrame(out, cols) {
        let curX = this._cursor[0];
        let curY = this._cursor[1];
        let lastFg = this._lastFg;
        let lastBg = this._lastBg;
        for (const p of this._pending.values()) {
            if (p.x !== curX || p.y !== curY) {
                out.push(positionToAnsi(p.x, p.y));
                curX = p.x;
                curY = p.y;
            }
            if (p.fg !== lastFg || p.bg !== lastBg) {
                out.push(colorToAnsi(p.fg, p.bg));
                lastFg = p.fg;
                lastBg = p.bg;
            }
            if (p.glyph !== "\t") {
                out.push(p.glyph);
            }
            // Historical bookkeeping advances one grid slot per draw call
            // (the "\t" placeholder still advances, although nothing is written).
            curX++;
            if (curX >= cols) {
                curX = 0;
                curY++;
            }
        }
        this._cursor = [curX, curY];
        this._lastFg = lastFg;
        this._lastBg = lastBg;
    }
    /**
     * Differential encoding of an incremental tick: only slots whose resolved
     * state differs from the shadow are emitted, packed into row-order runs.
     * Cursor tracking follows the real terminal advance (wide glyphs take two
     * columns); an absolute move is emitted whenever the next slot is not at
     * the current cursor, so placement is always exact.
     */
    _encodeDiff(out) {
        const changes = [];
        for (const p of this._pending.values()) {
            const old = this._shadow.get(p.x + "," + p.y);
            if (!old || old.glyph !== p.glyph || old.fg !== p.fg || old.bg !== p.bg) {
                changes.push(p);
            }
        }
        if (changes.length === 0) {
            return;
        }
        // Draw order is row-major for the game scene; sorting keeps runs packed
        // regardless of how the dirty set was iterated.
        changes.sort((a, b) => (a.y - b.y) || (a.x - b.x));
        let curX = this._cursor[0];
        let curY = this._cursor[1];
        let lastFg = this._lastFg;
        let lastBg = this._lastBg;
        const moveTo = (x, y) => {
            if (x === curX && y === curY) {
                return;
            }
            out.push(positionToAnsi(x, y));
            curX = x;
            curY = y;
        };
        // Emit only the SGR attributes that actually changed. The background is
        // constant in the target scene, so most transitions are a short
        // `38;5;N` sequence instead of the legacy full `0;38;5;..;48;5;..`.
        // All forms resolve to the same 256-color indices on any terminal.
        const colorTo = (fg, bg) => {
            if (fg === lastFg && bg === lastBg) {
                return;
            }
            if (lastFg < 0 || lastBg < 0) {
                // No established SGR state yet: emit the explicit full pair.
                out.push(colorToAnsi(fg, bg));
            }
            else if (fg !== lastFg && bg !== lastBg) {
                out.push(`\x1b[38;5;${fg};48;5;${bg}m`);
            }
            else if (fg !== lastFg) {
                out.push(`\x1b[38;5;${fg}m`);
            }
            else {
                out.push(`\x1b[48;5;${bg}m`);
            }
            lastFg = fg;
            lastBg = bg;
        };
        for (const p of changes) {
            if (p.glyph === "\t") {
                // Wide-char trailing placeholder: no bytes; the preceding wide
                // glyph already advanced the real cursor by two columns.
                continue;
            }
            moveTo(p.x, p.y);
            colorTo(p.fg, p.bg);
            out.push(p.glyph);
            curX = p.x + stringWidth(p.glyph);
            curY = p.y;
        }
        this._cursor = [curX, curY];
        this._lastFg = lastFg;
        this._lastBg = lastBg;
    }
    computeFontSize() { throw new Error("Terminal backend has no notion of font size"); }
    eventToPosition(x, y) { return [x, y]; }
    computeSize() { return [process.stdout.columns, process.stdout.rows]; }
}
