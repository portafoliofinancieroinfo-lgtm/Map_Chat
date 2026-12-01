import test from 'node:test';
import assert from 'node:assert/strict';
import { route } from './router.js';

test('tarea simple va a un agente barato y balancea pools', () => {
  assert.equal(route('hola, ¿cómo estás?', { claude: 0, antigravity: 5 }).agent.id, 'haiku');
  assert.equal(route('hola, ¿cómo estás?', { claude: 5, antigravity: 0 }).agent.id, 'flash');
});

test('MCP de cada CLI decide el agente', () => {
  assert.equal(route('revisa mi correo de hoy').agent.pool, 'claude');
  assert.equal(route('abre el diseño en penpot').agent.pool, 'antigravity');
});

test('código va a modelo medio, complejo a Opus', () => {
  assert.equal(route('arregla este bug de python').agent.cost, 3);
  assert.equal(route('diseña un sistema con arquitectura de microservicios').agent.id, 'opus');
  assert.equal(route('mejora la app y añade botones').agent.cost, 3);
  assert.equal(route('hola', {}, ['codigo']).agent.cost, 3); // modo edición exige agente de código
});
