/** A statement that can change data. Over-matching is safe: it only picks the transactional path. */
const WRITES =
  /\b(CREATE|MERGE|SET|DELETE|REMOVE|DROP|LOAD\s+CSV|FOREACH)\b|apoc\.(create|merge|refactor|periodic|do|cypher\.(doIt|run))/i;

/** Whether a Cypher statement can change data. */
export const isWriteQuery = (query: string): boolean => WRITES.test(query);

/**
 * `CALL { ... } IN [[n] CONCURRENT] TRANSACTIONS`: commits its own batches, so
 * Neo4j runs it only outside an explicit transaction. The concurrency is a
 * number, a parameter, or left out.
 */
// A quoted parameter (`$`a b``) reaches it blanked, as `$ `.
const IN_TRANSACTIONS = /\}\s*IN\s+(?:(?:\d+|\$\w*)\s+)?(?:CONCURRENT\s+)?TRANSACTIONS\b/i;

/**
 * The statement with its string literals, quoted names and comments blanked
 * out (each replaced by a space), so a pattern matches only the Cypher itself:
 * `'} IN TRANSACTIONS'` in a description is text, and a comment between `}`
 * and `IN` is not.
 */
export function cypherCode(query: string): string {
  let code = '';
  let i = 0;
  while (i < query.length) {
    const char = query[i]!;
    const next = query[i + 1];
    if (char === '/' && next === '/') {
      const end = query.indexOf('\n', i);
      i = end === -1 ? query.length : end;
      code += ' ';
    } else if (char === '/' && next === '*') {
      const end = query.indexOf('*/', i + 2);
      i = end === -1 ? query.length : end + 2;
      code += ' ';
    } else if (char === "'" || char === '"' || char === '`') {
      i += 1;
      for (;;) {
        if (i >= query.length) break;
        // A backslash escapes the next character in a string; in a quoted name a doubled backtick is one.
        if (char !== '`' && query[i] === '\\') {
          i += 2;
          continue;
        }
        if (query[i] !== char) {
          i += 1;
          continue;
        }
        if (char === '`' && query[i + 1] === '`') {
          i += 2;
          continue;
        }
        i += 1;
        break;
      }
      code += ' ';
    } else {
      code += char;
      i += 1;
    }
  }
  return code;
}

/** Whether a Cypher statement commits in batches of its own (and so must run as an auto-commit query). */
export const commitsInBatches = (query: string): boolean => IN_TRANSACTIONS.test(cypherCode(query));
