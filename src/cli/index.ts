#!/usr/bin/env node
/**
 * Copper Physics CLI —— 脱离编辑器运行
 *
 * 用法：
 *   copper-physics analyze <project.eprj3> [选项]
 *   copper-physics ir <project.eprj3> --net 3V3 --current 0.5
 *   copper-physics density <project.eprj3> --net 3V3 --current 0.5
 *
 * 为什么需要 CLI：
 *   - 可以进 CI（退出码 0/1 表示通过/有问题）
 *   - 评委能自己复现（不用装扩展）
 *   - 批量分析多块板
 *
 * 设计原则：
 *   退出码语义明确 —— 0 = 无严重问题，1 = 有 error，2 = 运行失败。
 *   这样可以直接 `copper-physics analyze xxx.eprj3 || exit 1`。
 */

import type { BoardSnapshot } from '../core/types';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractCopperPolygons, polygonsBounds } from '../core/copper-extract';
import { computeCurrentDensity, estimateTemperatureRise } from '../core/current';
import { computeCurrentBudget, formatCurrentBudget } from '../core/current-budget';
import { isGroundNet, isPowerNet, runDiagnostics } from '../core/diagnostics';
import { readEprj3Project } from '../core/eprj3-file';
import { solveIRDrop } from '../core/ir';
import { solveMultiLayerIRDrop } from '../core/multi-ir';
import { deserializeSnapshot, looksLikeSnapshot } from '../core/snapshot-io';

/** 退出码 */
const EXIT_OK = 0;
const EXIT_FINDINGS = 1;
const EXIT_ERROR = 2;

interface CliOptions {
	command: string;
	projectPath: string;
	net?: string;
	current?: number;
	gridMil?: number;
	format: 'text' | 'json' | 'markdown';
	quiet: boolean;
	/** 显式源焊盘（如 U2.5）。目前只支持单个；多个会被拒绝 */
	sourcePads?: string[];
	/** 显式汇焊盘（如 U1.3） */
	sinkPads?: string[];
	/** 未识别的参数 / 参数值错误（v1.12：以前静默忽略） */
	argErrors: string[];
	/** 原始字符串（错误提示用） */
	currentRaw?: string;
	gridRaw?: string;
}

function parseArgs(argv: string[]): CliOptions {
	const args = argv.slice(2);
	const opts: CliOptions = {
		command: '',
		projectPath: '',
		format: 'text',
		quiet: false,
		argErrors: [],
	};

	const positional: string[] = [];

	const pushList = (key: 'sourcePads' | 'sinkPads', raw: string | undefined): void => {
		const parts = String(raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
		if (parts.length === 0)
			opts.argErrors.push(`${key === 'sourcePads' ? '--source' : '--sink'} 需要一个焊盘名（如 U2.5）`);
		else
			(opts[key] ??= []).push(...parts);
	};

	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--net' || a === '-n') {
			opts.net = args[++i];
		}
		else if (a === '--current' || a === '-i') {
			const raw = args[++i];
			opts.current = Number(raw);
			opts.currentRaw = raw;
		}
		else if (a === '--grid' || a === '-g') {
			const raw = args[++i];
			opts.gridMil = Number(raw);
			opts.gridRaw = raw;
		}
		else if (a === '--source') {
			pushList('sourcePads', args[++i]);
		}
		else if (a === '--sink') {
			pushList('sinkPads', args[++i]);
		}
		else if (a === '--format' || a === '-f') {
			const f = args[++i];
			if (f === 'json' || f === 'markdown' || f === 'text')
				opts.format = f;
			else
				opts.argErrors.push(`--format 只支持 text | json | markdown（收到 ${String(f)}）`);
		}
		else if (a === '--quiet' || a === '-q') {
			opts.quiet = true;
		}
		else if (a === '--help' || a === '-h') {
			opts.command = 'help';
		}
		else if (a.startsWith('-')) {
			opts.argErrors.push(`未知参数：${a}`);
		}
		else {
			positional.push(a);
		}
	}

	opts.command = opts.command || positional[0] || 'help';
	opts.projectPath = positional[1] || '';

	// 参数校验（v1.12）：以前 -i abc / -i -1 会被当成合法值算下去（密度 0、温升 null）
	if (opts.current !== undefined && (!Number.isFinite(opts.current) || opts.current <= 0))
		opts.argErrors.push(`--current 必须是有限正数（收到 ${JSON.stringify(opts.currentRaw)}）`);
	if (opts.gridMil !== undefined && (!Number.isFinite(opts.gridMil) || opts.gridMil <= 0))
		opts.argErrors.push(`--grid 必须是有限正数（mil）（收到 ${JSON.stringify(opts.gridRaw)}）`);
	if ((opts.sourcePads?.length ?? 0) > 1)
		opts.argErrors.push(`目前只支持 1 个 --source 焊盘（收到 ${opts.sourcePads!.length} 个）`);
	if ((opts.sinkPads?.length ?? 0) > 1)
		opts.argErrors.push(`目前只支持 1 个 --sink 焊盘（收到 ${opts.sinkPads!.length} 个）`);

	return opts;
}

