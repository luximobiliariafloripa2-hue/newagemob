'use strict';

/**
 * Integridade lógica entre o banco capturado e os arquivos do storage.
 *
 * A partir da fotografia do banco, monta o mapa do que DEVE existir no
 * storage e com que conteúdo:
 *  - evidências: sha256 gravado em autorizacoes.evidenciasRecebidas.arquivos;
 *  - componentes do Dossiê (manifesto, timeline, custódia, PDF oficial):
 *    sha256 gravado no hashes.json, cujo vínculo com o banco é conferido
 *    (hashDadosAutorizacao e lista de sha256 das evidências);
 *  - PDF sem Dossiê: verificação estrutural (%PDF- … %%EOF);
 *  - logotipos: existência (o conteúdo é conferido contra o stat da captura).
 *
 * Classifica também autorizações assinadas sem PDF/Dossiê:
 *  - recentes (dentro da janela) → "transitório": o backup é abortado e
 *    repetido, porque indica operação em andamento fora da trava;
 *  - antigas → "pendência persistente": falha histórica de geração, que já
 *    está registrada no log do sistema; o backup segue e a registra.
 *
 * A verificação criptográfica completa (assinatura Ed25519 e carimbo TSA)
 * é feita na restauração pelo próprio servidor (/api/validar), sem duplicar
 * aquela lógica aqui.
 */

const posix = require('path').posix;

const RE_SHA256 = /^[a-f0-9]{64}$/;
const COMPONENTES_DOSSIE = { manifesto: 'manifesto.json', timeline: 'timeline.json', custodia: 'custodia/eventos.json' };

function normalizar(rel) {
  if (typeof rel !== 'string' || !rel) return null;
  const n = posix.normalize(rel.replace(/\\/g, '/'));
  if (n.startsWith('../') || n === '..' || posix.isAbsolute(n) || /^[a-z]:/i.test(n)) return null;
  return n;
}

function criarPlano({ autorizacoes, imobiliarias, agora = Date.now(), janelaTransitoriaMs = 10 * 60 * 1000 }) {
  const esperados = new Map();   // caminho → { sha256|null, tipo, codigo }
  const dossies = [];
  const pendencias = [];
  const transitorios = [];
  const divergencias = [];

  const esperar = (caminho, info) => {
    if (!caminho) return;
    const atual = esperados.get(caminho);
    if (atual && atual.sha256 && info.sha256 && atual.sha256 !== info.sha256) {
      divergencias.push({ codigo: 'sha256_conflitante_no_banco', caminho, autorizacao: info.codigo });
      return;
    }
    esperados.set(caminho, { ...atual, ...info, sha256: info.sha256 || (atual && atual.sha256) || null });
  };

  for (const aut of autorizacoes) {
    const codigo = aut.codigo;
    const ev = aut.evidenciasRecebidas;
    if (ev && Array.isArray(ev.arquivos)) {
      const dir = normalizar(ev.caminhoIncoming);
      if (!dir) divergencias.push({ codigo: 'caminho_evidencias_invalido', autorizacao: codigo });
      else for (const a of ev.arquivos) {
        const rel = normalizar(a && a.caminhoRelativo);
        if (!rel || !RE_SHA256.test(a.sha256 || '')) { divergencias.push({ codigo: 'registro_evidencia_invalido', autorizacao: codigo }); continue; }
        esperar(posix.join(dir, rel), { sha256: a.sha256, tipo: 'evidencia', codigo });
      }
    }
    if (aut.pdfPath) {
      const p = normalizar(aut.pdfPath);
      if (!p) divergencias.push({ codigo: 'caminho_pdf_invalido', autorizacao: codigo });
      else esperar(p, { tipo: 'pdf_oficial', codigo });
    }
    if (aut.dossiePath) {
      const d = normalizar(aut.dossiePath);
      if (!d || !d.startsWith('dossies/')) divergencias.push({ codigo: 'caminho_dossie_invalido', autorizacao: codigo });
      else {
        dossies.push({ codigo, dir: d, aut });
        esperar(posix.join(d, 'hashes.json'), { tipo: 'dossie_hashes', codigo });
        esperar(posix.join(d, 'metadata.json'), { tipo: 'dossie_metadata', codigo });
        for (const rel of Object.values(COMPONENTES_DOSSIE)) esperar(posix.join(d, rel), { tipo: 'dossie_componente', codigo });
      }
    }
    if (aut.status === 'assinado') {
      const faltas = [];
      if (!ev) faltas.push('evidencias');
      if (!aut.pdfPath) faltas.push('pdf');
      if (!aut.dossiePath) faltas.push('dossie');
      if (faltas.length) {
        const assinadoEm = Date.parse(aut.assinadoEm || aut.atualizadoEm || '') || 0;
        const item = { autorizacao: codigo, faltas };
        if (agora - assinadoEm < janelaTransitoriaMs) transitorios.push(item);
        else pendencias.push({ codigo: 'assinada_incompleta', ...item });
      }
    }
  }

  for (const imob of imobiliarias) {
    if (imob.logoArquivo) esperar(normalizar(`marcas/${imob._id}/${imob.logoArquivo}`), { tipo: 'logo', codigo: null });
  }

  return { esperados, dossies, pendencias, transitorios, divergencias };
}

