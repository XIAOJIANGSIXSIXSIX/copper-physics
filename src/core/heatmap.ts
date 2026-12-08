/**
 * 热力图数据准备
 *
 * 为什么不直接在 IFrame 里算：
 *   IFrame 拿不到 eda.sys_* 接口（那些挂在主线程全局上）。
 *   所以架构必须是：
 *     主线程：抓数据 + 求解 → 生成图像数据 → 存到 SYS_Storage
 *     IFrame：从 SYS_Storage 读 → 渲染
 *
 * 为什么用 storage 而不是 postMessage：
 *   官方没有任何 IFrame 与主线程通信的文档（类型定义里 postMessage / window.parent 出现 0 次）。
 *   SYS_Storage 是唯一有文档保证的跨上下文通道，
 *   官方 eext-jlc-order-dfm-checker 就是这么做的（存 pcbDfmReportData）。
 */

import type { CurrentDensityResult } from './current';
import type { Grid } from './fvm';
import type { IRSolveResult } from './ir';
import { normalizeDensityField } from './current';

/** 热力图的两种模式 */
export type HeatmapMode = 'voltage' | 'current';

/** 传给 IFrame 的完整渲染数据 */
export interface HeatmapPayload {
	/** 生成时间 */
	timestamp: number;
	/** 渲染模式 */
	mode: HeatmapMode;
	/** 网络名 */
	net: string;
	/** 电流 */
	currentA: number;
	/** 最大压降（V） */
	maxDropV: number;
	/** 压降百分比 */
	dropPercent: number;
	/** 等效电阻（Ω） */
	resistanceOhm: number;
	/** 源/汇 */
	sources: string[];
	sinks: string[];

	/** 栅格尺寸 */
	nx: number;
	ny: number;
	/** 栅格边长（mil） */
	gridMil: number;
	/** 栅格在 PCB 上的范围（mil） */
	bounds: { minX: number; minY: number; maxX: number; maxY: number };

	/**
	 * 归一化场数据（0~255 的灰度，-1 表示无铜）
	 *
	 * 用 Uint8 而不是 Float64 是为了减小存储体积：
	 *   62,500 节点 × 8 字节 = 500KB（Float64）
	 *   62,500 节点 × 1 字节 = 62KB（Uint8）
	 *   SYS_Storage 存 JSON 时还要 base64，所以压缩很有必要。
	 */
	fieldBase64: string;

	/** 求解信息 */
	solverInfo: {
		iterations: number;
		converged: boolean;
		solveMs: number;
	};

	/** 电流密度模式专用：热点信息 */
	currentInfo?: {
		/** 最大电流密度 A/mm² */
		maxDensity: number;
		/** 最小宽度 mil */
		minWidthMil: number;
		/** 热点数 */
		hotspotCount: number;
		/** 热点位置列表 */
		hotspots: Array<{ x: number; y: number; density: number; widthMil: number }>;
	};

	/** 提示 */
	warnings: string[];
}

/** 把 Uint8Array 转 base64（不依赖 Buffer，浏览器环境也能用） */
export function uint8ToBase64(arr: Uint8Array): string {
	let binary = '';
	const chunk = 0x8000; // 分块避免超长参数
	for (let i = 0; i < arr.length; i += chunk) {
		const sub = arr.subarray(i, Math.min(i + chunk, arr.length));
		binary += String.fromCharCode.apply(null, sub as unknown as number[]);
	}
	// btoa 在浏览器和 Node 16+ 都有
	return btoa(binary);
}

/** base64 转 Uint8Array */
export function base64ToUint8(b64: string): Uint8Array {
	const binary = atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

/**
 * 把求解结果转成热力图数据
 *
 * @param result  IR 求解结果
 * @param grid    栅格（提供范围信息）
 */
export function buildHeatmapPayload(
	result: IRSolveResult,
	grid: Grid,
): HeatmapPayload {
	const nodeCount = grid.nx * grid.ny;
	const field = new Uint8Array(nodeCount);

	// 无铜区域标记为 255（在渲染时特殊处理成透明）
	field.fill(255);

	if (result.ok && result.normalizedField) {
		let maxV = 0;
		for (let i = 0; i < nodeCount; i++) {
			if (!grid.copper[i])
				continue;
			const v = result.normalizedField[i];
			if (Number.isFinite(v) && v > maxV)
				maxV = v;
		}
		for (let i = 0; i < nodeCount; i++) {
			if (!grid.copper[i])
				continue;
			const v = result.normalizedField[i];
			const norm = maxV > 0 && Number.isFinite(v) ? v / maxV : 0;
			field[i] = Math.round(Math.max(0, Math.min(1, norm)) * 254);
		}
	}

	const gx = grid.gridMil;
	return {
		timestamp: Date.now(),
		mode: 'voltage',
		net: result.net,
		currentA: result.currentA,
		maxDropV: result.maxDropV,
		dropPercent: result.dropPercent,
		resistanceOhm: result.resistanceOhm,
		sources: result.sources,
		sinks: result.sinks,
		nx: grid.nx,
		ny: grid.ny,
		gridMil: grid.gridMil,
		bounds: {
			minX: grid.originX,
			minY: grid.originY,
			maxX: grid.originX + grid.nx * gx,
			maxY: grid.originY + grid.ny * gx,
		},
		fieldBase64: uint8ToBase64(field),
		solverInfo: {
			iterations: result.solverInfo.iterations,
			converged: result.solverInfo.converged,
			solveMs: result.solverInfo.solveMs,
		},
		warnings: result.warnings,
	};
}

/**
 * 把电流密度结果转成热力图数据
 *
 * 与电压热力图的差异：
 *   - 用对数刻度归一化（密度分布是长尾的，线性刻度会让 99% 区域看起来是 0）
 *   - 附带热点信息（窄颈位置）
 */
export function buildCurrentHeatmapPayload(
	result: CurrentDensityResult,
	net: string,
	currentA: number,
): HeatmapPayload {
	const norm = normalizeDensityField(result);

	return {
		timestamp: Date.now(),
		mode: 'current',
		net,
		currentA,
		maxDropV: 0,
		dropPercent: 0,
		resistanceOhm: 0,
		sources: [],
		sinks: [],
		nx: result.nx,
		ny: result.ny,
		gridMil: result.gridMil,
		bounds: result.bounds,
		fieldBase64: uint8ToBase64(norm),
		solverInfo: {
			iterations: 0,
			converged: true,
			solveMs: 0,
		},
		currentInfo: {
			maxDensity: result.maxDensity,
			minWidthMil: result.minWidthMil,
			hotspotCount: result.hotspotCount,
			hotspots: result.hotspots,
		},
		warnings: result.warnings,
	};
}
