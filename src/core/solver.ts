/**
 * 稀疏线性方程组求解器 —— 电阻网络的节点电压求解
 *
 * 为什么自己写：
 *   sys_Math 只提供 2D 多边形布尔运算，没有矩阵求解器。
 *   要解 IR Drop 必须自己实现。
 *
 * 为什么用预条件共轭梯度（PCG）而不是直接法：
 *   电阻网络的 Laplacian 矩阵是对称正定的稀疏矩阵，
 *   直接法（LU/Cholesky）会产生大量填充（fill-in），内存爆炸。
 *   PCG 只需矩阵-向量乘，内存 O(nnz)，迭代次数可控。
 *
 * 规模预估（Ø50mm 六层板，20mil 栅格）：
 *   每层约 50×50 = 2500 格，6 层 ≈ 15000 节点
 *   PCG 通常 100~300 次迭代收敛
 */

/** 稀疏矩阵（CSR 格式） */
export interface CSRMatrix {
	/** 行指针，长度 n+1 */
	rowPtr: Int32Array;
	/** 列索引 */
	colIdx: Int32Array;
	/** 数值 */
	values: Float64Array;
	/** 矩阵维度 */
	n: number;
}

/**
 * 三对角/稀疏组装器：从边列表构建 CSR 矩阵
 *
 * 构造的是图的 Laplacian（用于解节点电压）：
 *   L[i][i] = Σ 1/R_ij   （与该节点相连的所有电导之和）
 *   L[i][j] = -1/R_ij    （相邻节点）
 *
 * 解 L·V = I 得到各节点电压。
 */
export class LaplacianBuilder {
	private edges: Array<[number, number, number]> = []; // [i, j, conductance]
	private n: number;

	constructor(nodeCount: number) {
		this.n = nodeCount;
	}

	/**
	 * 加一条边
	 * @param i 节点 i
	 * @param j 节点 j
	 * @param resistance 电阻（Ω），内部转成电导
	 */
	addResistor(i: number, j: number, resistance: number): void {
		if (i === j || !Number.isFinite(resistance) || resistance <= 0)
			return;
		const g = 1 / resistance;
		this.edges.push([i, j, g]);
	}

	/** 构建 CSR 格式的 Laplacian */
	build(): CSRMatrix {
		const n = this.n;
		// 先统计每行的非零元个数
		const deg = new Int32Array(n);
		for (const [i, j] of this.edges) {
			deg[i]++;
			deg[j]++;
		}
		// 每行 = 对角元(1) + 该行连接的非对角元
		const rowPtr = new Int32Array(n + 1);
		for (let i = 0; i < n; i++) {
			rowPtr[i + 1] = rowPtr[i] + deg[i] + 1;
		}
		const nnz = rowPtr[n];
		const colIdx = new Int32Array(nnz);
		const values = new Float64Array(nnz);

		// 游标：对角元固定放在每行第一个位置
		const cursor = new Int32Array(n);
		for (let i = 0; i < n; i++) {
			cursor[i] = rowPtr[i] + 1; // 跳过对角元位置
			colIdx[rowPtr[i]] = i;
			values[rowPtr[i]] = 0; // 对角元先清零，下面累加
		}

		// 遍历边，累加到对应位置（对角元与左下/右上）
		for (const [i, j, g] of this.edges) {
			// 对角元累加
			values[rowPtr[i]] += g;
			values[rowPtr[j]] += g;

			// 非对角元：i 行的 j 列
			let pos = cursor[i]++;
			colIdx[pos] = j;
			values[pos] = -g;

			// 非对角元：j 行的 i 列
			pos = cursor[j]++;
			colIdx[pos] = i;
			values[pos] = -g;
		}

		return { rowPtr, colIdx, values, n };
	}
}

