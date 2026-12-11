import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import { basename, join, resolve } from 'node:path';

// --- 1. Resolución segura de CLI en Windows (shell: false para .exe, shell: true solo para .cmd/.bat) ---

export function resolveCliCommand(cmd, platform = process.platform, env = process.env) {
  const raw = String(cmd || '').trim();
  if (!raw) return { executable: raw, shell: false };

  if (platform !== 'win32') {
    return { executable: raw, shell: false };
  }

  let resolved = raw;
  if (!/[\\/]/.test(raw) && !/\.(exe|cmd|bat|com)$/i.test(raw)) {
    if (raw.toLowerCase() === 'agy') {
      const localAgy = join(env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
      if (localAgy && existsSync(localAgy)) resolved = localAgy;
    }
    if (resolved === raw) {
      const pathDirs = (env.PATH || env.Path || '').split(';').filter(Boolean);
      const exts = ['.exe', '.cmd', '.bat', '.com'];
      outer: for (const dir of pathDirs) {
        for (const ext of exts) {
          const candidate = join(dir, raw + ext);
          if (existsSync(candidate)) {
            resolved = candidate;
            break outer;
          }
        }
      }
    }
  }

  const shell = /\.(cmd|bat)$/i.test(resolved);
  return { executable: resolved, shell };
}

export function buildAgyArgs(agent, prompt, cwd, workdir, exec = false) {
  return [
    '-p', prompt,
    '--model', agent.model,
    '--disable-slash-commands',
    '--output-format', 'stream-json',
    '--add-dir', cwd,
    '--add-dir', workdir,
    ...(exec ? ['--mode', 'auto'] : []),
  ];
}

// --- 2. Catálogo de Skills activables ---

function parseSkillMarkdown(text, fallbackId, filePath, origin) {
  let nombre = fallbackId;
  let descripcion = '';
  const fm = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (key === 'name' && val) nombre = val;
      else if (key === 'description' && val) descripcion = val;
    }
  }
  if (!descripcion) {
    const body = text.replace(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/, '').trim().split(/\r?\n/);
    const first = body.find((l) => l.trim());
    descripcion = first ? first.replace(/^#+\s*/, '').trim() : 'Skill local';
  }
  return {
    id: fallbackId,
    nombre: nombre.slice(0, 80),
    descripcion: descripcion.slice(0, 220),
    ruta: filePath,
    origen: origin,
  };
}

export async function scanSkills(extraDirs = []) {
  const candidates = [
    ...extraDirs,
    join(os.homedir(), '.gemini', 'config', 'skills'),
  ].filter(Boolean);

  const seen = new Set();
  const skills = [];

  for (const base of candidates) {
    const st = await stat(base).catch(() => null);
    if (!st?.isDirectory()) continue;
    const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || seen.has(entry.name)) continue;
      const skillFile = join(base, entry.name, 'SKILL.md');
      const fst = await stat(skillFile).catch(() => null);
      if (!fst?.isFile()) continue;
      seen.add(entry.name);
      const text = await readFile(skillFile, 'utf8').catch(() => '');
      skills.push(parseSkillMarkdown(text, entry.name, skillFile, basename(base)));
    }
  }
  return skills;
}

export async function loadSelectedSkillsContext(skillIds = [], extraDirs = [], maxCharsPerSkill = 3500) {
  if (!Array.isArray(skillIds) || !skillIds.length) return '';
  const catalog = await scanSkills(extraDirs);
  const byId = new Map(catalog.map((s) => [s.id, s]));
  const blocks = [];
  for (const id of skillIds) {
    const item = byId.get(String(id || '').trim());
    if (!item) continue;
    const raw = await readFile(item.ruta, 'utf8').catch(() => '');
    if (raw.trim()) {
      blocks.push(`[Skill activa: ${item.id}]\n${raw.slice(0, maxCharsPerSkill)}`);
    }
  }
  return blocks.join('\n\n');
}

// --- 3. Refinador de prompts y evaluador de riesgo ---

const HIGH_RISK_WORDS = [
  'seguridad', 'auth', 'autenticacion', 'autenticación', 'pagos', 'migracion', 'migración',
  'base de datos', 'sqlite', 'arquitectura', 'refactor', 'produccion', 'producción', 'permisos', 'token',
];

