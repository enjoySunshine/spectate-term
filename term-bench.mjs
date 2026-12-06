#!/usr/bin/env node
// 终端带宽场景基准 + 逐帧屏幕一致性校验。
//
// 用法（在仓库根目录执行）：
//   node term-bench.mjs                       跑当前 lib，统计字节，并与
//                                            bench/baseline-frames.json
//                                            （改之前的输出）逐帧比对
//   node term-bench.mjs --capture-baseline   用当前 lib 重新生成基线捕获
//   node term-bench.mjs --baseline <json>     指定基线捕获文件
//   node term-bench.mjs --compare <a.json> <b.json>
//
// 比对方法：两份输出各自从头喂给同一个极简终端模拟器
// (bench/termemu.mjs)，在每一帧结束时比较 100x30 网格上每个格子的
// 字符 / 前景色号 / 背景色号。颜色统一解析为 256 色索引（与 Term 后端
// 的 termcolor() 量化结果一致），所以不同写法但落到同一色号视为相同。

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runScenario } from "./bench/scenario.mjs";
import { compareFrameStreams, Terminal, diffSnapshots } from "./bench/termemu.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_JSON = path.join(ROOT, "bench", "baseline-frames.json");
const NEW_JSON = path.join(ROOT, "bench", "new-capture.json");

function log(...args) { console.log(...args); }
function err(...args) { console.error(...args); }

function loadCapture(file) {
	const data = JSON.parse(readFileSync(file, "utf8"));
	const frames = data.frames.map(f => ({ label: f.label, length: f.length, bytes: Buffer.from(f.b64, "base64") }));
	return { meta: data, frames };
}

// The reproducible walking scene: one initial full frame plus 100 step frames.
// The extra "join-redraw" frame is exercised separately as a standalone test.
function coreFrames(frames) {
	return frames.filter(f => f.label === "initial" || f.label.startsWith("step-"));
}

function saveCapture(file, capture) {
	writeFileSync(file, JSON.stringify(capture));
}

function captureWithWorker(entryAbs, outAbs) {
	const worker = path.join(ROOT, "bench", "capture-worker.mjs");
	const r = spawnSync(process.execPath, [worker, entryAbs, outAbs], { stdio: "inherit", cwd: ROOT });
	if (r.status !== 0) throw new Error(`capture worker failed (${r.status})`);
	return loadCapture(outAbs);
}

// Extract the pristine lib/ recorded in git HEAD and capture its output.
function captureBaselineFromGit() {
	const dir = mkdtempSync(path.join(tmpdir(), "rot-baseline-"));
	const archive = spawnSync("git", ["archive", "HEAD", "lib"], { cwd: ROOT, encoding: "buffer" });
	if (archive.status !== 0) throw new Error("git archive HEAD lib failed");
	const tar = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout });
	if (tar.status !== 0) throw new Error("tar extract failed");
	const entry = path.join(dir, "lib", "index.js");
	return captureWithWorker(entry, BASELINE_JSON);
}

async function runCurrentLib() {
	const ROT = await import(pathToFileURL(path.join(ROOT, "lib", "index.js")).href);
	const result = runScenario(ROT);
	const capture = {
		format: "rot-term-frame-capture/v1",
		entry: "./lib/index.js (working tree)",
		cfg: result.cfg,
		frames: result.frames.map(f => ({ label: f.label, length: f.length, b64: f.bytes.toString("base64") }))
	};
	saveCapture(NEW_JSON, capture);
	return { result, capture };
}

function printFrameStats(frames) {
	const step = frames.filter(f => f.label.startsWith("step-"));
	log("\n每帧字节数（100 个行走回合，单位 bytes）：");
	for (let i = 0; i < step.length; i++) {
		const n = String(i + 1).padStart(3, "0");
		process.stdout.write(`  帧 ${n}: ${String(step[i].length).padStart(5)}  `);
		if ((i + 1) % 5 === 0) process.stdout.write("\n");
	}
	if (step.length % 5 !== 0) process.stdout.write("\n");

	const lengths = step.map(f => f.length);
	const avg = lengths.reduce((a, b) => a + b, 0) / lengths.length;
	const max = Math.max(...lengths);
	const min = Math.min(...lengths);
	const initial = frames.find(f => f.label === "initial");
	const join = frames.find(f => f.label === "join-redraw");
	log("");
	log("────────────────────────────────────────────────────────");
	log(`开场整屏帧 (initial)      : ${initial.length} bytes`);
	log(`中途加入整屏帧 (join)     : ${join.length} bytes`);
	log(`100 个回合帧 平均         : ${avg.toFixed(2)} bytes  (目标 < 600)`);
	log(`100 个回合帧 最大 / 最小  : ${max} / ${min} bytes`);
	log(`100 帧总字节              : ${lengths.reduce((a, b) => a + b, 0)}`);
	return { avg, max, min, initialBytes: initial.length, joinBytes: join.length };
}

// The join frame must, by itself, paint the whole screen on a fresh terminal.
function checkJoinSelfContained(frames, cols, rows, label) {
	const cumulative = new Terminal(cols, rows);
	for (const f of frames.slice(0, 101)) cumulative.feed(f.bytes); // initial + 100 steps
	const expected = cumulative.snapshot();

	const alone = new Terminal(cols, rows);
	const joinFrame = frames[101]; // frames order: initial, step-1..100, join-redraw
	alone.feed(joinFrame.bytes);
	const got = alone.snapshot();
	const diffs = diffSnapshots(expected, got, Infinity);
	log(`[${label}] 加入帧单独喂入新终端 vs 第100步屏幕: ${diffs.length} 格不一致`);
	if (diffs.length) log("  示例:", diffs.slice(0, 8));
	return diffs.length;
}