/** 稀疏矩阵 × 向量（跳过已消去项，colIdx < 0） */
export function spmv(A: CSRMatrix, x: Float64Array, out?: Float64Array): Float64Array {
	const y = out ?? new Float64Array(A.n);
	for (let i = 0; i < A.n; i++) {
		let sum = 0;
		const start = A.rowPtr[i];
		const end = A.rowPtr[i + 1];
		for (let k = start; k < end; k++) {
			const j = A.colIdx[k];
			if (j >= 0)
				sum += A.values[k] * x[j];
		}
		y[i] = sum;
	}
	return y;
}

/** 向量点积 */
function dot(a: Float64Array, b: Float64Array, n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) s += a[i] * b[i];
	return s;
}

/** 结果状态 */
export interface SolveResult {
	/** 解向量（节点电压） */
	x: Float64Array;
	/** 迭代次数 */
	iterations: number;
	/** 最终残差（PCG 递推残差，可能不可靠） */
	residual: number;
	/**
	 * 真实残差 ‖b - A·x‖ / ‖b‖
	 *
	 * ★ 这是唯一可信的收敛判据。
	 *
	 * PCG 的递推残差 r 在非正定 / 病态系统上会与真实残差脱钩 ——
	 * 实测在源汇不连通的断板上，递推残差报 9.99e-11（看起来完美收敛），
	 * 而真实残差是 16.77，相差 1.68e11 倍。
	 *
	 * 所以求解结束后必须重算一次真实残差，用它判断是否真的收敛。
	 */
	trueResidual: number;
	/** 是否收敛（以真实残差为准） */
	converged: boolean;
}

/**
 * 预条件共轭梯度法（PCG），Jacobi 预条件
 *
 * 求解 A·x = b，其中 A 是对称正定的 Laplacian。
 *
 * @param A 系数矩阵
 * @param b 右端项（电流注入向量）
 * @param maxIter 最大迭代次数
 * @param tol 收敛容差（相对残差）
 * @param onProgress 每若干次迭代回调一次，用于让出主线程
 */
export async function solvePCG(
	A: CSRMatrix,
	b: Float64Array,
	maxIter = 2000,
	tol = 1e-8,
	onProgress?: (iter: number, residual: number) => Promise<void>,
): Promise<SolveResult> {
	const n = A.n;
	const x = new Float64Array(n);
	const r = new Float64Array(b); // 初始残差 = b - A·0 = b
	const z = new Float64Array(n);
	const p = new Float64Array(n);
	const Ap = new Float64Array(n);

	// Jacobi 预条件：M = diag(A)
	const invDiag = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		let diag = 0;
		const start = A.rowPtr[i];
		const end = A.rowPtr[i + 1];
		for (let k = start; k < end; k++) {
			if (A.colIdx[k] === i)
				diag += A.values[k];
		}
		invDiag[i] = diag !== 0 ? 1 / diag : 1;
	}
	const bNorm = Math.sqrt(dot(b, b, n)) || 1;

	// z = M^-1 r
	for (let i = 0; i < n; i++) z[i] = invDiag[i] * r[i];
	p.set(z);
	let rz = dot(r, z, n);

	let iter = 0;
	let residual = Math.sqrt(dot(r, r, n)) / bNorm;
	const yieldEvery = 50;

	while (iter < maxIter && residual > tol) {
		spmv(A, p, Ap);
		const pAp = dot(p, Ap, n);
		if (pAp === 0)
			break;

		const alpha = rz / pAp;
		for (let i = 0; i < n; i++) {
			x[i] += alpha * p[i];
			r[i] -= alpha * Ap[i];
		}

		for (let i = 0; i < n; i++) z[i] = invDiag[i] * r[i];
		const rzNew = dot(r, z, n);
		const beta = rzNew / rz;
		for (let i = 0; i < n; i++) p[i] = z[i] + beta * p[i];
		rz = rzNew;

		iter++;
		residual = Math.sqrt(dot(r, r, n)) / bNorm;

		// 定期让出主线程，避免编辑器界面卡死
		if (onProgress && iter % yieldEvery === 0) {
			await onProgress(iter, residual);
		}
	}

	// ---- 重算真实残差 ----
	//
	// PCG 的递推残差在病态系统上不可信（实测可差 1e11 倍）。
	// 这里用真实的 b - A·x 算一次，作为收敛判据。
	const trueResidual = computeTrueResidual(A, b, x, n);

	return {
		x,
		iterations: iter,
		residual,
		trueResidual,
		// ★ 以真实残差为准，不是递推残差
		converged: trueResidual <= Math.max(tol, 1e-8),
	};
}

