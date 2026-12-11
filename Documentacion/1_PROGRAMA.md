# 1. Programa y Arquitectura de Map_Chat

## Vision general
**Map_Chat** (paquete `agent-switch`) es el chat y conmutador web local multi-agente de la familia Maps (`Map_Coding` · `Map_Marketing` · `Map_Chat`). Su objetivo es enrutar cada solicitud del usuario al modelo y CLI de menor costo que cubra las capacidades requeridas, repartiendo el consumo de cuota entre los dos pools locales instalados en la estación de trabajo:

- **Pool `claude` (CLI `claude`):** `Claude Haiku` (`cost: 1`), `Claude Sonnet` (`cost: 3`) y `Claude Opus` (`cost: 8`), aprovechando sus servidores MCP conectados (correo, Drive, Figma, Canva, Docs, empleo, etc.) con bloqueo explícito de herramientas destructivas.
- **Pool `antigravity` (CLI `agy`):** `Gemini 4 Hydrogen` (`gemini-4-hydrogen-low`, `cost: 1`) y `Gemini 4 Neon` (`gemini-4-neon-medium`, `cost: 3`), aprovechando sus servidores MCP conectados (como Penpot) y capacidades de búsqueda/documentos extensos.

La aplicación corre en Node.js 20+ con módulos ESM nativos sin dependencias externas en `App/`, sirve su interfaz desde `http://127.0.0.1:4317` y almacena conversaciones, notas permanentes, adjuntos y repositorios clonados en `Workspace/` (fuera de Git).

## Arquitectura y modulos reales (`App/`)
El sistema se organiza en cinco archivos de producción y dos suites de pruebas dentro de `App/`:

1. **`App/package.json`:** define el paquete ESM privado `agent-switch` (licencia propietaria) y los scripts `npm start` (`node server.js`) y `npm test` (`node --test`).
2. **`App/router.js`:**
   - Declara `AGENTS` con `id`, `name`, `pool`, `cli`, `model`, `cost` y `skills`.
   - Define `KEYWORDS` y `detectSkills(text)` para inferir capacidades (`codigo`, `correo`, `drive`, `figma`, `canva`, `docs`, `empleo`, `contabilidad`, `penpot`, `datos`, `busqueda`, `traduccion`, `resumen`, `complejo` y `documento_largo` cuando supera 1500 caracteres).
   - Expone `route(text, usage, extra)`, que selecciona el agente con mayor cobertura de capacidades, desempatando primero por menor `cost` y luego por el `pool` con menor cuota acumulada en `usage`.
3. **`App/mapchat.js`:**
   - ** Ejecución CLI segura:** `resolveCliCommand` localiza binarios en Windows (incluyendo `%LOCALAPPDATA%\agy\bin\agy.exe` y entradas del `PATH`) aplicando `shell: false` para `.exe` y `shell: true` solo para `.cmd`/`.bat`; `buildAgyArgs` construye los flags de `agy` (`--disable-slash-commands`, `--output-format stream-json`, `--add-dir` y `--mode auto` solo en ejecución); `runProcess` encapsula `spawn` con timeout y `AbortSignal`.
   - **Catálogo de skills (`SKILL.md`):** `scanSkills` inspecciona `Workspace/skills`, `<cwd>/.skills` y `~/.gemini/config/skills`, parseando frontmatter YAML sin duplicados; `loadSelectedSkillsContext` inyecta hasta 3500 caracteres por skill activa en el prompt.
   - **Refinador y riesgo:** `evaluateRisk` clasifica prompts en riesgo `bajo`, `medio` o `alto` sugiriendo pool (`claude` en riesgo alto, `antigravity` en bajo/medio); `refinePrompt` elimina líneas repetidas, propone preguntas de aclaración y genera un `plan_seco` de 3 pasos.
   - **Aislamiento Git Worktree:** `createGitWorktree` crea una rama temporal `mapchat-<timestamp>` en un directorio temporal del sistema; `detectValidationCommand` detecta `npm test` o `pytest -q`; `verifyAndIntegrateWorktree` ejecuta la validación, hace commit + `git merge --no-ff` si pasa, o limpia y descarta el worktree si falla (`cleanupGitWorktree`).
   - **Tareas en segundo plano:** `createTaskManager` administra procesos asíncronos (`startTask`, `listTasks`, `getTask`, `stopTask`) reteniendo los últimos 300 KB de salida y notificando oyentes en vivo.
   - **Puente Familia Maps:** `getMcpPresets` entrega los enlaces locales a `Map_Coding` (`http://127.0.0.1:8765`), `Map_Marketing` (`http://127.0.0.1:8766`) y `Map_Chat` (`http://127.0.0.1:4317`), junto con el bloque `mcpServers.map_coding`.
