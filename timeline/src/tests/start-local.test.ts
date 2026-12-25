import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'dotenv';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * `start-local.sh` on a clone that already has `.env.local` files (#187): with
 * only a model key in `timeline/.env.local`, as the README advises, it used to
 * start a backend in cloud mode, which dies. Run in a copy, with an `npm` that
 * starts nothing: never against this checkout's own `.env.local` files.
 */
const REPOSITORY = path.resolve(process.cwd(), '..');
const MODEL_KEY = 'sk-ant-do-not-print-me';

describe('start-local.sh and the .env.local files', () => {
  let root: string;
  const file = (name: string): string => path.join(root, name);
  const read = (name: string): string => fs.readFileSync(file(name), 'utf8');
  const write = (name: string, text: string): void => fs.writeFileSync(file(name), text);
  const mode = (name: string): number => fs.statSync(file(name)).mode & 0o777;
  const settings = (): Record<'backend' | 'frontend', Record<string, string>> => ({
    backend: parse(read('timeline/.env.local')),
    frontend: parse(read('frontend/.env.local')),
  });
  /** Only what a shell needs: the test run's own settings must not leak in. */
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    PATH: `${file('bin')}:${process.env.PATH}`,
    HOME: root,
    ...extra,
  });
  const prepare = (): string =>
    execFileSync(process.execPath, [file('scripts/local-env.mjs'), root], { env: env(), encoding: 'utf8' });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-local-'));
    for (const directory of ['scripts', 'bin', 'timeline/node_modules', 'frontend/node_modules']) {
      fs.mkdirSync(file(directory), { recursive: true });
    }
    for (const name of ['start-local.sh', 'scripts/local-env.mjs', 'scripts/read-env.mjs']) {
      fs.copyFileSync(path.join(REPOSITORY, name), file(name));
    }
    fs.writeFileSync(file('bin/npm'), '#!/bin/sh\necho "npm $* key=${VITE_API_KEY-unset}"\n', { mode: 0o755 });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('gives a fresh clone both files, with one key and mode 600', () => {
    const said = prepare();
    const { backend, frontend } = settings();
    expect(backend).toMatchObject({ LOCAL_EXECUTION_ENABLED: 'true', LOCAL_DATA_DIR: './data' });
    expect(backend.ADMIN_API_KEY).toMatch(/^ak_[0-9a-f]{64}$/);
    expect(frontend).toEqual({ VITE_API_KEY: backend.ADMIN_API_KEY, VITE_API_BASE_URL: '/api' });
    expect([mode('timeline/.env.local'), mode('frontend/.env.local')]).toEqual([0o600, 0o600]);
    expect(said).toContain('Created timeline/.env.local with LOCAL_EXECUTION_ENABLED, LOCAL_DATA_DIR, ADMIN_API_KEY');
    expect(said).not.toContain(backend.ADMIN_API_KEY);
  });

  it('adds to a file that holds only a model key, through the script itself, once', () => {
    // As `echo ANTHROPIC_API_KEY=... > timeline/.env.local`, but with no newline at the end.
    const before = `# my key\nANTHROPIC_API_KEY=${MODEL_KEY}`;
    write('timeline/.env.local', before);
    fs.chmodSync(file('timeline/.env.local'), 0o644);

    const first = spawnSync('bash', [file('start-local.sh')], { env: env(), encoding: 'utf8' });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(
      'Added LOCAL_EXECUTION_ENABLED, LOCAL_DATA_DIR, ADMIN_API_KEY to timeline/.env.local'
    );
    expect(first.stdout).toContain('npm run dev');
    expect(first.stdout + first.stderr).not.toContain(MODEL_KEY);

    expect(read('timeline/.env.local').startsWith(`${before}\n`)).toBe(true);
    const { backend, frontend } = settings();
    expect(backend.ANTHROPIC_API_KEY).toBe(MODEL_KEY);
    expect(backend.LOCAL_EXECUTION_ENABLED).toBe('true');
    expect(frontend.VITE_API_KEY).toBe(backend.ADMIN_API_KEY);
    expect(first.stdout).not.toContain(backend.ADMIN_API_KEY);
    expect(mode('timeline/.env.local')).toBe(0o600);

    const files = [read('timeline/.env.local'), read('frontend/.env.local')];
    const second = prepare();
    expect([read('timeline/.env.local'), read('frontend/.env.local')]).toEqual(files);
    expect(second).toContain('nothing added');
    expect(second).not.toContain('Added');
  });

  it('keeps CRLF line endings, comments and values, and does not take a comment for a setting', () => {
    const backendText =
      '# ADMIN_API_KEY=old\r\nexport ADMIN_API_KEY="ak_mine" # note\r\nLOCAL_DATA_DIR=/srv/history\r\n';
    const frontendText = '# VITE_API_BASE_URL=/x\r\n';
    write('timeline/.env.local', backendText);
    write('frontend/.env.local', frontendText);
    prepare();
    expect(read('timeline/.env.local')).toBe(`${backendText}LOCAL_EXECUTION_ENABLED=true\r\n`);
    expect(read('frontend/.env.local')).toBe(`${frontendText}VITE_API_KEY=ak_mine\r\nVITE_API_BASE_URL=/api\r\n`);
  });

  it("gives the backend the frontend's key when only the frontend has one, and counts a blank as missing", () => {
    write('timeline/.env.local', 'ADMIN_API_KEY=\n');
    write('frontend/.env.local', 'VITE_API_KEY=ak_front\n');
    prepare();
    expect(settings().backend.ADMIN_API_KEY).toBe('ak_front');
    const once = read('timeline/.env.local');
    prepare();
    expect(read('timeline/.env.local')).toBe(once);
  });

  it('does not hide what timeline/.env sets, but for the mode this script is for', () => {
    write('timeline/.env', 'LOCAL_EXECUTION_ENABLED=false\nLOCAL_DATA_DIR=/srv/history\nADMIN_API_KEY=ak_base\n');
    prepare();
    expect(read('timeline/.env.local')).toBe('LOCAL_EXECUTION_ENABLED=true\n');
    expect(settings().frontend.VITE_API_KEY).toBe('ak_base');
  });

  it('leaves two keys that differ, and a mode set to cloud, and says so without the values', () => {
    const texts = [
      'LOCAL_EXECUTION_ENABLED=false\nADMIN_API_KEY=ak_one\nLOCAL_DATA_DIR=./data\n',
      'VITE_API_KEY=ak_two\nVITE_API_BASE_URL=/api\n',
    ];
    write('timeline/.env.local', texts[0]);
    write('frontend/.env.local', texts[1]);
    const said = prepare();
    expect([read('timeline/.env.local'), read('frontend/.env.local')]).toEqual(texts);
    expect(said).toContain('is not the ADMIN_API_KEY');
    expect(said).toContain('turns local mode off');
    expect(said).not.toMatch(/ak_(one|two)/);
  });

  const CLOUD = [
    'LOCAL_EXECUTION_ENABLED=false',
    'CLOUD_SINGLE_REPLICA_STATE=true',
    'NEO4J_URI=bolt://db.example:7687',
    'LOCAL_DATA_DIR=/srv/history',
    'ADMIN_API_KEY=ak_base',
    '',
  ].join('\n');

  it('leaves a cloud setup in timeline/.env in charge when .env.local says nothing of the mode', () => {
    for (const cloud of [CLOUD, CLOUD.replace(/^LOCAL.*\n/gm, '')]) {
      write('timeline/.env', cloud);
      const own = `ANTHROPIC_API_KEY=${MODEL_KEY}\n`;
      write('timeline/.env.local', own);
      const said = prepare();
      expect(read('timeline/.env.local')).toBe(own);
      expect(settings().frontend.VITE_API_KEY).toBe('ak_base');
      expect(said).toContain('timeline/.env turns local mode off');
      expect(said).not.toContain('another value');
    }
  });

  it('makes a missing .env.local for local mode beside a cloud setup, and says what it overrides', () => {
    write('timeline/.env', CLOUD);
    const said = prepare();
    expect(read('timeline/.env.local')).toBe('LOCAL_EXECUTION_ENABLED=true\n');
    expect(said).toContain('Note: timeline/.env has another value for LOCAL_EXECUTION_ENABLED.');
    expect(said).not.toContain('turns local mode off');
  });

  it('adds local mode beside a .env copied from the example, and says so', () => {
    write('timeline/.env', 'NEO4J_URI=bolt://localhost:7687\nLOCAL_EXECUTION_ENABLED=false\n');
    write('timeline/.env.local', `ANTHROPIC_API_KEY=${MODEL_KEY}\n`);
    const said = prepare();
    expect(settings().backend.LOCAL_EXECUTION_ENABLED).toBe('true');
    expect(said).toContain('Note: timeline/.env has another value for LOCAL_EXECUTION_ENABLED.');
  });

  it('counts a blank line in .env.local as hiding what .env has, as the backend does', () => {
    write('timeline/.env', 'LOCAL_DATA_DIR=/srv/history\nADMIN_API_KEY=ak_base\n');
    write('timeline/.env.local', 'LOCAL_EXECUTION_ENABLED=true\nLOCAL_DATA_DIR=\nADMIN_API_KEY=\n');
    const said = prepare();
    const { backend, frontend } = settings();
    expect(backend.LOCAL_DATA_DIR).toBe('./data');
    expect(backend.ADMIN_API_KEY).toMatch(/^ak_[0-9a-f]{64}$/);
    expect(frontend.VITE_API_KEY).toBe(backend.ADMIN_API_KEY);
    expect(said).toContain('Note: timeline/.env has another value for LOCAL_DATA_DIR, ADMIN_API_KEY.');
    expect(said).not.toMatch(/srv|ak_/);
  });

  it('writes neither file when the other cannot be made', () => {
    fs.symlinkSync(file('elsewhere/.env.local'), file('frontend/.env.local'));
    expect(refused()).toContain('frontend/.env.local is a link to a file that is not there');
    fs.unlinkSync(file('frontend/.env.local'));

    fs.chmodSync(file('frontend'), 0o500);
    try {
      expect(refused()).toContain('its folder cannot be written (mode 500)');
    } finally {
      fs.chmodSync(file('frontend'), 0o700);
    }

    fs.rmSync(file('frontend'), { recursive: true });
    expect(refused()).toContain('its folder is not there');
    expect(fs.existsSync(file('timeline/.env.local'))).toBe(false);
  });

  /** Runs the settings script where it is expected to stop, and returns what it said. */
  const refused = (): string => {
    const run = spawnSync(process.execPath, [file('scripts/local-env.mjs'), root], { env: env(), encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    return run.stderr;
  };

  // With a blank after the `=`, Node's own reader gives a setting the next line for its value.
  it.each([' ', '\t', '', '  # none'])('keeps the settings after a blank one written as "="%j', (blank) => {
    for (const eol of ['\n', '\r\n']) {
      const text = [
        `NEO4J_PASSWORD=${blank}`,
        'LOCAL_DATA_DIR=/srv/history',
        `REDIS_PASSWORD=${blank}`,
        'LOCAL_EXECUTION_ENABLED=false',
        `ADMIN_API_KEY=${blank}`,
        `ANTHROPIC_API_KEY=${MODEL_KEY}`,
        '',
      ].join(eol);
      write('timeline/.env.local', text);
      fs.rmSync(file('frontend/.env.local'), { force: true });
      prepare();
      const { backend, frontend } = settings();
      expect(read('timeline/.env.local')).toBe(`${text}ADMIN_API_KEY=${backend.ADMIN_API_KEY}${eol}`);
      expect(backend).toMatchObject({ LOCAL_DATA_DIR: '/srv/history', LOCAL_EXECUTION_ENABLED: 'false' });
      expect(backend.ADMIN_API_KEY).toMatch(/^ak_[0-9a-f]{64}$/);
      expect(frontend.VITE_API_KEY).toBe(backend.ADMIN_API_KEY);
    }
  });

  it("reads with the backend's dotenv when it is installed", () => {
    fs.mkdirSync(file('timeline/node_modules/dotenv'));
    write('timeline/node_modules/dotenv/index.js', "exports.parse = () => ({ LOCAL_DATA_DIR: 'x' });");
    write('timeline/.env.local', 'LOCAL_DATA_DIR=./y\n');
    // The stand-in reads no added line, so the script finds that nothing can be added.
    expect(refused()).toContain('cannot be added to');
  });

  it.each([
    ['a line that is not read as a setting', 'LOCAL_DATA_DIR\n', 1],
    ['an exported one', 'A=1\r\n\r\nexport LOCAL_DATA_DIR /srv/history\r\n', 3],
    ['a value that a later blank hides', 'LOCAL_DATA_DIR=/srv/history\nLOCAL_DATA_DIR=\n', 1],
    ['one inside a quoted value', 'NOTE="a\nLOCAL_DATA_DIR=/srv/history\nb"\n', 2],
  ])('changes neither file over %s, and names its line', (_what, text, line) => {
    write('timeline/.env.local', text);
    const said = refused();
    expect(said).toContain(`timeline/.env.local has a line for LOCAL_DATA_DIR (line ${line})`);
    expect(said).not.toContain('/srv');
    expect(read('timeline/.env.local')).toBe(text);
    expect(fs.existsSync(file('frontend/.env.local'))).toBe(false);
  });

  it('leaves both files alone when only the second cannot be added to', () => {
    write('timeline/.env.local', 'A=1\n');
    write('frontend/.env.local', 'VITE_API_KEY\n');
    refused();
    expect([read('timeline/.env.local'), read('frontend/.env.local')]).toEqual(['A=1\n', 'VITE_API_KEY\n']);
  });

  it.each([MODEL_KEY, "it's mine", `ANTHROPIC_API_KEY=${MODEL_KEY}`])(
    "does not put a key that is not this app's in the frontend's file, and says why",
    (key) => {
      write('timeline/.env.local', `ADMIN_API_KEY="${key}"\n`);
      const said = prepare();
      expect(settings().backend.ADMIN_API_KEY).toBe(key);
      expect(settings().frontend).toEqual({ VITE_API_BASE_URL: '/api' });
      expect(said).toContain('was not copied to frontend/.env.local');
      expect(said).not.toContain(key);

      const run = spawnSync('bash', [file('start-local.sh')], { env: env({ ADMIN_API_KEY: key }), encoding: 'utf8' });
      expect(run.stdout).toContain('npm run dev key=unset');
      expect(run.stdout + run.stderr).not.toContain(key);
    }
  );

  it('takes the file from others before the key is in it', () => {
    write('timeline/.env.local', 'A=1\n');
    fs.chmodSync(file('timeline/.env.local'), 0o644);
    const said = prepare();
    expect(mode('timeline/.env.local')).toBe(0o600);
    expect(said.indexOf('Made timeline/.env.local readable by you only')).toBeLessThan(said.indexOf('Added'));
    expect(said).toContain('Made timeline/.env.local');
  });

  it('leaves a stricter mode as it is, and says when it keeps a setting out', () => {
    write('timeline/.env.local', 'A=1\n');
    fs.chmodSync(file('timeline/.env.local'), 0o400);
    expect(refused()).toContain('cannot be written (mode 400)');
    expect([read('timeline/.env.local'), mode('timeline/.env.local')]).toEqual(['A=1\n', 0o400]);

    fs.chmodSync(file('timeline/.env.local'), 0o600);
    prepare();
    fs.chmodSync(file('timeline/.env.local'), 0o400);
    expect(prepare()).toContain('nothing added');
    expect(mode('timeline/.env.local')).toBe(0o400);
  });

  it("sends the environment's ADMIN_API_KEY for the run, as the backend uses it", () => {
    const run = spawnSync('bash', [file('start-local.sh')], {
      env: env({ ADMIN_API_KEY: 'ak_shell' }),
      encoding: 'utf8',
    });
    expect(run.stdout).toContain('npm run dev key=ak_shell');
    expect(read('timeline/.env.local') + read('frontend/.env.local')).not.toContain('ak_shell');
  });
});

describe("the setup script's reading of an .env file", () => {
  it("is dotenv's, which the backend uses", async () => {
    const module = pathToFileURL(path.join(REPOSITORY, 'scripts/read-env.mjs')).href;
    const { readAsDotenv } = (await import(module)) as { readAsDotenv: (text: string) => Record<string, string> };

    const odd = [
      'A=',
      'A= ',
      'A=\t',
      'A = ',
      'A=  # note',
      'A=# note',
      'A="" ',
      "A='' ",
      'A="x" # n',
      'A= x',
      'export A= ',
    ];
    const odder = [
      'A="a',
      "A=x'y",
      'A="a\\nb"',
      'A=`x`',
      'A:1',
      'A: 1',
      'A.B-C=1',
      'A="x"y',
      'A=\'x\' "z"',
      '=x',
      'A',
      '\uFEFFA=1',
    ];
    for (const line of [...odd, ...odder]) {
      for (const eol of ['\n', '\r\n', '\r']) {
        const text = `${line}${eol}B=two${eol}`;
        expect(readAsDotenv(text), JSON.stringify(text)).toEqual(parse(text));
      }
    }

    // Random texts of the characters that mean something, the same ones each run.
    const pieces = ['A', 'B', 'A.b', 'export ', '=', '=', ':', ' ', '\t', '\n', '\n', '\r\n', '\r'];
    pieces.push('"', "'", '`', '#', '\\', '\\n', '$', 'x', '\u00A0');
    let seed = 187;
    const next = (below: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % below;
    };
    for (let run = 0; run < 20_000; run += 1) {
      const text = Array.from({ length: next(24) }, () => pieces[next(pieces.length)]).join('');
      if (JSON.stringify(readAsDotenv(text)) !== JSON.stringify(parse(text))) {
        expect(readAsDotenv(text), JSON.stringify(text)).toEqual(parse(text));
      }
    }
  });
});
