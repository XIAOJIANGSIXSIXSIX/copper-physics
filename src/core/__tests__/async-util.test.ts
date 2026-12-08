/**
 * 异步原语回归测试
 *
 * ## 这个测试防的是什么
 *
 * 实测发现 **`setTimeout` 在 EasyEDA 的 `invoke` 环境里永远不会触发回调**：
 *
 *   microtask (Promise.resolve)   0ms   ✓ 可用
 *   setTimeout(0)                63ms   ✗ TIMEOUT（永不 resolve）
 *   setTimeout(1)               124ms   ✗ TIMEOUT（永不 resolve）
 *   queueMicrotask                    ✗ unavailable
 *   MessageChannel                    ✗ unavailable
 *
 * 后果：`ir.ts` 里 `await new Promise(r => setTimeout(r, 0))` 会永久挂起，
 * 导致 IR Drop 在编辑器里跑不完（CLI 1.7 秒 → 编辑器超过 240 秒超时）。
 *
 * 修复：改用微任务让出（`yieldToEventLoop()`）。
 *
 * ## 这个测试能验证什么
 *
 * Node 环境里 setTimeout 是正常的，所以无法直接复现 EDA 的问题。
 * 但可以验证：
 *   1. `yieldToEventLoop()` 确实能让出执行栈
 *   2. `safeDelay()` 在 setTimeout 不工作时不会永久挂起
 *   3. core 层不再依赖 setTimeout 做关键让出
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { hasWorkingSetTimeout, safeDelay, softYield, yieldToEventLoop } from '../async-util';

let passed = 0;
let failed = 0;

function assertTrue(cond: boolean, msg: string) {
	if (cond) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}`);
	}
}

function assertEqual(a: unknown, b: unknown, msg: string) {
	if (a === b) {
		passed++;
		console.log(`  ✓ ${msg}`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${JSON.stringify(a)}, 期望 ${JSON.stringify(b)}`);
	}
}

console.log(`\n${'='.repeat(70)}`);
console.log('异步原语回归测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] yieldToEventLoop 能让出执行栈');
{
	const order: string[] = [];

	const p = (async () => {
		order.push('A');
		await yieldToEventLoop();
		order.push('C');
	})();

	order.push('B');

	await p;

	console.log(`    执行顺序: ${order.join(' → ')}`);

	assertEqual(order[0], 'A', '同步部分先执行（A）');
	assertEqual(order[1], 'B', '让出后同步代码继续（B）');
	assertEqual(order[2], 'C', '微任务最后执行（C）');
	assertTrue(order.length === 3, '总共 3 个标记');
}

// ============================================================
console.log('\n[2] yieldToEventLoop 不阻塞');
{
	const t0 = Date.now();
	for (let i = 0; i < 1000; i++) {
		await yieldToEventLoop();
	}
	const ms = Date.now() - t0;

	console.log(`    1000 次让出耗时 ${ms}ms`);
	assertTrue(ms < 100, `1000 次让出 < 100ms（实际 ${ms}ms）`);
}

// ============================================================
console.log('\n[3] softYield 可用');
{
	const t0 = Date.now();
	await softYield();
	const ms = Date.now() - t0;
	assertTrue(ms < 50, `softYield 快速返回（${ms}ms）`);
}

// ============================================================
console.log('\n[4] safeDelay 在 setTimeout 正常时是真延迟');
{
	// Node 环境 setTimeout 正常
	assertTrue(hasWorkingSetTimeout(), 'Node 环境有 setTimeout');

	const t0 = Date.now();
	await safeDelay(50);
	const ms = Date.now() - t0;

	console.log(`    safeDelay(50) 实际 ${ms}ms`);
	assertTrue(ms >= 40, `至少等了 40ms（实际 ${ms}ms）`);
	assertTrue(ms < 200, `不会等太久（实际 ${ms}ms）`);
}

// ============================================================
console.log('\n[5] safeDelay 在 setTimeout 失效时不会永久挂起');
{
	// 模拟 setTimeout 失效：临时替换成永不调用的版本
	const originalSetTimeout = globalThis.setTimeout;
	try {
		// 替换成永不触发的
		(globalThis as any).setTimeout = (_fn: any, _ms: any) => {
			return 0; // 什么都不做
		};

		const t0 = Date.now();
		await safeDelay(5000); // 请求 5 秒，但 setTimeout 失效
		const ms = Date.now() - t0;

		console.log(`    setTimeout 失效时 safeDelay(5000) 实际 ${ms}ms`);
		assertTrue(ms < 1000, `★ 不会真的等 5 秒（实际 ${ms}ms）`);
	}
	finally {
		globalThis.setTimeout = originalSetTimeout;
	}
}

// ============================================================
console.log('\n[6] core 层不再用 setTimeout 做关键让出');
{
	// 检查 ir.ts / multi-ir.ts 里没有 `await new Promise(... setTimeout ...)`
	const coreDir = path.join(process.cwd(), 'src', 'core');
	const files = ['ir.ts', 'multi-ir.ts'];

	for (const f of files) {
		const p = path.join(coreDir, f);
		if (!fs.existsSync(p)) {
			console.log(`    ${f} 不存在，跳过`);
			continue;
		}
		const src = fs.readFileSync(p, 'utf8');

		// 找 `await new Promise(...setTimeout...)` 这种模式
		const badPattern = /await\s+new\s+Promise[^;]*setTimeout/;
		const hasBad = badPattern.test(src);

		// 找 yieldToEventLoop 导入
		const hasYield = src.includes('yieldToEventLoop');

		console.log(`    ${f}: 有 setTimeout 让出=${hasBad}, 用 yieldToEventLoop=${hasYield}`);
		assertTrue(!hasBad, `★ ${f} 不再用 setTimeout 让出`);
		assertTrue(hasYield, `${f} 使用 yieldToEventLoop`);
	}
}

// ============================================================
console.log('\n[7] snapshot.ts 的 withTimeout 已移除');
{
	const p = path.join(process.cwd(), 'src', 'core', 'snapshot.ts');
	const src = fs.readFileSync(p, 'utf8');

	// 找函数定义（不是注释里的提及）
	const hasFunc = /function\s+withTimeout/.test(src);
	console.log(`    withTimeout 函数定义存在: ${hasFunc}`);
	assertTrue(!hasFunc, '★ withTimeout 已移除（它依赖 setTimeout 做超时）');
}

// ============================================================
console.log('\n[8] 大量迭代让出的稳定性');
{
	// 模拟 PCG 的让出频率：1339 迭代 / 每 50 次让出 = 27 次
	// 但这里测 100 次，确保没有累积问题
	const t0 = Date.now();
	let counter = 0;

	const work = async () => {
		for (let i = 0; i < 100; i++) {
			// 模拟一次迭代的工作
			let s = 0;
			for (let k = 0; k < 1000; k++) s += k;
			counter += s % 2;

			if (i % 50 === 0) {
				await yieldToEventLoop();
			}
		}
	};

	await work();
	const ms = Date.now() - t0;

	console.log(`    100 次迭代（2 次让出）耗时 ${ms}ms`);
	assertTrue(ms < 500, `耗时合理（${ms}ms）`);
	assertTrue(counter >= 0, '计数正常');
}

console.log(`\n${'='.repeat(70)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
