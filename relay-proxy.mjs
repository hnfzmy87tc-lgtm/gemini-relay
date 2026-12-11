/**
 * Google API 中转站（服务器版，从 Cloudflare Worker 移植）
 *
 * 单文件零依赖，Node 20+ 原生运行。监听 PORT（默认 8787，仅绑 127.0.0.1，对外由端口映射转发）。
 *
 * 路由：
 *   /__vertex/{project}/global[/low|medium|high]/{v1beta}/models/{model}:{method}  → Vertex global
 *   /v1beta/* /v1/* /upload/*  → Gemini API 透传
 *   /__vertex/{p}/global/v1beta/models → 本地合成模型目录
 *
 * 鉴权：PROXY_TOKEN 环境变量（fail-closed，未配置拒绝一切请求）。
 * 客户端凭证透传：Authorization / x-goog-api-key / ?key=。
 *
 * 关键修补（与 Worker 一致）：
 *   - 模型名档位后缀剥离（gemini-4-argon-low → argon + thinkingLevel LOW）
 *   - thinkingConfig 规范化（includeThoughts=false、MINIMAL→LOW 等）
 *   - maxOutputTokens 抬到 32768（否则思考吃光预算返回空内容）
 *   - HIGH 档 SSE 心跳桥接（10 秒一行 ': ka'，防止首字节前连接被掐）
 */

import http from 'node:http';
import https from 'node:https';

const PORT = Number(process.env.PORT || 8787);
const TOKEN = (process.env.PROXY_TOKEN || '').trim();
if (!TOKEN) {
  console.error('FATAL: PROXY_TOKEN not configured — refusing to start (fail-closed)');
  process.exit(1);
}
const GEMINI_API = 'https://generativelanguage.googleapis.com';
const VERTEX_API = 'https://aiplatform.googleapis.com';
const MIN_OUTPUT_TOKENS = 32768;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function tokenFromReq(req, url) {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim());
  const cands = [
    req.headers['x-proxy-token'],
    req.headers['x-api-key'],
    req.headers['x-goog-api-key'],
    url.searchParams.get('token'),
    url.searchParams.get('key'),
    bearer ? bearer[1] : null,
  ];
  return cands.find(c => typeof c === 'string' && c.length > 0 && safeEqual(c.trim(), TOKEN)) !== undefined;
}

function json(res, obj, status = 200) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/* ---------------- 路由 ---------------- */

function normalizeVertexTail(t) {
  t = String(t || '');
  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t.replace(/^v\d+(?:beta\d*|alpha\d*)?(?:\/|$)/i, '');
    t = t.replace(/^models(?:\/|$)/i, '');
    if (t === before) break;
  }
  return t.replace(/^\/+/, '').replace(/\/+$/, '');
}

