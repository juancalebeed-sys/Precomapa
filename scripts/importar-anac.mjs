// importar-anac.mjs — Preço Mapa — importa tarifas aéreas médias da ANAC para o Supabase.
// Fonte: ANAC, microdados de tarifas aéreas comercializadas (doméstico).
// Acesso irrestrito declarado pela ANAC (Resolução ANAC nº 437/2017).
//
// COMO FUNCIONA
//   Baixa o CSV do mês no servidor de arquivos da ANAC (sas.anac.gov.br),
//   calcula a média ponderada por assentos vendidos para cada rota com
//   origem ou destino em Recife (dois sentidos juntos, aeroportos da mesma
//   cidade somados: Guarulhos+Congonhas = São Paulo, Galeão+Santos Dumont =
//   Rio, Confins+Pampulha = Belo Horizonte) e a tarifa média nacional.
//   Cada linha do CSV é um valor distinto de tarifa com o nº de assentos
//   vendidos naquele valor — por isso a média é ponderada por assentos,
//   exatamente como a ANAC calcula.
//
// O QUE A TARIFA É (e o que NÃO é)
//   Média do que foi pago por trecho nas passagens VENDIDAS no mês (mês da
//   compra, não do voo). NÃO inclui taxa de embarque, bagagem despachada
//   nem marcação de assento. NÃO é o preço de uma oferta futura nem de uma
//   data específica. Exclui milhas, gratuidades e descontos restritos.
//
// DOWNLOAD — padrão descoberto no teste de 10/12/2026:
//   Listagem: https://sas.anac.gov.br/sas/tarifadomestica/{AAAA}/
//   Arquivo:  https://sas.anac.gov.br/sas/tarifadomestica/{AAAA}/{AAAAMM}.csv
//   Ex.: outubro/2026 = .../2026/202610.csv — 29.291.240 bytes (~28 MB),
//   baixado em ~29 s. O arquivo é um CSV com separador ";" e vírgula
//   decimal, cabeçalho atual:
//     nr_ano_referencia;nr_mes_referencia;sg_empresa_icao;sg_icao_origem;
//     sg_icao_destino;nr_tarifa;nr_assentos
//   A ANAC já usou outros nomes para as mesmas colunas; o importador aceita
//   as variações conhecidas (mesmo mapa do pacote flightsbr do Ipea).
//   Armadilhas (documentadas pelo flightsbr): pastas com duplicatas
//   ("AAAAMM (1).csv", ".CSV.csv", o mesmo mês em pastas de dois anos,
//   versões .txt). A escolha do arquivo segue a regra deles: nome no
//   padrão AAAAMM, de preferência na pasta do próprio ano, .csv antes de
//   .txt, sem "(1)".
//
// MODO DE USO
//   Teste (nada é gravado, não precisa de chave):
//     CSV_ARQUIVO=./202610.csv node scripts/importar-anac.mjs
//     MESES=2026-10 node scripts/importar-anac.mjs
//   Gerar SQL (nada é gravado direto, não precisa de chave):
//     MESES=2026-10 SAIDA_SQL=./anac-outubro-2026.sql node scripts/importar-anac.mjs
//   Gravar no Supabase:
//     MESES=2026-10 GRAVAR=sim node scripts/importar-anac.mjs
//   Reimportar um mês já gravado:
//     MESES=2026-10 GRAVAR=sim FORCAR=sim node scripts/importar-anac.mjs
//
// POR QUE O MÊS ANTERIOR NEM SEMPRE ESTÁ DISPONÍVEL
//   A ANAC não tem dia fixo: setembro/2026 saiu em 21/10/2026 (3 semanas),
//   outubro/2026 só em 04/12/2026 (5 semanas). Se o arquivo do mês ainda
//   não existir, o script avisa e pula o mês sem erro e sem gravar nada.
//
// SEGREDOS: use apenas variáveis de ambiente. Nunca escreva chaves aqui.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const BASE = 'https://sas.anac.gov.br/sas/tarifadomestica/';
const UA = 'Mozilla/5.0 (compatible; PrecoMapa; +https://precomapa.vercel.app)';
const HEAD = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
};
const GRAVAR = process.env.GRAVAR === 'sim';
const FORCAR = process.env.FORCAR === 'sim';
const CSV_ARQUIVO = process.env.CSV_ARQUIVO || ''; // um CSV já baixado
const CSV_URL = process.env.CSV_URL || '';         // URL direta do CSV (testes)
const SAIDA_SQL = process.env.SAIDA_SQL || '';     // se definido, gera um .sql
const MIN_ASSENTOS = Number(process.env.MIN_ASSENTOS || 1000); // corte de volume por rota
const SB = (() => { try { return new URL(process.env.SUPABASE_URL || '').origin; } catch { return ''; } })();
const KEY = process.env.SUPABASE_SERVICE_KEY || '';

