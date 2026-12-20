/**
 * CLI 端到端测试
 *
 * 真正启动 CLI 进程，验证：
 *   1. 退出码语义（0 = 无 error / 1 = 有 error / 2 = 运行失败）
 *   2. 输出格式（text / json / markdown）
 *   3. 数值正确性（对照解析解）
 *
 * 这些测试需要一个已构建的 CLI（build/cli.mjs）。
 * 如果没有，测试会先构建。
 */

import { execFileSync, execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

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

function assertClose(a: number, b: number, tol: number, msg: string) {
	const rel = b !== 0 ? Math.abs(a - b) / Math.abs(b) : Math.abs(a);
	if (rel <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a.toPrecision(6)} ≈ ${b.toPrecision(6)}, 偏差 ${(rel * 100).toFixed(2)}%)`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}, 偏差 ${(rel * 100).toFixed(2)}%`);
	}
}

const ROOT = process.cwd();
const CLI = path.join(ROOT, 'build', 'cli.mjs');

/** 官方 format validate 认证通过的测试板 */
const VALID_EPCB2 = `{"type":"DOCHEAD","ticket":0,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"1111111111111111","version":"3.0"}|
{"type":"META","ticket":1,"id":"META"}||{"title":"CLITestBoard","schematic":"","board":"","parent":"","source":"","zIndex":-1}|
{"type":"CANVAS","ticket":2,"id":"CANVAS"}||{"originX":0,"originY":0,"unit":0,"gridXSize":10,"gridYSize":10,"snapXSize":5,"snapYSize":5,"gridType":0,"multiGridType":0,"highlightValue":0,"layerBrightness":{}}|
{"type":"BOARD","ticket":3,"id":"BOARD"}||{"path":[[0,0],[2000,0],[2000,100],[0,100]]}|
{"type":"LINE","ticket":4,"id":"aaaa000000000001"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"3V3","startX":0,"startY":50,"endX":2000,"endY":50,"width":100}|
{"type":"PAD","ticket":5,"id":"aaaa000000000002"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"3V3","num":"1","centerX":20,"centerY":50,"padAngle":0,"hole":null,"defaultPad":{"padType":"RECT","width":40,"height":40},"specialPad":[],"padOffsetX":0,"padOffsetY":0,"relativeAngle":0,"plated":true,"padType":"SMD","topSolderExpansion":0,"bottomSolderExpansion":0,"topPasteExpansion":0,"bottomPasteExpansion":0,"connectMode":0,"spokeSpace":0,"spokeWidth":0,"spokeAngle":0,"padLen":0}|
{"type":"PAD","ticket":6,"id":"aaaa000000000003"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"3V3","num":"2","centerX":1980,"centerY":50,"padAngle":0,"hole":null,"defaultPad":{"padType":"RECT","width":40,"height":40},"specialPad":[],"padOffsetX":0,"padOffsetY":0,"relativeAngle":0,"plated":true,"padType":"SMD","topSolderExpansion":0,"bottomSolderExpansion":0,"topPasteExpansion":0,"bottomPasteExpansion":0,"connectMode":0,"spokeSpace":0,"spokeWidth":0,"spokeAngle":0,"padLen":0}|
`;

/**
 * 在 VALID_EPCB2 上再加两个「孤立」的 VBAT 焊盘（没有走线相连）
 * → 必然报 net-fragmented error。
 *
 * 为什么不用原来的 3V3 来测割裂：
 *   v1.9.0 修了连接性判定（T 接 / 端点落在焊盘铜皮内）。
 *   原测试板「走线端点和焊盘没精确相接」其实在铜皮上是相连的（走线穿过焊盘），
 *   旧逻辑是误报；现在它不报错了。所以另外造一块真正断开的板来测「有 error → 退出码 1」。
 */
