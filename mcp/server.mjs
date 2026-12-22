#!/usr/bin/env node
/**
 * Copper Physics · MCP server（stdio，零依赖）
 *
 * 让任何支持 Model Context Protocol 的 AI 客户端（Claude Desktop / Cursor / …）
 * 直接把 Copper Physics 当工具用：
 *
 *   { "mcpServers": { "copper-physics": {
 *       "command": "node",
 *       "args": ["D:/嘉立创/copper-physics/mcp/server.mjs"]
 *   } } }
 *
 * 暴露的工具：
 *   copper_physics_analyze   → 结构诊断（findings[].fix = 怎么改）
 *   copper_physics_fix_plan  → 按 error→warning→info 排序的修复计划
 *   copper_physics_budget    → 电流预算
 *   copper_physics_ir        → 单层 IR Drop
 *   copper_physics_ir_multi  → 全层并联 IR Drop
 *   copper_physics_density   → 电流密度 / 温升
 *   copper_physics_info      → 板级统计
 *
 * 协议：JSON-RPC 2.0，每行一条消息（stdio）。
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'build', 'cli.mjs');
const VERSION = '1.12.0';

const FILE = { type: 'string', description: 'Path to a .eprj3 project file, or a board snapshot JSON exported by the EDA extension (menu ⑪ 导出板级快照).' };
const NET = { type: 'string', description: 'Power net name, e.g. "3V3" or "+3V3".' };
const CURRENT = { type: 'number', description: 'Total current in amperes, e.g. 0.35. Call copper_physics_budget first if you do not know it.' };
const SOURCE = { type: 'string', description: 'Explicit source pad, e.g. "U2.5" (regulator output). Omit to auto-pick (now uses regulator output + current budget).' };
const SINK = { type: 'string', description: 'Explicit sink pad, e.g. "U1.3" (the IC power pin that draws the current). Omit to auto-pick.' };

const TOOLS = [
	{
		name: 'copper_physics_analyze',
		description: 'Run structural electrical diagnostics on a PCB: decap-too-far, pour-not-filled, layer-pour-conflict, power-not-poured, net-fragmented. Returns counts + findings[] with ruleId, severity, title, detail, measured, expected, fix, targets. CALL THIS FIRST. Each finding\'s `fix` field is the repair instruction: apply it, then re-run to verify counts.error decreased.',
		inputSchema: { type: 'object', properties: { file: FILE }, required: ['file'] },
	},
	{
		name: 'copper_physics_fix_plan',
		description: 'analyze + a prioritized repair plan sorted error → warning → info: [{priority, severity, ruleId, title, fix, measured, expected, targets}]. Use this when the user asks "我的板子有什么问题、怎么改".',
		inputSchema: { type: 'object', properties: { file: FILE }, required: ['file'] },
	},
	{
		name: 'copper_physics_budget',
		description: 'Estimate the current draw of each power net from component properties (LCSC data). Returns per-net current in A plus the source of each estimate. Feed the net current into copper_physics_ir / ir_multi / density.',
		inputSchema: { type: 'object', properties: { file: FILE }, required: ['file'] },
	},
	{
		name: 'copper_physics_ir',
		description: 'Single-layer IR drop: FVM + sparse PCG solve of the copper on the main power layer. Returns maxDropV, dropPercent, resistanceOhm, sources/sinks, grid, solver{iterations,residual,converged}, warnings. Accuracy is ±2–3%: use for relative comparison / worst-spot finding, never claim an exact prediction.',
		inputSchema: { type: 'object', properties: { file: FILE, net: NET, currentA: CURRENT, source: SOURCE, sink: SINK }, required: ['file', 'net'] },
	},
	{
		name: 'copper_physics_ir_multi',
		description: 'All-layer (parallel) IR drop: same net on all copper layers joined through vias (vias carry real resistance). Returns maxDropV, resistanceOhm, layerCount, totalNodes, viaCount, layers[], solver, warnings. This is the recommended IR number. Note: it includes via resistance, so it can be larger than the single-layer value.',
		inputSchema: { type: 'object', properties: { file: FILE, net: NET, currentA: CURRENT, source: SOURCE, sink: SINK }, required: ['file', 'net'] },
	},
	{
		name: 'copper_physics_density',
		description: 'Current density + IPC-2152 temperature rise on the power net: maxDensity (A/mm²), minWidthMil, estimatedTempRiseC, hotspotCount (hotspot threshold 100 A/mm²), warnings.',
		inputSchema: { type: 'object', properties: { file: FILE, net: NET, currentA: CURRENT }, required: ['file', 'net'] },
	},
	{
		name: 'copper_physics_info',
		description: 'Board-level statistics (layers, components, pads, traces, vias, pours) for a .eprj3 or snapshot file.',
		inputSchema: { type: 'object', properties: { file: FILE }, required: ['file'] },
	},
];

function runCli(args) {
	return new Promise((resolve) => {
		execFile(process.execPath, [CLI, ...args], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
			const out = String(stdout ?? '').trim();
			let json = null;
			try {
				json = JSON.parse(out);
			}
			catch {}
			if (json)
				resolve(json);
			else
				resolve({ ok: false, error: (err && err.message) || 'CLI failed', stderr: String(stderr ?? '').slice(0, 2000), stdout: out.slice(0, 2000) });
		});
	});
}

function badCurrent(a) {
	if (a.currentA !== undefined && (typeof a.currentA !== 'number' || !Number.isFinite(a.currentA) || a.currentA <= 0))
		return { ok: false, error: 'currentA must be a finite positive number (amperes)' };
	return null;
}

function padArgs(a) {
	const out = [];
	if (typeof a.source === 'string' && a.source.trim())
		out.push('--source', a.source.trim());
	if (typeof a.sink === 'string' && a.sink.trim())
		out.push('--sink', a.sink.trim());
	return out;
}

async function callTool(name, args) {
	const a = args ?? {};
	switch (name) {
		case 'copper_physics_analyze':
			return runCli(['analyze', a.file, '-f', 'json', '-q']);
		case 'copper_physics_fix_plan': {
			const r = await runCli(['analyze', a.file, '-f', 'json', '-q']);
			if (!r || !Array.isArray(r.findings))
				return r;
			const order = { error: 0, warning: 1, info: 2 };
			const plan = [...r.findings]
				.sort((x, y) => (order[x.severity] ?? 9) - (order[y.severity] ?? 9))
				.map((f, idx) => ({
					priority: idx + 1,
					severity: f.severity,
					ruleId: f.ruleId,
					title: f.title,
					fix: f.fix,
					measured: f.measured,
					expected: f.expected,
					targets: f.targets,
				}));
			return {
				project: r.project,
				counts: r.counts,
				durationMs: r.durationMs,
				plan,
				note: 'Apply fixes in order (error first), then re-run copper_physics_analyze to verify counts.error decreased. Do not claim a fix without re-running.',
			};
		}
		case 'copper_physics_budget':
			return runCli(['budget', a.file, '-f', 'json', '-q']);
		case 'copper_physics_ir':
			return badCurrent(a) ?? runCli(['ir', a.file, '-n', a.net, '-i', String(a.currentA ?? 0.1), ...padArgs(a), '-f', 'json', '-q']);
		case 'copper_physics_ir_multi':
			return badCurrent(a) ?? runCli(['ir-multi', a.file, '-n', a.net, '-i', String(a.currentA ?? 0.1), ...padArgs(a), '-f', 'json', '-q']);
		case 'copper_physics_density':
			return badCurrent(a) ?? runCli(['density', a.file, '-n', a.net, '-i', String(a.currentA ?? 0.1), '-f', 'json', '-q']);
		case 'copper_physics_info':
			return runCli(['info', a.file, '-f', 'json', '-q']);
		default:
			return { ok: false, error: `unknown tool: ${name}` };
	}
}

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(req) {
	const { id, method, params } = req;
	if (method === 'initialize') {
		return send({
			jsonrpc: '2.0',
			id,
			result: {
				protocolVersion: (params && params.protocolVersion) || '2024-11-05',
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: 'copper-physics', version: VERSION },
				instructions: 'Copper Physics = PCB 铜箔电学体检（DRC 之后的第一道电学筛查）。先调 copper_physics_analyze（或 copper_physics_fix_plan）拿问题清单；每条 finding 的 fix 字段就是修法。改完重跑，counts.error 没降就别声称已修复。电学：copper_physics_budget → ir / ir_multi / density。精度 ±2~3%，只说相对比较/最差位置；ok:false 是建模失败不是数值结果；warnings 必须转述。',
			},
		});
	}
	if (method === 'notifications/initialized' || method === 'initialized')
		return;
	if (method === 'ping')
		return send({ jsonrpc: '2.0', id, result: {} });
	if (method === 'tools/list')
		return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
	if (method === 'tools/call') {
		const name = params && params.name;
		try {
			const result = await callTool(name, params && params.arguments);
			const isError = !!(result && result.ok === false);
			return send({
				jsonrpc: '2.0',
				id,
				result: { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], isError },
			});
		}
		catch (e) {
			return send({
				jsonrpc: '2.0',
				id,
				result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }) }], isError: true },
			});
		}
	}
	if (id !== undefined) {
		return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
	}
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
	const s = line.trim();
	if (!s)
		return;
	let req;
	try {
		req = JSON.parse(s);
	}
	catch {
		return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
	}
	void handle(req);
});
