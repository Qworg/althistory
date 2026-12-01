import * as fs from 'fs';

/**
 * Write a file so that a reader sees either the old contents or the new, never
 * part of either: to a temporary file beside it, then renamed into place.
 */
export async function writeFileAtomically(target: string, content: string): Promise<void> {
  const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.promises.writeFile(temporary, content, 'utf-8');
    // On Windows a rename onto a file that a scanner or indexer has open
    // fails for a moment (EPERM, EBUSY, EACCES); it is retried briefly.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(temporary, target);
        return;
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
}
