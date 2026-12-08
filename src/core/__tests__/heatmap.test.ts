/**
 * 热力图数据准备测试
 *
 * 验证：
 *  1. base64 编解码往返无损
 *  2. 归一化场数据正确（0~254 有效，255 表示无铜）
 *  3. 数据体积在 localStorage 配额内
 */

import type { GridOptions } from '../fvm';
import type { IRSolveResult } from '../ir';
import { rasterize } from '../fvm';
import { base64ToUint8, buildHeatmapPayload, uint8ToBase64 } from '../heatmap';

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

function assertEqual(a: unknown, b: unknown, msg: string): void {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}`);
	}
}

console.log(`\n${'='.repeat(66)}`);
console.log('热力图数据层验证');
console.log('='.repeat(66));

// ------------------------------------------------------------
console.log('\n[1] base64 编解码往返');
{
	// 小数组，含边界值
	const orig = new Uint8Array([0, 1, 127, 128, 254, 255, 0, 255]);
	const b64 = uint8ToBase64(orig);
	const back = base64ToUint8(b64);

	console.log(`    原始: ${Array.from(orig).join(',')}`);
	console.log(`    base64: ${b64}`);

	assertEqual(back.length, orig.length, '解码后长度一致');

	let same = true;
	for (let i = 0; i < orig.length; i++) {
		if (back[i] !== orig[i]) {
			same = false;
			break;
		}
	}
	assertTrue(same, '解码后内容完全一致');

	// 大数组（模拟真实栅格）
	const big = new Uint8Array(62500);
	for (let i = 0; i < big.length; i++) big[i] = i % 256;
	const bigB64 = uint8ToBase64(big);
	const bigBack = base64ToUint8(bigB64);

	assertEqual(bigBack.length, 62500, '62500 元素往返长度一致');
	let bigSame = true;
	for (let i = 0; i < big.length; i += 997) {
		if (bigBack[i] !== big[i]) {
			bigSame = false;
			break;
		}
	}
	assertTrue(bigSame, '大数组抽样校验一致');
	console.log(`    base64 后大小 ${Math.round(bigB64.length / 1024)}KB（原始 61KB）`);
}

// ------------------------------------------------------------
console.log('\n[2] 归一化场数据');
{
	// 造一个 100×100 的栅格，中间一块铜
	const bounds = { minX: 0, minY: 0, maxX: 500, maxY: 500 };
	const options: GridOptions = { gridMil: 5, thicknessMil: 1.37, bounds };
	const plate = {
		outer: [
			[0, 0],
			[500, 0],
			[500, 500],
			[0, 500],
		],
	};
	const grid = rasterize(options, [plate]);

	// 造一个假的求解结果：电压从 0（右下）线性增长到 maxV（左上）
	const nodeCount = grid.nx * grid.ny;
	const voltageField = new Float64Array(nodeCount);
	const normalizedField = new Float64Array(nodeCount);
	const maxV = 0.05; // 50mV

	for (let iy = 0; iy < grid.ny; iy++) {
		for (let ix = 0; ix < grid.nx; ix++) {
			const idx = iy * grid.nx + ix;
			if (!grid.copper[idx])
				continue;
			// 从右到左线性增长
			const t = 1 - ix / (grid.nx - 1);
			voltageField[idx] = t * maxV;
			normalizedField[idx] = t;
		}
	}

	const result: IRSolveResult = {
		ok: true,
		net: '3V3',
		currentA: 0.1,
		resistanceOhm: 0.5,
		maxDropV: maxV,
		dropPercent: (maxV / 3.3) * 100,
		sources: ['U2.5'],
		sinks: ['U1.3'],
		gridInfo: {
			nx: grid.nx,
			ny: grid.ny,
			gridMil: 5,
			copperNodes: nodeCount,
			totalNodes: nodeCount,
		},
		solverInfo: { iterations: 100, residual: 1e-10, converged: true, solveMs: 50 },
		voltageField,
		normalizedField,
		grid,
		warnings: [],
	};

	const payload = buildHeatmapPayload(result, grid);
	const field = base64ToUint8(payload.fieldBase64);

	assertEqual(field.length, nodeCount, '场数据长度与栅格一致');
	assertEqual(payload.net, '3V3', '网络名正确');
	assertEqual(payload.nx, grid.nx, 'nx 正确');
	assertEqual(payload.ny, grid.ny, 'ny 正确');

	// 所有格子都有铜，不应出现 255
	let hasNoCopper = false;
	for (let i = 0; i < field.length; i++) {
		if (field[i] === 255) {
			hasNoCopper = true;
			break;
		}
	}
	assertTrue(!hasNoCopper, '全铜栅格不出现 255（无铜标记）');

	// 最小值应接近 0，最大值应接近 254
	let minV = 255;
	let maxVV = 0;
	for (let i = 0; i < field.length; i++) {
		if (field[i] < minV)
			minV = field[i];
		if (field[i] > maxVV)
			maxVV = field[i];
	}
	console.log(`    场数据范围 [${minV}, ${maxVV}]`);
	assertTrue(minV <= 2, `最小值接近 0（实际 ${minV}）`);
	assertTrue(maxVV >= 252, `最大值接近 254（实际 ${maxVV}）`);

	// 左边缘应该高（归一化接近 1），右边缘接近 0
	const leftIdx = Math.floor(grid.ny / 2) * grid.nx + 0;
	const rightIdx = Math.floor(grid.ny / 2) * grid.nx + (grid.nx - 1);
	console.log(`    左边缘值 ${field[leftIdx]}，右边缘值 ${field[rightIdx]}`);
	assertTrue(field[leftIdx] > 200, '左边缘接近最大压降');
	assertTrue(field[rightIdx] < 50, '右边缘接近汇点（低压降）');
}

// ------------------------------------------------------------
console.log('\n[3] 无铜区域标记为 255');
{
	// 造一个带孔洞的栅格
	const bounds = { minX: 0, minY: 0, maxX: 500, maxY: 500 };
	const options: GridOptions = { gridMil: 5, thicknessMil: 1.37, bounds };
	const withHole = {
		outer: [
			[0, 0],
			[500, 0],
			[500, 500],
			[0, 500],
		],
		holes: [
			[
				[200, 200],
				[300, 200],
				[300, 300],
				[200, 300],
			],
		],
	};
	const grid = rasterize(options, [withHole]);

	const nodeCount = grid.nx * grid.ny;
	const normalizedField = new Float64Array(nodeCount).fill(0.5);

	const result: IRSolveResult = {
		ok: true,
		net: '3V3',
		currentA: 0.1,
		resistanceOhm: 0.5,
		maxDropV: 0.05,
		dropPercent: 1.5,
		sources: ['U2.5'],
		sinks: ['U1.3'],
		gridInfo: {
			nx: grid.nx,
			ny: grid.ny,
			gridMil: 5,
			copperNodes: 0,
			totalNodes: nodeCount,
		},
		solverInfo: { iterations: 100, residual: 1e-10, converged: true, solveMs: 50 },
		normalizedField,
		grid,
		warnings: [],
	};

	const payload = buildHeatmapPayload(result, grid);
	const field = base64ToUint8(payload.fieldBase64);

	// 孔洞中心应该是 255（无铜）
	const holeCenterIdx = Math.floor(grid.ny / 2) * grid.nx + Math.floor(grid.nx / 2);
	console.log(`    孔洞中心 field 值 = ${field[holeCenterIdx]}`);
	assertEqual(field[holeCenterIdx], 255, '孔洞中心标记为 255（无铜）');

	// 角落应该有铜，不是 255
	const cornerIdx = 2 * grid.nx + 2;
	console.log(`    角落 field 值 = ${field[cornerIdx]}`);
	assertTrue(field[cornerIdx] !== 255, '角落有铜，不是 255');

	// 统计 255 的比例应该约等于孔洞面积占比
	//
	// 注意：孔洞是 [200,200] 到 [300,300]，跨度是 100mil 不是 200mil！
	// 所以孔洞面积 = 100 × 100 = 10,000 mil²
	// 外框面积  = 500 × 500 = 250,000 mil²
	// 理论占比  = 10,000 / 250,000 = 4%
	let noCopperCount = 0;
	for (let i = 0; i < field.length; i++) {
		if (field[i] === 255)
			noCopperCount++;
	}
	const ratio = noCopperCount / field.length;
	const expectedRatio = (100 * 100) / (500 * 500);
	console.log(
		`    无铜比例 ${(ratio * 100).toFixed(1)}%（孔洞理论占比 ${(expectedRatio * 100).toFixed(1)}%）`,
	);
	assertTrue(
		Math.abs(ratio - expectedRatio) < 0.01,
		`无铜比例与孔洞面积一致（误差 <1%，栅格离散误差）`,
	);
}

// ------------------------------------------------------------
console.log('\n[4] 数据体积（localStorage 配额检查）');
{
	// 模拟真实规模：0.2mm 栅格 / Ø50mm 板 = 62,500 节点
	const bounds = { minX: 0, minY: 0, maxX: 1968, maxY: 1968 };
	const options: GridOptions = { gridMil: 7.87, thicknessMil: 1.37, bounds };
	const plate = {
		outer: [
			[0, 0],
			[1968, 0],
			[1968, 1968],
			[0, 1968],
		],
	};
	const grid = rasterize(options, [plate]);
	const nodeCount = grid.nx * grid.ny;

	console.log(`    栅格 ${grid.nx}×${grid.ny} = ${nodeCount} 节点`);

	const normalizedField = new Float64Array(nodeCount).fill(0.5);
	const result: IRSolveResult = {
		ok: true,
		net: '3V3',
		currentA: 0.1,
		resistanceOhm: 0.5,
		maxDropV: 0.05,
		dropPercent: 1.5,
		sources: ['U2.5'],
		sinks: ['U1.3'],
		gridInfo: { nx: grid.nx, ny: grid.ny, gridMil: 7.87, copperNodes: nodeCount, totalNodes: nodeCount },
		solverInfo: { iterations: 100, residual: 1e-10, converged: true, solveMs: 50 },
		normalizedField,
		grid,
		warnings: [],
	};

	const payload = buildHeatmapPayload(result, grid);
	const json = JSON.stringify(payload);
	const sizeKB = json.length / 1024;

	console.log(`    JSON 大小 ${sizeKB.toFixed(0)}KB`);
	console.log(`    localStorage 通常限制 5MB（5120KB）`);

	assertTrue(sizeKB < 1024, `JSON 在 1MB 内（实际 ${sizeKB.toFixed(0)}KB），可存 localStorage`);

	// 对比：如果用 Float64 存原始场数据会多大
	const floatSize = nodeCount * 8;
	console.log(`    对比：Float64 原始场 ${(floatSize / 1024).toFixed(0)}KB`);
	console.log(`    压缩比约 ${((floatSize / 1024) / sizeKB).toFixed(1)} 倍（Uint8 + base64）`);
}

console.log(`\n${'='.repeat(66)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(66));

if (failed > 0) {
	process.exit(1);
}
