const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

// 2 APIs principais de IA: Gemini (volume/rápido) + Groq (velocidade/backup)
const GEMINI_FAST = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_SMART = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const GROQ_FAST = process.env.GROQ_LITE_MODEL || 'openai/gpt-oss-20b';
const GROQ_SMART = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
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
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    const user = await r.json();
    return user?.id ? { user, token } : null;
  } catch { return null; }
}

async function loadSharedMemory(token, conversaId) {
  const out = { facts: [], history: [] };
  if (!token || !SUPABASE_URL || !SUPABASE_ANON_KEY) return out;
  const grab = async path => {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2200),
      });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };
  const [mems, msgs] = await Promise.all([
    grab('memorias?select=texto&order=id.desc&limit=20'),
    conversaId ? grab(`mensagens?conversa_id=eq.${encodeURIComponent(conversaId)}&select=papel,conteudo&order=id.desc&limit=16`) : null,
  ]);
  if (Array.isArray(mems)) out.facts = mems.map(x => x.texto).filter(Boolean).reverse();
  if (Array.isArray(msgs)) out.history = msgs.reverse().map(m => ({ role: m.papel === 'assistant' ? 'assistant' : 'user', content: String(m.conteudo || '') })).filter(m => m.content);
  return out;
}

function isComplexQuery(t) {
  return /\b(c[oó]digo|python|javascript|html|css|sql|java|script|api|algoritmo|debug|corrij|refator|redija|artigo|ensaio|detalhad|passo a passo|completo|compar[ea]|arquitetura)\b/i.test(t) || t.length > 220;
}

function needsWebSearch(t) {
  const s = String(t || '').trim().toLowerCase();
  if (s.length < 8 || /^(oi|ol[aá]|bom dia|boa tarde|boa noite|tudo bem|valeu|obrigad|tchau|ensinar:|\/imagem|\/som)\b/.test(s)) return false;
  return /\b(hoje|ontem|agora|atual|atualmente|recente|not[ií]cia|novidade|lan[çc]amento|vers[aã]o|pre[çc]o|cota[çc][aã]o|d[oó]lar|bitcoin|tempo|clima|placar|jogo|campe[aã]o|resultado|quem ganhou|quem [eé] o|quem lidera|presidente|governador|prefeito|ministro|elei[çc]|2025|2026|2027|[uú]ltim[ao]s?|novo|nova|quanto custa)\b/.test(s);
}

function wantsWiki(t) {
  const s = String(t || '').trim().toLowerCase();
  if (s.length < 8 || needsWebSearch(s) || isComplexQuery(s)) return false;
  return /\b(quem foi|o que [eé]|oque [eé]|hist[oó]ria|biografia|significado|onde fica|capital de|defini[çc][aã]o|wikip[eé]dia)\b/.test(s);
}

// 2 APIs DE BUSCA: Tavily (principal) -> Exa (backup) -> Google News/Wiki (fallback zero-chave)
async function searchTavily(query) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, query, search_depth: 'basic', max_results: 4, include_answer: true }),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const items = (d.results || []).slice(0, 4).map(x => ({
      title: String(x.title || x.url || '').slice(0, 80),
      url: x.url,
      snippet: String(x.content || '').replace(/\s+/g, ' ').trim().slice(0, 380),
    })).filter(x => x.url);
    return items.length ? { answer: d.answer || '', items, src: 'tavily' } : null;
  } catch { return null; }
}

async function searchExa(query) {
  const key = process.env.EXA_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ query, numResults: 4, contents: { text: { maxCharacters: 380 } } }),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const items = (d.results || []).slice(0, 4).map(x => ({
      title: String(x.title || x.url || '').slice(0, 80),
      url: x.url,
      snippet: String(x.text || '').replace(/\s+/g, ' ').trim().slice(0, 380),
    })).filter(x => x.url);
    return items.length ? { answer: '', items, src: 'exa' } : null;
  } catch { return null; }
}

