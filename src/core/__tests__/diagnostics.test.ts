/**
 * L1 结构诊断规则测试
 *
 * 这是项目最强卖点（立即可用的真实价值），之前零测试覆盖。
 * 每条规则都要有正例（该报的报出来）和负例（正常板不该报）。
 *
 * 五条规则：
 *   1. decap-too-far        去耦电容距 IC 电源脚 >100mil
 *   2. pour-not-filled      铺铜有边框但无实铜
 *   3. layer-pour-conflict  同层有多个网络的铺铜
 *   4. power-not-poured     电源网络靠细走线承载
 *   5. net-fragmented       网络几何割裂
 */

import type { BoardSnapshot, ComponentInfo, PadInfo, PourInfo, TraceSegment } from '../types';
import {
	checkDecapDistance,
	checkLayerPourConflict,
	checkNetConnectivity,
	checkPourFilled,
	checkPowerPoured,
	isGroundNet,
	isPowerNet,
	parseCapValue,
	runDiagnostics,
} from '../diagnostics';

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

/** 造一块空白板（只给必需的骨架） */
function emptyBoard(): BoardSnapshot {
	return {
		timestamp: Date.now(),
		projectName: 'test',
		documentName: 'test',
		outline: {
			points: [
				[0, 0],
				[1000, 0],
				[1000, 1000],
				[0, 1000],
			],
			bbox: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 },
		},
		copperLayers: [
			{
				id: 1,
				name: 'Top',
				zIndex: 0,
				thicknessMil: 1.37,
				dielectricBelowMil: 0,
				permittivity: 4.4,
				lossTangent: 0.02,
				material: 'FR4',
			},
		],
		traces: [],
		vias: [],
		pours: [],
		pads: [],
		components: [],
		warnings: [],
	};
}

/** 造一个焊盘 */
function pad(
	id: string,
	net: string,
	x: number,
	y: number,
	des: string,
	num: string,
	layerId = 1,
): PadInfo {
	return {
		id,
		net,
		layerId,
		x,
		y,
		widthMil: 30,
		heightMil: 30,
		rotation: 0,
		componentDesignator: des,
		padNumber: num,
		isThroughHole: layerId === 12,
	};
}

/** 造一个器件 */
function comp(des: string, device = 'UNKNOWN'): ComponentInfo {
	return {
		id: `c-${des}`,
		designator: des,
		name: device,
		otherProperty: {},
		layerId: 1,
		x: 0,
		y: 0,
		rotation: 0,
		padIds: [],
	};
}

/** 造一条走线 */
function trace(id: string, net: string, x1: number, y1: number, x2: number, y2: number, layerId = 1): TraceSegment {
	const len = Math.hypot(x2 - x1, y2 - y1);
	return {
		id,
		net,
		layerId,
		x1,
		y1,
		x2,
		y2,
		widthMil: 10,
		isArc: false,
		trueLengthMil: len,
	};
}

/** 造一个铺铜 */
function pour(id: string, net: string, layerId: number, hasFill: boolean): PourInfo {
	return {
		id,
		net,
		layerId,
		pourName: `P_${net}_L${layerId}`,
		fillPolygons: hasFill
			? [
					[
						[0, 0],
						[1000, 0],
						[1000, 1000],
						[0, 1000],
					],
				]
			: [],
		hasFill,
	};
}

console.log(`\n${'='.repeat(68)}`);
console.log('L1 结构诊断规则验证');
console.log('='.repeat(68));

