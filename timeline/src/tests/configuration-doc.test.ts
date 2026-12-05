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
 * The scan is textual, so it reads the usual spellings: `process.env.NAME`
 * (on one line or two), `process.env['NAME']`, `import.meta.env.NAME`,
 * `env.NAME` on an environment passed in, destructuring
 * (`const { NAME, OTHER: x } = process.env`), the config helpers
 * (`getEnvVarWithDefault('NAME', …)`), a constant holding a name
 * (`ALLOW_DIRECT_ENV = 'NAME'`), `$NAME` and `${NAME:-default}` in shell,
 * `${NAME}` and a passed-through `- NAME` in compose files, a Dockerfile's
 * `ARG`, `ENV` and `$NAME`, and the `env:` keys of the GitHub workflows
 * (not a service container's, which configure its image).
 */
import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
const COMPOSE_FILE = /^(?:docker-)?compose.*\.ya?ml$/;
const DOCKERFILE = /^Dockerfile(?:\..+)?$|\.Dockerfile$/;
const WORKFLOWS = join(ROOT, '.github', 'workflows');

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

/** True for the error a path that is not there (any more) gives. */
function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Every file under `dir`. Other test files run alongside this one and make and
 * remove their own scratch folders (`timeline/test-cache-data`, say), so a
 * folder or file that is gone by the time it is reached is passed over: it was
 * a test's scratch, not code.
 */
export function* walk(dir: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isGone(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (SKIPPED_PATHS.has(relative(ROOT, path))) continue;
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

/** A file's text, or '' if it was removed after the walk found it. */
export function readSource(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (isGone(error)) return '';
    throw error;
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
    // process.env.NAME, import.meta.env?.NAME, env.NAME, process.env\n  .NAME
    new RegExp(`${notDeleted}\\b\\w*[eE]nv\\s*\\??\\.(${NAME})\\b${notAssigned}`, 'g'),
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
  // const { NAME, OTHER: alias, THIRD = 'x', ...rest } = process.env (or import.meta.env, env)
  const destructuring = /\{([^{}]*)\}\s*=\s*(?:process\.env|import\.meta\.env|\w*[eE]nv)\b(?!\s*\??[.[])/g;
  for (const match of text.matchAll(destructuring)) {
    for (const item of match[1].split(',')) {
      const name = new RegExp(`^\\s*(${NAME})\\s*(?:[:=]|$)`).exec(item)?.[1];
      if (name && !VITE_BUILT_INS.has(name)) names.add(name);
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

/** The indentation of a YAML line, counting a list item's `- ` as indentation. */
function yamlIndent(line: string): number {
  return /^[\s-]*/.exec(line)![0].length;
}

/**
 * Variables a compose file reads from the host: those it interpolates
 * (`$${NAME}` is the container's, not compose's), and those an `environment:`
 * list passes through by name (`- NAME`, with no `=`).
 */
export function composeReads(text: string): Set<string> {
  const names = new Set([...text.matchAll(new RegExp(`(?<!\\$)\\$\\{(${NAME})`, 'g'))].map((match) => match[1]));
  let environment: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const indent = /^\s*/.exec(line)![0].length;
    if (environment !== null && indent <= environment) environment = null;
    if (environment !== null) {
      const passed = new RegExp(`^\\s*-\\s*["']?(${NAME})["']?\\s*$`).exec(line);
      if (passed) names.add(passed[1]);
    } else if (/^\s*environment:\s*$/.test(line)) {
      environment = indent;
    }
  }
  return names;
}

/** Variables a Dockerfile declares (`ARG`, `ENV`) or reads (`$NAME`, `process.env.NAME` in a command). */
export function dockerfileReads(text: string): Set<string> {
  const names = codeReads(text);
  const joined = text.replace(/\\\r?\n/g, ' ');
  for (const line of joined.split(/\r?\n/)) {
    const arg = new RegExp(`^\\s*ARG\\s+(${NAME})`).exec(line);
    if (arg) names.add(arg[1]);
    const env = /^\s*ENV\s+(.*)$/.exec(line);
    if (env) {
      const pairs = [...env[1].matchAll(new RegExp(`(?:^|\\s)(${NAME})=`, 'g'))].map((m) => m[1]);
      if (pairs.length > 0) pairs.forEach((name) => names.add(name));
      else {
        const legacy = new RegExp(`^(${NAME})\\s`).exec(env[1]); // ENV NAME value
        if (legacy) names.add(legacy[1]);
      }
    }
  }
  for (const match of text.matchAll(new RegExp(`\\$\\{?(${NAME})`, 'g'))) names.add(match[1]);
  return names;
}

/**
 * The `env:` keys of a GitHub workflow: what a job or step sets for the code it
 * runs. A service container's `env:` (under `services:`) configures that image,
 * not this code, and is left out.
 */
export function workflowEnv(text: string): Set<string> {
  const names = new Set<string>();
  const ancestors: Array<{ indent: number; key: string }> = [];
  let env: { indent: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const indent = yamlIndent(line);
    while (ancestors.length > 0 && ancestors[ancestors.length - 1].indent >= indent) ancestors.pop();
    if (env !== null && indent <= env.indent) env = null;
    const key = /^[\s-]*([A-Za-z_][\w-]*):/.exec(line)?.[1];
    if (env !== null) {
      if (key && new RegExp(`^${NAME}$`).test(key)) names.add(key);
      continue;
    }
    if (key === 'env' && !ancestors.some((ancestor) => ancestor.key === 'services')) env = { indent };
    if (key) ancestors.push({ indent, key });
  }
  return names;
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
    if (entry.endsWith('.sh') || DOCKERFILE.test(entry) || COMPOSE_FILE.test(entry)) files.push(join(ROOT, entry));
  }
  if (existsSync(WORKFLOWS)) {
    for (const entry of readdirSync(WORKFLOWS)) {
      if (/\.ya?ml$/.test(entry))
        record(workflowEnv(readFileSync(join(WORKFLOWS, entry), 'utf8')), join(WORKFLOWS, entry));
    }
  }

  for (const path of files) {
    const name = path.split(/[\\/]/).pop()!;
    if (CODE_FILE.test(name)) {
      if (TEST_FILE.test(name) && !includeTests) continue;
      record(codeReads(readSource(path)), path);
    } else if (COMPOSE_FILE.test(name)) {
      record(composeReads(readSource(path)), path);
    } else if (DOCKERFILE.test(name)) {
      record(dockerfileReads(readSource(path)), path);
    } else if (name === 'Caddyfile') {
      const text = readSource(path);
      record(
        [...text.matchAll(new RegExp(`\\{\\$(${NAME})`, 'g'))].map((m) => m[1]),
        path
      );
    } else if (!name.includes('.') || name.endsWith('.sh')) {
      const text = readSource(path);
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
      'const { JULIET, KILO: kilo, LIMA = "x", ...rest } = process.env;',
      'const { MIKE } = import.meta.env;',
      'const { november } = process.env;',
      'const { DEV } = import.meta.env;',
      'const port = process.env\n  .OSCAR;',
      'const { PAPA } = process.env.QUEBEC_OBJECT;',
    ].join('\n');
    expect([...codeReads(code)].sort()).toEqual([
      'ALPHA',
      'BRAVO',
      'CHARLIE',
      'DELTA',
      'ECHO',
      'FOXTROT',
      'INDIA',
      'JULIET',
      'KILO',
      'LIMA',
      'MIKE',
      'OSCAR',
      'QUEBEC_OBJECT',
    ]);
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

  it('reads the names a compose environment list passes through, and not other lists', () => {
    const compose = [
      'services:',
      '  api:',
      '    environment:',
      '      - PASSED_THROUGH',
      '      - "QUOTED_THROUGH"',
      '      - SET_HERE=value',
      '    cap_drop:',
      '      - ALL',
      '  web:',
      '    environment:',
      '      MAPPED: value',
    ].join('\n');
    expect([...composeReads(compose)].sort()).toEqual(['PASSED_THROUGH', 'QUOTED_THROUGH']);
  });

  it("reads a Dockerfile's ARG, ENV and $NAME", () => {
    const dockerfile = [
      'ARG BUILD_ARG=',
      'ENV ONE=1 \\',
      '    TWO=2',
      'ENV LEGACY_FORM value',
      'RUN echo $REFERENCED ${BRACED}',
      'HEALTHCHECK CMD node -e "process.env.CHECKED"',
    ].join('\n');
    expect([...dockerfileReads(dockerfile)].sort()).toEqual([
      'BRACED',
      'BUILD_ARG',
      'CHECKED',
      'LEGACY_FORM',
      'ONE',
      'REFERENCED',
      'TWO',
    ]);
  });

  it("reads a workflow's job and step env keys, not a service container's", () => {
    const workflow = [
      'jobs:',
      '  test:',
      '    env:',
      '      JOB_LEVEL: x',
      '    services:',
      '      db:',
      '        image: neo4j',
      '        env:',
      '          IMAGE_SETTING: x',
      '    steps:',
      '      - name: Run',
      '        run: npm test',
      '        env:',
      "          STEP_LEVEL: 'y'",
      '      - name: Next',
      '        run: true',
    ].join('\n');
    expect([...workflowEnv(workflow)].sort()).toEqual(['JOB_LEVEL', 'STEP_LEVEL']);
  });

  it('passes over a folder or file another test removes during the walk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'configuration-doc-'));
    try {
      for (const sub of ['a', 'b']) {
        mkdirSync(join(dir, sub));
        writeFileSync(join(dir, sub, 'file.ts'), '');
      }
      const files = walk(dir);
      const first = files.next().value as string;
      // The other folder is in the listing already read; it goes before its turn.
      rmSync(join(dir, first.startsWith(join(dir, 'a')) ? 'b' : 'a'), { recursive: true });
      expect([first, ...files]).toEqual([first]);

      rmSync(first);
      expect(readSource(first)).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