async function searchGoogleNews(query) {
  const q = query.replace(/[?!.,;:()"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  try {
    const r = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=pt-BR&gl=BR&ceid=BR:pt-419`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return [];
    const xml = await r.text();
    const items = [], re = /<item>([\s\S]*?)<\/item>/g; let m;
    const dec = s => String(s || '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    while ((m = re.exec(xml)) !== null && items.length < 4) {
      const title = dec((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
      const url = dec((m[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
      const date = dec((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]).slice(0, 16);
      if (title && url) items.push({ title, url, snippet: `Manchete (${date}): ${title}` });
    }
    return items;
  } catch { return []; }
}

async function searchWeb(query) {
  const tv = await searchTavily(query);
  if (tv) return tv;
  const ex = await searchExa(query);
  if (ex) return ex;
  const gn = await searchGoogleNews(query);
  return gn.length ? { answer: '', items: gn, src: 'gnews' } : null;
}

async function searchWiki(text) {
  const q = text.replace(/[?!.,;:()"]/g, ' ').replace(/\b(quem foi|o que [eé]|oque [eé]|sobre|me fale|explique|wikip[eé]dia)\b/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (q.length < 3) return [];
  try {
    const sr = await fetch(`https://pt.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=1&utf8=&format=json`, {
      headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(1800),
    });
    if (!sr.ok) return [];
    const hit = ((await sr.json())?.query?.search || [])[0];
    if (!hit?.title) return [];
    const r = await fetch(`https://pt.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`, {
      headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return [];
    const d = await r.json();
    if (!d?.extract || d.type === 'disambiguation') return [];
    return [{ title: d.title, url: d.content_urls?.desktop?.page, snippet: String(d.extract).slice(0, 480) }];
  } catch { return []; }
}

const TONE_MAP = {
  equilibrado: 'claro, natural e direto',
  direto: 'extremamente objetivo e técnico',
  didatico: 'didático e simples',
  criativo: 'criativo e leve',
  formal: 'formal e preciso',
};

function buildPrompt({ facts, summary, tone, toneNote, web, wiki, voice, complex }) {
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const rules = voice
    ? 'MODO VOZ BUSSY: responda em NO MÁXIMO 2 frases curtas (até 220 caracteres), sem markdown, sem emojis e sem listas. Seja natural e rápido.'
    : complex
      ? 'Responda em português do Brasil de forma limpa, direta e organizada. Sem introduções ou enrolação.'
      : 'REGRA DE TAMANHO: seja MUITO conciso. Responda em no máximo 3 a 5 linhas curtas (ou até 4 tópicos curtos). Não faça textão.';

  const p = [
    `Você é o Sinjorino, assistente de IA brasileiro. Hoje é ${hoje}.`,
    `Tom: ${TONE_MAP[tone] || TONE_MAP.equilibrado}.${toneNote ? ' Extra: ' + String(toneNote).slice(0, 200) : ''}`,
    rules,
    'Se não souber um fato atual e não houver fonte abaixo, admita brevemente em vez de inventar.',
  ];
  if (summary) p.push(`Resumo da conversa:\n${summary.slice(0, 900)}`);
  if (facts.length) p.push(`Memória do usuário:\n- ${facts.slice(-20).join('\n- ')}`);
  if (web?.items?.length) {
    p.push(`DADOS ATUAIS DA WEB (confie nestes dados acima da sua memória):\n${web.answer ? `Síntese: ${web.answer}\n` : ''}${web.items.map(i => `[${i.title}] ${i.snippet}`).join('\n')}`);
  }
  if (wiki.length) {
    p.push(`WIKIPÉDIA:\n${wiki.map(w => `[${w.title}] ${w.snippet}`).join('\n')}`);
  }
  return p.join('\n\n');
}

function normMsgs(msgs = []) {
  const out = [];
  for (const m of msgs) {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m?.content || '').trim();
    if (!content) continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n' + content;
    else out.push({ role, content: content.slice(0, 4000) });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  while (out.length && out[out.length - 1].role !== 'user') out.pop();
  return out;
}

async function callGemini(model, system, messages, maxTokens) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY ausente');
  const isLite = /flash-lite/i.test(model);
  const genCfg = { maxOutputTokens: maxTokens };
  genCfg.thinkingConfig = { thinkingLevel: isLite ? 'MINIMAL' : 'LOW' };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      generationConfig: genCfg,
    }),
    signal: AbortSignal.timeout(isLite ? 5000 : 7500),
  });
  if (!r.ok) throw new Error(`Gemini ${model} (${r.status})`);
  const text = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini vazio');
  return { text, provider: 'gemini', model };
}

async function callGroq(model, system, messages, maxTokens) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY ausente');
  const body = { model, messages: [{ role: 'system', content: system }, ...messages], max_tokens: maxTokens, temperature: 0.5 };
  if (/gpt-oss-/i.test(model)) body.reasoning_effort = 'low';
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error(`Groq ${model} (${r.status})`);
  const text = String((await r.json())?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('Groq vazio');
  return { text, provider: 'groq', model };
}

