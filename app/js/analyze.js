// 分析层：把关键点和分割结果变成"哪里压暗、哪里提亮、腮红往哪刷"。
// 规则来源见项目根目录 rules.md。所有可调参数集中在 CFG 里。
import { maskAt, SEG } from './vision.js';
import { makeSampler, valley, resample, RELIEF } from './relief.js';
import { recommendColors } from './colors.js';
import { readSkin } from './skin.js';
import { diagnose } from './diagnose.js';

export const CFG = {
  nTop: 2.5,          // 理想轮廓上半部分（额头）的超椭圆指数，越大额头越饱满
  nBot: 2.0,          // 下半部分（颧骨到下巴）的指数，2 = 椭圆
  tolContour: 0.03,   // 超出理想线多少（占半脸宽的比例）才修容
  tolHollow: 0.04,    // 凹进多少才提亮
  longFace: 1.45,     // 脸长 / 颧骨宽 大于它算长脸
  shortFace: 1.25,    // 小于它算圆脸、短脸
  midfaceLong: 1.12,  // 中庭 / 下庭 大于它算中庭偏长
  wideEyes: 1.35,     // 内眼角距 / 单眼宽 大于它算眼距偏宽
  philtrum: 0.56,     // （鼻底到唇缝）/（唇缝到下巴）大于它算人中偏长
  asym: 0.06,         // 左右宽度差（占半脸宽）大于它才提示不对称
  earBand: 1.05,      // 耳朵高度这一段，分割轮廓最多比关键点轮廓宽多少，再宽就当成是耳朵
  minRun: 7,          // 连续多少行超出才画修容带，太短的多半是耳朵或头发造成的
  rows: 90,           // 扫描行数
};

// MediaPipe 脸部外轮廓关键点（顺时针，从额头正中开始）
const FACE_OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377,
  152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const BROW_R = [70, 63, 105, 66, 107, 46, 53, 52, 65, 55];       // 画面左侧的眉毛
const BROW_L = [300, 293, 334, 296, 336, 276, 283, 282, 295, 285];

export const COLORS = {
  contour: '#8a5a3c',
  matte: '#e8a64c',
  highlight: '#d9b98a',
  blush: '#e9768a',
  nose: '#a87458',
};

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const lerp = (a, b, t) => a + (b - a) * t;
const mean = arr => arr.reduce((s, x) => s + x, 0) / arr.length;

const median = arr => { const s = arr.slice().sort((a, b) => a - b); return s[s.length >> 1]; };

// 脸的坐标系：u 沿两眼连线向右，v 垂直向下，原点在鼻梁
export function faceFrame(P) {
  const pr = P[468], pl = P[473]; // 两个瞳孔
  const el = Math.hypot(pl.x - pr.x, pl.y - pr.y);
  const ex = { x: (pl.x - pr.x) / el, y: (pl.y - pr.y) / el }, ey = { x: -ex.y, y: ex.x };
  const O = { x: mean([P[168].x, P[6].x, (P[133].x + P[362].x) / 2]), y: mean([P[168].y, P[6].y, (P[133].y + P[362].y) / 2]) };
  const toF = p => ({ u: (p.x - O.x) * ex.x + (p.y - O.y) * ex.y, v: (p.x - O.x) * ey.x + (p.y - O.y) * ey.y });
  const toI = (u, v) => ({ x: O.x + u * ex.x + v * ey.x, y: O.y + u * ex.y + v * ey.y });
  const F = i => toF(P[i]);
  const vBrow = mean([...BROW_R, ...BROW_L].map(i => F(i).v)), vNoseBase = F(2).v;
  return { O, ex, ey, el, toI, F, vBrow, vNoseBase, vEye: (F(468).v + F(473).v) / 2, vMouth: (F(61).v + F(291).v) / 2, vChin: F(152).v, D: vNoseBase - vBrow };
}

// 平整度：左右两侧分开量，单位是明度差
export function measureFlat(Lum, F, { A, D, vMouth, vChin }) {
  const lines = flatLines(F, { A, D, vMouth, vChin }), out = { lines };
  for (const sd of ['L', 'R']) {
    const l = sd === 'L', ln = lines[sd];
    // 泪沟是"眼下暗、往脸颊变亮"的渐变，不是两边亮中间暗，所以单独量：沟的位置比下方脸颊暗多少
    const under = (l ? [[233, 128], [232, 121], [231, 120]] : [[453, 357], [452, 350], [451, 349]]).map(([a, b]) => {
      const p = F(a), q = F(b), at = t => Lum(lerp(p.u, q.u, t), lerp(p.v, q.v, t), 0.012 * A);
      return (at(1.4) + at(1.7) + at(2)) / 3 - (at(0.2) + at(0.4)) / 2;
    });
    const naso = valley(Lum, ln.naso, 0.075 * A), corner = valley(Lum, ln.corner, 0.06 * A);
    if (naso.depth >= RELIEF.light) ln.naso = naso.line;
    if (corner.depth >= RELIEF.light) ln.corner = corner.line;
    const q = F(l ? 205 : 425), cheek = Lum(q.u, q.v, 0.05 * A);
    out[sd] = { tear: mean(under) * 0.65, // 0.65：正常眼下本来就略暗，折算到和其他几项同一把尺子
      naso: naso.depth, upper: naso.upper, lower: naso.lower, corner: corner.depth, cheek, base: cheek - Lum(ln.base.u, ln.base.v, 0.03 * A) };
  }
  return out;
}

// 超过多少才算"有"。笑的时候法令纹和嘴角本来就会变深，门槛提高
export const FLAT_MIN = { tear: RELIEF.light, base: RELIEF.light * 1.5, naso: RELIEF.light, corner: RELIEF.light };
export function flatOn(flat, smiling) {
  const k = smiling ? 2.5 : 1;
  return { tear: flat.tear >= FLAT_MIN.tear, base: flat.base >= FLAT_MIN.base * k, naso: flat.naso >= FLAT_MIN.naso * k, corner: flat.corner >= FLAT_MIN.corner * k };
}

