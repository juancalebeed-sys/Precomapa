// importar-aneel.mjs — RASCUNHO (não testado, não rode em produção sem testar antes)
// Preço Mapa — importador de tarifas de energia elétrica da ANEEL para o Supabase.
//
// IDEIA EM UMA FRASE
//   Baixa o CSV de tarifas da ANEEL UMA única vez, calcula o preço por
//   distribuidora (TE + TUSD) e usa um mapa capital -> distribuidora para
//   transformar esse preço em preço por capital. Depois grava no Supabase
//   seguindo o mesmo padrão dos importadores da ANP e do SINAPI.
//
// POR QUE NÃO RODAR POR CAPITAL
//   A tarifa da ANEEL é por distribuidora (SigAgente), não por capital.
//   Baixar e ler o CSV inteiro para cada capital, uma por uma, é o que
//   deixava o processo lento. Aqui o CSV é baixado e lido uma única vez.
//
// O QUE AINDA FALTA PREENCHER ANTES DE USAR (veja o README):
//   1. Os slugs dos produtos de energia no Supabase (PRODUTO_SLUG e
//      POSTOS_BRANCA abaixo): residencial B1 convencional + os 3 postos
//      da tarifa branca. Os 4 produtos precisam existir no catálogo;
//      o index.html já tem os 4 slugs no REALMETA/PICON.
//   2. FONTE_NOME abaixo — o nome da fonte "ANEEL" no Supabase. A fonte
//      precisa existir; o importador NÃO cria fonte nem produto sozinho.
//   3. Arquivo de mapa capital -> distribuidora (MAPA, abaixo). Ele é
//      gerado a partir da saída do mapear-capitais: rode o mapear-capitais,
//      confira qual distribuidora atende cada capital e monte o JSON no
//      formato de exemplos/mapa-capitais.exemplo.json. Sem esse arquivo
//      o importador para e não grava nada.
//
// MODO DE USO
//   MODO TESTE (padrão, não grava nada):
//     node scripts/importar-aneel.mjs
//   MODO GRAVAR:
//     GRAVAR=sim node scripts/importar-aneel.mjs
//   Com um CSV já baixado (para testar sem internet, igual ao testar-aneel):
//     ARQUIVO_LOCAL=./tarifas.csv node scripts/importar-aneel.mjs
//   Com um mapa em outro lugar:
//     MAPA=./dados/mapa-capitais.json GRAVAR=sim node scripts/importar-aneel.mjs
//
// SEGREDOS: use apenas variáveis de ambiente (SUPABASE_URL e
// SUPABASE_SERVICE_KEY). Nunca escreva chaves neste arquivo.

