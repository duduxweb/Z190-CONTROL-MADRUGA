#!/usr/bin/env node
/**
 * z190-midi-integration v1.0
 * Integra qualquer controlador MIDI (ex.: Worlde EasyControl.9) aos comandos CLI do z190-multi.js v1.14.
 *
 * ▶ Como usar (Windows/Node 18+):
 *   1) npm i easymidi minimist chokidar cross-spawn
 *   2) Tenha o z190-multi.js v1.14 no mesmo diretório (ou ajuste Z190_CLI_PATH abaixo)
 *   3) (Opcional) Crie portas virtuais com loopMIDI/rtpMIDI. Selecione sua porta de entrada com --in "Nome da Porta"
 *   4) Rode:
 *      node z190-midi.js --ips 192.168.9.105,192.168.9.106 --in "EasyControl 9" --config midi-mapping.json
 *
 * ▶ Conceito
 *   - Lê eventos MIDI (note on/off, CC, pitch bend, program change)
 *   - Converte em comandos arbitrários (strings) que serão executados via z190-multi.js (v1.14) por spawn
 *   - Suporta placeholders e escalas para transformar 0..127 em faixas (ex.: -300..+300)
 *   - Hot‑reload do arquivo de mapeamento (salvou o JSON, aplica em ~1s)
 *   - Debounce de flood (limite por mensagem)
 *
 * ▶ Exemplo de midi-mapping.json (cole num arquivo ao lado):
 * {
 *   "$schema": "inline",
 *   "global": {
 *     "ips": ["192.168.9.105"],
 *     "z190Cli": "./z190-multi.js",
 *     "debounceMs": 40
 *   },
 *   "bindings": [
 *     {
 *       "type": "note",
 *       "channel": 0,
 *       "number": 20,
 *       "on": {
 *         "cmd": "wb-mode \"Memory A\""
 *       },
 *       "off": {
 *         "cmd": "wb-mode \"Memory B\""
 *       },
 *       "label": "Alterna WB A/B"
 *     },
 *     {
 *       "type": "cc",
 *       "channel": 0,
 *       "number": 14,
 *       "scale": { "inMin": 0, "inMax": 127, "outMin": -300, "outMax": 300, "round": 1 },
 *       "onChange": {
 *         "cmd": "wb-k-snap {scaled}",
 *         "throttleMs": 120
 *       },
 *       "label": "WB Kelvin Snap (±)"
 *     },
 *     {
 *       "type": "cc",
 *       "channel": 0,
 *       "number": 1,
 *       "scale": { "inMin": 0, "inMax": 127, "outMin": -99, "outMax": 99, "round": 0 },
 *       "deadzone": 2,
 *       "onChange": { "cmd": "iris-step {sign}", "throttleMs": 80 },
 *       "label": "Iris step (usa apenas o sinal)"
 *     },
 *     {
 *       "type": "note",
 *       "channel": 0,
 *       "number": 40,
 *       "on": { "cmd": "af-toggle" },
 *       "label": "AutoFocus toggle"
 *     },
 *     {
 *       "type": "pitch",
 *       "channel": 0,
 *       "scale": { "inMin": 0, "inMax": 16383, "outMin": -30, "outMax": 30, "round": 0 },
 *       "onChange": { "cmd": "zoom-var {scaled}", "throttleMs": 60 },
 *       "label": "Zoom variável (‑30..+30)"
 *     }
 *   ]
 * }
 *
 * ▶ Placeholders disponíveis em cmd:
 *   {value}  → valor bruto recebido (0..127 para CC/Note; 0..16383 para pitch)
 *   {scaled} → valor mapeado pela seção "scale"
 *   {sign}   → -1, 0, +1 conforme (valor - centro)
 *
 * ▶ Dicas
 *   - Para usar várias câmeras: --ips 192.168.9.105,192.168.9.106
 *   - Para descobrir nomes de portas MIDI: node z190-midi.js --list
 */

const path = require('path');
const fs = require('fs');
const minimist = require('minimist');
const chokidar = require('chokidar');
const spawn = require('cross-spawn');
let easymidi;
try { easymidi = require('easymidi'); } catch (e) {
  console.error('\u274C Dependência "easymidi" não encontrada. Rode: npm i easymidi');
  process.exit(1);
}

