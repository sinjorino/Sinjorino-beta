const { MODELS, parseBody, getAuthUser, consumir, updateConvTitle, runFailover, callGroq, callGemini, safeParseJSON } = require('./ai');

function localTitle(t) {
  const w = String(t || '').replace(/https?:\/\/\S+/g, '').replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 5).join(' ');
  return w ? w[0].toUpperCase() + w.slice(1) : 'Nova conversa';
}

function localTopics(text) {
  const clean = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/\r\n?/g, '\n'), rows = [];
  for (const rl of clean.split('\n')) {
    const l = rl.trim(); if (!l) continue;
    let m = l.match(/^[-*•]\s+(?:\*\*([^*]+?):\*\*\s*)?(.+)$/); if (m) { rows.push({ topic: m[1] || 'Ponto', summary: m[2] }); continue; }
    m = l.match(/^(?:(\d+)[.)]|Passo\s+(\d+))\s+(.+)$/i); if (m) rows.push({ topic: 'Passo ' + (m[1] || m[2]), summary: m[3] });
  }
  if (!rows.length) clean.split(/(?<=[.!?])\s+/).filter(s => s.length > 10).slice(0, 4).forEach((s, i) => rows.push({ topic: i === 0 ? 'Ideia' : 'Detalhe', summary: s }));
  return rows.slice(0, 4).map((r, i) => ({ num: String(i + 1).padStart(2, '0'), topic: r.topic.replace(/[*_`#]/g, '').slice(0, 26), summary: r.summary.replace(/[*_`#]/g, '').slice(0, 95) }));
}

async function runLite(system, content, maxTokens) {
  const msgs = [{ role: 'user', content }];
  const r = await runFailover([
    { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, system, msgs, maxTokens, 4500) },
    { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, system, msgs, maxTokens, 4500) },
    { id: 'groq:qwen', run: () => callGroq(MODELS.groqAlt, system, msgs, maxTokens, 4500) },
  ]);
  return r.text;
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const auth = await getAuthUser(req);
  if (!auth && process.env.ALLOW_PUBLIC_CHAT !== 'true') return res.status(401).json({ error: 'Não autorizado.' });

  if (auth && !(await consumir(`u:${auth.user.id}:res`, 200)).ok) return res.status(429).json({ error: 'Limite diário atingido.' });

  const { mode = 'topicos', text = '', messages = [], previousSummary = '', conversa_id = null } = parseBody(req);

  if (mode === 'titulo') {
    const sample = messages.length ? messages.slice(0, 3).map(m => `${m.role === 'user' ? 'U' : 'A'}: ${String(m.content).slice(0, 180)}`).join('\n') : String(text || '').slice(0, 360);
    if (!sample.trim()) return res.status(200).json({ title: 'Nova conversa' });
    let title = '';
    try { title = (await runLite('Título curto de 2 a 5 palavras em português, sem aspas, ponto ou emojis.', sample, 32)).replace(/["'«»“”.!?]/g, '').trim().slice(0, 48); }
    catch { title = localTitle(sample); }
    if (conversa_id && auth?.token) await updateConvTitle(auth.token, conversa_id, title);
    return res.status(200).json({ title });
  }

  if (mode === 'topicos') {
    const clean = String(text || '').trim().slice(0, 2600);
    if (!clean) return res.status(200).json({ topics: [] });
    try {
      const parsed = safeParseJSON(await runLite('Resuma em até 4 tópicos curtos em português. SOMENTE JSON: [{"topic":"Palavra","summary":"Resumo até 85 chars"}].', clean, 260));
      if (Array.isArray(parsed) && parsed.length) {
        const topics = parsed.slice(0, 4).map((it, i) => ({ num: String(i + 1).padStart(2, '0'), topic: String(it.topic || 'Ponto').slice(0, 26), summary: String(it.summary || '').slice(0, 100) })).filter(t => t.summary);
        if (topics.length) return res.status(200).json({ topics });
      }
    } catch {}
    return res.status(200).json({ topics: localTopics(clean) });
  }

  if (mode === 'memoria') {
    const snip = messages.slice(-14).map(m => `${m.role === 'user' ? 'U' : 'A'}: ${String(m.content).slice(0, 240)}`).join('\n');
    if (!snip.trim()) return res.status(200).json({ summary: previousSummary });
    try { return res.status(200).json({ summary: (await runLite('Resuma em 3 a 5 frases curtas em português mantendo fatos e objetivo.', (previousSummary ? `Anterior: ${previousSummary}\n` : '') + snip, 200)).slice(0, 900) }); }
    catch { return res.status(200).json({ summary: previousSummary }); }
  }

  return res.status(400).json({ error: 'mode inválido.' });
};
