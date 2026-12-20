/** 导出 SMARTBAND 3V3 IR Drop 的电压场，供演示视频热力图渲染 */
import * as fs from 'node:fs';
import { solveIRDrop } from '../core/ir';
import { deserializeSnapshot } from '../core/snapshot-io';

async function main() {
	const raw = fs.readFileSync('samples/SMARTBAND-C6-PCB3.json', 'utf8');
	const board = deserializeSnapshot(raw);
	const r = await solveIRDrop(board, { net: '3V3', currentA: 0.354, gridMil: 7.87 });
	if (!r.ok || !r.grid || !r.normalizedField) {
		console.error('solve failed:', r.error);
		process.exit(1);
	}
	const g = r.grid;
	const out = {
		nx: g.nx,
		ny: g.ny,
		gridMil: g.gridMil,
		originX: g.originX,
		originY: g.originY,
		copper: Array.from(g.copper),
		field: Array.from(r.normalizedField),
		maxDropV: r.maxDropV,
		resistanceOhm: r.resistanceOhm,
		currentA: r.currentA,
		sources: r.sources,
		sinks: r.sinks,
	};
	fs.mkdirSync('D:\\tmp\\video-cp', { recursive: true });
	fs.writeFileSync('D:\\tmp\\video-cp\\heatmap.json', JSON.stringify(out));
	console.log(`heatmap dumped: ${g.nx}x${g.ny}, maxDrop=${(r.maxDropV * 1000).toFixed(3)}mV, R=${(r.resistanceOhm * 1000).toFixed(3)}mΩ`);
}

main().catch((e) => { console.error(e); process.exit(1); });
