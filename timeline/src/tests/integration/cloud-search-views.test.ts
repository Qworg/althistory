/**
 * The server-side views of #106 against a real Neo4j: the event list's text
 * search and list filters, the actor summary, and the causal graph's
 * neighbourhoods and overview. Each answers what local mode answers
 * (`large-graph-views.test.ts`), stays inside its graph, and, by EXPLAIN,
 * starts from a hinted seek of a graph-scoped index rather than a read of
 * every graph's events or links, with fresh index statistics or old ones.
 *
 * It runs only under `vitest.cloud.config.ts` (`./scripts/run-cloud-tests.sh`).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Session } from 'neo4j-driver';
import { Container, GraphScopedRepositories, initializeContainer, cleanupContainer } from '@/container';
import { AppConfig, loadConfig } from '@/utils/config';
import { getDatabaseManager, initializeDatabaseManager } from '@/utils/database';
import { initializeSchema } from '@/utils/schema';
import type { Event } from '@/models/Event';
import { toInstant } from '@althistory/calendar';

const relationship = { weight: 0.5, confidence: 0.9, evidence: 'Observed', relationship_type: 'direct' as const };

interface PlanNode {
  operatorType: string;
  arguments?: Record<string, unknown>;
  children?: PlanNode[];
}

/** Every operator of a plan, with its details (which index a seek reads). */
function operators(plan: PlanNode): Array<{ operator: string; details: string }> {
  return [
    { operator: plan.operatorType, details: String(plan.arguments?.Details ?? plan.arguments?.details ?? '') },
    ...(plan.children ?? []).flatMap(operators),
  ];
}

