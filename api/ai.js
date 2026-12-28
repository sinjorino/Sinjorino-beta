// Modelos ativos (dez/2026) — todos sobrescrevíveis via Environment Variables na Vercel
const GEMINI_PRIMARY = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const GEMINI_FALLBACK = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.6-flash';
const GEMINI_LITE = process.env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite';

const GROQ_PRIMARY = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_FALLBACK = process.env.GROQ_FALLBACK_MODEL || 'qwen/qwen3.8-27b';
const GROQ_LITE = process.env.GROQ_LITE_MODEL || 'openai/gpt-oss-20b';

const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'google/gemini-3.5-flash-lite';

function todayPtBR() {
  return new Date().toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

const TONE_MAP = {
  equilibrado: 'Tom claro, leve, natural e prestativo.',
  direto: 'Tom direto, objetivo e técnico, sem enrolação.',
  didatico: 'Tom didático, passo a passo, com exemplos simples.',
  criativo: 'Tom criativo, expressivo e inspirador.',
  formal: 'Tom formal, preciso e profissional.',
};

function buildUnifiedSystemPrompt({ facts = [], summary = '', tone = 'equilibrado', toneNote = '', wiki = [], voice = false }) {
  const parts = [
    'Você é o Sinjorino, um assistente de IA brasileiro amigável, claro e inteligente.',
    `Data atual (Brasil): ${todayPtBR()}.`,
    'Responda sempre em português do Brasil, de forma organizada (use títulos curtos, listas ou passos numerados apenas quando ajudar).',
    TONE_MAP[tone] || TONE_MAP.equilibrado,
  ];

  if (toneNote) parts.push(`Preferência extra do usuário: ${String(toneNote).slice(0, 260)}`);

  if (voice) {
    parts.push('Modo de voz Bussy ativo: seja natural, fluido e conciso (evite tabelas enormes ou excesso de símbolos; coloque código apenas se realmente pedido).');
  }

  if (summary) {
    parts.push(`RESUMO DA CONVERSA ANTERIOR (mantenha total continuidade):\n${String(summary).slice(0, 1400)}`);
  }

  const uniqFacts = [...new Set(facts.map(f => String(f || '').trim()).filter(Boolean))].slice(-30);
  if (uniqFacts.length) {
    parts.push(`MEMÓRIA DO USUÁRIO (use quando for relevante, incluindo itens "ensinado:"):\n- ${uniqFacts.join('\n- ')}`);
  }

  if (wiki.length) {
    const wtxt = wiki.map(w => `[${w.title}] (${w.url})\n${w.extract}`).join('\n\n');
    parts.push(
      `CONTEXTO VERIFICADO DA WIKIPÉDIA (priorize estes dados factuais e cite naturalmente sem inventar datas):\n${wtxt}`
    );
  }

  return parts.join('\n\n');
}

function normalizeMessages(messages = []) {
  const cleaned = [];
  for (const m of messages) {
    const role = m && m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m?.content || '').trim();
    if (!content) continue;
    if (cleaned.length && cleaned[cleaned.length - 1].role === role) {
      cleaned[cleaned.length - 1].content += '\n' + content;
    } else {
      cleaned.push({ role, content: content.slice(0, 6000) });
    }
  }
  while (cleaned.length && cleaned[0].role !== 'user') cleaned.shift();
  // Garante que o último turno seja sempre user (exigência Gemini 3.5 Flash-Lite)
  while (cleaned.length && cleaned[cleaned.length - 1].role !== 'user') cleaned.pop();
  return cleaned;
}

