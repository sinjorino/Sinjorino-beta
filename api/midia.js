const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const GEMINI_LITE = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';
const GROQ_LITE = process.env.GROQ_LITE_MODEL || 'openai/gpt-oss-20b';

const STYLES = {
  auto: 'natural high-detail visual style fitting the subject',
  realista: 'candid realistic photograph, natural lighting, authentic textures, shallow depth of field, 35mm lens',
  ilustracao: 'clean editorial digital illustration, crisp shapes, rich cohesive color palette, expressive lighting',
  '3d': 'stylized 3D render, soft global illumination, detailed tactile materials, clean studio lighting',
  anime: 'high-craft anime illustration, expressive lighting, clean linework, rich atmospheric background',
  minimalista: 'minimalist modern composition, generous negative space, soft diffused shadows, refined color palette',
};

const RATIO_HINTS = {
  '1:1': 'balanced square composition',
  '16:9': 'wide cinematic horizontal framing',
  '9:16': 'vertical portrait framing',
  '4:3': 'classic 4:3 framing',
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

const DIRECTOR_SYS = [
  'You are an expert prompt engineer for the FLUX.1 text-to-image model.',
  'The user will give an image request, usually in Portuguese.',
  'Translate it faithfully into English and rewrite it as ONE vivid, concrete visual description (35 to 65 words).',
  'Include: main subject and exact details, pose or action, setting/background, lighting, mood/colors, camera angle/framing, and requested style.',
  'Do NOT use buzzwords like "masterpiece", "4k", "8k", "ultra realistic", "trending on artstation". Describe real visual details instead.',
  'Preserve exact text inside quotes if the user asks for text in the image.',
  'Output ONLY the final English prompt. No intro, no quotes around the whole prompt.',
].join(' ');

// Diretor de Prompt: API 1 (Gemini 3.5 Flash-Lite) -> API 2 (Groq gpt-oss-20b)
async function buildEnglishPrompt(raw, style, ratio) {
  const styleDesc = STYLES[style] || STYLES.auto;
  const ratioDesc = RATIO_HINTS[ratio] || RATIO_HINTS['1:1'];
  const userMsg = `Request: ${raw}\nStyle: ${styleDesc}\nFraming: ${ratioDesc}`;

  // 1) Gemini Flash-Lite
  if (process.env.GEMINI_API_KEY) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_LITE)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: DIRECTOR_SYS }] },
          contents: [{ role: 'user', parts: [{ text: userMsg }] }],
          generationConfig: { maxOutputTokens: 150, thinkingConfig: { thinkingLevel: 'MINIMAL' } },
        }),
        signal: AbortSignal.timeout(4500),
      });
      if (r.ok) {
        const txt = ((await r.json())?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
        if (txt.length > 12) return { prompt: txt.replace(/^["']|["']$/g, '').trim(), director: 'gemini' };
      }
    } catch {}
  }

  // 2) Groq fallback (garante tradução e melhoria mesmo se o Gemini der 429)
  if (process.env.GROQ_API_KEY) {
    try {
      const body = {
        model: GROQ_LITE,
        messages: [
          { role: 'system', content: DIRECTOR_SYS },
          { role: 'user', content: userMsg },
        ],
        max_tokens: 160,
        temperature: 0.65,
      };
      if (/gpt-oss-/i.test(GROQ_LITE)) body.reasoning_effort = 'low';
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4500),
      });
      if (r.ok) {
        const txt = String((await r.json())?.choices?.[0]?.message?.content || '').trim();
        if (txt.length > 12) return { prompt: txt.replace(/^["']|["']$/g, '').trim(), director: 'groq' };
      }
    } catch {}
  }

  return { prompt: `${raw}, ${styleDesc}, ${ratioDesc}`, director: 'raw' };
}

// API 1: Cloudflare Workers AI — FLUX.1 [schnell] (steps máx 8, usando 6 p/ melhor nitidez)
async function genCloudflare(prompt, seed) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN ausentes');

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const steps = Math.min(8, Math.max(1, Number(process.env.CF_FLUX_STEPS) || 6));

  // Tenta com seed; se o endpoint retornar 400 por parâmetro opcional, retenta só com prompt + steps
  let r = await fetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({ prompt: prompt.slice(0, 1800), steps, seed: Math.floor(seed) }),
    signal: AbortSignal.timeout(18000),
  });
  if (r.status === 400) {
    r = await fetch(url, {
      method: 'POST', headers,
      body: JSON.stringify({ prompt: prompt.slice(0, 1800), steps }),
      signal: AbortSignal.timeout(18000),
    });
  }
  if (!r.ok) throw new Error(`Cloudflare (${r.status})`);
  const d = await r.json();
  const b64 = d?.result?.image || d?.image;
  if (!b64) throw new Error('Cloudflare retornou imagem vazia');
  return { url: `data:image/jpeg;base64,${b64}`, provider: 'Cloudflare · FLUX.1' };
}

// API 2: Hugging Face — FLUX.1 [schnell]
async function genHuggingFace(prompt, seed) {
  const token = process.env.HF_TOKEN;
  if (!token) throw new Error('HF_TOKEN ausente');
  const url = process.env.HF_IMAGE_URL || 'https://api-inference.huggingface.co/models/black-forest-labs/FLUX.1-schnell';
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: prompt.slice(0, 1200), parameters: { seed: Math.floor(seed) } }),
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
  if (body.tipo === 'som') return res.status(410).json({ error: 'A criação de som foi desativada nesta versão.' });

  const rawPrompt = String(body.prompt || '').trim().slice(0, 500);
  if (!rawPrompt) return res.status(400).json({ error: 'Descreva a imagem.' });

  const ratio = RATIO_HINTS[body.ratio] ? body.ratio : '1:1';
  const style = STYLES[body.style] ? body.style : 'auto';
  const seed = Number(body.seed) || Math.floor(Math.random() * 9999999) + 1;

  // Traduz e melhora o pedido em português para inglês otimizado pro FLUX
  const directed = await buildEnglishPrompt(rawPrompt, style, ratio);
  const errs = [];

  for (const fn of [genCloudflare, genHuggingFace]) {
    try {
      const out = await fn(directed.prompt, seed);
      return res.status(200).json({
        ...out,
        originalPrompt: rawPrompt,
        enhancedPrompt: directed.prompt,
        director: directed.director,
        ratio, style, seed,
      });
    } catch (e) {
      errs.push(e.message || String(e));
    }
  }

  return res.status(502).json({
    error: 'Falha ao gerar imagem. Verifique CLOUDFLARE_ACCOUNT_ID/TOKEN ou HF_TOKEN. Detalhes: ' + errs.join(' | '),
  });
};
