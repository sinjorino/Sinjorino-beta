const {
  setSecurityCors, getClientIp, parseBody, getAuthUser,
  sbServiceFetch, logUserEvent, verifyAndSaveTeaching,
} = require('./ai');

module.exports = async function handler(req, res) {
  setSecurityCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  // Leitura pública dos ensinamentos verificados (Mapa dos Usuários)
  if (req.method === 'GET') {
    const rows = await sbServiceFetch('mapa_usuarios?select=id,autor_nome,categoria,pergunta,resposta,criado_em&order=criado_em.desc&limit=100').catch(() => []);
    return res.status(200).json({ items: Array.isArray(rows) ? rows : [] });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  const body = parseBody(req);
  const auth = await getAuthUser(req);
  const ip = getClientIp(req);
  const userKey = auth ? `u:${auth.user.id}` : `v:${String(body.visitor_id || ip).slice(0, 40)}`;
  const loginProvider = auth?.user?.app_metadata?.provider || (auth?.user?.is_anonymous ? 'anon' : auth ? 'email' : 'visitante');

  if (body.action === 'evento') {
    if (body.consent === false) return res.status(200).json({ ok: true, skipped: true });
    await logUserEvent({
      userKey,
      userId: auth?.user?.id || null,
      email: auth?.user?.email || null,
      loginProvider,
      tipo: ['clique', 'visita', 'pergunta'].includes(body.tipo) ? body.tipo : 'clique',
      alvo: body.alvo || '',
      detalhe: body.detalhe || '',
    });
    return res.status(200).json({ ok: true });
  }

  if (body.action === 'ensinar') {
    const autorNome = auth?.user?.user_metadata?.usuario || auth?.user?.user_metadata?.full_name || auth?.user?.email?.split('@')[0] || 'Visitante';
    const out = await verifyAndSaveTeaching({ pergunta: body.pergunta, resposta: body.resposta, autorId: auth?.user?.id || userKey, autorNome });
    return res.status(200).json(out);
  }

  return res.status(400).json({ error: 'Ação inválida.' });
};
