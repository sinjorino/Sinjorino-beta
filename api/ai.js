const crypto = require('crypto');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const ADM_COOKIE = 'sj_adm';
const UA = 'SinjorinoBot/3.0 (https://sinjorino.vercel.app; sinjorino.eg@gmail.com)';

const MODELS = {
  groqFast: process.env.GROQ_LITE_MODEL || 'openai/gpt-oss-20b',
  groqSmart: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  groqAlt: process.env.GROQ_FALLBACK_MODEL || 'qwen/qwen3.8-27b',
  geminiFast: process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite',
  geminiSmart: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  geminiTts: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts',
  openRouterVis: process.env.OPENROUTER_VISION_MODEL || 'google/gemini-3.5-flash-lite',
};

const BREAKERS = (globalThis.__sinjorinoBreakers = globalThis.__sinjorinoBreakers || {});
const USAGE_MEM = (globalThis.__sinjorinoUsage = globalThis.__sinjorinoUsage || {});
const LOGIN_FAILS = (globalThis.__sinjorinoLoginFails = globalThis.__sinjorinoLoginFails || {});

const getBreaker = id => (BREAKERS[id] ||= { state: 'CLOSED', fails: 0, openUntil: 0, lastErr: '' });

function todayKey() {
  return new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
}

function setSecurityCors(req, res) {
  const origin = String(req.headers?.origin || '');
  const host = String(req.headers?.host || '');
  const sameHost = host && (origin === `https://${host}` || origin === `http://${host}`);
  const allowed =
    sameHost ||
    origin === 'https://sinjorino.vercel.app' ||
    /^https:\/\/sinjorino-[a-z0-9-]+\.vercel\.app$/i.test(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

  if (origin && allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
}

function getClientIp(req) {
  const xf = req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
  return String(xf).split(',')[0].trim();
}

function safeCompare(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const ha = crypto.createHash('sha256').update(sa).digest();
  const hb = crypto.createHash('sha256').update(sb).digest();
  return crypto.timingSafeEqual(ha, hb) && sa.length === sb.length;
}

function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{16,}|sb_secret_[A-Za-z0-9_-]+)\b/g, '[OCULTO]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [OCULTO]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[JWT_OCULTO]');
}

function checkLoginLimit(ip) {
  const rec = LOGIN_FAILS[ip];
  if (!rec || Date.now() >= rec.until) return { ok: true, waitSec: 0 };
  return { ok: false, waitSec: Math.max(1, Math.ceil((rec.until - Date.now()) / 1000)) };
}

function noteLoginFail(ip) {
  const rec = (LOGIN_FAILS[ip] ||= { fails: 0, until: 0 });
  if (Date.now() >= rec.until) rec.fails = 0;
  rec.fails += 1;
  if (rec.fails >= 5) rec.until = Date.now() + 5 * 60_000;
}

function getAdminSecret() {
  return process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD || SUPABASE_SERVICE_KEY || 'sinjorino-fallback-secret';
}

function signAdminToken() {
  const payload = Buffer.from(JSON.stringify({ role: 'admin', exp: Date.now() + 2 * 3600_000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', getAdminSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAdmin(req) {
  try {
    const token = String(req.headers?.['x-admin-token'] || req.headers?.['X-Admin-Token'] || '').trim();
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!payload || !sig) return false;
    const expectedSig = crypto.createHmac('sha256', getAdminSecret()).update(payload).digest('base64url');
    if (!safeCompare(sig, expectedSig)) return false;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data?.role === 'admin' && Number(data?.exp) > Date.now();
  } catch {
    return false;
  }
}

async function sbServiceFetch(path, opts = {}) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    if (opts.method && opts.method !== 'GET') throw new Error('SUPABASE_SERVICE_KEY não configurada na Vercel.');
    return [];
  }
  const headers = {
    apikey: SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
    'Content-Type': 'application/json',
    ...(opts.headers || {}),
  };
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers,
    signal: opts.signal || AbortSignal.timeout(4500),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => '');
    throw httpErr(`Supabase (${r.status}): ${msg.slice(0, 140)}`, r.status);
  }
  if (r.status === 204) return null;
  const txt = await r.text();
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

