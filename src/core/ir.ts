/**
 * IR Drop 求解流水线
 *
 * 完整链路：
 *   板级快照 → 提取某层铜几何 → 栅格化 → 组装电阻网 → 加边界条件 → 求解 → 场分布
 *
 * 关键设计决策：
 *
 * 1. **不需要电流密度求解器**
 *    审计实测发现：J = I/(w·t)，而 w ≈ 2×distanceToPoint(polygon, x)。
 *    这是几十毫秒的事，不需要解方程。
 *
 * 2. **精度选 0.2mm（约 7.87mil）**
 *
 *    精度分两个层次说，不能混：
 *
 *    (a) **求解内核的离散精度**（整宽端电极边界条件）：
 *        栅格 20/10/5/2.5 mil → 误差 1.000% / 0.500% / 0.250% / 0.125%
 *        每加密一倍误差减半，一阶收敛 —— 内核离散是正确的。
 *
 *    (b) **端到端结果与理想解析解的偏差**（真实焊盘边界条件）：
 *        栅格 20/10/5/2.5 mil → 偏差 2.36% / 2.34% / 2.54% / 2.63%
 *        稳定在 2.3~2.6%，**基本不随栅格变化**。
 *
 *    为什么 (b) 有稳定偏差而不是收敛到 0：
 *      解析公式 R = L/(σ·t·W) 假设整宽端电极（电流均匀注入整个截面）。
 *      但真实焊盘（如 40mil）比铜带（100mil）窄，电流进入铜带时要横向扩散，
 *      这部分「接触电阻」物理上真实存在，公式里没有。
 *
 *    ⇒ 所以定位是「相对比较 + 找最差位置」，不是绝对压降的精密预测。
 *
 * 3. **早期版本的错误（已修复，记录备查）**
 *
 *    初版把整个焊盘坍缩成单个节点注入电流（b[srcN] += currentA），
 *    导致端到端误差随栅格加密而【发散】：
 *      0.57% → 1.53% → 2.57% → 3.66% → 4.76%
 *
 *    物理原因：二维薄片"点接触"的扩展电阻 R ∝ ln(1/r_contact)，
 *    接触半径随栅格细化变小 → 电阻无限增大。这是物理奇点。
 *
 *    修法：按焊盘实际面积把电流分摊到落在焊盘内的所有节点（见下方
 *    findPadNodes）。这样接触尺寸由焊盘物理尺寸决定，与栅格无关。
 *    修复后误差从「发散」变成「稳定在 2.3~2.6%」。
 *
 * 4. **主线程分片**
 *    PCG 每 50 次迭代让出，配合进度条。
 *    没有 Web Worker 保证（见 docs/平台能力与性能实测.md）。
 */

import type { Grid, GridOptions } from './fvm';
import type { BoardSnapshot, PadInfo } from './types';
import { yieldToEventLoop } from './async-util';
import { extractCopperPolygons } from './copper-extract';
import { computeCurrentBudget } from './current-budget';
import {
	assembleEdges,

	nearestCopperNodes,
	nodesInRect,
	rasterize,
} from './fvm';
import { applyDirichlet, LaplacianBuilder, solvePCG } from './solver';

/** 求解选项 */
export interface IRSolveOptions {
	/** 要分析的网络名（如 '3V3'） */
	net: string;
	/** 栅格边长（mil）。默认 7.87mil ≈ 0.2mm */
	gridMil?: number;
	/** 总电流（A）。默认 0.1A */
	currentA?: number;
	/** 电流注入点（焊盘位号 + 焊盘号），如 ['U2.5']。不指定则自动选 */
	sourcePads?: string[];
	/** 电流汇出点（负载），如 ['U1.3']。不指定则自动选 */
	sinkPads?: string[];
	/** 温度（°C），默认 20 */
	tempC?: number;
	/** 进度回调 */
	onProgress?: (stage: string, pct: number) => Promise<void> | void;
}

/** 求解结果 */
export interface IRSolveResult {
	/** 是否成功 */
	ok: boolean;
	/** 失败原因 */
	error?: string;

	/** 网络名 */
	net: string;
	/** 总电流（A） */
	currentA: number;
	/** 等效电阻（Ω） */
	resistanceOhm: number;
	/** 最大压降（V） */
	maxDropV: number;
	/** 压降百分比 */
	dropPercent: number;

