import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { AGENTS, route } from './router.js';

const PORT = process.env.PORT || 4317;
const WORKDIR = new URL('../Workspace/', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const TIMEOUT_MS = 5 * 60_000;
// shortcut: uso en memoria, se pierde al reiniciar; pasar a archivo si se quiere historial de cuota.
const usage = { claude: 0, antigravity: 0 };
const mcp = { claude: [], antigravity: [] };
const MCP_SKILLS = ['correo', 'drive', 'figma', 'canva', 'docs', 'empleo', 'penpot'];
let cwd = WORKDIR; // carpeta de trabajo elegida en la UI
let github = null;
// Memoria entre sesiones: conversaciones + notas permanentes del usuario, en un JSON dentro de workspace.
// shortcut: se reescribe el archivo entero en cada guardado, vale para cientos de mensajes; pasar a SQLite si crece.
const MEM = join(WORKDIR, 'memoria.json');
const readMem = async () => JSON.parse(await readFile(MEM, 'utf8').catch(() => '{"notes":"","chats":[]}'));

function run(cmd, args, input, dir = cwd, signal, onOut) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: dir, windowsHide: true, signal });
    let out = '', err = '';
    const timer = setTimeout(() => p.kill(), TIMEOUT_MS);
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8'); // evita romper caracteres multibyte entre chunks
    p.stdout.on('data', (d) => { out += d; onOut?.(d); });
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}

// Solo nombres y estado: las URLs pueden traer tokens y no deben llegar al navegador.
async function loadMcp() {
  const c = await run('claude', ['mcp', 'list']);
  mcp.claude = c.out.split('\n').map((l) => l.match(/^(.+?): \S*.* - \S+ (Connected)/)).filter(Boolean)
    .map((m) => ({ name: m[1].trim(), status: m[2] }));
  if (!mcp.claude.length) console.error('claude mcp list sin servidores:', c.code, (c.out + c.err).slice(0, 400));
  const a = await run('agy', ['mcp', 'list']);
  mcp.antigravity = a.out.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 3)
    .map((c) => ({ name: c[0], status: c[2] }));
}

// Permite las MCP conectadas de Claude, pero bloquea acciones que envían o borran.
const BLOCKED = ['send_message', 'forward', 'reply', 'trash_message', 'trash_thread', 'trash_file', 'share_file',
  'delete_draft', 'delete_label', 'mark_message_spam', 'mark_thread_spam'];
function claudeArgs(agent, useMcp, allowEdits) {
  const servers = useMcp ? mcp.claude.map((s) => 'mcp__' + s.name.replace(/[^A-Za-z0-9_-]/g, '_')) : [];
  const args = ['-p', '--model', agent.model, '--output-format', 'stream-json', '--include-partial-messages', '--verbose', '--add-dir', WORKDIR];
  if (agent.cost === 1) args.push('--effort', 'low');
  if (!useMcp) args.push('--strict-mcp-config'); // no cargar MCP cuando no hacen falta: arranque ~40% más rápido
  if (allowEdits) args.push('--permission-mode', 'acceptEdits');
  const allowed = [...servers, ...(allowEdits ? ['Bash(git:*)', 'Bash(gh:*)'] : [])];
  if (allowed.length) args.push('--allowedTools', ...allowed);
  if (servers.length) args.push('--disallowedTools', ...servers.flatMap((s) => BLOCKED.map((t) => `${s}__${t}`)));
  return args;
}

// Guarda los adjuntos fuera del proyecto del usuario y devuelve sus rutas.
async function saveFiles(files = []) {
  if (!files.length) return [];
  const dir = join(WORKDIR, 'adjuntos');
  await mkdir(dir, { recursive: true });
  return Promise.all(files.map(async (f) => {
    const path = join(dir, basename(String(f.name)).replace(/[^\w.\- ]/g, '_') || 'archivo');
    await writeFile(path, Buffer.from(String(f.data), 'base64'));
    return path;
  }));
}

