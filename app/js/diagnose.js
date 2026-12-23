// 面部诊断：只给结论，不给数字（数字在 analyze 的 metrics 里，调试用）。
// 每条都要有对应的测量结果，没有量到就不写。只描述位置和明暗，不评价好不好看。
function shapeName(f) {
  if (f.long) return f.wideJaw ? '长方形脸' : '长形脸';
  if (f.short) return f.wideJaw ? '方圆脸' : '圆脸';
  if (f.wideJaw) return '方形脸';
  if (f.cheekOut) return '菱形脸';
  if (f.wideForehead) return '心形脸';
  return '鹅蛋脸';
}

const join = a => a.length > 1 ? a.slice(0, -1).join('、') + '和' + a[a.length - 1] : a[0];

export function diagnose({ f, flat, on, skin, outer }) {
  const flatNames = [['tear', '泪沟'], ['base', '鼻基底'], ['naso', '法令纹'], ['corner', '嘴角']].filter(([k]) => on[k]).map(x => x[1]);

  // 一句话重点
  let focus;
  if (flatNames.length && outer.length) focus = `先填平${join(flatNames)}，再收一收${join(outer)}。其他地方尽量留空。`;
  else if (flatNames.length) focus = `重点是填平${join(flatNames)}。轮廓已经很顺，不用大修。`;
  else if (outer.length) focus = `面中很平整，只要收一收${join(outer)}。`;
  else focus = '轮廓和面中都很平整，底妆干净，加点腮红就够了。';

  // 每条写"看到什么 + 会带来什么影响"。todo 为真的是要处理的，其余是不用动的地方
  const shape = [], flatItems = [];
  const S = (todo, t, d) => shape.push({ todo, t, d });
  if (f.long) S(true, '脸长', '脸偏长，要避开所有竖向拉长的画法');
  else if (f.short) S(true, '脸长', '脸偏短，需要一点纵向的亮面和斜向的线条');
  else S(false, '脸长', '长宽匀称，不用刻意拉长或缩短');
  if (f.midLong) S(true, '中庭', '面中偏长，视觉重心要往上提');
  else S(false, '中庭', f.midShort ? '面中偏短，看着紧凑，不用再往短了画' : '面中长度适中，鼻梁和腮红按正常位置画');
  if (f.longPhiltrum) S(true, '人中', '人中占比偏长，下巴会显短');
  if (f.wideJaw) S(true, '下颌', '下颌比理想轮廓宽，下半张脸会显宽');
  else if (outer.includes('下颌')) S(true, '下颌', '下颌略宽一点，边缘轻轻收一下就够');
  else S(false, '下颌', '下半张脸收得自然，不用修');
  if (f.cheekOut) S(true, '颧骨', '最宽点太靠外，脸显宽，太阳穴也会显得更凹');
  if (f.templeHollow) S(true, '太阳穴', '往里凹，额头到颧骨的线条在这里断了一下');
  if (f.wideForehead) S(true, '额头', '额头两角偏宽，上半张脸会显得重');
  if (f.wideEyes) S(true, '眼距', '两眼间距偏宽，面中会显得开阔');
  if (f.asym) S(false, '对称', `左右不完全对称，照片${f.asym === 'L' ? '左' : '右'}侧稍宽，这很常见`);
  shape.sort((a, b) => b.todo - a.todo);

  const P = (t, d) => flatItems.push({ todo: true, t, d });
  if (on.tear) P('泪沟', '眼下到面中有一道暗影，会显累，面中也显得不饱满');
  if (on.base) P('鼻基底', '鼻翼两侧往里凹，面中显得扁' + (on.naso && flat.upperNaso ? '。你的法令纹上段更深，很可能就是这里凹进去带出来的，先填这里' : ''));
  if (on.naso) P('法令纹', '人人都有，你的影子偏深一点。要处理的只是纹里那道影子');
  if (on.corner) P('口角囊袋', '嘴角外下方有一小块鼓起，下面带出一道影子，看着像嘴角往下');
  if (!flatItems.length) flatItems.push({ todo: false, t: '整体', d: '面中和嘴周都比较平整，不用特意遮' });

  const diff = [];
  const add = (common, you, why) => diff.push({ common, you, why });
  if (flatNames.length) add('先修容，再扫亮片高光', `先用哑光填平${join(flatNames)}`, '影子还在就修容，只会更脏');
  if (outer.length) add('沿着脸修一整圈', `只收${join(outer)}`, f.long ? '上下压一点显脸短，别处再压会显脏' : '别处没有超出，再压会显脏');
  else add('沿着脸修一整圈', '外轮廓不用修', '你的轮廓已经很顺');
  if (f.templeHollow) add('太阳穴也扫修容', '太阳穴反过来提亮', '这里本来就凹，再压更凹');
  if (f.cheekOut) add('重点修颧骨下面', '压颧骨外侧，下面只带余粉', '只压下面，颧骨会更突出');
  else if (f.skipCheek) add('颧骨下扫阴影', '颧骨下不用扫', '脸颊再压暗，会更显瘦长');
  else if (f.short) add('颧骨下平着扫', '往嘴角方向斜着扫', '斜线能把脸拉长');
  if (f.midLong) add('整条鼻梁打亮', '只亮山根一小段', '长亮线会让面中更长');
  else if (f.long) add('整条鼻梁打亮', '只亮鼻梁中间一小段', '长亮线会让脸更长');
  if (on.naso) add('整条法令纹涂亮', '只填最深的一小段', '整条涂亮，纹路更明显，还卡粉');
  if (on.corner) add('嘴角整块提亮', '只亮影子，不亮鼓起处', '鼓起的地方提亮会更鼓');
  if (f.long) add('腮红斜着往上扫', '横着扫', '横向的颜色能截短长脸');
  else if (f.wideJaw || f.short) add('浅粉腮红画圆圈', '灰一点的颜色，斜着扫', '浅色圆形更显脸宽');
  else if (f.cheekOut) add('腮红扫在颧骨最高点', '往内、往下放', '落在最高点会更突出');
  if (f.longPhiltrum) add('照着原唇线画', '上唇往外画一点点', '人中的留白会变短');

  return { shape: shapeName(f), focus, groups: [{ t: '脸型比例', items: shape }, { t: '面部平整度', items: flatItems }], diff };
}
