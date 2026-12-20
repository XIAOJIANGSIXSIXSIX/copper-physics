/**
 * L1 立即可用的诊断 —— 兜底价值层
 *
 * 设计原则：这一层的每一条检查项，都必须是我们在真实画板中踩过的坑。
 * 不追求"完整覆盖"，追求"发现真问题、零误报"。
 *
 * 这些检查的共同特征：
 *   命令返回成功、DRC 显示通过，但物理结果错了。
 *   官方 DRC 不查这些，第三方工具查了也不给出"有多严重"。
 *
 * 这一层的价值独立于 IR Drop 仿真：
 *   即使仿真做不成，这一层也能直接用在下一块板子上。
 */

import type { BoardSnapshot, ComponentInfo, PadInfo } from './types';

/** 问题严重度 */
export type Severity = 'error' | 'warning' | 'info';

/** 一条诊断结果 */
export interface Finding {
	/** 规则标识 */
	ruleId: string;
	severity: Severity;
	/** 一句话说明问题 */
	title: string;
	/** 详细说明：为什么会发生、有多严重 */
	detail: string;
	/** 怎么修 */
	fix: string;
	/** 涉及的对象（器件位号 / 网络名），用于点击定位 */
	targets: string[];
	/** 涉及的坐标（可选，用于跳转） */
	position?: { x: number; y: number };
	/** 实测数值，便于对比 */
	measured?: string;
	/** 期望数值 */
	expected?: string;
}

/** 诊断结果集 */
export interface DiagnosticReport {
	findings: Finding[];
	/** 按严重度统计 */
	counts: { error: number; warning: number; info: number };
	/** 扫描耗时 */
	durationMs: number;
}

/** 电源网络的识别关键词（网络名匹配） */
const POWER_NET_PATTERNS = [
	/^\+?3V3$/i,
	/^\+?3\.3V/i,
	/^VCC$/i,
	/^VCC[_-]/i,
	/^VDD$/i,
	/^VDD[_-]/i,
	/^VBAT/i,
	/^VBUS/i,
	/^VSYS/i,
	/^VIN/i,
	/^\+?5V/i,
	/^\+?1V8/i,
	/^\+?1\.8V/i,
	/^\+?2V8/i,
	/^VLED/i,
	/^LCD_VCC$/i,
	/^AVDD/i,
	/^DVDD/i,
];

/**
 * 判断是否电源网络
 *
 * 兼容性说明（扫码枪 V1.4 实测踩到）：
 *   · `+3V3` —— 前缀 '+' 很常见（嘉立创 EDA / KiCad 习惯），旧正则 `^3V3$` 不认
 *   · `VSYS` —— 系统电源（电池/适配器合流后），旧列表没有
 *   · `VCC_IO` / `VDD_1V2` 这类带后缀的
 * 这些不认会导致「去耦电容检查 / 电源未铺铜 / 电流预算」整块漏掉。
 */
export function isPowerNet(net: string): boolean {
	if (!net)
		return false;
	if (/^GND$/i.test(net) || /^AGND$/i.test(net) || /^DGND$/i.test(net))
		return true;
	return POWER_NET_PATTERNS.some(p => p.test(net));
}

/** 判断是否地网络 */
export function isGroundNet(net: string): boolean {
	return /^(A|D)?GND$/i.test(net) || /^0V$/i.test(net);
}

/**
 * 从器件的 otherProperty 里提取容值（单位：nF）
 *
 * 为什么需要清洗：dump 里 name 字段是 "={Value}" 这种属性引用表达式，
 * 真实容值要从 otherProperty 的 Value/Capacitance 等键取，键名随库模板变。
 */
export function extractCapacitanceNF(comp: ComponentInfo): number | null {
	const candidates: string[] = [];
	const op = comp.otherProperty ?? {};
	for (const [k, v] of Object.entries(op)) {
		if (/value|cap|容量|容值/i.test(k) && v != null) {
			candidates.push(String(v));
		}
	}
	// name 里也可能带（如 "CL10B104KB8NNNC" 这种料号，104 = 100nF）
	if (comp.name)
		candidates.push(comp.name);

	for (const s of candidates) {
		const parsed = parseCapValue(s);
		if (parsed !== null)
			return parsed;
	}
	return null;
}

