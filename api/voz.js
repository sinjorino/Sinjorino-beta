const { parseBody, getAuthUser, consumir, runFailover, ttsAzure, ttsGemini } = require('./ai');
const cache = new Map();

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  const auth = await getAuthUser(req);
  if (!auth) return res.status(401).json({ error: 'Não autorizado.' });
  const k = `u:${auth.user.id}`;
  if (!(await consumir(`${k}:bz`, 600, 0)).ok || !(await consumir(`${k}:tts`, 150)).ok) return res.status(429).json({ error: 'O teste do Bussy acabou por hoje.' });

  const body = parseBody(req);
  const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 320);
  const vozN = Math.min(4, Math.max(1, Number(body.voz) || 1));
  if (!text) return res.status(400).json({ error: 'Texto vazio.' });

  const ck = `${vozN}:${text}`, hit = cache.get(ck);
  if (hit) { res.setHeader('Content-Type', hit.contentType); res.setHeader('X-TTS-Provider', hit.provider + '-cache'); return res.status(200).send(hit.buf); }

  try {
    const out = await runFailover([
      { id: 'azure:tts', run: () => ttsAzure(text, vozN) },
      { id: 'gemini:tts', run: () => ttsGemini(text, vozN) },
    ]);
    if (text.length <= 110) { if (cache.size >= 40) cache.delete(cache.keys().next().value); cache.set(ck, out); }
    res.setHeader('Content-Type', out.contentType);
    res.setHeader('X-TTS-Provider', out.provider);
    res.setHeader('X-TTS-Failover', String(out.failoverUsed));
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(out.buf);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
};
