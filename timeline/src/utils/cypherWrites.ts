/** A statement that can change data. Over-matching is safe: it only picks the transactional path. */
const WRITES = /\b(CREATE|MERGE|SET|DELETE|REMOVE|DROP|LOAD\s+CSV|FOREACH)\b|apoc\.(create|merge|refactor|periodic|do|cypher\.(doIt|run))/i;

/** Whether a Cypher statement can change data. */
export const isWriteQuery = (query: string): boolean => WRITES.test(query);

/** `CALL { ... } IN TRANSACTIONS`: commits its own batches, so Neo4j runs it only outside an explicit transaction. */
const IN_TRANSACTIONS = /\}\s*IN\s+(\d+\s+CONCURRENT\s+)?TRANSACTIONS\b/i;

/** Whether a Cypher statement commits in batches of its own (and so must run as an auto-commit query). */
export const commitsInBatches = (query: string): boolean => IN_TRANSACTIONS.test(query);