// Rotas acompanhadas: origem/destino Recife, dois sentidos juntos.
// Aeroportos da mesma cidade somados (GRU+CGH, GIG+SDU, CNF+PLU).
const ROTAS = [
  { slug: 'passagem-recife-sao-paulo', nome: 'Recife ↔ São Paulo', a: ['SBRF'], b: ['SBGR', 'SBSP'] },
  { slug: 'passagem-recife-brasilia', nome: 'Recife ↔ Brasília', a: ['SBRF'], b: ['SBBR'] },
  { slug: 'passagem-recife-rio-de-janeiro', nome: 'Recife ↔ Rio de Janeiro', a: ['SBRF'], b: ['SBGL', 'SBRJ'] },
  { slug: 'passagem-recife-salvador', nome: 'Recife ↔ Salvador', a: ['SBRF'], b: ['SBSV'] },
  { slug: 'passagem-recife-fortaleza', nome: 'Recife ↔ Fortaleza', a: ['SBRF'], b: ['SBFZ'] },
  { slug: 'passagem-recife-belo-horizonte', nome: 'Recife ↔ Belo Horizonte', a: ['SBRF'], b: ['SBCF', 'SBPR'] },
];
const NACIONAL = { slug: 'passagem-aerea-media-nacional', nome: 'Tarifa média nacional' };

