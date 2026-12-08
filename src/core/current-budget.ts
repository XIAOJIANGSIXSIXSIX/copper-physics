/**
 * L4 电流预算 —— 从器件属性自动提取电流参数
 *
 * ## 关键发现
 *
 * 立创商城（LCSC）的器件属性里**直接带电流数据**，不需要 OCR、不需要 AI 读规格书。
 *
 * 实测（SMARTBAND-C6 的 42 个器件）：
 *
 *   U1  ESP32-C6 模组   Receive Current: 71mA / Send Current: 354mA
 *   U2  LDO             Output Current: 500mA / Voltage Dropout: 120mV@(100mA)
 *   U7  LDO             Output Current: 450mA / Voltage Dropout: 220mV@(200mA)
 *   U6  加速度计        Standby Current: 500nA
 *   M1  振动马达        Current Rating: 80mA
 *   D2  SS14            Current - Rectified: 200mA
 *   USB2 Type-C         Current Rating-Power: 3A
 *
 * 这些属性的键名来自 LCSC 的元件库元数据，命名不完全统一
 * （`Receive  Current` 有两个空格、`standby current` 是小写、
 *  `Current Rating-Power` 带连字符），所以解析器要做归一化。
 *
 * ## 设计原则
 *
 * **保守估计 + 透明来源。**
 *
 * 每个提取出的电流值都带上「从哪个器件的哪个属性来的」，
 * 用户能看到依据，也能手工覆盖。
 *
 * 宁可高估（安全）也不要低估（危险）。
 */

import type { BoardSnapshot, ComponentInfo } from './types';
import { isGroundNet, isPowerNet } from './diagnostics';

/** 一个电流来源 */
export interface CurrentSource {
	/** 器件位号 */
	designator: string;
	/** 器件名 */
	componentName: string;
	/** 原始属性键 */
	propertyKey: string;
	/** 原始属性值（字符串，如 "354mA"） */
	rawValue: string;
	/** 解析出的电流（mA） */
	currentMA: number;
	/** 这个电流属于哪个网络（如果能确定） */
	net?: string;
	/**
	 * 电流类型
	 *
	 * - operating：工作电流（真实耗电）
	 * - standby：待机电流（默认不计入）
	 * - rating：额定值（马达等是真实耗电，连接器是承载能力）
	 * - capability：供电能力（LDO 的 Output Current，**不是耗电**）
	 * - unknown：无法判断
	 */
	kind: 'operating' | 'standby' | 'rating' | 'capability' | 'unknown';
	/** 解析置信度 */
	confidence: 'high' | 'medium' | 'low';
}

/** 电流预算结果 */
export interface CurrentBudget {
	/** 按网络汇总的电流（mA） */
	byNet: Map<string, number>;
	/** 所有电流来源 */
	sources: CurrentSource[];
	/** 无法归属到网络的电流（mA） */
	unassignedMA: number;
	/** 警告 */
	warnings: string[];
	/** 未能提取到电流的器件 */
	componentsWithoutCurrent: string[];
}

/**
 * 解析带单位的电流字符串
 *
 * 支持：`354mA` / `3A` / `500nA` / `60uA` / `0.5A` / `100 mA`
 */
export function parseCurrentToMA(raw: string): number | null {
	if (!raw)
		return null;

	const s = String(raw).trim();
	// 去掉千分位逗号
	const cleaned = s.replace(/,/g, '');

	// 匹配数字 + 单位
	const m = cleaned.match(/([\d.]+)\s*([numµ]?A)\b/i);
	if (!m) {
		// 也可能是纯数字（不带单位），按 mA 处理
		const numOnly = cleaned.match(/^([\d.]+)$/);
		if (numOnly) {
			const v = Number.parseFloat(numOnly[1]);
			return Number.isFinite(v) ? v : null;
		}
		return null;
	}

	const v = Number.parseFloat(m[1]);
	if (!Number.isFinite(v))
		return null;

	const unit = m[2].toLowerCase();
	if (unit === 'a')
		return v * 1000;
	if (unit === 'ma')
		return v;
	if (unit === 'ua' || unit === 'µa' || unit === 'μa')
		return v / 1000;
	if (unit === 'na')
		return v / 1e6;

	return null;
}