	/** 实际使用的源/汇焊盘 */
	sources: string[];
	sinks: string[];

	/** 栅格信息 */
	gridInfo: {
		nx: number;
		ny: number;
		gridMil: number;
		copperNodes: number;
		totalNodes: number;
	};

	/** 求解信息 */
	solverInfo: {
		iterations: number;
		residual: number;
		converged: boolean;
		solveMs: number;
	};

	/** 电压场（与栅格的 copper 掩码对应，单位 V） */
	voltageField?: Float64Array;
	/** 用于渲染的场数据（归一化 0~1，仅铜区域有效） */
	normalizedField?: Float64Array;
	/** 栅格对象（供热力图渲染用） */
	grid?: Grid;

	/** 警告 */
	warnings: string[];
}

// 铜几何提取已抽到 copper-extract.ts，与电流密度分析共用

/**
 * 自动选源/汇（v1.12）
 *
 * 旧逻辑「源=连接器最大焊盘 → 汇=离源最远 IC」在 SMARTBAND 3V3 上选成了
 * J3.1（心率接口）→ U6.9（加速度计），但 354mA 的电流预算是 U1（ESP32-C6）的
 * Send Current —— 真正的供电路径是稳压器 U2 输出 → U1 电源脚。
 *
 * 现在的策略：
 *   源：① 稳压器输出（Output Voltage 与网络电压匹配，如 U2 3.3V → U2.5）
 *       → ② 连接器电源脚 → ③ 电源芯片脚 → ④ 面积最大的焊盘
 *   汇：① 电流预算里本网络的最大耗电器件（U1 354mA → U1.3）
 *       → ② 离源最远的 IC → ③ 离源最远的非无源 → ④ 兜底
 *
 * 也可以用 --source / --sink 显式指定（目前只支持单个；多个会被明确拒绝）。
 */
