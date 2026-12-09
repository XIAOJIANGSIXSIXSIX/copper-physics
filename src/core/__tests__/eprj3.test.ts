/**
 * eprj3 适配器测试
 *
 * 用【官方 format validate 认证通过】的 eprj3 文档测试，
 * 确保适配器能正确解析真实格式。
 *
 * 测试样本的生成方式（见 docs/eprj3格式笔记.md）：
 *   1. 按官方 `doc format` 的类型定义手写记录
 *   2. 用 `lceda-pro format validate --file xxx.epcb2` 验证
 *   3. 通过后才作为测试样本
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { runDiagnostics } from '../diagnostics';
import { parseEprj3Document, readEprj3Project } from '../eprj3-file';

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
	if (Math.abs(a - b) <= tol) {
		passed++;
		console.log(`  ✓ ${msg}  (${a} ≈ ${b})`);
	}
	else {
		failed++;
		console.log(`  ✗ ${msg}  实际 ${a}, 期望 ${b}`);
	}
}

/** 官方 format validate 认证通过的 eprj3 PCB 文档内容 */
const VALID_EPCB2 = `{"type":"DOCHEAD","ticket":0,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"1111111111111111","version":"3.0"}|
{"type":"META","ticket":1,"id":"META"}||{"title":"CopperPhysicsTestBoard","schematic":"","board":"","parent":"","source":"","zIndex":-1}|
{"type":"CANVAS","ticket":2,"id":"CANVAS"}||{"originX":0,"originY":0,"unit":0,"gridXSize":10,"gridYSize":10,"snapXSize":5,"snapYSize":5,"gridType":0,"multiGridType":0,"highlightValue":0,"layerBrightness":{}}|
{"type":"BOARD","ticket":3,"id":"BOARD"}||{"path":[[0,0],[2000,0],[2000,100],[0,100]]}|
{"type":"LINE","ticket":4,"id":"aaaa000000000001"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"3V3","startX":0,"startY":50,"endX":2000,"endY":50,"width":100}|
{"type":"PAD","ticket":5,"id":"aaaa000000000002"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"3V3","num":"1","centerX":20,"centerY":50,"padAngle":0,"hole":null,"defaultPad":{"padType":"RECT","width":40,"height":40},"specialPad":[],"padOffsetX":0,"padOffsetY":0,"relativeAngle":0,"plated":true,"padType":"SMD","topSolderExpansion":0,"bottomSolderExpansion":0,"topPasteExpansion":0,"bottomPasteExpansion":0,"connectMode":0,"spokeSpace":0,"spokeWidth":0,"spokeAngle":0,"padLen":0}|
{"type":"PAD","ticket":6,"id":"aaaa000000000003"}||{"groupId":0,"layerId":1,"locked":false,"zIndex":-1,"netName":"3V3","num":"2","centerX":1980,"centerY":50,"padAngle":0,"hole":null,"defaultPad":{"padType":"RECT","width":40,"height":40},"specialPad":[],"padOffsetX":0,"padOffsetY":0,"relativeAngle":0,"plated":true,"padType":"SMD","topSolderExpansion":0,"bottomSolderExpansion":0,"topPasteExpansion":0,"bottomPasteExpansion":0,"connectMode":0,"spokeSpace":0,"spokeWidth":0,"spokeAngle":0,"padLen":0}|
{"type":"VIA","ticket":7,"id":"aaaa000000000004"}||{"groupId":0,"locked":false,"netName":"3V3","ruleName":"","centerX":1000,"centerY":50,"holeDiameter":12,"viaDiameter":24,"viaType":0,"topSolderExpansion":0,"bottomSolderExpansion":0}|
`;

/** 造临时 eprj3 工程 */
function makeTempProject(content: string): string {
	const dir = path.join(process.cwd(), 'build', 'tmp-eprj3-test');
	if (!fs.existsSync(dir))
		fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'PCB1.epcb2');
	fs.writeFileSync(file, content, 'utf8');
	return dir;
}

console.log(`\n${'='.repeat(70)}`);
console.log('eprj3 适配器测试');
console.log('='.repeat(70));

// ============================================================
console.log('\n[1] 单行记录解析');
{
	const line
		= '{"type":"LINE","ticket":4,"id":"aaaa000000000001"}||{"layerId":1,"netName":"3V3","startX":0,"startY":50,"endX":2000,"endY":50,"width":100}|';

	// parseEprj3Document 需要文件，这里间接测（通过临时文件）
	const dir = makeTempProject(content(line));
	const { docType, records } = parseEprj3Document(path.join(dir, 'PCB1.epcb2'));

	assertEqual(docType, 'PCB', 'docType = PCB');
	assertTrue(records.length === 1, `解析出 ${records.length} 条记录`);

	if (records.length > 0) {
		const r = records[0];
		assertEqual(r.type, 'LINE', 'type = LINE');
		assertEqual(r.id, 'aaaa000000000001', 'id 正确');
		assertEqual(r.data.netName, '3V3', '载荷 netName = 3V3');
		assertClose(r.data.startX, 0, 0.01, '载荷 startX = 0');
	}
}

