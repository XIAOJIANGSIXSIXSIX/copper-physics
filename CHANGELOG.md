# Changelog

本项目的所有重要变更记录在此。

格式说明：这个项目在开发过程中经历了大量真实修复，每个版本都对应一个
**具体发现的 bug**，而不是"例行更新"。所以版本号密度高，但每一条都有实证。

---

## [1.12.0] - 2026-12-23

**P0 修复（第三方代码审查）**：跨层误接、铺铜孔洞丢失、负载端点脱节。三项都会改变「哪些铜参与导电」。

- **跨层误接（P0-1）** `src/core/multi-ir.ts` / `src/core/ir.ts`
  - 表贴焊盘只映射到自己所在层；通孔焊盘按贯穿所有层处理，并**新增通孔焊盘＝层间镀铜孔壁耦合**（和过孔一样，以前通孔焊盘没连层间）。
  - 过孔只连它跨越的层（按 `copperLayers.zIndex` 物理层序，不是层 ID 大小）；`1→15` 盲孔不再连到层 2。
  - 只让「源→汇」连通块参与导电，孤立铜块固定 0V（以前浮着 → 矩阵奇异 / 或跨层误接）。
  - 审查反例验收：单层 4.413 mV；加一层无连接铜 **仍 4.413 mV**（旧 2.207）；源顶层/汇底层无过孔 → 报断路（旧 2.207）；
    盲孔 1→15 → 报断路（旧 5.057）；贯通孔 1→2 → 5.057 ✓
- **铺铜孔洞（P0-2）** `types.ts` / `snapshot.ts` / `eprj3.ts` / `copper-extract.ts` / `snapshot-io.ts`
  - `PourInfo.fillPolygonHoles` 保存 organizeRings 的孔洞；提取铜时带上 holes。快照版本 1 → 2（旧快照告警、按实心处理）。
  - 100×100mil 中间 40×40 孔：孔数 1 → 1（旧 0）；孔中心不导电；面积 8400 mil²；栅格化后中心无铜。
- **端点脱节（P0-3）** `ir.ts` / `cli/index.ts` / `mcp/server.mjs`
  - 自动选源：稳压器输出（Output Voltage 匹配网络电压 → SMARTBAND U2.5）→ 连接器 → 电源 IC → 最大焊盘。
  - 自动选汇：电流预算里本网络最大耗电器件（U1 354mA → U1.3）→ 离源最远 IC → …。
  - CLI 真正解析 `--source/--sink`（之前传了被忽略）；MCP 同名参数；多个端点明确拒绝；不存在的端点报错。
  - CLI 校验：`-i abc`、`-i -1`、`-g 0`、未知参数 → 退出码 2（以前静默算出 0 密度）。
  - 单层 ir 端点不在求解层 → 打印「投影」告警（单层模型忽略换层路径）。
- 测试：新增 `p0-fixes` 套件 34 项 → **617 通过 / 22 套件**。
- **数字变化（旧数字来自有 bug 的模型，别再用）**：
  - SMARTBAND 3V3 单层 0.425 → **0.231 mV / 0.651 mΩ**；多层 0.833 → **2.821 mV / 7.969 mΩ**（U2.5→U1.3，6 层，37 过孔连接）
  - 扫码枪 +3V3 单层 2.261 → **2.022 mV / 5.777 mΩ**；多层 2.178 → **39.459 mV / 112.739 mΩ**（125,926 节点 3 层 7 过孔）
    —— 旧数字把顶层 10mil 细走线短路了；修复后暴露真实窄颈：顶层 +3V3 39 条 10mil 走线总长 2737mil ≈ 135mΩ。
  - 视频 v3 里「2.178mV / 6.222mΩ」为 v1.11 旧模型数值，需重录旁白/改字幕后再发（见 docs/演示视频脚本.md 注）。

## [1.11.0] - 2026-12-21

**AI 优先（AI-first）：让「别人的 AI」直接接入 —— MCP server + Skill + `fixplan`。**

用户只需要问一句「我这板子行吗？」—— AI 负责看懂，并按 `fix` 字段去改。

- **`mcp/server.mjs`**：零依赖 stdio MCP server（JSON-RPC 2.0），暴露 7 个工具：
  `copper_physics_analyze` / `fix_plan` / `budget` / `ir` / `ir_multi` / `density` / `info`；
  `initialize` 带 `instructions`（告诉 AI 怎么用 + 三条红线）。Claude Desktop / Cursor 直接接。
