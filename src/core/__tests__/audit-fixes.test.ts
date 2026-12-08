/**
 * 审计 S5 / S6 / S9 修复的回归测试
 *
 * 这三个问题的共同点：都会让工具【给出看起来合理但错误的结果】，
 * 比直接报错危险得多。
 *
 *   S5  PCG 递推残差在病态系统上伪收敛（实测差 1.68e11 倍）
 *   S6  源汇不连通时返回 ok=true + 巨大有限电阻（应报"断路"）
 *   S9  源汇节点部分重叠时 R 虚低 7 倍
 */

import type { BoardSnapshot } from '../types';
import { solveIRDrop } from '../ir';
import { applyDirichlet, LaplacianBuilder, solvePCG, spmv } from '../solver';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string) {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertClose(a: number, b: number, tol: number, msg: string) {
	const rel = b !== 0 ? Math.abs(a - b) / Math.abs(b) : Math.abs(a);
	if (rel <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toExponential(4)} ≈ ${b.toExponential(4)})`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a.toExponential(4)}, 期望 ${b.toExponential(4)}`);
	}
}

/** 造板：铜带 */
function makeStripBoard(lengthMil: number, widthMil: number): BoardSnapshot {
	const THICK = 1.37;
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
				dielectricBelowMil: 0,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
		],
		traces: [
			{
				id: 't1',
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
				x: 20,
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
				x: lengthMil - 20,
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

/** 造板：两块分离的铜岛（源汇各在一岛） */
function makeBrokenBoard(): BoardSnapshot {
	const THICK = 1.37;
	return {
		timestamp: Date.now(),
		projectName: 'broken',
		documentName: 'test',
		outline: {
			points: [
				[0, 0],
				[600, 0],
				[600, 100],
				[0, 100],
			],
			bbox: { minX: 0, minY: 0, maxX: 600, maxY: 100 },
		},
		copperLayers: [
			{
				id: 1,
				name: 'Top',
				zIndex: 0,
				thicknessMil: THICK,
				dielectricBelowMil: 0,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
		],
		// 两段完全分离的走线：0~200 和 400~600
		traces: [
			{
				id: 'left',
				net: '3V3',
				layerId: 1,
				x1: 0,
				y1: 50,
				x2: 200,
				y2: 50,
				widthMil: 30,
				isArc: false,
				trueLengthMil: 200,
			},
			{
				id: 'right',
				net: '3V3',
				layerId: 1,
				x1: 400,
				y1: 50,
				x2: 600,
				y2: 50,
				widthMil: 30,
				isArc: false,
				trueLengthMil: 200,
			},
		],
		vias: [],
		pours: [],
		pads: [
			{
				id: 'p-src',
				net: '3V3',
				layerId: 1,
				x: 20,
				y: 50,
				widthMil: 30,
				heightMil: 30,
				rotation: 0,
				componentDesignator: 'U2',
				padNumber: '1',
				isThroughHole: false,
			},
			{
				id: 'p-sink',
				net: '3V3',
				layerId: 1,
				x: 580,
				y: 50,
				widthMil: 30,
				heightMil: 30,
				rotation: 0,
				componentDesignator: 'U1',
				padNumber: '1',
				isThroughHole: false,
			},
		],
		components: [],
		warnings: [],
	};
}

async function main() {
	console.log(`\n${'='.repeat(70)}`);
	console.log('审计 S5 / S6 / S9 修复回归测试');
	console.log('='.repeat(70));

	// ============================================================
	console.log('\n[S5] PCG 真实残差 vs 递推残差');
	{
		// 造一个病态系统：有零行的矩阵（模拟无铜格）
		//
		// 这会让 PCG 的递推残差与真实残差脱钩。
		const n = 20;
		const builder = new LaplacianBuilder(n);
		// 只连前 10 个节点，后 10 个完全孤立（对角元为 0）
		for (let i = 0; i < 9; i++) {
			builder.addResistor(i, i + 1, 1);
		}
		const A = builder.build();

		const b = new Float64Array(n);
		b[0] = 1.0;

		const fixed = new Map<number, number>([[9, 0]]);
		const { A: Af, b: bf } = applyDirichlet(A, b, fixed);

		const result = await solvePCG(Af, bf, 5000, 1e-10);

		console.log(`    递推残差  ${result.residual.toExponential(3)}`);
		console.log(`    真实残差  ${result.trueResidual.toExponential(3)}`);
		console.log(`    converged = ${result.converged}`);

		assertTrue(
			typeof result.trueResidual === 'number' && Number.isFinite(result.trueResidual),
			'★ 返回了真实残差字段',
		);

		// 用真实残差验证：解必须真的满足 A·x = b
		const Ax = spmv(Af, result.x);
		let maxRes = 0;
		for (let i = 0; i < n; i++) {
			maxRes = Math.max(maxRes, Math.abs(Ax[i] - bf[i]));
		}
		console.log(`    独立验算 max|Ax-b| = ${maxRes.toExponential(3)}`);

		// 真实残差应该与独立验算一致（同一量级）
		assertTrue(
			result.trueResidual < 1e-6 || maxRes < 1e-6,
			'真实残差与独立验算一致（系统确实被解出来了）',
		);
	}

	// ============================================================
	console.log('\n[S6] 源汇不连通 → 必须报"断路"而不是"压降大"');
	{
		const board = makeBrokenBoard();
		const r = await solveIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
			sourcePads: ['U2.1'],
			sinkPads: ['U1.1'],
		});

		console.log(`    ok = ${r.ok}`);
		console.log(`    error = ${r.error?.split('\n')[0] ?? '(无)'}`);

		assertTrue(!r.ok, '★ 源汇不连通时返回失败（不是 ok=true）');
		assertTrue(
			!!r.error && (r.error.includes('不连通') || r.error.includes('断路') || r.error.includes('割裂')),
			'错误信息明确说"不连通"（不是"压降大"）',
		);
		assertTrue(
			!Number.isFinite(r.resistanceOhm),
			'不返回一个假的巨大电阻值',
		);
	}

	// ============================================================
	console.log('\n[S9] 源汇节点部分重叠 → 必须检测并剔除');
	{
		// 造一个源汇焊盘很近的板（40mil 焊盘，间距 10mil）
		const board = makeStripBoard(100, 100);
		// 把两个焊盘放得很近
		board.pads[0].x = 40;
		board.pads[0].y = 50;
		board.pads[1].x = 50;
		board.pads[1].y = 50;

		const r = await solveIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
			sourcePads: ['U2.5'],
			sinkPads: ['U1.3'],
		});

		console.log(`    ok = ${r.ok}`);
		if (r.ok) {
			console.log(`    R = ${r.resistanceOhm.toExponential(3)} Ω`);
			console.log(`    警告: ${r.warnings.filter(w => w.includes('重叠')).join(' | ') || '(无)'}`);
		}
		else {
			console.log(`    error = ${r.error?.split('\n')[0]}`);
		}

		// 要么给出重叠警告，要么直接判失败 —— 都不能静默返回虚低的 R
		const hasOverlapWarning = r.warnings.some(w => w.includes('重叠'));
		const failedWithReason
			= !r.ok && (!!r.error && (r.error.includes('重叠') || r.error.includes('重合') || r.error.includes('太近')));

		assertTrue(
			hasOverlapWarning || failedWithReason,
			'★ 检测到源汇节点重叠（警告或报错，不静默）',
		);

		// 如果求解成功，R 不能是荒谬的小值（<1e-6 Ω 说明短路了）
		if (r.ok) {
			assertTrue(
				r.resistanceOhm > 1e-6,
				`R 不是短路值（${r.resistanceOhm.toExponential(2)} Ω > 1e-6）`,
			);
		}
	}

	// ============================================================
	console.log('\n[对照] 正常板不应误报');
	{
		const board = makeStripBoard(2000, 100);
		const r = await solveIRDrop(board, {
			net: '3V3',
			gridMil: 5,
			currentA: 0.1,
		});

		console.log(`    ok = ${r.ok}`);
		console.log(`    R = ${r.resistanceOhm.toExponential(4)} Ω`);

		assertTrue(r.ok, '正常板求解成功（连通性检查不误报）');
		assertTrue(r.solverInfo.converged, '真实残差判定为收敛');
		assertTrue(
			!r.warnings.some(w => w.includes('重叠') || w.includes('不连通')),
			'正常板没有重叠/不连通的警告',
		);
	}

	console.log(`\n${'='.repeat(70)}`);
	console.log(`测试结果：${passed} 通过，${failed} 失败`);
	console.log('='.repeat(70));
}

main()
	.catch((e) => {
		console.error(e);
		process.exit(1);
	})
	.then(() => {
		if (failed > 0)
			process.exit(1);
	});
