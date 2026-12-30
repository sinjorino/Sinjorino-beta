const {
  MODELS, parseBody, getAuthUser, loadSharedMemory,
  runFailover, getBreakerStatus, callGroq, callGemini,
  searchWeb, searchWiki, safeParseJSON,
} = require('./ai');

const SENTINEL = '[[PRECISA_RECENTE]]';
const TONE_MAP = {
  equilibrado: 'claro, natural e prestativo',
  direto: 'direto, objetivo e técnico',
  didatico: 'didático e com exemplos simples',
  criativo: 'criativo e leve',
  formal: 'formal e preciso',
};

const isSimple = t => { const s = String(t || '').trim().toLowerCase(); return s.length < 36 && /^(oi|ol[aá]|e a[ií]|bom dia|boa tarde|boa noite|tudo bem|valeu|obrigad|tchau|ok|blz)\b/.test(s); };
const isComplex = t => /\b(c[oó]digo|python|javascript|html|css|sql|java|script|api|algoritmo|debug|corrij|refator|artigo|detalhad|passo a passo|completo|compar[ea]|arquitetura|tutorial)\b/i.test(t) || String(t || '').length > 220;
const isClearlyRecent = t => { const s = String(t || '').trim().toLowerCase(); return !isSimple(s) && !/^(ensinar:|\/imagem|\/img)\b/.test(s) && /\b(hoje|ontem|agora|atual|atualmente|recente|recentes|not[ií]cia|not[ií]cias|novidade|lan[çc]amento|vers[aã]o|pre[çc]o|cota[çc][aã]o|d[oó]lar|bitcoin|tempo|clima|placar|jogo|campe[aã]o|resultado|quem ganhou|quem lidera|elei[çc]|2025|2026|2027|[uú]ltim[ao]s?|quanto custa|presidente atual)\b/.test(s); };
const wantsWiki = t => { const s = String(t || '').trim().toLowerCase(); return s.length >= 8 && !isSimple(s) && !isComplex(s) && /\b(quem foi|o que [eé]|oque [eé]|o que s[aã]o|hist[oó]ria|biografia|significado|onde fica|capital de|defini[çc][aã]o|wikip[eé]dia)\b/.test(s); };

function buildPrompt({ facts, summary, tone, toneNote, web, wiki, voice, complex, allowSentinel }) {
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: 'long', day: 'numeric' });
  const rules = voice
    ? 'MODO VOZ BUSSY: 2 a 5 frases curtas e naturais (até 2000 caracteres), sem markdown, emojis ou listas.'
    : complex
      ? 'Resposta limpa e organizada: 1–3 linhas de resumo + tópicos/passos objetivos + código se pedido.'
      : 'Resposta resumida e organizada: para papo simples, 2–5 frases; para dúvidas/dicas/explicações, 1 frase de resumo + 3 a 5 tópicos curtos (- **Tópico:** explicação). Sem textão.';
  const p = [`Você é o Sinjorino (IA brasileira). Hoje: ${hoje}. Tom: ${TONE_MAP[tone] || TONE_MAP.equilibrado}.${toneNote ? ' Extra: ' + String(toneNote).slice(0, 180) : ''}`, rules];
  if (allowSentinel) p.push(`ECONOMIA/PRECISÃO: se a pergunta depender de fato, evento, lançamento, versão, cargo ou dado posterior a SETEMBRO DE 2024 sem certeza absoluta, responda EXATAMENTE e SOMENTE: ${SENTINEL}`);
  if (summary) p.push(`Resumo anterior: ${summary.slice(0, 750)}`);
  if (facts.length) p.push(`Memória: ${facts.slice(-15).join(' | ')}`);
  if (web?.items?.length) p.push(`DADOS ATUAIS DA WEB:\n${web.answer ? web.answer + '\n' : ''}${web.items.map(i => `[${i.title}] ${i.snippet}`).join('\n')}`);
  if (wiki.length) p.push(`WIKIPÉDIA:\n${wiki.map(w => `[${w.title}] ${w.snippet}`).join('\n')}`);
  return p.join('\n\n');
}

