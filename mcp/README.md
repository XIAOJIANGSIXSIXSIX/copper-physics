# Copper Physics · MCP server

给任何支持 **Model Context Protocol** 的 AI 客户端（Claude Desktop / Cursor / …）用的零依赖 stdio server。
它把 Copper Physics CLI 包成 7 个工具：AI 直接调用 → 拿到结构化问题 + 每条怎么改。

## 接入

```json
{ "mcpServers": { "copper-physics": { "command": "node", "args": ["<仓库绝对路径>/mcp/server.mjs"] } } }
```

需要先 `npm i && npm run build:cli`（生成 `build/cli.mjs`）。Node ≥ 20。

## 工具

| 工具 | 作用 |
|---|---|
| `copper_physics_analyze` | 结构诊断 → `counts` + `findings[]`（`ruleId/severity/measured/expected/fix/targets`）|
| `copper_physics_fix_plan` | 按 error→warning→info 排序的修复计划（`plan[]`，带 `priority`）|
| `copper_physics_budget` | 电流预算（每条电源要多少 A，自动从器件属性提取）|
| `copper_physics_ir` | 单层 IR Drop（`maxDropV / resistanceOhm / solver / warnings`）|
| `copper_physics_ir_multi` | 全层并联 IR Drop（含过孔电阻；`layerCount / totalNodes / viaCount / layers`）|
| `copper_physics_density` | 电流密度 / IPC-2152 温升 / 热点 |
| `copper_physics_info` | 板级统计 |

参数：`file`（`.eprj3` 或快照 JSON）、`net`（如 `3V3` / `+3V3`）、`currentA`（如 `0.35`）。

## 给 AI 的工作流

1. `copper_physics_fix_plan` → 看 `plan[]`（已按优先级排序，每条有 `fix`）
2. 照 `fix` 改板（或把 `title` + `fix` 翻成人话告诉用户）
3. 重跑 `copper_physics_analyze`：`counts.error` 必须下降才算改好
4. 电学：`copper_physics_budget` → `copper_physics_ir` / `ir_multi` / `density`
5. 汇报时带 ±2~3% 精度声明 + `warnings`

## 自测

```bash
node -e "..."   # 或见 docs/AI使用指南.md 的「怎么调用」
```