async function callGemini({ model, system, messages, maxTokens = 1400, timeoutMs = 11000, useSearch = false }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY ausente');

  const isLite = /flash-lite/i.test(model);
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: isLite
      ? { maxOutputTokens: maxTokens, thinkingConfig: { thinkingLevel: 'minimal' } }
      : { maxOutputTokens: maxTokens, temperature: 0.6 },
  };
  if (useSearch && !isLite) body.tools = [{ googleSearch: {} }];

  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    }
  );

  if (!r.ok) {
    const errTxt = await r.text().catch(() => '');
    throw new Error(`Gemini ${model} (${r.status}): ${errTxt.slice(0, 140)}`);
  }

  const d = await r.json();
  const cand = d?.candidates?.[0];
  const text = (cand?.content?.parts || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error(`Gemini ${model}: resposta vazia`);

  const sources = [];
  const chunks = cand?.groundingMetadata?.groundingChunks || [];
  for (const ch of chunks) {
    if (ch?.web?.uri) sources.push({ title: ch.web.title || ch.web.uri, url: ch.web.uri });
  }

  return { text, provider: 'gemini', model, sources };
}

async function callOpenAICompat({ name, baseUrl, key, model, system, messages, maxTokens = 1400, timeoutMs = 10000 }) {
  if (!key) throw new Error(`${name} key ausente`);

  const body = {
    model,
    messages: [{ role: 'system', content: system }, ...messages],
    max_tokens: maxTokens,
    temperature: 0.6,
  };
  if (/gpt-oss-/i.test(model)) body.reasoning_effort = 'low';

  const r = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
      ...(name === 'openrouter' ? { 'HTTP-Referer': 'https://sinjorino.vercel.app', 'X-Title': 'Sinjorino' } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!r.ok) {
    const errTxt = await r.text().catch(() => '');
    throw new Error(`${name} ${model} (${r.status}): ${errTxt.slice(0, 140)}`);
  }

  const d = await r.json();
  const text = String(d?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error(`${name} ${model}: resposta vazia`);

  return { text, provider: name, model, sources: [] };
}

async function runWithFailover({ system, messages, tier = 'chat', maxTokens = 1400, useSearch = false }) {
  const normMsgs = normalizeMessages(messages);
  if (!normMsgs.length) throw new Error('Nenhuma mensagem válida enviada.');

  const chain = tier === 'lite'
    ? [
        () => callGemini({ model: GEMINI_LITE, system, messages: normMsgs, maxTokens, timeoutMs: 6500 }),
        () => callOpenAICompat({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_LITE, system, messages: normMsgs, maxTokens, timeoutMs: 6500 }),
        () => callOpenAICompat({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_FALLBACK, system, messages: normMsgs, maxTokens, timeoutMs: 6500 }),
        () => callOpenAICompat({ name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', key: process.env.OPENROUTER_API_KEY, model: OPENROUTER_MODEL, system, messages: normMsgs, maxTokens, timeoutMs: 7000 }),
      ]
    : [
        () => callGemini({ model: GEMINI_PRIMARY, system, messages: normMsgs, maxTokens, timeoutMs: 11000, useSearch }),
        () => callOpenAICompat({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_PRIMARY, system, messages: normMsgs, maxTokens, timeoutMs: 9500 }),
        () => callGemini({ model: GEMINI_FALLBACK, system, messages: normMsgs, maxTokens, timeoutMs: 8500 }),
        () => callOpenAICompat({ name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', key: process.env.GROQ_API_KEY, model: GROQ_FALLBACK, system, messages: normMsgs, maxTokens, timeoutMs: 7500 }),
        () => callOpenAICompat({ name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', key: process.env.OPENROUTER_API_KEY, model: OPENROUTER_MODEL, system, messages: normMsgs, maxTokens, timeoutMs: 8000 }),
      ];

  const errors = [];
  for (let i = 0; i < chain.length; i++) {
    try {
      const res = await chain[i]();
      return { ...res, failoverUsed: i > 0, attempts: i + 1 };
    } catch (e) {
      errors.push(e.message || String(e));
    }
  }
  throw new Error('Todos os provedores de IA falharam: ' + errors.join(' | '));
}

function safeParseJSON(raw) {
  const cleaned = String(raw || '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  }
}

module.exports = { buildUnifiedSystemPrompt, runWithFailover, safeParseJSON };
