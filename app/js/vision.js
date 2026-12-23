// 识别层：在浏览器本地跑 MediaPipe，拿到 478 个面部关键点和人脸皮肤分割。
// 照片不出手机，所有模型文件都从本站加载（国内能打开）。
import { FilesetResolver, FaceLandmarker, ImageSegmenter } from '../vendor/vision_bundle.mjs';

const BASE = new URL('..', import.meta.url).href; // app/ 目录
let landmarker = null;
let segmenter = null;
let labels = null;
let loading = null;

export function initVision(onProgress = () => {}) {
  if (loading) return loading;
  loading = (async () => {
    onProgress('正在加载识别引擎…');
    const fileset = await FilesetResolver.forVisionTasks(BASE + 'vendor');
    onProgress('正在加载面部关键点模型…');
    landmarker = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: BASE + 'models/face_landmarker.task', delegate: 'CPU' },
      runningMode: 'IMAGE',
      numFaces: 1,
      outputFacialTransformationMatrixes: true,
    });
    onProgress('正在加载脸部轮廓模型…');
    segmenter = await ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: BASE + 'models/selfie_multiclass.tflite', delegate: 'CPU' },
      runningMode: 'IMAGE',
      outputCategoryMask: true,
      outputConfidenceMasks: false,
    });
    labels = segmenter.getLabels();
    onProgress('模型已就绪');
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

// 分割模型的类别：0 背景 1 头发 2 身体皮肤 3 脸部皮肤 4 衣服 5 其他（眼镜、饰品）
export const SEG = { BG: 0, HAIR: 1, BODY: 2, FACE: 3, CLOTHES: 4, OTHER: 5 };

// 只要关键点，不做分割，给视频逐帧用；没有脸时返回 null
export function findFace(source) {
  const W = source.width, H = source.height;
  const r = landmarker.detect(source);
  if (!r.faceLandmarks || !r.faceLandmarks.length) return null;
  const landmarks = r.faceLandmarks[0].map(p => ({ x: p.x * W, y: p.y * H, z: p.z * W }));
  const matrix = r.facialTransformationMatrixes && r.facialTransformationMatrixes[0]
    ? Array.from(r.facialTransformationMatrixes[0].data) : null;
  return { landmarks, matrix };
}

export async function detect(source) {
  await initVision();
  const W = source.width, H = source.height;
  const face = findFace(source);
  if (!face) throw new Error('NO_FACE');
  const { landmarks, matrix } = face;

  // 分割：裁出脸周围的区域再分割，比整图分割精细得多（模型输入只有 256×256）
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of landmarks) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const side = Math.max(maxX - minX, maxY - minY) * 1.7;
  const x0 = Math.max(0, Math.round(cx - side / 2));
  const y0 = Math.max(0, Math.round(cy - side / 2 - side * 0.05));
  const x1 = Math.min(W, Math.round(cx + side / 2));
  const y1 = Math.min(H, Math.round(cy + side / 2 - side * 0.05));
  const crop = document.createElement('canvas');
  crop.width = x1 - x0; crop.height = y1 - y0;
  crop.getContext('2d').drawImage(source, x0, y0, crop.width, crop.height, 0, 0, crop.width, crop.height);

  let mask = null;
  try {
    const s = segmenter.segment(crop);
    if (s.categoryMask) {
      const cm = s.categoryMask;
      mask = {
        data: cm.getAsUint8Array().slice(),
        w: cm.width, h: cm.height,
        x0, y0, sx: crop.width / cm.width, sy: crop.height / cm.height,
      };
      cm.close();
    }
    if (s.close) s.close();
  } catch (e) {
    console.warn('segment failed', e);
  }

  return { width: W, height: H, landmarks, matrix, mask, labels };
}

// 给分析层用：查某个图像像素点的分割类别
export function maskAt(mask, X, Y) {
  if (!mask) return -1;
  const mx = Math.floor((X - mask.x0) / mask.sx);
  const my = Math.floor((Y - mask.y0) / mask.sy);
  if (mx < 0 || my < 0 || mx >= mask.w || my >= mask.h) return SEG.BG;
  return mask.data[my * mask.w + mx];
}