// Mapa de nomes de coluna (mesmo do pacote flightsbr do Ipea): a ANAC já
// usou cinco cabeçalhos diferentes para as mesmas colunas.
const COL_MAP = {
  nr_ano_referencia: 'ano', ano: 'ano', ano_de_referencia: 'ano',
  nr_mes_referencia: 'mes', mes: 'mes', mes_de_referencia: 'mes',
  sg_empresa_icao: 'empresa', empresa: 'empresa', icao_empresa_aerea: 'empresa',
  designador_icao_empresa: 'empresa',
  sg_icao_origem: 'origem', origem: 'origem', icao_aerodromo_origem: 'origem',
  designador_icao_aeroporto_origem: 'origem',
  sg_icao_destino: 'destino', destino: 'destino', icao_aerodromo_destino: 'destino',
  designador_icao_aeroporto_destino: 'destino',
  nr_tarifa: 'tarifa', tarifa: 'tarifa', tarifa_n: 'tarifa',
  tarifa_nominal: 'tarifa', valor_tarifa: 'tarifa',
  nr_assentos: 'assentos', assentos: 'assentos', assentos_comercializados: 'assentos',
};
const clean = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const num = (v) => {
  if (v === null || v === '' || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
const r2 = (v) => Math.round(v * 100) / 100;

const H = { apikey: KEY, 'Content-Type': 'application/json' };
if (KEY.startsWith('eyJ')) H.Authorization = `Bearer ${KEY}`;
async function sb(path, opt = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}

function mesAnterior() {
  const d = new Date();
  let y = d.getUTCFullYear(), m = d.getUTCMonth(); // mês passado (getUTCMonth é 0-11)
  if (m === 0) { m = 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

async function fetchComRetry(url, tentativas = 4) {
  let ultimoErro = null;
  for (let i = 1; i <= tentativas; i++) {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 60000);
      const r = await fetch(url, { headers: HEAD, signal: c.signal });
      clearTimeout(t);
      return r;
    } catch (e) { ultimoErro = e; console.log(`  tentativa ${i}/${tentativas} falhou (${e.message}), tentando de novo...`); }
  }
  throw new Error(`Não consegui alcançar ${url}: ${ultimoErro?.message || 'erro desconhecido'}`);
}

// Lista os arquivos da pasta do ano no servidor da ANAC e escolhe o
// canônico do mês (regra do flightsbr: padrão AAAAMM, pasta do próprio ano,
// .csv antes de .txt, sem "(1)").
async function acharCsv(mes) {
  const [ano, mm] = mes.split('-');
  const alvo = `${ano}${mm}`;
  for (const pasta of [ano, String(Number(ano) + 1)]) {
    const urlLista = `${BASE}${pasta}/`;
    const r = await fetchComRetry(urlLista);
    if (!r.ok) { console.log(`  listagem ${pasta}: HTTP ${r.status}`); continue; }
    const html = await r.text();
    const hrefs = [...html.matchAll(/href="([^"]+)"/gi)].map((m) => m[1]);
    const candidatos = hrefs
      .map((h) => decodeURIComponent(h.split('/').pop()))
      .filter((n) => /^(\d{6})( \(1\))?\.(csv|txt)$/i.test(n))
      .map((n) => ({ nome: n, data: n.slice(0, 6), copia: / \(1\)/i.test(n), csv: /\.csv$/i.test(n), propria: pasta === ano }))
      .filter((c) => c.data === alvo);
    if (!candidatos.length) continue;
    candidatos.sort((a, b) => (b.propria - a.propria) || (b.csv - a.csv) || (a.copia - b.copia));
    const escolhido = candidatos[0];
    return `${BASE}${pasta}/${encodeURIComponent(escolhido.nome)}`;
  }
  return null;
}

async function baixar(mes) {
  if (CSV_ARQUIVO) {
    if (!existsSync(CSV_ARQUIVO)) throw new Error(`CSV_ARQUIVO não encontrado: ${CSV_ARQUIVO}`);
    return { buf: readFileSync(CSV_ARQUIVO), url: CSV_ARQUIVO };
  }
  if (CSV_URL) {
    const r = await fetchComRetry(CSV_URL);
    if (!r.ok) throw new Error(`Download falhou: HTTP ${r.status} em ${CSV_URL}`);
    return { buf: Buffer.from(await r.arrayBuffer()), url: CSV_URL };
  }
  const url = await acharCsv(mes);
  if (!url) return null; // mês ainda não publicado
  const inicio = Date.now();
  const r = await fetchComRetry(url);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Download falhou: HTTP ${r.status} em ${url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  console.log(`  baixado: ${(buf.length / 1024 / 1024).toFixed(1)} MB em ${((Date.now() - inicio) / 1000).toFixed(0)} s (${url})`);
  const primeiraLinha = buf.subarray(0, 512).toString('latin1').split('\n')[0].toLowerCase();
  if (!primeiraLinha.includes(';') || !/ano/.test(primeiraLinha) || !/tarifa/.test(primeiraLinha)) {
    throw new Error('A resposta não parece um CSV da ANAC (cabeçalho sem ano/tarifa). Nada foi gravado.');
  }
  return { buf, url };
}

function lerMes(buf, mes) {
  const texto = buf.toString('latin1');
  const linhas = texto.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim());
  if (linhas.length < 2) throw new Error('CSV vazio ou sem linhas de dados');
  const cab = linhas[0].split(';').map((c) => COL_MAP[clean(c)] || clean(c));
  const idx = {};
  for (const col of ['ano', 'mes', 'origem', 'destino', 'tarifa', 'assentos']) {
    idx[col] = cab.indexOf(col);
    if (idx[col] < 0) throw new Error(`Coluna "${col}" não encontrada no cabeçalho: ${linhas[0]}`);
  }
  const [anoEsp, mesEsp] = mes.split('-').map(Number);
  let somaNac = 0, assentosNac = 0, invalidas = 0;
  const rotas = Object.fromEntries(ROTAS.map((r) => [r.slug, { ...r, soma: 0, assentos: 0 }]));
  for (let i = 1; i < linhas.length; i++) {
    const c = linhas[i].split(';');
    const ano = Number(c[idx.ano]), m = Number(c[idx.mes]);
    if (ano !== anoEsp || m !== mesEsp) throw new Error(`Linha ${i + 1} fora do mês ${mes}: ano=${c[idx.ano]} mês=${c[idx.mes]}`);
    const tarifa = num(c[idx.tarifa]), assentos = num(c[idx.assentos]);
    const origem = String(c[idx.origem] || '').trim().toUpperCase();
    const destino = String(c[idx.destino] || '').trim().toUpperCase();
    if (!Number.isFinite(tarifa) || !Number.isFinite(assentos) || assentos <= 0 || !origem || !destino) { invalidas++; continue; }
    somaNac += tarifa * assentos; assentosNac += assentos;
    for (const r of Object.values(rotas)) {
      const ida = r.a.includes(origem) && r.b.includes(destino);
      const volta = r.b.includes(origem) && r.a.includes(destino);
      if (ida || volta) { r.soma += tarifa * assentos; r.assentos += assentos; }
    }
  }
  if (invalidas) console.log(`  Aviso: ${invalidas} linhas inválidas ignoradas`);
  if (!assentosNac) throw new Error('Nenhum assento válido no arquivo');
  return { nacional: { valor: r2(somaNac / assentosNac), assentos: assentosNac }, rotas };
}

// Linhas a gravar: cada rota tem 2 linhas (pais + município Recife) com o
// mesmo valor — o site só mostra o produto na página inicial se houver o
// registro de nível "pais", e o de município aparece na aba Capitais.
// O produto da média nacional tem só a linha de nível "pais".
function montar(mes, calc) {
  const data = `${mes}-01`, out = [];
  for (const r of Object.values(calc.rotas)) {
    if (r.assentos < MIN_ASSENTOS) {
      console.log(`  Aviso: ${r.slug} só tem ${r.assentos} assentos (mínimo ${MIN_ASSENTOS}); rota não publicada neste mês`);
      continue;
    }
    const valor = r2(r.soma / r.assentos);
    out.push({ slug: r.slug, nivel: 'pais', cidade: '', tipo: 'referencia', valor, assentos: r.assentos, data });
    out.push({ slug: r.slug, nivel: 'municipio', cidade: 'Recife', tipo: 'referencia', valor, assentos: r.assentos, data });
  }
  out.push({ slug: NACIONAL.slug, nivel: 'pais', cidade: '', tipo: 'referencia', valor: calc.nacional.valor, assentos: calc.nacional.assentos, data });
  return out;
}

function gerarSQL(linhas) {
  const v = linhas.map((r) => `  ('${r.slug}','${r.nivel}','${r.cidade}','${r.tipo}',${r.valor.toFixed(2)},${r.assentos},'${r.data}')`).join(',\n');
  return `-- Tarifas aéreas ANAC (gerado pelo importador). Rode no SQL Editor do Supabase.
-- Pré-requisitos: fonte "ANAC" e os 7 produtos criados (ver anac-outubro-2026.sql).
-- Cada rota tem 2 linhas (pais + Recife): o site só mostra o produto na
-- página inicial com o registro de nível "pais"; o de município aparece
-- na aba Capitais. A média nacional tem só a linha "pais".
insert into public.price_records
  (product_id, source_id, location_id, price_type, value, unit, sample_size, collected_at, is_demo, period_start)
select p.id, s.id, l.id, v.tipo, v.valor, 'R$/' || p.unit, v.assentos, v.data::date, false, v.data::date
from (values
${v}
) as v(slug, nivel, cidade, tipo, valor, assentos, data)
join public.products p on p.slug = v.slug
join public.sources s on s.name = 'ANAC'
join public.locations l on l.level = v.nivel and (v.nivel = 'pais' or (trim(l.name) = v.cidade and trim(l.uf) = 'PE'))
on conflict (product_id, source_id, location_id, price_type, collected_at)
do update set value = excluded.value, unit = excluded.unit, sample_size = excluded.sample_size;

-- Conferência: esperado 13 linhas no mês (6 rotas x 2 + 1 nacional).
select p.slug, count(*) as linhas, min(r.collected_at) as de, max(r.collected_at) as ate
from public.price_records r
join public.products p on p.id = r.product_id
join public.sources s on s.id = r.source_id
where s.name = 'ANAC'
group by p.slug order by p.slug;
`;
}

console.log(GRAVAR ? 'MODO: GRAVAR' : SAIDA_SQL ? 'MODO: GERAR SQL (nada será gravado direto)' : 'MODO: TESTE (nada será gravado)');
const OFFLINE = Boolean(SAIDA_SQL) || !GRAVAR; // teste e SQL não tocam no Supabase
if (!OFFLINE && (!SB || !KEY)) throw new Error('Faltam os segredos SUPABASE_URL e SUPABASE_SERVICE_KEY');

const pedidos = (process.env.MESES || '').split(',').map((s) => s.trim()).filter(Boolean);
for (const m of pedidos) if (!/^\d{4}-\d{2}$/.test(m)) throw new Error(`Mês inválido: "${m}" (use AAAA-MM)`);
const meses = pedidos.length ? pedidos : [mesAnterior()];
console.log('Meses:', meses.join(', '));

let SID = null, locPais = null, locRecife = null;
const produtos = {};
if (!OFFLINE) {
  const s = await sb('sources?select=id&name=eq.ANAC&limit=1');
  if (!s.length) throw new Error('Fonte "ANAC" não cadastrada (rode anac-outubro-2026.sql primeiro)');
  SID = s[0].id;
  for (const p of await sb('products?select=id,slug,unit')) produtos[p.slug] = p;
  for (const l of await sb('locations?select=id,level,name,uf')) {
    if (l.level === 'pais') locPais = l.id;
    if (l.level === 'municipio' && String(l.name).trim() === 'Recife' && String(l.uf).trim() === 'PE') locRecife = l.id;
  }
  if (!locPais) throw new Error('Local de nível "pais" não encontrado');
  if (!locRecife) throw new Error('Local "Recife/PE" (municipio) não encontrado (rode anac-outubro-2026.sql primeiro)');
  const faltam = [...ROTAS.map((r) => r.slug), NACIONAL.slug].filter((s) => !produtos[s]);
  if (faltam.length) throw new Error('Produtos não cadastrados no Catálogo: ' + faltam.join(', '));
}

const todas = [], falhas = [];
for (const mes of meses) {
  try {
    console.log(`\n== ${mes}`);
    if (!OFFLINE && !FORCAR) {
      const j = await sb(`price_records?select=id&source_id=eq.${SID}&collected_at=eq.${mes}-01&limit=1`);
      if (j.length) { console.log('Já importado, pulando.'); continue; }
    }
    const arq = await baixar(mes);
    if (!arq) { console.log('Ainda não publicado (arquivo do mês não existe no servidor da ANAC).'); continue; }
    const calc = lerMes(arq.buf, mes);
    console.log(`  ${NACIONAL.nome}: R$ ${calc.nacional.valor.toFixed(2)} (${calc.nacional.assentos.toLocaleString('pt-BR')} assentos)`);
    for (const r of Object.values(calc.rotas)) {
      console.log(`  ${r.slug}: ${r.assentos.toLocaleString('pt-BR')} assentos, média R$ ${r.assentos ? r2(r.soma / r.assentos).toFixed(2) : '—'}`);
    }
    const linhas = montar(mes, calc);
    todas.push(...linhas);
    console.log(`  a gravar: ${linhas.length} linhas`);
    if (GRAVAR && !OFFLINE) {
      const regs = linhas.map((r) => ({
        product_id: produtos[r.slug].id, source_id: SID,
        location_id: r.nivel === 'pais' ? locPais : locRecife,
        price_type: r.tipo, value: r.valor, unit: 'R$/' + produtos[r.slug].unit,
        sample_size: r.assentos, collected_at: r.data, is_demo: false, period_start: r.data,
        min_value: null, max_value: null,
      }));
      for (let i = 0; i < regs.length; i += 500) {
        await sb('price_records?on_conflict=product_id,source_id,location_id,price_type,collected_at', {
          method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(regs.slice(i, i + 500)),
        });
      }
      console.log('  gravado com sucesso:', regs.length);
      try {
        await sb('import_logs', { method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ source_id: SID, rows_read: linhas.length, rows_saved: regs.length, status: 'ok', message: 'ANAC ' + mes }) });
      } catch (e) { console.log('  Aviso: não consegui registrar em import_logs:', e.message); }
    }
  } catch (e) { console.log(`  ERRO: ${e.message}`); falhas.push(mes); }
}

if (SAIDA_SQL) { writeFileSync(SAIDA_SQL, gerarSQL(todas)); console.log(`\nSQL gerado: ${SAIDA_SQL} (${todas.length} linhas)`); }
if (falhas.length) { console.log('\nMeses com erro:', falhas.join(', ')); process.exitCode = 1; }