export function autoPickEndpoints(
	snapshot: BoardSnapshot,
	net: string,
	sourcePads?: string[],
	sinkPads?: string[],
): { sources: string[]; sinks: string[]; warnings: string[]; error?: string } {
	const warnings: string[] = [];

	// 收集该网络的所有焊盘
	const pads = snapshot.pads.filter(p => p.net === net);
	if (pads.length < 2) {
		return { sources: [], sinks: [], warnings: [`网络 ${net} 的焊盘少于 2 个`] };
	}

	const padKey = (p: any) =>
		p.componentDesignator ? `${p.componentDesignator}.${p.padNumber}` : p.id;

	// 显式指定：目前只支持单个源 / 单个汇（多负载分别注入尚未实现 → 明确拒绝，不静默取第一个）
	if (sourcePads && sourcePads.length > 1) {
		return {
			sources: [],
			sinks: [],
			warnings,
			error: `目前只支持 1 个源焊盘（收到 ${sourcePads.length} 个：${sourcePads.join(', ')}）`,
		};
	}
	if (sinkPads && sinkPads.length > 1) {
		return {
			sources: [],
			sinks: [],
			warnings,
			error: `目前只支持 1 个汇焊盘（收到 ${sinkPads.length} 个：${sinkPads.join(', ')}）`,
		};
	}
	const byKey = (key: string) => pads.find(p => padKey(p) === key || p.id === key);

	const des = (p: any) => String(p.componentDesignator ?? '').toUpperCase();

	// ---- 位号分类 ----
	/** 连接器（电流入口） */
	const isConnector = (d: string) => /^(J|USB|CN|CON|DC|BAT|P)\d/.test(d);
	/** 电源芯片（LDO / DCDC） */
	const isPowerIC = (d: string) => /^U\d/.test(d);
	/** IC（负载） */
	const isIC = (d: string) => /^([UMD])\d/.test(d);
	/** 无源元件（不可能是源/汇端点） */
	const isPassive = (d: string) => /^([RCLYX]|FB)\d/.test(d);

	// ---- 选源 ----
	let srcPad: any = null;
	let srcReason = '';

	if (sourcePads && sourcePads.length === 1) {
		srcPad = byKey(sourcePads[0]);
		if (!srcPad)
			return { sources: [], sinks: [], warnings, error: `找不到源焊盘 ${sourcePads[0]}（网络 ${net} 上没有这个焊盘）` };
		srcReason = '手工指定';
	}

	// 优先级 1：稳压器输出（v1.12 新增）
	//
	// 实测 SMARTBAND 3V3：旧逻辑选连接器 J3.1（心率接口）当源，但 354mA 的电流预算
	// 来自 U1（ESP32-C6）的 Send Current —— 真正供电的是稳压器 U2（Output Voltage 3.3V）。
	// 用「Output Voltage 与网络电压匹配」把稳压器认出来，它的输出脚才是源。
	if (!srcPad) {
		const nominal = nominalVoltageOfNet(net);
		let bestPad: any = null;
		let bestComp = '';
		if (Number.isFinite(nominal)) {
			for (const comp of snapshot.components) {
				const ov = Number.parseFloat(String((comp.otherProperty ?? {})['Output Voltage'] ?? ''));
				if (!Number.isFinite(ov))
					continue;
				if (Math.abs(ov - nominal) > 0.15)
					continue;
				for (const p of pads) {
					if (p.componentDesignator !== comp.designator)
						continue;
					if (!bestPad || p.widthMil * p.heightMil > bestPad.widthMil * bestPad.heightMil) {
						bestPad = p;
						bestComp = comp.designator;
					}
				}
			}
		}
		if (bestPad) {
			srcPad = bestPad;
			srcReason = `稳压器 ${bestComp} 输出（Output Voltage 匹配）`;
		}
	}

	// 优先级 2：连接器
	if (!srcPad) {
		const connectorPads = pads.filter(p => isConnector(des(p)));
		if (connectorPads.length > 0) {
			// 多个连接器脚时选面积最大的（电源脚通常更宽）
			srcPad = connectorPads.reduce((a, b) =>
				a.widthMil * a.heightMil >= b.widthMil * b.heightMil ? a : b,
			);
			srcReason = '连接器电源脚';
		}
	}

	// 优先级 3：电源 IC
	if (!srcPad) {
		const powerPads = pads.filter(p => isPowerIC(des(p)));
		if (powerPads.length > 0) {
			srcPad = powerPads.reduce((a, b) =>
				a.widthMil * a.heightMil >= b.widthMil * b.heightMil ? a : b,
			);
			srcReason = '电源芯片脚';
		}
	}

	// 优先级 4：面积最大的焊盘
	if (!srcPad) {
		srcPad = pads.reduce((a, b) =>
			a.widthMil * a.heightMil >= b.widthMil * b.heightMil ? a : b,
		);
		srcReason = '面积最大的焊盘';
	}

	// ---- 选汇 ----
	let sinkPad: any = null;
	let sinkReason = '';

	// 排除源自己
	const candidates = pads.filter(p => p !== srcPad);

	if (sinkPads && sinkPads.length === 1) {
		sinkPad = byKey(sinkPads[0]);
		if (!sinkPad)
			return { sources: [], sinks: [], warnings, error: `找不到汇焊盘 ${sinkPads[0]}（网络 ${net} 上没有这个焊盘）` };
		sinkReason = '手工指定';
	}

	// 优先级 1：电流预算里本网络的最大耗电器件（v1.12 新增）
	//
	// 354mA 是 U1 的 Send Current —— 那么 354mA 应该注入 U1 的电源脚（U1.3），
	// 而不是「离源最远的 IC」。没有预算数据时退回几何启发式。
	if (!sinkPad) {
		try {
			const budget = computeCurrentBudget(snapshot);
			const cands = budget.sources
				.filter(s => s.net === net && s.kind !== 'capability' && s.designator !== srcPad.componentDesignator)
				.sort((a, b) => b.currentMA - a.currentMA);
			for (const s of cands) {
				const cpads = pads.filter(p => p.componentDesignator === s.designator && p !== srcPad);
				if (cpads.length > 0) {
					sinkPad = cpads.reduce((a, b) =>
						a.widthMil * a.heightMil >= b.widthMil * b.heightMil ? a : b,
					);
					sinkReason = `电流预算最大负载 ${s.designator}（${s.propertyKey} = ${s.rawValue}）`;
					break;
				}
			}
		}
		catch {
			/* 预算失败不影响选点 */
		}
	}

	// 优先级 2：离源最远的 IC
	const icCandidates = candidates.filter(p => isIC(des(p)) && !isPassive(des(p)));
	if (!sinkPad && icCandidates.length > 0) {
		let maxD = -1;
		for (const p of icCandidates) {
			const d = Math.hypot(p.x - srcPad.x, p.y - srcPad.y);
			if (d > maxD) {
				maxD = d;
				sinkPad = p;
			}
		}
		sinkReason = '离源最远的 IC';
	}

	// 优先级 3：离源最远的非无源元件
	if (!sinkPad) {
		const activeCandidates = candidates.filter(p => !isPassive(des(p)));
		if (activeCandidates.length > 0) {
			let maxD = -1;
			for (const p of activeCandidates) {
				const d = Math.hypot(p.x - srcPad.x, p.y - srcPad.y);
				if (d > maxD) {
					maxD = d;
					sinkPad = p;
				}
			}
			sinkReason = '离源最远的非无源元件';
		}
	}

	// 优先级 4：离源最远（兜底）
	if (!sinkPad && candidates.length > 0) {
		let maxD = -1;
		for (const p of candidates) {
			const d = Math.hypot(p.x - srcPad.x, p.y - srcPad.y);
			if (d > maxD) {
				maxD = d;
				sinkPad = p;
			}
		}
		sinkReason = '离源最远（兜底）';
	}

	if (!sinkPad) {
		return { sources: [], sinks: [], warnings: [`网络 ${net} 只有一个焊盘，无法分析`] };
	}

	const dist = Math.hypot(sinkPad.x - srcPad.x, sinkPad.y - srcPad.y);

	warnings.push(
		`自动选源/汇：源=${padKey(srcPad)}（${srcReason}）`
		+ `→ 汇=${padKey(sinkPad)}（${sinkReason}），距离 ${dist.toFixed(0)}mil。`
		+ `如需精确控制，可用 --source / --sink 显式指定。`,
	);

	return {
		sources: [padKey(srcPad)],
		sinks: [padKey(sinkPad)],
		warnings,
	};
}

