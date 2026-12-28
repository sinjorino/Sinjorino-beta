const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

function getBearer(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || '';
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function getAuthUser(req) {
  const token = getBearer(req);
  if (!token || !SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    const user = await r.json();
    return user && user.id ? { user, token } : null;
  } catch {
    return null;
  }
}

async function sbFetch(path, token, opts = {}) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token) return null;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(4500),
  });
  if (!r.ok) return null;
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

async function loadSharedMemory(token, conversaId) {
  const out = { facts: [], history: [] };
  if (!token) return out;
  const tasks = [
    sbFetch('memorias?select=texto&order=id.desc&limit=40', token).catch(() => null),
  ];
  if (conversaId) {
    tasks.push(
      sbFetch(
        `mensagens?conversa_id=eq.${encodeURIComponent(conversaId)}&select=papel,conteudo&order=id.desc&limit=40`,
        token
      ).catch(() => null)
    );
  }
  const [mems, msgs] = await Promise.all(tasks);
  if (Array.isArray(mems)) out.facts = mems.map(x => x.texto).filter(Boolean).reverse();
  if (Array.isArray(msgs)) {
    out.history = msgs
      .reverse()
      .map(m => ({ role: m.papel === 'assistant' ? 'assistant' : 'user', content: String(m.conteudo || '') }))
      .filter(m => m.content);
  }
  return out;
}

async function updateConvTitle(token, conversaId, titulo) {
  if (!token || !conversaId || !titulo) return false;
  try {
    await sbFetch(`conversas?id=eq.${encodeURIComponent(conversaId)}`, token, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ titulo: String(titulo).slice(0, 60) }),
    });
    return true;
  } catch {
    return false;
  }
}

module.exports = { getAuthUser, loadSharedMemory, updateConvTitle };
