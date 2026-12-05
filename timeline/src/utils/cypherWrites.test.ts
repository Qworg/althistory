/**
 * Which Cypher statements commit in batches of their own, and so must run as
 * an auto-commit query (#87 review): every form Neo4j accepts, and never the
 * words inside a string or a comment.
 */

import { describe, it, expect } from 'vitest';
import { commitsInBatches, cypherCode } from './cypherWrites';

const CALL = 'MATCH (n:Event) WHERE n.graphId = $graphId CALL { WITH n DETACH DELETE n }';

describe('commitsInBatches', () => {
  it.each([
    ['in transactions', `${CALL} IN TRANSACTIONS`],
    ['of rows', `${CALL} IN TRANSACTIONS OF 1000 ROWS`],
    ['concurrent, with a number', `${CALL} IN 4 CONCURRENT TRANSACTIONS OF 100 ROWS`],
    ['concurrent, with no number', `${CALL} IN CONCURRENT TRANSACTIONS`],
    ['concurrent, with a parameter', `${CALL} IN $c CONCURRENT TRANSACTIONS OF 10 ROWS`],
    ['concurrent, with a quoted parameter', `${CALL} IN $\`odd param\` CONCURRENT TRANSACTIONS`],
    ['lower case, over lines', `${CALL}\n  in\n  transactions`],
    ['a line comment between } and IN', `${CALL} // one batch at a time\n IN TRANSACTIONS`],
    ['a block comment between } and IN', `${CALL} /* batched */ IN TRANSACTIONS`],
  ])('matches %s', (_name, query) => {
    expect(commitsInBatches(query)).toBe(true);
  });

  it.each([
    ['a plain write', 'MATCH (n:Event {id: $id}) DETACH DELETE n'],
    ['a CALL subquery in one transaction', `${CALL} RETURN count(*)`],
    ['the words in a string', "CREATE (:Event {description: 'CALL { x } IN TRANSACTIONS'})"],
    ['the words in a double-quoted string', 'CREATE (:Event {description: "} IN CONCURRENT TRANSACTIONS"})'],
    ['the words in an escaped string', "CREATE (:Event {description: 'it\\'s } IN TRANSACTIONS'})"],
    ['the words in a comment', `${CALL} // IN TRANSACTIONS would batch it\nRETURN 1`],
    ['the words in a block comment', `MATCH (n) /* } IN TRANSACTIONS */ RETURN n`],
    ['the words in a quoted name', 'MATCH (n) RETURN n.`} IN TRANSACTIONS` AS x'],
  ])('does not match %s', (_name, query) => {
    expect(commitsInBatches(query)).toBe(false);
  });
});

describe('cypherCode', () => {
  it('blanks strings, quoted names and comments, and keeps the rest', () => {
    expect(cypherCode("RETURN 'a}b', \"c\", `d``e` // f\n, 1 /* g */")).toBe('RETURN  ,  ,    \n, 1  ');
  });

  it('ends a string that is never closed at the end of the statement', () => {
    expect(cypherCode("RETURN 'open")).toBe('RETURN  ');
  });
});
