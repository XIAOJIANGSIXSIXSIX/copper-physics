# CLI 使用说明

Copper Physics 的物理内核完全不依赖编辑器 API，所以可以脱离 EasyEDA 独立运行。
这个 CLI 就是那个独立入口。

**为什么需要它**：

- **进 CI**：`copper-physics analyze board.eprj3 || exit 1` 直接在流水线里拦住有问题的板子
- **可复现**：评委不用装扩展，`npx` 就能跑
- **批量分析**：一次跑几十块板，输出 JSON 汇总

---

## 快速开始

```bash
# 1. 构建 CLI
npm run build:cli

# 2. 看板级统计
node build/cli.mjs info my-board.eprj3

# 3. 结构诊断（去耦距离 / 铺铜 / 层冲突 / 网络割裂）
node build/cli.mjs analyze my-board.eprj3

# 4. IR Drop 压降
node build/cli.mjs ir my-board.eprj3 --net 3V3 --current 0.5

# 5. 电流密度与热点
node build/cli.mjs density my-board.eprj3 --net 3V3 --current 0.5
```

---

## 命令

| 命令 | 作用 |
|---|---|
| `info` | 只打印板级统计（板框 / 层数 / 器件 / 焊盘 / 走线 / 过孔 / 铺铜 / 电源网络）|
| `analyze` | 结构诊断，5 条规则 |
| `ir` | IR Drop 压降（只算一层）|
| `ir-multi` | IR Drop 压降（全层并联，推荐）|
| `density` | 电流密度与热点 + IPC-2152 温升 |

## 选项

| 选项 | 说明 |
|---|---|
| `-n, --net <name>` | 电源网络名（如 `3V3`、`VBAT`）|
| `-i, --current <A>` | 总电流（安培）。默认 `ir` 0.1A / `density` 0.5A |
| `-g, --grid <mil>` | 栅格边长。默认 `7.87`（≈0.2mm）|
| `-f, --format <fmt>` | `text` / `json` / `markdown`。默认 `text` |
| `-q, --quiet` | 不输出进度到 stderr |
| `-h, --help` | 帮助 |

## 退出码

| 码 | 含义 | 用法 |
|---|---|---|
| `0` | 没有 error 级问题 | 通过 |
| `1` | 有 error 级问题 | 拦下 |
| `2` | 运行失败（文件读不到、参数错误）| 报错 |

**这个语义是刻意设计的**，可以直接用于 CI：

```bash
# 有 error 就失败
node build/cli.mjs analyze board.eprj3 || exit 1

# 只关心 IR Drop 是否超阈值
node build/cli.mjs ir board.eprj3 -n 3V3 -i 0.5 -f json \
  | jq -e '.dropPercent < 5' > /dev/null || exit 1
```

---

## 输入格式：.eprj3

**`.eprj3` 是文件夹工程，不是 zip。**

```
my-board.eprj3/
├── PCB1.epcb2          ← PCB 文档（这个才是要分析的）
├── Schematic1.esch2
└── ...
```

CLI 接受两种输入：

1. **工程文件夹路径** —— 自动找里面的 `.epcb2`
2. **单个 `.epcb2` 文件路径** —— 直接分析

### 怎么得到 .eprj3

用 EasyEDA Pro 的「另存为本地工程」，或用官方 CLI：

```bash
lceda-pro open --path "path/to/your.eprj3"
```

官方 CLI 支持 `.eprj` / `.eprj2` / `.eprj3` / `.elib`，而且
`.eprj3` 文件夹工程会与编辑器**双向同步**（磁盘改动自动重载，编辑器保存自动落盘）。

---

## 文件格式细节（实现依据）

这一节记录实现时确认过的格式约定，来自官方
`lceda-pro doc format` 的类型定义。

### 每行一条记录

```
{"type":"LINE","ticket":4,"id":"..."}||{"layerId":1,"startX":0,...}|
 ↑ 外壳（type / ticket / id）          ↑ 载荷（各类型自己的字段）
```

- `||` 是外壳 / 载荷分界
- 行尾的 `|` 是记录终止符，换行必须是 **LF**（不是 CRLF）
- 载荷里的真实换行必须转义为 `\n`

### 文档结构

每个文档段必须以 `DOCHEAD` 开头：

```
{"type":"DOCHEAD","ticket":0,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"...","version":"3.0"}|
```

`docType` 可以是 `PCB` / `FOOTPRINT` / `SCH_PAGE` / `SYMBOL` / `SIMULATION` /
`PANEL` / `PANEL_LIB`。

**PCB 段必须有 `META` 行**（承载 title / schematic / board 等文档级信息）。

### 坐标系

**PCB 域坐标单位是 mil，且 Y 轴不做翻转。**

这一点容易搞错：官方 `TYAxisDirection` 说明里写得很清楚 ——

