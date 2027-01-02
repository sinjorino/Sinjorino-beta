const {
  setSecurityCors, getClientIp, parseBody, getAuthUser,
  sbServiceFetch, logUserEvent, verifyAndSaveTeaching, consumir,
} = require('./ai');

module.exports = async function handler(req, res) {
  try {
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
    const loginProvider = auth?.user?.app_metadata?.provider || (auth ? 'google' : 'visitante');

    // Localização autorizada pelo usuário (antes o servidor não tratava esta ação)
    if (body.action === 'localizacao') {
      const lat = Number(body.lat), lon = Number(body.lon);
      if (!auth) return res.status(401).json({ error: 'Entre com sua conta.' });
      if (body.lat == null || body.lon == null || !(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return res.status(400).json({ error: 'Localização inválida.' });
      if (!(await consumir(`${userKey}:geo`, 20)).ok) return res.status(429).json({ error: 'Muitas tentativas.' });
      await logUserEvent({ userKey, userId: auth.user.id, email: auth.user.email, loginProvider, tipo: 'visita', alvo: 'localizacao', ip, lat, lon, locPrecisao: body.precisao });
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'evento') {
      if (!(await consumir(`ip:${ip}:ev`, 300)).ok) return res.status(429).json({ ok: false });
      if (body.consent === false) return res.status(200).json({ ok: true, skipped: true });
      await logUserEvent({
        userKey,
        userId: auth?.user?.id || null,
        email: auth?.user?.email || null,
        loginProvider,
        tipo: ['clique', 'visita', 'pergunta'].includes(body.tipo) ? body.tipo : 'clique',
        alvo: body.alvo || '',
        detalhe: body.detalhe || '',
        ip,
      });
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'ensinar') {
      if (!auth) return res.status(401).json({ error: 'Entre com sua conta Google para ensinar.' });
      if (!(await consumir(`${userKey}:ens`, 5)).ok) return res.status(429).json({ error: 'Limite de 5 ensinamentos por dia.' });
      const autorNome = auth.user.user_metadata?.usuario || auth.user.user_metadata?.full_name || auth.user.user_metadata?.name || auth.user.email?.split('@')[0] || 'Usuário';
      const out = await verifyAndSaveTeaching({ pergunta: body.pergunta, resposta: body.resposta, autorId: auth.user.id, autorNome });
      return res.status(200).json(out);
    }

    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[api/mapa]', err);
    return res.status(500).json({ error: err?.message || 'Erro interno no mapa.' });
  }
};
