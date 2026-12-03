/**
 * Paths the caller typed, read against the caller's directory.
 *
 * `bin/althistory` changes into `timeline/` before it starts the CLI (the
 * TypeScript paths and the app's `.env.local` are found from there), so the
 * process's own working directory is not the one the caller typed a relative
 * path in. The wrapper passes the caller's directory as `ALTHISTORY_CWD`, and
 * every path argument (`import <file>`, `export -o`, `ingest text --file`,
 * `--calendar-file`) is resolved against it. Run without the wrapper, under
 * `npm run`, npm's INIT_CWD is the caller's directory (npm changes into the
 * package first); otherwise the process's directory is the caller's.
 */

import * as fs from 'fs';
import * as path from 'path';
import { NotFoundErrorCLI } from './exitCodes';

/** The directory the caller ran the command in. */
export function callerDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.ALTHISTORY_CWD || env.INIT_CWD || process.cwd();
}

/**
 * The text of a file the caller named: "File not found" (exit 4) for a path
 * that names nothing, "Not a file" for a directory.
 */
export async function readUserFile(typed: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const file = resolveUserPath(typed, env);
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundErrorCLI(`File not found: ${file}`);
    if (code === 'EISDIR') throw new NotFoundErrorCLI(`Not a file: ${file}`);
    throw error;
  }
}

/** The same, synchronously, for an option read while the command's flags are. */
export function readUserFileSync(typed: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = resolveUserPath(typed, env);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundErrorCLI(`File not found: ${file}`);
    if (code === 'EISDIR') throw new NotFoundErrorCLI(`Not a file: ${file}`);
    throw error;
  }
}

/** An absolute path for a path the caller typed. */
export function resolveUserPath(typed: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(callerDirectory(env), typed);
}

/**
 * The text of a document the caller gave as JSON or as the path of a file.
 *
 * A path that names a file is read, whatever it looks like (`[draft].json`).
 * Otherwise text that starts like JSON (`{` or `[`) is the document itself,
 * and anything else is a path that names no file: "file not found", not "not
 * valid JSON", which is what reading the path itself as JSON used to report.
 */
export async function readDocumentArgument(source: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const trimmed = source.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const named = await fs.promises.stat(resolveUserPath(source, env)).catch(() => null);
    if (!named?.isFile()) return source;
  }
  return readUserFile(source, env);
}
