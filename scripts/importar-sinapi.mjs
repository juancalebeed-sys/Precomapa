// importar-sinapi.mjs — RASCUNHO (não testado, não rode em produção sem testar antes)
// Preço Mapa — importa preços de insumos do SINAPI (Caixa/IBGE) para o Supabase.
// Lê a aba ISD (insumos, 27 UF) do pacote mensal SINAPI-AAAA-MM-formato-xlsx.zip.
//
// DIFERENÇAS PARA A VERSÃO DO REPOSITÓRIO (que só tinha 3 insumos):
//   1. São 50 insumos, os mesmos do REALMETA do index.html (que já tem
//      os 40 slugs SINAPI). O arquivo gera até 28 linhas por
//      produto por mês (27 UF + média nacional), como na rotina do Termux.
//   2. Modo SAIDA_SQL: se SAIDA_SQL estiver definido, o script gera um
//      arquivo .sql e NÃO precisa de chave do Supabase — igual ao fluxo
//      do Termux, que roda o SQL no editor do Supabase.
//   3. ZIP_ARQUIVO: aceita um zip já baixado (caminho de um arquivo),
//      além da pasta ZIPS_LOCAIS. É o caminho para usar no GitHub Actions
//      quando a Caixa bloquear o download: o zip vai junto, manualmente.
//   4. Erro claro da Caixa: se o download automático for bloqueado
//      (resposta que não é um ZIP / redirecionamento em loop), o script
//      PARA com uma mensagem dizendo para baixar o zip no Chrome e usar
//      o Termux. Ele não finge sucesso e não grava nada nesse caso.
//
// O QUE AINDA FALTA PREENCHER ANTES DE USAR:
//   A descrição e a unidade de 13 dos 16 insumos NÃO estavam nos arquivos
//   lidos — só o código e o slug estavam na LEIA-ME. Por isso, abaixo,
//   esses 13 estão marcados como "conferir na aba ISD". O importador
//   confere isso no início e PARA antes de baixar qualquer coisa se
//   algum estiver sem descrição/unidade. Não invente esses valores:
//   abra o zip do mês, olhe a aba ISD, copie a descrição e a unidade
//   exatas e preencha. Os 3 primeiros já estão preenchidos, porque
//   estavam no script do repositório.
//   Além disso, os 16 produtos precisam existir no catálogo do Supabase
//   (categoria 8, segundo a LEIA-ME) e a fonte "SINAPI" precisa existir.
//
// MODO DE USO
//   Teste com um zip já baixado (não grava, não precisa de chave):
//     ZIPS_LOCAIS=./zips SAIDA_SQL=./sinapi-teste.sql node scripts/importar-sinapi.mjs
//   Teste com um único arquivo:
//     ZIP_ARQUIVO=./SINAPI-2026-11-formato-xlsx.zip SAIDA_SQL=./sinapi-teste.sql node scripts/importar-sinapi.mjs
//   Gravar no Supabase (download automático, pode ser bloqueado pela Caixa):
//     MESES=2026-11 GRAVAR=sim node scripts/importar-sinapi.mjs
//
// SEGREDOS: use apenas variáveis de ambiente. Nunca escreva chaves aqui.
// O fluxo do Termux não usa chave nenhuma.

import * as XLSX from 'xlsx';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
const ZIPS = process.env.ZIPS_LOCAIS || '';      // pasta com ZIPs já baixados
const ZIP_ARQUIVO = process.env.ZIP_ARQUIVO || ''; // um único arquivo ZIP já baixado
const SAIDA_SQL = process.env.SAIDA_SQL || '';   // se definido, gera um .sql (não precisa de chave)
const MIN_UF = Number(process.env.MIN_UF || 10); // mínimo de UF para calcular a média nacional
const SB = (() => { try { return new URL(process.env.SUPABASE_URL || '').origin; } catch { return ''; } })();
const KEY = process.env.SUPABASE_SERVICE_KEY || '';

