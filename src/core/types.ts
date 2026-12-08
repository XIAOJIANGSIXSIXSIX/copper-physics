/**
 * 板级快照的数据模型
 *
 * 设计原则：
 * 1. 纯数据，不含任何 eda 引用 —— 让算法层可以脱离编辑器单测
 * 2. 一次读取，多次复用 —— API 往返约 400ms，是真正的瓶颈
 * 3. 单位统一用 mil（EDA 原生），内部计算时再转 SI
 */

/** 铜箔层（只关心导电层） */
export interface CopperLayer {
	/** EDA 层 ID（注意：1=Top, 2=Bottom, 15~20=内层。不等于物理层序） */
	id: number;
	name: string;
	/** 物理层序（从 getStackup().zIndex 来，从顶到底递增） */
	zIndex: number;
	/** 铜厚（mil） */
	thicknessMil: number;
	/** 该层之上的介质厚度（mil），顶层为 0 */
	dielectricBelowMil: number;
	/** 介质介电常数 */
	permittivity: number;
	/** 介质损耗角正切 */
	lossTangent: number;
	/** 材料名 */
	material: string;
}

/** 走线（含圆弧，圆弧退化为弦段 + 记录原弧长） */
export interface TraceSegment {
	id: string;
	net: string;
	layerId: number;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	/** 线宽（mil） */
	widthMil: number;
	/** 是否来自圆弧（圆弧的电阻要按弧长算，不能按弦长） */
	isArc: boolean;
	/** 圆弧的真实长度（mil），非圆弧时等于弦长 */
	trueLengthMil: number;
}

/**
 * 过孔类型
 *
 * 平台枚举 EPCB_PrimitiveViaType：
 *   VIA    = 0  通孔（贯穿所有层）
 *   BLIND  = 1  盲埋孔（只连接部分层）
 *   SUTURE = 2  缝合孔（通孔的一种，用于连接铺铜）
 */
export type ViaKind = 'through' | 'blind' | 'suture';

/** 过孔 */
export interface ViaInfo {
	id: string;
	net: string;
	x: number;
	y: number;
	/** 钻孔直径（mil） */
	holeDiameterMil: number;
	/** 焊盘外径（mil） */
	diameterMil: number;
	/** 过孔类型 */
	kind: ViaKind;
	/**
	 * 起止层（层 ID）
	 *
	 * ⚠️ 平台没有直接给盲埋孔的层范围。
	 *    通孔/缝合孔固定贯穿全部铜层，这里填实际的首末层 ID。
	 *    盲埋孔只能从 designRuleBlindViaName 反查规则表，
	 *    拿不到时按通孔处理并在 warnings 里标注。
	 */
	fromLayerId: number;
	toLayerId: number;
	/** 盲埋孔规则名（仅 kind === 'blind' 时有值） */
	blindViaRuleName?: string;
	/** 层范围是否未知（盲埋孔且反查失败） */
	layerRangeUnknown?: boolean;
}

/** 焊盘 */
export interface PadInfo {
	id: string;
	net: string | undefined;
	layerId: number;
	x: number;
	y: number;
	widthMil: number;
	heightMil: number;
	/** 旋转（单位为度） */
	rotation: number;
	/** 所属器件位号（若属于某器件） */
	componentDesignator?: string;
	/** 焊盘编号 */
	padNumber: string;
	/** 是否通孔焊盘（贯穿所有层） */
	isThroughHole: boolean;
}

/** 铺铜（边框 + 实际填充几何） */
export interface PourInfo {
	id: string;
	net: string;
	layerId: number;
	pourName: string;
	/** 填充多边形的顶点（每个元素是一圈闭合轮廓，可能带孔） */
	fillPolygons: number[][][];
	/** 是否真的有实铜（poured-list 里存在才为 true） */
	hasFill: boolean;
}

/** 器件 */
export interface ComponentInfo {
	id: string;
	designator: string;
	/** 器件名（注意：可能是 "={Value}" 这类属性引用表达式） */
	name: string;
	/** 立创商城编号，用于拉规格书 */
	supplierId?: string;
	/** 其它属性（Value/Capacitance 等，键名随库模板变） */
	otherProperty: Record<string, string | number | boolean>;
	layerId: number;
	x: number;
	y: number;
	rotation: number;
	/** 本器件的所有焊盘 id */
	padIds: string[];
}

/** 板框 */
export interface BoardOutline {
	/** 板框多边形（mil） */
	points: number[][];
	/** 外接矩形 */
	bbox: { minX: number; minY: number; maxX: number; maxY: number };
}

/** 整板快照 */
export interface BoardSnapshot {
	/** 快照时间戳，用于判断是否过期 */
	timestamp: number;
	/** 板名/工程名，便于报告标注 */
	projectName: string;
	documentName: string;

	outline: BoardOutline;
	copperLayers: CopperLayer[];
	traces: TraceSegment[];
	vias: ViaInfo[];
	pads: PadInfo[];
	pours: PourInfo[];
	components: ComponentInfo[];

	/** 读取过程中的告警（数据缺失、接口不可用等），必须展示给用户而不是静默吞掉 */
	warnings: string[];
}

/** 单位换算常数 */
export const MIL_TO_M = 2.54e-5;
export const OZ_TO_METER = 3.5e-5; // 1 oz 铜厚 ≈ 35 µm
export const COPPER_RESISTIVITY = 1.724e-8; // 铜电阻率 Ω·m @20°C
export const COPPER_TEMP_COEFF = 0.00393; // 温度系数 /°C

/** mil 转米 */
export function mil2m(v: number): number {
	return v * MIL_TO_M;
}

/** 由线宽/铜厚算走线单位长度的电阻（Ω/m） */
export function traceResistancePerMeter(widthMil: number, thicknessMil: number, tempC = 20): number {
	const w = mil2m(widthMil);
	const t = mil2m(thicknessMil);
	const rho = COPPER_RESISTIVITY * (1 + COPPER_TEMP_COEFF * (tempC - 20));
	if (w <= 0 || t <= 0) return Number.POSITIVE_INFINITY;
	return rho / (w * t);
}

/** 算一段走线的电阻（Ω） */
export function traceResistance(seg: TraceSegment, thicknessMil: number, tempC = 20): number {
	const len = mil2m(seg.trueLengthMil);
	return traceResistancePerMeter(seg.widthMil, thicknessMil, tempC) * len;
}

/**
 * 过孔电阻（Ω）
 *
 * 关键点：孔壁是镀层，厚度约 20~25µm，不是实心铜柱。
 * 很多人算 IR Drop 时把过孔当 0 欧，这是最常见的错误来源。
 */
export function viaResistance(via: ViaInfo, boardThicknessMil: number, platingThicknessMil = 1.0): number {
	const h = mil2m(boardThicknessMil);
	const rOuter = mil2m(via.diameterMil / 2);
	const plate = mil2m(platingThicknessMil);
	const rInner = Math.max(0, rOuter - plate);
	const area = Math.PI * (rOuter * rOuter - rInner * rInner);
	if (area <= 0) return Number.POSITIVE_INFINITY;
	return (COPPER_RESISTIVITY * h) / area;
}
