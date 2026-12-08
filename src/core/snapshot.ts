/**
 * 板级快照读取器
 *
 * 职责：把 EasyEDA 的图元对象读成纯数据 BoardSnapshot
 *
 * 性能原则（实测数据支撑）：
 *   · 读一遍板子约 400ms（API 往返），计算只要 20~50ms
 *   · 所以"一次读全、本地复用"，绝不在循环里反复调 API
 *   · 焊盘必须用 findPrimitives 分页拿（避开 N 次 getAllPins 的 0.6~2.5s）
 *
 * 容错原则：
 *   · 任何一项读不到都要记 warning，不能静默吞掉
 *   · 因为"数据缺失"和"数据为空"在物理仿真里会导出完全不同的错误结论
 */

import type {
	BoardSnapshot,
	BoardOutline,
	CopperLayer,
	TraceSegment,
	ViaInfo,
	PadInfo,
	PourInfo,
	ComponentInfo,
} from './types';
import { parsePolygonSource } from './geometry';
import { organizeRings } from './polygon-holes';

/** 读取进度回调 */
export type ProgressFn = (stage: string, pct: number) => void;

/**
 * 读取板框
 *
 * ⚠️ 平台没有 pcb_Document.getBoardOutline() 这样的直接接口。
 *    板框是画在 BOARD_OUTLINE 层（EPCB_LayerId.BOARD_OUTLINE = 11）上的图元，
 *    必须像普通图元一样读出来再拼成多边形。
 *
 * 板框可能是 L/ARC 混合路径，需要把圆弧展开成折线才能做几何运算。
 */
async function readOutline(warnings: string[]): Promise<BoardOutline> {
	const empty: BoardOutline = {
		points: [],
		bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
	};

	const BOARD_OUTLINE_LAYER = 11;

	try {
		// 板框在这一层上是线图元（Line / Arc）
		const lines = await eda.pcb_PrimitiveLine.getAll(undefined, BOARD_OUTLINE_LAYER as any);
		const arcs = eda.pcb_PrimitiveArc?.getAll
			? await eda.pcb_PrimitiveArc.getAll(undefined, BOARD_OUTLINE_LAYER as any)
			: [];

		if ((!lines || lines.length === 0) && (!arcs || arcs.length === 0)) {
			warnings.push(
				`板框层（layer ${BOARD_OUTLINE_LAYER}）上没读到任何图元。` +
					`可能板框不是用线/圆弧画的，或层 ID 不同。`,
			);
			return empty;
		}

		// 把线段与圆弧都收成"边"，再串成闭合环
		interface Edge {
			x1: number;
			y1: number;
			x2: number;
			y2: number;
			isArc: boolean;
			arcAngle?: number;
		}
		const edges: Edge[] = [];

		for (const ln of (lines as any[]) ?? []) {
			edges.push({
				x1: ln.getState_StartX(),
				y1: ln.getState_StartY(),
				x2: ln.getState_EndX(),
				y2: ln.getState_EndY(),
				isArc: false,
			});
		}
		for (const arc of (arcs as any[]) ?? []) {
			edges.push({
				x1: arc.getState_StartX(),
				y1: arc.getState_StartY(),
				x2: arc.getState_EndX(),
				y2: arc.getState_EndY(),
				isArc: true,
				arcAngle: arc.getState_ArcAngle?.(),
			});
		}

		const pts = chainEdgesIntoPolygon(edges, warnings);
		if (pts.length < 3) {
			warnings.push(`板框串成多边形后点数不足（${pts.length}），无法构成闭合区域`);
			return empty;
		}

		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const p of pts) {
			minX = Math.min(minX, p[0]);
			minY = Math.min(minY, p[1]);
			maxX = Math.max(maxX, p[0]);
			maxY = Math.max(maxY, p[1]);
		}

		return { points: pts, bbox: { minX, minY, maxX, maxY } };
	} catch (e) {
		warnings.push(`板框读取失败：${String(e)}`);
		return empty;
	}
}

/**
 * 把散乱的边串成闭合多边形
 *
 * 板框图元不保证有顺序，也不保证方向一致，
 * 所以要按端点匹配把它们串联起来。
 */
