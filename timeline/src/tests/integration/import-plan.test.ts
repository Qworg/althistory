/**
 * @vitest-environment node
 *
 * One plan, judged once (fifth review). Every earlier round found another
 * way the API importer's check and its write disagreed about where a link
 * ends and at what date: a renamed end, a kept end, a link naming the graph
 * it lands in, a choice made by hand. Now one planner settles each entity
 * (`planImport`) and one judgement reads the graph the plan ends with
 * (`judgeImportPlan`); the import writes that plan, its dry checks judge it,
 * and the CLI's direct importer judges with it.
 *
 * The table drives every case through every strategy in both engines, and
 * through the API with each conflict settled by hand the same way (what the
 * import wizard sends), and asks the same of all of them: the verdict the
 * case expects, the same links stored, none of them out of order, and the
 * dry checks saying what the import did.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { axisOf, isoOfAxisTime, toInstant } from '@althistory/calendar';
import { isTemporalInversion } from '@/utils/causalOrder';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer } from '@/api/middleware';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { RemoteEngine } from '@/cli/engine/RemoteEngine';
import { ImportService } from '@/services/ImportService';
import { CausalService } from '@/services/CausalService';
import type { AlthistoryExport } from '@/services/ExportService';

type Strategy = 'skip' | 'overwrite' | 'rename';
type Verdict = 'accept' | 'refuse';
const STRATEGIES: Strategy[] = ['skip', 'overwrite', 'rename'];

const Y = (year: number): string => `${year}-01-01T00:00:00.000Z`;
type At = number | string;
const at = (when: At): string => (typeof when === 'number' ? Y(when) : when);

interface Link {
  id: string;
  cause: string;
  effect: string;
  causeGraphId?: string;
  effectGraphId?: string;
}
const ln = (
  id: string,
  cause: string,
  effect: string,
  ends: Pick<Link, 'causeGraphId' | 'effectGraphId'> = {}
): Link => ({ id, cause, effect, ...ends });

interface Case {
  name: string;
  /** The graph before the import: its events (by id, at a year or an ISO date) and links. */
  seed: { events: Record<string, At>; links?: Link[] };
  /** The document; `graph` is the target graph's id, for a link that names it, and `other` another graph's. */
  doc: (graph: string, other: string) => { events: Record<string, At>; links?: Link[] };
  expect: Record<Strategy, Verdict>;
}

const DEEP = (year: number, ms = 0): string =>
  `-${String(year).padStart(6, '0')}-01-01T00:00:00.${String(ms).padStart(3, '0')}Z`;

