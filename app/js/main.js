const $ = (id) => document.getElementById(id);
const MAX_SIDE = 1280;
const layers = { matte: true, contour: true, highlight: true, blush: true, outline: true, labels: true };

let api = null, ready = null, state = null;

async function loadApi() {
  const [v, a, r] = await Promise.all([import('./vision.js'), import('./analyze.js'), import('./render.js')]);
  const vd = await import('./video.js');
  return { initVision: v.initVision, detect: v.detect, analyze: a.analyze, renderOverlay: r.renderOverlay, renderStep: r.renderStep, analyzeVideo: vd.analyzeVideo, videoNotes: vd.videoNotes };
}

function startInit() {
  const st = $('modelStatus');
  ready = (async () => {
    api = await loadApi();
    await api.initVision((t) => { st.textContent = t; });
    st.textContent = '模型已就绪';
  })();
  ready.catch((e) => { st.textContent = '模型加载失败：' + (e && e.message || e); });
}

async function loadCanvas(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    const url = URL.createObjectURL(file);
    try {
      bmp = await new Promise((res, rej) => {
        const im = new Image();
        im.onload = () => res(im); im.onerror = () => rej(new Error('图片无法读取，请换一张'));
        im.src = url;
      });
    } finally { setTimeout(() => URL.revokeObjectURL(url), 5000); }
  }
  const sw = bmp.width || bmp.naturalWidth, sh = bmp.height || bmp.naturalHeight;
  const k = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.round(sw * k); c.height = Math.round(sh * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return c;
}

function showError(msg) { const e = $('error'); e.textContent = msg; e.hidden = !msg; }
function loading(on, text) { $('loading').hidden = !on; if (text) $('loadingText').textContent = text; }

function redraw() {
  if (!state) return;
  api.renderOverlay($('out'), state.src, state.det, state.result, { ...layers });
}

function el(tag, cls, ...kids) { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids.filter((x) => x != null && x !== '')); return e; }
function swatch(hex) { const i = el('span', 'sw'); i.style.background = hex; return i; }

function renderResult(r) {
  const w = r.warnings || [];
  $('warnings').hidden = !w.length;
  $('warnings').textContent = w.length ? `照片${w.length > 1 ? '有几处' : ''}影响判断：${w.join('、')}。重拍会更准${state.video ? '' : '，也可以在下面加一段视频'}。` : '';

  const dg = r.diagnosis;
  $('shape').textContent = dg.shape;
  $('focus').textContent = dg.focus;
  $('diag').replaceChildren(...dg.groups.flatMap((g) => [el('h3', '', g.t),
    el('ul', 'issues', ...g.items.map((x) => el('li', x.todo ? '' : 'ok', el('b', '', x.t), el('span', '', x.d))))]));
  $('diff').replaceChildren(...dg.diff.map((x) => el('div', 'cmp',
    el('p', 'no', x.common), el('p', 'yes', x.you), el('p', 'why', x.why))));

  const c = r.colors;
  $('tone').textContent = c.headline;
  $('toneNote').textContent = c.note; $('toneNote').hidden = !c.note;
  $('colors').replaceChildren(...c.items.map((x) => el('div', 'color',
    el('div', 'sws', ...x.swatches.map((s) => swatch(s.hex))),
    el('p', 'kind', x.title), el('p', 'cname', x.swatches.map((s) => s.name).join(' + ')),
    el('p', 'ctip', x.tip), el('p', 'avoid', '避开 ' + x.avoid))));

  const box = $('advice'); box.replaceChildren();
  let phase = null, n = 0;
  r.advice.forEach((it) => {
    if (it.phase !== phase) { phase = it.phase; n++; box.append(el('h3', 'phase', el('b', '', `${n}. ${phase.t}`), el('span', '', phase.d))); }
    const cv = document.createElement('canvas'); cv.width = cv.height = 320; cv.setAttribute('aria-hidden', 'true');
    api.renderStep(cv, state.src, r, it.num);
    const why = el('details', 'more', el('summary', '', '为什么'), el('p', '', it.why));
    box.append(el('article', 'step', el('div', 'thumb', cv),
      el('div', 'body', el('div', 'st', el('span', 'num', String(it.num)), el('b', '', it.title), el('span', 'use', swatch(it.color), it.use)),
        el('p', 'where', it.where), el('p', 'how', it.how), why)));
  });
}