const argv = minimist(process.argv.slice(2), {
  string: ['ips', 'in', 'out', 'config'],
  boolean: ['list', 'verbose'],
  default: { verbose: true }
});

const Z190_CLI_PATH = argv.z190 || './z190-multi.js';
const CAMERA_IPS = (argv.ips || '').split(',').map(s => s.trim()).filter(Boolean);
const MIDI_IN_NAME = argv.in || null;
const MIDI_OUT_NAME = argv.out || null;
const CONFIG_PATH = argv.config || path.resolve(process.cwd(), 'midi-mapping.json');
const VERBOSE = !!argv.verbose;

function log(...a){ if(VERBOSE) console.log('[MIDI-Z190]', ...a); }

function listPorts() {
  const inputs = easymidi.getInputs();
  const outputs = easymidi.getOutputs();
  console.log('\nEntradas MIDI disponíveis:');
  inputs.forEach((n,i)=>console.log(`  [${i}] ${n}`));
  console.log('\nSaídas MIDI disponíveis:');
  outputs.forEach((n,i)=>console.log(`  [${i}] ${n}`));
  console.log('\nUse --in "Nome exato" e --out "Nome exato" para selecionar.');
}

if (argv.list) {
  listPorts();
  process.exit(0);
}

if (!CAMERA_IPS.length) {
  console.error('\u26A0\uFE0F  Defina as IPs com --ips 192.168.x.x[,192.168.x.y]');
  process.exit(1);
}

// Estado
let cfg = {
  global: { ips: CAMERA_IPS, z190Cli: Z190_CLI_PATH, debounceMs: 30 },
  bindings: []
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const txt = fs.readFileSync(CONFIG_PATH, 'utf8');
      const json = JSON.parse(txt);
      if (json.global?.ips && !argv.ips) cfg.global.ips = json.global.ips;
      if (json.global?.z190Cli && !argv.z190) cfg.global.z190Cli = json.global.z190Cli;
      if (json.global?.debounceMs != null) cfg.global.debounceMs = json.global.debounceMs;
      cfg.bindings = Array.isArray(json.bindings) ? json.bindings : [];
      log('Config carregada de', CONFIG_PATH, `(${cfg.bindings.length} bindings)`);
    } else {
      log('Sem arquivo de config, usando defaults embutidos.');
    }
  } catch (e) {
    console.error('Erro ao carregar config:', e.message);
  }
}
loadConfig();

// Hot-reload
chokidar.watch(CONFIG_PATH, { ignoreInitial: true }).on('all', (evt)=>{
  log('Mudança detectada no config, recarregando...');
  loadConfig();
});

// Abre portas MIDI
const inPorts = easymidi.getInputs();
const outPorts = easymidi.getOutputs();
let input, output;
try {
  input = MIDI_IN_NAME ? new easymidi.Input(MIDI_IN_NAME) : new easymidi.Input(inPorts[0]);
} catch (e) {
  console.error('\u274C Não foi possível abrir a entrada MIDI. Use --list e escolha um nome válido.');
  process.exit(1);
}

try {
  if (MIDI_OUT_NAME) output = new easymidi.Output(MIDI_OUT_NAME);
} catch (e) {
  console.warn('\u26A0\uFE0F Não foi possível abrir a saída MIDI (LED/feedback desativado).');
}

log('Usando entrada MIDI:', input.name);
if (output) log('Usando saída MIDI:', output.name);

// Util: throttle/debounce por chave
const lastSent = new Map();
function canSend(key, ms){
  const now = Date.now();
  const last = lastSent.get(key) || 0;
  if (now - last >= ms) { lastSent.set(key, now); return true; }
  return false;
}

function scaleValue(v, scale) {
  if (!scale) return v;
  const inMin = scale.inMin ?? 0;
  const inMax = scale.inMax ?? 127;
  const outMin = scale.outMin ?? 0;
  const outMax = scale.outMax ?? 127;
  const clamped = Math.max(inMin, Math.min(inMax, v));
  const ratio = (clamped - inMin) / (inMax - inMin || 1);
  let out = outMin + ratio * (outMax - outMin);
  if (typeof scale.round === 'number') out = Math.round(out / Math.max(1, scale.round)) * Math.max(1, scale.round);
  return out;
}

function signFrom(v, center=64, dead=0){
  const d = v - center;
  if (Math.abs(d) <= dead) return 0;
  return d > 0 ? 1 : -1;
}

