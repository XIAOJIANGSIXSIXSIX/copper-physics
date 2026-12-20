/**
 * 多层 IR Drop 求解测试
 *
 * 核心验证：
 *  1. 过孔耦合是否正确（两层通过过孔连接后，电阻应该降低）
 *  2. 块的组装是否正确（层内 + 层间）
 *  3. 与单层结果的一致性（单层情况下应等于单层求解）
 *  4. 盲埋孔被正确跳过并警告
 */

import type { BoardSnapshot, ViaInfo } from '../types';
import { solveMultiLayerIRDrop, viaResistanceForSpan } from '../multi-ir';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string): void {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertClose(a: number, b: number, tol: number, msg: string): void {
	const rel = b !== 0 ? Math.abs(a - b) / Math.abs(b) : Math.abs(a);
	if (rel <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toExponential(4)} ≈ ${b.toExponential(4)}, 误差 ${(rel * 100).toFixed(2)}%)`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a.toExponential(4)}, 期望 ${b.toExponential(4)}, 误差 ${(rel * 100).toFixed(2)}%`);
	}
}

const THICK = 1.37;
const MIL_TO_M = 2.54e-5;

/** 造一个单层铜带的板子 */
function makeSingleLayerBoard(lengthMil = 2000, widthMil = 100): BoardSnapshot {
	return {
		timestamp: Date.now(),
		projectName: 'test',
		documentName: 'test',
		outline: {
			points: [
				[0, 0],
				[lengthMil, 0],
				[lengthMil, widthMil],
				[0, widthMil],
			],
			bbox: { minX: 0, minY: 0, maxX: lengthMil, maxY: widthMil },
		},
		copperLayers: [
			{
				id: 1,
				name: 'Top',
				zIndex: 0,
				thicknessMil: THICK,
				dielectricBelowMil: 8,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
		],
		traces: [
			{
				id: 'tr1',
				net: '3V3',
				layerId: 1,
				x1: 0,
				y1: widthMil / 2,
				x2: lengthMil,
				y2: widthMil / 2,
				widthMil,
				isArc: false,
				trueLengthMil: lengthMil,
			},
		],
		vias: [],
		pours: [],
		pads: [
			{
				id: 'p-src',
				net: '3V3',
				layerId: 1,
				x: 10,
				y: widthMil / 2,
				widthMil: 40,
				heightMil: 40,
				rotation: 0,
				componentDesignator: 'U2',
				padNumber: '5',
				isThroughHole: false,
			},
			{
				id: 'p-sink',
				net: '3V3',
				layerId: 1,
				x: lengthMil - 10,
				y: widthMil / 2,
				widthMil: 40,
				heightMil: 40,
				rotation: 0,
				componentDesignator: 'U1',
				padNumber: '3',
				isThroughHole: false,
			},
		],
		components: [],
		warnings: [],
	};
}

/**
 * 造一个双层板：两层各有铜带，中间用过孔连
 *
 * 物理预期：两层并联 → 电阻应该比单层更低
 */
function makeTwoLayerBoard(
	lengthMil = 2000,
	widthMil = 100,
	viaCount = 5,
): BoardSnapshot {
	const viaList: ViaInfo[] = [];
	for (let i = 0; i < viaCount; i++) {
		const x = 100 + (i * (lengthMil - 200)) / Math.max(1, viaCount - 1);
		viaList.push({
			id: `v${i}`,
			net: '3V3',
			x,
			y: widthMil / 2,
			holeDiameterMil: 12,
			diameterMil: 24,
			kind: 'through',
			fromLayerId: 1,
			toLayerId: 15,
		});
	}

	return {
		timestamp: Date.now(),
		projectName: 'test-2layer',
		documentName: 'test',
		outline: {
			points: [
				[0, 0],
				[lengthMil, 0],
				[lengthMil, widthMil],
				[0, widthMil],
			],
			bbox: { minX: 0, minY: 0, maxX: lengthMil, maxY: widthMil },
		},
		copperLayers: [
			{
				id: 1,
				name: 'Top',
				zIndex: 0,
				thicknessMil: THICK,
				dielectricBelowMil: 8,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
			{
				id: 15,
				name: 'Inner1',
				zIndex: 1,
				thicknessMil: THICK,
				dielectricBelowMil: 8,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
		],
		// 两层都有同样的铜带
		traces: [
			{
				id: 'tr-top',
				net: '3V3',
				layerId: 1,
				x1: 0,
				y1: widthMil / 2,
				x2: lengthMil,
				y2: widthMil / 2,
				widthMil,
				isArc: false,
				trueLengthMil: lengthMil,
			},
			{
				id: 'tr-inner',
				net: '3V3',
				layerId: 15,
				x1: 0,
				y1: widthMil / 2,
				x2: lengthMil,
				y2: widthMil / 2,
				widthMil,
				isArc: false,
				trueLengthMil: lengthMil,
			},
		],
		vias: viaList,
		pours: [],
		pads: [
			{
				id: 'p-src',
				net: '3V3',
				layerId: 1,
				x: 10,
				y: widthMil / 2,
				widthMil: 40,
				heightMil: 40,
				rotation: 0,
				componentDesignator: 'U2',
				padNumber: '5',
				isThroughHole: false,
			},
			{
				id: 'p-sink',
				net: '3V3',
				layerId: 1,
				x: lengthMil - 10,
				y: widthMil / 2,
				widthMil: 40,
				heightMil: 40,
				rotation: 0,
				componentDesignator: 'U1',
				padNumber: '3',
				isThroughHole: false,
			},
		],
		components: [],
		warnings: [],
	};
}

async function main(): Promise<void> {
	console.log(`\n${'='.repeat(70)}`);
	console.log('多层 IR Drop 求解验证');
	console.log('='.repeat(70));

	// ------------------------------------------------------------
	console.log('\n[1] 过孔电阻（跨越层间）');
	{
		const via: ViaInfo = {
			id: 'v',
			net: '3V3',
			x: 0,
			y: 0,
			holeDiameterMil: 12,
			diameterMil: 24,
			kind: 'through',
			fromLayerId: 1,
			toLayerId: 15,
		};

		// 跨越一层（约 8mil 介质 + 1.37mil 铜）
		const r1 = viaResistanceForSpan(via, 9.37);
		console.log(`    跨 9.37mil（一层）→ R = ${(r1 * 1000).toFixed(4)} mΩ`);

		// 跨越整个板（63mil）
		const r2 = viaResistanceForSpan(via, 63);
		console.log(`    跨 63mil（六层）→ R = ${(r2 * 1000).toFixed(4)} mΩ`);

		assertTrue(r1 > 0 && Number.isFinite(r1), '过孔电阻为正有限值');
		assertTrue(r2 > r1, '跨越厚度越大电阻越大（线性）');

		// 线性关系验证
		assertClose(r2 / r1, 63 / 9.37, 0.01, '过孔电阻与跨厚成正比');
	}

	// ------------------------------------------------------------
	console.log('\n[2] 单层板（验证与单层求解一致）');
	{
		const board = makeSingleLayerBoard(2000, 100);
		const r = await solveMultiLayerIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
		});

		console.log(`    ok=${r.ok}  ${r.error ?? ''}`);
		console.log(`    参与层数 ${r.solverInfo.layerCount}`);
		console.log(`    总节点 ${r.solverInfo.totalNodes}`);
		console.log(`    迭代 ${r.solverInfo.iterations}`);
		console.log(`    压降 ${r.maxDropV.toExponential(4)} V`);
		console.log(`    等效电阻 ${r.resistanceOhm.toExponential(4)} Ω`);

		assertTrue(r.ok, '单层板求解成功');
		assertTrue(r.solverInfo.layerCount === 1, '只用了 1 层');

		// 解析解：R = L/(σ·t·W)
		const rho = 1.724e-8;
		const L_m = 2000 * MIL_TO_M;
		const W_m = 100 * MIL_TO_M;
		const t_m = THICK * MIL_TO_M;
		const R_analytic = L_m / ((1 / rho) * t_m * W_m);
		console.log(`    解析解 ${R_analytic.toExponential(4)} Ω`);
		assertClose(r.resistanceOhm, R_analytic, 0.15, '与解析解一致（容差 15%）');
	}

	// ------------------------------------------------------------
	console.log('\n[3] 双层并联（过孔耦合的关键验证）');
	{
		const single = await solveMultiLayerIRDrop(makeSingleLayerBoard(), {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
		});

		const dual = await solveMultiLayerIRDrop(makeTwoLayerBoard(2000, 100, 8), {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
		});

		console.log(`    单层：R = ${single.resistanceOhm.toExponential(4)} Ω`);
		console.log(`    双层：R = ${dual.resistanceOhm.toExponential(4)} Ω`);
		console.log(`    双层参与层数 = ${dual.solverInfo.layerCount}`);
		console.log(`    用到的过孔连接 = ${dual.viaCount}`);

		assertTrue(dual.ok, '双层求解成功');
		assertTrue(dual.solverInfo.layerCount === 2, '两层都参与了');

		// ★ 关键物理验证：两层并联，电阻应该降低
		//
		// 理论上两层完全并联 → R 减半。
		// 但过孔电阻会引入额外串联电阻，所以实际降不到一半。
		const ratio = dual.resistanceOhm / single.resistanceOhm;
		console.log(`    双层/单层 = ${ratio.toFixed(3)}`);
		assertTrue(ratio < 0.95, '双层并联后电阻降低（过孔耦合生效）');
		assertTrue(ratio > 0.3, '没有降到不合理的低值（过孔电阻确实算进去了）');

		// 过孔越多，并联越充分，电阻应越低
		const dualMore = await solveMultiLayerIRDrop(makeTwoLayerBoard(2000, 100, 20), {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
		});
		console.log(`    20 个过孔：R = ${dualMore.resistanceOhm.toExponential(4)} Ω`);
		assertTrue(
			dualMore.resistanceOhm <= dual.resistanceOhm * 1.02,
			'过孔变多后电阻不增加',
		);
	}

	// ------------------------------------------------------------
	console.log('\n[4] 无过孔的双层（各层独立，不连通）');
	{
		const board = makeTwoLayerBoard(2000, 100, 0);
		const r = await solveMultiLayerIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
		});

		console.log(`    ok=${r.ok}  ${r.error ?? ''}`);
		console.log(`    过孔数 ${r.viaCount}`);
		console.log(`    警告: ${r.warnings.filter(w => w.includes('过孔')).join(' | ')}`);

		// 没有过孔时，内层实际上不参与导电（源汇都在表层）
		// 但求解仍然会成功（内层是个孤立块，电压可以任意）
		assertTrue(r.ok || r.error !== undefined, '无过孔情况不崩溃');
		if (r.ok) {
			assertTrue(
				r.warnings.some(w => w.includes('过孔') || w.includes('不连通')),
				'给出无过孔的警告',
			);
		}
	}

	// ------------------------------------------------------------
	console.log('\n[5] 盲埋孔被跳过');
	{
		const board = makeTwoLayerBoard(2000, 100, 4);
		// 把其中一个过孔标记为盲埋孔（层范围未知）
		board.vias[0].kind = 'blind';
		board.vias[0].layerRangeUnknown = true;

		const r = await solveMultiLayerIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
		});

		console.log(`    ok=${r.ok}`);
		console.log(`    跳过的过孔数 ${r.skippedVias}`);
		console.log(`    警告: ${r.warnings.filter(w => w.includes('盲埋')).join(' | ')}`);

		assertTrue(r.ok, '含盲埋孔时仍能求解');
		assertTrue(r.skippedVias === 1, '盲埋孔被跳过（不猜测层范围）');
		assertTrue(
			r.warnings.some(w => w.includes('盲埋')),
			'给出盲埋孔的警告',
		);
	}

	// ------------------------------------------------------------
	console.log('\n[6] 六层板量级的性能');
	{
		// 造六层，每层都有铜带
		const base = makeTwoLayerBoard(1968, 200, 10);
		// 扩展到 6 层
		const layers6 = [];
		for (const [i, lid] of [1, 15, 16, 17, 18, 2].entries()) {
			layers6.push({
				id: lid,
				name: `L${lid}`,
				zIndex: i,
				thicknessMil: THICK,
				dielectricBelowMil: 8,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			});
		}
		base.copperLayers = layers6;
		// 每层都加铜带
		base.traces = [1, 15, 16, 17, 18, 2].map(lid => ({
			id: `tr-${lid}`,
			net: '3V3',
			layerId: lid,
			x1: 0,
			y1: 100,
			x2: 1968,
			y2: 100,
			widthMil: 200,
			isArc: false,
			trueLengthMil: 1968,
		}));
		// 每层之间加过孔
		base.vias = [];
		for (let i = 0; i < 20; i++) {
			const x = 100 + (i * 1768) / 19;
			base.vias.push({
				id: `v${i}`,
				net: '3V3',
				x,
				y: 100,
				holeDiameterMil: 12,
				diameterMil: 24,
				kind: 'through',
				fromLayerId: 1,
				toLayerId: 2,
			});
		}

		const t0 = Date.now();
		const r = await solveMultiLayerIRDrop(base, {
			net: '3V3',
			gridMil: 7.87,
			currentA: 0.1,
		});
		const elapsed = Date.now() - t0;

		console.log(`    ok=${r.ok}  ${r.error ?? ''}`);
		console.log(`    层数 ${r.solverInfo.layerCount}`);
		console.log(`    总节点 ${r.solverInfo.totalNodes}`);
		console.log(`    迭代 ${r.solverInfo.iterations}`);
		console.log(`    求解耗时 ${r.solverInfo.solveMs}ms，总耗时 ${elapsed}ms`);
		console.log(`    压降 ${r.maxDropV.toExponential(4)} V`);

		assertTrue(r.ok, '六层板求解成功');
		if (r.ok) {
			assertTrue(r.solverInfo.layerCount === 6, '6 层都参与了');
			assertTrue(r.solverInfo.converged, 'PCG 收敛');
			assertTrue(elapsed < 60000, `总耗时在 1 分钟内（${elapsed}ms）`);
			// 六层并联应该比单层低很多
			console.log(`    六层/单层电阻比 ≈ ${r.resistanceOhm.toExponential(3)}`);
		}
	}

	// ============================================================
	// 连通性前置检查：源汇不连通 → 明确报错，不返回天文数字
	// ============================================================
	console.log('\n[连通性检查] 多层网格上源汇不连通 → 明确失败');
	{
		const board = makeSingleLayerBoard();
		// 把铜带从中间切断（900..1100 没有铜）
		board.traces = [
			{ ...board.traces[0], id: 'tr-a', x1: 0, y1: 50, x2: 900, y2: 50 },
			{ ...board.traces[0], id: 'tr-b', x1: 1100, y1: 50, x2: 2000, y2: 50 },
		];
		const r = await solveMultiLayerIRDrop(board, { net: '3V3', gridMil: 7.87, currentA: 0.1 });
		console.log(`    ok=${r.ok}  error=${(r.error ?? '').split('\n')[0]}`);
		assertTrue(!r.ok, '★ 不连通 → 返回失败（不是天文数字）');
		assertTrue(!!r.error && r.error.includes('不连通'), '错误信息明确说「不连通」');
		assertTrue(Number.isNaN(r.maxDropV), '不返回假的压降数值（NaN）');
	}

	console.log(`\n${'='.repeat(70)}`);
	console.log(`测试结果：${passed} 通过，${failed} 失败`);
	console.log('='.repeat(70));
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});

if (failed > 0) {
	process.exit(1);
}
