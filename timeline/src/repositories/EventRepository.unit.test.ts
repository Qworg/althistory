import { describe, it, expect } from 'vitest';
import { EventRepository, AdvancedEventRepository } from './EventRepository';
// Type-only exports are not part of the runtime module namespace, so the interface
// checks below import them with `import type` rather than through a dynamic import.
import type { EventQueryOptions, EventSearchFilters } from './EventRepository';

describe('EventRepository Unit Tests', () => {
  describe('Class Structure', () => {
    it('should have all required methods', () => {
      expect(EventRepository.prototype.create).toBeDefined();
      expect(EventRepository.prototype.findById).toBeDefined();
      expect(EventRepository.prototype.findAll).toBeDefined();
      expect(EventRepository.prototype.findByTimeRange).toBeDefined();
      expect(EventRepository.prototype.findByActor).toBeDefined();
      expect(EventRepository.prototype.findByTarget).toBeDefined();
      expect(EventRepository.prototype.findByActorAndTimeRange).toBeDefined();
      expect(EventRepository.prototype.update).toBeDefined();
      expect(EventRepository.prototype.delete).toBeDefined();
      expect(EventRepository.prototype.count).toBeDefined();
      expect(EventRepository.prototype.countByActor).toBeDefined();
      expect(EventRepository.prototype.countByTimeRange).toBeDefined();
      expect(EventRepository.prototype.exists).toBeDefined();
      expect(EventRepository.prototype.close).toBeDefined();
    });

    it('should have AdvancedEventRepository with search method', () => {
      expect(AdvancedEventRepository.prototype.search).toBeDefined();

      // Should inherit from EventRepository
      expect(AdvancedEventRepository.prototype.create).toBeDefined();
      expect(AdvancedEventRepository.prototype.findById).toBeDefined();
    });
  });

  describe('findMatching', () => {
    it('orders events with the same moment by id, so pages neither repeat nor skip one (#77)', async () => {
      const sent: string[] = [];
      const session = {
        run: async (query: string) => {
          sent.push(query);
          return { records: [] };
        },
        close: async () => undefined,
      };
      const databaseManager = { getNeo4jSession: () => session } as unknown as ConstructorParameters<
        typeof EventRepository
      >[0];
      await new EventRepository(databaseManager, undefined, undefined, { graphId: 'g' }).findMatching(
        { actors: ['A'] },
        10,
        20
      );
      expect(sent[0]).toMatch(/ORDER BY e\.timestamp ASC, e\.id ASC\s+SKIP \$offset LIMIT \$limit/);
    });
  });

  describe('periodCounts in Neo4j', () => {
    /** A session that answers the ends, then the rows of periods; and what it was sent. */
    const answering = (first: string, last: string, rows: Array<[number, number]>) => {
      const sent: Array<{ query: string; parameters: Record<string, unknown> }> = [];
      const record = (fields: Record<string, unknown>) => ({
        get: (key: string) => fields[key],
        has: (key: string) => key in fields,
      });
      const session = {
        run: async (query: string, parameters: Record<string, unknown>) => {
          sent.push({ query, parameters });
          return {
            records:
              sent.length === 1
                ? [record({ first, last })]
                : rows.map(([period, events]) => record({ period, events })),
          };
        },
        close: async () => undefined,
      };
      const manager = { getNeo4jSession: () => session } as unknown as ConstructorParameters<typeof EventRepository>[0];
      return { sent, repository: new EventRepository(manager, undefined, undefined, { graphId: 'g' }) };
    };

    it('counts by whole milliseconds from the first event, in the graph alone (#171)', async () => {
      const { sent, repository } = answering('1900-01-01T00:00:00.000Z', '1900-01-01T00:00:01.000Z', [
        [-1, 1],
        [0, 2],
        [3, 4],
        [9, 1],
      ]);
      const { total, periods } = await repository.periodCounts({ text: 'x' }, 4);
      for (const { query, parameters } of sent) {
        expect(query).toContain('USING INDEX SEEK e:Event(graphId, timestamp)');
        expect(parameters).toMatchObject({ graphId: 'g', text: 'x' });
      }
      expect(String(sent[1]!.parameters.width)).toBe('251');
      // What was written between the two reads counts at the nearer end.
      expect([total, periods.map((p) => [p.start.toISOString().slice(17, 23), p.count])]).toEqual([
        8,
        [
          ['00.000', 3],
          ['00.753', 5],
        ],
      ]);
    });

    it('measures in floats a span whose milliseconds overflow 64 bits (#171)', async () => {
      const { sent, repository } = answering('-280000000-01-01T00:00:00.000Z', '+280000000-01-01T00:00:00.000Z', []);
      await repository.periodCounts({}, 4);
      expect(sent[1]!.query).toContain('toFloat(e.timestamp.epochMillis) - toFloat($first)');
    });
  });

  describe('Interface Definitions', () => {
    it('should have proper query options interface', () => {
      // Test that the interface can be used
      const options: EventQueryOptions = {};
      expect(options).toBeDefined();
    });

    it('should have proper search filters interface', () => {
      // Test that the interface can be used
      const filters: EventSearchFilters = {};
      expect(filters).toBeDefined();
    });
  });
});