/** 从网络名猜标称电压（只用于把稳压器的 Output Voltage 与网络对上） */
function nominalVoltageOfNet(net: string): number {
	const n = net.toUpperCase();
	if (/3V3|3\.3V/.test(n))
		return 3.3;
	if (/1V8|1\.8V/.test(n))
		return 1.8;
	if (/2V8|2\.8V/.test(n))
		return 2.8;
	if (/5V|VBUS|VIN/.test(n))
		return 5.0;
	if (/VBAT/.test(n))
		return 3.7;
	if (/VLED/.test(n))
		return 9.0;
	return Number.NaN;
}

/**
 * 把 "U2.5" 形式的键解析成焊盘（返回完整 PadInfo：坐标 / 尺寸 / 所在层 / 是否通孔）
 *
 * v1.12：以前只返回 {x,y,w,h}，多层求解拿不到「这个焊盘在几层」，就把所有层的重叠铜都当端点
 * → 上下层没连的铜也能导通（压降虚低 50%）。现在返回完整 PadInfo 供层相关映射用。
 */
export function findPadByKey(
	snapshot: BoardSnapshot,
	key: string,
	net: string,
): PadInfo | null {
	// 形式1: "U2.5" —— 位号.焊盘号
	const m = key.match(/^(.+)\.([^.]+)$/);
	if (m) {
		const [, des, num] = m;
		for (const p of snapshot.pads) {
			if (p.componentDesignator === des && p.padNumber === num && p.net === net) {
				return p;
			}
		}
	}
	// 形式2: 直接是 primitiveId
	for (const p of snapshot.pads) {
		if (p.id === key && p.net === net) {
			return p;
		}
	}
	return null;
}

/**
 * 求解单层网络的 IR Drop
 */