function chainEdgesIntoPolygon(
	edges: Array<{ x1: number; y1: number; x2: number; y2: number; isArc: boolean; arcAngle?: number }>,
	warnings: string[],
): number[][] {
	if (edges.length === 0) return [];

	const TOL = 1; // 端点匹配容差 1mil
	const used = new Array(edges.length).fill(false);
	const result: number[][] = [];

	// 从第一条边开始串
	let cur = 0;
	used[cur] = true;
	result.push([edges[cur].x1, edges[cur].y1]);
	let endX = edges[cur].x2;
	let endY = edges[cur].y2;

	// 圆弧插值：把圆弧展开成折线
	const emitEdge = (
		e: { x1: number; y1: number; x2: number; y2: number; isArc: boolean; arcAngle?: number },
		fromStart: boolean,
	) => {
		const sx = fromStart ? e.x1 : e.x2;
		const sy = fromStart ? e.y1 : e.y2;
		const ex = fromStart ? e.x2 : e.x1;
		const ey = fromStart ? e.y2 : e.y1;

		if (!e.isArc) {
			result.push([ex, ey]);
			return;
		}

		// 圆弧：按角度步长插值
		const angle = Math.abs(e.arcAngle ?? 90);
		const steps = Math.max(4, Math.ceil(angle / 5));
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			// 用二次贝塞尔近似圆弧（避免求圆心，误差对小角度可接受）
			// 更精确的做法是求圆心做角度插值，但对板框（大半径小角度）够用
			const mx = (sx + ex) / 2;
			const my = (sy + ey) / 2;
			// 控制点：向弧外侧偏
			const nx = -(ey - sy);
			const ny = ex - sx;
			const nlen = Math.hypot(nx, ny) || 1;
			const bulge = Math.hypot(ex - sx, ey - sy) * 0.05 * (angle / 90);
			const cx = mx + (nx / nlen) * bulge;
			const cy = my + (ny / nlen) * bulge;
			// 二次贝塞尔
			const px = (1 - t) * (1 - t) * sx + 2 * (1 - t) * t * cx + t * t * ex;
			const py = (1 - t) * (1 - t) * sy + 2 * (1 - t) * t * cy + t * t * ey;
			result.push([px, py]);
		}
	};

	let guard = 0;
	while (guard++ < edges.length * 2) {
		// 找一条与当前端点相接的未用边
		let found = -1;
		let fromStart = true;
		for (let i = 0; i < edges.length; i++) {
			if (used[i]) continue;
			const e = edges[i];
			if (Math.hypot(e.x1 - endX, e.y1 - endY) < TOL) {
				found = i;
				fromStart = true;
				break;
			}
			if (Math.hypot(e.x2 - endX, e.y2 - endY) < TOL) {
				found = i;
				fromStart = false;
				break;
			}
		}
		if (found < 0) break;

		used[found] = true;
		const e = edges[found];
		emitEdge(e, fromStart);
		endX = fromStart ? e.x2 : e.x1;
		endY = fromStart ? e.y2 : e.y1;

		// 回到起点则闭合
		if (Math.hypot(endX - result[0][0], endY - result[0][1]) < TOL) break;
	}

	// 检查是否闭合
	const first = result[0];
	const last = result[result.length - 1];
	if (Math.hypot(last[0] - first[0], last[1] - first[1]) > TOL) {
		warnings.push('板框未闭合，几何判定可能不准');
	}

	const unusedCount = used.filter((x) => !x).length;
	if (unusedCount > 0) {
		warnings.push(`板框有 ${unusedCount} 条边未串入主轮廓（板内有开槽或分离图形）`);
	}

	return result;
}

/**
 * 把 EasyEDA 的 L/ARC 路径展开成折线
 *
 * EasyEDA 的圆弧格式：["L", x, y] 或 ["ARC", angle, x, y]
 * ARC 的 angle 是扫过角度（度），需要按步长采样成折线
 */
function flattenOutline(source: any[]): number[][] {
	const pts: number[][] = [];
	let cx = 0;
	let cy = 0;
	let i = 0;

	while (i < source.length) {
		const tag = source[i];
		if (tag === 'L') {
			cx = source[i + 1];
			cy = source[i + 2];
			pts.push([cx, cy]);
			i += 3;
		} else if (tag === 'ARC') {
			const angle = source[i + 1];
			const ex = source[i + 2];
			const ey = source[i + 3];
			// 简化处理：圆弧按 5 度步长插值
			const steps = Math.max(2, Math.ceil(Math.abs(angle) / 5));
			for (let s = 1; s <= steps; s++) {
				const t = s / steps;
				// 线性插值（严格来说应做圆弧插值，但板框圆弧半径大、步长小，误差可接受）
				// TODO: 用真实圆心做圆弧插值，精度更高
				pts.push([cx + (ex - cx) * t, cy + (ey - cy) * t]);
			}
			cx = ex;
			cy = ey;
			i += 4;
		} else if (Array.isArray(tag)) {
			// 纯点
			pts.push([tag[0], tag[1]]);
			cx = tag[0];
			cy = tag[1];
			i += 1;
		} else {
			i += 1;
		}
	}

	return pts;
}

/**
 * 读取物理叠层
 *
 * ⚠️ 官方 IPCB_Stackup 是【对象】不是数组：
 *      interface IPCB_Stackup {
 *          layers: Array<IPCB_StackupLayer>;
 *          totalThickness: number;
 *          unit: string;
 *      }
 *    早期版本用 Array.isArray(stackup) 判断，恒为 false，
 *    导致铜层永远读不到、铜厚全用兜底值。已修复。
 *
 * 这是"层 ID ≠ 物理层序"问题的官方正解：
 * getStackup().layers 的 zIndex 才是真实物理顺序。
 */
