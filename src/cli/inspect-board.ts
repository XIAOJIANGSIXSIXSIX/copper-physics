/**
 * 板级体检 —— 在 EDA 里跑 captureBoard，返回详细的铺铜/坐标信息
 *
 * 用途：排查「铺铜几何是否正确」——
 *   · 铺铜 bbox 是否落在板框内（超出 → 解析可能错位）
 *   · 每个铺铜的铜岛数量 / 点数（岛数异常多 → 圆弧方向/链式 ARC 可能有问题）
 *
 * 在 EDA invoke 里跑：先 bundle 成 iife，再 `return await CPB.inspectBoard()`。
 */

import type { BoardSnapshot } from '../core/types';
import { captureBoard } from '../core/snapshot';

function bbox(pts: number[][]) {
	if (pts.length === 0)
		return null;
	let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
	for (const [x, y] of pts) {
		if (x < minX)
			minX = x;
		if (y < minY)
			minY = y;
		if (x > maxX)
			maxX = x;
		if (y > maxY)
			maxY = y;
	}
	return {
		minX: Math.round(minX * 10) / 10,
		minY: Math.round(minY * 10) / 10,
		maxX: Math.round(maxX * 10) / 10,
		maxY: Math.round(maxY * 10) / 10,
		w: Math.round((maxX - minX) * 10) / 10,
		h: Math.round((maxY - minY) * 10) / 10,
	};
}

export async function inspectBoard() {
	const g = globalThis as any;
	let board: BoardSnapshot = g.__cpInspectBoard;
	if (!board) {
		board = await captureBoard();
		g.__cpInspectBoard = board;
	}

	const tracePts: number[][] = [];
	for (const t of board.traces)
		tracePts.push([t.x1, t.y1], [t.x2, t.y2]);
	const padPts: number[][] = board.pads.map(p => [p.x, p.y]);

	// 铺铜逐个
	const pours = board.pours.map((p, i) => {
		const all: number[][] = [];
		const islands = p.fillPolygons.map((ring, j) => {
			all.push(...ring);
			return { j, n: ring.length, bbox: bbox(ring) };
		});
		// 找最大的岛
		let biggest = islands[0] ?? null;
		for (const isl of islands) {
			const bb = isl.bbox!;
			const cur = biggest!.bbox!;
			if (bb.w * bb.h > cur.w * cur.h)
				biggest = isl;
		}
		return {
			index: i,
			layerId: p.layerId,
			net: p.net,
			pourName: p.pourName,
			hasFill: p.hasFill,
			islandCount: p.fillPolygons.length,
			bbox: bbox(all),
			biggestIsland: biggest,
			islandBoxes: islands.slice(0, 30),
		};
	});

	// 铺铜最远点
	const pourPts: number[][] = [];
	for (const p of board.pours) {
		for (const ring of p.fillPolygons)
			pourPts.push(...ring);
	}

	return {
		project: board.projectName,
		document: board.documentName,
		counts: {
			layers: board.copperLayers.length,
			layerIds: board.copperLayers.map(l => l.id),
			components: board.components.length,
			pads: board.pads.length,
			traces: board.traces.length,
			vias: board.vias.length,
			pours: board.pours.length,
		},
		outline: {
			pointCount: board.outline.points.length,
			bbox: board.outline.bbox,
		},
		bboxes: {
			traces: bbox(tracePts),
			pads: bbox(padPts),
			pours: bbox(pourPts),
		},
		pours,
		warnings: board.warnings.slice(0, 30),
	};
}
