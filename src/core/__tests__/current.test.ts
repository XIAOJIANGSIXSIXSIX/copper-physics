/**
 * 电流密度场测试
 *
 * 验证：
 *  1. 点到多边形距离计算正确
 *  2. 局部宽度估算正确
 *  3. 电流密度 J = I/(w·t) 计算正确
 *  4. 窄颈能被识别出来
 *  5. 对数归一化合理
 *  6. IPC-2152 温升公式
 */

import type { SimplePolygon } from '../geometry';
import {
	computeCurrentDensity,
	distanceToPolygonEdge,
	estimateTemperatureRise,
	localWidth,
	normalizeDensityField,
} from '../current';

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
	const d = Math.abs(a - b);
	if (d <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toFixed(4)} ≈ ${b.toFixed(4)})`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a.toFixed(4)}, 期望 ${b.toFixed(4)}, 差 ${d.toFixed(4)}`);
	}
}

console.log(`\n${'='.repeat(66)}`);
console.log('电流密度场验证');
console.log('='.repeat(66));

// ------------------------------------------------------------
console.log('\n[1] 点到多边形边界距离');
{
	// 100x100 的正方形
	const sq = [
		[0, 0],
		[100, 0],
		[100, 100],
		[0, 100],
	];

	// 中心点到四边距离都是 50
	assertClose(distanceToPolygonEdge(50, 50, sq), 50, 0.01, '中心到边界 = 50');
	// 靠近左边缘
	assertClose(distanceToPolygonEdge(10, 50, sq), 10, 0.01, 'x=10 处到边界 = 10');
	// 角点 (5,5)：到最近边（左边或下边）的距离是 5，不是对角线
	assertClose(distanceToPolygonEdge(5, 5, sq), 5, 0.01, '角点到最近边 = 5（不是对角线）');
	// 边界上
	assertClose(distanceToPolygonEdge(0, 50, sq), 0, 0.01, '边界上的点距离 = 0');
}

// ------------------------------------------------------------
console.log('\n[2] 局部宽度估算');
{
	// 一条 20mil 宽的走线（矩形）
	const trace: SimplePolygon = {
		outer: [
			[0, 40],
			[200, 40],
			[200, 60],
			[0, 60],
		],
		holes: [],
	};

	// 走线中心线 y=50，宽度应该是 20
	// 注意：单点扫描用 1mil 步长，边界判定有 ±1 格的离散误差，
	// 所以允许 1.5mil 容差。批量计算走 computeWidthField（按行扫描），更准。
	const wCenter = localWidth(100, 50, [trace]);
	console.log(`    中心线处宽度 = ${wCenter.toFixed(2)}mil（期望 20，允许 ±1.5 离散误差）`);
	assertClose(wCenter, 20, 1.5, '走线中心宽度 ≈ 20mil（离散误差内）');

	// 用更小步长应该更准
	const wCenterFine = localWidth(100, 50, [trace], 0.25);
	console.log(`    步长 0.25mil 时 = ${wCenterFine.toFixed(2)}mil`);
	assertClose(wCenterFine, 20, 0.6, '缩小步长后精度提升');

	// 靠近边缘，宽度会变小（保守低估，是安全方向）
	const wEdge = localWidth(100, 42, [trace]);
	console.log(`    靠近边缘处宽度 = ${wEdge.toFixed(2)}mil（< 20，保守）`);
	assertTrue(wEdge < 20, '靠近边缘处宽度被低估（保守方向）');

	// 铜外无宽度
	const wOut = localWidth(100, 100, [trace]);
	assertClose(wOut, 0, 0.01, '铜外部宽度 = 0');
}

// ------------------------------------------------------------
console.log('\n[3] 电流密度计算');
{
	// 100mil 宽、1oz 厚（1.37mil）的铜带，通 1A
	// J = I / (w·t)
	//   w = 100mil = 2.54mm
	//   t = 1.37mil = 0.0348mm
	//   A = 2.54 × 0.0348 = 0.0884 mm²
	//   J = 1 / 0.0884 = 11.3 A/mm²
	const strip: SimplePolygon = {
		outer: [
			[0, 0],
			[500, 0],
			[500, 100],
			[0, 100],
		],
		holes: [],
	};

	const r = computeCurrentDensity([strip], {
		currentA: 1.0,
		thicknessMil: 1.37,
		gridMil: 5,
		bounds: { minX: 0, minY: 0, maxX: 500, maxY: 100 },
		maxDensityAmm2: 100,
	});

	const wMM = 100 * 0.0254;
	const tMM = 1.37 * 0.0254;
	const expectedJ = 1.0 / (wMM * tMM);

	console.log(`    铜带 100mil × 1.37mil，1A`);
	console.log(`    理论 J = ${expectedJ.toFixed(2)} A/mm²`);
	console.log(`    实测 maxDensity = ${r.maxDensity.toFixed(2)} A/mm²`);
	console.log(`    最小宽度 = ${r.minWidthMil.toFixed(1)}mil`);

	assertTrue(r.maxDensity > 0, '算出正的电流密度');
	// 最窄处在边缘（宽度被低估），所以 maxDensity 会比理论大
	assertTrue(
		r.maxDensity >= expectedJ,
		'最大密度不低于中心理论值（边缘宽度被低估）',
	);
	assertTrue(r.hotspotCount === 0, '100 A/mm² 阈值下无热点');
}