async function logUserEvent({ userKey, userId, email, loginProvider, tipo, alvo, detalhe, ip, lat, lon, locPrecisao }) {
  const row = {
    user_key: String(userKey || 'anon').slice(0, 80),
    user_id: userId || null,
    email: email || null,
    provedor_login: loginProvider || 'google',
    tipo: tipo || 'clique',
    alvo: String(alvo || '').slice(0, 80),
    detalhe: String(detalhe || '').slice(0, 400),
    ip: ip ? String(ip).slice(0, 80) : null,
  };
  if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))) {
    row.lat = Number(lat);
    row.lon = Number(lon);
    if (Number.isFinite(Number(locPrecisao))) row.loc_precisao = Math.round(Number(locPrecisao));
  }
  try {
    await sbServiceFetch('eventos_usuario', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(row),
    });
  } catch (err) {
    console.error('[logUserEvent]', err?.message || err);
    if (/(ip|lat|lon|loc_precisao)/i.test(String(err?.message || ''))) {
      delete row.ip; delete row.lat; delete row.lon; delete row.loc_precisao;
      await sbServiceFetch('eventos_usuario', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify(row),
      }).catch(() => null);
    }
  }
}

async function verifyAndSaveTeaching({ pergunta, resposta, autorId, autorNome }) {
  const qRaw = String(pergunta || '').trim().slice(0, 160);
  const aRaw = String(resposta || '').trim().slice(0, 400);
  if (!aRaw || aRaw.length < 3) return { approved: false, reason: 'Resposta muito curta.' };

  const sys = 'Você modera o Mapa dos Usuários do Sinjorino. Avalie o ensinamento e responda SOMENTE JSON válido: {"approved":true/false,"categoria":"1 palavra","pergunta":"tema curto","resposta":"resposta clara e correta","motivo":"motivo curto se reprovar"}. Reprove spam, ofensa, dado pessoal ou informação falsa.';
  const prompt = `Tema: "${qRaw || 'deduzir pelo conteúdo'}"\nResposta: "${aRaw}"`;

  try {
    const r = await runFailover([
      { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, sys, [{ role: 'user', content: prompt }], 220, 5000) },
      { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, sys, [{ role: 'user', content: prompt }], 220, 5000) },
    ]);
    const parsed = safeParseJSON(r.text);
    if (!parsed || !parsed.approved) return { approved: false, reason: parsed?.motivo || 'Conteúdo inválido ou impreciso.' };
    const finalQ = String(parsed.pergunta || qRaw || 'Conhecimento').slice(0, 140);
    const finalA = String(parsed.resposta || aRaw).slice(0, 400);
    const cat = String(parsed.categoria || 'Geral').slice(0, 30);
    const nome = String(autorNome || 'Usuário').slice(0, 60);

    try {
      await sbServiceFetch('mapa_usuarios', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ autor_id: autorId || null, autor_nome: nome, categoria: cat, pergunta: finalQ, resposta: finalA }),
      });
    } catch {
      await sbServiceFetch('mapa_usuarios', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ autor_nome: nome, categoria: cat, pergunta: finalQ, resposta: finalA }),
      });
    }
    return { approved: true, categoria: cat, pergunta: finalQ, resposta: finalA };
  } catch (err) {
    return { approved: false, reason: err?.message || 'Erro ao verificar.' };
  }
}

function isBreakerOpen(id) {
  const b = getBreaker(id);
  if (b.state !== 'OPEN') return false;
  if (Date.now() >= b.openUntil) { b.state = 'HALF_OPEN'; return false; }
  return true;
}

function recordSuccess(id) {
  const b = getBreaker(id);
  b.state = 'CLOSED'; b.fails = 0; b.openUntil = 0; b.lastErr = '';
}

function recordFailure(id, err) {
  const b = getBreaker(id), status = err?.status || 0;
  b.fails += 1; b.lastErr = String(err?.message || err || 'erro').slice(0, 120);
  if (err?.noKey || status === 401 || status === 403) { b.state = 'OPEN'; b.openUntil = Date.now() + 10 * 60_000; return; }
  if (status === 429) { b.state = 'OPEN'; b.openUntil = Date.now() + Math.min(5 * 60_000, err?.retryAfterMs || 60_000); return; }
  if (b.state === 'HALF_OPEN' || b.fails >= 2) { b.state = 'OPEN'; b.openUntil = Date.now() + 30_000; }
}