const FRAGMENTED_EPCB2 = `${VALID_EPCB2
}{"type":"PAD","ticket":7,"id":"bbbb000000000001"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"VBAT","num":"1","centerX":200,"centerY":900,"padAngle":0,"hole":null,"defaultPad":{"padType":"RECT","width":40,"height":40},"specialPad":[],"padOffsetX":0,"padOffsetY":0,"relativeAngle":0,"plated":true,"padType":"SMD","topSolderExpansion":0,"bottomSolderExpansion":0,"topPasteExpansion":0,"bottomPasteExpansion":0,"connectMode":0,"spokeSpace":0,"spokeWidth":0,"spokeAngle":0,"padLen":0}|
{"type":"PAD","ticket":8,"id":"bbbb000000000002"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"VBAT","num":"2","centerX":1800,"centerY":900,"padAngle":0,"hole":null,"defaultPad":{"padType":"RECT","width":40,"height":40},"specialPad":[],"padOffsetX":0,"padOffsetY":0,"relativeAngle":0,"plated":true,"padType":"SMD","topSolderExpansion":0,"bottomSolderExpansion":0,"topPasteExpansion":0,"bottomPasteExpansion":0,"connectMode":0,"spokeSpace":0,"spokeWidth":0,"spokeAngle":0,"padLen":0}|
`;

/** 跑 CLI，返回 { code, stdout, stderr } */
function runCli(args: string[]): { code: number; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync(process.execPath, [CLI, ...args], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 120000,
		});
		return { code: 0, stdout, stderr: '' };
	}
	catch (e: any) {
		return {
			code: e.status ?? 1,
			stdout: e.stdout ?? '',
			stderr: e.stderr ?? '',
		};
	}
}

/** 准备测试工程 */
function setupProject(): string {
	const dir = path.join(ROOT, 'build', 'cli-test-project.eprj3');
	if (!fs.existsSync(dir))
		fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'PCB1.epcb2'), VALID_EPCB2, 'utf8');
	return dir;
}

/** 准备「网络割裂」测试工程 */
function setupFragmentedProject(): string {
	const dir = path.join(ROOT, 'build', 'cli-test-fragmented.eprj3');
	if (!fs.existsSync(dir))
		fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'PCB1.epcb2'), FRAGMENTED_EPCB2, 'utf8');
	return dir;
}

console.log(`\n${'='.repeat(70)}`);
console.log('CLI 端到端测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[0] 准备');
{
	if (!fs.existsSync(CLI)) {
		console.log('    CLI 未构建，先构建...');
		execSync('npm run build:cli', { cwd: ROOT, stdio: 'pipe' });
	}
	assertTrue(fs.existsSync(CLI), 'CLI 已构建');
}

const project = setupProject();
const fragProject = setupFragmentedProject();

// ============================================================
console.log('\n[1] --help');
{
	const r = runCli(['--help']);
	assertEqual(r.code, 0, '--help 退出码 0');
	assertTrue(r.stdout.includes('Copper Physics CLI'), '输出包含标题');
	assertTrue(r.stdout.includes('analyze'), '输出列出 analyze 命令');
	assertTrue(r.stdout.includes('退出码'), '输出说明退出码');
}

// ============================================================
console.log('\n[2] info 命令');
{
	const r = runCli(['info', project, '--quiet']);
	console.log(`    退出码 ${r.code}`);
	assertEqual(r.code, 0, 'info 退出码 0');
	assertTrue(r.stdout.includes('2000 × 100'), '板框尺寸正确');
	assertTrue(r.stdout.includes('3V3'), '识别出 3V3 网络');
}

// ============================================================
console.log('\n[3] analyze 命令 + 退出码语义');
{
	const r = runCli(['analyze', fragProject, '--quiet']);
	console.log(`    退出码 ${r.code}`);
	console.log(`    输出含 error: ${r.stdout.includes('error')}`);

	// 这块测试板有两个孤立的 VBAT 焊盘，会报 net-fragmented error
	assertEqual(r.code, 1, '★ 有 error 时退出码为 1');
	assertTrue(r.stdout.includes('不连通') || r.stdout.includes('割裂'), '报出网络割裂');
}

// ============================================================
console.log('\n[4] analyze --format json');
{
	const r = runCli(['analyze', fragProject, '--quiet', '--format', 'json']);
	assertEqual(r.code, 1, 'JSON 格式时退出码仍为 1');

	let parsed: any = null;
	try {
		parsed = JSON.parse(r.stdout);
	}
	catch {
		/* 失败 */
	}
	assertTrue(parsed !== null, 'JSON 可解析');
	if (parsed) {
		assertTrue(typeof parsed.counts === 'object', '有 counts 字段');
		assertTrue(Array.isArray(parsed.findings), '有 findings 数组');
		assertTrue(parsed.findings.length > 0, `findings 有 ${parsed.findings?.length} 条`);
		if (parsed.findings?.length > 0) {
			const f = parsed.findings[0];
			assertTrue(!!f.ruleId, 'finding 有 ruleId');
			assertTrue(!!f.severity, 'finding 有 severity');
			assertTrue(!!f.fix, 'finding 有 fix（修法）');
		}
	}
}

