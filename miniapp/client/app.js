// @ts-check
import { getDocument, GlobalWorkerOptions, TextLayer } from '/assets/vendor/pdfjs/pdf.min.mjs';

GlobalWorkerOptions.workerSrc = '/assets/vendor/pdfjs/pdf.worker.min.mjs';

const $ = (id) => document.getElementById(id);
const VIEW_KEY = 'paper-reader:view';
const LAST_KEY = 'paper-reader:lastArticle';

const S = {
  settings: { defaultModel: '', modelSource: 'mcode' },
  models: [],
  articles: [],
  current: null,
  pdf: null,
  loadingTask: null,
  pageCount: 0,
  pageNum: 1,
  zoom: 1,
  zoomAnchor: null,
  fitScale: 1,
  renderToken: 0,
  renderTask: null,
  pageCache: new Map(),
  pageParagraphs: [],
  pageText: '',
  pageData: null,
  recordSeq: 0,
  translating: false,
  chat: [],
  chatSending: false,
  quote: '',
  selection: { text: '', rect: null },
  selSeq: 0,
  memory: null,
  memoryTimer: null,
  panelTab: 'chat',
  sideOpen: true,
  panelOpen: true,
};

let openToken = 0;
let toastTimer = null;
let zoomWheelTimer = 0;
let zoomWheelPending = null;

/* ------------------------------ 基础工具 ------------------------------ */

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try { data = await res.json(); } catch { data = null; }
  }
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || ('请求失败（' + res.status + '）');
    const err = new Error(msg);
    err.status = res.status;
    err.code = (data && data.error && data.error.code) || 'HTTP';
    throw err;
  }
  return data;
}

function showToast(msg, opts = {}) {
  const el = $('toast');
  if (!el) return;
  el.textContent = String(msg || '');
  el.classList.toggle('is-error', Boolean(opts.error));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, opts.ms || 2800);
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
  if (d.toDateString() === now.toDateString()) return hm;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
}

function modelKeyLabel(key) {
  if (!key) return '默认模型';
  const hit = S.models.find((m) => m.key === key);
  return hit ? hit.label : key;
}

function defaultModelKey() {
  const keys = S.models.map((m) => m.key);
  if (S.settings.defaultModel && keys.includes(S.settings.defaultModel)) return S.settings.defaultModel;
  return (S.models[0] && S.models[0].key) || S.settings.defaultModel || '';
}

function usableModelKey() {
  const stored = (S.current && S.current.model) || '';
  if (!stored) return '';
  // 目录加载成功后，旧版本留下的模型名（不在 MCode 目录里）视为未选择，回退默认模型
  if (S.models.length && !S.models.some((m) => m.key === stored)) return '';
  return stored;
}

function currentModel() {
  const key = usableModelKey() || defaultModelKey();
  return key ? modelKeyLabel(key) : 'MCode';
}

function initTheme() {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const apply = () => document.documentElement.setAttribute('data-theme', mq.matches ? 'dark' : 'light');
  apply();
  if (mq.addEventListener) mq.addEventListener('change', apply);
  else if (mq.addListener) mq.addListener(apply);
}

/* ------------------------------ 视图状态存储 ------------------------------ */

function saveView() {
  try {
    const prev = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}') || {};
    localStorage.setItem(VIEW_KEY, JSON.stringify({
      ...prev,
      tab: S.panelTab,
      zoom: S.zoom,
      showSrc: Boolean($('show-src') && $('show-src').checked),
    }));
  } catch { /* ignore */ }
}

function restoreView() {
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}') || {};
    if (typeof v.zoom === 'number' && v.zoom >= 0.5 && v.zoom <= 3) S.zoom = v.zoom;
    if (typeof v.showSrc === 'boolean' && $('show-src')) $('show-src').checked = v.showSrc;
    if (['chat', 'page', 'memory'].includes(v.tab)) S.panelTab = v.tab;
  } catch { /* ignore */ }
}

/* ------------------------------ 面板与布局 ------------------------------ */

function setSideOpen(open) {
  S.sideOpen = Boolean(open);
  $('app').classList.toggle('side-open', S.sideOpen);
  $('btn-side').setAttribute('aria-expanded', S.sideOpen ? 'true' : 'false');
}

function setPanelOpen(open) {
  S.panelOpen = Boolean(open);
  $('app').classList.toggle('panel-open', S.panelOpen);
  $('btn-panel').setAttribute('aria-expanded', S.panelOpen ? 'true' : 'false');
}

function ensurePanel(tab) {
  setPanelOpen(true);
  if (tab) switchTab(tab);
}