function getBreakerStatus() {
  const out = {};
  for (const [k, v] of Object.entries(BREAKERS)) {
    out[k] = { state: v.state, fails: v.fails, cooldownSec: v.state === 'OPEN' ? Math.max(0, Math.ceil((v.openUntil - Date.now()) / 1000)) : 0 };
  }
  return out;
}

async function runFailover(candidates) {
  const errors = [], skipped = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (isBreakerOpen(c.id)) { skipped.push(c.id); continue; }
    try {
      const res = await c.run();
      recordSuccess(c.id);
      return { ...res, id: c.id, failoverUsed: i > 0 || skipped.length > 0, skipped };
    } catch (err) {
      recordFailure(c.id, err);
      errors.push(`${c.id}: ${err?.message || err}`);
    }
  }
  throw new Error('Provedores indisponíveis: ' + errors.join(' | ') + (skipped.length ? ` (pulados: ${skipped.join(',')})` : ''));
}

function httpErr(msg, status, retryAfter) {
  const e = new Error(msg); e.status = status;
  const n = Number(retryAfter);
  if (!Number.isNaN(n) && n > 0) e.retryAfterMs = n * 1000;
  return e;
}
function noKeyErr(name) { const e = new Error(`${name} ausente`); e.noKey = true; return e; }

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body;
}

function getBearer(req) {
  const m = String(req.headers?.authorization || req.headers?.Authorization || '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function getAuthUser(req) {
  const token = getBearer(req);
  if (!token || !SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    const user = await r.json();
    if (!user?.id || user?.is_anonymous || !(user.app_metadata?.providers || []).includes('google')) return null;
    return { user, token };
  } catch { return null; }
}

// Contador atômico no banco: soma qtd só se não passar de max. qtd=0 apenas consulta.
async function consumir(chave, max, qtd = 1) {
  try {
    const n = await sbServiceFetch('rpc/consumir', { method: 'POST', body: JSON.stringify({ p_chave: String(chave).slice(0, 80), p_dia: todayKey(), p_qtd: qtd, p_max: max }) });
    return { ok: Number(n) >= 0 && (qtd > 0 || Number(n) < max), used: Number(n) };
  } catch (e) { console.error('[consumir]', e.message); return { ok: false, used: 0 }; }
}

async function isAuth(req) {
  return Boolean(await getAuthUser(req));
}

async function loadSharedMemory(token, conversaId) {
  const out = { facts: [], history: [] };
  if (!token || !SUPABASE_URL || !SUPABASE_ANON_KEY) return out;
  const grab = async path => {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2000),
      });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };
  const [mems, msgs] = await Promise.all([
    grab('memorias?select=texto&order=id.desc&limit=18'),
    conversaId ? grab(`mensagens?conversa_id=eq.${encodeURIComponent(conversaId)}&select=papel,conteudo&order=id.desc&limit=12`) : null,
  ]);
  if (Array.isArray(mems)) out.facts = mems.map(x => x.texto).filter(Boolean).reverse();
  if (Array.isArray(msgs)) out.history = msgs.reverse().map(m => ({ role: m.papel === 'assistant' ? 'assistant' : 'user', content: String(m.conteudo || '') })).filter(m => m.content);
  return out;
}

