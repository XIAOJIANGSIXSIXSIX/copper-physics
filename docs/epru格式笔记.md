# epru 工程格式笔记

> 记录 `.epru`（EasyEDA 内部工程文件）与 `.epcb2`（导出文档）的结构差异。
> 用于决定「全在线模式下如何不导出就分析板子」。

---

## 背景：为什么研究这个

用户反馈菜单 ⑧（导出诊断报告）和 ⑪（导出板级快照）都报「无法确定文档目录」。

实测根因（EDA v4.1.117，**全在线模式**）：

| API | 返回值 |
|---|---|
| `sys_FileSystem.getDocumentsPath()` | **`''`（空字符串）** |
| `sys_FileSystem.getEdaPath()` | `''` |
| `sys_FileSystem.getLibrariesPaths()` | throw「非全离线客户端环境无法调用本接口」|
| `sys_FileSystem.getProjectsPaths()` | throw「非半、全离线客户端环境无法调用本接口」|

**所以不是路径拼错，是全在线模式下平台根本不提供本地路径。**

修复：改用 `sys_FileSystem.saveFile(fileData, fileName)` ——
它内部走浏览器下载接口或 Electron 保存对话框，不需要预先知道路径。

---

## 顺带发现：不导出也能读板

`sys_FileManager.getProjectFile(projectUuid)` 返回整个工程文件（`.epro2`，实测 2.71MB），
它是**标准 zip**（magic `50 4b 03 04`）。

zip 内容：

```
IMAGE/*.webp                  预览图（12 个）
project2.json                 工程元信息（217 字节）
SMARTBAND-C6.epru             工程主文件（10.9MB）
```

`project2.json`：

```json
{
  "title": "SMARTBAND-C6",
  "cbb_project": false,
  "editorVersion": "4.1.117",
  "description": "Ø39.8mm 四层圆形手环主板 / ESP32-C6-MINI-1 / 1.6mm 绿油 OSP"
}
```

**`.epru` 解压后是纯文本，格式与 `.eprj3` 完全相同**：

```
{"type":"DOCHEAD","ticket":165359}||{"docType":"FOOTPRINT","client":"a09141c1286...
{"type":"META",...}||{...}
{"type":"LINE",...}||{...}
```

实测：33498 行 / 10.7MB / 256 个文档段。

## 沙箱限制

EDA 的 `invoke` 环境里：

| API | 可用性 |
|---|---|
| `DecompressionStream` | ✓ |
| `Blob` | ✓ |
| `TextDecoder` | ✓ |
| **`Response`** | **✗ 不存在** |
| **`fetch`** | **✗ 不存在** |

所以不能写 `new Response(stream).arrayBuffer()`，
必须用 `DecompressionStream` + `getReader()` 逐块读：

```ts
const ds = new DecompressionStream('deflate-raw');
const writer = ds.writable.getWriter();
void writer.write(raw);   // ⚠️ 不要 await，大数据会死锁
void writer.close();
const reader = ds.readable.getReader();
const chunks = [];
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  chunks.push(value);
}
```

---

## epru 的 256 个文档段

| docType | 数量 | 说明 |
|---|---|---|
| FOOTPRINT | 72 | 封装（**焊盘几何在这里**）|
| DEVICE | 84 | 器件定义（含 LCSC 属性）|
| SYMBOL | 80 | 符号 |
| PCB | **6** | 六块板（PCB1/2/3/4、3D壳子、Board1_1）|
| BOARD | 4 | |
| SCH_PAGE | 4 | 原理图页 |
| SCH | 3 | |
| CONFIG / PANEL / BLOB | 各 1 | |

**每个 PCB 段的 docUuid 对应一块板**：

```
[0] ae66d2b5285b7862   ← PCB3（"1.6寸非触摸屏"）
[1] 2c28a0d818e44039   ← 3D壳子
[2] 4ba7600708038c81   ← PCB4
[3] e831806c34ec44fd   ← PCB2
[4] b66b31485ae174bc   ← PCB1_1
[5] 6674a4e779a3f346   ← PCB1
```

## PCB 段的记录类型（以 PCB3 为例，1463 行）

