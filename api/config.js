// Entrega ao site os dados públicos do Supabase e o estado do modo manutenção.
const { sbServiceFetch } = require('./ai');
const FIM = Date.parse('2027-01-02T20:00:00-03:00'); // depois disso o site volta sozinho

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let manutencao = false;
  try {
    const r = await sbServiceFetch('config_site?chave=eq.manutencao&select=valor');
    manutencao = r?.[0]?.valor === 'on' && Date.now() < FIM;
  } catch {}
  res.status(200).json({ url: process.env.SUPABASE_URL || '', key: process.env.SUPABASE_ANON_KEY || '', manutencao });
};