- **`skills/copper-physics/SKILL.md`**：Agent Skill 文件（frontmatter + 何时用 / 怎么调 / 五条规则 / 工作流 / 红线）。
- **CLI `fixplan` 子命令**：按 error→warning→info 排序的修复计划（`priority / ruleId / measured / expected / fix / targets`）。
- README 顶部改成 **「这不是给人用的工具 —— 是给 AI 用的」**；`mcp/README.md`；`npm run mcp`。
- 测试：MCP 端到端（initialize → tools/list → fix_plan → ir_multi → info）通过。
- **演示视频 v3（大众向）**：约 53s · 1080p · **Agnes Video 2.5 生成 8 个 10s 镜头**（暗色板金色光流 / 绿色对勾 /
  激光扫描 15 个问题 / 电容离芯片 464mil / 电容飞回芯片脚边 / 电流光流 + 压降 2.178mV / AI 光球 / 金色光波结尾卡）
  + 神经旁白 + numpy 120BPM 电子配乐 + PIL 动态字幕。素材 `D:\tmp\video3\`；脚本 `docs/演示视频脚本.md`。
  旧版备份：`CopperPhysics-演示视频-v1-2m22.mp4`、`…-v2-1m20.mp4`。
- **视频 v3 竖屏版（抖音 9:16）**：`CopperPhysics-演示视频-竖屏.mp4` —— 1080×1920 / 30fps / 53.03s；
  同 8 个 prompt + `aspect_ratio:"9:16"` 重新生成（720×1280→1080×1920）+ 竖屏重排（顶部品牌条、居中大字、
  字幕在底部 UI 之上、结尾卡重排）；顺手修了结尾卡 0.2s 残影（横版也修了）。素材 `D:\tmp\video3\vertical\`。

---

## [1.10.1] - 2026-12-21

**epru 焊盘映射解开了 —— `.epru`「零导出」路径补上焊盘（196/196 与 captureBoard 真值一致）。**

之前卡在「device → footprint 映射对不上」，其实找错了方向 —— 真正的映射是
**PCB 段 ATTR 的 `Footprint` 属性**：
`ATTR { parentId: 器件id, key: "Footprint", value: "38af965a093985c3" }`
→ value 就是 FOOTPRINT 段的 docUuid（42/42 精确命中）。

- `epru.ts` 新增 `extractEpruPads(epruText, pcbDocUuid)`：ATTR Footprint → FOOTPRINT 段 PAD
  （局部坐标）→ `transformLocalToBoard` → 板级焊盘；`readEpruBoard` / `readAllEpruBoards` 自动补焊盘。
- 焊盘 id = `compId + suffix`（来自 PAD_NET id `["PAD_NET", compId, padNum, suffix]`）→ 与 captureBoard 一致。
- 三个细节：同号焊盘（U1 的 9 个散热焊盘都叫 "49"）按 PAD_NET 记录顺序分配 suffix；
  底层器件焊盘 layerId 1→2；rotation 归一到 (-180, 180]。
- 验证：SMARTBAND-C6 PCB3（doc `ae66d2b5285b7862`，index 1）
  **196/196 焊盘逐字段一致**（x/y/宽高/旋转/层/网络/位号/焊盘号/通孔）、38/38 器件一致。
- 测试：新增 `epru-pads` 套件（27 条）→ 全套 **583 通过**；lint 0、tsc 0。
- **仍未解决**：epru 的 POURED 是 `pourFill[]` 形状、且与 POUR 无 id 关联 → 铺铜填充仍读不到，
  IR 仍失败（epru 路径暂不能替代快照导出；详见 `docs/epru格式笔记.md`）。

---

## [1.10.0] - 2026-12-21

**多层 IR 不再「源与汇不连通」：斜走线被采成对角单格链 + 过孔格心漏采样。**

扫码枪 V1.4 的 `ir-multi`（+3V3 @0.35A）之前直接报错
「被割裂成 11 个铜块（3/52 个源节点找不到接地的汇节点）」。

### 根因 1：斜走线被采成「对角单格链」，4 邻接判定为断路

7.87mil 格心采样，10mil 宽、45° 的斜走线只剩一串只在对角相接的单格：

| 层 | 修复前连通块 | 其中 1 格大的斜链 |
|---|---|---|
| 层1 Top | 9 块 | — |
| 层15 Inner1 | 35 块 | 33 个单格 |
| 层16 Inner2 | 18 块 | 15 个单格 |

修法（fvm.ts `assembleEdges`）：补「**仅靠一个角接触**」的对角边
（两个正交中间格都无铜时才补），电导 g/√2（路径长 √2 倍）。
实心铜区不受影响（正交中间格有铜 → 不补）→ 单层 ir 数字没变。

### 根因 2：过孔「几何上在铜内、格心不在铜」→ 层间连接漏掉

4 个 +3V3 过孔里 3 个的格心不在铜内：

| 过孔 | 几何在铜内的层 | 格心命中 |
|---|---|---|
| (751.0, 922.9) | 1,15,16 | 1,16（漏层15）|
| (588.9, 920.5) | 1,15,16 | 15,16（漏层1）|
| (1798.3, 1079.6) | 1,16 | 1（漏层16）|
| (577.6, 1662.6) | 1,15,16 | 1,15,16 ✓ |

修法（fvm.ts 新增 `findCopperCellNear` + multi-ir 过孔命中改用）：
精确格不是铜时，在过孔半径内（max(2·grid, 直径/2+grid)）找最近的同网铜格吸附。

### 端点统一

多层原来用「离板中心最远 → 离它最远」→ 选出 C14.1 → U1.3
（跟单层的 J6.6 → U4.5 不是同一条路径）。
连通性修好后，多层改用与单层同一套 `autoPickEndpoints`
（连接器电源脚 → 电源 IC → 最大焊盘；汇=离源最远的 IC）。
`ir.ts` 的 `autoPickEndpoints` / `findPadByKey` 改为 export。

### 结果

| 项 | 修复前 | 修复后 |
|---|---|---|
| 扫码枪 +3V3 ir-multi | ✗ 不连通（11 块）| **2.178 mV / 6.222 mΩ**（3 层 125926 节点、7 个过孔连接、5.2s、源 J6.6 → 汇 U4.5）|
| 扫码枪 +3V3 单层 ir | 2.261 mV / 6.461 mΩ | 不变 |
| SMARTBAND 3V3 ir-multi | 1.387 mV / 3.919 mΩ | **0.833 mV / 2.353 mΩ**（6 层 112771 节点、39 个过孔连接；端点 J3.1 → U6.9）|
| SMARTBAND 3V3 单层 ir | 0.425 mV / 1.199 mΩ | 不变 |

- 扫码枪多层略低于单层（2.178 < 2.261）：并联层收益 > 过孔电阻，合理。
- SMARTBAND 多层 (0.833) 高于单层 (0.425)：多层模型把 39 个过孔
  （12mil 孔 / 1mil 镀层，通孔约 1mΩ 量级）串进路径；单层模型不含过孔 → 口径不同。
- 测试 556 通过（+6 条新回归：斜走线对角连通、过孔吸附）；lint 0、tsc 0。

### 演示视频 v2 + 面向 AI 的文档（同日）

- **视频重做**：旧版 2:22、SAPI 机械音 → 新版 **1:20（79.8s）**、edge-tts 神经语音
  （`zh-CN-YunxiNeural`，+20% 语速）+ 轻推镜 + 背景垫；7 页幻灯片重写、数字更新到 v1.10.0。
  素材：`D:\tmp\video-cp\slides2.html`、`tts2.py`、`make_music.py`、`build_video2.py`；
  脚本：`docs/演示视频脚本.md`（重写）。旧版备份 `CopperPhysics-演示视频-v1-2m22.mp4`。
- **面向 AI Agent 的使用指南**：新增 `docs/AI使用指南.md` + 根目录 `llms.txt`，
  README 加「给 AI Agent 用」段。核心：`analyze -f json` 的 `fix` 字段 → AI 照着改板 →
  重跑验证；五条规则 / JSON 字段 / 常见问题速查 / 三条红线。

---

## [1.9.2] - 2026-12-21

**14 个菜单逐个点过一遍（真实 EDA 桌面操作），抓出 3 个 UI/导出 bug。**

### bug 1：导出永远写进 EDA 虚拟文件系统，用户拿不到文件（⑧ ⑩ ⑪）

现象：点「⑧ 导出 IR Drop 报告」→ 弹「导出成功…已写入 EDA 文件系统
C:/Windows/Temp/…md」；提示还说**「请在扩展界面里再点一次导出，用弹出的系统保存
对话框选位置」** —— 再点一次还是同样的提示，永远不会弹系统保存框。

根因：`exportTextFile` 用 `typeof document !== 'undefined'` 判断「是不是扩展 UI 环境」。
但 EDA 扩展沙箱里 `document` / `window` 被平台**显式置为 undefined**
（见 pro-api `fc()` 的沙箱对象），所以 `hasDom` 恒为 false → 首选 `saveFile` 永远被跳过。

实测：在扩展里直接调 `eda.sys_FileSystem.saveFile(file, name)` **会弹原生「另存为」
窗口**（Electron 窗口，944×592）；用户选路径并保存后，文件真的写在磁盘上。

修法：**无条件先试 `saveFile`**；没有对话框的环境（CLI/invoke）它抛错 → 自动降级到
虚拟文件系统 → 手动复制。

验证：点 ⑧ → 原生「另存为」窗口（默认文件名 `ir-drop-+3V3-<ts>.md`）→ 存到
`D:\tmp\cp-ir-report-test.md`，609 字节，内容与对话框一致。

### bug 2：电流密度模式下热力图文案串台

跑完 ⑤ 电流密度再打开 ⑦ 热力图：标题还是「压降热力图」、图例左端还是
「0V（汇）」、说明还是「颜色表示电压高低…」。
修法：如果按 `payload.mode === 'current'` 切换 — 标题「电流密度热力图」、
图例「低密度 → 高密度」、说明改为电流密度；IFrame 窗口标题也跟着模式走。

### bug 3：电流密度结果里指向「⑥ 查看热力图」

实际菜单里「查看热力图」是 ⑦（⑥ 是电流预算）。两处文案改回 ⑦。

### 顺带确认（不是 bug）

- 热点阈值 100 A/mm²（IPC-2152 参考），最大 50.0 A/mm² → 热点数 0，自洽
- ⑨ 定位问题：选「5. [WARNING] C7 距 U1 的 +3V3 脚 826mil」→ 确认 → 视图真的
  跳过去了（缩放从 458% 变 204%，视图平移到该处）
- ⚡ 最简扫描 20ms、⚠ 诊断模式 27ms、① 扫描 10ms

---

## [1.9.1] - 2026-12-21

**真机装扩展：菜单在 PCB 视图里怎么才能点到。**

- 本地导入后，扩展管理器 → 已安装 → Copper Physics → 配置 里
  「显示在顶部菜单」「允许外部交互」**默认都是关的**，要手工勾上（导入新版本会重置）。
- 勾上并重启 EDA 后，PCB 视图顶部菜单栏（文件…导出）里**还是看不到** Copper Physics：
  因为 PCB 顶栏被 9 个内置菜单占满（670px），扩展菜单被收进最右的**「更多」溢出下拉**
  （就是「导出(R)」右边那个小箭头 / ⌄）→ 点开才看到
  「高级 | 设置 | 帮助 | Copper Physics | EDA Agent」。
- 另：`extension.json` 的 `headerMenus` 声明在 4.1.x 上不保证渲染 —— 对照官方
  EDA Agent Connector 的打包代码，补上 `activationEvents: {onStartupFinished: true}`，
  并在 `activate()` 里主动调 `eda.sys_HeaderMenu.insertHeaderMenus(...)`（延迟重试、幂等）。
  重启后无需手工插入，菜单自动出现。
- 验证：v1.9.1 重启 EDA → 点「更多」→ Copper Physics 子菜单 14 项齐全 → 14 项全部逐一点过。

---

## [1.9.0] - 2026-12-20

**第二块真实板（物联网扫码枪 V1.4）实测，抓出 4 个解析/判定 bug。**

新板：4 层 / 45 器件 / 222 焊盘 / 622 走线 / 62 过孔 / 6 铺铜。
走线、过孔、器件、焊盘数量都跟 DFM 对得上，**但铺铜几何不对**：

```
铺铜 bbox: (-22, -10.9) ~ (2372.9, 2343)   ← Y 到 2343
板框:      0 ~ 2362 × 0 ~ 1771.6          ← 板只有 1772 高
```

铺铜跑到板子外面去了 → 一路查出 4 个 bug。

### bug 1：链式 ARC 没处理（geometry.ts / eprj3.ts）

EasyEDA 的铺铜 source 里，连续圆弧会写成：

```
... 607.28 1692.41 ARC 71.07 593.95 1682.88 ARC 81.86 559.76 1681.66 L 530.12 ...
```

第二个 ARC 直接接在上一个 ARC 后面（起点 = 上一段的终点），没有重复写 x y。
旧解析器把单独的 `ARC` 当未知 token 跳过 → 后面的数字错位 → 多边形严重失真。

| | 旧 | 新 |
|---|---|---|
| POUR1 铜岛 | 18 | 26 |
| POUR2 铜岛 | 18 | **1**（整层地平面）|
| POUR6 铜岛 | 9 | **1** |
| 铺铜 bbox maxY | 2343 | 1805.2（板框 1771.6）|

修法：加链式 ARC 分支，记录 `lastRaw`（上一个点的原始坐标）。

### bug 2：圆弧方向反了 —— 199 条弧 188 条到不了终点

`side = angleDeg >= 0 ? -1 : 1` 符号反了。

用 EDA 自己的 `eda.sys_Math.calculateArea()` 当基准验证（扫码枪 POUR1 ring0）：

| | 面积 |
|---|---|
| 旧 | 11983.86 |
| 新 | 13173.42 |
| EDA 基准 | 13235.19 |

差 0.48% 是圆弧采样误差（8 段/90°）；把采样加到 128 段收敛到 13171 —— 形状对了。
更直接的证据：199 条弧里旧逻辑 **188 条落不到给定终点**，新逻辑 **199/199 精确命中**。

180° 的弧是对称的，所以以前的测试没抓到；SMARTBAND 的 P3V3 正好全是 180° → 面积不变。

**影响**：SMARTBAND 的 GND_TOP / GND_BOT / PVBAT / PLCDVCC 铺铜形状都变了。
重建样本后重跑：

| 命令 | 旧 | 新 |
|---|---|---|
| `ir`（3V3 0.354A，单层）| 0.425mV / 1.199mΩ | 0.425mV / 1.199mΩ（P3V3 没变）|
| `ir-multi`（3V3 0.354A，6 层）| 1.213mV / 3.425mΩ | **1.387mV / 3.919mΩ** |

旧样本存 `samples/archive/SMARTBAND-C6-PCB3.pre-arc-fix-20261220.json`。

### bug 3：电源网络命名认不出 `+3V3` / `VSYS`

`isPowerNet` 的正则只有 `^3V3$`，扫码枪板叫 `+3V3`（带加号）；也没有 `VSYS`。
→ 去耦检查 / 电源未铺铜 / 电流预算 **整块漏掉**。

修复后扫码枪板诊断从 10 条变 19 条：
- `decap-too-far` 4 → **11**（与 DFM 报告 11 条逐条一致：
  C1 451 / C2 497 / C3 247 / C4 450 / C5 676 / C7 826 / C9 1359 /
  C10 137 / C11 770 / C13 1283 / C14 165）
- 电流预算：`U1 → +3V3 350mA` 能归属了

顺带加了 `VCC_xx` / `VDD_xx` / `+5V` 等。

### bug 4：连通性判定把 T 接误报成「网络割裂」

认了 VSYS 之后，报「VSYS 被分割成 2 个不连通的铜块」——**是误报**。

实测：走线端点 (1728.6, 660) 落在竖线 (1730, 614.4)→(1730, 680) 的中间
（差 1.4mil，线宽 10mil，铜皮是连着的）。

旧逻辑只比「端点 == 端点」，没有 T 接/十字接。

修法：加点到线段距离（线宽内算连通）、点是否落在焊盘铜皮内（不必等于焊盘中心）、
过孔落在走线中间。

修完 VSYS 不再报 → 扫码枪板 **18 条**（4 error / 8 warning / 6 info）。

### 扫码枪 V1.4 横板实测结果

| 检查 | Copper Physics | DFM（pcb check）|
|---|---|---|
| decap-too-far | 11 | 11 ✓ 逐条一致 |
| 电源网络无铺铜 | 3（VBUS / VBAT / VSYS）| 3 ✓ |
| 铺铜有边框无实铜 | 3（POUR3 / POUR4 / POUR5）| — |
| 同层多网络铺铜 | 1（层 16：+3V3 + GND 边框）| — |
| 合计 | 18 条 | |

### bug 5：multi-ir 没有连通性检查 —— 不连通时返回 1.1e31 mV 的"结果"

扫码枪 +3V3 跑 `ir-multi`：**54 秒、残差 3.03e18、压降 1.133e31 mV**。
单层 `ir` 正常（2.261mV / 6.461mΩ）。

原因：`multi-ir.ts` 没有像 `ir.ts` 那样的连通性前置检查 —— 源汇不连通时
矩阵奇异，PCG 跑满 30000 次迭代后返回天文数字。

修法：组装完电导后加并查集，**每个源节点所在的连通块里至少要有 1 个汇节点**；
否则 `fail()` 明确报「源与汇不连通 —— 被割裂成 N 个铜块」。

> 注意：不能简单比 `srcNodes[0]` vs `sinkNodes[0]` —— 多层下同一个焊盘会映射到
> 多个层的节点，可能落在不同连通块里。

修完后扫码枪 +3V3 的 ir-multi 会明确失败：
「源与汇不连通 —— 网络 +3V3 在多层上被割裂成 11 个铜块（3/52 个源节点找不到接地的汇节点）」。

**为什么会不连通**：多层网格的连通性受栅格采样影响（7.87mil 格 / 10mil 走线），
SMARTBAND 上也有 13 个连通块（但源汇恰好在同一块，所以能算）。
试过两个方向但都回退了：
- 把焊盘铜加进栅格 → SMARTBAND 的 ir-multi 从 1.387 → 1.541mV，扫码枪仍 11 块
- multi-ir 改用 ir.ts 的智能选点 → SMARTBAND 反而失败（J3.1→U6.9 不在同一块）

**结论**：多层求解的连通性建模仍是薄弱点（已知限制）；单层 ir 与主铺铜层结果可用。

### 测试

520 → **550**（+30）：geometry 41→47（链式 ARC + 圆弧方向）、
diagnostics 51→60（电源名 + T 接）、multi-ir 20→23（连通性检查）、
cli 35（割裂 fixture 换成真断开的）。

### 仍未解决

- 板框层（layer 11）读不到图元 —— 两块板都这样，`info` 显示板框 0×0；诊断里记 warning
- 扫码枪板自身的真实问题（留给用户）：3 个铺铜无实铜、层 16 同层两网络、
  11 个去耦太远、VBAT/VBUS/VSYS 无铺铜平面

---

## [1.8.0] - 2026-12-09

**继续追查导出 bug —— 发现 EDA 有虚拟文件系统层。**

### `saveFileToFileSystem` 能"成功"但写不到真实磁盘

分类实测：

| 目录 | 返回 |
|---|---|
| `C:/Users/<user>/Documents/` | ✓ true |
| `C:/Users/<user>/Downloads/` | ✓ true |
| `C:/Users/<user>/AppData/Local/Temp/` | ✓ true |
| `C:/Windows/Temp/` | ✓ true |
| `C:/Users/<user>/Desktop/` | ✗ false |
| `D:/tmp/` | ✗ false |

**但返回 `true` 不代表文件出现在真实磁盘上。**

验证方式：写入后用 `readFileFromFileSystem()` 读回 —— **内容一致**，
但用 Windows `Get-ChildItem` 看**文件不存在**：

```
写入 C:/Windows/Temp/cp-roundtrip-xxx.txt  → ok: true
读回                                        → "ROUNDTRIP-TEST-xxx"  ✓
Windows 资源管理器看                         → 文件不存在  ✗
```

**结论：EDA 有一个虚拟文件系统层**，`saveFileToFileSystem` 写进的是这层虚拟空间。

### 所以首选必须是 `saveFile`

官方说明：

> 调用浏览器下载接口或 Electron 保存文件接口，将传入的文件流保存到本地
> notRecommendedFor: [{ role: "cli", note: "会弹保存对话框，CLI 无法交互" }]

`saveFile` 会**弹系统保存对话框**，用户自己选位置 —— 这样才能真正把文件交到用户手上。

它在 invoke/CLI 环境里没用（实测 `document` 是 undefined，`a.click` 不可用），
但在扩展 UI 环境里是正常的。

### 最终降级链

1. **`saveFile(file, name)`** —— 有 DOM（扩展 UI）时首选，弹系统对话框
2. **`saveFileToFileSystem(目录, ...)`** —— 无 DOM 时用，并在提示里
   明确告诉用户「这是 EDA 虚拟文件系统，资源管理器里可能看不到」
3. **对话框显示内容** —— 让用户手动复制，保证不丢数据

### 第 3 级的重要细节

对快照这种几百 KB 的文件，不能整段塞进对话框：

- 超过 8000 字符时截断，并标注「共 xxxKB，已截断」
- 实测对话框内容 8094 字符

### 测试

518 → **520** 个，全通过。`export-file` 套件 21 个断言，含：

- 无 DOM 时走 fileSystem（不误用 saveFile）
- **docPath 为空时仍能靠探测落盘**（全在线模式的关键场景）
- 所有目录都不可写 → 降级到手动复制
- 所有方式都抛异常 → 不抛异常，返回手动复制
- 大文件降级时标注截断
- 可写目录探测有缓存（第二次不重复探测）
- 代码断言：`index.ts` 不再用 `docPath` 拼路径

### 顺带：epru 零导出路径的探索结论

调研了 `sys_FileManager.getProjectFile(uuid)` —— 返回整个工程
（`.epro2`，2.71MB，标准 zip），其中 `.epru` 解压后与 `.eprj3` 记录流格式相同，
能定位全部 6 个 PCB 段。

**但焊盘还原没解开**（详见 `docs/epru格式笔记.md`）：

- epru 的 PCB 段没有 `PAD` 记录，焊盘在独立 `FOOTPRINT` 段
- 是相对器件中心的局部坐标，需要 device→footprint 映射
- 实测模板尺寸 `39×35` / `63×47`，真实 `31.5×35.4`，对不上
- 间距比例也不一致（`0.175` vs `0.700`）

所以 epru 路径目前只能做**不依赖焊盘的诊断**，不足以替代快照导出。
代码保留（`epru.ts` / `epru-pads.ts`），文档记录了未解之谜。

### 沙箱限制（补充记录）

EDA 的 `invoke` 环境里：

| API | 可用性 |
|---|---|
| `DecompressionStream` | ✓ |
| `Blob` / `TextDecoder` | ✓ |
| **`Response`** | **✗ 不存在** |
| **`fetch`** | **✗ 不存在** |
| **`document`** | **✗ 不存在** |

所以解压必须用 `DecompressionStream` + `getReader()` 逐块读，
不能写 `new Response(stream).arrayBuffer()`。

---

## [1.7.0] - 2026-12-09

**修复菜单 ⑧⑪ 导出失败「无法确定文档目录」。**

### 根因

实测（EDA v4.1.117，**全在线模式**）：

```
getDocumentsPath()  → ''        （空字符串）
getEdaPath()        → ''
getLibrariesPaths() → throw「非全离线客户端环境无法调用本接口」
getProjectsPaths()  → throw「非半、全离线客户端环境无法调用本接口」
```

原实现是「拼文档目录路径 + saveFileToFileSystem」，
在全在线模式下 `getDocumentsPath()` 返回空串，必然失败。

**不是路径拼错，是平台在这个模式下根本不提供本地路径。**

### 修复

新增 `src/core/export-file.ts`，把三处导出的逻辑统一：

```ts
const r = await exportTextFile(md, fname, 'text/markdown', '诊断报告');
eda.sys_Dialog.showInformationMessage(r.message);
```

三处改动：`exportReport` / `doExportSnapshot` / `exportIRReport`。

### 顺带发现：不导出也能读板

`sys_FileManager.getProjectFile(projectUuid)` 返回整个工程文件
（`.epro2`，实测 2.71MB），它是**标准 zip**（magic `50 4b 03 04`）。

zip 里 `SMARTBAND-C6.epru`（10.9MB）解压后是**和 `.eprj3` 完全相同的记录流**：

```
{"type":"DOCHEAD","ticket":165359}||{"docType":"FOOTPRINT",...}
```

实测 33498 行 / 256 个文档段 / 含 6 个 PCB 段。

**能定位所有 6 块板，走线/过孔/器件/铺铜数量与 captureBoard 完全一致。**

### 但焊盘还原没解开

| 数据 | 值 |
|---|---|
| COMPONENT | `x=465, y=727.38, angle=270, device=d042...` |
| 真实焊盘（captureBoard）| `(465.00, 754.90)` / `(465.00, 699.80)`，`31.5×35.4`，间距 `55.10` |
| FOOTPRINT 模板 | `(-157.48, 0)` / `(-78.74, 0)`，`39×35` |

两处对不上：尺寸（`39×35` vs `31.5×35.4`）、间距比例（`0.175` vs `0.700`）。
说明这些 FOOTPRINT 段是 PCB 里嵌入的库副本，不是实际用的封装模板。

**所以 epru 路径目前只够做不依赖焊盘的诊断，不足以替代快照导出。**

### 重构：I/O 与纯逻辑分离

`eprj3.ts` 原来直接 `import 'node:fs'`，浏览器打包失败：

```
X [ERROR] Could not resolve "node:fs"
```

拆成 `eprj3.ts`（纯解析）+ `eprj3-file.ts`（Node I/O）。

### 测试

499 → 518 个，全通过（1.8.0 又加到 520）。

---

## [1.6.1] - 2026-12-09

**代码质量清理 —— lint 从 16415 降到 0。**

CI 门禁需要的三项现在全部干净：**类型检查 0 错 / lint 0 错 / 499 测试全过**。

### Lint 从 16415 → 0 的路径

| 阶段 | 剩余问题 | 做了什么 |
|---|---|---|
| 初始 | 16415 | ESLint 在检查 `docs/` 里的代码块 |
| → | 1331 | 把 `docs/` `samples/` `*.md` 加入 ignores |
| → | 62 | `--fix` 自动修（缩进/换行/箭头括号）|
| → | 37 | 放宽测试与脚本文件规则 |
| → | 30 | 关掉两个不适合本项目的规则 |
| → | 10 | 清理真正的死代码 |
| → | **0** | ✓ |

**关键**：一开始的 16415 个「错误」里有 15294 个是
`Expected indentation` —— 全是 `docs/平台能力与性能实测.md` 里的
Python 代码块被当成 TS 检查了。这不是代码问题，是配置范围问题。

### 两个禁用规则的理由

写进配置注释了，不是随便关的：

**`regexp/no-unused-capturing-group`**

正则里用捕获组做「分组」而不是「取值」是刻意写法：

```ts
/([\d.]+)\s*([numµμ]?A)\b/i   // 第一个组只是分组
```

改成非捕获组 `(?:...)` 会让正则更难读。

**`style/no-mixed-operators`**

```ts
if (yi > py !== yj > py && ...)   // 射线法的标准写法
```

这是「两个布尔比较再异或」，加括号反而更难读。见 `geometry.ts` 的 `pointInRing`。

### 清理的真死代码

| 文件 | 内容 |
|---|---|
| `snapshot.ts` | `flattenOutline`（未用函数）|
| `index.ts` | `getIRResult` / `setIRResult`（旧 state 访问器）|
| `index.ts` | `step()` 的 `ms` 参数（超时逻辑已因 setTimeout 失效移除）|
| `snapshot.ts` | `blindUnknown`（与 `blindCount` 冗余）|

### 顺手修的三个真问题

**1. `readPadHole` 写了但没接入**

现在接上了。通孔判定从「只按 `layerId === 12`」改成
「`layerId === 12` **或** `getState_Hole()` 有值」，更可靠。

实测：有封装 `layerId` 是 12 但没钻孔，也有带钻孔但 `layerId` 不是 12 的。

`PadInfo` 新增 `holeDiameterMil` 字段。

**2. `ir.ts` 的 `sumV` / `countV` 算了没用**

现在用上了 —— 新增**电压场均匀性自检**：

```ts
const flatness = avgV / maxDropV;
if (flatness > 0.95) {
  warnings.push('电压场几乎均匀，源节点可能没真正注入电流...');
}
```

如果平均电压 ≈ 最大电压，说明场是平的，通常意味着
**源焊盘落在孤立铜岛上、电流没真正注入**。

这类问题会给出「收敛但物理无意义」的结果 —— 比直接崩溃更危险。

**3. `current.ts` 的 `tempC` 算了没用**

现在用上了 —— 铜电阻率温度修正：

```
ρ(T) = ρ₂₀ × [1 + 0.00393(T - 20)]
```

温度偏高（>85°C）时给出警告。

### 顺带

- 删除 6 个临时诊断脚本（合并成 `src/cli/diagnose.ts`）
- `.edaignore` 加 `/samples/` 和 `*.bat`（避免 390KB 快照进包，包保持 109KB）
- 新增 `samples/SMARTBAND-C6-PCB3.json`（真实板快照，390KB）

### 重构后重新验证（v1.6.1，PCB3 真实板）

```
【1】captureBoard 183ms
    铜层6 器件38 焊盘196 走线546 过孔76 铺铜6
    坐标系 ✓ 同量级（走线 106~1680，铺铜 -48~1848）
    焊盘尺寸 22 种，默认值 0 个 ✓