// 把照片和视频里几张正脸的测量合并：每项取中位数
export function mergeMeasures(list) {
  const out = {};
  for (const k of ['jawRatio', 'foreRatio', 'midRatio', 'philRatio', 'eyeRatio']) out[k] = median(list.map(m => m[k]));
  const hair = list.filter(m => m.hairline); // 看得到发际线的画面，脸长才可信
  out.ratioLW = median((hair.length ? hair : list).map(m => m.ratioLW)); out.hairline = hair.length > 0;
  out.dev = {};
  for (let k = 0; k <= CFG.rows; k++) { const d = list.map(m => m.dev[k]).filter(x => x !== undefined); if (d.length) out.dev[k] = median(d); }
  const calm = list.filter(m => !m.smiling && m.flat); // 没在笑的画面才量纹路
  const fl = calm.length ? calm : list.filter(m => m.flat);
  out.smiling = !calm.length;
  out.flat = {};
  for (const k of ['tear', 'base', 'naso', 'corner']) out.flat[k] = median(fl.map(m => m.flat[k]));
  out.flat.upperNaso = fl.filter(m => m.flat.upperNaso).length > fl.length / 2;
  return out;
}

// opts.source：原图 canvas，用来量明暗和肤色；opts.video：video.js 的分析结果，可选
export function analyze(det, opts = {}) {
  const P = det.landmarks;
  const warnings = [];

  // ---------- 1. 脸的坐标系和关键高度 ----------
  const { O, ex, ey, el, toI, F, vBrow, vEye, vNoseBase, vMouth, vChin, D } = faceFrame(P);
  const labelAt = (u, v) => { const p = toI(u, v); return maskAt(det.mask, p.x, p.y); };

  // ---------- 2. 头部姿态检查 ----------
  const pose = poseFromMatrix(det.matrix);
  if (pose) {
    if (Math.abs(pose.yaw) > 7) warnings.push('脸没有正对镜头');
    if (Math.abs(pose.pitch) > 12) warnings.push(pose.pitch > 0 ? '有点低头' : '有点抬头');
  }
  let smiling = false;
  const mouthOpen = (F(14).v - F(13).v) / (F(2).v - F(168).v), mouthW = Math.hypot(P[61].x - P[291].x, P[61].y - P[291].y) / el;
  if (mouthOpen > 0.06 || mouthW > 0.98) smiling = true, warnings.push('在笑，法令纹会变深');
  const roll = Math.atan2(ex.y, ex.x) * 180 / Math.PI;
  if (Math.abs(roll) > 12) warnings.push('头有点歪');

  // ---------- 3. 发际线 ----------
  // 发际线：沿中线从额头往上找，脸部皮肤结束的地方
  let vTop = null, hairlineDetected = false;
  if (det.mask) {
    const step = D / 60;
    let v = F(10).v;
    if (labelAt(0, v) === SEG.FACE) {
      const limit = vBrow - 2.2 * D;
      while (v > limit && labelAt(0, v - step) === SEG.FACE) v -= step;
      if (v > limit + step) { vTop = v; hairlineDetected = labelAt(0, v - step * 2) === SEG.HAIR || labelAt(0, v - step * 2) === SEG.BG; }
    }
  }
  if (vTop === null) {
    vTop = vBrow - D; // 按三庭等长估算
    warnings.push('看不到发际线');
  } else if (vTop > vBrow - 0.6 * D) {
    // 额头太短通常是刘海挡住了
    warnings.push('刘海挡住了额头');
    vTop = vBrow - D; hairlineDetected = false;
  }

  // ---------- 4. 逐行扫描真实轮廓宽度 ----------
  const ovalPoly = FACE_OVAL.map(F);
  const vStart = Math.max(vTop + 0.12 * (vBrow - vTop), vBrow - 0.75 * D);
  const vEnd = vChin - 0.04 * (vChin - vMouth);
  const rows = [];
  let hairBlocked = 0, earClamped = 0;
  for (let k = 0; k <= CFG.rows; k++) {
    const v = lerp(vStart, vEnd, k / CFG.rows);
    const mesh = meshHalfWidths(ovalPoly, v);
    if (!mesh) continue;
    const row = { k, v, mesh };
    for (const side of ['L', 'R']) {
      const sgn = side === 'L' ? -1 : 1;
      const meshW = side === 'L' ? mesh.L : mesh.R;
      let w = meshW, src = 'mesh', stop = null;
      if (det.mask) {
        const res = scanEdge(labelAt, sgn, v, meshW);
        if (res) {
          stop = res.stop;
          if (res.w > meshW * 1.12) { earClamped++; w = meshW * 1.04; src = 'clamp'; }
          else if (res.stop === SEG.HAIR && v < vEye) {
            // 额角本来就接着发际线，只有太阳穴这一段明显被盖进来才算头发挡脸
            if (v > vBrow - 0.3 * D && res.w < meshW * 0.9) hairBlocked++;
            w = meshW; src = 'hair';
          }
          else if (res.w < meshW * 0.8) { w = meshW; src = 'mesh'; }
          else if (v > vEye - 0.25 * D && v < vNoseBase + 0.2 * D && res.w > meshW * CFG.earBand) { earClamped++; w = meshW * 1.01; src = 'ear'; }
          else { w = res.w; src = 'mask'; }
        }
      }
      row[side] = w; row[side + 'src'] = src; row[side + 'stop'] = stop;
    }
    rows.push(row);
  }
  if (!det.mask) warnings.push('轮廓没识别清楚');
  if (hairBlocked > 3) warnings.push('头发挡住了脸边缘');
  smooth(rows, 'L'); smooth(rows, 'R');
  for (const r of rows) r.w = (r.L + r.R) / 2;

  // ---------- 5. 拟合"最接近你的鹅蛋脸" ----------
  const vBottom = vChin;
  const wMax = Math.max(...rows.filter(r => r.v > vBrow && r.v < vMouth).map(r => r.w));
  const weightOf = v => {
    if (v < vBrow) return 0.5;                                  // 额头
    if (v > vBottom - 0.15 * (vBottom - vMouth)) return 0.3;    // 下巴尖附近，横向扫描不可靠
    return 1;
  };
  let best = null;
  for (let i = 0; i <= 16; i++) {
    const yZ = lerp(vEye - 0.1 * D, vNoseBase, i / 16);
    for (let j = 0; j <= 40; j++) {
      const a = wMax * lerp(0.86, 1.04, j / 40);
      let loss = 0;
      for (const r of rows) {
        const res = r.w - egg(r.v, a, yZ, vTop, vBottom);
        loss += weightOf(r.v) * huber(res, 0.03 * a);
      }
      if (!best || loss < best.loss) best = { loss, a, yZ };
    }
  }
  const A = best.a, YZ = best.yZ;
  const ideal = v => egg(v, A, YZ, vTop, vBottom);

  // ---------- 6. 比例指标 ----------
  const L = vBottom - vTop;
  const ratioLW = L / (2 * A);
  const widthAt = v => { let b = rows[0]; for (const r of rows) if (Math.abs(r.v - v) < Math.abs(b.v - v)) b = r; return b.w; };
  const jawRatio = widthAt(vMouth) / A;
  const foreRatio = widthAt(vBrow - 0.35 * D) / A;
  const midRatio = D / (vChin - vNoseBase);
  const vLip = (F(13).v + F(14).v) / 2;
  const philRatio = (vLip - vNoseBase) / (vChin - vLip);
  const eyeW = (Math.hypot(P[33].x - P[133].x, P[33].y - P[133].y) + Math.hypot(P[263].x - P[362].x, P[263].y - P[362].y)) / 2;
  const eyeRatio = Math.hypot(P[133].x - P[362].x, P[133].y - P[362].y) / eyeW;
  const faceWidthPx = 2 * A;
  if (faceWidthPx < 260) warnings.push('脸拍得太小');

  // 有视频时，比例和轮廓用"照片 + 多个正脸画面"的中位数，位置仍然画在照片上
  const vid = opts.video || null;
  const M = vid ? { ...{ ratioLW, jawRatio, foreRatio, midRatio, philRatio, eyeRatio, hairline: hairlineDetected, smiling }, ...vid.merged }
    : { ratioLW, jawRatio, foreRatio, midRatio, philRatio, eyeRatio, hairline: hairlineDetected, smiling };

  // ---------- 7. 外轮廓偏差 → 修容带 / 提亮带 ----------
  const region = v => {
    if (v < vBrow - 0.3 * D) return 'forehead';
    if (v < vEye - 0.1 * D) return 'temple';
    if (v < vNoseBase + 0.15 * D) return 'cheekbone';
    if (v < vMouth + 0.55 * (vChin - vMouth)) return 'jaw';
    return 'chin';
  };
  for (const r of rows) {
    r.ideal = ideal(r.v); r.dev = r.w - r.ideal; r.region = region(r.v);
    r.use = vid && vid.merged.dev[r.k] !== undefined ? vid.merged.dev[r.k] * A : r.dev; // 用来下判断的偏差
  }
  const tolC = CFG.tolContour * A, tolH = CFG.tolHollow * A;
  // 取 70 分位而不是最大值：整段都宽才算宽，一两行鼓包不算
  const maxDev = reg => { const d = rows.filter(r => r.region === reg).map(r => r.use).sort((a, b) => a - b); return d.length ? Math.max(0, d[Math.floor(d.length * 0.7)]) : 0; };
  const flags = {
    long: M.ratioLW > CFG.longFace,
    short: M.ratioLW < CFG.shortFace,
    wideJaw: maxDev('jaw') > tolC * 1.5 || M.jawRatio > 0.9,
    cheekOut: maxDev('cheekbone') > tolC,
    templeHollow: Math.min(0, ...rows.filter(r => r.region === 'temple' && r.Lsrc !== 'hair' && r.Rsrc !== 'hair').map(r => r.use)) < -tolH,
    wideForehead: maxDev('forehead') > tolC * 1.5,
    chinWide: maxDev('chin') > tolC * 1.5,
    midLong: M.midRatio > CFG.midfaceLong,
    midShort: M.midRatio < 0.9,
    wideEyes: M.eyeRatio > CFG.wideEyes,
    longPhiltrum: M.philRatio > CFG.philtrum,
  };
  flags.skipCheek = flags.long && !flags.wideJaw && !flags.cheekOut;
  // 左右不对称：只在脸基本摆正时才判断
  const sideRows = rows.filter(r => r.v > vEye && r.v < vMouth && r.Lsrc === 'mask' && r.Rsrc === 'mask');
  if (sideRows.length > 10 && pose && Math.abs(pose.yaw) < 4) {
    const diff = mean(sideRows.map(r => r.R - r.L)) / A;
    if (Math.abs(diff) > CFG.asym) flags.asym = diff > 0 ? 'R' : 'L';
  }

  // ---------- 6b. 平整度：泪沟、鼻基底、法令纹、口角 ----------
  let lines = flatLines(F, { A, D, vMouth, vChin });
  const own = { ratioLW, jawRatio, foreRatio, midRatio, philRatio, eyeRatio, hairline: hairlineDetected, smiling,
    yaw: pose ? pose.yaw : 0, dev: Object.fromEntries(rows.map(r => [r.k, r.dev / A])), AD: A / D, flat: null };
  if (opts.source) {
    const m = measureFlat(makeSampler(det, opts.source, toI), F, { A, D, vMouth, vChin });
    lines = m.lines;
    const avg = key => (m.L[key] + m.R[key]) / 2;
    own.flat = { tear: Math.max(0, avg('tear')), base: avg('base'), naso: avg('naso'), corner: avg('corner'), upperNaso: avg('upper') > avg('lower') + 1 };
    if (Math.abs(m.L.cheek - m.R.cheek) > 8 && !(vid && vid.turned)) warnings.push('左右脸光线不均匀');
  }
  const src = vid && vid.merged.flat ? vid.merged.flat : own.flat;
  const flat = { tear: 0, base: 0, naso: 0, corner: 0, upperNaso: false, ...src, measured: !!src };
  const on = flatOn(flat, M.smiling);
  // 视频里转头时影子还在不在，比单张照片的明暗更可信
  if (vid) for (const key of Object.keys(on)) if (vid.verdict[key] !== undefined) on[key] = vid.verdict[key];
  const skin = opts.source ? readSkin(det, opts.source) : { tone: 'neutral', depth: 'mid', cast: null };
  if (skin.cast) warnings.push(skin.cast === 'yellow' ? '光线偏黄' : '光线偏蓝');

  const zones = [];
  // 外轮廓修容带：逐段连续超出理想线的地方
  const contourRegions = { forehead: '额角', cheekbone: '颧骨外侧', jaw: '下颌线', chin: '下巴两侧' };
  for (const side of ['L', 'R']) {
    const sgn = side === 'L' ? -1 : 1;
    let run = [];
    const flush = () => {
      if (run.length >= CFG.minRun) {
        const outer = run.map(r => ({ u: sgn * r[side], v: r.v }));
        const inner = run.slice().reverse().map(r => {
          const d = Math.max(0, r.use);
          const depth = Math.min(d + 0.05 * A, 0.13 * A);
          return { u: sgn * (r[side] - depth), v: r.v };
        });
        const peak = Math.max(...run.map(r => r.use));
        const regs = run.map(r => r.region);
        const reg = mode(regs);
        if (reg !== 'cheekbone' || flags.cheekOut) zones.push({ kind: 'contour', side, region: reg, name: contourRegions[reg] || '外轮廓', poly: [...outer, ...inner],
          strength: clamp((peak - tolC) / (0.1 * A) + 0.35, 0.35, 1) });
      }
      run = [];
    };
    for (const r of rows) {
      // 左右用平均宽度判断，避免照片稍微偏转就只出一侧
      const d = r.use;
      if (d > tolC && r.region !== 'temple') run.push(r); else flush();
    }
    flush();
  }
  // 下颌线修容往下接到脖子：给下颌区域补一条贴边的薄带
  if (flags.wideJaw || flags.short) {
    for (const side of ['L', 'R']) {
      const sgn = side === 'L' ? -1 : 1;
      const seg = rows.filter(r => r.v > vNoseBase + 0.3 * D && r.v < vMouth + 0.7 * (vChin - vMouth));
      if (seg.length > 3 && !zones.some(z => z.kind === 'contour' && z.side === side && z.region === 'jaw')) {
        const outer = seg.map(r => ({ u: sgn * r[side], v: r.v }));
        const inner = seg.slice().reverse().map(r => ({ u: sgn * (r[side] - 0.06 * A), v: r.v }));
        zones.push({ kind: 'contour', side, region: 'jaw', name: '下颌线', poly: [...outer, ...inner], strength: 0.45 });
      }
    }
  }
  // 太阳穴提亮
  for (const side of ['L', 'R']) {
    const sgn = side === 'L' ? -1 : 1;
    const seg = rows.filter(r => r.region === 'temple' && -r.use > tolH * 0.7 && r[side + 'src'] !== 'hair');
    if (seg.length >= 3) {
      const outer = seg.map(r => ({ u: sgn * r[side], v: r.v }));
      const inner = seg.slice().reverse().map(r => ({ u: sgn * (r[side] - 0.09 * A), v: r.v }));
      const peak = Math.max(...seg.map(r => -r.use));
      zones.push({ kind: 'matte', side, name: '太阳穴', poly: [...outer, ...inner], strength: clamp(peak / (0.1 * A) + 0.3, 0.35, 0.9) });
    }
  }
  // 长脸：发际线中部、下巴底
  if (flags.long) {
    zones.push({ kind: 'contour', side: 'C', region: 'hairline', name: '发际线', strength: 0.5,
      poly: ellipsePoly(0, vTop + 0.03 * L, 0.45 * A, 0.05 * L, 0) });
    zones.push({ kind: 'contour', side: 'C', region: 'chinBottom', name: '下巴底', strength: 0.45,
      poly: ellipsePoly(0, vChin - 0.01 * L, 0.22 * A, 0.035 * L, 0) });
  }

  // ---------- 8. 内轮廓：颧骨下修容 ----------
  const canthusU = (Math.abs(F(33).u) + Math.abs(F(263).u)) / 2;
  const v0 = vEye + 0.55 * (vNoseBase - vEye);
  if (!flags.skipCheek) for (const side of ['L', 'R']) {
    const sgn = side === 'L' ? -1 : 1;
    const w0 = rowAt(rows, v0)[side];
    const start = { u: sgn * w0 * 0.98, v: v0 };
    const mouthC = side === 'L' ? F(61) : F(291);
    let target = { u: mouthC.u, v: mouthC.v };
    if (flags.long) target = { u: sgn * canthusU, v: vNoseBase + 0.1 * D };       // 长脸：更平
    if (flags.short) target = { u: mouthC.u, v: vMouth + 0.25 * D };             // 圆脸：更斜
    // 终点：连线与外眼角垂直线的交点
    const t = (sgn * canthusU * 1.02 - start.u) / (target.u - start.u);
    const end = { u: lerp(start.u, target.u, clamp(t, 0.3, 1)), v: lerp(start.v, target.v, clamp(t, 0.3, 1)) };
    const thick0 = 0.15 * A, thick1 = 0.035 * A;
    zones.push({ kind: 'contour', side, region: 'cheekHollow', name: '颧骨下', poly: taper(start, end, thick0, thick1, 0.35),
      strength: clamp(0.4 + (flags.short ? 0.2 : 0) - (flags.long ? 0.1 : 0) - (flags.cheekOut ? 0.1 : 0), 0.3, 0.7) });
  }

  // ---------- 9. 鼻影 ----------
  for (const side of ['L', 'R']) {
    const sgn = side === 'L' ? -1 : 1;
    const inner = side === 'L' ? F(133) : F(362);
    const browHead = side === 'L' ? F(55) : F(285);
    const noseSide = side === 'L' ? F(193) : F(417);
    const top = flags.midLong ? { u: lerp(noseSide.u, inner.u, 0.3), v: lerp(browHead.v, inner.v, 0.55) }
      : { u: lerp(noseSide.u, browHead.u, 0.5), v: lerp(browHead.v, inner.v, 0.2) };
    const bot = { u: lerp(noseSide.u, inner.u, 0.35), v: inner.v + 0.12 * D };
    zones.push({ kind: 'nose', side, name: '鼻影（眼窝连山根）', poly: taper(top, bot, 0.05 * A, 0.035 * A, 0), strength: 0.45 });
    const ala = side === 'L' ? F(129) : F(358);
    const tip = F(4);
    zones.push({ kind: 'nose', side, name: '鼻头两侧', poly: ellipsePoly(lerp(ala.u, tip.u, 0.45) + sgn * 0.01 * A, lerp(ala.v, tip.v, 0.5) - 0.06 * D, 0.025 * A, 0.07 * D, 0), strength: 0.4 });
  }

  // 苹果肌中心：默认按瞳孔和鼻底推算；有笑容视频时，用笑起来往前鼓的那几个点定，离默认位置最多挪 0.1 个半脸宽
  const apple = side => {
    const pup = side === 'L' ? F(468) : F(473), def = { u: pup.u * 1.12, v: vEye + 0.58 * (vNoseBase - vEye) };
    const w = vid && vid.apex && vid.apex[side];
    if (!w) return def;
    let u = 0, v = 0;
    for (const [id, k] of w) { const p = F(id); u += p.u * k; v += p.v * k; }
    return { u: clamp(u, def.u - 0.1 * A, def.u + 0.1 * A), v: clamp(v, def.v - 0.1 * A, def.v + 0.1 * A) };
  };

  // ---------- 10. 高光 ----------
  const hl = [];
  const bridgeTop = F(168), bridgeMid = F(195), sellion = F(6), bridge197 = F(197);
  if (flags.midLong) hl.push({ name: '山根', poly: taper(lerpP(bridgeTop, sellion, 0.6), lerpP(sellion, bridge197, 0.7), 0.04 * A, 0.03 * A, 0) });
  else if (flags.long) hl.push({ name: '鼻梁', poly: taper({ u: 0, v: vEye }, bridgeMid, 0.04 * A, 0.03 * A, 0) });
  else hl.push({ name: '鼻梁', poly: taper(lerpP(bridgeTop, sellion, 0.3), bridgeMid, 0.045 * A, 0.03 * A, 0) });
  hl.push({ name: '鼻尖', poly: ellipsePoly(F(4).u, F(4).v - 0.02 * D, 0.03 * A, 0.035 * A, 0), strength: flags.long ? 0.9 : 0.6 });
  zones.push({ kind: 'matte', side: 'C', name: '下巴', poly: ellipsePoly(F(199).u, lerp(F(199).v, F(152).v, 0.25), 0.09 * A, 0.055 * A, 0), strength: flags.short || flags.longPhiltrum ? 0.9 : 0.55 });
  if (flags.short) zones.push({ kind: 'matte', side: 'C', name: '额头中央', poly: ellipsePoly(0, lerp(vTop, vBrow, 0.5), 0.13 * A, 0.12 * (vBrow - vTop), 0), strength: 0.6 });
  for (const side of ['L', 'R']) {
    const sgn = side === 'L' ? -1 : 1;
    // 眉骨：眉峰到眉尾下方
    const arch = side === 'L' ? F(105) : F(334), tail = side === 'L' ? F(46) : F(276);
    const dropV = 0.28 * (vEye - vBrow);
    hl.push({ side, name: '眉骨', poly: taper({ u: arch.u, v: arch.v + dropV }, { u: tail.u, v: tail.v + dropV * 0.8 }, 0.03 * A, 0.02 * A, 0), strength: 0.6 });
    // C 字：眉尾 → 眼尾外侧 → 颧骨上方，不超出颧骨
    const outerC = side === 'L' ? F(33) : F(263);
    const wC = rowAt(rows, vEye + 0.3 * (vNoseBase - vEye))[side];
    const c1 = { u: tail.u + sgn * 0.02 * A, v: tail.v + 0.15 * (vEye - vBrow) };
    const c2 = { u: outerC.u + sgn * 0.13 * A, v: vEye };
    const c3 = { u: sgn * Math.min(Math.abs(outerC.u) + 0.06 * A, wC * 0.82), v: vEye + 0.4 * (vNoseBase - vEye) };
    hl.push({ side, name: 'C 字（眼尾到颧骨上方）', poly: arcPoly([c1, c2, c3], 0.035 * A), strength: 0.55 });
    // 苹果肌高点：比肌肉实际最鼓的位置略高，才有提拉感
    const ap = apple(side);
    zones.push({ kind: 'matte', side, name: '苹果肌高点', strength: flags.midLong ? 0.8 : 0.6,
      poly: ellipsePoly(ap.u * (flags.cheekOut ? 0.88 : 1), ap.v - (flags.midLong ? 0.16 : 0.11) * (vNoseBase - vEye), 0.12 * A, 0.06 * A, sgn * -14) });
    // 平整度：只画用户确认过的
    const ln = lines[side], st = k => clamp(0.5 + flat[k] / 14, 0.5, 0.95);
    if (on.tear) zones.push({ kind: 'matte', side, name: '泪沟', poly: ribbon(ln.tear.slice(0, Math.ceil(ln.tear.length * 0.85)), 0.05 * A), strength: st('tear') });
    if (on.base) zones.push({ kind: 'matte', side, name: '鼻基底', poly: ellipsePoly(ln.base.u, ln.base.v, 0.045 * A, 0.075 * A, sgn * -18), strength: st('base') });
    if (on.naso) zones.push({ kind: 'matte', side, name: '法令纹', poly: ribbon(ln.naso.slice(Math.floor(ln.naso.length * 0.2)), 0.035 * A), strength: st('naso') });
    if (on.corner) zones.push({ kind: 'matte', side, name: '口角', poly: ribbon(ln.corner, 0.045 * A), strength: st('corner') });
  }
  // 人中偏长、下巴偏短：鼻底和唇下各一点影子
  if (flags.longPhiltrum || flags.short) {
    zones.push({ kind: 'nose', side: 'C', name: '唇下', poly: ellipsePoly(F(17).u, F(17).v + 0.045 * D, 0.11 * A, 0.028 * A, 0), strength: 0.45 });
  }
  if (flags.longPhiltrum) zones.push({ kind: 'nose', side: 'C', name: '鼻底', poly: ellipsePoly(F(2).u, vNoseBase + 0.04 * D, 0.07 * A, 0.022 * A, 0), strength: 0.45 });
  for (const h of hl) zones.push({ kind: 'highlight', side: h.side || 'C', name: h.name, poly: h.poly, strength: h.strength ?? 0.65 });

  // ---------- 11. 腮红 ----------
  let angle = -12, du = 0, dv = 0, rx = 0.17 * A, ry = 0.1 * A;
  if (flags.long) { angle = 0; rx = 0.2 * A; ry = 0.09 * A; }
  else if (flags.short) { angle = -28; du = 0.03 * A; dv = -0.02 * A; }
  else if (flags.wideJaw) { angle = -18; dv = 0.04 * A; }
  if (flags.cheekOut) { du -= 0.04 * A; dv += 0.03 * A; rx *= 0.9; }
  else if (flags.midLong || flags.wideEyes) dv -= 0.04 * A;
  for (const side of ['L', 'R']) {
    const sgn = side === 'L' ? -1 : 1;
    const ap = apple(side);
    let cu = ap.u + sgn * du, cv = ap.v + dv;
    // 不贴近鼻翼，不靠近外轮廓
    const ala = side === 'L' ? F(129) : F(358);
    if (Math.abs(cu) - rx * 0.8 < Math.abs(ala.u) + 0.08 * A) cu = sgn * (Math.abs(ala.u) + 0.08 * A + rx * 0.8);
    const wRow = rowAt(rows, cv)[side];
    if (Math.abs(cu) + rx > wRow * 0.88) cu = sgn * (wRow * 0.88 - rx);
    zones.push({ kind: 'blush', side, name: '腮红', poly: ellipsePoly(cu, cv, rx, ry, sgn * angle), strength: 0.75 });
  }

  // ---------- 12. 步骤文字 ----------
  const colors = recommendColors(skin, flags);
  const advice = buildAdvice(zones, flags, { flat, colors });
  const outerNames = [['下颌线', '下颌'], ['颧骨外侧', '颧骨外侧'], ['额角', '额角'], ['下巴两侧', '下巴两侧']].filter(([n]) => zones.some(z => z.kind === 'contour' && z.name === n)).map(x => x[1]);
  if (flags.long) outerNames.push('额头顶', '下巴底');
  const diagnosis = diagnose({ f: flags, flat, on, skin, outer: outerNames });
  // 给每个区域编号（同名同类的左右两侧共用一个编号）
  for (const z of zones) {
    const a = advice.find(x => x.zoneKeys.includes(z.kind + ':' + z.name));
    z.num = a ? a.num : null;
  }

  const metrics = [
    { label: '脸长 ÷ 颧骨宽', value: M.ratioLW.toFixed(2), note: flags.long ? '偏长' : flags.short ? '偏短、偏圆' : '适中' },
    { label: '下颌宽 ÷ 颧骨宽', value: M.jawRatio.toFixed(2), note: flags.wideJaw ? '下颌偏宽' : '适中' },
    { label: '额头宽 ÷ 颧骨宽', value: M.foreRatio.toFixed(2), note: flags.wideForehead ? '额头偏宽' : flags.templeHollow ? '太阳穴偏凹' : '适中' },
    { label: '中庭 ÷ 下庭', value: M.midRatio.toFixed(2), note: flags.midLong ? '中庭偏长' : '适中' },
    { label: '人中 ÷ 唇下到下巴', value: M.philRatio.toFixed(2), note: flags.longPhiltrum ? '人中偏长' : '适中' },
    { label: '内眼角距 ÷ 单眼宽', value: M.eyeRatio.toFixed(2), note: flags.wideEyes ? '眼距偏宽' : '适中' },
    { label: '颧骨外扩', value: flags.cheekOut ? '有' : '不明显', note: '' },
    { label: '发际线', value: hairlineDetected ? '已识别' : '估算', note: '' },
  ];
  if (flat.measured) {
    const lv = x => x >= RELIEF.clear ? '比较明显' : x >= RELIEF.light ? '有一点' : '不明显';
    for (const [k, n] of [['tear', '泪沟'], ['naso', '法令纹'], ['corner', '口角']]) metrics.push({ label: n + '明暗差', value: flat[k].toFixed(1), note: lv(flat[k]) });
    metrics.push({ label: '鼻基底明暗差', value: flat.base.toFixed(1), note: on.base ? '比脸颊暗' : '不明显' });
  }
  if (pose) metrics.push({ label: '头部角度', value: `左右 ${pose.yaw.toFixed(0)}° · 上下 ${pose.pitch.toFixed(0)}°`, note: '越接近 0 越准' });

  return {
    advice, warnings: vid ? warnings.filter(x => !vid.fixed.includes(x)) : warnings, metrics, measures: own, zones, flags, colors, diagnosis, on, skin,
    outline: {
      real: [...rows.map(r => ({ u: -r.L, v: r.v })), ...rows.slice().reverse().map(r => ({ u: r.R, v: r.v }))],
      ideal: idealOutline(A, YZ, vTop, vBottom, centerLine(rows)),
    },
    frame: { O, ex, ey, A, YZ, vTop, vBottom, vBrow, vEye, vNoseBase, vMouth, vChin },
    toI,
    debug: { rows, best, earClamped, hairBlocked },
  };
}