// ============================================================
console.log('\n[0] 辅助函数');
{
	// 电源网络识别
	assertTrue(isPowerNet('3V3'), '3V3 识别为电源');
	assertTrue(isPowerNet('VBAT'), 'VBAT 识别为电源');
	assertTrue(isPowerNet('VBUS'), 'VBUS 识别为电源');
	assertTrue(isPowerNet('LCD_VCC'), 'LCD_VCC 识别为电源');
	assertTrue(isPowerNet('VIN_CHG'), 'VIN_CHG 识别为电源');
	assertTrue(isPowerNet('GND'), 'GND 也算电源网络');
	assertTrue(!isPowerNet('I2C_SDA'), 'I2C_SDA 不是电源');
	assertTrue(!isPowerNet('USB_DP'), 'USB_DP 不是电源');

	// 扫码枪 V1.4 实测踩到的命名（v1.9.0）
	assertTrue(isPowerNet('+3V3'), '★ +3V3（带 + 前缀）识别为电源');
	assertTrue(isPowerNet('VSYS'), '★ VSYS 识别为电源');
	assertTrue(isPowerNet('VCC_IO'), 'VCC_IO 识别为电源');
	assertTrue(isPowerNet('VDD_1V2'), 'VDD_1V2 识别为电源');
	assertTrue(isPowerNet('+5V'), '+5V 识别为电源');
	assertTrue(!isPowerNet('AUD_P'), 'AUD_P 不是电源（不能因为带 P 就误判）');

	// 地网络识别
	assertTrue(isGroundNet('GND'), 'GND 是地');
	assertTrue(isGroundNet('AGND'), 'AGND 是地');
	assertTrue(isGroundNet('DGND'), 'DGND 是地');
	assertTrue(!isGroundNet('3V3'), '3V3 不是地');

	// 容值解析
	assertEqual(parseCapValue('100nF'), 100, '100nF → 100');
	assertEqual(parseCapValue('0.1uF'), 100, '0.1uF → 100');
	assertEqual(parseCapValue('10uF'), 10000, '10uF → 10000');
	assertEqual(parseCapValue('104'), 100, '104 编码 → 100nF');
	assertEqual(parseCapValue('106'), 10000, '106 编码 → 10uF');
	assertEqual(parseCapValue('4.7µF'), 4700, '4.7µF → 4700');
	assertEqual(parseCapValue('垃圾字符串'), null, '无法解析返回 null');
}

// ============================================================
console.log('\n[1] decap-too-far（去耦电容距离）');
{
	// --- 正例：电容距 IC 300mil（超过 100mil 限制）---
	const board = emptyBoard();
	board.components = [comp('C1', 'CL10B104KB8NNNC'), comp('U1', 'ESP32')];
	board.pads = [
		pad('p-c1-1', '3V3', 100, 500, 'C1', '1'),
		pad('p-c1-2', 'GND', 100, 530, 'C1', '2'),
		pad('p-u1-1', '3V3', 400, 500, 'U1', '1'),
		pad('p-u1-2', 'GND', 400, 530, 'U1', '2'),
	];
	const r1 = checkDecapDistance(board);
	assertEqual(r1.length, 1, '电容距 IC 300mil → 报 1 条');
	assertTrue(r1[0].ruleId === 'decap-too-far', 'ruleId 正确');
	assertTrue(r1[0].targets.includes('C1') && r1[0].targets.includes('U1'), '涉及 C1 和 U1');

	// --- 负例：电容距 IC 50mil（合格）---
	const board2 = emptyBoard();
	board2.components = [comp('C1', 'CL10B104KB8NNNC'), comp('U1', 'ESP32')];
	board2.pads = [
		pad('p-c1-1', '3V3', 100, 500, 'C1', '1'),
		pad('p-c1-2', 'GND', 100, 530, 'C1', '2'),
		pad('p-u1-1', '3V3', 150, 500, 'U1', '1'),
		pad('p-u1-2', 'GND', 150, 530, 'U1', '2'),
	];
	const r2 = checkDecapDistance(board2);
	assertEqual(r2.length, 0, '电容距 IC 50mil → 不报（负例）');

	// --- 大电容豁免：10µF 放宽到 150mil ---
	const board3 = emptyBoard();
	board3.components = [comp('C1', 'CL10A106KP8NNNC'), comp('U1', 'ESP32')];
	// 给 C1 加上容值属性
	board3.components[0].otherProperty = { Value: '10uF' };
	board3.pads = [
		pad('p-c1-1', 'VBAT', 100, 500, 'C1', '1'),
		pad('p-c1-2', 'GND', 100, 530, 'C1', '2'),
		pad('p-u1-1', 'VBAT', 230, 500, 'U1', '1'), // 130mil，超过 100 但在 150 内
		pad('p-u1-2', 'GND', 230, 530, 'U1', '2'),
	];
	const r3 = checkDecapDistance(board3);
	console.log(`    10µF 电容距 130mil → ${r3.length} 条（大电容放宽到 150mil）`);
	assertEqual(r3.length, 0, '10µF 电容 130mil 不报（大电容豁免）');

	// --- 非去耦电容不该报：一端接信号 ---
	const board4 = emptyBoard();
	board4.components = [comp('C1', 'CL10B104KB8NNNC'), comp('U1', 'ESP32')];
	board4.pads = [
		pad('p-c1-1', 'RESET', 100, 500, 'C1', '1'), // 接信号不是电源
		pad('p-c1-2', 'GND', 100, 530, 'C1', '2'),
		pad('p-u1-1', 'RESET', 400, 500, 'U1', '1'),
		pad('p-u1-2', 'GND', 400, 530, 'U1', '2'),
	];
	const r4 = checkDecapDistance(board4);
	assertEqual(r4.length, 0, '接信号的电容不算去耦，不报');
}

