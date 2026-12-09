// Instalador do NanoStyle pelo navegador (Web Serial). Dois modos:
//
// 1. Com o app rodando (firmware 3.1.0 em diante, main/usb_update.c): a página conversa com o firmware, que grava a
//    versão nova na cópia inativa mostrando o progresso na própria tela e, no fim, o botão Reiniciar. O app novo se
//    confirma sozinho; se não subir, o controlador volta para a versão anterior.
// 2. Gravação de fábrica (esptool-js), para quem não responde ao modo 1 (3.0.0 ou firmware estragado): a tela fica
//    apagada. Grava só as partes do firmware e nunca apaga a flash inteira (a NVS com os ajustes fica). A placa sai do
//    número de série no eFuse (tools/dados_fabrica.py): "NS4-..." = 4,3", "NS5-..." = 5".
import { ESPLoader, Transport } from "./vendor/esptool-js/bundle.js";
import { md5hex } from "./md5.js";

// ESP32-P4: eFuse em 0x5012D000; BLOCK3 (USER_DATA) é lido a partir de +0x7C (conferido na 4,3" NS4-000007).
const EFUSE_DADOS_FABRICA = 0x5012d07c;
// Gravação de fábrica direto pela ROM do chip, a 115200 (~2 min e 15 s na 4,3"): ver entrarNaRom().
const BAUD_ROM = 115200;
const BAUD_APP = 115200;            // a do console do firmware
const BAUD_RAPIDA = 921600;         // pedida ao app (protocolo v2) para receber o firmware; sem resposta, volta à 115200
const VID_USB_JTAG = 0x303a;        // USB Serial/JTAG do P4: lá a velocidade não existe
const PROCURA_MS = 10000;           // abrir a porta pode reiniciar a placa: dá tempo de ela subir
const PEDACO = 4096;
const T = { OLA: 1, INICIO: 2, DADOS: 3, FIM: 4, CANCELA: 5, REINICIA: 6, VELOCIDADE: 7 };
const MAGIC = [0xa5, 0x5a, 0x4e, 0x53];

const $ = (id) => document.getElementById(id);
let fw = null;          // firmware.json
let porta = null;
let modo = null;        // "app" | "rom"
let placa = null;       // chave em fw.placas
let ola = null;         // resposta do app (modo app)
let descricao = "";     // aparelho conectado, para a mensagem final
let gravando = false;
// modo ROM
let transporte = null;
let loader = null;
// modo app
let leitor = null;
let escritor = null;
let leituraFim = null;
let esperas = [];
let seq = 0;
let aoCair = null;      // o que fazer se a porta sumir (o USB do P4 reconecta ao reiniciar)

class ErroAviso extends Error {}   // erro com texto já pronto para a pessoa

function log(texto) {
  const el = $("log");
  el.textContent += texto;
  if (el.textContent.length > 200000) el.textContent = el.textContent.slice(-100000);
  el.scrollTop = el.scrollHeight;
}
const terminal = { clean() {}, writeLine: (d) => log(d + "\n"), write: (d) => log(d) };
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

