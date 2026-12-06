import Backend from "./backend.js";
import { DisplayData, DisplayOptions } from "./types.js";
/**
 * Quantize a CSS color to an xterm 256-color palette index, using the same
 * 6x6x6 color cube mapping as the legacy terminal output. Two different
 * color spellings that map to the same index are the same on screen.
 */
export declare function termcolor(color: string): number;
/** Last emitted state of one draw slot (terminal coordinates). */
interface SlotState {
    glyph: string;
    fg: number;
    bg: number;
}
interface PendingCell extends SlotState {
    x: number;
    y: number;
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
    _offset: [number, number];
    _cursor: [number, number];
    _lastFg: number;
    _lastBg: number;
    /** Last state actually emitted for each terminal-coordinate slot. */
    _shadow: Map<string, SlotState>;
    /** Slots collected during the current tick, in draw-call order. */
    _pending: Map<string, PendingCell>;
    /** True while encoding a full (clear + repaint) tick. */
    _fullFrame: boolean;
    constructor();
    schedule(cb: () => void): void;
    setOptions(options: DisplayOptions): void;
    clear(): void;
    draw(data: DisplayData, clearBefore: boolean): void;
    /**
     * Encode the tick's collected slots as a compact diff and write one frame.
     * Called once by Display._tick after all draw() calls.
     */
    flush(): void;
    /**
     * Legacy-faithful encoding of a complete repaint. Mirrors the control flow
     * of the original Term.draw() for the whole ordered slot batch.
     */
    private _encodeFullFrame;
    /**
     * Differential encoding of an incremental tick: only slots whose resolved
     * state differs from the shadow are emitted, packed into row-order runs.
     * Cursor tracking follows the real terminal advance (wide glyphs take two
     * columns); an absolute move is emitted whenever the next slot is not at
     * the current cursor, so placement is always exact.
     */
    private _encodeDiff;
    computeFontSize(): number;
    eventToPosition(x: number, y: number): [number, number];
    computeSize(): [number, number];
}
export {};
