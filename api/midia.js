const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const GEMINI_LITE = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';

const STYLES = {
  auto: '',
  realista: 'photorealistic, ultra detailed, natural lighting, sharp focus, 35mm lens',
  ilustracao: 'digital illustration, clean lineart, vibrant cohesive colors, stylized art',
  '3d': '3D Pixar-style render, octane render, soft global illumination, clean textures',
  anime: 'anime art style, crisp cel shading, expressive lighting, high detail',
  minimalista: 'minimalist modern design, clean composition, soft shadows, subtle palette',
};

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

// Melhora o prompt em PT-BR -> inglês visual curto (opcional e rápido)
async function enhancePrompt(raw, style) {
  const key = process.env.GEMINI_API_KEY;
  const sty = STYLES[style] || '';
  if (!key || raw.length > 260) return sty ? `${raw}, ${sty}` : raw;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_LITE)}:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: 'Rewrite the user image idea into a concise vivid English prompt (max 35 words) for FLUX image generation. No quotes, no intro, no explanation.' }] },
        contents: [{ role: 'user', parts: [{ text: sty ? `${raw}. Style: ${sty}` : raw }] }],
        generationConfig: { maxOutputTokens: 90, thinkingConfig: { thinkingLevel: 'MINIMAL' } },
      }),
      signal: AbortSignal.timeout(3500),
    });
    if (!r.ok) return sty ? `${raw}, ${sty}` : raw;
    const txt = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
    return txt ? txt.replace(/["']/g, '') : (sty ? `${raw}, ${sty}` : raw);
  } catch { return sty ? `${raw}, ${sty}` : raw; }
}

// API 1 (Principal): Cloudflare Workers AI — FLUX.1 [schnell] (10.000 Neurons/dia grátis)
async function genCloudflare(prompt, seed) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN ausentes');

  const r = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: prompt.slice(0, 1200), steps: 4, seed: Number(seed) || Math.floor(Math.random() * 9999999) }),
      signal: AbortSignal.timeout(16000),
    }
  );
  if (!r.ok) throw new Error(`Cloudflare (${r.status})`);
  const d = await r.json();
  const b64 = d?.result?.image || d?.image;
  if (!b64) throw new Error('Cloudflare retornou imagem vazia');
  return { url: `data:image/jpeg;base64,${b64}`, provider: 'Cloudflare · FLUX.1' };
}

// API 2 (Backup): Hugging Face — FLUX.1 [schnell]
async function genHuggingFace(prompt, seed) {
  const token = process.env.HF_TOKEN;
  if (!token) throw new Error('HF_TOKEN ausente');
  const url = process.env.HF_IMAGE_URL || 'https://api-inference.huggingface.co/models/black-forest-labs/FLUX.1-schnell';

  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: prompt.slice(0, 1000), parameters: { seed: Number(seed) || undefined } }),
    signal: AbortSignal.timeout(18000),
  });
  if (!r.ok) throw new Error(`HuggingFace (${r.status})`);
  const ct = r.headers.get('content-type') || 'image/jpeg';
  const buf = Buffer.from(await r.arrayBuffer());
  return { url: `data:${ct};base64,${buf.toString('base64')}`, provider: 'Hugging Face · FLUX.1' };
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  if (!(await isAuth(req))) return res.status(401).json({ error: 'Entre com sua conta para gerar imagens.' });

  const body = parseBody(req);
  if (body.tipo === 'som') {
    return res.status(410).json({ error: 'A criação de som foi desativada nesta versão.' });
  }

  const prompt = String(body.prompt || '').trim().slice(0, 500);
  if (!prompt) return res.status(400).json({ error: 'Descreva a imagem.' });

  const ratio = ['1:1', '16:9', '9:16', '4:3'].includes(body.ratio) ? body.ratio : '1:1';
  const style = STYLES[body.style] !== undefined ? body.style : 'auto';
  const seed = Number(body.seed) || Math.floor(Math.random() * 9999999) + 1;

  const enhancedPrompt = await enhancePrompt(prompt, style);
  const errs = [];

  for (const fn of [genCloudflare, genHuggingFace]) {
    try {
      const out = await fn(enhancedPrompt, seed);
      return res.status(200).json({ ...out, enhancedPrompt, ratio, style, seed });
    } catch (e) {
      errs.push(e.message || String(e));
    }
  }

  return res.status(502).json({
    error: 'Configure CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN (grátis) ou HF_TOKEN na Vercel. Detalhes: ' + errs.join(' | '),
  });
};
