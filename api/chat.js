const {
  MODELS, USAGE_MEM, todayKey, setSecurityCors, getClientIp,
  parseBody, sbServiceFetch, getAuthUser, loadSharedMemory,
  runFailover, getBreakerStatus, callGroq, callGemini,
  searchWeb, searchWiki, safeParseJSON, consumir,
} = require('./ai');

const SENTINEL = '[[PRECISA_RECENTE]]';
const DAILY_LIMIT = 50;
const TONE_MAP = {
  equilibrado: 'claro, natural e prestativo',
  direto: 'direto, objetivo e técnico',
  didatico: 'didático e com exemplos simples',
  criativo: 'criativo e leve',
  formal: 'formal e preciso',
};

const isSimple = t => { const s = String(t || '').trim().toLowerCase(); return s.length < 36 && /^(oi|ol[aá]|e a[ií]|bom dia|boa tarde|boa noite|tudo bem|valeu|obrigad|tchau|ok|blz)\b/.test(s); };
const isComplex = t => /\b(c[oó]digo|python|javascript|html|css|sql|java|script|api|algoritmo|debug|corrij|refator|artigo|detalhad|passo a passo|completo|compar[ea]|arquitetura|tutorial)\b/i.test(t) || String(t || '').length > 220;
const isClearlyRecent = t => { const s = String(t || '').trim().toLowerCase(); return !isSimple(s) && !/^(ensinar[:=]|\/imagem|\/img)\b/.test(s) && /\b(hoje|ontem|agora|atual|atualmente|recente|recentes|not[ií]cia|not[ií]cias|novidade|lan[çc]amento|vers[aã]o|pre[çc]o|cota[çc][aã]o|d[oó]lar|bitcoin|tempo|clima|placar|jogo|campe[aã]o|resultado|quem ganhou|quem lidera|elei[çc]|2025|2026|2027|[uú]ltim[ao]s?|quanto custa|presidente atual)\b/.test(s); };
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

async function checkAndIncQuota(day, userKey) {
  const r = await consumir(userKey, DAILY_LIMIT);
  return { ok: r.ok, used: r.ok ? r.used : DAILY_LIMIT, limit: DAILY_LIMIT };
}