/**
 * Incorpora o hashes.json de um Dossiê: confere o vínculo com o banco e
 * registra o sha256 esperado de cada componente. Devolve info pública da
 * assinatura (keyId/chave pública) para o pacote de confiança.
 */
function incorporarHashesDossie(plano, dossie, conteudo) {
  const { codigo, dir, aut } = dossie;
  let h;
  try { h = JSON.parse(conteudo.toString('utf8')); } catch {
    plano.divergencias.push({ codigo: 'hashes_ilegivel', autorizacao: codigo }); return null;
  }
  if (!h || typeof h !== 'object' || !h.componentesDossie || !Array.isArray(h.arquivos)) {
    plano.divergencias.push({ codigo: 'hashes_formato_invalido', autorizacao: codigo }); return null;
  }
  if (h.hashDadosAutorizacao !== aut.hashDadosAutorizacao) {
    plano.divergencias.push({ codigo: 'vinculo_autorizacao_divergente', autorizacao: codigo });
  }
  const doBanco = ((aut.evidenciasRecebidas && aut.evidenciasRecebidas.arquivos) || []).map(a => a.sha256).sort();
  const doDossie = h.arquivos.map(a => a && a.sha256).sort();
  if (doBanco.length !== doDossie.length || doBanco.some((s, i) => s !== doDossie[i])) {
    plano.divergencias.push({ codigo: 'vinculo_evidencias_divergente', autorizacao: codigo });
  }
  for (const [nome, rel] of Object.entries(COMPONENTES_DOSSIE)) {
    const c = h.componentesDossie[nome];
    if (!c || !RE_SHA256.test(c.sha256 || '')) { plano.divergencias.push({ codigo: 'componente_sem_hash', autorizacao: codigo, componente: nome }); continue; }
    const caminho = posix.join(dir, rel);
    const atual = plano.esperados.get(caminho) || { tipo: 'dossie_componente', codigo };
    plano.esperados.set(caminho, { ...atual, sha256: c.sha256 });
  }
  const pdf = h.componentesDossie.pdfOficial;
  if (pdf && RE_SHA256.test(pdf.sha256 || '')) {
    const caminho = normalizar(pdf.caminho);
    if (caminho) {
      const atual = plano.esperados.get(caminho) || { tipo: 'pdf_oficial', codigo };
      plano.esperados.set(caminho, { ...atual, sha256: pdf.sha256 });
    }
  }
  const a = h.assinatura;
  return a && typeof a === 'object' && typeof a.keyId === 'string' && typeof a.chavePublica === 'string'
    ? { keyId: a.keyId, chavePublicaPem: a.chavePublica } : null;
}

function pdfEstruturalmenteCompleto(buf) {
  if (buf.length < 16 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') return false;
  return buf.subarray(Math.max(0, buf.length - 1024)).toString('latin1').includes('%%EOF');
}

/**
 * Confere o conteúdo lido de um arquivo. Devolve
 * { verificacao: 'sha256'|'estrutural'|'json'|'existencia'|'sem_referencia', divergencia? }
 */
function conferirConteudo(plano, caminho, buffer, sha256) {
  const esp = plano.esperados.get(caminho);
  if (!esp) return { verificacao: 'sem_referencia' };
  if (esp.sha256) {
    return esp.sha256 === sha256
      ? { verificacao: 'sha256' }
      : { verificacao: 'sha256', divergencia: { codigo: 'conteudo_divergente', caminho, autorizacao: esp.codigo, tipo: esp.tipo } };
  }
  if (esp.tipo === 'pdf_oficial') {
    return pdfEstruturalmenteCompleto(buffer)
      ? { verificacao: 'estrutural' }
      : { verificacao: 'estrutural', divergencia: { codigo: 'pdf_incompleto', caminho, autorizacao: esp.codigo } };
  }
  if (esp.tipo === 'dossie_metadata' || esp.tipo === 'dossie_hashes') {
    try { JSON.parse(buffer.toString('utf8')); return { verificacao: 'json' }; }
    catch { return { verificacao: 'json', divergencia: { codigo: 'json_incompleto', caminho, autorizacao: esp.codigo } }; }
  }
  return { verificacao: 'existencia' };
}

module.exports = { criarPlano, incorporarHashesDossie, conferirConteudo, pdfEstruturalmenteCompleto, normalizar };
