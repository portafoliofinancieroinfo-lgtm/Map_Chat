import http from 'node:http';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { AGENTS, route } from './router.js';
import {
  buildAgyArgs,
  cleanupGitWorktree,
  createGitWorktree,
  createTaskManager,
  getMcpPresets,
  loadSelectedSkillsContext,
  origenPermitido,
  refinePrompt,
  runProcess,
  scanSkills,
  verifyAndIntegrateWorktree,
} from './mapchat.js';

const PORT = process.env.PORT || 4317;
const WORKDIR = new URL('../Workspace/', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const TIMEOUT_MS = 5 * 60_000;
const usage = { claude: 0, antigravity: 0 };
const mcp = { claude: [], antigravity: [] };
const MCP_SKILLS = ['correo', 'drive', 'figma', 'canva', 'docs', 'empleo', 'penpot'];
const taskManager = createTaskManager();

let cwd = WORKDIR;
let github = null;
const MEM = join(WORKDIR, 'memoria.json');
const readMem = async () => JSON.parse(await readFile(MEM, 'utf8').catch(() => '{"notes":"","chats":[]}'));

function run(cmd, args, input, dir = cwd, signal, onOut) {
  return runProcess(cmd, args, { cwd: dir, input, timeoutMs: TIMEOUT_MS, signal, onOut });
}

// Solo nombres y estado: las URLs pueden traer tokens y no deben llegar al navegador.
async function loadMcp() {
  const c = await run('claude', ['mcp', 'list']);
  mcp.claude = c.out.split('\n').map((l) => l.match(/^(.+?): \S*.* - \S+ (Connected)/)).filter(Boolean)
    .map((m) => ({ name: m[1].trim(), status: m[2] }));
  if (!mcp.claude.length) console.error('claude mcp list sin servidores:', c.code, (c.out + c.err).slice(0, 400));
  const a = await run('agy', ['mcp', 'list']);
  mcp.antigravity = a.out.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((col) => col.length >= 3)
    .map((col) => ({ name: col[0], status: col[2] }));
}

const BLOCKED = ['send_message', 'forward', 'reply', 'trash_message', 'trash_thread', 'trash_file', 'share_file',
  'delete_draft', 'delete_label', 'mark_message_spam', 'mark_thread_spam'];

function claudeArgs(agent, useMcp, allowEdits, targetDir = cwd) {
  const servers = useMcp ? mcp.claude.map((s) => 'mcp__' + s.name.replace(/[^A-Za-z0-9_-]/g, '_')) : [];
  const args = ['-p', '--model', agent.model, '--output-format', 'stream-json', '--include-partial-messages', '--verbose', '--add-dir', WORKDIR, '--add-dir', targetDir];
  if (agent.cost === 1) args.push('--effort', 'low');
  if (!useMcp) args.push('--strict-mcp-config');
  if (allowEdits) args.push('--permission-mode', 'acceptEdits');
  const allowed = [...servers, ...(allowEdits ? ['Bash(git:*)', 'Bash(gh:*)'] : [])];
  if (allowed.length) args.push('--allowedTools', ...allowed);
  if (servers.length) args.push('--disallowedTools', ...servers.flatMap((s) => BLOCKED.map((t) => `${s}__${t}`)));
  return args;
}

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

function textOf(cli, line) {
  let j; try { j = JSON.parse(line); } catch { return null; }
  if (cli === 'claude') return j.type === 'stream_event' && j.event?.delta?.type === 'text_delta' ? j.event.delta.text : null;
  return j.event === 'step_update' && j.step_update?.step_type === 'agent_response' ? j.step_update.text_delta ?? null : null;
}

async function chat({ message, history, agentId, files, allowEdits, phase, skillIds, aislarWorktree }, signal, emit) {
  const routed = route(message, usage, allowEdits ? ['codigo'] : []);
  const manual = agentId && agentId !== 'auto';
  const agent = manual ? AGENTS.find((a) => a.id === agentId) : routed.agent;
  if (!agent) throw new Error('agente desconocido');
  const reason = manual ? 'elegido manualmente' : routed.reason;
  emit({ type: 'meta', agent: agent.id, agentName: agent.name, pool: agent.pool, reason });

  const paths = await saveFiles(files);
  const planning = phase === 'plan';
  const exec = allowEdits && !planning;

  const wtInfo = exec && aislarWorktree ? await createGitWorktree(cwd) : null;
  const execDir = wtInfo ? wtInfo.wtPath : cwd;

  const notes = ((await readMem()).notes || '').trim();
  const skillDirs = [join(WORKDIR, 'skills'), join(cwd, '.skills')];
  const skillsCtx = await loadSelectedSkillsContext(skillIds, skillDirs);

  const prompt = (notes ? `Notas permanentes del usuario (tenlas en cuenta siempre):\n${notes}\n\n` : '')
    + (skillsCtx ? `${skillsCtx}\n\n` : '')
    + `Carpeta de trabajo: ${execDir}\n\n`
    + (planning ? 'Responde SOLO con un plan numerado de pasos concretos (qué archivos tocarías y qué comandos correrías). No ejecutes nada ni modifiques archivos.\n\nTarea: ' : '')
    + buildPrompt(message, history)
    + (paths.length ? `\n\nArchivos adjuntos (léelos):\n${paths.join('\n')}` : '');

  const useMcp = !planning && routed.need.some((s) => MCP_SKILLS.includes(s));
  let text = '', buf = '';
  const onOut = (d) => {
    buf += d;
    const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { const t = textOf(agent.cli, l); if (t) { text += t; emit({ type: 'text', t }); } }
  };

  let r;
  try {
    r = agent.cli === 'claude'
      ? await run('claude', claudeArgs(agent, useMcp, exec, execDir), prompt, execDir, signal, onOut)
      : await run('agy', buildAgyArgs(agent, prompt, execDir, WORKDIR, exec), null, execDir, signal, onOut);
  } catch (err) {
    if (wtInfo) await cleanupGitWorktree(wtInfo, true);
    throw err;
  }

  usage[agent.pool] += agent.cost;
  if (!text.trim()) {
    text = (r.err.trim() || r.out.split('\n').map((l) => {
      try { const j = JSON.parse(l); return j.result?.error || (typeof j.result === 'string' ? j.result : ''); } catch { return ''; }
    }).join('').trim()) || `(sin salida, código ${r.code})`;
  }

  let diff = '';
  let worktree = null;
  if (wtInfo) {
    if (signal.aborted || r.code !== 0) {
      await cleanupGitWorktree(wtInfo, true);
      worktree = { isolated: true, merged: false, discarded: true, branch: wtInfo.branch, validationOk: false };
    } else {
      worktree = await verifyAndIntegrateWorktree(wtInfo);
      diff = worktree.diff || '';
    }
  } else if (exec && !signal.aborted) {
    diff = (await run('git', ['status', '--short'], null, cwd)).out.trim();
  }

  emit({ type: 'done', ok: r.code === 0, text, usage, diff, worktree });
}

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

async function readJsonBody(req, res) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 30_000_000) {
      send(res, 413, { error: 'demasiado grande (máx ~20 MB)' });
      return null;
    }
  }
  return JSON.parse(body || '{}');
}