const MEDIUM_RISK_WORDS = [
  'codigo', 'código', 'api', 'endpoint', 'ui', 'bug', 'error', 'test',
  'componente', 'funcion', 'función', 'corregir', 'corrige', 'editar', 'edita',
];

export function evaluateRisk(prompt) {
  const low = String(prompt || '').toLowerCase();
  let nivel = 'bajo';
  if (HIGH_RISK_WORDS.some((w) => low.includes(w))) nivel = 'alto';
  else if (MEDIUM_RISK_WORDS.some((w) => low.includes(w))) nivel = 'medio';

  const poolRecomendado = nivel === 'alto' ? 'claude' : 'antigravity';
  const motivo = nivel === 'alto'
    ? 'Riesgo alto: conviene plan previo, revisión estricta o aislamiento en git worktree.'
    : nivel === 'medio'
      ? 'Riesgo medio: se recomienda validar con tests o revisión de diff antes de cerrar.'
      : 'Riesgo bajo: apto para ejecución rápida y económica.';
  return { nivel_riesgo: nivel, pool_recomendado: poolRecomendado, motivo };
}

export function refinePrompt(prompt, targetDir = '') {
  const original = String(prompt || '').trim();
  if (!original) throw new Error('El prompt no puede estar vacío.');

  const lines = original
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const unique = [];
  const seen = new Set();
  const redundancias = [];

  for (const ln of lines) {
    const key = ln.toLowerCase();
    if (seen.has(key)) {
      redundancias.push(`Línea repetida eliminada: "${ln.slice(0, 60)}"`);
      continue;
    }
    seen.add(key);
    unique.push(ln);
  }

  const preguntas = [];
  if (unique.join(' ').length < 35) {
    preguntas.push('¿Qué resultado exacto o criterio de verificación esperas al terminar?');
  }
  if (!String(targetDir || '').trim()) {
    preguntas.push('¿Se aplica sobre la carpeta de trabajo actual o sobre otro proyecto?');
  }

  let promptRefinado = unique.join('\n');
  if (String(targetDir || '').trim()) {
    promptRefinado += `\nContexto objetivo: ${String(targetDir).trim()}`;
  }

  const enrutamiento = evaluateRisk(original);
  const planSeco = [
    '1. Confirmar alcance exacto y archivos afectados (sin editar todavía).',
    enrutamiento.nivel_riesgo === 'alto'
      ? '2. Ejecutar el cambio en entorno aislado (git worktree) respetando contratos.'
      : '2. Ejecutar el cambio propuesto sobre el objetivo indicado.',
    '3. Verificar resultado con pruebas automatizadas o revisión de diff antes de integrar.',
  ];

  return {
    ok: true,
    prompt_refinado: promptRefinado,
    preguntas: preguntas.slice(0, 4),
    plan_seco: planSeco,
    redundancias_detectadas: redundancias,
    enrutamiento,
  };
}

// --- 4. Aislamiento con git worktree + verificación ---

export function runProcess(cmd, args, { cwd, input = null, timeoutMs = 5 * 60_000, signal, onOut, onErr, shell } = {}) {
  return new Promise((resolvePromise) => {
    const resolved = resolveCliCommand(cmd);
    const useShell = typeof shell === 'boolean' ? shell : resolved.shell;
    const p = spawn(resolved.executable, args, {
      cwd,
      windowsHide: true,
      signal,
      shell: useShell,
    });
    let out = '';
    let err = '';
    const timer = timeoutMs > 0 ? setTimeout(() => p.kill(), timeoutMs) : null;
    p.stdout?.setEncoding('utf8');
    p.stderr?.setEncoding('utf8');
    p.stdout?.on('data', (d) => { out += d; onOut?.(d); });
    p.stderr?.on('data', (d) => { err += d; onErr?.(d); });
    p.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: -1, out, err: e.message });
    });
    p.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code, out, err });
    });
    if (p.stdin) {
      if (input != null) p.stdin.end(input);
      else p.stdin.end();
    }
  });
}

async function gitExec(cwd, args) {
  return runProcess('git', ['-c', 'user.name=Map_Chat', '-c', 'user.email=map-chat@local', ...args], {
    cwd,
    timeoutMs: 60_000,
  });
}