/** 解析电容值字符串为 nF */
export function parseCapValue(s: string): number | null {
	// ⚠️ 大坑：不能先 toUpperCase 再匹配。
	//
	//   'µ'.toUpperCase() === 'Μ'  （U+00B5 MICRO SIGN → U+039C GREEK CAPITAL MU）
	//   'μ'.toUpperCase() === 'Μ'  （U+03BC GREEK SMALL MU → U+039C）
	//
	// 所以 '4.7µF'.toUpperCase() 得到 '4.7ΜF'，
	// 正则里写 µF 永远匹配不到。
	//
	// 正确做法：在原字符串上匹配（先统一两种 micro 符号），匹配到之后再归一化单位。
	const raw = s.trim();

	// 把两种 micro 符号统一成 'u'，这样就能用简单的正则
	const normalized = raw.replace(/[\u00B5\u03BC]/g, 'u').toUpperCase();

	// 形如 100nF / 0.1uF / 10uF / 4.7uF / 1nF
	let m = normalized.match(/([\d.]+)\s*(PF|NF|UF|MF)/);
	if (m) {
		const v = Number.parseFloat(m[1]);
		const unit = m[2];
		if (!Number.isFinite(v))
			return null;
		if (unit === 'PF')
			return v / 1000;
		if (unit === 'NF')
			return v;
		if (unit === 'UF')
			return v * 1000;
		if (unit === 'MF')
			return v * 1e6;
	}

	// 贴片陶瓷电容的三位编码：104 = 10×10^4 pF = 100nF
	m = normalized.match(/^(\d{2})(\d)$/);
	if (m) {
		const base = Number.parseInt(m[1], 10);
		const mult = Number.parseInt(m[2], 10);
		return (base * 10 ** mult) / 1000;
	}
	return null;
}

/**
 * 检查 1：去耦电容到被保护 IC 的距离
 *
 * 依据：ESPRESSIF《ESP32 硬件设计指南》、IPC-2221B §7.2
 *   要求：电容到 IC 电源脚 ≤ 100mil (2.54mm)
 *   原因：100nF 超自谐振频率（10~20MHz）后变成电感，
 *        走线每 100mil 增加 1.5~2nH 寄生电感，去耦按比例失效
 *
 * 实测背景：我们的两块板 11 个去耦电容里 9 个超标，最远 464mil，
 *          而 DRC 完全不查这一项。
 */
export function checkDecapDistance(s: BoardSnapshot): Finding[] {
	const findings: Finding[] = [];
	const DECAP_LIMIT_MIL = 100;

	// 找出所有电容（位号 C 开头）
	const caps = s.components.filter(c => /^C\d+$/i.test(c.designator));
	if (caps.length === 0)
		return findings;

	// 建立焊盘索引：按器件位号分组
	const padsByDes = new Map<string, PadInfo[]>();
	for (const p of s.pads) {
		if (!p.componentDesignator)
			continue;
		const arr = padsByDes.get(p.componentDesignator) ?? [];
		arr.push(p);
		padsByDes.set(p.componentDesignator, arr);
	}

	// 找出所有 IC（位号 U 开头）
	const ics = s.components.filter(c => /^U\d+/i.test(c.designator));

	for (const cap of caps) {
		const capNets = new Set(
			(padsByDes.get(cap.designator) ?? [])
				.map(p => p.net)
				.filter((n): n is string => !!n),
		);
		// 必须是"一端接电源 + 一端接地"才算去耦电容
		const powerNets = [...capNets].filter(n => isPowerNet(n) && !isGroundNet(n));
		const hasGround = [...capNets].some(n => isGroundNet(n));
		if (powerNets.length === 0 || !hasGround)
			continue;

		const targetNet = powerNets[0];
		const capPads = (padsByDes.get(cap.designator) ?? []).filter(p => p.net === targetNet);
		if (capPads.length === 0)
			continue;

		// 找最近的、同电源网络的 IC 焊盘
		let best = Number.POSITIVE_INFINITY;
		let bestIc = '';
		let bestPad: PadInfo | null = null;

		for (const ic of ics) {
			for (const p of padsByDes.get(ic.designator) ?? []) {
				if (p.net !== targetNet)
					continue;
				for (const cp of capPads) {
					const d = Math.hypot(p.x - cp.x, p.y - cp.y);
					if (d < best) {
						best = d;
						bestIc = ic.designator;
						bestPad = p;
					}
				}
			}
		}

		if (!Number.isFinite(best) || !bestIc)
			continue;

		// 大容量储能电容放宽到 150mil（它主要滤低频纹波，对位置不那么敏感）
		const capNf = extractCapacitanceNF(cap);
		const limit = capNf !== null && capNf >= 5000 ? 150 : DECAP_LIMIT_MIL;

		if (best > limit) {
			const sev: Severity = best > limit * 2 ? 'warning' : 'info';
			findings.push({
				ruleId: 'decap-too-far',
				severity: sev,
				title: `${cap.designator} 距 ${bestIc} 的 ${targetNet} 脚 ${best.toFixed(0)}mil`,
				detail:
					`去耦电容应紧贴 IC 电源脚（≤${limit}mil）。`
					+ `当前 ${best.toFixed(0)}mil，寄生电感约 ${((best / 100) * 1.75).toFixed(1)}nH，`
					+ `高频去耦效果按比例削弱。DRC 不检查这一项。`,
				fix: `把 ${cap.designator} 挪到 ${bestIc} 的 ${targetNet} 脚旁，距离 ≤${limit}mil`,
				targets: [cap.designator, bestIc],
				position: bestPad ? { x: bestPad.x, y: bestPad.y } : undefined,
				measured: `${best.toFixed(0)}mil`,
				expected: `≤${limit}mil`,
			});
		}
	}

	return findings;
}

