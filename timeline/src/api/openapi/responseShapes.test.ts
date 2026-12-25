/**
 * What the routes answer has the shape `GET /api/openapi.json` gives for it
 * (#172): the drift tests check routes and auth, and five schemas described an
 * object where the route answers a list, or the other way round.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer } from '@/api/middleware';
import { buildOpenApiDocument } from './document';
import { uniqueRoutes } from './routeInventory';

interface Schema {
  $ref?: string;
  type?: string | string[];
  nullable?: boolean;
  enum?: unknown[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  additionalProperties?: boolean | Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
}

type Doc = {
  paths: Record<
    string,
    Record<string, { responses: Record<string, { content?: Record<string, { schema: Schema }> }> }>
  >;
  components: { schemas: Record<string, Schema> };
};

const typeOf = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : typeof value;

/** Where a value is not what a schema says, as `path: what`. The parts of JSON Schema the document uses. */
function mismatches(value: unknown, schema: Schema, schemas: Record<string, Schema>, at = 'body'): string[] {
  if (schema.$ref) return mismatches(value, schemas[schema.$ref.replace('#/components/schemas/', '')]!, schemas, at);
  if (value === null && schema.nullable) return [];
  const some = schema.oneOf ?? schema.anyOf;
  if (some && !some.some((one) => mismatches(value, one, schemas, at).length === 0))
    return [`${at}: is none of the shapes described (${JSON.stringify(value)?.slice(0, 80)})`];
  const found = (schema.allOf ?? []).flatMap((one) => mismatches(value, one, schemas, at));
  const actual = typeOf(value);
  if (schema.type) {
    const types = [schema.type].flat();
    const fits = types.includes(actual) || (types.includes('integer') && Number.isInteger(value));
    if (!fits) return [...found, `${at}: described as ${types.join(' or ')}, is ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value)) found.push(`${at}: ${String(value)} is not one of ${schema.enum}`);
  if (actual === 'array' && schema.items)
    (value as unknown[]).forEach((item, i) => found.push(...mismatches(item, schema.items!, schemas, `${at}[${i}]`)));
  if (actual === 'object') {
    const fields = value as Record<string, unknown>;
    for (const name of schema.required ?? []) if (!(name in fields)) found.push(`${at}.${name}: is missing`);
    for (const [name, field] of Object.entries(fields)) {
      const described =
        schema.properties?.[name] ??
        (typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined);
      if (described) found.push(...mismatches(field, described, schemas, `${at}.${name}`));
      else if (schema.additionalProperties === false) found.push(`${at}.${name}: is not described`);
    }
  }
  return found;
}

describe('what a route answers', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  let key: string;
  let graphId: string;
  let doc: Doc;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'response-shapes-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'response-shapes-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    // The routes take the data directory when their modules load.
    const { apiRouter } = await import('../routes');
    doc = buildOpenApiDocument(uniqueRoutes(apiRouter, '/api')) as unknown as Doc;
    key = (await container.authService.createApiKey({ name: 'Shapes', permissions: ['admin'] })).key;
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);

    graphId = (await container.graphService.createGraph({ name: 'Shapes' })).id;
    const post = (url: string, body: object) => call('POST', url, body).expect(201);
    await post('/api/arcs', { id: 'arc', name: 'Arc', start_time: '1800', end_time: '1900', level: 0 });
    for (const [id, timestamp] of [
      ['a', '1810-01-01'],
      ['b', '1890'],
    ])
      await post('/api/events', {
        id,
        description: id,
        actor: 'A',
        target: 'B',
        timestamp,
        metadata: { arcId: 'arc' },
      });
    await post('/api/causal/link', {
      causeEventId: 'a',
      effectEventId: 'b',
      relationship: { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'e' },
    });
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  const call = (method: 'GET' | 'POST', url: string, body?: object) => {
    const sent = request(app)[method === 'GET' ? 'get' : 'post'](url).set('X-API-Key', key).set('X-Graph-Id', graphId);
    return body ? sent.send(body) : sent;
  };

  const range = 'startTime=1800&endTime=1900';
  const link = { causeEventId: 'b', effectEventId: 'a' };
  const outside = { id: 'x', description: 'x', actor: 'A', target: 'B', timestamp: '1200', metadata: { arcId: 'arc' } };
  const routes: Array<[method: 'GET' | 'POST', path: string, query?: string, body?: object]> = [
    ['GET', '/api/graphs'],
    ['GET', '/api/graphs/{id}'],
    ['GET', '/api/graphs/{id}/data'],
    ['GET', '/api/events'],
    ['GET', '/api/arcs', range],
    ['GET', '/api/causal/cycles'],
    ['GET', '/api/temporal/timeline', range],
    ['GET', '/api/temporal/overlaps', range],
    ['GET', '/api/temporal/density', range],
    ['GET', '/api/temporal/gaps', range],
    ['GET', '/api/temporal/gaps', `${range}&type=arcs`],
    ['GET', '/api/temporal/constraints'],
    ['GET', '/api/keys'],
    ['GET', '/api/export'],
    ['POST', '/api/temporal/validate-event', undefined, { eventId: 'a', arcIds: ['arc'] }],
    ['POST', '/api/temporal/validate-arc-nesting', undefined, { parentArcId: 'arc', childArcId: 'arc' }],
    ['POST', '/api/causal/validate', undefined, { ...link, relationship: { type: 'direct' } }],
    ['GET', '/api/validate/graph'],
    ['POST', '/api/validate/graph', undefined, { events: [outside], arcs: [], relationships: [{}] }],
    ['POST', '/api/validate/incremental', undefined, { additions: { events: [outside], relationships: [{}] } }],
    ['POST', '/api/suggest/completeness', undefined, { graphId: '{id}' }],
  ];

  it.each(routes)('%s %s is as the document describes it (%s)', async (method, template, query, body) => {
    const fill = (text: string): string => text.replace('{id}', graphId);
    const sent = body && (JSON.parse(fill(JSON.stringify(body))) as object);
    const response = await call(method, `${fill(template)}${query ? `?${query}` : ''}`, sent);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const described = doc.paths[template]![method.toLowerCase()]!.responses['200'];
    const schema = Object.values(described?.content ?? {})[0]?.schema;
    expect(schema, 'the document gives the answer a schema').toBeDefined();
    const answered = Object.keys(response.body).length > 0 ? response.body : JSON.parse(response.text);
    expect(mismatches(answered, schema!, doc.components.schemas)).toEqual([]);
  });
});