| 类型 | 数量 | 说明 |
|---|---|---|
| LINE | 603 | 走线 ✓ 与 .epcb2 一致 |
| PAD_NET | 272 | 焊盘网络映射 |
| ATTR | 115 | |
| PRIMITIVE | 81 | **显示设置**（不是图元！）|
| VIA | 76 | 过孔 ✓ |
| ELE_PLACEHOLDER | 70 | |
| LAYER | 64 | 层定义（**不是 3522 条那个**）|
| COMPONENT | 38 | 器件 ✓ |
| NET | 37 | |
| RULE_SELECTOR | 36 | |
| POURED | 27 | 实铜 ✓ |
| RULE | 17 | |
| LAYER_PHYS | 9 | |
| POUR | 7 | 铺铜边框 ✓ |
| POLY | 1 | 板框 ✓ |

**关键差异：PCB 段里没有 `PAD` 记录。**

`.epcb2` 里每个焊盘是一条 `PAD` 行（带板级绝对坐标），
而 `.epru` 的 PCB 段只有 `PAD_NET`（网络映射），焊盘几何在**独立的 FOOTPRINT 段**里，
且是**相对器件中心的局部坐标**。

### 三种记录的实际格式

```json
// COMPONENT（板级绝对坐标 + 旋转角）
{"type":"COMPONENT"}||{
  "layerId":1,"x":465,"y":727.38,"angle":270,
  "attrs":{"DeviceName":"{\"name\":\"CL10A106KP8NNNC\",\"uuid\":\"d042e43ff6dd3405\"}"}
}

// PAD_NET（网络映射，id 是复合键）
["PAD_NET","0e44e1eafa0e0627","2","e14"] => {"padNet":"GND"}
                 ↑ 器件ID      ↑焊盘号  ↑?

// PAD（在 FOOTPRINT 段里，局部坐标）
{"type":"PAD"}||{
  "num":"1","centerX":-157.48,"centerY":0,
  "defaultPad":{"padType":"RECT","width":39,"height":35,"radius":0},
  "layerId":1,"hole":null,"plated":true
}
```

---

## 已验证的与未解决的

### ✓ 已验证

- zip 解析（含 EOCD / 中央目录 / deflate）
- 6 个 PCB 段全部能定位
- **走线 603 条、过孔 76 个、器件 38 个、铺铜 7 个 — 数量与 captureBoard 完全一致**
- 走线坐标范围 `106~1680 × 107~1678` 与 captureBoard 一致
- ~~铺铜 `POURED` 的 `path` 格式与 .epcb2 相同~~ → **实测 epru 的 POURED 是 `pourFill[]` 形状、且和 POUR 没有 id 关联（见下「仍未解决」）**

### ✓ 已解决：焊盘还原（2026-12-21）

**之前卡住的原因**：一直在找 device → footprint 的映射 —— 找错方向了。
真正的映射链是 **ATTR 里的 `Footprint` 属性**：

| 步骤 | 数据 |
|---|---|
| ① 器件→封装 | PCB 段的 `ATTR { parentId: 器件id, key: "Footprint", value: "38af965a093985c3" }` → **value 就是 FOOTPRINT 段的 docUuid**（42/42 精确命中）|
| ② 封装焊盘 | FOOTPRINT 段 `PAD { num, centerX, centerY, defaultPad{width,height}, padAngle, layerId, hole }` —— 局部坐标（mil）|
| ③ 变换 | 板级 = comp.(x,y) + rotate(local, angle)（`transformLocalToBoard`）|
| ④ 焊盘 id | `PAD_NET` 的 id 是 `["PAD_NET", compId, padNum, suffix]` → `data.padNet`；**焊盘 id = compId + suffix**（如 `0e44e1eafa0e0627e14`）|
| ⑤ 位号 | `ATTR { parentId, key: "Designator" }` |

**以 C1 验证**：COMPONENT `(465, 727.38, angle=-90)`；封装 `38af...` 的焊盘 `num1 (-27.56, 0) / num2 (+27.56, 0)`，`31.496×35.433`；
旋转后 → `(465, 754.94) / (465, 699.82)` —— 与 captureBoard 真值 `(465, 754.90) / (465, 699.80)`、`31.5×35.4` 一致（间距 55.10 ✓）。
之前拿 `EA_AGENT__P5F9357`（5 焊盘、±157.48）去对，当然对不上 —— 那是别的器件的封装。

