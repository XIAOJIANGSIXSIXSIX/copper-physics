/**
 * 铜几何提取 —— 从板级快照里抽出某层某网络的实际铜区域
 *
 * 单独抽出来是因为 IR Drop 和电流密度分析都要用同一套逻辑，
 * 两处各写一遍容易不一致。
 */

import type { SimplePolygon } from './geometry';
import type { BoardSnapshot } from './types';

/**
 * 从板级快照提取某层某网络的铜几何
 *
 * 铜来源：
 *   1. 铺铜的填充多边形（fills）—— 最准
 *   2. 该网络在该层的走线（近似成矩形）
 *
 * 注意：走线用矩形近似会忽略两端的半圆头，
 * 误差约半个线宽。对长度远大于宽度的走线可以接受。
 */
export function extractCopperPolygons(
	snapshot: BoardSnapshot,
	net: string,
	layerId: number,
	warnings: string[] = [],
): SimplePolygon[] {
	const polys: SimplePolygon[] = [];

	// 1. 铺铜填充
	for (const pour of snapshot.pours) {
		if (pour.net !== net || pour.layerId !== layerId)
			continue;
		if (pour.fillPolygons.length > 0 && pour.fillPolygonHoles === undefined) {
			warnings.push(
				`铺铜 ${pour.pourName || pour.id}：旧版快照没有孔洞信息 → 按实心铜处理（可能低估压降、漏掉窄颈）`,
			);
		}
		for (let i = 0; i < pour.fillPolygons.length; i++) {
			const src = pour.fillPolygons[i];
			if (src.length < 3)
				continue;
			const holes = pour.fillPolygonHoles?.[i] ?? [];
			polys.push({ outer: src, holes });
		}
	}

	// 2. 该层的走线
	for (const t of snapshot.traces) {
		if (t.net !== net || t.layerId !== layerId)
			continue;

		const halfW = t.widthMil / 2;
		const dx = t.x2 - t.x1;
		const dy = t.y2 - t.y1;
		const len = Math.hypot(dx, dy);
		if (len < 1e-6)
			continue;

		const ux = dx / len;
		const uy = dy / len;
		const nx = -uy;
		const ny = ux;

		polys.push({
			outer: [
				[t.x1 + nx * halfW, t.y1 + ny * halfW],
				[t.x2 + nx * halfW, t.y2 + ny * halfW],
				[t.x2 - nx * halfW, t.y2 - ny * halfW],
				[t.x1 - nx * halfW, t.y1 - ny * halfW],
			],
			holes: [],
		});
	}

	if (polys.length === 0) {
		warnings.push(`网络 ${net} 在层 ${layerId} 上没有铜（无铺铜也无走线）`);
	}

	return polys;
}

/** 计算一组多边形的总包围盒 */
export function polygonsBounds(
	polys: SimplePolygon[],
): { minX: number; minY: number; maxX: number; maxY: number } | null {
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

	if (!Number.isFinite(minX))
		return null;
	return { minX, minY, maxX, maxY };
}

/** 估算多边形的铜面积（mil²），扣除孔洞 */
export function totalCopperArea(polys: SimplePolygon[]): number {
	const ringArea = (ring: number[][]): number => {
		let a = 0;
		for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
			a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
		}
		return Math.abs(a / 2);
	};

	let total = 0;
	for (const p of polys) {
		total += ringArea(p.outer);
		for (const h of p.holes) {
			total -= ringArea(h);
		}
	}
	return Math.max(0, total);
}
