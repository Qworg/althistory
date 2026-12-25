import type { ImportWarning, ImportWarningCode } from './ImportService';

/** How many warnings of one kind are shown with its count. */
const FIRST_OF_A_KIND = 5;

/** The warnings of one kind: how many there are, and the first of them. */
export interface ImportWarningGroup {
  code: ImportWarningCode;
  count: number;
  first: ImportWarning[];
}

/** Warnings by their code, in the order the first of each kind came (#171). */
export function groupImportWarnings(warnings: readonly ImportWarning[]): ImportWarningGroup[] {
  const groups = new Map<ImportWarningCode, ImportWarningGroup>();
  for (const warning of warnings) {
    const group = groups.get(warning.code) ?? { code: warning.code, count: 0, first: [] };
    group.count += 1;
    if (group.first.length < FIRST_OF_A_KIND) group.first.push(warning);
    groups.set(warning.code, group);
  }
  return [...groups.values()];
}

/** An answer that lists warnings, with them grouped beside the list. */
export function withWarningGroups<T extends { warnings: ImportWarning[] }>(
  answer: T
): T & { warningGroups: ImportWarningGroup[] } {
  return { ...answer, warningGroups: groupImportWarnings(answer.warnings) };
}