import { readFileSync, writeFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// PREENCHER ANTES DE USAR
// ---------------------------------------------------------------------------
// Slugs dos produtos de energia elétrica no Supabase (tabela products):
// o residencial B1 convencional e os 3 postos da tarifa branca B1.
// Conferidos no index.html (REALMETA/PICON) e nos SQLs da branca.
const PRODUTO_SLUG = 'energia-eletrica-residencial-b1';

// Tarifa branca: posto tarifário (normalizado, sem acento) -> slug.
const POSTOS_BRANCA = {
  'PONTA': 'energia-eletrica-branca-ponta',
  'INTERMEDIARIO': 'energia-eletrica-branca-intermediario',
  'FORA PONTA': 'energia-eletrica-branca-fora-ponta',
};

// Nome da fonte no Supabase (tabela sources). A fonte precisa existir.
const FONTE_NOME = 'ANEEL';

// Arquivo JSON com o mapa capital -> distribuidora, gerado a partir do
// mapear-capitais. Formato em exemplos/mapa-capitais.exemplo.json.
const MAPA_PADRAO = process.env.MAPA || 'dados/mapa-capitais.json';

// ---------------------------------------------------------------------------
// Configuração (não mexa aqui, a não ser que saiba o que está fazendo)
// ---------------------------------------------------------------------------
const UA = 'PrecoMapa (https://precomapa.vercel.app; dados abertos ANEEL)';
const API = 'https://dadosabertos.aneel.gov.br/api/3/action/package_show?id=tarifas-distribuidoras-energia-eletrica';
const hoje = new Date().toISOString().slice(0, 10);
const GRAVAR = process.env.GRAVAR === 'sim';
const SB = (() => { try { return new URL(process.env.SUPABASE_URL || '').origin; } catch { return ''; } })();
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const STATUS_ARQUIVO = 'dados-status-aneel.json';

// As 27 capitais, na mesma ordem do mapear-capitais. O mapa precisa ter
// uma entrada para cada uma; se faltar alguma, o importador avisa e pula
// aquela capital, sem inventar distribuidora.
const CAPITAIS = [
  ['AC', 'Rio Branco'], ['AL', 'Maceio'], ['AP', 'Macapa'], ['AM', 'Manaus'],
  ['BA', 'Salvador'], ['CE', 'Fortaleza'], ['DF', 'Brasilia'], ['ES', 'Vitoria'],
  ['GO', 'Goiania'], ['MA', 'Sao Luis'], ['MT', 'Cuiaba'], ['MS', 'Campo Grande'],
  ['MG', 'Belo Horizonte'], ['PA', 'Belem'], ['PB', 'Joao Pessoa'], ['PR', 'Curitiba'],
  ['PE', 'Recife'], ['PI', 'Teresina'], ['RJ', 'Rio de Janeiro'], ['RN', 'Natal'],
  ['RS', 'Porto Alegre'], ['RO', 'Porto Velho'], ['RR', 'Boa Vista'],
  ['SC', 'Florianopolis'], ['SP', 'Sao Paulo'], ['SE', 'Aracaju'], ['TO', 'Palmas'],
];

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
const iso = (s) => /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10)
  : /^\d{2}\/\d{2}\/\d{4}/.test(s) ? `${s.slice(6, 10)}-${s.slice(3, 5)}-${s.slice(0, 2)}` : '';
const num = (s) => Number(String(s).replace(/\./g, (m, o, str) => (str.includes(',') ? '' : m)).replace(',', '.'));

const H = { apikey: KEY, 'Content-Type': 'application/json' };
if (KEY.startsWith('eyJ')) H.Authorization = `Bearer ${KEY}`;
async function sb(path, opt = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}

// ---------------------------------------------------------------------------
// 1) Mapa capital -> distribuidora
// ---------------------------------------------------------------------------
function lerMapa(caminho) {
  let bruto;
  try {
    bruto = JSON.parse(readFileSync(caminho, 'utf-8'));
  } catch (e) {
    throw new Error(
      `Não consegui ler o mapa de capitais em "${caminho}". ` +
      `Gere esse arquivo a partir da saída do mapear-capitais, no formato de ` +
      `exemplos/mapa-capitais.exemplo.json, e tente de novo. Erro: ${e.message}`,
    );
  }
  // Aceita dois formatos: objeto por UF { "PE": { capital, distribuidora } }
  // ou lista [ { uf, capital, distribuidora } ].
  const lista = Array.isArray(bruto)
    ? bruto
    : Object.entries(bruto).map(([uf, v]) => ({ uf, ...(typeof v === 'string' ? { distribuidora: v } : v) }));
  const mapa = new Map();
  for (const item of lista) {
    const uf = String(item.uf || '').trim().toUpperCase();
    const distribuidora = String(item.distribuidora || '').trim();
    if (uf && distribuidora) mapa.set(uf, distribuidora);
  }
  const faltando = CAPITAIS.filter(([uf]) => !mapa.has(uf)).map(([uf, nome]) => `${nome}/${uf}`);
  if (faltando.length) {
    console.log(`Aviso: o mapa não tem distribuidora para: ${faltando.join(', ')}. Essas capitais serão puladas.`);
  }
  if (!mapa.size) throw new Error('O mapa de capitais está vazio. Preencha o arquivo antes de rodar.');
  return mapa;
}

