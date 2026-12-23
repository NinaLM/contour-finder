// 平整度测量：在照片里看泪沟、法令纹、口角这些位置是不是比两边暗。
// 只能说明"这张照片里这里偏暗"，顶光、侧光都会让它变深，所以结果只当默认选项，由用户自己确认。

export const RELIEF = { light: 2.2, clear: 5 }; // L*（0–100 的明度）差多少算"有一点""比较明显"

export function imageData(det, source) {
  if (det._img) return det._img;
  const c = document.createElement('canvas');
  c.width = source.width; c.height = source.height;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(source, 0, 0);
  det._img = g.getImageData(0, 0, c.width, c.height);
  return det._img;
}

export const lin = Array.from({ length: 256 }, (_, i) => { const x = i / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });

export function makeSampler(det, source, toI) {
  const img = imageData(det, source), W = img.width, H = img.height, d = img.data;
  // 某点周围半径 r（像素）内的平均明度 L*
  return (u, v, r) => {
    const p = toI(u, v), R = Math.max(1, Math.round(r));
    let s = 0, n = 0;
    for (let y = Math.round(p.y) - R; y <= p.y + R; y++) for (let x = Math.round(p.x) - R; x <= p.x + R; x++) {
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      const i = (y * W + x) * 4;
      s += 0.2126 * lin[d[i]] + 0.7152 * lin[d[i + 1]] + 0.0722 * lin[d[i + 2]]; n++;
    }
    if (!n) return null;
    const Y = s / n;
    return Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y;
  };
}

export function resample(path, n) {
  const seg = [0];
  for (let i = 1; i < path.length; i++) seg.push(seg[i - 1] + Math.hypot(path[i].u - path[i - 1].u, path[i].v - path[i - 1].v));
  const T = seg[seg.length - 1], out = [];
  for (let k = 0; k < n; k++) {
    const t = T * k / (n - 1);
    let i = 1; while (i < seg.length - 1 && seg[i] < t) i++;
    const f = (t - seg[i - 1]) / ((seg[i] - seg[i - 1]) || 1);
    out.push({ u: path[i - 1].u + (path[i].u - path[i - 1].u) * f, v: path[i - 1].v + (path[i].v - path[i - 1].v) * f });
  }
  return out;
}

// 沿一条预估的沟，在垂直方向找最暗的位置；两边都比它亮才算"沟"
export function valley(L, path, half, n = 14) {
  const pts = resample(path, n), K = 8, res = [];
  pts.forEach((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    const len = Math.hypot(b.u - a.u, b.v - a.v) || 1, nu = -(b.v - a.v) / len, nv = (b.u - a.u) / len;
    const prof = [];
    for (let k = -K; k <= K; k++) prof.push(L(p.u + nu * half * k / K, p.v + nv * half * k / K, half / 10));
    if (prof.some(x => x === null)) { res.push({ depth: 0, off: 0, p, nu, nv }); return; }
    let best = { depth: 0, off: 0 };
    for (let k = -4; k <= 4; k++) {
      const c = (prof[k + K - 1] + 2 * prof[k + K] + prof[k + K + 1]) / 4;
      const m = (from, to) => { let s = 0, q = 0; for (let j = from; j <= to; j++) { s += prof[j + K]; q++; } return s / q; };
      const depth = Math.min(m(-K, -K + 2), m(K - 2, K)) - c;
      if (depth > best.depth) best = { depth, off: half * k / K };
    }
    res.push({ ...best, p, nu, nv });
  });
  const med = arr => { const s = arr.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  // 位置取滑动中位数，避免痣和毛孔把线带偏
  const line = res.map((r, i) => {
    const o = med(res.slice(Math.max(0, i - 2), i + 3).map(x => x.off));
    return { u: r.p.u + r.nu * o, v: r.p.v + r.nv * o };
  });
  const ds = res.map(r => r.depth), third = Math.ceil(n / 3);
  const top = ds.slice().sort((x, y) => y - x).slice(0, Math.ceil(n * 0.6));
  return { depth: med(top), upper: med(ds.slice(0, third)), lower: med(ds.slice(-third)), line };
}