async function updateConvTitle(token, conversaId, titulo) {
  if (!token || !conversaId || !titulo || !SUPABASE_URL || !SUPABASE_ANON_KEY) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/conversas?id=eq.${encodeURIComponent(conversaId)}`, {
      method: 'PATCH',
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ titulo: String(titulo).slice(0, 60) }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {}
}

function normMsgs(msgs = []) {
  const out = [];
  for (const m of msgs) {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m?.content || '').trim();
    if (!content) continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n' + content;
    else out.push({ role, content });
    out[out.length - 1].content = out[out.length - 1].content.slice(0, 3800);
  }
  while (out.length && out[0].role !== 'user') out.shift();
  while (out.length && out[out.length - 1].role !== 'user') out.pop();
  return out;
}

async function callGroq(model, system, messages, maxTokens = 750, timeoutMs = 6000) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw noKeyErr('GROQ_API_KEY');
  const body = { model, messages: [{ role: 'system', content: system }, ...normMsgs(messages)], max_tokens: maxTokens, temperature: 0.55 };
  if (/gpt-oss-/i.test(model)) body.reasoning_effort = 'low';
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw httpErr(`Groq ${model} (${r.status})`, r.status, r.headers.get('retry-after'));
  const text = String((await r.json())?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error(`Groq ${model} vazio`);
  return { text, provider: 'groq', model };
}

async function callGemini(model, system, messages, maxTokens = 750, timeoutMs = 7500) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw noKeyErr('GEMINI_API_KEY');
  const isLite = /flash-lite/i.test(model);
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: normMsgs(messages).map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      generationConfig: { maxOutputTokens: maxTokens, thinkingConfig: { thinkingLevel: isLite ? 'MINIMAL' : 'LOW' } },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw httpErr(`Gemini ${model} (${r.status})`, r.status, r.headers.get('retry-after'));
  const text = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error(`Gemini ${model} vazio`);
  return { text, provider: 'gemini', model };
}

function cleanQuery(text) {
  return String(text || '').replace(/[?!.,;:()[\]{}"']/g, ' ')
    .replace(/\b(quem foi|quem [eé]|o que [eé]|oque [eé]|o que s[aã]o|me fale sobre|fale sobre|explique|na wikip[eé]dia|wikipedia|por favor|voc[eê] sabe|sobre|hoje|agora|atualmente|not[ií]cias de|últimas)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 85);
}

async function searchWeb(query) {
  try {
    return await runFailover([
      {
        id: 'tavily',
        run: async () => {
          const key = process.env.TAVILY_API_KEY; if (!key) throw noKeyErr('TAVILY_API_KEY');
          const r = await fetch('https://api.tavily.com/search', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_key: key, query, search_depth: 'basic', max_results: 3, include_answer: true }),
            signal: AbortSignal.timeout(2800),
          });
          if (!r.ok) throw httpErr(`Tavily (${r.status})`, r.status, r.headers.get('retry-after'));
          const d = await r.json();
          const items = (d.results || []).slice(0, 3).map(x => ({ title: String(x.title || x.url).slice(0, 72), url: x.url, snippet: String(x.content || '').replace(/\s+/g, ' ').trim().slice(0, 320) })).filter(x => x.url);
          if (!items.length) throw new Error('Tavily vazio');
          return { answer: d.answer || '', items, src: 'tavily' };
        },
      },
      {
        id: 'exa',
        run: async () => {
          const key = process.env.EXA_API_KEY; if (!key) throw noKeyErr('EXA_API_KEY');
          const r = await fetch('https://api.exa.ai/search', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key },
            body: JSON.stringify({ query, numResults: 3, contents: { text: { maxCharacters: 320 } } }),
            signal: AbortSignal.timeout(2800),
          });
          if (!r.ok) throw httpErr(`Exa (${r.status})`, r.status, r.headers.get('retry-after'));
          const d = await r.json();
          const items = (d.results || []).slice(0, 3).map(x => ({ title: String(x.title || x.url).slice(0, 72), url: x.url, snippet: String(x.text || '').replace(/\s+/g, ' ').trim().slice(0, 320) })).filter(x => x.url);
          if (!items.length) throw new Error('Exa vazio');
          return { answer: '', items, src: 'exa' };
        },
      },
      {
        id: 'gnews',
        run: async () => {
          const q = cleanQuery(query) || String(query || '').slice(0, 75);
          const r = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=pt-BR&gl=BR&ceid=BR:pt-419`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(2000) });
          if (!r.ok) throw httpErr(`GNews (${r.status})`, r.status);
          const xml = await r.text(), items = [], re = /<item>([\s\S]*?)<\/item>/g; let m;
          const dec = s => String(s || '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
          while ((m = re.exec(xml)) !== null && items.length < 3) {
            const title = dec((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
            const url = dec((m[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
            const date = dec((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]).slice(0, 16);
            if (title && url) items.push({ title, url, snippet: `Manchete (${date}): ${title}` });
          }
          if (!items.length) throw new Error('GNews vazio');
          return { answer: '', items, src: 'gnews' };
        },
      },
    ]);
  } catch { return null; }
}