function content(line: string): string {
	return (
		`{"type":"DOCHEAD","ticket":0,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"1111111111111111","version":"3.0"}|\n${
			line
		}\n`
	);
}

// ============================================================
console.log('\n[2] 完整工程读取（官方 validate 认证的样本）');
{
	const dir = makeTempProject(VALID_EPCB2);
	const board = readEprj3Project(dir);

	console.log(`    工程名 ${board.projectName}`);
	console.log(`    文档名 ${board.documentName}`);
	console.log(`    板框 ${board.outline.points.length} 点`);
	console.log(`    铜层 ${board.copperLayers.length}`);
	console.log(`    走线 ${board.traces.length}`);
	console.log(`    过孔 ${board.vias.length}`);
	console.log(`    焊盘 ${board.pads.length}`);
	console.log(`    铺铜 ${board.pours.length}`);

	assertEqual(board.outline.points.length, 4, '板框 4 个点');
	assertClose(board.outline.bbox.maxX, 2000, 0.01, '板框宽度 2000mil');
	assertClose(board.outline.bbox.maxY, 100, 0.01, '板框高度 100mil');

	assertEqual(board.traces.length, 1, '1 条走线');
	if (board.traces.length > 0) {
		const t = board.traces[0];
		assertEqual(t.net, '3V3', '走线网络 = 3V3');
		assertEqual(t.layerId, 1, '走线在顶层');
		assertClose(t.widthMil, 100, 0.01, '线宽 100mil');
		assertClose(t.trueLengthMil, 2000, 0.01, '长度 2000mil');
	}

	assertEqual(board.vias.length, 1, '1 个过孔');
	if (board.vias.length > 0) {
		const v = board.vias[0];
		assertEqual(v.kind, 'through', 'viaType=0 → through');
		assertClose(v.holeDiameterMil, 12, 0.01, '钻孔 12mil');
		assertClose(v.diameterMil, 24, 0.01, '焊盘 24mil');
	}

	assertEqual(board.pads.length, 2, '2 个焊盘');
	if (board.pads.length >= 2) {
		assertEqual(board.pads[0].padNumber, '1', '第一个焊盘号 = 1');
		assertEqual(board.pads[1].padNumber, '2', '第二个焊盘号 = 2');
		assertClose(board.pads[0].x, 20, 0.01, '焊盘1 x=20');
		assertClose(board.pads[1].x, 1980, 0.01, '焊盘2 x=1980');
		assertClose(board.pads[0].widthMil, 40, 0.01, '焊盘宽 40mil');
	}
}

// ============================================================
console.log('\n[3] 端到端：eprj3 → 诊断');
{
	const dir = makeTempProject(VALID_EPCB2);
	const board = readEprj3Project(dir);
	const report = runDiagnostics(board);

	console.log(`    诊断出 ${report.findings.length} 条问题`);
	for (const f of report.findings) {
		console.log(`      [${f.severity}] ${f.ruleId}: ${f.title}`);
	}

	// 这块板很简单：一条走线、两个焊盘、一个过孔、无铺铜
	// 预期：power-not-poured（3V3 无铺铜）
	assertTrue(report.findings.length >= 1, '至少报出 1 条问题');
	assertTrue(
		report.findings.some(f => f.ruleId === 'power-not-poured'),
		'报出 power-not-poured（3V3 有焊盘但无铺铜）',
	);
}

// ============================================================
console.log('\n[4] 容错：畸形输入');
{
	// 空文件
	const dir1 = path.join(process.cwd(), 'build', 'tmp-eprj3-test2');
	if (!fs.existsSync(dir1))
		fs.mkdirSync(dir1, { recursive: true });
	fs.writeFileSync(path.join(dir1, 'empty.epcb2'), '', 'utf8');

	let threw = false;
	try {
		readEprj3Project(dir1);
	}
	catch (e) {
		threw = true;
		console.log(`    空文件抛异常（预期）: ${String(e).slice(0, 80)}`);
	}
	assertTrue(threw, '空文件抛明确异常（不静默返回空板）');

	// 只有 DOCHEAD 没有数据
	const dir2 = path.join(process.cwd(), 'build', 'tmp-eprj3-test3');
	if (!fs.existsSync(dir2))
		fs.mkdirSync(dir2, { recursive: true });
	fs.writeFileSync(
		path.join(dir2, 'onlyhead.epcb2'),
		'{"type":"DOCHEAD","ticket":0,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"2222222222222222","version":"3.0"}|\n',
		'utf8',
	);

	let threw2 = false;
	try {
		readEprj3Project(dir2);
	}
	catch (e) {
		threw2 = true;
	}
	assertTrue(threw2, '只有 DOCHEAD 也抛异常（不返回空板）');
}