function localTopics(text) {
  const clean = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/\r\n?/g, '\n'), rows = [];
  for (const rl of clean.split('\n')) {
    const l = rl.trim(); if (!l) continue;
    let m = l.match(/^[-*•]\s+(?:\*\*([^*]+?):\*\*\s*)?(.+)$/); if (m) { rows.push({ topic: m[1] || 'Ponto', summary: m[2] }); continue; }
    m = l.match(/^(?:(\d+)[.)]|Passo\s+(\d+))\s+(.+)$/i); if (m) rows.push({ topic: 'Passo ' + (m[1] || m[2]), summary: m[3] });
  }
  if (!rows.length) clean.split(/(?<=[.!?])\s+/).filter(s => s.length > 10).slice(0, 3).forEach((s, i) => rows.push({ topic: i === 0 ? 'Resumo' : 'Detalhe', summary: s }));
  return rows.slice(0, 4).map((r, i) => ({ num: String(i + 1).padStart(2, '0'), topic: r.topic.replace(/[*_`#]/g, '').slice(0, 26), summary: r.summary.replace(/[*_`#]/g, '').slice(0, 95) }));
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const body = parseBody(req);
  const auth = await getAuthUser(req);
  if (!auth && process.env.ALLOW_PUBLIC_CHAT !== 'true') return res.status(401).json({ error: 'Entre com sua conta para usar a IA na nuvem.' });

  if (body.task === 'facts') {
    const txt = String(body.text || '').trim().slice(0, 500);
    if (txt.length < 18) return res.status(200).json({ facts: [] });
    const sys = 'Extraia até 2 fatos pessoais úteis em JSON array de strings curtas. Se não houver, [].';
    try {
      const r = await runFailover([
        { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, sys, [{ role: 'user', content: txt }], 110, 4500) },
        { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, sys, [{ role: 'user', content: txt }], 110, 4500) },
      ]);
      const p = safeParseJSON(r.text);
      return res.status(200).json({ facts: Array.isArray(p) ? p.filter(x => typeof x === 'string' && x.trim().length > 3).slice(0, 2) : [] });
    } catch { return res.status(200).json({ facts: [] }); }
  }

  const clientMsgs = Array.isArray(body.messages) ? body.messages : [];
  const clientFacts = Array.isArray(body.facts) ? body.facts : [];
  const lastUser = [...clientMsgs].reverse().find(m => m.role === 'user')?.content || '';
  const voice = Boolean(body.voice), complex = !voice && isComplex(lastUser);
  const recentHint = Boolean(body.web) || isClearlyRecent(lastUser);
  const wikiHint = !recentHint && wantsWiki(lastUser);
  const maxTokens = voice ? 210 : (complex ? 1400 : 800);

  const [dbMem, preWeb, preWiki] = await Promise.all([
    auth ? loadSharedMemory(auth.token, body.conversa_id || null) : Promise.resolve({ facts: [], history: [] }),
    recentHint ? searchWeb(lastUser) : Promise.resolve(null),
    wikiHint ? searchWiki(lastUser) : Promise.resolve([]),
  ]);

  const facts = [...new Set([...dbMem.facts, ...clientFacts].map(x => String(x || '').trim()).filter(Boolean))];
  const msgs = (clientMsgs.length ? clientMsgs : dbMem.history).slice(voice ? -6 : (complex ? -12 : -10));
  if (!msgs.length) return res.status(400).json({ error: 'Envie uma mensagem.' });
  const summary = String(body.summary || '').trim();
  let web = preWeb, wiki = preWiki, ai = null, escalated = false;

  try {
    if (recentHint) {
      const sys = buildPrompt({ facts, summary, tone: body.tone, toneNote: body.toneNote, web, wiki, voice, complex, allowSentinel: false });
      ai = await runFailover([
        { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, sys, msgs, maxTokens, 6000) },
        { id: 'gemini:smart', run: () => callGemini(MODELS.geminiSmart, sys, msgs, maxTokens, 7500) },
        { id: 'groq:120b', run: () => callGroq(MODELS.groqSmart, sys, msgs, maxTokens, 6000) },
        { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, sys, msgs, maxTokens, 5000) },
      ]);
    } else {
      const groqSys = buildPrompt({ facts, summary, tone: body.tone, toneNote: body.toneNote, web: null, wiki, voice, complex, allowSentinel: !wiki.length });
      ai = await runFailover([
        { id: complex ? 'groq:120b' : 'groq:20b', run: () => callGroq(complex ? MODELS.groqSmart : MODELS.groqFast, groqSys, msgs, maxTokens, 5500) },
        { id: complex ? 'groq:20b' : 'groq:120b', run: () => callGroq(complex ? MODELS.groqFast : MODELS.groqSmart, groqSys, msgs, maxTokens, 5500) },
        { id: 'groq:qwen', run: () => callGroq(MODELS.groqAlt, groqSys, msgs, maxTokens, 5500) },
        { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, groqSys, msgs, maxTokens, 6000) },
      ]);
      if (ai.text.includes(SENTINEL)) {
        escalated = true;
        const [fw, fk] = await Promise.all([searchWeb(lastUser), searchWiki(lastUser)]);
        web = fw || web; if (fk.length) wiki = fk;
        const gemSys = buildPrompt({ facts, summary, tone: body.tone, toneNote: body.toneNote, web, wiki, voice, complex, allowSentinel: false });
        ai = await runFailover([
          { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, gemSys, msgs, maxTokens, 6500) },
          { id: 'gemini:smart', run: () => callGemini(MODELS.geminiSmart, gemSys, msgs, maxTokens, 7500) },
          { id: 'groq:120b', run: () => callGroq(MODELS.groqSmart, gemSys, msgs, maxTokens, 6000) },
        ]);
      }
    }

    const cleanText = ai.text.replaceAll(SENTINEL, '').trim();
    const sources = [...(web?.items || []).map(i => ({ title: i.title.slice(0, 54), url: i.url })), ...wiki.map(w => ({ title: `Wikipédia: ${w.title}`, url: w.url }))].filter(s => s.url).slice(0, 4);
    return res.status(200).json({ text: cleanText, summary, sources, topics: voice ? localTopics(cleanText) : undefined, provider: ai.provider, model: ai.model, escalatedToRecent: escalated || recentHint, searchUsed: web?.src || (wiki.length ? 'wikipedia' : 'none'), failoverUsed: ai.failoverUsed, breakers: getBreakerStatus() });
  } catch (err) {
    return res.status(502).json({ error: err.message, breakers: getBreakerStatus() });
  }
};