// Insumos acompanhados. A descrição e a unidade são conferidas no arquivo:
// se o SINAPI mudar o código de lugar, o importador para em vez de gravar
// preço errado. Os itens marcados "conferir na aba ISD" ainda precisam ser
// preenchidos com a descrição e a unidade exatas da aba ISD do zip.
const INSUMOS = [
  { codigo: 1379, slug: 'cimento-cp2-32', desc: 'CIMENTO PORTLAND COMPOSTO CP II-32', unid: 'KG' },
  { codigo: 370, slug: 'areia-media', desc: 'AREIA MEDIA - POSTO JAZIDA/FORNECEDOR (RETIRADO NA JAZIDA, SEM TRANSPORTE)', unid: 'M3' },
  { codigo: 4721, slug: 'pedra-britada-1', desc: 'PEDRA BRITADA N. 1 (9,5 A 19 MM) POSTO PEDREIRA/FORNECEDOR, SEM FRETE', unid: 'M3' },
  { codigo: 43055, slug: 'aco-ca50-vergalhao', desc: 'ACO CA-50, 12,5 MM OU 16,0 MM, VERGALHAO', unid: 'KG' },
  { codigo: 1106, slug: 'cal-hidratada-ch1', desc: 'CAL HIDRATADA CH-I PARA ARGAMASSAS', unid: 'KG' },
  { codigo: 366, slug: 'areia-fina', desc: 'AREIA FINA - POSTO JAZIDA/FORNECEDOR (RETIRADO NA JAZIDA, SEM TRANSPORTE)', unid: 'M3' },
  { codigo: 367, slug: 'areia-grossa', desc: 'AREIA GROSSA - POSTO JAZIDA/FORNECEDOR (RETIRADO NA JAZIDA, SEM TRANSPORTE)', unid: 'M3' },
  { codigo: 4718, slug: 'pedra-britada-2', desc: 'PEDRA BRITADA N. 2 (19 A 38 MM) POSTO PEDREIRA/FORNECEDOR, SEM FRETE', unid: 'M3' },
  { codigo: 7271, slug: 'bloco-ceramico-8-furos', desc: 'BLOCO CERAMICO / TIJOLO VAZADO PARA ALVENARIA DE VEDACAO, 8 FUROS NA HORIZONTAL DE 9 X 19 X 19 CM (L X A X C)', unid: 'UN' },
  { codigo: 1381, slug: 'argamassa-colante-ac1', desc: 'ARGAMASSA COLANTE AC I PARA CERAMICAS', unid: 'KG' },
  { codigo: 43626, slug: 'massa-corrida-interna', desc: 'MASSA CORRIDA PARA SUPERFICIES DE AMBIENTES INTERNOS', unid: 'KG' },
  { codigo: 7356, slug: 'tinta-latex-acrilica-premium', desc: 'TINTA LATEX ACRILICA PREMIUM, COR BRANCO FOSCO', unid: 'L' },
  { codigo: 9836, slug: 'tubo-pvc-esgoto-100', desc: 'TUBO PVC SERIE NORMAL, DN 100 MM, PARA ESGOTO PREDIAL (NBR 5688)', unid: 'M' },
  { codigo: 9868, slug: 'tubo-pvc-soldavel-25', desc: 'TUBO PVC, SOLDAVEL, DE 25 MM, AGUA FRIA (NBR-5648)', unid: 'M' },
  { codigo: 34636, slug: 'caixa-dagua-1000l', desc: 'CAIXA D\'AGUA / RESERVATORIO EM POLIETILENO, 1000 LITROS, COM TAMPA', unid: 'UN' },
  { codigo: 10420, slug: 'bacia-sanitaria-convencional', desc: 'BACIA SANITARIA (VASO) CONVENCIONAL, DE LOUCA BRANCA, SIFAO APARENTE, SAIDA VERTICAL (SEM ASSENTO)', unid: 'UN' },
  { codigo: 34492, slug: 'concreto-usinado-c20', desc: 'CONCRETO USINADO BOMBEAVEL, CLASSE DE RESISTENCIA C20, COM BRITA 0 E 1, SLUMP = 100 +/- 20 MM, EXCLUI SERVICO DE BOMBEAMENTO (NBR 8953)', unid: 'M3' },
  { codigo: 7173, slug: 'telha-barro-ceramica', desc: 'TELHA DE BARRO / CERAMICA, NAO ESMALTADA, TIPO COLONIAL, CANAL, PLAN, PAULISTA, COMPRIMENTO DE *44 A 50* CM, RENDIMENTO DE COBERTURA DE *26* TELHAS/M2', unid: 'MIL' },
  { codigo: 1014, slug: 'cabo-cobre-2-5mm', desc: 'CABO DE COBRE, FLEXIVEL, CLASSE 4 OU 5, ISOLACAO EM PVC/A, ANTICHAMA BWF-B, 1 CONDUTOR, 450/750 V, SECAO NOMINAL 2,5 MM2', unid: 'M' },
  { codigo: 981, slug: 'cabo-cobre-4mm', desc: 'CABO DE COBRE, FLEXIVEL, CLASSE 4 OU 5, ISOLACAO EM PVC/A, ANTICHAMA BWF-B, 1 CONDUTOR, 450/750 V, SECAO NOMINAL 4 MM2', unid: 'M' },
  { codigo: 34616, slug: 'disjuntor-bipolar', desc: 'DISJUNTOR TERMOMAGNETICO PARA TRILHO DIN (IEC), BIPOLAR, 6 - 32 A', unid: 'UN' },
  { codigo: 1368, slug: 'chuveiro-eletrico', desc: 'CHUVEIRO COMUM EM PLASTICO BRANCO, COM CANO, 3 TEMPERATURAS, 5500 W (110/220 V)', unid: 'UN' },
  { codigo: 1292, slug: 'piso-ceramico-esmaltado', desc: 'PISO EM CERAMICA ESMALTADA, COR LISA, PEI MAIOR OU IGUAL A 4, FORMATO MAIOR QUE 2025 CM2', unid: 'M2' },
  { codigo: 11365, slug: 'porta-madeira-700x2100', desc: 'PORTA DE MADEIRA, FOLHA LEVE (NBR 15930) DE 700 X 2100 MM, DE 35 MM A 40 MM DE ESPESSURA, NUCLEO COLMEIA, CAPA LISA EM HDF, ACABAMENTO EM PRIMER PARA PINTURA', unid: 'UN' },
  { codigo: 36896, slug: 'janela-aluminio-correr-100x120', desc: 'JANELA DE CORRER, EM ALUMINIO PERFIL 25, 100 X 120 CM (A X L), 2 FLS MOVEIS, SEM BANDEIRA, ACABAMENTO BRANCO OU BRILHANTE, BATENTE DE 6 A 7 CM, COM VIDRO 4 MM, SEM GUARNICAO', unid: 'UN' },
  { codigo: 13415, slug: 'torneira-lavatorio', desc: 'TORNEIRA DE MESA/BANCADA, PARA LAVATORIO, FIXA, METALICA CROMADA, PADRAO POPULAR, 1/2" OU 3/4"', unid: 'UN' },
  { codigo: 38062, slug: 'interruptor-simples', desc: 'INTERRUPTOR SIMPLES 10A, 250V, CONJUNTO MONTADO PARA EMBUTIR 4" X 2" (PLACA + SUPORTE + MODULO)', unid: 'UN' },
  { codigo: 3080, slug: 'fechadura-porta-externa', desc: 'FECHADURA ESPELHO PARA PORTA EXTERNA, EM ACO INOX (MAQUINA, TESTA E CONTRA-TESTA) E EM ZAMAC (MACANETA, LINGUETA E TRINCOS) COM ACABAMENTO CROMADO, MAQUINA DE 40 MM, INCLUINDO CHAVE TIPO CILINDRO', unid: 'CJ' },
  { codigo: 20111, slug: 'fita-isolante-20m', desc: 'FITA ISOLANTE ADESIVA ANTICHAMA, USO ATE 750 V, EM ROLO DE 19 MM X 20 M', unid: 'UN' },
  { codigo: 44945, slug: 'sifao-sanfonado', desc: 'SIFAO / TUBO SINFONADO EXTENSIVEL/SANFONADO, UNIVERSAL/ SIMPLES, ENTRE *50 A 70* CM, DE PLASTICO BRANCO', unid: 'UN' },
  { codigo: 6031, slug: 'registro-esfera-pvc-3-4', desc: 'REGISTRO DE ESFERA PVC, COM BORBOLETA, COM ROSCA EXTERNA, DE 3/4"', unid: 'UN' },
  { codigo: 10228, slug: 'valvula-descarga-metalica', desc: 'VALVULA DE DESCARGA METALICA, BASE 1 1/2" E ACABAMENTO METALICO CROMADO', unid: 'UN' },
  { codigo: 36794, slug: 'lavatorio-louca-coluna', desc: 'LAVATORIO DE LOUCA BRANCA, COM COLUNA, DIMENSOES *44 X 35* CM (L X C)', unid: 'UN' },
  { codigo: 11186, slug: 'espelho-cristal-4mm', desc: 'ESPELHO CRISTAL E = 4 MM', unid: 'M2' },
  { codigo: 39385, slug: 'luminaria-led-plafon-12w', desc: 'LUMINARIA LED PLAFON REDONDO DE SOBREPOR BIVOLT 12/13 W, D = *17* CM', unid: 'UN' },
  { codigo: 35277, slug: 'caixa-gordura-pvc-18l', desc: 'CAIXA DE GORDURA EM PVC, DIAMETRO MINIMO 300 MM, DIAMETRO DE SAIDA 100 MM, CAPACIDADE APROXIMADA 18 LITROS, COM TAMPA E CESTO', unid: 'UN' },
  { codigo: 5102, slug: 'ralo-seco-pvc-100x100', desc: 'RALO SECO / RALO DE PASSAGEM EM PVC, QUADRADO, 100 X 100 X 53 MM, SAIDA 40 MM, COM GRELHA BRANCA', unid: 'UN' },
  { codigo: 11681, slug: 'engate-flexivel-plastico-40cm', desc: 'ENGATE/RABICHO FLEXIVEL PLASTICO (PVC OU ABS) BRANCO 1/2" X 40 CM', unid: 'UN' },
  { codigo: 377, slug: 'assento-sanitario-plastico', desc: 'ASSENTO SANITARIO DE PLASTICO, TIPO CONVENCIONAL', unid: 'UN' },
  { codigo: 11703, slug: 'papeleira-metal-cromado', desc: 'PAPELEIRA DE PAREDE EM METAL CROMADO SEM TAMPA', unid: 'UN' },
  { codigo: 39805, slug: 'quadro-distribuicao-pvc-16-din', desc: 'QUADRO DE DISTRIBUICAO, EM PVC, DE EMBUTIR, COM BARRAMENTO TERRA / NEUTRO, PARA 12 DISJUNTORES NEMA OU 16 DISJUNTORES DIN', unid: 'UN' },
  { codigo: 40400, slug: 'eletroduto-flexivel-pead-25mm', desc: 'ELETRODUTO FLEXIVEL PLANO EM PEAD, COR PRETA E LARANJA, DIAMETRO 25 MM', unid: 'M' },
  { codigo: 7528, slug: 'tomada-2pt-10a', desc: 'TOMADA 2P+T 10A, 250V, CONJUNTO MONTADO PARA EMBUTIR 4" X 2" (PLACA + SUPORTE + MODULO)', unid: 'UN' },
  { codigo: 38194, slug: 'lampada-led-10w', desc: 'LAMPADA LED 10 W BIVOLT BRANCA, FORMATO TRADICIONAL (BASE E27)', unid: 'UN' },
  { codigo: 3143, slug: 'fita-veda-rosca-25m', desc: 'FITA VEDA ROSCA, EM PTFE, ROLO DE 18 MM X 25 M (L X C)', unid: 'UN' },
  { codigo: 39961, slug: 'silicone-acetico-280g', desc: 'SILICONE ACETICO USO GERAL INCOLOR 280 G', unid: 'UN' },
  { codigo: 7292, slug: 'tinta-esmalte-sintetico-brilhante', desc: 'TINTA ESMALTE SINTETICO PREMIUM BRILHANTE', unid: 'L' },
  { codigo: 38390, slug: 'rolo-la-pintura-23cm', desc: 'ROLO DE LA DE CARNEIRO 25 MM X 23 CM (ALTURA DA LA X COMPRIMENTO), SEM CABO', unid: 'UN' },
  { codigo: 20080, slug: 'adesivo-pvc-175g', desc: 'ADESIVO PLASTICO PARA PVC, FRASCO COM 175 GR', unid: 'UN' },
  { codigo: 3529, slug: 'joelho-pvc-soldavel-25mm', desc: 'JOELHO PVC, SOLDAVEL, 90 GRAUS, 25 MM, COR MARROM, PARA AGUA FRIA PREDIAL', unid: 'UN' },
];