async function fetchWikiLang(q, lang) {
  const sr = await fetch(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=1&utf8=&format=json`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(1800) });
  if (!sr.ok) throw httpErr(`Wiki ${lang} (${sr.status})`, sr.status);
  const hit = ((await sr.json())?.query?.search || [])[0];
  if (!hit?.title) return [];
  const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(1500) });
  if (!r.ok) return [];
  const d = await r.json();
  if (!d?.extract || d.type === 'disambiguation') return [];
  return [{ title: d.title || hit.title, url: d.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`, snippet: String(d.extract).replace(/\s+/g, ' ').trim().slice(0, 480) }];
}

async function searchWiki(text) {
  const q = cleanQuery(text);
  if (q.length < 3 || isBreakerOpen('wiki')) return [];
  try {
    const pt = await fetchWikiLang(q, 'pt');
    const out = pt.length ? pt : await fetchWikiLang(q, 'en');
    recordSuccess('wiki'); return out;
  } catch (e) { recordFailure('wiki', e); return []; }
}

const AZURE_VOICES = { 1: 'pt-BR-FranciscaNeural', 2: 'pt-BR-ThalitaMultilingualNeural', 3: 'pt-BR-AntonioNeural', 4: 'pt-BR-MacerioMultilingualNeural' };
const GEMINI_VOICES = { 1: 'Kore', 2: 'Aoede', 3: 'Puck', 4: 'Charon' };
const escXml = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function pcmToWav(buf, rate = 24000) {
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF') return buf;
  const h = Buffer.alloc(44), len = buf.length;
  h.write('RIFF', 0); h.writeUInt32LE(36 + len, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(len, 40); return Buffer.concat([h, buf]);
}

async function ttsAzure(text, vozN) {
  const key = process.env.AZURE_SPEECH_KEY, region = process.env.AZURE_SPEECH_REGION || 'brazilsouth';
  if (!key) throw noKeyErr('AZURE_SPEECH_KEY');
  const voice = AZURE_VOICES[vozN] || AZURE_VOICES[1];
  const r = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'SinjorinoBussy' },
    body: `<speak version='1.0' xml:lang='pt-BR'><voice name='${voice}'><prosody rate='+8%'>${escXml(text)}</prosody></voice></speak>`,
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw httpErr(`Azure TTS (${r.status})`, r.status, r.headers.get('retry-after'));
  return { buf: Buffer.from(await r.arrayBuffer()), contentType: 'audio/mpeg', provider: 'azure-tts' };
}

async function ttsGemini(text, vozN) {
  const key = process.env.GEMINI_API_KEY; if (!key) throw noKeyErr('GEMINI_API_KEY');
  const voiceName = GEMINI_VOICES[vozN] || GEMINI_VOICES[1];
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODELS.geminiTts)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } } }),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw httpErr(`Gemini TTS (${r.status})`, r.status, r.headers.get('retry-after'));
  const part = ((await r.json())?.candidates?.[0]?.content?.parts || []).find(p => p?.inlineData?.data);
  if (!part) throw new Error('Gemini TTS sem áudio');
  const mime = String(part.inlineData.mimeType || 'audio/L16;rate=24000');
  const rate = Number((mime.match(/rate=(\d+)/i) || [])[1]) || 24000;
  const raw = Buffer.from(part.inlineData.data, 'base64'), isMp3 = /mpeg|mp3/i.test(mime);
  return { buf: isMp3 ? raw : pcmToWav(raw, rate), contentType: isMp3 ? 'audio/mpeg' : 'audio/wav', provider: 'gemini-tts' };
}

function safeParseJSON(raw) {
  const c = String(raw || '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(c); } catch { const m = c.match(/(\[[\s\S]*\]|\{[\s\S]*\})/); try { return m ? JSON.parse(m[1]) : null; } catch { return null; } }
}

module.exports = {
  consumir,
  MODELS, ADM_COOKIE, SUPABASE_URL, SUPABASE_SERVICE_KEY, USAGE_MEM, todayKey,
  setSecurityCors, getClientIp, safeCompare, redactSecrets,
  checkLoginLimit, noteLoginFail, signAdminToken, verifyAdmin,
  parseBody, sbServiceFetch, logUserEvent, verifyAndSaveTeaching,
  getAuthUser, isAuth, loadSharedMemory, updateConvTitle,
  isBreakerOpen, recordSuccess, recordFailure, getBreakerStatus, runFailover,
  callGroq, callGemini, searchWeb, searchWiki, ttsAzure, ttsGemini,
  httpErr, noKeyErr, safeParseJSON,
};
