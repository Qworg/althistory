/**
 * What an import writes into the metadata of every event and arc it stores:
 * that it was imported, when, by whom and from which graph. It says how the
 * entity came to be in *this* graph, so it stays in the graph and is not part
 * of an export's data: with it, the export of an imported graph was never
 * equal to the document it was made from, and the id of the importer's API key
 * travelled with the file.
 */
export const IMPORT_STAMPS = [
  'imported',
  'importedAt',
  'sourceGraphId',
  'sourceGraphVersion',
  'importMode',
  'importJobId',
  'importedBy',
  'originalId',
  'originalCreatedAt',
] as const;

/** The stamps that name this installation's own records; they leave it in no export. */
const LOCAL_STAMPS: ReadonlySet<string> = new Set(['importJobId', 'importedBy']);

/**
 * `metadata` without the importer's stamps, or as it is when no import stamped
 * it. `keepOrigin` (an export with its provenance) keeps those that say where
 * the entity came from. Undefined when nothing else was in it.
 */
export function withoutImportStamps(metadata: unknown, keepOrigin = false): unknown {
  if (!metadata || typeof metadata !== 'object' || (metadata as { imported?: unknown }).imported !== true) {
    return metadata;
  }
  const stamps: ReadonlySet<string> = keepOrigin ? LOCAL_STAMPS : new Set<string>(IMPORT_STAMPS);
  const kept = Object.entries(metadata).filter(([key]) => !stamps.has(key));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}