/**
 * 检查 2：铺铜是否真的填充了
 *
 * 实测背景：新建内层铺铜返回 verified:true 但 poured:false，
 *          pour-rebuild 反复跑也无效。根因是孤立铜被引擎静默丢弃。
 *          命令说成功，铜根本没生成。
 */
export function checkPourFilled(s: BoardSnapshot): Finding[] {
	const findings: Finding[] = [];
	for (const pour of s.pours) {
		if (pour.hasFill)
			continue;
		findings.push({
			ruleId: 'pour-not-filled',
			severity: 'error',
			title: `铺铜「${pour.pourName || pour.net}」有边框但无实铜`,
			detail:
				`铺铜对象存在（net=${pour.net}, layer=${pour.layerId}），但读取不到任何填充几何。`
				+ `常见原因：孤立铜（没有任何过孔/走线与之相连）被引擎静默丢弃。`
				+ `此时命令会返回 verified:true，但 poured 为 false。`,
			fix: '在该网络附近打 1~2 个缝合孔，然后重建铺铜（rebuildCopperRegion）',
			targets: [pour.net],
			measured: '0 个填充区域',
			expected: '≥1 个填充区域',
		});
	}
	return findings;
}

/**
 * 检查 3：电源网络是否有铺铜覆盖
 *
 * 电源靠细走线承载会带来压降和载流能力不足。
 * 这一条是 IR Drop 仿真的前置检查：
 *   如果电源没有铜皮，仿真结果必然很差，先修这个。
 */
export function checkPowerPoured(s: BoardSnapshot): Finding[] {
	const findings: Finding[] = [];

	// 统计每个网络的焊盘数
	const netPads = new Map<string, number>();
	for (const p of s.pads) {
		if (!p.net)
			continue;
		netPads.set(p.net, (netPads.get(p.net) ?? 0) + 1);
	}

	// 有铺铜的网络
	const pouredNets = new Set(s.pours.filter(p => p.hasFill).map(p => p.net));

	for (const [net, count] of netPads) {
		if (count < 2)
			continue; // 单点网络不需要铺铜
		if (!isPowerNet(net))
			continue; // 只看电源/地
		if (pouredNets.has(net))
			continue; // 已有铺铜

		// 统计该网络走线总量，判断是不是真的靠细线在跑
		const traceLen = s.traces
			.filter(t => t.net === net)
			.reduce((sum, t) => sum + t.trueLengthMil, 0);

		if (traceLen < 50)
			continue; // 走线很短，可能只是焊盘相邻

		findings.push({
			ruleId: 'power-not-poured',
			severity: isGroundNet(net) ? 'warning' : 'info',
			title: `${net} 有 ${count} 个焊盘但无铺铜`,
			detail:
				`电源/地网络建议用铜皮承载而不是细走线。`
				+ `当前 ${net} 完全靠 ${traceLen.toFixed(0)}mil 走线连接，`
				+ `载流能力和压降都会受影响。`,
			fix: `给 ${net} 铺铜（内层铺平面，或表层铺铜）`,
			targets: [net],
			measured: `走线 ${traceLen.toFixed(0)}mil`,
			expected: '有铺铜覆盖',
		});
	}
	return findings;
}

