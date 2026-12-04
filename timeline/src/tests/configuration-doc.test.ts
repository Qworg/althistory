/**
 * docs/configuration.md is the one list of the environment variables the code
 * reads (issue #115). It drifted before: variables were read with no word in
 * any document, and a documented one (LOCAL_CACHE_SIZE) was read by nothing.
 *
 * This scans the sources, scripts and compose files the way the OpenAPI drift
 * test reads the routers, and fails when
 *
 * - code reads a variable the table does not list,
 * - the table lists a variable nothing reads,
 * - an `.env` example sets one the table does not list, or
 * - a cloud suite in `vitest.cloud.config.ts` is missing from
 *   docs/production-deployment.md's list of them.
 *
 * The scan is textual, so it reads the usual spellings: `process.env.NAME`,
 * `process.env['NAME']`, `import.meta.env.NAME`, `env.NAME` on an environment
 * passed in, the config helpers (`getEnvVarWithDefault('NAME', …)`), a
 * constant holding a name (`ALLOW_DIRECT_ENV = 'NAME'`), `$NAME` and
 * `${NAME:-default}` in shell, and `${NAME}` in compose files.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const TABLE = join(ROOT, 'docs', 'configuration.md');
const DEPLOYMENT = join(ROOT, 'docs', 'production-deployment.md');
const CLOUD_CONFIG = join(ROOT, 'timeline', 'vitest.cloud.config.ts');

/** The packages and folders whose code is scanned. */
const SCANNED_DIRS = ['timeline', 'frontend', 'calendar', 'media', 'e2e', 'scripts', 'site', 'bin', 'docker'];
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-demo',
  '_site',
  'coverage',
  'test-results',
  'playwright-report',
  '.git',
]);
/** Runtime state, not code; it can be large. */
const SKIPPED_PATHS = new Set([join('timeline', 'data')]);

const CODE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const COMPOSE_FILE = /^docker-compose.*\.ya?ml$/;

/** Vite's own flags on `import.meta.env`, which are not environment variables. */
const VITE_BUILT_INS = new Set(['DEV', 'PROD', 'MODE', 'BASE_URL', 'SSR']);
/** Variables bash sets itself. */
const SHELL_BUILT_INS = new Set([
  'BASH_SOURCE',
  'BASH_VERSION',
  'EUID',
  'HOME',
  'HOSTNAME',
  'IFS',
  'LINENO',
  'OLDPWD',
  'OSTYPE',
  'PATH',
  'PPID',
  'PWD',
  'RANDOM',
  'SECONDS',
  'UID',
]);

const NAME = '[A-Z][A-Z0-9_]*';

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(entry)) continue;
    const path = join(dir, entry);
    if (SKIPPED_PATHS.has(relative(ROOT, path))) continue;
    if (statSync(path).isDirectory()) yield* walk(path);
    else yield path;
  }
}

function isShellScript(path: string, text: string): boolean {
  return path.endsWith('.sh') || /^#!.*\b(?:ba)?sh\b/.test(text);
}

/** Variables a JavaScript or TypeScript file reads. Assignments and `delete` are not reads. */
export function codeReads(text: string): Set<string> {
  const names = new Set<string>();
  const notDeleted = '(?<!delete\\s+[\\w.]*)';
  const notAssigned = '(?!\\s*=(?!=))';
  const patterns = [
    // process.env.NAME, import.meta.env?.NAME, env.NAME
    new RegExp(`${notDeleted}\\b\\w*[eE]nv\\??\\.(${NAME})\\b${notAssigned}`, 'g'),
    // process.env['NAME'], env?.['NAME']
    new RegExp(`${notDeleted}\\b\\w*[eE]nv\\??\\.?\\[\\s*['"\`](${NAME})['"\`]\\s*\\]${notAssigned}`, 'g'),
    // getEnvVarWithDefault('NAME', …), parseBooleanEnvVar(\n 'NAME', …)
    new RegExp(`\\b\\w*Env\\w*\\(\\s*['"](${NAME})['"]`, 'g'),
    // ALLOW_DIRECT_ENV = 'NAME', adminKeyEnvVar: 'NAME'
    new RegExp(`\\b\\w*(?:ENV|EnvVar|envVar)\\w*\\s*[:=]\\s*['"](${NAME})['"]`, 'g'),
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (!VITE_BUILT_INS.has(match[1])) names.add(match[1]);
    }
  }
  return names;
}

