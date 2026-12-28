const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

const GEMINI_PRIMARY = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const GEMINI_FALLBACK = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.6-flash';
const GEMINI_LITE = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';
const GROQ_PRIMARY = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_FALLBACK = process.env.GROQ_FALLBACK_MODEL || 'qwen/qwen3.8-27b';
const GROQ_LITE = process.env.GROQ_LITE_MODEL || 'openai/gpt-oss-20b';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'google/gemini-3.5-flash-lite';
const UA = 'SinjorinoBot/3.0 (https://sinjorino.vercel.app; sinjorino.eg@gmail.com)';

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body;
}

function getBearer(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || '';
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function getAuthUser(req) {
  const token = getBearer(req);
  if (!token || !SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const user = await r.json();
    return user && user.id ? { user, token } : null;
  } catch { return null; }
}

async function sbFetch(path, token) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token) return null;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(2500),
  });
  if (!r.ok) return null;
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

async function loadSharedMemory(token, conversaId) {
  const out = { facts: [], history: [] };
  if (!token) return out;
  const tasks = [sbFetch('memorias?select=texto&order=id.desc&limit=30', token).catch(() => null)];
  if (conversaId) {
    tasks.push(sbFetch(`mensagens?conversa_id=eq.${encodeURIComponent(conversaId)}&select=papel,conteudo&order=id.desc&limit=24`, token).catch(() => null));
  }
  const [mems, msgs] = await Promise.all(tasks);
  if (Array.isArray(mems)) out.facts = mems.map(x => x.texto).filter(Boolean).reverse();
  if (Array.isArray(msgs)) {
    out.history = msgs.reverse().map(m => ({ role: m.papel === 'assistant' ? 'assistant' : 'user', content: String(m.conteudo || '') })).filter(m => m.content);
  }
  return out;
}

function isSimpleChat(text) {
  const t = String(text || '').trim().toLowerCase();
  return t.length < 40 && /^(oi|ol[aá]|e a[ií]|bom dia|boa tarde|boa noite|tudo bem|como vai|obrigad|valeu|tchau|ok|blz|beleza|quem [eé] voc[eê]|qual seu nome)\b/.test(t);
}

function needsLiveSearch(text) {
  const t = String(text || '').trim().toLowerCase();
  if (t.length < 6 || /^(ensinar:|\/imagem|\/img|\/som|\/audio)/.test(t) || isSimpleChat(t)) return false;
  return /\b(hoje|ontem|agora|atual|atualmente|recente|recentes|not[ií]cia|not[ií]cias|novidade|lan[çc]amento|vers[aã]o|pre[çc]o|cota[çc][aã]o|d[oó]lar|euro|bitcoin|tempo|clima|previs[aã]o|placar|jogo|campe[aã]o|resultado|quem ganhou|quem lidera|elei[çc]|presidente|governador|prefeito|ministro|t[eé]cnico|estreia|2025|2026|2027|[uú]ltim[ao]s?|novo|nova)\b/.test(t);
}

function shouldQueryWiki(text) {
  const t = String(text || '').trim().toLowerCase();
  if (t.length < 10 || t.length > 260 || isSimpleChat(t) || needsLiveSearch(t)) return false;
  if (/^(ensinar:|\/imagem|\/img|\/som|\/audio)/.test(t)) return false;
  if (/\b(c[oó]digo|python|javascript|html|css|sql|bug|erro|fun[çc][aã]o|api)\b/.test(t) && !/wikip[eé]dia|quem foi|hist[oó]ria/i.test(t)) return false;
  return /\b(quem foi|quem [eé]|o que [eé]|oque [eé]|o que s[aã]o|defini[çc][aã]o|hist[oó]ria|biografia|significado|onde fica|capital de|wikip[eé]dia)\b/.test(t);
}