http.createServer(async (req, res) => {
  if (!origenPermitido(req.headers)) return send(res, 403, { error: 'Origen no permitido' });
  try {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/') {
      return send(res, 200, await readFile(new URL('./index.html', import.meta.url)), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && urlPath === '/api/state') {
      return send(res, 200, { agents: AGENTS, mcp, usage, cwd, github });
    }
    if (req.method === 'GET' && urlPath === '/api/memory') {
      return send(res, 200, await readMem());
    }
    if (req.method === 'GET' && urlPath === '/api/skills') {
      const skills = await scanSkills([join(WORKDIR, 'skills'), join(cwd, '.skills')]);
      return send(res, 200, { skills });
    }
    if (req.method === 'GET' && urlPath === '/api/mcp/presets') {
      return send(res, 200, getMcpPresets());
    }
    if (req.method === 'GET' && urlPath === '/api/tareas') {
      return send(res, 200, { tareas: taskManager.listTasks() });
    }
    const streamMatch = req.method === 'GET' && urlPath.match(/^\/api\/tareas\/([^/]+)\/stream$/);
    if (streamMatch) {
      const task = taskManager.getTask(decodeURIComponent(streamMatch[1]));
      if (!task) return send(res, 404, { error: 'tarea no encontrada' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const writeEv = (obj) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };
      if (task.output) writeEv({ type: 'out', chunk: task.output });
      if (task.status !== 'running') {
        writeEv({ type: 'done', status: task.status, code: task.code });
        return res.end();
      }
      const listener = (ev) => {
        writeEv(ev);
        if (ev.type === 'done' && !res.writableEnded) res.end();
      };
      task.listeners.add(listener);
      res.on('close', () => task.listeners.delete(listener));
      return;
    }

    if (req.method !== 'POST') return send(res, 404, { error: 'no encontrado' });

    const data = await readJsonBody(req, res);
    if (data === null) return;

    if (urlPath === '/api/memory') {
      if (!Array.isArray(data.chats)) return send(res, 400, { error: 'chats inválido' });
      await writeFile(MEM, JSON.stringify({ notes: String(data.notes || '').slice(0, 4000), chats: data.chats }));
      return send(res, 200, { ok: true });
    }
    if (urlPath === '/api/folder') {
      await setFolder(data.path || (await pickFolder()) || cwd);
      return send(res, 200, { cwd });
    }
    if (urlPath === '/api/clone') {
      await cloneRepo(String(data.repo || '').trim());
      return send(res, 200, { cwd });
    }
    if (urlPath === '/api/refinar') {
      if (typeof data.prompt !== 'string' || !data.prompt.trim()) return send(res, 400, { error: 'prompt vacío' });
      return send(res, 200, refinePrompt(data.prompt, data.cwd || cwd));
    }
    if (urlPath === '/api/tareas') {
      const task = taskManager.startTask({
        command: data.command,
        args: Array.isArray(data.args) ? data.args : [],
        cwd: data.cwd || cwd,
        label: data.label,
      });
      return send(res, 200, { ok: true, tarea: task });
    }
    const stopMatch = urlPath.match(/^\/api\/tareas\/([^/]+)\/stop$/);
    if (stopMatch) {
      const tarea = taskManager.stopTask(decodeURIComponent(stopMatch[1]));
      if (!tarea) return send(res, 404, { error: 'tarea no encontrada' });
      return send(res, 200, { ok: true, tarea });
    }
    if (urlPath === '/api/chat') {
      if (typeof data.message !== 'string' || !data.message.trim()) return send(res, 400, { error: 'mensaje vacío' });
      const ac = new AbortController();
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
  console.log(`Map_Chat (Agent Switch) en http://127.0.0.1:${PORT}`);
  run('gh', ['api', 'user', '--jq', '.login'], null, WORKDIR).then((r) => { github = r.code === 0 ? r.out.trim() : null; });
  await loadMcp().catch((e) => console.error('MCP:', e.message));
  console.log('MCP claude:', mcp.claude.map((s) => s.name).join(', '));
  console.log('MCP antigravity:', mcp.antigravity.map((s) => s.name).join(', '));
});