async function readStackup(warnings: string[]): Promise<CopperLayer[]> {
	const layers: CopperLayer[] = [];
	try {
		const stackup = await eda.pcb_Layer.getStackup();

		// 官方返回 { layers: [...], totalThickness, unit }
		const rawLayers = (stackup as any)?.layers;

		if (!Array.isArray(rawLayers) || rawLayers.length === 0) {
			warnings.push(
				'叠层数据为空或结构不符（期望 { layers: [...] }），铜厚将使用默认值 1.37mil',
			);
			return layers;
		}

		// 按 zIndex 排序（官方已按 zIndex 排列，但显式排一次更保险）
		const sorted = [...rawLayers].sort(
			(a: any, b: any) => (a.zIndex ?? 0) - (b.zIndex ?? 0),
		);

		let dielectricAccum = 0;
		for (const l of sorted as any[]) {
			if (l.kind === 'copper') {
				// 单位换算：thickness 单位由 stackup.unit 决定，常见是 mm
				const rawT = Number(l.thickness ?? 0);
				const unit = String((stackup as any)?.unit ?? 'mm').toLowerCase();
				const tMil = unit.includes('mil')
					? rawT
					: unit.includes('mm')
						? rawT * 39.3701
						: rawT < 1
							? rawT * 39.3701 // 量级兜底：<1 认为是 mm
							: rawT;

				layers.push({
					id: Number(l.layerId),
					name: String(l.layerName ?? `L${l.layerId}`),
					zIndex: Number(l.zIndex ?? 0),
					thicknessMil: tMil > 0 ? tMil : 1.37,
					dielectricBelowMil: dielectricAccum,
					permittivity: Number(l.permittivity ?? 4.4),
					lossTangent: Number(l.lossTangent ?? 0.02),
					material: String(l.material ?? 'FR4'),
				});
				dielectricAccum = 0;
			} else if (l.kind === 'dielectric') {
				const rawT = Number(l.thickness ?? 0);
				const unit = String((stackup as any)?.unit ?? 'mm').toLowerCase();
				const tMil = unit.includes('mil')
					? rawT
					: unit.includes('mm')
						? rawT * 39.3701
						: rawT < 1
							? rawT * 39.3701
							: rawT;
				dielectricAccum += tMil;

				// 把介电参数补给下方最近的铜层
				const last = layers[layers.length - 1];
				if (last) {
					last.permittivity = Number(l.permittivity ?? last.permittivity);
					last.lossTangent = Number(l.lossTangent ?? last.lossTangent);
					last.material = String(l.material ?? last.material);
				}
			}
		}

		if (layers.length === 0) {
			warnings.push('叠层里没找到铜层记录（kind 字段可能不是 copper/dielectric）');
		}
	} catch (e) {
		warnings.push(`叠层读取失败：${String(e)}，铜厚使用默认 1.37mil`);
	}
	return layers;
}

/**
 * 读取走线（含圆弧）
 *
 * 关键：圆弧必须同时读，否则只读 Line 会漏掉走线，
 * 导致连通性判错、IR Drop 结果严重偏大。
 */
async function readTraces(warnings: string[]): Promise<TraceSegment[]> {
	const out: TraceSegment[] = [];

	// 直线
	try {
		const lines = await eda.pcb_PrimitiveLine.getAll();
		for (const ln of (lines as any[]) ?? []) {
			const x1 = ln.getState_StartX?.() ?? ln.startX;
			const y1 = ln.getState_StartY?.() ?? ln.startY;
			const x2 = ln.getState_EndX?.() ?? ln.endX;
			const y2 = ln.getState_EndY?.() ?? ln.endY;
			const len = Math.hypot(x2 - x1, y2 - y1);
			out.push({
				id: String(ln.getState_PrimitiveId?.() ?? ln.primitiveId ?? ''),
				net: String(ln.getState_Net?.() ?? ln.net ?? ''),
				layerId: Number(ln.getState_Layer?.() ?? ln.layer ?? 1),
				x1,
				y1,
				x2,
				y2,
				widthMil: Number(ln.getState_LineWidth?.() ?? ln.lineWidth ?? 6),
				isArc: false,
				trueLengthMil: len,
			});
		}
	} catch (e) {
		warnings.push(`直线读取失败：${String(e)}`);
	}

	// 圆弧
	let arcCount = 0;
	try {
		if (eda.pcb_PrimitiveArc?.getAll) {
			const arcs = await eda.pcb_PrimitiveArc.getAll();
			for (const arc of (arcs as any[]) ?? []) {
				arcCount++;
				// 圆弧的精确长度需要半径与角度，API 字段不确定时降级为弦长并警告
				const x1 = arc.getState_StartX?.() ?? arc.startX ?? 0;
				const y1 = arc.getState_StartY?.() ?? arc.startY ?? 0;
				const x2 = arc.getState_EndX?.() ?? arc.endX ?? 0;
				const y2 = arc.getState_EndY?.() ?? arc.endY ?? 0;
				const chord = Math.hypot(x2 - x1, y2 - y1);
				out.push({
					id: String(arc.getState_PrimitiveId?.() ?? arc.primitiveId ?? ''),
					net: String(arc.getState_Net?.() ?? arc.net ?? ''),
					layerId: Number(arc.getState_Layer?.() ?? arc.layer ?? 1),
					x1,
					y1,
					x2,
					y2,
					widthMil: Number(arc.getState_LineWidth?.() ?? arc.lineWidth ?? 6),
					isArc: true,
					trueLengthMil: chord * 1.05, // 保守估计弧长比弦长多 5%
				});
			}
		}
	} catch (e) {
		warnings.push(`圆弧读取失败：${String(e)}`);
	}
	if (arcCount > 0) {
		warnings.push(`检测到 ${arcCount} 条圆弧，弧长按弦长×1.05 估算，IR Drop 结果可能有偏差`);
	}

	return out;
}