function cleanQuery(text) {
  return String(text || '')
    .replace(/[?!.,;:()[\]{}"']/g, ' ')
    .replace(/\b(quem foi|quem [eé]|o que [eé]|oque [eé]|o que s[aã]o|me fale sobre|fale sobre|explique|na wikip[eé]dia|wikipedia|por favor|voc[eê] sabe|sobre|hoje|agora|atualmente|not[ií]cias de|últimas)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 90);
}

function decodeXml(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
}

async function fetchLiveNews(text) {
  const q = cleanQuery(text) || String(text || '').slice(0, 80);
  if (q.length < 3) return [];
  try {
    const r = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=pt-BR&gl=BR&ceid=BR:pt-419`, {
      headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(2200),
    });
    if (!r.ok) return [];
    const xml = await r.text();
    const items = [];
    const re = /<item>([\s\S]*?)<\/item>/g;
    let m;
    while ((m = re.exec(xml)) !== null && items.length < 4) {
      const block = m[1];
      const title = decodeXml((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
      const link = decodeXml((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
      const pubDate = decodeXml((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]);
      if (title && link) items.push({ title, url: link, date: pubDate.slice(0, 16) });
    }
    return items;
  } catch { return []; }
}

async function fetchWikiLang(query, lang = 'pt') {
  const sr = await fetch(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=1&utf8=&format=json`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(1800),
  });
  if (!sr.ok) return [];
  const hit = ((await sr.json())?.query?.search || [])[0];
  if (!hit?.title) return [];
  const title = String(hit.title);
  const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(1600),
  });
  if (!r.ok) return [];
  const d = await r.json();
  if (!d || d.type === 'disambiguation' || !d.extract) return [];
  return [{
    title: d.title || title,
    extract: String(d.extract).replace(/\s+/g, ' ').trim().slice(0, 560),
    url: d.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
  }];
}

async function searchWikipedia(text) {
  if (!shouldQueryWiki(text)) return [];
  const q = cleanQuery(text);
  if (q.length < 3) return [];
  try {
    const pt = await fetchWikiLang(q, 'pt');
    return pt.length ? pt : await fetchWikiLang(q, 'en');
  } catch { return []; }
}

const TONE_MAP = {
  equilibrado: 'Tom claro, leve, natural e prestativo.',
  direto: 'Tom direto, objetivo e técnico, sem enrolação.',
  didatico: 'Tom didático, passo a passo, com exemplos simples.',
  criativo: 'Tom criativo, expressivo e inspirador.',
  formal: 'Tom formal, preciso e profissional.',
};

function buildSystemPrompt({ facts = [], summary = '', tone = 'equilibrado', toneNote = '', wiki = [], news = [], voice = false }) {
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const parts = [
    'Você é o Sinjorino, um assistente de IA brasileiro amigável, rápido e direto.',
    `Data atual (Brasil): ${hoje}.`,
    'Responda sempre em português do Brasil, de forma clara e organizada.',
    TONE_MAP[tone] || TONE_MAP.equilibrado,
  ];
  if (toneNote) parts.push(`Preferência extra: ${String(toneNote).slice(0, 260)}`);
  if (voice) parts.push('Modo de voz Bussy ativo: resposta curta, natural e fluida.');
  if (summary) parts.push(`RESUMO DA CONVERSA:\n${String(summary).slice(0, 1200)}`);
  const uniq = [...new Set(facts.map(f => String(f || '').trim()).filter(Boolean))].slice(-25);
  if (uniq.length) parts.push(`MEMÓRIA DO USUÁRIO:\n- ${uniq.join('\n- ')}`);
  if (news.length) {
    parts.push(`NOTÍCIAS RECENTES AO VIVO (use para responder com informações atualizadas):\n${news.map(n => `- ${n.title}${n.date ? ` (${n.date})` : ''} — ${n.url}`).join('\n')}`);
  }
  if (wiki.length) {
    parts.push(`WIKIPÉDIA (dados de referência):\n${wiki.map(w => `[${w.title}] (${w.url})\n${w.extract}`).join('\n\n')}`);
  }
  return parts.join('\n\n');
}

function normalizeMessages(messages = []) {
  const cleaned = [];
  for (const m of messages) {
    const role = m && m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m?.content || '').trim();
    if (!content) continue;
    if (cleaned.length && cleaned[cleaned.length - 1].role === role) cleaned[cleaned.length - 1].content += '\n' + content;
    else cleaned.push({ role, content: content.slice(0, 5000) });
  }
  while (cleaned.length && cleaned[0].role !== 'user') cleaned.shift();
  while (cleaned.length && cleaned[cleaned.length - 1].role !== 'user') cleaned.pop();
  return cleaned;
}