【2】诊断 7ms，14 条（error 2 / warning 5 / info 7）
    decap-too-far=9, power-not-poured=3
    pour-not-filled=1, layer-pour-conflict=1
    电流预算 2ms: 3V3=354mA

【3】IR Drop 8432ms
    3V3 @ 0.354A → 0.425mV / 1.199mΩ
    铜节点 45593/60025，迭代 1343，收敛
    真实残差 9.77e-11
```

**数据与重构前完全一致** —— 说明清理没有改变任何行为。

---

## [1.6.0] - 2026-12-09

**修复 setTimeout 在 EDA invoke 环境失效 —— 这是最严重的环境 bug。**

它让核心功能（IR Drop）在编辑器里完全不可用：CLI 1.7 秒，编辑器超过 240 秒超时。

### 问题

用最小复现测了 5 种异步原语：

| 原语 | 结果 |
|---|---|
| Promise.resolve() 微任务 | ✓ 可用（0ms）|
| setTimeout(0) | ✗ **TIMEOUT（永不 resolve）** |
| setTimeout(1) | ✗ **TIMEOUT（永不 resolve）** |
| queueMicrotask | ✗ unavailable |
| MessageChannel | ✗ unavailable |

**setTimeout 在 EasyEDA 的 invoke 环境里永远不会触发回调。**

而 ir.ts / multi-ir.ts / snapshot.ts 里大量用了
wait new Promise(r => setTimeout(r, 0)) 做「让出主线程」，
导致每次让出都永久挂起。

### 修复

新增 src/core/async-util.ts：

- yieldToEventLoop() —— 微任务让出，所有环境可用
- safeDelay(ms) —— 先探测 setTimeout 是否工作，失效则立即返回

改动的 8 处：

| 文件 | 位置 |
|---|---|
| ir.ts | PCG 迭代让出 |
| multi-ir.ts | PCG 迭代让出 |
| snapshot.ts | 删除未使用的 withTimeout |
| index.ts | 
unIRSolve / currentDensity 的 onProgress |
| index.ts | diagnosticScan 的超时竞速 |
| index.ts | 3 处对话框延迟 → safeDelay |

### 修复效果

IR Drop 从「超过 240 秒超时」变成 **8.7 秒**。

而且结果与 CLI 完全一致：

| 指标 | CLI | 扩展 |
|---|---|---|
| 压降 | 0.425 mV | **0.425 mV** |
| 电阻 | 1.199 mΩ | **1.199 mΩ** |
| 铜节点 | 45593 | **45593** |
| 迭代 | 1343 | **1343** |
| 真实残差 | 9.77e-11 | **9.77e-11** |

**这是两条完全不同的数据通路给出一致结果的证明。**

### 扩展自身代码路径验证（PCB3 真实板）

`
【阶段1】captureBoard 187ms，9 次进度回调
  铜层6 器件38 焊盘196 走线546 过孔76 铺铜6
  坐标系: 走线 106~1680 / 铺铜 -48~1848  ✓ 同量级
  焊盘尺寸 22 种，默认值 0 个  ✓
  铺铜孔洞 66 环 → 66 岛

