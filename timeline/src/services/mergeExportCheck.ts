/**
 * What the importer would refuse in the export of a merge's result.
 *
 * A graph this app writes must import again. Rather than keep a second list of
 * the importer's rules, the merge asks the importer: the merged graph's own
 * export is checked by each step an import runs, and nothing is written.
 */

import { formatHistoricalTimestamp, storedCalendarSet, toInstant } from '@althistory/calendar';
import type { AlthistoryExport } from './ExportService';
import { ImportService, withRecordedParents } from './ImportService';
import { emptyGraphState, judgeEveryCheck, planImport } from './importPlan';

export interface ExportProblem {
  /** The same problem in another export of the graph has the same key, wherever its record is listed. */
  key: string;
  code: string;
  message: string;
  /** The record it is about, when it is about one. */
  record?: { entityType: string; entityId: string };
}

/** The importer, for a document already in memory: the limit on an upload's size is not a rule about the graph. */
class DocumentCheck extends ImportService {
  validateSize(): null {
    return null;
  }
}

const SECTIONS = {
  events: 'event',
  arcs: 'arc',
  causalRelationships: 'relationship',
  inferredPressures: 'pressure',
} as const;

/** A stored moment, as the importer's messages quote it. */
const STORED_MOMENT = /(?<![\w-])[+-]?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

export function createExportCheck(dataDir: string): (document: AlthistoryExport) => Promise<ExportProblem[]> {
  const importer = new DocumentCheck({ dataDir });

  return async (exported) => {
    const problems = new Map<string, ExportProblem>();
    const document = withRecordedParents(exported);
    const shownIn = storedCalendarSet(document.metadata.calendar);
    /** A message for the person merging: its dates as the graph shows them, not as they are stored. */
    const inWords = (message: string): string => {
      const said = message.replace(STORED_MOMENT, (text) => {
        const moment = toInstant(text);
        return Number.isNaN(moment.getTime()) ? text : formatHistoricalTimestamp(moment, 'en-US', shownIn);
      });
      // A message that gave a world's date and then the stored one now says it twice.
      return shownIn
        ? said.replace(/([^()"]+) \(([^()]+)\)/g, (all, a: string, b: string) => (a.endsWith(b) ? a : all))
        : said;
    };
    const add = (errors: ReadonlyArray<{ path: string; message: string; code: string }>): void => {
      for (const { path, message, code } of errors) {
        const at = /^\$\.data\.(events|arcs|causalRelationships|inferredPressures)\[(\d+)\]/.exec(path);
        const section = at?.[1] as keyof typeof SECTIONS | undefined;
        const listed = section ? (document.data[section] as Array<{ id?: unknown }>)[Number(at![2])] : undefined;
        const record =
          section && typeof listed?.id === 'string'
            ? { entityType: SECTIONS[section], entityId: listed.id }
            : undefined;
        const key = `${code}|${record ? `${record.entityType}:${record.entityId}` : ''}|${message}`;
        if (!problems.has(key))
          problems.set(key, { key, code, message: inWords(message), ...(record ? { record } : {}) });
      }
    };

    // Every step an import runs, each whatever the one before it found: a
    // problem the graph had already must not hide one the merge makes.
    add((await importer.validateFormat(document)).errors);
    const { data: read, calendar } = await importer.readDates(document, { mode: 'create-new' });
    add(importer.validateTemporalConstraints(read));
    add(await importer.validateCrossGraphReferences(read));
    try {
      const graph = emptyGraphState();
      const plan = planImport({
        document: read,
        graph,
        mode: 'create-new',
        graphId: undefined,
        settle: () => undefined,
        calendar,
      });
      add(judgeEveryCheck(plan, graph).map(({ error }) => error));
    } catch {
      // Records too malformed to plan: the format check above has named them.
    }
    return [...problems.values()];
  };
}