/**
 * 计算真实残差 ‖b - A·x‖ / ‖b‖
 *
 * 注意 b 的范数要加下限保护：如果 b 全为 0（无注入），
 * 分母为 0 会让比值变成 NaN。
 */
function computeTrueResidual(
	A: CSRMatrix,
	b: Float64Array,
	x: Float64Array,
	n: number,
): number {
	const Ax = new Float64Array(n);
	spmv(A, x, Ax);

	let diffNorm2 = 0;
	let bNorm2 = 0;
	for (let i = 0; i < n; i++) {
		const d = b[i] - Ax[i];
		diffNorm2 += d * d;
		bNorm2 += b[i] * b[i];
	}

	const bNorm = Math.sqrt(bNorm2);
	// b 全零时（无注入电流）用 A·x 的范数归一，避免 0/0
	if (bNorm < 1e-30) {
		let axNorm2 = 0;
		for (let i = 0; i < n; i++) axNorm2 += Ax[i] * Ax[i];
		const axNorm = Math.sqrt(axNorm2);
		return axNorm < 1e-30 ? 0 : Math.sqrt(diffNorm2) / axNorm;
	}

	return Math.sqrt(diffNorm2) / bNorm;
}

/**
 * 把指定节点的电压固定住（Dirichlet 边界条件）
 *
 * 电阻网络必须至少有一个参考节点，否则矩阵奇异（解不唯一）。
 *
 * 做法（对称消元）：
 *   对每个固定节点 f（电压 vf）：
 *     1. 把 f 行改成单位行：[0,...,0,1,0,...,0]，b[f] = vf
 *     2. 对每一行 i ≠ f，若 i 行有列 f 的非零元 a：
 *          b[i] -= a * vf   （把已知量移到右端项）
 *          该元置 0        （从矩阵中消去）
 *
 * 前提：CSR 中每行的对角元固定在第一个位置（由 LaplacianBuilder.build 保证）。
 */
export function applyDirichlet(
	A: CSRMatrix,
	b: Float64Array,
	fixedNodes: Map<number, number>,
): { A: CSRMatrix; b: Float64Array } {
	const n = A.n;
	const bNew = new Float64Array(b);
	const rowPtr = new Int32Array(A.rowPtr);
	const colIdx = new Int32Array(A.colIdx);
	const values = new Float64Array(A.values);

	const fixed = new Set(fixedNodes.keys());

	// 第一步：固定节点所在行改成单位行
	for (const [node, voltage] of fixedNodes) {
		const start = rowPtr[node];
		const end = rowPtr[node + 1];
		// 该行所有元清零
		for (let k = start; k < end; k++) {
			colIdx[k] = -1; // 标记为已消去
			values[k] = 0;
		}
		// 第一个位置是对角元，设为 1
		colIdx[start] = node;
		values[start] = 1;
		bNew[node] = voltage;
	}

	// 第二步：其他行里，消去指向固定节点的列，把贡献移到右端项
	for (let i = 0; i < n; i++) {
		if (fixed.has(i))
			continue;
		const start = rowPtr[i];
		const end = rowPtr[i + 1];
		for (let k = start; k < end; k++) {
			const j = colIdx[k];
			if (j >= 0 && fixed.has(j)) {
				const vj = fixedNodes.get(j)!;
				bNew[i] -= values[k] * vj;
				values[k] = 0;
				colIdx[k] = -1; // 已消去
			}
		}
	}

	return { A: { rowPtr, colIdx, values, n }, b: bNew };
}