function switchTab(tab) {
  if (!['chat', 'page', 'memory'].includes(tab)) tab = 'chat';
  S.panelTab = tab;
  const tabs = document.querySelectorAll('.panel-tab');
  for (const btn of tabs) {
    const active = btn.getAttribute('data-tab') === tab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  $('panel-chat').hidden = tab !== 'chat';
  $('panel-page').hidden = tab !== 'page';
  $('panel-memory').hidden = tab !== 'memory';
  if (tab === 'memory') loadMemory();
  if (tab === 'chat') {
    const list = $('chat-list');
    list.scrollTop = list.scrollHeight;
  }
  saveView();
}

/* ------------------------------ 设置与模型 ------------------------------ */

async function reloadSettings() {
  try {
    S.settings = await api('/api/settings');
  } catch (err) {
    showToast('无法读取设置：' + (err && err.message ? err.message : err), { error: true });
  }
  renderKeyStatus();
  renderModelSelect();
}

function renderKeyStatus() {
  const el = $('key-status');
  if (!el) return;
  el.classList.remove('is-warn');
  el.textContent = 'AI 来自 MCode';
  el.title = '翻译与对话由 MiniMax Code 的 Agent 提供，无需 API Key';
}

async function loadModels(force = false) {
  try {
    const data = await api('/api/models' + (force ? '?refresh=1' : ''));
    if (data && Array.isArray(data.models)) S.models = data.models;
  } catch { /* 保留旧列表 */ }
  renderModelSelect();
}

function renderModelSelect() {
  const sel = $('model-select');
  if (!sel) return;
  const models = S.models.slice();
  const fallback = defaultModelKey();
  const stored = usableModelKey();
  const chosen = stored || fallback;
  if (chosen && !models.some((m) => m.key === chosen)) models.unshift({ key: chosen, label: modelKeyLabel(chosen) });
  sel.replaceChildren();
  if (!models.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '默认模型';
    sel.append(o);
  } else {
    for (const m of models) {
      const o = document.createElement('option');
      o.value = m.key;
      o.textContent = m.label || m.key;
      sel.append(o);
    }
  }
  sel.value = chosen;
  sel.disabled = !S.current;
  sel.title = S.current ? '切换本文献使用的模型' : '打开文献后可选择模型';
}

async function onModelChange() {
  if (!S.current) return;
  const picked = $('model-select').value;
  const defaultKey = defaultModelKey();
  const model = picked === defaultKey ? '' : picked;
  const prev = usableModelKey();
  if (model === prev) return;
  S.current.model = model;
  renderModelSelect();
  try {
    await api('/api/articles/' + encodeURIComponent(S.current.id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
    });
    showToast('本文献已切换模型：' + (model ? modelKeyLabel(model) : '默认（' + modelKeyLabel(defaultKey) + '）'));
  } catch (err) {
    S.current.model = prev;
    renderModelSelect();
    showToast(err.message || '切换模型失败', { error: true });
  }
}

function openSettings() {
  const dlg = $('settings-dialog');
  const setSel = $('set-model');
  setSel.replaceChildren();
  if (!S.models.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '默认模型';
    setSel.append(o);
  } else {
    for (const m of S.models) {
      const o = document.createElement('option');
      o.value = m.key;
      o.textContent = m.label || m.key;
      setSel.append(o);
    }
    setSel.value = defaultModelKey();
  }
  if (!dlg.open) dlg.showModal();
}

async function saveSettings() {
  const defaultModel = $('set-model').value;
  const btn = $('set-save');
  btn.disabled = true;
  try {
    const updated = await api('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaultModel }),
    });
    S.settings = updated;
    await loadModels(true);
    renderKeyStatus();
    renderModelSelect();
    $('settings-dialog').close();
    showToast('设置已保存');
  } catch (err) {
    showToast(err.message || '保存失败', { error: true });
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------ 文献库 ------------------------------ */

async function loadArticles() {
  try {
    const data = await api('/api/articles');
    S.articles = data && Array.isArray(data.articles) ? data.articles : [];
  } catch (err) {
    S.articles = [];
    showToast('无法读取文献库：' + (err && err.message ? err.message : err), { error: true });
  }
  renderLibrary();
}

function renderLibrary() {
  const list = $('article-list');
  const empty = $('library-empty');
  if (!list || !empty) return;
  if (!S.articles.length) {
    empty.hidden = false;
    empty.textContent = '还没有文献。点「导入 PDF」开始。';
    list.replaceChildren();
    return;
  }
  empty.hidden = true;
  list.replaceChildren();
  const items = S.articles.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  for (const a of items) {
    const active = Boolean(S.current && S.current.id === a.id);
    const li = document.createElement('li');
    li.className = 'article-row' + (active ? ' is-active' : '');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'article-item';
    if (active) btn.setAttribute('aria-current', 'true');
    const title = document.createElement('span');
    title.className = 'article-title';
    title.textContent = a.title || a.fileName || '未命名文献';
    const meta = document.createElement('span');
    meta.className = 'article-meta';
    meta.textContent = (a.pageCount ? a.pageCount + ' 页 · ' : '') + formatTime(a.addedAt);
    btn.append(title, meta);
    btn.addEventListener('click', () => {
      openArticle(a.id);
      if (window.innerWidth < 1024) setSideOpen(false);
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn btn-ghost btn-xs article-del';
    del.textContent = '×';
    del.title = '删除文献';
    del.setAttribute('aria-label', '删除 ' + (a.title || '文献'));
    let armed = false;
    let timer = null;
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!armed) {
        armed = true;
        del.classList.add('confirming');
        del.textContent = '确认';
        del.title = '再点一次删除';
        timer = setTimeout(() => {
          if (!del.isConnected) return;
          armed = false;
          del.classList.remove('confirming');
          del.textContent = '×';
          del.title = '删除文献';
        }, 3000);
        return;
      }
      clearTimeout(timer);
      deleteArticle(a.id);
    });

    li.append(btn, del);
    list.append(li);
  }
}

async function deleteArticle(id) {
  try {
    await api('/api/articles/' + encodeURIComponent(id), { method: 'DELETE' });
    const wasCurrent = Boolean(S.current && S.current.id === id);
    S.articles = S.articles.filter((a) => a.id !== id);
    if (wasCurrent) {
      openToken += 1;
      closeArticleView();
    }
    renderLibrary();
    showToast('已删除文献');
    if (wasCurrent) {
      if (S.articles.length) {
        const next = S.articles.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))[0];
        await openArticle(next.id);
      } else {
        showEmptyState();
      }
    }
  } catch (err) {
    showToast(err.message || '删除失败', { error: true });
  }
}

async function handleFile(file) {
  if (!file) return;
  const name = file.name || 'paper.pdf';
  if (!/\.pdf$/i.test(name) && file.type !== 'application/pdf') {
    showToast('只能导入 PDF 文件', { error: true });
    return;
  }
  if (file.size > 90 * 1024 * 1024) {
    showToast('文件太大（上限 90MB）', { error: true });
    return;
  }
  setLoading(true, '正在导入 PDF…');
  try {
    const buf = await file.arrayBuffer();
    const head = new Uint8Array(buf, 0, Math.min(5, buf.byteLength));
    let magic = '';
    for (let i = 0; i < head.length; i += 1) magic += String.fromCharCode(head[i]);
    if (magic !== '%PDF-') throw new Error('文件不是有效的 PDF');
    let numPages = 0;
    let task = null;
    try {
      task = getDocument({ data: new Uint8Array(buf.slice(0)) });
      const doc = await task.promise;
      numPages = doc.numPages;
    } catch {
      throw new Error('PDF 解析失败，可能已损坏或加密');
    } finally {
      if (task) { try { await task.destroy(); } catch { /* ignore */ } }
    }
    const res = await api('/api/articles?name=' + encodeURIComponent(name) + '&pages=' + numPages, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf' },
      body: buf,
    });
    if (res && res.article) S.articles.push(res.article);
    renderLibrary();
    showToast('已导入：' + (res && res.article ? res.article.title : name));
    if (res && res.article) await openArticle(res.article.id);
  } catch (err) {
    setLoading(false);
    showToast((err && err.message) || '导入失败', { error: true });
  }
}

/* ------------------------------ 打开文献与渲染 ------------------------------ */

function setLoading(show, text) {
  const el = $('loading');
  if (!el) return;
  el.hidden = !show;
  if (text) el.textContent = text;
}

function renderDocHeader() {
  const el = $('doc-title');
  if (!el) return;
  el.textContent = S.current ? (S.current.title || '未命名文献') : '未打开文献';
  el.title = S.current ? (S.current.title || '') : '';
}

function updateZoomLabel() {
  const el = $('zoom-label');
  if (el) el.textContent = Math.round(S.zoom * 100) + '%';
}

function updatePagerButtons() {
  const has = Boolean(S.pdf);
  $('btn-prev').disabled = !has || S.pageNum <= 1;
  $('btn-next').disabled = !has || S.pageNum >= S.pageCount;
  $('page-input').disabled = !has;
  $('page-total').textContent = String(S.pageCount || 0);
  $('btn-zoom-out').disabled = !has || S.zoom <= 0.5;
  $('btn-zoom-in').disabled = !has || S.zoom >= 3;
  updateZoomLabel();
}

function updateToolbarState() {
  const has = Boolean(S.pdf && S.current);
  $('btn-translate-page').disabled = !has || S.translating;
  $('model-select').disabled = !has;
  updatePagerButtons();
  renderPagePanel();
}

function showEmptyState() {
  $('viewer').hidden = true;
  $('empty-state').hidden = false;
  $('doc-title').textContent = '未打开文献';
  $('page-total').textContent = '0';
  $('page-input').value = '1';
  $('page-input').removeAttribute('max');
  $('btn-prev').disabled = true;
  $('btn-next').disabled = true;
  $('page-input').disabled = true;
  $('btn-translate-page').disabled = true;
  $('btn-zoom-in').disabled = true;
  $('btn-zoom-out').disabled = true;
  $('model-select').disabled = true;
}