【阶段2】诊断 7ms，14 条
  decap-too-far 9 / power-not-poured 3
  pour-not-filled 1 / layer-pour-conflict 1
  电流预算 2ms → 3V3 = 354mA

【阶段3】IR Drop 8703ms
  0.425mV / 1.199mΩ / 45593 铜节点 / 1343 迭代 / 收敛
`

### 顺带修复：safeDelay 的白等问题

第一次实现有 bug：在 setTimeout 失效时会白等 ms 毫秒
（测 5000ms 就真的等 5000ms）。

改成先探测一次 setTimeout 是否工作（结果缓存），失效时立即返回。

现在两个目标都满足：
- setTimeout 正常 → 精确等 50ms
- setTimeout 失效 → 立即返回 0ms

### 测试

482 → **499** 个，全通过。新增 sync-util 套件 17 个断言，
其中 3 个是回归守卫：

- ir.ts 不再用 setTimeout 让出
- multi-ir.ts 不再用 setTimeout 让出
- snapshot.ts 的 withTimeout 已移除

---

## [1.5.0] - 2026-12-09

**修复铺铜坐标系陷阱 —— 这是让 IR Drop 在真实板上可用的关键。**

### 问题

在 PCB3 上实测，各类图元的坐标范围完全不同：

| 图元 | X 范围 | Y 范围 | 尺寸 |
|---|---|---|---|
| 走线 546 条 | 106 ~ 1680 | 107 ~ 1678 | 1574 × 1571 |
| 焊盘 196 个 | 106 ~ 1680 | 133 ~ 1678 | 1574 × 1545 |
| 过孔 76 个 | 330 ~ 1680 | 180 ~ 1677 | 1350 × 1497 |
| **铺铜实铜** | **-4.8 ~ 184.8** | **-4.8 ~ 184.8** | **190 × 190** |

板子是 1969 × 1969，铺铜只有 190 —— 而且 6 个铺铜的 bbox 完全相同，
第一环第一个点也完全一样（`181.9840233422274, 112.93421318927254`）。

### 排查

先怀疑「局部坐标」，试遍所有归一化 API：

- `sys_Math.normalizeToPoints()` → 同样坐标
- `sys_Math.normalizeToRings()` → 同样坐标
- `sys_Math.getBBox()` → `(-4.8,-4.8)-(184.8,184.8)`
- `pcb_Document.getCanvasOrigin()` → 空对象

所有 API 都返回同一个 190×190。

**转折点**：某个 fill 的第 2 个环首点是 `(10.6497, 107.008)`，
而走线 `minX = 106.5`。`10.6497 × 10 = 106.497` —— 正好吻合。

### 结论

1. **铺铜坐标单位是 0.1mil，需要 ×10 才是 mil**
2. **铺铜不需要翻 Y**（与 `TPCB_PolygonSourceArray` 的 SVG 坐标不同）

验证：249 个环 ×10 后尺寸 1896×1896，板框 1969×1969，
铺铜略小于板框（边缘留间距）—— 正是应有的样子。

官方格式文档在 `TRuleContext` 里提过这套「内部单位」：
「1 单位 = 10 mil = 0.01 inch = 0.254 mm」。

### 修复后的真实板结果

```
IR Drop 压降 — 3V3 @ 0.354 A
最大压降    0.425 mV
等效电阻    1.199 mΩ
铜节点      45593
迭代        1343
求解耗时    1713ms
收敛        是（真实残差 9.77e-11）
```

1.199 mΩ 对六层板 3V3 平面是合理值（典型 0.5~5mΩ）。

### 顺带修的两个真 bug

**1. 焊盘尺寸读取用错 API**

`IPCB_PrimitiveComponentPad` **没有 `getState_Width` / `getState_Height`**。
尺寸在 `getState_Pad()` 返回的元组里：

```
["RECT", width, height, round]          矩形
["ELLIPSE", radiusX, radiusY]           椭圆
["OBLONG", width, height]               长圆
["REGULAR_POLYGON", sides, radius, rot] 正多边形
```

实测样本：`["RECT", 31.5, 35.4, 0]` —— 0603 封装焊盘。

之前所有焊盘尺寸都退化成默认 20mil。修复后实测分布：
31.5×15.7（48 个）、31.5×35.4（26 个）、31.8×34.0（20 个）等，
符合真实封装尺寸。

**2. 电流预算的三个分类错误**

| 属性 | 误判为 | 正确分类 | 原因 |
|---|---|---|---|
| `Output Current`（LDO）| 耗电 500mA | capability | 是供电能力 |
| `Non-Repetitive Peak Forward Surge Current`（二极管）| 耗电 600mA | capability | 是浪涌承受能力 |
| `Current Rating-Power`（USB-C）| 耗电 3A | capability | 是承载能力 |
| `Reverse Leakage Current` | 耗电 2µA | capability | 是漏电指标 |

修复后真实板预算：
```
3V3   354mA  ← ESP32-C6 发射电流
VBAT   80mA  ← 振动马达
```
（修复前是 VBUS 3000mA + VBAT 680mA + VLED 600mA + 3V3 354mA，全部虚高）

### 自动选源/汇策略改进

之前「源 = 离板中心最远，汇 = 离源最远」在 PCB3 上选出了
`J3.1`（心率接口）→ `R8.2`（上拉电阻），根本不是电源路径。

新策略按位号分类：

**源**（优先级）：
1. 连接器电源脚（`J*` / `USB*` / `P*`）—— 电流从外部进来
2. 电源芯片脚（`U*`）
3. 面积最大的焊盘
4. 兜底：离板中心最远

**汇**：
1. 离源最远的 IC（`U*` / `M*` / `D*`）
2. 离源最远的非无源元件
3. 兜底：离源最远

实测 PCB3 选出 `J3.1`（连接器）→ `U6.9`（离源最远的 IC，1485mil）。

### 新增：一键启动脚本

`一键启动.bat` —— 双击，拖入工程文件，选数字就能跑。

支持诊断 / IR Drop / 全层并联 / 电流密度 / 电流预算 / 板级统计 / 跑测试。

### 新增：明天开工指南

`明天开工指南.md` —— 记录昨天的所有工作、坐标系陷阱的完整排查过程、
当前状态、明天可以做什么。

### 测试

468 → **482** 个，全通过。新增 `pour-coords` 套件 14 个断言。

---

## [1.4.0] - 2026-12-09

**快照 JSON 导出 —— 真实板数据可脱离编辑器分析。**

解决了「云端工程不方便导出 eprj3」的问题。

### 完整闭环

```
扩展「⑪ 导出板级快照」→ snapshot.json
     ↓
