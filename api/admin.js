const {
  MODELS, ADM_COOKIE, SUPABASE_URL, SUPABASE_SERVICE_KEY, USAGE_MEM, todayKey,
  setSecurityCors, getClientIp, safeCompare, redactSecrets,
  checkLoginLimit, noteLoginFail, signAdminToken, verifyAdmin,
  parseBody, sbServiceFetch, getBreakerStatus, runFailover, callGroq, callGemini,
} = require('./ai');

const API_LIMITS = {
  'groq:20b': '10 RPM / 100 RPD grátis',
  'groq:120b': '10 RPM / 100 RPD grátis',
  'groq:qwen': '10 RPM / 100 RPD grátis',
  'gemini:lite': '15 RPM grátis',
  'gemini:smart': '5 RPM grátis',
  'gemini:tts': 'Free tier AI Studio',
  'azure:tts': '500k chars/mês grátis',
  tavily: '1.000 buscas/mês grátis',
  exa: '~$10/mês grátis',
  gnews: 'RSS grátis (sem chave)',
  wiki: 'API grátis (sem chave)',
  'cf:flux': '10k Neurons/dia grátis',
  'hf:flux': 'Free tier HF',
};

async function fetchAuthUsers() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return [];
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=100`, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
      signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return [];
    const d = await r.json();
    return Array.isArray(d?.users) ? d.users : [];
  } catch { return []; }
}

module.exports = async function handler(req, res) {
  try {
    setSecurityCors(req, res);
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

    const body = parseBody(req);
    const ip = getClientIp(req);
    const isHttps = req.headers?.['x-forwarded-proto'] === 'https' || process.env.VERCEL === '1';
    const secFlag = isHttps ? ' Secure;' : '';

    // LOGIN SECRETO (senha SOMENTE na variável ADMIN_PASSWORD da Vercel)
    if (body.action === 'login') {
      const lim = checkLoginLimit(ip);
      if (!lim.ok) return res.status(429).json({ error: `Muitas tentativas. Aguarde ${lim.waitSec}s.` });
      const expected = process.env.ADMIN_PASSWORD || '';
      if (!expected) return res.status(503).json({ error: 'ADMIN_PASSWORD não configurada na Vercel.' });
      if (!safeCompare(body.password || '', expected)) {
        noteLoginFail(ip);
        return res.status(401).json({ error: 'Senha incorreta.' });
      }
      const token = signAdminToken();
      res.setHeader('Set-Cookie', `${ADM_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly;${secFlag} SameSite=Strict; Max-Age=28800`);
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'logout') {
      res.setHeader('Set-Cookie', `${ADM_COOKIE}=; Path=/; HttpOnly;${secFlag} SameSite=Strict; Max-Age=0`);
      return res.status(200).json({ ok: true });
    }

    // TODAS as rotas abaixo exigem sessão admin válida
    if (!verifyAdmin(req)) return res.status(401).json({ error: 'Acesso negado.' });

    if (body.action === 'dashboard') {
      const day = todayKey();
      const [authUsers, events, memorias, usoDiario, apiUso, mapa] = await Promise.all([
        fetchAuthUsers(),
        sbServiceFetch('eventos_usuario?select=*&order=criado_em.desc&limit=300').catch(() => []),
        sbServiceFetch('memorias?select=user_id,texto&limit=300').catch(() => []),
        sbServiceFetch(`uso_diario?dia=eq.${day}&select=*`).catch(() => []),
        sbServiceFetch(`api_uso?dia=eq.${day}&select=*`).catch(() => []),
        sbServiceFetch('mapa_usuarios?select=*&order=criado_em.desc&limit=100').catch(() => []),
      ]);

      const memByUid = {};
      for (const m of (Array.isArray(memorias) ? memorias : [])) {
        if (!m.user_id) continue;
        (memByUid[m.user_id] ||= []).push(m.texto);
      }

      const quotaByKey = {};
      for (const q of (Array.isArray(usoDiario) ? usoDiario : [])) quotaByKey[q.chave] = q.perguntas;

      const usersMap = new Map();
      for (const u of authUsers) {
        const key = `u:${u.id}`;
        const prov = u.app_metadata?.provider || (u.is_anonymous ? 'anon' : 'email');
        usersMap.set(key, {
          userKey: key,
          userId: u.id,
          nome: u.user_metadata?.usuario || u.user_metadata?.full_name || u.email?.split('@')[0] || (u.is_anonymous ? 'Visitante anônimo' : 'Usuário'),
          email: u.email || null,
          tipoLogin: prov,
          logado: !u.is_anonymous,
          ultimoAcesso: u.last_sign_in_at || u.created_at,
          perguntasHoje: quotaByKey[key] || 0,
          memorias: memByUid[u.id] || [],
          perguntas: [],
          cliques: [],
        });
      }

      for (const ev of (Array.isArray(events) ? events : [])) {
        if (!usersMap.has(ev.user_key)) {
          usersMap.set(ev.user_key, {
            userKey: ev.user_key,
            userId: ev.user_id || null,
            nome: ev.email ? ev.email.split('@')[0] : 'Visitante deslogado',
            email: ev.email || null,
            tipoLogin: ev.provedor_login || 'visitante',
            logado: Boolean(ev.user_id),
            ultimoAcesso: ev.criado_em,
            perguntasHoje: quotaByKey[ev.user_key] || 0,
            memorias: ev.user_id ? (memByUid[ev.user_id] || []) : [],
            perguntas: [],
            cliques: [],
          });
        }
        const entry = usersMap.get(ev.user_key);
        if (ev.criado_em > (entry.ultimoAcesso || '')) entry.ultimoAcesso = ev.criado_em;
        if (ev.tipo === 'pergunta' && entry.perguntas.length < 25) entry.perguntas.push({ texto: ev.detalhe, em: ev.criado_em, via: ev.alvo });
        else if (ev.tipo === 'clique' && entry.cliques.length < 25) entry.cliques.push({ alvo: ev.alvo, detalhe: ev.detalhe, em: ev.criado_em });
      }

      const usageMerged = {};
      for (const row of (Array.isArray(apiUso) ? apiUso : [])) usageMerged[row.provedor] = { chamadas: row.chamadas, erros: row.erros };
      for (const [k, v] of Object.entries(USAGE_MEM)) {
        if (!k.startsWith(day + ':')) continue;
        const id = k.slice(day.length + 1);
        usageMerged[id] ||= v;
      }

      const breakers = getBreakerStatus();
      const apis = Object.keys(API_LIMITS).map(id => ({
        id,
        limite: API_LIMITS[id],
        chamadasHoje: usageMerged[id]?.chamadas || 0,
        errosHoje: usageMerged[id]?.erros || 0,
        disjuntor: breakers[id]?.state || 'CLOSED',
        cooldownSec: breakers[id]?.cooldownSec || 0,
      }));

      return res.status(200).json({
        dia: day,
        apis,
        usuarios: [...usersMap.values()].sort((a, b) => String(b.ultimoAcesso || '').localeCompare(String(a.ultimoAcesso || ''))),
        mapa: Array.isArray(mapa) ? mapa : [],
      });
    }

    // IA RESUME TUDO SOBRE UM USUÁRIO PARA O ADMIN
    if (body.action === 'resumir_usuario') {
      const info = redactSecrets(JSON.stringify(body.dados || {}).slice(0, 3500));
      const sys = 'Você é o analista interno do Sinjorino. Resuma em português em 4 a 6 tópicos curtos: perfil do visitante, principais perguntas, onde clicou, o que a IA já sabe dele e 1 sugestão para melhorar o app.';
      try {
        const r = await runFailover([
          { id: 'groq:20b', run: () => callGroq(MODELS.groqFast, sys, [{ role: 'user', content: info }], 380, 6000) },
          { id: 'gemini:lite', run: () => callGemini(MODELS.geminiFast, sys, [{ role: 'user', content: info }], 380, 6000) },
        ]);
        return res.status(200).json({ summary: redactSecrets(r.text), provider: r.provider });
      } catch {
        return res.status(502).json({ error: 'Não foi possível gerar o resumo agora.' });
      }
    }

    // MODERAÇÃO DO MAPA DOS USUÁRIOS
    if (body.action === 'remover_mapa' && body.id) {
      await sbServiceFetch(`mapa_usuarios?id=eq.${encodeURIComponent(body.id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[api/admin]', err);
    return res.status(500).json({ error: err?.message || 'Erro interno no painel admin.' });
  }
};