function clearCanvas() {
  const canvas = $('pdf-canvas');
  try {
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  } catch { /* ignore */ }
  canvas.width = 0;
  canvas.height = 0;
  canvas.style.width = '0px';
  canvas.style.height = '0px';
  $('text-layer').replaceChildren();
}

function closeArticleView() {
  S.pdf = null;
  S.current = null;
  S.chat = [];
  S.chatSending = false;
  S.pageData = null;
  S.pageParagraphs = [];
  S.pageText = '';
  S.pageCache = new Map();
  S.pageCount = 0;
  S.pageNum = 1;
  S.quote = '';
  S.renderToken += 1;
  S.recordSeq += 1;
  if (S.loadingTask) {
    try { S.loadingTask.destroy(); } catch { /* ignore */ }
    S.loadingTask = null;
  }
  if (S.renderTask) {
    try { S.renderTask.cancel(); } catch { /* ignore */ }
    S.renderTask = null;
  }
  clearCanvas();
  setLoading(false);
  renderQuoteChip();
  showEmptyState();
  renderDocHeader();
  renderModelSelect();
  renderChat();
  renderPagePanel();
  renderLibrary();
}

async function openArticle(id) {
  const article = S.articles.find((a) => a.id === id);
  if (!article) return;
  if (S.current && S.current.id === id && S.pdf) {
    renderLibrary();
    return;
  }
  const token = ++openToken;
  hideSelToolbar();
  closePopover();
  S.current = article;
  S.chat = [];
  S.chatSending = false;
  S.pageData = null;
  S.pageCache = new Map();
  S.pageParagraphs = [];
  S.pageText = '';
  S.quote = '';
  S.renderToken += 1;
  S.recordSeq += 1;
  if (S.renderTask) {
    try { S.renderTask.cancel(); } catch { /* ignore */ }
    S.renderTask = null;
  }
  try { localStorage.setItem(LAST_KEY, id); } catch { /* ignore */ }

  renderLibrary();
  renderDocHeader();
  renderModelSelect();
  renderQuoteChip();
  renderChat();
  renderPagePanel();
  setLoading(true, '正在加载 PDF…');

  try {
    const res = await fetch('/api/articles/' + encodeURIComponent(id) + '/file', { cache: 'no-store' });
    if (!res.ok) throw new Error('无法读取 PDF 文件');
    const buf = await res.arrayBuffer();
    if (token !== openToken) return;

    if (S.loadingTask) { try { await S.loadingTask.destroy(); } catch { /* ignore */ } S.loadingTask = null; }
    if (S.pdf) { try { await S.pdf.destroy(); } catch { /* ignore */ } S.pdf = null; }

    const task = getDocument({ data: new Uint8Array(buf) });
    S.loadingTask = task;
    const pdf = await task.promise;
    if (token !== openToken) {
      try { await task.destroy(); } catch { /* ignore */ }
      return;
    }
    S.pdf = pdf;
    S.pageCount = pdf.numPages;
    S.pageNum = Math.max(1, Math.min(article.lastPage || 1, pdf.numPages));

    $('empty-state').hidden = true;
    $('viewer').hidden = false;
    $('page-input').max = String(S.pageCount);
    $('page-input').value = String(S.pageNum);
    $('page-total').textContent = String(S.pageCount);
    setLoading(false);
    updateToolbarState();

    if (article.pageCount !== pdf.numPages) {
      article.pageCount = pdf.numPages;
      renderLibrary();
      api('/api/articles/' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pageCount: pdf.numPages }),
      }).catch(() => {});
    }

    await Promise.all([renderPage(), loadChat()]);
  } catch (err) {
    if (token !== openToken) return;
    setLoading(false);
    showToast('打开失败：' + ((err && err.message) || err), { error: true });
    closeArticleView();
  }
}

async function loadChat() {
  if (!S.current) {
    S.chat = [];
    renderChat();
    return;
  }
  const id = S.current.id;
  try {
    const data = await api('/api/articles/' + encodeURIComponent(id) + '/chat');
    if (S.current && S.current.id === id) {
      S.chat = data && Array.isArray(data.messages) ? data.messages : [];
      S.chatSending = false;
      renderChat();
    }
  } catch {
    if (S.current && S.current.id === id) {
      S.chat = [];
      renderChat();
    }
  }
}

async function renderPage() {
  if (!S.pdf || !S.current) return;
  const articleId = S.current.id;
  const pageNum = S.pageNum;
  const token = ++S.renderToken;
  const zoomAnchor = S.zoomAnchor;
  S.zoomAnchor = null;
  if (S.renderTask) {
    try { S.renderTask.cancel(); } catch { /* ignore */ }
    S.renderTask = null;
  }
  hideSelToolbar();
  closePopover();
  setLoading(true, '正在渲染页面…');

  try {
    const page = await S.pdf.getPage(pageNum);
    if (token !== S.renderToken) return;

    const wrap = $('viewer-wrap');
    const availW = Math.max(240, wrap.clientWidth - 48);
    const vp1 = page.getViewport({ scale: 1 });
    const fit = availW / vp1.width;
    S.fitScale = fit;
    const scale = fit * S.zoom;
    const viewport = page.getViewport({ scale });
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    const canvas = $('pdf-canvas');
    const cssW = Math.max(1, Math.floor(viewport.width));
    const cssH = Math.max(1, Math.floor(viewport.height));
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    const ctx = canvas.getContext('2d', { alpha: false });
    const task = page.render({
      canvasContext: ctx,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    });
    S.renderTask = task;
    await task.promise;
    if (token !== S.renderToken) return;
    S.renderTask = null;

    let cached = S.pageCache.get(pageNum);
    if (!cached) {
      const textContent = await page.getTextContent();
      if (token !== S.renderToken) return;
      const paras = extractParagraphs(textContent, vp1.width);
      cached = { textContent, paragraphs: paras, text: paras.join('\n\n') };
      S.pageCache.set(pageNum, cached);
    }
    S.pageParagraphs = cached.paragraphs;
    S.pageText = cached.text.slice(0, 8000);

    const tlDiv = $('text-layer');
    tlDiv.replaceChildren();
    tlDiv.style.setProperty('--total-scale-factor', String(viewport.scale));
    tlDiv.style.width = cssW + 'px';
    tlDiv.style.height = cssH + 'px';
    try {
      const tl = new TextLayer({ textContentSource: cached.textContent, container: tlDiv, viewport });
      tlDiv.style.width = cssW + 'px';
      tlDiv.style.height = cssH + 'px';
      await tl.render();
    } catch (err) {
      console.warn('text layer failed:', err);
    }
    if (token !== S.renderToken) return;

    $('page-input').value = String(pageNum);
    $('page-total').textContent = String(S.pageCount);
    updatePagerButtons();
    setLoading(false);
    applyZoomAnchor(zoomAnchor);

    if (S.current && S.current.id === articleId) {
      S.current.lastPage = pageNum;
      api('/api/articles/' + encodeURIComponent(articleId), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lastPage: pageNum }),
      }).catch(() => {});
    }
    await loadPageRecord();
  } catch (err) {
    if (token !== S.renderToken) return;
    const name = err && err.name ? err.name : '';
    if (name === 'RenderingCancelledException' || /cancel/i.test(String(err && err.message))) return;
    setLoading(false);
    showToast('页面渲染失败：' + ((err && err.message) || err), { error: true });
  }
}

