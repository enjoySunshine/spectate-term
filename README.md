rot.js

npm install && make

## Terminal bandwidth benchmark

`node term-bench.mjs` runs the fixed 100x30 terminal / Digger(80x24, seed 3) /
PreciseShadowcasting(radius 8) / 100-step scene, prints per-frame byte counts
and the average, and compares every frame's cell grid (char + 256-color fg/bg)
against the pre-change `lib` capture. See `bench/README.md`.
