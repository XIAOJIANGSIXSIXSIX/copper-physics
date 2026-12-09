/**
 * 深挖 epru 的 PCB 段记录格式
 *
 * 重点看：PAD_NET / PRIMITIVE / POURED / COMPONENT 的实际字段
 */

export async function inspect() {
	const proj = await eda.dmt_Project.getCurrentProjectInfo();
	const file = await eda.sys_FileManager.getProjectFile(proj!.uuid);

	const buf = await file!.arrayBuffer();
	const u8 = new Uint8Array(buf);
	const dv = new DataView(buf);

	let eocd = -1;
	for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65558); i--) {
		if (dv.getUint32(i, true) === 0x06054B50) {
			eocd = i;
			break;
		}
	}
	const count = dv.getUint16(eocd + 10, true);
	const cdOffset = dv.getUint32(eocd + 16, true);
	const entries: any[] = [];
	let p = cdOffset;
	for (let i = 0; i < count; i++) {
		if (dv.getUint32(p, true) !== 0x02014B50)
			break;
		const method = dv.getUint16(p + 10, true);
		const compSize = dv.getUint32(p + 20, true);
		const nameLen = dv.getUint16(p + 28, true);
		const extraLen = dv.getUint16(p + 30, true);
		const commentLen = dv.getUint16(p + 32, true);
		const localOffset = dv.getUint32(p + 42, true);
		const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));
		entries.push({ name, compSize, method, localOffset });
		p += 46 + nameLen + extraLen + commentLen;
	}

	async function inflate(compressed: Uint8Array): Promise<Uint8Array> {
		const ds = new DecompressionStream('deflate-raw');
		const w = ds.writable.getWriter();
		// 用 as 断言绕过 lib.dom 的 BufferSource 类型收窄
		void w.write(compressed as unknown as BufferSource);
		void w.close();
		const r = ds.readable.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await r.read();
			if (done)
				break;
			chunks.push(value);
			total += value.length;
		}
		const out = new Uint8Array(total);
		let off = 0;
		for (const c of chunks) {
			out.set(c, off);
			off += c.length;
		}
		return out;
	}

	const epru = entries.find(e => e.name.endsWith('.epru'));
	const lo = epru.localOffset;
	const nl = dv.getUint16(lo + 26, true);
	const el = dv.getUint16(lo + 28, true);
	const ds0 = lo + 30 + nl + el;
	const raw = u8.slice(ds0, ds0 + epru.compSize);
	const bytes = epru.method === 0 ? raw : await inflate(raw);
	const text = new TextDecoder().decode(bytes);

	// 只取 PCB 段 ae66d2b5285b7862
	const lines = text.split('\n');
	const samples: Record<string, string[]> = {};
	let inTarget = false;
	const wanted = ['PAD_NET', 'PRIMITIVE', 'POURED', 'POUR', 'COMPONENT', 'LAYER', 'POLY', 'LINE'];

	for (const line of lines) {
		const bar = line.indexOf('||');
		if (bar < 0)
			continue;
		let shell: any;
		try {
			shell = JSON.parse(line.slice(0, bar));
		}
		catch {
			continue;
		}
		if (shell.type === 'DOCHEAD') {
			let pl: any = {};
			try {
				pl = JSON.parse(line.slice(bar + 2).replace(/\|\s*$/, ''));
			}
			catch { /* ignore */ }
			inTarget = pl.docType === 'PCB' && pl.uuid === 'ae66d2b5285b7862';
			continue;
		}
		if (!inTarget)
			continue;
		const t = String(shell.type);
		if (!wanted.includes(t))
			continue;
		if (!samples[t])
			samples[t] = [];
		if (samples[t].length < 3) {
			const payload = line.slice(bar + 2).replace(/\|\s*$/, '');
			samples[t].push(`${shell.id} => ${payload.length > 400 ? `${payload.slice(0, 400)}...` : payload}`);
		}
	}

	// 也看一个 FOOTPRINT 段（ae66..._f62e...）的 PAD 记录
	let footprintSample: any = null;
	let inFp = false;
	for (const line of lines) {
		const bar = line.indexOf('||');
		if (bar < 0)
			continue;
		let shell: any;
		try {
			shell = JSON.parse(line.slice(0, bar));
		}
		catch {
			continue;
		}
		if (shell.type === 'DOCHEAD') {
			let pl: any = {};
			try {
				pl = JSON.parse(line.slice(bar + 2).replace(/\|\s*$/, ''));
			}
			catch { /* ignore */ }
			inFp = pl.docType === 'FOOTPRINT' && String(pl.uuid || '').includes('ae66d2b5285b7862');
			if (inFp && !footprintSample)
				footprintSample = { docUuid: pl.uuid, pads: [] };
			continue;
		}
		if (!inFp || !footprintSample)
			continue;
		if (shell.type === 'PAD' && footprintSample.pads.length < 2) {
			const payload = line.slice(bar + 2).replace(/\|\s*$/, '');
			footprintSample.pads.push(`${shell.id} => ${payload.length > 350 ? `${payload.slice(0, 350)}...` : payload}`);
		}
	}

	return { samples, footprintSample };
}
