/**
 * epru 工程里的焊盘还原
 *
 * ## 为什么需要单独处理
 *
 * `.epcb2`（eprj3 文件）里每个 PAD 行直接给**板级绝对坐标**：
 *
 * ```
 * {"type":"PAD"}||{"centerX":465,"centerY":727,"num":"1",...}
 * ```
 *
 * 但 `.epru`（EasyEDA 内部工程）里不同 —— 焊盘几何在**独立的 FOOTPRINT 段**，
 * 坐标是**相对器件中心的局部坐标**：
 *
 * ```
 * COMPONENT  { id:"0e44...", x:465, y:727.38, angle:270, device:{uuid:"d042..."} }
 * FOOTPRINT  { uuid:"ae66..._f62e...", PAD: { num:"1", centerX:-157.48, centerY:0, w:39, h:35 } }
 * PAD_NET    { ["PAD_NET","0e44...","1","e15"] => { padNet:"VIN_CHG" } }
 * ```
 *
 * 所以还原一块板的焊盘需要三步：
 *
 *   1. 从 COMPONENT 拿到器件位置 + 旋转角 + 对应的 footprint 模板
 *   2. 从 FOOTPRINT 段拿到局部焊盘几何
 *   3. 做旋转 + 平移，得到板级坐标
 *
 * ## 坐标变换
 *
 * EasyEDA 的 Y 轴向上（PCB 域不翻转），角度是逆时针度数：
 *
 * ```
 * x' = cx + (lx·cosθ - ly·sinθ)
 * y' = cy + (lx·sinθ + ly·cosθ)
 * ```
 *
 * 实测验证：器件 `(465, 727.38, angle=270)`，焊盘局部 `(-157.48, 0)`：
 *   cos270°=0, sin270°=-1
 *   x' = 465 + (-157.48×0 - 0×(-1)) = 465
 *   y' = 727.38 + (-157.48×(-1) + 0×0) = 727.38 + 157.48 = 884.86
 */

/** epru 里的器件 */
export interface EpruComponent {
	id: string;
	x: number;
	y: number;
	angle: number;
	layerId: number;
	attrs: Record<string, any>;
	/** DeviceName.attrs 里解析出的 device uuid */
	deviceUuid: string | null;
}

/** epru 里的 footprint 模板 */
export interface EpruFootprint {
	docUuid: string;
	pads: Array<{
		num: string;
		centerX: number;
		centerY: number;
		width: number;
		height: number;
		padAngle: number;
		layerId: number;
		hole: any;
	}>;
}

/** 还原出的板级焊盘 */
export interface ResolvedPad {
	id: string;
	net: string | undefined;
	layerId: number;
	x: number;
	y: number;
	widthMil: number;
	heightMil: number;
	rotation: number;
	componentDesignator: string;
	padNumber: string;
	isThroughHole: boolean;
	holeDiameterMil?: number;
}

/**
 * 旋转 + 平移一个局部点
 *
 * @param lx 局部 X
 * @param ly 局部 Y
 * @param cx 器件 X
 * @param cy 器件 Y
 * @param angleDeg 器件旋转角（逆时针，度）
 */
export function transformLocalToBoard(
	lx: number,
	ly: number,
	cx: number,
	cy: number,
	angleDeg: number,
): { x: number; y: number } {
	// 归一化到 [0, 360)
	let a = angleDeg % 360;
	if (a < 0)
		a += 360;

	// 避免浮点误差（90/180/270 是绝大多数情况）
	const rad = (a * Math.PI) / 180;
	let cos = Math.cos(rad);
	let sin = Math.sin(rad);

	// 吸附到精确值，防止 6.1e-17 这种噪声
	const snap = (v: number) => (Math.abs(v) < 1e-12 ? 0 : Math.abs(Math.abs(v) - 1) < 1e-12 ? Math.sign(v) : v);
	cos = snap(cos);
	sin = snap(sin);

	return {
		x: cx + (lx * cos - ly * sin),
		y: cy + (lx * sin + ly * cos),
	};
}

/**
 * 从器件 + footprint 模板还原出板级焊盘列表
 *
 * @param components epru 的 COMPONENT 列表
 * @param footprints docUuid → 模板
 * @param deviceToFootprint deviceUuid → footprint docUuid 的映射
 * @param padNets  焊盘网络映射，键形如 `compId|padNum`
 * @param designatorOf 从器件属性推位号的函数
 */
export function resolvePads(
	components: EpruComponent[],
	footprints: Map<string, EpruFootprint>,
	deviceToFootprint: Map<string, string>,
	padNets: Map<string, string>,
	designatorOf: (c: EpruComponent) => string,
): ResolvedPad[] {
	const out: ResolvedPad[] = [];

	for (const comp of components) {
		// 找这个器件用的 footprint 模板
		let fp: EpruFootprint | undefined;

		if (comp.deviceUuid) {
			const fpUuid = deviceToFootprint.get(comp.deviceUuid);
			if (fpUuid)
				fp = footprints.get(fpUuid);
		}

		if (!fp) {
			// 有些器件没有 device 关联（比如手工放的焊盘），跳过
			continue;
		}

		const des = designatorOf(comp);

		for (const pad of fp.pads) {
			const { x, y } = transformLocalToBoard(pad.centerX, pad.centerY, comp.x, comp.y, comp.angle);

			// 网络：PAD_NET 的键是 compId + padNum（有多种拼接方式，都试）
			const net
				= padNets.get(`${comp.id}|${pad.num}`)
					?? padNets.get(`${comp.id}${pad.num}`)
					?? padNets.get(`${comp.id}_${pad.num}`);

			// 通孔判定：hole 有值或 layerId 是多层(12)
			const hasHole = pad.hole !== null && pad.hole !== undefined;
			const isThroughHole = hasHole || pad.layerId === 12;

			let holeDiameterMil: number | undefined;
			if (hasHole && typeof pad.hole === 'object') {
				const d = Number(pad.hole.diameter ?? pad.hole.holeDiameter ?? 0);
				if (Number.isFinite(d) && d > 0)
					holeDiameterMil = d;
			}

			out.push({
				id: `${comp.id}_${pad.num}`,
				net: net || undefined,
				layerId: pad.layerId === 12 ? comp.layerId : pad.layerId,
				x,
				y,
				widthMil: pad.width,
				heightMil: pad.height,
				rotation: comp.angle + pad.padAngle,
				componentDesignator: des,
				padNumber: pad.num,
				isThroughHole,
				holeDiameterMil,
			});
		}
	}

	return out;
}
