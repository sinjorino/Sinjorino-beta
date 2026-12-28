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
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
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
      signal: AbortSignal.timeout(4000),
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
    signal: AbortSignal.timeout(4500),
  });
  if (!r.ok) return null;
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

async function loadSharedMemory(token, conversaId) {
  const out = { facts: [], history: [] };
  if (!token) return out;
  const tasks = [sbFetch('memorias?select=texto&order=id.desc&limit=40', token).catch(() => null)];
  if (conversaId) {
    tasks.push(
      sbFetch(`mensagens?conversa_id=eq.${encodeURIComponent(conversaId)}&select=papel,conteudo&order=id.desc&limit=40`, token).catch(() => null)
    );
  }
  const [mems, msgs] = await Promise.all(tasks);
  if (Array.isArray(mems)) out.facts = mems.map(x => x.texto).filter(Boolean).reverse();
  if (Array.isArray(msgs)) {
    out.history = msgs.reverse().map(m => ({ role: m.papel === 'assistant' ? 'assistant' : 'user', content: String(m.conteudo || '') })).filter(m => m.content);
  }
  return out;
}

function shouldQueryWiki(text) {
  const t = String(text || '').trim().toLowerCase();
  if (t.length < 8 || t.length > 320) return false;
  if (/^(oi|ol[aá]|bom dia|boa tarde|boa noite|tudo bem|valeu|obrigad|tchau|ok|sim|n[aã]o)\b/.test(t)) return false;
  if (/^(ensinar:|\/imagem|\/img|\/som|\/audio)/.test(t)) return false;
  if (/\b(c[oó]digo|python|javascript|html|css|sql|bug|erro|fun[çc][aã]o|api)\b/.test(t) && !/wikip[eé]dia|quem foi|quem criou|hist[oó]ria/i.test(t)) return false;
  return /\b(quem|o que [eé]|oque [eé]|o que s[aã]o|defini[çc][aã]o|explique|hist[oó]ria|quando|onde fica|capital|pa[ií]s|cidade|planeta|guerra|descobr|invent|biografia|significado|wikip[eé]dia|sobre)\b/.test(t) || /\?$/.test(t);
}

