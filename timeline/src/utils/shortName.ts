/** The longest name a message gives in full. */
const LONGEST_NAME = 80;

/** An event's description or an arc's name as a message gives it: on one line, and shortened when long. */
export function shortName(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const letters = Array.from(line);
  return letters.length > LONGEST_NAME
    ? `${letters
        .slice(0, LONGEST_NAME - 3)
        .join('')
        .trimEnd()}...`
    : line;
}
