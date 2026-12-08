/**
 * L4 电流预算测试
 *
 * 用【真实立创商城器件属性】验证，数据来自 SMARTBAND-C6 的实测抓取。
 *
 * 关键发现：LCSC 的器件属性里直接带电流数据，不需要 AI 读规格书。
 *
 *   U1  ESP32-C6   Receive Current: 71mA / Send Current: 354mA
 *   U2  LDO        Output Current: 500mA
 *   U6  加速度计   Standby Current: 500nA
 *   M1  振动马达   Current Rating: 80mA
 */

import {
	parseCurrentToMA,
	extractComponentCurrents,
	computeCurrentBudget,
	formatCurrentBudget,
} from '../current-budget';
import type { BoardSnapshot, ComponentInfo, PadInfo } from '../types';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string) {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertClose(a: number, b: number, tol: number, msg: string) {
	if (Math.abs(a - b) <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a} ≈ ${b})`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}`);
	}
}

function assertEqual(a: unknown, b: unknown, msg: string) {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	} else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${JSON.stringify(a)}, 期望 ${JSON.stringify(b)}`);
	}
}

/** 造一个器件 */
function comp(des: string, name: string, props: Record<string, any>): ComponentInfo {
	return {
		id: `c-${des}`,
		designator: des,
		name,
		otherProperty: props,
		layerId: 1,
		x: 0,
		y: 0,
		rotation: 0,
		padIds: [],
	};
}

/** 造一个焊盘 */
function pad(des: string, num: string, net: string): PadInfo {
	return {
		id: `p-${des}-${num}`,
		net,
		layerId: 1,
		x: 0,
		y: 0,
		widthMil: 20,
		heightMil: 20,
		rotation: 0,
		componentDesignator: des,
		padNumber: num,
		isThroughHole: false,
	};
}

/** 造板 */
function makeBoard(components: ComponentInfo[], pads: PadInfo[]): BoardSnapshot {
	return {
		timestamp: Date.now(),
		projectName: 'test',
		documentName: 'test',
		outline: { points: [], bbox: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 } },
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
		pads,
		pours: [],
		components,
		warnings: [],
	};
}

console.log('\n' + '='.repeat(70));
console.log('L4 电流预算测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] 电流字符串解析');
{
	const cases: Array<[string, number | null, string]> = [
		['354mA', 354, '354mA → 354'],
		['3A', 3000, '3A → 3000'],
		['500nA', 0.0005, '500nA → 0.0005'],
		['60uA', 0.06, '60uA → 0.06'],
		['0.5A', 500, '0.5A → 500'],
		['100 mA', 100, '100 mA（带空格）→ 100'],
		['71mA', 71, '71mA → 71'],
		['2A', 2000, '2A → 2000'],
		['200mA', 200, '200mA → 200'],
		['', null, '空串 → null'],
		['-', null, '占位符 - → null'],
		['abc', null, '非数字 → null'],
	];

	for (const [input, expected, label] of cases) {
		const got = parseCurrentToMA(input);
		if (expected === null) {
			assertEqual(got, null, label);
		} else {
			assertClose(got ?? -999, expected, Math.max(0.001, expected * 0.01), label);
		}
	}

	// 特殊：µA（微符号）
	const micro = parseCurrentToMA('100µA');
	console.log(`    100µA → ${micro}`);
	assertTrue(micro !== null && Math.abs(micro - 0.1) < 0.01, '100µA → 0.1mA（支持微符号）');
}

// ============================================================
console.log('\n[2] 从真实器件属性提取电流');
{
	// U1: ESP32-C6 模组（真实属性）
	const u1 = comp('U1', 'ESP32-C6', {
		'LCSC Part Name': '不带固件 2.4 GHz Wi-Fi 6、蓝牙 5、Zigbee 及 Thread 模组',
		'Output Power': '21dBm',
		'Voltage - Supply': '3V~3.6V',
		'Receive  Current': '71mA',
		'Send  Current': '354mA',
	});

	const currents = extractComponentCurrents(u1);
	console.log(`    U1 提取到 ${currents.length} 个电流值：`);
	for (const c of currents) {
		console.log(`      ${c.propertyKey} = ${c.rawValue} → ${c.currentMA}mA [${c.kind}]`);
	}

	assertEqual(currents.length, 2, 'ESP32-C6 提取到 2 个电流属性');
	assertTrue(
		currents.some((c) => c.propertyKey === 'Receive  Current' && c.currentMA === 71),
		'Receive Current = 71mA（注意键名有两个空格）',
	);
	assertTrue(
		currents.some((c) => c.propertyKey === 'Send  Current' && c.currentMA === 354),
		'Send Current = 354mA',
	);

	// U6: 加速度计（待机电流）
	const u6 = comp('U6', '加速度计', {
		'Voltage - Supply': '1.71V~3.6V',
		'Standby Current': '500nA',
	});
	const c6 = extractComponentCurrents(u6);
	assertEqual(c6.length, 1, '加速度计提取到 1 个电流');
	if (c6.length > 0) {
		assertEqual(c6[0].kind, 'standby', '识别为待机电流');
		assertTrue(c6[0].currentMA < 0.001, `500nA = ${c6[0].currentMA}mA`);
	}

	// M1: 振动马达
	const m1 = comp('M1', '振动马达', {
		'Voltage Rating': '3V',
		'Current Rating': '80mA',
	});
	const cm1 = extractComponentCurrents(m1);
	assertEqual(cm1.length, 1, '马达提取到 1 个电流');
	if (cm1.length > 0) {
		assertEqual(cm1[0].kind, 'rating', '识别为额定电流');
		assertEqual(cm1[0].currentMA, 80, '80mA');
	}

	// USB2: Type-C（带连字符的键名）
	const usb2 = comp('USB2', 'Type-C', {
		'Current Rating-Power': '3A',
		'Voltage Rating': '30V',
	});
	const cusb = extractComponentCurrents(usb2);
	assertEqual(cusb.length, 1, 'USB 提取到 1 个电流');
	if (cusb.length > 0) {
		assertEqual(cusb[0].currentMA, 3000, '3A = 3000mA（带连字符键名）');
	}

	// 无电流属性的器件
	const r1 = comp('R1', '电阻', {
		'Power(Watts)': '100mW',
		'Voltage-Supply(Max)': '75V',
	});
	assertEqual(extractComponentCurrents(r1).length, 0, '电阻没有电流属性（只有功率）');
}

// ============================================================
console.log('\n[3] 完整电流预算（模拟 SMARTBAND-C6）');
{
	// 造一块类似 SMARTBAND-C6 的板
	const components = [
		comp('U1', 'ESP32-C6', {
			'Receive  Current': '71mA',
			'Send  Current': '354mA',
			'Voltage - Supply': '3V~3.6V',
		}),
		comp('U6', '加速度计', {
			'Standby Current': '500nA',
			'Voltage - Supply': '1.71V~3.6V',
		}),
		comp('M1', '振动马达', {
			'Current Rating': '80mA',
			'Voltage Rating': '3V',
		}),
		comp('U2', 'LDO 3.3V', {
			'Output Current': '500mA',
			'Output Voltage': '3.3V',
			'Voltage - Supply': '6V',
		}),
		comp('R1', '电阻', { 'Power(Watts)': '100mW' }),
		comp('C1', '电容', { Value: '10uF' }),
	];

	const pads = [
		// U1 接 3V3
		pad('U1', '1', '3V3'),
		pad('U1', '2', 'GND'),
		// U6 接 3V3
		pad('U6', '1', '3V3'),
		pad('U6', '2', 'GND'),
		// M1 接 3V3
		pad('M1', '1', '3V3'),
		pad('M1', '2', 'GND'),
		// U2 输入 6V、输出 3V3
		pad('U2', '1', 'VIN_CHG'),
		pad('U2', '2', 'GND'),
		pad('U2', '3', '3V3'),
	];

	const board = makeBoard(components, pads);
	const budget = computeCurrentBudget(board);

	console.log(formatCurrentBudget(budget));
	console.log('');

	// ESP32-C6: 354mA（Send 是最大值）
	// M1: 80mA
	// U6: 待机 500nA → 默认不计入
	// U2: 500mA（Output Current）→ ★ 这是 LDO 的供电能力，不是耗电，必须排除
	//
	// 所以 3V3 网络应该是 ESP32(354) + M1(80) = 434mA
	const net33 = budget.byNet.get('3V3');
	console.log(`    3V3 网络电流：${net33?.toFixed(1)} mA（期望 434 = 354 + 80）`);
	assertTrue(net33 !== undefined, '3V3 网络有电流值');
	if (net33 !== undefined) {
		// ★ 关键回归断言：不能把 LDO 的 Output Current 算成负载
		assertClose(net33, 434, 5, '★ 3V3 = ESP32(354) + 马达(80)，不含 LDO 供电能力(500)');
		assertTrue(
			net33 < 600,
			`没有被 LDO 的 500mA 供电能力污染（实际 ${net33?.toFixed(1)}mA）`,
		);
	}

	// U2 的 Output Current 应被识别为 capability 并排除
	const u2Source = budget.sources.find((s) => s.designator === 'U2');
	if (u2Source) {
		assertEqual(u2Source.kind, 'capability', '★ U2 的 Output Current 分类为 capability（供电能力）');
	}

	// 待机电流不应计入（默认）
	assertTrue(
		!budget.sources.some((s) => s.designator === 'U6' && s.net === '3V3'),
		'加速度计的待机电流默认不计入',
	);
}

// ============================================================
console.log('\n[4] 用户覆盖优先');
{
	const components = [comp('U1', 'ESP32', { 'Send  Current': '354mA' })];
	const pads = [pad('U1', '1', '3V3'), pad('U1', '2', 'GND')];
	const board = makeBoard(components, pads);

	const overrides = new Map([['3V3', 200]]);
	const budget = computeCurrentBudget(board, { overrides });

	const net33 = budget.byNet.get('3V3');
	console.log(`    用户指定 200mA，实际 ${net33}mA`);
	assertEqual(net33, 200, '★ 用户指定的电流优先（不被自动值覆盖）');
}

// ============================================================
console.log('\n[5] 包含待机电流');
{
	const components = [
		comp('U6', '加速度计', { 'Standby Current': '500nA' }),
	];
	const pads = [pad('U6', '1', '3V3'), pad('U6', '2', 'GND')];
	const board = makeBoard(components, pads);

	const budget = computeCurrentBudget(board, { includeStandby: true });
	const net33 = budget.byNet.get('3V3');
	console.log(`    含待机：3V3 = ${net33}mA`);
	assertTrue(net33 !== undefined && net33 > 0, 'includeStandby=true 时计入待机电流');
}

// ============================================================
console.log('\n[6] 无数据时的降级');
{
	const components = [comp('R1', '电阻', { Value: '10k' })];
	const pads = [pad('R1', '1', '3V3')];
	const board = makeBoard(components, pads);

	const budget = computeCurrentBudget(board);
	assertEqual(budget.byNet.size, 0, '无电流数据时 byNet 为空');

	const text = formatCurrentBudget(budget);
	console.log('    报告：');
	for (const line of text.split('\n').slice(0, 8)) {
		console.log(`      ${line}`);
	}
	assertTrue(text.includes('未能'), '报告说明未能提取到数据');
	assertTrue(text.includes('--current'), '报告建议用 --current 手工指定');
}

console.log('\n' + '='.repeat(70));
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0) process.exit(1);
