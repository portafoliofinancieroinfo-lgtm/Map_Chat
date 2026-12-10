# AGENTS.md — Map_Chat

Contrato operativo para agentes de código en `Map_Chat` (`c:\Proyectos\Map_Chat`, paquete `agent-switch`).

## Propósito del repositorio
Enrutador web local multi-agente de la familia Maps (`Map_Coding` · `Map_Marketing` · `Map_Chat`).
- Reparte cada tarea al agente más económico capaz de resolverla entre los pools de **Claude Code** (`claude`) y **Antigravity** (`agy`), reutilizando las conexiones MCP nativas de cada CLI.
- Opera sin dependencias externas de `npm` (únicamente módulos nativos ESM de Node.js 20+ y una interfaz HTML/CSS/JS autocontenida).
- Escucha exclusivamente en `http://127.0.0.1:4317` (configurable con `PORT`).

## Estructura real del proyecto
- `App/package.json`: paquete ESM (`"name": "agent-switch"`, `"type": "module"`) con scripts `start` y `test`.
- `App/server.js`: servidor HTTP local (`node:http`), streaming NDJSON para `/api/chat`, streaming SSE para tareas en segundo plano, integración con `gh`, persistencia en `Workspace/memoria.json` y filtro de herramientas MCP bloqueadas.
- `App/router.js`: catálogo `AGENTS` (`haiku`, `flash`, `sonnet`, `gemini`, `opus`), detección de capacidades por expresiones regulares (`KEYWORDS`, `detectSkills`) y selección por menor costo y balanceo de uso (`route`).
- `App/mapchat.js`: resolución segura de ejecutables en Windows (`resolveCliCommand`), argumentos de `agy` (`buildAgyArgs`), escaneo e inyección de skills `SKILL.md` (`scanSkills`, `loadSelectedSkillsContext`), refinador de prompts y evaluador de riesgo (`evaluateRisk`, `refinePrompt`), aislamiento y validación en `git worktree` (`createGitWorktree`, `verifyAndIntegrateWorktree`, `cleanupGitWorktree`), cola de tareas en segundo plano (`createTaskManager`) y presets MCP de la familia Maps (`getMcpPresets`).
- `App/index.html`: interfaz web de una sola página con tokens CSS en `:root`, iconos SVG vectoriales inline, selector de carpeta/clonado GitHub, activación de skills, memoria permanente, aprobación previa de planes, refinador de prompts y consola de tareas SSE.
- `App/router.test.js` y `App/mapchat.test.js`: suite de pruebas automatizadas con `node:test`.
- `Workspace/`: directorio local fuera de control de versiones (ignorado en `.gitignore`) donde se guardan `memoria.json`, `adjuntos/`, `repos/` y `skills/`.

## Comandos reales de verificación
Ejecutar siempre desde `App/` (o con `--prefix App`):
- **Ejecutar pruebas automatizadas:**
  `npm --prefix App test` (ejecuta `node --test` sobre `App/router.test.js` y `App/mapchat.test.js`).
- **Iniciar el servidor local:**
  `npm --prefix App start` (ejecuta `node server.js` en `http://127.0.0.1:4317`, o mediante `iniciar.bat` en Windows).

## Reglas estrictas de arquitectura y seguridad
1. **Cero dependencias innecesarias:** mantener el runtime basado en la librería estándar de Node.js (`node:http`, `node:child_process`, `node:fs/promises`, `node:test`) salvo decisión arquitectónica explícita documentada en `Documentacion/adr/`.
2. **Exposición estrictamente local:** el servidor HTTP nunca debe escuchar en `0.0.0.0`; mantener el bind en `127.0.0.1`.
3. **Ejecución segura de subprocesos en Windows:** usar siempre `resolveCliCommand` (`shell: false` para binarios `.exe` y `shell: true` únicamente cuando el comando resuelve a `.cmd` o `.bat`).
4. **Protección MCP y modo edición:**
   - No enviar URLs ni tokens de servidores MCP al navegador (`loadMcp` expone únicamente `{ name, status }`).
   - Conservar la lista `BLOCKED` en `App/server.js` que deshabilita acciones destructivas o de envío externo (`send_message`, `forward`, `reply`, `trash_*`, `share_file`, `delete_*`, `mark_*_spam`) en servidores MCP de Claude.
   - Respetar el flujo de solo lectura por defecto: solo habilitar edición (`--permission-mode acceptEdits` en `claude` o `--mode auto` en `agy`) cuando `allowEdits` sea `true` y no se esté en `phase === 'plan'`.
5. **Sistema visual limpio (`App/index.html`):** definir todos los colores como variables CSS dentro de `:root` referenciadas con `var(--...)` y emplear iconos SVG inline consistentes en lugar de emojis Unicode.
