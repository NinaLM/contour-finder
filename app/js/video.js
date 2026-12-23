// 视频分析：正脸停一下 → 慢慢转左 → 慢慢转右 → 回正笑一下。
// 照片仍然是主图，视频只用来补三件事：
//   1. 多个正脸画面取中位数，比例和轮廓更稳
//   2. 转头时影子还在不在，用来分辨凹陷和侧面来的光
//   3. 笑起来时哪里往前鼓，用来找苹果肌
// 局限：头顶正上方来的光，转头也不会消失，这种影子分不出来。
import { findFace, detect } from './vision.js';
import { analyze, faceFrame, measureFlat, mergeMeasures, flatOn, poseFromMatrix, FLAT_MIN } from './analyze.js';
import { makeSampler } from './relief.js';

export const VID = {
  maxSec: 30, perSec: 4, minFrames: 24, maxFrames: 56,
  front: 5, turnLo: 9, turnHi: 40,    // 正脸 / 有效转头的角度范围，相对她自己的正脸角度
  keep: 5,                            // 挑几张正脸做完整分析
  minTurned: 4,                       // 转头画面少于这个数，不判断光线
  hold: 0.5,                          // 转头后的明暗差还剩正脸时的多少，算影子还在
  light: 0.3, real: 0.75,             // 影子还在的画面占比：≤light 算光线照的，≥real 算真凹
  bulge: 0.012,                       // 笑起来往前鼓多少（占两眼距离）才采用
  smile: 1.08,                        // 嘴比平时宽多少算在笑
};

const median = a => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;

// ---------- 读视频 ----------
function waitFor(el, ok, ms) {
  return new Promise((res, rej) => {
    const done = f => () => { clearTimeout(t); el.removeEventListener(ok, good); el.removeEventListener('error', bad); f(); };
    const good = done(res), bad = done(() => rej(new Error('VIDEO_FORMAT'))), t = setTimeout(bad, ms);
    el.addEventListener(ok, good); el.addEventListener('error', bad);
  });
}

async function openVideo(file) {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  const url = URL.createObjectURL(file);
  const ready = waitFor(v, 'loadeddata', 20000);
  v.src = url; v.load();
  await ready;
  // iPhone 要先播放过一次，才能把画面画到 canvas 上
  try { await Promise.race([v.play(), new Promise(r => setTimeout(r, 1500))]); } catch { /* 不能自动播放也没关系 */ }
  v.pause();
  if (!isFinite(v.duration)) { const p = waitFor(v, 'durationchange', 5000).catch(() => {}); v.currentTime = 1e7; await p; }
  if (!isFinite(v.duration) || !v.videoWidth) throw new Error('VIDEO_FORMAT');
  return { v, close: () => { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); } };
}

async function grab(v, t, maxSide, canvas) {
  if (Math.abs(v.currentTime - t) > 1e-3) { const p = waitFor(v, 'seeked', 8000); v.currentTime = t; await p; }
  const k = Math.min(1, maxSide / Math.max(v.videoWidth, v.videoHeight));
  const c = canvas || document.createElement('canvas');
  c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
  c.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0, c.width, c.height);
  return c;
}

// 清晰度：把脸缩到固定大小，看相邻像素变化有多大
const tiny = document.createElement('canvas'); tiny.width = tiny.height = 96;
function sharpness(src, P) {
  const xs = P.map(p => p.x), ys = P.map(p => p.y), x = Math.min(...xs), y = Math.min(...ys);
  const g = tiny.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, x, y, Math.max(...xs) - x, Math.max(...ys) - y, 0, 0, 96, 96);
  const d = g.getImageData(0, 0, 96, 96).data, L = i => d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
  let s = 0;
  for (let r = 1; r < 95; r++) for (let c = 1; c < 95; c++) { const i = r * 96 + c, q = 4 * L(i) - L(i - 1) - L(i + 1) - L(i - 96) - L(i + 96); s += q * q; }
  return s / (94 * 94);
}

// ---------- 笑容：哪里往前鼓 ----------
const STABLE = [10, 151, 9, 8, 168, 6, 33, 133, 362, 263, 127, 356, 21, 251, 54, 284, 197, 103, 332];
const CHEEK = { L: [50, 101, 100, 118, 117, 119, 123, 187, 205, 36, 147, 207, 116, 111, 142], R: [280, 330, 329, 347, 346, 348, 352, 411, 425, 266, 376, 427, 345, 340, 371] };

function norm3d(P) { // 去掉歪头、远近，单位是两眼距离
  const { F, el } = faceFrame(P);
  return P.map((p, i) => { const q = F(i); return [q.u / el, q.v / el, p.z / el]; });
}

