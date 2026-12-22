# AI Agent 使用指南（给「别人的 AI」看）

> **一句话**：Copper Physics 是一个「PCB 铜箔电学体检」工具。
> 你把板子交给它，它吐出**结构化的 JSON 诊断 + 修法**；你的 AI 读完就能动手改板，改完再跑一遍验证。
>
> 这份文档是写给 AI Agent（Claude Code / Cursor / Codex / EDA Agent 等）的操作手册，
> 也是给「想让 AI 帮自己修板」的用户的说明。

---

## 0. 三种接入方式（挑一个）

| 方式 | 怎么接 |
|---|---|
| **MCP server**（最省事）| `node mcp/server.mjs` → 7 个工具：`copper_physics_analyze` / `fix_plan` / `budget` / `ir` / `ir_multi` / `density` / `info`。配置见 [mcp/README.md](../mcp/README.md) |
| **CLI**（最通用）| `node build/cli.mjs fixplan board.eprj3 -f json -q` |
| **Agent Skill** | 把 [skills/copper-physics/SKILL.md](../skills/copper-physics/SKILL.md) 放进你的 skills 目录 |

---

## 1. 什么时候该用

- 用户说「我的板子 DRC 过了，但电源/去耦/铺铜有没有隐患？」
- 用户想知道「3V3 这条电源走线压降多大、会不会太窄、热点在哪」
- 用户在改板：加了电源层 / 挪了去耦电容 / 重新铺铜 —— 想验证改得对不对
- 用户是电子小白，看不懂 EDA 里的 DRC/DFM 报告，想让你帮他看板

**不该用的时候**：用户要的是高精度 PI 仿真（2~3% 精度、0.2mm 栅格，这是筛查工具，不是 SI/PI 专业仿真替代品）。

---

## 2. 怎么调用（CLI 是给 AI 的主入口）

需要 Node ≥ 20。仓库根目录执行（先 `npm i` + `npm run build:cli`，或用仓库里的 `build/cli.mjs`）。

```bash
# ① 结构诊断（先跑这个）
node build/cli.mjs analyze  board.eprj3              -f json -q
node build/cli.mjs analyze  board-snapshot.json      -f json -q

# ①′ 修复计划（按 error→warning→info 排序，带 priority）
node build/cli.mjs fixplan  board.eprj3              -f json -q

# ② 电流预算 → 告诉你去耦/电源网络大概要多大电流
node build/cli.mjs budget   board.eprj3              -f json -q

# ③ 压降（单层）
node build/cli.mjs ir       board.eprj3 -n 3V3 -i 0.354 -f json -q

# ④ 压降（全层并联 · 推荐）
node build/cli.mjs ir-multi board.eprj3 -n 3V3 -i 0.354 -f json -q

# ⑤ 电流密度 / 温升
node build/cli.mjs density  board.eprj3 -n 3V3 -i 0.354 -f json -q

# 只读统计
node build/cli.mjs info     board.eprj3 -f json -q
```

**输入**：`.eprj3` 工程文件，或 EDA 扩展「⑪ 导出板级快照」得到的 JSON（快照里带 `snapshot:true` 标记）。
**选项**：`-n/--net` 网络名；`-i/--current` 总电流（A）；`-g/--grid` 栅格 mil（默认 7.87）；`-f/--format text|json|markdown`；`-q/--quiet`。
**退出码**：`0` 没有 error；`1` 有 error 级问题（能直接进 CI）；`2` 运行失败（读不到文件、参数错等）。

> 在 EDA 里（已有编辑器）也可以走扩展菜单 ①~⑪，或让 EDA 里的 AI Agent 调扩展。
> 没有 `.eprj3`？让用户在 EDA 里跑「⑪ 导出板级快照」得到快照 JSON 再离线分析。

---

## 3. JSON 长什么样

### `analyze -f json`（最常用）