function cleanQuery(text) {
  return String(text || '')
    .replace(/[?!.,;:()[\]{}"']/g, ' ')
    .replace(/\b(quem foi|quem [eé]|o que [eé]|oque [eé]|o que s[aã]o|me fale sobre|fale sobre|explique|na wikip[eé]dia|wikipedia|por favor|voc[eê] sabe|sobre)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 100);
}

async function fetchWikiLang(query, lang = 'pt') {
  const sr = await fetch(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=2&utf8=&format=json`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(3000),
  });
  if (!sr.ok) return [];
  const hits = (await sr.json())?.query?.search || [];
  if (!hits.length) return [];
  const sums = await Promise.all(hits.slice(0, 2).map(async hit => {
    try {
      const title = String(hit.title || '');
      const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (!r.ok) return null;
      const d = await r.json();
      if (!d || d.type === 'disambiguation' || !d.extract) return null;
      return {
        title: d.title || title,
        extract: String(d.extract).replace(/\s+/g, ' ').trim().slice(0, 620),
        url: d.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      };
    } catch { return null; }
  }));
  return sums.filter(Boolean);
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

function buildSystemPrompt({ facts = [], summary = '', tone = 'equilibrado', toneNote = '', wiki = [], voice = false }) {
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const parts = [
    'Você é o Sinjorino, um assistente de IA brasileiro amigável, claro e inteligente.',
    `Data atual (Brasil): ${hoje}.`,
    'Responda sempre em português do Brasil, de forma organizada (use títulos curtos, listas ou passos numerados apenas quando ajudar).',
    TONE_MAP[tone] || TONE_MAP.equilibrado,
  ];
  if (toneNote) parts.push(`Preferência extra do usuário: ${String(toneNote).slice(0, 260)}`);
  if (voice) parts.push('Modo de voz Bussy ativo: seja natural, fluido e conciso.');
  if (summary) parts.push(`RESUMO DA CONVERSA ANTERIOR (mantenha total continuidade):\n${String(summary).slice(0, 1400)}`);
  const uniqFacts = [...new Set(facts.map(f => String(f || '').trim()).filter(Boolean))].slice(-30);
  if (uniqFacts.length) parts.push(`MEMÓRIA DO USUÁRIO (use quando relevante, incluindo itens "ensinado:"):\n- ${uniqFacts.join('\n- ')}`);
  if (wiki.length) parts.push(`CONTEXTO VERIFICADO DA WIKIPÉDIA (priorize estes dados factuais):\n${wiki.map(w => `[${w.title}] (${w.url})\n${w.extract}`).join('\n\n')}`);
  return parts.join('\n\n');
}

function normalizeMessages(messages = []) {
  const cleaned = [];
  for (const m of messages) {
    const role = m && m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m?.content || '').trim();
    if (!content) continue;
    if (cleaned.length && cleaned[cleaned.length - 1].role === role) cleaned[cleaned.length - 1].content += '\n' + content;
    else cleaned.push({ role, content: content.slice(0, 6000) });
  }
  while (cleaned.length && cleaned[0].role !== 'user') cleaned.shift();
  while (cleaned.length && cleaned[cleaned.length - 1].role !== 'user') cleaned.pop();
  return cleaned;
}

async function callGemini({ model, system, messages, maxTokens = 1400, timeoutMs = 11000, useSearch = false }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY ausente');
  const isLite = /flash-lite/i.test(model);
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: isLite
      ? { maxOutputTokens: maxTokens, thinkingConfig: { thinkingLevel: 'minimal' } }
      : { maxOutputTokens: maxTokens, temperature: 0.6 },
  };
  if (useSearch && !isLite) body.tools = [{ googleSearch: {} }];
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`Gemini ${model} (${r.status})`);
  const d = await r.json();
  const cand = d?.candidates?.[0];
  const text = (cand?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error(`Gemini ${model}: resposta vazia`);
  const sources = (cand?.groundingMetadata?.groundingChunks || []).filter(ch => ch?.web?.uri).map(ch => ({ title: ch.web.title || ch.web.uri, url: ch.web.uri }));
  return { text, provider: 'gemini', model, sources };
}

async function callOpenAI({ name, baseUrl, key, model, system, messages, maxTokens = 1400, timeoutMs = 10000 }) {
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
  if (!text) throw new Error(`${name} ${model}: resposta vazia`);
  return { text, provider: name, model, sources: [] };
}

async function runFailover({ system, messages, tier = 'chat', maxTokens = 1400, useSearch = false }) {
  const norm = normalizeMessages(messages);
  if (!norm.length) throw new Error('Nenhuma mensagem válida enviada.');
  const chain = tier === 'lite'
    ? [
        () => callGemini({ model: GEMINI_LITE, system, messages: norm, maxTokens, timeoutMs: 6500 }),
        () => callOpenAI({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_LITE, system, messages: norm, maxTokens, timeoutMs: 6500 }),
        () => callOpenAI({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_FALLBACK, system, messages: norm, maxTokens, timeoutMs: 6500 }),
      ]
    : [
        () => callGemini({ model: GEMINI_PRIMARY, system, messages: norm, maxTokens, timeoutMs: 11000, useSearch }),
        () => callOpenAI({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_PRIMARY, system, messages: norm, maxTokens, timeoutMs: 9500 }),
        () => callGemini({ model: GEMINI_FALLBACK, system, messages: norm, maxTokens, timeoutMs: 8500 }),
        () => callOpenAI({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_FALLBACK, system, messages: norm, maxTokens, timeoutMs: 7500 }),
        () => callOpenAI({ name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', key: process.env.OPENROUTER_API_KEY, model: OPENROUTER_MODEL, system, messages: norm, maxTokens, timeoutMs: 8000 }),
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
        tier: 'lite', maxTokens: 200,
        system: 'Extraia até 2 fatos pessoais úteis ditos pelo usuário em português. Se não houver, retorne []. Responda SOMENTE um array JSON de strings curtas.',
        messages: [{ role: 'user', content: txt }],
      });
      const parsed = safeParseJSON(r.text);
      return res.status(200).json({ facts: Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim().length > 3).slice(0, 2) : [] });
    } catch { return res.status(200).json({ facts: [] }); }
  }

  const clientMsgs = Array.isArray(body.messages) ? body.messages : [];
  const clientFacts = Array.isArray(body.facts) ? body.facts : [];
  let summary = String(body.summary || '').trim();
  const dbMem = auth ? await loadSharedMemory(auth.token, body.conversa_id || null) : { facts: [], history: [] };
  const mergedFacts = [...new Set([...dbMem.facts, ...clientFacts].map(x => String(x || '').trim()).filter(Boolean))].slice(-35);
  const mergedMsgs = clientMsgs.length ? clientMsgs : dbMem.history;
  const lastUser = [...mergedMsgs].reverse().find(m => m.role === 'user')?.content || '';
  if (!lastUser) return res.status(400).json({ error: 'Envie uma mensagem.' });

  const wiki = await searchWikipedia(lastUser);
  const system = buildSystemPrompt({ facts: mergedFacts, summary, tone: body.tone || 'equilibrado', toneNote: body.toneNote || '', wiki, voice: Boolean(body.voice) });

  try {
    const ai = await runFailover({ system, messages: mergedMsgs.slice(-28), tier: 'chat', maxTokens: body.voice ? 550 : 1600, useSearch: Boolean(body.web) });

    if (mergedMsgs.length >= 16 && mergedMsgs.length % 6 === 0) {
      try {
        const sr = await runFailover({
          tier: 'lite', maxTokens: 260,
          system: 'Resuma o contexto principal desta conversa em 4 a 6 frases curtas em português.',
          messages: [{ role: 'user', content: (summary ? `Resumo anterior: ${summary}\n\n` : '') + mergedMsgs.slice(-16).map(m => `${m.role === 'user' ? 'Usuário' : 'Sinjorino'}: ${String(m.content).slice(0, 320)}`).join('\n') }],
        });
        if (sr.text) summary = sr.text.slice(0, 1200);
      } catch {}
    }

    const seen = new Set(), sources = [];
    for (const s of [...wiki.map(w => ({ title: `Wikipédia: ${w.title}`, url: w.url })), ...(ai.sources || [])]) {
      if (!s.url || seen.has(s.url)) continue;
      seen.add(s.url); sources.push(s);
    }

    return res.status(200).json({
      text: ai.text, summary, sources,
      topics: body.voice ? localTopics(ai.text) : undefined,
      provider: ai.provider, model: ai.model, failoverUsed: ai.failoverUsed,
    });
  } catch (err) {
    return res.status(502).json({ error: err.message || 'Falha temporária nos provedores de IA.' });
  }
};
