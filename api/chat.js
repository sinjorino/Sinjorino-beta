const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

// 2 APIs de IA (sobrescrevíveis via Environment Variables na Vercel)
const GEMINI_FAST = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_SMART = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const GROQ_FAST = process.env.GROQ_LITE_MODEL || 'openai/gpt-oss-20b';
const GROQ_SMART = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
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
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    const user = await r.json();
    return user?.id ? { user, token } : null;
  } catch {
    return null;
  }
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
    } catch {
      return null;
    }
  };
  const [mems, msgs] = await Promise.all([
    grab('memorias?select=texto&order=id.desc&limit=25'),
    conversaId
      ? grab(`mensagens?conversa_id=eq.${encodeURIComponent(conversaId)}&select=papel,conteudo&order=id.desc&limit=20`)
      : Promise.resolve(null),
  ]);
  if (Array.isArray(mems)) out.facts = mems.map(x => x.texto).filter(Boolean).reverse();
  if (Array.isArray(msgs)) {
    out.history = msgs
      .reverse()
      .map(m => ({ role: m.papel === 'assistant' ? 'assistant' : 'user', content: String(m.conteudo || '') }))
      .filter(m => m.content);
  }
  return out;
}

function isSimpleChat(t) {
  const s = String(t || '').trim().toLowerCase();
  return s.length < 40 && /^(oi|ol[aá]|e a[ií]|bom dia|boa tarde|boa noite|tudo bem|como vai|obrigad|valeu|tchau|ok|blz|beleza|quem [eé] voc[eê]|qual seu nome)\b/.test(s);
}

function isComplexQuery(t) {
  return (
    /\b(c[oó]digo|python|javascript|html|css|sql|java|script|api|algoritmo|debug|corrij|refator|redija|artigo|ensaio|detalhad|passo a passo|completo|compar[ea]|arquitetura|tutorial)\b/i.test(t) ||
    String(t || '').length > 220
  );
}

function needsWebSearch(t) {
  const s = String(t || '').trim().toLowerCase();
  if (s.length < 8 || isSimpleChat(s) || /^(ensinar:|\/imagem|\/img)\b/.test(s)) return false;
  return /\b(hoje|ontem|agora|atual|atualmente|recente|recentes|not[ií]cia|not[ií]cias|novidade|lan[çc]amento|vers[aã]o|pre[çc]o|cota[çc][aã]o|d[oó]lar|euro|bitcoin|tempo|clima|previs[aã]o|placar|jogo|campe[aã]o|resultado|quem ganhou|quem [eé] o|quem lidera|presidente|governador|prefeito|ministro|t[eé]cnico|elei[çc]|estreia|2025|2026|2027|[uú]ltim[ao]s?|novo|nova|quanto custa)\b/.test(s);
}

function wantsWiki(t) {
  const s = String(t || '').trim().toLowerCase();
  if (s.length < 8 || isSimpleChat(s) || needsWebSearch(s) || isComplexQuery(s)) return false;
  if (/^(ensinar:|\/imagem|\/img)\b/.test(s)) return false;
  return /\b(quem foi|o que [eé]|oque [eé]|o que s[aã]o|hist[oó]ria|biografia|significado|onde fica|capital de|defini[çc][aã]o|wikip[eé]dia)\b/.test(s);
}

function cleanQuery(text) {
  return String(text || '')
    .replace(/[?!.,;:()[\]{}"']/g, ' ')
    .replace(/\b(quem foi|quem [eé]|o que [eé]|oque [eé]|o que s[aã]o|me fale sobre|fale sobre|explique|na wikip[eé]dia|wikipedia|por favor|voc[eê] sabe|sobre|hoje|agora|atualmente|not[ií]cias de|últimas)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
}

// BUSCA WEB: Tavily (principal) -> Exa (backup) -> Google News RSS (fallback zero-chave)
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
  } catch {
    return null;
  }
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
  } catch {
    return null;
  }
}