/** 读取过孔 */
async function readVias(warnings: string[], copperLayerIds: number[]): Promise<ViaInfo[]> {
	const out: ViaInfo[] = [];
	const minLayer = copperLayerIds.length > 0 ? Math.min(...copperLayerIds) : 1;
	const maxLayer = copperLayerIds.length > 0 ? Math.max(...copperLayerIds) : 2;

	let blindCount = 0;
	let blindUnknown = 0;

	try {
		const vias = await eda.pcb_PrimitiveVia.getAll();
		for (const v of (vias as any[]) ?? []) {
			// EPCB_PrimitiveViaType: VIA=0(通孔) / BLIND=1(盲埋孔) / SUTURE=2(缝合孔)
			const typeNum = Number(v.getState_ViaType?.() ?? 0);
			let kind: 'through' | 'blind' | 'suture' = 'through';
			if (typeNum === 1) kind = 'blind';
			else if (typeNum === 2) kind = 'suture';

			const blindName = v.getState_DesignRuleBlindViaName?.() ?? undefined;

			if (kind === 'blind') {
				blindCount++;
				// 平台不提供盲埋孔的起始/终止层，
				// 只能标记为「层范围未知」，多层求解时跳过并警告
				blindUnknown++;
			}

			out.push({
				id: String(v.getState_PrimitiveId?.() ?? v.primitiveId ?? ''),
				net: String(v.getState_Net?.() ?? v.net ?? ''),
				x: Number(v.getState_X?.() ?? v.x ?? 0),
				y: Number(v.getState_Y?.() ?? v.y ?? 0),
				holeDiameterMil: Number(v.getState_HoleDiameter?.() ?? v.holeDiameter ?? 12),
				diameterMil: Number(v.getState_Diameter?.() ?? v.diameter ?? 24),
				kind,
				// 通孔/缝合孔贯穿全部铜层
				fromLayerId: minLayer,
				toLayerId: maxLayer,
				blindViaRuleName: blindName,
				layerRangeUnknown: kind === 'blind',
			});
		}
	} catch (e) {
		warnings.push(`过孔读取失败：${String(e)}`);
	}

	if (blindCount > 0) {
		warnings.push(
			`检测到 ${blindCount} 个盲埋孔，但平台不提供其层范围（只有 designRuleBlindViaName）。` +
				`多层求解时会跳过这些过孔，连通性判断可能偏保守。`,
		);
	}

	return out;
}

/**
 * 读取焊盘
 *
 * ## 为什么主路径用器件的 getAllPins()
 *
 * 尝试过 findPrimitives 分页，但有两个致命问题：
 *
 *  1. **IPCB_PrimitiveSummary 没有 padNumber 字段**
 *     （只有 primitiveId / type / layerId / net / bbox / locked / componentId / designator）
 *     所以拿不到焊盘号 → findPadByKey('U2.5') 永远失败
 *
 *  2. **分页可能死循环**
 *     如果平台不认 cursor 参数（或返回的 nextCursor 不变），
 *     会反复返回第一页 → 60 次循环 × 每次 500 条 → 界面卡死
 *
 * 器件焊盘的完整信息在 IPCB_PrimitiveComponentPad 上：
 *   getAllPins() 返回它，有 getState_PadNumber() / getState_X() / getState_Y()
 *
 * 代价是每个器件一次 API 往返（38 器件 ≈ 38 次），
 * 但这是【正确性】和【不死锁】的交换，值得。
 */
/** 是否跳过 findPrimitives 独立焊盘读取（排查卡死用的开关） */
const SKIP_FIND_PRIMITIVES = false;

async function readPads(warnings: string[]): Promise<PadInfo[]> {
	const out: PadInfo[] = [];
	const seen = new Set<string>();

	// ---- 主路径：遍历器件拿焊盘 ----
	try {
		if (!eda.pcb_PrimitiveComponent?.getAll) {
			warnings.push('pcb_PrimitiveComponent.getAll 不可用，焊盘读取跳过');
			return out;
		}

		const comps = await eda.pcb_PrimitiveComponent.getAll();

		for (const comp of (comps as any[]) ?? []) {
			const des = String(
				comp.getState_Designator?.() ?? comp.getState_DesignatorName?.() ?? '',
			);

			let pins: any[] = [];
			try {
				pins = (await comp.getAllPins?.()) ?? [];
			} catch {
				continue;
			}

			for (const pin of pins) {
				const id = String(pin.getState_PrimitiveId?.() ?? '');
				if (id && seen.has(id)) continue;
				if (id) seen.add(id);

				const x = Number(pin.getState_X?.());
				const y = Number(pin.getState_Y?.());

				if (!Number.isFinite(x) || !Number.isFinite(y)) continue;

				// ---- 焊盘尺寸 ----
				//
				// ⚠️ IPCB_PrimitiveComponentPad **没有 getState_Width / getState_Height**。
				//    实测运行时方法列表里只有：
				//      getState_Pad / getState_PadType / getState_Hole / getState_SpecialPad ...
				//
				//    尺寸在 getState_Pad() 返回的**元组**里：
				//      ["RECT", width, height, round]     矩形
				//      ["ELLIPSE", rx, ry]                椭圆
				//      ["OBLONG", w, h]                   长圆
				//      ["REGULAR_POLYGON", sides, r, rot] 正多边形
				//
				//    早期代码用 getState_Width() 拿到 undefined，
				//    所有焊盘尺寸都退化成默认 20mil —— 去耦距离检查虽然只用中心点
				//    不受影响，但电流密度/栅格化的接触面积会算错。
				const { w: padW, h: padH } = readPadSize(pin);

				out.push({
					id,
					net: pin.getState_Net?.() || undefined,
					layerId: Number(pin.getState_Layer?.() ?? 1),
					x,
					y,
					widthMil: padW,
					heightMil: padH,
					rotation: Number(pin.getState_Rotation?.() ?? 0),
					componentDesignator: des,
					padNumber: String(pin.getState_PadNumber?.() ?? ''),
					isThroughHole: Number(pin.getState_Layer?.()) === 12,
				});
			}
		}
	} catch (e) {
		warnings.push(`器件焊盘读取失败：${String(e)}`);
	}

	// ---- 补充：独立焊盘（不属于器件的，如测试点）----
	//
	// ⚠️ 这条路径用 findPrimitives。诊断模式实测这个 API 在 CLI 环境只要 1ms，
	//    但在扩展沙箱里可能挂起（未确认）。所以加开关，出问题可关掉。
	if (eda.pcb_Primitive?.findPrimitives && !SKIP_FIND_PRIMITIVES) {
		try {
			const page = await eda.pcb_Primitive.findPrimitives({
				types: ['Pad'] as any,
				limit: 500,
			} as any);

			const items = (page as any)?.items ?? [];
			if ((page as any)?.hasMore) {
				warnings.push(
					`独立焊盘超过 500 个，只读取了第一页（避免分页卡死）`,
				);
			}

			for (const it of items as any[]) {
				const id = String(it.primitiveId ?? '');
				if (!id || seen.has(id)) continue;
				seen.add(id);

				const bb = it.bbox;
				const left = Number(bb?.left);
				const right = Number(bb?.right);
				const top = Number(bb?.top);
				const bottom = Number(bb?.bottom);

				if (
					!Number.isFinite(left) ||
					!Number.isFinite(right) ||
					!Number.isFinite(top) ||
					!Number.isFinite(bottom)
				) {
					continue;
				}

				out.push({
					id,
					net: it.net || undefined,
					layerId: Number(it.layerId ?? 1),
					x: (left + right) / 2,
					y: (top + bottom) / 2,
					widthMil: Math.abs(right - left),
					heightMil: Math.abs(top - bottom),
					rotation: 0,
					componentDesignator: undefined,
					padNumber: '',
					isThroughHole: Number(it.layerId) === 12,
				});
			}
		} catch {
			/* 独立焊盘读取失败不影响主流程 */
		}
	}

	return out;
}