function compareCaptures(base, now, cols, rows) {
	const bf = base.frames, nf = now.frames;
	if (bf.length !== nf.length) {
		log(`⚠ 帧数不同: baseline=${bf.length} new=${nf.length}，按较短者比对`);
	}
	const cmp = compareFrameStreams(bf.map(f => f.bytes), nf.map(f => f.bytes), cols, rows);
	log(`\n逐帧屏幕比对（${cmp.compared} 个帧边界，${cols}x${rows} 网格，字符+前景色号+背景色号）：`);
	let shown = 0;
	for (const pf of cmp.perFrame) {
		if (pf.count === 0) continue;
		const label = nf[pf.frame]?.label ?? ("frame-" + pf.frame);
		log(`  ✗ 第 ${pf.frame} 帧 (${label}) 有 ${pf.count} 格不同`);
		for (const d of pf.first.slice(0, 6)) {
			log(`      (x=${d.x},y=${d.y}) 旧=${JSON.stringify(d.old)} 新=${JSON.stringify(d.now)}`);
		}
		shown++;
		if (shown >= 15) { log("  …（更多略）"); break; }
	}
	log(`\n>>> 不一致帧数: ${cmp.mismatchFrames} / ${cmp.compared}`);
	return cmp;
}

async function main() {
	const args = process.argv.slice(2);

	if (args[0] === "--capture-baseline") {
		const entry = path.join(ROOT, "lib", "index.js");
		const cap = captureWithWorker(entry, BASELINE_JSON);
		const stats = printFrameStats(cap.frames);
		log(`\n基线捕获已写入 ${path.relative(ROOT, BASELINE_JSON)}（initial=${stats.initialBytes}, avg=${stats.avg.toFixed(2)}, max=${stats.max}）`);
		return;
	}

	if (args[0] === "--compare") {
		const a = loadCapture(args[1]);
		const b = loadCapture(args[2]);
		const cols = a.meta.cfg?.cols ?? 100, rows = a.meta.cfg?.rows ?? 30;
		compareCaptures(a, b, cols, rows);
		return;
	}

	let baseline;
	const baselineArg = args.indexOf("--baseline");
	if (baselineArg !== -1) {
		baseline = loadCapture(path.resolve(args[baselineArg + 1]));
	} else if (existsSync(BASELINE_JSON)) {
		baseline = loadCapture(BASELINE_JSON);
		log(`使用基线捕获: ${path.relative(ROOT, BASELINE_JSON)}`);
	} else {
		log("未找到 bench/baseline-frames.json，从 git HEAD 的原始 lib 生成基线…");
		baseline = captureBaselineFromGit();
	}

	const { result, capture } = await runCurrentLib();
	const cols = capture.cfg.cols, rows = capture.cfg.rows;
	const stats = printFrameStats(result.frames);

	const baseCore = { frames: coreFrames(baseline.frames) };
	const newCore = { frames: coreFrames(result.frames) };
	const cmp = compareCaptures(baseCore, newCore, cols, rows);

	const joinOld = checkJoinSelfContained(baseline.frames, cols, rows, "改之前");
	const joinNew = checkJoinSelfContained(result.frames, cols, rows, "改之后");

	// Compare the two join frames on fresh terminals directly (informational;
	// the legacy join frame carries a stale color-cache quirk on blank cells).
	const jOld = new Terminal(cols, rows); jOld.feed(baseline.frames[101].bytes);
	const jNew = new Terminal(cols, rows); jNew.feed(result.frames[101].bytes);
	const joinVs = diffSnapshots(jOld.snapshot(), jNew.snapshot(), Infinity).length;
	log(`[加入帧] 旧/新加入帧各自单独拼屏: ${joinVs} 格不同（旧实现 clear 后颜色缓存未重置，空格的前景元数据可能不同）`);

	const baseAvg = (() => {
		const s = baseline.frames.filter(f => f.label.startsWith("step-"));
		return s.reduce((a, f) => a + f.length, 0) / s.length;
	})();
	const baseInitial = baseline.frames.find(f => f.label === "initial").length;

	log("\n──────────────────────── 结论 ────────────────────────");
	log(`基线（改之前）: initial=${baseInitial}B, 100帧平均=${baseAvg.toFixed(2)}B, 最大=${Math.max(...baseline.frames.filter(f=>f.label.startsWith("step-")).map(f=>f.length))}B`);
	log(`当前（改之后）: initial=${stats.initialBytes}B, 100帧平均=${stats.avg.toFixed(2)}B, 最大=${stats.max}B`);
	const okAvg = stats.avg < 600;
	const okFirst = stats.initialBytes <= baseInitial;
	const okSame = cmp.mismatchFrames === 0;
	const okJoin = joinNew === 0;
	log(`平均 < 600B            : ${okAvg ? "PASS" : "FAIL"} (${stats.avg.toFixed(2)})`);
	log(`第一帧不大于改之前     : ${okFirst ? "PASS" : "FAIL"} (${stats.initialBytes} <= ${baseInitial})`);
	log(`101 个核心帧画面一致  : ${okSame ? "PASS" : "FAIL"} (${cmp.mismatchFrames} 帧不一致)`);
	log(`新加入帧可单独拼出整屏 : ${okJoin ? "PASS" : "FAIL"} (新=${joinNew} 格; 旧实现同项=${joinOld} 格)`);

	if (!okAvg || !okFirst || !okSame || !okJoin) process.exitCode = 1;
}

main().catch(e => { err(e); process.exit(1); });