// ======================= 步骤文案 =======================
// 每一步只写三样：画哪、怎么画、为什么。where 和 how 直接显示，why 点开才看，所以都要短。
const PHASES = [
  { t: '填平', d: '哑光高光，底妆后画' },
  { t: '轻修容', d: '一次只加一点点' },
  { t: '气色', d: '最后画' },
];

function buildAdvice(zones, f, { flat, colors }) {
  const has = (kind, name) => zones.some(z => z.kind === kind && z.name === name);
  const col = k => colors.items.find(x => x.key === k).swatches[0];
  const list = [];
  const add = (phase, kind, names, title, colorKey, where, how, why) => {
    const real = names.filter(n => has(kind, n));
    if (!real.length) return;
    const c = col(colorKey);
    list.push({ phase: PHASES[phase], title, color: c.hex, use: c.name, where, how, why, zoneKeys: real.map(n => kind + ':' + n) });
  };

  add(0, 'matte', ['泪沟'], '泪沟', 'matte', '内眼角下方那道暗线', '细刷画一条，指腹拍开。鼓起的眼袋别涂', '填的是影子，不是整个眼下。整片涂亮，眼袋会更鼓。');
  add(0, 'matte', ['苹果肌高点'], '苹果肌', 'matte', '瞳孔正下方，比笑起来最鼓处高一点', f.cheekOut ? '薄拍一片，不要往外带' : '薄拍一片，往外上方晕开', '最亮的点放高一点，脸有往上提的感觉。');
  add(0, 'matte', ['鼻基底'], '鼻基底', 'matte', '鼻翼两侧', '各点一小块，往外拍开。鼻翼缝里别涂满', '这里填起来，面中更饱满，法令纹上半段也会变浅。');
  add(0, 'matte', ['法令纹'], '法令纹', 'matte', '纹路最深的一小段', '横着画三四笔，拍开。旁边鼓起处用深半号压一下', '暗的提一点，亮的压一点，两边接近就平了。' + (flat.upperNaso && has('matte', '鼻基底') ? '你的上段更深，先做鼻基底，再看这步还需不需要。' : ''));
  add(0, 'matte', ['口角'], '嘴角', 'matte', '嘴角外下方那道影子', '细刷画进影子里，按压开。鼓起处用深半号压一下', '嘴角显得往下，是影子造成的。直接提亮鼓起处会更鼓。');
  add(0, 'matte', ['太阳穴'], '太阳穴', 'matte', '眉尾外侧凹进去的地方', '轻拍开，边缘晕进发际线。这里别修容', '提亮以后，额头到颧骨的线条更顺。');
  add(0, 'matte', ['下巴', '额头中央'], f.short ? '下巴和额头' : '下巴', 'matte', f.short ? '下巴正面、额头中央' : '下巴正面', '拍一小片' + (f.longPhiltrum ? '，往下多带一点' : ''), f.short ? '上下各有一个亮点，脸会显得长一点。' : '下巴有了亮面，嘴周看着更平整。');

  const O = [['下颌线', '下颌骨边缘', '从耳根往下扫，接到脖子'], ['颧骨外侧', '颧骨最外侧', '从太阳穴下方往下扫'], ['额角', '额头两角', '沿发际线往鬓角扫'],
    ['下巴两侧', '下巴两侧', '沿边缘轻扫'], ['发际线', '发际线中部', '贴着发际线轻扫'], ['下巴底', '下巴底', '沿最下缘轻扫']].filter(([n]) => has('contour', n));
  add(1, 'contour', O.map(x => x[0]), '外轮廓', 'contour', O.map(x => x[1]).join('、'), (O.length === 1 ? O[0][2] : '沿着边缘薄薄扫一层') + (has('contour', '下颌线') ? '，别画到脸颊上' : ''), f.long ? '上下边缘各压一点，脸会显得短一些。' : '这些是比你的理想轮廓多出来的部分，压暗后会往里收。');
  add(1, 'contour', ['颧骨下'], '颧骨下', 'contour', '耳前到外眼角正下方', f.cheekOut ? '只用刷子上的余粉' : f.short ? '往嘴角方向斜着扫，越往前越淡' : f.long ? '放平一点扫，要很淡' : '往嘴角方向扫，越往前越淡', '只加深本来就有的影子，没有影子的地方不要硬画。');
  add(1, 'nose', ['鼻影（眼窝连山根）', '鼻头两侧'], '鼻影', 'contour', '眼窝连山根处、鼻头两侧', f.midLong ? '只画这两段，别连到眉头' : '只画这两段，中间用余粉带过', '鼻影太长，面中会显长。');
  add(1, 'nose', ['唇下', '鼻底'], has('nose', '鼻底') ? '人中和唇下' : '唇下', 'contour', has('nose', '鼻底') ? '鼻底正下方、下唇正下方' : '下唇正下方', '各轻扫一小道，别连到嘴角'.replace('各', has('nose', '鼻底') ? '各' : ''), '有了影子，嘴唇更饱满，下巴更往前。');

  const blushWhere = f.long ? '苹果肌往两侧' : f.cheekOut ? '颧骨内侧、偏下' : f.wideJaw ? '颧骨下方到脸颊中央' : f.midLong ? '苹果肌偏上，靠近眼下' : '苹果肌';
  add(2, 'blush', ['腮红'], '腮红', 'blush', blushWhere, (f.long ? '横着扫' : f.short ? '往太阳穴斜着扫' : '微微斜着扫') + '，别低过鼻翼', '横着扫显脸短，斜着扫显脸长。');
  add(2, 'highlight', ['鼻梁', '山根', '鼻尖', '眉骨', 'C 字（眼尾到颧骨上方）'], '细闪（可不画）', 'shimmer', (has('highlight', '山根') ? '山根' : '鼻梁') + '、鼻尖、眉骨、眼尾外侧', '每处只点一下，凹陷和纹路上不要用', '细闪只留给骨头的高点，会把纹路和毛孔照出来。');

  list.forEach((x, i) => { x.num = i + 1; });
  return list;
}