function solve4(M, y) { // 高斯消元
  const a = M.map((r, i) => [...r, y[i]]);
  for (let i = 0; i < 4; i++) {
    let p = i; for (let r = i + 1; r < 4; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
    [a[i], a[p]] = [a[p], a[i]];
    if (Math.abs(a[i][i]) < 1e-9) return null;
    for (let r = 0; r < 4; r++) if (r !== i) { const k = a[r][i] / a[i][i]; for (let c = i; c < 5; c++) a[r][c] -= k * a[i][c]; }
  }
  return a.map((r, i) => r[4] / r[i]);
}

// 用额头、鼻梁、眼角这些笑起来不动的点对齐两张脸，剩下的位移就是肌肉在动
function align(from, to) {
  const M = [0, 1, 2, 3].map(() => [0, 0, 0, 0]), Y = [0, 1, 2].map(() => [0, 0, 0, 0]);
  for (const i of STABLE) {
    const x = [...from[i], 1];
    for (let r = 0; r < 4; r++) { for (let c = 0; c < 4; c++) M[r][c] += x[r] * x[c]; for (let k = 0; k < 3; k++) Y[k][r] += x[r] * to[i][k]; }
  }
  for (let r = 0; r < 4; r++) M[r][r] += 1e-6;
  const W = Y.map(y => solve4(M, y));
  return W.some(w => !w) ? null : p => W.map(w => w[0] * p[0] + w[1] * p[1] + w[2] * p[2] + w[3]);
}

export function findApex(calm, smiles) {
  const ref = calm.map(f => norm3d(f.P));
  const avg = fs => { const ns = fs.map(f => norm3d(f.P)); return ns[0].map((_, i) => [0, 1, 2].map(k => mean(ns.map(n => n[i][k])))); };
  const a = avg(calm), b = avg(smiles), T = align(b, a);
  if (!T) return null;
  // 不笑时画面之间的抖动，鼓起要明显超过它
  const ids = [...CHEEK.L, ...CHEEK.R], jitter = mean(ids.map(i => mean(ref.map(n => Math.abs(n[i][2] - a[i][2])))));
  const out = {};
  for (const side of ['L', 'R']) {
    const w = CHEEK[side].map(i => { const q = T(b[i]); return Math.max(0, a[i][2] - q[2]); }); // 往镜头方向鼓
    const top = Math.max(...w);
    if (top < Math.max(VID.bulge, 3 * jitter)) return null; // 分不清是鼓起还是抖动
    const k = w.map(x => (x > top * 0.5 ? x * x : 0)), sum = k.reduce((s, x) => s + x, 0);
    out[side] = CHEEK[side].map((id, i) => [id, k[i] / sum]).filter(x => x[1] > 0);
  }
  return out;
}

// ---------- 主流程 ----------
// base：照片的 analyze 结果；onProgress(0–1) 返回 false 就中止
export async function analyzeVideo(file, base, onProgress = () => true) {
  const { v, close } = await openVideo(file);
  try {
    const dur = Math.min(v.duration, VID.maxSec), n = Math.round(Math.min(VID.maxFrames, Math.max(VID.minFrames, dur * VID.perSec)));
    const frames = [], work = document.createElement('canvas');
    for (let i = 0; i < n; i++) {
      if (onProgress(0.75 * i / n) === false) throw new Error('ABORT');
      const t = dur * (i + 0.5) / n;
      await grab(v, t, 720, work);
      const face = findFace(work); if (!face) continue;
      const pose = poseFromMatrix(face.matrix); if (!pose) continue;
      const P = face.landmarks, fr = faceFrame(P);
      const f = { t, P, yaw: pose.yaw, pitch: pose.pitch, sharp: sharpness(work, P), mouthW: Math.hypot(P[61].x - P[291].x, P[61].y - P[291].y) / fr.el, open: (fr.F(14).v - fr.F(13).v) / fr.D };
      const m = measureFlat(makeSampler({}, work, fr.toI), fr.F, { A: base.measures.AD * fr.D, D: fr.D, vMouth: fr.vMouth, vChin: fr.vChin });
      f.near = Math.abs(fr.F(234).u) > Math.abs(fr.F(454).u) ? 'L' : 'R'; f.flat = m; // 转头时只看朝向镜头的那一侧
      frames.push(f);
    }
    if (frames.length < n * 0.4) throw new Error('VIDEO_NO_FACE');

    // 她自己的正脸角度：开头那段的中位数（手机没拿正也没关系）
    const early = frames.filter(f => f.t < dur * 0.25 && Math.abs(f.yaw) < 15);
    const y0 = early.length >= 2 ? median(early.map(f => f.yaw)) : 0;
    for (const f of frames) f.turn = f.yaw - y0;

    // 挑正脸：先按角度，再去掉在笑、张嘴和低头抬头的，最后按清晰度
    let front = frames.filter(f => Math.abs(f.turn) < VID.front);
    if (front.length < 3) front = frames.filter(f => Math.abs(f.turn) < VID.front * 1.6);
    if (front.length < 2) throw new Error('VIDEO_NO_FRONT');
    const w0 = front.map(f => f.mouthW).sort((a, b) => a - b)[Math.floor(front.length * 0.3)], p0 = median(front.map(f => f.pitch));
    const calm = front.filter(f => f.mouthW < w0 * 1.05 && f.open < 0.06 && Math.abs(f.pitch - p0) < 6);
    const pool = (calm.length >= 2 ? calm : front).slice().sort((a, b) => b.sharp - a.sharp).slice(0, VID.keep);
    const smiles = front.filter(f => f.mouthW > w0 * VID.smile).sort((a, b) => b.mouthW - a.mouthW).slice(0, 4);

    const list = [base.measures];
    for (let i = 0; i < pool.length; i++) {
      if (onProgress(0.75 + 0.25 * i / pool.length) === false) throw new Error('ABORT');
      const c = await grab(v, pool[i].t, 1280);
      try { list.push(analyze(await detect(c), { source: c }).measures); } catch (e) { if (e.message !== 'NO_FACE') throw e; }
    }
    if (list.length < 2) throw new Error('VIDEO_NO_FRONT');
    const merged = mergeMeasures(list);

    // 视频比照片糊，纹路会偏浅，所以深浅以照片为主、和视频取平均；照片在笑时只用视频
    const own = base.measures;
    if (own.flat && !own.smiling && !merged.smiling) {
      const vids = mergeMeasures(list.slice(1)).flat;
      for (const k of Object.keys(FLAT_MIN)) merged.flat[k] = (own.flat[k] + vids[k]) / 2;
      merged.flat.upperNaso = own.flat.upperNaso;
    }

    // 转头后影子还在不在：和视频里自己的正脸比，不和照片比。左右两个方向分开算再平均，避免只拍了一边就下结论
    const verdict = {}, share = {}, ref = {}, rest = calm.length >= 2 ? calm : front;
    const dirs = [-1, 1].map(s => frames.filter(f => f.turn * s >= VID.turnLo && f.turn * s <= VID.turnHi));
    const turned = dirs.every(d => d.length >= 2) && dirs[0].length + dirs[1].length >= VID.minTurned;
    const on = flatOn(merged.flat, merged.smiling);
    for (const k of Object.keys(on)) {
      ref[k] = median(rest.map(f => (f.flat.L[k] + f.flat.R[k]) / 2));
      if (on[k] && ref[k] < FLAT_MIN[k] * 0.3) { verdict[k] = false; continue; } // 视频的正脸画面里根本没有
      if (!turned) continue;
      share[k] = mean(dirs.map(d => d.filter(f => f.flat[f.near][k] >= Math.max(ref[k] * VID.hold, FLAT_MIN[k] * 0.3)).length / d.length));
      verdict[k] = on[k] ? share[k] > VID.light : share[k] >= VID.real && ref[k] >= FLAT_MIN[k] * 0.9;
    }
    const apex = calm.length >= 2 && smiles.length >= 2 ? findApex(calm.slice().sort((a, b) => b.sharp - a.sharp).slice(0, 4), smiles) : null;

    const fixed = ['脸没有正对镜头', '有点低头', '有点抬头', '头有点歪', '脸拍得太小'];
    if (!merged.smiling) fixed.push('在笑，法令纹会变深');
    if (merged.hairline) fixed.push('看不到发际线', '刘海挡住了额头');
    return { merged, verdict, share, ref, turned, apex, smiled: smiles.length >= 2, fixed, front: list.length - 1, debug: { n, faces: frames.length, calm: calm.length, smiles: smiles.length, dirs: dirs.map(d => d.length), yaws: frames.map(f => Math.round(f.yaw)), list } };
  } finally { close(); }
}

// 告诉用户视频改变了什么
const NAMES = { tear: '泪沟', base: '鼻基底', naso: '法令纹', corner: '口角囊袋' };
export function videoNotes(before, after, vid) {
  const out = [], pick = f => Object.keys(NAMES).filter(f).map(k => NAMES[k]).join('、');
  const gone = k => before.on[k] && !after.on[k];
  const noFront = pick(k => gone(k) && vid.share[k] === undefined), noTurn = pick(k => gone(k) && vid.share[k] !== undefined);
  if (noFront) out.push([noFront, `视频的正脸画面里看不到，多半是拍照时的${before.measures.smiling ? '笑容' : '光线'}造成的，已经去掉`]);
  if (noTurn) out.push([noTurn, '转头时影子就没了，是侧面的光照出来的，已经去掉']);
  if (vid.turned) {
    const kept = pick(k => before.on[k] && after.on[k]), added = pick(k => !before.on[k] && after.on[k]);
    if (added) out.push([added, '照片里不明显，但转头时影子一直在，已经加上']);
    if (kept) out.push([kept, '转头时影子还在，确认要填']);
  } else out.push(['光线', '没拍到左右都转头，影子是不是光线照的还分不清']);
  out.push(['脸型', before.diagnosis.shape === after.diagnosis.shape ? `多看了 ${vid.front} 个正脸画面，结论没变` : `多看了 ${vid.front} 个正脸画面，从${before.diagnosis.shape}改成${after.diagnosis.shape}`]);
  out.push(vid.apex ? ['苹果肌', '按你笑起来鼓起的位置，重新定了腮红和提亮'] : ['苹果肌', vid.smiled ? '笑起来鼓起的幅度不够明显，腮红先按标准位置画' : '没看清笑容，腮红先按标准位置画']);
  return out;
}
