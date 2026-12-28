const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const GEMINI_LITE = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';
const GROQ_LITE = process.env.GROQ_LITE_MODEL || 'openai/gpt-oss-20b';
const GROQ_FALLBACK = process.env.GROQ_FALLBACK_MODEL || 'qwen/qwen3.8-27b';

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
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const user = await r.json();
    return user && user.id ? { user, token } : null;
  } catch { return null; }
}

async function updateConvTitle(token, conversaId, titulo) {
  if (!token || !conversaId || !titulo || !SUPABASE_URL || !SUPABASE_ANON_KEY) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/conversas?id=eq.${encodeURIComponent(conversaId)}`, {
      method: 'PATCH',
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ titulo: String(titulo).slice(0, 60) }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {}
}

async function runLite(system, content, maxTokens = 260) {
  const gKey = process.env.GEMINI_API_KEY;
  if (gKey) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_LITE)}:generateContent?key=${encodeURIComponent(gKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: content }] }],
          generationConfig: { maxOutputTokens: maxTokens, thinkingConfig: { thinkingLevel: 'minimal' } },
        }),
        signal: AbortSignal.timeout(6500),
      });
      if (r.ok) {
        const text = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
        if (text) return text;
      }
    } catch {}
  }
  const qKey = process.env.GROQ_API_KEY;
  if (qKey) {
    for (const model of [GROQ_LITE, GROQ_FALLBACK]) {
      try {
        const body = { model, messages: [{ role: 'system', content: system }, { role: 'user', content }], max_tokens: maxTokens, temperature: 0.4 };
        if (/gpt-oss-/i.test(model)) body.reasoning_effort = 'low';
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${qKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(6500),
        });
        if (r.ok) {
          const text = String((await r.json())?.choices?.[0]?.message?.content || '').trim();
          if (text) return text;
        }
      } catch {}
    }
  }
  throw new Error('Sem provedor disponível');
}

function safeJSON(raw) {
  const c = String(raw || '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(c); } catch { const m = c.match(/(\[[\s\S]*\])/); try { return m ? JSON.parse(m[1]) : null; } catch { return null; } }
}

function localTitle(t) {
  const w = String(t || '').replace(/https?:\/\/\S+/g, '').replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 5).join(' ');
  return w ? w[0].toUpperCase() + w.slice(1) : 'Nova conversa';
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

  const auth = await getAuthUser(req);
  if (!auth && process.env.ALLOW_PUBLIC_CHAT !== 'true') return res.status(401).json({ error: 'Não autorizado.' });

  const { mode = 'topicos', text = '', messages = [], previousSummary = '', conversa_id = null } = parseBody(req);

  if (mode === 'titulo') {
    const sample = messages.length ? messages.slice(0, 4).map(m => `${m.role === 'user' ? 'U' : 'A'}: ${String(m.content).slice(0, 220)}`).join('\n') : String(text || '').slice(0, 500);
    if (!sample.trim()) return res.status(200).json({ title: 'Nova conversa' });
    let title = '';
    try { title = (await runLite('Crie um título curto de 2 a 5 palavras em português. Sem aspas, ponto final ou emojis.', sample, 40)).replace(/["'«»“”.!?]/g, '').trim().slice(0, 48); }
    catch { title = localTitle(sample); }
    if (conversa_id && auth?.token) await updateConvTitle(auth.token, conversa_id, title);
    return res.status(200).json({ title });
  }

  if (mode === 'topicos') {
    const clean = String(text || '').trim().slice(0, 3500);
    if (!clean) return res.status(200).json({ topics: [] });
    try {
      const parsed = safeJSON(await runLite('Resuma a fala em até 5 tópicos curtos em português. Responda SOMENTE JSON: [{"topic":"Palavra curta","summary":"Resumo em até 90 caracteres"}].', clean, 340));
      if (Array.isArray(parsed) && parsed.length) {
        const topics = parsed.slice(0, 5).map((it, i) => ({ num: String(i + 1).padStart(2, '0'), topic: String(it.topic || 'Ponto').slice(0, 28), summary: String(it.summary || '').slice(0, 120) })).filter(t => t.summary);
        if (topics.length) return res.status(200).json({ topics });
      }
    } catch {}
    return res.status(200).json({ topics: localTopics(clean) });
  }

  if (mode === 'memoria') {
    const snip = messages.slice(-24).map(m => `${m.role === 'user' ? 'Usuário' : 'Sinjorino'}: ${String(m.content).slice(0, 320)}`).join('\n');
    if (!snip.trim()) return res.status(200).json({ summary: previousSummary });
    try { return res.status(200).json({ summary: (await runLite('Atualize o resumo em 4 a 6 frases curtas em português.', (previousSummary ? `Resumo anterior: ${previousSummary}\n\n` : '') + snip, 280)).slice(0, 1200) }); }
    catch { return res.status(200).json({ summary: previousSummary }); }
  }

  return res.status(400).json({ error: 'mode inválido.' });
};