// ======================= 几何工具 =======================
function egg(v, a, yZ, vTop, vBot) {
  let t, n;
  if (v <= yZ) { t = (yZ - v) / (yZ - vTop); n = CFG.nTop; }
  else { t = (v - yZ) / (vBot - yZ); n = CFG.nBot; }
  t = clamp(t, 0, 1);
  return a * Math.pow(1 - Math.pow(t, n), 1 / n);
}

// 脸稍微转头或左右不对称时，中线会偏。用一条直线拟合左右中点，让理想线两边留出的差距一致
function centerLine(rows) {
  const n = rows.length, mv = mean(rows.map(r => r.v)), mc = mean(rows.map(r => (r.R - r.L) / 2));
  let a = 0, b = 0;
  for (const r of rows) { a += (r.v - mv) * ((r.R - r.L) / 2 - mc); b += (r.v - mv) ** 2; }
  const k = n > 2 && b ? a / b : 0, lo = rows[0].v, hi = rows[n - 1].v;
  return v => mc + k * (clamp(v, lo, hi) - mv);
}

function idealOutline(a, yZ, vTop, vBot, c) {
  const pts = [];
  const N = 120;
  for (let i = 0; i <= N; i++) { const v = lerp(vTop, vBot, i / N); pts.push({ u: c(v) - egg(v, a, yZ, vTop, vBot), v }); }
  for (let i = N; i >= 0; i--) { const v = lerp(vTop, vBot, i / N); pts.push({ u: c(v) + egg(v, a, yZ, vTop, vBot), v }); }
  return pts;
}