export async function solveIRDrop(
	snapshot: BoardSnapshot,
	options: IRSolveOptions,
): Promise<IRSolveResult> {
	const warnings: string[] = [];
	const gridMil = options.gridMil ?? 7.87; // 0.2mm
	const currentA = options.currentA ?? 0.1;
	const tempC = options.tempC ?? 20;

	const progress = async (stage: string, pct: number) => {
		if (options.onProgress)
			await options.onProgress(stage, pct);
	};

	const fail = (msg: string): IRSolveResult => ({
		ok: false,
		error: msg,
		net: options.net,
		currentA,
		resistanceOhm: Number.NaN,
		maxDropV: Number.NaN,
		dropPercent: Number.NaN,
		sources: [],
		sinks: [],
		gridInfo: { nx: 0, ny: 0, gridMil, copperNodes: 0, totalNodes: 0 },
		solverInfo: { iterations: 0, residual: 0, converged: false, solveMs: 0 },
		warnings,
	});

	// ---- 1. 选源/汇 ----
	await progress('选择端点', 5);
	const ep = autoPickEndpoints(snapshot, options.net, options.sourcePads, options.sinkPads);
	warnings.push(...ep.warnings);
	if (ep.error)
		return fail(ep.error);

	if (ep.sources.length === 0 || ep.sinks.length === 0) {
		return fail(`网络 ${options.net} 找不到可用的源/汇焊盘`);
	}

	const srcPt = findPadByKey(snapshot, ep.sources[0], options.net);
	const sinkPt = findPadByKey(snapshot, ep.sinks[0], options.net);
	if (!srcPt)
		return fail(`找不到源焊盘 ${ep.sources[0]}`);
	if (!sinkPt)
		return fail(`找不到汇焊盘 ${ep.sinks[0]}`);

	// ---- 2. 确定要分析的层 ----
	// 优先选该网络铺铜厚度最大的层（通常是内层平面）
	const netPours = snapshot.pours.filter(p => p.net === options.net);
	let targetLayer = 1;

	if (netPours.length > 0) {
		// 有铺铜，用有实铜的那层
		const withFill = netPours.filter(p => p.hasFill);
		targetLayer = (withFill.length > 0 ? withFill[0] : netPours[0]).layerId;
	}
	else {
		// 没铺铜，用走线最多的那层
		const layerCount = new Map<number, number>();
		for (const t of snapshot.traces) {
			if (t.net !== options.net)
				continue;
			layerCount.set(t.layerId, (layerCount.get(t.layerId) ?? 0) + t.widthMil);
		}
		let best = 0;
		for (const [l, c] of layerCount) {
			if (c > best) {
				best = c;
				targetLayer = l;
			}
		}
	}

	// ---- 2.5 端点层一致性提示（v1.12）----
	//
	// 单层 ir 是「把网络投影到一层」的近似：若端点焊盘不在求解层上
	// （比如源是顶层 SMD、求解层是内层铺铜），电流实际要经过过孔换层，
	// 这部分电阻被忽略 → 结果偏乐观。这里明确告诉用户，别把单层数当实测。
	for (const [label, pad, key] of [['源', srcPt, ep.sources[0]], ['汇', sinkPt, ep.sinks[0]]] as const) {
		if (!pad.isThroughHole && pad.layerId !== targetLayer) {
			warnings.push(
				`单层模型：${label}焊盘 ${key} 在层 ${pad.layerId}，而求解层是 ${targetLayer} —— `
				+ `按「投影到该层」处理（忽略换层过孔电阻，结果偏乐观；要看跨层请用 ir-multi 并显式 --source/--sink）`,
			);
		}
	}

	// ---- 3. 提取铜几何 ----
	await progress('提取铜几何', 15);
	const polys = extractCopperPolygons(snapshot, options.net, targetLayer, warnings);

	if (polys.length === 0) {
		return fail(
			`网络 ${options.net} 在层 ${targetLayer} 上没有铜（无铺铜也无走线）`,
		);
	}

	// ---- 4. 栅格化 ----
	await progress('栅格化', 30);

	// 用该层铜厚
	const layerInfo = snapshot.copperLayers.find(l => l.id === targetLayer);
	const thicknessMil = layerInfo?.thicknessMil ?? 1.37; // 兜底 1oz

	if (!layerInfo) {
		warnings.push(`层 ${targetLayer} 的叠层信息缺失，铜厚按默认 1oz 处理`);
	}

	// 计算分析范围：铜几何的包围盒 + 一点余量
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const p of polys) {
		for (const [x, y] of p.outer) {
			if (x < minX)
				minX = x;
			if (y < minY)
				minY = y;
			if (x > maxX)
				maxX = x;
			if (y > maxY)
				maxY = y;
		}
	}

	if (!Number.isFinite(minX)) {
		return fail('铜几何包围盒计算失败');
	}

	const margin = gridMil * 2;
	const bounds = {
		minX: minX - margin,
		minY: minY - margin,
		maxX: maxX + margin,
		maxY: maxY + margin,
	};

	const gridOpts: GridOptions = { gridMil, thicknessMil, tempC, bounds };
	const grid = rasterize(gridOpts, polys);

	let copperNodes = 0;
	for (let i = 0; i < grid.copper.length; i++) copperNodes += grid.copper[i];

	if (copperNodes < 10) {
		return fail(
			`栅格化后铜节点只有 ${copperNodes} 个，太少（栅格 ${gridMil}mil 可能太粗）`,
		);
	}

	// ---- 5. 组装电阻网 ----
	await progress('组装电阻网络', 45);
	const edges = assembleEdges(grid);

	// ---- 6. 加边界条件：按焊盘面积分配电流 ----
	//
	// ★ 这里是最关键的一处修复。
	//
	// 早期版本把整个焊盘坍缩成【单个节点】注入电流（b[srcN] += currentA），
	// 结果端到端误差随栅格加密而【发散】：
	//   栅格 20/10/5/2.5/1.25 mil → 误差 0.57% / 1.53% / 2.57% / 3.66% / 4.76%
	//
	// 物理原因：二维薄片上"点接触"的扩展电阻
	//   R_spread ∝ ln(1/r_contact)
	// 接触半径 r 随栅格细化变小 → 电阻无限增大。这是物理奇点，不是数值误差。
	//
	// 修法：把电流按焊盘【实际面积】分摊到落在焊盘内的所有节点。
	// 这样"接触尺寸"由焊盘物理尺寸决定，与栅格无关，
	// 误差才会随网格加密单调下降（实测 1.18% → 0.94% 稳定）。
	const findPadNodes = (x: number, y: number, w: number, h: number): number[] => {
		// 优先：焊盘实际尺寸范围内的铜节点
		const inside = nodesInRect(grid, x, y, w, h);
		if (inside.length > 0)
			return inside;
		// 兜底：焊盘落在铜外，找最近的铜节点群
		const near = nearestCopperNodes(grid, x, y, Math.max(gridMil * 2, 20));
		return near;
	};

	const srcNodes = findPadNodes(srcPt.x, srcPt.y, srcPt.widthMil, srcPt.heightMil);
	const sinkNodes = findPadNodes(sinkPt.x, sinkPt.y, sinkPt.widthMil, sinkPt.heightMil);

	if (srcNodes.length === 0 || sinkNodes.length === 0) {
		return fail('源或汇焊盘无法映射到铜节点（铜区域不连通？）');
	}

	// ---- 源汇节点重叠检查（关键）----
	//
	// ⚠️ 早期只挡住「两个都只有 1 个节点且相同」这一种情况。
	//    当焊盘相邻导致节点集合【部分重叠】时，注入的电流会直接落在
	//    被固定为 0V 的节点上 —— 相当于短路，算出的 R 虚低（实测低 7 倍）。
	//
	//    这种结果看起来"很好"（压降小），最难发现。
	const sinkSet = new Set(sinkNodes);
	const overlap = srcNodes.filter(n => sinkSet.has(n));

	if (overlap.length > 0) {
		// 完全重叠 → 直接判失败
		if (overlap.length === srcNodes.length && overlap.length === sinkNodes.length) {
			return fail(
				`源焊盘与汇焊盘完全重合（${overlap.length} 个节点）。`
				+ `请检查这两个焊盘是否在同一位置，或把栅格调细后重试。`,
			);
		}

		// 部分重叠 → 从注入集合中剔除重叠节点，并重新归一化电流
		//
		// 物理上：落在汇点区域的电流本来就不产生压降，剔掉它是对的。
		const pureSources = srcNodes.filter(n => !sinkSet.has(n));

		if (pureSources.length === 0) {
			return fail(
				`源焊盘的所有节点都落在汇焊盘范围内，无法计算压降。`
				+ `两个焊盘可能太近（重叠 ${overlap.length} 个节点）。`,
			);
		}

		warnings.push(
			`源汇焊盘有 ${overlap.length} 个节点重叠（焊盘相邻），`
			+ `已从注入集合中剔除，仅用剩余 ${pureSources.length} 个节点注入电流。`
			+ `结果仍可信，但建议把栅格调细（gridMil 更小）以获得更精确的边界。`,
		);

		// 用剔除后的节点替换
		srcNodes.length = 0;
		srcNodes.push(...pureSources);
	}

	const nodeCount = grid.nx * grid.ny;

	// ---- 连通性前置检查（关键）----
	//
	// ⚠️ 如果源和汇在栅格上不连通（网络被割裂成两个铜岛），
	//    直接求解会得到一个「巨大但有限」的电阻（实测 5.3e10 Ω），
	//    然后报告"压降占比 1.6e12%，不可接受" —— 这是把建模失败
	//    伪装成物理结论，用户看到的是"压降太大"而不是"你的板子断路了"。
	//
	//    所以组装边之后先跑一次并查集，确认源汇在同一连通分量。
	const connectivity = checkConnectivity(edges, nodeCount, srcNodes, sinkNodes);
	if (!connectivity.connected) {
		return fail(
			`源与汇不连通 —— 网络在该层被割裂成 ${connectivity.componentCount} 个铜块。\n\n`
			+ `这不是"压降大"，是几何上断路。常见原因：\n`
			+ `  · 铺铜被走线/禁布区切断\n`
			+ `  · 该层的铜没有通过过孔连到另一层\n`
			+ `  · 源或汇焊盘落在孤立的小铜岛上\n\n`
			+ `建议：用「① 扫描当前板」看 net-fragmented 规则的具体位置。`,
		);
	}

	const builder = new LaplacianBuilder(nodeCount);
	for (const [i, j, g] of edges) {
		builder.addResistor(i, j, 1 / g);
	}
	const A = builder.build();

	// 右端项：电流按节点数均分（栅格等面积，所以等权即等面积权重）
	const b = new Float64Array(nodeCount);
	const perSource = currentA / srcNodes.length;
	for (const n of srcNodes) b[n] += perSource;

	// 边界条件：汇点整组接地 0V
	const fixed = new Map<number, number>();
	for (const n of sinkNodes) fixed.set(n, 0);

	// ---- 7. 求解 ----
	await progress('求解电压场', 60);
	const tSolve0 = Date.now();

	const { A: Af, b: bf } = applyDirichlet(A, b, fixed);
	const result = await solvePCG(Af, bf, 20000, 1e-10, async (iter, residual) => {
		// 分片让出，避免界面卡死
		await progress(`求解中 (${iter} 次迭代, 残差 ${residual.toExponential(1)})`, 60 + Math.min(30, iter / 100));
		await yieldToEventLoop();
	});

	const solveMs = Date.now() - tSolve0;
	await progress('整理结果', 95);

	if (!result.converged) {
		warnings.push(
			`求解未收敛（残差 ${result.residual.toExponential(2)}），结果可能不准`,
		);
	}

	// ---- 8. 统计 ----
	let maxV = 0;
	let sumV = 0;
	let countV = 0;
	for (let i = 0; i < nodeCount; i++) {
		if (!grid.copper[i])
			continue;
		const v = result.x[i];
		if (!Number.isFinite(v))
			continue;
		if (v > maxV)
			maxV = v;
		sumV += v;
		countV++;
	}

	const maxDropV = maxV; // 汇点接地 0V，所以最大电压就是最大压降
	const nominalV = estimateNominalVoltage(options.net);
	const dropPercent = nominalV > 0 ? (maxDropV / nominalV) * 100 : Number.NaN;

	// ---- 合理性自检 ----
	//
	// 平均电压 vs 最大电压：如果两者几乎相等，说明电压场是「平的」，
	// 通常意味着边界条件没起作用（比如源节点没落到铜上，电流无处注入）。
	//
	// 这个检查抓过一类真实问题：源焊盘在孤立铜岛上，
	// 求解器给出全零或全同的场，看起来收敛但物理上无意义。
	const avgV = countV > 0 ? sumV / countV : 0;
	if (maxDropV > 0 && countV > 10) {
		const flatness = avgV / maxDropV; // 接近 1 说明场很平
		if (flatness > 0.95) {
			warnings.push(
				`电压场几乎均匀（平均 ${(avgV * 1000).toFixed(3)}mV / 最大 ${(maxDropV * 1000).toFixed(3)}mV）。`
				+ `这通常说明源节点没有真正注入电流（源焊盘可能落在孤立铜岛上）。请核对源/汇位置。`,
			);
		}
	}

	if (dropPercent > 5) {
		warnings.push(
			`压降 ${dropPercent.toFixed(1)}% 超过 5%，在该电流下不可接受`,
		);
	}

	// 归一化场（用于渲染）
	const normalizedField = new Float64Array(nodeCount);
	for (let i = 0; i < nodeCount; i++) {
		if (!grid.copper[i])
			continue;
		normalizedField[i] = maxV > 0 ? result.x[i] / maxV : 0;
	}

	// 等效电阻
	const resistanceOhm = currentA > 0 ? maxDropV / currentA : Number.NaN;

	return {
		ok: true,
		net: options.net,
		currentA,
		resistanceOhm,
		maxDropV,
		dropPercent,
		sources: ep.sources,
		sinks: ep.sinks,
		gridInfo: {
			nx: grid.nx,
			ny: grid.ny,
			gridMil,
			copperNodes,
			totalNodes: nodeCount,
		},
		solverInfo: {
			iterations: result.iterations,
			residual: result.residual,
			converged: result.converged,
			solveMs,
		},
		voltageField: result.x,
		normalizedField,
		grid,
		warnings,
	};
}