function printHelp(): void {
	console.log(`
Copper Physics CLI — PCB 铜箔电学分析（脱离编辑器）

用法:
  copper-physics <command> <project.eprj3> [选项]

命令:
  analyze   结构诊断（去耦距离 / 铺铜 / 层冲突 / 网络割裂）
  fixplan   修复计划（按 error→warning→info 排序，给 AI 照着改）
  ir        IR Drop 压降分析（单层）
  ir-multi  IR Drop 压降分析（全层并联）
  density   电流密度与热点分析
  budget    电流预算（从器件属性自动提取）
  info      只打印板级统计

选项:
  -n, --net <name>       电源网络名（如 3V3）
  -i, --current <A>      总电流（安培）
  -g, --grid <mil>       栅格边长（默认 7.87 ≈ 0.2mm）
  --source <pad>         显式指定源焊盘（如 U2.5）；不指定则自动选
  --sink <pad>           显式指定汇焊盘（如 U1.3）；不指定则自动选
  -f, --format <fmt>     输出格式: text | json | markdown（默认 text）
  -q, --quiet            只输出结果，不输出进度
  -h, --help             显示帮助

退出码:
  0  没有 error 级问题
  1  有 error 级问题
  2  运行失败（文件读不到、参数错误等）

示例:
  copper-physics analyze board.eprj3
  copper-physics ir board.eprj3 --net 3V3 --current 0.5
  copper-physics ir-multi board.eprj3 -n 3V3 -i 0.5 --format json
  copper-physics density board.eprj3 -n 3V3 -i 0.5
  copper-physics ir-multi board.eprj3 -n 3V3 -i 0.354 --source U2.5 --sink U1.3
`);
}

/** 板级统计 */
function boardStats(board: BoardSnapshot): string[] {
	const L: string[] = [];
	const bbox = board.outline.bbox;
	L.push(`板框      ${(bbox.maxX - bbox.minX).toFixed(0)} × ${(bbox.maxY - bbox.minY).toFixed(0)} mil`);
	L.push(`铜层      ${board.copperLayers.length}`);
	L.push(`器件      ${board.components.length}`);
	L.push(`焊盘      ${board.pads.length}`);
	L.push(`走线      ${board.traces.length}`);
	L.push(`过孔      ${board.vias.length}`);
	L.push(`铺铜      ${board.pours.length}（${board.pours.filter(p => p.hasFill).length} 有实铜）`);

	if (board.warnings.length > 0) {
		L.push('');
		L.push('数据质量警告：');
		for (const w of board.warnings) L.push(`  · ${w}`);
	}
	return L;
}

/** 列出可用电源网络 */
function listPowerNets(board: BoardSnapshot): string[] {
	const nets = new Set<string>();
	for (const p of board.pads) {
		if (p.net && isPowerNet(p.net) && !isGroundNet(p.net))
			nets.add(p.net);
	}
	return [...nets].sort();
}

