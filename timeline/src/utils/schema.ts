import { Session } from 'neo4j-driver';
import { getDatabaseManager } from './database';
import { scopeGraphIdConstraints } from './GraphScopedIdConstraintMigration';

/**
 * Every index cloud mode creates, and the only list (#87 review): the query
 * each serves is beside it, and `docs/production-deployment.md` lists them.
 * An index no query uses costs every write and buys nothing, so one that is
 * no longer used moves to `RETIRED_INDEXES`, which drops it from a database
 * made by an older release.
 *
 * Every cloud read of a graph names it, so the graph-scoped indexes lead with
 * `graphId`: one range seek instead of every graph's rows and a discard. The
 * unscoped ones serve the process-wide repositories (export, import and the
 * CLI) that read the whole database. Event and Arc ids are indexed by their
 * `(graphId, id)` uniqueness constraints. A composite index is used only with
 * a predicate on each of its properties: a scoped query with nothing else to
 * seek on adds an `IS NOT NULL` one every entity meets (`graphIndexSeek`), or
 * it scans every graph's rows of its label.
 */
export const SCHEMA_INDEXES: readonly string[] = [
  // Events: `findAll`/`findByTimeRange` filter a time range and sort by time;
  // the actor and target filters are equalities.
  'CREATE INDEX event_timestamp IF NOT EXISTS FOR (e:Event) ON (e.timestamp)',
  'CREATE INDEX event_actor IF NOT EXISTS FOR (e:Event) ON (e.actor)',
  'CREATE INDEX event_target IF NOT EXISTS FOR (e:Event) ON (e.target)',
  'CREATE INDEX event_graph_timestamp IF NOT EXISTS FOR (e:Event) ON (e.graphId, e.timestamp)',
  'CREATE INDEX event_graph_actor IF NOT EXISTS FOR (e:Event) ON (e.graphId, e.actor)',
  'CREATE INDEX event_graph_target IF NOT EXISTS FOR (e:Event) ON (e.graphId, e.target)',

  // Arcs: the overlap filter (`start_time < end AND end_time > start`), the
  // level filters, and the sorts by start time.
  'CREATE INDEX arc_timerange IF NOT EXISTS FOR (a:Arc) ON (a.start_time, a.end_time)',
  'CREATE INDEX arc_level IF NOT EXISTS FOR (a:Arc) ON (a.level)',
  'CREATE INDEX arc_start_time IF NOT EXISTS FOR (a:Arc) ON (a.start_time)',
  'CREATE INDEX arc_end_time IF NOT EXISTS FOR (a:Arc) ON (a.end_time)',
  'CREATE INDEX arc_graph_level IF NOT EXISTS FOR (a:Arc) ON (a.graphId, a.level)',
  'CREATE INDEX arc_graph_start_time IF NOT EXISTS FOR (a:Arc) ON (a.graphId, a.start_time)',

  // The causal relationship carries its graph too, and the cycle and chain
  // queries filter the relationship, not only its endpoints.
  'CREATE INDEX causal_graph IF NOT EXISTS FOR ()-[r:CAUSES]-() ON (r.graphId)',
  // A link's own id (#30): delete and undo find it by this.
  'CREATE INDEX causal_id IF NOT EXISTS FOR ()-[r:CAUSES]-() ON (r.id)',

  // A graph's pressures, found when the graph is cleared, copied or its copy
  // counted: the `(graphId, id)` seek the Event and Arc constraints give theirs.
  'CREATE INDEX pressure_graph_id IF NOT EXISTS FOR (p:InferredPressure) ON (p.graphId, p.id)',
];

/**
 * Indexes an older release created that no query uses: dropped at startup.
 * The fulltext ones were never queried (description search is `CONTAINS`);
 * the composite ones duplicated a kept index or each other; and no Cypher
 * filters links by weight or type, or pressures by type or confidence.
 */