/** 判断属性键是否描述电流 */
function isCurrentKey(key: string): boolean {
	const k = key.toLowerCase().replace(/\s+/g, ' ').trim();
	return (
		k.includes('current')
		|| k.includes('amp')
		// LCSC 有些用 "Icc" / "Iq"
		|| k === 'icc'
		|| k === 'iq'
	);
}

/**
 * 判断属性键的电流类型
 *
 * ⚠️ 这里有三个容易搞错的地方，都是实测踩出来的：
 *
 * 1. **`Output Current` 不是耗电量，是供电能力。**
 *    LDO 的 `Output Current: 500mA` 意思是"这颗 LDO 最多能输出 500mA"。
 *    当负载加进去会把预算算成两倍。
 *
 * 2. **`Non-Repetitive Peak Forward Surge Current` 不是耗电量。**
 *    这是二极管**能承受的浪涌电流**（如 SS14 的 600mA）。
 *    当耗电算会让一颗二极管"吃" 600mA —— 严重高估。
 *
 * 3. **`Current Rating-Power` 对连接器是承载能力。**
 *    USB-C 的 `Current Rating-Power: 3A` 是它能过 3A，不是它耗 3A。
 *    但对马达 `Current Rating: 80mA` 是真实耗电 —— 需要按器件类型区分。
 */
function classifyCurrentKey(key: string, componentDesignator?: string): CurrentSource['kind'] {
	const k = key.toLowerCase().replace(/\s+/g, ' ').trim();

	if (k.includes('standby') || k.includes('sleep') || k.includes('quiescent') || k === 'iq') {
		return 'standby';
	}

	// 供电能力（不是耗电）—— 单独分类，默认不计入预算
	if (k.includes('output current') || k.includes('output  current')) {
		return 'capability';
	}

	// ★ 浪涌/峰值承受能力（不是耗电）
	if (
		k.includes('surge')
		|| k.includes('peak')
		|| k.includes('non-repetitive')
		|| k.includes('nonrepetitive')
	) {
		return 'capability';
	}

	// ★ 连接器的承载能力（不是耗电）
	//   J*/USB*/P* 这些位号是连接器，它们的 Current Rating 是承载能力
	if (k.includes('rating') || k.includes('rated') || k.includes('max')) {
		const des = String(componentDesignator ?? '').toUpperCase();
		const isConnector = /^([JPX]|USB|CN|CON)\d/.test(des) || /^([JPX]|USB|CN|CON)$/.test(des);
		if (isConnector)
			return 'capability';
		return 'rating';
	}

	if (
		k.includes('receive')
		|| k.includes('send')
		|| k.includes('operating')
		|| k.includes('supply')
	) {
		return 'operating';
	}

	// 二极管的整流/正向电流 —— 承受能力，不是耗电
	if (k.includes('rectified') || k.includes('forward')) {
		return 'capability';
	}

	// ★ 漏电流（Reverse Leakage）—— 是漏电指标，不是工作耗电
	//   SS14 的 2uA@25V 是反向漏电，正常工作时几乎不耗电
	if (k.includes('leakage')) {
		return 'capability';
	}

	return 'unknown';
}

/**
 * 从器件属性里提取电流
 *
 * @returns 提取到的电流值列表（一个器件可能有多个电流属性）
 */
export function extractComponentCurrents(comp: ComponentInfo): CurrentSource[] {
	const out: CurrentSource[] = [];
	const props = comp.otherProperty ?? {};

	for (const [key, value] of Object.entries(props)) {
		if (!isCurrentKey(key))
			continue;
		if (value === null || value === undefined)
			continue;

		const raw = String(value);
		// 跳过占位符
		if (raw === '-' || raw === '' || raw.toLowerCase() === 'n/a')
			continue;

		const ma = parseCurrentToMA(raw);
		if (ma === null || ma <= 0)
			continue;

		// 对于同一个器件的多个电流值，取最大的那个作为工作电流
		// （ESP32-C6 的 Send 354mA > Receive 71mA，取 354mA）
		out.push({
			designator: comp.designator,
			componentName: comp.name,
			propertyKey: key,
			rawValue: raw,
			currentMA: ma,
			kind: classifyCurrentKey(key, comp.designator),
			confidence: 'high',
		});
	}

	return out;
}

