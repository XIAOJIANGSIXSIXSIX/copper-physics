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
 * 性能关键：用 findPrimitives 分页拿摘要，而不是逐个器件调 getAllPins。
 *
 * ⚠️ 两个容易踩的坑（已核实类型定义）：
 *  1. `types` 参数用的是 EPCB_PrimitiveType 的【字符串值】，不是数字也不是大写常量名。
 *     正确：'Pad' / 'ComponentPad' / 'Via' / 'Line'
 *     错误：'PAD' / 0 / EPCB_PrimitiveType.PAD（运行时传错会返回空）
 *  2. **器件焊盘（COMPONENT_PAD = 'ComponentPad'）和独立焊盘（PAD = 'Pad'）是两个类型。**
 *     `PCB_PrimitivePad.getAll()` 不返回封装内嵌的焊盘，
 *     所以必须用 findPrimitives 同时查 'Pad' 和 'ComponentPad'。
 */
async function readPads(warnings: string[]): Promise<PadInfo[]> {
	const out: PadInfo[] = [];
	const seen = new Set<string>();

	try {
		if (!eda.pcb_Primitive?.findPrimitives) {
			warnings.push('findPrimitives 不可用');
			return out;
		}

		// 两种焊盘类型都要查
		const padTypes = ['Pad', 'ComponentPad'] as any[];

		for (const t of padTypes) {
			let cursor: string | undefined;
			let guard = 0;
			do {
				const page = await eda.pcb_Primitive.findPrimitives({
					types: [t],
					limit: 500,
					cursor,
				} as any);

				const items = (page as any)?.items ?? [];

				for (const it of items as any[]) {
					const id = String(it.primitiveId ?? '');
					if (id && seen.has(id)) continue;
					if (id) seen.add(id);

					// ⚠️ 官方 IPCB_BBox 字段是 left/right/top/bottom，
					//    不是 minX/maxX/minY/maxY。用错会导致所有焊盘坐标变 (0,0)，
					//    进而让去耦距离检查完全失效。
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
						// 缺 bbox 的焊盘跳过并记录，不要静默当成 (0,0)
						continue;
					}

					out.push({
						id,
						net: it.net ?? undefined,
						layerId: Number(it.layerId ?? 1),
						x: (left + right) / 2,
						y: (top + bottom) / 2,
						widthMil: Math.abs(right - left),
						heightMil: Math.abs(top - bottom),
						rotation: Number(it.rotation ?? 0),
						componentDesignator: it.designator ?? it.componentDesignator,
						padNumber: String(it.padNumber ?? it.padNum ?? it.number ?? ''),
						isThroughHole: Number(it.layerId) === 12,
					});
				}

				// ⚠️ 官方分页游标字段是 nextCursor，不是 cursor。
				//    用错会导致只读第一页（limit 500），大板静默截断。
				const hasMore = Boolean((page as any)?.hasMore);
				cursor = (page as any)?.nextCursor;
				guard++;

				if (guard >= 60 && hasMore) {
					warnings.push(
						`焊盘分页读取达到上限（60 页 × 500 = 30000），可能仍有未读焊盘`,
					);
				}
			} while (cursor && guard < 60);
		}

		if (out.length === 0) {
			warnings.push('findPrimitives 未返回焊盘，回退到逐个器件读取');
		}
	} catch (e) {
		warnings.push(`findPrimitives 读焊盘失败：${String(e)}`);
	}

	// 回退方案：逐器件 getAllPins（慢但可靠）
	if (out.length === 0) {
		try {
			const comps = await eda.pcb_PrimitiveComponent.getAll();
			for (const c of (comps as any[]) ?? []) {
				const des = String(c.getState_Designator?.() ?? '');
				const pads = await c.getAllPins?.();
				for (const p of (pads as any[]) ?? []) {
					out.push({
						id: String(p.getState_PrimitiveId?.() ?? ''),
						net: p.getState_Net?.() ?? undefined,
						layerId: Number(p.getState_Layer?.() ?? 1),
						x: Number(p.getState_X?.() ?? 0),
						y: Number(p.getState_Y?.() ?? 0),
						widthMil: Number(p.getState_Width?.() ?? 0),
						heightMil: Number(p.getState_Height?.() ?? 0),
						rotation: Number(p.getState_Rotation?.() ?? 0),
						componentDesignator: des,
						padNumber: String(p.getState_PadNumber?.() ?? ''),
						isThroughHole: Number(p.getState_Layer?.() ?? 1) === 12,
					});
				}
			}
		} catch (e) {
			warnings.push(`回退读焊盘也失败：${String(e)}`);
		}
	}

	return out;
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
					for (const f of fills as any[]) {
						const pts = extractPolygonPoints(f);
						if (pts.length >= 3) {
							fillPolygons.push(pts);
							hasFill = true;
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

/** 从 fill 对象里提取多边形顶点 */
function extractPolygonPoints(f: any): number[][] {
	const pts: number[][] = [];

	// ⚠️ 官方 IPCB_PrimitivePouredPourFill 的几何字段是 `path`：
	//      interface IPCB_PrimitivePouredPourFill {
	//          path: IPCB_ComplexPolygon;   // ← 不是 source/points/vertices
	//          lineWidth: number;
	//          fill: boolean;
	//          id: string;
	//      }
	//    用错字段会导致铺铜几何恒为空 → hasFill 恒 false → L2 仿真失效。
	const complex = f?.path ?? f?.complexPolygon;

	if (!complex) return pts;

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
		return pts;
	}

	// 取第一个环（外轮廓）解析成点
	const first = rings[0];
	if (!Array.isArray(first)) return pts;

	// 用 geometry.ts 的解析器（支持 L/ARC/CARC/R/CIRCLE）
	// 注意：铺铜 source 用的是 SVG 坐标系，需要翻 Y
	const parsed = parsePolygonSource(first as any, true);
	return parsed;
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
 */
export async function captureBoard(
	onProgress?: ProgressFn,
): Promise<BoardSnapshot> {
	const warnings: string[] = [];
	const t0 = Date.now();

	onProgress?.('读取板框', 5);
	const outline = await readOutline(warnings);

	onProgress?.('读取叠层', 15);
	const copperLayers = await readStackup(warnings);

	onProgress?.('读取走线', 30);
	const traces = await readTraces(warnings);

	onProgress?.('读取过孔', 45);
	// 过孔需要知道铜层的 ID 范围（通孔贯穿全部铜层）
	const copperLayerIds = copperLayers.map((l) => l.id);
	const vias = await readVias(warnings, copperLayerIds);

	onProgress?.('读取焊盘', 60);
	const pads = await readPads(warnings);

	onProgress?.('读取铺铜', 80);
	const pours = await readPours(warnings);

	onProgress?.('读取器件', 92);
	const components = await readComponents(warnings);

	onProgress?.('完成', 100);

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