async function run2APIs({ system, messages, maxTokens, complex, voice }) {
  const norm = normMsgs(messages);
  if (!norm.length) throw new Error('Mensagem vazia');
  // 2 APIs: Groq (ultra-rápido) e Gemini (volume/inteligência)
  const chain = (voice || !complex)
    ? [
        () => callGemini(GEMINI_FAST, system, norm, maxTokens),
        () => callGroq(GROQ_FAST, system, norm, maxTokens),
        () => callGroq(GROQ_SMART, system, norm, maxTokens),
        () => callGemini(GEMINI_SMART, system, norm, maxTokens),
      ]
    : [
        () => callGemini(GEMINI_SMART, system, norm, maxTokens),
        () => callGroq(GROQ_SMART, system, norm, maxTokens),
        () => callGemini(GEMINI_FAST, system, norm, maxTokens),
        () => callGroq(GROQ_FAST, system, norm, maxTokens),
      ];
  const errs = [];
  for (let i = 0; i < chain.length; i++) {
    try { return { ...(await chain[i]()), failoverUsed: i > 0 }; }
    catch (e) { errs.push(e.message || String(e)); }
  }
  throw new Error('Falha nas APIs: ' + errs.join(' | '));
}

function localTopics(text) {
  const clean = String(text || '').replace(/```[\s\S]*?```/g, '').replace(/\r\n?/g, '\n').trim();
  const sents = clean.split(/(?<=[.!?])\s+/).filter(s => s.length > 8).slice(0, 3);
  return sents.map((s, i) => ({ num: String(i + 1).padStart(2, '0'), topic: i === 0 ? 'Resumo' : 'Ponto', summary: s.replace(/[*_`#]/g, '').slice(0, 100) }));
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
    const txt = String(body.text || '').trim().slice(0, 600);
    if (txt.length < 18) return res.status(200).json({ facts: [] });
    try {
      const r = await callGemini(GEMINI_FAST, 'Extraia até 2 fatos pessoais úteis em JSON array de strings. Senão retorne [].', [{ role: 'user', content: txt }], 120);
      const parsed = JSON.parse(r.text.replace(/```(?:json)?|```/gi, '').trim());
      return res.status(200).json({ facts: Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string').slice(0, 2) : [] });
    } catch { return res.status(200).json({ facts: [] }); }
  }

  const clientMsgs = Array.isArray(body.messages) ? body.messages : [];
  const clientFacts = Array.isArray(body.facts) ? body.facts : [];
  const lastUser = [...clientMsgs].reverse().find(m => m.role === 'user')?.content || '';
  const voice = Boolean(body.voice);
  const complex = !voice && isComplexQuery(lastUser);
  const doWeb = Boolean(body.web) || needsWebSearch(lastUser);
  const doWiki = !doWeb && wantsWiki(lastUser);

  // TUDO EM PARALELO
  const [dbMem, web, wiki] = await Promise.all([
    auth ? loadSharedMemory(auth.token, body.conversa_id || null) : Promise.resolve({ facts: [], history: [] }),
    doWeb ? searchWeb(lastUser) : Promise.resolve(null),
    doWiki ? searchWiki(lastUser) : Promise.resolve([]),
  ]);

  const mergedFacts = [...new Set([...dbMem.facts, ...clientFacts].map(x => String(x || '').trim()).filter(Boolean))];
  const mergedMsgs = clientMsgs.length ? clientMsgs : dbMem.history;
  if (!mergedMsgs.length) return res.status(400).json({ error: 'Envie uma mensagem.' });

  const system = buildPrompt({
    facts: mergedFacts,
    summary: String(body.summary || '').trim(),
    tone: body.tone || 'equilibrado',
    toneNote: body.toneNote || '',
    web, wiki, voice, complex,
  });

  try {
    const ai = await run2APIs({
      system,
      messages: mergedMsgs.slice(voice ? -6 : -14),
      maxTokens: voice ? 180 : (complex ? 1400 : 520),
      complex,
      voice,
    });

    const sources = [
      ...(web?.items || []).map(i => ({ title: i.title.slice(0, 56), url: i.url })),
      ...wiki.map(w => ({ title: `Wikipédia: ${w.title}`, url: w.url })),
    ].filter(s => s.url).slice(0, 5);

    return res.status(200).json({
      text: ai.text,
      summary: String(body.summary || '').trim(),
      sources,
      topics: voice ? localTopics(ai.text) : undefined,
      provider: ai.provider,
      model: ai.model,
      searchUsed: web?.src || (wiki.length ? 'wikipedia' : 'none'),
      failoverUsed: ai.failoverUsed,
    });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
};