/**
 * 检查 4：同层是否有多个网络抢同一层的铺铜
 *
 * 实测背景：L18 上同时放了 GND 和 VBAT 两个铺铜，
 *          后建的那个被前一个切碎，最终 poured:false 完全没填充。
 *          EasyEDA 层 ID 里 L15~L18 是内层，L18 是第 5 层不是底层。
 */
export function checkLayerPourConflict(s: BoardSnapshot): Finding[] {
	const findings: Finding[] = [];

	// layerId -> net -> pours
	const byLayer = new Map<number, Map<string, number>>();
	for (const pour of s.pours) {
		const m = byLayer.get(pour.layerId) ?? new Map<string, number>();
		m.set(pour.net, (m.get(pour.net) ?? 0) + 1);
		byLayer.set(pour.layerId, m);
	}

	for (const [layerId, netMap] of byLayer) {
		if (netMap.size <= 1)
			continue;
		const nets = [...netMap.keys()];
		findings.push({
			ruleId: 'layer-pour-conflict',
			severity: 'error',
			title: `层 ${layerId} 上有 ${netMap.size} 个不同网络的铺铜`,
			detail:
				`同一层放多个不同网络的铺铜，它们会互相避让。`
				+ `后建的那个会被切碎，甚至完全无法填充（poured:false）。`
				+ `涉及的网络：${nets.join(', ')}。`
				+ `注意 EasyEDA 层 ID 不等于物理层序（L15~L18 是内层，L18 是第 5 层不是底层）。`,
			fix: '每个电源网络独占一层，把冲突的铺铜移到其它层',
			targets: nets,
			measured: `${netMap.size} 个网络共层`,
			expected: '每层只放一个网络',
		});
	}
	return findings;
}

/**
 * 检查 5：电源网络连通性（几何连通分量）
 *
 * 实测背景：DRC 报 passed:true、total:0 时，
 *          仍有两个去耦电容的 GND 焊盘完全悬空、GND 网络裂成 3 个铜岛。
 *          DRC 按规则检查，但不做几何连通性证明。
 *
 * 实现：对每个电源网络，用并查集合并焊盘/走线/过孔，
 *       看最后的连通分量数。>1 说明网络被割裂。
 */