> **只有原理图族参与翻转**（`SCH` / `SCH_PAGE` / `SIM_SCH` / `SIMULATION` / `SYMBOL`）。
> `FOOTPRINT` / `DEVICE` / `BLOB` / **`PCB` 段整段原样透传** —— PCB 的 y 语义自 2.0
> 起就与 3.0 一致，从未取反，不在该转换范围内。

所以适配器读 PCB 时**直接取原值**，不做任何 Y 翻转。
（这与扩展里读 `TPCB_PolygonSourceArray` 的处理不同 —— 那个是 SVG 坐标系，要翻。）

### 关键类型字段

| 类型 | 关键字段 |
|---|---|
| `LINE` | `layerId` / `netName` / `startX,startY` / `endX,endY` / `width` |
| `ARC` | 同上 + `angle` / `arcType`（`DOT` 两点圆弧 / `CENT` 中心圆弧）|
| `PAD` | `layerId`（**三选一**：顶层/底层/多层）/ `netName` / `num` / `centerX,centerY` / `defaultPad` |
| `VIA` | `netName` / `ruleName`（**盲埋孔层范围在这里**）/ `centerX,centerY` / `holeDiameter` / `viaDiameter` / `viaType` |
| `POUR` | `layerId` / `netName` / `path` / `name` / `order` |
| `POURED` | id 是 `["POURED", 父pourId]`，实铜几何在 `path` |

**`viaType` 枚举**：`0` 通孔 / `1` 盲埋孔 / `2` 缝合孔。

**`PAD.layerId` 是封闭三选一**（顶层 / 底层 / 多层），
与 `LINE` / `POLY` 上的「任意层号」不同 —— 不要把两者取值域当成一样。

### 层编号

| 编号 | 层 |
|---|---|
| 1 | 顶层 |
| 2 | 底层 |
| 11 | 板框 |
| 12 | 多层 |
| 15~46 | 内层 1~32 |
| 47 | 孔层 |

---

## 用官方工具验证你写的 eprj3

如果你要自己生成或修改 eprj3 文件，**务必先用官方校验器过一遍**：

```bash
lceda-pro format validate --file my-board.epcb2
```

它会检查：

- 记录流结构（每行格式、`||` 分界、行终止符）
- JSON 合法性
- 文档头（`DOCHEAD` 必须是第一行）
- 必填字段（逐字段报错，带字段名和修复提示）
- 跨记录引用

**开发过程中这个校验器救了我很多次。** 比如：

```
{"severity":"error","code":"DOCHEAD_NOT_FIRST",
 "message":"文件在第一个 DOCHEAD 之前就出现了数据记录",
 "hint":"每个文档段必须以 {\"type\":\"DOCHEAD\"}||{docType,uuid,…} 开头。"}
```

报错精确到**文件行号 + 字段名 + 修复提示**，比读文档快得多。

加 `--fail-on-problem` 可以让它返回非零退出码，用于脚本门禁：

```bash
lceda-pro format validate --file x.epcb2 --fail-on-problem || exit 1
```

---

## 已知限制

| 限制 | 影响 | 说明 |
|---|---|---|
| 盲埋孔层范围 | 按通孔处理，连通性可能偏乐观 | 层范围在 `ruleName` 指向的设计规则里，适配器暂未解析规则表 |
| 叠层厚度单位 | 可能偏大或偏小 | `LAYER.thickness` 的单位官方未明确，适配器用「<1 视为 mm」的启发式并告警 |
| 只读 | 不改工程 | 刻意设计，避免破坏用户的工程文件 |
| 铺铜实铜 | 依赖 `POURED` 记录 | 如果工程里没算铺铜，`hasFill` 会是 false 并告警 |

**这些限制会写进 `warnings`，不会静默假设。**

---

## 实测样例

用一块 2000×100mil 的测试板（官方 `format validate` 认证通过）：

```bash
$ node build/cli.mjs ir test-project.eprj3 -n 3V3 -i 0.5

IR Drop 压降 — 3V3 @ 0.5 A
======================================================

最大压降    4.751 mV
压降占比    0.144%
等效电阻    9.503 mΩ

栅格        259 × 17（7.87mil）
铜节点      3302
迭代        414
求解耗时    137ms
收敛        是（真实残差 7.22e-11）
```

对照解析解：2000mil × 100mil × 1oz 铜带的电阻
`R = L/(σ·t·W) = 9.909 mΩ`，实测 9.503 mΩ，偏差 **4.1%**。

```bash
$ node build/cli.mjs density test-project.eprj3 -n 3V3 -i 0.5

最大电流密度  5.5 A/mm²
最窄处宽度    102.3 mil
估算温升      0.1 °C（外层）
```

对照解析值：`J = I/(w·t) = 0.5/(2.54×0.0348) = 5.66 A/mm²`，
实测 5.5 A/mm²，偏差 **2.8%**。