function buildCommand(template, ctx){
  return template
    .replaceAll('{value}', String(ctx.value))
    .replaceAll('{scaled}', String(ctx.scaled))
    .replaceAll('{sign}', String(ctx.sign));
}

function execZ190(cmdString, ips) {
  const args = cmdString.trim().split(/\s+/);
  // Garante CLI: node z190-multi.js <cmd...> --ips ip1,ip2
  const cli = path.resolve(cfg.global.z190Cli || Z190_CLI_PATH);
  const ipsArg = ['--ips', ips.join(',')];
  const child = spawn('node', [cli, ...args, ...ipsArg], { stdio: 'inherit' });
  child.on('error', err => console.error('Erro ao executar z190 CLI:', err.message));
}

function matchBinding(msg) {
  return cfg.bindings.find(b => {
    if (b.type !== msg.type) return false;
    if (b.channel != null && Number(b.channel) !== Number(msg.channel)) return false;
    if (msg.type === 'note' || msg.type === 'cc') {
      if (b.number != null && Number(b.number) !== Number(msg.number)) return false;
    }
    return true;
  });
}

function handleEvent(bind, ctx){
  // Debounce/throttle
  const throttle = bind.onChange?.throttleMs ?? bind.on?.throttleMs ?? bind.off?.throttleMs ?? cfg.global.debounceMs || 20;
  const key = `${bind.type}:${bind.channel}:${bind.number ?? 'x'}`;
  if (!canSend(key, throttle)) return;

  // Seleciona a ação
  let action = null;
  if (ctx.kind === 'change' && bind.onChange?.cmd) action = bind.onChange;
  else if (ctx.kind === 'on' && bind.on?.cmd) action = bind.on;
  else if (ctx.kind === 'off' && bind.off?.cmd) action = bind.off;

  if (!action) return; // nada a fazer

  const cmd = buildCommand(action.cmd, ctx);
  log('→', bind.label || '', cmd);
  execZ190(cmd, cfg.global.ips);
}

// Listeners
input.on('noteon', (e)=>{
  const msg = { type: 'note', channel: e.channel, number: e.note, value: e.velocity };
  const bind = matchBinding(msg);
  if (!bind) return;
  const scaled = scaleValue(msg.value, bind.scale);
  const ctx = { kind: 'on', value: msg.value, scaled, sign: signFrom(msg.value, 1, bind.deadzone||0) };
  handleEvent(bind, ctx);
});

input.on('noteoff', (e)=>{
  const msg = { type: 'note', channel: e.channel, number: e.note, value: 0 };
  const bind = matchBinding(msg);
  if (!bind) return;
  const scaled = scaleValue(0, bind.scale);
  const ctx = { kind: 'off', value: 0, scaled, sign: 0 };
  handleEvent(bind, ctx);
});

input.on('cc', (e)=>{
  const msg = { type: 'cc', channel: e.channel, number: e.controller, value: e.value };
  const bind = matchBinding(msg);
  if (!bind) return;
  const scaled = scaleValue(msg.value, bind.scale);
  const ctx = { kind: 'change', value: msg.value, scaled, sign: signFrom(msg.value, 64, bind.deadzone||0) };
  handleEvent(bind, ctx);
});

input.on('pitch', (e)=>{
  const msg = { type: 'pitch', channel: e.channel, value: e.value };
  const bind = cfg.bindings.find(b => b.type === 'pitch' && (b.channel == null || Number(b.channel) === Number(e.channel)) );
  if (!bind) return;
  const scaled = scaleValue(msg.value, bind.scale || { inMin: 0, inMax: 16383, outMin: 0, outMax: 127 });
  const ctx = { kind: 'change', value: msg.value, scaled, sign: signFrom(msg.value, 8192, bind.deadzone||0) };
  handleEvent(bind, ctx);
});

input.on('program', (e)=>{
  const msg = { type: 'program', channel: e.channel, value: e.number };
  const bind = cfg.bindings.find(b => b.type === 'program' && (b.channel == null || Number(b.channel) === Number(e.channel)) );
  if (!bind) return;
  const scaled = scaleValue(msg.value, bind.scale);
  const ctx = { kind: 'change', value: msg.value, scaled, sign: 0 };
  handleEvent(bind, ctx);
});

process.on('SIGINT', ()=>{ log('Encerrando...'); input.close(); if (output) output.close(); process.exit(0); });