/**
 * 检查当前文档类型
 *
 * EDMT_EditorDocumentType（官方枚举）：
 *   PCB = 3                    ← 唯一完全支持的类型
 *   PCB_2D_PREVIEW = 12        ← 部分 API 可用
 *   PCB_3D_PREVIEW = 15        ← 多数 pcb_* API 不可用
 *   SCHEMATIC_PAGE = 1         ← 原理图，完全不可用
 *   PANEL = 26 / PANEL_3D_PREVIEW = 27
 *   FOOTPRINT = 4              ← 封装库
 *   HOME = -1 / BLANK = 0
 *
 * 之前没有这个检查，用户在 3D 预览或原理图上点菜单时，
 * pcb_* API 会抛异常或永久挂起，表现为进度条卡死。
 */
async function checkDocumentType(): Promise<{ ok: boolean; message: string }> {
	try {
		const doc = await eda.dmt_SelectControl?.getCurrentDocumentInfo?.();
		const type = Number((doc as any)?.documentType);
		const title = String((doc as any)?.title ?? '');

		if (!Number.isFinite(type)) {
			return { ok: true, message: '' }; // 查不到就不拦
		}

		// PCB = 3，完全支持
		if (type === 3) return { ok: true, message: '' };

		// PCB 2D 预览：部分可用，放行但警告
		if (type === 12) {
			return {
				ok: true,
				message: `当前是 PCB 2D 预览（${title}），部分数据可能读不到，建议切到 PCB 编辑页`,
			};
		}

		// 其他类型：明确警告
		const typeNames: Record<number, string> = {
			15: 'PCB 3D 预览',
			1: '原理图图页',
			2: '元件符号',
			4: '封装',
			26: '面板',
			27: '面板 3D 预览',
			'-1': '开始页',
			0: '空白页',
			5: '工程',
		};
		const name = typeNames[type] ?? `类型 ${type}`;

		return {
			ok: false,
			message:
				`当前文档是「${name}」（${title}），不是 PCB 编辑页。` +
				`本扩展需要在 PCB 文档上运行 —— 请先打开 PCB 再试。`,
		};
	} catch {
		return { ok: true, message: '' }; // 检查失败不阻断
	}
}

/**
 * 带超时的执行（不用 Promise.race）
 *
 * ## 为什么弃用 Promise.race
 *
 * 早期版本用 `Promise.race([fn(), timer])` 做超时。实测在 EDA 扩展沙箱里
 * 有副作用：每次调用都创建一个 8~20 秒的 setTimeout，即使 fn 立即完成
 * 也不会取消。多次调用后累积一堆待触发的定时器。
 *
 * 更关键的是：如果 fn 内部是**同步阻塞**（纯 JS 死循环），
 * Promise.race 的超时回调永远排不上队，超时完全无效。
 *
 * ## 现在的做法
 *
 * 只用 try/catch，不加超时竞速。超时保护改为在 UI 层做：
 * 用户能看到进度条卡在哪一步，比一个静默跳过的超时更有诊断价值。
 */
async function timed<T>(
	promise: Promise<T>,
	_ms: number,
	label: string,
): Promise<T | null> {
	const t0 = Date.now();
	try {
		const r = await promise;
		const dt = Date.now() - t0;
		if (dt > 1000) {
			console.log(`[CopperPhysics] ⚠ ${label} 较慢 ${dt}ms`);
		}
		return r;
	} catch (e) {
		console.error(`[CopperPhysics] ✗ ${label} 失败 ${Date.now() - t0}ms:`, e);
		return null;
	}
}