/** 命令：info */
function cmdInfo(board: BoardSnapshot, opts: CliOptions): number {
	if (opts.format === 'json') {
		console.log(
			JSON.stringify(
				{
					project: board.projectName,
					document: board.documentName,
					bbox: board.outline.bbox,
					copperLayers: board.copperLayers.length,
					components: board.components.length,
					pads: board.pads.length,
					traces: board.traces.length,
					vias: board.vias.length,
					pours: board.pours.length,
					poursFilled: board.pours.filter(p => p.hasFill).length,
					powerNets: listPowerNets(board),
					warnings: board.warnings,
				},
				null,
				2,
			),
		);
		return EXIT_OK;
	}

	console.log('='.repeat(66));
	console.log(`Copper Physics — ${board.projectName} / ${board.documentName}`);
	console.log('='.repeat(66));
	console.log('');
	for (const line of boardStats(board)) console.log(line);

	const nets = listPowerNets(board);
	console.log('');
	console.log(`电源网络（${nets.length} 个）：${nets.join(', ') || '(无)'}`);

	return EXIT_OK;
}

/** 命令：analyze */
function cmdAnalyze(board: BoardSnapshot, opts: CliOptions): number {
	const t0 = Date.now();
	const report = runDiagnostics(board);
	const elapsed = Date.now() - t0;

	if (opts.format === 'json') {
		console.log(
			JSON.stringify(
				{
					project: board.projectName,
					document: board.documentName,
					durationMs: elapsed,
					counts: report.counts,
					findings: report.findings.map(f => ({
						ruleId: f.ruleId,
						severity: f.severity,
						title: f.title,
						detail: f.detail,
						measured: f.measured,
						expected: f.expected,
						fix: f.fix,
						targets: f.targets,
					})),
				},
				null,
				2,
			),
		);
		return report.counts.error > 0 ? EXIT_FINDINGS : EXIT_OK;
	}

	if (opts.format === 'markdown') {
		const L: string[] = [];
		L.push(`# Copper Physics 诊断报告`);
		L.push('');
		L.push(`工程：${board.projectName} / ${board.documentName}`);
		L.push(`生成时间：${new Date().toLocaleString()}`);
		L.push(`耗时：${elapsed}ms`);
		L.push('');
		L.push(`## 汇总`);
		L.push('');
		L.push(`| 严重度 | 数量 |`);
		L.push(`|---|---|`);
		L.push(`| error | ${report.counts.error} |`);
		L.push(`| warning | ${report.counts.warning} |`);
		L.push(`| info | ${report.counts.info} |`);
		L.push('');
		L.push(`## 问题清单`);
		L.push('');
		if (report.findings.length === 0) {
			L.push('未发现问题。');
		}
		else {
			for (const f of report.findings) {
				L.push(`### [${f.severity.toUpperCase()}] ${f.title}`);
				L.push('');
				L.push(`- 规则：\`${f.ruleId}\``);
				if (f.measured)
					L.push(`- 实测：${f.measured}`);
				if (f.expected)
					L.push(`- 期望：${f.expected}`);
				L.push(`- 说明：${f.detail}`);
				L.push(`- 修法：${f.fix}`);
				L.push('');
			}
		}
		console.log(L.join('\n'));
		return report.counts.error > 0 ? EXIT_FINDINGS : EXIT_OK;
	}

	// text
	console.log('='.repeat(66));
	console.log(`Copper Physics 诊断 — ${board.projectName} / ${board.documentName}`);
	console.log('='.repeat(66));
	console.log('');
	console.log(`耗时 ${elapsed}ms，共 ${report.findings.length} 条问题`);
	console.log(`  error ${report.counts.error}  warning ${report.counts.warning}  info ${report.counts.info}`);
	console.log('');

	if (report.findings.length === 0) {
		console.log('✓ 未发现问题');
	}
	else {
		for (const f of report.findings) {
			const mark = f.severity === 'error' ? '✗' : f.severity === 'warning' ? '!' : '·';
			console.log(`${mark} [${f.severity}] ${f.title}`);
			if (f.measured || f.expected) {
				console.log(`    实测 ${f.measured ?? '-'} / 期望 ${f.expected ?? '-'}`);
			}
			console.log(`    修法：${f.fix}`);
			console.log('');
		}
	}

	if (board.warnings.length > 0) {
		console.log('数据质量警告：');
		for (const w of board.warnings) console.log(`  · ${w}`);
	}

	return report.counts.error > 0 ? EXIT_FINDINGS : EXIT_OK;
}