function huber(r, d) { const x = Math.abs(r); return x <= d ? 0.5 * x * x : d * (x - 0.5 * d); }

function meshHalfWidths(poly, v) {
  const xs = [];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    if ((p.v - v) * (q.v - v) <= 0 && p.v !== q.v) xs.push(p.u + (v - p.v) * (q.u - p.u) / (q.v - p.v));
  }
  if (xs.length < 2) return null;
  const L = -Math.min(...xs), R = Math.max(...xs);
  if (L <= 0 || R <= 0) return null;
  return { L, R };
}

// 从中线往外走，直到连续几步都不是脸部皮肤
function scanEdge(labelAt, sgn, v, meshW) {
  const maxU = meshW * 1.6;
  const step = Math.max(meshW / 220, 0.5);
  let u = meshW * 0.3, miss = 0, lastFace = null, stop = null;
  if (labelAt(sgn * u, v) !== SEG.FACE) {
    // 起点不是脸（比如被眼镜挡住），往外找第一块脸部皮肤
    let found = false;
    for (let uu = u; uu < meshW * 0.7; uu += step) if (labelAt(sgn * uu, v) === SEG.FACE) { u = uu; found = true; break; }
    if (!found) return null;
  }
  for (; u < maxU; u += step) {
    const lab = labelAt(sgn * u, v);
    if (lab === SEG.FACE) { lastFace = u; miss = 0; }
    else { if (miss === 0) stop = lab; miss++; if (miss >= 4) break; }
  }
  if (lastFace === null) return null;
  return { w: lastFace, stop };
}