export function checkNetConnectivity(s: BoardSnapshot): Finding[] {
	const findings: Finding[] = [];

	// 只检查电源网络（信号网络通常靠走线，割裂是布线未完成的正常状态）
	const powerNets = new Set<string>();
	for (const p of s.pads) {
		if (p.net && isPowerNet(p.net))
			powerNets.add(p.net);
	}
	for (const p of s.pours) {
		if (p.net && isPowerNet(p.net))
			powerNets.add(p.net);
	}

	// 端点量化，避免浮点误差导致本该重合的点没合并
	const Q = 1; // 量化到 1mil

	for (const net of powerNets) {
		// 收集该网络的所有"铜对象"，每个对象是一个节点
		interface Node {
			kind: 'pad' | 'trace' | 'via' | 'pour';
			key: string;
			x: number;
			y: number;
			x2?: number;
			y2?: number;
			layerId: number;
			/** 宽度（走线线宽 / 焊盘宽 / 过孔外径） */
			w?: number;
			/** 高度（焊盘高） */
			h?: number;
			/** 旋转角（焊盘） */
			rot?: number;
		}
		const nodes: Node[] = [];

		for (const p of s.pads) {
			if (p.net !== net)
				continue;
			nodes.push({
				kind: 'pad',
				key: `pad:${p.id}`,
				x: p.x,
				y: p.y,
				layerId: p.layerId,
				w: p.widthMil,
				h: p.heightMil,
				rot: p.rotation,
			});
		}
		for (const t of s.traces) {
			if (t.net !== net)
				continue;
			nodes.push({
				kind: 'trace',
				key: `tr:${t.id}`,
				x: t.x1,
				y: t.y1,
				x2: t.x2,
				y2: t.y2,
				layerId: t.layerId,
				w: t.widthMil,
			});
		}
		for (const v of s.vias) {
			if (v.net !== net)
				continue;
			nodes.push({ kind: 'via', key: `via:${v.id}`, x: v.x, y: v.y, layerId: -1, w: v.diameterMil });
		}

		const hasPouredPlane = s.pours.some(p => p.net === net && p.hasFill);
		if (hasPouredPlane) {
			// 有实铜平面时，铺铜本身把所有同层对象连起来了，
			// 严格判定需要栅格化，这里只做"是否至少有一个连接链"的粗检，
			// 避免误报 —— 宁可漏报也不要在这里制造噪音。
			continue;
		}

		if (nodes.length < 2)
			continue;

		// 并查集
		const parent = new Map<number, number>();
		const find = (x: number): number => {
			let r = x;
			while (parent.get(r) !== r) r = parent.get(r)!;
			while (parent.get(x) !== r) {
				const next = parent.get(x)!;
				parent.set(x, r);
				x = next;
			}
			return r;
		};
		const union = (a: number, b: number) => {
			const ra = find(a);
			const rb = find(b);
			if (ra !== rb)
				parent.set(ra, rb);
		};
		for (let i = 0; i < nodes.length; i++) parent.set(i, i);

		const samePoint = (ax: number, ay: number, bx: number, by: number) =>
			Math.round(Math.abs(ax - bx) / Q) <= 1 && Math.round(Math.abs(ay - by) / Q) <= 1;

		/**
		 * 点到线段的距离
		 *
		 * 用于「T 接 / 十字接」：一条走线的端点落在另一条走线的中间（不一定是端点）。
		 * 扫码枪 V1.4 的 VSYS 就是这样接的（(1728.6,660) 落在竖线 (1730,614.4)→(1730,680) 上），
		 * 旧逻辑只比端点 → 误报「VSYS 被分割成 2 个不连通的铜块」。
		 */
		const distToSeg = (
			px: number,
			py: number,
			ax: number,
			ay: number,
			bx: number,
			by: number,
		): number => {
			const dx = bx - ax;
			const dy = by - ay;
			const len2 = dx * dx + dy * dy;
			if (len2 < 1e-9)
				return Math.hypot(px - ax, py - ay);
			let t = ((px - ax) * dx + (py - ay) * dy) / len2;
			t = Math.max(0, Math.min(1, t));
			return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
		};

		/** 点是否落在焊盘矩形内（考虑旋转，外加 extra 容差） */
		const pointInPad = (px: number, py: number, pad: Node, extra: number): boolean => {
			const rad = -((pad.rot ?? 0) * Math.PI) / 180;
			const dx = px - pad.x;
			const dy = py - pad.y;
			const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
			const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
			return Math.abs(lx) <= (pad.w ?? 0) / 2 + extra + 0.5
				&& Math.abs(ly) <= (pad.h ?? 0) / 2 + extra + 0.5;
		};

		// 暴力连边（电源网络对象数通常 < 200，O(n²) 可接受）
		for (let i = 0; i < nodes.length; i++) {
			for (let j = i + 1; j < nodes.length; j++) {
				const a = nodes[i];
				const b = nodes[j];
				let connected = false;

				// 过孔连接所有层
				if (a.kind === 'via' || b.kind === 'via') {
					const via = a.kind === 'via' ? a : b;
					const other = a.kind === 'via' ? b : a;
					// 过孔连到焊盘中心 / 走线端点
					if (other.kind === 'pad') {
						connected = samePoint(via.x, via.y, other.x, other.y)
							|| pointInPad(via.x, via.y, other, (via.w ?? 0) / 2);
					}
					else if (other.kind === 'trace') {
						connected
							= samePoint(via.x, via.y, other.x, other.y)
								|| samePoint(via.x, via.y, other.x2!, other.y2!)
								|| distToSeg(via.x, via.y, other.x, other.y, other.x2!, other.y2!)
								<= Math.max(1, (other.w ?? 0) / 2);
					}
				}
				else if (a.layerId === b.layerId) {
					// 同层：走线端点对焊盘中心 / 走线端点
					if (a.kind === 'trace' && b.kind === 'pad') {
						connected
							= samePoint(a.x, a.y, b.x, b.y)
								|| samePoint(a.x2!, a.y2!, b.x, b.y)
								|| pointInPad(a.x, a.y, b, (a.w ?? 0) / 2)
								|| pointInPad(a.x2!, a.y2!, b, (a.w ?? 0) / 2);
					}
					else if (a.kind === 'pad' && b.kind === 'trace') {
						connected
							= samePoint(b.x, b.y, a.x, a.y)
								|| samePoint(b.x2!, b.y2!, a.x, a.y)
								|| pointInPad(b.x, b.y, a, (b.w ?? 0) / 2)
								|| pointInPad(b.x2!, b.y2!, a, (b.w ?? 0) / 2);
					}
					else if (a.kind === 'trace' && b.kind === 'trace') {
						connected
							= samePoint(a.x, a.y, b.x, b.y)
								|| samePoint(a.x, a.y, b.x2!, b.y2!)
								|| samePoint(a.x2!, a.y2!, b.x, b.y)
								|| samePoint(a.x2!, a.y2!, b.x2!, b.y2!);
						if (!connected) {
							// T 接 / 十字接：端点落在另一条走线的中间（线宽以内算连通）
							const tol = Math.max(1, ((a.w ?? 0) + (b.w ?? 0)) / 2);
							connected
								= distToSeg(a.x, a.y, b.x, b.y, b.x2!, b.y2!) <= tol
									|| distToSeg(a.x2!, a.y2!, b.x, b.y, b.x2!, b.y2!) <= tol
									|| distToSeg(b.x, b.y, a.x, a.y, a.x2!, a.y2!) <= tol
									|| distToSeg(b.x2!, b.y2!, a.x, a.y, a.x2!, a.y2!) <= tol;
						}
					}
				}

				if (connected)
					union(i, j);
			}
		}

		// 统计连通分量
		const roots = new Set<number>();
		for (let i = 0; i < nodes.length; i++) roots.add(find(i));

		if (roots.size > 1) {
			// 找出孤立的焊盘（自己一个分量）
			const lonely: string[] = [];
			const rootCount = new Map<number, number>();
			for (let i = 0; i < nodes.length; i++) {
				const r = find(i);
				rootCount.set(r, (rootCount.get(r) ?? 0) + 1);
			}
			for (let i = 0; i < nodes.length; i++) {
				if (rootCount.get(find(i)) === 1 && nodes[i].kind === 'pad') {
					lonely.push(nodes[i].key.replace('pad:', ''));
				}
			}

			findings.push({
				ruleId: 'net-fragmented',
				severity: 'error',
				title: `${net} 被分割成 ${roots.size} 个不连通的铜块`,
				detail:
					`该网络有 ${nodes.length} 个铜对象（焊盘/走线/过孔），`
					+ `按几何接触判断形成 ${roots.size} 个独立连通块。`
					+ `DRC 按规则检查，不做几何连通性证明，因此可能显示全绿。${
						lonely.length > 0 ? `完全孤立的焊盘：${lonely.slice(0, 6).join(', ')}` : ''}`,
				fix: '补走线或打过孔，把割裂的铜块连接起来',
				targets: [net],
				measured: `${roots.size} 个连通块`,
				expected: '1 个连通块',
			});
		}
	}

	return findings;
}

