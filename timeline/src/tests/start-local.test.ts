import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
    for (const name of ['start-local.sh', 'scripts/local-env.mjs']) {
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

  it("sends the environment's ADMIN_API_KEY for the run, as the backend uses it", () => {
    const run = spawnSync('bash', [file('start-local.sh')], {
      env: env({ ADMIN_API_KEY: 'ak_shell' }),
      encoding: 'utf8',
    });
    expect(run.stdout).toContain('npm run dev key=ak_shell');
    expect(read('timeline/.env.local') + read('frontend/.env.local')).not.toContain('ak_shell');
  });
});