// ============================================================
console.log('\n[2] pour-not-filled（铺铜无实铜）');
{
	// --- 正例：有边框但无填充 ---
	const board = emptyBoard();
	board.pours = [pour('pour1', '3V3', 16, false)];
	const r = checkPourFilled(board);
	assertEqual(r.length, 1, '无实铜的铺铜 → 报 1 条');
	assertTrue(r[0].severity === 'error', '严重度为 error');
	assertTrue(r[0].detail.includes('孤立铜'), '说明里提到孤立铜（根因）');

	// --- 负例：有实铜 ---
	const board2 = emptyBoard();
	board2.pours = [pour('pour1', '3V3', 16, true)];
	assertEqual(checkPourFilled(board2).length, 0, '有实铜 → 不报（负例）');

	// --- 混合：一个填充一个没填充 ---
	const board3 = emptyBoard();
	board3.pours = [pour('p1', '3V3', 16, true), pour('p2', 'VBAT', 18, false)];
	assertEqual(checkPourFilled(board3).length, 1, '两个铺铜一个没填充 → 报 1 条');
}

// ============================================================
console.log('\n[3] layer-pour-conflict（同层多网络铺铜）');
{
	// --- 正例：同层两个网络 ---
	const board = emptyBoard();
	board.pours = [pour('p1', 'GND', 18, true), pour('p2', 'VBAT', 18, true)];
	const r = checkLayerPourConflict(board);
	assertEqual(r.length, 1, '同层两网络 → 报 1 条');
	assertTrue(r[0].severity === 'error', '严重度为 error');
	assertTrue(r[0].detail.includes('L15~L18') || r[0].detail.includes('层 ID'), '提示层 ID 不等于物理层序');

	// --- 负例：每层一个网络 ---
	const board2 = emptyBoard();
	board2.pours = [pour('p1', 'GND', 1, true), pour('p2', '3V3', 16, true)];
	assertEqual(checkLayerPourConflict(board2).length, 0, '不同层各一个 → 不报（负例）');

	// --- 同层同网络多个铺铜：不算冲突 ---
	const board3 = emptyBoard();
	board3.pours = [pour('p1', 'GND', 1, true), pour('p2', 'GND', 1, true)];
	assertEqual(checkLayerPourConflict(board3).length, 0, '同层同网络两个铺铜 → 不报');
}