describe('server-side search and views in cloud mode (#106)', () => {
  let container: Container;
  let session: Session;
  let testDataDir: string;
  let counter = 0;
  const nextGraphId = (label: string) => `${label}-${process.pid}-${++counter}`;

  beforeAll(async () => {
    testDataDir = path.join(os.tmpdir(), `cloud-search-views-${process.pid}-${Date.now()}`);
    await fs.mkdir(testDataDir, { recursive: true });
    const base = loadConfig();
    const config: AppConfig = {
      ...base,
      localExecution: { ...base.localExecution, dataDirectory: testDataDir, backupEnabled: false },
    };
    const databaseManager = initializeDatabaseManager(config.database);
    await databaseManager.initializeNeo4j();
    await initializeSchema();
    container = initializeContainer(databaseManager, config);
    await container.initialize();
    session = getDatabaseManager().getNeo4jSession();
  });

  afterAll(async () => {
    // Two graphs here share ids: the suites after this one migrate constraints that a shared id would break.
    if (session) await session.run('MATCH (n) WHERE n:Event OR n:Arc DETACH DELETE n');
    if (session) await session.close();
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await session.run('MATCH (n) WHERE n:Event OR n:Arc DETACH DELETE n');
  });

  /** Graph A: forty events (a chain of links through 20..30, a hub at 0); graph B: decoys that match everything. */
  async function seed(): Promise<{ a: GraphScopedRepositories; b: GraphScopedRepositories; events: Event[] }> {
    const a = await container.graphScopedRepositories(nextGraphId('views-a'));
    const b = await container.graphScopedRepositories(nextGraphId('views-b'));
    const events: Event[] = [];
    for (let i = 0; i < 40; i++) {
      events.push(
        await a.eventRepository.create({
          id: `ev-${String(i).padStart(2, '0')}`,
          description: i === 33 ? 'The Needle Treaty' : `Event ${i}`,
          actor: i >= 35 ? 'Late Comer' : `Actor ${i % 4}`,
          target: `Target ${i % 5}`,
          timestamp: new Date(Date.UTC(1900, 0, 1 + i)),
        })
      );
    }
    for (let i = 20; i < 30; i++) await a.causalService.createCausalLink(events[i]!, events[i + 1]!, relationship);
    for (let k = 1; k <= 6; k++) {
      await a.causalService.createCausalLink(events[0]!, events[k]!, { ...relationship, weight: 0.9 - k / 100 });
    }
    // Graph B: the same ids, names and text, linked to each other.
    const decoys: Event[] = [];
    for (const i of [0, 1, 25, 33]) {
      decoys.push(
        await b.eventRepository.create({
          id: `ev-${String(i).padStart(2, '0')}`,
          description: 'needle in B',
          actor: 'Late Comer',
          target: 'Target 1',
          timestamp: new Date(Date.UTC(1900, 0, 1 + i)),
        })
      );
    }
    await b.causalService.createCausalLink(decoys[0]!, decoys[2]!, relationship);
    return { a, b, events };
  }

  it('searches and filters one graph, as local mode does', async () => {
    const { a } = await seed();
    const ids = (events: Event[]) => events.map((event) => event.id);

    expect(ids(await a.eventRepository.findMatching({ text: 'nEEDLE' }))).toEqual(['ev-33']);
    expect(await a.eventRepository.countMatching({ text: 'nEEDLE' })).toBe(1);
    // In the actor and the target too.
    expect(await a.eventRepository.countMatching({ text: 'late com' })).toBe(5);
    expect(await a.eventRepository.countMatching({ text: 'target 4' })).toBe(8);

    expect(ids(await a.eventRepository.findMatching({ actors: ['Actor 1', 'Late Comer'] }, 3, 7))).toEqual([
      'ev-29',
      'ev-33',
      'ev-35',
    ]);
    expect(await a.eventRepository.countMatching({ actors: ['Actor 1', 'Late Comer'] })).toBe(14);
    expect(await a.eventRepository.countMatching({ targets: ['Target 0', 'Target 1'] })).toBe(16);
    expect(
      ids(await a.eventRepository.findMatching({ involving: ['Late Comer'], start: new Date('1900-02-06T00:00:00Z') }))
    ).toEqual(['ev-36', 'ev-37', 'ev-38', 'ev-39']);
  });

  it('counts one graph by period, and samples it evenly, as local mode does (#171)', async () => {
    const { a } = await seed();
    const { eventRepository } = a;
    const all = await eventRepository.periodCounts({}, 4);
    // Forty days in four: the last event is in the last period.
    expect([all.total, all.periods.map((period) => period.count)]).toEqual([40, [10, 10, 10, 10]]);
    expect(all.first!.toISOString()).toBe('1900-01-01T00:00:00.000Z');
    expect(all.last!.toISOString()).toBe('1900-02-09T00:00:00.000Z');
    expect(await eventRepository.periodCounts({ text: 'nothing at all' }, 4)).toMatchObject({ total: 0, periods: [] });
    expect((await eventRepository.periodCounts({ involving: ['Late Comer'] }, 1000)).periods).toHaveLength(5);

    const sample = await eventRepository.findSpread({}, 4);
    expect([sample.total, sample.events.map((event) => event.id)]).toEqual([40, ['ev-00', 'ev-13', 'ev-26', 'ev-39']]);

    // A span longer than 64 bits of milliseconds hold a difference of.
    for (const year of ['-280000000', '+280000000']) {
      await eventRepository.create({
        id: `deep${year}`,
        description: 'Deep',
        actor: 'Deep',
        target: 'Deep',
        timestamp: toInstant(`${year}-01-01T00:00:00.000Z`),
      });
    }
    expect((await eventRepository.periodCounts({}, 3)).periods.map((period) => period.count)).toEqual([1, 40, 1]);
  });

  it('summarises the actors of one graph', async () => {
    const { a } = await seed();
    const { actors, total } = await a.eventRepository.actorSummary({ limit: 3, offset: 0 });
    expect(total).toBe(4 + 5 + 1);
    expect(actors.map((actor) => actor.name)).toEqual(['Actor 0', 'Actor 1', 'Actor 2']);
    expect(actors[0]).toMatchObject({ events: 9, asActor: 9, asTarget: 0 });
    expect(actors[0]!.first.toISOString()).toBe('1900-01-01T00:00:00.000Z');
    const late = await a.eventRepository.actorSummary({ limit: 10, offset: 0, text: 'LATE' });
    expect(late).toEqual({
      actors: [
        {
          name: 'Late Comer',
          events: 5,
          asActor: 5,
          asTarget: 0,
          first: expect.any(Date),
          last: expect.any(Date),
        },
      ],
      total: 1,
    });
    expect(late.actors[0]!.last.toISOString()).toBe('1900-02-09T00:00:00.000Z');

    // By exact names: one actor's own entry, wherever it ranks.
    const named = await a.eventRepository.actorSummary({ limit: 10, offset: 0, names: ['Late Comer', 'Actor 3'] });
    expect(named.actors.map((actor) => [actor.name, actor.events])).toEqual([
      ['Actor 3', 8],
      ['Late Comer', 5],
    ]);
    expect(named.total).toBe(2);
  });

  it('reads neighbourhoods and the overview of one graph, as local mode does', async () => {
    const { a } = await seed();
    const near = await a.causalService.neighbourhood(['ev-25'], 2, 200);
    expect([...near.eventIds].sort()).toEqual(['ev-23', 'ev-24', 'ev-25', 'ev-26', 'ev-27']);
    expect(near.links).toHaveLength(4);
    expect(near.complete).toBe(true);
    expect(near.linksOut).toEqual({ 'ev-23': 1, 'ev-27': 1 });

    // Capped: the strongest links first.
    const hub = await a.causalService.neighbourhood(['ev-00'], 1, 4);
    expect(hub.eventIds).toEqual(['ev-00', 'ev-01', 'ev-02', 'ev-03']);
    expect(hub.complete).toBe(false);
    expect(hub.linksOut).toEqual({ 'ev-00': 3 });

    const overview = await a.causalService.overview(3, 40);
    expect(overview.eventIds).toEqual(['ev-00', 'ev-21', 'ev-22']);
    expect(overview.complete).toBe(false);
    expect(await a.causalService.countLinks()).toBe(16);
  });

  it('ranks a link stored without a weight at 0.5, as local mode and the links read do', async () => {
    const { a, events } = await seed();
    await a.causalService.createCausalLink(events[10]!, events[12]!, { ...relationship, weight: 0.4 });
    // A link from before weights were kept: none on the relationship.
    await session.run(
      `MATCH (x:Event {id: 'ev-10'}), (y:Event {id: 'ev-11', graphId: x.graphId})
       CREATE (x)-[:CAUSES {graphId: x.graphId, id: 'unweighted'}]->(y)`
    );
    const part = await a.causalService.neighbourhood(['ev-10'], 1, 2);
    expect(part.eventIds).toEqual(['ev-10', 'ev-11']);
    expect(part.links[0]).toMatchObject({ cause_event_id: 'ev-10', effect_event_id: 'ev-11', weight: 0.5 });
  });

  it('starts each new query from a hinted seek of a graph-scoped index, whatever the statistics say', async () => {
    const { a } = await seed();
    // A database of many graphs, as a deployment holds: a hundred others, with 20,000 events and 2,000 links.
    await session.run(
      `UNWIND range(1, 20000) AS i
       CREATE (:Event {id: 'filler-' + i, graphId: 'filler-' + (i % 100), actor: 'Filler ' + (i % 2000),
                       target: 'Mark ' + (i % 1500), description: 'filler', timestamp: datetime({epochMillis: i * 86400000})})`
    );
    await session.run(
      `MATCH (a:Event) WHERE a.graphId STARTS WITH 'filler-' AND a.id ENDS WITH '0'
       MATCH (b:Event {graphId: a.graphId, id: 'filler-' + (toInteger(substring(a.id, 7)) + 100)})
       CREATE (a)-[:CAUSES {graphId: a.graphId, id: 'link-' + a.id, weight: 0.5}]->(b)`
    );
    await session.run('CALL db.prepareForReplanning()');
    const recorded: Array<{ query: string; parameters: Record<string, unknown> }> = [];
    const manager = getDatabaseManager();
    const open = manager.getNeo4jSession.bind(manager);
    vi.spyOn(manager, 'getNeo4jSession').mockImplementation((...args) => {
      const opened = open(...args);
      return new Proxy(opened, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property === 'run') {
            return (query: string, parameters: Record<string, unknown> = {}, ...rest: unknown[]) => {
              recorded.push({ query, parameters });
              return (value as (...x: unknown[]) => unknown).apply(target, [query, parameters, ...rest]);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    try {
      await a.eventRepository.findMatching({ text: 'needle' }, 10, 0);
      await a.eventRepository.countMatching({ text: 'needle' });
      await a.eventRepository.findMatching({ actors: ['Actor 1'], targets: ['Target 1'] }, 10, 0);
      await a.eventRepository.findMatching({ involving: ['Late Comer'] }, 10, 0);
      await a.eventRepository.findByIds(['ev-01', 'ev-02']);
      await a.eventRepository.findSpread({}, 10);
      await a.eventRepository.periodCounts({}, 10);
      await a.eventRepository.actorSummary({ limit: 10, offset: 0 });
      await a.eventRepository.actorSummary({ limit: 10, offset: 0, names: ['Actor 1'] });
      await a.causalService.neighbourhood(['ev-25'], 2, 200);
      await a.causalService.overview(10, 40);
      await a.causalService.countLinks();
    } finally {
      vi.restoreAllMocks();
    }

    // Each query by a part of its text, and the `(graphId, …)` indexes it must hint and seek.
    const expected: Array<[RegExp, string[]]> = [
      [/CONTAINS \$text[\s\S]*RETURN e\s/, ['timestamp']],
      [/CONTAINS \$text[\s\S]*RETURN count\(e\)/, ['timestamp']],
      [/e\.actor IN \$actors/, ['actor']],
      [/\(e\.actor IN \$involving OR e\.target IN \$involving\)/, ['actor', 'target']],
      [/WHERE e\.id IN \$ids\s+RETURN e/, ['id']],
      [/WITH collect\(e\) AS matched/, ['timestamp']],
      [/RETURN min\(e\.timestamp\) AS first/, ['timestamp']],
      [/RETURN period, count\(\*\) AS events/, ['timestamp']],
      [/UNWIND \(CASE WHEN e\.actor = e\.target[\s\S]*WITH e, name\s+WITH name, count\(e\)/, ['timestamp']],
      [/UNWIND \(CASE WHEN e\.actor = e\.target[\s\S]*WITH e, name\s+RETURN count\(DISTINCT name\)/, ['timestamp']],
      [/WHERE name IN \$names\s+WITH name, count\(e\)/, ['timestamp']],
      [/WHERE NOT n\.id IN \$known/, ['id']],
      [/MATCH \(cause\)-\[r:CAUSES/, ['id']],
      [/WHERE NOT n\.id IN \$ids/, ['id']],
      [/WITH e, count\(r\) AS degree/, ['timestamp', 'id']],
      [/RETURN count\(r\) AS total/, ['id']],
    ];
    const queries = expected.map(([fragment, seeks]) => {
      const sent = recorded.find(({ query }) => fragment.test(query));
      expect(sent, String(fragment)).toBeDefined();
      for (const property of seeks) {
        expect(sent!.query, String(fragment)).toMatch(
          new RegExp(`USING INDEX SEEK \\w+:Event\\(graphId, ${property}\\)`)
        );
      }
      return { fragment, seeks, sent: sent! };
    });
    const graph = { graphId: queries[0]!.sent.parameters.graphId };

    const explain = async (query: string, parameters: Record<string, unknown>) => {
      const explained = await session.run(`EXPLAIN ${query}`, parameters);
      return operators(explained.summary.plan as unknown as PlanNode);
    };
    const listed = (used: Array<{ operator: string; details: string }>) =>
      used.map(({ operator, details }) => `${operator} ${details}`).join('\n');
    // Each of these reads every graph's events or links, by a label, a type or an index's `graphId IS NOT NULL`.
    const wide = /LabelScan|AllNodesScan|NodeIndexScan|RelationshipIndex|RelationshipType/;
    const holdsTo = async (state: string) => {
      const plans: Array<(typeof queries)[number] & { used: Array<{ operator: string; details: string }> }> = [];
      for (const query of queries)
        plans.push({ ...query, used: await explain(query.sent.query, query.sent.parameters) });
      return () => {
        for (const { fragment, seeks, used } of plans) {
          const trace = `${state}: ${fragment}\n${listed(used)}`;
          expect(
            used.filter(({ operator }) => wide.test(operator)),
            trace
          ).toEqual([]);
          for (const property of seeks) {
            expect(
              used.some(
                ({ operator, details }) =>
                  /NodeIndexSeek|NodeUniqueIndexSeek/.test(operator) && details.includes(`:Event(graphId, ${property})`)
              ),
              trace
            ).toBe(true);
          }
        }
      };
    };

    // Fresh statistics.
    (await holdsTo('fresh statistics'))();

    // The relationship index's statistics older than its links, as a database has between two
    // background samples (CI met this): sampled near empty, reading all of it looks free. Made by
    // taking the links out, sampling, and putting them back. A canary, the overview's query as it
    // was with only one end hinted (CI planned it this way), shows the statistics were still old
    // when the queries were planned; a background sample that lands first makes them fresh
    // again, so the state is made again. (Event statistics older than the events turn a bare
    // `USING INDEX` into a scan of every graph's events too, but no recipe made that state every
    // time; the `SEEK` each query must name above is what rules it out.)
    const links = (
      await session.run(
        'MATCH (a:Event)-[r:CAUSES]->(b:Event) RETURN {graphId: a.graphId, cause: a.id, effect: b.id, p: properties(r)} AS l'
      )
    ).records.map((r) => r.get('l'));
    const canary = `MATCH (e:Event {graphId: $graphId}) USING INDEX SEEK e:Event(graphId, timestamp) WHERE e.timestamp IS NOT NULL
                    OPTIONAL MATCH (e)-[r:CAUSES {graphId: $graphId}]-(:Event {graphId: $graphId})
                    RETURN e.id, count(r)`;
    const state = 'links newer than their statistics';
    let verdict: (() => void) | undefined;
    for (let attempt = 0; attempt < 5 && verdict === undefined; attempt++) {
      await session.run('MATCH ()-[r:CAUSES]->() DELETE r');
      await session.run('CALL db.prepareForReplanning()');
      await session.run(
        `UNWIND $links AS l
         MATCH (a:Event {graphId: l.graphId}) USING INDEX SEEK a:Event(graphId, id) WHERE a.id = l.cause
         MATCH (b:Event {graphId: l.graphId}) USING INDEX SEEK b:Event(graphId, id) WHERE b.id = l.effect
         CREATE (a)-[r:CAUSES]->(b) SET r = l.p`,
        { links }
      );
      await session.run('CALL db.clearQueryCaches()');
      const check = await holdsTo(state);
      if ((await explain(canary, graph)).some(({ operator }) => wide.test(operator))) verdict = check;
    }
    expect(verdict, `${state}: a background sample refreshed the statistics in each of five attempts`).toBeDefined();
    verdict!();
  }, 240_000);

  it('never reaches another graph through its search, filters, actors or links', async () => {
    const { a, b } = await seed();
    expect((await b.eventRepository.findMatching({ text: 'needle' })).map((event) => event.description)).toEqual([
      'needle in B',
      'needle in B',
      'needle in B',
      'needle in B',
    ]);
    expect(await a.eventRepository.countMatching({ text: 'in b' })).toBe(0);
    expect((await b.eventRepository.actorSummary({ limit: 10, offset: 0 })).total).toBe(2);
    const fromB = await b.causalService.neighbourhood(['ev-00'], 5, 200);
    expect([...fromB.eventIds].sort()).toEqual(['ev-00', 'ev-25']);
    expect(fromB.links).toHaveLength(1);
    expect(await b.causalService.countLinks()).toBe(1);
    expect((await b.causalService.overview(10, 4)).complete).toBe(true);
  });
});