node build/cli.mjs analyze snapshot.json
node build/cli.mjs ir snapshot.json -n 3V3 -i 0.5
```

好处：

- 云端工程也能用 CLI 分析
- 可以把快照发给别人复现问题
- 评委不用装扩展就能验证结果

### 格式设计

```json
{
  "_format": "copper-physics-snapshot",
  "_version": 1,
  "_exportedAt": "...",
  "board": { ...BoardSnapshot }
}
```

带格式标记和版本号，未来格式变化时能**明确报错**而不是静默读错。

### 关键设计

**精简模式**：去掉铺铜几何（体积最大的部分），但保留 `hasFill` 标记。
只想跑诊断时体积小很多。

**裸 BoardSnapshot 兼容**：直接给没有包装层的 JSON 也能读，
方便手工构造测试数据。

**版本检查**：快照版本比程序新时抛明确异常（提示升级），
不静默忽略未知字段。

### 实测

用一块模拟 SMARTBAND-C6 的快照（546 走线 + 76 过孔）：

| 项 | 结果 |
|---|---|
| 体积 | 145KB |
| 往返 | 546 走线 / 76 过孔完整还原 |
| 端到端 | CLI 正确诊断 3 条问题，退出码 1 |

### 测试

431 → **468** 个，全通过。新增 `snapshot-io` 套件 37 个断言。

---

## [1.3.0] - 2026-12-09

**铺铜孔洞处理 + 盲埋孔层范围解析 —— 两个「已知限制」变成「已解决」。**

这一版修的都是「会让结果偏差但不会报错」的问题，
属于最危险的那一类。

---

### 1. 铺铜孔洞被当成实心（电阻偏小）

**问题**：铺铜的 `getSourceStrictComplex()` 返回**多个环**，
早期只取 `rings[0]`，导致：

- 孔洞被当成实心铜 → 电阻偏小
- 其他独立铜岛丢失 → 铜面积低估

**实测**：SMARTBAND-C6 的 3V3 铺铜有 **48 个环**，
只取第一个导致铜面积严重低估。

**修复**：新增 `polygon-holes.ts`，用**奇偶嵌套判定**正确处理。

原理：用射线法判断环 A 是否在环 B 内部。一个环被多少个其他环包含，
决定它的角色：

```
被 0 个环包含 → 外轮廓（铜岛）
被 1 个环包含 → 孔洞
被 2 个环包含 → 铜岛里的岛（孔洞里的铜）
被 3 个环包含 → 孔洞里的孔洞
```

偶数深度 = 实心区域，奇数深度 = 孔洞。这是标准的 even-odd 填充规则，
与 SVG / Canvas 的填充语义一致。

**验证**（32 个断言）：

| 场景 | 期望 | 实测 |
|---|---|---|
| 铜岛 + 孔洞 | 40000 - 10000 = 30000 | ✓ 30000 |
| 两个岛各带孔洞 | 各 8400 | ✓ 8400 |
| 嵌套两层（孔洞里的岛） | 2 个实心区 | ✓ 2 个 |
| 真实场景 26 环 | 1 主岛(20孔) + 5 小岛 | ✓ 完全匹配 |

**接入两条数据通路**：
- `snapshot.ts`（编辑器在线读取）
- `eprj3.ts`（文件离线读取）

### 2. 盲埋孔层范围拿不到

**问题**：`VIA` 行只给 `ruleName`（规则名），不给层范围。
早期只能按通孔处理，连通性判断偏乐观。

**修复**：从设计规则表查。官方 `TRuleContext` 里有：

```typescript
[ERuleType.BLIND]: {
    blinds: Array<{
        name: string;        // 规则名 —— 对应 VIA.ruleName
        staLayerId: number;  // 起始层
        endLayerId: number;  // 结束层
        viaSizeRule: string;
    }>
}
```

所以 `VIA.ruleName` → `RULE.ruleContext.blinds[]` → 得到真实起止层。

**验证**（新增 13 个断言）：

```
VIA(ruleName="BlindVia1-3", viaType=1) → kind=blind 层=1→16  未知=false  ← 查到
VIA(ruleName="UnknownRule", viaType=1) → kind=blind 层=1→2   未知=true   ← 查不到，标记
VIA(ruleName="", viaType=0)            → kind=through 层=1→2 未知=false  ← 通孔
```

**关键：查不到时标记 `layerRangeUnknown=true`，不猜。**
猜测会给出「看起来很精确但错误」的结果，比诚实标记更危险。

告警文案也改成了说清解析情况：

> 2 个盲埋孔中 1 个层范围已解析，1 个因规则表缺失按通孔处理 —— 连通性判断可能偏乐观

### 测试统计

从 386 → **431** 个，全部通过。

| 套件 | 数量 | 变化 |
|---|---|---|
| snapshot | 39 | — |
| solver | 23 | — |
| solver-deep | 15 | — |
| diagnostics | 51 | — |
| fvm | 13 | — |
| geometry | 29 | — |
| geometry-real | 32 | — |
| **polygon-holes** | **32** | **新增** |
| ir | 13 | — |
| heatmap | 17 | — |
| current | 25 | — |
| multi-ir | 20 | — |
| audit-fixes | 10 | — |
| current-budget | 34 | — |
| **eprj3** | **43** | **+13（盲埋孔层范围）** |
| cli | 35 | — |

### 遗留

- 叠层厚度单位仍是启发式（`LAYER.thickness` 单位官方未明确）
- `sys_Math` 的布尔运算（`union`/`subtract`/`intersection`/`xor`）
  在扩展里可用，但 `core/` 层不能依赖 `eda` 对象，
  所以离线路径用的是纯 JS 的奇偶判定。两条路的结果在测试里一致。

---

## [1.1.0] - 2026-12-09

**CLI + `.eprj3` 支持 —— 物理内核脱离编辑器独立运行。**

这是审计建议里「对题性价比最高」的一项：同时命中赛事宣传语的
**CLI** 和 **.eprj3** 两个关键词。

而且它有一个真实的工程价值：**让结果变得可验证**。
评委不用装扩展，`node build/cli.mjs analyze xxx.eprj3` 就能自己复现。

---

### 新增：`.eprj3` 文件夹工程适配器

`src/core/eprj3.ts`（约 800 行）

**格式依据**：官方 `lceda-pro doc format` 的类型定义（199 个类型），
不是猜的。

**关键格式约定**（都踩过坑）：

| 约定 | 说明 |
|---|---|
| 每行一条记录 | `{"type":...}||{载荷}\|`，`\|\|` 是外壳/载荷分界 |
| 行终止符 | `\|` + **LF**（不是 CRLF）|
| 文档头 | 每段必须以 `DOCHEAD` 开头 |
| `META` | PCB 段也必须有（承载 title/schematic/board）|
| **坐标单位** | PCB 域是 **mil** |
| **Y 轴** | **PCB 域不翻转**（只有原理图族翻转）|

**关于 Y 轴**，官方 `TYAxisDirection` 说得很明确：

> **只有原理图族参与翻转**（`SCH` / `SCH_PAGE` / `SIM_SCH` / `SIMULATION` / `SYMBOL`）。
> `FOOTPRINT` / `DEVICE` / `BLOB` / **`PCB` 段整段原样透传** —— PCB 的 y 语义自 2.0
> 起就与 3.0 一致，从未取反。

这与扩展里读 `TPCB_PolygonSourceArray` 的处理**不同** —— 那个是 SVG 坐标系要翻转。
两个路径的差异在代码里都写了注释。

**支持的图元**：

- `LINE` / `ARC` —— 走线（圆弧按 `R = chord/(2sin(θ/2))`、`L = R·θ` 算精确弧长）
- `PAD` —— 焊盘（含 `defaultPad` 的 RECT/ELLIPSE/OVAL/POLYGON 变体）
- `VIA` —— 过孔（`viaType` 0/1/2 → through/blind/suture）
- `POUR` + `POURED` —— 铺铜边框与实铜结果
- `COMPONENT` + `ATTR` —— 器件与属性（`attrs` 逐键 JSON 字符串自动解析）
- `BOARD.path` / layer 11 的 `POLY` —— 板框

### 新增：CLI

`src/cli/index.ts`（约 600 行）

```bash
npm run build:cli