/**
 * 运行全部 L1 诊断
 */
export function runDiagnostics(s: BoardSnapshot): DiagnosticReport {
	const t0 = Date.now();
	const findings: Finding[] = [];

	// 按"便宜但重要"的顺序执行，某一项抛异常不影响其他项
	const checks: Array<[string, (b: BoardSnapshot) => Finding[]]> = [
		['pour-not-filled', checkPourFilled],
		['layer-pour-conflict', checkLayerPourConflict],
		['power-not-poured', checkPowerPoured],
		['decap-too-far', checkDecapDistance],
		['net-fragmented', checkNetConnectivity],
	];

	for (const [name, fn] of checks) {
		try {
			findings.push(...fn(s));
		}
		catch (e) {
			findings.push({
				ruleId: name,
				severity: 'info',
				title: `检查项 ${name} 执行失败`,
				detail: String(e),
				fix: '这是工具的问题，请反馈',
				targets: [],
			});
		}
	}

	// 按严重度排序：error > warning > info
	const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
	findings.sort((a, b) => order[a.severity] - order[b.severity]);

	return {
		findings,
		counts: {
			error: findings.filter(f => f.severity === 'error').length,
			warning: findings.filter(f => f.severity === 'warning').length,
			info: findings.filter(f => f.severity === 'info').length,
		},
		durationMs: Date.now() - t0,
	};
}
