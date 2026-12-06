// Teste SOMENTE LEITURA (nao grava nada, nao usa chave do Supabase).
// Confere se a ANEEL entrega o CSV de tarifas para o GitHub Actions e mostra a estrutura do arquivo.
import { readFileSync } from 'node:fs';

const UA = 'PrecoMapa (https://precomapa.vercel.app; dados abertos ANEEL)';
const API = 'https://dadosabertos.aneel.gov.br/api/3/action/package_show?id=tarifas-distribuidoras-energia-eletrica';
const hoje = new Date().toISOString().slice(0, 10);

async function baixar(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(240000) });
  console.log(`GET ${url}\n  -> HTTP ${r.status} ${r.statusText}; tipo=${r.headers.get('content-type')}; tamanho=${r.headers.get('content-length')}`);
  if (!r.ok) { console.log('  corpo (inicio):', (await r.text()).slice(0, 300)); throw new Error('download falhou (HTTP ' + r.status + ')'); }
  return Buffer.from(await r.arrayBuffer());
}

function decodificar(buf) {
  let t = new TextDecoder('utf-8').decode(buf);
  if (t.includes('\uFFFD')) { t = new TextDecoder('latin1').decode(buf); console.log('(arquivo lido como latin1)'); }
  return t.replace(/^\uFEFF/, '');
}

function lerCSV(texto) {
  const prim = texto.slice(0, texto.indexOf('\n'));
  const delim = (prim.match(/;/g) || []).length >= (prim.match(/,/g) || []).length ? ';' : ',';
  const linhas = []; let campo = '', linha = [], aspas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspas) { if (c === '"') { if (texto[i + 1] === '"') { campo += '"'; i++; } else aspas = false; } else campo += c; }
    else if (c === '"') aspas = true;
    else if (c === delim) { linha.push(campo); campo = ''; }
    else if (c === '\n') { linha.push(campo.replace(/\r$/, '')); campo = ''; if (linha.length > 1 || linha[0] !== '') linhas.push(linha); linha = []; }
    else campo += c;
  }
  if (campo || linha.length) { linha.push(campo.replace(/\r$/, '')); linhas.push(linha); }
  const cab = linhas[0].map((x) => x.trim());
  return { delim, cab, linhas: linhas.slice(1).map((l) => Object.fromEntries(cab.map((k, i) => [k, (l[i] ?? '').trim()]))) };
}

const iso = (s) => /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : /^\d{2}\/\d{2}\/\d{4}/.test(s) ? `${s.slice(6, 10)}-${s.slice(3, 5)}-${s.slice(0, 2)}` : '';
const num = (s) => Number(String(s).replace(/\./g, (m, o, str) => (str.includes(',') ? '' : m)).replace(',', '.'));
const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

let buf;
if (process.env.ARQUIVO_LOCAL) { buf = readFileSync(process.env.ARQUIVO_LOCAL); console.log('Usando arquivo local de teste.'); }
else {
  const meta = JSON.parse((await baixar(API)).toString());
  const pk = meta.result;
  console.log(`\nConjunto: ${pk.title}\nLicenca: ${pk.license_id} | ${pk.license_title}\nUltima alteracao: ${pk.metadata_modified}\nRecursos:`);
  for (const r of pk.resources) console.log(`  - ${r.name} | ${r.format} | modificado ${r.last_modified || r.metadata_modified} | ${r.url}`);
  const csv = pk.resources.find((r) => /csv/i.test(r.format) && /tarifas-homologadas/i.test(r.url + r.name)) || pk.resources.find((r) => /csv/i.test(r.format));
  if (!csv) throw new Error('nenhum recurso CSV encontrado');
  console.log('\nBaixando o CSV...');
  buf = await baixar(csv.url);
}

const { delim, cab, linhas } = lerCSV(decodificar(buf));
console.log(`\nSeparador: "${delim}" | ${linhas.length} linhas | ${(buf.length / 1048576).toFixed(1)} MB\nColunas: ${cab.join(', ')}`);

for (const k of ['DscBaseTarifa', 'DscSubgrupo', 'DscModalidadeTarifaria', 'DscClasse', 'DscSubClasse', 'DscDetalhe', 'NomPostoTarifario', 'DscUnidade']) {
  const c = {}; for (const l of linhas) c[l[k]] = (c[l[k]] || 0) + 1;
  console.log(`\n${k}: ` + Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([v, n]) => `${v || '(vazio)'} [${n}]`).join(' | '));
}

const sel = linhas.filter((l) => norm(l.DscClasse) === 'RESIDENCIAL' && l.DscSubgrupo === 'B1' && /CONVENCIONAL/.test(norm(l.DscModalidadeTarifaria)) && /APLICA/.test(norm(l.DscBaseTarifa)) && iso(l.DatInicioVigencia) <= hoje && hoje <= (iso(l.DatFimVigencia) || '9999'));
console.log(`\n== B1 residencial convencional, tarifa de aplicacao, vigente em ${hoje}: ${sel.length} linhas`);
console.log('SubClasse: ' + [...new Set(sel.map((l) => l.DscSubClasse))].join(' | '));
console.log('Detalhe: ' + [...new Set(sel.map((l) => l.DscDetalhe))].join(' | '));
const por = {}; for (const l of sel) (por[l.SigAgente] ||= []).push(l);
const nomes = Object.keys(por).sort();
console.log(`Distribuidoras com tarifa vigente: ${nomes.length}`);
for (const n of nomes.slice(0, 80)) {
  const l = por[n][0];
  console.log(`${n.padEnd(16)} TE ${l.VlrTe} + TUSD ${l.VlrTusd} ${l.DscUnidade} | vigencia ${iso(l.DatInicioVigencia)} a ${iso(l.DatFimVigencia)} | linhas ${por[n].length} | R$/kWh ${((num(l.VlrTe) + num(l.VlrTusd)) / 1000).toFixed(4)}`);
}
console.log('\nTESTE CONCLUIDO (nada foi gravado).');