// ============================================================
console.log('\n[5] analyze --format markdown');
{
	const r = runCli(['analyze', fragProject, '--quiet', '--format', 'markdown']);
	assertEqual(r.code, 1, 'markdown 格式时退出码仍为 1');
	assertTrue(r.stdout.includes('# Copper Physics 诊断报告'), '有标题');
	assertTrue(r.stdout.includes('| error |'), '有汇总表格');
}

// ============================================================
console.log('\n[6] ir 命令 + 数值正确性');
{
	const r = runCli(['ir', project, '--net', '3V3', '--current', '0.5', '--quiet']);
	console.log(`    退出码 ${r.code}`);
	assertEqual(r.code, 0, 'ir 成功时退出码 0');

	// 从输出解析电阻
	const m = r.stdout.match(/等效电阻\s+([\d.]+)\s*mΩ/);
	assertTrue(m !== null, '输出含等效电阻');
	if (m) {
		const measured = Number(m[1]);
		// 解析解：2000mil × 100mil × 1oz 铜带
		// R = L/(σ·t·W)，ρ=1.724e-8，t=1.37mil，W=100mil
		const MIL = 2.54e-5;
		const R = (2000 * MIL) / ((1 / 1.724e-8) * (1.37 * MIL) * (100 * MIL));
		const RmOhm = R * 1000;
		console.log(`    解析解 ${RmOhm.toFixed(3)} mΩ，实测 ${measured.toFixed(3)} mΩ`);
		assertClose(measured, RmOhm, 0.15, '★ 等效电阻与解析解一致（容差 15%）');
	}

	assertTrue(r.stdout.includes('收敛'), '输出收敛状态');
}

// ============================================================
console.log('\n[7] density 命令 + 数值正确性');
{
	const r = runCli(['density', project, '--net', '3V3', '--current', '0.5', '--quiet']);
	assertEqual(r.code, 0, 'density 成功时退出码 0');

	const m = r.stdout.match(/最大电流密度\s+([\d.]+)\s*A\/mm²/);
	assertTrue(m !== null, '输出含最大电流密度');
	if (m) {
		const measured = Number(m[1]);
		// 解析解：J = I/(w·t)，w=100mil=2.54mm，t=1.37mil=0.0348mm
		const J = 0.5 / (2.54 * (1.37 * 0.0254));
		console.log(`    解析解 ${J.toFixed(2)} A/mm²，实测 ${measured.toFixed(2)} A/mm²`);
		assertClose(measured, J, 0.15, '★ 电流密度与解析解一致（容差 15%）');
	}
}

// ============================================================
console.log('\n[8] 错误处理');
{
	// 不存在的路径
	const r1 = runCli(['info', 'D:/nonexistent/nope.eprj3']);
	assertEqual(r1.code, 2, '★ 路径不存在时退出码 2（不是 0 或 1）');

	// 缺少 --net
	const r2 = runCli(['ir', project, '--quiet']);
	assertEqual(r2.code, 2, 'ir 缺 --net 时退出码 2');
	assertTrue(r2.stderr.includes('--net') || r2.stderr.includes('网络'), '提示需要 --net');

	// 未知命令
	const r3 = runCli(['nonexistent-command', project]);
	assertEqual(r3.code, 2, '未知命令退出码 2');

	// 不存在的网络
	const r4 = runCli(['ir', project, '--net', 'NOT_EXIST', '--quiet']);
	assertTrue(r4.code !== 0, `不存在的网络返回非零（实际 ${r4.code}）`);
}

// ============================================================
console.log('\n[9] 直接给 .epcb2 文件（不走文件夹）');
{
	const file = path.join(ROOT, 'build', 'cli-test-project.eprj3', 'PCB1.epcb2');
	const r = runCli(['info', file, '--quiet']);
	assertEqual(r.code, 0, '直接给文件路径也能工作');
	assertTrue(r.stdout.includes('2000 × 100'), '板框尺寸正确');
}

console.log(`\n${'='.repeat(70)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