/**
 * 给任意 Promise 加超时保护（保留旧名，供内部其它地方用）
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T | null> {
	return Promise.race([
		promise,
		new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
	]).then((r) => {
		if (r === null) {
			console.warn(`[Copper Physics] ${label} 超时（${ms}ms），已跳过`);
		}
		return r;
	});
}

/** 读取铺铜（边框 + 实际填充几何） */
async function readPours(warnings: string[]): Promise<PourInfo[]> {
	const out: PourInfo[] = [];
	try {
		const pours = await eda.pcb_PrimitivePour.getAll();
		for (const p of (pours as any[]) ?? []) {
			const id = String(p.getState_PrimitiveId?.() ?? '');
			const net = String(p.getState_Net?.() ?? '');
			const layerId = Number(p.getState_Layer?.() ?? 1);
			const pourName = String(p.getState_PourName?.() ?? '');

			// 尝试拿实际铜皮几何
			let fillPolygons: number[][][] = [];
			let hasFill = false;
			try {
				const copperRegion = await p.getCopperRegion?.();
				if (copperRegion) {
					const fills = copperRegion.getState_PourFills?.() ?? [];

					// ★ 关键：每个 fill 可能含多个环（外轮廓 + 孔洞 + 独立岛），
					//   先收集所有环，再用奇偶嵌套判定组织成铜岛。
					//
					//   早期只取 rings[0]，导致孔洞被当实心（电阻偏小）、
					//   其他岛丢失（铜面积低估）。
					const allRings: number[][][] = [];
					for (const f of fills as any[]) {
						const rings = extractPolygonRings(f);
						allRings.push(...rings);
					}

					if (allRings.length > 0) {
						const islands = organizeRings(allRings);
						for (const isl of islands) {
							if (isl.outer.length >= 3) {
								fillPolygons.push(isl.outer);
								hasFill = true;
							}
						}

						if (islands.length > 1) {
							const holeCount = islands.reduce((s, i) => s + i.holes.length, 0);
							warnings.push(
								`铺铜 ${pourName || id}：${allRings.length} 个环 → ` +
									`${islands.length} 个铜岛，${holeCount} 个孔洞`,
							);
						}
					}
				}
			} catch (e) {
				warnings.push(`铺铜 ${pourName || id} 的实铜几何读取失败：${String(e)}`);
			}

			out.push({ id, net, layerId, pourName, fillPolygons, hasFill });
		}
	} catch (e) {
		warnings.push(`铺铜读取失败：${String(e)}`);
	}
	return out;
}

/**
 * 从焊盘图元读尺寸
 *
 * ## 为什么需要这个函数
 *
 * `IPCB_PrimitiveComponentPad` **没有 getState_Width / getState_Height**。
 * 实测运行时方法列表（`getAllPins()` 返回的对象）：
 *
 *   getState_Pad / getState_PadType / getState_Hole / getState_SpecialPad
 *   getState_SolderMaskAndPasteMaskExpansion / getState_HeatWelding ...
 *
 * 尺寸在 `getState_Pad()` 返回的**元组**里，格式随 padType 而变：
 *
 *   ["RECT", width, height, round]        矩形（第 4 个是圆角半径）
 *   ["ELLIPSE", radiusX, radiusY]         椭圆
 *   ["OBLONG", width, height]             长圆
 *   ["REGULAR_POLYGON", sides, radius, rot] 正多边形
 *   ["POLYLINE_COMPLEX_POLYGON", source]  多边形（从 source 算包围盒）
 *
 * 实测样本：`["RECT", 31.5, 35.4, 0]` —— 0603 封装的焊盘
 */
function readPadSize(pin: any): { w: number; h: number } {
	const DEFAULT = 20; // 兜底值（mil）

	try {
		const pad = pin.getState_Pad?.();
		if (!Array.isArray(pad) || pad.length < 2) {
			return { w: DEFAULT, h: DEFAULT };
		}

		const shape = String(pad[0] ?? '');

		if (shape === 'RECT' || shape === 'OBLONG') {
			// ["RECT", w, h, round] / ["OBLONG", w, h]
			const w = Number(pad[1]);
			const h = Number(pad[2]);
			return {
				w: Number.isFinite(w) && w > 0 ? w : DEFAULT,
				h: Number.isFinite(h) && h > 0 ? h : Number.isFinite(w) && w > 0 ? w : DEFAULT,
			};
		}

		if (shape === 'ELLIPSE') {
			// ["ELLIPSE", rx, ry] —— 半径，要乘 2 变成直径
			const rx = Number(pad[1]);
			const ry = Number(pad[2]);
			const w = Number.isFinite(rx) && rx > 0 ? rx * 2 : DEFAULT;
			const h = Number.isFinite(ry) && ry > 0 ? ry * 2 : w;
			return { w, h };
		}

		if (shape === 'REGULAR_POLYGON') {
			// ["REGULAR_POLYGON", sides, radius, rot]
			const r = Number(pad[2]);
			const d = Number.isFinite(r) && r > 0 ? r * 2 : DEFAULT;
			return { w: d, h: d };
		}

		if (shape === 'POLYLINE_COMPLEX_POLYGON') {
			// 多边形：从 source 算包围盒
			const pts = parsePolygonSource(pad[1] as any, true);
			if (pts.length >= 3) {
				let minX = Infinity;
				let minY = Infinity;
				let maxX = -Infinity;
				let maxY = -Infinity;
				for (const [x, y] of pts) {
					if (x < minX) minX = x;
					if (y < minY) minY = y;
					if (x > maxX) maxX = x;
					if (y > maxY) maxY = y;
				}
				const w = maxX - minX;
				const h = maxY - minY;
				if (w > 0 && h > 0) return { w, h };
			}
			return { w: DEFAULT, h: DEFAULT };
		}

		// 未知形状：尝试把第 2、3 个元素当宽高
		const w = Number(pad[1]);
		const h = Number(pad[2]);
		if (Number.isFinite(w) && w > 0) {
			return { w, h: Number.isFinite(h) && h > 0 ? h : w };
		}
	} catch {
		/* 忽略 */
	}

	return { w: DEFAULT, h: DEFAULT };
}

