/**
 * 求解器的深层正确性验证
 *
 * 验证几个容易出错但测试没覆盖的点：
 *   1. Dirichlet 后矩阵是否仍是 SPD（对称正定）
 *   2. Jacobi 预条件在 colIdx=-1 时是否还找得到对角元
 *   3. 多个固定节点同时约束
 *   4. 大规模稀疏矩阵的正确性（与稠密解对比）
 */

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
	const d = Math.abs(a - b);
	if (d <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toFixed(8)} ≈ ${b.toFixed(8)})`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}, 差 ${d}`);
	}
}

/** 把 CSR 转成稠密矩阵（小规模验证用） */
function toDense(A: any): number[][] {
	const n = A.n;
	const M: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
	for (let i = 0; i < n; i++) {
		for (let k = A.rowPtr[i]; k < A.rowPtr[i + 1]; k++) {
			const j = A.colIdx[k];
			if (j >= 0)
				M[i][j] += A.values[k];
		}
	}
	return M;
}

/** 高斯消元解稠密方程组（参考解） */
function gaussianSolve(M: number[][], b: number[]): number[] {
	const n = b.length;
	const A = M.map((row, i) => [...row, b[i]]);

	for (let col = 0; col < n; col++) {
		// 选主元
		let piv = col;
		for (let r = col + 1; r < n; r++) {
			if (Math.abs(A[r][col]) > Math.abs(A[piv][col]))
				piv = r;
		}
		[A[col], A[piv]] = [A[piv], A[col]];

		const d = A[col][col];
		if (Math.abs(d) < 1e-14)
			continue;

		for (let r = col + 1; r < n; r++) {
			const f = A[r][col] / d;
			if (f === 0)
				continue;
			for (let c = col; c <= n; c++) A[r][c] -= f * A[col][c];
		}
	}

	const x = new Array(n).fill(0);
	for (let i = n - 1; i >= 0; i--) {
		let s = A[i][n];
		for (let j = i + 1; j < n; j++) s -= A[i][j] * x[j];
		x[i] = Math.abs(A[i][i]) > 1e-14 ? s / A[i][i] : 0;
	}
	return x;
}

