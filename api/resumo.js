const { getAuthUser, updateConvTitle } = require('./_lib/auth');
const { runWithFailover, safeParseJSON } = require('./_lib/ai');

function localTitle(text) {
  const clean = String(text || '').replace(/https?:\/\/\S+/g, '').replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim();
  const words = clean.split(' ').filter(Boolean).slice(0, 5);
  const title = words.join(' ');
  return title ? title[0].toUpperCase() + title.slice(1) : 'Nova conversa';
}

function localTopics(text) {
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

  const auth = await getAuthUser(req);
  if (!auth && process.env.ALLOW_PUBLIC_CHAT !== 'true') {
    return res.status(401).json({ error: 'Não autorizado.' });
  }

  const { mode = 'topicos', text = '', messages = [], previousSummary = '', conversa_id = null } = req.body || {};

  // 1) TÍTULO CURTO DA CONVERSA
  if (mode === 'titulo') {
    const sample = messages.length
      ? messages.slice(0, 4).map(m => `${m.role === 'user' ? 'U' : 'A'}: ${String(m.content).slice(0, 220)}`).join('\n')
      : String(text || '').slice(0, 500);
    if (!sample.trim()) return res.status(200).json({ title: 'Nova conversa' });

    let title = '';
    try {
      const r = await runWithFailover({
        tier: 'lite',
        maxTokens: 40,
        system: 'Crie um título curto de 2 a 5 palavras em português para esta conversa. Sem aspas, sem ponto final, sem emojis.',
        messages: [{ role: 'user', content: sample }],
      });
      title = r.text.replace(/["'«»“”.!?]/g, '').trim().slice(0, 48);
    } catch {
      title = localTitle(sample);
    }

    if (conversa_id && auth?.token) await updateConvTitle(auth.token, conversa_id, title);
    return res.status(200).json({ title });
  }

  // 2) TÓPICOS ESTRUTURADOS PARA A FALA DO BUSSY
  if (mode === 'topicos') {
    const clean = String(text || '').trim().slice(0, 3500);
    if (!clean) return res.status(200).json({ topics: [] });

    try {
      const r = await runWithFailover({
        tier: 'lite',
        maxTokens: 360,
        system:
          'Resuma a fala abaixo em até 5 tópicos curtos em português para um painel de voz. Responda SOMENTE um array JSON no formato: [{"topic":"Palavra curta","summary":"Resumo direto em até 90 caracteres"}].',
        messages: [{ role: 'user', content: clean }],
      });
      const parsed = safeParseJSON(r.text);
      if (Array.isArray(parsed) && parsed.length) {
        const topics = parsed.slice(0, 5).map((item, i) => ({
          num: String(i + 1).padStart(2, '0'),
          topic: String(item.topic || 'Ponto').slice(0, 28),
          summary: String(item.summary || '').slice(0, 120),
        })).filter(t => t.summary);
        if (topics.length) return res.status(200).json({ topics, provider: r.provider, model: r.model });
      }
    } catch {
      // cai no extrator local
    }
    return res.status(200).json({ topics: localTopics(clean), provider: 'local' });
  }

  // 3) RESUMO ROLANTE DE MEMÓRIA COMPARTILHADA
  if (mode === 'memoria') {
    const snippet = messages
      .slice(-24)
      .map(m => `${m.role === 'user' ? 'Usuário' : 'Sinjorino'}: ${String(m.content).slice(0, 320)}`)
      .join('\n');
    if (!snippet.trim()) return res.status(200).json({ summary: previousSummary });

    try {
      const r = await runWithFailover({
        tier: 'lite',
        maxTokens: 280,
        system: 'Atualize o resumo desta conversa em 4 a 6 frases curtas em português, preservando fatos, decisões, nomes e objetivo atual.',
        messages: [{ role: 'user', content: `${previousSummary ? `Resumo anterior: ${previousSummary}\n\n` : ''}${snippet}` }],
      });
      return res.status(200).json({ summary: r.text.slice(0, 1200), provider: r.provider, model: r.model });
    } catch {
      return res.status(200).json({ summary: previousSummary });
    }
  }

  return res.status(400).json({ error: 'mode inválido. Use: titulo, topicos ou memoria.' });
};
