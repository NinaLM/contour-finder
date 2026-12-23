// 绘制层：把分析结果画成"修容作业图"。
// 柔边用"缩小画、再放大"的办法实现，iPhone 的 Safari 也支持。
import { COLORS } from './analyze.js';

// 作业图要一眼看清位置，所以用半透明示意色块，不追求仿真上妆效果
const GROUPS = [
  { layer: 'contour', kinds: ['contour'], color: '#6e3f22', blend: 'source-over', alpha: 0.62 },
  { layer: 'contour', kinds: ['nose'], color: '#8a5a3c', blend: 'source-over', alpha: 0.5 },
  { layer: 'matte', kinds: ['matte'], color: '#ffd38a', blend: 'source-over', alpha: 0.62 },
  { layer: 'highlight', kinds: ['highlight'], color: '#ffffff', blend: 'source-over', alpha: 0.72 },
  { layer: 'blush', kinds: ['blush'], color: '#f0607a', blend: 'source-over', alpha: 0.55 },
];

export function renderOverlay(canvas, sourceCanvas, det, result, layers) {
  const W = sourceCanvas.width, H = sourceCanvas.height;
  // 先在原图尺寸的工作画布上画，最后只裁出脸部区域放大输出
  const work = document.createElement('canvas');
  work.width = W; work.height = H;
  const ctx = work.getContext('2d');
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.drawImage(sourceCanvas, 0, 0);
  const { toI, frame } = result;
  const faceW = 2 * frame.A;

  // 缩小倍数：让脸在小画布上大约 130 像素宽，放大回来边缘就是柔的
  const s = Math.min(1, 130 / faceW);
  const sw = Math.max(1, Math.round(W * s)), sh = Math.max(1, Math.round(H * s));
  const small = document.createElement('canvas'); small.width = sw; small.height = sh;
  const sctx = small.getContext('2d');
  const tiny = document.createElement('canvas'); tiny.width = Math.max(1, Math.round(sw / 2)); tiny.height = Math.max(1, Math.round(sh / 2));
  const tctx = tiny.getContext('2d');

  for (const g of GROUPS) {
    if (!layers[g.layer]) continue;
    const zs = result.zones.filter(z => g.kinds.includes(z.kind));
    if (!zs.length) continue;
    sctx.clearRect(0, 0, sw, sh);
    sctx.fillStyle = g.color;
    for (const z of zs) {
      sctx.globalAlpha = Math.min(1, z.strength);
      sctx.beginPath();
      z.poly.forEach((p, i) => { const q = toI(p.u, p.v); i ? sctx.lineTo(q.x * s, q.y * s) : sctx.moveTo(q.x * s, q.y * s); });
      sctx.closePath(); sctx.fill();
    }
    sctx.globalAlpha = 1;
    // 再糊一遍：缩到一半再放回来
    tctx.clearRect(0, 0, tiny.width, tiny.height);
    tctx.imageSmoothingEnabled = true;
    tctx.drawImage(small, 0, 0, tiny.width, tiny.height);
    const mixed = document.createElement('canvas'); mixed.width = sw; mixed.height = sh;
    const mctx = mixed.getContext('2d');
    mctx.imageSmoothingEnabled = true;
    mctx.globalAlpha = 0.6; mctx.drawImage(small, 0, 0);
    mctx.globalAlpha = 0.6; mctx.drawImage(tiny, 0, 0, sw, sh);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalCompositeOperation = g.blend;
    ctx.globalAlpha = g.alpha;
    ctx.drawImage(mixed, 0, 0, W, H);
    ctx.restore();

    // 细边框：保证任何肤色、任何光线下都看得清区域范围
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.lineJoin = 'round';
    const bw = Math.max(1, faceW / 300);
    for (const z of zs) {
      const pts = z.poly.map(p => toI(p.u, p.v));
      const path = () => { ctx.beginPath(); pts.forEach((q, i) => i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)); ctx.closePath(); };
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.55; ctx.strokeStyle = g.kinds[0] === 'highlight' ? 'rgba(0,0,0,0.6)' : '#fff';
      ctx.lineWidth = bw * 2.2; path(); ctx.stroke();
      ctx.globalAlpha = 0.95; ctx.strokeStyle = g.kinds[0] === 'highlight' ? '#fff' : g.kinds[0] === 'matte' ? COLORS.matte : g.color;
      ctx.setLineDash(g.kinds[0] === 'highlight' ? [bw * 3, bw * 2] : []);
      ctx.lineWidth = bw; path(); ctx.stroke();
    }
    ctx.restore();
  }

  const lw = Math.max(1.5, faceW / 220);
  if (layers.outline) {
    const real = result.outline.real, half = real.length / 2;
    drawPath(ctx, real.slice(0, half).map(p => toI(p.u, p.v)), { color: 'rgba(255,255,255,0.95)', width: lw, dash: [], open: true });
    drawPath(ctx, real.slice(half).map(p => toI(p.u, p.v)), { color: 'rgba(255,255,255,0.95)', width: lw, dash: [], open: true });
    drawPath(ctx, result.outline.ideal.map(p => toI(p.u, p.v)), { color: '#ff4f86', width: lw * 1.3, dash: [lw * 5, lw * 3.5] });
  }

  // 裁剪并摆正：在"脸的坐标系"里取框，让两眼连线保持水平，输出 4:5 竖图
  const all = result.outline.ideal.concat(result.outline.real);
  const u0 = Math.min(...all.map(p => p.u)), u1 = Math.max(...all.map(p => p.u));
  const v0 = Math.min(...all.map(p => p.v)), v1 = Math.max(...all.map(p => p.v));
  let cw = (u1 - u0) * 1.55, ch = (v1 - v0) * 1.3;
  if (cw / ch > 0.8) ch = cw / 0.8; else cw = ch * 0.8;
  const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
  const k = Math.max(1, Math.min(3, 1080 / cw));
  canvas.width = Math.round(cw * k); canvas.height = Math.round(ch * k);
  const out = canvas.getContext('2d');
  out.setTransform(1, 0, 0, 1, 0, 0);
  out.fillStyle = '#efe7e1'; out.fillRect(0, 0, canvas.width, canvas.height);
  const { O, ex, ey } = frame;
  const e = k * (cw / 2 - uc) - k * (ex.x * O.x + ex.y * O.y);
  const f = k * (ch / 2 - vc) - k * (ey.x * O.x + ey.y * O.y);
  out.setTransform(k * ex.x, k * ey.x, k * ex.y, k * ey.y, e, f);
  out.imageSmoothingEnabled = true; out.imageSmoothingQuality = 'high';
  out.drawImage(work, 0, 0);
  out.setTransform(1, 0, 0, 1, 0, 0);
  const map = p => ({ x: k * (ex.x * p.x + ex.y * p.y) + e, y: k * (ey.x * p.x + ey.y * p.y) + f });

  if (layers.labels) {
    drawLabels(out, result, layers, toI, map, faceW * k);
  }
}

