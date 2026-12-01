// Agentes disponibles. Cada uno corre en su CLI y usa las conexiones MCP de esa CLI:
// "claude" = MCP de Claude Code (Gmail, Drive, Figma, Canva, Docs, Indeed…), "agy" = MCP de Antigravity (Penpot…).
export const AGENTS = [
  { id: 'haiku',  name: 'Claude Haiku',       pool: 'claude',      cli: 'claude', model: 'haiku',                cost: 1,
    skills: ['general', 'rapido', 'resumen', 'traduccion'] },
  { id: 'flash',  name: 'Gemini 4 Hydrogen',   pool: 'antigravity', cli: 'agy',    model: 'gemini-4-hydrogen-low', cost: 1,
    skills: ['general', 'rapido', 'resumen', 'traduccion', 'busqueda'] },
  { id: 'sonnet', name: 'Claude Sonnet',      pool: 'claude',      cli: 'claude', model: 'sonnet',               cost: 3,
    skills: ['general', 'codigo', 'correo', 'drive', 'figma', 'canva', 'docs', 'empleo', 'contabilidad', 'resumen'] },
  { id: 'gemini', name: 'Gemini 4 Neon',      pool: 'antigravity', cli: 'agy',    model: 'gemini-4-neon-medium', cost: 3,
    skills: ['general', 'codigo', 'penpot', 'datos', 'documento_largo', 'busqueda', 'resumen'] },
  { id: 'opus',   name: 'Claude Opus',        pool: 'claude',      cli: 'claude', model: 'opus',                 cost: 8,
    skills: ['general', 'codigo', 'correo', 'drive', 'figma', 'canva', 'docs', 'empleo', 'contabilidad', 'complejo', 'documento_largo'] },
];

// Palabras clave → capacidad requerida.
const KEYWORDS = {
  codigo: /\b(c[oó]digo|programa|funci[oó]n|script|bug|error|python|javascript|sql|api|refactor|compila|app\b|aplicaci[oó]n|github|repo|commit|implementa)/i,
  correo: /\b(correo|gmail|email|e-mail|bandeja|mensajes? de)/i,
  drive: /\b(drive|carpeta compartida|archivo de google|hoja de c[aá]lculo de google)/i,
  figma: /\bfigma\b/i,
  canva: /\bcanva\b/i,
  docs: /\b(documento claude|claude docs)\b/i,
  empleo: /\b(vacante|empleo|trabajo|indeed|postulaci[oó]n|hoja de vida)/i,
  contabilidad: /\b(iva|retenci[oó]n|dian|niif|puc|renta|n[oó]mina|ex[oó]gena|contab)/i,
  penpot: /\bpenpot\b/i,
  datos: /\b(bigquery|dataset|csv|datos|estad[ií]stica)/i,
  busqueda: /\b(busca|investiga|qu[eé] es|qui[eé]n es)/i,
  traduccion: /\b(traduce|traducci[oó]n|translate)/i,
  resumen: /\b(resume|resumen|sintetiza)/i,
  complejo: /\b(arquitectura|estrategia|analiza a fondo|paso a paso|dise[nñ]a un sistema|plan detallado|razona)/i,
};

export function detectSkills(text) {
  const skills = Object.keys(KEYWORDS).filter((k) => KEYWORDS[k].test(text));
  if (text.length > 1500) skills.push('documento_largo');
  return skills.length ? skills : ['general'];
}

// Elige el agente más barato que cubra todas las capacidades; en empate, el pool menos usado (reparte la cuota).
export function route(text, usage = {}, extra = []) {
  const need = [...new Set([...detectSkills(text), ...extra])].filter((s, _, all) => s !== 'general' || all.length === 1);
  const score = (a) => need.filter((s) => a.skills.includes(s)).length;
  const best = Math.max(...AGENTS.map(score));
  const pick = AGENTS.filter((a) => score(a) === best)
    .sort((a, b) => a.cost - b.cost || (usage[a.pool] || 0) - (usage[b.pool] || 0))[0];
  const missing = need.filter((s) => !pick.skills.includes(s));
  const reason = `necesita [${need.join(', ')}] → ${pick.name} (costo ${pick.cost}, pool ${pick.pool})` +
    (missing.length ? `; sin cubrir: ${missing.join(', ')}` : '');
  return { agent: pick, need, reason };
}