/**
 * 判断器件属于哪个电源网络
 *
 * 策略（按优先级）：
 *   1. 器件的电源脚网络（找该器件上 isPowerNet 的焊盘）
 *   2. 从 Description / LCSC Part Name 里的电压值推断
 *   3. 归到"未分配"
 */
function inferComponentNet(comp: ComponentInfo, board: BoardSnapshot): string | undefined {
	// 收集该器件所有焊盘的网络
	const nets = new Set<string>();
	for (const p of board.pads) {
		if (p.componentDesignator !== comp.designator)
			continue;
		if (!p.net)
			continue;
		nets.add(p.net);
	}

	// 找电源网络（排除地）
	const powerNets = [...nets].filter(n => isPowerNet(n) && !isGroundNet(n));

	if (powerNets.length === 1) {
		// 只有一个电源网络，确定性强
		return powerNets[0];
	}

	if (powerNets.length > 1) {
		// 多个电源网络：优先选输出电压匹配的
		// 例如 LDO 的输入是 6V、输出是 3.3V，应该归到输出网络
		const outV = comp.otherProperty?.['Output Voltage'];
		if (outV) {
			const v = Number.parseFloat(String(outV));
			if (Number.isFinite(v)) {
				// 找名字里带这个电压的网络
				for (const n of powerNets) {
					const nm = n.toUpperCase();
					if (
						(v === 3.3 && /3V3|3\.3V/.test(nm))
						|| (v === 2.8 && /2V8|2\.8V/.test(nm))
						|| (v === 1.8 && /1V8|1\.8V/.test(nm))
						|| (v === 5 && /5V|VBUS/.test(nm))
					) {
						return n;
					}
				}
			}
		}
		// 兜底：按名字排序取第一个（确定性）
		return powerNets.sort()[0];
	}

	return undefined;
}

/**
 * 计算电流预算
 *
 * @param board 板级快照
 * @param options 可选配置
 * @param options.overrides 用户手工指定的电流（网络名 → mA），优先级最高
 * @param options.includeStandby 是否把待机电流也计入（默认 false）
 */
export function computeCurrentBudget(
	board: BoardSnapshot,
	options?: {
		/** 用户手工指定的电流（mA），优先级最高 */
		overrides?: Map<string, number>;
		/** 是否把待机电流也算进去（默认 false，只看工作电流） */
		includeStandby?: boolean;
	},
): CurrentBudget {
	const includeStandby = options?.includeStandby ?? false;
	const overrides = options?.overrides ?? new Map<string, number>();

	const sources: CurrentSource[] = [];
	const byNet = new Map<string, number>();
	const warnings: string[] = [];
	const withoutCurrent: string[] = [];

	// 用户覆盖优先
	for (const [net, ma] of overrides) {
		byNet.set(net, ma);
		warnings.push(`网络 ${net} 使用用户指定的电流 ${ma}mA`);
	}

	// 逐器件提取
	for (const comp of board.components) {
		const currents = extractComponentCurrents(comp);

		// 过滤：不看待机电流（除非要求）
		// ★ 关键：capability（供电能力）永远不计入负载预算
		//   LDO 的 Output Current 是它能给多少，不是它吃多少
		const usable = currents.filter((c) => {
			if (c.kind === 'capability')
				return false;
			if (c.kind === 'standby' && !includeStandby)
				return false;
			return true;
		});

		if (usable.length === 0) {
			if (currents.length > 0) {
				// 有电流数据但都是待机电流
				continue;
			}
			// 完全没电流数据 —— 但如果它是个耗电器件（非电阻电容电感），要提醒
			if (isLikelyConsumer(comp)) {
				withoutCurrent.push(comp.designator);
			}
			continue;
		}

		// 同一器件多个电流：取最大的（保守）
		let maxCurrent = usable[0];
		for (const c of usable) {
			if (c.currentMA > maxCurrent.currentMA)
				maxCurrent = c;
		}

		// 归属网络
		const net = inferComponentNet(comp, board);
		if (!net) {
			// 无法归属：不计入任何网络，但记录
			sources.push({ ...maxCurrent, net: undefined });
			continue;
		}

		// 用户覆盖了该网络 → 跳过自动值
		if (overrides.has(net)) {
			sources.push({ ...maxCurrent, net });
			continue;
		}

		sources.push({ ...maxCurrent, net });
		byNet.set(net, (byNet.get(net) ?? 0) + maxCurrent.currentMA);
	}

	// 未归属的电流总量
	let unassignedMA = 0;
	for (const s of sources) {
		if (!s.net)
			unassignedMA += s.currentMA;
	}

	if (unassignedMA > 0) {
		warnings.push(
			`有 ${unassignedMA.toFixed(1)}mA 的电流无法归属到具体网络`
			+ `（器件没有电源焊盘或无法推断）`,
		);
	}

	if (withoutCurrent.length > 0) {
		warnings.push(
			`${withoutCurrent.length} 个器件没有电流数据：${withoutCurrent.slice(0, 8).join(', ')}${
				withoutCurrent.length > 8 ? ' 等' : ''
			}。这些器件的耗电未计入。`,
		);
	}

	// 检查每个网络是否有来源
	for (const net of byNet.keys()) {
		const netSources = sources.filter(s => s.net === net);
		if (netSources.length === 0)
			continue;
	}

	return {
		byNet,
		sources,
		unassignedMA,
		warnings,
		componentsWithoutCurrent: withoutCurrent,
	};
}

