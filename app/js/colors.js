// 颜色推荐。冷暖和深浅由 skin.js 从照片估计，拿不准时给中性色。
// 色块是示意，不对应任何品牌色号。来源见 rules.md 的"颜色规则"。
const T = {
  contour: {
    neutral: ['中性灰棕', '#b89f8a', '#9c7f69', '#704f3c'],
    cool: ['偏冷的灰棕', '#b39c90', '#9b8073', '#6f5648'],
    warm: ['略暖的灰棕', '#bea083', '#a27e5e', '#74492f'],
    olive: ['不带红的灰棕', '#b1a085', '#94806a', '#67523d'],
  },
  matte: {
    neutral: ['米白', '#f7eadb', '#f1dcc4', '#e0ba92'],
    cool: ['粉白', '#f7e6e3', '#f2d9c8', '#e2b998'],
    warm: ['浅米杏', '#f8e6cd', '#f3d6b0', '#e3b27c'],
    olive: ['浅米黄', '#f3e8d0', '#ecd9b8', '#d6b284'],
  },
  shimmer: {
    neutral: ['浅香槟', '#f6e7d4', '#f0d9bd', '#dfb98f'],
    cool: ['冷香槟粉', '#f7e6e8', '#efd4d4', '#d9aea6'],
    warm: ['暖香槟', '#f8e6c8', '#f2d5a6', '#dfae72'],
    olive: ['浅香槟', '#f3e7cc', '#ead6ac', '#d2ae78'],
  },
  // 膨胀色：浅、亮、干净，让局部显饱满
  puff: {
    neutral: ['裸粉', '#f6c5bd', '#f0ac9f', '#d9826f'],
    cool: ['冷奶粉', '#f5c3d0', '#eaa5b9', '#cf7690'],
    warm: ['蜜桃杏', '#f9c9ae', '#f3ae8b', '#dd8058'],
    olive: ['肉粉', '#efc0b3', '#e2a393', '#c67a67'],
  },
  // 收缩色：深一点、灰一点，像皮肤自己的血色阴影
  shrink: {
    neutral: ['豆沙', '#d9a498', '#c78a7d', '#a3604f'],
    cool: ['灰玫瑰', '#d3a0a8', '#bb838f', '#965767'],
    warm: ['蜜桃奶茶', '#dea78a', '#cb8c6b', '#a65e3d'],
    olive: ['杏仁奶茶', '#d2a591', '#b98975', '#94604c'],
  },
};

const TONE = { neutral: '中性', cool: '偏冷', warm: '偏暖', olive: '橄榄调' };
const DEPTH = { fair: '偏白', mid: '自然', deep: '偏深' };

export function recommendColors(skin, f) {
  const di = { fair: 1, mid: 2, deep: 3 }[skin.depth];
  const pick = k => ({ name: T[k][skin.tone][0], hex: T[k][skin.tone][di] });
  const wide = f.short || f.wideJaw || f.cheekOut, slim = f.long && !wide;
  const puff = pick('puff'), shrink = pick('shrink');
  return {
    headline: `你的肤色：${DEPTH[skin.depth]}、${TONE[skin.tone]}`,
    // 照片光线偏色时，冷暖不下结论
    note: skin.cast ? `照片光线偏${skin.cast === 'yellow' ? '黄' : '蓝'}，冷暖看不准，先给你不挑人的中性色。` : '',
    items: [
      { key: 'contour', title: '修容', swatches: [pick('contour')], tip: skin.depth === 'fair' ? '比肤色深 1 号' : '比肤色深 2 号', avoid: '橘棕、水泥灰' },
      { key: 'matte', title: '哑光高光', swatches: [pick('matte')], tip: '比肤色浅 1 到 2 号', avoid: '纯白、带闪' },
      { key: 'blush', title: '腮红', swatches: wide ? [shrink, puff] : slim ? [puff] : [puff, shrink],
        tip: wide ? `${shrink.name}打底收脸，${puff.name}只点面中` : slim ? '浅而干净，让面中饱满' : `要饱满选${puff.name}，要氛围选${shrink.name}`,
        avoid: wide ? '大面积浅粉' : slim ? '又深又灰' : '荧光粉' },
      { key: 'shimmer', title: '细闪高光', swatches: [pick('shimmer')], tip: '可以不用，只点骨头高点', avoid: '大颗粒亮片' },
    ],
  };
}