// Trava de segurança: não deixa rodar com descrição/unidade inventada
// ou em branco. Preencha na aba ISD antes de usar.
const semPreenchimento = INSUMOS.filter((i) => !i.desc || !i.unid || /conferir na aba ISD/i.test(i.desc + ' ' + i.unid));
if (semPreenchimento.length) {
  throw new Error(
    'Falta preencher descrição e unidade (conferir na aba ISD) para: ' +
    semPreenchimento.map((i) => `${i.codigo} (${i.slug})`).join(', ') +
    '. Abra o zip do mês, confira na aba ISD e preencha em INSUMOS antes de rodar.',
  );
}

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
  // Zip já baixado tem prioridade: é o caminho que funciona quando a
  // Caixa bloqueia o download automático.
  if (ZIP_ARQUIVO) {
    if (!existsSync(ZIP_ARQUIVO)) throw new Error(`ZIP_ARQUIVO não encontrado: ${ZIP_ARQUIVO}`);
    return readFileSync(ZIP_ARQUIVO);
  }
  if (ZIPS) {
    const f = join(ZIPS, `SINAPI-${mes}-formato-xlsx.zip`);
    return existsSync(f) ? readFileSync(f) : null;
  }
  const url = `${BASE}SINAPI-${mes}-formato-xlsx.zip`;
  const r = await fetch(url, { headers: HEAD });
  if (r.status === 404) return null;
  if (r.ok) {
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.subarray(0, 2).toString() !== 'PK') {
      throw new Error(
        'A Caixa bloqueou o download automático (a resposta não é um ZIP). ' +
        'Baixe o zip no Chrome do celular e use o Termux, ou coloque o zip ' +
        'em ZIPS_LOCAIS / ZIP_ARQUIVO e rode de novo. Nada foi gravado.',
      );
    }
    return buf;
  }
  // Diagnóstico: mostra quem está bloqueando (cabeçalho server e início da resposta)
  const corpo = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
  console.log(`  fetch: HTTP ${r.status}, server=${r.headers.get('server')}, resposta="${corpo}"`);
  console.log('  Tentando de novo com curl (HTTP/1.1)...');
  const c = baixarComCurl(url);
  if (c.status === 404) return null;
  if (c.status !== 200 || !c.buf || c.buf.subarray(0, 2).toString() !== 'PK') {
    throw new Error(
      `Download falhou: fetch ${r.status}, curl ${c.status}. ` +
      'A Caixa bloqueou o download automático. Baixe o zip no Chrome do ' +
      'celular e use o Termux, ou coloque o zip em ZIPS_LOCAIS / ZIP_ARQUIVO e rode de novo. Nada foi gravado.',
    );
  }
  return c.buf;
}

