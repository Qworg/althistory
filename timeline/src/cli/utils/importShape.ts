/**
 * What both engines refuse of an import document before anything is made: one
 * that holds nothing to import used to make an empty "Imported Timeline" in
 * direct mode and a 500 through the app, and links under the wrong key were
 * dropped without a word.
 */

import { ValidationErrorCLI } from './exitCodes';

const SECTIONS = ['events', 'arcs', 'causalRelationships', 'inferredPressures'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function checkImportShape(document: unknown): void {
  if (!isRecord(document)) {
    throw new ValidationErrorCLI(
      'Import content must be an export document (a JSON object with version, metadata and data)'
    );
  }
  // The `{ success, data: { content } }` envelope `export` prints is not the document.
  if (typeof document.success === 'boolean' && isRecord(document.data) && typeof document.data.content === 'string') {
    throw new ValidationErrorCLI(
      'This is the output of "export", not the export document: write the document with "export -o <file>" (or --format json), ' +
        'or take data.content'
    );
  }
  const data = document.data ?? document;
  // A data section of the wrong type is refused by the importer, which says which.
  if (!isRecord(data)) return;
  if (data.relationships !== undefined && data.causalRelationships === undefined) {
    throw new ValidationErrorCLI('The causal links of an import are under "causalRelationships", not "relationships"');
  }
  // A document that says what it is (a version, its metadata) is the importer's to judge.
  const claimsExport = document.version !== undefined || document.metadata !== undefined;
  if (!claimsExport && !SECTIONS.some((section) => data[section] !== undefined)) {
    throw new ValidationErrorCLI(`Nothing to import: the document holds none of ${SECTIONS.join(', ')}`);
  }
}