function goToPage(n) {
  if (!S.pdf) return;
  const target = Math.max(1, Math.min(S.pageCount, Math.floor(Number(n) || 1)));
  $('page-input').value = String(target);
  if (target === S.pageNum) return;
  S.pageNum = target;
  S.zoomAnchor = null;
  hideSelToolbar();
  closePopover();
  $('viewer-wrap').scrollTop = 0;
  renderPage();
}

/**
 * 缩放到 next（0.5–3）。anchorClient 为希望保持不动的屏幕坐标（默认阅读区中心），
 * 重新渲染后把原来位于该点的页面内容移回原点，避免放大后找不到刚才在看的地方。
 */
function setZoom(next, anchorClient) {
  const z = Math.max(0.5, Math.min(3, Math.round(next * 100) / 100));
  if (z === S.zoom) return;
  const box = $('page-box');
  const wrap = $('viewer-wrap');
  if (box && wrap && S.pdf) {
    const r = box.getBoundingClientRect();
    const w = wrap.getBoundingClientRect();
    const hasPointer = anchorClient && Number.isFinite(anchorClient.x) && Number.isFinite(anchorClient.y);
    const cx = hasPointer ? anchorClient.x : w.left + w.width / 2;
    const cy = hasPointer ? anchorClient.y : w.top + w.height / 2;
    if (r.width > 0 && r.height > 0) {
      S.zoomAnchor = {
        fx: Math.max(0, Math.min(1, (cx - r.left) / r.width)),
        fy: Math.max(0, Math.min(1, (cy - r.top) / r.height)),
        x: cx,
        y: cy,
      };
    }
  }
  S.zoom = z;
  updateZoomLabel();
  updatePagerButtons();
  saveView();
  if (S.pdf && S.current) renderPage();
}

function applyZoomAnchor(anchor) {
  if (!anchor) return;
  const wrap = $('viewer-wrap');
  const box = $('page-box');
  if (!wrap || !box) return;
  const r = box.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return;
  const dx = (r.left + anchor.fx * r.width) - anchor.x;
  const dy = (r.top + anchor.fy * r.height) - anchor.y;
  if (dx || dy) wrap.scrollBy(dx, dy);
}

/** Ctrl/⌘ + 滚轮与触控板双指捏合连续缩放：合并成约 90ms 一次渲染，避免频繁重绘 */
function queueZoom(next, clientX, clientY) {
  // 保留未取整的缩放值继续累积，避免触控板小步捏合被四舍五入吃掉
  zoomWheelPending = {
    zoom: Math.max(0.5, Math.min(3, next)),
    x: clientX,
    y: clientY,
  };
  if (zoomWheelTimer) return;
  zoomWheelTimer = setTimeout(() => {
    zoomWheelTimer = 0;
    const pending = zoomWheelPending;
    zoomWheelPending = null;
    if (!pending) return;
    setZoom(pending.zoom, { x: pending.x, y: pending.y });
  }, 90);
}

/* ------------------------------ 文本段落提取 ------------------------------ */

function groupParagraphs(lines) {
  if (!lines.length) return [];
  const heights = lines.map((l) => l.h).sort((a, b) => a - b);
  const medH = heights[Math.floor(heights.length / 2)] || 10;
  // 用本列行宽的第 80 百分位估计版心宽度：避免标题页窄文本块被整页最宽行误判为“短行”
  const widths = lines.map((l) => l.x1 - l.x0).sort((a, b) => a - b);
  const colW = Math.max(1, widths[Math.floor((widths.length - 1) * 0.8)] || 1);
  const paras = [];
  let cur = '';
  let prev = null;
  for (const line of lines) {
    const text = line.text;
    let newPara = false;
    if (cur && prev) {
      const gap = prev.y - line.y;
      const prevShort = (prev.x1 - prev.x0) < colW * 0.72;
      const heightJump = prev.h > 0 && line.h > prev.h * 1.35;
      if (gap < -1) newPara = true;
      else if (gap > Math.max(medH * 1.9, prev.h * 1.2)) newPara = true;
      else if (prevShort) newPara = true;
      else if (heightJump) newPara = true;
      else if (/^(abstract|introduction|references|acknowledg|figure\s+\d|table\s+\d|\d+(\.\d+)*\s+[A-Z])/i.test(text)) newPara = true;
    }
    if (!cur) {
      cur = text;
    } else if (newPara) {
      paras.push(cur);
      cur = text;
    } else if (/[-\u2013\u2014]$/.test(cur) && /^[a-z]/.test(text)) {
      cur = cur.replace(/[-\u2013\u2014]$/, '') + text;
    } else {
      cur = cur + ' ' + text;
    }
    prev = line;
  }
  if (cur) paras.push(cur);
  return paras;
}

function extractParagraphs(textContent, pageWidthUser) {
  const raw = textContent && Array.isArray(textContent.items) ? textContent.items : [];
  const items = [];
  for (const it of raw) {
    if (!it || typeof it.str !== 'string' || !it.str.trim()) continue;
    const tx = it.transform;
    if (!Array.isArray(tx) || tx.length < 6) continue;
    // 跳过旋转文字（如 arXiv 侧边水印、图表坐标轴文字），按水平行聚合会串行
    if (Math.abs(tx[1]) > Math.abs(tx[0]) * 0.3 + 0.01 || Math.abs(tx[2]) > Math.abs(tx[3]) * 0.3 + 0.01) continue;
    const x = tx[4];
    const y = tx[5];
    const h = Math.hypot(tx[1], tx[3]) || Math.abs(tx[3]) || 10;
    const w = Number.isFinite(it.width) ? it.width : it.str.length * h * 0.5;
    items.push({ str: it.str, x, y, w, h });
  }
  if (!items.length) return [];

  items.sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const lines = [];
  for (const it of items) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= Math.max(1.5, Math.min(last.h, it.h) * 0.5)) {
      last.items.push(it);
    } else {
      lines.push({ y: it.y, h: it.h, items: [it] });
    }
  }
  const valid = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    let text = '';
    let prev = null;
    let x1 = -Infinity;
    for (const it of line.items) {
      if (prev) {
        const gap = it.x - (prev.x + prev.w);
        if (gap > 0.22 * Math.min(prev.h, it.h) && !/\s$/.test(text) && !/^\s/.test(it.str)) text += ' ';
      }
      text += it.str;
      x1 = Math.max(x1, it.x + it.w);
      prev = it;
    }
    line.text = text.replace(/\s+/g, ' ').trim();
    if (!line.text) continue;
    line.x0 = line.items[0].x;
    line.x1 = Math.max(x1, line.x0 + 1);
    line.h = line.items.reduce((s, it) => s + it.h, 0) / line.items.length;
    valid.push(line);
  }
  if (!valid.length) return [];

  const W = Number.isFinite(pageWidthUser) && pageWidthUser > 0
    ? pageWidthUser
    : Math.max(...valid.map((l) => l.x1));

  let leftCount = 0;
  let rightCount = 0;
  let fullCount = 0;
  for (const l of valid) {
    if (l.x0 < W * 0.5 && l.x1 > W * 0.52) fullCount += 1;
    else if (l.x1 <= W * 0.54) leftCount += 1;
    else if (l.x0 >= W * 0.44) rightCount += 1;
  }
  const twoCol = leftCount >= 4 && rightCount >= 4 && (leftCount + rightCount) > fullCount * 2;

  let blocks = [];
  if (twoCol) {
    const left = valid.filter((l) => l.x1 <= W * 0.54).sort((a, b) => b.y - a.y);
    const right = valid.filter((l) => l.x0 >= W * 0.44 && !(l.x1 <= W * 0.54)).sort((a, b) => b.y - a.y);
    const full = valid.filter((l) => !(l.x1 <= W * 0.54) && !(l.x0 >= W * 0.44)).sort((a, b) => b.y - a.y);
    const colTop = Math.max(
      left.length ? left[0].y : -Infinity,
      right.length ? right[0].y : -Infinity,
    );
    const header = full.filter((l) => l.y > colTop);
    const tail = full.filter((l) => l.y <= colTop);
    blocks = [
      ...groupParagraphs(header),
      ...groupParagraphs(left),
      ...groupParagraphs(right),
      ...groupParagraphs(tail),
    ];
  } else {
    blocks = groupParagraphs(valid.slice().sort((a, b) => b.y - a.y));
  }

  const out = [];
  for (const block of blocks) {
    const t = String(block).replace(/\s+/g, ' ').trim();
    if (!t) continue;
    const compact = t.replace(/[^A-Za-z\u4e00-\u9fff0-9]/g, '');
    if (compact.length < 8) continue;
    // 含邮箱地址的段落多为作者/机构信息，跳过翻译
    if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(t)) continue;
    out.push(t);
    if (out.length >= 280) break;
  }
  return out;
}