node build/cli.mjs info     my-board.eprj3
node build/cli.mjs analyze  my-board.eprj3
node build/cli.mjs ir       my-board.eprj3 --net 3V3 --current 0.5
node build/cli.mjs ir-multi my-board.eprj3 --net 3V3 --current 0.5
node build/cli.mjs density  my-board.eprj3 --net 3V3 --current 0.5
```

**退出码语义**（刻意设计，可直接进 CI）：

| 码 | 含义 |
|---|---|
| `0` | 没有 error 级问题 |
| `1` | 有 error 级问题 |
| `2` | 运行失败（文件读不到、参数错误）|

```bash
# 有 error 就失败
node build/cli.mjs analyze board.eprj3 || exit 1

# 只关心 IR Drop 是否超阈值
node build/cli.mjs ir board.eprj3 -n 3V3 -i 0.5 -f json \
  | jq -e '.dropPercent < 5' > /dev/null || exit 1
```

**三种输出格式**：`text`（人读）/ `json`（机器读）/ `markdown`（贴报告）。

### 验证：实测数值与解析解对照

用一块 2000×100mil 的测试板，**先经官方 `format validate` 认证通过**
（0 error / 0 warning）才作为测试样本：

| 项目 | 解析解 | CLI 实测 | 偏差 |
|---|---|---|---|
| 等效电阻 | 9.909 mΩ | **9.503 mΩ** | 4.09% |
| 电流密度 | 5.66 A/mm² | **5.50 A/mm²** | 2.77% |
| 求解收敛 | — | 真实残差 7.22e-11 | ✓ |

**这意味着同一个物理内核在两条完全不同的数据通路（编辑器 API / eprj3 文件）
上给出一致的结果。**

### 一个意外收获：官方校验器

开发过程中发现官方有个 `format validate` 命令，能校验 eprj3 文件：

```bash
lceda-pro format validate --file my-board.epcb2
```

它会精确报出**文件行号 + 字段名 + 修复提示**：

```
{"severity":"error","code":"DOCHEAD_NOT_FIRST",
 "message":"文件在第一个 DOCHEAD 之前就出现了数据记录",
 "hint":"每个文档段必须以 {\"type\":\"DOCHEAD\"}||{docType,uuid,…} 开头。",
 "fileLine":1}
```

**这个工具让「手写格式」从玄学变成了可验证的工程。**

所以本项目的测试样本是这样来的：
1. 按官方类型定义手写记录
2. `format validate` 验证
3. 通过后才作为测试 fixture

`docs/CLI使用说明.md` 里记录了这个流程，也记录了所有格式约定 ——
方便别人（或未来的自己）不用再踩一遍。

### 已知限制

| 限制 | 影响 | 说明 |
|---|---|---|
| 盲埋孔层范围 | 按通孔处理，连通性可能偏乐观 | 层范围在 `ruleName` 指向的设计规则里，适配器暂未解析规则表 |
| 叠层厚度单位 | 可能偏大或偏小 | `LAYER.thickness` 单位官方未明确，用「<1 视为 mm」的启发式并告警 |
| 只读 | 不改工程 | 刻意设计，避免破坏用户工程文件 |

**这些都写进 `warnings`，不静默假设。**

### 测试统计

从 287 → **352** 个，全部通过。

| 套件 | 数量 | 变化 |
|---|---|---|
| snapshot | 39 | — |
| solver | 23 | — |
| solver-deep | 15 | — |
| diagnostics | 51 | — |
| fvm | 13 | — |
| geometry | 29 | — |
| geometry-real | 32 | — |
| ir | 13 | — |
| heatmap | 17 | — |
| current | 25 | — |
| multi-ir | 20 | — |
| audit-fixes | 10 | — |
| **eprj3** | **30** | **新增** |
| **cli** | **35** | **新增** |

---

## [1.0.0] - 2026-12-09

修复独立审计指出的最后 5 个建模问题（S5~S9），并完成 UI 可靠性改造。

**这一版的共同主题：把「看起来合理但错误的结果」改成「明确报错或明确警告」。**

这类问题比直接崩溃危险得多 —— 用户会拿着错误的数字去做决策。

---

### S5. PCG 递推残差在病态系统上伪收敛

**问题**：`solvePCG` 用递推残差 `‖r‖/‖b‖` 判断收敛。但 PCG 的递推残差
在非正定 / 病态系统上会与真实残差脱钩。

实测（源汇不连通的断板）：
- 递推残差报 `9.99e-11`，看起来完美收敛
- 真实残差是 `16.77`
- **相差 1.68e11 倍**

根因：`ir.ts` 把 `nx*ny` 全部格子当未知数，无铜格产生对角元为 0 的全零行，
矩阵不再正定；Jacobi 预条件用 `invDiag[i] = diag !== 0 ? 1/diag : 1` 掩盖了它。

**修复**：

1. `SolveResult` 增加 `trueResidual` 字段 —— 求解结束后用真实的
   `‖b - A·x‖ / ‖b‖` 重算一次
2. `converged` 改为**以真实残差为准**，不是递推残差
3. `b` 全零时（无注入）用 `‖A·x‖` 归一，避免 0/0
4. `ir.ts` / `multi-ir.ts` 的警告改为同时显示两个残差

### S6. 源汇不连通时返回 ok=true + 巨大有限电阻

**问题**：网络被割裂成两个铜岛时，Laplacian 矩阵物理上无解（电流无处可去），
但数值上仍会"解出"一个巨大而有限的值。

实测：`ok=true`、`R=5.2984e+10 Ω`、`converged=true`，
然后报告"压降占比 1.6e12%，不可接受"。

**用户看到的是"压降太大"，而不是"你的板子断路了"。**

**修复**：组装边之后先跑一次并查集，检查源汇是否在同一连通分量。
不在则直接返回失败，并给出可操作的诊断：

```
源与汇不连通 —— 网络在该层被割裂成 2 个铜块。

这不是"压降大"，是几何上断路。常见原因：
  · 铺铜被走线/禁布区切断
  · 该层的铜没有通过过孔连到另一层
  · 源或汇焊盘落在孤立的小铜岛上

