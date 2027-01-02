// Entrega ao site os dados públicos do Supabase e o estado do modo manutenção.
const { sbServiceFetch } = require('./ai');
const FIM_ANTIGO = '2027-01-02T23:00:00.000Z'; // contagem que já estava ligada

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let manutencao = false, fim = null;
  try {
    let v = (await sbServiceFetch('config_site?chave=eq.manutencao&select=valor'))?.[0]?.valor || 'off';
    if (v === 'on') v = 'contagem|' + FIM_ANTIGO;
    if (v === 'manut') manutencao = true;
    else if (v.startsWith('contagem|') && Date.now() < Date.parse(v.split('|')[1])) { manutencao = true; fim = v.split('|')[1]; }
  } catch {}
  res.status(200).json({ url: process.env.SUPABASE_URL || '', key: process.env.SUPABASE_ANON_KEY || '', manutencao, fim });
};
