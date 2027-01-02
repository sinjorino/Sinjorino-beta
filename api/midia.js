const { MODELS, parseBody, getAuthUser, consumir, runFailover, callGroq, callGemini, httpErr, noKeyErr } = require('./ai');

const STYLES = {
  auto: 'natural high-detail visual style fitting the subject',
  realista: 'candid realistic photograph, natural lighting, authentic textures, 35mm lens',
  ilustracao: 'clean editorial digital illustration, crisp shapes, rich cohesive colors',
  '3d': 'stylized 3D render, soft global illumination, detailed tactile materials',
  anime: 'high-craft anime illustration, expressive lighting, clean linework',
  minimalista: 'minimalist modern composition, generous negative space, soft shadows',
};
const RATIOS = { '1:1': 'square composition', '16:9': 'wide horizontal cinematic framing', '9:16': 'vertical portrait framing', '4:3': 'classic 4:3 framing' };
const DIRECTOR_SYS = 'You are an expert prompt engineer for FLUX.1. Translate the Portuguese image request faithfully into English as ONE vivid visual description (35-65 words): subject, details, action, setting, lighting, mood, framing, style. No buzzwords (4k, 8k, masterpiece). Output ONLY the English prompt.';

async function genCloudflare(prompt, seed) {
  const acc = process.env.CLOUDFLARE_ACCOUNT_ID, tok = process.env.CLOUDFLARE_API_TOKEN;
  if (!acc || !tok) throw noKeyErr('CLOUDFLARE_API_TOKEN');
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(acc)}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
  const headers = { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' };
  const steps = Math.min(8, Math.max(1, Number(process.env.CF_FLUX_STEPS) || 6));
  let r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ prompt: prompt.slice(0, 1800), steps, seed: Math.floor(seed) }), signal: AbortSignal.timeout(18000) });
  if (r.status === 400) r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ prompt: prompt.slice(0, 1800), steps }), signal: AbortSignal.timeout(18000) });
  if (!r.ok) throw httpErr(`Cloudflare (${r.status})`, r.status, r.headers.get('retry-after'));
  const b64 = (await r.json())?.result?.image;
  if (!b64) throw new Error('Cloudflare imagem vazia');
  return { url: `data:image/jpeg;base64,${b64}`, provider: 'Cloudflare · FLUX.1' };
}

async function genHF(prompt, seed) {
  const tok = process.env.HF_TOKEN; if (!tok) throw noKeyErr('HF_TOKEN');
  const url = process.env.HF_IMAGE_URL || 'https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell';
  const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ inputs: prompt.slice(0, 1200), parameters: { seed: Math.floor(seed) } }), signal: AbortSignal.timeout(18000) });
  if (!r.ok) throw httpErr(`HuggingFace (${r.status})`, r.status, r.headers.get('retry-after'));
  return { url: `data:${r.headers.get('content-type') || 'image/jpeg'};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`, provider: 'Hugging Face · FLUX.1' };
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  const auth = await getAuthUser(req);
  if (!auth) return res.status(401).json({ error: 'Entre com sua conta Google.' });
  if (!(await consumir(`u:${auth.user.id}:img`, 5)).ok) return res.status(429).json({ error: 'Limite de 5 imagens por dia atingido. Volte amanhã.' });

  const body = parseBody(req);
  if (body.tipo === 'som') return res.status(410).json({ error: 'Criação de som desativada nesta versão.' });
  const raw = String(body.prompt || '').trim().slice(0, 500);
  if (!raw) return res.status(400).json({ error: 'Descreva a imagem.' });

  const ratio = RATIOS[body.ratio] ? body.ratio : '1:1';
  const style = STYLES[body.style] ? body.style : 'auto';
  const seed = Number(body.seed) || Math.floor(Math.random() * 9999999) + 1;
  const userMsg = [{ role: 'user', content: `Request: ${raw}\nStyle: ${STYLES[style]}\nFraming: ${RATIOS[ratio]}` }];

  let enhancedPrompt = `${raw}, ${STYLES[style]}, ${RATIOS[ratio]}`, director = 'raw';
  try {
    const d = await runFailover([
      { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, DIRECTOR_SYS, userMsg, 150, 4500) },
      { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, DIRECTOR_SYS, userMsg, 150, 4500) },
    ]);
    if (d.text.length > 12) { enhancedPrompt = d.text.replace(/^["']|["']$/g, '').trim(); director = d.provider; }
  } catch {}

  try {
    const out = await runFailover([
      { id: 'cf:flux', run: () => genCloudflare(enhancedPrompt, seed) },
      { id: 'hf:flux', run: () => genHF(enhancedPrompt, seed) },
    ]);
    return res.status(200).json({ ...out, originalPrompt: raw, enhancedPrompt, director, ratio, style, seed });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
};