```json
{
  "project": "物联网扫码枪",
  "durationMs": 5,
  "counts": { "error": 4, "warning": 8, "info": 6 },
  "findings": [
    {
      "ruleId": "pour-not-filled",
      "severity": "error",
      "title": "铺铜「POUR4」有边框但无实铜",
      "detail": "……常见原因：孤立铜（没有任何过孔/走线与之相连）被引擎静默丢弃……",
      "measured": "0 个填充区域",
      "expected": "≥1 个填充区域",
      "fix": "在该网络附近打 1~2 个缝合孔，然后重建铺铜（rebuildCopperRegion）",
      "targets": ["POUR4"]
    }
  ]
}
```

字段：`ruleId`（规则）· `severity`（error/warning/info）· `title` · `detail`（为什么）·
`measured` / `expected`（实测 vs 期望）· `fix`（怎么改）· `targets`（涉及对象）。

### 五条规则（`ruleId`）

| ruleId | 是什么 | 常见修法（`fix` 字段会给更具体的）|
|---|---|---|
| `pour-not-filled` | 铺铜有边框但没实铜（孤立铜被引擎丢弃，`poured:false` 但 API 仍回 `verified:true`）| 附近打 1~2 个缝合孔，重建铺铜 |
| `layer-pour-conflict` | 同一层放了 2 个不同网络的铺铜 → 互相避让，有一个会被切碎 | 每个电源网络独占一层，冲突的铺铜挪走 |
| `decap-too-far` | 去耦电容离 IC 电源脚太远（>100mil，VBUS 类 150mil）| 把电容挪到对应电源脚旁（≤100mil）|
| `power-not-poured` | 电源网络有多个焊盘但没有铺铜（全靠走线）| 给它铺铜（内层平面或表层铺铜）|
| `net-fragmented` | 网络被割裂成多个互不连通的铜块（有铺铜的网络目前跳过该检查）| 找断点/加过孔缝合 |

### `ir` / `ir-multi -f json`

```
ok, net, currentA, maxDropV, dropPercent, resistanceOhm,
sources[], sinks[], grid{nx,ny,gridMil,copperNodes,totalNodes},
solver{iterations,residual,converged,solveMs}, warnings[]
```
`ir-multi` 另有 `layerCount, totalNodes, viaCount, skippedVias, layers[{layerId,layerName,copperNodes,minV,maxV}]`。

**读数要点（必须按这个跟用户讲）**：
- `ok:false` 的 `error` 是**明确失败**（如「源与汇不连通」）→ 不能当成「压降大」。
- 看 `solver.converged` 与 `solver.residual`（<1e-9 才算收敛）。
- 绝对值偏差 2~3% 只适用于已验证的基准几何/栅格；复杂板应做网格敏感性分析，只说「相对比较 / 找最差位置」，不要说成「精确预测」。
- `warnings` 里每一条都要转述给用户（读不到的数据、未收敛、跳过盲埋孔…）。
- 单层 `ir` 与全层 `ir-multi` 口径不同：多层把**过孔电阻**也串进去（一个通孔 ≈ 1mΩ 量级），
  所以多层数字可能比单层**大**（v1.12 起：SMARTBAND 单层 0.231mV，全层 2.821mV）。端点自动选
  （源=稳压器输出/连接器电源脚 → 汇=电流预算最大负载；也可 `--source/--sink` 指定）。

### `density -f json`

`maxDensity`（A/mm²）· `minWidthMil` · `estimatedTempRiseC` · `hotspotCount` · `warnings[]`。
热点阈值 100 A/mm²（经验阈值）。温升公式是 **IPC-2221 系经验式**（系数 0.048/0.024，指数 0.44/0.725）——叫「经验温升估算」，不要标 IPC-2152。

### `budget -f json`

按网络汇总的电流（A）+ 每条电流的来源（哪个器件、哪个属性、多少 mA）。给 `ir` 的 `-i` 用。

---

## 4. 给 AI 的工作流（照着做）