export const RETIRED_INDEXES: readonly string[] = [
  'event_temporal_actor',
  'event_timestamp_actor',
  'event_timestamp_target',
  'event_actor_timestamp',
  'event_target_timestamp',
  'arc_temporal_compound',
  'arc_level_temporal',
  'arc_hierarchy_lookup',
  'causal_weight_confidence',
  'causal_relationship_type',
  'pressure_confidence',
  'pressure_type',
  'pressure_confidence_type',
  'pressure_type_confidence',
  'event_description_fulltext',
  'arc_name_description_fulltext',
  'pressure_description_fulltext',
];

/** The name a `CREATE INDEX name ...` statement gives its index. */
export function indexName(statement: string): string {
  return statement.split(' ')[2]!;
}

/**
 * Schema creation and management utilities
 */
export class SchemaManager {
  private session: Session;

  constructor(session?: Session) {
    this.session = session || getDatabaseManager().getNeo4jSession();
  }

  /**
   * Create all database constraints and indexes
   */
  async createSchema(): Promise<void> {
    try {
      console.log('Creating database schema...');
      
      await this.createConstraints();
      await this.createIndexes();
      
      console.log('Database schema created successfully');
    } catch (error) {
      console.error('Failed to create database schema:', error);
      throw error;
    }
  }

  /**
   * Create all database constraints
   */
  private async createConstraints(): Promise<void> {
    // Neo4j Community supports uniqueness constraints only. The property-range
    // constraints this list used to carry (`REQUIRE x >= 0.0 AND x <= 1.0` on
    // relationships and on InferredPressure) are not valid Cypher on Neo4j 5,
    // and swapping them for relationship property existence constraints fails
    // too because those require Enterprise. The 0..1 bounds they expressed are
    // enforced by `ValidationService` on the domain objects, so the schema
    // keeps the uniqueness the write path actually relies on.
    const constraints = [
      // InferredPressure node constraints
      'CREATE CONSTRAINT pressure_id IF NOT EXISTS FOR (p:InferredPressure) REQUIRE p.id IS UNIQUE',
    ];

    // Event and Arc ids are scoped to `(graphId, id)`. A uniqueness constraint
    // ignores a node whose property is null, so an unattributed legacy row is not
    // covered by it; those rows are read by no graph, and the migration reports
    // them. The `*_graph_*` indexes below keep the graph filter cheap.

    for (const constraint of constraints) {
      try {
        await this.session.run(constraint);
        console.log(`Created constraint: ${constraint.split(' ')[2]}`);
      } catch (error) {
        // Ignore constraint already exists errors
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes('already exists') && !message.includes('An equivalent constraint already exists')) {
          console.error(`Failed to create constraint: ${constraint}`, error);
          throw error;
        }
      }
    }