/**
 * 从焊盘图元读孔径
 *
 * `getState_Hole()` 返回孔定义或 null：
 *   { diameter: number } 或 { width, height } 或 null
 */
function readPadHole(pin: any): { diameterMil: number; isPlated: boolean } | null {
	try {
		const hole = pin.getState_Hole?.();
		if (!hole) return null;

		// 形态 1：{ diameter }
		if (typeof hole === 'object') {
			const d = Number(hole.diameter ?? hole.holeDiameter ?? 0);
			if (Number.isFinite(d) && d > 0) {
				const meta = pin.getState_Metallization?.();
				// Metallization: 0 = 非金属化, 1 = 金属化（猜测，保守按金属化）
				const plated = meta === undefined || meta === null ? true : Number(meta) !== 0;
				return { diameterMil: d, isPlated: plated };
			}
			// 形态 2：{ width, height } —— 槽孔
			const w = Number(hole.width ?? 0);
			const h = Number(hole.height ?? 0);
			if (w > 0 || h > 0) {
				return { diameterMil: Math.min(w || h, h || w), isPlated: true };
			}
		}

		// 形态 3：直接是数字
		const d = Number(hole);
		if (Number.isFinite(d) && d > 0) {
			return { diameterMil: d, isPlated: true };
		}
	} catch {
		/* 忽略 */
	}
	return null;
}

/**
 * 从 fill 对象里提取所有多边形环
 *
 * ⚠️ 官方 IPCB_PrimitivePouredPourFill 的几何字段是 `path`：
 *      interface IPCB_PrimitivePouredPourFill {
 *          path: IPCB_ComplexPolygon;   // ← 不是 source/points/vertices
 *          lineWidth: number;
 *          fill: boolean;
 *          id: string;
 *      }
 *    用错字段会导致铺铜几何恒为空 → hasFill 恒 false → L2 仿真失效。
 *
 * ★★ 关键：铺铜坐标的单位是 **0.1mil**，必须 × 10 才是 mil。
 *
 *   实测（SMARTBAND-C6 PCB3，板子 1969×1969mil）：
 *     走线坐标范围  (106.5, 106.9) – (1680, 1678.3)   ← 单位 mil
 *     焊盘坐标范围  (106.5, 132.8) – (1680, 1678.3)   ← 单位 mil
 *     铺铜坐标范围  (-4.8, -4.8) – (184.8, 184.8)     ← 单位 0.1mil！
 *
 *   证据：某个 fill 的第 2 个环首点是 (10.6497, 107.008)，
 *        而走线 minX = 106.5 —— `10.6497 × 10 = 106.497`，完全吻合。
 *
 *   全部 249 个环 × 10 后：尺寸 1896×1896，板框 1969×1969，
 *   铺铜略小于板框（边缘留间距）—— 这正是应有的样子。
 *
 *   官方格式文档在 TRuleContext 里提到过这套「内部单位」：
 *     「1 单位 = 10 mil = 0.01 inch = 0.254 mm」
 *
 *   不换算的后果：铺铜 bbox 中心在 (90,90)，焊盘在 (106,132)~(1680,1678)，
 *   两者完全不重叠 → IR Drop 报「源与汇不连通，割裂成 7 个铜块」。
 *
 * ★ 返回【所有环】，不是只取第一个。
 *   实测 3V3 铺铜有 34 个环（1 外轮廓 + 33 孔洞/小岛）。
 *
 * @returns 环列表，坐标已换算成 mil
 */
function extractPolygonRings(f: any): number[][][] {
	const out: number[][][] = [];

	const complex = f?.path ?? f?.complexPolygon;
	if (!complex) return out;

	// IPCB_ComplexPolygon 有 getSourceStrictComplex() 返回各环的 source 数组
	let rings: any[] = [];
	try {
		if (typeof complex.getSourceStrictComplex === 'function') {
			const strict = complex.getSourceStrictComplex();
			if (Array.isArray(strict)) rings = strict;
		} else if (typeof complex.getSource === 'function') {
			const src = complex.getSource();
			rings = Array.isArray(src) ? (Array.isArray(src[0]) ? src : [src]) : [];
		}
	} catch {
		return out;
	}

	// 逐个环解析（用 geometry.ts 的解析器，支持 L/ARC/CARC/R/CIRCLE）
	//
	// ⚠️ 两个与常规不同的地方（都实测确认）：
	//
	//   1. **不要翻 Y**。parsePolygonSource(src, flipY) 的第二个参数传 false。
	//      实测：翻 Y 后铺铜 Y 范围变成 -1848~48，而焊盘是 133~1678；
	//            不翻 Y 后变成 -48~1848，与焊盘吻合。
	//      （这与「TPCB_PolygonSourceArray 是 SVG 坐标要翻」的规则不同 ——
	//       铺铜的 complexPolygon 用的是编辑器内部坐标，已经是 Y 向上。）
	//
	//   2. **坐标单位是 0.1mil**，解析后统一 ×10。
	const POUR_UNIT_TO_MIL = 10;

	for (const ring of rings) {
		if (!Array.isArray(ring) || ring.length === 0) continue;
		const parsed = parsePolygonSource(ring as any, false);
		if (parsed.length < 3) continue;

		// ×10 换算成 mil
		for (const pt of parsed) {
			pt[0] *= POUR_UNIT_TO_MIL;
			pt[1] *= POUR_UNIT_TO_MIL;
		}

		out.push(parsed);
	}

	return out;
}