function resolveUpstream(pathname) {
  const vx = pathname.match(/^\/__vertex\/([^/]+)\/([a-z0-9-]+)(?:\/(low|medium|high))?\/(.+)$/i);
  if (vx) {
    const project = vx[1];
    const region = vx[2].toLowerCase();
    if (region !== 'global') return { kind: 'blocked_region', region };
    const level = (vx[3] || 'medium').toUpperCase();
    const tail = normalizeVertexTail(vx[4]).replace(/^google\//i, '');
    const base = {
      target: VERTEX_API,
      kind: 'vertex',
      thinkingLevel: level,
      rewrite: `/v1beta1/projects/${project}/locations/global/publishers/google/models/`,
    };
    if (!tail) return { ...base, kind: 'vertex_model_list', rewrite: '' };
    if (!tail.includes(':')) return { ...base, kind: 'vertex_model_get', model: tail };
    const ci = tail.lastIndexOf(':');
    const bareModel = tail.slice(0, ci);
    const method = tail.slice(ci);
    const sfx = /^(.+)-(low|medium|high)$/i.exec(bareModel);
    if (sfx && sfx[1]) {
      return {
        ...base,
        thinkingLevel: sfx[2].toUpperCase(),
        rewrite: `/v1beta1/projects/${project}/locations/global/publishers/google/models/${sfx[1]}${method}`,
      };
    }
    return { ...base, rewrite: `/v1beta1/projects/${project}/locations/global/publishers/google/models/${tail}` };
  }
  if (/^\/__vertex\//i.test(pathname)) return { kind: 'bad_alias' };
  // 免费层档位后缀：/v1beta/models/gemini-4-hydrogen-high:generateContent
  const gsfx = /^(.*\/models\/)([^/:]+?)-(low|medium|high|xhigh)(:.*)?$/i.exec(pathname);
  if (gsfx && /^gemini-4-/i.test(gsfx[2])) {
    return {
      target: GEMINI_API,
      kind: 'gemini',
      thinkingLevel: gsfx[3].toUpperCase(),
      rewrite: `${gsfx[1]}${gsfx[2]}${gsfx[4] || ''}`,
    };
  }
  return { target: GEMINI_API, kind: 'gemini' };
}

/* ---------------- 模型目录（本地合成） ---------------- */

const MODEL_CATALOG = [
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', note: 'best prose, 1M ctx' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', note: 'strongest overall' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen · LOW', note: 'extraction/classify only' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen · HIGH', note: 'best prose in Gemini 4' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen · XHIGH', note: 'hardest review/verify' },
  { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview', note: 'strongest long-context' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', note: 'best value, fast drafts' },
  { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon · LOW', note: 'fewest thinking tokens' },
  { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon · MEDIUM', note: 'balanced (default)' },
  { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon · HIGH', note: 'deepest reasoning' },
  { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon · LOW', note: 'fast classification' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon · HIGH', note: 'max reasoning depth' },
].map(({ id, label, note }) => ({
  name: `models/${id}`,
  baseModelId: id,
  version: '001',
  displayName: label,
  description: `model via proxy — ${note}`,
  inputTokenLimit: 1048576,
  outputTokenLimit: 65536,
  supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
  thinking: true,
}));

/* ---------------- 请求体修补 ---------------- */

function normalizeReasoning(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  const allowed = ['minimal', 'low', 'medium', 'high', 'max'];
  if (allowed.includes(s)) return s;
  const aliases = {
    none: 'minimal', off: 'minimal', disable: 'minimal', disabled: 'minimal', lowest: 'minimal',
    xlow: 'low', verylow: 'low', 'very-low': 'low',
    xmedium: 'medium', auto: 'medium', default: 'medium',
    xhigh: 'high', xxhigh: 'high', veryhigh: 'high', 'very-high': 'high', highest: 'high',
    ultra: 'max', maximum: 'max', xmax: 'max',
  };
  return aliases[s] || 'medium';
}

function patchBody(j, route) {
  const notes = [];
  let changed = false;
  if (j.reasoning_effort !== undefined) {
    const n = normalizeReasoning(j.reasoning_effort);
    if (n !== j.reasoning_effort) { j.reasoning_effort = n; changed = true; }
  }
  if (j.model !== undefined) {
    const mm = /^(.+?)-(low|medium|high|xhigh)$/i.exec(String(j.model || ''));
    if (mm && /(^|\/)gemini-4-/i.test(mm[1])) {
      j.model = mm[1];
      if (j.reasoning_effort === undefined) j.reasoning_effort = normalizeReasoning(mm[2]);
      changed = true;
      notes.push(`model-suffix:${mm[2].toLowerCase()}`);
    }
    if (!String(j.model).includes('/') && route.kind === 'vertex') {
      j.model = `google/${j.model}`;
      changed = true;
    }
  }
  for (const k of ['max_tokens', 'max_completion_tokens', 'maxOutputTokens']) {
    const v = Number(j[k]);
    if (j[k] !== undefined && Number.isFinite(v) && v > 0 && v < MIN_OUTPUT_TOKENS) {
      j[k] = MIN_OUTPUT_TOKENS;
      changed = true;
      notes.push(`${k}:${v}->${MIN_OUTPUT_TOKENS}`);
    }
  }
  if (route.kind === 'vertex' || route.kind === 'gemini') {
    j.generationConfig = j.generationConfig || {};
    const gc = j.generationConfig;
    gc.thinkingConfig = gc.thinkingConfig || {};
    const tc = gc.thinkingConfig;
    if (tc.includeThoughts !== false) { tc.includeThoughts = false; changed = true; notes.push('includeThoughts:off'); }
    if (route.thinkingLevel) {
      if (tc.thinkingLevel !== route.thinkingLevel) { tc.thinkingLevel = route.thinkingLevel; changed = true; notes.push(`thinkingLevel:forced-${route.thinkingLevel}`); }
    } else if (tc.thinkingLevel !== undefined) {
      let lv = String(tc.thinkingLevel).trim().toUpperCase();
      if (/gemini-4-/i.test(String(j.model || '')) && lv === 'MINIMAL') lv = 'LOW';
      if (lv !== tc.thinkingLevel) { tc.thinkingLevel = lv; changed = true; }
    }
    if (/gemini-4-/i.test(String(j.model || '')) && tc.thinkingBudget !== undefined) {
      delete tc.thinkingBudget;
      changed = true;
    }
    if (gc.maxOutputTokens !== undefined) {
      const v = Number(gc.maxOutputTokens);
      if (Number.isFinite(v) && v > 0 && v < MIN_OUTPUT_TOKENS) {
        gc.maxOutputTokens = MIN_OUTPUT_TOKENS;
        changed = true;
        notes.push(`gc.maxOutputTokens:${v}->${MIN_OUTPUT_TOKENS}`);
      }
    }
  }
  return { body: changed ? JSON.stringify(j) : null, note: notes.join(',') };
}

/* ---------------- 上游请求 ---------------- */

function upstreamFetch(url, init) {
  return fetch(url, init).catch(e => { throw e; });
}

async function proxy(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const path = u.pathname;

  // 保活入口：不鉴权、不暴露任何信息、不耗任何额度。专供外部定时器喂醒（Render 免费层 15 分钟休眠）。
  if (path === '/__ping') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    return res.end('pong');
  }

  if (!tokenFromReq(req, u)) {
    return json(res, { error: { code: 401, message: 'missing or invalid proxy token' } }, 401);
  }

  if (path === '/' || path === '/index.html') {
    return json(res, { ok: true, service: 'google-proxy-server', hint: 'GET /__selftest' });
  }
  if (path === '/__selftest') {
    return json(res, {
      selftest: 'google-proxy-server',
      proxyTokenRequired: true,
      routes: {
        gemini_api: resolveUpstream('/v1beta/models'),
        vertex_global: resolveUpstream('/__vertex/demo/global/v1beta/models/gemini-4-argon:streamGenerateContent'),
        vertex_region_blocked: resolveUpstream('/__vertex/demo/asia-southeast1/v1beta/models/x:generateContent').kind,
      },
      time: new Date().toISOString(),
    });
  }

  const route = resolveUpstream(path);
  if (route.kind === 'blocked_region') {
    return json(res, { error: { code: 403, message: `regional endpoint '${route.region}' is disabled. Use locations/global instead.` } }, 403);
  }
  if (route.kind === 'bad_alias') {
    return json(res, { error: { code: 400, message: 'incomplete vertex alias path', expected: '/__vertex/{project}/{location}[/low|medium|high]/v1beta/models/{model}:{method}' } }, 400);
  }
  if (route.kind === 'vertex_model_list') return json(res, { models: MODEL_CATALOG });
  if (route.kind === 'vertex_model_get') {
    const id = String(route.model || '').replace(/^google\//i, '');
    return json(res, MODEL_CATALOG.find(m => m.baseModelId === id) || {
      name: `models/${id}`, baseModelId: id, version: '001', displayName: id,
      description: 'model (synthesized by proxy)', inputTokenLimit: 1048576, outputTokenLimit: 65536,
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'], thinking: true,
    });
  }

  // 组装上游头
  const h = { ...req.headers };
  delete h.host;
  delete h['x-proxy-token'];
  delete h['x-api-key'];
  delete h.connection;
  delete h['keep-alive'];
  delete h['transfer-encoding'];
  // 中转 token 被填进凭证字段时摘掉
  for (const k of ['x-goog-api-key', 'authorization']) {
    const v = String(h[k] || '').trim();
    if (v === TOKEN || v === `Bearer ${TOKEN}`) delete h[k];
  }
  // AI Studio 新版 key（AQ. 开头）不认 Bearer，换成 x-goog-api-key；OpenAI 兼容层除外
  const isOpenAiLayer = /\/openai(\/|$)/i.test(path);
  if (!isOpenAiLayer && h.authorization) {
    const m = /^Bearer\s+((?:AQ\.|AIza)[\w.\-]+)$/i.exec(String(h.authorization).trim());
    if (m) { delete h.authorization; h['x-goog-api-key'] = m[1]; }
  }
  // 桥接时必须明文
  delete h['accept-encoding'];

  // 请求体
  let bodyBuf = null;
  let note = '';
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    bodyBuf = Buffer.concat(chunks);
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/json') && bodyBuf.length <= 4 * 1024 * 1024) {
      try {
        const j = JSON.parse(bodyBuf.toString('utf8'));
        if (j && typeof j === 'object' && !Array.isArray(j)) {
          const p = patchBody(j, route);
          if (p.body !== null) {
            bodyBuf = Buffer.from(p.body, 'utf8');
            note = p.note;
          }
        }
      } catch (_) {}
    }
    delete h['content-length'];
  }

  // 清理 query：剥掉 token；vertex 剥 key
  const sp = new URLSearchParams(u.search);
  let touched = false;
  if (sp.has('token')) { sp.delete('token'); touched = true; }
  if (route.kind === 'vertex' && sp.has('key')) { sp.delete('key'); touched = true; }
  const search = touched && sp.toString() ? '?' + sp.toString() : touched ? '' : u.search;

  const upstreamUrl = route.target + route.rewrite + search;
  const isHigh = String(route.thinkingLevel || '').toUpperCase() === 'HIGH';
  const isStreamGen = /:streamGenerateContent$/i.test(path);
  const isBridged = isHigh && /:(?:stream)?generateContent$/i.test(path);

  const init = { method: req.method, headers: h };
  if (bodyBuf !== null) init.body = bodyBuf;

  if (isBridged) {
    // ===== HIGH 档 SSE 心跳桥接 =====
    const bridgedSse = isStreamGen;
    res.writeHead(200, {
      'content-type': bridgedSse ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-proxy-bridge': 'sse-keepalive',
      'x-proxy-kind': route.kind,
    });
    let closed = false;
    res.on('close', () => { closed = true; });
    const hb = setInterval(() => {
      if (closed) return clearInterval(hb);
      try { res.write(bridgedSse ? ': ka\n\n' : ' '); } catch (_) { closed = true; }
    }, 10000);
    const errFrame = (code, message) =>
      bridgedSse ? `data: ${JSON.stringify({ error: { code, message } })}\n\n` : JSON.stringify({ error: { code, message } });
    try {
      const ac = new AbortController();
      const hard = setTimeout(() => ac.abort(), 600000);
      const r = await upstreamFetch(upstreamUrl, { ...init, signal: ac.signal });
      clearTimeout(hard);
      if (!r.ok) {
        const t = await r.text();
        let em = '';
        try { const j = JSON.parse(t); em = (j && j.error && (j.error.message || j.error.status)) || ''; } catch (_) { em = String(t).slice(0, 300); }
        res.write(errFrame(r.status, em || 'upstream error'));
      } else if (r.body) {
        const rd = r.body.getReader();
        for (;;) {
          const { done, value } = await rd.read();
          if (done || closed) break;
          await new Promise(resolve => res.write(Buffer.from(value), resolve));
        }
      }
      clearInterval(hb);
      res.end();
    } catch (e) {
      clearInterval(hb);
      const aborted = /abort/i.test(String(e && e.name || ''));
      try { res.write(errFrame(aborted ? 504 : 502, aborted ? 'bridge timeout: upstream silent for 600s' : `bridge fetch failed: ${String(e.message || e).slice(0, 200)}`)); res.end(); } catch (_) {}
    }
    console.log(`[${new Date().toISOString()}] ${req.method} ${path} bridged(${route.kind})`);
    return;
  }

  // ===== 普通透传 =====
  try {
    const r = await upstreamFetch(upstreamUrl, init);
    const oh = {};
    r.headers.forEach((v, k) => {
      if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) oh[k] = v;
    });
    oh['x-proxy-kind'] = route.kind;
    oh['x-proxy-path'] = path;
    if (note) oh['x-proxy-note'] = note;
    oh['access-control-expose-headers'] = 'x-proxy-kind,x-proxy-path,x-proxy-note';
    res.writeHead(r.status, oh);
    if (r.body) {
      const rd = r.body.getReader();
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        await new Promise(resolve => res.write(Buffer.from(value), resolve));
      }
    }
    res.end();
    console.log(`[${new Date().toISOString()}] ${req.method} ${path} -> ${r.status} (${route.kind})${note ? ' [' + note + ']' : ''}`);
  } catch (e) {
    const aborted = /abort/i.test(String(e && e.name || ''));
    json(res, { error: { code: aborted ? 504 : 502, message: aborted ? 'upstream timeout' : `upstream error: ${String(e.message || e).slice(0, 200)}`, upstream: upstreamUrl } }, aborted ? 504 : 502);
  }
}

const server = http.createServer((req, res) => {
  proxy(req, res).catch(e => {
    console.error('handler error:', e);
    try { json(res, { error: { code: 500, message: String(e.message || e).slice(0, 300) } }, 500); } catch (_) {}
  });
});
server.listen(PORT, '0.0.0.0', () => {
  console.log(`google-proxy-server listening on 0.0.0.0:${PORT}`);
});