function showTab(name, scroll) {
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== 'tab-' + name; });
  // 切换后从这一页的开头看起
  if (scroll) { const y = $('tabsTop').offsetTop; if (window.scrollY > y) window.scrollTo({ top: y }); }
}
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showTab(b.dataset.tab, true); });

const VIDEO_ERR = {
  VIDEO_FORMAT: '这个视频打不开，用手机自带相机重新拍一段试试。',
  VIDEO_NO_FACE: '视频里很多画面看不清脸，靠近一点、光线亮一点再拍。',
  VIDEO_NO_FRONT: '视频里没有正对镜头的画面，开头先正脸停 2 秒。',
};

async function handleVideo(file) {
  const mine = state; if (!mine) return;
  const done = (err) => { $('videoRun').hidden = true; $('videoPick').hidden = false; $('videoErr').textContent = err || ''; $('videoErr').hidden = !err; };
  done(); $('videoPick').hidden = true; $('videoRun').hidden = false;
  const show = (p) => { $('videoBar').style.width = Math.round(p * 100) + '%'; $('videoText').textContent = `正在看视频 ${Math.round(p * 100)}%`; };
  show(0);
  try {
    const video = await api.analyzeVideo(file, mine.photo, (p) => { if (state !== mine) return false; show(p); return true; });
    if (state !== mine) return;
    mine.video = video;
    mine.result = api.analyze(mine.det, { source: mine.src, video });
    renderResult(mine.result); redraw();
    $('videoNotes').replaceChildren(...api.videoNotes(mine.photo, mine.result, video).map(([t, d]) => el('li', '', el('b', '', t), el('span', '', d))));
    $('videoDone').hidden = false; $('saveBox').hidden = true;
    $('videoTitle').textContent = '换一段视频';
    done();
    $('result').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    if (state === mine) done(VIDEO_ERR[e && e.message] || '出错了：' + (e && e.message || e));
  }
}

$('video').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (f) handleVideo(f);
});

function resetVideo() {
  $('videoDone').hidden = true; $('videoRun').hidden = true; $('videoErr').hidden = true; $('videoPick').hidden = false;
  $('videoTitle').textContent = '加一段视频，判断更准';
}

async function handleFile(file) {
  showError(''); $('result').hidden = true; $('saveBox').hidden = true;
  $('pick').hidden = true; $('guide').hidden = true;
  loading(true, '正在读取照片…');
  try {
    const src = await loadCanvas(file);
    if (!api || ready) { loading(true, '模型加载中，请稍候…'); await ready; }
    loading(true, '正在识别脸部…');
    const det = await api.detect(src);
    const result = api.analyze(det, { source: src });
    state = { src, det, result, photo: result, video: null }; resetVideo(); window.__contour = state;
    renderResult(result); showTab('diff');
    $('result').hidden = false;
    redraw();
    loading(false); // 先收起加载动画再滚动，否则会滚过头
    $('result').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    showError(e && e.message === 'NO_FACE' ? '没有识别到正脸，请按指引重拍' : '出错了：' + (e && e.message || e));
    $('pick').hidden = false; $('guide').hidden = false;
  } finally { loading(false); }
}

$('file').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (f) handleFile(f);
});

$('chips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip'); if (!b) return;
  const k = b.dataset.layer; layers[k] = !layers[k];
  b.classList.toggle('on', layers[k]);
  redraw();
});

$('save').addEventListener('click', () => {
  $('out').toBlob((blob) => {
    if (!blob) return showError('生成图片失败');
    const url = URL.createObjectURL(blob);
    $('saveImg').src = url; $('dl').href = url;
    $('saveBox').hidden = false;
    $('saveBox').scrollIntoView({ behavior: 'smooth' });
  }, 'image/png');
});

$('again').addEventListener('click', () => {
  state = null; showError('');
  $('result').hidden = true; $('saveBox').hidden = true;
  $('pick').hidden = false; $('guide').hidden = false;
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

startInit();