// ---------------------------------------------------------------------------
// 2) Download do CSV de tarifas — UMA única vez
// ---------------------------------------------------------------------------
async function baixar(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(240000), // 4 minutos, igual ao testar-aneel
  });
  console.log(`GET ${url}\n  -> HTTP ${r.status} ${r.statusText}; tipo=${r.headers.get('content-type')}; tamanho=${r.headers.get('content-length')}`);
  if (!r.ok) {
    console.log('  corpo (início):', (await r.text()).slice(0, 300));
    throw new Error('Download do CSV da ANEEL falhou (HTTP ' + r.status + ')');
  }
  return Buffer.from(await r.arrayBuffer());
}

function decodificar(buf) {
  let t = new TextDecoder('utf-8').decode(buf);
  if (t.includes('\uFFFD')) { t = new TextDecoder('latin1').decode(buf); console.log('(arquivo lido como latin1)'); }
  return t.replace(/^\uFEFF/, '');
}

// O dicionário de dados da ANEEL (2022) está desatualizado: estes são os
// nomes reais do arquivo, já conferidos no testar-aneel.
const ALIAS = {
  DscBaseTarifaria: 'DscBaseTarifa', DscSubGrupo: 'DscSubgrupo',
  DscUnidadeTerciaria: 'DscUnidade', VlrTUSD: 'VlrTusd', VlrTE: 'VlrTe',
  DscREH: 'DscResolucaoHomologatoria',
};

// Lê o CSV linha por linha, sem guardar todas as linhas na memória de uma
// vez — é isso que evita a lentidão do teste antigo, que guardava tudo.
function lerCSV(texto, aoLer) {
  const prim = texto.slice(0, texto.indexOf('\n'));
  const delim = (prim.match(/;/g) || []).length >= (prim.match(/,/g) || []).length ? ';' : ',';
  let campo = '', linha = [], aspas = false, cab = null;
  const fim = () => {
    linha.push(campo.replace(/\r$/, '')); campo = '';
    if (linha.length > 1 || linha[0] !== '') {
      if (!cab) cab = linha.map((x) => ALIAS[x.trim()] || x.trim());
      else aoLer(Object.fromEntries(cab.map((k, i) => [k, (linha[i] ?? '').trim()])));
    }
    linha = [];
  };
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspas) { if (c === '"') { if (texto[i + 1] === '"') { campo += '"'; i++; } else aspas = false; } else campo += c; }
    else if (c === '"') aspas = true;
    else if (c === delim) { linha.push(campo); campo = ''; }
    else if (c === '\n') fim();
    else campo += c;
  }
  if (campo || linha.length) fim();
  return { delim, cab };
}

// ---------------------------------------------------------------------------
// 3) Filtros: tarifa residencial B1 convencional e, como irmã, a tarifa
//    branca B1 (um posto por produto) — ambas de aplicação, com detalhe
//    "Não se aplica" (anti-SCEE) e vigentes hoje.
//    (mesmo filtro do testar-aneel, que já foi conferido no arquivo real)
// ---------------------------------------------------------------------------
function ehTarifaValida(l) {
  return l.DscSubgrupo === 'B1'
    && norm(l.DscClasse) === 'RESIDENCIAL'
    && norm(l.DscModalidadeTarifaria) === 'CONVENCIONAL'
    && norm(l.DscSubClasse) === 'RESIDENCIAL'
    && /APLICA/.test(norm(l.DscBaseTarifa))
    && norm(l.DscDetalhe) === 'NAO SE APLICA'
    && iso(l.DatInicioVigencia) && iso(l.DatInicioVigencia) <= hoje
    && hoje <= (iso(l.DatFimVigencia) || '9999');
}

// Filtro irmão da tarifa branca B1: mesma base do residencial, modalidade
// Branca, detalhe "Não se aplica" (a linha SCEE da branca também fica fora)
// e um NomPostoTarifario por produto. Devolve o slug do posto ou null.
function slugBranca(l) {
  const slug = POSTOS_BRANCA[norm(l.NomPostoTarifario)];
  if (!slug) return null;
  const valida = l.DscSubgrupo === 'B1'
    && norm(l.DscClasse) === 'RESIDENCIAL'
    && norm(l.DscModalidadeTarifaria) === 'BRANCA'
    && norm(l.DscSubClasse) === 'RESIDENCIAL'
    && /APLICA/.test(norm(l.DscBaseTarifa))
    && norm(l.DscDetalhe) === 'NAO SE APLICA'
    && iso(l.DatInicioVigencia) && iso(l.DatInicioVigencia) <= hoje
    && hoje <= (iso(l.DatFimVigencia) || '9999');
  return valida ? slug : null;
}

