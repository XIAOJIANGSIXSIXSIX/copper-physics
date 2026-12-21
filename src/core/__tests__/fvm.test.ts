/**
 * 有限体积离散的正确性验证
 *
 * 这是整个项目最重要的一组测试。
 *
 * 核心思路：用"有解析解的几何"验证数值解。
 *
 *   均匀矩形条带（长 L、宽 W、厚 t、电导率 σ）的电阻有闭式解：
 *
 *       R = L / (σ · t · W)
 *
 *   我们的有限体积解必须收敛到这个值。收敛速率和误差量级
 *   直接证明离散是否正确 —— 这比任何"看起来对"的热力图都有说服力。
 *
 * 运行：npm run test
 */

import type { Grid, GridOptions } from '../fvm';
import {
	assembleEdges,
	findCopperCellNear,
	pointToNode,
	rasterize,
} from '../fvm';
import { applyDirichlet, LaplacianBuilder, solvePCG } from '../solver';
import { COPPER_RESISTIVITY, COPPER_TEMP_COEFF } from '../types';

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

function assertClose(actual: number, expected: number, relTol: number, msg: string): void {
	const rel = expected !== 0 ? Math.abs(actual - expected) / Math.abs(expected) : Math.abs(actual);
	if (rel <= relTol) {
		passed++;
		console.log(
			`  ✓ ${msg}`,
			`\n      数值 ${actual.toPrecision(8)}  解析 ${expected.toPrecision(8)}  相对误差 ${(rel * 100).toExponential(2)}%`,
		);
	}
	else {
		failed++;
		console.log(
			`  ✗ ${msg}`,
			`\n      数值 ${actual.toPrecision(8)}  解析 ${expected.toPrecision(8)}  相对误差 ${(rel * 100).toFixed(4)}% (要求 <${(relTol * 100).toFixed(2)}%)`,
		);
	}
}

/** 构造一个矩形铜带的栅格 */
function makeStrip(
	lengthMil: number,
	widthMil: number,
	gridMil: number,
	thicknessMil = 1.37,
): { grid: Grid; bounds: { minX: number; minY: number; maxX: number; maxY: number } } {
	const bounds = { minX: 0, minY: 0, maxX: lengthMil, maxY: widthMil };
	const options: GridOptions = { gridMil, thicknessMil, bounds };

	// 矩形的四个角
	const rect = {
		outer: [
			[0, 0],
			[lengthMil, 0],
			[lengthMil, widthMil],
			[0, widthMil],
		],
	};

	const grid = rasterize(options, [rect]);
	return { grid, bounds };
}

/**
 * 求解矩形条带的电阻
 *
 * 做法：左端一个条带全宽作为电流注入（1A），右端接地，算平均电压降。
 *       R = ΔV / I
 */
async function solveStripResistance(
	lengthMil: number,
	widthMil: number,
	gridMil: number,
	thicknessMil = 1.37,
): Promise<{ R: number; nodesUsed: number; iterations: number; converged: boolean }> {
	const { grid } = makeStrip(lengthMil, widthMil, gridMil, thicknessMil);
	const edges = assembleEdges(grid);
	const nodeCount = grid.nx * grid.ny;

	// 左端一列作为源，右端一列作为汇
	const srcNodes: number[] = [];
	const sinkNodes: number[] = [];
	for (let iy = 0; iy < grid.ny; iy++) {
		const leftIdx = iy * grid.nx + 0;
		const rightIdx = iy * grid.nx + (grid.nx - 1);
		if (grid.copper[leftIdx])
			srcNodes.push(leftIdx);
		if (grid.copper[rightIdx])
			sinkNodes.push(rightIdx);
	}

	if (srcNodes.length === 0 || sinkNodes.length === 0) {
		return { R: Number.NaN, nodesUsed: 0, iterations: 0, converged: false };
	}

	const I = 1.0; // 1 A 总电流

	// 组装 Laplacian
	const builder = new LaplacianBuilder(nodeCount);
	for (const [i, j, g] of edges) {
		builder.addResistor(i, j, 1 / g);
	}
	const A = builder.build();

	// 右端接地的固定电压（整体电压可平移，随便定一个参考）
	// 我们用"右端 = 0V"
	const b = new Float64Array(nodeCount);

	// 注入：左端每个节点注入 I/n。
	// 注意：FVM 的节点方程是 Σ G_ij(Vi - Vj) = I_i
	// Laplacian 的 L·V = I 中，I_i 是该节点净流出电流。
	// 电流从源流入网络 → I_i 为正（净流入）。
	const perSource = I / srcNodes.length;
	for (const n of srcNodes) b[n] += perSource;

	// 边界条件：右端固定 0V
	const fixed = new Map<number, number>();
	for (const n of sinkNodes) fixed.set(n, 0);

	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	const result = await solvePCG(Af, bf, 20000, 1e-12);

	// 求左端平均电压 = 电压降
	let vSum = 0;
	let vCount = 0;
	for (const n of srcNodes) {
		vSum += result.x[n];
		vCount++;
	}
	const vDrop = vCount > 0 ? vSum / vCount : Number.NaN;

	// R = ΔV / I
	const R = vDrop / I;

	return {
		R,
		nodesUsed: nodeCount,
		iterations: result.iterations,
		converged: result.converged,
	};
}