/**
 * Variables a shell script reads from its environment: those it uses with a
 * default (`${NAME:-x}`), and those it uses without ever setting them.
 */
export function shellReads(text: string): Set<string> {
  const assigned = new Set<string>();
  const assignment = new RegExp(
    `(?:^|[\\s;(&|])(?:(?:export|local|readonly|declare)\\s+(?:-\\w+\\s+)?)?(${NAME})=|\\bfor\\s+(${NAME})\\s+in\\b|\\bread\\s+(?:-\\w+\\s+)*(${NAME})\\b`,
    'gm'
  );
  for (const match of text.matchAll(assignment)) assigned.add(match[1] ?? match[2] ?? match[3]);

  const names = new Set<string>();
  for (const match of text.matchAll(new RegExp(`\\$\\{(${NAME})(:?[-=?])?`, 'g'))) {
    if (match[2] || !assigned.has(match[1])) names.add(match[1]);
  }
  for (const match of text.matchAll(new RegExp(`\\$(${NAME})\\b`, 'g'))) {
    if (!assigned.has(match[1])) names.add(match[1]);
  }
  for (const name of SHELL_BUILT_INS) names.delete(name);
  return names;
}

/** Variables a compose file interpolates (`$${NAME}` is the container's, not compose's). */
export function composeReads(text: string): Set<string> {
  return new Set([...text.matchAll(new RegExp(`(?<!\\$)\\$\\{(${NAME})`, 'g'))].map((match) => match[1]));
}

interface Scan {
  /** Variable -> the files that read it. */
  reads: Map<string, Set<string>>;
}

function scan({ includeTests }: { includeTests: boolean }): Scan {
  const reads = new Map<string, Set<string>>();
  const record = (names: Iterable<string>, path: string): void => {
    for (const name of names) {
      if (!reads.has(name)) reads.set(name, new Set());
      reads.get(name)!.add(relative(ROOT, path));
    }
  };

  const files: string[] = [];
  for (const dir of SCANNED_DIRS) {
    if (existsSync(join(ROOT, dir))) files.push(...walk(join(ROOT, dir)));
  }
  for (const entry of readdirSync(ROOT)) {
    if (entry.endsWith('.sh') || entry === 'Dockerfile' || COMPOSE_FILE.test(entry)) files.push(join(ROOT, entry));
  }

  for (const path of files) {
    const name = path.split(/[\\/]/).pop()!;
    if (CODE_FILE.test(name)) {
      if (TEST_FILE.test(name) && !includeTests) continue;
      record(codeReads(readFileSync(path, 'utf8')), path);
    } else if (COMPOSE_FILE.test(name)) {
      record(composeReads(readFileSync(path, 'utf8')), path);
    } else if (name === 'Dockerfile') {
      const text = readFileSync(path, 'utf8');
      record(
        [...text.matchAll(new RegExp(`^ARG\\s+(${NAME})`, 'gm'))].map((m) => m[1]),
        path
      );
    } else if (name === 'Caddyfile') {
      const text = readFileSync(path, 'utf8');
      record(
        [...text.matchAll(new RegExp(`\\{\\$(${NAME})`, 'g'))].map((m) => m[1]),
        path
      );
    } else if (!name.includes('.') || name.endsWith('.sh')) {
      const text = readFileSync(path, 'utf8');
      if (isShellScript(path, text)) record(shellReads(text), path);
    }
  }
  return { reads };
}

/** The variables docs/configuration.md's table lists: the first cell of each row. */
function documented(): Set<string> {
  const text = readFileSync(TABLE, 'utf8');
  return new Set([...text.matchAll(new RegExp(`^\\|\\s*\`(${NAME})\`\\s*\\|`, 'gm'))].map((match) => match[1]));
}