// Preço em R$/kWh: TE e TUSD vêm em R$/MWh no arquivo, por isso divide por 1000.
function precoKwh(l) {
  const v = (num(l.VlrTe) + num(l.VlrTusd)) / 1000;
  return Number.isFinite(v) && v > 0 ? Math.round(v * 10000) / 10000 : null;
}

// ---------------------------------------------------------------------------
// 4) Fluxo principal
// ---------------------------------------------------------------------------
console.log(GRAVAR ? 'MODO: GRAVAR' : 'MODO: TESTE (nada será gravado)');
if (!SB || !KEY) throw new Error('Faltam os segredos SUPABASE_URL e SUPABASE_SERVICE_KEY');

const mapa = lerMapa(MAPA_PADRAO);
console.log(`Mapa de capitais: ${mapa.size} capitais com distribuidora.`);

// Baixa o CSV uma única vez (ou usa o arquivo local, para teste).
let buf;
if (process.env.ARQUIVO_LOCAL) {
  buf = readFileSync(process.env.ARQUIVO_LOCAL);
  console.log('Usando arquivo local de teste.');
} else {
  const meta = JSON.parse((await baixar(API)).toString());
  const pk = meta.result;
  console.log(`\nConjunto: ${pk.title}\nÚltima alteração: ${pk.metadata_modified}\nRecursos:`);
  for (const r of pk.resources) console.log(`  - ${r.name} | ${r.format} | modificado ${r.last_modified || r.metadata_modified} | ${r.url}`);
  const csv = pk.resources.find((r) => /csv/i.test(r.format) && /tarifas-homologadas/i.test(r.url + r.name))
    || pk.resources.find((r) => /csv/i.test(r.format));
  if (!csv) throw new Error('Nenhum recurso CSV encontrado no conjunto da ANEEL.');
  console.log('\nBaixando o CSV (uma única vez)...');
  buf = await baixar(csv.url);
}
if (process.env.SALVAR) { writeFileSync(process.env.SALVAR, buf); console.log('Cópia do CSV salva em ' + process.env.SALVAR); }

// Uma única leitura do arquivo: filtra e agrupa por distribuidora.
// Não há nenhum download ou releitura por capital aqui.
const porDistribuidora = new Map();
const porDistribuidoraBranca = new Map(); // chave: sigla|slug do posto
let total = 0;
const { delim, cab } = lerCSV(decodificar(buf), (l) => {
  total++;
  const valor = precoKwh(l);
  if (valor === null) return;
  const sigla = String(l.SigAgente || '').trim();
  if (!sigla) return;
  const item = { valor, inicio: iso(l.DatInicioVigencia), fim: iso(l.DatFimVigencia), detalhe: l.DscDetalhe || '' };
  if (ehTarifaValida(l)) {
    if (!porDistribuidora.has(sigla)) porDistribuidora.set(sigla, []);
    porDistribuidora.get(sigla).push(item);
    return;
  }
  const slug = slugBranca(l);
  if (slug) {
    const chave = `${sigla}|${slug}`;
    if (!porDistribuidoraBranca.has(chave)) porDistribuidoraBranca.set(chave, []);
    porDistribuidoraBranca.get(chave).push(item);
  }
});
console.log(`\nSeparador: "${delim}" | ${total} linhas lidas | ${(buf.length / 1048576).toFixed(1)} MB`);
console.log(`Colunas: ${cab.join(', ')}`);
console.log(`Distribuidoras com tarifa vigente: ${porDistribuidora.size}`);
console.log(`Distribuidoras x posto com tarifa branca vigente: ${porDistribuidoraBranca.size}`);