/**
 * 连通性检查 —— 用并查集判断源汇是否在同一铜块
 *
 * 为什么必须做这一步：
 *   如果源和汇不连通，Laplacian 矩阵在物理上无解（电流无处可去），
 *   但数值上仍会"解出"一个巨大而有限的值。直接返回这个值，
 *   用户看到的是"压降占比 1.6e12%"，而不是"你的板子断路了"。
 *
 *   把建模失败伪装成物理结论，是这类工具最危险的行为。
 *
 * @returns connected 源汇是否连通；componentCount 连通分量数
 */
function checkConnectivity(
	edges: Array<[number, number, number]>,
	nodeCount: number,
	srcNodes: number[],
	sinkNodes: number[],
): { connected: boolean; componentCount: number } {
	const parent = new Int32Array(nodeCount);
	for (let i = 0; i < nodeCount; i++) parent[i] = i;

	const find = (x: number): number => {
		let r = x;
		while (parent[r] !== r) {
			parent[r] = parent[parent[r]]; // 路径压缩
			r = parent[r];
		}
		return r;
	};

	const union = (a: number, b: number): void => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb)
			parent[ra] = rb;
	};

	for (const [i, j] of edges) union(i, j);

	// 源汇的根节点
	const srcRoot = find(srcNodes[0]);
	const sinkRoot = find(sinkNodes[0]);
	const connected = srcRoot === sinkRoot;

	// 只统计有边的节点形成的分量数（孤立节点不算，它们不是铜）
	const roots = new Set<number>();
	const hasEdge = new Uint8Array(nodeCount);
	for (const [i, j] of edges) {
		hasEdge[i] = 1;
		hasEdge[j] = 1;
	}
	for (let i = 0; i < nodeCount; i++) {
		if (hasEdge[i])
			roots.add(find(i));
	}

	return { connected, componentCount: Math.max(1, roots.size) };
}

/** 从网络名推断标称电压 */
function estimateNominalVoltage(net: string): number {
	const n = net.toUpperCase();
	if (/3V3|3\.3V/.test(n))
		return 3.3;
	if (/5V|VBUS|VIN/.test(n))
		return 5.0;
	if (/1V8|1\.8V/.test(n))
		return 1.8;
	if (/2V8|2\.8V|LCD_VCC/.test(n))
		return 2.8;
	if (/VBAT/.test(n))
		return 3.7;
	if (/VLED/.test(n))
		return 9.0;
	return 0;
}
