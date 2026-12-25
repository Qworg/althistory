/**
 * @vitest-environment node
 */

/** The examples the documentation tells a reader to run, run (#187). */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { world } from '../../../media/src/seed/scenario';
import { runCLI } from '@/cli/index';
import { noApp } from '@/test/noApp';

const ROOT = path.join(__dirname, '..', '..', '..');
const EXAMPLE = path.join(ROOT, 'docs', 'examples', 'vael-calendars.json');

/** The fenced blocks of one language in a document. */
function blocks(document: string, language: string): string[] {
  const text = fs.readFileSync(path.join(ROOT, document), 'utf8');
  return [...text.matchAll(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\``, 'gm'))].map(([, body]) => body);
}

describe('the examples in the documentation', () => {
  let folder: string;
  const created: string[] = [];

  async function cli(...args: string[]) {
    let out = '';
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out += chunk.toString();
      return true;
    });
    try {
      const code = await runCLI(['node', 'althistory', ...args], noApp);
      const body = JSON.parse(out);
      expect({ code, error: body.error }).toEqual({ code: 0, error: undefined });
      return body.data;
    } finally {
      spy.mockRestore();
    }
  }

  async function createWorld(file: string): Promise<string> {
    const graph = await cli('graph', 'create', 'Vael', '--calendar-file', file);
    created.push(graph.id);
    return graph.id;
  }

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-examples-'));
  });

  afterEach(async () => {
    for (const id of created.splice(0)) await cli('graph', 'delete', id);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('README: Vael from its calendar file, then an event on a date of its own', async () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    expect(readme).toContain('--calendar-file docs/examples/vael-calendars.json');
    const id = await createWorld(EXAMPLE);
    const args = ['-g', id, '-a', 'Priests', '--target', 'Kings', '-t', "Midyear's Day, 141 AR"];
    const event = await cli('event', 'add', 'The harbours close', ...args);
    expect(event.worldDate ?? JSON.stringify(event)).toContain("Midyear's Day, 141 AR");
    await cli('event', 'add', 'Thaw', '-g', id, '-a', 'a', '--target', 'b', '-t', 'Thaw 4, 312 AR');
    await cli('event', 'add', 'Tide', '-g', id, '-a', 'a', '--target', 'b', '-t', 'Flooding 20, 5 TC');
  });

  it("the calendar file is the example world's", () => {
    expect(JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'))).toEqual(world.graph.calendar);
  });

  it.each(['docs/specs/world-calendars.md', 'docs/mcp-agent-guide.md'])(
    '%s: its calendar set is accepted',
    async (document) => {
      const sets = blocks(document, 'json').filter((block) => block.includes('"dayLength"'));
      expect(sets).toHaveLength(1);
      const file = path.join(folder, 'calendars.json');
      fs.writeFileSync(file, sets[0]);
      await createWorld(file);
    }
  );

  it('export-format.md: the checksum check runs as a file, and prints true for an export', async () => {
    const id = await createWorld(EXAMPLE);
    await cli('event', 'add', 'The tide — “rises”', '-g', id, '-a', 'Sea', '--target', 'Vael', '-t', 'Thaw 312 AR');
    await cli('export', id, '--format', 'json', '--output', path.join(folder, 'export.json'));
    const [snippet] = blocks('docs/export-format.md', 'js').filter((block) => block.includes('checksum'));
    fs.writeFileSync(path.join(folder, 'verify.cjs'), snippet);
    const run = () => execFileSync(process.execPath, ['verify.cjs'], { cwd: folder, encoding: 'utf8' }).trim();
    expect(run()).toBe('true');
    const exported = path.join(folder, 'export.json');
    fs.writeFileSync(exported, fs.readFileSync(exported, 'utf8').replace(/rises/g, 'falls'));
    expect(run()).toBe('false');
  });
});