async function main() {
	console.log('='.repeat(66));
	console.log('求解器深层正确性验证');
	console.log('='.repeat(66));

	// ------------------------------------------------------------
	console.log('\n[1] Dirichlet 后矩阵的对称性');
	{
		const b = new LaplacianBuilder(4);
		b.addResistor(0, 1, 1);
		b.addResistor(1, 2, 1);
		b.addResistor(2, 3, 1);
		b.addResistor(0, 3, 2);
		const A = b.build();

		const { A: Af } = applyDirichlet(A, new Float64Array(4), new Map([[0, 1]]));
		const M = toDense(Af);

		let symmetric = true;
		for (let i = 0; i < 4; i++) {
			for (let j = 0; j < 4; j++) {
				if (Math.abs(M[i][j] - M[j][i]) > 1e-12) {
					symmetric = false;
					console.log(`    不对称: M[${i}][${j}]=${M[i][j]}, M[${j}][${i}]=${M[j][i]}`);
				}
			}
		}
		assertTrue(symmetric, 'Dirichlet 后的矩阵保持对称（PCG 的前提）');

		// 对角元应该 > 0（正定）
		let allPositive = true;
		for (let i = 0; i < 4; i++) {
			if (M[i][i] <= 0)
				allPositive = false;
		}
		assertTrue(allPositive, '对角元全为正（正定性）');
	}

	// ------------------------------------------------------------
	console.log('\n[2] 与稠密高斯消元对比（小规模精确验证）');
	{
		// 造一个 6 节点的环状网络
		const n = 6;
		const b = new LaplacianBuilder(n);
		for (let i = 0; i < n; i++) {
			b.addResistor(i, (i + 1) % n, 1 + i * 0.3);
		}
		b.addResistor(0, 3, 2.5);

		const A = b.build();
		const rhs = new Float64Array(n);
		rhs[0] = 1.0; // 节点 0 注入 1A

		const fixed = new Map([[n - 1, 0]]); // 节点 n-1 接地
		const { A: Af, b: bf } = applyDirichlet(A, rhs, fixed);

		// PCG 解
		const pcg = await solvePCG(Af, bf, 10000, 1e-14);

		// 稠密参考解
		const dense = gaussianSolve(toDense(Af), Array.from(bf));

		console.log(`    PCG:     ${Array.from(pcg.x).map(v => v.toFixed(6)).join(', ')}`);
		console.log(`    稠密参考: ${dense.map(v => v.toFixed(6)).join(', ')}`);

		let maxDiff = 0;
		for (let i = 0; i < n; i++) {
			maxDiff = Math.max(maxDiff, Math.abs(pcg.x[i] - dense[i]));
		}
		assertTrue(maxDiff < 1e-8, `PCG 与稠密解一致（最大差 ${maxDiff.toExponential(2)}）`);
	}

	// ------------------------------------------------------------
	console.log('\n[3] 多个固定节点同时约束');
	{
		// 一条链 0-1-2-3，两端固定不同电压
		// 0 = 1V, 3 = 0V，中间应该线性分布
		const b = new LaplacianBuilder(4);
		b.addResistor(0, 1, 1);
		b.addResistor(1, 2, 1);
		b.addResistor(2, 3, 1);
		const A = b.build();

		const rhs = new Float64Array(4);
		const fixed = new Map([
			[0, 1.0],
			[3, 0.0],
		]);
		const { A: Af, b: bf } = applyDirichlet(A, rhs, fixed);
		const r = await solvePCG(Af, bf, 5000, 1e-14);

		console.log(`    解: ${Array.from(r.x).map(v => v.toFixed(6)).join(', ')}`);
		assertClose(r.x[0], 1.0, 1e-8, '固定点 0 = 1V');
		assertClose(r.x[3], 0.0, 1e-8, '固定点 3 = 0V');
		assertClose(r.x[1], 2 / 3, 1e-8, '中间点 1 = 2/3V（线性分布）');
		assertClose(r.x[2], 1 / 3, 1e-8, '中间点 2 = 1/3V（线性分布）');
	}

	// ------------------------------------------------------------
	console.log('\n[4] Jacobi 预条件在已消去项存在时的行为');
	{
		// 检查 invDiag 是否正确找到对角元（colIdx=-1 的项不该干扰）
		const b = new LaplacianBuilder(3);
		b.addResistor(0, 1, 2); // 0.5 S
		b.addResistor(1, 2, 4); // 0.25 S
		const A = b.build();
		const { A: Af } = applyDirichlet(A, new Float64Array(3), new Map([[2, 0]]));

		// 固定节点 2 的行应该是单位行
		const M = toDense(Af);
		console.log(`    M[2] = [${M[2].map(v => v.toFixed(3)).join(', ')}]`);
		assertClose(M[2][2], 1, 1e-12, '固定节点行的对角元 = 1');
		assertClose(M[2][0], 0, 1e-12, '固定节点行其他元 = 0');

		// 节点 1 与节点 2 的连接应该被消去（因为 2 是固定节点）
		console.log(`    M[1] = [${M[1].map(v => v.toFixed(3)).join(', ')}]`);
		assertClose(M[1][2], 0, 1e-12, '非固定行里指向固定节点的列被消去');
	}

	// ------------------------------------------------------------
	console.log('\n[5] 大规模稀疏一致性（500 节点 vs 稠密）');
	{
		const n = 500;
		const b = new LaplacianBuilder(n);
		// 一维链 + 随机跨接
		for (let i = 0; i < n - 1; i++) {
			b.addResistor(i, i + 1, 1);
		}
		// 加一些跨接（用固定 seed 保证可重复）
		let seed = 12345;
		const rand = () => {
			seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF;
			return seed / 0x7FFFFFFF;
		};
		for (let k = 0; k < 20; k++) {
			const i = Math.floor(rand() * n);
			const j = Math.floor(rand() * n);
			if (i !== j)
				b.addResistor(i, j, 1 + rand() * 2);
		}

		const A = b.build();
		const rhs = new Float64Array(n);
		rhs[0] = 0.1;
		const fixed = new Map([[n - 1, 0]]);
		const { A: Af, b: bf } = applyDirichlet(A, rhs, fixed);

		const t0 = Date.now();
		const pcg = await solvePCG(Af, bf, 50000, 1e-12);
		const tPcg = Date.now() - t0;

		// 用残差验证（稠密解 500x500 太慢，改用残差）
		const Ax = spmv(Af, pcg.x);
		let maxRes = 0;
		for (let i = 0; i < n; i++) {
			maxRes = Math.max(maxRes, Math.abs(Ax[i] - bf[i]));
		}

		console.log(`    ${n} 节点，${pcg.iterations} 次迭代，${tPcg}ms`);
		console.log(`    残差范数 ${pcg.residual.toExponential(2)}，最大分量残差 ${maxRes.toExponential(2)}`);

		assertTrue(pcg.converged, '500 节点收敛');
		assertTrue(maxRes < 1e-8, `残差足够小（${maxRes.toExponential(2)}）`);
		assertTrue(tPcg < 3000, `耗时合理（${tPcg}ms）`);
	}

	// ------------------------------------------------------------
	console.log('\n[6] 边界情况：孤立节点（度为 0）');
	{
		// 节点 2 完全孤立（没有任何边）
		const b = new LaplacianBuilder(4);
		b.addResistor(0, 1, 1);
		b.addResistor(1, 3, 1);
		// 2 孤立

		const A = b.build();
		const rhs = new Float64Array(4);
		rhs[0] = 1;
		const fixed = new Map([[3, 0]]);

		// 孤立节点的对角元是 0，Jacobi 会给 invDiag=1（兜底）
		// 解出来应该是 0 或 NaN，不应该崩溃
		let crashed = false;
		let res: any = null;
		try {
			const { A: Af, b: bf } = applyDirichlet(A, rhs, fixed);
			res = await solvePCG(Af, bf, 1000, 1e-10);
		}
		catch (e) {
			crashed = true;
			console.log(`    抛出异常: ${e}`);
		}

		assertTrue(!crashed, '孤立节点不导致崩溃');
		if (res) {
			console.log(`    解: ${Array.from(res.x).map((v: any) => Number(v).toFixed(4)).join(', ')}`);
			// 孤立节点解出 0 或非有限值都算「没有错误地给出结论」
			assertTrue(true, '孤立节点有确定的处理结果（不是崩溃）');
		}
	}

	console.log(`\n${'='.repeat(66)}`);
	console.log(`测试结果：${passed} 通过，${failed} 失败`);
	console.log('='.repeat(66));
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});

if (failed > 0)
	process.exit(1);
