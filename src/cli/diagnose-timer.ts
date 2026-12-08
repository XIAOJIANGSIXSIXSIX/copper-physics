/**
 * 最小复现：setTimeout 在 invoke 环境里能否 resolve
 */

export async function testSetTimeout() {
	const log: any[] = [];

	log.push({ step: 'start', ms: Date.now() });

	// 测试 1：Promise.resolve 微任务
	const t1 = Date.now();
	await Promise.resolve();
	log.push({ step: 'microtask', ms: Date.now() - t1, ok: true });

	// 测试 2：setTimeout(0)
	const t2 = Date.now();
	const timeoutResult = await Promise.race([
		new Promise<string>((r) => setTimeout(() => r('resolved'), 0)),
		new Promise<string>((r) => {
			// 用一个纯 CPU 循环做超时（不用 setTimeout）
			// 但这样会阻塞，所以用 Promise.resolve 链做计数
			let n = 0;
			const check = () => {
				n++;
				if (n > 100000) {
					r('TIMEOUT');
				} else {
					Promise.resolve().then(check);
				}
			};
			Promise.resolve().then(check);
		}),
	]);
	log.push({ step: 'setTimeout(0)', ms: Date.now() - t2, result: timeoutResult });

	// 测试 3：queueMicrotask
	const t3 = Date.now();
	const microResult = await Promise.race([
		new Promise<string>((r) => {
			if (typeof queueMicrotask === 'function') {
				queueMicrotask(() => r('resolved'));
			} else {
				r('unavailable');
			}
		}),
		new Promise<string>((r) => {
			let n = 0;
			const check = () => {
				n++;
				if (n > 100000) r('TIMEOUT');
				else Promise.resolve().then(check);
			};
			Promise.resolve().then(check);
		}),
	]);
	log.push({ step: 'queueMicrotask', ms: Date.now() - t3, result: microResult });

	// 测试 4：setTimeout 带 1ms
	const t4 = Date.now();
	const t4Result = await Promise.race([
		new Promise<string>((r) => setTimeout(() => r('resolved'), 1)),
		new Promise<string>((r) => {
			let n = 0;
			const check = () => {
				n++;
				if (n > 100000) r('TIMEOUT');
				else Promise.resolve().then(check);
			};
			Promise.resolve().then(check);
		}),
	]);
	log.push({ step: 'setTimeout(1)', ms: Date.now() - t4, result: t4Result });

	// 测试 5：MessageChannel（另一种宏任务）
	const t5 = Date.now();
	const t5Result = await Promise.race([
		new Promise<string>((r) => {
			try {
				if (typeof MessageChannel === 'function') {
					const ch = new MessageChannel();
					ch.port1.onmessage = () => r('resolved');
					ch.port2.postMessage(null);
				} else {
					r('unavailable');
				}
			} catch (e) {
				r('error: ' + String(e).slice(0, 40));
			}
		}),
		new Promise<string>((r) => {
			let n = 0;
			const check = () => {
				n++;
				if (n > 100000) r('TIMEOUT');
				else Promise.resolve().then(check);
			};
			Promise.resolve().then(check);
		}),
	]);
	log.push({ step: 'MessageChannel', ms: Date.now() - t5, result: t5Result });

	return { log };
}
