import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import {
  buildAgyArgs,
  createGitWorktree,
  createTaskManager,
  getMcpPresets,
  loadSelectedSkillsContext,
  origenPermitido,
  refinePrompt,
  resolveCliCommand,
  scanSkills,
  verifyAndIntegrateWorktree,
} from './mapchat.js';

test('resolveCliCommand usa shell:false para .exe y shell:true solo para .cmd/.bat en Windows', () => {
  assert.equal(resolveCliCommand('C:\\tools\\agy.exe', 'win32', {}).shell, false);
  assert.equal(resolveCliCommand('C:\\tools\\claude.cmd', 'win32', {}).shell, true);
  assert.equal(resolveCliCommand('C:\\tools\\run.bat', 'win32', {}).shell, true);
  assert.equal(resolveCliCommand('agy', 'linux', {}).shell, false);
});

test('buildAgyArgs incluye --disable-slash-commands y --mode auto solo en exec', () => {
  const argsRead = buildAgyArgs({ model: 'gemini-4-neon-medium' }, 'hola', 'C:\\proj', 'C:\\work', false);
  assert.ok(argsRead.includes('--disable-slash-commands'));
  assert.ok(!argsRead.includes('--mode'));

  const argsExec = buildAgyArgs({ model: 'gemini-4-neon-medium' }, 'edita', 'C:\\proj', 'C:\\work', true);
  assert.ok(argsExec.includes('--disable-slash-commands'));
  assert.ok(argsExec.includes('--mode'));
  assert.ok(argsExec.includes('auto'));
});