/**
 * 命令：fixplan —— 给 AI 的「修复计划」：按 error → warning → info 排序，
 * 每条带 ruleId / measured / expected / fix / targets，改完重跑 analyze 验证。
 */
function cmdFixPlan(board: BoardSnapshot, opts: CliOptions): number {
	const t0 = Date.now();
	const report = runDiagnostics(board);
	const elapsed = Date.now() - t0;
	const order: Record<string, number> = { error: 0, warning: 1, info: 2 };
	const sorted = [...report.findings].sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));

	if (opts.format === 'json') {
		console.log(JSON.stringify({
			project: board.projectName,
			document: board.documentName,
			durationMs: elapsed,
			counts: report.counts,
			plan: sorted.map((f, i) => ({
				priority: i + 1,
				severity: f.severity,
				ruleId: f.ruleId,
				title: f.title,
				fix: f.fix,
				measured: f.measured,
				expected: f.expected,
				targets: f.targets,
			})),
			next: '按 priority 顺序改（先 error），改完重跑 analyze：counts.error 下降才算修好。',
		}, null, 2));
		return report.counts.error > 0 ? EXIT_FINDINGS : EXIT_OK;
	}

	console.log('='.repeat(66));
	console.log(`Copper Physics 修复计划 — ${board.projectName} / ${board.documentName}`);
	console.log('='.repeat(66));
	console.log('');
	console.log(`共 ${sorted.length} 条 · error ${report.counts.error} / warning ${report.counts.warning} / info ${report.counts.info}（${elapsed}ms）`);
	console.log('');
	if (sorted.length === 0)
		console.log('✓ 没有需要处理的问题');
	sorted.forEach((f, i) => {
		console.log(`${i + 1}. [${f.severity}] ${f.title}`);
		console.log(`   规则 ${f.ruleId}${f.measured ? ` · 实测 ${f.measured}` : ''}${f.expected ? ` / 期望 ${f.expected}` : ''}`);
		console.log(`   → ${f.fix}`);
		if (f.targets && f.targets.length > 0)
			console.log(`   对象：${f.targets.join(', ')}`);
		console.log('');
	});
	console.log('改完重跑 analyze：counts.error 下降才算修好。');
	return report.counts.error > 0 ? EXIT_FINDINGS : EXIT_OK;
}

/** 命令：ir（单层） */
async function cmdIr(board: BoardSnapshot, opts: CliOptions): Promise<number> {
	if (!opts.net) {
		console.error('错误：需要 --net 指定电源网络。可用网络：');
		console.error(`  ${listPowerNets(board).join(', ') || '(无)'}`);
		return EXIT_ERROR;
	}

	const current = opts.current ?? 0.1;
	const r = await solveIRDrop(board, {
		net: opts.net,
		currentA: current,
		gridMil: opts.gridMil,
		sourcePads: opts.sourcePads,
		sinkPads: opts.sinkPads,
	});

	if (opts.format === 'json') {
		console.log(
			JSON.stringify(
				{
					ok: r.ok,
					error: r.error,
					net: r.net,
					currentA: r.currentA,
					maxDropV: r.maxDropV,
					dropPercent: r.dropPercent,
					resistanceOhm: r.resistanceOhm,
					sources: r.sources,
					sinks: r.sinks,
					grid: r.gridInfo,
					solver: r.solverInfo,
					warnings: r.warnings,
				},
				null,
				2,
			),
		);
		return r.ok ? EXIT_OK : EXIT_FINDINGS;
	}

	console.log('='.repeat(66));
	console.log(`IR Drop 压降 — ${r.net} @ ${r.currentA} A`);
	console.log('='.repeat(66));
	console.log('');

	if (!r.ok) {
		console.log(`✗ 分析失败：${r.error}`);
		console.log('');
		for (const w of r.warnings) console.log(`  · ${w}`);
		return EXIT_FINDINGS;
	}

	console.log(`最大压降    ${(r.maxDropV * 1000).toFixed(3)} mV`);
	console.log(`压降占比    ${r.dropPercent.toFixed(3)}%`);
	console.log(`等效电阻    ${(r.resistanceOhm * 1000).toFixed(3)} mΩ`);
	console.log('');
	console.log(`源          ${r.sources.join(', ')}`);
	console.log(`汇          ${r.sinks.join(', ')}`);
	console.log('');
	console.log(`栅格        ${r.gridInfo.nx} × ${r.gridInfo.ny}（${r.gridInfo.gridMil}mil）`);
	console.log(`铜节点      ${r.gridInfo.copperNodes}`);
	console.log(`迭代        ${r.solverInfo.iterations}`);
	console.log(`求解耗时    ${r.solverInfo.solveMs}ms`);
	console.log(`收敛        ${r.solverInfo.converged ? '是' : '否'}（真实残差 ${r.solverInfo.residual.toExponential(2)}）`);

	if (r.warnings.length > 0) {
		console.log('');
		console.log('提示：');
		for (const w of r.warnings) console.log(`  · ${w}`);
	}

	console.log('');
	console.log('注：端到端绝对值偏差 2~3%（含真实焊盘接触电阻），用于相对比较。');

	return EXIT_OK;
}

