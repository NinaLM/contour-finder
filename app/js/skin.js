// 肤色识别：从照片估计深浅和冷暖。
// 手机白平衡会让整张脸偏冷或偏暖，所以拿眼白当参照，先把偏色拉回来一部分再判断。
// 只有明显偏离中间值才下"偏冷/偏暖/橄榄"的结论，否则给中性，中性的颜色谁用都不容易出错。
import { imageData, lin } from './relief.js';

const EYE_R = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
const EYE_L = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];

const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const median = a => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
const medRGB = px => [0, 1, 2].map(k => median(px.map(p => p[k])));

export function toLab([r, g, b]) {
  const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047), y = f(lum([r, g, b])), z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function inside(poly, x, y) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

export function measureSkin(det, source) {
  const img = imageData(det, source), W = img.width, H = img.height, d = img.data, P = det.landmarks;
  const at = (x, y) => { const i = (y * W + x) * 4; return [lin[d[i]], lin[d[i + 1]], lin[d[i + 2]]]; };
  const eyeD = Math.hypot(P[473].x - P[468].x, P[473].y - P[468].y);

  // 皮肤：两颊和额头，去掉最亮（反光）和最暗的部分
  const skin = [];
  for (const i of [205, 425, 50, 280, 151]) {
    const R = Math.round(eyeD * 0.1);
    for (let y = Math.round(P[i].y) - R; y <= P[i].y + R; y++) for (let x = Math.round(P[i].x) - R; x <= P[i].x + R; x++)
      if (x >= 0 && y >= 0 && x < W && y < H) skin.push(at(x, y));
  }
  skin.sort((a, b) => lum(a) - lum(b));
  const s = medRGB(skin.slice(Math.floor(skin.length * 0.3), Math.floor(skin.length * 0.75)));

  // 眼白：眼眶内、虹膜外，取较亮的一半
  const white = [];
  for (const [ids, c, edge] of [[EYE_R, 468, 469], [EYE_L, 473, 474]]) {
    const poly = ids.map(i => P[i]), r = Math.hypot(P[edge].x - P[c].x, P[edge].y - P[c].y) * 1.2;
    const xs = poly.map(p => p.x), ys = poly.map(p => p.y), px = [];
    for (let y = Math.ceil(Math.min(...ys)); y <= Math.max(...ys); y++) for (let x = Math.ceil(Math.min(...xs)); x <= Math.max(...xs); x++)
      if (Math.hypot(x - P[c].x, y - P[c].y) > r && inside(poly, x, y)) px.push(at(x, y));
    px.sort((a, b) => lum(a) - lum(b));
    white.push(...px.slice(Math.floor(px.length * 0.5), Math.floor(px.length * 0.95)));
  }
  const w = white.length >= 24 ? medRGB(white) : null;
  return { skin: s, white: w, n: white.length };
}

// 阈值来自 14 张测试脸，每张再人为调黄、调蓝、调暗后看结论稳不稳；还没用真人素颜照校准
export const SKIN = { warm: 16, cool: 5, oliveB: 13, oliveA: 3, minWhite: 60, castHi: 17, castLo: -4, fair: 58, deep: 36 };

export function readSkin(det, source) {
  const m = measureSkin(det, source), [L, a, b] = toLab(m.skin);
  const w = m.white && m.n >= SKIN.minWhite ? toLab(m.white) : null;
  let tone = 'neutral', cast = null, db = null, da = null;
  if (w) {
    if (w[2] > SKIN.castHi) cast = 'yellow'; else if (w[2] < SKIN.castLo) cast = 'blue';
    db = b - 1.2 * w[2]; da = a - w[1];
    if (!cast) tone = db > SKIN.oliveB && da < SKIN.oliveA ? 'olive' : db > SKIN.warm ? 'warm' : db < SKIN.cool ? 'cool' : 'neutral';
  }
  // 照片偏暗时补一点亮度，再用 ITA 角分深浅
  const L2 = L + (w ? Math.min(15, Math.max(0, (45 - w[0]) * 0.8)) : 0);
  const ita = Math.atan2(L2 - 50, Math.max(4, w ? b - 0.6 * (w[2] - 5) : b)) * 180 / Math.PI;
  const depth = ita > SKIN.fair ? 'fair' : ita < SKIN.deep ? 'deep' : 'mid';
  return { tone, depth, cast, debug: { db, da, ita, n: m.n } };
}
