# Agent Switch

Chat web local que enruta cada tarea al agente más barato capaz de hacerla, repartiendo la cuota entre las CLI de **Claude Code** y **Antigravity** (`agy`). Cada agente usa las conexiones MCP de su propia CLI.

- Enrutador por capacidades y costo ([App/router.js](App/router.js)), con reparto entre pools.
- Respuesta en vivo, Markdown, botón Detener.
- Carpeta de trabajo, adjuntos y clonado desde GitHub (`gh`).
- Edición de archivos con plan editable y aprobación previa.
- Memoria entre sesiones: conversaciones y notas permanentes (se guardan en `Workspace/`, fuera de git).

## Uso

Requiere Node 20+, `claude` y `agy` en el PATH (y `gh` para GitHub).

```
cd App && npm start   # o doble clic en iniciar.bat (Windows)
cd App && npm test
```

Abre http://localhost:4317. El servidor solo escucha en `127.0.0.1`.

## Avisos

- Con "Permitir editar archivos", los agentes pueden ejecutar comandos en la carpeta elegida. Úsalo solo en carpetas con respaldo.
- Los nombres de modelos de `agy` cambian: revisa `agy models` y ajusta [App/router.js](App/router.js).

## Licencia

Propietaria (todos los derechos reservados), ver [LICENSE](LICENSE).