// 单个步骤的小图：只放大这一步要画的地方
export function renderStep(canvas, sourceCanvas, result, num) {
  const zs = result.zones.filter(z => z.num === num);
  if (!zs.length) return;
  const { O, ex, ey, A } = result.frame;
  const pts = zs.flatMap(z => z.poly);
  const u0 = Math.min(...pts.map(p => p.u)), u1 = Math.max(...pts.map(p => p.u)), v0 = Math.min(...pts.map(p => p.v)), v1 = Math.max(...pts.map(p => p.v));
  const side = Math.max((u1 - u0) * 1.18, (v1 - v0) * 1.35, 1.15 * A), k = canvas.width / side;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#efe7e1'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
  ctx.setTransform(k * ex.x, k * ey.x, k * ex.y, k * ey.y, canvas.width / 2 - k * (cu + ex.x * O.x + ex.y * O.y), canvas.height / 2 - k * (cv + ey.x * O.x + ey.y * O.y));
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  for (const z of zs) {
    const g = GROUPS.find(x => x.kinds.includes(z.kind));
    ctx.beginPath();
    z.poly.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](canvas.width / 2 + (p.u - cu) * k, canvas.height / 2 + (p.v - cv) * k));
    ctx.closePath();
    ctx.globalAlpha = z.kind === 'matte' ? 0.6 : 0.5; ctx.fillStyle = g.color; ctx.fill();
    ctx.globalAlpha = 1; ctx.lineJoin = 'round';
    ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.stroke();
    ctx.lineWidth = 2; ctx.strokeStyle = z.kind === 'matte' ? '#d58a22' : z.kind === 'highlight' ? '#8d867d' : g.color; ctx.stroke();
  }
}