async function pickFolder() {
  const ps = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.Form -Property @{TopMost=$true};
    $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.SelectedPath = $env:START_DIR;
    if ($d.ShowDialog($f) -eq 'OK') { $d.SelectedPath }`;
  process.env.START_DIR = cwd;
  return (await run('powershell', ['-NoProfile', '-STA', '-Command', ps], null, WORKDIR)).out.trim();
}

async function setFolder(path) {
  if (!(await stat(path).catch(() => null))?.isDirectory()) throw new Error('la carpeta no existe: ' + path);
  cwd = path;
}

async function cloneRepo(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('usa el formato dueño/repo');
  const target = join(WORKDIR, 'repos', repo.split('/')[1]);
  if (!(await stat(target).catch(() => null))) {
    await mkdir(join(WORKDIR, 'repos'), { recursive: true });
    const r = await run('gh', ['repo', 'clone', repo, target], null, WORKDIR);
    if (r.code !== 0) throw new Error(r.err.trim() || 'no se pudo clonar');
  }
  cwd = target;
}

function buildPrompt(message, history = []) {
  const prev = history.slice(-6).map((h) => `${h.role === 'user' ? 'Usuario' : 'Asistente'}: ${h.text}`).join('\n');
  return (prev ? `Conversación previa:\n${prev}\n\nMensaje actual:\n` : '') + message;
}

// Cada línea JSON de la CLI → texto nuevo (o null). Claude: text_delta; Antigravity: step_update de agent_response.
function textOf(cli, line) {
  let j; try { j = JSON.parse(line); } catch { return null; }
  if (cli === 'claude') return j.type === 'stream_event' && j.event?.delta?.type === 'text_delta' ? j.event.delta.text : null;
  return j.event === 'step_update' && j.step_update?.step_type === 'agent_response' ? j.step_update.text_delta ?? null : null;
}

async function chat({ message, history, agentId, files, allowEdits, phase }, signal, emit) {
  const routed = route(message, usage, allowEdits ? ['codigo'] : []);
  const manual = agentId && agentId !== 'auto';
  const agent = manual ? AGENTS.find((a) => a.id === agentId) : routed.agent;
  if (!agent) throw new Error('agente desconocido');
  const reason = manual ? 'elegido manualmente' : routed.reason;
  emit({ type: 'meta', agent: agent.id, agentName: agent.name, pool: agent.pool, reason });
  const paths = await saveFiles(files);
  // Fase "plan": el agente solo propone pasos, sin editar ni usar MCP. allowEdits solo sirve aquí para elegir un agente de código.
  const planning = phase === 'plan';
  const exec = allowEdits && !planning;
  const notes = ((await readMem()).notes || '').trim();
  const prompt = (notes ? `Notas permanentes del usuario (tenlas en cuenta siempre):\n${notes}\n\n` : '') + `Carpeta de trabajo: ${cwd}\n\n` + (planning ? 'Responde SOLO con un plan numerado de pasos concretos (qué archivos tocarías y qué comandos correrías). No ejecutes nada ni modifiques archivos.\n\nTarea: ' : '') + buildPrompt(message, history) + (paths.length ? `\n\nArchivos adjuntos (léelos):\n${paths.join('\n')}` : '');
  const useMcp = !planning && routed.need.some((s) => MCP_SKILLS.includes(s));
  let text = '', buf = '';
  const onOut = (d) => {
    buf += d;
    const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { const t = textOf(agent.cli, l); if (t) { text += t; emit({ type: 'text', t }); } }
  };
  const r = agent.cli === 'claude'
    ? await run('claude', claudeArgs(agent, useMcp, exec), prompt, cwd, signal, onOut)
    : await run('agy', ['-p', prompt, '--model', agent.model, '--output-format', 'stream-json', '--add-dir', cwd, '--add-dir', WORKDIR,
        ...(exec ? ['--mode', 'auto'] : [])], null, cwd, signal, onOut); // accept-edits niega comandos en modo -p; auto los deja pasar
  usage[agent.pool] += agent.cost;
  // Sin texto en vivo (error de la CLI): muestra stderr o el resultado final.
  if (!text.trim()) text = (r.err.trim() || r.out.split('\n').map((l) => { try { const j = JSON.parse(l); return j.result?.error || (typeof j.result === 'string' ? j.result : ''); } catch { return ''; } }).join('').trim()) || `(sin salida, código ${r.code})`;
  // Si la carpeta es un repo git, muestra qué archivos cambió la ejecución.
  const diff = exec && !signal.aborted ? (await run('git', ['status', '--short'], null, cwd)).out.trim() : '';
  emit({ type: 'done', ok: r.code === 0, text, usage, diff });
}

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/') return send(res, 200, await readFile(new URL('./index.html', import.meta.url)), 'text/html; charset=utf-8');
    if (req.method === 'GET' && req.url === '/api/state') return send(res, 200, { agents: AGENTS, mcp, usage, cwd, github });
    if (req.method === 'GET' && req.url === '/api/memory') return send(res, 200, await readMem());
    if (req.method !== 'POST') return send(res, 404, { error: 'no encontrado' });
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 30_000_000) return send(res, 413, { error: 'demasiado grande (máx ~20 MB)' }); }
    const data = JSON.parse(body || '{}');
    if (req.url === '/api/memory') {
      if (!Array.isArray(data.chats)) return send(res, 400, { error: 'chats inválido' });
      await writeFile(MEM, JSON.stringify({ notes: String(data.notes || '').slice(0, 4000), chats: data.chats }));
      return send(res, 200, { ok: true });
    }
    if (req.url === '/api/folder') { await setFolder(data.path || (await pickFolder()) || cwd); return send(res, 200, { cwd }); }
    if (req.url === '/api/clone') { await cloneRepo(String(data.repo || '').trim()); return send(res, 200, { cwd }); }
    if (req.url === '/api/chat') {
      if (typeof data.message !== 'string' || !data.message.trim()) return send(res, 400, { error: 'mensaje vacío' });
      const ac = new AbortController(); // si el navegador cancela, se mata el proceso del agente
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
      const emit = (o) => res.write(JSON.stringify(o) + '\n');
      try { await chat(data, ac.signal, emit); } catch (e) { emit({ type: 'error', error: e.message }); }
      return res.end();
    }
    send(res, 404, { error: 'no encontrado' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
}).listen(PORT, '127.0.0.1', async () => {
  await mkdir(WORKDIR, { recursive: true });
  console.log(`AGENT_SWITCH en http://localhost:${PORT}`);
  run('gh', ['api', 'user', '--jq', '.login'], null, WORKDIR).then((r) => { github = r.code === 0 ? r.out.trim() : null; });
  await loadMcp().catch((e) => console.error('MCP:', e.message));
  console.log('MCP claude:', mcp.claude.map((s) => s.name).join(', '));
  console.log('MCP antigravity:', mcp.antigravity.map((s) => s.name).join(', '));
});
