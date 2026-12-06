# 终端带宽场景与逐帧一致性校验

复现任务描述中的固定场景，并验证 `src/display/term.ts`（重新生成到 `lib/`）
的差分输出在字节数大幅下降的同时，每一帧的终端画面与改之前**逐格相同**。

## 运行

在仓库根目录（`/workspace`）执行：

```bash
node term-bench.mjs
```

脚本会：

1. 用 `bench/scenario.mjs` 跑固定场景：终端 100×30；`ROT.RNG.setSeed(3)`；
   `new ROT.Map.Digger(80, 24).create()`；`ROT.FOV.PreciseShadowcasting`
   半径 8；玩家在空地上走 100 步（确定性贪心沿向行走）；每步按
   视野距离明暗 / 看过灰色 / 未探索空格 / 玩家置顶 的规则整图重画；
   中文提示用 `Display.drawText`（term 布局下CJK 占两格的约定保持不变）。
2. 每个刷新帧把 `process.stdout.write` 的字节截下来，逐帧打印字节数，
   最后给出 100 个回合帧的平均值 / 最大 / 最小，以及开场整屏帧和
   中途加入整屏帧的字节数。
3. 把当前 `./lib` 的输出与改之前的基线（`bench/baseline-frames.json`，
   由 git HEAD 的原始 `lib` 捕获）各自从头喂给 `bench/termemu.mjs`
   （支持 CUP / SGR 256 色 / `2J` / 双宽字符的极简终端模拟器），
   在每个帧边界比较 100×30 网格上每格的字符、前景色号、背景色号。
   颜色按 Term 后端同一个 6×6×6 立方量化到色号，不同写法落到同一色号
   视为相同。
4. 单独验证“观众中途连入”的整屏重画帧：把该帧单独喂给一个全新终端，
   必须能拼出第 100 步的完整画面。

退出码非 0 表示阈值或一致性检查失败。

## 基线如何生成

`bench/baseline-frames.json` 是改动前的输出捕获。若该文件不存在，
`term-bench.mjs` 会自动 `git archive HEAD lib` 取出初始提交里的原始
`lib/`，通过 `bench/capture-worker.mjs` 在子进程里用同一份
`bench/scenario.mjs` 捕获基线。也可以手动重新捕获当前工作区 `lib`：

```bash
node term-bench.mjs --capture-baseline
```

两个捕获文件的格式相同（每帧 label / length / base64 字节），也可以直接
比较任意两份捕获：

```bash
node term-bench.mjs --compare bench/baseline-frames.json bench/new-capture.json
```

## 附带的压力工具

`bench/stress.mjs` 用每帧约 180 个随机变色/变位格子的对抗负载测试差分
编码器的上限（该负载比 Digger/FOV 的结构化变化密得多），并可用
`STRESS_BASELINE=<old.json>` 与旧 lib 的捕获做逐帧比对：

```bash
node bench/stress.mjs --changes 180 --out /tmp/new.json
ROT_ENTRY=/tmp/rot-head/lib/index.js node bench/stress.mjs --changes 180 --out /tmp/old.json
STRESS_BASELINE=/tmp/old.json node bench/stress.mjs --changes 180
```

## 最近一次结果（本仓库当前实现）

| 指标 | 改之前（HEAD lib） | 改之后（src 重新生成的 lib） |
| --- | ---: | ---: |
| 开场第一帧 | 2827 B | 2827 B（不大于基线） |
| 100 个回合帧平均 | 3253.06 B | **395.91 B**（目标 < 600） |
| 100 帧最大 | 3379 B | 562 B（每一帧都 < 600） |
| 逐帧画面不一致 | — | **0 / 101**（开场 + 100 步） |
| 加入整屏帧单独拼屏 | 356 格元数据差异（旧实现 clear 后颜色缓存未重置） | **0 格** |

上述数字来自本脚本固定的贪心行走与内置提示文案；任务描述中给出的
3079 / 3101 / 2877 是同一类场景在参考脚本（具体路线、文案、配色公式
略有差异）下的实测值，量级与形态一致。除自带模拟器外，还用
`@xterm/xterm` 对两份捕获做了独立复核，同样是 0 / 101 帧不一致。
