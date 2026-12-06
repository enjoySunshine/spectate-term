/**
 * @class Abstract display backend module
 * @private
 */
export default class Backend {
    getContainer() { return null; }
    setOptions(options) { this._options = options; }
    /**
     * Called once after a refresh tick has pushed all of its draw() calls.
     * Backends that batch/diff updates (the terminal backend) flush their
     * accumulated output here. Default is a no-op for immediate-mode backends.
     */
    flush() { }
}
