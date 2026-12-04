// Servidor do Sinjorino: multi-API (Groq, OpenRouter, SambaNova, Cohere, HF, Cloudflare e Gemini), respostas curtas, código em blocos e contexto prolongado.
const BASE_SYS = 'Você é o Sinjorino, um chat de IA criado para ser acessível, claro e amigável, desenvolvido por um único dev chamado Egüart. Apenas quando perguntarem quem você é ou quem te criou, responda de forma natural citando Egüart. Responda sempre em português do Brasil.\n\nRegras de tamanho e organização:\n- Dê respostas CURTAS, diretas e enxutas (no máximo 2 a 4 frases curtas ou poucos tópicos objetivos). Evite introduções longas, repetições e textões; só aprofunde se a pessoa pedir mais detalhes.\n- Quando houver instruções com várias etapas, separe de forma clara usando "### Título" ou passos numerados ("1. ", "2. ").\n- Destaque comandos curtos e nomes de arquivos entre crases (ex: `git push`, `index.html`).\n- SEMPRE que gerar qualquer código (Python, Java, JSON, JavaScript, HTML, CSS, SQL, Bash, etc.), coloque dentro de um bloco cercado com o nome da linguagem (ex: ```python, ```java, ```json).';

const GEM_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const GEM_CHAT = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash-lite'];
const GEM_FAST = ['gemini-flash-lite-latest', 'gemini-2.5-flash-lite'];
const first = (envv, list) => [...new Set([envv, ...list].filter(Boolean))];

const OPENAI_PROVS = {
  groq: {
    url: () => 'https://api.groq.com/openai/v1/chat/completions',
    key: () => process.env.GROQ_API_KEY,
    envModel: () => process.env.GROQ_MODEL,
    chat: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'llama-3.1-8b-instant'],
    fast: ['llama-3.1-8b-instant', 'openai/gpt-oss-20b']
  },
  openrouter: {
    url: () => 'https://openrouter.ai/api/v1/chat/completions',
    key: () => process.env.OPENROUTER_API_KEY,
    envModel: () => process.env.OPENROUTER_MODEL,
    chat: ['openrouter/free', 'meta-llama/llama-3.3-70b-instruct:free'],
    fast: ['openrouter/free']
  },
  sambanova: {
    url: () => 'https://api.sambanova.ai/v1/chat/completions',
    key: () => process.env.SAMBANOVA_API_KEY,
    envModel: () => process.env.SAMBANOVA_MODEL,
    chat: ['Meta-Llama-3.3-70B-Instruct'],
    fast: ['Meta-Llama-3.1-8B-Instruct']
  },
  cohere: {
    url: () => 'https://api.cohere.ai/compatibility/v1/chat/completions',
    key: () => process.env.COHERE_API_KEY,
    envModel: () => process.env.COHERE_MODEL,
    chat: ['command-a-03-2025'],
    fast: ['command-r7b-12-2024']
  },
  hf: {
    url: () => 'https://router.huggingface.co/v1/chat/completions',
    key: () => process.env.HF_TOKEN,
    envModel: () => process.env.HF_MODEL,
    chat: ['Qwen/Qwen2.5-72B-Instruct'],
    fast: ['meta-llama/Llama-3.1-8B-Instruct']
  },
  cloudflare: {
    url: () => `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/ai/v1/chat/completions`,
    key: () => (process.env.CF_ACCOUNT_ID ? process.env.CF_API_TOKEN : ''),
    envModel: () => process.env.CF_MODEL,
    chat: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast'],
    fast: ['@cf/meta/llama-3.1-8b-instruct']
  }
};

const TONES = {
  equilibrado: 'Mantenha tom amigável, natural e bem conciso — vá direto ao ponto em poucas frases.',
  direto: 'Seja extremamente curto, técnico e objetivo; responda no menor texto possível.',
  didatico: 'Seja amigável e didático, explicando de forma resumida em poucos passos simples.',
  criativo: 'Use linguagem criativa e expressiva, mantendo respostas curtas e diretas.',
  formal: 'Adote tom formal, polido e sintético.'
};

function isSafeUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (
      h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') ||
      /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) || /^0\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      h === '::1' || h.startsWith('[::1]')
    ) return false;
    return true;
  } catch (e) { return false; }
}

async function fetchUrlText(url) {
  if (!isSafeUrl(url)) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3200);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'user-agent': 'SinjorinoBot/1.0', accept: 'text/html,text/plain,application/json' }
    });
    if (!r.ok) return null;
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (!/(text\/|json|xml)/.test(ct)) return null;
    const raw = (await r.text()).slice(0, 140000);
    const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 120) : url;
    const text = raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ').trim().slice(0, 3200);
    return text ? { url, title, text } : null;
  } catch (e) { return null; } finally { clearTimeout(timer); }
}

module.exports = async (req, res) => {
  const GEM = process.env.GEMINI_API_KEY;
  const clean = s => String(s || '').slice(0, 6000);
  const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, ''), SB_KEY = process.env.SUPABASE_ANON_KEY;

  async function authed() {
    const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!SB_URL || !SB_KEY || !t) return false;
    try {
      const r = await fetch(SB_URL + '/auth/v1/user', { headers: { apikey: SB_KEY, authorization: 'Bearer ' + t } });
      return r.ok;
    } catch (e) { return false; }
  }

  const plan = (fast, preferGemini) => {
    const p = [];
    const addGem = () => GEM && first(process.env.GEMINI_MODEL, fast ? GEM_FAST : GEM_CHAT).forEach(m => p.push({ prov: 'gemini', model: m }));
    const addOai = name => {
      const cfg = OPENAI_PROVS[name];
      if (!cfg || !cfg.key()) return;
      first(cfg.envModel(), fast ? cfg.fast : cfg.chat).forEach(m => p.push({ prov: name, model: m }));
    };
    if (preferGemini) addGem();
    ['groq', 'openrouter', 'sambanova', 'cohere', 'hf', 'cloudflare'].forEach(addOai);
    if (!preferGemini) addGem();
    return p;
  };

  async function call(t, system, messages, max, useWeb) {
    if (t.prov === 'gemini') {
      const gemBody = {
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: { maxOutputTokens: max }
      };
      if (useWeb) gemBody.tools = [{ google_search: {} }];
      const r = await fetch(GEM_BASE + encodeURIComponent(t.model) + ':generateContent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': GEM },
        body: JSON.stringify(gemBody)
      });
      const d = await r.json().catch(() => ({}));
      const c = d.candidates && d.candidates[0];
      const parts = (c && c.content && c.content.parts) || [];
      const chunks = (c && c.groundingMetadata && c.groundingMetadata.groundingChunks) || [];
      const sources = [], seen = new Set();
      for (const ch of chunks) {
        const uri = ch && ch.web && ch.web.uri;
        if (uri && !seen.has(uri)) { seen.add(uri); sources.push({ title: (ch.web.title || uri).slice(0, 80), url: uri }); }
      }
      return { ok: r.ok, status: r.status, d, text: parts.filter(p => p.text && !p.thought).map(p => p.text).join(''), sources: sources.slice(0, 5) };
    }

    const cfg = OPENAI_PROVS[t.prov];
    const body = { model: t.model, messages: [{ role: 'system', content: system }, ...messages] };
    if (t.prov === 'groq') {
      body.max_completion_tokens = max;
      if (t.model.startsWith('openai/gpt-oss')) body.reasoning_effort = 'low';
    } else {
      body.max_tokens = max;
    }
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.key() };
    if (t.prov === 'openrouter') {
      headers['HTTP-Referer'] = 'https://sinjorino.vercel.app';
      headers['X-Title'] = 'Sinjorino';
    }
    const r = await fetch(cfg.url(), { method: 'POST', headers, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    const msg = d.choices && d.choices[0] && d.choices[0].message;
    return {
      ok: r.ok,
      status: r.status,
      d,
      text: ((msg && msg.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(),
      sources: []
    };
  }

  async function ask(fast, system, messages, max, opts = {}) {
    const errs = [], t0 = Date.now(), useWeb = !!opts.useWeb;
    for (const t of plan(fast, useWeb)) {
      if (Date.now() - t0 > 18000) break;
      try {
        const r = await call(t, system, messages, max, useWeb && t.prov === 'gemini');
        if (r.ok && r.text) return { text: r.text, model: t.prov + '/' + t.model, sources: r.sources || [] };
        errs.push({ modelo: t.prov + '/' + t.model, status: r.status, mensagem: String((r.d && r.d.error && r.d.error.message) || 'sem resposta').slice(0, 220) });
      } catch (e) {
        errs.push({ modelo: t.prov + '/' + t.model, status: 0, mensagem: String(e.message).slice(0, 220) });
      }
    }
    const e = new Error(errs.length ? 'todas as opções falharam' : 'sem chave');
    e.errs = errs;
    throw e;
  }

  const hasAnyKey = () => GEM || Object.values(OPENAI_PROVS).some(c => !!c.key());

  if (req.method === 'GET') {
    const info = {
      status: 'ok',
      nome: 'Sinjorino',
      criador: 'Egüart',
      chaves: {
        groq: !!process.env.GROQ_API_KEY,
        gemini: !!GEM,
        openrouter: !!process.env.OPENROUTER_API_KEY,
        sambanova: !!process.env.SAMBANOVA_API_KEY,
        cohere: !!process.env.COHERE_API_KEY,
        huggingface: !!process.env.HF_TOKEN,
        cloudflare: !!(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN)
      },
      supabase: !!(SB_URL && SB_KEY),
      recursos: ['respostas-curtas', 'contexto-prolongado', 'tom', 'fontes-externas', 'ambiguidade']
    };
    if (hasAnyKey() && new URL(req.url, 'http://x').searchParams.has('testar')) {
      try {
        const r = await ask(false, 'Responda só com a palavra: ok', [{ role: 'user', content: 'teste' }], 200);
        info.teste = { ok: true, modelo: r.model, resposta: r.text.slice(0, 40) };
      } catch (e) {
        info.teste = { ok: false, erros: e.errs || String(e.message) };
      }
    }
    return res.status(200).json(info);
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  if (!(await authed())) return res.status(401).json({ error: 'Entre na sua conta para conversar.' });
  if (!hasAnyKey()) return res.status(500).json({ error: 'Nenhuma chave de IA configurada na Vercel.' });
  const body = req.body || {};

  try {
    if (body.task === 'facts') {
      const r = await ask(
        true,
        'Responda somente com JSON válido, sem texto extra.',
        [{ role: 'user', content: 'Do texto abaixo, extraia no máximo 2 fatos duradouros sobre a pessoa (nome, gostos, projetos, objetivos), em português, como array JSON de strings curtas. Se não houver nenhum, responda []. Texto: ' + clean(body.text) }],
        600
      );
      let facts = [];
      try { facts = JSON.parse(r.text.replace(/```json|```/g, '').trim()); } catch (e) {}
      return res.status(200).json({ facts: Array.isArray(facts) ? facts.slice(0, 2) : [] });
    }

    const rawMsgs = (Array.isArray(body.messages) ? body.messages : [])
      .slice(-60)
      .map(m => ({ role: m && m.role === 'assistant' ? 'assistant' : 'user', content: clean(m && m.content) }))
      .filter(m => m.content);
    while (rawMsgs.length && rawMsgs[0].role !== 'user') rawMsgs.shift();
    if (!rawMsgs.length) return res.status(400).json({ error: 'Mensagem vazia' });

    let summary = typeof body.summary === 'string' ? body.summary.slice(0, 1400) : '';
    let msgs = rawMsgs;
    if (rawMsgs.length > 18) {
      const older = rawMsgs.slice(0, -16);
      msgs = rawMsgs.slice(-16);
      if (!summary || rawMsgs.length % 8 === 0) {
        try {
          const transcript = older.map(m => (m.role === 'user' ? 'Pessoa: ' : 'Sinjorino: ') + m
