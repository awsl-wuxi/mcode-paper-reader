// @ts-check
import { createServer } from 'node:http';
import { readFile, writeFile, rename, mkdir, rm, stat } from 'node:fs/promises';
import { join, normalize, sep, extname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_PDF_BYTES = 90 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf',
};
// 各类 Agent 调用的等待上限（毫秒）。首次调用若遇到宿主授权弹窗，时间也计入其中。
const AGENT_TIMEOUTS = { selection: 180000, pageChunk: 240000, chat: 300000, memory: 150000 };
const MODELS_TTL_MS = 60000;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {any} context
 */
export async function start(context) {
  const dataDir = context.dataDir;
  const clientDir = join(context.pluginRoot, 'miniapp', 'client');
  const paths = {
    settings: join(dataDir, 'settings.json'),
    articles: join(dataDir, 'articles.json'),
    memory: join(dataDir, 'memory.json'),
    pdfs: join(dataDir, 'pdfs'),
    chats: join(dataDir, 'chats'),
    pages: join(dataDir, 'pages'),
  };
  await mkdir(dataDir, { recursive: true });
  await mkdir(paths.pdfs, { recursive: true });
  await mkdir(paths.chats, { recursive: true });
  await mkdir(paths.pages, { recursive: true });

  const writeChain = { current: Promise.resolve() };
  function withLock(fn) {
    const next = writeChain.current.then(fn, fn);
    writeChain.current = next.catch(() => undefined);
    return next;
  }

  async function readJson(path, fallback) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      return fallback;
    }
  }
  async function writeJsonAtomic(path, value) {
    const tmp = path + '.' + randomBytes(4).toString('hex') + '.tmp';
    await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    await rename(tmp, path);
  }

  // 旧版本把 API Key / 接口地址存在 settings.json；改用 MCode Agent 后不再需要，启动时清掉
  {
    const raw = await readJson(paths.settings, null);
    if (raw && typeof raw === 'object' && ('apiKey' in raw || 'baseUrl' in raw)) {
      await writeJsonAtomic(paths.settings, { defaultModel: typeof raw.defaultModel === 'string' ? raw.defaultModel : '' });
    }
  }

  async function readSettings() {
    const s = await readJson(paths.settings, {});
    return { defaultModel: typeof s.defaultModel === 'string' ? s.defaultModel : '' };
  }

  /* ------------------------------ MCode Agent 适配层 ------------------------------ */

  const modelsCache = { at: 0, list: [], defaultKey: '' };

  function mapAgentError(error) {
    if (error instanceof HttpError) return error;
    const code = String((error && error.code) || '');
    const rawMsg = String((error && error.message) || error || '');
    switch (code) {
      case 'NOT_PERMITTED':
        return new HttpError(403, 'AGENT_NOT_PERMITTED', '应用没有使用 MCode Agent 的权限声明，请更新插件后重试。');
      case 'PERMISSION_DENIED':
        return new HttpError(403, 'AGENT_DENIED', '「使用 Agent」权限已被关闭：请在插件详情里重新允许后重试。');
      case 'APPROVAL_REQUIRED':
        return new HttpError(409, 'AGENT_APPROVAL', '需要先在打开的 Mini App 页面里允许本应用使用 Agent，然后再试一次。');
      case 'AGENT_UNAVAILABLE':
        return new HttpError(503, 'AGENT_UNAVAILABLE', '当前无法使用 MCode Agent，请稍后重试。');
      case 'BUSY': {
        if (error && error.reason === 'rate_limited') {
          return new HttpError(429, 'AGENT_RATE_LIMITED', 'MCode Agent 调用过于频繁，请稍等片刻再试。');
        }
        return new HttpError(409, 'AGENT_BUSY', 'MCode Agent 正忙，请稍后重试。');
      }
      case 'REQUEST_CANCELLED':
        return new HttpError(499, 'AGENT_CANCELLED', 'Agent 请求已取消');
      case 'AGENT_OUTCOME_UNKNOWN':
        return new HttpError(502, 'AGENT_UNKNOWN', 'Agent 调用结果未知，请先确认上一轮是否已完成，再决定是否重试。');
      case 'INVALID_ARGUMENTS':
        return new HttpError(400, 'AGENT_INVALID', '所选模型当前不可用，请在顶部换一个模型：' + rawMsg.slice(0, 80));
      case 'SESSION_NOT_FOUND':
        return new HttpError(404, 'SESSION_NOT_FOUND', '这段 AI 会话已失效，请重新发送消息以开启新会话。');
      default:
        if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          return new HttpError(504, 'AGENT_TIMEOUT', 'MCode Agent 响应超时，请稍后重试。');
        }
        return new HttpError(502, 'AGENT_FAILED', 'MCode Agent 调用失败：' + (code || rawMsg.slice(0, 120) || '未知错误'));
    }
  }

  function selectionKey(selection) {
    if (!selection || !selection.providerId || !selection.modelId) return '';
    return String(selection.providerId) + '::' + String(selection.modelId);
  }

  async function loadModels(force = false) {
    if (!force && modelsCache.at && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache;
    let res;
    try {
      res = await context.agent.models();
    } catch (error) {
      if (modelsCache.at) return modelsCache;
      throw mapAgentError(error);
    }
    const list = [];
    for (const m of Array.isArray(res && res.models) ? res.models : []) {
      const key = selectionKey(m);
      if (!key || list.some((x) => x.key === key)) continue;
      list.push({ key, providerId: String(m.providerId), modelId: String(m.modelId), label: String(m.displayName || m.modelId) });
    }
    modelsCache.list = list;
    modelsCache.defaultKey = selectionKey(res && res.default);
    modelsCache.at = Date.now();
    return modelsCache;
  }

  async function resolveSelection(key) {
    if (!key) return null;
    try {
      const catalog = await loadModels(false);
      const hit = catalog.list.find((x) => x.key === key);
      return hit ? { providerId: hit.providerId, modelId: hit.modelId } : null;
    } catch {
      return null;
    }
  }

  /**
   * 计算实际生效的模型 key：文章自选 > 全局默认 > Agent 目录默认。
   * 这样即使全局默认还没手动保存，记录与界面也能显示真实的默认模型。
   */
  async function modelKeyFor(article) {
    const settings = await readSettings();
    const chosen = (article && article.model) || settings.defaultModel || '';
    if (chosen) return chosen;
    try {
      const catalog = await loadModels(false);
      return catalog.defaultKey || '';
    } catch {
      return '';
    }
  }

  /**
   * 调一次 MCode Agent。不传 onEvent：翻译/记忆类一次性调用不希望 Agent 弹工具授权，
   * 无监听时宿主会自动拒绝工具请求并让模型继续；对话会话也一样，提示词已要求不调用工具。
   */
  async function runAgent(opts) {
    const input = { text: opts.text };
    if (opts.sessionId) input.sessionId = opts.sessionId;
    if (opts.sessionId && opts.whenBusy) input.whenBusy = opts.whenBusy;
    const model = await resolveSelection(opts.modelKey);
    if (model) input.model = model;
    const timeoutMs = opts.timeoutMs || 180000;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
    let result;
    try {
      result = await context.agent.run(input, { signal });
    } catch (error) {
      throw mapAgentError(error);
    }
    if (result && result.status === 'finished') {
      if (result.pendingQuestion) {
        throw new HttpError(409, 'AGENT_QUESTION', 'AI 想先向你确认一些信息，请把问题描述得更明确后重新发送。');
      }
      const text = typeof result.text === 'string' ? result.text.trim() : '';
      if (!text) throw new HttpError(502, 'AGENT_EMPTY', 'Agent 没有返回内容，请重试。');
      return { text, sessionId: result.sessionId || opts.sessionId || '' };
    }
    if (result && result.status === 'aborted') {
      if (context.signal.aborted) throw new HttpError(499, 'ABORTED', '请求已取消');
      throw new HttpError(504, 'AGENT_TIMEOUT', 'MCode Agent 响应超时，请稍后重试。');
    }
    if (result && result.status === 'error') {
      const detail = String((result.error && (result.error.message || result.error.code)) || '').slice(0, 160);
      throw new HttpError(502, 'AGENT_ERROR', 'MCode Agent 返回错误' + (detail ? '：' + detail : ''));
    }
    throw new HttpError(502, 'AGENT_STATUS', 'MCode Agent 返回了异常状态，请重试。');
  }

  function memoryDigest(mem) {
    const parts = [];
    const terms = Array.isArray(mem?.terms) ? mem.terms : [];
    if (terms.length) parts.push('术语偏好：' + terms.slice(-40).map((t) => t.src + '→' + t.dst).join('；'));
    const interests = Array.isArray(mem?.interests) ? mem.interests : [];
    if (interests.length) parts.push('研究兴趣：' + interests.slice(-12).map((i) => i.text).join('；'));
    const prefs = Array.isArray(mem?.preferences) ? mem.preferences : [];
    if (prefs.length) parts.push('翻译与阅读偏好：' + prefs.slice(-10).map((p) => p.text).join('；'));
    const arts = Array.isArray(mem?.articles) ? mem.articles : [];
    if (arts.length) parts.push('已读论文：' + arts.slice(-8).map((a) => '《' + a.title + '》' + (a.summary || '')).join('；'));
    if (!parts.length) return '';
    return '【长期记忆（请遵守与参考）】\n' + parts.join('\n');
  }

  function extractJson(text) {
    let t = String(text || '').trim();
    const fence = String.fromCharCode(96).repeat(3);
    const fenced = t.indexOf(fence);
    if (fenced >= 0) {
      const endFence = t.indexOf(fence, fenced + 3);
      if (endFence > fenced) t = t.slice(fenced + 3, endFence).trim();
    }
    const firstBrace = t.indexOf('{');
    const firstBracket = t.indexOf('[');
    const first = Math.min(firstBrace < 0 ? Infinity : firstBrace, firstBracket < 0 ? Infinity : firstBracket);
    const last = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
    if (first !== Infinity && last > first) t = t.slice(first, last + 1);
    return JSON.parse(t);
  }

  function normalizeTranslations(parsed, expected) {
    let list = null;
    if (Array.isArray(parsed)) list = parsed;
    else if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.translations)) list = parsed.translations;
      else if (Array.isArray(parsed.paragraphs)) {
        list = parsed.paragraphs.map((p) => (typeof p === 'string' ? p : p?.translation || p?.dst || ''));
      }
    }
    if (!Array.isArray(list) || list.length !== expected) return null;
    const out = list.map((x) => (typeof x === 'string' ? x.trim() : ''));
    if (out.some((x) => !x)) return null;
    return out;
  }

  const NO_TOOLS = '不要调用任何工具（不要读写文件、执行命令、搜索网络或使用 MCP），直接输出最终结果。';

  async function translateSelection(text, articleTitle, modelKey) {
    const mem = await readJson(paths.memory, {});
    const digest = memoryDigest(mem);
    const prompt = [
      '你是学术论文翻译助手。把下面用户选中的英文片段准确、通顺地翻译成简体中文。',
      '要求：术语准确、符合学术书面语；公式、符号、英文缩写原样保留；只输出译文，不要解释，不要加引号。',
      NO_TOOLS,
      digest,
      articleTitle ? '论文标题：' + articleTitle : '',
      '待翻译片段：\n' + text,
    ].filter(Boolean).join('\n\n');
    const out = await runAgent({ text: prompt, modelKey, timeoutMs: AGENT_TIMEOUTS.selection });
    return out.text;
  }

  async function translateParagraphs(paragraphs, title, modelKey) {
    const mem = await readJson(paths.memory, {});
    const digest = memoryDigest(mem);
    const results = [];
    const chunks = [];
    let chunk = [];
    let chars = 0;
    for (const p of paragraphs) {
      if (chunk.length && (chunk.length >= 30 || chars + p.length > 7000)) {
        chunks.push(chunk);
        chunk = [];
        chars = 0;
      }
      chunk.push(p);
      chars += p.length;
    }
    if (chunk.length) chunks.push(chunk);
    for (const part of chunks) {
      const sys = [
        '你是一名严谨的学术论文翻译助手，负责把英文论文完整、准确地译为简体中文。',
        '要求：忠实原文，术语准确并保持全文一致；公式、变量、缩写、引用标号（如 [1]、[10]）原样保留；不添加评论。',
        '只输出合法 JSON 对象：{"translations":["第1段的中文译文","第2段的中文译文"]}，数组长度必须与输入段落数一致，不要输出多余文字或代码块标记。',
        NO_TOOLS,
        digest,
      ].filter(Boolean).join('\n\n');
      const user = '论文标题：' + (title || '未命名') + '\n本页共 ' + part.length + ' 段，按顺序如下：\n'
        + part.map((p, i) => '[' + (i + 1) + '] ' + p).join('\n');
      let done = null;
      for (let attempt = 0; attempt < 2 && !done; attempt += 1) {
        const hint = attempt === 0
          ? ''
          : '\n\n注意：上一次的输出无法解析为长度恰好 ' + part.length + ' 的字符串数组。这次只输出 JSON 对象本身。';
        const out = await runAgent({ text: sys + '\n\n' + user + hint, modelKey, timeoutMs: AGENT_TIMEOUTS.pageChunk });
        try {
          done = normalizeTranslations(extractJson(out.text), part.length);
        } catch {
          done = null;
        }
      }
      if (!done) throw new HttpError(502, 'BAD_TRANSLATION', '模型返回的译文格式异常，请重试');
      results.push(...done);
    }
    return results;
  }

  function uid() {
    return randomBytes(6).toString('hex');
  }

  function mergeMemory(mem, extracted, article) {
    const now = Date.now();
    const next = {
      terms: Array.isArray(mem.terms) ? mem.terms : [],
      interests: Array.isArray(mem.interests) ? mem.interests : [],
      preferences: Array.isArray(mem.preferences) ? mem.preferences : [],
      articles: Array.isArray(mem.articles) ? mem.articles : [],
    };
    const terms = Array.isArray(extracted?.terms) ? extracted.terms : [];
    for (const t of terms) {
      const src = String(t?.src || '').trim();
      const dst = String(t?.dst || '').trim();
      if (!src || !dst || src.length > 80 || dst.length > 120) continue;
      const found = next.terms.find((x) => String(x.src).toLowerCase() === src.toLowerCase());
      if (found) {
        found.dst = dst;
        found.updatedAt = now;
      } else {
        next.terms.push({ id: uid(), src, dst, updatedAt: now });
      }
    }
    if (next.terms.length > 300) next.terms = next.terms.slice(-300);
    const addList = (key, limit, textLimit) => {
      const items = Array.isArray(extracted?.[key]) ? extracted[key] : [];
      for (const raw of items) {
        const text = String(raw || '').trim();
        if (text.length < 2 || text.length > textLimit) continue;
        if (!next[key].some((x) => String(x.text).toLowerCase() === text.toLowerCase())) {
          next[key].push({ id: uid(), text, updatedAt: now });
        }
      }
      if (next[key].length > limit) next[key] = next[key].slice(-limit);
    };
    addList('interests', 60, 120);
    addList('preferences', 60, 200);
    const summary = String(extracted?.summary || '').trim().slice(0, 200);
    if (article) {
      const existing = next.articles.find((a) => a.articleId === article.id);
      if (existing) {
        if (summary) existing.summary = summary;
        existing.title = article.title;
        existing.updatedAt = now;
      } else if (summary) {
        next.articles.push({ id: uid(), articleId: article.id, title: article.title, summary, updatedAt: now });
      }
      if (next.articles.length > 40) next.articles = next.articles.slice(-40);
    }
    next.updatedAt = now;
    return next;
  }

  const memoryJobs = { pending: 0 };
  const memoryChain = { current: Promise.resolve() };

  function enqueueMemoryJob(article, pairs) {
    memoryJobs.pending += 1;
    const run = async () => {
      try {
        const modelKey = await modelKeyFor(article);
        const existing = await readJson(paths.memory, {});
        const digest = memoryDigest(existing).slice(0, 2000);
        const sys = [
          '你是阅读应用的长期记忆整理模块。根据用户刚翻译的论文片段（原文与译文），提炼值得长期记住的信息。',
          '只输出严格 JSON：{"terms":[{"src":"英文术语","dst":"采用的中文译法"}],"interests":["研究方向或主题短语"],"preferences":["翻译或阅读偏好"],"summary":"用一句中文概括这篇论文讲了什么"}',
          '要求：只依据给定内容，不编造；terms 挑 3-12 个最重要且可复用的术语；interests 和 preferences 各 0-4 条，没有就给空数组；summary 不超过 60 字。',
          '只输出 JSON 对象本身，不要代码块标记。',
          NO_TOOLS,
          digest,
        ].filter(Boolean).join('\n\n');
        const user = '论文标题：' + article.title + '\n本页原文与译文：\n'
          + pairs.map((p) => '原文：' + p.src + '\n译文：' + p.dst).join('\n\n');
        const out = await runAgent({ text: sys + '\n\n' + user, modelKey, timeoutMs: AGENT_TIMEOUTS.memory });
        const parsed = extractJson(out.text);
        await withLock(async () => {
          const latest = await readJson(paths.memory, {});
          const merged = mergeMemory(latest, parsed, article);
          await writeJsonAtomic(paths.memory, merged);
        });
      } catch (error) {
        context.logger.warn('memory.job.failed', { message: String(error?.message || error).slice(0, 200) });
      } finally {
        memoryJobs.pending = Math.max(0, memoryJobs.pending - 1);
      }
    };
    const next = memoryChain.current.then(run, run);
    memoryChain.current = next.catch(() => undefined);
    return next;
  }

  async function readArticles() {
    const list = await readJson(paths.articles, []);
    return Array.isArray(list) ? list : [];
  }

  async function findArticle(id) {
    const list = await readArticles();
    const a = list.find((x) => x.id === id);
    if (!a) throw new HttpError(404, 'ARTICLE_NOT_FOUND', '找不到这篇文献');
    return a;
  }

  async function saveArticleSession(articleId, sessionId) {
    await withLock(async () => {
      const list = await readArticles();
      const target = list.find((x) => x.id === articleId);
      if (!target) return;
      target.agentSessionId = sessionId;
      await writeJsonAtomic(paths.articles, list);
    });
  }

  async function readChat(id) {
    const list = await readJson(join(paths.chats, id + '.json'), []);
    return Array.isArray(list) ? list : [];
  }
  async function readPages(id) {
    const data = await readJson(join(paths.pages, id + '.json'), {});
    return data && typeof data === 'object' ? data : {};
  }

  async function handleChat(article, body) {
    const text = String(body?.text || '').trim().slice(0, 4000);
    if (!text) throw new HttpError(400, 'EMPTY_MESSAGE', '请输入问题');
    const quote = String(body?.quote || '').trim().slice(0, 4000);
    const pageText = String(body?.pageText || '').trim().slice(0, 6000);
    const modelKey = await modelKeyFor(article);
    const mem = await readJson(paths.memory, {});
    const digest = memoryDigest(mem).slice(0, 2000);
    const userContent = quote
      ? '【选中片段】\n> ' + quote.replace(/\n/g, '\n> ') + '\n\n【我的问题】\n' + text
      : text;
    const userMsg = { role: 'user', content: userContent, ts: Date.now() };
    const history = await readChat(article.id);
    history.push(userMsg);
    await withLock(() => writeJsonAtomic(join(paths.chats, article.id + '.json'), history));

    const existingSession = typeof article.agentSessionId === 'string' ? article.agentSessionId : '';
    let carry = '';
    if (!existingSession) {
      const prior = history.slice(0, -1).slice(-6);
      if (prior.length) {
        carry = '此前对话记录（来自更早的会话，供参考）：\n' + prior.map((m) => {
          const c = String(m.content || '').replace(/^【选中片段】\n[\s\S]*?\n\n【我的问题】\n/, '（引用了片段）');
          return (m.role === 'user' ? '用户：' : '助手：') + c.slice(0, 600);
        }).join('\n');
      }
    }

    const prompt = [
      '你是「文献精读」里的论文阅读助手，正在陪用户精读论文《' + article.title + '》。',
      '请用简体中文回答用户的问题：准确、简洁、条理清晰；不要编造原文没有的内容，不确定时直接说明；可以引用原文短句佐证。',
      NO_TOOLS,
      digest,
      pageText ? '【当前页原文（文本提取，可能含换行噪声）】\n' + pageText : '',
      carry,
      quote ? '【选中片段】\n> ' + quote.replace(/\n/g, '\n> ') : '',
      '【我的问题】\n' + text,
    ].filter(Boolean).join('\n\n');

    let reply;
    let newSessionId = existingSession;
    try {
      const out = await runAgent({
        text: prompt,
        sessionId: existingSession || undefined,
        whenBusy: existingSession ? 'queue' : undefined,
        modelKey,
        timeoutMs: AGENT_TIMEOUTS.chat,
      });
      reply = out.text;
      newSessionId = out.sessionId || existingSession;
    } catch (error) {
      // 调用失败时不保留这条没有回复的用户消息，避免下次重试重复
      const idx = history.lastIndexOf(userMsg);
      if (idx >= 0) history.splice(idx, 1);
      await withLock(() => writeJsonAtomic(join(paths.chats, article.id + '.json'), history));
      if (existingSession && error && (error.code === 'SESSION_NOT_FOUND' || error.code === 'AGENT_QUESTION')) {
        article.agentSessionId = '';
        await saveArticleSession(article.id, '');
      }
      throw error;
    }
    if (newSessionId && newSessionId !== article.agentSessionId) {
      article.agentSessionId = newSessionId;
      await saveArticleSession(article.id, newSessionId);
    }
    const assistantMsg = { role: 'assistant', content: reply, ts: Date.now(), model: modelKey || undefined };
    history.push(assistantMsg);
    await withLock(() => writeJsonAtomic(join(paths.chats, article.id + '.json'), history));
    return { messages: history };
  }

  async function handleTranslatePage(article, pageNo, body) {
    const paragraphs = Array.isArray(body?.paragraphs) ? body.paragraphs.map((p) => String(p || '').trim()) : [];
    const clean = paragraphs.filter((p) => p.length > 0);
    if (!clean.length) throw new HttpError(400, 'NO_PARAGRAPHS', '这一页没有提取到可翻译的文字');
    if (clean.length > 300) throw new HttpError(400, 'TOO_MANY_PARAGRAPHS', '段落数量过多');
    const force = body?.force === true;
    const pages = await readPages(article.id);
    const cached = pages[String(pageNo)];
    if (cached && !force && Array.isArray(cached.paragraphs) && cached.paragraphs.length) {
      return { page: pageNo, cached: true, paragraphs: cached.paragraphs, translatedAt: cached.translatedAt, model: cached.model };
    }
    const modelKey = await modelKeyFor(article);
    const translations = await translateParagraphs(clean, article.title, modelKey);
    const pairs = clean.map((src, i) => ({ src, dst: translations[i] }));
    const record = { page: pageNo, paragraphs: pairs, translatedAt: Date.now(), model: modelKey };
    await withLock(async () => {
      const latest = await readPages(article.id);
      latest[String(pageNo)] = record;
      await writeJsonAtomic(join(paths.pages, article.id + '.json'), latest);
    });
    enqueueMemoryJob(article, pairs);
    return { page: pageNo, cached: false, paragraphs: pairs, translatedAt: record.translatedAt, model: record.model };
  }

  async function readBody(request, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let failed = false;
      request.on('data', (chunk) => {
        if (failed) return;
        size += chunk.length;
        if (size > limit) {
          failed = true;
          reject(new HttpError(413, 'TOO_LARGE', '内容过大'));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
      request.on('error', (error) => { if (!failed) reject(error); });
    });
  }
  async function readJsonBody(request) {
    const buf = await readBody(request, MAX_JSON_BYTES);
    if (!buf.length) return {};
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new HttpError(400, 'BAD_JSON', '请求格式错误');
    }
  }
  function sendJson(response, status, value) {
    const text = JSON.stringify(value);
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(text);
  }

  function safeStaticPath(pathname) {
    let rel = '';
    try {
      rel = decodeURIComponent(pathname.slice('/assets/'.length));
    } catch {
      return null;
    }
    const cleaned = normalize(rel).replace(/^([/\\])+/, '');
    if (!cleaned || cleaned.includes('..') || cleaned.includes('\\')) return null;
    const full = join(clientDir, cleaned);
    if (full !== clientDir && !full.startsWith(clientDir + sep)) return null;
    return full;
  }

  async function handleApi(request, response, url) {
    const method = request.method || 'GET';
    const parts = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    const api = parts.slice(1);

    if (api[0] === 'health' && method === 'GET') return sendJson(response, 200, { ok: true });

    if (api[0] === 'settings') {
      if (method === 'GET') {
        const settings = await readSettings();
        let defaultKey = settings.defaultModel || '';
        try {
          const catalog = await loadModels(false);
          if (!defaultKey || !catalog.list.some((m) => m.key === defaultKey)) defaultKey = catalog.defaultKey || defaultKey;
        } catch (error) {
          context.logger.warn('models.failed', { message: String(error?.message || '').slice(0, 160) });
        }
        return sendJson(response, 200, { defaultModel: defaultKey, modelSource: 'mcode' });
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        let next = '';
        if (typeof body.defaultModel === 'string' && body.defaultModel.trim()) {
          const key = body.defaultModel.trim().slice(0, 160);
          let catalog = null;
          try { catalog = await loadModels(false); } catch { catalog = null; }
          if (catalog && catalog.list.length && !catalog.list.some((m) => m.key === key)) {
            throw new HttpError(400, 'MODEL_NOT_FOUND', '所选模型当前不可用，请重新选择');
          }
          next = key;
        }
        await withLock(async () => {
          const cur = await readSettings();
          await writeJsonAtomic(paths.settings, { ...cur, defaultModel: next });
        });
        let effective = next;
        try {
          const catalog = await loadModels(false);
          if (!effective || !catalog.list.some((m) => m.key === effective)) effective = catalog.defaultKey || effective;
        } catch { /* ignore */ }
        return sendJson(response, 200, { defaultModel: effective, modelSource: 'mcode' });
      }
    }

    if (api[0] === 'models' && method === 'GET') {
      let list = [];
      let defaultKey = '';
      try {
        const catalog = await loadModels(url.searchParams.get('refresh') === '1');
        list = catalog.list;
        defaultKey = catalog.defaultKey;
      } catch (error) {
        context.logger.warn('models.failed', { message: String(error?.message || '').slice(0, 160) });
      }
      return sendJson(response, 200, { models: list, defaultModel: defaultKey });
    }

    if (api[0] === 'translate-selection' && method === 'POST') {
      const body = await readJsonBody(request);
      const text = String(body?.text || '').trim();
      if (!text) throw new HttpError(400, 'EMPTY_TEXT', '没有选中文字');
      if (text.length > 5000) throw new HttpError(400, 'TOO_LONG', '选中的文字太长，请分段翻译');
      let article = null;
      if (body?.articleId) {
        try { article = await findArticle(String(body.articleId)); } catch { article = null; }
      }
      const modelKey = await modelKeyFor(article);
      const translation = await translateSelection(text, article?.title || '', modelKey);
      return sendJson(response, 200, { translation });
    }

    if (api[0] === 'memory') {
      if (method === 'GET') {
        const mem = await readJson(paths.memory, {});
        return sendJson(response, 200, {
          terms: Array.isArray(mem.terms) ? mem.terms : [],
          interests: Array.isArray(mem.interests) ? mem.interests : [],
          preferences: Array.isArray(mem.preferences) ? mem.preferences : [],
          articles: Array.isArray(mem.articles) ? mem.articles : [],
          pending: memoryJobs.pending > 0,
        });
      }
      if (method === 'DELETE') {
        if (api.length === 1) {
          await withLock(() => writeJsonAtomic(paths.memory, { terms: [], interests: [], preferences: [], articles: [] }));
          return sendJson(response, 200, { ok: true });
        }
        const kind = api[1];
        const entryId = api[2];
        if (!['terms', 'interests', 'preferences', 'articles'].includes(kind) || !entryId) throw new HttpError(400, 'BAD_REQUEST', '参数错误');
        await withLock(async () => {
          const mem = await readJson(paths.memory, {});
          const list = Array.isArray(mem[kind]) ? mem[kind] : [];
          mem[kind] = list.filter((x) => x.id !== entryId);
          await writeJsonAtomic(paths.memory, mem);
        });
        return sendJson(response, 200, { ok: true });
      }
    }

    if (api[0] === 'articles') {
      if (api.length === 1) {
        if (method === 'GET') return sendJson(response, 200, { articles: await readArticles() });
        if (method === 'POST') {
          const name = String(url.searchParams.get('name') || 'paper.pdf').slice(0, 200);
          const pageCount = Math.max(0, Math.min(9999, parseInt(url.searchParams.get('pages') || '0', 10) || 0));
          const buf = await readBody(request, MAX_PDF_BYTES);
          if (buf.length < 5 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
            throw new HttpError(400, 'NOT_PDF', '文件不是有效的 PDF');
          }
          const id = randomBytes(4).toString('hex');
          const title = name.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').trim().slice(0, 160) || '未命名文献';
          const article = { id, title, fileName: name, size: buf.length, pageCount, addedAt: Date.now(), lastPage: 1, model: '', agentSessionId: '' };
          await withLock(async () => {
            await writeFile(join(paths.pdfs, id + '.pdf'), buf);
            const list = await readArticles();
            list.push(article);
            await writeJsonAtomic(paths.articles, list);
          });
          return sendJson(response, 200, { article });
        }
      }
      if (api.length >= 2) {
        const id = api[1];
        const article = await findArticle(id);
        if (api.length === 2) {
          if (method === 'GET') return sendJson(response, 200, { article });
          if (method === 'PATCH') {
            const body = await readJsonBody(request);
            return withLock(async () => {
              const list = await readArticles();
              const target = list.find((x) => x.id === id);
              if (!target) throw new HttpError(404, 'ARTICLE_NOT_FOUND', '找不到这篇文献');
              if (typeof body.title === 'string' && body.title.trim()) target.title = body.title.trim().slice(0, 160);
              if (Number.isFinite(Number(body.pageCount)) && Number(body.pageCount) > 0) target.pageCount = Math.min(9999, Math.floor(Number(body.pageCount)));
              if (Number.isFinite(Number(body.lastPage)) && Number(body.lastPage) > 0) target.lastPage = Math.min(9999, Math.floor(Number(body.lastPage)));
              if (typeof body.model === 'string') target.model = body.model.trim().slice(0, 160);
              await writeJsonAtomic(paths.articles, list);
              return sendJson(response, 200, { article: target });
            });
          }
          if (method === 'DELETE') {
            await withLock(async () => {
              const list = await readArticles();
              await writeJsonAtomic(paths.articles, list.filter((x) => x.id !== id));
            });
            await rm(join(paths.pdfs, id + '.pdf'), { force: true });
            await rm(join(paths.chats, id + '.json'), { force: true });
            await rm(join(paths.pages, id + '.json'), { force: true });
            return sendJson(response, 200, { ok: true });
          }
        }
        if (api.length === 3 && api[2] === 'file' && method === 'GET') {
          const buf = await readFile(join(paths.pdfs, id + '.pdf'));
          response.writeHead(200, { 'content-type': 'application/pdf', 'content-length': buf.length, 'cache-control': 'no-store' });
          response.end(buf);
          return;
        }
        if (api.length === 3 && api[2] === 'chat') {
          if (method === 'GET') return sendJson(response, 200, { messages: await readChat(id) });
          if (method === 'POST') {
            const body = await readJsonBody(request);
            const result = await handleChat(article, body);
            return sendJson(response, 200, result);
          }
          if (method === 'DELETE') {
            await withLock(() => writeJsonAtomic(join(paths.chats, id + '.json'), []));
            if (article.agentSessionId) await saveArticleSession(id, '');
            return sendJson(response, 200, { messages: [] });
          }
        }
        if (api.length === 3 && api[2] === 'pages' && method === 'GET') {
          const pages = await readPages(id);
          const summary = Object.values(pages).map((p) => ({ page: p.page, translatedAt: p.translatedAt, model: p.model, count: p.paragraphs?.length || 0 }));
          return sendJson(response, 200, { pages: summary });
        }
        if (api.length === 4 && api[2] === 'pages' && method === 'GET') {
          const pageNo = parseInt(api[3], 10);
          const pages = await readPages(id);
          const data = pages[String(pageNo)] || null;
          return sendJson(response, 200, { page: data });
        }
        if (api.length === 5 && api[2] === 'pages' && api[4] === 'translate' && method === 'POST') {
          const pageNo = parseInt(api[3], 10);
          if (!Number.isFinite(pageNo) || pageNo < 1) throw new HttpError(400, 'BAD_PAGE', '页码无效');
          const body = await readJsonBody(request);
          const result = await handleTranslatePage(article, pageNo, body);
          return sendJson(response, 200, result);
        }
      }
    }

    throw new HttpError(404, 'NOT_FOUND', '接口不存在');
  }

  async function serveStatic(response, pathname) {
    const filePath = safeStaticPath(pathname);
    if (!filePath) {
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    try {
      const info = await stat(filePath);
      if (!info.isFile()) throw new Error('not a file');
      const buf = await readFile(filePath);
      const type = STATIC_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream';
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      response.end(buf);
    } catch {
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'not_found' }));
    }
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url || '/', 'http://miniapp.local');
      const pathname = url.pathname;
      if (request.method === 'GET' && (pathname === '/reader' || pathname === '/')) {
        const html = await readFile(join(clientDir, 'index.html'));
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        response.end(html);
        return;
      }
      if (request.method === 'GET' && pathname.startsWith('/assets/')) {
        await serveStatic(response, pathname);
        return;
      }
      if (pathname.startsWith('/api/')) {
        await handleApi(request, response, url);
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'not_found' }));
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const code = error instanceof HttpError ? error.code : 'INTERNAL';
      const message = error instanceof HttpError ? error.message : '服务内部错误，请稍后重试';
      if (!(error instanceof HttpError)) {
        context.logger.error('request.failed', { message: String(error?.message || error).slice(0, 300) });
      }
      if (!response.headersSent) {
        sendJson(response, status, { error: { code, message } });
      } else {
        response.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', onError);
      resolve(undefined);
    });
  });
  context.logger.info('miniapp.paper-reader.listening');

  let disposal;
  const dispose = () => {
    if (disposal) return disposal;
    context.signal.removeEventListener('abort', onAbort);
    disposal = new Promise((resolve) => {
      server.close(() => resolve(undefined));
      setTimeout(resolve, 1500).unref?.();
    });
    return disposal;
  };
  const onAbort = () => { void dispose(); };
  context.signal.addEventListener('abort', onAbort, { once: true });
  if (context.signal.aborted) await dispose();
  return { dispose };
}
