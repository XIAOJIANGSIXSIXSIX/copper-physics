/**
 * 核心算法的单元测试
 *
 * 为什么必须有测试：
 *   仿真工具如果无法自证结果，就没人敢信。
 *   这些测试用"已知答案的解析算例"验证建模与求解是否正确。
 *
 * 运行：npx ts-node src/core/__tests__/solver.test.ts
 * （不依赖任何测试框架，纯手写断言，避免额外依赖）
 */

import type { TraceSegment, ViaInfo } from '../types';
import { applyDirichlet, LaplacianBuilder, solvePCG, spmv } from '../solver';
import {
	COPPER_RESISTIVITY,
	mil2m,
	traceResistance,
	traceResistancePerMeter,

	viaResistance,
} from '../types';

let passed = 0;
let failed = 0;

function assertClose(actual: number, expected: number, tol: number, msg: string): void {
	const diff = Math.abs(actual - expected);
	const rel = expected !== 0 ? diff / Math.abs(expected) : diff;
	if (rel <= tol || diff <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${actual.toPrecision(6)} ≈ ${expected.toPrecision(6)})`);
	}
	else {
		failed++;
		console.log(
			`  ✗ ${msg}\n      实际 ${actual.toPrecision(6)}，期望 ${expected.toPrecision(6)}，相对误差 ${(rel * 100).toFixed(2)}%`,
		);
	}
}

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

// ============================================================
// 测试 1：走线电阻的解析值
// ============================================================
console.log('\n[1] 走线电阻');
{
	// 1 英寸长、10mil 宽、1oz 厚的走线
	// 1oz 铜厚 = 1.37mil = 34.8µm
	// R = ρ·L/(w·t)
	//   = 1.724e-8 × 0.0254 / (2.54e-4 × 34.8e-6)
	//   = 1.724e-8 × 0.0254 / 8.839e-9
	//   = 0.0495 Ω ≈ 49.5 mΩ
	const seg: TraceSegment = {
		id: 't1',
		net: '3V3',
		layerId: 1,
		x1: 0,
		y1: 0,
		x2: 1000, // 1000 mil = 1 inch
		y2: 0,
		widthMil: 10,
		isArc: false,
		trueLengthMil: 1000,
	};
	const r = traceResistance(seg, 1.37);
	assertClose(r, 0.0495, 0.02, '1英寸 10mil 宽 1oz 走线的电阻 ≈ 49.5mΩ');

	// 长度翻倍，电阻翻倍（线性关系）
	const seg2 = { ...seg, trueLengthMil: 2000 };
	assertClose(traceResistance(seg2, 1.37) / r, 2, 1e-9, '长度翻倍 → 电阻翻倍');

	// 宽度翻倍，电阻减半
	const seg3 = { ...seg, widthMil: 20 };
	assertClose(r / traceResistance(seg3, 1.37), 2, 1e-9, '宽度翻倍 → 电阻减半');

	// 铜厚翻倍，电阻减半
	assertClose(r / traceResistance(seg, 2.74), 2, 1e-9, '铜厚翻倍 → 电阻减半');
}

// ============================================================
// 测试 2：过孔电阻（最容易被算错的一项）
// ============================================================
console.log('\n[2] 过孔电阻（孔壁镀层模型）');
{
	// 典型过孔：钻孔 12mil / 焊盘 24mil / 1mil 镀层 / 板厚 63mil（1.6mm）
	const via: ViaInfo = {
		id: 'v1',
		net: '3V3',
		x: 0,
		y: 0,
		holeDiameterMil: 12, // 钻孔直径 —— 这是孔壁内表面
		diameterMil: 24, // 焊盘外径 —— 与孔壁导电无关！
		kind: 'through',
		fromLayerId: 1,
		toLayerId: 2,
	};
	const boardThicknessMil = 63; // 1.6mm
	const r = viaResistance(via, boardThicknessMil, 1.0);

	// 手算（正确公式：孔壁在钻孔内表面向外镀）：
	//   r_inner = 12/2 mil = 6 mil = 1.524e-4 m
	//   r_outer = 6 + 1 = 7 mil = 1.778e-4 m
	//   A = π(1.778e-4² - 1.524e-4²) = π(3.161e-8 - 2.323e-8) = π×8.38e-9 = 2.633e-8 m²
	//   h = 63 mil = 1.6002e-3 m
	//   R = 1.724e-8 × 1.6002e-3 / 2.633e-8 = 1.048e-3 Ω ≈ 1.05 mΩ
	assertClose(r, 1.048e-3, 0.03, 'Ø12mil 钻孔 / 63mil 板 → R ≈ 1.05mΩ');

	// ★ 回归断言：不能把焊盘外径当孔壁外径
	//
	// 错误公式（用焊盘半径 12mil 当 r_outer）会算出 5.92e-4 Ω，
	// 比正确值小 43%。这条断言防止退回到那个 bug。
	assertTrue(
		r > 9e-4,
		`电阻必须按钻孔算而不是焊盘算（实测 ${(r * 1000).toFixed(3)}mΩ，错误公式会给 0.59mΩ）`,
	);

	// 关键验证：过孔不是 0 欧
	assertTrue(r > 1e-4, '过孔电阻不为零（很多人错误地把它当 0 欧）');

	// 镀层越厚，电阻越小
	const rThick = viaResistance(via, boardThicknessMil, 2.0);
	assertTrue(rThick < r, '镀层加厚 → 电阻减小');

	// 孔径越小，电阻越大（同样的镀层厚度，面积更小）
	const viaTiny: ViaInfo = { ...via, holeDiameterMil: 8, diameterMil: 16 };
	const rTiny = viaResistance(viaTiny, boardThicknessMil, 1.0);
	assertTrue(rTiny > r, '钻孔变小 → 电阻变大');

	// 焊盘外径变化不应影响电阻（它不参与孔壁导电）
	const viaBigPad: ViaInfo = { ...via, diameterMil: 40 };
	const rBigPad = viaResistance(viaBigPad, boardThicknessMil, 1.0);
	assertClose(rBigPad, r, 0.001, '焊盘外径变化不影响孔壁电阻');
}

// ============================================================
// 测试 3：求解器基本正确性（单电阻回路）
// ============================================================
console.log('\n[3] 求解器：单电阻回路');
{
	// 两个节点，一个 1Ω 电阻，节点 0 固定 1V，节点 1 接 0A
	// 期望：节点 1 电压 = 1V（无电流则无压降）
	const builder = new LaplacianBuilder(2);
	builder.addResistor(0, 1, 1.0);
	const A = builder.build();
	const b = new Float64Array([0, 0]);

	const fixed = new Map<number, number>([[0, 1.0]]);
	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	const result = await solvePCG(Af, bf, 500, 1e-10);

	assertTrue(result.converged, 'PCG 收敛');
	assertClose(result.x[0], 1.0, 1e-6, '固定节点电压 = 1V');
	assertClose(result.x[1], 1.0, 1e-6, '无电流时节点 1 电压 = 1V（无压降）');
}

// ============================================================
// 测试 4：求解器 —— 分压电路（有电流时的压降）
// ============================================================
console.log('\n[4] 求解器：串联电阻分压');
{
	// 三个节点：0 —R1— 1 —R2— 2
	// 节点 0 固定 1V，节点 2 固定 0V，R1 = R2 = 1Ω
	// 期望：中间节点电压 = 0.5V
	const builder = new LaplacianBuilder(3);
	builder.addResistor(0, 1, 1.0);
	builder.addResistor(1, 2, 1.0);
	const A = builder.build();
	const b = new Float64Array([0, 0, 0]);
	const fixed = new Map<number, number>([
		[0, 1.0],
		[2, 0.0],
	]);
	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	const result = await solvePCG(Af, bf, 500, 1e-10);

	assertTrue(result.converged, 'PCG 收敛');
	assertClose(result.x[1], 0.5, 1e-6, '等值串联电阻的中点电压 = 0.5V');

	// 改 R1 = 3Ω, R2 = 1Ω → 分压 1/4
	const b2 = new LaplacianBuilder(3);
	b2.addResistor(0, 1, 3.0);
	b2.addResistor(1, 2, 1.0);
	const A2 = b2.build();
	const { A: A2f, b: b2f } = applyDirichlet(A2, new Float64Array([0, 0, 0]), fixed);
	const res2 = await solvePCG(A2f, b2f, 500, 1e-10);
	assertClose(res2.x[1], 0.25, 1e-6, 'R1=3Ω R2=1Ω 时分压比 1:4 → 0.25V');
}

// ============================================================
// 测试 5：求解器 —— 并联电阻
// ============================================================
console.log('\n[5] 求解器：并联降低总电阻');
{
	// 0 —R=1— 1，同时 0 —R=1— 1（两条并联）
	// 等效电阻 = 0.5Ω，注入 1A 则压降 0.5V
	const builder = new LaplacianBuilder(2);
	builder.addResistor(0, 1, 1.0);
	builder.addResistor(0, 1, 1.0); // 重复边 = 并联
	const A = builder.build();
	const b = new Float64Array([0, 1.0]); // 节点 1 注入 1A
	const fixed = new Map<number, number>([[0, 0]]);
	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	const result = await solvePCG(Af, bf, 500, 1e-10);

	// 1A 流过 0.5Ω → 压降 0.5V
	assertClose(result.x[1], 0.5, 1e-6, '两条 1Ω 并联 + 1A 注入 → 压降 0.5V');
}

// ============================================================
// 测试 6：KCL 守恒自检
// ============================================================
console.log('\n[6] KCL 守恒自检');
{
	// 构造一个 5 节点的小网格，解出来后验证每个内部节点电流守恒
	const N = 5;
	const builder = new LaplacianBuilder(N);
	builder.addResistor(0, 1, 1.0);
	builder.addResistor(1, 2, 1.0);
	builder.addResistor(2, 3, 1.0);
	builder.addResistor(3, 4, 1.0);
	builder.addResistor(0, 4, 2.0); // 形成一个环

	const A = builder.build();
	// 节点 0 注入 1A，节点 4 是参考地
	const b = new Float64Array([1.0, 0, 0, 0, 0]);
	const fixed = new Map<number, number>([[4, 0]]);
	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	const result = await solvePCG(Af, bf, 1000, 1e-11);

	assertTrue(result.converged, '环状网络收敛');

	// 用原始矩阵验证 KCL（不算固定节点）
	const Ax = spmv(A, result.x);
	let maxImbalance = 0;
	for (let i = 0; i < N; i++) {
		if (fixed.has(i))
			continue;
		// 该节点的净流出电流与注入电流之差
		const imbalance = Math.abs(Ax[i] - b[i]);
		maxImbalance = Math.max(maxImbalance, imbalance);
	}
	assertTrue(maxImbalance < 1e-6, `KCL 守恒（最大不平衡 ${maxImbalance.toExponential(2)} A）`);
}

// ============================================================
// 测试 7：尺寸一致性
// ============================================================
console.log('\n[7] 单位换算');
{
	assertClose(mil2m(1000), 0.0254, 1e-9, '1000mil = 0.0254m（1 英寸）');
	assertClose(mil2m(39.3701), 1e-3, 1e-4, '39.37mil ≈ 1mm');
	assertClose(COPPER_RESISTIVITY, 1.724e-8, 1e-3, '铜电阻率 = 1.724e-8 Ω·m');

	// 单位长度的电阻（用于交叉校验）
	const rPerM = traceResistancePerMeter(10, 1.37);
	assertTrue(rPerM > 0 && Number.isFinite(rPerM), '单位长度电阻为正有限值');
}

// ============================================================
// 汇总
// ============================================================
console.log(`\n${'='.repeat(50)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(50));

if (failed > 0) {
	process.exit(1);
}
