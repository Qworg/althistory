import * as fs from 'fs';
import * as path from 'path';

/**
 * Whether writes are flushed to disk (fsync) before they are reported done.
 * On unless `STORAGE_FSYNC=false`: the test setup turns it off, because a
 * rename is already atomic against a killed process and the suite writes
 * thousands of files; only a power loss or a kernel crash needs the flush.
 */
export function fsyncEnabled(): boolean {
  return process.env.STORAGE_FSYNC !== 'false';
}

export interface AtomicWriteOptions {
  /**
   * Also flush the directory, so the rename itself survives a power loss.
   * Default true. A caller writing several files into one directory can pass
   * false and call `syncDirectory` once after the last.
   */
  syncDirectory?: boolean;
  /**
   * Flush anything to disk at all. Default true (unless `STORAGE_FSYNC=false`).
   * Only for a file whose loss or staleness after a power cut is harmless: the
   * rename still makes it whole or absent against a killed process.
   */
  durable?: boolean;
  /** The file's permission bits, for one that holds a secret (0o600). Default: the process's own. */
  mode?: number;
}

/**
 * Write a file so that a reader sees either the old contents or the new, never
 * part of either, and so that once this resolves the new contents survive the
 * process being killed or the machine losing power: to a temporary file beside
 * it, flushed to disk, then renamed into place, and the rename itself flushed
 * by syncing the directory.
 */
export async function writeFileAtomically(
  target: string,
  content: string | Uint8Array,
  { syncDirectory: syncTheDirectory = true, durable = true, mode }: AtomicWriteOptions = {}
): Promise<void> {
  const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    // `flush` fsyncs the temporary file before it is closed, so the rename
    // below can never publish a name whose data is still only in memory.
    await fs.promises.writeFile(temporary, content, { encoding: 'utf-8', mode, flush: durable && fsyncEnabled() });
    // On Windows a rename onto a file that a scanner or indexer has open
    // fails for a moment (EPERM, EBUSY, EACCES); it is retried briefly.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(temporary, target);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
  } catch (error) {
    await fs.promises.unlink(temporary).catch(() => undefined);
    throw error;
  }
  if (syncTheDirectory && durable) await syncDirectory(path.dirname(target));
}

/**
 * Flush a directory's entries (a rename into it) to disk. Best effort: a
 * platform that cannot open a directory (Windows) keeps the rename in its own
 * journal, and a failure here does not undo a write that has already landed.
 */
export async function syncDirectory(directory: string): Promise<void> {
  if (!fsyncEnabled()) return;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(directory, 'r');
    await handle.sync();
  } catch {
    // Not supported here; the file itself is already flushed.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