/* ------------------------------ 划选翻译 / 问 AI ------------------------------ */

function hideSelToolbar() {
  const bar = $('sel-toolbar');
  if (bar) bar.hidden = true;
}

function closePopover() {
  const pop = $('sel-popover');
  if (pop) pop.hidden = true;
  if (S.selection) S.selection.range = null;
  S.selSeq += 1;
}

function onSelectionEnd() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    hideSelToolbar();
    return;
  }
  const text = sel.toString().replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < 2) {
    hideSelToolbar();
    return;
  }
  const range = sel.getRangeAt(0);
  const tl = $('text-layer');
  if (!tl || !tl.contains(range.commonAncestorContainer)) {
    hideSelToolbar();
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    hideSelToolbar();
    return;
  }
  S.selection = {
    text: text.slice(0, 5000),
    rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
    range: range.cloneRange(),
  };
  showSelToolbar(S.selection.rect);
}

function readerViewport() {
  const wrap = $('viewer-wrap');
  if (wrap) {
    const r = wrap.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return r;
  }
  return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight };
}

function liveSelectionRect() {
  const selection = S.selection;
  if (!selection) return null;
  if (selection.range) {
    try {
      const r = selection.range.getBoundingClientRect();
      if (r && (r.width > 0 || r.height > 0)) return r;
    } catch { /* ignore */ }
  }
  return selection.rect || null;
}

function showSelToolbar(rect) {
  const bar = $('sel-toolbar');
  if (!bar) return;
  const v = readerViewport();
  bar.hidden = false;
  const bw = bar.offsetWidth || 132;
  const bh = bar.offsetHeight || 36;
  let left = rect.left + rect.width / 2 - bw / 2;
  left = Math.max(v.left + 8, Math.min(v.right - bw - 8, left));
  let top = rect.top - bh - 8;
  if (top < v.top + 8) top = Math.min(v.bottom - bh - 8, rect.bottom + 8);
  bar.style.left = Math.round(left) + 'px';
  bar.style.top = Math.round(top) + 'px';
}

function placePopover(rect) {
  const pop = $('sel-popover');
  const v = readerViewport();
  // 弹层始终限制在阅读区内，避免盖住工具栏、侧栏或右侧对话面板
  pop.style.maxWidth = Math.max(180, Math.min(350, Math.round(v.width - 24))) + 'px';
  const pw = pop.offsetWidth || 350;
  const ph = pop.offsetHeight || 160;
  const minLeft = v.left + 12;
  const maxLeft = Math.max(minLeft, v.right - pw - 12);
  const left = Math.max(minLeft, Math.min(maxLeft, rect.left));
  const minTop = v.top + 12;
  const maxTop = Math.max(minTop, v.bottom - ph - 12);
  let top = rect.bottom + 10;
  if (top > v.bottom - 12) top = rect.top - ph - 10;
  top = Math.max(minTop, Math.min(maxTop, top));
  pop.style.left = Math.round(left) + 'px';
  pop.style.top = Math.round(top) + 'px';
}

/**
 * 划选译文弹层 / 操作条跟随选中的文字：阅读区滚动时重新贴住选区定位，
 * 选区滚出可见范围就自动收起，不再固定在屏幕上遮挡其他内容。
 */
function updateSelectionOverlays() {
  const pop = $('sel-popover');
  const bar = $('sel-toolbar');
  const popOpen = Boolean(pop && !pop.hidden);
  const barOpen = Boolean(bar && !bar.hidden);
  if (!popOpen && !barOpen) return;
  const rect = liveSelectionRect();
  const v = readerViewport();
  const visible = Boolean(rect) && rect.bottom > v.top && rect.top < v.bottom && rect.right > v.left && rect.left < v.right;
  if (!visible) {
    hideSelToolbar();
    closePopover();
    return;
  }
  if (barOpen) showSelToolbar(rect);
  if (popOpen) placePopover(rect);
}

async function translateSelectedText() {
  const selection = S.selection;
  if (!selection || !selection.text) return;
  hideSelToolbar();
  const pop = $('sel-popover');
  const src = $('pop-source');
  const body = $('pop-body');
  src.textContent = selection.text.length > 600 ? selection.text.slice(0, 600) + '…' : selection.text;
  body.classList.remove('is-error');
  body.textContent = '正在翻译…';
  pop.hidden = false;
  updateSelectionOverlays();
  const seq = ++S.selSeq;
  try {
    const result = await api('/api/translate-selection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: selection.text, articleId: S.current ? S.current.id : '' }),
    });
    if (seq !== S.selSeq) return;
    body.textContent = (result && result.translation) || '（没有译文）';
    updateSelectionOverlays();
  } catch (err) {
    if (seq !== S.selSeq) return;
    body.classList.add('is-error');
    body.textContent = (err && err.message) || '翻译失败';
    updateSelectionOverlays();
  }
}

function askAboutSelection() {
  const selection = S.selection;
  if (!selection || !selection.text) return;
  hideSelToolbar();
  closePopover();
  S.quote = selection.text;
  renderQuoteChip();
  const sel = window.getSelection();
  if (sel) sel.removeAllRanges();
  ensurePanel('chat');
  const input = $('chat-input');
  if (input) input.focus();
  showToast('已引用选中文字，请输入你的问题');
}