// ============================================================
console.log('\n[4] power-not-poured（电源未铺铜）');
{
	// --- 正例：3V3 有 3 个焊盘、有走线、无铺铜 ---
	const board = emptyBoard();
	board.components = [comp('U1'), comp('U2')];
	board.pads = [
		pad('p1', '3V3', 100, 100, 'U1', '1'),
		pad('p2', '3V3', 500, 100, 'U2', '1'),
		pad('p3', '3V3', 900, 100, 'U2', '2'),
	];
	board.traces = [trace('t1', '3V3', 100, 100, 900, 100)];
	const r = checkPowerPoured(board);
	assertEqual(r.length, 1, '3V3 无铺铜 → 报 1 条');
	assertTrue(r[0].targets.includes('3V3'), '涉及网络 3V3');

	// --- 负例：有铺铜 ---
	const board2 = emptyBoard();
	board2.pads = [
		pad('p1', '3V3', 100, 100, 'U1', '1'),
		pad('p2', '3V3', 500, 100, 'U2', '1'),
	];
	board2.traces = [trace('t1', '3V3', 100, 100, 500, 100)];
	board2.pours = [pour('pour1', '3V3', 16, true)];
	assertEqual(checkPowerPoured(board2).length, 0, '已有铺铜 → 不报（负例）');

	// --- 单焊盘网络不报 ---
	const board3 = emptyBoard();
	board3.pads = [pad('p1', '3V3', 100, 100, 'U1', '1')];
	assertEqual(checkPowerPoured(board3).length, 0, '单焊盘网络不报');
}

// ============================================================
console.log('\n[5] net-fragmented（网络割裂）');
{
	// --- 正例：GND 有 3 个孤立焊盘，无铺铜无走线 ---
	const board = emptyBoard();
	board.components = [comp('U1')];
	board.pads = [
		pad('p1', 'GND', 100, 100, 'U1', '1'),
		pad('p2', 'GND', 500, 500, 'U1', '2'),
		pad('p3', 'GND', 900, 900, 'U1', '3'),
	];
	const r = checkNetConnectivity(board);
	const gndFinding = r.find(f => f.targets.includes('GND'));
	assertTrue(!!gndFinding, 'GND 孤立焊盘 → 报出问题');
	if (gndFinding) {
		assertTrue(gndFinding.severity === 'error', '严重度 error');
		assertTrue(!!gndFinding.measured && gndFinding.measured.includes('3'), '识别出 3 个连通块');
	}

	// --- 负例：焊盘用走线连通 ---
	const board2 = emptyBoard();
	board2.components = [comp('U1')];
	board2.pads = [
		pad('p1', 'GND', 100, 100, 'U1', '1'),
		pad('p2', 'GND', 500, 100, 'U1', '2'),
	];
	board2.traces = [trace('t1', 'GND', 100, 100, 500, 100)];
	const r2 = checkNetConnectivity(board2);
	const f2 = r2.find(f => f.targets.includes('GND'));
	assertTrue(!f2, '走线连通的 GND → 不报（负例）');

	// --- 有铺铜时不报（保守策略，避免误报）---
	const board3 = emptyBoard();
	board3.pads = [
		pad('p1', 'GND', 100, 100, 'U1', '1'),
		pad('p2', 'GND', 500, 500, 'U1', '2'),
	];
	board3.pours = [pour('pour1', 'GND', 1, true)];
	const r3 = checkNetConnectivity(board3);
	assertTrue(!r3.find(f => f.targets.includes('GND')), '有铺铜时不做严格判定（避免误报）');

	// --- T 接：走线端点落在另一条走线的中间（扫码枪 VSYS 的真实接法）---
	const board4 = emptyBoard();
	board4.pads = [
		pad('p1', 'VBAT', 100, 100, 'U1', '1'),
		pad('p2', 'VBAT', 500, 100, 'U1', '2'),
	];
	board4.traces = [
		trace('t1', 'VBAT', 100, 100, 299, 100), // 端点差 1mil，落在竖线上
		trace('t2', 'VBAT', 300, 0, 300, 200),
		trace('t3', 'VBAT', 300, 100, 500, 100),
	];
	const r4 = checkNetConnectivity(board4);
	assertTrue(!r4.find(f => f.targets.includes('VBAT')), '★ T 接（端点落在另一条走线中间）→ 不误报割裂');

	// --- 端点落在焊盘铜皮内（不要求等于焊盘中心）---
	const board5 = emptyBoard();
	board5.pads = [
		pad('p1', 'VBAT', 100, 100, 'U1', '1'), // 30×30 → x 85..115
		pad('p2', 'VBAT', 500, 100, 'U1', '2'),
	];
	board5.traces = [trace('t1', 'VBAT', 110, 100, 500, 100)]; // 起点在 p1 铜皮内（离中心 10mil）
	const r5 = checkNetConnectivity(board5);
	assertTrue(!r5.find(f => f.targets.includes('VBAT')), '★ 走线端点落在焊盘铜皮内（非中心）→ 不误报割裂');

	// --- 真正断开仍然要报 ---
	const board6 = emptyBoard();
	board6.pads = [
		pad('p1', 'VBAT', 100, 100, 'U1', '1'),
		pad('p2', 'VBAT', 500, 100, 'U1', '2'),
	];
	board6.traces = [trace('t1', 'VBAT', 100, 100, 400, 100)]; // 没连到 p2
	const r6 = checkNetConnectivity(board6);
	assertTrue(!!r6.find(f => f.targets.includes('VBAT')), '真断开的网络仍然报错');
}

