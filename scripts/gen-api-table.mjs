#!/usr/bin/env node
// Generate the README API table from the Express route registrations.
//
// Reads backend/src/server.js (mount prefixes, inline app routes) and
// backend/src/routes/*.js (router-level middleware and every router.<verb>()
// call), then writes a Markdown table between the README markers
// <!-- begin:api --> and <!-- end:api -->.
//
// Descriptions live in scripts/api-purposes.json, keyed "METHOD /path".
// The script fails if a route has no description or a description has no
// route, so the table cannot silently drift from the code.
//
//   node scripts/gen-api-table.mjs           rewrite the README block
//   node scripts/gen-api-table.mjs --check   exit 1 if the README block is stale
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'backend', 'src');
const VERBS = ['get', 'post', 'put', 'patch', 'delete'];

// Replace comments with spaces of equal length so offsets (and line numbers) survive.
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
}

// Split the text inside a call's parentheses into top-level arguments.
function callArgs(code, openIdx) {
  let depth = 0, quote = null, start = openIdx + 1;
  const args = [];
  for (let i = openIdx; i < code.length; i++) {
    const c = code[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      depth--;
      if (depth === 0) { args.push(code.slice(start, i).trim()); return args.filter(Boolean); }
    } else if (c === ',' && depth === 1) { args.push(code.slice(start, i).trim()); start = i + 1; }
  }
  throw new Error('unbalanced call');
}

const lineOf = (code, idx) => code.slice(0, idx).split('\n').length;
const unquote = (s) => s.replace(/^['"`]|['"`]$/g, '');

function describeMiddleware(arg) {
  const roles = arg.match(/^authorizeRole\(([^)]*)\)/);
  if (roles) return { kind: 'roles', roles: roles[1].split(',').map((r) => unquote(r.trim())) };
  if (/^(async\s*)?\(/.test(arg) || /^asyncHandler\(/.test(arg) || /=>/.test(arg)) return { kind: 'inline' };
  return { kind: 'name', name: arg.replace(/\s+/g, '') };
}

function collectRoutes() {
  const serverPath = join(SRC, 'server.js');
  const server = stripComments(readFileSync(serverPath, 'utf8'));
  const mounts = {};
  for (const m of server.matchAll(/app\.use\(\s*['"]([^'"]+)['"]\s*,\s*(\w+)\s*\)/g)) mounts[m[2]] = m[1];

  const routes = [];
  const verbRe = new RegExp(`\\b(app|\\w+Router)\\.(${VERBS.join('|')})\\(`, 'g');
  const files = [serverPath, ...readdirSync(join(SRC, 'routes')).filter((f) => f.endsWith('.js')).sort().map((f) => join(SRC, 'routes', f))];
  for (const file of files) {
    const code = stripComments(readFileSync(file, 'utf8'));
    const routerLevel = {};
    for (const m of code.matchAll(/\b(\w+Router)\.use\(/g)) {
      routerLevel[m[1]] = [...(routerLevel[m[1]] ?? []), ...callArgs(code, m.index + m[0].length - 1)];
    }
    for (const m of code.matchAll(verbRe)) {
      const [owner, verb] = [m[1], m[2]];
      const args = callArgs(code, m.index + m[0].length - 1);
      const sub = unquote(args[0]);
      const prefix = owner === 'app' ? '' : mounts[owner];
      if (prefix === undefined) throw new Error(`${owner} in ${file} is never mounted in server.js`);
      const path = (prefix + (sub === '/' ? '' : sub)) || '/';
      const chain = [...(routerLevel[owner] ?? []), ...args.slice(1)].map(describeMiddleware);
      const handlerArg = args[args.length - 1];
      const handler = describeMiddleware(handlerArg).kind === 'inline'
        ? `inline, \`${relative(ROOT, file)}:${lineOf(code, m.index)}\``
        : `\`${handlerArg.replace(/\s+/g, '')}\``;
      const names = chain.filter((c) => c.kind === 'name').map((c) => c.name);
      const roles = chain.find((c) => c.kind === 'roles')?.roles ?? [];
      let auth = 'none';
      if (names.includes('authenticateToken')) auth = roles.length ? `JWT, role ${roles.join(' or ')}` : 'JWT, any role';
      else if (names.includes('optionalAuth')) auth = 'none (optional JWT is recorded)';
      routes.push({
        method: verb.toUpperCase(), path, auth,
        rateLimited: names.some((n) => /RateLimit/i.test(n)) ? 'yes' : 'no',
        chain: chain.map((c) => (c.kind === 'roles' ? `authorizeRole(${c.roles.join(', ')})` : c.kind === 'inline' ? 'inline' : c.name)).join(' > '),
        handler,
      });
    }
  }
  return routes;
}

function render(routes) {
  const purposes = JSON.parse(readFileSync(join(ROOT, 'scripts', 'api-purposes.json'), 'utf8'));
  const keys = new Set(routes.map((r) => `${r.method} ${r.path}`));
  const missing = [...keys].filter((k) => !(k in purposes));
  const stale = Object.keys(purposes).filter((k) => !keys.has(k));
  if (missing.length || stale.length) {
    console.error(`api-purposes.json is out of step with the routes.\n  routes without a description: ${missing.join(', ') || 'none'}\n  descriptions without a route: ${stale.join(', ') || 'none'}`);
    process.exit(1);
  }
  const rows = routes.map((r) => `| ${r.method} | \`${r.path}\` | ${r.auth} | ${r.rateLimited} | ${purposes[`${r.method} ${r.path}`]} | \`${r.chain}\` |`);
  return [
    `${routes.length} routes, generated from \`backend/src/server.js\` and \`backend/src/routes/*.js\` by \`node scripts/gen-api-table.mjs\`.`,
    '',
    '| method | path | auth | rate limited | what it does | middleware chain, in order |',
    '|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}

const readmePath = join(ROOT, 'README.md');
const readme = readFileSync(readmePath, 'utf8');
const re = /(<!-- begin:api -->\n)[\s\S]*?(<!-- end:api -->)/;
if (!re.test(readme)) { console.error('README.md has no <!-- begin:api --> / <!-- end:api --> block'); process.exit(1); }
const next = readme.replace(re, (_, a, b) => `${a}${render(collectRoutes())}\n${b}`);
if (process.argv.includes('--check')) {
  if (next !== readme) { console.error('README API table is stale: run node scripts/gen-api-table.mjs'); process.exit(1); }
  console.log('README API table is current.');
} else {
  writeFileSync(readmePath, next);
  console.log('README API table written.');
}