/** 命令：ir-multi（全层并联） */
async function cmdIrMulti(board: BoardSnapshot, opts: CliOptions): Promise<number> {
	if (!opts.net) {
		console.error('错误：需要 --net 指定电源网络。可用网络：');
		console.error(`  ${listPowerNets(board).join(', ') || '(无)'}`);
		return EXIT_ERROR;
	}

	const current = opts.current ?? 0.1;
	const r = await solveMultiLayerIRDrop(board, {
		net: opts.net,
		currentA: current,
		gridMil: opts.gridMil,
		sourcePads: opts.sourcePads,
		sinkPads: opts.sinkPads,
	});

	if (opts.format === 'json') {
		console.log(
			JSON.stringify(
				{
					ok: r.ok,
					error: r.error,
					net: r.net,
					currentA: r.currentA,
					maxDropV: r.maxDropV,
					dropPercent: r.dropPercent,
					resistanceOhm: r.resistanceOhm,
					layerCount: r.solverInfo.layerCount,
					totalNodes: r.solverInfo.totalNodes,
					viaCount: r.viaCount,
					skippedVias: r.skippedVias,
					solver: r.solverInfo,
					layers: r.layers.map(l => ({
						layerId: l.layerId,
						layerName: l.layerName,
						copperNodes: l.copperNodes,
						minV: l.minV,
						maxV: l.maxV,
					})),
					warnings: r.warnings,
				},
				null,
				2,
			),
		);
		return r.ok ? EXIT_OK : EXIT_FINDINGS;
	}

	console.log('='.repeat(66));
	console.log(`IR Drop 压降（全层并联） — ${r.net} @ ${r.currentA} A`);
	console.log('='.repeat(66));
	console.log('');

	if (!r.ok) {
		console.log(`✗ 分析失败：${r.error}`);
		console.log('');
		for (const w of r.warnings) console.log(`  · ${w}`);
		return EXIT_FINDINGS;
	}

	console.log(`最大压降    ${(r.maxDropV * 1000).toFixed(3)} mV`);
	console.log(`压降占比    ${r.dropPercent.toFixed(3)}%`);
	console.log(`等效电阻    ${(r.resistanceOhm * 1000).toFixed(3)} mΩ`);
	console.log('');
	console.log(`参与层数    ${r.solverInfo.layerCount}`);
	console.log(`总节点      ${r.solverInfo.totalNodes}`);
	console.log(`过孔连接    ${r.viaCount}`);
	if (r.skippedVias > 0)
		console.log(`跳过过孔    ${r.skippedVias}（盲埋孔层范围未知）`);
	console.log(`求解耗时    ${r.solverInfo.solveMs}ms`);
	console.log('');
	console.log('各层电压范围：');
	for (const ly of r.layers) {
		console.log(
			`  L${ly.layerId} ${ly.layerName}: ${(ly.minV * 1000).toFixed(2)} ~ ${(ly.maxV * 1000).toFixed(2)} mV（${ly.copperNodes} 节点）`,
		);
	}

	if (r.warnings.length > 0) {
		console.log('');
		console.log('提示：');
		for (const w of r.warnings) console.log(`  · ${w}`);
	}

	return EXIT_OK;
}

