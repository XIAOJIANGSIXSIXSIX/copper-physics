# Changelog

本项目的所有重要变更记录在此。

## [0.1.1] - 2026-12-08

按官方类型定义（@jlceda/pro-api-types index.d.ts，55874 行）逐个核实所有 API 调用，
修正了 3 个会导致运行时失败的误用。

### 修复

**板框读取用错了 API**
初版调用 pcb_Document.getBoardOutline() —— **这个方法根本不存在**。
板框是画在 BOARD_OUTLINE 层（层 ID = 11）上的线/圆弧图元，
必须像普通图元一样读出来再串成多边形。
改为：pcb_PrimitiveLine.getAll(undefined, 11) + pcb_PrimitiveArc.getAll(undefined, 11)，
再按端点匹配串成闭合环；圆弧用二次贝塞尔展开成折线。

**findPrimitives 的 types 参数传错**
初版写 	ypes: ['PAD']（大写常量名）。
实际 EPCB_PrimitiveType 是**字符串枚举**：PAD = 'Pad'、LINE = 'Line'。
更关键的是 **PAD = 'Pad'（独立焊盘）和 COMPONENT_PAD = 'ComponentPad'（器件焊盘）
是两个不同类型** —— PCB_PrimitivePad.getAll() 不返回封装内嵌焊盘。
改为两种类型都查，并按 primitiveId 去重。

**三个 API 的返回类型被当成同步值用**
- sys_LoadingAndProgressBar.hideProgressBar() **不存在** —— 平台只有 showProgressBar，
  设为 100 即完成态
- sys_Dialog.showSelectDialog 参数顺序错了（eforeContent, afterContent, title, defaultOption, multiple, callbackFn），
  且回调签名依 multiple 重载而不同
- sys_IFrame.isIFrameAlreadyExist() 返回 Promise<boolean>，
  sys_FileSystem.saveFileToFileSystem() 返回 Promise<boolean> —— 都必须 await

### 验证

- 	sc --noEmit 零错误
- 构建产出 copper-physics_v0.1.1.eext

## [0.1.0] - 2026-12-08

首个可运行版本。L1 诊断层完成。

### 新增

**板级快照层** (`src/core/snapshot.ts`)
- 一次读取全部板级数据（器件/焊盘/走线/过孔/铺铜/叠层/板框）
- 焊盘用 `findPrimitives` 分页读取，避开 N 次 `getAllPins` 的性能陷阱
- 叠层从 `getLayerStackup` 读真实物理层序（`zIndex`），修正「层 ID ≠ 物理层序」的隐患
- **所有读取失败都记录 warning 并展示给用户**，不静默吞掉

**物理计算基础** (`src/core/types.ts`)
- 走线电阻：`R = ρ·L/(w·t)`，带温度系数修正
- 过孔电阻：**孔壁镀层模型** `R = ρ·h/[π(r_o²−r_i²)]`
  —— 这是最常见的错误来源，很多实现把过孔当 0 欧
- 圆弧单独标记：弧长丢失时按弦长×1.05 保守估算并警告

**稀疏求解器** (`src/core/solver.ts`)
- CSR 格式稀疏矩阵组装（Laplacian）
- 预条件共轭梯度法（PCG），Jacobi 预条件
- 对称 Dirichlet 边界条件处理
- 每 50 次迭代让出主线程，避免编辑器界面卡死

**L1 诊断层** (`src/core/diagnostics.ts`)

五条规则，全部来自真实踩坑：

| 规则 | 检查内容 |
|---|---|
| `decap-too-far` | 去耦电容距 IC 电源脚 >100mil（依据 ESPRESSIF / IPC-2221B）|
| `pour-not-filled` | 铺铜有边框但无实铜（孤立铜被引擎静默丢弃）|
| `layer-pour-conflict` | 同层有多个网络的铺铜（后建的会被切碎）|
| `power-not-poured` | 电源网络靠细走线承载 |
| `net-fragmented` | 网络几何割裂（并查集连通分量）|

**UI**
- 菜单：扫描 / 只看严重问题 / 定位问题 / 导出报告 / 关于
- Markdown 报告导出

**测试** (`src/core/__tests__/solver.test.ts`)
- 20 个断言，覆盖：走线电阻解析值、过孔镀层模型、串联分压、并联、
  KCL 守恒自检、单位换算
- 无第三方测试框架依赖，手写断言

### 修复

- **CSR 组装重复对角元**：初版 `build()` 先加占位对角元再累加，导致同一行有两个
  `(i,i)` 条目，Dirichlet 约束只改到占位那个，矩阵失去正定性，求解结果完全错误。
  测试 `[3] 单电阻回路` 抓到了这个问题（期望 1V，实际 0V）。
  修正为把对角元固定在每行第一个位置，累加而非重复插入。
- **applyDirichlet 未消去对称列**：只把固定节点行改成单位行，没有把其他行里
  指向固定节点的列消掉，导致方程组不对应正确的边界条件。
  修正为对称消元：`b[i] -= a_ij·v_fixed`，该元置 0。

### 已知限制

- 圆弧弧长按弦长×1.05 估算（API 拿不到精确弧长）
- 盲埋孔的跨层范围读不到，按通孔处理并警告
- 无 Web Worker，大板计算时靠分片让出
- 栅格化（L2 用）尚未实现

### 下一步

- L2: IR Drop 求解 + 热力图
- L3: 从规格书提取电流参数
