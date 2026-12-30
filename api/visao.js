const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const GEMINI_FAST = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_SMART = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const OPENROUTER_VISION = process.env.OPENROUTER_VISION_MODEL || 'google/gemini-3.5-flash-lite';

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body;
}

async function isAuth(req) {
  if (process.env.ALLOW_PUBLIC_CHAT === 'true') return true;
  const m = String(req.headers?.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m || !SUPABASE_URL || !SUPABASE_ANON_KEY) return false;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${m[1].trim()}` },
      signal: AbortSignal.timeout(2500),
    });
    return r.ok;
  } catch { return false; }
}

function parseDataUrl(url) {
  const m = String(url || '').match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const mimeType = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const data = m[2].replace(/\s+/g, '');
  // Limite ~4 MB base64 para não estourar Vercel
  if (data.length > 5_600_000) return { tooBig: true };
  return { mimeType, data };
}

async function callGeminiVision(model, img, prompt) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY ausente');
  const isLite = /flash-lite/i.test(model);
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: 'Você é o Sinjorino. Analise a imagem e ajude o usuário em português do Brasil de forma CLARA, DIRETA e CURTA (máximo 6 linhas ou passos objetivos). Leia textos/códigos visíveis com precisão.' }] },
      contents: [{
        role: 'user',
        parts: [
          { inline_data: { mime_type: img.mimeType, data: img.data } },
          { text: prompt },
        ],
      }],
      generationConfig: {
        maxOutputTokens: 700,
        thinkingConfig: { thinkingLevel: isLite ? 'MINIMAL' : 'LOW' },
      },
    }),
    signal: AbortSignal.timeout(isLite ? 9000 : 12000),
  });
  if (!r.ok) throw new Error(`Gemini Vision ${model} (${r.status})`);
  const text = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini Vision vazio');
  return { text, provider: 'gemini', model };
}

async function callOpenRouterVision(dataUrl, prompt) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY ausente');
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
      'HTTP-Referer': 'https://sinjorino.vercel.app',
      'X-Title': 'Sinjorino',
    },
    body: JSON.stringify({
      model: OPENROUTER_VISION,
      max_tokens: 700,
      messages: [
        { role: 'system', content: 'Você é o Sinjorino. Analise a imagem e ajude em português do Brasil de forma curta, clara e direta.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new Error(`OpenRouter Vision (${r.status})`);
  const text = String((await r.json())?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('OpenRouter Vision vazio');
  return { text, provider: 'openrouter', model: OPENROUTER_VISION };
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  if (!(await isAuth(req))) return res.status(401).json({ error: 'Entre com sua conta para enviar imagens.' });

  const body = parseBody(req);
  const img = parseDataUrl(body.image);
  if (!img) return res.status(400).json({ error: 'Imagem inválida. Use PNG, JPG ou WEBP.' });
  if (img.tooBig) return res.status(413).json({ error: 'Imagem muito grande. Envie uma imagem menor (até ~4 MB).' });

  const prompt = String(body.prompt || '').trim().slice(0, 500) || 'Descreva o que há nesta imagem e como posso ajudar.';
  const errs = [];

  for (const fn of [
    () => callGeminiVision(GEMINI_FAST, img, prompt),
    () => callGeminiVision(GEMINI_SMART, img, prompt),
    () => callOpenRouterVision(body.image, prompt),
  ]) {
    try {
      const out = await fn();
      return res.status(200).json(out);
    } catch (e) {
      errs.push(e.message || String(e));
    }
  }
  return res.status(502).json({ error: 'Não consegui analisar a imagem agora: ' + errs.join(' | ') });
};