function smooth(rows, key) {
  const src = rows.map(r => r[key]);
  for (let i = 0; i < rows.length; i++) {
    const win = [];
    for (let j = -2; j <= 2; j++) { const k = i + j; if (k >= 0 && k < src.length) win.push(src[k]); }
    win.sort((a, b) => a - b);
    rows[i][key] = win[Math.floor(win.length / 2)];
  }
  const med = rows.map(r => r[key]);
  for (let i = 0; i < rows.length; i++) {
    const a = med[Math.max(0, i - 1)], b = med[i], c = med[Math.min(med.length - 1, i + 1)];
    rows[i][key] = (a + 2 * b + c) / 4;
  }
}

function rowAt(rows, v) { let b = rows[0]; for (const r of rows) if (Math.abs(r.v - v) < Math.abs(b.v - v)) b = r; return b; }
function lerpP(p, q, t) { return { u: lerp(p.u, q.u, t), v: lerp(p.v, q.v, t) }; }
function mode(arr) { const c = {}; let best = arr[0]; for (const x of arr) { c[x] = (c[x] || 0) + 1; if (c[x] > c[best]) best = x; } return best; }

// 平整度用到的几条参考线（脸坐标系），后面会按照片里真正的暗线微调
function flatLines(F, { A, D, vMouth, vChin }) {
  const out = {};
  for (const side of ['L', 'R']) {
    const l = side === 'L', sgn = l ? -1 : 1, id = (a, b) => F(l ? a : b);
    const ala = id(129, 358), mouth = id(61, 291);
    out[side] = {
      tear: [lerpP(id(233, 453), id(128, 357), 0.4), lerpP(id(232, 452), id(121, 350), 0.45), lerpP(id(231, 451), id(120, 349), 0.5), lerpP(id(230, 450), id(119, 348), 0.55)],
      naso: resample([id(203, 423), id(206, 426), id(216, 436)], 14),
      base: { u: ala.u + sgn * 0.06 * A, v: lerp(ala.v, F(2).v, 0.35) },
      corner: [{ u: mouth.u + sgn * 0.035 * A, v: vMouth + 0.03 * D }, { u: mouth.u + sgn * 0.045 * A, v: vMouth + 0.16 * (vChin - vMouth) }, { u: mouth.u + sgn * 0.025 * A, v: vMouth + 0.34 * (vChin - vMouth) }],
    };
  }
  return out;
}

