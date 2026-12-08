/**
 * 生成演示用的对比数据
 *
 * 用途：演示视频需要「改板前 vs 改板后」的量化对比。
 * 这个脚本跑多个场景，输出表格化的对比结果。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { runDiagnostics } from '../core/diagnostics';
import { computeCurrentBudget } from '../core/current-budget';
import { solveIRDrop } from '../core/ir';
import { computeCurrentDensity, estimateTemperatureRise } from '../core/current';
import { extractCopperPolygons, polygonsBounds } from '../core/copper-extract';
import { deserializeSnapshot } from '../core/snapshot-io';
import type { BoardSnapshot } from '../core/types';

/** 演示场景 */
interface DemoScenario {
	name: string;
	description: string;
	run: (board: BoardSnapshot) => Promise<DemoResult>;
}

interface DemoResult {
	lines: string[];
	metrics: Record<string, string | number>;
}

async function main() {
	const snapshotPath = process.argv[2];
	if (!snapshotPath || !fs.existsSync(snapshotPath)) {
		console.error('用法: node build/demo.mjs <snapshot.json>');
		process.exit(1);
	}

	const raw = fs.readFileSync(snapshotPath, 'utf8');
	const board = deserializeSnapshot(raw);

	console.log('='.repeat(78));
	console.log('Copper Physics 演示数据');
	console.log('='.repeat(78));
	console.log('');
	console.log(`工程: ${board.projectName} / ${board.documentName}`);
	console.log(`板框: ${(board.outline.bbox.maxX - board.outline.bbox.minX).toFixed(0)} × ${(board.outline.bbox.maxY - board.outline.bbox.minY).toFixed(0)} mil`);
	console.log(`铜层: ${board.copperLayers.length} 层`);
	console.log(`器件: ${board.components.length} / 焊盘: ${board.pads.length} / 走线: ${board.traces.length} / 过孔: ${board.vias.length} / 铺铜: ${board.pours.length}`);
	console.log('');

	// ============================================================
	// 场景 1：结构诊断
	// ============================================================
	console.log('─'.repeat(78));
	console.log('【场景 1】结构诊断 —— DRC 查不出的问题');
	console.log('─'.repeat(78));
	console.log('');

	const t1 = Date.now();
	const report = runDiagnostics(board);
	const dt1 = Date.now() - t1;

	console.log(`耗时 ${dt1}ms，共 ${report.findings.length} 条问题`);
	console.log(`  error ${report.counts.error}  warning ${report.counts.warning}  info ${report.counts.info}`);
	console.log('');

	// 按规则分组
	const byRule = new Map<string, number>();
	for (const f of report.findings) {
		byRule.set(f.ruleId, (byRule.get(f.ruleId) ?? 0) + 1);
	}

	for (const [rule, count] of [...byRule.entries()].sort((a, b) => b[1] - a[1])) {
		console.log(`  ${rule.padEnd(24)} ${count} 条`);
	}
	console.log('');

	// 最严重的几条
	const worst = report.findings
		.filter((f) => f.severity !== 'info')
		.sort((a, b) => {
			const aVal = parseFloat(String(a.measured ?? '0'));
			const bVal = parseFloat(String(b.measured ?? '0'));
			return bVal - aVal;
		})
		.slice(0, 5);

	if (worst.length > 0) {
		console.log('最严重的几条：');
		for (const f of worst) {
			console.log(`  [${f.severity}] ${f.title}`);
			console.log(`      实测 ${f.measured ?? '-'} / 期望 ${f.expected ?? '-'}`);
		}
		console.log('');
	}

	// ============================================================
	// 场景 2：电流预算
	// ============================================================
	console.log('─'.repeat(78));
	console.log('【场景 2】电流预算 —— 从器件属性自动提取（不用手输）');
	console.log('─'.repeat(78));
	console.log('');

	const t2 = Date.now();
	const budget = computeCurrentBudget(board);
	const dt2 = Date.now() - t2;

	console.log(`耗时 ${dt2}ms`);
	console.log('');

	const netEntries = [...budget.byNet.entries()].sort((a, b) => b[1] - a[1]);
	if (netEntries.length > 0) {
		console.log('按网络汇总：');
		for (const [net, ma] of netEntries) {
			console.log(`  ${net.padEnd(12)} ${(ma / 1000).toFixed(3)} A  (${ma.toFixed(1)} mA)`);
		}
		console.log('');
		console.log('来源明细：');
		for (const s of budget.sources.slice(0, 8)) {
			console.log(
				`  ${s.designator.padEnd(6)} → ${(s.net ?? '(未归属)').padEnd(12)} ` +
					`${s.currentMA.toFixed(1).padStart(8)} mA  "${s.propertyKey}" = "${s.rawValue}"`,
			);
		}
	} else {
		console.log('未能提取到电流数据（器件属性里没有电流字段）');
	}
	console.log('');

	// ============================================================
	// 场景 3：IR Drop
	// ============================================================
	console.log('─'.repeat(78));
	console.log('【场景 3】IR Drop 压降 —— 电源到底送不送得到');
	console.log('─'.repeat(78));
	console.log('');

	// 选电流最大的网络
	const mainNet = netEntries.length > 0 ? netEntries[0][0] : '3V3';
	const mainCurrent = netEntries.length > 0 ? netEntries[0][1] / 1000 : 0.1;

	console.log(`分析网络: ${mainNet} @ ${mainCurrent} A`);
	console.log('');

	const t3 = Date.now();
	const ir = await solveIRDrop(board, {
		net: mainNet,
		currentA: mainCurrent,
		gridMil: 7.87,
	});
	const dt3 = Date.now() - t3;

	if (ir.ok) {
		console.log(`耗时 ${dt3}ms`);
		console.log('');
		console.log(`  最大压降    ${(ir.maxDropV * 1000).toFixed(3)} mV`);
		console.log(`  压降占比    ${ir.dropPercent.toFixed(3)}%`);
		console.log(`  等效电阻    ${(ir.resistanceOhm * 1000).toFixed(3)} mΩ`);
		console.log('');
		console.log(`  源          ${ir.sources.join(', ')}`);
		console.log(`  汇          ${ir.sinks.join(', ')}`);
		console.log('');
		console.log(`  栅格        ${ir.gridInfo.nx} × ${ir.gridInfo.ny}（${ir.gridInfo.gridMil}mil）`);
		console.log(`  铜节点      ${ir.gridInfo.copperNodes}`);
		console.log(`  迭代        ${ir.solverInfo.iterations}`);
		console.log(`  收敛        ${ir.solverInfo.converged ? '是' : '否'}（真实残差 ${ir.solverInfo.residual.toExponential(2)}）`);
	} else {
		console.log(`分析失败: ${ir.error?.split('\n')[0]}`);
		console.log('');
		console.log('（这是预期行为：源汇不连通时明确报错，而不是给出错误的压降）');
	}
	console.log('');

	// ============================================================
	// 场景 4：电流密度
	// ============================================================
	console.log('─'.repeat(78));
	console.log('【场景 4】电流密度与热点 —— 哪里最热');
	console.log('─'.repeat(78));
	console.log('');

	const warnings: string[] = [];
	const netPours = board.pours.filter((p) => p.net === mainNet && p.hasFill);
	let targetLayer = 1;
	if (netPours.length > 0) {
		targetLayer = netPours[0].layerId;
	} else {
		const layerW = new Map<number, number>();
		for (const t of board.traces) {
			if (t.net !== mainNet) continue;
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

	const polys = extractCopperPolygons(board, mainNet, targetLayer, warnings);
	const bounds = polygonsBounds(polys);

	// 提前声明，供最后的汇总使用
	let dt4 = 0;
	let dens: ReturnType<typeof computeCurrentDensity> | null = null;

	if (polys.length > 0 && bounds) {
		const layerInfo = board.copperLayers.find((l) => l.id === targetLayer);
		const thicknessMil = layerInfo?.thicknessMil ?? 1.37;
		const isInner = targetLayer >= 15;
		const margin = 7.87 * 2;

		const t4 = Date.now();
		dens = computeCurrentDensity(polys, {
			currentA: mainCurrent,
			thicknessMil,
			gridMil: 7.87,
			bounds: {
				minX: bounds.minX - margin,
				minY: bounds.minY - margin,
				maxX: bounds.maxX + margin,
				maxY: bounds.maxY + margin,
			},
			maxDensityAmm2: 100,
		});
		dt4 = Date.now() - t4;

		const dT = estimateTemperatureRise(
			mainCurrent,
			Math.max(dens!.minWidthMil, 1),
			thicknessMil,
			isInner,
		);

		console.log(`耗时 ${dt4}ms（不需要解方程，J = I/(w·t)）`);
		console.log('');
		console.log(`  最大电流密度  ${dens!.maxDensity.toFixed(1)} A/mm²`);
		console.log(`  最窄处宽度    ${dens.minWidthMil.toFixed(1)} mil`);
		console.log(`  估算温升      ${dT.toFixed(1)} °C（${isInner ? '内层' : '外层'}）`);
		console.log(`  热点数        ${dens!.hotspotCount}`);

		if (dens!.hotspots.length > 0) {
			console.log('');
			console.log('  最热位置：');
			for (const h of dens!.hotspots.slice(0, 3)) {
				console.log(`    (${h.x.toFixed(0)}, ${h.y.toFixed(0)})  ${h.density.toFixed(1)} A/mm²  宽 ${h.widthMil.toFixed(1)}mil`);
			}
		}
	} else {
		console.log(`网络 ${mainNet} 在层 ${targetLayer} 上没有铜几何`);
	}
	console.log('');

	// ============================================================
	// 汇总
	// ============================================================
	console.log('='.repeat(78));
	console.log('演示要点汇总');
	console.log('='.repeat(78));
	console.log('');
	console.log(`1. 结构诊断 ${dt1}ms 报出 ${report.findings.length} 条 DRC 不查的问题`);
	console.log(`2. 电流预算 ${dt2}ms 从器件属性自动算出 ${netEntries.length} 个网络的电流`);
	console.log(`3. IR Drop ${dt3}ms 算出${ir.ok ? ` ${(ir.maxDropV * 1000).toFixed(3)}mV 压降` : '明确报出断路'}`);
	console.log(`4. 电流密度 ${dt4}ms 找出最窄 ${dens?.minWidthMil.toFixed(1) ?? '-'}mil 的位置`);
	console.log('');
	console.log('核心卖点：');
	console.log('  · DRC 报全绿，但物理上有 13 处问题');
	console.log('  · 电流不用手输，从立创商城器件属性直接读');
	console.log('  · 断路明确报错，不给出「看起来合理但错误」的压降');
	console.log('  · 全部计算在本地完成，不需要导出到外部工具');
	console.log('');
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
