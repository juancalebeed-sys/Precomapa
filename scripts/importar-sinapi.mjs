import * as XLSX from 'xlsx';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Importa precos de insumos do SINAPI (Caixa/IBGE) para o Supabase.
// Le a aba ISD (insumos, 27 UF) do pacote mensal SINAPI-AAAA-MM-formato-xlsx.zip.
const BASE = 'https://www.caixa.gov.br/Downloads/sinapi-relatorios-mensais/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REF = 'https://www.caixa.gov.br/';
const HEAD = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/zip,application/octet-stream,*/*;q=0.8',
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
  'Referer': REF,
};
const GRAVAR = process.env.GRAVAR === 'sim';
const FORCAR = process.env.FORCAR === 'sim';
const ZIPS = process.env.ZIPS_LOCAIS || '';     // pasta com ZIPs ja baixados (teste sem internet)
const SAIDA_SQL = process.env.SAIDA_SQL || '';  // se definido, grava um arquivo .sql com os precos
const SQL_MAX = Number(process.env.SQL_MAX || 6500); // tamanho maximo (bytes) de cada arquivo .sql
const MIN_UF = Number(process.env.MIN_UF || 10); // minimo de UF para calcular a media nacional
const SB = (() => { try { return new URL(process.env.SUPABASE_URL || '').origin; } catch { return ''; } })();
const KEY = process.env.SUPABASE_SERVICE_KEY || '';

// Insumos acompanhados. A descricao e a unidade sao conferidas no arquivo: se o SINAPI
// mudar o codigo de lugar, o importador para em vez de gravar preco errado.
const INSUMOS = [
  { codigo: 1379, slug: 'cimento-cp2-32', desc: 'CIMENTO PORTLAND COMPOSTO CP II 32', unid: 'KG' },
  { codigo: 370, slug: 'areia-media', desc: 'AREIA MEDIA', unid: 'M3' },
  { codigo: 4721, slug: 'pedra-britada-1', desc: 'PEDRA BRITADA N. 1', unid: 'M3' },
  { codigo: 43055, slug: 'aco-ca50-vergalhao', desc: 'ACO CA 50, 12,5 MM OU 16,0 MM, VERGALHAO', unid: 'KG' },
  { codigo: 1106, slug: 'cal-hidratada-ch1', desc: 'CAL HIDRATADA CH I PARA ARGAMASSAS', unid: 'KG' },
  { codigo: 366, slug: 'areia-fina', desc: 'AREIA FINA POSTO JAZIDA/FORNECEDOR (RETIRADO NA JAZIDA, SEM TRANSPORTE)', unid: 'M3' },
  { codigo: 367, slug: 'areia-grossa', desc: 'AREIA GROSSA POSTO JAZIDA/FORNECEDOR (RETIRADO NA JAZIDA, SEM TRANSPORTE)', unid: 'M3' },
  { codigo: 4718, slug: 'pedra-britada-2', desc: 'PEDRA BRITADA N. 2 (19 A 38 MM) POSTO PEDREIRA/FORNECEDOR, SEM FRETE', unid: 'M3' },
  { codigo: 7271, slug: 'bloco-ceramico-8-furos', desc: 'BLOCO CERAMICO / TIJOLO VAZADO PARA ALVENARIA DE VEDACAO, 8 FUROS NA HORIZONTAL DE 9 X 19 X 19 CM (L X A X C)', unid: 'UN' },
  { codigo: 1381, slug: 'argamassa-colante-ac1', desc: 'ARGAMASSA COLANTE AC I PARA CERAMICAS', unid: 'KG' },
  { codigo: 43626, slug: 'massa-corrida-interna', desc: 'MASSA CORRIDA PARA SUPERFICIES DE AMBIENTES INTERNOS', unid: 'KG' },
  { codigo: 7356, slug: 'tinta-latex-acrilica-premium', desc: 'TINTA LATEX ACRILICA PREMIUM, COR BRANCO FOSCO', unid: 'L' },
  { codigo: 9836, slug: 'tubo-pvc-esgoto-100', desc: 'TUBO PVC SERIE NORMAL, DN 100 MM, PARA ESGOTO PREDIAL (NBR 5688)', unid: 'M' },
  { codigo: 9868, slug: 'tubo-pvc-soldavel-25', desc: 'TUBO PVC, SOLDAVEL, DE 25 MM, AGUA FRIA (NBR 5648)', unid: 'M' },
  { codigo: 34636, slug: 'caixa-dagua-1000l', desc: 'CAIXA D\'AGUA / RESERVATORIO EM POLIETILENO, 1000 LITROS, COM TAMPA', unid: 'UN' },
  { codigo: 10420, slug: 'bacia-sanitaria-convencional', desc: 'BACIA SANITARIA (VASO) CONVENCIONAL, DE LOUCA BRANCA, SIFAO APARENTE, SAIDA VERTICAL (SEM ASSENTO)', unid: 'UN' },
];

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
const num = (v) => {
  if (v === null || v === '' || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

const H = { apikey: KEY, 'Content-Type': 'application/json' };
if (KEY.startsWith('eyJ')) H.Authorization = `Bearer ${KEY}`;
async function sb(path, opt = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}

function ultimosMeses(n) {
  const d = new Date();
  let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  const out = [];
  for (let i = 0; i < n; i++) { m--; if (m === 0) { m = 12; y--; } out.push(`${y}-${String(m).padStart(2, '0')}`); }
  return out;
}

async function baixar(mes) {
  if (ZIPS) {
    const f = join(ZIPS, `SINAPI-${mes}-formato-xlsx.zip`);
    return existsSync(f) ? readFileSync(f) : null;
  }
  const url = `${BASE}SINAPI-${mes}-formato-xlsx.zip`;
  const r = await fetch(url, { headers: HEAD });
  if (r.status === 404) return null;
  if (r.ok) return Buffer.from(await r.arrayBuffer());
  // Diagnostico: mostra quem esta bloqueando (cabecalho server e inicio da resposta)
  const corpo = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
  console.log(`  fetch: HTTP ${r.status}, server=${r.headers.get('server')}, resposta="${corpo}"`);
  console.log('  Tentando de novo com curl (HTTP/1.1)...');
  const c = baixarComCurl(url);
  if (c.status === 404) return null;
  if (c.status !== 200 || !c.buf) throw new Error(`Download falhou: fetch ${r.status}, curl ${c.status}`);
  return c.buf;
}

// Plano B: o curl tem outra "impressao digital" TLS/HTTP que o fetch do Node; alguns firewalls so aceitam essa.
function baixarComCurl(url) {
  const dir = mkdtempSync(join(tmpdir(), 'dl-'));
  const f = join(dir, 'arquivo');
  try {
    let code = '000';
    try {
      code = execFileSync('curl', ['-sS', '-L', '--http1.1', '--max-time', '120',
        '-A', UA, '-H', 'Accept-Language: pt-BR,pt;q=0.9,en;q=0.8', '-e', REF,
        '-o', f, '-w', '%{http_code}', url], { encoding: 'utf8' }).trim();
    } catch (e) { console.log('  curl erro:', String(e.message).split('\n')[0]); }
    return { status: Number(code), buf: existsSync(f) ? readFileSync(f) : null };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function extrairReferencia(zip) {
  const dir = mkdtempSync(join(tmpdir(), 'sinapi-'));
  try {
    const z = join(dir, 'pacote.zip');
    writeFileSync(z, zip);
    return execFileSync('unzip', ['-p', z, 'SINAPI_Refer*.xlsx'], { maxBuffer: 256 * 1024 * 1024 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function lerMes(buf, mes) {
  const wb = XLSX.read(buf, { type: 'buffer', sheets: ['ISD'] });
  const ws = wb.Sheets['ISD'];
  if (!ws) throw new Error('Aba ISD nao encontrada');
  const L = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
  const ref = String(L[2]?.[1] ?? '').match(/^(\d{2})\/(\d{4})$/);
  if (!ref || `${ref[2]}-${ref[1]}` !== mes) throw new Error(`Mes de referencia no arquivo (${L[2]?.[1]}) diferente de ${mes}`);
  const h = L.findIndex((l) => norm(l[1]) === 'CODIGO DO INSUMO');
  if (h < 0) throw new Error('Cabecalho (Codigo do Insumo) nao encontrado');
  const ufCols = [];
  L[h].forEach((c, i) => { if (i >= 5 && /^[A-Z]{2}$/.test(String(c ?? '').trim())) ufCols.push([i, String(c).trim()]); });
  if (ufCols.length !== 27) throw new Error(`Esperava 27 UF no cabecalho e encontrei ${ufCols.length}`);
  const corpo = L.slice(h + 1);
  return INSUMOS.map((ins) => {
    const l = corpo.find((r) => Number(r[1]) === ins.codigo);
    if (!l) throw new Error(`Insumo ${ins.codigo} nao encontrado`);
    if (!norm(l[2]).startsWith(ins.desc) || norm(l[3]) !== ins.unid) {
      throw new Error(`Insumo ${ins.codigo} mudou: "${l[2]}" (${l[3]}). Esperado: ${ins.desc} (${ins.unid})`);
    }
    const ufs = {};
    for (const [i, uf] of ufCols) { const v = num(l[i]); if (v && v > 0) ufs[uf] = v; }
    return { ...ins, origem: String(l[4] ?? '').trim(), ufs };
  });
}

// Linhas neutras: estado = preco mediano da UF; pais = media simples das UF com preco.
function montar(mes, itens) {
  const data = `${mes}-01`, out = [];
  for (const it of itens) {
    const e = Object.entries(it.ufs);
    for (const [uf, v] of e) out.push({ slug: it.slug, nivel: 'estado', uf, tipo: 'referencia', valor: v, data });
    if (e.length >= MIN_UF) {
      const media = e.reduce((a, [, v]) => a + v, 0) / e.length;
      out.push({ slug: it.slug, nivel: 'pais', uf: '', tipo: 'calculado', valor: Math.round(media * 1e4) / 1e4, data });
    } else console.log(`  Aviso: ${it.slug} so tem ${e.length} UF; media nacional nao calculada`);
  }
  return out;
}

// Um arquivo .sql cobre um unico mes (todas as linhas tem a mesma data).
function gerarSQL(linhas, parte, total) {
  const mes = linhas[0].data;
  const slugs = [...new Set(linhas.map((r) => r.slug))];
  const v = linhas.map((r) => `  ('${r.slug}','${r.nivel}','${r.uf}',${r.valor})`).join(',\n');
  return `-- SINAPI ${mes.slice(0, 7)}, parte ${parte} de ${total}. Limpe o editor antes de colar.
insert into public.price_records
  (product_id, source_id, location_id, price_type, value, unit, collected_at, is_demo, period_start)
select p.id, s.id, l.id, case when v.nivel = 'pais' then 'calculado' else 'referencia' end, v.valor, 'R$/' || p.unit, date '${mes}', false, date '${mes}'
from (values
${v}
) as v(slug, nivel, uf, valor)
join public.products p on p.slug = v.slug
join public.sources s on s.name = 'SINAPI'
join public.locations l on l.level = v.nivel and (v.nivel = 'pais' or trim(l.uf) = v.uf)
on conflict (product_id, source_id, location_id, price_type, collected_at)
do update set value = excluded.value, unit = excluded.unit;

-- Conferencia: esperado 28 linhas por produto neste mes.
select p.slug, count(*) as linhas from public.price_records r join public.products p on p.id = r.product_id join public.sources s on s.id = r.source_id where s.name = 'SINAPI' and r.collected_at = date '${mes}' and p.slug in (${slugs.map((x) => `'${x}'`).join(',')}) group by p.slug order by p.slug;
`;
}

// Divide as linhas de um mes em partes que cabem em SQL_MAX bytes (insumo por insumo).
function dividir(linhas) {
  const slugs = [...new Set(linhas.map((r) => r.slug))];
  const partes = []; let atual = [];
  for (const sl of slugs) {
    const tent = [...atual, sl];
    const tam = Buffer.byteLength(gerarSQL(linhas.filter((r) => tent.includes(r.slug)), 1, 1));
    if (atual.length && tam > SQL_MAX) { partes.push(atual); atual = [sl]; } else atual = tent;
  }
  if (atual.length) partes.push(atual);
  return partes.map((p) => linhas.filter((r) => p.includes(r.slug)));
}

console.log(GRAVAR ? 'MODO: GRAVAR' : 'MODO: TESTE (nada sera gravado)');
const OFFLINE = Boolean(ZIPS);
if (!OFFLINE && (!SB || !KEY)) throw new Error('Faltam os segredos SUPABASE_URL e SUPABASE_SERVICE_KEY');

const pedidos = (process.env.MESES || '').split(',').map((s) => s.trim()).filter(Boolean);
for (const m of pedidos) if (!/^\d{4}-\d{2}$/.test(m)) throw new Error(`Mes invalido: "${m}" (use AAAA-MM)`);
const meses = pedidos.length ? pedidos : ultimosMeses(3);
console.log('Meses:', meses.join(', '));

let SID = null, locPais = null;
const produtos = {}, locEstado = {};
if (!OFFLINE) {
  const s = await sb('sources?select=id&name=eq.SINAPI&limit=1');
  if (!s.length) throw new Error('Fonte "SINAPI" nao cadastrada (painel admin > Fontes)');
  SID = s[0].id;
  for (const p of await sb('products?select=id,slug,unit')) produtos[p.slug] = p;
  for (const l of await sb('locations?select=id,level,uf')) {
    if (l.level === 'estado') locEstado[String(l.uf).trim()] = l.id;
    if (l.level === 'pais') locPais = l.id;
  }
  if (!locPais) throw new Error('Local de nivel "pais" nao encontrado');
  const faltam = INSUMOS.filter((i) => !produtos[i.slug]).map((i) => i.slug);
  if (faltam.length) throw new Error('Produtos nao cadastrados no Catalogo: ' + faltam.join(', '));
}

const todas = [], falhas = [];
for (const mes of meses) {
  try {
    console.log(`\n== ${mes}`);
    if (!OFFLINE && !FORCAR) {
      const j = await sb(`price_records?select=id&source_id=eq.${SID}&collected_at=eq.${mes}-01&limit=1`);
      if (j.length) { console.log('Ja importado, pulando.'); continue; }
    }
    const zip = await baixar(mes);
    if (!zip) { console.log('Ainda nao publicado (ou arquivo ausente).'); continue; }
    if (zip.subarray(0, 2).toString() !== 'PK') throw new Error('A resposta nao e um ZIP (possivel bloqueio do site)');
    const itens = lerMes(extrairReferencia(zip), mes);
    for (const it of itens) {
      const v = Object.values(it.ufs);
      console.log(`  ${it.slug}: ${v.length} UF, origem ${it.origem}, min ${Math.min(...v)}, max ${Math.max(...v)}`);
    }
    const linhas = montar(mes, itens);
    todas.push(...linhas);
    console.log(`  a gravar: ${linhas.length} linhas`);
    if (GRAVAR && !OFFLINE) {
      const regs = linhas.map((r) => ({
        product_id: produtos[r.slug].id, source_id: SID,
        location_id: r.nivel === 'pais' ? locPais : locEstado[r.uf],
        price_type: r.tipo, value: r.valor, unit: 'R$/' + produtos[r.slug].unit,
        collected_at: r.data, is_demo: false, period_start: r.data,
        sample_size: null, min_value: null, max_value: null,
      })).filter((r) => r.location_id);
      for (let i = 0; i < regs.length; i += 500) {
        await sb('price_records?on_conflict=product_id,source_id,location_id,price_type,collected_at', {
          method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(regs.slice(i, i + 500)),
        });
      }
      console.log('  gravado com sucesso:', regs.length);
      try {
        await sb('import_logs', { method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ source_id: SID, rows_read: linhas.length, rows_saved: regs.length, status: 'ok', message: 'SINAPI ' + mes }) });
      } catch (e) { console.log('  Aviso: nao consegui registrar em import_logs:', e.message); }
    }
  } catch (e) { console.log(`  ERRO: ${e.message}`); falhas.push(mes); }
}

if (SAIDA_SQL) {
  const base = SAIDA_SQL.replace(/\.sql$/, '');
  const porMes = {};
  for (const r of todas) (porMes[r.data] ||= []).push(r);
  const datas = Object.keys(porMes).sort();
  console.log('');
  for (const d of datas) {
    const partes = dividir(porMes[d]);
    partes.forEach((p, i) => {
      const f = `${base}${datas.length > 1 ? '-' + d.slice(0, 7) : ''}-${i + 1}.sql`;
      const txt = gerarSQL(p, i + 1, partes.length);
      writeFileSync(f, txt);
      console.log(`SQL gerado: ${f} (${Buffer.byteLength(txt)} bytes, ${p.length} linhas, ${new Set(p.map((r) => r.slug)).size} insumos)`);
    });
  }
}
if (falhas.length) { console.log('\nMeses com erro:', falhas.join(', ')); process.exitCode = 1; }