1. **先 `analyze`**。有 `error` 先处理 error，再 warning，info 最后。
2. **每条 finding 照 `fix` 来做**（`targets` 是要动的对象；`measured`/`expected` 是差距）。
   - 能改就改（用户在编辑器里 / 你有 EDA API 权限）；改不了就把 finding + fix 翻译成人话给用户。
3. **改完重跑**同一条命令：error 数应下降；没降就说明没改对，别声称已修复。
4. 想看电学：`budget` 取该网络电流 → `ir`（单层）/ `ir-multi`（全层）→ `density`。
   把 `maxDropV` / `resistanceOhm` / `maxDensity` 告诉用户，**并带上 2~3% 精度声明**。
5. 不要替用户做 PCB 改动之外的事（比如不要自动下单打板）。

**三个红线**（会误导用户的坑）：
- **不要把 `ok:false` 当数值结果**（那通常是连通性/建模失败，不是"压降很大"）。
- **不要忽略 `warnings`**（读不到板框、盲埋孔跳过、未收敛…这些会让结论失真）。
- **不要说"绝对精确"**；请说「约 X mV，误差 ±2~3%，适合相对比较」。

---

## 5. 常见问题 → 修法速查（给 AI 的 playbook）

| 现象（用户说）| 先跑 | 大概率是什么 | 怎么修 |
|---|---|---|---|
| 「DRC 过了，但电源好像不对」| `analyze` | `pour-not-filled` / `power-not-poured` / `layer-pour-conflict` | 按 fix：加缝合孔重建铺铜 / 铺铜 / 铺铜分到独占层 |
| 「去耦电容放得对不对」| `analyze` | `decap-too-far`（带具体距离）| 把电容挪到对应 IC 电源脚 ≤100mil（VBUS 150mil）|
| 「3V3 压降大吗」| `budget` → `ir` / `ir-multi` | 看 `maxDropV` / `resistanceOhm` | 窄 / 长 → 加宽走线、铺铜、多打缝合孔 |
| 「哪里太窄/会发热」| `density` | `maxDensity` / `minWidthMil` | 加宽最窄处；热点 >100 A/mm² 需处理 |
| 全层 ir 报「源与汇不连通」| `ir-multi` | 多层网格连通性（几何/建模）| 先 `ir` 单层确认；报告里注明是建模限制；检查该网络的过孔/铺铜是否真断开 |
| 「板框读不到 / 数据缺失」| 看 `warnings` | 板框层不是线/弧；或层 ID 不同 | 明确告诉用户「这部分数据缺失，结论可能不准」|

> 修完的**验证标准**：`analyze` 的 `counts.error` 归零（或对应规则消失），必要时 `ir` 的 `maxDropV` 下降。

---

## 6. 给 AI 的边界声明（照抄即可）

> Copper Physics 是 DRC 之后的第一道电学筛查：结构诊断 + 一阶 FVM 的 IR Drop / 电流密度估算。
> 精度约 2~3%（0.2mm 栅格 + 真实焊盘接触电阻），适合做**相对比较、找最差位置、定位窄颈**，
> 不能替代专业 PI 仿真；读不到的数据 / 未收敛 / 割裂都会写进 warnings，不会静默假设。

---

## 7. 文件 / 入口索引

| 是什么 | 在哪 |
|---|---|
| CLI 源码 | `src/cli/index.ts`、`build/cli.mjs` |
| CLI 说明 | `docs/CLI使用说明.md` |
| 规则实现 + 文案 | `src/core/diagnostics.ts` |
| IR / 多层 IR / 密度 | `src/core/ir.ts`、`src/core/multi-ir.ts`、`src/core/current.ts`、`src/core/fvm.ts` |
| EDA 扩展（人用菜单） | `release/copper-physics_v1.11.0.eext` |
| 实测数据（两块真实板）| `docs/新板实测-扫码枪V1.4.md`、`docs/真实板实测报告.md` |
| 演示视频 | 工作区 `CopperPhysics-演示视频.mp4`（1:20）|