// 沿折线展开成两头细、中间粗的带子
function ribbon(path, width) {
  const mid = resample(path, 18), a = [], b = [];
  mid.forEach((m, i) => {
    const p = mid[Math.max(0, i - 1)], q = mid[Math.min(mid.length - 1, i + 1)];
    const du = q.u - p.u, dv = q.v - p.v, len = Math.hypot(du, dv) || 1;
    const w = width * (0.35 + 0.65 * Math.sin(Math.PI * i / (mid.length - 1))) / 2;
    a.push({ u: m.u - dv / len * w, v: m.v + du / len * w }); b.push({ u: m.u + dv / len * w, v: m.v - du / len * w });
  });
  return [...a, ...b.reverse()];
}

export function ellipsePoly(cu, cv, rx, ry, deg) {
  const th = deg * Math.PI / 180, pts = [];
  for (let i = 0; i < 40; i++) {
    const a = i / 40 * Math.PI * 2;
    const x = rx * Math.cos(a), y = ry * Math.sin(a);
    pts.push({ u: cu + x * Math.cos(th) - y * Math.sin(th), v: cv + x * Math.sin(th) + y * Math.cos(th) });
  }
  return pts;
}

// 一条从粗到细的"刷痕"，offset 让阴影偏到线的下方
function taper(p0, p1, w0, w1, offset) {
  const du = p1.u - p0.u, dv = p1.v - p0.v, len = Math.hypot(du, dv) || 1;
  let nu = -dv / len, nv = du / len;
  if (nv < 0) { nu = -nu; nv = -nv; } // 法线朝下
  const pts = [], back = [];
  const N = 16;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const w = lerp(w0, w1, t) * (0.55 + 0.45 * Math.sin(Math.PI * Math.min(1, t * 1.15 + 0.1)));
    const cu = lerp(p0.u, p1.u, t) + nu * w * offset, cv = lerp(p0.v, p1.v, t) + nv * w * offset;
    pts.push({ u: cu + nu * w / 2, v: cv + nv * w / 2 });
    back.push({ u: cu - nu * w / 2, v: cv - nv * w / 2 });
  }
  return [...pts, ...back.reverse()];
}

