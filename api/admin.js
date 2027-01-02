const net = require('net');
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

function isPrivateIp(ip) {
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

async function lookupIpGeo(ip) {
  const safeIp = encodeURIComponent(ip);

  try {
    const r = await fetch(`https://ipwho.is/${safeIp}`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const d = await r.json();
      if (d && d.success !== false && d.country) {
        const flags = [];
        if (d.security?.vpn) flags.push('VPN');
        if (d.security?.proxy) flags.push('Proxy');
        if (d.security?.tor) flags.push('Tor');
        if (d.security?.hosting) flags.push('Datacenter/Hosting');
        if (d.security?.mobile) flags.push('Rede Móvel');
        return {
          ip: d.ip || ip,
          tipo: d.type || (net.isIPv6(ip) ? 'IPv6' : 'IPv4'),
          pais: d.country,
          codigoPais: d.country_code || '',
          estado: d.region || '',
          cidade: d.city || '',
          cep: d.postal || '',
          lat: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
          lon: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
          isp: d.connection?.isp || '',
          org: d.connection?.org || '',
          asn: d.connection?.asn ? `AS${d.connection.asn}` : '',
          fuso: d.timezone?.id || '',
          flags,
          fonte: 'ipwho.is',
        };
      }
    }
  } catch {}

  try {
    const r = await fetch(`https://get.geojs.io/v1/ip/geo/${safeIp}.json`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const d = await r.json();
      if (d && d.country) {
        return {
          ip: d.ip || ip,
          tipo: net.isIPv6(ip) ? 'IPv6' : 'IPv4',
          pais: d.country,
          codigoPais: d.country_code || '',
          estado: d.region || '',
          cidade: d.city || '',
          cep: '',
          lat: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
          lon: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
          isp: d.organization_name || '',
          org: d.organization_name || '',
          asn: d.asn ? `AS${d.asn}` : '',
          fuso: d.timezone || '',
          flags: [],
          fonte: 'geojs.io',
        };
      }
    }
  } catch {}

  try {
    const r = await fetch(`https://ipapi.co/${safeIp}/json/`, {
      headers: { 'User-Agent': 'SinjoroAdmin/3.0' },
      signal: AbortSignal.timeout(4000),
    });
    if (r.ok) {
      const d = await r.json();
      if (d && !d.error && d.country_name) {
        return {
          ip: d.ip || ip,
          tipo: d.version || (net.isIPv6(ip) ? 'IPv6' : 'IPv4'),
          pais: d.country_name,
          codigoPais: d.country_code || '',
          estado: d.region || '',
          cidade: d.city || '',
          cep: d.postal || '',
          lat: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
          lon: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
          isp: d.org || '',
          org: d.org || '',
          asn: d.asn || '',
          fuso: d.timezone || '',
          flags: [],
          fonte: 'ipapi.co',
        };
      }
    }
  } catch {}

  throw new Error('Não foi possível localizar este IP no momento.');
}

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
      res.setHeader('Set-Cookie', `${ADM_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return res.status(200).json({ ok: true, token });
    }

    if (body.action === 'logout') {
      res.setHeader('Set-Cookie', `${ADM_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return res.status(200).json({ ok: true });
    }

    if (!verifyAdmin(req)) return res.status(401).json({ error: 'Acesso negado.' });

    if (body.action === 'manutencao') {
      if (body.modo) {
        let valor = body.modo === 'manut' ? 'manut' : 'off';
        if (body.modo === 'contagem') {
          if (!(Date.parse(body.fim) > Date.now())) return res.status(400).json({ error: 'Escolha uma data futura.' });
          valor = 'contagem|' + new Date(body.fim).toISOString();
        }
        await sbServiceFetch('config_site?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ chave: 'manutencao', valor }) });
      }
      let v = (await sbServiceFetch('config_site?chave=eq.manutencao&select=valor'))?.[0]?.valor || 'off';
      if (v === 'on') v = 'contagem|2027-01-02T23:00:00.000Z';
      let [modo, fim] = v.split('|');
      if (modo === 'contagem' && Date.parse(fim) <= Date.now()) modo = 'off';
      return res.status(200).json({ modo, fim: fim || null });
    }

    if (body.action === 'rastrear_ip') {
      const targetIp = String(body.ip || '').trim() || ip;
      if (!net.isIP(targetIp)) {
        return res.status(400).json({ error: 'Endereço IP inválido.' });
      }
      if (isPrivateIp(targetIp)) {
        return res.status(400).json({ error: `O IP ${targetIp} é local/privado e não possui localização pública.` });
      }
      const geo = await lookupIpGeo(targetIp);
      return res.status(200).json(geo);
    }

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
          ip: null,
          ips: [],
          geo: null,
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
            ip: null,
            ips: [],
            geo: null,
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
        if (ev.ip) {
          if (!entry.ip) entry.ip = ev.ip;
          if (!entry.ips.includes(ev.ip) && entry.ips.length < 10) entry.ips.push(ev.ip);
        }
        if (ev.lat !== null && ev.lat !== undefined && ev.lon !== null && ev.lon !== undefined && !entry.geo) {
          const lat = Number(ev.lat), lon = Number(ev.lon);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            entry.geo = { lat, lon, precisao: ev.loc_precisao || null, em: ev.criado_em };
          }
        }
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

      const usuarios = [...usersMap.values()]
        .sort((a, b) => String(b.ultimoAcesso || '').localeCompare(String(a.ultimoAcesso || '')))
        .map((u, idx) => ({
          ...u,
          codigo: 'Usuário ' + String(idx + 1).padStart(2, '0'),
        }));

      return res.status(200).json({
        dia: day,
        apis,
        usuarios,
        mapa: Array.isArray(mapa) ? mapa : [],
      });
    }

    if (body.action === 'esquecer_usuario') {
      const userKey = String(body.userKey || '').trim();
      const userId = String(body.userId || '').trim();
      const apagarAuth = Boolean(body.apagarAuth);
      if (!userKey && !userId) return res.status(400).json({ error: 'Usuário não informado.' });

      const tasks = [];
      if (userKey) {
        tasks.push(sbServiceFetch(`eventos_usuario?user_key=eq.${encodeURIComponent(userKey)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null));
        tasks.push(sbServiceFetch(`uso_diario?chave=eq.${encodeURIComponent(userKey)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null));
      }

      if (userId) {
        tasks.push(sbServiceFetch(`eventos_usuario?user_id=eq.${encodeURIComponent(userId)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null));
        tasks.push(sbServiceFetch(`memorias?user_id=eq.${encodeURIComponent(userId)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null));

        const convs = await sbServiceFetch(`conversas?user_id=eq.${encodeURIComponent(userId)}&select=id`).catch(() => []);
        if (Array.isArray(convs) && convs.length) {
          const ids = convs.map(c => c.id).filter(Boolean).join(',');
          if (ids) {
            await sbServiceFetch(`mensagens?conversa_id=in.(${ids})`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null);
          }
        }
        tasks.push(sbServiceFetch(`conversas?user_id=eq.${encodeURIComponent(userId)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null));
      }

      await Promise.all(tasks);

      if (apagarAuth && userId && SUPABASE_URL && SUPABASE_SERVICE_KEY) {
        await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
          method: 'DELETE',
          headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
          signal: AbortSignal.timeout(4500),
        }).catch(() => null);
      }

      return res.status(200).json({ ok: true });
    }

    if (body.action === 'esquecer_deslogados') {
      await Promise.all([
        sbServiceFetch('eventos_usuario?user_id=is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null),
        sbServiceFetch('uso_diario?chave=not.like.u:*', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null),
      ]);
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'apagar_tudo') {
      const apagarMapa = Boolean(body.apagarMapa);
      const apagarAuth = Boolean(body.apagarAuth);

      await Promise.all([
        sbServiceFetch('eventos_usuario?criado_em=not.is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null),
        sbServiceFetch('uso_diario?dia=not.is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null),
        sbServiceFetch('api_uso?dia=not.is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null),
        sbServiceFetch('memorias?id=not.is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null),
        sbServiceFetch('mensagens?id=not.is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null),
      ]);
      await sbServiceFetch('conversas?id=not.is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null);

      if (apagarMapa) {
        await sbServiceFetch('mapa_usuarios?id=not.is.null', { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => null);
      }

      if (apagarAuth && SUPABASE_URL && SUPABASE_SERVICE_KEY) {
        const users = await fetchAuthUsers();
        await Promise.all(users.map(u =>
          fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(u.id)}`, {
            method: 'DELETE',
            headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
            signal: AbortSignal.timeout(4500),
          }).catch(() => null)
        ));
      }

      for (const k of Object.keys(USAGE_MEM)) delete USAGE_MEM[k];
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'resumir_usuario') {
      const info = redactSecrets(JSON.stringify(body.dados || {}).slice(0, 3500));
      const sys = 'Você é o analista interno do Sinjoro (admin do Sinjorino). Resuma em português em 4 a 6 tópicos curtos: perfil do visitante, principais perguntas, onde clicou, o que a IA já sabe dele e 1 sugestão para melhorar o app.';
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

    if (body.action === 'remover_mapa' && body.id) {
      await sbServiceFetch(`mapa_usuarios?id=eq.${encodeURIComponent(body.id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[api/admin]', err);
    return res.status(500).json({ error: err?.message || 'Erro interno no painel Sinjoro.' });
  }
};