// ------------------------------------------------------------
console.log('\n[4] 窄颈识别');
{
	// 哑铃形：两端宽 100mil，中间窄到 10mil
	const dumbbell: SimplePolygon = {
		outer: [
			[0, 0],
			[100, 0],
			[100, 45],
			[200, 45],
			[200, 0],
			[300, 0],
			[300, 100],
			[200, 100],
			[200, 55],
			[100, 55],
			[100, 100],
			[0, 100],
		],
		holes: [],
	};

	const r = computeCurrentDensity([dumbbell], {
		currentA: 2.0, // 2A
		thicknessMil: 1.37,
		gridMil: 2,
		bounds: { minX: 0, minY: 0, maxX: 300, maxY: 100 },
		maxDensityAmm2: 50, // 较低阈值，窄颈会超
	});

	console.log(`    哑铃形：两端 100mil 宽，中间 10mil 宽`);
	console.log(`    2A 电流，阈值 50 A/mm²`);
	console.log(`    最大密度 = ${r.maxDensity.toFixed(1)} A/mm²`);
	console.log(`    最小宽度 = ${r.minWidthMil.toFixed(1)}mil`);
	console.log(`    热点数 = ${r.hotspotCount}`);

	assertTrue(r.maxDensityAt !== null, '找到最大密度位置');
	if (r.maxDensityAt) {
		// 窄颈在 x=150 附近（100 到 200 之间）
		const inNeck = r.maxDensityAt.x > 95 && r.maxDensityAt.x < 205;
		console.log(`    最大密度位置 x=${r.maxDensityAt.x.toFixed(1)}`);
		assertTrue(inNeck, '最大密度出现在窄颈处');
	}

	assertTrue(r.hotspotCount > 0, '识别出热点');
	assertTrue(r.hotspots.length > 0, '热点列表非空');
	if (r.hotspots.length > 0) {
		console.log(`    最热热点：${r.hotspots[0].density.toFixed(1)} A/mm² @ x=${r.hotspots[0].x.toFixed(1)}`);
	}
}

// ------------------------------------------------------------
console.log('\n[5] 对数归一化');
{
	const strip: SimplePolygon = {
		outer: [
			[0, 0],
			[200, 0],
			[200, 20],
			[0, 20],
		],
		holes: [],
	};

	const r = computeCurrentDensity([strip], {
		currentA: 0.5,
		thicknessMil: 1.37,
		gridMil: 2,
		bounds: { minX: 0, minY: 0, maxX: 200, maxY: 20 },
	});

	const norm = normalizeDensityField(r);

	assertTrue(norm.length === r.nx * r.ny, '归一化数组长度正确');

	// 检查无铜区域是 255
	let hasNoCopper = false;
	for (let i = 0; i < norm.length; i++) {
		if (norm[i] === 255) {
			hasNoCopper = true;
			break;
		}
	}
	console.log(`    是否有无铜标记(255): ${hasNoCopper}`);

	// 有铜区域范围检查
	let minN = 255;
	let maxN = 0;
	for (let i = 0; i < norm.length; i++) {
		if (norm[i] === 255)
			continue;
		if (norm[i] < minN)
			minN = norm[i];
		if (norm[i] > maxN)
			maxN = norm[i];
	}
	console.log(`    有铜区域归一化范围 [${minN}, ${maxN}]`);
	assertTrue(maxN === 254, '最大归一化值为 254');
	assertTrue(minN >= 0, '最小归一化值 >= 0');
}

// ------------------------------------------------------------
console.log('\n[6] IPC-2152 温升估算');
{
	// 10mil 宽、1oz 厚的外层走线，通 1A
	// A = 10 × 1.37 = 13.7 mil²
	// ΔT = (1 / (0.048 × 13.7^0.725))^(1/0.44)
	const dT = estimateTemperatureRise(1.0, 10, 1.37, false);
	console.log(`    10mil × 1.37mil 外层，1A → ΔT = ${dT.toFixed(1)}°C`);

	// 这个量级应该合理（几度到几十度）
	assertTrue(dT > 1 && dT < 100, '温升在合理范围（1~100°C）');

	// 更宽的线应该温升更低
	const dT2 = estimateTemperatureRise(1.0, 20, 1.37, false);
	console.log(`    20mil 宽同样电流 → ΔT = ${dT2.toFixed(1)}°C`);
	assertTrue(dT2 < dT, '加宽走线 → 温升降低');

	// 内层散热差，同样条件下温升更高
	const dTInner = estimateTemperatureRise(1.0, 10, 1.37, true);
	console.log(`    10mil 内层同样电流 → ΔT = ${dTInner.toFixed(1)}°C`);
	assertTrue(dTInner > dT, '内层温升高于外层（散热差）');
}

