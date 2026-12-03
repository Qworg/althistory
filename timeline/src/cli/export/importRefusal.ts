import type { ImportError } from '@/services/ImportService';
import { ValidationErrorCLI } from '../utils/exitCodes';

/** One reason an importer gave, as the server's importer reports it. */
export type ImportReason = Pick<ImportError, 'path' | 'message'> & { code?: string };

/**
 * A refusal listing the importer's reasons -- the path, the message and the
 * code of each, the first five and a count of the rest -- worded the same in
 * direct mode (the server's checks run in process) and remote mode (the
 * daemon's answer).
 */
export function importRefusal(errors: ReadonlyArray<ImportReason>): ValidationErrorCLI {
  const reasons = errors.map(
    (error) =>
      `${error.path && error.path !== '$' ? `${error.path}: ` : ''}${error.message || error.code || 'refused'}${error.code && error.message ? ` (${error.code})` : ''}`
  );
  return new ValidationErrorCLI(
    reasons.length > 0
      ? `Import refused: ${reasons.slice(0, 5).join('; ')}${reasons.length > 5 ? `; and ${reasons.length - 5} more` : ''}`
      : 'Import refused',
    { errors }
  );
}
