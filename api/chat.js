const { getAuthUser, loadSharedMemory } = require('./_lib/auth');
const { searchWikipedia } = require('./_lib/wiki');
const { buildUnifiedSystemPrompt, runWithFailover, safeParseJSON } = require('./_lib/ai');

function fallbackTopics(text) {
  const norm = String(text || '').replace(/```[\s\S]*?```/g, '\nCódigo exibido na tela.\n').replace(/\r\n?/g, '\n');
  const rows = [];
  for (const rl of norm.split('\n')) {
    const l = rl.trim();
    if (!l) continue;
    let m = l.match(/^#{1,4}\s+(.+)$/);
    if (m) { rows.push({ topic: 'Tópico', summary: m[1].slice(0, 100) }); continue; }
    m = l.match(/^(?:(\d+)[.)]|Passo\s+(\d+)\s*[-:—]?)\s+(.+)$/i);
    if (m) { rows.push({ topic: 'Passo ' + (m[1] || m[2]), summary: m[3].slice(0, 100) }); continue; }
    m = l.match(/^[-*•]\s+(.+)$/);
    if (m) { rows.push({ topic: 'Ponto', summary: m[1].slice(0, 100) }); continue; }
  }
  if (!rows.length) {
    norm.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter(s => s.length > 14).slice(0, 4)
      .forEach((s, i) => rows.push({ topic: i === 0 ? 'Ideia' : 'Detalhe', summary: s.slice(0, 100) }));
  }
  return rows.slice(0, 5).map((r, i) => ({
    num: String(i + 1).padStart(2, '0'),
    topic: r.topic.replace(/[*_`#]/g, '').trim(),
    summary: r.summary.replace(/[*_`#]/g, '').trim(),
  }));
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const body = req.body || {};

  // Permite visitante apenas se ALLOW_PUBLIC_CHAT=true; senão exige login Supabase
  const auth = await getAuthUser(req);
  if (!auth && process.env.ALLOW_PUBLIC_CHAT !== 'true') {
    return res.status(401).json({ error: 'Entre com sua conta para usar a IA na nuvem.' });
  }

  // Tarefa leve: extrair fatos novos para a memória
  if (body.task === 'facts') {
    const txt = String(body.text || '').trim().slice(0, 800);
    if (txt.length < 18) return res.status(200).json({ facts: [] });
    try {
      const r = await runWithFailover({
        tier: 'lite',
        maxTokens: 200,
        system: 'Extraia até 2 fatos pessoais úteis e duradouros ditos pelo usuário em português (nome, preferência, profissão, projeto, cidade). Se não houver nada útil, retorne []. Responda SOMENTE um array JSON de strings curtas.',
        messages: [{ role: 'user', content: txt }],
      });
      const parsed = safeParseJSON(r.text);
      const facts = Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string' && x.trim().length > 3).slice(0, 2) : [];
      return res.status(200).json({ facts, provider: r.provider, model: r.model });
    } catch {
      return res.status(200).json({ facts: [] });
    }
  }

  // Chat principal com memória interna compartilhada
  const clientMessages = Array.isArray(body.messages) ? body.messages : [];
  const clientFacts = Array.isArray(body.facts) ? body.facts : [];
  let summary = String(body.summary || '').trim();
  const conversaId = body.conversa_id || null;

  // Carrega memória compartilhada do Supabase para sobreviver a qualquer failover/perda de estado
  const dbMem = auth ? await loadSharedMemory(auth.token, conversaId) : { facts: [], history: [] };
  const mergedFacts = [...new Set([...dbMem.facts, ...clientFacts].map(x => String(x || '').trim()).filter(Boolean))].slice(-35);
  const mergedMessages = clientMessages.length ? clientMessages : dbMem.history;

  const lastUser = [...mergedMessages].reverse().find(m => m.role === 'user')?.content || '';
  if (!lastUser) return res.status(400).json({ error: 'Envie uma mensagem.' });

  // Consulta Wikipédia em paralelo quando fizer sentido
  const wikiResults = await searchWikipedia(lastUser);

  // Prompt unificado: TODAS as IAs do failover recebem exatamente o mesmo contexto + memória + Wikipédia
  const system = buildUnifiedSystemPrompt({
    facts: mergedFacts,
    summary,
    tone: body.tone || 'equilibrado',
    toneNote: body.toneNote || '',
    wiki: wikiResults,
    voice: Boolean(body.voice),
  });

  try {
    // Passa até 28 turnos recentes + resumo rolante para ficar rápido e sem estourar TPM
    const recentMsgs = mergedMessages.slice(-28);

    const ai = await runWithFailover({
      system,
      messages: recentMsgs,
      tier: 'chat',
      maxTokens: body.voice ? 550 : 1600,
      useSearch: Boolean(body.web),
    });

    // Atualiza resumo rolante em conversas longas usando modelo rápido
    if (mergedMessages.length >= 16 && mergedMessages.length % 6 === 0) {
      try {
        const sr = await runWithFailover({
          tier: 'lite',
          maxTokens: 260,
          system: 'Resuma o contexto principal desta conversa em 4 a 6 frases curtas em português, mantendo nomes, decisões, projetos e pedidos importantes.',
          messages: [
            {
              role: 'user',
              content:
                (summary ? `Resumo anterior: ${summary}\n\n` : '') +
                mergedMessages.slice(-16).map(m => `${m.role === 'user' ? 'Usuário' : 'Sinjorino'}: ${String(m.content).slice(0, 320)}`).join('\n'),
            },
          ],
        });
        if (sr.text) summary = sr.text.slice(0, 1200);
      } catch {
        // mantém resumo anterior se falhar
      }
    }

    // Une fontes da Wikipédia + Google Search grounding (sem duplicar URL)
    const seen = new Set();
    const sources = [];
    for (const s of [...wikiResults.map(w => ({ title: `Wikipédia: ${w.title}`, url: w.url })), ...(ai.sources || [])]) {
      if (!s.url || seen.has(s.url)) continue;
      seen.add(s.url);
      sources.push(s);
    }

    return res.status(200).json({
      text: ai.text,
      summary,
      sources,
      topics: body.voice ? fallbackTopics(ai.text) : undefined,
      provider: ai.provider,
      model: ai.model,
      failoverUsed: ai.failoverUsed,
    });
  } catch (err) {
    return res.status(502).json({ error: err.message || 'Falha temporária nos provedores de IA.' });
  }
};