4. **`App/server.js`:**
   - Servidor HTTP en `127.0.0.1:4317` con límite de cuerpo JSON (~20 MB / 30 MB texto), estado de sesión (`usage`, `cwd`, usuario `gh`, listado sanitizado `mcp` de `claude mcp list` y `agy mcp list`), carga de adjuntos en base64 hacia `Workspace/adjuntos/` y selector nativo de carpetas en Windows vía PowerShell `FolderBrowserDialog`.
   - Orquesta `chat(...)` combinando notas permanentes, skills activadas, historial reciente (últimos 6 turnos), planificación previa opcional (`phase === 'plan'`), aislamiento en worktree y streaming NDJSON (`meta`, `text`, `done`, `error`).
5. **`App/index.html`:**
   - Interfaz en dos columnas (`aside` de 310 px + `main` flexible) con variables de color en `:root`, iconos SVG vectoriales inline, renderizador Markdown ligero con escape HTML y botón `Copiar` en bloques de código.

## Contrato HTTP local (`127.0.0.1:4317`)
| Método | Ruta | Respuesta / Función |
| :--- | :--- | :--- |
| `GET` | `/` | Sirve `App/index.html` (`text/html; charset=utf-8`). |
| `GET` | `/api/state` | Devuelve `{ agents, mcp, usage, cwd, github }`. |
| `GET` | `/api/memory` | Lee `Workspace/memoria.json` (`{ notes, chats }`). |
| `POST` | `/api/memory` | Persiste `notes` (máx. 4000 caracteres) y arreglo `chats`. |
| `GET` | `/api/skills` | Escanea y lista skills `SKILL.md` locales disponibles. |
| `GET` | `/api/mcp/presets` | Devuelve enlaces de la familia Maps y JSON `mcpConfig`. |
| `GET` | `/api/tareas` | Lista hasta 30 tareas recientes en segundo plano. |
| `POST` | `/api/tareas` | Inicia un comando en segundo plano en `cwd`. |
| `GET` | `/api/tareas/:id/stream` | Stream SSE (`text/event-stream`) con eventos `out` y `done`. |
| `POST` | `/api/tareas/:id/stop` | Detiene un proceso en ejecución de la cola de tareas. |
| `POST` | `/api/folder` | Cambia `cwd` (ruta enviada o diálogo nativo de Windows). |
| `POST` | `/api/clone` | Clona `dueño/repo` con `gh repo clone` en `Workspace/repos/` y lo abre. |
| `POST` | `/api/refinar` | Evalúa riesgo, depura redundancias y devuelve `plan_seco`. |
| `POST` | `/api/chat` | Stream `application/x-ndjson` de ejecución o planificación con el agente. |

## Inventario detallado de pantallas y botones
- **Barra lateral (`aside` en `App/index.html`):**
  - **Familia Maps & MCP:** enlaces directos a `Map_Coding` y `Map_Marketing`, desplegable `Configuración MCP Map_Coding` y botón `Copiar JSON MCP`.
  - **Conversaciones:** botón `+ Nueva`, lista de sesiones guardadas (clic para abrir) y botón `×` para borrar conversación con confirmación.
  - **Skills activables:** contador `(n)` y píldoras `.skill-pill` conmutables que se envían en `skillIds`.
  - **Memoria permanente:** área de texto `#notes` con autoguardado al cambiar.
  - **Cuota usada (costo):** barras comparativas de consumo acumulado por pool (`claude` vs `antigravity`).
  - **Agentes, GitHub y MCP:** tarjetas informativas de los 5 agentes configurados, estado de sesión `gh` y listas de servidores MCP conectados en `Claude` y `Antigravity`.
- **Panel principal (`main` en `App/index.html`):**
  - **Historial (`#log`):** burbujas de usuario (con listado de adjuntos) y asistente (con metadatos de agente/pool/tiempo, desplegable `Por qué este agente`, contador en vivo `Pensando…`, botón `Detener`, botón `Copiar` en código, estado del worktree y `git status` de archivos cambiados).
  - **Tarjetas interactivas en el flujo:** tarjeta de aprobación de plan editable (`Aprobar y ejecutar` / `Descartar`) y tarjeta del refinador (`Usar prompt refinado` / `Cerrar`).
  - **Tareas en segundo plano (`.tasks-bar`):** campo de comando `#task-cmd`, botón `▶ Ejecutar` y tarjetas en vivo por tarea con salida SSE y botón `Detener`.
  - **Barra de herramientas (`.tools`):** botón `Carpeta` (`#pick`), indicador `#cwd`, campo `dueño/repo` + botón `Clonar y abrir` (`#clone`), botón `Adjuntar` (`#attach`) con chips de archivos y casillas `Permitir editar archivos` (`#edits`), `Aislar en git worktree` (`#worktree`) y `Revisar plan antes de ejecutar` (`#plan`).
  - **Formulario de envío (`#f`):** selector de agente (`Auto (ahorro)` o agente específico), caja de mensaje `#msg` (`Enter` envía, `Shift+Enter` nueva línea), botón `Refinar` (`#refine`) y botón `Enviar` (`#send`).