/** `NAME=` lines, and settings left commented out (`# NAME=`), in an `.env` example. */
function exampleSettings(path: string): string[] {
  const text = readFileSync(path, 'utf8');
  return [...text.matchAll(new RegExp(`^(?:# ?)?(${NAME})=`, 'gm'))].map((match) => match[1]);
}

describe('docs/configuration.md', () => {
  const table = documented();

  it('lists a sensible number of variables', () => {
    // Guards the parser: a table it could not read would make every check below vacuous.
    expect(table.size).toBeGreaterThan(50);
    expect(table.has('LOCAL_EXECUTION_ENABLED')).toBe(true);
  });

  it('lists every environment variable the code reads', () => {
    const { reads } = scan({ includeTests: false });
    const missing = [...reads.keys()]
      .filter((name) => !table.has(name))
      .sort()
      .map((name) => `${name} (read in ${[...reads.get(name)!].join(', ')})`);
    expect(missing, 'add these to docs/configuration.md').toEqual([]);
  });

  it('lists no variable that nothing reads', () => {
    // Test files count here: a knob for a test (the size of a scale test) is
    // still a variable someone sets.
    const { reads } = scan({ includeTests: true });
    const unread = [...table].filter((name) => !reads.has(name)).sort();
    expect(unread, 'nothing reads these; remove them from docs/configuration.md').toEqual([]);
  });

  it('lists every variable the .env examples set', () => {
    const examples = [
      '.env.production.example',
      'timeline/.env.example',
      'frontend/.env.example',
      'frontend/.env.demo',
    ];
    const missing = examples.flatMap((example) =>
      exampleSettings(join(ROOT, example))
        .filter((name) => !table.has(name))
        .map((name) => `${name} (in ${example})`)
    );
    expect(missing).toEqual([]);
  });
});

describe('docs/production-deployment.md', () => {
  it('lists every cloud integration suite vitest.cloud.config.ts runs', () => {
    const config = readFileSync(CLOUD_CONFIG, 'utf8');
    const suites = [...config.matchAll(/'(src\/[^']+\.test\.ts)'/g)].map((match) => match[1]);
    expect(suites.length).toBeGreaterThan(0);
    const deployment = readFileSync(DEPLOYMENT, 'utf8');
    expect(suites.filter((suite) => !deployment.includes(`\`${suite}\``))).toEqual([]);
  });
});

describe('the scanner', () => {
  it('reads the spellings the code uses, and not assignments', () => {
    const code = [
      'const a = process.env.ALPHA;',
      "const b = process.env['BRAVO'];",
      'const c = import.meta.env?.CHARLIE;',
      'const d = env.DELTA;',
      "const e = getEnvVarWithDefault(\n  'ECHO', 'x');",
      "export const ALLOW_DIRECT_ENV = 'FOXTROT';",
      "process.env.GOLF = 'set';",
      'delete process.env.HOTEL;',
      'if (import.meta.env.DEV) {}',
      'if (process.env.INDIA === "1") {}',
    ].join('\n');
    expect([...codeReads(code)].sort()).toEqual(['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA', 'ECHO', 'FOXTROT', 'INDIA']);
  });

  it('reads what a shell script takes from its environment', () => {
    const script = [
      'COLOR=red',
      'echo "$COLOR $HOME"',
      'if [ "$TAILSCALE" = "true" ]; then :; fi',
      'export API_AUTH_REQUIRED="${API_AUTH_REQUIRED:-true}"',
      'export VITE_HOST="$1"',
      'echo "$VITE_HOST"',
    ].join('\n');
    expect([...shellReads(script)].sort()).toEqual(['API_AUTH_REQUIRED', 'TAILSCALE']);
  });

  it('reads compose interpolation, not the container escapes', () => {
    expect([...composeReads('a: ${WEB_PORT:-8080}\nb: "$${NEO4J_AUTH#neo4j/}"')]).toEqual(['WEB_PORT']);
  });
});
