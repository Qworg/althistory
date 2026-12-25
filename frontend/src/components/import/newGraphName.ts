/**
 * The name for a graph made from a file: the file's own, or with the first
 * free number after it when a graph has that name already, so the graph list
 * never shows two that cannot be told apart (#171).
 */
export function newGraphName(fromFile: string | undefined, taken: readonly string[]): string {
  const name = fromFile?.trim() || 'Untitled'
  const used = new Set(taken.map((one) => one.trim()))
  if (!used.has(name)) return name
  const stem = name.replace(/ \(\d+\)$/, '')
  let number = 2
  while (used.has(`${stem} (${number})`)) number += 1
  return `${stem} (${number})`
}