/** 命令：density */
function cmdDensity(board: BoardSnapshot, opts: CliOptions): number {
	if (!opts.net) {
		console.error('错误：需要 --net 指定电源网络。可用网络：');
		console.error(`  ${listPowerNets(board).join(', ') || '(无)'}`);
		return EXIT_ERROR;
	}

	const current = opts.current ?? 0.5;
	const gridMil = opts.gridMil ?? 7.87;
	const warnings: string[] = [];

	// 选层：优先有铺铜实铜的层
	const netPours = board.pours.filter(p => p.net === opts.net && p.hasFill);
	let targetLayer = 1;
	if (netPours.length > 0) {
		targetLayer = netPours[0].layerId;
	}
	else {
		const layerW = new Map<number, number>();
		for (const t of board.traces) {
			if (t.net !== opts.net)
				continue;
			layerW.set(t.layerId, (layerW.get(t.layerId) ?? 0) + t.widthMil);
		}
		let best = 0;
		for (const [l, w] of layerW) {
			if (w > best) {
				best = w;
				targetLayer = l;
			}
		}
	}

	const polys = extractCopperPolygons(board, opts.net, targetLayer, warnings);
	if (polys.length === 0) {
		console.error(`错误：网络 ${opts.net} 在层 ${targetLayer} 上没有铜`);
		return EXIT_ERROR;
	}

	const bounds = polygonsBounds(polys);
	if (!bounds) {
		console.error('错误：铜几何包围盒计算失败');
		return EXIT_ERROR;
	}

	const layerInfo = board.copperLayers.find(l => l.id === targetLayer);
	const thicknessMil = layerInfo?.thicknessMil ?? 1.37;
	const isInner = targetLayer >= 15;

	const margin = gridMil * 2;
	const r = computeCurrentDensity(polys, {
		currentA: current,
		thicknessMil,
		gridMil,
		bounds: {
			minX: bounds.minX - margin,
			minY: bounds.minY - margin,
			maxX: bounds.maxX + margin,
			maxY: bounds.maxY + margin,
		},
		maxDensityAmm2: 100,
	});

	const dT = estimateTemperatureRise(current, Math.max(r.minWidthMil, 1), thicknessMil, isInner);

	if (opts.format === 'json') {
		console.log(
			JSON.stringify(
				{
					net: opts.net,
					currentA: current,
					layer: targetLayer,
					thicknessMil,
					maxDensityAmm2: r.maxDensity,
					minWidthMil: r.minWidthMil,
					hotspotCount: r.hotspotCount,
					hotspots: r.hotspots,
					estimatedTempRiseC: dT,
					grid: { nx: r.nx, ny: r.ny, gridMil: r.gridMil },
					warnings: [...warnings, ...r.warnings],
				},
				null,
				2,
			),
		);
		return EXIT_OK;
	}

	console.log('='.repeat(66));
	console.log(`电流密度与热点 — ${opts.net} @ ${current} A（层 ${targetLayer}）`);
	console.log('='.repeat(66));
	console.log('');

	console.log(`最大电流密度  ${r.maxDensity.toFixed(1)} A/mm²`);
	console.log(`最窄处宽度    ${r.minWidthMil.toFixed(1)} mil`);
	console.log(`估算温升      ${dT.toFixed(1)} °C（${isInner ? '内层' : '外层'}）`);
	console.log(`热点数        ${r.hotspotCount}`);
	console.log('');

	if (r.hotspots.length > 0) {
		console.log('最热位置：');
		for (const h of r.hotspots.slice(0, 5)) {
			console.log(
				`  (${h.x.toFixed(0)}, ${h.y.toFixed(0)})  ${h.density.toFixed(1)} A/mm²  宽 ${h.widthMil.toFixed(1)}mil`,
			);
		}
	}

	if (r.warnings.length > 0) {
		console.log('');
		console.log('提示：');
		for (const w of r.warnings) console.log(`  · ${w}`);
	}

	return EXIT_OK;
}