    // Event and Arc ids: `(graphId, id)`, created (and the old `id`-only ones dropped) by the
    // migration alone, so a graph that holds an id twice is named and not left to a driver error.
    // The unattributed-row warning is the startup migration's, after those rows are adopted.
    await scopeGraphIdConstraints(this.session, { warn: () => undefined });
  }

  /**
   * Drop the indexes no query uses any more, then create every index in
   * `SCHEMA_INDEXES`. Dropping comes first: a retired index over the same
   * properties as a kept one under another name would make Neo4j refuse the
   * kept one as "equivalent", leaving the retired name in its place.
   */
  private async createIndexes(): Promise<void> {
    for (const name of RETIRED_INDEXES) {
      await this.session.run(`DROP INDEX ${name} IF EXISTS`);
    }
    const indexes = SCHEMA_INDEXES;

    for (const index of indexes) {
      try {
        await this.session.run(index);
        console.log(`Created index: ${index.split(' ')[2]}`);
      } catch (error) {
        // Ignore index already exists errors
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes('already exists') && !message.includes('An equivalent index already exists')) {
          console.error(`Failed to create index: ${index}`, error);
          throw error;
        }
      }
    }
  }

  /**
   * Drop all constraints and indexes (for testing/cleanup)
   */
  async dropSchema(): Promise<void> {
    try {
      console.log('Dropping database schema...');
      
      // Get all constraints and indexes
      const constraintsResult = await this.session.run('SHOW CONSTRAINTS');
      const indexesResult = await this.session.run('SHOW INDEXES');
      
      // Drop constraints
      for (const record of constraintsResult.records) {
        const constraintName = record.get('name');
        try {
          await this.session.run(`DROP CONSTRAINT ${constraintName} IF EXISTS`);
          console.log(`Dropped constraint: ${constraintName}`);
        } catch (error) {
          console.warn(`Failed to drop constraint ${constraintName}:`, error);
        }
      }
      
      // Drop indexes (excluding built-in ones)
      for (const record of indexesResult.records) {
        const indexName = record.get('name');
        const indexType = record.get('type');
        
        // Skip built-in indexes
        if (indexType !== 'LOOKUP' && !indexName.startsWith('__')) {
          try {
            await this.session.run(`DROP INDEX ${indexName} IF EXISTS`);
            console.log(`Dropped index: ${indexName}`);
          } catch (error) {
            console.warn(`Failed to drop index ${indexName}:`, error);
          }
        }
      }
      
      console.log('Database schema dropped successfully');
    } catch (error) {
      console.error('Failed to drop database schema:', error);
      throw error;
    }
  }

  /**
   * Validate schema exists and is correct
   */
  async validateSchema(): Promise<SchemaValidationResult> {
    const result: SchemaValidationResult = {
      valid: true,
      constraints: { expected: 0, found: 0, missing: [] },
      indexes: { expected: 0, found: 0, missing: [] }
    };

    try {
      // Check constraints
      const constraintsResult = await this.session.run('SHOW CONSTRAINTS');
      const existingConstraints = constraintsResult.records.map(record => record.get('name'));
      
      const expectedConstraints = [
        'event_graph_id', 'arc_graph_id', 'pressure_id'
      ];
      
      result.constraints.expected = expectedConstraints.length;
      result.constraints.found = existingConstraints.length;
      result.constraints.missing = expectedConstraints.filter(name => 
        !existingConstraints.some(existing => existing.includes(name))
      );

      // Check indexes
      const indexesResult = await this.session.run('SHOW INDEXES WHERE type <> "LOOKUP"');
      const existingIndexes = indexesResult.records.map(record => record.get('name'));
      
      // Must list every index `createSchema` creates, or a missing one goes
      // unnoticed: this check is what `database.test.ts` and the health report
      // rely on to say the schema is whole.
      const expectedIndexes = SCHEMA_INDEXES.map(indexName);
      
      result.indexes.expected = expectedIndexes.length;
      result.indexes.found = existingIndexes.length;
      result.indexes.missing = expectedIndexes.filter(name => !existingIndexes.includes(name));

      result.valid = result.constraints.missing.length === 0 && result.indexes.missing.length === 0;
      
      return result;
    } catch (error) {
      console.error('Failed to validate schema:', error);
      throw error;
    }
  }

  /**
   * Close the session
   */
  async close(): Promise<void> {
    await this.session.close();
  }
}

/**
 * Schema validation result interface
 */
export interface SchemaValidationResult {
  valid: boolean;
  constraints: {
    expected: number;
    found: number;
    missing: string[];
  };
  indexes: {
    expected: number;
    found: number;
    missing: string[];
  };
}

/**
 * Initialize database schema
 */
export async function initializeSchema(): Promise<void> {
  const schemaManager = new SchemaManager();
  try {
    await schemaManager.createSchema();
  } finally {
    await schemaManager.close();
  }
}

/**
 * Validate database schema
 */
export async function validateSchema(): Promise<SchemaValidationResult> {
  const schemaManager = new SchemaManager();
  try {
    return await schemaManager.validateSchema();
  } finally {
    await schemaManager.close();
  }
}