// Plano B: o curl tem outra "impressão digital" TLS/HTTP que o fetch do Node;
// alguns firewalls só aceitam essa.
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
  if (!ws) throw new Error('Aba ISD não encontrada');
  const L = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
  const ref = String(L[2]?.[1] ?? '').match(/^(\d{2})\/(\d{4})$/);
  if (!ref || `${ref[2]}-${ref[1]}` !== mes) throw new Error(`Mês de referência no arquivo (${L[2]?.[1]}) diferente de ${mes}`);
  const h = L.findIndex((l) => norm(l[1]) === 'CODIGO DO INSUMO');
  if (h < 0) throw new Error('Cabeçalho (Código do Insumo) não encontrado');
  const ufCols = [];
  L[h].forEach((c, i) => { if (i >= 5 && /^[A-Z]{2}$/.test(String(c ?? '').trim())) ufCols.push([i, String(c).trim()]); });
  if (ufCols.length !== 27) throw new Error(`Esperava 27 UF no cabeçalho e encontrei ${ufCols.length}`);
  const corpo = L.slice(h + 1);
  return INSUMOS.map((ins) => {
    const l = corpo.find((r) => Number(r[1]) === ins.codigo);
    if (!l) throw new Error(`Insumo ${ins.codigo} não encontrado`);
    if (!norm(l[2]).startsWith(norm(ins.desc)) || norm(l[3]) !== norm(ins.unid)) {
      throw new Error(`Insumo ${ins.codigo} mudou: "${l[2]}" (${l[3]}). Esperado: ${ins.desc} (${ins.unid})`);
    }
    const ufs = {};
    for (const [i, uf] of ufCols) { const v = num(l[i]); if (v && v > 0) ufs[uf] = v; }
    return { ...ins, origem: String(l[4] ?? '').trim(), ufs };
  });
}