/** 命令：budget（电流预算） */
function cmdBudget(board: BoardSnapshot, opts: CliOptions): number {
	const overrides = new Map<string, number>();
	if (opts.net && opts.current !== undefined) {
		overrides.set(opts.net, opts.current * 1000);
	}

	const budget = computeCurrentBudget(board, { overrides });

	if (opts.format === 'json') {
		console.log(
			JSON.stringify(
				{
					byNet: Object.fromEntries(
						[...budget.byNet.entries()].map(([net, ma]) => [net, { mA: ma, A: ma / 1000 }]),
					),
					unassignedMA: budget.unassignedMA,
					sources: budget.sources,
					warnings: budget.warnings,
					componentsWithoutCurrent: budget.componentsWithoutCurrent,
				},
				null,
				2,
			),
		);
		return EXIT_OK;
	}

	console.log('='.repeat(66));
	console.log(`电流预算 — ${board.projectName} / ${board.documentName}`);
	console.log('='.repeat(66));
	console.log('');
	console.log(formatCurrentBudget(budget));

	return EXIT_OK;
}

async function main(): Promise<number> {
	const opts = parseArgs(process.argv);

	if (opts.command === 'help' || !opts.command) {
		printHelp();
		return EXIT_OK;
	}

	if (opts.argErrors.length > 0) {
		for (const e of opts.argErrors) console.error(`参数错误：${e}`);
		console.error('用 --help 看用法');
		return EXIT_ERROR;
	}

	if (!opts.projectPath) {
		console.error('错误：需要指定 .eprj3 工程路径或 .epcb2 文件路径');
		console.error('用 --help 看用法');
		return EXIT_ERROR;
	}

	if (!fs.existsSync(opts.projectPath)) {
		console.error(`错误：路径不存在 —— ${opts.projectPath}`);
		return EXIT_ERROR;
	}

	// 读板：支持 .eprj3 / .epcb2 / 快照 .json
	let board: BoardSnapshot;
	try {
		if (!opts.quiet)
			console.error(`读取 ${opts.projectPath} ...`);

		const ext = path.extname(opts.projectPath).toLowerCase();
		const isJson = ext === '.json';

		if (isJson) {
			// 快照 JSON
			const raw = fs.readFileSync(opts.projectPath, 'utf8');
			if (!looksLikeSnapshot(raw)) {
				console.error(
					`错误：${opts.projectPath} 看起来不是 Copper Physics 快照文件。\n`
					+ `期望 JSON 里有 "_format": "copper-physics-snapshot" 或 board 字段。`,
				);
				return EXIT_ERROR;
			}
			board = deserializeSnapshot(raw);
		}
		else {
			// eprj3 工程或 .epcb2 文件
			board = readEprj3Project(opts.projectPath);
		}

		if (!opts.quiet) {
			console.error(
				`  读到 ${board.components.length} 器件 / ${board.pads.length} 焊盘 / `
				+ `${board.traces.length} 走线 / ${board.vias.length} 过孔 / ${board.pours.length} 铺铜`,
			);
		}
	}
	catch (e) {
		console.error(`读取失败：${String(e)}`);
		return EXIT_ERROR;
	}

	// 分派
	switch (opts.command) {
		case 'info':
			return cmdInfo(board, opts);
		case 'analyze':
		case 'scan':
			return cmdAnalyze(board, opts);
		case 'fixplan':
			return cmdFixPlan(board, opts);
		case 'ir':
			return await cmdIr(board, opts);
		case 'ir-multi':
			return await cmdIrMulti(board, opts);
		case 'density':
			return cmdDensity(board, opts);
		case 'budget':
			return cmdBudget(board, opts);
		default:
			console.error(`未知命令：${opts.command}`);
			console.error('用 --help 看可用命令');
			return EXIT_ERROR;
	}
}

main()
	.then(code => process.exit(code))
	.catch((e) => {
		console.error('运行异常：', e);
		process.exit(EXIT_ERROR);
	});
