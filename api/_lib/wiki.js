const UA = 'SinjorinoBot/3.0 (https://sinjorino.vercel.app; sinjorino.eg@gmail.com)';

function shouldQueryWiki(text) {
  const t = String(text || '').trim().toLowerCase();
  if (t.length < 8 || t.length > 320) return false;
  if (/^(oi|ol[aá]|bom dia|boa tarde|boa noite|tudo bem|valeu|obrigad|tchau|ok|sim|n[aã]o)\b/.test(t)) return false;
  if (/^(ensinar:|\/imagem|\/img|\/som|\/audio)/.test(t)) return false;
  if (/\b(c[oó]digo|python|javascript|html|css|sql|bug|erro|fun[çc][aã]o|api)\b/.test(t) && !/wikip[eé]dia|quem foi|quem criou|hist[oó]ria/i.test(t)) return false;
  return /\b(quem|o que [eé]|oque [eé]|o que s[aã]o|defini[çc][aã]o|explique|hist[oó]ria|quando|onde fica|capital|pa[ií]s|cidade|planeta|guerra|descobr|invent|biografia|significado|wikip[eé]dia|sobre)\b/.test(t) || /\?$/.test(t);
}

function cleanQuery(text) {
  return String(text || '')
    .replace(/[?!.,;:()[\]{}"']/g, ' ')
    .replace(/\b(quem foi|quem [eé]|o que [eé]|oque [eé]|o que s[aã]o|me fale sobre|fale sobre|explique|na wikip[eé]dia|wikipedia|por favor|voc[eê] sabe|sobre)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

async function fetchWikiLang(query, lang = 'pt') {
  const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=2&utf8=&format=json`;
  const sr = await fetch(searchUrl, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(3000),
  });
  if (!sr.ok) return [];
  const sdata = await sr.json();
  const hits = sdata?.query?.search || [];
  if (!hits.length) return [];

  const summaries = await Promise.all(
    hits.slice(0, 2).map(async hit => {
      try {
        const title = String(hit.title || '');
        const sumUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`;
        const r = await fetch(sumUrl, {
          headers: { 'User-Agent': UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(2500),
        });
        if (!r.ok) return null;
        const d = await r.json();
        if (!d || d.type === 'disambiguation' || !d.extract) return null;
        return {
          title: d.title || title,
          extract: String(d.extract).replace(/\s+/g, ' ').trim().slice(0, 620),
          url: d.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
          lang,
        };
      } catch {
        return null;
      }
    })
  );

  return summaries.filter(Boolean);
}

async function searchWikipedia(text) {
  if (!shouldQueryWiki(text)) return [];
  const q = cleanQuery(text);
  if (q.length < 3) return [];
  try {
    const pt = await fetchWikiLang(q, 'pt');
    if (pt.length) return pt;
    return await fetchWikiLang(q, 'en');
  } catch {
    return [];
  }
}

module.exports = { searchWikipedia };