建议：用「① 扫描当前板」看 net-fragmented 规则的具体位置。
```

### S7. 过孔电阻用焊盘外径当孔壁外径

**问题**：孔壁是钻孔内表面镀的一层铜（约 20~25µm），不是焊盘外缘。

- 错误公式：`rOuter = 焊盘外径 / 2`、`rInner = rOuter - 镀层`
- 正确公式：`rInner = 钻孔半径`、`rOuter = 钻孔半径 + 镀层`

**实测低估 43%~72%**：

| 钻孔 / 焊盘 | 错误值 | 正确值 | 低估 |
|---|---|---|---|
| 12 / 24 mil | 0.59 mΩ | **1.047 mΩ** | 43% |
| 8 / 24 mil | — | — | 70% |
| 12 / 40 mil | — | — | 72% |

而 `holeDiameterMil` 一直被读入**却从未被任何公式使用**。

**修复**：改用钻孔半径。同时把 `multi-ir.ts` 里的重复实现删掉，
统一委托给 `types.ts` 的 `viaResistance`，避免两处不一致。

**测试也一起修了**：原测试的注释写着「holeDiameterMil: 12, // 忽略，公式用外径与镀层」
—— 这是把当前行为当成正确行为的循环论证。新测试加了三条断言：
- 电阻必须按钻孔算（实测 1.047mΩ，错误公式会给 0.59mΩ）
- 钻孔变小 → 电阻变大
- 焊盘外径变化不影响孔壁电阻

### S8. 电流密度在拐角/斜向给出方向性错误

**问题**：`min(spanX, spanY)` 度量的是**轴对齐包围盒的跨度**，不是**法向导电宽度**。

实测：

| 几何 | 真实宽度 | 估算 | 后果 |
|---|---|---|---|
| 45° 走线（法向 20） | 20.0 | 30.0 | J 低估 33% |
| L 形内拐角（臂宽 20） | 20.0 | **400.0** | **拐角变成"最宽处"** |

**物理上拐角是电流拥挤区，代码却算出 J 最小 —— 这是符号性错误。**

**试过但失败的方案**：用「2×到边界距离」做上界。
它在**边缘**格子上也会把宽度压得很小（边缘到边界距离接近 0），
导致最大电流密度永远出现在铜皮边缘而不是窄颈 —— 比原问题更糟。
实测：铜带 100mil 宽，边缘算出 10mil，J 从 11.3 涨到 113 A/mm²。

**最终方案**：邻域拐角修正。

对每个铜格查 5×5 邻域内的最小跨度。如果当前格的跨度比邻域最小值
大 3 倍以上，说明处在拐角（一个方向能走很远，另一个方向很窄），
就用邻域最小值 —— 因为电流必须通过最窄处。

3 倍阈值的作用：直道邻域跨度一致（比值≈1）不修正；
拐角比值可达 20 倍触发修正；渐变窄颈比值 2~3 倍不修正（避免过度压窄）。

**实测修复效果**：L 形拐角从 400mil 修正为 **20mil**，与臂宽一致。

### S9. 源汇节点部分重叠时 R 虚低

**问题**：早期只挡住「两个都只有 1 个节点且相同」这一种情况。
当焊盘相邻导致节点集合**部分重叠**时，注入的电流直接落在被固定为 0V 的
节点上 —— 相当于短路。

实测：40mil 焊盘、10mil 间距时，R 比正常值**低 7 倍**，且看起来"很好"（压降小）。

**修复**：

1. **完全重叠** → 直接判失败
2. **部分重叠** → 从注入集合中剔除重叠节点，重新归一化电流，并警告：

```
源汇焊盘有 48 个节点重叠（焊盘相邻），已从注入集合中剔除，
仅用剩余 16 个节点注入电流。结果仍可信，但建议把栅格调细
（gridMil 更小）以获得更精确的边界。
```

实测：修复后 R = 7.645e-5 Ω（不再是短路值）。

---

### UI 可靠性改造

这一版还修了 6 个 UI 层面的问题，都是实际使用中暴露的：

| # | 问题 | 现象 | 修复 |
|---|---|---|---|
| 1 | 进度条遮罩未销毁 | 对话框看得见点不动，菜单全锁死 | 改用 `destroyProgressBar()` |
| 2 | `defaultOption` 传 `undefined` | 「确认」按钮点不动 | 显式传第一项 |
| 3 | 回调值是 `undefined` | 显示"请输入 undefined 网络" | 加判空防护 |
| 4 | 回调里同步弹下一个框 | 点确认无反应（第二个框被丢弃） | `setTimeout` 延迟 60ms |
| 5 | 模块级变量不跨调用共享 | 跑完 ③④⑤ 后点 ⑥ 说"没有结果" | 状态挂到 `globalThis` |
| 6 | IFrame 失败只报错 | 用户干瞪眼 | 降级为文字摘要 |

**关于第 5 点**：实测 `globalThis` 跨调用持久（count 从 1 递增到 3），
但模块级变量不行 —— 扩展的菜单回调被平台重新绑定到新闭包。
所以把所有跨菜单共享的状态都挂到 `globalThis.__copperPhysicsState__`。

**关于第 6 点**：实测扩展沙箱里 `localStorage` 是 `undefined`
（`Cannot read properties of undefined (reading 'setItem')`），
所以原设计里"最可靠的 localStorage 通道"根本不存在。
现在只依赖内存 + `SYS_Storage`，IFrame 打不开就弹文字摘要。

### 菜单重命名（消除歧义）

| 原名 | 新名 | 原因 |
|---|---|---|
| ③ IR Drop 压降（单层）| ③ IR Drop 压降（只算一层）| "单层"容易被理解成"单层板" |
| ④ IR Drop 压降（多层·推荐）| ④ IR Drop 压降（全层并联·推荐）| 用户以为要选多个网络 |

对话框里也加了说明：

> 选一个电源网络。
> 「全层并联」的意思是：同一个网络在各层上的铜（表层走线 + 内层铺铜）
> 通过过孔连成一体，一起导电。所以只选一个网络，程序会自动找出它在
> 所有层的铜并一起算 —— 比只算一层更接近真实。

### 热力图配色改进

初版用「深蓝→蓝→青→绿→黄→橙→红」，低值区（深蓝）在深色背景上几乎看不见。

新配色：青绿→天蓝→蓝紫→黄→橙→红。物理含义不变
（冷色=接近汇点，暖色=压降最大处），但整个色阶在深色背景上都有对比度。

### 测试统计

从 272 → **287** 个，全部通过。

| 套件 | 数量 | 变化 |
|---|---|---|
| snapshot | 39 | — |
| solver | **23** | +3（过孔公式回归）|
| solver-deep | 15 | — |
| diagnostics | 51 | — |
| fvm | 13 | — |
| geometry | 29 | — |
| geometry-real | 32 | — |
| ir | 13 | — |
| heatmap | 17 | — |
| current | **25** | +2（拐角识别）|
| multi-ir | 20 | — |
| **audit-fixes** | **10** | **新增（S5/S6/S9 回归）** |

---

## [0.9.5] - 2026-12-08

修复「跑完 ③④⑤ 后点 ⑥ 说没有结果」。

**根因**：模块级变量在不同菜单调用之间**不共享**。

扩展的菜单回调被平台重新绑定到新闭包，所以 `lastHeatmap` / `lastIRResult`
这些模块级变量在 ③ 里设了值，点 ⑥ 时又变回 `null`。

**实测验证**：`globalThis` 跨调用持久（count 从 1 递增到 3），
但模块级变量不行。

**修复**：把所有跨菜单共享的状态挂到 `globalThis.__copperPhysicsState__`：

```typescript
const STATE_KEY = '__copperPhysicsState__';

function getState(): CPState {
    const g = globalThis as any;
    if (!g[STATE_KEY]) {
        g[STATE_KEY] = { irResult: null, heatmap: null, ... };
    }
    return g[STATE_KEY];
}
```

20 处引用全部迁移。

---

## [0.9.4] - 2026-12-08

IFrame 失败时降级为文字摘要 + 修菜单编号。

**两个实测发现的平台限制**：

1. **IFrame 文件找不到**：`/iframe/index.html` 报"文件不存在"，
   但文件确实在包里（13.9KB）。原因是扩展安装时把 HTML 存进 IndexedDB，
   只有**重新安装**才会刷新。

2. **localStorage 在扩展沙箱里是 `undefined`**：
   `Cannot read properties of undefined (reading 'setItem')`。
   原设计里"最可靠的 localStorage 通道"根本不存在。

**修复**：
- `publishHeatmap` 先判空再调用 localStorage
- IFrame 打不开时调用 `showHeatmapFallback()`，把数据摘要用对话框显示
- 菜单编号错位修正（电流密度跑完提示「④ 查看热力图」，实际是 ⑥）

---

## [0.9.3] - 2026-12-08

修复「点确认没反应，点取消/叉正常」。

**根因**：在 `showSelectDialog` 的回调里**同步**调用 `showInputDialog`。
第一个对话框正在执行关闭动画，此时立刻创建第二个，第二个会被丢弃。

**修复**：用 `setTimeout(60ms)` 让第一个框先关干净：

```typescript
(net: string) => {
    if (!net || !netList.includes(net)) return;
    setTimeout(() => askCurrentAndSolve(net), 60);
}
```

同时把嵌套回调拆成独立函数：

```
analyzeIRDrop()           → 选网络
    ↓ setTimeout 60ms
askCurrentAndSolve()      → 问电流
    ↓
