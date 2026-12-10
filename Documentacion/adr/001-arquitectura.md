# ADR 001: Arquitectura local sin dependencias externas, enrutamiento multi-CLI y aislamiento en Git Worktree

- **Estado:** Aceptado
- **Fecha:** 2026-12-10
- **Alcance:** `c:\Proyectos\Map_Chat\App` (`server.js`, `router.js`, `mapchat.js`, `index.html`, `package.json`)

## Contexto
Dentro de la familia Maps (`Map_Coding`, `Map_Marketing` y `Map_Chat`), el usuario trabaja simultáneamente con dos ecosistemas de agentes locales por línea de comandos: **Claude Code** (`claude`) y **Antigravity** (`agy`). Cada CLI posee su propio presupuesto de cuota, distintos niveles de costo por modelo y servidores MCP específicos ya autenticados en la máquina local.

Se necesitaba una interfaz web ligera de despacho y conversación que:
1. Enrutara automáticamente cada tarea al modelo más económico capaz de resolverla, equilibrando el desgaste entre ambos pools.
2. Evitara exponer credenciales MCP al navegador o instalar árboles pesados de dependencias `node_modules` para un servicio estrictamente local.
3. Permitiera editar repositorios locales con red de seguridad antes de tocar la rama activa del usuario.

## Decisión
1. **Runtime Node.js ESM puro sin dependencias externas (`App/package.json`, `App/server.js`):**
   - Implementar el servidor HTTP con `node:http`, las pruebas con `node:test` + `node:assert/strict` y la interfaz en un único documento `App/index.html` con CSS nativo (variables en `:root`) e iconos SVG inline.
   - Restringir la escucha de red a `127.0.0.1:4317` y persistir el estado de usuario (`memoria.json`, `adjuntos/`, `repos/`, `skills/`) en `Workspace/`, fuera de Git.
2. **Enrutador determinista por capacidades y costo (`App/router.js`):**
   - Modelar el catálogo `AGENTS` con costo relativo (`1`, `3`, `8`), pool (`claude` o `antigravity`) y lista de `skills`.
   - Clasificar cada mensaje con expresiones regulares (`KEYWORDS` + umbral de longitud para `documento_largo`) y elegir en `route()` el agente que cubra más capacidades requeridas al menor costo, desempatando por el pool menos consumido en la sesión.
3. **Invocación segura de subprocesos y defensa MCP (`App/mapchat.js`, `App/server.js`):**
   - Resolver ejecutables en Windows mediante `resolveCliCommand`, forzando `shell: false` para `.exe` y limitando `shell: true` a `.cmd`/`.bat`.
   - Filtrar la salida de `claude mcp list` y `agy mcp list` para enviar al frontend solo nombres y estado de conexión, y aplicar `--disallowedTools` con la lista `BLOCKED` sobre servidores MCP de Claude para impedir envíos de correo, borrados o comparticiones accidentales.
4. **Planificación previa y aislamiento en `git worktree` (`App/mapchat.js`, `App/index.html`):**
   - Cuando se habilita edición con revisión de plan (`phase: 'plan'`), ejecutar primero el agente sin permisos de escritura y presentar una tarjeta editable de aprobación antes de correr la ejecución real.
   - Cuando `aislarWorktree` está activo, crear un `git worktree` temporal (`createGitWorktree`), ejecutar allí al agente, correr el comando de validación detectado (`npm test` o `pytest -q` en `detectValidationCommand`) e integrar con `git merge --no-ff` únicamente si la validación termina con código `0`; en caso contrario, descartar el worktree y la rama temporal sin alterar el repositorio principal.

## Consecuencias
- **Positivas:** arranque instantáneo sin `npm install`, superficie de ataque mínima (`127.0.0.1`, cero paquetes de terceros), reparto automático de cuota entre Claude y Antigravity, y protección efectiva contra ediciones que rompan tests gracias al flujo con `git worktree`.
- **Compromisos:** requiere disponer de Node.js 20+ y de las CLI `claude` y/o `agy` (más `gh` para clonado e identidad GitHub y PowerShell en Windows para el selector nativo de carpetas) instaladas en el entorno local; cuando cambian los identificadores de modelos en `agy`, deben actualizarse en `App/router.js`.