async function searchGoogleNews(query) {
  const q = cleanQuery(query) || String(query || '').slice(0, 80);
  if (q.length < 3) return [];
  try {
    const r = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=pt-BR&gl=BR&ceid=BR:pt-419`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return [];
    const xml = await r.text();
    const items = [];
    const re = /<item>([\s\S]*?)<\/item>/g;
    let m;
    const dec = s => String(s || '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    while ((m = re.exec(xml)) !== null && items.length < 4) {
      const title = dec((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
      const url = dec((m[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
      const date = dec((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]).slice(0, 16);
      if (title && url) items.push({ title, url, snippet: `Manchete (${date}): ${title}` });
    }
    return items;
  } catch {
    return [];
  }
}

async function searchWeb(query) {
  const tv = await searchTavily(query);
  if (tv) return tv;
  const ex = await searchExa(query);
  if (ex) return ex;
  const gn = await searchGoogleNews(query);
  return gn.length ? { answer: '', items: gn, src: 'gnews' } : null;
}

// WIKIPÉDIA: PT-BR -> fallback EN
async function fetchWikiLang(q, lang = 'pt') {
  const sr = await fetch(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=1&utf8=&format=json`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(1800),
  });
  if (!sr.ok) return [];
  const hit = ((await sr.json())?.query?.search || [])[0];
  if (!hit?.title) return [];
  const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(1500),
  });
  if (!r.ok) return [];
  const d = await r.json();
  if (!d?.extract || d.type === 'disambiguation') return [];
  return [{
    title: d.title || hit.title,
    url: d.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`,
    snippet: String(d.extract).replace(/\s+/g, ' ').trim().slice(0, 520),
  }];
}

async function searchWiki(text) {
  const q = cleanQuery(text);
  if (q.length < 3) return [];
  try {
    const pt = await fetchWikiLang(q, 'pt');
    return pt.length ? pt : await fetchWikiLang(q, 'en');
  } catch {
    return [];
  }
}

const TONE_MAP = {
  equilibrado: 'claro, natural e prestativo',
  direto: 'direto, objetivo e técnico',
  didatico: 'didático, claro e com exemplos simples',
  criativo: 'criativo, leve e inspirador',
  formal: 'formal, preciso e profissional',
};

function buildPrompt({ facts, summary, tone, toneNote, web, wiki, voice, complex }) {
  const hoje = new Date().toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const rules = voice
    ? 'MODO VOZ BUSSY: responda em 2 a 3 frases curtas e naturais (até 300 caracteres), sem markdown, sem emojis e sem listas.'
    : complex
      ? 'Responda em português do Brasil de forma limpa e organizada: breve introdução (1–2 linhas) + tópicos ou passos numerados objetivos + código quando pedido. Sem enrolação.'
      : 'FORMATO E TAMANHO: resposta resumida e bem organizada (nem textão, nem seca demais). Para perguntas simples ou papo, responda em 1 parágrafo curto (2–4 frases). Para dúvidas, explicações, dicas, comparações ou "como fazer", dê 1 frase de resumo + 3 a 5 tópicos curtos em markdown (- **Tópico:** explicação direta).';

  const parts = [
    `Você é o Sinjorino, assistente de IA brasileiro. Hoje é ${hoje}.`,
    `Tom: ${TONE_MAP[tone] || TONE_MAP.equilibrado}.${toneNote ? ' Extra: ' + String(toneNote).slice(0, 220) : ''}`,
    rules,
    'Se não souber um fato atual e não houver fonte abaixo, admita brevemente em vez de inventar.',
  ];

  if (summary) parts.push(`RESUMO DA CONVERSA ANTERIOR (mantenha continuidade):\n${summary.slice(0, 1000)}`);
  if (facts.length) parts.push(`MEMÓRIA DO USUÁRIO (incluindo itens "ensinado:"):\n- ${facts.slice(-22).join('\n- ')}`);
  if (web?.items?.length) {
    parts.push(
      `DADOS ATUAIS DA WEB (confie nestes dados acima da sua memória):\n` +
      (web.answer ? `Síntese: ${web.answer}\n` : '') +
      web.items.map(i => `[${i.title}] ${i.snippet}`).join('\n')
    );
  }
  if (wiki.length) {
    parts.push(`WIKIPÉDIA (referência verificada):\n${wiki.map(w => `[${w.title}] ${w.snippet}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

function normMsgs(msgs = []) {
  const out = [];
  for (const m of msgs) {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m?.content || '').trim();
    if (!content) continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n' + content;
    else out.push({ role, content: content.slice(0, 4500) });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  while (out.length && out[out.length - 1].role !== 'user') out.pop();
  return out;
}

async function callGemini(model, system, messages, maxTokens) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY ausente');
  const isLite = /flash-lite/i.test(model);
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: {
          maxOutputTokens: maxTokens,
          thinkingConfig: { thinkingLevel: isLite ? 'MINIMAL' : 'LOW' },
        },
      }),
      signal: AbortSignal.timeout(isLite ? 5500 : 8000),
    }
  );
  if (!r.ok) throw new Error(`Gemini ${model} (${r.status})`);
  const text = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini vazio');
  return { text, provider: 'gemini', model };
}

async function callGroq(model, system, messages, maxTokens) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY ausente');
  const body = { model, messages: [{ role: 'system', content: system }, ...messages], max_tokens: maxTokens, temperature: 0.55 };
  if (/gpt-oss-/i.test(model)) body.reasoning_effort = 'low';
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(6500),
  });
  if (!r.ok) throw new Error(`Groq ${model} (${r.status})`);
  const text = String((await r.json())?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('Groq vazio');
  return { text, provider: 'groq', model };
}

async function run2APIs({ system, messages, maxTokens, complex, voice }) {
  const norm = normMsgs(messages);
  if (!norm.length) throw new Error('Mensagem vazia');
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

function safeParseJSON(raw) {
  const c = String(raw || '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(c); }
  catch {
    const m = c.match(/(\[[\s\S]*\]|\{[\s\S]*\})/);
    try { return m ? JSON.parse(m[1]) : null; } catch { return null; }
  }
}

function localTopics(text) {
  const norm = String(text || '').replace(/```[\s\S]*?```/g, '\nCódigo exibido na tela.\n').replace(/\r\n?/g, '\n');
  const rows = [];
  for (const rl of norm.split('\n')) {
    const l = rl.trim();
    if (!l) continue;
    let m = l.match(/^#{1,4}\s+(.+)$/);
    if (m) { rows.push({ topic: 'Tópico', summary: m[1] }); continue; }
    m = l.match(/^(?:(\d+)[.)]|Passo\s+(\d+)\s*[-:—]?)\s+(.+)$/i);
    if (m) { rows.push({ topic: 'Passo ' + (m[1] || m[2]), summary: m[3] }); continue; }
    m = l.match(/^[-*•]\s+(?:\*\*([^*]+?):\*\*\s*)?(.+)$/);
    if (m) { rows.push({ topic: m[1] || 'Ponto', summary: m[2] }); continue; }
  }
  if (!rows.length) {
    norm.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter(s => s.length > 10).slice(0, 4)
      .forEach((s, i) => rows.push({ topic: i === 0 ? 'Ideia' : 'Detalhe', summary: s }));
  }
  return rows.slice(0, 5).map((r, i) => ({
    num: String(i + 1).padStart(2, '0'),
    topic: r.topic.replace(/[*_`#]/g, '').trim().slice(0, 28),
    summary: r.summary.replace(/[*_`#]/g, '').trim().slice(0, 100),
  }));
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const body = parseBody(req);
  const auth = await getAuthUser(req);
  if (!auth && process.env.ALLOW_PUBLIC_CHAT !== 'true') {
    return res.status(401).json({ error: 'Entre com sua conta para usar a IA na nuvem.' });
  }

  // Extração rápida de fatos para a memória
  if (body.task === 'facts') {
    const txt = String(body.text || '').trim().slice(0, 600);
    if (txt.length < 18) return res.status(200).json({ facts: [] });
    const sys = 'Extraia até 2 fatos pessoais úteis e duradouros ditos pelo usuário em português. Se não houver, retorne []. Responda SOMENTE um array JSON de strings curtas.';
    try {
      const r = await callGemini(GEMINI_FAST, sys, [{ role: 'user', content: txt }], 140);
      const parsed = safeParseJSON(r.text);
      return res.status(200).json({ facts: Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim().length > 3).slice(0, 2) : [] });
    } catch {
      try {
        const g = await callGroq(GROQ_FAST, sys, [{ role: 'user', content: txt }], 140);
        const parsed = safeParseJSON(g.text);
        return res.status(200).json({ facts: Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim().length > 3).slice(0, 2) : [] });
      } catch {
        return res.status(200).json({ facts: [] });
      }
    }
  }

  const clientMsgs = Array.isArray(body.messages) ? body.messages : [];
  const clientFacts = Array.isArray(body.facts) ? body.facts : [];
  let summary = String(body.summary || '').trim();
  const lastUser = [...clientMsgs].reverse().find(m => m.role === 'user')?.content || '';
  const voice = Boolean(body.voice);
  const complex = !voice && isComplexQuery(lastUser);
  const doWeb = Boolean(body.web) || needsWebSearch(lastUser);
  const doWiki = !doWeb && wantsWiki(lastUser);

  // Tudo em paralelo: memória compartilhada Supabase + Web (Tavily/Exa/News) + Wikipédia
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
    summary,
    tone: body.tone || 'equilibrado',
    toneNote: body.toneNote || '',
    web,
    wiki,
    voice,
    complex,
  });

  try {
    const ai = await run2APIs({
      system,
      messages: mergedMsgs.slice(voice ? -6 : -16),
      maxTokens: voice ? 220 : (complex ? 1500 : 900),
      complex,
      voice,
    });

    // Atualiza resumo rolante em conversas longas para o failover manter contexto completo
    if (!voice && mergedMsgs.length >= 16 && mergedMsgs.length % 6 === 0) {
      try {
        const snip = (summary ? `Resumo anterior: ${summary}\n\n` : '') +
          mergedMsgs.slice(-14).map(m => `${m.role === 'user' ? 'Usuário' : 'Sinjorino'}: ${String(m.content).slice(0, 260)}`).join('\n');
        const sr = await callGemini(GEMINI_FAST, 'Resuma em 4 a 6 frases curtas em português, preservando nomes, decisões e objetivo atual.', [{ role: 'user', content: snip }], 220);
        if (sr.text) summary = sr.text.slice(0, 1000);
      } catch {}
    }

    const seen = new Set();
    const sources = [];
    for (const s of [
      ...(web?.items || []).map(i => ({ title: i.title.slice(0, 56), url: i.url })),
      ...wiki.map(w => ({ title: `Wikipédia: ${w.title}`, url: w.url })),
    ]) {
      if (!s.url || seen.has(s.url)) continue;
      seen.add(s.url);
      sources.push(s);
    }

    return res.status(200).json({
      text: ai.text,
      summary,
      sources: sources.slice(0, 5),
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