runIRSolve()              → 跑求解 + 出结果
```

③ ④ ⑤ 三处全部改成这个模式。

---

## [0.9.2] - 2026-12-08

修两个对话框相关的问题。

**① `defaultOption` 传 `undefined` 使「确认」按钮失效**

官方文档说"未指定时默认值为第一项"，但实测传 `undefined` 会让
「确认」按钮处于未选择状态而点不动，只有「取消/叉」能触发回调。

修复：显式传 `netList[0]`。

**② 回调值是 `undefined`**

`showSelectDialog` 的回调在用户点「取消/叉」时也触发，值为 `undefined`。
原代码没防住，拼出了"请输入 undefined 网络的总电流"。

修复：回调开头加判空。

---

## [0.9.1] - 2026-12-08

修复「对话框出现了但点不动」。

**根因**：进度条的灰色遮罩还盖在对话框上面。

进度条是**全局单例**。`ensureAnalyzed()` 里 `progress(10, ...)` 会创建一个
覆盖全屏的灰色遮罩，虽然最后调了 `hideProgress()`，但有两条路径会漏掉：

1. **缓存命中**：5 分钟内第二次点，直接 `return`，`hideProgress()` 不在那条路径上
2. **`captureBoard` 内部异常被吞**：走到 catch 分支，但之前的遮罩没清

视觉上对话框在前台，但**点击被遮罩吃掉了**。

**修复**：
- `ensureAnalyzed()` 加 `finally` 块，无论成功失败都清
- 三处 `showSelectDialog` 前强制 `hideProgress()`

---

## [0.9.0] - 2026-12-08

**修复进度条遮罩问题 —— 这是最难排查的一个 bug。**

**现象**：点菜单后进度条停在某个百分比不动，整个编辑器的菜单都点不了。
但功能其实已经执行完了（弹窗能出来）。

**根因**：`sys_LoadingAndProgressBar` 有四个方法（运行时确认）：

```
showProgressBar / destroyProgressBar / showLoading / destroyLoading
```

官方文档说「进度达到 100 时进度条自动销毁」，所以早期版本用
`showProgressBar(100, '完成')` 来"关闭"它。

**但自动销毁只在正常走到 100 时生效。** 任何中断路径
（异常、缓存命中、提前 return）都会留下遮罩。

**修复**：
- `hideProgress()` 改用 `destroyProgressBar()`
- 新增 `beginOperation()`，每个菜单入口先清一次残留

---

## [0.8.0] - 2026-12-08

**修复 4 处 API 字段名与官方契约不符 —— 每个都让一个核心功能静默失效。**

这是项目最严重的一批 bug。数值问题至少还算出了数字（虽然是错的），
而这四个让功能**完全不出结果**。

### S1. `IPCB_BBox` 字段名错误 → L1 核心功能完全失效

```typescript
// 错误
const minX = Number(bb.minX ?? 0);
```

官方契约（`index.d.ts:12790`）：

```typescript
interface IPCB_BBox {
    left: number; right: number; top: number; bottom: number;
}
```

`minX` 等字段**不存在**。`?.` + `?? 0` 让它不报错，所有焊盘坐标被算成 `(0,0)`。

**后果**：`checkDecapDistance` 所有焊盘距离 = 0 → 永不报出任何去耦超标。

### S2. `IPCB_PageResult` 游标字段错误 → 只读第一页

```typescript
cursor = (page as any)?.cursor;   // 官方是 nextCursor
```

`cursor` 恒 `undefined` → 每种焊盘类型只读 1 页（500 个）。

### S3. `IPCB_Stackup` 是对象不是数组 → 铜层永远读不到

```typescript
if (!stackup || !Array.isArray(stackup)) {   // 恒为 true
```

官方是 `{ layers: [...], totalThickness, unit }`。
`Array.isArray({layers:[...]})` 恒为 `false` → **`copperLayers` 恒为 `[]`**。

**后果**：铜厚全用 1.37mil 兜底 → 2oz/0.5oz 板电阻偏差 ±50%。

### S4. `IPCB_PrimitivePouredPourFill` 几何字段错误 → 铺铜恒为空

```typescript
const src = f?.source ?? f?.points ?? f?.vertices;   // 官方是 f.path
```

**后果**：`hasFill` 恒 `false` → 电源平面板上 IR Drop 完全做不了。

### 为什么这些 bug 能长期存活

9 个测试套件 / 201 个断言，全部用**手工构造的 BoardSnapshot**作为输入，
完全绕过 `captureBoard`。

根因是 4 处关键 `as any` 掩盖了 4 个类型契约违反。

**新增 `snapshot.test.ts`（32 个断言）**：用严格按官方
`@jlceda/pro-api-types` 契约构造的 `eda` stub 测试。

---

## [0.7.1] - 2026-12-08

求解器深层验证。

新增 `solver-deep.test.ts`（15 个断言）：

- **与稠密高斯消元对比**：6 节点环状网络，PCG 解与稠密参考解
  最大差 **6.66e-16** —— 机器精度级一致
- Dirichlet 后的矩阵保持对称、对角元全为正
- 多固定节点：链式 0-1-2-3，两端固定 1V/0V，中间精确线性分布
- 500 节点 / 423 次迭代 / 12ms / 残差 1.6e-14
- 孤立节点不导致崩溃

**结论**：`solver.ts` 的数值实现是正确的。之前的收敛问题纯粹是
`ir.ts` 的边界条件建模（单节点注入），不是求解器。

---

## [0.7.0] - 2026-12-08

修复电流注入的物理奇点 + 澄清精度主张。

### 电流注入的物理奇点（严重）

**问题**：整个焊盘坍缩成单个节点注入电流，导致端到端误差随栅格加密而**发散**：

| 栅格(mil) | 20 | 10 | 5 | 2.5 | 1.25 |
|---|---|---|---|---|---|
| 修复前误差 | 0.57% | 1.53% | 2.57% | 3.66% | **4.76%** |

**物理原因**：二维薄片上「点接触」的扩展电阻
`R_spread ∝ ln(1/r_contact)`，接触半径随栅格细化变小 → 电阻无限增大。
这是物理奇点，不是数值误差 —— 越加密越错。

**修法**：按焊盘实际面积把电流分摊到落在焊盘内的所有节点。

修复后：2.36% / 2.34% / 2.54% / 2.63% —— 不再发散。

### 澄清「收敛性」的真实含义

发现两种边界条件的收敛行为本质不同：

**整列端电极**（理想边界）：

| 栅格(mil) | 20 | 10 | 5 | 2.5 |
|---|---|---|---|---|
| 误差 | 1.000% | 0.500% | 0.250% | 0.125% |

每加密一倍误差减半 —— 标准一阶收敛，内核离散正确。

**真实焊盘边界**（产品实际路径）：

| 栅格(mil) | 20 | 10 | 5 | 2.5 |
|---|---|---|---|---|
| 偏差 | 2.358% | 2.339% | 2.539% | 2.631% |

稳定在 2.3~2.6%，不随栅格变化。

**为什么 B 不收敛到 0**：解析公式假设整宽端电极，但真实焊盘（40mil）
比铜带（100mil）窄，电流要横向扩散 —— 这部分接触电阻物理上真实存在。

所以 README 已改为「用于相对比较与找最差位置，不是绝对压降精密预测」。

### 补 L1 诊断的测试（51 个）

审计指出 L1 是最强卖点却零测试覆盖。已补上，每条规则都有
正例 / 负例 / 边界情况。关键负例：干净板必须报 0 条 error。

测试抓到一个真 bug：`'4.7µF'` 解析失败。
根因是 `'µ'.toUpperCase() === 'Μ'`（U+00B5 → U+039C），
先大写再匹配永远匹配不到 µF。

---

## [0.6.0] - 2026-12-08

多层 IR Drop 求解 —— 把过孔作为层间耦合。

六层板的电源不是只走一层。典型路径：
LDO 输出 → 过孔穿到内层平面 → 沿平面走 → 再过孔穿到表层 → 负载。

所以真实电阻网络是「多层 2D 平面 + 垂直过孔」的三维问题。

**数学形式**：把 N 层各自的 2D Laplacian 组装成块三对角矩阵

```
┌─────────┬─────────┬         ┐
│ L1 + D1 │   -C12  │         │
├─────────┼─────────┼─────────┤
│  -C12   │ L2 + D2 │  -C23   │
├─────────┼─────────┼─────────┼
│         │  -C23   │ L3 + D3 │
└─────────┴─────────┴─────────┘
```

**双层并联验证**：

| 配置 | 等效电阻 |
|---|---|
| 单层 | 1.0307e-2 Ω |
| 双层（8 过孔） | 6.0757e-3 Ω |
| 双层/单层 | **0.589** |

完全并联理论值 0.5，实测 0.589 —— 差值说明**过孔电阻确实算进了串联路径**。

**六层板性能**：45,900 节点 / 1,089 次迭代 / **3.6 秒**。

**盲埋孔处理**：平台只给 `getState_ViaType()`，**不提供起止层**。
所以盲埋孔被跳过并明确警告，不猜测层范围 ——
猜测会给出"看起来很精确但错误"的结果，比诚实跳过更危险。

---

## [0.5.0] - 2026-12-08

电流密度分析 + 双模式热力图。

`J = I / (w · t)`，不需要解方程。

局部宽度用**行列扫描法**（O(n)）：
- 每行从左到右走一遍，记录连续铜的跨度
- 每列同理
- 宽度 = min(水平跨度, 垂直跨度)

**为什么不用「到边界距离 × 2」**：那个方法在铜皮边缘失效 ——
边缘格子到边界接近 0，J 假性爆炸。实测 100mil 宽铜带上，
边缘算出 5mil 宽、J 达到 226 A/mm²（真实中心值 11.31）。

改用扫描法后，铜带 maxDensity 精确等于理论值 11.31。

**IPC-2152 温升估算**：`ΔT = (I / (k · A^0.725))^(1/0.44)`，
k 外层 0.048 / 内层 0.024。

实测：10mil×1.37mil 外层 1A → 13.3°C；20mil → 4.2°C；内层 → 64.3°C。

---

## [0.4.0] - 2026-12-08

压降热力图可视化。

- IFrame + Canvas 渲染
- 鼠标悬停显示具体数值
- 支持电压模式和电流密度模式
- 可存 PNG

**体积优化**：Float64 原始场 492KB → JSON 82KB（Uint8 + base64），压缩 6 倍。

---

## [0.3.0] - 2026-12-08

IR Drop 完整流水线接入菜单。

**几何解析层**：解析 `TPCB_PolygonSourceArray`，支持 5 种模式
（L / ARC / CARC / R / CIRCLE）。

**坐标系陷阱**：source 用 SVG 坐标系（Y 向下），PCB 图元用笛卡尔（Y 向上），
必须翻转 Y。不翻转几何会整体上下颠倒，图看起来还挺像，
只有对着实物才发现对不上。

**铜带走线验证**（2000×100mil，解析解 9.908615e-3 Ω）：

| 栅格 | 铜节点 | 耗时 | 数值 R | 偏差 |
|---|---|---|---|---|
| 20 mil | 500 | 24 ms | 1.0092e-2 | 1.9% |
| 10 mil | 2,000 | 109 ms | 1.0220e-2 | 3.1% |
| 5 mil | 8,000 | 237 ms | 1.0307e-2 | 4.0% |

---

## [0.2.0] - 2026-12-08

L2 有限体积内核。**离散正确性已用解析解验证。**

**为什么用 FVM 而不是 FEM**：

FEM 装配求解比栅格法快 10~100 倍（1 万未知数 165ms），
但无约束 Delaunay 三角化只保证覆盖凸包，**会把铺铜空洞"架桥"连通**，
窄颈被短接。实测 R=1.008 vs 正确值 2.16，**相差 53%**。

栅格法对任意带孔洞的多边形天然正确。

**解析解验证**（1000mil × 100mil × 1.37mil，解析解 4.954308e-3 Ω）：

| 栅格 | 节点 | 迭代 | 数值 R | 误差 |
|---|---|---|---|---|
| 20 mil | 250 | 91 | 4.855222e-3 | 2.000% |
| 10 mil | 1,000 | 191 | 4.904765e-3 | 1.000% |
| 5 mil | 4,000 | 389 | 4.929536e-3 | 0.500% |
| 2.5 mil | 16,000 | 783 | 4.941922e-3 | 0.250% |

**误差按栅格尺寸比例减半，这正是二维拉普拉斯方程的一阶收敛率。**

---

## [0.1.1] - 2026-12-08

按官方类型定义逐个核实所有 API 调用，修正了 3 个会导致运行时失败的误用。

**板框读取用错了 API**：初版调用 `pcb_Document.getBoardOutline()` ——
**这个方法根本不存在**。板框是画在 `BOARD_OUTLINE` 层（层 ID = 11）上的图元。

**findPrimitives 的 types 参数传错**：初版写 `types: ['PAD']`。
实际 `EPCB_PrimitiveType` 是**字符串枚举**：`PAD = 'Pad'`。

更关键的是 **`PAD = 'Pad'` 和 `COMPONENT_PAD = 'ComponentPad'` 是两个不同类型** ——
`PCB_PrimitivePad.getAll()` 不返回封装内嵌焊盘。

**三个 API 的返回类型被当成同步值用**：
`hideProgressBar()` 不存在、`showSelectDialog` 参数顺序错、
`isIFrameAlreadyExist()` 返回 Promise。

**教训**：这些都不是逻辑错误，是"凭文档印象写代码"的错误。
2.1MB 的类型定义就在 `node_modules` 里，逐项核实只需要十几分钟。

---

## [0.1.0] - 2026-12-08

首个可运行版本。L1 诊断层完成。

**板级快照层**：一次读取全部板级数据（器件/焊盘/走线/过孔/铺铜/叠层/板框）。

**物理计算基础**：
- 走线电阻：`R = ρ·L/(w·t)`，带温度系数修正
- 过孔电阻：孔壁镀层模型（0.1.0 版本的公式后来在 1.0.0 修正）

**稀疏求解器**：CSR 格式 + 预条件共轭梯度（PCG），Jacobi 预条件。

**L1 诊断层 5 条规则**：

| 规则 | 检查内容 |
|---|---|
| `decap-too-far` | 去耦电容距 IC 电源脚 >100mil |
| `pour-not-filled` | 铺铜有边框但无实铜 |
| `layer-pour-conflict` | 同层有多个网络的铺铜 |
| `power-not-poured` | 电源网络靠细走线承载 |
| `net-fragmented` | 网络几何割裂 |

**修复的两个严重 bug**：

- **CSR 组装重复对角元**：初版 `build()` 先加占位对角元再累加，
  导致同一行有两个 `(i,i)` 条目，Dirichlet 约束只改到占位那个。
  测试 `[3] 单电阻回路` 抓到了（期望 1V，实际 0V）。
- **applyDirichlet 未消去对称列**：只把固定节点行改成单位行，
  没有把其他行里指向固定节点的列消掉。

---