// ------------------------------------------------------------
console.log('\n[7] 性能（50mm 板量级）');
{
	// 模拟一块大铺铜
	const plate: SimplePolygon = {
		outer: [
			[0, 0],
			[1968, 0],
			[1968, 1968],
			[0, 1968],
		],
		holes: [],
	};

	const t0 = Date.now();
	const r = computeCurrentDensity([plate], {
		currentA: 0.5,
		thicknessMil: 1.37,
		gridMil: 7.87, // 0.2mm
		bounds: { minX: 0, minY: 0, maxX: 1968, maxY: 1968 },
	});
	const elapsed = Date.now() - t0;

	console.log(`    栅格 ${r.nx}×${r.ny} = ${r.nx * r.ny} 节点`);
	console.log(`    耗时 ${elapsed}ms`);
	console.log(`    最大密度 ${r.maxDensity.toFixed(2)} A/mm²`);

	// 审计实测参考：distanceToPoint 5.7µs/次 × 62500 = 356ms
	assertTrue(elapsed < 5000, `耗时可接受（${elapsed}ms < 5000ms）`);
	assertTrue(r.nx * r.ny > 50000, '节点数量级正确');
}

// ------------------------------------------------------------
console.log('\n[8] 拐角识别（S8 修复验证）');
{
	// ★ 这是审计指出的方向性错误：
	//
	//   `min(spanX, spanY)` 度量的是轴对齐包围盒跨度，不是法向宽度。
	//   L 形拐角处，两个方向都能走很远 → 跨度巨大 → 被算成"最宽处"。
	//   但物理上拐角是电流拥挤区，应该是 J 最大的地方之一。
	//
	//   修复后：邻域内跨度差异 >3 倍时用邻域最小值修正。

	// 造一个 L 形：横臂 200×20，竖臂 20×200
	const Lshape: SimplePolygon = {
		outer: [
			[0, 0],
			[200, 0],
			[200, 20],
			[20, 20],
			[20, 200],
			[0, 200],
		],
		holes: [],
	};

	const r = computeCurrentDensity([Lshape], {
		currentA: 1.0,
		thicknessMil: 1.37,
		gridMil: 2,
		bounds: { minX: -5, minY: -5, maxX: 205, maxY: 205 },
		maxDensityAmm2: 1000, // 阈值调高，避免产生大量热点
	});

	console.log(`    最大密度 ${r.maxDensity.toFixed(1)} A/mm²`);
	console.log(`    最窄处 ${r.minWidthMil.toFixed(1)}mil @ (${r.minWidthAt?.x.toFixed(0)}, ${r.minWidthAt?.y.toFixed(0)})`);

	// 拐角附近的宽度不应是"整条臂的跨度"（200mil），应该接近臂宽 20mil
	const cornerX = 20;
	const cornerY = 20;
	let cornerWidth = Infinity;
	for (let i = 0; i < r.density.length; i++) {
		const gx = r.bounds.minX + ((i % r.nx) + 0.5) * r.gridMil;
		const gy = r.bounds.minY + (Math.floor(i / r.nx) + 0.5) * r.gridMil;
		if (Math.abs(gx - cornerX) < 6 && Math.abs(gy - cornerY) < 6) {
			const d = r.density[i];
			if (d > 0) {
				const w = 1.0 / (d * (1.37 * 0.0254) * 0.0254);
				if (w < cornerWidth)
					cornerWidth = w;
			}
		}
	}

	console.log(`    拐角处估算宽度 ${cornerWidth.toFixed(1)}mil（臂宽 20mil，不应是 200）`);
	assertTrue(
		cornerWidth < 100,
		`★ 拐角宽度被正确识别（${cornerWidth.toFixed(1)}mil < 100，修复前会是 200）`,
	);

	// 直臂中心的宽度应该正常（接近 20mil）
	const armWidth = 1.0 / (r.maxDensity * (1.37 * 0.0254) * 0.0254);
	console.log(`    最窄处宽度 ${armWidth.toFixed(1)}mil`);
	assertTrue(armWidth > 5, `最窄处宽度合理（${armWidth.toFixed(1)}mil）`);
}

console.log(`\n${'='.repeat(66)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(66));

if (failed > 0) {
	process.exit(1);
}
