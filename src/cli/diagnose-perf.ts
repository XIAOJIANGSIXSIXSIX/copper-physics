/**
 * 诊断：为什么 IR Drop 在扩展环境里慢
 *
 * CLI 里 1.7 秒，扩展里超过 240 秒。
 * 逐步测量各阶段耗时，找出瓶颈。
 */

import { captureBoard } from '../core/snapshot';
import { rasterize, assembleEdges } from '../core/fvm';
import { extractCopperPolygons, polygonsBounds } from '../core/copper-extract';
import { LaplacianBuilder, solvePCG, applyDirichlet } from '../core/solver';
import { nodesInRect, nearestCopperNodes } from '../core/fvm';
import type { BoardSnapshot } from '../core/types';

export async function diagnose() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpVerifyBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpVerifyBoard = board;
	}

	const marks: Array<{ step: string; ms: number; info?: string }> = [];
	const mark = (step: string, t0: number, info?: string) => {
		marks.push({ step, ms: Date.now() - t0, info });
	};

	// ---- 1. 提取铜几何 ----
	let t = Date.now();
	const warnings: string[] = [];
	const polys = extractCopperPolygons(board, '3V3', 16, warnings);
	mark('extractCopperPolygons', t, `${polys.length} 个多边形`);

	if (polys.length === 0) {
		return { error: '没有铜几何', marks };
	}

	// ---- 2. 包围盒 ----
	t = Date.now();
	const bounds = polygonsBounds(polys);
	mark('polygonsBounds', t, JSON.stringify(bounds));

	if (!bounds) {
		return { error: '包围盒失败', marks };
	}

	// ---- 3. 栅格化 ----
	const gridMil = 7.87;
	const margin = gridMil * 2;
	t = Date.now();
	const grid = rasterize(
		{
			gridMil,
			thicknessMil: 1.37,
			bounds: {
				minX: bounds.minX - margin,
				minY: bounds.minY - margin,
				maxX: bounds.maxX + margin,
				maxY: bounds.maxY + margin,
			},
		},
		polys,
	);
	let copperCount = 0;
	for (let i = 0; i < grid.copper.length; i++) copperCount += grid.copper[i];
	mark('rasterize', t, `${grid.nx}x${grid.ny}=${grid.nx * grid.ny} 节点，铜 ${copperCount}`);

	// ---- 4. 组装边 ----
	t = Date.now();
	const edges = assembleEdges(grid);
	mark('assembleEdges', t, `${edges.length} 条边`);

	// ---- 5. 组装 Laplacian ----
	t = Date.now();
	const nodeCount = grid.nx * grid.ny;
	const builder = new LaplacianBuilder(nodeCount);
	for (const [i, j, gv] of edges) {
		builder.addResistor(i, j, 1 / gv);
	}
	const A = builder.build();
	mark('buildLaplacian', t, `nnz=${A.values.length}`);

	// ---- 6. 边界条件 ----
	t = Date.now();
	const srcNodes = nodesInRect(grid, 1370, 202, 39, 35);
	const sinkNodes = nodesInRect(grid, 478, 1341, 43.3, 23.6);
	mark('findEndpoints', t, `源 ${srcNodes.length} 节点 / 汇 ${sinkNodes.length} 节点`);

	if (srcNodes.length === 0 || sinkNodes.length === 0) {
		return { error: '端点映射失败', marks, srcNodes: srcNodes.length, sinkNodes: sinkNodes.length };
	}

	const b = new Float64Array(nodeCount);
	const perSource = 0.354 / srcNodes.length;
	for (const n of srcNodes) b[n] += perSource;

	const fixed = new Map<number, number>();
	for (const n of sinkNodes) fixed.set(n, 0);

	t = Date.now();
	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	mark('applyDirichlet', t);

	// ---- 7. PCG（关键：测每次迭代耗时）----
	t = Date.now();
	let iterCount = 0;
	const result = await solvePCG(Af, bf, 5000, 1e-10, async (iter, residual) => {
		iterCount = iter;
		// 故意不 await 任何东西，纯测 PCG 本身
	});
	mark('solvePCG(5000上限)', t, `迭代 ${result.iterations}，收敛 ${result.converged}，残差 ${result.residual.toExponential(2)}`);

	return {
		ok: true,
		marks,
		gridInfo: { nx: grid.nx, ny: grid.ny, nodeCount, copperCount },
		edges: edges.length,
		nnz: A.values.length,
		solver: {
			iterations: result.iterations,
			converged: result.converged,
			residual: result.residual,
			trueResidual: result.trueResidual,
		},
		// 关键指标：每次迭代多少毫秒
		msPerIteration:
			result.iterations > 0
				? Math.round((marks.find((m) => m.step.startsWith('solvePCG'))!.ms / result.iterations) * 1000) / 1000
				: null,
	};
}
