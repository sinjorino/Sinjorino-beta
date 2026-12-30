(function () {
  const CK_KEY = 'sj_cookie_consent';
  const VID_KEY = 'sj_visitor_id';
  let vid = '';
  try {
    vid = localStorage.getItem(VID_KEY) || ('v_' + Math.random().toString(36).slice(2) + Date.now().toString(36));
    localStorage.setItem(VID_KEY, vid);
  } catch { vid = 'v_anon'; }

  const hasConsent = () => { try { return localStorage.getItem(CK_KEY) === 'all'; } catch { return false; } };

  // 1) Injeta links de Privacidade, Termos, Cookies e Mapa dos Usuários no rodapé
  const foot = document.querySelector('.lfoot-links');
  if (foot) {
    [['Mapa', '/mapa.html'], ['Privacidade', '/legal.html#privacidade'], ['Termos', '/legal.html#termos'], ['Cookies', '/legal.html#cookies']].forEach(([lbl, href]) => {
      const a = document.createElement('a');
      a.href = href; a.textContent = lbl;
      a.style.cssText = 'min-height:36px;display:inline-flex;align-items:center;padding:0 14px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.03);color:#d4cfc6;font:500 12px var(--sans);text-decoration:none';
      foot.append(a);
    });
  }

  // 2) Banner LGPD de Cookies (aparece 1 vez)
  if (!localStorage.getItem(CK_KEY)) {
    const bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;left:14px;right:14px;bottom:14px;z-index:80;max-width:680px;margin:0 auto;padding:14px 16px;border-radius:18px;background:rgba(16,15,19,.97);border:1px solid rgba(255,214,64,.4);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;font:400 12.5px/1.45 system-ui;color:#d4cfc6;box-shadow:0 20px 60px rgba(0,0,0,.7)';
    bar.innerHTML = '<span>Usamos cookies essenciais e (se você aceitar) análise de uso para melhorar o Sinjorino. <a href="/legal.html#cookies" style="color:#ffd640">Saiba mais</a></span>';
    const acts = document.createElement('div'); acts.style.cssText = 'display:flex;gap:8px';
    const ok = document.createElement('button'); ok.textContent = 'Aceitar';
    ok.style.cssText = 'padding:8px 14px;border-radius:10px;border:0;background:#ffd640;color:#0c0904;font-weight:700;cursor:pointer';
    const ess = document.createElement('button'); ess.textContent = 'Só essenciais';
    ess.style.cssText = 'padding:8px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.2);background:transparent;color:#fff;cursor:pointer';
    ok.onclick = () => { try { localStorage.setItem(CK_KEY, 'all'); } catch {} bar.remove(); track('visita', 'landing', 'aceitou_cookies'); };
    ess.onclick = () => { try { localStorage.setItem(CK_KEY, 'essential'); } catch {} bar.remove(); };
    acts.append(ess, ok); bar.append(acts); document.body.append(bar);
  }

  // 3) Envio de eventos (cliques/visita) SOMENTE se aceitou cookies
  async function track(tipo, alvo, detalhe) {
    if (!hasConsent()) return;
    try {
      let authHeader = {};
      if (window.sb && window.sb.auth) {
        const { data } = await window.sb.auth.getSession();
        if (data?.session?.access_token) authHeader.Authorization = 'Bearer ' + data.session.access_token;
      }
      fetch('/api/mapa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader },
        body: JSON.stringify({ action: 'evento', consent: true, visitor_id: vid, tipo, alvo, detalhe }),
      }).catch(() => {});
    } catch {}
  }

  document.addEventListener('click', e => {
    const b = e.target.closest('button,a');
    if (!b) return;
    const lbl = b.id || b.getAttribute('aria-label') || (b.textContent || '').trim().slice(0, 32);
    if (lbl) track('clique', lbl, location.pathname);
  }, { passive: true });

  // 4) Anexa visitor_id + consent no /api/chat e mostra contador 100/dia (Beta/Pro em breve)
  const qBadge = document.createElement('a');
  qBadge.href = '/mapa.html'; qBadge.title = 'Abrir Mapa dos Usuários';
  qBadge.style.cssText = 'display:none;position:fixed;right:12px;bottom:calc(74px + env(safe-area-inset-bottom,0px));z-index:15;padding:4px 10px;border-radius:999px;background:rgba(16,15,19,.88);border:1px solid rgba(255,214,64,.35);color:#ffd640;font:600 10.5px monospace;text-decoration:none';
  document.body.append(qBadge);

  const origFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input?.url || '');
    if (url.includes('/api/chat') && init?.body && typeof init.body === 'string') {
      try {
        const obj = JSON.parse(init.body);
        obj.visitor_id = vid;
        obj.consent = hasConsent();
        init = { ...init, body: JSON.stringify(obj) };
      } catch {}
    }
    const resp = await origFetch(input, init);
    if (url.includes('/api/chat')) {
      resp.clone().json().then(d => {
        if (d?.quota) {
          qBadge.style.display = 'inline-flex';
          qBadge.textContent = `${d.quota.used}/${d.quota.limit} hoje · Mapa`;
        }
        if (d?.limitReached && typeof window.showToast === 'function') {
          window.showToast('Limite diário (100/dia) atingido — Beta e Modo Pro em breve!');
        }
      }).catch(() => {});
    }
    return resp;
  };
})();