function mostrarErro(texto) {
  $("erro-texto").textContent = texto;
  $("erro").hidden = false;
}
function limparErro() { $("erro").hidden = true; }
// Assistente: só o passo atual aparece (1 cabo, 2 conectar, 3 atualizar, 4 pronto).
function irPara(n) {
  document.body.dataset.passo = String(n);
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function popcount(n) { let c = 0; while (n) { c += n & 1; n >>>= 1; } return c; }

const TITULO = document.title;
let inicioPct = 0;      // quando a contagem do tempo restante começou

function mostrarPct(pct) {
  $("barra").style.width = `${pct}%`;
  $("pct").textContent = `${pct}%`;
  document.querySelector(".barra").setAttribute("aria-valuenow", String(pct));
  document.title = gravando && pct < 100 ? `${pct}% · Atualizando o NanoStyle` : TITULO;
  // Tempo restante pelo ritmo até aqui (depois de uns segundos, para a estimativa não pular).
  const passou = (Date.now() - inicioPct) / 1000;
  let t = "";
  if (gravando && inicioPct && pct >= 3 && pct < 100 && passou > 4) {
    const falta = Math.max(5, Math.round((passou * (100 - pct)) / pct));
    t = falta >= 90 ? `falta cerca de ${Math.round(falta / 60)} min` : `falta menos de ${Math.ceil(falta / 15) * 15} s`;
  }
  $("tempo").textContent = t;
}

// Marca o começo da parte longa (enviar ou gravar), para estimar o tempo restante.
function contarTempo() { inicioPct = Date.now(); }

async function iniciar() {
  if (!("serial" in navigator)) {
    document.body.dataset.etapa = "sem-suporte";
    return;
  }
  try {
    const r = await fetch("firmware.json", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    fw = await r.json();
  } catch (e) {
    mostrarErro("Não consegui carregar a descrição do firmware. Confira a internet e recarregue a página.");
    return;
  }
  $("versao").textContent = fw.versao;
  $("versao-pronto").textContent = fw.versao;
  $("data").textContent = fw.data ? `· ${fw.data.split("-").reverse().join("/")}` : "";
  for (const n of fw.novidades || []) {
    const li = document.createElement("li");
    li.textContent = n;
    $("novidades").append(li);
  }
  $("compat").textContent = fw.compat || "";
  $("atualizar").textContent = `Atualizar para a versão ${fw.versao}`;
  document.body.dataset.etapa = "inicio";
  irPara(1);
  $("ja-liguei").addEventListener("click", () => irPara(2));
  for (const b of document.querySelectorAll(".tipo-op")) {
    b.addEventListener("click", () => {
      document.body.dataset.tipo = b.dataset.tipo;
      for (const o of document.querySelectorAll(".tipo-op")) o.setAttribute("aria-pressed", String(o === b));
    });
  }
  $("voltar-cabo").addEventListener("click", () => irPara(1));
  $("de-novo").addEventListener("click", () => { limparErro(); irPara(2); $("conectar").focus(); });
  $("outro").addEventListener("click", () => location.reload());
  $("conectar").addEventListener("click", () => conectar().catch(falhou));
  $("atualizar").addEventListener("click", () => (modo === "app" ? atualizarApp() : atualizarRom()).catch(falhou));
  $("reiniciar").addEventListener("click", () => pedirReinicio().catch(falhou));
  window.addEventListener("beforeunload", (ev) => { if (gravando) { ev.preventDefault(); ev.returnValue = ""; } });
}

const MOTIVOS = {
  placa: "Este firmware é de outro modelo de controlador. Recarregue a página e tente de novo.",
  pendente: "O controlador está conferindo a última atualização. Espere 30 segundos e conecte de novo.",
  ocupado: "O controlador está instalando uma atualização pela internet. Espere ela terminar.",
  tamanho: "O firmware não cabe neste controlador. Fale com a DevMusic Pro.",
  imagem: "O controlador recusou o firmware. Recarregue a página e tente de novo.",
  sha256: "O firmware chegou corrompido. Tente de novo.",
  gravacao: "O controlador não conseguiu gravar. Tente de novo; se repetir, fale com a DevMusic Pro.",
  tempo: "A conexão caiu no meio. Tente de novo.",
  concluida: "A atualização já foi gravada: toque em Reiniciar na tela do controlador.",
};

function falhou(e) {
  gravando = false;
  document.title = TITULO;
  if (document.body.dataset.etapa === "atualizando") document.body.dataset.etapa = "inicio";
  $("progresso").hidden = true;
  console.error(e);
  log(`\nERRO: ${e && e.message ? e.message : e}\n`);
  let texto;
  if (e instanceof ErroAviso) {
    texto = e.message;
  } else {
    const m = String(e && e.message ? e.message : e);
    if (/stream stopped|No serial data/i.test(m)) {
      texto = "O controlador parou de responder no meio da gravação. Confira o cabo, recarregue a página e grave de novo.";
    } else if (/open|in use|access denied|NetworkError/i.test(m)) {
      texto = "A porta está ocupada por outro programa ou outra aba. Feche-os, tire e ponha o cabo, recarregue a página e tente de novo.";
    } else if (/connect|sync|timeout|timed out/i.test(m)) {
      texto = "O controlador não respondeu. Tire e ponha o cabo, recarregue a página e tente de novo.";
    } else if (/md5|verif/i.test(m)) {
      texto = "A conferência da gravação falhou. Grave de novo.";
    } else {
      texto = `Erro inesperado: ${m}. Recarregue a página e tente de novo.`;
    }
  }
  mostrarErro(texto);
  $("estado-conexao").textContent = "";
  $("conectar").disabled = false;
  $("atualizar").disabled = true;
  desconectar();
}

async function desconectar() {
  aoCair = null;
  if (transporte) {
    const t = transporte;
    transporte = null;
    loader = null;
    try { await t.disconnect(); } catch (_) { /* já fechada */ }
  }
  await fecharApp();
}

// ------------------------------------------------------------------ modo app: quadros e respostas
const CRC_TAB = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TAB[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function quadro(tipo, s, dados) {
  const f = new Uint8Array(4 + 5 + dados.length + 4);
  f.set(MAGIC, 0);
  const dv = new DataView(f.buffer);
  dv.setUint8(4, tipo);
  dv.setUint16(5, s, true);
  dv.setUint16(7, dados.length, true);
  f.set(dados, 9);
  dv.setUint32(9 + dados.length, crc32(f.subarray(4, 9 + dados.length)), true);
  return f;
}

function aoLinha(l) {
  const i = l.indexOf("@NSU ");
  if (i < 0) return;
  const r = l.slice(i + 5).trim();
  log(`< ${r}\n`);
  for (const w of esperas.slice()) {
    if (w.teste(r)) {
      esperas = esperas.filter((x) => x !== w);
      clearTimeout(w.t);
      w.ok(r);
    }
  }
}

function esperar(teste, ms) {
  return new Promise((ok) => {
    const w = { teste, ok };
    w.t = setTimeout(() => { esperas = esperas.filter((x) => x !== w); ok(null); }, ms);
    esperas.push(w);
  });
}

async function lerSempre() {
  const dec = new TextDecoder();
  let resto = "";
  try {
    for (;;) {
      const { value, done } = await leitor.read();
      if (done) break;
      resto += dec.decode(value, { stream: true });
      let i;
      while ((i = resto.indexOf("\n")) >= 0) {
        aoLinha(resto.slice(0, i).replace(/\r$/, ""));
        resto = resto.slice(i + 1);
      }
      if (resto.length > 8192) resto = resto.slice(-512);
    }
  } catch (e) {
    log(`\n(porta: ${e.message})\n`);
  } finally {
    try { leitor.releaseLock(); } catch (_) { /* nada */ }
  }
}

async function abrirApp(p, baud = BAUD_APP) {
  await p.open({ baudRate: baud, bufferSize: 65536 });
  porta = p;
  escritor = p.writable.getWriter();
  leitor = p.readable.getReader();
  leituraFim = lerSempre().then(() => {
    const quem = aoCair;
    if (quem && porta === p) { fecharApp(); quem(); }
  });
}

// Fecha sem reiniciar a placa: o circuito de gravação da placa reinicia o chip com DTR desligado e RTS ligado.
// Desliga primeiro o RTS e depois o DTR, assim esse estado nunca acontece (importa nos 15 s em que o app novo ainda
// não se confirmou: um reinício ali volta para a versão anterior).
async function fecharApp() {
  const p = porta;
  if (!p || !escritor) return;
  porta = null;
  try { await leitor.cancel(); } catch (_) { /* nada */ }
  try { await leituraFim; } catch (_) { /* nada */ }
  try { escritor.releaseLock(); } catch (_) { /* nada */ }
  escritor = null;
  leitor = null;
  try { await p.setSignals({ requestToSend: false }); } catch (_) { /* porta já sumiu */ }
  try { await p.setSignals({ dataTerminalReady: false }); } catch (_) { /* idem */ }
  try { await p.close(); } catch (_) { /* idem */ }
}

async function enviar(tipo, dados = new Uint8Array(0)) {
  seq = (seq + 1) & 0xffff;
  await escritor.write(quadro(tipo, seq, dados));
  return seq;
}

// Manda e espera a resposta com o mesmo número; repete se ela não vier.
async function pedir(tipo, dados, ms, tentativas = 4) {
  for (let i = 0; i < tentativas; i++) {
    if (!escritor) throw new ErroAviso("A conexão com o controlador caiu. Tente de novo.");
    seq = (seq + 1) & 0xffff;
    const s = seq;
    const resp = esperar((r) => new RegExp(`^(OK|ERRO|FIM) ${s}\\b`).test(r), ms);
    await escritor.write(quadro(tipo, s, dados));
    const r = await resp;
    if (r) return r;
  }
  throw new ErroAviso("O controlador parou de responder. Tente de novo.");
}

function lerOla(r) {
  const o = {};
  for (const par of r.split(" ").slice(2)) {
    const [k, v] = par.split("=");
    if (v !== undefined) o[k] = v;
  }
  return o;
}

async function procurarApp(ms) {
  const fim = Date.now() + ms;
  while (Date.now() < fim && escritor) {
    const r = esperar((x) => x.startsWith("OLA "), 500);
    try { await enviar(T.OLA); } catch (_) { return null; }
    const x = await r;
    if (x) return lerOla(x);
  }
  return null;
}

// ------------------------------------------------------------------ conectar
async function conectar() {
  limparErro();
  $("pronto").hidden = true;
  $("aparelho").hidden = true;
  $("escolha-placa").hidden = true;
  $("gravado").hidden = true;
  $("progresso").hidden = true;
  placa = null;
  ola = null;
  modo = null;
  descricao = "";
  $("atualizar").disabled = true;
  $("atualizar").hidden = false;
  await desconectar();

  let p;
  try {
    p = await navigator.serial.requestPort();
  } catch (e) {
    return;   // a pessoa fechou a janela sem escolher
  }
  $("conectar").disabled = true;
  $("estado-conexao").textContent = "Procurando o controlador… pode levar até 10 segundos.";
  await abrirApp(p);
  const o = await procurarApp(PROCURA_MS);
  if (o) {
    await mostrarApp(o);
    irPara(3);
  } else {
    await fecharApp();
    $("estado-conexao").textContent = "Encontrado, com uma versão antiga. Preparando a atualização…";
    await conectarRom(p);
    irPara(3);
  }
  $("estado-conexao").textContent = "";
  $("conectar").disabled = false;
  $("conectar").textContent = "Conectar de novo";
}

function mostrarAparelho(nome, serie, fundador, extra, aviso = false) {
  const el = $("aparelho");
  el.replaceChildren();
  el.classList.toggle("aviso", aviso);
  const linha = document.createElement("p");
  const b = document.createElement("b");
  b.textContent = nome;
  linha.append(b);
  if (serie && serie !== "-") linha.append(` · série ${serie}`);
  if (Number(fundador)) linha.append(` · Fundador nº ${fundador}`);
  el.append(linha);
  if (extra) {
    const p2 = document.createElement("p");
    p2.textContent = extra;
    el.append(p2);
  }
  el.hidden = false;
}

async function mostrarApp(o) {
  modo = "app";
  ola = o;
  log(`\nControlador respondeu: ${JSON.stringify(o)}\n`);
  const p = fw.placas[o.placa];
  if (!p) throw new ErroAviso("Este controlador não se atualiza por esta página. Fale com a DevMusic Pro.");
  descricao = `${p.nome}${o.serie && o.serie !== "-" ? `, série ${o.serie},` : ""}`;
  if (o.estado === "concluida") {
    mostrarAparelho(p.nome, o.serie, o.fundador, MOTIVOS.concluida, true);
    $("gravado").hidden = false;
    $("atualizar").hidden = true;
    acompanharReinicio(p).catch(falhou);
    return;
  }
  if (o.estado !== "ok") {
    mostrarAparelho(p.nome, o.serie, o.fundador, MOTIVOS[o.estado] || `Estado: ${o.estado}`, true);
    return;
  }
  const mesma = o.versao === fw.versao;
  mostrarAparelho(p.nome, o.serie, o.fundador,
    mesma ? `Já está na versão ${o.versao}. Dá para reinstalar, se quiser.` : `Versão atual: ${o.versao}.`);
  $("atualizar").textContent = mesma ? `Reinstalar a versão ${fw.versao}` : `Atualizar para a versão ${fw.versao}`;
  placa = o.placa;
  $("atualizar").disabled = false;
}

async function conectarRom(p) {
  modo = "rom";
  transporte = new Transport(p, false);
  loader = new ESPLoader({ transport: transporte, baudrate: BAUD_ROM, romBaudrate: 115200, terminal });
  await entrarNaRom(loader);

  if (loader.chip.CHIP_NAME !== fw.chip) {
    throw new ErroAviso(`Este aparelho não é um NanoStyle (chip ${loader.chip.CHIP_NAME}).`);
  }
  const rev = await loader.chip.getChipRevision(loader);
  if (rev < fw.rev_min || rev > fw.rev_max) {
    throw new ErroAviso(`Esta versão não serve para este aparelho (revisão do chip ${rev}). Fale com a DevMusic Pro.`);
  }
  let seg = null;
  try { seg = await loader.getSecurityInfo(true); } catch (_) { /* sem a informação: segue */ }
  if (seg && (popcount(seg.flashCryptCnt & 7) % 2 === 1 || seg.parsedFlags.SECURE_BOOT_EN)) {
    throw new ErroAviso("Este aparelho tem a memória protegida e não se atualiza por esta página. Fale com a DevMusic Pro.");
  }
  const flash = await loader.detectFlashSize();
  if (flash && flash !== fw.flash) {
    throw new ErroAviso(`Este aparelho não é um NanoStyle (memória de ${flash}).`);
  }

  const dados = await lerDadosFabrica();
  log(`\nDados de fábrica: ${dados ? `${dados.serie}, fundador ${dados.fundador}` : "(nenhum)"}\n`);
  const nota = "Versão antiga: desta vez a tela do controlador fica apagada durante a atualização. Nas próximas, ela mostra o progresso.";
  if (dados) {
    const chave = Object.keys(fw.placas).find((k) => dados.serie.startsWith(fw.placas[k].prefixo));
    if (!chave) {
      throw new ErroAviso(`O aparelho ${dados.serie} não se atualiza por esta página. Fale com a DevMusic Pro.`);
    }
    mostrarAparelho(fw.placas[chave].nome, dados.serie, dados.fundador, nota);
    descricao = `${fw.placas[chave].nome}, série ${dados.serie},`;
    placa = chave;
    $("atualizar").disabled = false;
    return;
  }
  // Sem dados de fábrica (placa de bancada): a pessoa escolhe a tela.
  const opcoes = $("opcoes-placa");
  opcoes.replaceChildren();
  for (const [k, pl] of Object.entries(fw.placas)) {
    const label = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "placa";
    radio.value = k;
    radio.addEventListener("change", () => { placa = k; descricao = pl.nome; $("atualizar").disabled = false; });
    label.append(radio, pl.nome);
    opcoes.append(label);
  }
  $("escolha-placa").hidden = false;
}

// O esptool-js 0.7.1 não grava o P4 v3.2 (conferido em 08/12/2026): o stub dele dizia que gravou e conferiu o MD5, mas a
// flash continuava igual; trocar para 921600 reabre a porta e reinicia a placa. Por isso fala direto com a ROM, sem stub
// e sem trocar de velocidade, e corrige o que falta no esptool-js para a ROM do P4 (o que o esptool.py faz):
// - SPI_ATTACH e SPI_SET_PARAMS (flash de 32 MB) antes de gravar;
// - FLASH_DEFL_BEGIN com o 5º campo (sem cifra), como o esptool-js já faz para S2/S3/C3/C2, e blocos de 1 KB;
// - o MD5 da ROM vem em texto (32 letras): o esptool-js o converte de novo para hexadecimal e a conferência falharia.
const SPI_SET_PARAMS = 0x0b;
const BLOCO_ROM = 0x400;

async function entrarNaRom(ld) {
  await ld.detectChip("default_reset");
  ld.IS_STUB = false;
  ld.FLASH_WRITE_SIZE = BLOCO_ROM;
  if (ld.chip.postConnect) await ld.chip.postConnect(ld);
  await ld.flashSpiAttach(0);
  let p = new Uint8Array(0);
  for (const v of [0, 32 * 1024 * 1024, 64 * 1024, 4096, 256, 0xffff]) p = ld._appendArray(p, ld._intToByteArray(v));
  await ld.checkCommand("configurar a flash", SPI_SET_PARAMS, p);

  ld.flashDeflBegin = async function (tamanho, compactado, endereco) {
    const W = this.FLASH_WRITE_SIZE;
    const blocos = Math.floor((compactado + W - 1) / W);
    const apagar = Math.floor((tamanho + W - 1) / W) * W;
    let d = this._appendArray(this._intToByteArray(apagar), this._intToByteArray(blocos));
    d = this._appendArray(d, this._intToByteArray(W));
    d = this._appendArray(d, this._intToByteArray(endereco));
    d = this._appendArray(d, this._intToByteArray(0));
    await this.checkCommand("começar a gravação", this.ESP_FLASH_DEFL_BEGIN, d, undefined, undefined,
      this.timeoutPerMb(this.ERASE_REGION_TIMEOUT_PER_MB, apagar));
    return blocos;
  };
  const md5Original = ld.flashMd5sum.bind(ld);
  ld.flashMd5sum = async (endereco, tamanho) => {
    const h = await md5Original(endereco, tamanho);
    if (h.length !== 64) return h;
    let t = "";
    for (let i = 0; i < 64; i += 2) t += String.fromCharCode(parseInt(h.slice(i, i + 2), 16));
    return t.toLowerCase();
  };
}

async function lerDadosFabrica() {
  const raw = new Uint8Array(16);
  const dv = new DataView(raw.buffer);
  for (let i = 0; i < 4; i++) dv.setUint32(i * 4, await loader.readReg(EFUSE_DADOS_FABRICA + i * 4), true);
  if (raw[0] !== 0x4e || raw[1] !== 0x53 || raw[2] !== 1) return null;   // "NS", formato 1
  let serie = "";
  for (let i = 4; i < 16 && raw[i] >= 0x20 && raw[i] <= 0x7e; i++) serie += String.fromCharCode(raw[i]);
  return { serie, fundador: raw[3] };
}

// ------------------------------------------------------------------ baixar
async function sha256(dados) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", dados));
}
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function baixar(parte) {
  const r = await fetch(`firmware/${parte.arquivo}`, { cache: "no-store" });
  if (!r.ok) throw new ErroAviso("Não consegui baixar o firmware. Confira a internet e tente de novo.");
  const dados = new Uint8Array(await r.arrayBuffer());
  if (dados.length !== parte.tamanho || hex(await sha256(dados)) !== parte.sha256) {
    throw new ErroAviso("O firmware baixado veio corrompido. Recarregue a página e tente de novo.");
  }
  return dados;
}

// nota: o que esperar da tela do controlador durante a atualização ({ titulo, texto }).
function comecarProgresso(nota) {
  limparErro();
  $("atualizar").disabled = true;
  $("conectar").disabled = true;
  $("gravado").hidden = true;
  $("pronto").hidden = true;
  $("progresso").hidden = false;
  $("nota-titulo").textContent = nota.titulo;
  $("nota-texto").textContent = nota.texto;
  document.body.dataset.etapa = "atualizando";
  document.querySelectorAll("input[name=placa]").forEach((r) => { r.disabled = true; });
  inicioPct = 0;
  $("etapa").textContent = "Atualizando…";
  mostrarPct(0);
  $("estado-gravacao").textContent = "Baixando o firmware…";
}

async function travarTela() {
  try { return await navigator.wakeLock?.request("screen"); } catch (_) { return null; }
}

// ------------------------------------------------------------------ atualizar com o app rodando
async function compactar(dados) {
  if (typeof CompressionStream === "undefined") return null;
  const s = new Blob([dados]).stream().pipeThrough(new CompressionStream("deflate"));   // "deflate" = formato zlib
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// Reabre a porta em outra velocidade (fechar do jeito certo não reinicia a placa) e confere se o app responde.
async function trocarVelocidade(baud) {
  const p = porta;
  await fecharApp();
  await abrirApp(p, baud);
  for (let i = 0; i < 4; i++) {
    const r = esperar((x) => x.startsWith("OLA "), 400);
    await enviar(T.OLA);
    if (await r) return true;
  }
  return false;
}

// Pede a velocidade alta; se o app não responder nela, ele mesmo volta para a do console em 3 s, e a página também.
async function acelerar() {
  if (porta.getInfo().usbVendorId === VID_USB_JTAG) return;
  const v = new Uint8Array(4);
  new DataView(v.buffer).setUint32(0, BAUD_RAPIDA, true);
  const r = await pedir(T.VELOCIDADE, v, 2000, 2);
  if (!r.startsWith("OK")) return;
  await pausa(50);
  if (await trocarVelocidade(BAUD_RAPIDA)) { log(`\n(porta a ${BAUD_RAPIDA})\n`); return; }
  log("\n(sem resposta na velocidade alta: voltando para 115200)\n");
  await pausa(3200);
  if (!(await trocarVelocidade(BAUD_APP))) throw new ErroAviso("O controlador parou de responder. Tente de novo.");
}

async function voltarVelocidade() {
  if (porta && porta.getInfo().usbVendorId !== VID_USB_JTAG) {
    await pausa(100);
    await trocarVelocidade(BAUD_APP);
  }
}

function texto(s, n) {
  const b = new Uint8Array(n);
  b.set(new TextEncoder().encode(s).subarray(0, n));
  return b;
}

async function atualizarApp() {
  if (!escritor || !placa) return;
  comecarProgresso({
    titulo: "Acompanhe também na tela do controlador.",
    texto: "Ela mostra o mesmo progresso e, no fim, o botão Reiniciar. Perto do fim ela pode piscar por alguns segundos.",
  });
  const app = fw.placas[placa].partes.find((x) => x.endereco === "0x20000");
  const img = await baixar(app);

  gravando = true;
  const trava = await travarTela();
  try {
    $("estado-gravacao").textContent = "Preparando o controlador…";
    const v2 = Number(ola?.v) >= 2;
    const z = v2 ? await compactar(img) : null;
    const envio = z || img;
    const ini = new Uint8Array(v2 ? 89 : 84);
    const dv = new DataView(ini.buffer);
    dv.setUint32(0, img.length, true);
    ini.set(await sha256(img), 4);
    ini.set(texto(placa, 16), 36);
    ini.set(texto(fw.versao, 32), 52);
    if (v2) { dv.setUint32(84, envio.length, true); ini[88] = z ? 1 : 0; }
    log(`\nEnviando ${envio.length} bytes${z ? ` (compactado de ${img.length})` : ""}\n`);
    let r = await pedir(T.INICIO, ini, 10000, 2);
    if (!r.startsWith("OK")) throw new ErroAviso(MOTIVOS[r.split(" ")[2]] || `O controlador recusou: ${r}`);
    if (v2) await acelerar();

    $("estado-gravacao").textContent = "Enviando o firmware para o controlador…";
    contarTempo();
    const t0 = Date.now();
    let ofs = 0;
    while (ofs < envio.length) {
      const n = Math.min(PEDACO, envio.length - ofs);
      const d = new Uint8Array(4 + n);
      new DataView(d.buffer).setUint32(0, ofs, true);
      d.set(envio.subarray(ofs, ofs + n), 4);
      r = await pedir(T.DADOS, d, 5000);
      if (r.startsWith("OK")) {
        ofs += n;
      } else {
        const p = r.split(" ");
        if (p[2] === "deslocamento") ofs = Number(p[3]);       // o controlador diz onde parou
        else if (p[2] !== "crc") throw new ErroAviso(MOTIVOS[p[2]] || `O controlador recusou: ${r}`);
      }
      mostrarPct(Math.floor((ofs * 80) / envio.length));   // como na tela do controlador: gravar é de 80 a 100%
    }
    log(`\nEnviado em ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);
    $("estado-gravacao").textContent = "Gravando na memória do controlador…";
    $("tempo").textContent = "uns 10 s";
    r = await pedir(T.FIM, new Uint8Array(0), 120000, 2);
    if (v2) await voltarVelocidade();   // o app volta para a velocidade do console ao terminar (bem ou mal)
    if (!r.startsWith("FIM")) throw new ErroAviso(MOTIVOS[r.split(" ")[2]] || `O controlador recusou: ${r}`);
  } finally {
    gravando = false;
    document.body.dataset.etapa = "inicio";
    try { await trava?.release(); } catch (_) { /* nada */ }
  }
  mostrarPct(100);
  $("progresso").hidden = true;
  $("gravado").hidden = false;
  $("atualizar").hidden = true;
  $("gravado").scrollIntoView({ behavior: "smooth", block: "nearest" });
  acompanharReinicio(fw.placas[placa]).catch(falhou);
}

async function pedirReinicio() {
  $("reiniciar").disabled = true;
  try { await enviar(T.REINICIA); } catch (_) { /* a porta pode já ter caído com o reinício */ }
}

// Depois do Reiniciar (na tela ou aqui): espera o controlador voltar e o app novo se confirmar.
async function acompanharReinicio(p) {
  $("reiniciar").disabled = false;
  const estado = $("estado-reinicio");
  estado.textContent = "Esperando o Reiniciar…";
  let reiniciou = false;
  const limite = Date.now() + 10 * 60 * 1000;
  aoCair = () => reconectar(p);
  while (Date.now() < limite) {
    if (!escritor) { await pausa(1000); continue; }          // a porta caiu; reconectar() a reabre
    const r = esperar((x) => x.startsWith("OLA ") || x.startsWith("REINICIANDO"), 1500);
    try { await enviar(T.OLA); } catch (_) { await pausa(1000); continue; }
    const x = await r;
    if (!x) {
      if (!reiniciou) { reiniciou = true; $("reiniciar").disabled = true; }
      estado.textContent = "Reiniciando…";
      continue;
    }
    if (x.startsWith("REINICIANDO")) { reiniciou = true; estado.textContent = "Reiniciando…"; continue; }
    const o = lerOla(x);
    if (o.estado === "concluida") { await pausa(1000); continue; }
    reiniciou = true;
    $("reiniciar").disabled = true;
    if (o.estado === "pendente") {
      estado.textContent = "Conferindo a versão nova… não tire o cabo.";
      await pausa(1500);
      continue;
    }
    aoCair = null;
    if (o.versao === fw.versao) {
      await fecharApp();
      $("gravado").hidden = true;
      $("pronto-quem").textContent = descricao || p.nome;
      $("pronto").hidden = false;
      $("atualizar").hidden = true;
      $("conectar").disabled = false;
      irPara(4);
    } else {
      throw new ErroAviso(`O controlador voltou para a versão ${o.versao}: a versão nova não subiu. Tente de novo ou fale com a DevMusic Pro.`);
    }
    return;
  }
  throw new ErroAviso("O controlador não voltou. Desligue e ligue de novo e conecte para conferir a versão.");
}

// O USB do P4 (porta de manutenção) some e volta quando o chip reinicia: reabre a mesma porta quando ela voltar.
async function reconectar(p) {
  const info = p.getInfo();
  for (let i = 0; i < 60 && aoCair; i++) {
    await pausa(1000);
    const portas = await navigator.serial.getPorts();
    const q = portas.find((x) => {
      const j = x.getInfo();
      return j.usbVendorId === info.usbVendorId && j.usbProductId === info.usbProductId;
    });
    if (!q) continue;
    try { await abrirApp(q); return; } catch (_) { /* ainda subindo */ }
  }
}

// ------------------------------------------------------------------ atualizar pela gravação de fábrica
async function atualizarRom() {
  if (!loader || !placa) return;
  comecarProgresso({
    titulo: "A tela do controlador fica apagada enquanto atualiza.",
    texto: "É normal: ela acende sozinha quando terminar. Só desta vez; nas próximas, ela mostra o progresso.",
  });
  const partes = fw.placas[placa].partes;
  const arquivos = [];
  for (const parte of partes) arquivos.push({ data: await baixar(parte), address: parseInt(parte.endereco, 16) });

  gravando = true;
  const trava = await travarTela();
  const total = arquivos.reduce((s, a) => s + a.data.length, 0);
  const antes = arquivos.map((_, i) => arquivos.slice(0, i).reduce((s, a) => s + a.data.length, 0));
  $("estado-gravacao").textContent = "Gravando na memória do controlador…";
  contarTempo();
  try {
    await loader.writeFlash({
      fileArray: arquivos,
      flashMode: "keep",
      flashFreq: "keep",
      flashSize: "keep",
      eraseAll: false,
      compress: true,
      reportProgress: (i, escrito, tam) => {
        mostrarPct(Math.floor((100 * (antes[i] + (escrito / tam) * arquivos[i].data.length)) / total));
      },
      calculateMD5Hash: md5hex,
    });
    mostrarPct(100);
    $("estado-gravacao").textContent = "Reiniciando o controlador…";
    await loader.after("hard_reset");
  } finally {
    gravando = false;
    document.body.dataset.etapa = "inicio";
    try { await trava?.release(); } catch (_) { /* nada */ }
  }
  await desconectar();
  $("estado-gravacao").textContent = "";
  $("progresso").hidden = true;
  $("pronto-quem").textContent = descricao || "O controlador";
  $("pronto").hidden = false;
  $("atualizar").hidden = true;
  $("conectar").disabled = false;
  irPara(4);
}

iniciar();