function drawLabels(ctx, result, layers, toI, map, faceW) {
  {
    const r = Math.max(14, faceW / 26);
    const placed = new Set();
    const spots = [];
    // 编号只标在画面右侧（左右对称的区域标一次），中间的区域照常标
    const order = result.zones.slice().sort((a, b) => (a.side === 'R' ? 0 : 1) - (b.side === 'R' ? 0 : 1));
    for (const z of order) {
      if (!z.num || placed.has(z.num)) continue;
      if (layers[layerOf(z.kind)] === false) continue;
      if (z.side === 'L' && order.some(o => o.num === z.num && o.side === 'R')) continue;
      placed.add(z.num);
      const c = centroid(z.poly);
      let q = map(toI(c.u, c.v));
      // 避让：和已放的标签重叠就绕一圈找空位
      const free = p => spots.every(s => Math.hypot(s.x - p.x, s.y - p.y) > r * 2.3);
      if (!free(q)) {
        let found = null;
        for (let ring = 1; ring <= 3 && !found; ring++) {
          for (let i = 0; i < 12; i++) {
            const a = i / 12 * Math.PI * 2;
            const cand = { x: q.x + Math.cos(a) * r * 2.4 * ring, y: q.y + Math.sin(a) * r * 2.4 * ring };
            if (free(cand)) { found = cand; break; }
          }
        }
        if (found) {
          ctx.save(); ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = Math.max(1.5, r * 0.12);
          ctx.beginPath(); ctx.moveTo(q.x, q.y); ctx.lineTo(found.x, found.y); ctx.stroke();
          ctx.beginPath(); ctx.arc(q.x, q.y, r * 0.18, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill(); ctx.restore();
          q = found;
        }
      }
      spots.push(q);
      const color = z.kind === 'blush' ? COLORS.blush : z.kind === 'matte' ? '#d58a22' : z.kind === 'highlight' ? '#9a948c' : '#6b4029';
      ctx.save();
      ctx.globalCompositeOperation = 'source-over';
      ctx.beginPath(); ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
      ctx.fillStyle = color; ctx.fill();
      ctx.lineWidth = r * 0.18; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = `600 ${Math.round(r * 1.15)}px -apple-system, "PingFang SC", sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(z.num), q.x, q.y + r * 0.05);
      ctx.restore();
    }
  }
}

function layerOf(kind) {
  if (kind === 'contour' || kind === 'nose') return 'contour';
  if (kind === 'matte' || kind === 'highlight') return kind;
  return 'blush';
}

function drawPath(ctx, pts, { color, width, dash, open }) {
  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash);
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = width * 2;
  ctx.beginPath();
  pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
  if (!open) ctx.closePath();
  ctx.stroke();
  ctx.restore();
}

function centroid(poly) {
  let u = 0, v = 0;
  for (const p of poly) { u += p.u; v += p.v; }
  return { u: u / poly.length, v: v / poly.length };
}