function arcPoly(ctrl, width) {
  // 二次贝塞尔中线，再向两侧展开
  const [a, b, c] = ctrl, mid = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20, s = 1 - t;
    mid.push({ u: s * s * a.u + 2 * s * t * b.u + t * t * c.u, v: s * s * a.v + 2 * s * t * b.v + t * t * c.v });
  }
  const L = [], R = [];
  for (let i = 0; i < mid.length; i++) {
    const p = mid[Math.max(0, i - 1)], q = mid[Math.min(mid.length - 1, i + 1)];
    const du = q.u - p.u, dv = q.v - p.v, len = Math.hypot(du, dv) || 1;
    const w = width * (0.4 + 0.6 * Math.sin(Math.PI * (i / (mid.length - 1)))) / 2;
    L.push({ u: mid[i].u - dv / len * w, v: mid[i].v + du / len * w });
    R.push({ u: mid[i].u + dv / len * w, v: mid[i].v - du / len * w });
  }
  return [...L, ...R.reverse()];
}

export function poseFromMatrix(m) {
  if (!m || m.length !== 16) return null;
  // MediaPipe 的变换矩阵是列主序 4×4
  const r = (row, col) => m[col * 4 + row];
  const yaw = Math.atan2(-r(2, 0), Math.hypot(r(0, 0), r(1, 0))) * 180 / Math.PI;
  const pitch = Math.atan2(r(2, 1), r(2, 2)) * 180 / Math.PI;
  const rollM = Math.atan2(r(1, 0), r(0, 0)) * 180 / Math.PI;
  return { yaw, pitch, roll: rollM };
}