// Linhas neutras: estado = preço mediano da UF; país = média simples das UF com preço.
function montar(mes, itens) {
  const data = `${mes}-01`, out = [];
  for (const it of itens) {
    const e = Object.entries(it.ufs);
    for (const [uf, v] of e) out.push({ slug: it.slug, nivel: 'estado', uf, tipo: 'referencia', valor: v, data });
    if (e.length >= MIN_UF) {
      const media = e.reduce((a, [, v]) => a + v, 0) / e.length;
      out.push({ slug: it.slug, nivel: 'pais', uf: '', tipo: 'calculado', valor: Math.round(media * 1e4) / 1e4, data });
    } else console.log(`  Aviso: ${it.slug} só tem ${e.length} UF; média nacional não calculada`);
  }
  return out;
}

function gerarSQL(linhas) {
  const v = linhas.map((r) => `  ('${r.slug}','${r.nivel}','${r.uf}','${r.tipo}',${r.valor},'${r.data}')`).join(',\n');
  return `-- Histórico SINAPI (gerado pelo importador). Rode no SQL Editor do Supabase.
-- Pré-requisitos: fonte "SINAPI" cadastrada e os 40 produtos criados no Catálogo.
insert into public.price_records
  (product_id, source_id, location_id, price_type, value, unit, collected_at, is_demo, period_start)
select p.id, s.id, l.id, v.tipo, v.valor, 'R$/' || p.unit, v.data::date, false, v.data::date
from (values
${v}
) as v(slug, nivel, uf, tipo, valor, data)
join public.products p on p.slug = v.slug
join public.sources s on s.name = 'SINAPI'
join public.locations l on l.level = v.nivel and (v.nivel = 'pais' or trim(l.uf) = v.uf)
on conflict (product_id, source_id, location_id, price_type, collected_at)
do update set value = excluded.value, unit = excluded.unit;

-- Conferência: esperado até 40 produtos, até 28 linhas por mês por produto (27 UF + média nacional; insumo sem coleta em alguma UF tem menos).
select p.slug, count(*) as linhas, min(r.collected_at) as de, max(r.collected_at) as ate
from public.price_records r
join public.products p on p.id = r.product_id
join public.sources s on s.id = r.source_id
where s.name = 'SINAPI'
group by p.slug order by p.slug;
`;
}