function renderQuoteChip() {
  const chip = $('chat-quote');
  const textEl = $('chat-quote-text');
  if (!chip || !textEl) return;
  if (!S.quote) {
    chip.hidden = true;
    textEl.textContent = '';
    textEl.removeAttribute('title');
    return;
  }
  chip.hidden = false;
  textEl.textContent = S.quote.replace(/\s+/g, ' ');
  textEl.title = S.quote;
}

/* ------------------------------ AI 对话 ------------------------------ */

function parseUserContent(content) {
  const s = String(content || '');
  const m = s.match(/^【选中片段】\n([\s\S]*?)\n\n【我的问题】\n([\s\S]*)$/);
  if (!m) return { quote: '', text: s };
  const quote = m[1].split('\n').map((l) => l.replace(/^> ?/, '')).join('\n');
  return { quote, text: m[2] };
}

function buildMessage(msg) {
  const isUser = msg.role === 'user';
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + (isUser ? 'msg-user' : 'msg-assistant');
  const role = document.createElement('div');
  role.className = 'msg-role';
  role.textContent = isUser ? '我' : ('AI' + (msg.model ? ' · ' + modelKeyLabel(msg.model) : ''));
  wrap.append(role);
  if (isUser) {
    const parsed = parseUserContent(msg.content);
    if (parsed.quote) {
      const q = document.createElement('blockquote');
      q.className = 'msg-quote';
      q.textContent = parsed.quote.length > 400 ? parsed.quote.slice(0, 400) + '…' : parsed.quote;
      wrap.append(q);
    }
    const body = document.createElement('div');
    body.textContent = parsed.text;
    wrap.append(body);
  } else {
    const body = document.createElement('div');
    body.textContent = msg.content || '';
    wrap.append(body);
  }
  return wrap;
}

function renderChat() {
  const listEl = $('chat-list');
  const emptyEl = $('chat-empty');
  if (!listEl || !emptyEl) return;
  listEl.replaceChildren();
  if (!S.current) {
    emptyEl.hidden = false;
    emptyEl.textContent = '打开一篇文献后，这里就是你和 AI 关于这篇论文的专属对话；每篇文章都会自动新开一个会话。';
    return;
  }
  if (!S.chat.length && !S.chatSending) {
    emptyEl.hidden = false;
    emptyEl.textContent = '还没有对话。选中文字点「问 AI」，或在下方输入问题；这段会话只属于当前这篇文献。首次发送时若弹出 MCode 授权，请选择允许。';
    return;
  }
  emptyEl.hidden = true;
  for (const msg of S.chat) listEl.append(buildMessage(msg));
  if (S.chatSending) {
    const wrap = document.createElement('div');
    wrap.className = 'msg msg-assistant';
    const role = document.createElement('div');
    role.className = 'msg-role';
    role.textContent = 'AI · ' + currentModel();
    const pending = document.createElement('div');
    pending.className = 'msg-pending';
    pending.textContent = '正在思考…（首次使用若弹出授权，请在弹窗中允许）';
    wrap.append(role, pending);
    listEl.append(wrap);
  }
  listEl.scrollTop = listEl.scrollHeight;
}

function autoGrowInput() {
  const input = $('chat-input');
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = Math.min(140, input.scrollHeight) + 'px';
}

async function sendChat() {
  if (!S.current) {
    showToast('请先打开一篇文献', { error: true });
    return;
  }
  if (S.chatSending) return;
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  const quote = S.quote.trim();
  const content = quote
    ? '【选中片段】\n' + quote.split('\n').map((l) => '> ' + l).join('\n') + '\n\n【我的问题】\n' + text
    : text;
  const articleId = S.current.id;
  const optimistic = { role: 'user', content, ts: Date.now(), model: currentModel() };
  const prevQuote = S.quote;
  S.chat.push(optimistic);
  S.chatSending = true;
  S.quote = '';
  renderQuoteChip();
  input.value = '';
  autoGrowInput();
  renderChat();
  const sendBtn = $('chat-send');
  sendBtn.disabled = true;
  try {
    const result = await api('/api/articles/' + encodeURIComponent(articleId) + '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, quote, pageText: S.pageText || '', page: S.pageNum }),
    });
    if (S.current && S.current.id === articleId) {
      S.chat = result && Array.isArray(result.messages) ? result.messages : S.chat;
      S.chatSending = false;
      renderChat();
    }
  } catch (err) {
    if (S.current && S.current.id === articleId) {
      S.chat = S.chat.filter((m) => m !== optimistic);
      S.chatSending = false;
      S.quote = prevQuote;
      renderQuoteChip();
      input.value = text;
      autoGrowInput();
      renderChat();
      showToast((err && err.message) || '发送失败', { error: true });
      try {
        const fresh = await api('/api/articles/' + encodeURIComponent(articleId) + '/chat');
        if (S.current && S.current.id === articleId) {
          S.chat = fresh && Array.isArray(fresh.messages) ? fresh.messages : S.chat;
          renderChat();
        }
      } catch { /* ignore */ }
    }
  } finally {
    sendBtn.disabled = false;
    if (S.current && S.current.id === articleId) input.focus();
  }
}

/* ------------------------------ 整页翻译面板 ------------------------------ */

async function loadPageRecord() {
  if (!S.current) {
    S.pageData = null;
    renderPagePanel();
    return;
  }
  const id = S.current.id;
  const page = S.pageNum;
  const seq = ++S.recordSeq;
  S.pageData = null;
  renderPagePanel();
  try {
    const data = await api('/api/articles/' + encodeURIComponent(id) + '/pages/' + page);
    if (seq !== S.recordSeq) return;
    S.pageData = data && data.page ? data.page : null;
  } catch {
    if (seq !== S.recordSeq) return;
    S.pageData = null;
  }
  if (S.current && S.current.id === id && S.pageNum === page) renderPagePanel();
}

function renderPagePanel() {
  const meta = $('trans-meta');
  const list = $('trans-list');
  const empty = $('trans-empty');
  const btnRetranslate = $('btn-retranslate');
  const btnTranslate = $('btn-translate-page');
  if (!meta || !list || !empty) return;
  const hasArticle = Boolean(S.current && S.pdf);
  const translating = S.translating;
  const hasRecord = Boolean(S.pageData && Array.isArray(S.pageData.paragraphs) && S.pageData.paragraphs.length);

  if (btnTranslate) {
    btnTranslate.disabled = !hasArticle || translating;
    btnTranslate.textContent = translating ? '翻译中…' : (hasRecord ? '重译整页' : '翻译整页');
  }
  if (btnRetranslate) {
    btnRetranslate.disabled = !hasArticle || translating || !hasRecord;
    btnRetranslate.textContent = translating ? '翻译中…' : '重译';
  }

  if (!hasArticle) {
    meta.textContent = '尚未翻译本页';
    list.hidden = true;
    list.replaceChildren();
    empty.hidden = false;
    empty.textContent = '打开一篇文献后，点「翻译整页」，整页译文会出现在这里，并自动整理进长期记忆。';
    return;
  }
  if (translating) {
    meta.textContent = '正在翻译第 ' + S.pageNum + ' 页…';
    list.hidden = true;
    list.replaceChildren();
    empty.hidden = false;
    empty.textContent = '正在逐段翻译，通常需要 10–40 秒，请稍候。';
    return;
  }
  if (hasRecord) {
    meta.textContent = S.pageData.paragraphs.length + ' 段 · ' + modelKeyLabel(S.pageData.model) + ' · ' + formatTime(S.pageData.translatedAt);
    empty.hidden = true;
    list.hidden = false;
    list.replaceChildren();
    for (const p of S.pageData.paragraphs) {
      const item = document.createElement('div');
      item.className = 'trans-item';
      const dst = document.createElement('p');
      dst.className = 'trans-dst';
      dst.textContent = p.dst || '';
      const src = document.createElement('p');
      src.className = 'trans-src';
      src.textContent = p.src || '';
      item.append(dst, src);
      list.append(item);
    }
    list.classList.toggle('hide-src', !($('show-src') && $('show-src').checked));
    return;
  }
  meta.textContent = '尚未翻译本页';
  list.hidden = true;
  list.replaceChildren();
  empty.hidden = false;
  empty.textContent = '点上方「翻译整页」，整页译文会出现在这里，并自动整理进长期记忆。';
}

