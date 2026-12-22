/**
 * 一键运行全部测试
 *
 * 用法：npm test
 *
 * 因为项目里没有引测试框架（避免额外依赖），
 * 这个脚本负责：esbuild 打包各测试文件 → 用 node 跑 → 汇总结果。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const ESBUILD_WIN = join(ROOT, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe');
const ESBUILD_UNIX = join(ROOT, 'node_modules', '.bin', 'esbuild');

const esbuild = existsSync(ESBUILD_WIN) ? ESBUILD_WIN : ESBUILD_UNIX;

if (!existsSync(esbuild)) {
	console.error('找不到 esbuild，请先 npm install');
	process.exit(1);
}

const outDir = join(ROOT, 'build');
if (!existsSync(outDir))
	mkdirSync(outDir, { recursive: true });

const suites = [
	{ name: 'snapshot', desc: '板级快照读取（官方 API 契约）' },
	{ name: 'snapshot-io', desc: '快照 JSON 序列化（脱离编辑器）' },
	{ name: 'export-file', desc: '导出降级链（全在线模式）' },
	{ name: 'async-util', desc: '异步原语（setTimeout 在 EDA 里失效）' },
	{ name: 'solver', desc: '稀疏求解器 + 物理公式' },
	{ name: 'solver-deep', desc: '求解器深层验证（与稠密解对比）' },
	{ name: 'diagnostics', desc: 'L1 结构诊断 5 条规则（含负例）' },
	{ name: 'fvm', desc: '有限体积离散（解析解验证）' },
	{ name: 'geometry', desc: '几何解析（坐标系 / 圆弧）' },
	{ name: 'geometry-real', desc: '几何解析真实数据（防死循环）' },
	{ name: 'polygon-holes', desc: '铺铜孔洞嵌套判定' },
	{ name: 'pour-coords', desc: '铺铜坐标系（0.1mil ×10 + 不翻Y）' },
	{ name: 'ir', desc: 'IR Drop 端到端流水线' },
	{ name: 'heatmap', desc: '热力图数据层（base64 / 归一化）' },
	{ name: 'current', desc: '电流密度场 + IPC-2152 温升' },
	{ name: 'multi-ir', desc: '多层求解（过孔作层间耦合）' },
	{ name: 'audit-fixes', desc: '审计 S5/S6/S9 修复回归' },
	{ name: 'current-budget', desc: 'L4 电流预算（真实器件属性）' },
	{ name: 'eprj3', desc: 'eprj3 适配器（官方格式）' },
	{ name: 'epru-pads', desc: 'epru 焊盘还原（ATTR Footprint → FOOTPRINT 段 → 板级）' },
	{ name: 'p0-fixes', desc: 'P0 回归（跨层误接 / 铺铜孔洞 / 端点选择）' },
	{ name: 'cli', desc: 'CLI 端到端（退出码 + 解析解对照）' },
];

let totalPassed = 0;
let totalFailed = 0;
const results = [];

console.log(`\n${'='.repeat(70)}`);
console.log('Copper Physics · 全量测试');
console.log('='.repeat(70));

for (const s of suites) {
	const src = join(ROOT, 'src', 'core', '__tests__', `${s.name}.test.ts`);
	const out = join(outDir, `${s.name}.test.mjs`);

	if (!existsSync(src)) {
		console.log(`\n[跳过] ${s.name} —— 测试文件不存在`);
		continue;
	}

	console.log(`\n${'─'.repeat(70)}`);
	console.log(`▶ ${s.name} —— ${s.desc}`);
	console.log('─'.repeat(70));

	// 打包
	try {
		execFileSync(
			esbuild,
			[src, '--bundle', '--platform=node', '--format=esm', `--outfile=${out}`, '--log-level=error'],
			{ stdio: 'pipe' },
		);
	}
	catch (e) {
		console.error(`  打包失败：${e.message}`);
		totalFailed++;
		results.push({ name: s.name, ok: false, reason: '打包失败' });
		continue;
	}

	// 运行
	let output = '';
	let ok = true;
	try {
		output = execFileSync(process.execPath, [out], { encoding: 'utf-8', stdio: 'pipe' });
	}
	catch (e) {
		ok = false;
		output = (e.stdout ?? '') + (e.stderr ?? '');
	}

	// 打印输出（去掉重复的分隔线）
	for (const line of output.split('\n')) {
		if (line.includes('='.repeat(66)) || line.includes('='.repeat(70)))
			continue;
		if (line.trim())
			console.log(line);
	}

	// 解析结果
	const m = output.match(/(\d+)\s*通过[，,]\s*(\d+)\s*失败/);
	if (m) {
		const p = Number(m[1]);
		const f = Number(m[2]);
		totalPassed += p;
		totalFailed += f;
		results.push({ name: s.name, ok: f === 0, passed: p, failed: f });
	}
	else {
		results.push({ name: s.name, ok, reason: '无法解析结果' });
		if (!ok)
			totalFailed++;
	}
}

// 汇总
console.log(`\n${'='.repeat(70)}`);
console.log('汇总');
console.log('='.repeat(70));
for (const r of results) {
	const mark = r.ok ? '✓' : '✗';
	const detail = r.passed !== undefined ? `${r.passed} 通过 / ${r.failed} 失败` : (r.reason ?? '');
	console.log(`  ${mark} ${r.name.padEnd(12)} ${detail}`);
}
console.log('');
console.log(`  总计：${totalPassed} 通过，${totalFailed} 失败`);
console.log(`${'='.repeat(70)}\n`);

process.exit(totalFailed > 0 ? 1 : 0);
