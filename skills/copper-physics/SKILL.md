---
name: copper-physics
description: PCB 铜箔电学体检 —— DRC 之后的第一道电学筛查。当用户问「这块板子电源/去耦/铺铜有没有问题」「压降多大、会不会发热」「改完有没有变好」，或给了 .eprj3 / 板级快照 JSON 要你帮忙看板时使用。输出结构化问题清单（每条带 measured / expected / fix），按 fix 改完可重跑验证。
---

# Copper Physics —— 给 AI 的 PCB 电学体检

> DRC 全绿 ≠ 电送得到。这个工具把 PCB 当导体网络，回答「电到底送不送得到」。
> **每条问题都带 `fix` 字段（怎么改）** —— 你的任务就是读它、照着改、再重跑验证。

## 什么时候用

- 用户说「帮我看看这块板子」「电源/去耦/铺铜有没有问题」
- 用户问「3V3 压降大吗 / 会不会发热 / 哪里太窄」
- 用户改完板子，问「现在好了吗」
- 用户给了 `.eprj3` 工程文件或 `snapshot.json`（EDA 扩展菜单 ⑪ 导出）

不该用：用户要的是高精度 PI/SI 仿真（本工具 ±2~3%，是筛查，不是替代品）。

## 怎么调

**方式 A · CLI（推荐）**

```bash
node build/cli.mjs analyze board.eprj3 -f json -q     # ① 先跑这个
node build/cli.mjs fixplan board.eprj3 -f json -q     # ①′ 带优先级排序的修复计划
node build/cli.mjs budget  board.eprj3 -f json -q     # ② 电流预算
node build/cli.mjs ir       board.eprj3 -n 3V3 -i 0.354 -f json -q   # 单层压降
node build/cli.mjs ir-multi board.eprj3 -n 3V3 -i 0.354 -f json -q   # 全层并联（推荐）
node build/cli.mjs density  board.eprj3 -n 3V3 -i 0.354 -f json -q   # 电流密度 / 温升
```

**方式 B · MCP server**（如果客户端支持 MCP）

```json
{ "mcpServers": { "copper-physics": { "command": "node", "args": ["<repo>/mcp/server.mjs"] } } }
```

工具名：`copper_physics_analyze` / `copper_physics_fix_plan` / `copper_physics_budget` /
`copper_physics_ir` / `copper_physics_ir_multi` / `copper_physics_density` / `copper_physics_info`。

**输入**：`.eprj3` 工程文件 或 快照 JSON（扩展「⑪ 导出板级快照」）。
**退出码**：0 无 error；1 有 error（可进 CI）；2 运行失败。
**选项**：`-n/--net` 网络名；`-i/--current` 电流 A；`-g/--grid` 栅格 mil；`-f/--format text|json`；`-q/--quiet`。

## JSON 关键字段

`analyze` → `counts{error,warning,info}` + `findings[]`：
`ruleId, severity, title, detail, measured, expected, fix, targets`

`ir` → `ok, net, currentA, maxDropV, dropPercent, resistanceOhm, sources, sinks, grid, solver{iterations,residual,converged}, warnings`
`ir-multi` → 同上 + `layerCount, totalNodes, viaCount, skippedVias, layers[]`
`density` → `maxDensity, minWidthMil, estimatedTempRiseC, hotspotCount, warnings`
`budget` → 按网络电流（A）+ 来源

## 五条规则（`ruleId`）

| ruleId | 是什么 | 常见修法 |
|---|---|---|
| `pour-not-filled` | 铺铜有边框但没实铜（孤立铜被引擎丢弃，`poured:false` 却回 `verified:true`）| 附近打 1~2 个缝合孔，重建铺铜 |
| `layer-pour-conflict` | 同层放了 2 个不同网络的铺铜 → 互相避让 | 每个电源网络独占一层，冲突的铺铜挪走 |
| `decap-too-far` | 去耦电容离 IC 电源脚太远（>100mil，VBUS 类 150mil）| 把电容挪到对应电源脚旁 |
| `power-not-poured` | 电源网络有多个焊盘但没有铺铜 | 给它铺铜（内层平面或表层）|
| `net-fragmented` | 网络被割裂成多个不连通铜块 | 找断点 / 加过孔缝合 |

## 工作流（照着做）

1. `analyze`（或 `fixplan`）→ 有 error 先处理 error，再 warning，info 最后。
2. 每条 finding 照 `fix` 来（`targets` 是要动的对象，`measured`/`expected` 是差距）。
3. **改完重跑**同一条命令：`counts.error` 必须下降 / 对应规则消失，才算改好；没降就别声称已修复。
4. 想看电学：`budget` 拿该网络电流 → `ir` / `ir-multi` → `density`。
5. 汇报时带上精度声明与 warnings。

## 三条红线（会误导用户的坑）

- **`ok:false` 是建模/连通失败，不是数值结果**（不要拿 `maxDropV` 当「压降很大」）。
- **`warnings` 必须转述**（读不到板框、盲埋孔跳过、未收敛……）。
- **精度 ±2~3%**：只说「约 X mV，用于相对比较 / 找最差位置」，不要说「精确预测」。
- 单层 `ir` 与全层 `ir-multi` 口径不同：多层把**过孔电阻**串进去（通孔 ≈1mΩ 量级），
  个别板多层可能比单层**大**（SMARTBAND 单层 0.425mV / 全层 0.833mV；扫码枪单层 2.261 / 全层 2.178）。
  两者不要混着比。

## 边界声明（照抄即可）

> Copper Physics 是 DRC 之后的第一道电学筛查：结构诊断 + 一阶 FVM 的 IR Drop / 电流密度估算。
> 精度约 2~3%（0.2mm 栅格 + 真实焊盘接触电阻），适合做相对比较、找最差位置、定位窄颈，
> 不能替代专业 PI 仿真；读不到的数据 / 未收敛 / 割裂都会写进 warnings，不会静默假设。

更多：`docs/AI使用指南.md`、`llms.txt`、`docs/CLI使用说明.md`