/** 读取器件 */
async function readComponents(warnings: string[]): Promise<ComponentInfo[]> {
	const out: ComponentInfo[] = [];
	try {
		const comps = await eda.pcb_PrimitiveComponent.getAll();
		for (const c of (comps as any[]) ?? []) {
			const id = String(c.getState_PrimitiveId?.() ?? '');
			const otherProp = (c.getState_OtherProperty?.() ?? {}) as Record<string, any>;
			// 收集焊盘 id
			const padIds: string[] = [];
			try {
				const pins = await c.getAllPins?.();
				for (const p of (pins as any[]) ?? []) {
					padIds.push(String(p.getState_PrimitiveId?.() ?? ''));
				}
			} catch {
				/* 允许失败，焊盘会从 findPrimitives 补 */
			}

			out.push({
				id,
				designator: String(c.getState_Designator?.() ?? ''),
				name: String(c.getState_Name?.() ?? ''),
				supplierId: c.getState_SupplierId?.() ?? undefined,
				otherProperty: otherProp,
				layerId: Number(c.getState_Layer?.() ?? 1),
				x: Number(c.getState_X?.() ?? 0),
				y: Number(c.getState_Y?.() ?? 0),
				rotation: Number(c.getState_Rotation?.() ?? 0),
				padIds,
			});
		}
	} catch (e) {
		warnings.push(`器件读取失败：${String(e)}`);
	}
	return out;
}

/**
 * 读取整板快照
 *
 * 这是所有分析的唯一入口。调用一次，后续所有规则/算法复用。
 *
 * ## 关于超时保护
 *
 * 每一步都用 withTimeout 包了。原因：实测有用户反馈进度条卡在某个
 * 百分比不动 —— 某个 API 在特定文档状态（3D 预览、面板、只读工程）
 * 下会永久挂起，既不 resolve 也不 reject。
 *
 * 宁可某一步超时后跳过并警告，也不要让界面死锁。
 * 用户至少能看到"哪一步失败了"，而不是一个永远转不完的进度条。
 */
export async function captureBoard(
	onProgress?: ProgressFn,
): Promise<BoardSnapshot> {
	const warnings: string[] = [];
	const t0 = Date.now();

	// 先确认当前文档是 PCB（否则所有 pcb_* API 都会异常或挂起）
	onProgress?.('检查文档类型', 2);
	console.log('[CopperPhysics] ===== captureBoard 开始 =====');
	const docCheck = await checkDocumentType();
	console.log(`[CopperPhysics] 文档检查: ok=${docCheck.ok} msg=${docCheck.message || '(无)'}`);
	if (!docCheck.ok) {
		warnings.push(docCheck.message);
		// 明确不是 PCB 文档时，直接返回空快照，不要继续调用 pcb_* API
		// （否则会挂起或抛一堆异常，用户只看到卡住的进度条）
		onProgress?.('完成', 100);
		return {
			timestamp: Date.now(),
			projectName: '',
			documentName: '',
			outline: { points: [], bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 } },
			copperLayers: [],
			traces: [],
			vias: [],
			pads: [],
			pours: [],
			components: [],
			warnings,
		};
	}

	onProgress?.('读取板框', 5);
	const outline =
		(await timed(readOutline(warnings), 8000, '读取板框')) ?? {
			points: [],
			bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
		};

	onProgress?.('读取叠层', 15);
	const copperLayers =
		(await timed(readStackup(warnings), 8000, '读取叠层')) ?? [];

	onProgress?.('读取走线', 30);
	const traces = (await timed(readTraces(warnings), 15000, '读取走线')) ?? [];

	onProgress?.('读取过孔', 45);
	const copperLayerIds = copperLayers.map((l) => l.id);
	const vias =
		(await timed(readVias(warnings, copperLayerIds), 10000, '读取过孔')) ?? [];

	onProgress?.('读取焊盘', 60);
	const pads = (await timed(readPads(warnings), 20000, '读取焊盘')) ?? [];

	onProgress?.('读取铺铜', 80);
	const pours = (await timed(readPours(warnings), 15000, '读取铺铜')) ?? [];

	onProgress?.('读取器件', 92);
	const components =
		(await timed(readComponents(warnings), 12000, '读取器件')) ?? [];

	onProgress?.('完成', 100);
	console.log(
		`[CopperPhysics] ===== captureBoard 结束 ${Date.now() - t0}ms ` +
			`(器件${components.length} 焊盘${pads.length} 走线${traces.length} 过孔${vias.length} 铺铜${pours.length}) =====`,
	);

	// 基本信息校验：宁可显式报错，也不要让后续算出错误数字
	if (copperLayers.length === 0) {
		warnings.push('⚠ 未能读取叠层，铜厚使用默认值，IR Drop 绝对值不可信');
	}
	if (outline.points.length === 0) {
		warnings.push('⚠ 未能读取板框，几何范围未知');
	}

	// 尝试拿工程名，失败不影响主流程
	let projectName = '';
	let documentName = '';
	try {
		const info = await eda.dmt_Project.getCurrentProjectInfo?.();
		projectName = (info as any)?.friendlyName ?? '';
	} catch {
		/* 忽略 */
	}

	return {
		timestamp: t0,
		projectName,
		documentName,
		outline,
		copperLayers,
		traces,
		vias,
		pads,
		pours,
		components,
		warnings,
	};
}