const CASES: Case[] = [
  // A link with an end the graph holds: kept (skip), re-dated (overwrite), or a copy (rename).
  {
    name: 'J1 held end in order as stored, out of order at the document’s date',
    seed: { events: { E: 1900 } },
    doc: () => ({ events: { E: 2000, N: 1950 }, links: [ln('n1', 'E', 'N')] }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'J2 an end only the graph holds, out of order',
    seed: { events: { E: 2000 } },
    doc: () => ({ events: { N: 1950 }, links: [ln('n1', 'E', 'N')] }),
    expect: { skip: 'refuse', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'J3 an end only the graph holds, in order',
    seed: { events: { E: 1900 } },
    doc: () => ({ events: { N: 1950 }, links: [ln('n1', 'E', 'N')] }),
    expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'J4 both ends held, in order as stored',
    seed: { events: { E: 1900, N: 1950 } },
    doc: () => ({ events: { E: 2000, N: 1950 }, links: [ln('n1', 'E', 'N')] }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'J5 held end out of order as stored, in order at the document’s date',
    seed: { events: { E: 2000 } },
    doc: () => ({ events: { E: 1900, N: 1950 }, links: [ln('n1', 'E', 'N')] }),
    expect: { skip: 'refuse', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'K1a both ends held, the document in order',
    seed: { events: { A: 2000, B: 1900 } },
    doc: () => ({ events: { A: 1900, B: 2000 }, links: [ln('n1', 'A', 'B')] }),
    expect: { skip: 'refuse', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'K1b both ends held, the document out of order',
    seed: { events: { A: 1900, B: 2000 } },
    doc: () => ({ events: { A: 2000, B: 1900 }, links: [ln('n1', 'A', 'B')] }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'K2a a held end and a new one, the document in order',
    seed: { events: { R: 2100 } },
    doc: () => ({ events: { R: 1900, N: 2000 }, links: [ln('n1', 'R', 'N')] }),
    expect: { skip: 'refuse', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'K2b a held end and a new one, the document out of order',
    seed: { events: { R: 1900 } },
    doc: () => ({ events: { R: 2100, N: 2000 }, links: [ln('n1', 'R', 'N')] }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'K3a a link between two events only the graph holds, out of order',
    seed: { events: { A: 2000, B: 1900 } },
    doc: () => ({ events: {}, links: [ln('n1', 'A', 'B')] }),
    expect: { skip: 'refuse', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'K3b a link between two events only the graph holds, in order',
    seed: { events: { A: 1900, B: 2000 } },
    doc: () => ({ events: {}, links: [ln('n1', 'A', 'B')] }),
    expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'K3c an end only the graph holds and a held one moved before it',
    seed: { events: { A: 1900, B: 2000 } },
    doc: () => ({ events: { B: 1800 }, links: [ln('n1', 'A', 'B')] }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
  },
  // A link that names the target graph for an end: an end in it, which a rename sends to the copy.
  {
    name: 'K6a a cause that names the target graph',
    seed: { events: { E: 2000 } },
    doc: (g) => ({ events: { E: 1900, N: 1950 }, links: [ln('n1', 'E', 'N', { causeGraphId: g })] }),
    expect: { skip: 'refuse', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'K6b an effect that names the target graph',
    seed: { events: { N: 1800 } },
    doc: (g) => ({ events: { E: 1900, N: 1950 }, links: [ln('n1', 'E', 'N', { effectGraphId: g })] }),
    expect: { skip: 'refuse', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'K6c a cause only the graph holds, named by the target graph',
    seed: { events: { E: 2000 } },
    doc: (g) => ({ events: { N: 1950 }, links: [ln('n1', 'E', 'N', { causeGraphId: g })] }),
    expect: { skip: 'refuse', overwrite: 'refuse', rename: 'refuse' },
  },
  // The graph's own links, when an event of theirs is re-dated (#59).
  {
    name: 'I1 a link in order only at the dates the import ends with',
    seed: { events: { E: 2000, X: 1950 } },
    doc: () => ({ events: { E: 1900, X: 1950 }, links: [ln('n1', 'E', 'X')] }),
    expect: { skip: 'refuse', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'I4 re-dating a cause past its effect',
    seed: { events: { A: 1700, B: 1710 }, links: [ln('l1', 'A', 'B')] },
    doc: () => ({ events: { A: 1800 } }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'accept' },
  },
  {
    name: 'I6 re-dating a cause past its effect, in deep time',
    seed: { events: { A: DEEP(300000), B: DEEP(299999) }, links: [ln('l1', 'A', 'B')] },
    doc: () => ({ events: { A: DEEP(299998) } }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'accept' },
  },
  {
    name: 'I6b re-dating an effect a millisecond before its cause, in deep time',
    seed: { events: { A: DEEP(300000), B: DEEP(299999) }, links: [ln('l1', 'A', 'B')] },
    doc: () => ({ events: { B: DEEP(300001, 1) } }),
    expect: { skip: 'accept', overwrite: 'refuse', rename: 'accept' },
  },
  // The document's link under the graph's link's id is that link: overwritten, it no longer joins A to B.
  // A link under a new id between two events the graph already links is a second link, in both engines.
  {
    name: 'L1 a new link between two events the graph already links',
    seed: { events: { A: 1900, B: 2000 }, links: [ln('l1', 'A', 'B')] },
    doc: () => ({ events: {}, links: [ln('l2', 'A', 'B')] }),
    expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'L2 a new link between two events the graph already links, with the events',
    seed: { events: { A: 1900, B: 2000 }, links: [ln('l1', 'A', 'B')] },
    doc: () => ({ events: { A: 1900, B: 2000 }, links: [ln('l2', 'A', 'B')] }),
    expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'I7 a link the document gives under the id of the graph’s link',
    seed: { events: { A: 1700, B: 1710, C: 1650 }, links: [ln('l1', 'A', 'B')] },
    doc: () => ({ events: { A: 1800 }, links: [ln('l1', 'C', 'A')] }),
    expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
  },
  // Sixth review. The document's l1 joins another graph's event: overwritten,
  // the graph's l1 (B -> D) is gone, so moving B past D is no paradox; the
  // direct engine used to leave the cross-graph link out, keep B -> D and
  // re-date B, storing it out of order.
  {
    name: 'X1 the graph’s link overwritten by one to another graph’s event',
    seed: { events: { B: 1700, D: 1800 }, links: [ln('l1', 'B', 'D')] },
    doc: (_, other) => ({ events: { B: 1900 }, links: [ln('l1', 'B', 'D', { causeGraphId: other })] }),
    expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
  },
  {
    name: 'X2 a new link to another graph’s event',
    seed: { events: { D: 1800 } },
    doc: (_, other) => ({
      events: { N: 1900 },
      links: [ln('x1', 'B', 'N', { causeGraphId: other }), ln('x2', 'D', 'N')],
    }),
    expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
  },
  // A cause may share its effect's moment, so links at one moment can close a cycle: refused by both engines.
  {
    name: 'C1 a link that closes a cycle with the graph’s link at one moment',
    seed: { events: { C: 1850, D: 1850 }, links: [ln('l1', 'D', 'C')] },
    doc: () => ({ events: {}, links: [ln('l3', 'C', 'D')] }),
    expect: { skip: 'refuse', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'C2 two links of the document that close a cycle at one moment',
    seed: { events: { C: 1850, D: 1850 } },
    doc: () => ({ events: {}, links: [ln('l3', 'C', 'D'), ln('l4', 'D', 'C')] }),
    expect: { skip: 'refuse', overwrite: 'refuse', rename: 'refuse' },
  },
  {
    name: 'C3 a link that closes a cycle only with an event overwrite re-dates to its moment',
    seed: { events: { C: 1850, D: 1900 }, links: [ln('l1', 'C', 'D')] },
    doc: () => ({ events: { D: 1850 }, links: [ln('l4', 'D', 'C')] }),
    expect: { skip: 'refuse', overwrite: 'refuse', rename: 'accept' },
  },
];

const META = (name: string) => ({
  graphId: 'doc',
  graphName: name,
  description: '',
  exportedAt: new Date().toISOString(),
  sourceVersion: '1.0.0',
  graphVersion: 0,
  checksum: '',
});

/** An export document; a document's event is described "<id> (document)", a seeded one "<id>", so a copy can be told from the original. */
function documentOf(events: Record<string, At>, links: Link[] = [], label = ' (document)'): AlthistoryExport {
  return {
    version: '1.0',
    metadata: META('doc'),
    data: {
      events: Object.entries(events).map(([id, when]) => ({
        id,
        timestamp: at(when),
        description: `${id}${label}`,
        actor: 'A',
        target: 'B',
      })),
      arcs: [],
      causalRelationships: links.map((link) => ({
        id: link.id,
        cause_event_id: link.cause,
        effect_event_id: link.effect,
        ...(link.causeGraphId ? { causeGraphId: link.causeGraphId } : {}),
        ...(link.effectGraphId ? { effectGraphId: link.effectGraphId } : {}),
        weight: 0.7,
        evidence: 'x',
        confidence: 0.8,
        relationship_type: 'direct' as const,
      })),
      inferredPressures: [],
    },
  } as unknown as AlthistoryExport;
}

describe('the import judges and writes one resolved plan (fifth review)', () => {
  let container: Container;
  let server: Server;
  let base: string;
  let importer: ImportService;
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'import-plan-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    const { apiRouter } = await import('@/api/routes');
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    importer = new ImportService({
      dataDir: dir,
      onHeadReplaced: async (id, reason) => {
        await container.liveStoreSyncService.materialize(id, reason);
      },
    });
    await importer.initialize();
  });

  afterAll(async () => {
    await importer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  /** A key used for a few requests only: the import routes take ten requests a minute from each. */
  let key: { value: string; uses: number } | undefined;
  async function newKey(): Promise<string> {
    if (!key || key.uses >= 5) {
      const created = await container.authService.createApiKey({
        name: 'Import',
        permissions: [
          'read:graphs',
          'write:graphs',
          'read:events',
          'write:events',
          'read:arcs',
          'write:arcs',
          'read:relationships',
          'write:relationships',
          'export',
          'import',
        ],
      });
      key = { value: created.key, uses: 0 };
    }
    key.uses += 1;
    return key.value;
  }

  async function http(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
    const response = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', 'X-API-Key': await newKey() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: text };
    }
  }

  async function seeded(seed: Case['seed']): Promise<string> {
    const created = await importer.executeImport(documentOf(seed.events, seed.links ?? [], ''), {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    expect(created.errors).toEqual([]);
    return created.graphId;
  }

  /** Another graph, for a link to name an event of. */
  let otherGraph: string | undefined;
  const other = async (): Promise<string> => (otherGraph ??= await seeded({ events: { B: 1600 } }));

  /**
   * The graph's links as its version holds them (its export), named as
   * `linksIn` names them; an end in another graph is "other:<id>". A link
   * the live store cannot hold (one to another graph's event) is here only.
   */
  async function headLinksOf(graphId: string): Promise<string[]> {
    const exported = (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false }))
      .export;
    const events = new Map(exported.data.events.map((event) => [event.id, event]));
    const name = (id: string, graph: string | undefined): string => {
      if (graph && graph !== graphId) return `other:${id}`;
      const event = events.get(id);
      return event ? `${event.description}@${isoOfAxisTime(axisOf(toInstant(event.timestamp))!)}` : `?${id}`;
    };
    return exported.data.causalRelationships
      .map(
        (link) => `${name(link.cause_event_id, link.causeGraphId)} > ${name(link.effect_event_id, link.effectGraphId)}`
      )
      .sort();
  }

  /**
   * The graph's links as the live store holds them, each end named by its
   * event's description and year ("E (document)@1900"), so a renamed copy
   * reads the same whatever id an engine gave it; and how many are out of order.
   */
  async function linksIn(graphId: string): Promise<{ links: string[]; inverted: number }> {
    const scoped = await container.graphScopedRepositories(graphId);
    const events = new Map((await scoped.eventRepository.findAll()).map((event) => [event.id, event]));
    const name = (id: string): string => {
      const event = events.get(id);
      return event ? `${event.description}@${isoOfAxisTime(axisOf(event.timestamp)!)}` : `?${id}`;
    };
    const links = await scoped.causalService.getAllRelationships();
    const inverted = links.filter((link) => {
      const [cause, effect] = [events.get(link.cause_event_id), events.get(link.effect_event_id)];
      return cause && effect && isTemporalInversion(cause.timestamp, effect.timestamp);
    }).length;
    return {
      links: links.map((link) => `${name(link.cause_event_id)} > ${name(link.effect_event_id)}`).sort(),
      inverted,
    };
  }

  async function viaEngine(
    engine: 'direct' | 'remote',
    graphId: string,
    document: AlthistoryExport,
    strategy: Strategy
  ): Promise<Verdict> {
    const client = engine === 'direct' ? new DirectEngine() : new RemoteEngine(base, await newKey());
    try {
      await client.importGraph(JSON.stringify(document), { strategy, graphId });
      return 'accept';
    } catch (error) {
      expect(String(error)).toMatch(/CAUSAL_PARADOX|Causal paradox/);
      return 'refuse';
    }
  }

  /** The API import with every conflict the preview lists settled by hand as `strategy`: what the wizard sends. */
  async function viaManual(
    graphId: string,
    document: AlthistoryExport,
    strategy: Strategy
  ): Promise<{ verdict: Verdict; dry: boolean }> {
    const preview = await http('POST', '/api/import/preview', {
      data: document,
      targetGraphId: graphId,
      mode: 'merge',
    });
    expect(preview.status).toBe(200);
    const conflicts = preview.body.conflicts as Array<{ id: string; type: string }>;
    // A cause after its effect is judged, never offered as a choice.
    expect(conflicts.map((conflict) => conflict.type)).not.toContain('causal-paradox');
    const manualResolutions = Object.fromEntries(conflicts.map((conflict) => [conflict.id, strategy]));
    const dry = await http('POST', '/api/import/validate-incremental', {
      graphId,
      conflictResolution: 'manual',
      manualResolutions,
      additions: { events: document.data.events, relationships: document.data.causalRelationships },
    });
    expect(dry.status).toBe(200);
    const done = await http('POST', '/api/import', {
      data: document,
      targetGraphId: graphId,
      mode: 'merge',
      conflictResolution: 'manual',
      manualResolutions,
    });
    if (done.status >= 300) expect(JSON.stringify(done.body)).toMatch(/CAUSAL_PARADOX/);
    return { verdict: done.status < 300 ? 'accept' : 'refuse', dry: dry.body.valid };
  }

  for (const c of CASES) {
    for (const strategy of STRATEGIES) {
      it(`${c.name}: ${strategy}`, async () => {
        const graphs = { direct: await seeded(c.seed), remote: await seeded(c.seed), manual: await seeded(c.seed) };
        const elsewhere = await other();
        const document = (graphId: string) => {
          const { events, links } = c.doc(graphId, elsewhere);
          return documentOf(events, links);
        };

        // The dry checks, with the import's resolution, say what it will do.
        const remoteDocument = document(graphs.remote);
        const validate = await http(
          'POST',
          `/api/import/validate?targetGraphId=${graphs.remote}&mode=merge&conflictResolution=${strategy}`,
          remoteDocument
        );
        const incremental = await http('POST', '/api/import/validate-incremental', {
          graphId: graphs.remote,
          conflictResolution: strategy,
          additions: { events: remoteDocument.data.events, relationships: remoteDocument.data.causalRelationships },
        });

        const verdicts = {
          direct: await viaEngine('direct', graphs.direct, document(graphs.direct), strategy),
          remote: await viaEngine('remote', graphs.remote, remoteDocument, strategy),
        };
        const manual = await viaManual(graphs.manual, document(graphs.manual), strategy);

        expect({ ...verdicts, manual: manual.verdict }).toEqual({
          direct: c.expect[strategy],
          remote: c.expect[strategy],
          manual: c.expect[strategy],
        });
        expect({ validate: validate.body.valid, incremental: incremental.body.valid, manual: manual.dry }).toEqual({
          validate: c.expect[strategy] === 'accept',
          incremental: c.expect[strategy] === 'accept',
          manual: c.expect[strategy] === 'accept',
        });
        const stored = {
          direct: await linksIn(graphs.direct),
          remote: await linksIn(graphs.remote),
          manual: await linksIn(graphs.manual),
        };
        expect(stored.remote.inverted).toBe(0);
        expect(stored.direct).toEqual(stored.remote);
        expect(stored.manual).toEqual(stored.remote);
        // And the same in the version, links to another graph's events with them.
        const head = {
          direct: await headLinksOf(graphs.direct),
          remote: await headLinksOf(graphs.remote),
          manual: await headLinksOf(graphs.manual),
        };
        expect(head.direct).toEqual(head.remote);
        expect(head.manual).toEqual(head.remote);
      });
    }
  }

  it('a renamed end that the link names by the target graph joins the copy, not the original (K6)', async () => {
    const graphId = await seeded({ events: { E: 2000 } });
    await viaEngine(
      'remote',
      graphId,
      documentOf({ E: 1900, N: 1950 }, [ln('n1', 'E', 'N', { causeGraphId: graphId })]),
      'rename'
    );
    const exported = (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false }))
      .export;
    const link = exported.data.causalRelationships[0]!;
    const copy = exported.data.events.find((event) => event.description === 'E (document)')!;
    expect(link).toMatchObject({ cause_event_id: copy.id, effect_event_id: 'N' });
    expect(copy.id).not.toBe('E');
    // The id that named the graph it landed in is not written.
    expect(link.causeGraphId).toBeUndefined();
  });

  it('no choice made by hand lets an inverted link through, and a rename by hand is judged at the copy’s date (manual)', async () => {
    const run = async (seed: Case['seed'], document: AlthistoryExport, manualResolutions: Record<string, string>) => {
      const graphId = await seeded(seed);
      const done = await http('POST', '/api/import', {
        data: document,
        targetGraphId: graphId,
        mode: 'merge',
        conflictResolution: 'manual',
        manualResolutions,
      });
      return { status: done.status, body: JSON.stringify(done.body), stored: await linksIn(graphId) };
    };
    // MA: the effect renamed by hand to a copy dated before its cause.
    const ma = await run({ events: { A: 1900, B: 2000 } }, documentOf({ B: 1800 }, [ln('n1', 'A', 'B')]), {
      'conflict-event-B': 'rename',
    });
    expect(ma.status).toBe(400);
    expect(ma.body).toMatch(
      /Causal paradox: cause event .+ \(1900-01-01\) occurs after effect event .+ \(1800-01-01\)/
    );
    expect(ma.stored.links).toEqual([]);
    // MB, MC: a choice for a link out of order is no choice; the link is refused.
    for (const choice of ['rename', 'overwrite', 'skip']) {
      const mb = await run({ events: { E: 2000 } }, documentOf({ N: 1950 }, [ln('n1', 'E', 'N')]), {
        'conflict-paradox-n1': choice,
      });
      expect(mb.status).toBe(400);
      expect(mb.body).toMatch(/CAUSAL_PARADOX/);
      expect(mb.stored.links).toEqual([]);
    }
    // The graph keeps E (2000): whatever is chosen for the link, it is refused.
    for (const choice of ['rename', 'overwrite', 'skip']) {
      const kept = await run({ events: { E: 2000 } }, documentOf({ E: 1900, N: 1950 }, [ln('n1', 'E', 'N')]), {
        'conflict-event-E': 'skip',
        'conflict-paradox-n1': choice,
      });
      expect(kept.status).toBe(400);
      expect(kept.stored.links).toEqual([]);
    }
    // K7: E renamed by hand: its copy (1900) comes before N (1950), as the document has it.
    const k7 = await run({ events: { E: 2000 } }, documentOf({ E: 1900, N: 1950 }, [ln('n1', 'E', 'N')]), {
      'conflict-event-E': 'rename',
    });
    expect(k7.status).toBe(201);
    expect(k7.stored).toEqual({ links: [`E (document)@${Y(1900)} > N (document)@${Y(1950)}`], inverted: 0 });
  });

  it("a link's end in another graph is not judged against this graph's event of the same id, nor written as a link to it (K9)", async () => {
    const other = await seeded({ events: { E: 1900 } });
    for (const strategy of STRATEGIES) {
      const graphId = await seeded({ events: { E: 2000, N: 1950 } });
      const document = documentOf({}, [ln('x1', 'E', 'N', { causeGraphId: other })]);
      const validate = await http(
        'POST',
        `/api/import/validate?targetGraphId=${graphId}&mode=merge&conflictResolution=${strategy}`,
        document
      );
      expect(validate.body).toMatchObject({ valid: true, errors: [] });
      expect(await viaEngine('remote', graphId, document, strategy)).toBe('accept');
      const exported = (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false }))
        .export;
      expect(exported.data.causalRelationships).toEqual([
        expect.objectContaining({ cause_event_id: 'E', effect_event_id: 'N', causeGraphId: other }),
      ]);
      // This graph's E (2000) is not the cause: the live store holds no link from it.
      expect((await linksIn(graphId)).links).toEqual([]);
    }
  });

  it('the dry checks take the import’s resolutions, refuse one it does not, and call a conflict the strategy settles valid', async () => {
    const graphId = await seeded({ events: { E: 1900 } });
    const document = documentOf({ E: 1900, N: 1950 }, [ln('n1', 'E', 'N')]);
    const additions = { events: document.data.events, relationships: document.data.causalRelationships };
    for (const strategy of STRATEGIES) {
      const incremental = await http('POST', '/api/import/validate-incremental', {
        graphId,
        conflictResolution: strategy,
        additions,
      });
      expect(incremental.body).toMatchObject({
        valid: true,
        conflicts: [expect.objectContaining({ id: 'conflict-event-E', type: 'duplicate-id' })],
      });
    }
    // Without one: the import's default, skip.
    expect((await http('POST', '/api/import/validate-incremental', { graphId, additions })).body.valid).toBe(true);
    // Under manual, the choices decide; a conflict left without one is refused, as the import refuses it.
    expect(
      (await http('POST', '/api/import/validate-incremental', { graphId, conflictResolution: 'manual', additions }))
        .body
    ).toMatchObject({
      valid: false,
      errors: [
        expect.objectContaining({ path: 'conflict.event.E', message: expect.stringMatching(/^Unresolved conflict/) }),
      ],
    });
    expect(
      (
        await http('POST', '/api/import/validate-incremental', {
          graphId,
          conflictResolution: 'manual',
          manualResolutions: { 'conflict-event-E': 'overwrite' },
          additions,
        })
      ).body.valid
    ).toBe(true);

    for (const bogus of ['keep-both', 'SKIP']) {
      const validate = await http(
        'POST',
        `/api/import/validate?targetGraphId=${graphId}&mode=merge&conflictResolution=${bogus}`,
        document
      );
      expect(validate.status).toBe(400);
      expect(JSON.stringify(validate.body)).toMatch(/Invalid conflictResolution/);
      const incremental = await http('POST', '/api/import/validate-incremental', {
        graphId,
        conflictResolution: bogus,
        additions,
      });
      expect(incremental.status).toBe(400);
    }
    const badChoice = await http('POST', '/api/import/validate-incremental', {
      graphId,
      conflictResolution: 'manual',
      manualResolutions: { 'conflict-event-E': 'merge' },
      additions,
    });
    expect(badChoice.status).toBe(400);
    const badImport = await http('POST', '/api/import', {
      data: document,
      targetGraphId: graphId,
      mode: 'merge',
      conflictResolution: 'manual',
      manualResolutions: { 'conflict-event-E': 'merge' },
    });
    expect(badImport.status).toBe(400);
  });

  it('a link to an event the import skips goes with it, and an event written outside its arc is refused, in both engines (sixth review, L1; seventh)', async () => {
    // N is new, but sits outside the arc it names: a temporal-violation
    // conflict on an event the graph does not hold. The link E -> N joins it.
    // Skipped, N goes and its link with it; written (overwrite, or rename,
    // which writes a new event under its own id), it would lie outside R as
    // the import ends, which both engines refuse.
    const seed = async (): Promise<string> => {
      const document = documentOf({ E: 1700 }, [], '') as unknown as { data: { arcs: unknown[] } };
      document.data.arcs = [{ id: 'R', name: 'R', description: 'r', start_time: Y(1800), end_time: Y(1900), level: 0 }];
      const created = await importer.executeImport(document as unknown as AlthistoryExport, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(created.errors).toEqual([]);
      return created.graphId;
    };
    const document = (): AlthistoryExport => {
      const doc = documentOf({ N: 2000 }, [ln('x1', 'E', 'N')]);
      (doc.data.events[0] as unknown as { metadata: unknown }).metadata = { arcId: 'R' };
      return doc;
    };
    for (const strategy of STRATEGIES) {
      const [direct, remote] = [await seed(), await seed()];
      if (strategy !== 'skip') {
        const outside = /Event "N \(document\)" \(2000-01-01\) falls outside arc "R" \(1800-01-01 to 1900-01-01\)/;
        await expect(
          new DirectEngine().importGraph(JSON.stringify(document()), { strategy, graphId: direct })
        ).rejects.toThrow(outside);
        const refused = await importer.executeImport(document(), {
          mode: 'merge',
          graphId: remote,
          conflictResolution: strategy,
        });
        expect(refused.errors).toEqual([
          expect.objectContaining({
            path: '$.data.events[0].timestamp',
            code: 'ARC_HIERARCHY_VIOLATION',
            message: expect.stringMatching(outside),
          }),
        ]);
        expect(
          (await importer.checkImport(document(), { mode: 'merge', graphId: remote, conflictResolution: strategy }))
            .valid
        ).toBe(false);
        for (const graphId of [direct, remote]) {
          expect(
            (
              await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false })
            ).export.data.events.map((event) => event.id)
          ).toEqual(['E']);
        }
        continue;
      }
      const directResult = await new DirectEngine().importGraph(JSON.stringify(document()), {
        strategy,
        graphId: direct,
      });
      const remoteResult = await importer.executeImport(document(), {
        mode: 'merge',
        graphId: remote,
        conflictResolution: strategy,
      });
      expect(remoteResult.success).toBe(true);
      for (const graphId of [direct, remote]) {
        const exported = (
          await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false })
        ).export;
        // N is left out, and no link to an event the graph does not hold is written: its own export goes back in.
        expect(exported.data.events.map((event) => event.id).sort()).toEqual(['E']);
        expect(exported.data.causalRelationships).toEqual([]);
        expect(
          (await importer.checkImport(exported, { mode: 'create-new', conflictResolution: 'skip' })).errors
        ).toEqual([]);
      }
      expect(await headLinksOf(direct)).toEqual(await headLinksOf(remote));
      expect(await linksIn(direct)).toEqual(await linksIn(remote));
      if (strategy === 'skip') {
        const said = /The link E -> N was not imported: its effect event \(N\) is skipped/;
        expect(directResult.warnings).toContainEqual(expect.stringMatching(said));
        expect(remoteResult.warnings).toContainEqual(
          expect.objectContaining({ code: 'LINK_LEFT_OUT', message: expect.stringMatching(said) })
        );
        expect(directResult.skipped.relationships).toBe(1);
        expect(remoteResult.skipped.relationships).toBe(1);
      }
    }
  });

  describe('the arcs and the events in them, judged on the graph the import ends with (seventh review)', () => {
    type ArcSpec = { id: string; from: number; to: number; level: number; parent?: string };
    const arcOf = (arc: ArcSpec) => ({
      id: arc.id,
      name: arc.id,
      description: arc.id,
      start_time: Y(arc.from),
      end_time: Y(arc.to),
      level: arc.level,
      parent_arc_id: arc.parent ?? null,
    });
    type EventSpec = { id: string; at: number; arc?: string };
    const docOf = (
      events: EventSpec[],
      arcs: ArcSpec[],
      pressures: Array<{ id: string; events: string[]; arcs: string[] }> = [],
      label = ' (document)'
    ): AlthistoryExport => {
      const doc = documentOf(Object.fromEntries(events.map((event) => [event.id, event.at])), [], label) as unknown as {
        data: Record<string, unknown[]>;
      };
      doc.data.events = (doc.data.events as Array<Record<string, unknown>>).map((event, i) =>
        events[i]!.arc ? { ...event, metadata: { arcId: events[i]!.arc } } : event
      );
      doc.data.arcs = arcs.map(arcOf);
      doc.data.inferredPressures = pressures.map((pressure) => ({
        id: pressure.id,
        description: pressure.id,
        confidence_score: 0.5,
        pressure_type: 'economic',
        evidence_event_ids: pressure.events,
        affected_arc_ids: pressure.arcs,
      }));
      return doc as unknown as AlthistoryExport;
    };
    const R: ArcSpec = { id: 'R', from: 1800, to: 1900, level: 0 };
    const seedWith = async (arcs: ArcSpec[]): Promise<string> => {
      const created = await importer.executeImport(docOf([{ id: 'E', at: 1850 }], arcs, [], ''), {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(created.errors).toEqual([]);
      return created.graphId;
    };
    /** The graph's version, with a renamed copy's id read as "<id>*" so two engines' copies compare equal. */
    const headOf = async (graphId: string) => {
      const exported = (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false }))
        .export;
      const id = (value: unknown): string => String(value).replace(/_imported_.*$/, '*');
      return {
        exported,
        shape: {
          arcs: exported.data.arcs
            .map((arc) => [
              id(arc.id),
              arc.start_time.slice(0, 4),
              arc.end_time.slice(0, 4),
              arc.level,
              arc.parent_arc_id ? id(arc.parent_arc_id) : null,
            ])
            .sort(),
          events: exported.data.events
            .map((event) => [
              id(event.id),
              event.timestamp.slice(0, 4),
              id((event.metadata as Record<string, unknown> | undefined)?.arcId ?? ''),
            ])
            .sort(),
          pressures: exported.data.inferredPressures.map((pressure) => [
            id(pressure.id),
            pressure.evidence_event_ids.map(id),
            pressure.affected_arc_ids.map(id),
          ]),
        },
      };
    };
    const SCENARIOS: Array<{
      name: string;
      seed: ArcSpec[];
      doc: () => AlthistoryExport;
      expect: Record<Strategy, Verdict>;
    }> = [
      // P3: the document widens R and adds C inside its R; skip keeps the graph's R, which C does not fit.
      {
        name: 'P3 a new child that fits only the document’s span of its parent',
        seed: [R],
        doc: () =>
          docOf(
            [],
            [
              { ...R, from: 1700, to: 2000 },
              { id: 'C', from: 1750, to: 1760, level: 1, parent: 'R' },
            ]
          ),
        expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
      },
      // P5: the document narrows R past the graph's child K.
      {
        name: 'P5 a parent narrowed past the graph’s own child',
        seed: [R, { id: 'K', from: 1850, to: 1860, level: 1, parent: 'R' }],
        doc: () => docOf([], [{ ...R, to: 1820 }]),
        expect: { skip: 'accept', overwrite: 'refuse', rename: 'accept' },
      },
      // P4: the document narrows R past E, which it places in R.
      {
        name: 'P4 an arc narrowed past an event placed in it',
        seed: [R],
        doc: () => docOf([{ id: 'E', at: 1850, arc: 'R' }], [{ ...R, to: 1820 }]),
        expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
      },
      // P1: N lies outside the arc it names; skipped, a pressure naming it lets go of it.
      {
        name: 'P1 a pressure naming an event the import skips',
        seed: [R],
        doc: () =>
          docOf(
            [
              { id: 'E', at: 1850 },
              { id: 'N', at: 2000, arc: 'R' },
            ],
            [R],
            [{ id: 'P1', events: ['N', 'E'], arcs: ['R'] }]
          ),
        expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
      },
      // P2: C lies outside its parent R; D sits under C and N in it.
      {
        name: 'P2 an arc outside its parent, with a child and an event in it',
        seed: [R],
        doc: () =>
          docOf(
            [
              { id: 'E', at: 1850 },
              { id: 'N', at: 1750, arc: 'C' },
            ],
            [
              R,
              { id: 'C', from: 1700, to: 2000, level: 1, parent: 'R' },
              { id: 'D', from: 1750, to: 1760, level: 2, parent: 'C' },
            ],
            [{ id: 'P2', events: ['E'], arcs: ['C'] }]
          ),
        expect: { skip: 'refuse', overwrite: 'refuse', rename: 'refuse' },
      },
      // A pressure left naming none of its events is left out.
      // A pressure naming the graph's own event and arc, which the document does not hold: both engines take it.
      {
        name: 'P7 a pressure naming what only the graph holds',
        seed: [R],
        doc: () => docOf([], [], [{ id: 'P7', events: ['E'], arcs: ['R'] }]),
        expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
      },
      // An arc under one of the graph's arcs, which the document does not hold: both engines take it.
      {
        name: 'P8 an arc under an arc only the graph holds',
        seed: [R],
        doc: () => docOf([{ id: 'N', at: 1830, arc: 'C' }], [{ id: 'C', from: 1820, to: 1840, level: 1, parent: 'R' }]),
        expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
      },
      // The document lifts S to the top: the graph's L, under S, follows it a level up (fuzz).
      {
        name: 'P9 an arc moved up, with the graph’s child under it',
        seed: [
          R,
          { id: 'S', from: 1800, to: 1900, level: 1, parent: 'R' },
          { id: 'L', from: 1850, to: 1860, level: 2, parent: 'S' },
        ],
        doc: () => docOf([], [{ id: 'S', from: 1800, to: 1900, level: 0 }]),
        expect: { skip: 'accept', overwrite: 'accept', rename: 'accept' },
      },
      {
        name: 'P6 a pressure naming only an event the import skips',
        seed: [R],
        doc: () => docOf([{ id: 'N', at: 2000, arc: 'R' }], [], [{ id: 'P6', events: ['N'], arcs: [] }]),
        expect: { skip: 'accept', overwrite: 'refuse', rename: 'refuse' },
      },
    ];
    it('a held arc the document edits with its held parent has one conflict, and the choice made for it applies (eighth review)', async () => {
      // The demo's edit (engine_age): the document widens O and moves T's end past O's old end.
      const O: ArcSpec = { id: 'O', from: 1844, to: 1858, level: 0 };
      const T: ArcSpec = { id: 'T', from: 1851, to: 1858, level: 1, parent: 'O' };
      const graphId = await seedWith([O, T]);
      const doc = (): AlthistoryExport =>
        docOf(
          [],
          [
            { ...O, to: 1990 },
            { ...T, to: 1980 },
          ]
        );
      const preview = await importer.preview(doc(), { mode: 'merge', graphId, conflictResolution: 'manual' });
      // One row per entity: T's span is judged on the end state, not raised as a second conflict.
      expect(preview.conflicts.map((conflict) => `${conflict.type}:${conflict.entityId}`).sort()).toEqual([
        'duplicate-id:O',
        'duplicate-id:T',
      ]);
      // The wizard's choices: overwrite every id row, the suggestion on any other.
      const manualResolutions = Object.fromEntries(
        preview.conflicts.map((conflict) => [
          conflict.id,
          conflict.type === 'duplicate-id' ? 'overwrite' : conflict.suggestedResolution,
        ])
      );
      const result = await importer.executeImport(doc(), {
        mode: 'merge',
        graphId,
        conflictResolution: 'manual',
        manualResolutions,
      });
      expect(result.errors).toEqual([]);
      const arcs = (await headOf(graphId)).shape.arcs;
      expect(arcs).toEqual([
        ['O', '1844', '1990', 0, null],
        ['T', '1851', '1980', 1, 'O'],
      ]);
    });

    for (const scenario of SCENARIOS) {
      for (const strategy of STRATEGIES) {
        it(`${scenario.name}: ${strategy}`, async () => {
          const [direct, remote] = [await seedWith(scenario.seed), await seedWith(scenario.seed)];
          const dry = await importer.checkImport(scenario.doc(), {
            mode: 'merge',
            graphId: remote,
            conflictResolution: strategy,
          });
          const api = await importer.executeImport(scenario.doc(), {
            mode: 'merge',
            graphId: remote,
            conflictResolution: strategy,
          });
          let directVerdict: Verdict = 'accept';
          let directWarnings: string[] = [];
          try {
            directWarnings =
              (await new DirectEngine().importGraph(JSON.stringify(scenario.doc()), { strategy, graphId: direct }))
                .warnings ?? [];
          } catch (error) {
            // On the graph it ends with, or (P2) within the document itself.
            expect(String(error)).toMatch(/ARC_HIERARCHY_VIOLATION|TEMPORAL_VIOLATION/);
            directVerdict = 'refuse';
          }
          const want = scenario.expect[strategy];
          expect({
            api: api.success ? 'accept' : 'refuse',
            direct: directVerdict,
            dry: dry.valid ? 'accept' : 'refuse',
          }).toEqual({ api: want, direct: want, dry: want });
          if (!api.success)
            expect(api.errors.map((error) => error.code)).toContainEqual(
              expect.stringMatching(/^(ARC_HIERARCHY|TEMPORAL)_VIOLATION$/)
            );
          const [heads, headsRemote] = [await headOf(direct), await headOf(remote)];
          expect(heads.shape).toEqual(headsRemote.shape);
          // Whatever went in, the graph's own export goes back in.
          for (const head of [heads, headsRemote]) {
            expect(
              (await importer.checkImport(head.exported, { mode: 'create-new', conflictResolution: 'skip' })).errors
            ).toEqual([]);
          }
          if (scenario.name.startsWith('P1') && strategy === 'skip') {
            expect(headsRemote.shape.pressures).toEqual([['P1', ['E'], ['R']]]);
            const said = /The pressure P1 no longer names event N/;
            expect(api.warnings).toContainEqual(expect.objectContaining({ message: expect.stringMatching(said) }));
            expect(directWarnings).toContainEqual(expect.stringMatching(said));
          }
          if (scenario.name.startsWith('P9') && strategy === 'overwrite') {
            expect(headsRemote.shape.arcs).toEqual([
              ['L', '1850', '1860', 1, 'S'],
              ['R', '1800', '1900', 0, null],
              ['S', '1800', '1900', 0, null],
            ]);
          }
          if (scenario.name.startsWith('P6') && strategy === 'skip') {
            expect(headsRemote.shape.pressures).toEqual([]);
            expect(api.skipped.pressures).toBe(1);
            expect(directWarnings).toContainEqual(expect.stringMatching(/The pressure P6 was not imported/));
          }
        });
      }
    }
  });

  it('replace imports an event placed in an arc it drops without it, with a warning (seventh review, fuzz; ninth)', async () => {
    const created = await importer.executeImport(documentOf({ E: 1850 }, [], '') as AlthistoryExport, {
      mode: 'create-new',
      conflictResolution: 'skip',
    });
    const graphId = created.graphId;
    const withArc = documentOf({ E: 1850 }, [], '') as unknown as { data: { arcs: unknown[] } };
    withArc.data.arcs = [{ id: 'R', name: 'R', description: 'r', start_time: Y(1800), end_time: Y(1900), level: 0 }];
    expect(
      (
        await importer.executeImport(withArc as unknown as AlthistoryExport, {
          mode: 'merge',
          graphId,
          conflictResolution: 'skip',
        })
      ).success
    ).toBe(true);
    // The document names R, but holds no arc: in replace only the document's
    // arcs exist (a filtered export re-imported into its own graph, say), so
    // N is imported without R, with a warning, as create-new imports it.
    const doc = documentOf({ N: 1850 }, []);
    (doc.data.events[0] as unknown as { metadata: unknown }).metadata = { arcId: 'R' };
    const said = expect.objectContaining({
      path: '$.data.events[0].metadata',
      code: 'ARC_LEFT_OUT',
      message:
        'The event N names arc R, which the document does not give: replaced by the document, the graph no longer holds it, so the event is imported without that arc',
    });
    const checked = await importer.checkImport(doc, { mode: 'replace', graphId, conflictResolution: 'skip' });
    expect([checked.errors, checked.warnings]).toEqual([[], expect.arrayContaining([said])]);
    const replaced = await importer.executeImport(doc, { mode: 'replace', graphId, conflictResolution: 'skip' });
    expect([replaced.errors, replaced.warnings]).toEqual([[], expect.arrayContaining([said])]);
    const head = await container.graphRepository.checkout(graphId);
    expect(Object.keys(head.arcs)).toEqual([]);
    expect((head.events.N!.metadata as Record<string, unknown> | undefined)?.arcId).toBeUndefined();
  });

  it('an event naming an arc neither the document nor the graph holds is imported without it, with the same warning in both engines (eighth review)', async () => {
    // A filtered export can hold an event without its arc (docs/export-format.md: it is a document the importer accepts).
    const doc = (): AlthistoryExport => {
      const d = documentOf({ N: 1850, M: 1860 }, []);
      (d.data.events[0] as unknown as { metadata: unknown }).metadata = { arcId: 'Gone' };
      (d.data.events[1] as unknown as { metadata: unknown }).metadata = { arc_ids: ['Gone'] };
      return d;
    };
    const said = /The event N names arc Gone, which neither the document nor the graph holds/;
    for (const into of ['create-new', 'merge'] as const) {
      const [direct, remote] =
        into === 'merge'
          ? [await seeded({ events: { A: 1700 } }), await seeded({ events: { A: 1700 } })]
          : [undefined, undefined];
      const api = await importer.executeImport(doc(), { mode: into, graphId: remote, conflictResolution: 'skip' });
      expect(api.errors).toEqual([]);
      expect(api.warnings).toContainEqual(
        expect.objectContaining({ code: 'ARC_LEFT_OUT', message: expect.stringMatching(said) })
      );
      const cli = await new DirectEngine().importGraph(
        JSON.stringify(doc()),
        direct ? { strategy: 'skip', graphId: direct } : {}
      );
      expect(cli.warnings).toContainEqual(expect.stringMatching(said));
      for (const graphId of [api.graphId, cli.graphId]) {
        const head = await container.graphRepository.checkout(graphId);
        expect((head.events.N!.metadata as Record<string, unknown>).arcId).toBeUndefined();
        expect((head.events.M!.metadata as Record<string, unknown>).arc_ids).toBeUndefined();
      }
    }
  });

  it('the CLI writes the plan’s ids into a live store that drifted from the version (seventh review, LOW 2)', async () => {
    const graphId = await seeded({ events: { A: 1700, B: 1800 } });
    const scoped = await container.graphScopedRepositories(graphId);
    // The live store holds an event N, a link x1 and an arc Q the version does not.
    await scoped.eventRepository.create({
      id: 'N',
      description: 'stray',
      actor: 'a',
      target: 'b',
      timestamp: toInstant(Y(1750)),
    });
    await scoped.arcRepository.create({
      id: 'Q',
      name: 'stray',
      description: 'stray',
      start_time: toInstant(Y(1600)),
      end_time: toInstant(Y(1650)),
      level: 0,
      metadata: {},
    } as never);
    const [a, n] = [await scoped.eventRepository.findById('A'), await scoped.eventRepository.findById('N')];
    await scoped.causalService.createCausalLink(
      a!,
      n!,
      { weight: 0.5, confidence: 0.5, evidence: 'stray', relationship_type: 'direct' },
      { id: 'x1' }
    );
    const head = await container.graphRepository.checkout(graphId);
    expect(Object.keys(head.events)).not.toContain('N');
    expect(Object.keys(head.relationships)).not.toContain('x1');
    expect(Object.keys(head.arcs)).not.toContain('Q');

    // The plan, made on the version, writes N, x1 and Q as new: under those ids, over what the store held.
    const doc = documentOf({ N: 1760 }, [ln('x1', 'N', 'B')]) as unknown as { data: { arcs: unknown[] } };
    doc.data.arcs = [
      { id: 'Q', name: 'Q (document)', description: 'q', start_time: Y(1700), end_time: Y(1800), level: 0 },
    ];
    await new DirectEngine().importGraph(JSON.stringify(doc), { strategy: 'skip', graphId });
    const after = await container.graphRepository.checkout(graphId);
    expect(after.arcs.Q).toMatchObject({ name: 'Q (document)', start_time: Y(1700) });
    expect((await scoped.arcRepository.findById('Q'))?.name).toBe('Q (document)');
    expect(after.events.N).toMatchObject({ description: 'N (document)' });
    expect(after.relationships.x1).toMatchObject({ cause_event_id: 'N', effect_event_id: 'B' });
    expect((await linksIn(graphId)).links).toEqual([`N (document)@${Y(1760)} > B@${Y(1800)}`]);
    expect((await scoped.eventRepository.findById('N'))?.description).toBe('N (document)');
  });

  it('both engines read a parent named only in an arc’s metadata, and judge it alike (eighth review)', async () => {
    const arcsOf = (child: Record<string, unknown>) => [
      { id: 'P', name: 'P', description: 'p', start_time: Y(1000), end_time: Y(2000), level: 0, metadata: {} },
      { id: 'C', name: 'C', description: 'c', start_time: Y(1100), end_time: Y(1200), level: 1, ...child },
    ];
    const doc = (arcs: unknown[]): AlthistoryExport => {
      const d = documentOf({}, []) as unknown as { data: { arcs: unknown[] } };
      d.data.arcs = arcs;
      return d as unknown as AlthistoryExport;
    };
    // The child's parent given only in its metadata: both import it under P.
    for (const child of [{ metadata: { parentArcId: 'P' } }, { parent_arc_id: null, metadata: { parentArcId: 'P' } }]) {
      const api = await importer.executeImport(doc(arcsOf(child)), { mode: 'create-new', conflictResolution: 'skip' });
      expect(api.errors).toEqual([]);
      const cli = await new DirectEngine().importGraph(JSON.stringify(doc(arcsOf(child))), {});
      for (const graphId of [api.graphId, cli.graphId]) {
        const head = await container.graphRepository.checkout(graphId);
        expect([head.arcs.C!.level, head.arcs.C!.parent_arc_id]).toEqual([1, 'P']);
      }
    }
    // Outside the parent it names in its metadata: both refuse it.
    const outside = doc(arcsOf({ end_time: Y(2200), metadata: { parentArcId: 'P' } }));
    const refused = await importer.executeImport(outside, { mode: 'create-new', conflictResolution: 'skip' });
    expect(refused.success).toBe(false);
    expect(refused.errors[0]?.message).toMatch(/Arc "C" \(1100-01-01 to 2200-01-01\) extends outside parent arc "P"/);
    await expect(new DirectEngine().importGraph(JSON.stringify(outside), {})).rejects.toThrow(
      /Arc "C" \(1100-01-01 to 2200-01-01\) extends outside parent arc "P"/
    );
  });

  it('an overwrite that names the arc’s parent at level 0 is refused by both engines, not taken as a promotion (eighth review, arc fuzz)', async () => {
    const doc = (arcs: unknown[]): AlthistoryExport => {
      const d = documentOf({}, []) as unknown as { data: { arcs: unknown[] } };
      d.data.arcs = arcs;
      return d as unknown as AlthistoryExport;
    };
    const W = { id: 'W', name: 'W', description: 'w', start_time: Y(1000), end_time: Y(1400), level: 0 };
    const S = {
      id: 'S',
      name: 'S',
      description: 's',
      start_time: Y(1100),
      end_time: Y(1300),
      level: 1,
      parent_arc_id: 'W',
    };
    // The document gives S at level 0 under W, past W's end: written whole, S would sit at the top under a parent.
    const edited = { ...S, start_time: Y(1000), end_time: Y(1700), level: 0 };
    const [direct, remote] = [
      (await importer.executeImport(doc([W, S]), { mode: 'create-new', conflictResolution: 'skip' })).graphId,
      (await importer.executeImport(doc([W, S]), { mode: 'create-new', conflictResolution: 'skip' })).graphId,
    ];
    const said = expect.objectContaining({
      path: '$.data.arcs[0]',
      code: 'ARC_HIERARCHY_VIOLATION',
      message: expect.stringMatching(/Arc "S" is at level 0 \(the top\) but names parent "W"/),
    });
    expect(
      (await importer.checkImport(doc([edited]), { mode: 'merge', graphId: remote, conflictResolution: 'overwrite' }))
        .errors
    ).toContainEqual(said);
    const api = await importer.executeImport(doc([edited]), {
      mode: 'merge',
      graphId: remote,
      conflictResolution: 'manual',
      manualResolutions: { 'conflict-arc-S': 'overwrite' },
    });
    expect(api.success).toBe(false);
    expect(api.errors).toContainEqual(said);
    await expect(
      new DirectEngine().importGraph(JSON.stringify(doc([edited])), { strategy: 'overwrite', graphId: direct })
    ).rejects.toThrow(/Arc "S" is at level 0 \(the top\) but names parent "W"/);
    for (const graphId of [direct, remote]) {
      const head = await container.graphRepository.checkout(graphId);
      expect([head.arcs.S!.level, head.arcs.S!.parent_arc_id, head.arcs.S!.end_time]).toEqual([1, 'W', Y(1300)]);
    }
  });

  it('a new child of an arc the head holds but the live store lost is imported by both engines alike (eighth review, drift)', async () => {
    const doc = (arcs: unknown[]): AlthistoryExport => {
      const d = documentOf({}, []) as unknown as { data: { arcs: unknown[] } };
      d.data.arcs = arcs;
      return d as unknown as AlthistoryExport;
    };
    const P = { id: 'P', name: 'P', description: 'p', start_time: Y(1000), end_time: Y(2000), level: 0 };
    const C = {
      id: 'C',
      name: 'C',
      description: 'c',
      start_time: Y(1100),
      end_time: Y(1200),
      level: 1,
      parent_arc_id: 'P',
    };
    const heads: unknown[] = [];
    for (const engine of ['api', 'cli'] as const) {
      const graphId = (await importer.executeImport(doc([P]), { mode: 'create-new', conflictResolution: 'skip' }))
        .graphId;
      // The live store loses P; the head keeps it.
      const scoped = await container.graphScopedRepositories(graphId);
      await scoped.arcRepository.delete('P');
      expect(Object.keys((await container.graphRepository.checkout(graphId)).arcs)).toEqual(['P']);
      if (engine === 'api')
        expect(
          (await importer.executeImport(doc([C]), { mode: 'merge', graphId, conflictResolution: 'skip' })).errors
        ).toEqual([]);
      else {
        // The CLI says it rebuilt the live store (ninth review).
        const result = await new DirectEngine().importGraph(JSON.stringify(doc([C])), { strategy: 'skip', graphId });
        expect(result.warnings).toContainEqual(
          expect.stringMatching(
            /The live store had drifted from the graph's head \(it lacked the arc P, which the import builds on\), so it was rebuilt from the head/
          )
        );
      }
      const head = await container.graphRepository.checkout(graphId);
      heads.push(
        Object.values(head.arcs)
          .map((arc) => [arc.id, arc.level, arc.parent_arc_id ?? null])
          .sort()
      );
      // The live store holds both again.
      expect((await scoped.arcRepository.findById('P'))?.id).toBe('P');
      expect((await scoped.arcRepository.findById('C'))?.level).toBe(1);
    }
    expect(heads[0]).toEqual([
      ['C', 1, 'P'],
      ['P', 0, null],
    ]);
    expect(heads[1]).toEqual(heads[0]);
  });

  it('a parent field of the wrong type is refused, not replaced by the parent the metadata names (tenth review)', async () => {
    const d = documentOf({}, []) as unknown as { data: { arcs: unknown[] } };
    d.data.arcs = [
      { id: 'X', name: 'X', description: 'x', start_time: Y(1000), end_time: Y(2000), level: 0, parent_arc_id: null },
      {
        id: 'Y',
        name: 'Y',
        description: 'y',
        start_time: Y(1100),
        end_time: Y(1900),
        level: 1,
        parent_arc_id: 5,
        metadata: { parentArcId: 'X' },
      },
    ];
    const doc = d as unknown as AlthistoryExport;
    const said = expect.objectContaining({ path: '$.data.arcs[1].parent_arc_id', code: 'INVALID_TYPE' });
    expect((await importer.checkImport(doc, { mode: 'create-new', conflictResolution: 'skip' })).errors).toContainEqual(
      said
    );
    expect(
      (await importer.executeImport(doc, { mode: 'create-new', conflictResolution: 'skip' })).errors
    ).toContainEqual(said);
    await expect(new DirectEngine().importGraph(JSON.stringify(doc), {})).rejects.toThrow(
      /arcs\[1\]\.parent_arc_id.*INVALID_TYPE/
    );
  });

  it('the live store is rebuilt with the parent the head gives an arc, whatever its stored metadata says (tenth review)', async () => {
    // A head written before the importers recorded the parent: Y's field names X, its metadata a stale Z.
    const graph = await container.graphRepository.create({ name: 'stale parents' });
    const arc = (id: string, parent: string | null, metadata?: Record<string, unknown>) => ({
      type: 'arc' as const,
      id,
      data: {
        id,
        name: id,
        description: id,
        start_time: Y(parent ? 1100 : 1000),
        end_time: Y(parent ? 1900 : 2000),
        level: parent ? 1 : 0,
        parent_arc_id: parent,
        ...(metadata ? { metadata } : {}),
      },
    });
    // R: level 1, no field, its parent in its metadata only.
    const r = arc('R', null, { parentArcId: 'X' });
    const added = [
      arc('X', null),
      arc('Z', null),
      arc('Y', 'X', { parentArcId: 'Z', note: 'kept' }),
      arc('V', 'X'),
      { ...r, data: { ...r.data, level: 1, start_time: Y(1100), end_time: Y(1900) } },
    ];
    await container.graphRepository.commitChanges(graph.id, { added, modified: [], deleted: [] }, 'import', 'stale');
    // R: no field, so its metadata's parent is its parent (as the export reads it).
    await container.liveStoreSyncService.materialize(graph.id, 'sync');
    const live = (await container.graphScopedRepositories(graph.id)).arcRepository;
    expect((await live.findById('Y'))?.metadata).toEqual({ parentArcId: 'X', note: 'kept' });
    expect((await live.findById('V'))?.metadata).toMatchObject({ parentArcId: 'X' });
    expect((await live.findById('R'))?.metadata).toMatchObject({ parentArcId: 'X' });
    expect((await live.findById('X'))?.metadata?.parentArcId).toBeUndefined();
    // The head, which is history, is left as it was.
    const head = await container.graphRepository.checkout(graph.id);
    expect(head.arcs.Y!.metadata).toEqual({ parentArcId: 'Z', note: 'kept' });
    expect(head.arcs.V!.metadata).toBeUndefined();
  });

  it('an overwrite of an arc whose head names its parent in the field only records it in both engines (tenth review)', async () => {
    const fieldOnly = async (): Promise<string> => {
      const graph = await container.graphRepository.create({ name: 'field-only parents' });
      const arc = (id: string, parent: string | null) => ({
        type: 'arc' as const,
        id,
        data: {
          id,
          name: id,
          description: id,
          start_time: Y(parent ? 1100 : 1000),
          end_time: Y(parent ? 1900 : 2000),
          level: parent ? 1 : 0,
          parent_arc_id: parent,
        },
      });
      await container.graphRepository.commitChanges(
        graph.id,
        { added: [arc('X', null), arc('Y', 'X')], modified: [], deleted: [] },
        'import',
        'field only'
      );
      await container.liveStoreSyncService.materialize(graph.id, 'sync');
      return graph.id;
    };
    const d = documentOf({}, []) as unknown as { data: { arcs: unknown[] } };
    d.data.arcs = [
      {
        id: 'Y',
        name: 'Y renamed',
        description: 'y',
        start_time: Y(1100),
        end_time: Y(1900),
        level: 1,
        parent_arc_id: 'X',
      },
    ];
    const doc = d as unknown as AlthistoryExport;
    const [api, cli] = [await fieldOnly(), await fieldOnly()];
    expect(
      (await importer.executeImport(doc, { mode: 'merge', graphId: api, conflictResolution: 'overwrite' })).errors
    ).toEqual([]);
    await new DirectEngine().importGraph(JSON.stringify(doc), { strategy: 'overwrite', graphId: cli });
    for (const graphId of [api, cli]) {
      const head = await container.graphRepository.checkout(graphId);
      expect([
        head.arcs.Y!.name,
        head.arcs.Y!.parent_arc_id,
        (head.arcs.Y!.metadata as Record<string, unknown>).parentArcId,
      ]).toEqual(['Y renamed', 'X', 'X']);
    }
  });

  it('a CLI write that fails after the live store was rebuilt says the rebuild is kept (ninth review, drift)', async () => {
    const d = documentOf({}, [ln('l9', 'A', 'B')]) as unknown as { data: { arcs: unknown[] } };
    d.data.arcs = [
      { id: 'C', name: 'C', description: 'c', start_time: Y(1100), end_time: Y(1200), level: 1, parent_arc_id: 'P' },
    ];
    const graphId = await seeded({ events: { A: 1700, B: 1800 } });
    const withP = documentOf({}, []) as unknown as { data: { arcs: unknown[] } };
    withP.data.arcs = [{ id: 'P', name: 'P', description: 'p', start_time: Y(1000), end_time: Y(2000), level: 0 }];
    expect(
      (
        await importer.executeImport(withP as unknown as AlthistoryExport, {
          mode: 'merge',
          graphId,
          conflictResolution: 'skip',
        })
      ).success
    ).toBe(true);
    const scoped = await container.graphScopedRepositories(graphId);
    await scoped.arcRepository.delete('P');
    vi.spyOn(CausalService.prototype, 'createCausalLink').mockRejectedValueOnce(new Error('the service said no'));
    try {
      await expect(new DirectEngine().importGraph(JSON.stringify(d), { strategy: 'skip', graphId })).rejects.toThrow(
        /cannot be written: the service said no\. The live store had drifted .* rebuilt from the head .* That rebuild is kept/
      );
    } finally {
      vi.restoreAllMocks();
    }
    // The import is undone; the rebuild is not.
    const head = await container.graphRepository.checkout(graphId);
    expect(Object.keys(head.arcs)).toEqual(['P']);
    expect((await scoped.arcRepository.findById('P'))?.id).toBe('P');
    expect(await scoped.arcRepository.findById('C')).toBeNull();
  });

  it('both engines record the parent the plan ends an arc with in its metadata, so the live store agrees with the head (ninth review)', async () => {
    const arcDoc = (arcs: unknown[]): AlthistoryExport => {
      const d = documentOf({}, []) as unknown as { data: { arcs: unknown[] } };
      d.data.arcs = arcs;
      return d as unknown as AlthistoryExport;
    };
    const arc = (id: string, level: number, parent: string | null, metadata: Record<string, unknown> = {}) => ({
      id,
      name: id,
      description: id,
      start_time: Y(level === 0 ? 1000 : 1100),
      end_time: Y(level === 0 ? 2000 : 1200),
      level,
      parent_arc_id: parent,
      metadata,
    });
    const seed = arcDoc([arc('P', 0, null), arc('Q', 0, null), arc('C', 1, 'Q', { parentArcId: 'Q' })]);
    // C moved under P by its field; its metadata still says Q. The field wins, and is recorded.
    const moved = (): AlthistoryExport => arcDoc([arc('C', 1, 'P', { parentArcId: 'Q', note: 'kept' })]);
    for (const engine of ['api', 'cli'] as const) {
      const graphId = (await importer.executeImport(seed, { mode: 'create-new', conflictResolution: 'skip' })).graphId;
      if (engine === 'api')
        expect(
          (await importer.executeImport(moved(), { mode: 'merge', graphId, conflictResolution: 'overwrite' })).errors
        ).toEqual([]);
      else await new DirectEngine().importGraph(JSON.stringify(moved()), { strategy: 'overwrite', graphId });
      const head = await container.graphRepository.checkout(graphId);
      expect([head.arcs.C!.parent_arc_id, (head.arcs.C!.metadata as Record<string, unknown>).parentArcId]).toEqual([
        'P',
        'P',
      ]);
      const live = await (await container.graphScopedRepositories(graphId)).arcRepository.findById('C');
      expect(live?.metadata).toMatchObject({ parentArcId: 'P', note: 'kept' });
      // Moved to the top: no parent is recorded anywhere.
      const lifted = arcDoc([arc('C', 0, null, { parentArcId: '' })]);
      if (engine === 'api')
        expect(
          (await importer.executeImport(lifted, { mode: 'merge', graphId, conflictResolution: 'overwrite' })).errors
        ).toEqual([]);
      else await new DirectEngine().importGraph(JSON.stringify(lifted), { strategy: 'overwrite', graphId });
      const after = await container.graphRepository.checkout(graphId);
      expect([
        after.arcs.C!.parent_arc_id ?? null,
        (after.arcs.C!.metadata as Record<string, unknown>).parentArcId,
      ]).toEqual([null, undefined]);
      expect(
        (
          (await (await container.graphScopedRepositories(graphId)).arcRepository.findById('C'))?.metadata as Record<
            string,
            unknown
          >
        ).parentArcId
      ).toBeUndefined();
    }
  });

  // The import wizard checks a merge before the conflicts are settled, and
  // blocks on a refusal that is not `settleable`. Each case here (from the
  // review's wizard-verdict fuzz) has a set of choices the import accepts,
  // so the wizard must not block it (ninth review).
  describe('a refusal some choice settles is marked settleable, so the wizard does not block it (ninth review)', () => {
    type ArcRow = { id: string; from: number; to: number; level?: number; parent?: string };
    const docOf = (arcs: ArcRow[], events: Record<string, [number, string?]>): AlthistoryExport => {
      const d = documentOf(
        Object.fromEntries(Object.entries(events).map(([id, [year]]) => [id, year])),
        []
      ) as unknown as {
        data: { arcs: unknown[]; events: Array<{ id: string; metadata?: unknown }> };
      };
      d.data.arcs = arcs.map(({ id, from, to, level = 0, parent }) => ({
        id,
        name: id,
        description: id,
        start_time: Y(from),
        end_time: Y(to),
        level,
        parent_arc_id: parent ?? null,
      }));
      for (const event of d.data.events) if (events[event.id]![1]) event.metadata = { arcId: events[event.id]![1] };
      return d as unknown as AlthistoryExport;
    };
    const cases: Array<[string, AlthistoryExport, AlthistoryExport]> = [
      // The graph's P (1000-1500); the document widens it, and adds N under it past its old end, with E in N.
      [
        'a new arc outside its held parent, with an event in it',
        docOf([{ id: 'P', from: 1000, to: 1500 }], {}),
        docOf(
          [
            { id: 'P', from: 1000, to: 2000 },
            { id: 'N', from: 1600, to: 1700, level: 1, parent: 'P' },
          ],
          { E: [1650, 'N'] }
        ),
      ],
      [
        'a new arc under a new arc outside its held parent',
        docOf([{ id: 'P', from: 1000, to: 1500 }], {}),
        docOf(
          [
            { id: 'P', from: 1000, to: 2000 },
            { id: 'N', from: 1600, to: 1700, level: 1, parent: 'P' },
            { id: 'C', from: 1600, to: 1650, level: 2, parent: 'N' },
          ],
          {}
        ),
      ],
      // The settle fuzz's counterexample (seed 8, #24): U is outside the graph's V, T is under U.
      [
        'a chain under a held arc the document moves',
        docOf([{ id: 'V', from: 1200, to: 1500 }], {}),
        docOf(
          [
            { id: 'V', from: 1000, to: 1100 },
            { id: 'U', from: 1000, to: 1100, level: 1, parent: 'V' },
            { id: 'T', from: 1000, to: 1100, level: 2, parent: 'U' },
          ],
          { F: [1000, 'T'] }
        ),
      ],
    ];
    // The graph's L2 joins A -> B at one moment; the document gives L2 as B -> A and adds L1 B -> A.
    // Kept, the graph's L2 closes a cycle with L1; overwritten, it does not (tenth review).
    cases.push([
      'a cycle through a link of the graph’s the document gives',
      documentOf({ A: 1500, B: 1500 }, [ln('L2', 'A', 'B')]),
      documentOf({}, [ln('L1', 'B', 'A'), ln('L2', 'B', 'A')]),
    ]);
    for (const [name, seed, doc] of cases) {
      it(name, async () => {
        const graphId = (await importer.executeImport(seed, { mode: 'create-new', conflictResolution: 'skip' }))
          .graphId;
        const checked = await importer.checkImport(doc, { mode: 'merge', graphId, conflictResolution: 'skip' });
        expect(checked.valid).toBe(false);
        expect(checked.errors.filter((error) => error.settleable !== true)).toEqual([]);
        const preview = await importer.preview(doc, { mode: 'merge', graphId, conflictResolution: 'manual' });
        const choices = Object.fromEntries(preview.conflicts.map((conflict) => [conflict.id, 'overwrite' as const]));
        const imported = await importer.executeImport(doc, {
          mode: 'merge',
          graphId,
          conflictResolution: 'manual',
          manualResolutions: choices,
        });
        expect(imported.errors).toEqual([]);
      });
    }
  });

  it('a link the import moves to another pair, while a new link takes its old pair, stays in the head in both engines (seventh review, fuzz)', async () => {
    // The graph's l1 joins E -> B. The document writes l5 on E -> B and moves l1 to E -> A.
    const doc = (): AlthistoryExport =>
      documentOf({ E: 1700, B: 1800, A: 1850 }, [ln('l5', 'E', 'B'), ln('l1', 'E', 'A')]);
    const seed = { events: { E: 1700, B: 1800, A: 1850 }, links: [ln('l1', 'E', 'B')] };
    const [direct, remote] = [await seeded(seed), await seeded(seed)];
    await new DirectEngine().importGraph(JSON.stringify(doc()), { strategy: 'overwrite', graphId: direct });
    expect(
      (await importer.executeImport(doc(), { mode: 'merge', graphId: remote, conflictResolution: 'overwrite' })).success
    ).toBe(true);
    for (const graphId of [direct, remote]) {
      const head = await container.graphRepository.checkout(graphId);
      const links = Object.entries(head.relationships)
        .map(([id, link]) => `${id}:${String(link.cause_event_id)}>${String(link.effect_event_id)}`)
        .sort();
      expect(links).toEqual(['l1:E>A', 'l5:E>B']);
    }
  });

  it("deleting an event, or every link on a pair, keeps a link to another graph's event of the same id (sixth review, L5)", async () => {
    const elsewhere = await other();
    const graphId = await seeded({ events: { B: 1700, N: 1800 } });
    // x1 joins the other graph's B to this graph's N; l1 joins this graph's B to N.
    const added = await importer.executeImport(
      documentOf({}, [ln('x1', 'B', 'N', { causeGraphId: elsewhere }), ln('l1', 'B', 'N')]),
      { mode: 'merge', graphId, conflictResolution: 'skip' }
    );
    expect(added.errors).toEqual([]);
    const headLinks = async (): Promise<string[]> =>
      Object.keys((await container.graphRepository.checkout(graphId)).relationships).sort();
    expect(await headLinks()).toEqual(['l1', 'x1']);

    // A batch that deletes every link on the pair B -> N (the live store holds none).
    await container.graphWriteVersioningService.recordBatch(
      graphId,
      { links: [{ cause_event_id: 'B', effect_event_id: 'N', live: [] }], deletesLinks: true },
      []
    );
    expect(await headLinks()).toEqual(['x1']);

    // A batch that deletes this graph's B: the other graph's B is still there.
    await container.graphWriteVersioningService.recordBatch(graphId, { events: new Map([['B', null]]) }, []);
    expect(await headLinks()).toEqual(['x1']);

    // A single delete of an event: N is this graph's, so x1 goes with it; first, one of the other graph's id.
    const again = await seeded({ events: { B: 1700, N: 1800 } });
    expect(
      (
        await importer.executeImport(documentOf({}, [ln('x1', 'B', 'N', { causeGraphId: elsewhere })]), {
          mode: 'merge',
          graphId: again,
          conflictResolution: 'skip',
        })
      ).errors
    ).toEqual([]);
    await container.graphWriteVersioningService.recordDeletion(again, 'event', 'B');
    expect(Object.keys((await container.graphRepository.checkout(again)).relationships)).toEqual(['x1']);
    await container.graphWriteVersioningService.recordDeletion(again, 'event', 'N');
    expect(Object.keys((await container.graphRepository.checkout(again)).relationships)).toEqual([]);
  });

  it('a child arc made in the app and exported is unchanged when it comes back, and one moved is not', async () => {
    const graphId = (await container.graphService.createGraph({ name: 'Arcs of the app' })).id;
    const made = async (name: string, level: number, parent: object): Promise<string> => {
      const response = await fetch(`${base}/api/arcs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-API-Key': await newKey(), 'X-Graph-Id': graphId },
        body: JSON.stringify({ name, description: name, start_time: Y(1800), end_time: Y(1900), level, ...parent }),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { data: { id: string } }).data.id;
    };
    const outer = await made('Outer', 0, {});
    const other = await made('Other', 0, {});
    const byField = await made('Named by its field', 1, { parent_arc_id: outer });
    const byMetadata = await made('Named in its metadata', 1, { metadata: { parentArcId: outer } });

    const data = (await container.exportService.exportGraph({ graphId, scope: 'full', includeProvenance: false }))
      .export;
    const preview = async (document: AlthistoryExport) =>
      (
        await http('POST', '/api/import/preview', { data: document, mode: 'merge', targetGraphId: graphId })
      ).body.conflicts.map((conflict: { entityId: string; identical?: boolean }) => [
        conflict.entityId,
        conflict.identical === true,
      ]);
    const same = [outer, other, byField, byMetadata].map((id) => [id, true]);
    expect((await preview(data)).sort()).toEqual([...same].sort());

    const moved = JSON.parse(JSON.stringify(data)) as AlthistoryExport;
    delete (moved.metadata as { checksum?: string }).checksum;
    for (const arc of moved.data.arcs) if (arc.id === byMetadata) arc.parent_arc_id = other;
    expect((await preview(moved)).sort()).toEqual(same.map(([id]) => [id, id !== byMetadata]).sort());
  });

  it('an import job that is refused says why: its error, and every reason in its result (sixth review, M2)', async () => {
    const graphId = await seeded({ events: { E: 2000 } });
    const { jobId } = await importer.executeImportAsync(documentOf({ N: 1950 }, [ln('n1', 'E', 'N')]), {
      mode: 'merge',
      graphId,
      conflictResolution: 'skip',
    });
    let job = await importer.getImportJob(jobId);
    for (let tries = 0; job && (job.status === 'pending' || job.status === 'processing') && tries < 200; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      job = await importer.getImportJob(jobId);
    }
    expect(job).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(
        /^Import refused: \$\.data\.causalRelationships\[0\]: Causal paradox: cause event "E" \(2000-01-01\) occurs after effect event "N \(document\)" \(1950-01-01\)/
      ),
      result: { success: false, errors: [expect.objectContaining({ code: 'CAUSAL_PARADOX' })] },
    });
  });
});