**三个容易踩的细节**：

1. **同号焊盘**：U1 的散热焊盘 9 个都叫 `"49"` —— 不能按 num 取 suffix（会撞成同一个 id）。
   PAD_NET 记录顺序 = footprint 里 PAD 的顺序（`e113, e118, e119 … e125`）→ **按序分配**。
2. **底层器件**：COMPONENT.layerId=2 的器件，其 footprint 里 layerId=1 的焊盘要映射成 **2**（通孔 12 不变）。
3. **rotation 归一**：EasyEDA 里 -90 与 270 等价 → 归一到 `(-180, 180]`（captureBoard 用 -90）。

**实测**（SMARTBAND-C6 PCB3，doc `ae66d2b5285b7862`，index 1）：
**196/196 焊盘逐字段一致**（x, y, width, height, rotation, layerId, net, componentDesignator, padNumber, isThroughHole）；38/38 器件一致。
代码：`src/core/epru.ts` 的 `extractEpruPads()`（`readEpruBoard` / `readAllEpruBoards` 自动补焊盘）；
测试：`src/core/__tests__/epru-pads.test.ts`（27 条，全过；全套 583 通过）。

### ✗ 仍未解决：epru 的 POURED ↔ POUR 关联（2026-12-21）

- epru 的 POURED 形状与 eprj3 不同：`data.pourFill = [{path, fill, strokeWidth, id}]`（不是 `data.path`）；
- 且 POURED id（`["POURED","fa0bdfa88f205b0e"]`）**不等于** POUR id（`b6d8887a9fc55029`），
  pourFill 的 `id` 也是随机 uuid —— 两者怎么关联还没找到。
- 后果：epru 路径 `pours[].fillPolygons` 为空 → 7 条 `pour-not-filled` 误报 + `layer-pour-conflict` 等，
  IR 也报「源或汇焊盘无法映射到铜节点」（铺铜铜没进来）。

**结论**：epru 路径现在能还原焊盘、能跑依赖焊盘的诊断（decap-too-far 9 条等），
但铺铜与 IR 还不通 —— **仍然不能替代快照导出**。
当前推荐做法仍是：用扩展的 `captureBoard`（在线 API）读板，导出快照走 `saveFile`（已修复）。

epru 路径保留作为**未来可选的「零导出」方案**，等 POURED 关联解开再启用。

---

## 代码位置

| 文件 | 作用 |
|---|---|
| `src/core/eprj3.ts` | 纯文本解析（无 Node 依赖，浏览器可用）|
| `src/core/eprj3-file.ts` | 文件 I/O 包装（Node 专用，用 `node:fs`）|
| `src/core/epru.ts` | zip 解压 + 从 epru 读板 |
| `src/core/epru-pads.ts` | 局部坐标 → 板级坐标的变换（**已验证公式，但模板映射未解决**）|
| `src/cli/inspect-epru.ts` | 诊断工具：扫 epru 的段结构和记录格式 |
| `src/cli/verify-epru.ts` | 验证工具：从内存工程直接读板 |

**为什么拆成 `eprj3.ts` + `eprj3-file.ts`**：
`eprj3.ts` 需要同时跑在 Node（CLI）和浏览器（扩展）里。
如果把 `node:fs` 混进去，浏览器打包会失败：

```
X [ERROR] Could not resolve "node:fs"
```

所以按「I/O 与纯逻辑分离」切成两个文件。

---

## 复现命令

```bash
# 打包诊断工具
npm run build:diag

# 列出工程里的所有 PCB（在 EDA 里跑）
lceda-pro invoke --session <id> --code-file <diag.js + "return await CPI.inspect();">

# 从内存直接读板
lceda-pro invoke --session <id> --code-file <verify-epru.js + "return await CPE.verifyBoard(0);">
```

实测结果：

```
列出：耗时 1637ms（取文件 1508 / 解析 117），找到 6 个 PCB 段
读板：耗时 1051ms（读板 130 / 诊断 27 / 预算 0）
      铜层 34、器件 38、焊盘 0、走线 603、过孔 76、铺铜 7
```