async function translateCurrentPage(force) {
  if (!S.current || !S.pdf) return;
  if (S.translating) return;
  const id = S.current.id;
  const page = S.pageNum;
  const paragraphs = S.pageParagraphs.slice();
  if (!paragraphs.length) {
    showToast('这一页没有提取到可翻译的文字', { error: true });
    return;
  }
  const useForce = force === true || Boolean(S.pageData);
  S.translating = true;
  ensurePanel('page');
  renderPagePanel();
  renderToolbarTranslateState();
  try {
    const result = await api('/api/articles/' + encodeURIComponent(id) + '/pages/' + page + '/translate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paragraphs, force: useForce }),
    });
    if (S.current && S.current.id === id && S.pageNum === page) {
      S.pageData = {
        page,
        paragraphs: result.paragraphs,
        translatedAt: result.translatedAt,
        model: result.model,
      };
    }
    showToast(result.cached ? '已加载本页已有译文' : '本页翻译完成，正在整理长期记忆');
    if (!result.cached) {
      const base = S.memory || { terms: [], interests: [], preferences: [], articles: [] };
      S.memory = { ...base, pending: true };
      renderMemory();
      startMemoryPolling();
    }
  } catch (err) {
    showToast((err && err.message) || '翻译失败', { error: true });
  } finally {
    S.translating = false;
    renderPagePanel();
    renderToolbarTranslateState();
  }
}

function renderToolbarTranslateState() {
  const btn = $('btn-translate-page');
  if (!btn) return;
  const hasArticle = Boolean(S.current && S.pdf);
  const hasRecord = Boolean(S.pageData && Array.isArray(S.pageData.paragraphs) && S.pageData.paragraphs.length);
  btn.disabled = !hasArticle || S.translating;
  btn.textContent = S.translating ? '翻译中…' : (hasRecord ? '重译整页' : '翻译整页');
}

/* ------------------------------ 长期记忆 ------------------------------ */

function stopMemoryPolling() {
  if (S.memoryTimer) {
    clearInterval(S.memoryTimer);
    S.memoryTimer = null;
  }
}

function startMemoryPolling() {
  stopMemoryPolling();
  let ticks = 0;
  const tick = async () => {
    ticks += 1;
    try {
      const mem = await api('/api/memory');
      S.memory = mem;
      renderMemory();
      if (!mem.pending) {
        stopMemoryPolling();
        return;
      }
    } catch { /* 继续重试 */ }
    if (ticks >= 60) stopMemoryPolling();
  };
  S.memoryTimer = setInterval(tick, 2000);
  setTimeout(tick, 500);
}

async function loadMemory() {
  try {
    const mem = await api('/api/memory');
    S.memory = mem;
    renderMemory();
    if (mem.pending && !S.memoryTimer) startMemoryPolling();
  } catch (err) {
    showToast((err && err.message) || '载入长期记忆失败', { error: true });
  }
}

async function onDeleteMemory(kind, id, btn) {
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = '确认';
    btn.classList.add('danger');
    btn.title = '再点一次删除';
    setTimeout(() => {
      if (!btn.isConnected) return;
      btn.dataset.armed = '';
      btn.textContent = '×';
      btn.classList.remove('danger');
      btn.title = '删除';
    }, 3000);
    return;
  }
  btn.disabled = true;
  try {
    await api('/api/memory/' + encodeURIComponent(kind) + '/' + encodeURIComponent(id), { method: 'DELETE' });
    if (S.memory && Array.isArray(S.memory[kind])) {
      S.memory[kind] = S.memory[kind].filter((x) => x.id !== id);
    }
    renderMemory();
    showToast('已删除这条记忆');
  } catch (err) {
    showToast((err && err.message) || '删除失败', { error: true });
    btn.disabled = false;
    btn.dataset.armed = '';
    btn.textContent = '×';
    btn.classList.remove('danger');
  }
}

function renderMemory() {
  const meta = $('memory-meta');
  const pendingEl = $('memory-pending');
  const body = $('memory-body');
  if (!meta || !pendingEl || !body) return;
  const m = S.memory || { terms: [], interests: [], preferences: [], articles: [], pending: false };
  const terms = Array.isArray(m.terms) ? m.terms : [];
  const interests = Array.isArray(m.interests) ? m.interests : [];
  const preferences = Array.isArray(m.preferences) ? m.preferences : [];
  const articles = Array.isArray(m.articles) ? m.articles : [];
  const total = terms.length + interests.length + preferences.length + articles.length;
  meta.textContent = total
    ? '术语 ' + terms.length + ' · 兴趣 ' + interests.length + ' · 偏好 ' + preferences.length + ' · 论文 ' + articles.length
    : '长期记忆';
  pendingEl.hidden = !m.pending;
  body.replaceChildren();

  const groups = [
    {
      key: 'terms',
      title: '术语偏好',
      items: terms,
      render: (item) => {
        const txt = document.createElement('span');
        txt.className = 'txt';
        const a = document.createElement('span');
        a.className = 'term-src';
        a.textContent = item.src || '';
        const arrow = document.createElement('span');
        arrow.className = 'term-arrow';
        arrow.textContent = '→';
        const b = document.createElement('span');
        b.textContent = item.dst || '';
        txt.append(a, arrow, b);
        return txt;
      },
    },
    {
      key: 'interests',
      title: '研究兴趣',
      items: interests,
      text: (item) => item.text || '',
    },
    {
      key: 'preferences',
      title: '翻译与阅读偏好',
      items: preferences,
      text: (item) => item.text || '',
    },
    {
      key: 'articles',
      title: '读过的论文',
      items: articles,
      text: (item) => '《' + (item.title || '未命名') + '》' + (item.summary ? ' — ' + item.summary : ''),
    },
  ];

  let shown = 0;
  for (const g of groups) {
    if (!g.items.length) continue;
    shown += 1;
    const sec = document.createElement('section');
    sec.className = 'memory-group';
    const h = document.createElement('h3');
    h.textContent = g.title + ' · ' + g.items.length;
    const ul = document.createElement('ul');
    ul.className = 'memory-list';
    for (const item of g.items) {
      const li = document.createElement('li');
      li.className = 'memory-item';
      let txt;
      if (g.render) {
        txt = g.render(item);
      } else {
        txt = document.createElement('span');
        txt.className = 'txt';
        txt.textContent = g.text(item);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn btn-ghost btn-xs';
      del.textContent = '×';
      del.title = '删除';
      del.setAttribute('aria-label', '删除这条记忆');
      del.addEventListener('click', () => onDeleteMemory(g.key, item.id, del));
      li.append(txt, del);
      ul.append(li);
    }
    sec.append(h, ul);
    body.append(sec);
  }

  if (!shown) {
    const p = document.createElement('p');
    p.className = 'panel-empty';
    p.textContent = '还没有长期记忆。翻译任意一页后，App 会自动整理术语、研究兴趣与偏好。';
    body.append(p);
    return;
  }
  const foot = document.createElement('div');
  foot.className = 'memory-foot';
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'btn btn-ghost btn-xs';
  clear.textContent = '清空全部记忆';
  let armed = false;
  let timer = null;
  clear.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      clear.classList.add('danger');
      clear.textContent = '再点一次确认清空';
      timer = setTimeout(() => {
        if (!clear.isConnected) return;
        armed = false;
        clear.classList.remove('danger');
        clear.textContent = '清空全部记忆';
      }, 3500);
      return;
    }
    clearTimeout(timer);
    clear.disabled = true;
    try {
      await api('/api/memory', { method: 'DELETE' });
      S.memory = { terms: [], interests: [], preferences: [], articles: [], pending: false };
      stopMemoryPolling();
      renderMemory();
      showToast('长期记忆已清空');
    } catch (err) {
      showToast((err && err.message) || '清空失败', { error: true });
      clear.disabled = false;
    }
  });
  foot.append(clear);
  body.append(foot);
}

