const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const GEMINI_TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts';

const GEMINI_VOICES = {
  1: 'Kore',   // feminina
  2: 'Aoede',  // feminina
  3: 'Puck',   // masculina
  4: 'Charon', // masculina
};

const AZURE_VOICES = {
  1: 'pt-BR-FranciscaNeural',
  2: 'pt-BR-ThalitaMultilingualNeural',
  3: 'pt-BR-AntonioNeural',
  4: 'pt-BR-MacerioMultilingualNeural',
};

// Cache simples em memória para frases curtas repetidas
const cache = new Map();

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
      signal: AbortSignal.timeout(2200),
    });
    return r.ok;
  } catch { return false; }
}

// Embrulha PCM 16-bit mono (retornado pelo Gemini TTS) em um cabeçalho WAV de 44 bytes
function pcmToWav(pcmBuf, sampleRate = 24000) {
  if (pcmBuf.length >= 12 && pcmBuf.slice(0, 4).toString('ascii') === 'RIFF') {
    return pcmBuf;
  }
  const h = Buffer.alloc(44);
  const dataLen = pcmBuf.length;
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataLen, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28); // byte rate
  h.writeUInt16LE(2, 32); // block align
  h.writeUInt16LE(16, 34); // bits per sample
  h.write('data', 36);
  h.writeUInt32LE(dataLen, 40);
  return Buffer.concat([h, pcmBuf]);
}

function escapeXml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// API 1: Gemini 3.8 Flash-Lite TTS (mesma GEMINI_API_KEY, #1 em PT-BR)
async function ttsGemini(text, vozN) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY ausente');
  const voiceName = GEMINI_VOICES[vozN] || GEMINI_VOICES[1];

  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_TTS_MODEL)}:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
      }),
      signal: AbortSignal.timeout(8500),
    }
  );
  if (!r.ok) throw new Error(`Gemini TTS (${r.status})`);
  const d = await r.json();
  const part = (d?.candidates?.[0]?.content?.parts || []).find(p => p?.inlineData?.data);
  if (!part) throw new Error('Gemini TTS sem áudio');
  const mime = String(part.inlineData.mimeType || 'audio/L16;rate=24000');
  const rateMatch = mime.match(/rate=(\d+)/i);
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
  const raw = Buffer.from(part.inlineData.data, 'base64');
  const isMp3 = /mpeg|mp3/i.test(mime);
  return {
    buf: isMp3 ? raw : pcmToWav(raw, sampleRate),
    contentType: isMp3 ? 'audio/mpeg' : 'audio/wav',
    provider: 'gemini-tts',
  };
}

// API 2: Azure AI Speech F0 (500k chars/mês grátis)
async function ttsAzure(text, vozN) {
  const key = process.env.AZURE_SPEECH_KEY;
  const region = process.env.AZURE_SPEECH_REGION || 'brazilsouth';
  if (!key) throw new Error('AZURE_SPEECH_KEY ausente');
  const voice = AZURE_VOICES[vozN] || AZURE_VOICES[1];
  const ssml = `<speak version='1.0' xml:lang='pt-BR'><voice name='${voice}'><prosody rate='+8%'>${escapeXml(text)}</prosody></voice></speak>`;

  const r = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
      'User-Agent': 'SinjorinoBussy',
    },
    body: ssml,
    signal: AbortSignal.timeout(6500),
  });
  if (!r.ok) throw new Error(`Azure TTS (${r.status})`);
  return {
    buf: Buffer.from(await r.arrayBuffer()),
    contentType: 'audio/mpeg',
    provider: 'azure-tts',
  };
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  if (!(await isAuth(req))) return res.status(401).json({ error: 'Não autorizado.' });

  const body = parseBody(req);
  const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 360);
  const vozN = Math.min(4, Math.max(1, Number(body.voz) || 1));
  if (!text) return res.status(400).json({ error: 'Texto vazio.' });

  const ck = `${vozN}:${text}`;
  const hit = cache.get(ck);
  if (hit) {
    res.setHeader('Content-Type', hit.contentType);
    res.setHeader('X-TTS-Provider', hit.provider + '-cache');
    return res.status(200).send(hit.buf);
  }

  const errs = [];
  for (const fn of [ttsGemini, ttsAzure]) {
    try {
      const out = await fn(text, vozN);
      if (text.length <= 120) {
        if (cache.size >= 40) cache.delete(cache.keys().next().value);
        cache.set(ck, out);
      }
      res.setHeader('Content-Type', out.contentType);
      res.setHeader('X-TTS-Provider', out.provider);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(out.buf);
    } catch (e) {
      errs.push(e.message || String(e));
    }
  }

  return res.status(502).json({ error: 'TTS indisponível: ' + errs.join(' | ') });
};
