const { MODELS, parseBody, getAuthUser, consumir, runFailover, httpErr, noKeyErr } = require('./ai');

function parseDataUrl(url) {
  const m = String(url || '').match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const data = m[2].replace(/\s+/g, '');
  if (data.length > 5_600_000) return { tooBig: true };
  return { mimeType: m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase(), data };
}

async function callGeminiVis(model, img, prompt) {
  const key = process.env.GEMINI_API_KEY; if (!key) throw noKeyErr('GEMINI_API_KEY');
  const isLite = /flash-lite/i.test(model);
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: 'Você é o Sinjorino. Analise a imagem e ajude em português do Brasil de forma clara, organizada e concisa (até 6 linhas ou tópicos curtos).' }] },
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
      generationConfig: { maxOutputTokens: 700, thinkingConfig: { thinkingLevel: isLite ? 'MINIMAL' : 'LOW' } },
    }),
    signal: AbortSignal.timeout(isLite ? 9000 : 12000),
  });
  if (!r.ok) throw httpErr(`Gemini Vision ${model} (${r.status})`, r.status, r.headers.get('retry-after'));
  const text = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini Vision vazio');
  return { text, provider: 'gemini', model };
}

async function callORVis(dataUrl, prompt) {
  const key = process.env.OPENROUTER_API_KEY; if (!key) throw noKeyErr('OPENROUTER_API_KEY');
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'HTTP-Referer': 'https://sinjorino.vercel.app', 'X-Title': 'Sinjorino' },
    body: JSON.stringify({ model: MODELS.openRouterVis, max_tokens: 700, messages: [{ role: 'system', content: 'Você é o Sinjorino. Analise a imagem e ajude em português do Brasil de forma clara e direta.' }, { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl } }] }] }),
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw httpErr(`OpenRouter Vision (${r.status})`, r.status, r.headers.get('retry-after'));
  const text = String((await r.json())?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('OpenRouter Vision vazio');
  return { text, provider: 'openrouter', model: MODELS.openRouterVis };
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  const auth = await getAuthUser(req);
  if (!auth) return res.status(401).json({ error: 'Entre com sua conta Google.' });
  if (!(await consumir(`u:${auth.user.id}:img`, 5)).ok) return res.status(429).json({ error: 'Limite de 5 imagens por dia atingido. Volte amanhã.' });

  const body = parseBody(req), img = parseDataUrl(body.image);
  if (!img) return res.status(400).json({ error: 'Imagem inválida. Use PNG, JPG ou WEBP.' });
  if (img.tooBig) return res.status(413).json({ error: 'Imagem muito grande (máx ~4 MB).' });
  const prompt = String(body.prompt || '').trim().slice(0, 500) || 'Descreva o que há nesta imagem e como posso ajudar.';

  try {
    const out = await runFailover([
      { id: 'gemini:vis-lite', run: () => callGeminiVis(MODELS.geminiFast, img, prompt) },
      { id: 'gemini:vis-smart', run: () => callGeminiVis(MODELS.geminiSmart, img, prompt) },
      { id: 'openrouter:vis', run: () => callORVis(body.image, prompt) },
    ]);
    return res.status(200).json(out);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
};
