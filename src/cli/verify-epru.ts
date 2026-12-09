/**
 * 验证：从 EDA 内存里的工程文件直接读板（不导出、不落盘）
 *
 * 这是「全在线模式」下唯一可行的路径。
 */

import { computeCurrentBudget } from '../core/current-budget';
import { runDiagnostics } from '../core/diagnostics';
import { listEpruPcbs, readEpruBoard } from '../core/epru';
import { solveIRDrop } from '../core/ir';

export async function verifyList() {
	const t0 = Date.now();
	const proj = await eda.dmt_Project.getCurrentProjectInfo();
	if (!proj)
		return { err: '没有打开的工程' };

	const t1 = Date.now();
	const file = await eda.sys_FileManager.getProjectFile(proj.uuid);
	if (!file)
		return { err: '拿不到工程文件' };
	const fetchMs = Date.now() - t1;

	const t2 = Date.now();
	const listed = await listEpruPcbs(file);
	const parseMs = Date.now() - t2;

	return {
		totalMs: Date.now() - t0,
		fetchMs,
		parseMs,
		project: { uuid: proj.uuid, name: proj.name },
		file: { name: file.name, sizeMB: +(file.size / 1048576).toFixed(2) },
		meta: listed.meta,
		pcbCount: listed.pcbList.length,
		pcbList: listed.pcbList,
		allDocTypes: [...new Set(listed.documents.map(d => d.docType))],
	};
}

export async function verifyBoard(pcbIndex: number) {
	const t0 = Date.now();
	const proj = await eda.dmt_Project.getCurrentProjectInfo();
	if (!proj)
		return { err: '没有打开的工程' };

	const file = await eda.sys_FileManager.getProjectFile(proj.uuid);
	if (!file)
		return { err: '拿不到工程文件' };

	const t1 = Date.now();
	const board = await readEpruBoard(file, pcbIndex);
	const readMs = Date.now() - t1;

	const t2 = Date.now();
	const report = runDiagnostics(board);
	const diagMs = Date.now() - t2;

	const t3 = Date.now();
	const budget = computeCurrentBudget(board);
	const budgetMs = Date.now() - t3;

	const byRule: Record<string, number> = {};
	for (const f of report.findings)
		byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1;

	const budgetByNet: Record<string, number> = {};
	for (const [net, ma] of budget.byNet)
		budgetByNet[net] = Math.round(ma * 10) / 10;

	// 坐标范围检查
	const bbox = (pts: number[][]) => {
		if (pts.length === 0)
			return null;
		let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
		for (const [x, y] of pts) {
			if (x < minX)
				minX = x;
			if (y < minY)
				minY = y;
			if (x > maxX)
				maxX = x;
			if (y > maxY)
				maxY = y;
		}
		return { minX: Math.round(minX), minY: Math.round(minY), maxX: Math.round(maxX), maxY: Math.round(maxY) };
	};

	const tracePts: number[][] = [];
	for (const t of board.traces)
		tracePts.push([t.x1, t.y1], [t.x2, t.y2]);

	const padPts: number[][] = board.pads.map(p => [p.x, p.y]);

	const pourPts: number[][] = [];
	for (const p of board.pours) {
		for (const ring of p.fillPolygons)
			pourPts.push(...ring);
	}

	return {
		totalMs: Date.now() - t0,
		readMs,
		diagMs,
		budgetMs,
		board: {
			project: board.projectName,
			document: board.documentName,
			copperLayers: board.copperLayers.length,
			components: board.components.length,
			pads: board.pads.length,
			traces: board.traces.length,
			vias: board.vias.length,
			pours: board.pours.length,
			warnings: board.warnings.slice(0, 6),
		},
		coords: {
			trace: bbox(tracePts),
			pad: bbox(padPts),
			pour: bbox(pourPts),
		},
		diagnostics: {
			total: report.findings.length,
			counts: report.counts,
			byRule,
			top3: report.findings.slice(0, 3).map(f => ({
				rule: f.ruleId,
				severity: f.severity,
				title: f.title,
			})),
		},
		budget: {
			byNet: budgetByNet,
			sourceCount: budget.sources.length,
		},
	};
}

export async function verifyIRDrop(pcbIndex: number, net: string, amp: number) {
	const proj = await eda.dmt_Project.getCurrentProjectInfo();
	const file = await eda.sys_FileManager.getProjectFile(proj!.uuid);
	const board = await readEpruBoard(file!, pcbIndex);

	const t0 = Date.now();
	const ir = await solveIRDrop(board, { net, currentA: amp, gridMil: 7.87 });
	const ms = Date.now() - t0;

	return {
		ms,
		ok: ir.ok,
		error: ir.error?.split('\n')[0],
		maxDropMV: ir.ok ? Math.round(ir.maxDropV * 1e6) / 1000 : null,
		resistanceMOhm: ir.ok ? Math.round(ir.resistanceOhm * 1e6) / 1000 : null,
		copperNodes: ir.gridInfo.copperNodes,
		iterations: ir.solverInfo.iterations,
		converged: ir.solverInfo.converged,
		trueResidual: ir.solverInfo.residual,
		sources: ir.sources,
		sinks: ir.sinks,
	};
}