export async function detectValidationCommand(dir) {
  const pkgPath = join(dir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8').catch(() => '{}'));
    if (pkg?.scripts?.test && !String(pkg.scripts.test).includes('no test specified')) {
      return { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['test'], label: 'npm test' };
    }
  }
  const hasPy = existsSync(join(dir, 'pyproject.toml')) || existsSync(join(dir, 'pytest.ini')) || existsSync(join(dir, 'tests'));
  if (hasPy) {
    return { cmd: 'pytest', args: ['-q'], label: 'pytest' };
  }
  return null;
}

export async function createGitWorktree(baseDir) {
  const top = await gitExec(baseDir, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0 || !top.out.trim()) return null;
  const repoRoot = resolve(top.out.trim());
  const head = await gitExec(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (head.code !== 0) return null;

  const ts = Date.now();
  const branch = `mapchat-${ts}`;
  const parentTmp = await mkdtemp(join(os.tmpdir(), 'mapchat-wt-'));
  const wtPath = join(parentTmp, 'wt');
  const add = await gitExec(repoRoot, ['worktree', 'add', '-b', branch, wtPath]);
  if (add.code !== 0) {
    await rm(parentTmp, { recursive: true, force: true }).catch(() => {});
    return null;
  }
  return { repoRoot, wtPath, parentTmp, branch };
}

export async function cleanupGitWorktree(wtInfo, deleteBranch = true) {
  if (!wtInfo) return;
  await gitExec(wtInfo.repoRoot, ['worktree', 'remove', '--force', wtInfo.wtPath]);
  await rm(wtInfo.parentTmp, { recursive: true, force: true }).catch(() => {});
  await gitExec(wtInfo.repoRoot, ['worktree', 'prune']);
  if (deleteBranch) {
    await gitExec(wtInfo.repoRoot, ['branch', '-D', wtInfo.branch]);
  }
}

export async function verifyAndIntegrateWorktree(wtInfo, customValidator = null) {
  const status = await gitExec(wtInfo.wtPath, ['status', '--short']);
  const changed = status.out.trim();
  if (!changed) {
    await cleanupGitWorktree(wtInfo, true);
    return { isolated: true, changed: false, merged: false, validationOk: true, branch: wtInfo.branch, diff: '' };
  }

  let validationOk = true;
  let validationOutput = '';
  let validationLabel = '';

  const validator = customValidator || (await detectValidationCommand(wtInfo.wtPath));
  if (validator) {
    validationLabel = validator.label || validator.cmd;
    const v = await runProcess(validator.cmd, validator.args, { cwd: wtInfo.wtPath, timeoutMs: 120_000 });
    validationOk = v.code === 0;
    validationOutput = (v.out + '\n' + v.err).trim().slice(-1500);
  }

  if (!validationOk) {
    await cleanupGitWorktree(wtInfo, true);
    return {
      isolated: true,
      changed: true,
      merged: false,
      discarded: true,
      validationOk: false,
      validationLabel,
      validationOutput,
      branch: wtInfo.branch,
      diff: changed,
    };
  }

  await gitExec(wtInfo.wtPath, ['add', '-A']);
  const commit = await gitExec(wtInfo.wtPath, ['commit', '-m', `Map_Chat: cambios verificados (${wtInfo.branch})`]);
  if (commit.code !== 0) {
    await cleanupGitWorktree(wtInfo, true);
    return {
      isolated: true,
      changed: true,
      merged: false,
      discarded: true,
      validationOk: true,
      error: (commit.err || commit.out).trim(),
      branch: wtInfo.branch,
      diff: changed,
    };
  }

  const merge = await gitExec(wtInfo.repoRoot, ['merge', '--no-ff', '-m', `Merge ${wtInfo.branch}`, wtInfo.branch]);
  if (merge.code === 0) {
    await cleanupGitWorktree(wtInfo, true);
    return {
      isolated: true,
      changed: true,
      merged: true,
      validationOk: true,
      validationLabel,
      validationOutput,
      branch: wtInfo.branch,
      diff: changed,
    };
  }

  await gitExec(wtInfo.repoRoot, ['merge', '--abort']);
  await cleanupGitWorktree(wtInfo, false);
  return {
    isolated: true,
    changed: true,
    merged: false,
    validationOk: true,
    error: (merge.err || merge.out).trim(),
    branch: wtInfo.branch,
    diff: changed,
  };
}

// --- 5. Cola de tareas en segundo plano + streaming en vivo ---

export function parseCommandString(input) {
  const raw = String(input || '').trim();
  if (!raw) return [];
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        current += raw[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

export function createTaskManager() {
  const tasks = new Map();
  let seq = 1;

  function startTask({ command, args = [], cwd, label = '' }) {
    const cmdStr = String(command || '').trim();
    if (!cmdStr) throw new Error('Comando vacío.');
    const id = `t-${Date.now()}-${seq++}`;
    let executable = cmdStr;
    let finalArgs = Array.isArray(args) ? [...args] : [];
    if (!finalArgs.length && /\s/.test(cmdStr)) {
      const parsed = parseCommandString(cmdStr);
      if (!parsed.length) throw new Error('Comando vacío.');
      [executable, ...finalArgs] = parsed;
    }
    const resolved = resolveCliCommand(executable);

    const proc = spawn(resolved.executable, finalArgs, {
      cwd: cwd || process.cwd(),
      windowsHide: true,
      shell: resolved.shell,
    });

    const task = {
      id,
      label: label || cmdStr,
      command: cmdStr,
      cwd: cwd || process.cwd(),
      status: 'running',
      code: null,
      startedAt: Date.now(),
      finishedAt: null,
      output: '',
      listeners: new Set(),
      proc,
    };
    tasks.set(id, task);

    const pushChunk = (chunk) => {
      task.output = (task.output + chunk).slice(-300_000);
      for (const fn of task.listeners) fn({ type: 'out', chunk });
    };
    proc.stdout?.setEncoding('utf8');
    proc.stderr?.setEncoding('utf8');
    proc.stdout?.on('data', pushChunk);
    proc.stderr?.on('data', pushChunk);
    proc.on('error', (e) => pushChunk(`\n[error] ${e.message}\n`));
    proc.on('close', (code) => {
      if (task.status === 'running') task.status = code === 0 ? 'done' : 'error';
      task.code = code;
      task.finishedAt = Date.now();
      for (const fn of task.listeners) fn({ type: 'done', status: task.status, code });
      task.listeners.clear();
    });

    return serializeTask(task);
  }

  function serializeTask(t) {
    return {
      id: t.id,
      label: t.label,
      command: t.command,
      cwd: t.cwd,
      status: t.status,
      code: t.code,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
    };
  }

  function listTasks() {
    return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 30).map(serializeTask);
  }

  function getTask(id) {
    return tasks.get(id) || null;
  }

  function stopTask(id) {
    const t = tasks.get(id);
    if (!t) return null;
    if (t.status === 'running') {
      t.status = 'stopped';
      try { t.proc.kill(); } catch {}
    }
    return serializeTask(t);
  }

  return { startTask, listTasks, getTask, stopTask };
}

// --- 6. Puente MCP hacia Map_Coding y Map_Marketing ---

export function getMcpPresets() {
  return {
    familia: [
      { id: 'map_coding', nombre: 'Map_Coding', url: 'http://127.0.0.1:8765', descripcion: 'Orquestador, código, auditoría y Studio' },
      { id: 'map_marketing', nombre: 'Map_Marketing', url: 'http://127.0.0.1:8766', descripcion: 'Campañas, copy, tendencias y publicación' },
      { id: 'map_chat', nombre: 'Map_Chat', url: 'http://127.0.0.1:4317', descripcion: 'Enrutador multi-agente Claude ↔ Antigravity' },
    ],
    mcpConfig: {
      mcpServers: {
        map_coding: {
          command: 'c:\\Proyectos\\Map_Studio\\.venv\\Scripts\\python.exe',
          args: ['-m', 'Api.mcp_stdio'],
          cwd: 'c:\\Proyectos\\Map_Studio',
        },
      },
    },
  };
}

// --- Seguridad: defensa contra CSRF y DNS rebinding (el servidor lanza procesos) ---
const HOSTS_LOCALES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function hostnameDe(valor) {
  try {
    return new URL(valor.includes('//') ? valor : `//${valor}`, 'http://x').hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Host debe ser loopback; si el navegador manda Origin, también. Curl y scripts (sin Origin) pasan.
export function origenPermitido(headers) {
  if (!HOSTS_LOCALES.has(hostnameDe(String(headers.host || '')))) return false;
  return headers.origin === undefined || HOSTS_LOCALES.has(hostnameDe(String(headers.origin)));
}
