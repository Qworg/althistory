import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readDocumentArgument, resolveUserPath } from './userPath';
import { readInputText } from './inputText';
import { ExitCode } from './exitCodes';

/**
 * `bin/althistory` runs the CLI from `timeline/`, and passes the directory the
 * caller ran it in as ALTHISTORY_CWD: a relative path is the caller's.
 */
describe("paths read against the caller's directory", () => {
  let dir: string;
  const env = (): NodeJS.ProcessEnv => ({ ALTHISTORY_CWD: dir });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'althistory-caller-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("resolves a relative path against ALTHISTORY_CWD, not the process's directory", () => {
    expect(resolveUserPath('out.json', env())).toBe(path.join(dir, 'out.json'));
    expect(resolveUserPath('./a/b.json', env())).toBe(path.join(dir, 'a', 'b.json'));
    // An absolute path is the path.
    expect(resolveUserPath('/elsewhere/x.json', env())).toBe(path.resolve('/elsewhere/x.json'));
    // Without the wrapper the process's directory is the caller's.
    expect(resolveUserPath('out.json', {})).toBe(path.resolve(process.cwd(), 'out.json'));
  });

  it('reads a document from a relative path, and takes JSON text as the document', async () => {
    fs.writeFileSync(path.join(dir, 'export.json'), '{"version":"1.1"}');
    await expect(readDocumentArgument('./export.json', env())).resolves.toBe('{"version":"1.1"}');
    await expect(readDocumentArgument('  {"inline": true}', env())).resolves.toBe('  {"inline": true}');
  });

  it('says "file not found" for a path that names no file, instead of reading the path as JSON', async () => {
    await expect(readDocumentArgument('bad.json', env())).rejects.toMatchObject({
      exitCode: ExitCode.NOT_FOUND,
      message: `File not found: ${path.join(dir, 'bad.json')}`,
    });
  });

  it('says "file not found" for a missing --file', async () => {
    await expect(readInputText({ file: path.join(dir, 'notes.txt') })).rejects.toMatchObject({ exitCode: ExitCode.NOT_FOUND });
  });
});
