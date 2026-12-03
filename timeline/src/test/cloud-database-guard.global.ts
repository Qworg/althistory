/**
 * Global setup for the cloud suites (`vitest.cloud.config.ts`): runs once,
 * before any suite, and stops the run if a database the suites would use holds
 * data they did not create. See `cloud-database-guard.ts` for the rule.
 *
 * Both sets of credentials are checked, as `cloud-guard.setup.ts` probes both:
 * the repository suites read NEO4J_TEST_*, and the code under test (through
 * `getDatabaseManager()`) reads NEO4J_*.
 */

import neo4j from 'neo4j-driver';
import { THROWAWAY_MARKER_LABEL, judgeCloudDatabase, refusalMessage } from './cloud-database-guard';

interface Target {
  uri: string;
  username: string;
  password: string;
  database: string;
}

function targets(): Target[] {
  const database = process.env.NEO4J_TEST_DATABASE || process.env.NEO4J_DATABASE || 'neo4j';
  const all: Array<Partial<Target>> = [
    {
      uri: process.env.NEO4J_TEST_URI,
      username: process.env.NEO4J_TEST_USERNAME,
      password: process.env.NEO4J_TEST_PASSWORD,
      database: process.env.NEO4J_TEST_DATABASE || database,
    },
    {
      uri: process.env.NEO4J_URI,
      username: process.env.NEO4J_USERNAME,
      password: process.env.NEO4J_PASSWORD,
      database: process.env.NEO4J_DATABASE || database,
    },
  ];
  const seen = new Set<string>();
  const out: Target[] = [];
  for (const t of all) {
    // A missing URI is reported by cloud-guard.setup.ts, with its own message.
    if (!t.uri) continue;
    const key = `${t.uri}|${t.database}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ uri: t.uri, username: t.username ?? 'neo4j', password: t.password ?? '', database: t.database ?? 'neo4j' });
  }
  return out;
}

async function guard(target: Target): Promise<void> {
  const name = `${target.uri} (database "${target.database}")`;
  const driver = neo4j.driver(target.uri, neo4j.auth.basic(target.username, target.password));
  const session = driver.session({ database: target.database });
  try {
    const result = await session.run(
      `OPTIONAL MATCH (m:${THROWAWAY_MARKER_LABEL}) WITH count(m) AS markers
       OPTIONAL MATCH (n) RETURN markers, count(n) AS nodes`
    );
    const record = result.records[0];
    const markers = neo4j.integer.toNumber(record.get('markers'));
    const nodes = neo4j.integer.toNumber(record.get('nodes'));
    const verdict = judgeCloudDatabase({ markers, nodes });
    if (verdict === 'refuse') {
      throw new Error(refusalMessage(name, nodes));
    }
    if (verdict === 'claim') {
      await session.run(`CREATE (:${THROWAWAY_MARKER_LABEL} {claimedAt: datetime()})`);
    }
  } finally {
    await session.close();
    await driver.close();
  }
}

export default async function setup(): Promise<void> {
  for (const target of targets()) {
    await guard(target);
  }
}