async function callGemini({ model, system, messages, maxTokens = 1200, timeoutMs = 8500, useSearch = false }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY ausente');
  const isLite = /flash-lite/i.test(model);
  const is38 = /gemini-3\.8|gemini-3\.7|gemini-4/i.test(model);
  const genCfg = { maxOutputTokens: maxTokens };
  // Gemini 3.8 Flash não suporta 'minimal' e ignora temperature; usa thinkingLevel: 'LOW'
  if (isLite) genCfg.thinkingConfig = { thinkingLevel: 'MINIMAL' };
  else if (is38) genCfg.thinkingConfig = { thinkingLevel: 'LOW' };
  else genCfg.temperature = 0.6;

  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: genCfg,
  };
  if (useSearch && !isLite) body.tools = [{ googleSearch: {} }];

  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) {
    const err = new Error(`Gemini ${model} (${r.status})`);
    err.status = r.status;
    throw err;
  }
  const d = await r.json();
  const cand = d?.candidates?.[0];
  const text = (cand?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error(`Gemini ${model}: vazio`);
  const sources = (cand?.groundingMetadata?.groundingChunks || []).filter(ch => ch?.web?.uri).map(ch => ({ title: ch.web.title || ch.web.uri, url: ch.web.uri }));
  return { text, provider: 'gemini', model, sources };
}