// Para cada distribuidora, escolhe uma única linha: a de vigência mais
// recente. Se uma distribuidora tiver valores diferentes entre as linhas,
// avisa na tela e usa a mais recente — não faz média e não soma valores.
// PONTO A CONFIRMAR NO TESTE: se aparecerem muitas divergências, vale
// conferir o campo DscDetalhe / NomPostoTarifario antes de gravar.
const precoPorDistribuidora = new Map();
const divergentes = [];
for (const [sigla, linhas] of porDistribuidora) {
  const valores = [...new Set(linhas.map((x) => x.valor))];
  const ordenadas = [...linhas].sort((a, b) => (b.fim || '').localeCompare(a.fim || ''));
  if (valores.length > 1) divergentes.push(`${sigla}: ${valores.join(' / ')} R$/kWh (usada a de fim ${ordenadas[0].fim})`);
  precoPorDistribuidora.set(sigla, ordenadas[0]);
}
if (divergentes.length) {
  console.log(`\nAviso: ${divergentes.length} distribuidoras com mais de um valor diferente:`);
  for (const d of divergentes) console.log('  - ' + d);
}

// Mesmo tratamento para a branca, agrupando por distribuidora x posto:
// uma linha por distribuidora/posto (a de vigência mais recente).
const precoBrancaPorDistribuidora = new Map();
const divergentesBranca = [];
for (const [chave, linhas] of porDistribuidoraBranca) {
  const valores = [...new Set(linhas.map((x) => x.valor))];
  const ordenadas = [...linhas].sort((a, b) => (b.fim || '').localeCompare(a.fim || ''));
  if (valores.length > 1) divergentesBranca.push(`${chave}: ${valores.join(' / ')} R$/kWh (usada a de fim ${ordenadas[0].fim})`);
  precoBrancaPorDistribuidora.set(chave, ordenadas[0]);
}
if (divergentesBranca.length) {
  console.log(`\nAviso: ${divergentesBranca.length} distribuidoras/postos da branca com mais de um valor diferente:`);
  for (const d of divergentesBranca) console.log('  - ' + d);
}

// ---------------------------------------------------------------------------
// 5) Supabase: produto, fonte e locais (município = capital)
// ---------------------------------------------------------------------------
const produtos = {};
for (const p of await sb('products?select=id,slug,unit')) produtos[p.slug] = p;
const TODOS_SLUGS = [PRODUTO_SLUG, ...Object.values(POSTOS_BRANCA)];
const faltamProdutos = TODOS_SLUGS.filter((s) => !produtos[s]);
if (faltamProdutos.length) {
  throw new Error(`Produto(s) não encontrado(s) no catálogo do Supabase: ${faltamProdutos.join(', ')}. Crie o(s) produto(s) antes de rodar.`);
}
const fontes = await sb(`sources?select=id&name=eq.${encodeURIComponent(FONTE_NOME)}&limit=1`);
if (!fontes.length) {
  throw new Error(`Fonte "${FONTE_NOME}" não cadastrada no Supabase (painel admin > Fontes). Crie a fonte antes de rodar.`);
}
const fonteId = fontes[0].id;
const locs = await sb('locations?select=id,level,name,uf');
const mapaLocal = new Map();
let locPaisId = null;
for (const l of locs) {
  if (l.level === 'municipio') mapaLocal.set(`${norm(l.name)}|${String(l.uf).trim().toUpperCase()}`, l.id);
  if (l.level === 'pais') locPaisId = l.id;
}