/** 判断器件是否可能是耗电器件（不是无源元件） */
function isLikelyConsumer(comp: ComponentInfo): boolean {
	const des = comp.designator.toUpperCase();
	// 电阻/电容/电感/连接器/测试点不算
	if (/^([RCLJFYX]|TP|FB)\d/.test(des))
		return false;
	// U（IC）/ M（马达）/ D（二极管，虽然耗电小）/ Q（三极管）
	if (/^([UMDQ]|LED)/.test(des))
		return true;
	return false;
}

/**
 * 格式化电流预算报告
 */
export function formatCurrentBudget(budget: CurrentBudget): string {
	const L: string[] = [];

	L.push('电流预算');
	L.push('');

	if (budget.byNet.size === 0) {
		L.push('  未能从器件属性里提取到任何电流数据。');
		L.push('');
		L.push('  可能原因：');
		L.push('    · 器件属性里没有电流字段（有些器件库元数据不全）');
		L.push('    · 器件都是无源元件（电阻/电容/电感不耗电）');
		L.push('');
		L.push('  请手工指定电流：--current 0.5');
		return L.join('\n');
	}

	// 按电流大小排序
	const entries = [...budget.byNet.entries()].sort((a, b) => b[1] - a[1]);

	L.push('按网络汇总：');
	for (const [net, ma] of entries) {
		const a = ma / 1000;
		L.push(`  ${net.padEnd(12)} ${a.toFixed(3)} A  (${ma.toFixed(1)} mA)`);
	}

	if (budget.unassignedMA > 0) {
		L.push(`  ${'(未归属)'.padEnd(12)} ${(budget.unassignedMA / 1000).toFixed(3)} A`);
	}

	L.push('');
	L.push('电流来源明细：');
	for (const s of budget.sources) {
		const netLabel = s.net ?? '(未归属)';
		const kindLabel
			= s.kind === 'operating' ? '工作' : s.kind === 'standby' ? '待机' : s.kind === 'rating' ? '额定' : '?';
		L.push(
			`  ${s.designator.padEnd(6)} → ${netLabel.padEnd(12)} `
			+ `${s.currentMA.toFixed(1).padStart(8)} mA  [${kindLabel}] `
			+ `来自 "${s.propertyKey}" = "${s.rawValue}"`,
		);
	}

	if (budget.warnings.length > 0) {
		L.push('');
		L.push('提示：');
		for (const w of budget.warnings) L.push(`  · ${w}`);
	}

	L.push('');
	L.push('注：这是从器件属性自动提取的估算值，用于给 IR Drop 提供电流输入。');
	L.push('    同一器件有多个电流属性时取最大值（保守）。');
	L.push('    可以用 --current 手工覆盖。');

	return L.join('\n');
}