async function trackApiUsage(day, providerId, isError = false) {
  if (!providerId) return;
  const memKey = `${day}:${providerId}`;
  const m = (USAGE_MEM[memKey] ||= { chamadas: 0, erros: 0 });
  m.chamadas += 1;
  if (isError) m.erros += 1;
  try {
    const rows = await sbServiceFetch(`api_uso?dia=eq.${day}&provedor=eq.${encodeURIComponent(providerId)}&select=chamadas,erros`);
    if (Array.isArray(rows) && rows[0]) {
      await sbServiceFetch(`api_uso?dia=eq.${day}&provedor=eq.${encodeURIComponent(providerId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          chamadas: Number(rows[0].chamadas || 0) + 1,
          erros: Number(rows[0].erros || 0) + (isError ? 1 : 0),
        }),
      }).catch(() => null);
    } else {
      await sbServiceFetch('api_uso', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ dia: day, provedor: providerId, chamadas: 1, erros: isError ? 1 : 0 }),
      }).catch(() => null);
    }
  } catch {}
}

function logEvent({ userKey, userId, email, providerLogin, tipo, alvo, detalhe, ip }) {
  sbServiceFetch('eventos_usuario', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      user_key: userKey,
      user_id: userId,
      email: email || null,
      provedor_login: providerLogin || 'google',
      tipo,
      alvo: String(alvo || 'chat').slice(0, 80),
      detalhe: String(detalhe || '').slice(0, 400),
      ip: ip || null,
    }),
  }).catch(() => null);
}

async function handleTeach(rawText, auth, quota) {
  const payload = rawText.replace(/^ensinar\s*[:=]\s*/i, '').trim();
  const eq = payload.indexOf('=');
  const temaRaw = eq > 0 ? payload.slice(0, eq).trim() : '';
  const respRaw = eq > 0 ? payload.slice(eq + 1).trim() : payload;
  if (!respRaw || respRaw.length < 3) {
    return { text: 'Use assim: `ensinar: tema = resposta` (ex.: `ensinar: capital do Brasil = Brasília`).', taught: { approved: false }, quota };
  }

  const autorNome =
    auth.user.user_metadata?.usuario ||
    auth.user.user_metadata?.full_name ||
    auth.user.user_metadata?.name ||
    (auth.user.email || '').split('@')[0] ||
    'Usuário';

  const sys = 'Você modera o Mapa dos Usuários do Sinjorino. Analise o ensinamento enviado e responda SOMENTE JSON válido: {"approved":true/false,"categoria":"1 palavra","pergunta":"tema curto","resposta":"resposta clara e corrigida se precisar","motivo":"motivo curto se reprovar"}. Reprove spam, ofensa, dado pessoal ou informação falsa.';
  const prompt = `Tema informado: "${temaRaw || 'deduzir pelo conteúdo'}"\nResposta informada: "${respRaw}"`;

  try {
    const r = await runFailover([
      { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, sys, [{ role: 'user', content: prompt }], 220, 5000) },
      { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, sys, [{ role: 'user', content: prompt }], 220, 5000) },
    ]);
    const parsed = safeParseJSON(r.text);
    if (!parsed || !parsed.approved) {
      return {
        text: `Não pude publicar no Mapa dos Usuários: ${parsed?.motivo || 'conteúdo inválido ou impreciso.'}`,
        taught: { approved: false },
        quota,
      };
    }
    const pergunta = String(parsed.pergunta || temaRaw || 'Conhecimento').slice(0, 140);
    const resposta = String(parsed.resposta || respRaw).slice(0, 400);
    const categoria = String(parsed.categoria || 'Geral').slice(0, 30);

    await sbServiceFetch('mapa_usuarios', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ pergunta, resposta, categoria, autor_nome: autorNome }),
    });

    return {
      text: `Ensinamento verificado pela IA e publicado no **Mapa dos Usuários**!\n\n- **Categoria:** ${categoria}\n- **Tema:** ${pergunta}\n- **Resposta:** ${resposta}`,
      taught: { approved: true },
      quota,
    };
  } catch {
    return { text: 'Não consegui verificar seu ensinamento agora. Tente novamente em instantes.', taught: { approved: false }, quota };
  }
}

module.exports = async function handler(req, res) {
  try {
    setSecurityCors(req, res);
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

    const body = parseBody(req);
    const auth = await getAuthUser(req);
    if (!auth) return res.status(401).json({ error: 'Entre com sua conta Google para usar o Sinjorino.' });

    const clientIp = getClientIp(req);
    const userKey = `u:${auth.user.id}`;
    const userEmail = auth.user.email || null;
    const providerLogin = auth.user.app_metadata?.provider || 'google';
    const day = todayKey();

    if (body.task === 'bz') {
      const r = await consumir(`${userKey}:bz`, 600, 15);
      return res.status(r.ok ? 200 : 429).json({ ok: r.ok });
    }

    if (body.task === 'facts') {
      if (!(await consumir(`${userKey}:facts`, 50)).ok) return res.status(200).json({ facts: [] });
      const txt = String(body.text || '').trim().slice(0, 500);
      if (txt.length < 8 || !/(^|\s)(eu|meu|minha|meus|minhas|sou|moro|trabalho|estudo|gosto|adoro|prefiro|tenho|me chamo)(\s|$|[,.!?])/i.test(txt)) return res.status(200).json({ facts: [] });
      const sys = 'Você só extrai dados, não converse nem responda à mensagem. Liste até 2 informações pessoais duradouras que a própria pessoa afirmou sobre si, curtas, no formato "Nome: Ana" ou "Gosta de futebol". Não descreva o pedido nem respostas de IA. Ignore senhas, documentos, saúde, religião, política e sexualidade. Responda somente um array JSON de strings; se não houver, [].';
      try {
        const r = await runFailover([
          { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, sys, [{ role: 'user', content: txt }], 110, 4500) },
          { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, sys, [{ role: 'user', content: txt }], 110, 4500) },
        ]);
        const p = safeParseJSON(r.text);
        return res.status(200).json({ facts: Array.isArray(p) ? p.filter(x => typeof x === 'string' && x.trim().length > 3).slice(0, 2) : [] });
      } catch { return res.status(200).json({ facts: [] }); }
    }

    const clientMsgs = (Array.isArray(body.messages) ? body.messages.slice(-12) : []).map(m => ({ role: m?.role, content: String(m?.content || '').slice(0, 3000) }));
    const clientFacts = Array.isArray(body.facts) ? body.facts.slice(-15).map(f => String(f).slice(0, 200)) : [];
    const lastUser = [...clientMsgs].reverse().find(m => m.role === 'user')?.content || '';
    if (!lastUser.trim()) return res.status(400).json({ error: 'Envie uma mensagem.' });

    if (lastUser.trim().split(/\s+/).length > 50 || lastUser.length > 600) return res.status(400).json({ error: 'Use no máximo 50 palavras (600 caracteres) por pergunta.' });
    if (body.voice && !(await consumir(`${userKey}:bz`, 600, 0)).ok) return res.status(429).json({ error: 'O teste do Bussy acabou por hoje.' });

    // Verifica limite diário e registra pergunta + IP do usuário
    const quota = await checkAndIncQuota(day, userKey);
    if (!quota.ok) {
      return res.status(429).json({
        error: `Você atingiu o limite diário de ${DAILY_LIMIT} perguntas. Volte amanhã!`,
        quota,
      });
    }

    const voice = Boolean(body.voice);
    logEvent({
      userKey,
      userId: auth.user.id,
      email: userEmail,
      providerLogin,
      tipo: 'pergunta',
      alvo: voice ? 'voz' : 'chat',
      detalhe: lastUser,
      ip: clientIp,
    });

    // Comando ensinar: tema = resposta
    if (/^ensinar\s*[:=]/i.test(lastUser.trim())) {
      const taughtRes = await handleTeach(lastUser.trim(), auth, quota);
      return res.status(200).json(taughtRes);
    }

    const complex = !voice && isComplex(lastUser);
    const recentHint = Boolean(body.web) || isClearlyRecent(lastUser);
    const wikiHint = !recentHint && wantsWiki(lastUser);
    const maxTokens = voice ? 210 : (complex ? 1400 : 800);

    const [dbMem, preWeb, preWiki] = await Promise.all([
      loadSharedMemory(auth.token, body.conversa_id || null),
      recentHint ? searchWeb(lastUser) : Promise.resolve(null),
      wikiHint ? searchWiki(lastUser) : Promise.resolve([]),
    ]);

    const facts = [...new Set([...dbMem.facts, ...clientFacts].map(x => String(x || '').trim()).filter(Boolean))];
    const msgs = (clientMsgs.length ? clientMsgs : dbMem.history).slice(voice ? -6 : (complex ? -12 : -10));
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

      trackApiUsage(day, ai.id, false).catch(() => null);

      const cleanText = ai.text.replaceAll(SENTINEL, '').trim();
      const sources = [...(web?.items || []).map(i => ({ title: i.title.slice(0, 54), url: i.url })), ...wiki.map(w => ({ title: `Wikipédia: ${w.title}`, url: w.url }))].filter(s => s.url).slice(0, 4);
      return res.status(200).json({
        text: cleanText,
        summary,
        quota,
        sources,
        topics: voice ? localTopics(cleanText) : undefined,
        provider: ai.provider,
        model: ai.model,
        escalatedToRecent: escalated || recentHint,
        searchUsed: web?.src || (wiki.length ? 'wikipedia' : 'none'),
        failoverUsed: ai.failoverUsed,
        breakers: getBreakerStatus(),
      });
    } catch (err) {
      trackApiUsage(day, 'groq:20b', true).catch(() => null);
      return res.status(502).json({ error: err.message, quota, breakers: getBreakerStatus() });
    }
  } catch (err) {
    console.error('[api/chat]', err);
    return res.status(500).json({ error: err?.message || 'Erro interno no chat.' });
  }
};