// ============================================================
console.log('\n[6] runDiagnostics（整体执行）');
{
	// 造一块有多个问题的板
	const board = emptyBoard();
	board.components = [comp('C1'), comp('U1'), comp('U2')];
	board.pads = [
		pad('p-c1', '3V3', 100, 500, 'C1', '1'),
		pad('p-c1g', 'GND', 100, 530, 'C1', '2'),
		pad('p-u1', '3V3', 800, 500, 'U1', '1'),
		pad('p-u1g', 'GND', 800, 530, 'U1', '2'),
	];
	board.traces = [trace('t1', '3V3', 100, 500, 800, 500)];
	board.pours = [
		pour('p1', 'GND', 18, true),
		pour('p2', 'VBAT', 18, true), // 同层冲突
		pour('p3', 'LCD_VCC', 17, false), // 无实铜
	];

	const report = runDiagnostics(board);
	console.log(`    共 ${report.findings.length} 条问题，耗时 ${report.durationMs}ms`);
	for (const f of report.findings) {
		console.log(`      [${f.severity}] ${f.ruleId}: ${f.title}`);
	}

	assertTrue(report.findings.length >= 3, '至少报出 3 条问题（离远+冲突+无实铜）');
	assertTrue(report.counts.error >= 2, '至少 2 条 error 级');
	assertEqual(
		report.counts.error + report.counts.warning + report.counts.info,
		report.findings.length,
		'分类统计总和等于总条数',
	);

	// 排序验证：error 在前
	const firstNonError = report.findings.findIndex(f => f.severity !== 'error');
	const lastError = report.findings.map(f => f.severity).lastIndexOf('error');
	if (firstNonError >= 0 && lastError >= 0) {
		assertTrue(lastError < firstNonError, '排序正确：error 全部在 warning/info 之前');
	}

	// 每条都要有修法说明
	const allHaveFix = report.findings.every(f => f.fix && f.fix.length > 0);
	assertTrue(allHaveFix, '每条问题都有修复建议');

	// 每条都要有 detail
	const allHaveDetail = report.findings.every(f => f.detail && f.detail.length > 0);
	assertTrue(allHaveDetail, '每条问题都有原因说明');
}

// ============================================================
console.log('\n[7] 干净板不该误报（关键负例）');
{
	// 造一块完全正常的板：
	// - 电容紧贴 IC
	// - 每层一个网络铺铜
	// - 铺铜都有实铜
	// - GND 有铺铜
	const board = emptyBoard();
	board.components = [comp('C1'), comp('U1')];
	board.pads = [
		pad('p-c1', '3V3', 100, 500, 'C1', '1'),
		pad('p-c1g', 'GND', 100, 530, 'C1', '2'),
		pad('p-u1', '3V3', 130, 500, 'U1', '1'), // 30mil，很近
		pad('p-u1g', 'GND', 130, 530, 'U1', '2'),
	];
	board.pours = [
		pour('p1', 'GND', 1, true),
		pour('p2', '3V3', 16, true),
	];

	const report = runDiagnostics(board);
	console.log(`    干净板报出 ${report.findings.length} 条：`);
	for (const f of report.findings) {
		console.log(`      [${f.severity}] ${f.ruleId}: ${f.title}`);
	}

	assertEqual(report.counts.error, 0, '干净板不应该有 error（零误报）');
}

console.log(`\n${'='.repeat(68)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(68));

if (failed > 0) {
	process.exit(1);
}