async function callOpenAI({ name, baseUrl, key, model, system, messages, maxTokens = 1200, timeoutMs = 7500 }) {
  if (!key) throw new Error(`${name} key ausente`);
  const body = { model, messages: [{ role: 'system', content: system }, ...messages], max_tokens: maxTokens, temperature: 0.6 };
  if (/gpt-oss-/i.test(model)) body.reasoning_effort = 'low';
  const r = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...(name === 'openrouter' ? { 'HTTP-Referer': 'https://sinjorino.vercel.app', 'X-Title': 'Sinjorino' } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`${name} ${model} (${r.status})`);
  const d = await r.json();
  const text = String(d?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error(`${name} ${model}: vazio`);
  return { text, provider: name, model, sources: [] };
}

async function runFailover({ system, messages, tier = 'chat', maxTokens = 1200, useSearch = false }) {
  const norm = normalizeMessages(messages);
  if (!norm.length) throw new Error('Nenhuma mensagem válida enviada.');

  const chain = tier === 'lite'
    ? [
        () => callGemini({ model: GEMINI_LITE, system, messages: norm, maxTokens, timeoutMs: 5000 }),
        () => callOpenAI({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_LITE, system, messages: norm, maxTokens, timeoutMs: 5000 }),
        () => callGemini({ model: GEMINI_PRIMARY, system, messages: norm, maxTokens, timeoutMs: 7000 }),
      ]
    : [
        // Se precisar de web search ao vivo, tenta Gemini 3.8 com Google Search; se der 429, cai sem tool (já com manchetes Google News)
        () => callGemini({ model: GEMINI_PRIMARY, system, messages: norm, maxTokens, timeoutMs: useSearch ? 10500 : 8000, useSearch }),
        ...(useSearch ? [() => callGemini({ model: GEMINI_PRIMARY, system, messages: norm, maxTokens, timeoutMs: 7500, useSearch: false })] : []),
        () => callOpenAI({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_PRIMARY, system, messages: norm, maxTokens, timeoutMs: 7500 }),
        () => callGemini({ model: GEMINI_LITE, system, messages: norm, maxTokens, timeoutMs: 5500 }),
        () => callGemini({ model: GEMINI_FALLBACK, system, messages: norm, maxTokens, timeoutMs: 7000 }),
        () => callOpenAI({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_FALLBACK, system, messages: norm, maxTokens, timeoutMs: 6500 }),
        () => callOpenAI({ name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', key: process.env.OPENROUTER_API_KEY, model: OPENROUTER_MODEL, system, messages: norm, maxTokens, timeoutMs: 7000 }),
      ];

  const errs = [];
  for (let i = 0; i < chain.length; i++) {
    try { return { ...(await chain[i]()), failoverUsed: i > 0 }; }
    catch (e) { errs.push(e.message || String(e)); }
  }
  throw new Error('Todos os provedores falharam: ' + errs.join(' | '));
}

function safeParseJSON(raw) {
  const c = String(raw || '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(c); } catch { const m = c.match(/(\{[\s\S]*\}|\[[\s\S]*\])/); try { return m ? JSON.parse(m[1]) : null; } catch { return null; } }
}

function localTopics(text) {
  const norm = String(text || '').replace(/```[\s\S]*?```/g, '\nCódigo exibido na tela.\n').replace(/\r\n?/g, '\n'), rows = [];
  for (const rl of norm.split('\n')) {
    const l = rl.trim(); if (!l) continue;
    let m = l.match(/^#{1,4}\s+(.+)$/); if (m) { rows.push({ topic: 'Tópico', summary: m[1] }); continue; }
    m = l.match(/^(?:(\d+)[.)]|Passo\s+(\d+)\s*[-:—]?)\s+(.+)$/i); if (m) { rows.push({ topic: 'Passo ' + (m[1] || m[2]), summary: m[3] }); continue; }
    m = l.match(/^[-*•]\s+(.+)$/); if (m) { rows.push({ topic: 'Ponto', summary: m[1] }); continue; }
  }
  if (!rows.length) norm.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter(s => s.length > 14).slice(0, 4).forEach((s, i) => rows.push({ topic: i === 0 ? 'Ideia' : 'Detalhe', summary: s }));
  return rows.slice(0, 5).map((r, i) => ({ num: String(i + 1).padStart(2, '0'), topic: r.topic.replace(/[*_`#]/g, '').trim(), summary: r.summary.replace(/[*_`#]/g, '').trim().slice(0, 100) }));
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const body = parseBody(req);
  const auth = await getAuthUser(req);
  if (!auth && process.env.ALLOW_PUBLIC_CHAT !== 'true') {
    return res.status(401).json({ error: 'Entre com sua conta para usar a IA na nuvem.' });
  }

  if (body.task === 'facts') {
    const txt = String(body.text || '').trim().slice(0, 800);
    if (txt.length < 18) return res.status(200).json({ facts: [] });
    try {
      const r = await runFailover({
        tier: 'lite', maxTokens: 180,
        system: 'Extraia até 2 fatos pessoais úteis ditos pelo usuário em português. Se não houver, retorne []. Responda SOMENTE um array JSON.',
        messages: [{ role: 'user', content: txt }],
      });
      const parsed = safeParseJSON(r.text);
      return res.status(200).json({ facts: Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim().length > 3).slice(0, 2) : [] });
    } catch { return res.status(200).json({ facts: [] }); }
  }

  const clientMsgs = Array.isArray(body.messages) ? body.messages : [];
  const clientFacts = Array.isArray(body.facts) ? body.facts : [];
  let summary = String(body.summary || '').trim();
  const lastUser = [...clientMsgs].reverse().find(m => m.role === 'user')?.content || '';
  const wantLive = Boolean(body.web) || needsLiveSearch(lastUser);

  // TUDO EM PARALELO: memória Supabase + Wikipédia + Google News RSS
  const [dbMem, wiki, news] = await Promise.all([
    auth ? loadSharedMemory(auth.token, body.conversa_id || null) : Promise.resolve({ facts: [], history: [] }),
    searchWikipedia(lastUser),
    wantLive ? fetchLiveNews(lastUser) : Promise.resolve([]),
  ]);

  const mergedFacts = [...new Set([...dbMem.facts, ...clientFacts].map(x => String(x || '').trim()).filter(Boolean))].slice(-30);
  const mergedMsgs = clientMsgs.length ? clientMsgs : dbMem.history;
  const finalUser = [...mergedMsgs].reverse().find(m => m.role === 'user')?.content || '';
  if (!finalUser) return res.status(400).json({ error: 'Envie uma mensagem.' });

  const system = buildSystemPrompt({
    facts: mergedFacts, summary,
    tone: body.tone || 'equilibrado', toneNote: body.toneNote || '',
    wiki, news, voice: Boolean(body.voice),
  });

  try {
    const simple = isSimpleChat(finalUser) && !wantLive && !wiki.length;
    const ai = await runFailover({
      system,
      messages: mergedMsgs.slice(simple ? -6 : -22),
      tier: simple ? 'lite' : 'chat',
      maxTokens: body.voice ? 450 : (simple ? 300 : 1400),
      useSearch: wantLive,
    });

    const seen = new Set(), sources = [];
    for (const s of [
      ...news.map(n => ({ title: n.title.slice(0, 60), url: n.url })),
      ...wiki.map(w => ({ title: `Wikipédia: ${w.title}`, url: w.url })),
      ...(ai.sources || []),
    ]) {
      if (!s.url || seen.has(s.url)) continue;
      seen.add(s.url); sources.push(s);
    }

    return res.status(200).json({
      text: ai.text, summary, sources: sources.slice(0, 6),
      topics: body.voice ? localTopics(ai.text) : undefined,
      provider: ai.provider, model: ai.model, failoverUsed: ai.failoverUsed,
    });
  } catch (err) {
    return res.status(502).json({ error: err.message || 'Falha temporária nos provedores de IA.' });
  }
};