// ---------------------------------------------------------------------------
// 6) Monta os registros: um por capital (residencial + branca) e, para
//    a branca, a média nacional (pais) de cada posto
// ---------------------------------------------------------------------------
const registros = [];
const semTarifa = [];
const semLocal = [];
for (const [uf, capital] of CAPITAIS) {
  const sigla = mapa.get(uf);
  if (!sigla) continue; // já avisado na leitura do mapa
  const tarifa = precoPorDistribuidora.get(sigla);
  if (!tarifa) { semTarifa.push(`${capital}/${uf} (distribuidora ${sigla} sem tarifa vigente)`); continue; }
  const locId = mapaLocal.get(`${norm(capital)}|${uf}`);
  if (!locId) { semLocal.push(`${capital}/${uf}`); continue; }
  registros.push({
    product_id: produtos[PRODUTO_SLUG].id,
    source_id: fonteId,
    location_id: locId,
    price_type: 'calculado',
    value: tarifa.valor,
    unit: 'R$/' + produtos[PRODUTO_SLUG].unit,
    collected_at: tarifa.fim || hoje,
    is_demo: false,
    period_start: tarifa.inicio || hoje,
    sample_size: null,
    min_value: null,
    max_value: null,
  });
}
// Tarifa branca: um registro por capital em cada posto (mesma leitura do
// CSV, agrupada por distribuidora x posto) + a média nacional (pais) de
// cada posto, média simples das capitais com tarifa — como nos SQLs da
// branca (aneel-branca-janeiro-dezembro-parte1..12.sql).
const valoresBrancaPorSlug = new Map(); // slug -> [valores das capitais]
for (const [uf, capital] of CAPITAIS) {
  const sigla = mapa.get(uf);
  if (!sigla) continue;
  const locId = mapaLocal.get(`${norm(capital)}|${uf}`);
  if (!locId) { semLocal.push(`${capital}/${uf} (branca)`); continue; }
  for (const slug of Object.values(POSTOS_BRANCA)) {
    const tarifa = precoBrancaPorDistribuidora.get(`${sigla}|${slug}`);
    if (!tarifa) continue;
    registros.push({
      product_id: produtos[slug].id,
      source_id: fonteId,
      location_id: locId,
      price_type: 'calculado',
      value: tarifa.valor,
      unit: 'R$/' + produtos[slug].unit,
      collected_at: tarifa.fim || hoje,
      is_demo: false,
      period_start: tarifa.inicio || hoje,
      sample_size: null,
      min_value: null,
      max_value: null,
    });
    if (!valoresBrancaPorSlug.has(slug)) valoresBrancaPorSlug.set(slug, []);
    valoresBrancaPorSlug.get(slug).push(tarifa.valor);
  }
}
for (const [slug, valores] of valoresBrancaPorSlug) {
  if (!locPaisId || !valores.length) continue;
  const media = Math.round((valores.reduce((a, v) => a + v, 0) / valores.length) * 1e5) / 1e5;
  registros.push({
    product_id: produtos[slug].id,
    source_id: fonteId,
    location_id: locPaisId,
    price_type: 'calculado',
    value: media,
    unit: 'R$/' + produtos[slug].unit,
    collected_at: hoje,
    is_demo: false,
    period_start: hoje,
    sample_size: null,
    min_value: null,
    max_value: null,
  });
}
console.log(`\nRegistros montados: ${registros.length} (residencial: 1 por capital; branca: 1 por capital x posto + 3 médias nacionais)`);
if (semTarifa.length) console.log('Capitais sem tarifa vigente: ' + semTarifa.join('; '));
if (semLocal.length) console.log('Capitais sem local "municipio" no Supabase: ' + semLocal.join('; '));
console.log('Exemplos:', JSON.stringify(registros.slice(0, 3)));
if (!registros.length) throw new Error('Nada para gravar. Confira o mapa de capitais e o filtro de tarifa vigente.');

// ---------------------------------------------------------------------------
// 7) Grava (só se GRAVAR=sim), registra o log e atualiza o status
// ---------------------------------------------------------------------------
if (GRAVAR) {
  for (let i = 0; i < registros.length; i += 500) {
    await sb('price_records?on_conflict=product_id,source_id,location_id,price_type,collected_at', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(registros.slice(i, i + 500)),
    });
  }
  console.log('Gravado com sucesso:', registros.length);
  try {
    await sb('import_logs', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        source_id: fonteId, rows_read: total, rows_saved: registros.length,
        status: 'ok', message: `ANEEL ${hoje} — ${registros.length} registros (residencial + branca)`,
      }),
    });
  } catch (e) { console.log('Aviso: não consegui registrar em import_logs:', e.message); }
  writeFileSync(STATUS_ARQUIVO, JSON.stringify({
    ultima_atualizacao: hoje,
    capitais: registros.length,
    distribuidoras: precoPorDistribuidora.size,
    divergentes: divergentes.length,
  }, null, 2) + '\n');
  console.log(`Status atualizado em ${STATUS_ARQUIVO}`);
} else {
  console.log('\nMODO TESTE: nada foi gravado. Para gravar, rode de novo com GRAVAR=sim.');
}