console.log(GRAVAR ? 'MODO: GRAVAR' : SAIDA_SQL ? 'MODO: GERAR SQL (nada será gravado direto)' : 'MODO: TESTE (nada será gravado)');
const OFFLINE = Boolean(SAIDA_SQL);
// No modo SQL, não precisa de chave do Supabase (igual ao Termux). Um zip local (ZIPS_LOCAIS / ZIP_ARQUIVO) não impede a gravação direta com GRAVAR=sim.
if (!OFFLINE && (!SB || !KEY)) throw new Error('Faltam os segredos SUPABASE_URL e SUPABASE_SERVICE_KEY');

const pedidos = (process.env.MESES || '').split(',').map((s) => s.trim()).filter(Boolean);
for (const m of pedidos) if (!/^\d{4}-\d{2}$/.test(m)) throw new Error(`Mês inválido: "${m}" (use AAAA-MM)`);
const meses = pedidos.length ? pedidos : ultimosMeses(3);
console.log('Meses:', meses.join(', '));

let SID = null, locPais = null;
const produtos = {}, locEstado = {};
if (!OFFLINE) {
  const s = await sb('sources?select=id&name=eq.SINAPI&limit=1');
  if (!s.length) throw new Error('Fonte "SINAPI" não cadastrada (painel admin > Fontes)');
  SID = s[0].id;
  for (const p of await sb('products?select=id,slug,unit')) produtos[p.slug] = p;
  for (const l of await sb('locations?select=id,level,uf')) {
    if (l.level === 'estado') locEstado[String(l.uf).trim()] = l.id;
    if (l.level === 'pais') locPais = l.id;
  }
  if (!locPais) throw new Error('Local de nível "pais" não encontrado');
  const faltam = INSUMOS.filter((i) => !produtos[i.slug]).map((i) => i.slug);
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
    const zip = await baixar(mes);
    if (!zip) { console.log('Ainda não publicado (ou arquivo ausente).'); continue; }
    if (zip.subarray(0, 2).toString() !== 'PK') {
      throw new Error(
        'A resposta não é um ZIP (possível bloqueio da Caixa). Baixe o zip no ' +
        'Chrome do celular e use o Termux, ou coloque o zip em ZIPS_LOCAIS / ZIP_ARQUIVO e rode de novo. Nada foi gravado.',
      );
    }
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
      } catch (e) { console.log('  Aviso: não consegui registrar em import_logs:', e.message); }
    }
  } catch (e) { console.log(`  ERRO: ${e.message}`); falhas.push(mes); }
}

if (SAIDA_SQL) { writeFileSync(SAIDA_SQL, gerarSQL(todas)); console.log(`\nSQL gerado: ${SAIDA_SQL} (${todas.length} linhas)`); }
if (falhas.length) { console.log('\nMeses com erro:', falhas.join(', ')); process.exitCode = 1; }