/* ------------------------------ 事件绑定 ------------------------------ */

function bindEvents() {
  $('btn-add').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => {
    const input = /** @type {HTMLInputElement} */ (e.currentTarget);
    const file = input.files && input.files[0];
    input.value = '';
    if (file) handleFile(file);
  });
  $('btn-settings').addEventListener('click', openSettings);

  $('btn-side').addEventListener('click', () => setSideOpen(!S.sideOpen));
  $('btn-panel').addEventListener('click', () => {
    setPanelOpen(!S.panelOpen);
    if (S.panelOpen && S.panelTab === 'memory') loadMemory();
  });

  $('btn-prev').addEventListener('click', () => goToPage(S.pageNum - 1));
  $('btn-next').addEventListener('click', () => goToPage(S.pageNum + 1));
  const pageInput = $('page-input');
  pageInput.addEventListener('change', () => {
    const n = parseInt(pageInput.value, 10);
    if (!Number.isFinite(n)) {
      pageInput.value = String(S.pageNum);
      return;
    }
    const clamped = Math.max(1, Math.min(S.pageCount || 1, n));
    pageInput.value = String(clamped);
    goToPage(clamped);
  });
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      pageInput.blur();
    }
  });

  $('btn-zoom-out').addEventListener('click', () => setZoom(S.zoom - 0.15));
  $('btn-zoom-in').addEventListener('click', () => setZoom(S.zoom + 0.15));
  $('zoom-label').addEventListener('click', () => setZoom(1));

  $('btn-translate-page').addEventListener('click', () => translateCurrentPage(false));
  $('btn-retranslate').addEventListener('click', () => translateCurrentPage(true));
  $('show-src').addEventListener('change', () => {
    const list = $('trans-list');
    if (list) list.classList.toggle('hide-src', !$('show-src').checked);
    saveView();
  });
  $('model-select').addEventListener('change', onModelChange);

  for (const tabBtn of document.querySelectorAll('.panel-tab')) {
    tabBtn.addEventListener('click', () => switchTab(tabBtn.getAttribute('data-tab') || 'chat'));
  }
  $('btn-memory-refresh').addEventListener('click', () => loadMemory());

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    sendChat();
  });
  $('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      sendChat();
    }
  });
  $('chat-input').addEventListener('input', autoGrowInput);
  $('chat-quote-clear').addEventListener('click', () => {
    S.quote = '';
    renderQuoteChip();
    $('chat-input').focus();
  });

  $('sel-translate').addEventListener('click', translateSelectedText);
  $('sel-ask').addEventListener('click', askAboutSelection);
  $('pop-close').addEventListener('click', closePopover);

  const viewerWrap = $('viewer-wrap');
  viewerWrap.addEventListener('mouseup', () => { setTimeout(onSelectionEnd, 0); });
  viewerWrap.addEventListener('touchend', () => { setTimeout(onSelectionEnd, 0); });
  let overlayRaf = 0;
  viewerWrap.addEventListener('scroll', () => {
    if (overlayRaf) return;
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = 0;
      updateSelectionOverlays();
    });
  }, { passive: true });
  // 触控板双指捏合在 Chromium 中就是 ctrlKey=true 的 wheel 事件（deltaY 通常很小），
  // 无需按任何键，直接捏合即可缩放文章页面。
  viewerWrap.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !S.pdf || !S.current) return;
    e.preventDefault();
    const base = zoomWheelPending ? zoomWheelPending.zoom : S.zoom;
    const factor = Math.min(1.25, Math.max(0.8, Math.exp(-e.deltaY * 0.01)));
    queueZoom(base * factor, e.clientX, e.clientY);
  }, { passive: false });

  document.addEventListener('mousedown', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (target && (target.closest('#sel-toolbar') || target.closest('#sel-popover'))) return;
    hideSelToolbar();
    closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideSelToolbar();
      if (!$('sel-popover').hidden) closePopover();
      return;
    }
    const target = e.target;
    const isField = target instanceof HTMLElement && (
      target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable
    );
    if (isField || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!S.pdf || !S.current) return;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      setZoom(S.zoom + 0.15);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      setZoom(S.zoom - 0.15);
    } else if (e.key === '0') {
      e.preventDefault();
      setZoom(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goToPage(S.pageNum - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goToPage(S.pageNum + 1);
    }
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (S.pdf && S.current) renderPage();
    }, 200);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveView();
  });
  window.addEventListener('pagehide', saveView);

  viewerWrap.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  });
  viewerWrap.addEventListener('drop', (e) => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length) {
      e.preventDefault();
      handleFile(files[0]);
    }
  });

  const dlg = $('settings-dialog');
  $('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveSettings();
  });
  $('set-cancel').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close();
  });

}

/* ------------------------------ 启动 ------------------------------ */

async function boot() {
  initTheme();
  restoreView();
  const wide = window.innerWidth >= 1000;
  S.sideOpen = wide;
  S.panelOpen = wide;
  bindEvents();
  setSideOpen(S.sideOpen);
  setPanelOpen(S.panelOpen);
  switchTab(S.panelTab);
  updateZoomLabel();
  showEmptyState();
  renderChat();
  renderPagePanel();
  renderMemory();
  renderQuoteChip();
  await reloadSettings();
  await loadModels();
  await loadArticles();
  renderModelSelect();

  let last = null;
  try { last = localStorage.getItem(LAST_KEY); } catch { /* ignore */ }
  const pick = S.articles.find((a) => a.id === last)
    || S.articles.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))[0];
  if (pick) await openArticle(pick.id);
  else showEmptyState();
}

if (location.hash === '#debug') {
  window.__paperReaderDebug = { S, extractParagraphs };
}

boot();
