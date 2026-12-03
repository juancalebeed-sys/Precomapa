import * as XLSX from 'xlsx';
import { writeFileSync } from 'node:fs';

const PAGES = [
  process.env.ANP_PAGE,
  'https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia/arquivos-precos/levantamento-de-precos-de-combustiveis-ultimas-semanas-pesquisadas',
  'https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia/precos/precos-revenda-e-de-distribuicao-combustiveis/levantamento-de-precos-de-combustiveis-ultimas-semanas-pesquisadas',
  'https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia/precos/levantamento-de-precos-de-combustiveis-ultimas-semanas-pesquisadas',
].filter(Boolean);
const BASES_ARQ = [
  'https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia/arquivos-precos/arquivos-lpc/',
  'https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia/precos/arquivos-lpc/',
];
const UAS = [
  'Mozilla/5.0 (compatible; PrecoMapaBot/1.0; +https://precomapa.vercel.app)',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
];
const HEAD = { 'User-Agent': UAS[0] };
const GRAVAR = process.env.GRAVAR === 'sim';
const SB = (() => { try { return new URL(process.env.SUPABASE_URL || '').origin; } catch { return ''; } })();
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const SOURCE_ID = 1;
const QTD = Number(process.env.ULTIMAS || 2);

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
const iso = (v) => {
  if (typeof v === 'number') return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 864e5).toISOString().slice(0, 10);
  const s = String(v ?? '');
  const a = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (a) return a[0];
  const b = s.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return b ? `${b[3]}-${b[2]}-${b[1]}` : null;
};
const num = (v) => {
  if (v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d, sep) => `${d.getUTCFullYear()}${sep}${pad(d.getUTCMonth() + 1)}${sep}${pad(d.getUTCDate())}`;

const H = { apikey: KEY, 'Content-Type': 'application/json' };
if (KEY.startsWith('eyJ')) H.Authorization = `Bearer ${KEY}`;
async function sb(path, opt = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}

const PROD = {
  'GASOLINA COMUM': 'gasolina-comum', 'GASOLINA ADITIVADA': 'gasolina-aditivada',
  'ETANOL HIDRATADO': 'etanol-hidratado', 'GLP': 'glp-13kg', 'GNV': 'gnv',
  'OLEO DIESEL': 'oleo-diesel', 'OLEO DIESEL S10': 'oleo-diesel-s10',
};

console.log(GRAVAR ? 'MODO: GRAVAR' : 'MODO: TESTE (nada sera gravado)');
if (!SB || !KEY) throw new Error('Faltam os segredos SUPABASE_URL e SUPABASE_SERVICE_KEY');

const produtos = {};
for (const p of await sb('products?select=id,slug,unit')) produtos[p.slug] = p;
const locs = await sb('locations?select=id,level,name,uf');
const mapa = {}, estUF = {};
for (const l of locs) {
  if (l.level === 'estado') { mapa['estado|' + norm(l.name)] = l.id; estUF[norm(l.name)] = String(l.uf).trim(); }
  if (l.level === 'regiao') mapa['regiao|' + norm(l.name)] = l.id;
  if (l.level === 'pais') mapa['pais|BRASIL'] = l.id;
}
for (const l of locs) {
  if (l.level === 'municipio') mapa['municipio|' + norm(l.name) + '|' + String(l.uf).trim()] = l.id;
}

// ---- 1) Procura os arquivos na pagina da ANP (ate 4 tentativas, alternando o User-Agent) ----
function filtrar(links) {
  return links
    .map((u) => {
      const m = u.match(/resumo_semanal_lpc_\d{4}[-_]\d{2}[-_]\d{2}[-_](\d{4})[-_](\d{2})[-_](\d{2})\.xlsx/i);
      return m ? { u, fim: `${m[1]}-${m[2]}-${m[3]}` } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.fim.localeCompare(a.fim))
    .slice(0, QTD);
}

async function listarPelaPagina() {
  for (let t = 0; t < 2; t++) {
    for (const page of PAGES) {
      const nome = page.split('/').slice(-2).join('/');
      try {
        const r = await fetch(page, { headers: { 'User-Agent': UAS[t % 2], 'Accept-Language': 'pt-BR,pt;q=0.9' } });
        const html = await r.text();
        const links = [...new Set([...html.matchAll(/href=["']([^"']+?\.xlsx[^"']*)["']/gi)].map((m) => new URL(m[1], page).href))];
        const achados = filtrar(links);
        console.log(`Pagina ${nome}, tentativa ${t + 1}: HTTP ${r.status}, ${html.length} bytes, ${links.length} links .xlsx, ${achados.length} resumo_semanal`);
        if (achados.length) return achados;
        if (links.length) console.log('  Links .xlsx vistos:', links.slice(0, 6).map((u) => u.split('/').pop()).join(' | '));
        else if (r.status !== 404) console.log('  Inicio da resposta:', html.replace(/\s+/g, ' ').slice(0, 200));
      } catch (e) {
        console.log(`Pagina ${nome}, tentativa ${t + 1}: erro ${e.message}`);
      }
    }
    await sleep(5000);
  }
  return [];
}

// ---- 2) Plano B: monta o endereco pela data (semanas de domingo a sabado) ----
async function listarPorData() {
  const h = new Date();
  const sab = new Date(Date.UTC(h.getUTCFullYear(), h.getUTCMonth(), h.getUTCDate()));
  sab.setUTCDate(sab.getUTCDate() - ((sab.getUTCDay() + 1) % 7));
  const achados = [];
  for (let w = 0; w < 5 && achados.length < QTD; w++) {
    const fim = new Date(sab.getTime() - w * 7 * 864e5);
    const ini = new Date(fim.getTime() - 6 * 864e5);
    const nomes = [`${ymd(ini, '_')}-${ymd(fim, '_')}`, `${ymd(ini, '_')}_${ymd(fim, '-')}`, `${ymd(ini, '-')}_${ymd(fim, '-')}`];
    const anos = [...new Set([fim.getUTCFullYear(), ini.getUTCFullYear()])];
    let ok = false;
    for (const base of BASES_ARQ) for (const ano of anos) {
      for (const nome of nomes) {
        if (ok) break;
        const u = `${base}${ano}/resumo_semanal_lpc_${nome}.xlsx`;
        try {
          const r = await fetch(u, { headers: HEAD });
          if (!r.ok) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 1000 && buf.slice(0, 2).toString() === 'PK') {
            achados.push({ u, fim: ymd(fim, '-'), buf });
            console.log('  Encontrado pelo endereco montado:', u.split('/').pop());
            ok = true;
          }
        } catch { /* tenta a proxima variacao */ }
      }
    }
  }
  return achados;
}

let arquivos = await listarPelaPagina();
if (!arquivos.length) {
  console.log('\nA pagina nao trouxe planilhas. Tentando enderecos montados pela data...');
  arquivos = await listarPorData();
}
if (!arquivos.length) throw new Error('Nenhuma planilha resumo_semanal encontrada (veja as linhas "Pagina, tentativa" acima)');

const registros = new Map();
const semfim = new Set();
const naoCasou = new Set();
let lidas = 0, ultimaSemana = '';

for (const arq of arquivos) {
  console.log('\nArquivo:', arq.u);
  let dados = arq.buf;
  if (!dados) {
    const f = await fetch(arq.u, { headers: HEAD });
    if (!f.ok) throw new Error('Download falhou: ' + f.status);
    dados = Buffer.from(await f.arrayBuffer());
  }
  const wb = XLSX.read(dados, { type: 'buffer' });

  for (const nome of wb.SheetNames) {
    const n = norm(nome);
    const tipo = n.includes('CAPITAIS') ? 'municipio' : n.includes('ESTADOS') ? 'estado'
      : n.includes('REGIOES') ? 'regiao' : n.includes('BRASIL') ? 'pais' : null;
    if (!tipo) { console.log(`Aba ignorada: ${nome}`); continue; }

    const linhas = XLSX.utils.sheet_to_json(wb.Sheets[nome], { header: 1, raw: true, defval: null });
    const h = linhas.findIndex((l) => norm(l[0]) === 'DATA INICIAL');
    if (h < 0) throw new Error(`Cabecalho nao encontrado na aba ${nome}`);
    const cols = linhas[h].map(norm);
    const c = (p) => cols.findIndex((x) => x.startsWith(p));
    const ix = { ini: c('DATA INICIAL'), fim: c('DATA FINAL'), reg: c('REGIAO'), est: c('ESTADO'),
      mun: c('MUNICIPIO'), prod: c('PRODUTO'), n: c('NUMERO DE POSTOS'),
      med: c('PRECO MEDIO REVENDA'), min: c('PRECO MINIMO REVENDA'), max: c('PRECO MAXIMO REVENDA') };
    const exige = { pais: [], regiao: ['reg'], estado: ['est'], municipio: ['est', 'mun'] }[tipo]
      .concat(['ini', 'fim', 'prod', 'med']);
    for (const k of exige) {
      if (ix[k] < 0) throw new Error(`Aba ${nome}: coluna "${k}" nao encontrada. Cabecalho: ${cols.join(' | ')}`);
    }

    let ok = 0, total = 0;
    for (const l of linhas.slice(h + 1)) {
      if (l[ix.prod] == null) continue;
      total++; lidas++;
      const slug = PROD[norm(l[ix.prod])];
      if (!slug || !produtos[slug]) { semfim.add(String(l[ix.prod])); continue; }
      let locId;
      if (tipo === 'pais') locId = mapa['pais|BRASIL'];
      else if (tipo === 'regiao') locId = mapa['regiao|' + norm(l[ix.reg])];
      else if (tipo === 'estado') locId = mapa['estado|' + norm(l[ix.est])];
      else locId = mapa['municipio|' + norm(l[ix.mun]) + '|' + estUF[norm(l[ix.est])]];
      if (!locId) { naoCasou.add(`${tipo}:${l[ix.mun] ?? l[ix.est] ?? l[ix.reg] ?? 'Brasil'}`); continue; }

      const valor = num(l[ix.med]);
      const ini = iso(l[ix.ini]), fim = iso(l[ix.fim]);
      if (!valor || valor <= 0 || !ini || !fim) continue;
      const reg = {
        product_id: produtos[slug].id, source_id: SOURCE_ID, location_id: locId,
        price_type: 'calculado', value: valor, unit: 'R$/' + produtos[slug].unit,
        collected_at: fim, is_demo: false, period_start: ini,
        sample_size: ix.n >= 0 && num(l[ix.n]) != null ? Math.round(num(l[ix.n])) : null,
        min_value: ix.min >= 0 ? num(l[ix.min]) : null,
        max_value: ix.max >= 0 ? num(l[ix.max]) : null,
      };
      registros.set([reg.product_id, reg.location_id, reg.collected_at].join('|'), reg);
      ok++;
      if (fim > ultimaSemana) ultimaSemana = fim;
    }
    console.log(`Aba ${nome} (${tipo}): ${total} linhas, ${ok} aproveitadas`);
  }
}

const lista = [...registros.values()];
console.log(`\nTotal lido: ${lidas} | a gravar: ${lista.length} | ultima semana: ${ultimaSemana}`);
if (semfim.size) console.log('Produtos nao reconhecidos:', [...semfim].join(', '));
if (naoCasou.size) console.log(`Locais sem correspondencia (${naoCasou.size}):`, [...naoCasou].slice(0, 20).join(', '));
console.log('Exemplos:', JSON.stringify(lista.slice(0, 3)));

if (GRAVAR) {
  if (!lista.length) throw new Error('Nada para gravar');
  for (let i = 0; i < lista.length; i += 500) {
    await sb('price_records?on_conflict=product_id,source_id,location_id,price_type,collected_at', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(lista.slice(i, i + 500)),
    });
  }
  console.log('Gravado com sucesso:', lista.length);
  try {
    await sb('import_logs', { method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ source_id: SOURCE_ID, rows_read: lidas, rows_saved: lista.length, status: 'ok',
        message: 'Semana ate ' + ultimaSemana }) });
  } catch (e) { console.log('Aviso: nao consegui registrar em import_logs:', e.message); }
  writeFileSync('dados-status.json', JSON.stringify({ ultima_semana: ultimaSemana }) + '\n');
               }
