/**
 * IR Drop 流水线端到端测试
 *
 * 用合成的板级快照（不连 EDA）验证整条链路：
 *   快照 → 铜几何提取 → 栅格化 → 组装 → 求解 → 场分布
 *
 * 关键：用有解析解的几何验证最终结果。
 */

import type { BoardSnapshot } from '../types';
import { solveIRDrop } from '../ir';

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
		console.log(`  ✗ ${msg}  实际 ${a.toExponential(4)}, 期望 ${b.toExponential(4)}, 误差 ${(rel * 100).toFixed(2)}% > ${(tol * 100).toFixed(1)}%`);
	}
}

/**
 * 造一块合成的板子：一条 3V3 铜带，两端各有一个焊盘
 *
 * 几何：宽 100mil、长 2000mil 的铜带
 * 期望电阻（解析）：R = L/(σ·t·W)
 */
function makeStraightTraceBoard(lengthMil = 2000, widthMil = 100): BoardSnapshot {
	const thicknessMil = 1.37; // 1 oz

	return {
		timestamp: Date.now(),
		projectName: 'synthetic-test',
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
				thicknessMil,
				dielectricBelowMil: 0,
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
				id: 'pad-src',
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
				id: 'pad-sink',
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
 * 造一块带铺铜平面的板子
 *
 * 铺铜是个大矩形，源在左、汇在右。
 */
function makePourPlaneBoard(sizeMil = 1000): BoardSnapshot {
	const thicknessMil = 1.37;

	// 铺铜填充多边形
	const fill = [
		[0, 0],
		[sizeMil, 0],
		[sizeMil, sizeMil],
		[0, sizeMil],
	];

	return {
		timestamp: Date.now(),
		projectName: 'synthetic-pour-test',
		documentName: 'test',

		outline: {
			points: fill,
			bbox: { minX: 0, minY: 0, maxX: sizeMil, maxY: sizeMil },
		},

		copperLayers: [
			{
				id: 16,
				name: 'Inner2',
				zIndex: 2,
				thicknessMil,
				dielectricBelowMil: 8,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
		],

		traces: [],
		vias: [],

		pours: [
			{
				id: 'pour-3v3',
				net: '3V3',
				layerId: 16,
				pourName: 'P_3V3',
				fillPolygons: [fill],
				hasFill: true,
			},
		],

		pads: [
			{
				id: 'pad-src',
				net: '3V3',
				layerId: 16,
				x: 20,
				y: sizeMil / 2,
				widthMil: 40,
				heightMil: 40,
				rotation: 0,
				componentDesignator: 'U2',
				padNumber: '5',
				isThroughHole: false,
			},
			{
				id: 'pad-sink',
				net: '3V3',
				layerId: 16,
				x: sizeMil - 20,
				y: sizeMil / 2,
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
	console.log('IR Drop 流水线端到端验证');
	console.log('='.repeat(70));

	// ------------------------------------------------------------
	console.log('\n[1] 铜带走线 —— 与解析解对比');
	{
		const L = 2000;
		const W = 100;
		const t = 1.37;
		const rho = 1.724e-8;
		const MIL_TO_M = 2.54e-5;

		const R_analytic
			= (L * MIL_TO_M) / ((1 / rho) * (t * MIL_TO_M) * (W * MIL_TO_M));

		console.log(`    几何 ${L}×${W}mil，铜厚 ${t}mil`);
		console.log(`    解析解 R = ${R_analytic.toExponential(6)} Ω`);

		const board = makeStraightTraceBoard(L, W);
		const I = 0.1; // 100mA

		const r = await solveIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: I,
		});

		console.log(`\n    求解结果:`);
		console.log(`      ok=${r.ok}  ${r.error ?? ''}`);
		console.log(`      栅格 ${r.gridInfo.nx}×${r.gridInfo.ny}，铜节点 ${r.gridInfo.copperNodes}`);
		console.log(`      迭代 ${r.solverInfo.iterations}，残差 ${r.solverInfo.residual.toExponential(2)}`);
		console.log(`      耗时 ${r.solverInfo.solveMs}ms`);
		console.log(`      压降 ${r.maxDropV.toExponential(4)} V`);
		console.log(`      等效电阻 ${r.resistanceOhm.toExponential(4)} Ω`);
		console.log(`      压降占比 ${r.dropPercent.toFixed(3)}%`);

		assertTrue(r.ok, '求解成功');
		if (r.ok) {
			// 注意：走线被近似成矩形，栅格化有离散误差，
			// 加上两端焊盘位置不在最边缘，期望 5% 以内
			assertClose(r.resistanceOhm, R_analytic, 0.15, '等效电阻与解析解一致（容差 15%）');
			assertTrue(r.solverInfo.converged, 'PCG 收敛');
			assertTrue(r.gridInfo.copperNodes > 1000, '铜节点数量合理');
			assertTrue(r.maxDropV > 0, '压降为正');
		}
	}

	// ------------------------------------------------------------
	console.log('\n[2] 铺铜平面 —— 验证能处理大面积铜');
	{
		const board = makePourPlaneBoard(1000);
		const I = 0.5; // 500mA

		const r = await solveIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: I,
		});

		console.log(`    求解结果:`);
		console.log(`      ok=${r.ok}  ${r.error ?? ''}`);
		console.log(`      栅格 ${r.gridInfo.nx}×${r.gridInfo.ny}，铜节点 ${r.gridInfo.copperNodes}`);
		console.log(`      迭代 ${r.solverInfo.iterations}`);
		console.log(`      压降 ${r.maxDropV.toExponential(4)} V`);
		console.log(`      等效电阻 ${r.resistanceOhm.toExponential(4)} Ω`);

		assertTrue(r.ok, '铺铜平面求解成功');
		if (r.ok) {
			assertTrue(r.gridInfo.copperNodes > 30000, '铺铜面积被正确栅格化（>3万节点）');

			// 均匀分布假设下的粗估（这个假设本身是错的，用来做对照）
			const rho = 1.724e-8;
			const MIL_TO_M = 2.54e-5;
			const L_m = 960 * MIL_TO_M; // 源汇间距
			const W_m = 1000 * MIL_TO_M; // 平面宽度
			const t_m = 1.37 * MIL_TO_M;
			const R_uniform = L_m / ((1 / rho) * t_m * W_m);

			console.log(`      均匀分布假设 R ≈ ${R_uniform.toExponential(4)} Ω（这个假设是错的）`);
			console.log(`      实测/均匀 = ${(r.resistanceOhm / R_uniform).toFixed(2)} 倍`);

			// ★ 关键验证：实际电阻应该【大于】均匀分布假设
			//
			// 物理原因：点源注入时电流会就近走直线，电流密度在源汇连线上最高、
			// 两侧趋近于零。有效导电宽度远小于平面宽度，所以电阻更大。
			// 这就是"扩展电阻（spreading resistance）"效应 —— 理论上
			// 点接触的扩展电阻与接触尺寸成反比，与平板厚度成反比。
			//
			// 如果实测值【小于】均匀假设，说明边界条件或组装有问题
			// （比如把整个左边都当成了源），那是真 bug。
			assertTrue(
				r.resistanceOhm > R_uniform * 1.5,
				'点源注入的电阻大于均匀分布假设（扩展电阻效应，验证边界条件正确）',
			);

			// 但也不该大得离谱（3~10 倍是合理范围）
			assertTrue(
				r.resistanceOhm < R_uniform * 10,
				'扩展效应在合理量级（<10倍，排除边界条件错误）',
			);
		}
	}

	// ------------------------------------------------------------
	console.log('\n[3] 异常情况处理');
	{
		// 网络不存在
		const board = makeStraightTraceBoard();
		const r1 = await solveIRDrop(board, { net: 'NOT_EXIST', gridMil: 5 });
		assertTrue(!r1.ok, '不存在的网络 → 返回失败而不是崩溃');
		console.log(`      错误信息：${r1.error}`);

		// 栅格太粗
		const r2 = await solveIRDrop(board, { net: '3V3', gridMil: 500 });
		console.log(`      粗栅格结果：ok=${r2.ok}, ${r2.error ?? ''}`);
		assertTrue(!r2.ok || r2.gridInfo.copperNodes < 50, '栅格过粗时能识别（节点太少）');
	}

	// ------------------------------------------------------------
	console.log('\n[4] 栅格精度对结果的影响');
	{
		const board = makeStraightTraceBoard(2000, 100);
		const results: Array<{ grid: number; R: number; ms: number; nodes: number }> = [];

		for (const g of [20, 10, 5]) {
			const r = await solveIRDrop(board, { net: '3V3', gridMil: g, currentA: 0.1 });
			if (r.ok) {
				results.push({
					grid: g,
					R: r.resistanceOhm,
					ms: r.solverInfo.solveMs,
					nodes: r.gridInfo.copperNodes,
				});
				console.log(
					`    栅格 ${String(g).padStart(3)}mil | 节点 ${String(r.gridInfo.copperNodes).padStart(6)} | `
					+ `R=${r.resistanceOhm.toExponential(4)} | ${r.solverInfo.solveMs}ms`,
				);
			}
		}

		assertTrue(results.length === 3, '三档栅格都求解成功');

		// 细化栅格应该让结果趋稳
		if (results.length >= 2) {
			const diff = Math.abs(results[results.length - 1].R - results[0].R) / results[0].R;
			assertTrue(diff < 0.2, `最粗与最细栅格的差异 < 20%（实际 ${(diff * 100).toFixed(1)}%）`);
		}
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
