/**
 * The relative links and anchors in the repository's Markdown (#187): a file
 * that moved, or a heading that was reworded, leaves a link that goes nowhere
 * and nothing else notices. Links to other sites are not followed.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
/** Not ours, built, or data. A folder whose name starts with a dot is skipped too, but for these. */
const SKIPPED = new Set(['node_modules', 'dist', 'dist-demo', '_site', 'coverage', 'data', 'test-results']);
const DOT_FOLDERS = new Set(['.mcp', '.github']);

/**
 * The Markdown that is in the repository: a note of someone's own beside it is
 * theirs. Without git, or outside a clone, every page in the folders is read.
 */
function markdownFiles(): string[] {
  try {
    const listed = execFileSync('git', ['ls-files', '-z', '--', '*.md'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const files = listed.split('\0').filter(Boolean);
    if (files.length > 0) return files.map((file) => join(ROOT, file)).filter((file) => existsSync(file));
  } catch {
    // No git here.
  }
  return markdownIn(ROOT);
}

function markdownIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      const skipped = SKIPPED.has(entry.name) || (entry.name.startsWith('.') && !DOT_FOLDERS.has(entry.name));
      return skipped ? [] : markdownIn(path);
    }
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : [];
  });
}

/** The text without its fenced code, whose lines are kept blank. */
function withoutFences(markdown: string): string[] {
  let fence: string | null = null;
  return markdown.split(/\r?\n/).map((line) => {
    const mark = /^\s*(?:>\s*)*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark.startsWith(fence)) fence = null;
      return '';
    }
    if (mark) fence = mark;
    return mark ? '' : line;
  });
}

/** The anchors GitHub gives a page: one for each heading, and any `id` or `name` written as HTML. */
function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of withoutFences(markdown)) {
    for (const [, id] of line.matchAll(/<[a-z][^>]*\s(?:id|name)="([^"]+)"/gi)) anchors.add(id);
    const heading = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const slug = heading
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
      .replace(/ /g, '-');
    const before = seen.get(slug) ?? 0;
    seen.set(slug, before + 1);
    anchors.add(before === 0 ? slug : `${slug}-${before}`);
  }
  return anchors;
}

/** The links of a page and their lines: `[text](target)`, images, `[ref]: target`, and HTML's `href` and `src`. */
function linksOf(markdown: string): Array<{ target: string; line: number }> {
  // Code spans and links may both run over a line's end, but not over a blank line.
  const text = withoutFences(markdown)
    .join('\n')
    .replace(/(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[^])*?(?<!`)\1(?!`)/g, (code) => code.replace(/[^\n]/g, ' '));
  return [
    ...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g),
    ...text.matchAll(/^[ \t]*\[[^\]\n]+\]:\s+<?([^\s>]+)>?/gm),
    ...text.matchAll(/<[a-z][^>]*\s(?:href|src)="([^"]+)"/gi),
  ]
    .map((match) => ({ target: match[1], at: match.index + match[0].lastIndexOf(match[1]) }))
    .sort((a, b) => a.at - b.at)
    .map(({ target, at }) => ({ target, line: text.slice(0, at).split('\n').length }));
}

/** What is wrong with a link in `file`, or null. */
function linkProblem(file: string, target: string): string | null {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) return null;
  const [path, fragment] = target.split('#');
  const to = path === '' ? file : resolve(dirname(file), decodeURIComponent(path.split('?')[0]));
  if (!existsSync(to)) return 'no such file';
  if (!fragment || !to.endsWith('.md') || !statSync(to).isFile()) return null;
  return anchorsOf(readFileSync(to, 'utf8')).has(decodeURIComponent(fragment)) ? null : 'no such heading';
}

describe('Markdown links', () => {
  it('go to files and headings that are there', () => {
    const files = markdownFiles();
    expect(files).toContain(join(ROOT, 'README.md'));
    const broken = files.flatMap((file) =>
      linksOf(readFileSync(file, 'utf8')).flatMap(({ target, line }) => {
        const problem = linkProblem(file, target);
        return problem ? [`${relative(ROOT, file)}:${line}: ${target} (${problem})`] : [];
      })
    );
    expect(broken).toEqual([]);
  });

  it('are read as GitHub reads them', () => {
    const page = [
      '# The `X-Graph-Id` header & more',
      '## 3. Inventing a world',
      '## Twice',
      '## Twice',
      '```md',
      '# not a heading [nor](a-link.md)',
      '```',
      'See [one](a.md#b), `[two](b.md)`, ![three](<c.png>) and [four](d.md "title").',
      '[ref]: e.md',
      '<a id="here" href="f.md">x</a>',
    ].join('\n');
    expect([...anchorsOf(page)]).toEqual([
      'the-x-graph-id-header--more',
      '3-inventing-a-world',
      'twice',
      'twice-1',
      'here',
    ]);
    expect(linksOf(page).map(({ target }) => target)).toEqual(['a.md#b', 'c.png', 'd.md', 'e.md', 'f.md']);

    const wrapped = [
      'See [a long',
      'name](one.md), `code',
      'over two` lines [two](',
      'two.md',
      '"title").',
      '',
      '`[x](no.md)`',
    ];
    expect(linksOf(wrapped.join('\n'))).toEqual([
      { target: 'one.md', line: 2 },
      { target: 'two.md', line: 4 },
    ]);
    // What is read where there is no git.
    expect(markdownIn(ROOT)).toContain(join(ROOT, 'docs', 'export-format.md'));

    const readme = join(ROOT, 'README.md');
    expect(linkProblem(readme, 'https://example.com/none')).toBeNull();
    expect(linkProblem(readme, 'docs/none.md')).toBe('no such file');
    expect(linkProblem(readme, 'docs/export-format.md#no-such-part')).toBe('no such heading');
    expect(linkProblem(readme, 'docs/export-format.md#the-checksum')).toBeNull();
  });
});