test('scanSkills escanea directorios locales, parsea frontmatter y evita duplicados', async () => {
  const tmp = await mkdtemp(join(os.tmpdir(), 'mapchat-skills-'));
  try {
    const dirA = join(tmp, 'a');
    const dirB = join(tmp, 'b');
    await mkdir(join(dirA, 'mi-skill'), { recursive: true });
    await mkdir(join(dirB, 'mi-skill'), { recursive: true });
    await mkdir(join(dirB, 'otra-skill'), { recursive: true });

    await writeFile(
      join(dirA, 'mi-skill', 'SKILL.md'),
      '---\nname: Mi Skill Pro\ndescription: Audita contratos\n---\nContenido detallado.\n',
    );
    await writeFile(join(dirB, 'mi-skill', 'SKILL.md'), '---\nname: Duplicada\n---\n');
    await writeFile(join(dirB, 'otra-skill', 'SKILL.md'), '# Titulo directo\nCuerpo.');

    const list = await scanSkills([dirA, dirB]);
    const mine = list.filter((s) => s.id === 'mi-skill' || s.id === 'otra-skill');
    assert.equal(mine.length, 2);
    assert.equal(mine.find((s) => s.id === 'mi-skill').nombre, 'Mi Skill Pro');
    assert.equal(mine.find((s) => s.id === 'mi-skill').descripcion, 'Audita contratos');
    assert.equal(mine.find((s) => s.id === 'otra-skill').descripcion, 'Titulo directo');

    const ctx = await loadSelectedSkillsContext(['mi-skill'], [dirA]);
    assert.match(ctx, /\[Skill activa: mi-skill\]/);
    assert.match(ctx, /Contenido detallado/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('refinePrompt limpia redundancias, evalua riesgo y arma plan seco', () => {
  assert.throws(() => refinePrompt('   '), /vacío/);
  const r = refinePrompt('Revisa seguridad y auth en api\nRevisa seguridad y auth en api\n', 'C:\\repo');
  assert.equal(r.ok, true);
  assert.equal(r.enrutamiento.nivel_riesgo, 'alto');
  assert.equal(r.enrutamiento.pool_recomendado, 'claude');
  assert.equal(r.redundancias_detectadas.length, 1);
  assert.equal(r.plan_seco.length, 3);
  assert.match(r.prompt_refinado, /Contexto objetivo: C:\\repo/);
});

test('git worktree: hace merge si validacion pasa y descarta limpio si falla', async () => {
  const repo = await mkdtemp(join(os.tmpdir(), 'mapchat-git-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@local', ...args], {
    cwd: repo,
    encoding: 'utf8',
  });
  try {
    git('init');
    await writeFile(join(repo, 'app.txt'), 'v1\n');
    git('add', '-A');
    git('commit', '-m', 'init');

    // Caso 1: validación pasa -> mergea a main/master
    const wt1 = await createGitWorktree(repo);
    assert.ok(wt1 && existsSync(wt1.wtPath));
    await writeFile(join(wt1.wtPath, 'app.txt'), 'v2\n');
    const res1 = await verifyAndIntegrateWorktree(wt1, {
      cmd: process.execPath,
      args: ['-e', 'process.exit(0)'],
      label: 'node-ok',
    });
    assert.equal(res1.merged, true);
    assert.equal(res1.validationOk, true);
    assert.equal((await readFile(join(repo, 'app.txt'), 'utf8')).trim(), 'v2');

    // Caso 2: validación falla -> descarta limpio y no toca repo base
    const wt2 = await createGitWorktree(repo);
    assert.ok(wt2);
    await writeFile(join(wt2.wtPath, 'app.txt'), 'roto\n');
    const res2 = await verifyAndIntegrateWorktree(wt2, {
      cmd: process.execPath,
      args: ['-e', 'process.exit(1)'],
      label: 'node-fail',
    });
    assert.equal(res2.merged, false);
    assert.equal(res2.discarded, true);
    assert.equal(res2.validationOk, false);
    assert.equal((await readFile(join(repo, 'app.txt'), 'utf8')).trim(), 'v2');
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('createTaskManager ejecuta tareas en segundo plano y permite detenerlas', async () => {
  const tm = createTaskManager();
  const t1 = tm.startTask({
    command: process.execPath,
    args: ['-e', 'console.log("hola-tarea")'],
    label: 'echo',
  });
  assert.equal(t1.status, 'running');

  await new Promise((r) => setTimeout(r, 250));
  const done1 = tm.getTask(t1.id);
  assert.equal(done1.status, 'done');
  assert.match(done1.output, /hola-tarea/);

  const t2 = tm.startTask({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 10000)'],
    label: 'larga',
  });
  const stopped = tm.stopTask(t2.id);
  assert.equal(stopped.status, 'stopped');

  const t3 = tm.startTask({
    command: `"${process.execPath}" -e "console.log('sin-shell')"`,
    label: 'string-con-espacios',
  });
  await new Promise((r) => setTimeout(r, 250));
  const done3 = tm.getTask(t3.id);
  assert.equal(done3.status, 'done');
  assert.match(done3.output, /sin-shell/);
});

test('getMcpPresets expone familia Maps y configuracion MCP de Map_Coding', () => {
  const presets = getMcpPresets();
  const coding = presets.familia.find((f) => f.id === 'map_coding');
  const mkt = presets.familia.find((f) => f.id === 'map_marketing');
  assert.equal(coding.url, 'http://127.0.0.1:8765');
  assert.equal(mkt.url, 'http://127.0.0.1:8766');
  assert.equal(presets.mcpConfig.mcpServers.map_coding.cwd, 'c:\\Proyectos\\Map_Studio');
  assert.deepEqual(presets.mcpConfig.mcpServers.map_coding.args, ['-m', 'Api.mcp_stdio']);
});

test('origenPermitido bloquea Host ajeno (DNS rebinding) y Origin externo (CSRF)', () => {
  assert.equal(origenPermitido({ host: '127.0.0.1:4317' }), true);
  assert.equal(origenPermitido({ host: 'localhost:4317', origin: 'http://localhost:4317' }), true);
  assert.equal(origenPermitido({ host: '[::1]:4317', origin: 'http://[::1]:4317' }), true);
  assert.equal(origenPermitido({ host: 'evil.com' }), false);
  assert.equal(origenPermitido({ host: '127.0.0.1:4317', origin: 'https://evil.com' }), false);
  assert.equal(origenPermitido({ host: '127.0.0.1:4317', origin: 'null' }), false);
  assert.equal(origenPermitido({}), false);
});