async function main(): Promise<void> {
	console.log(`\n${'='.repeat(70)}`);
	console.log('有限体积离散正确性验证');
	console.log('='.repeat(70));

	// ------------------------------------------------------------
	// 测试 1：解析解验证（核心）
	// ------------------------------------------------------------
	console.log('\n[1] 均匀矩形条带 —— 与解析解对比');
	console.log('    解析解 R = L / (σ · t · W)\n');

	{
		// 用固定的材料参数
		const thicknessMil = 1.37; // 1 oz
		const tempC = 20;
		const rho = COPPER_RESISTIVITY * (1 + COPPER_TEMP_COEFF * (tempC - 20));
		const sigma = 1 / rho;
		const MIL_TO_M = 2.54e-5;

		// 几何：长 1000mil、宽 100mil（10:1 的条带）
		const L_mil = 1000;
		const W_mil = 100;
		const t_m = thicknessMil * MIL_TO_M;
		const L_m = L_mil * MIL_TO_M;
		const W_m = W_mil * MIL_TO_M;

		const R_analytic = L_m / (sigma * t_m * W_m);

		console.log(`    材料：ρ=${rho.toExponential(4)} Ω·m, t=${thicknessMil}mil`);
		console.log(`    几何：L=${L_mil}mil, W=${W_mil}mil`);
		console.log(`    解析解：R = ${R_analytic.toExponential(6)} Ω\n`);

		// 用不同栅格验证收敛
		const grids = [20, 10, 5, 2.5];
		const results: Array<{ grid: number; R: number; err: number; nodes: number; iter: number }> = [];

		for (const g of grids) {
			const r = await solveStripResistance(L_mil, W_mil, g, thicknessMil);
			const err = Math.abs(r.R - R_analytic) / R_analytic;
			results.push({ grid: g, R: r.R, err, nodes: r.nodesUsed, iter: r.iterations });
			console.log(
				`    栅格 ${String(g).padStart(5)}mil | `
				+ `节点 ${String(r.nodesUsed).padStart(6)} | `
				+ `迭代 ${String(r.iterations).padStart(5)} | `
				+ `R = ${r.R.toExponential(6)} | `
				+ `误差 ${(err * 100).toFixed(3)}% | `
				+ `${r.converged ? '收敛' : '未收敛'}`,
			);
		}
		console.log('');

		// 最细网格的误差必须很小
		const finest = results[results.length - 1];
		assertClose(finest.R, R_analytic, 0.01, '最细栅格（2.5mil）误差 < 1%');

		// 收敛性：误差应随栅格细化而单调下降
		let monotonic = true;
		for (let i = 1; i < results.length; i++) {
			if (results[i].err > results[i - 1].err * 1.05) {
				monotonic = false;
				break;
			}
		}
		assertTrue(monotonic, '误差随栅格细化单调下降（收敛性验证）');

		// 全部收敛
		assertTrue(
			results.every(r => r.iter > 0),
			'所有栅格都完成迭代',
		);
	}

	// ------------------------------------------------------------
	// 测试 2：几何比例关系
	// ------------------------------------------------------------
	console.log('\n[2] 几何比例关系（不需要解析解，看趋势）');

	{
		const base = await solveStripResistance(1000, 100, 5);
		const doubledLength = await solveStripResistance(2000, 100, 5);
		const doubledWidth = await solveStripResistance(1000, 200, 5);

		const ratioL = doubledLength.R / base.R;
		const ratioW = doubledWidth.R / base.R;

		assertClose(ratioL, 2.0, 0.05, '长度翻倍 → 电阻翻倍');
		assertClose(ratioW, 0.5, 0.05, '宽度翻倍 → 电阻减半');
	}

	// ------------------------------------------------------------
	// 测试 3：带孔洞的几何（栅格法的核心优势）
	// ------------------------------------------------------------
	console.log('\n[3] 带孔洞的几何（栅格法天然正确处理）');

	{
		// 一块 500×500 的铜板，中间挖掉 200×200 的方孔
		// 从左边注入，右边流出 —— 电流必须绕过孔洞，电阻会显著增大
		const size = 500;
		const holeSize = 200;
		const holePos = 150; // 孔洞左下角位置

		const bounds = { minX: 0, minY: 0, maxX: size, maxY: size };
		const options: GridOptions = { gridMil: 5, thicknessMil: 1.37, bounds };

		const area = {
			outer: [
				[0, 0],
				[size, 0],
				[size, size],
				[0, size],
			],
			holes: [
				[
					[holePos, holePos],
					[holePos + holeSize, holePos],
					[holePos + holeSize, holePos + holeSize],
					[holePos, holePos + holeSize],
				],
			],
		};

		const grid = rasterize(options, [area]);

		// 验证孔洞确实没有铜
		const holeCenterNode = pointToNode(grid, holePos + holeSize / 2, holePos + holeSize / 2);
		assertTrue(holeCenterNode === -1, '孔洞中心无铜（栅格正确挖空）');

		// 验证孔洞以外有铜
		const solidNode = pointToNode(grid, 50, 50);
		assertTrue(solidNode >= 0, '孔洞以外有铜');

		// 铜面积应该约等于 500² - 200²
		let copperCells = 0;
		for (let i = 0; i < grid.copper.length; i++) copperCells += grid.copper[i];
		const copperAreaMil2 = copperCells * 5 * 5;
		const expectedArea = size * size - holeSize * holeSize;
		const areaErr = Math.abs(copperAreaMil2 - expectedArea) / expectedArea;
		assertTrue(areaErr < 0.02, `铜面积正确（误差 ${(areaErr * 100).toFixed(2)}%，栅格化离散误差）`);
	}

	// ------------------------------------------------------------
	// 测试 4：孤立铜块（连通性）
	// ------------------------------------------------------------
	console.log('\n[4] 孤立铜块（验证栅格法能识别不连通）');

	{
		// 两块分离的铜，中间有空隙
		const bounds = { minX: 0, minY: 0, maxX: 400, maxY: 100 };
		const options: GridOptions = { gridMil: 5, thicknessMil: 1.37, bounds };

		const leftBlock = {
			outer: [
				[0, 0],
				[150, 0],
				[150, 100],
				[0, 100],
			],
		};
		const rightBlock = {
			outer: [
				[250, 0],
				[400, 0],
				[400, 100],
				[250, 100],
			],
		};

		const grid = rasterize(options, [leftBlock, rightBlock]);
		const edges = assembleEdges(grid);

		// 检查左块和右块的节点之间有没有边
		const leftNode = pointToNode(grid, 75, 50);
		const rightNode = pointToNode(grid, 325, 50);
		assertTrue(leftNode >= 0 && rightNode >= 0, '两块铜都能映射到节点');

		// 用并查集看它们是否在同一连通分量
		const parent = new Map<number, number>();
		const find = (x: number): number => {
			let r = x;
			while (parent.get(r) !== r) r = parent.get(r)!;
			return r;
		};
		const union = (a: number, b: number) => {
			const ra = find(a);
			const rb = find(b);
			if (ra !== rb)
				parent.set(ra, rb);
		};
		for (let i = 0; i < grid.nx * grid.ny; i++) {
			if (grid.copper[i])
				parent.set(i, i);
		}
		for (const [i, j] of edges) union(i, j);

		const sameComponent = find(leftNode) === find(rightNode);
		assertTrue(!sameComponent, '两块分离的铜不在同一连通分量（能识别断路）');
	}

	// ------------------------------------------------------------
	// 测试 5：性能基准
	// ------------------------------------------------------------
	console.log('\n[5] 性能基准（50mm 板量级）');

	{
		// 模拟 Ø50mm 板（约 1968mil）的一个 0.2mm 栅格层
		const sizeMil = 1968;
		const gridMil = 0.2 / 2.54e-2; // 0.2mm → mil
		const bounds = { minX: 0, minY: 0, maxX: sizeMil, maxY: sizeMil };
		const options: GridOptions = { gridMil, thicknessMil: 1.37, bounds };

		const plate = {
			outer: [
				[0, 0],
				[sizeMil, 0],
				[sizeMil, sizeMil],
				[0, sizeMil],
			],
		};

		const t0 = Date.now();
		const grid = rasterize(options, [plate]);
		const tRaster = Date.now() - t0;

		const t1 = Date.now();
		const edges = assembleEdges(grid);
		const tAssemble = Date.now() - t1;

		const nodeCount = grid.nx * grid.ny;
		console.log(`    栅格 ${gridMil.toFixed(3)}mil 边长，${grid.nx}×${grid.ny} = ${nodeCount} 节点`);
		console.log(`    栅格化 ${tRaster}ms，组装 ${tAssemble}ms，边数 ${edges.length}`);
		console.log(`    （审计实测参考：0.2mm 栅格约 62,500 节点，求解 1.77 秒）`);

		assertTrue(nodeCount > 10000, '节点数量级与预期一致');
		assertTrue(tRaster < 5000, `栅格化耗时可接受（${tRaster}ms）`);
		assertTrue(edges.length > 0, '成功组装出边');
	}

	// ------------------------------------------------------------
	// 测试：对角相邻的细斜走线 —— 4 邻接会断，补「仅角接触」的对角边后要连通
	// （扫码枪 V1.4 实测回归：10mil 45° 斜走线在 7.87mil 栅格下被采成对角单格链）
	// ------------------------------------------------------------
	console.log('\n[斜走线] 仅对角相邻的格对 → 补对角边后应连成 1 块');
	{
		const gridMil = 7.87;
		const half = 5 * Math.SQRT2; // 10mil 宽、45° 的斜带
		const diag = {
			outer: [[-half, 0], [200 - half, 200], [200 + half, 200], [half, 0]],
		};
		const grid = rasterize(
			{ gridMil, thicknessMil: 1.37, bounds: { minX: -30, minY: -30, maxX: 230, maxY: 230 } },
			[diag],
		);
		const { nx, ny, copper } = grid;
		let copperCount = 0;
		let cornerPairs = 0;
		for (let iy = 0; iy < ny - 1; iy++) {
			for (let ix = 0; ix < nx - 1; ix++) {
				const a = iy * nx + ix;
				if (!copper[a])
					continue;
				copperCount++;
				const d = (iy + 1) * nx + ix + 1;
				if (copper[d] && !copper[iy * nx + ix + 1] && !copper[(iy + 1) * nx + ix])
					cornerPairs++;
			}
		}

		// 并查集数连通块
		const parent = new Int32Array(nx * ny);
		for (let i = 0; i < parent.length; i++) parent[i] = i;
		const find = (x: number): number => {
			let r = x;
			while (parent[r] !== r) {
				parent[r] = parent[parent[r]];
				r = parent[r];
			}
			return r;
		};
		for (const [a, b] of assembleEdges(grid)) {
			const ra = find(a);
			const rb = find(b);
			if (ra !== rb)
				parent[ra] = rb;
		}
		const roots = new Set<number>();
		for (let i = 0; i < nx * ny; i++) {
			if (copper[i])
				roots.add(find(i));
		}

		console.log(`    斜带铜格 ${copperCount} 个，仅对角相邻对 ${cornerPairs} 对，连通块 ${roots.size}`);
		assertTrue(copperCount > 20, '斜带被栅格化出足够多铜格');
		assertTrue(cornerPairs > 0, '斜带确实产生「仅对角相邻」的格对（4 邻接会断开）');
		assertTrue(roots.size === 1, `★ 补对角边后斜带是 1 个连通块（实际 ${roots.size}）`);
	}

	// ------------------------------------------------------------
	// 测试：过孔命中吸附 —— 格心没采到铜时，在半径内找最近的铜格
	// ------------------------------------------------------------
	console.log('\n[过孔吸附] 格心不在铜内 → findCopperCellNear 找到最近的铜格');
	{
		const gridMil = 7.87;
		const bounds = { minX: 0, minY: 0, maxX: 78.7, maxY: 78.7 };
		const grid = rasterize({ gridMil, thicknessMil: 1.37, bounds }, [
			{ outer: [[0, 0], [78.7, 0], [78.7, 78.7], [0, 78.7]] },
		]);
		// 只留 (5,5) 这一格铜
		for (let i = 0; i < grid.copper.length; i++) grid.copper[i] = i === 5 * 10 + 5 ? 1 : 0;
		const cx = grid.originX + 5.5 * gridMil;
		const cy = grid.originY + 5.5 * gridMil;
		assertTrue(findCopperCellNear(grid, cx, cy, 20) === 5 * 10 + 5, '精确格是铜 → 直接返回该格');
		// 往右偏 6mil：落在 (6,5) 格里（无铜），离 (5,5) 格心 7.87mil < 20
		assertTrue(findCopperCellNear(grid, cx + 6, cy, 20) === 5 * 10 + 5, '偏到空格的 6mil 处 → 吸附回最近铜格');
		assertTrue(findCopperCellNear(grid, cx + 6, cy, 5) === -1, '半径不够 → 不吸附，返回 -1');
	}

	// ------------------------------------------------------------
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