// ============================================================
console.log('\n[5] 坐标系：PCB 域不翻转 Y');
{
	// 官方 TYAxisDirection 说明：只有原理图族翻转 Y，PCB 段原样透传
	const dir = makeTempProject(VALID_EPCB2);
	const board = readEprj3Project(dir);

	// 走线 startY = 50，如果被错误翻转会变成 -50
	const t = board.traces[0];
	console.log(`    走线 startY = ${t.y1}（源数据 50，不翻转应保持 50）`);
	assertClose(t.y1, 50, 0.01, '★ PCB 域 Y 不翻转（50 保持 50）');

	// 焊盘 centerY = 50
	console.log(`    焊盘 centerY = ${board.pads[0].y}（源数据 50）`);
	assertClose(board.pads[0].y, 50, 0.01, '★ 焊盘 Y 不翻转');
}

// ============================================================
console.log('\n[6] 盲埋孔层范围（从设计规则表解析）');
{
	// 造一个带盲埋孔规则的工程
	//
	// VIA 行只给 ruleName，层范围在 RULE 行的 ruleContext.blinds 里
	const blindViaProject = `{"type":"DOCHEAD","ticket":0,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"3333333333333333","version":"3.0"}|
{"type":"META","ticket":1,"id":"META"}||{"title":"BlindViaTest","schematic":"","board":"","parent":"","source":"","zIndex":-1}|
{"type":"BOARD","ticket":2,"id":"BOARD"}||{"path":[[0,0],[1000,0],[1000,100],[0,100]]}|
{"type":"RULE","ticket":3,"id":"[\\"RULE\\",\\"BLIND\\",\\"BlindVia1-3\\"]"}||{"ruleContext":{"blinds":[{"name":"BlindVia1-3","staLayerId":1,"endLayerId":16,"viaSizeRule":""}]}}|
{"type":"VIA","ticket":4,"id":"bbbb000000000001"}||{"groupId":0,"locked":false,"netName":"3V3","ruleName":"BlindVia1-3","centerX":100,"centerY":50,"holeDiameter":8,"viaDiameter":16,"viaType":1,"topSolderExpansion":0,"bottomSolderExpansion":0}|
{"type":"VIA","ticket":5,"id":"bbbb000000000002"}||{"groupId":0,"locked":false,"netName":"3V3","ruleName":"UnknownRule","centerX":200,"centerY":50,"holeDiameter":8,"viaDiameter":16,"viaType":1,"topSolderExpansion":0,"bottomSolderExpansion":0}|
{"type":"VIA","ticket":6,"id":"bbbb000000000003"}||{"groupId":0,"locked":false,"netName":"3V3","ruleName":"","centerX":300,"centerY":50,"holeDiameter":12,"viaDiameter":24,"viaType":0,"topSolderExpansion":0,"bottomSolderExpansion":0}|
`;

	const dir = path.join(process.cwd(), 'build', 'tmp-eprj3-blind');
	if (!fs.existsSync(dir))
		fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'PCB1.epcb2'), blindViaProject, 'utf8');

	const board = readEprj3Project(dir);

	console.log(`    读到 ${board.vias.length} 个过孔`);
	for (const v of board.vias) {
		console.log(
			`      ${v.id.slice(-4)} kind=${v.kind} 层=${v.fromLayerId}→${v.toLayerId} `
			+ `规则=${v.blindViaRuleName || '(无)'} 未知=${v.layerRangeUnknown || false}`,
		);
	}

	assertEqual(board.vias.length, 3, '读到 3 个过孔');

	// 第一个：盲埋孔，规则能查到 → 层范围 1→16
	const v1 = board.vias.find(v => v.id === 'bbbb000000000001');
	assertTrue(!!v1, '找到第一个盲埋孔');
	if (v1) {
		assertEqual(v1.kind, 'blind', 'viaType=1 → blind');
		assertEqual(v1.fromLayerId, 1, '★ 起始层从规则表解析 = 1');
		assertEqual(v1.toLayerId, 16, '★ 结束层从规则表解析 = 16');
		assertEqual(v1.layerRangeUnknown, false, '★ 层范围已知（不是兜底）');
	}

	// 第二个：盲埋孔，规则查不到 → 兜底 + 标记未知
	const v2 = board.vias.find(v => v.id === 'bbbb000000000002');
	assertTrue(!!v2, '找到第二个盲埋孔');
	if (v2) {
		assertEqual(v2.kind, 'blind', 'viaType=1 → blind');
		assertEqual(v2.layerRangeUnknown, true, '★ 规则缺失时标记为未知（不猜）');
	}

	// 第三个：通孔 → 贯穿所有层
	const v3 = board.vias.find(v => v.id === 'bbbb000000000003');
	assertTrue(!!v3, '找到通孔');
	if (v3) {
		assertEqual(v3.kind, 'through', 'viaType=0 → through');
		assertEqual(v3.layerRangeUnknown, false, '通孔层范围确定');
	}

	// 警告应该说明解析情况
	const blindWarning = board.warnings.find(w => w.includes('盲埋孔'));
	console.log(`    警告：${blindWarning ?? '(无)'}`);
	assertTrue(!!blindWarning, '给出盲埋孔解析情况警告');
}

console.log(`\n${'='.repeat(70)}`);
console.log(`测试结果：${passed} 通过，${failed} 失败`);
console.log('='.repeat(70));

if (failed > 0)
	process.exit(1);
