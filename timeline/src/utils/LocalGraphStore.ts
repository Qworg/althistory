import { beginCommit } from './requestBudget';
import { cypherCode, isWriteQuery } from './cypherWrites';
import { inDateRange, isoOfAxisTime, toAxisTime } from '@althistory/calendar';
import * as fs from 'fs/promises';
import * as path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { loadConfig } from './config';
import { writeFileAtomically } from './atomicWrite';

/**
 * A value the local store persists in a property bag or receives as a Cypher
 * parameter.
 *
 * The store round-trips the whole graph through JSON, so this union describes
 * exactly what survives a save/load cycle: scalars, `Date` (serialised as an ISO
 * string on write), and nested arrays/objects built from the same values.
 */
export type GraphPropertyValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Date
  | GraphPropertyValue[]
  | { [key: string]: GraphPropertyValue };

/**
 * Property bag attached to a node or a relationship
 */
export type GraphProperties = Record<string, GraphPropertyValue>;

/**
 * Named parameter values bound to a Cypher query
 */
export type GraphParameters = GraphProperties;

/**
 * Local graph node representation
 */
export interface GraphNode {
  id: string;
  labels: string[];
  properties: GraphProperties;
}

/**
 * Local graph relationship representation
 */
export interface GraphRelationship {
  id: string;
  type: string;
  startNodeId: string;
  endNodeId: string;
  properties: GraphProperties;
}

/**
 * Local graph store data structure
 */
export interface GraphData {
  nodes: Map<string, GraphNode>;
  relationships: Map<string, GraphRelationship>;
  nodesByLabel: Map<string, Set<string>>;
  relationshipsByType: Map<string, Set<string>>;
  backups: GraphBackup[];
}

/**
 * Graph backup representation
 */
export interface GraphBackup {
  timestamp: Date;
  filename: string;
  size: number;
}

/**
 * A value a query record can hold: a whole node, a whole relationship, or one
 * of the scalar/nested property values above.
 */
export type LocalRecordValue = GraphNode | GraphRelationship | GraphPropertyValue;

/**
 * Query result similar to Neo4j Record
 */
export interface LocalQueryRecord {
  keys: string[];
  get(key: string): LocalRecordValue | undefined;
  get(index: number): LocalRecordValue | undefined;
  has(key: string): boolean;
  values: LocalRecordValue[];
}

/**
 * Query result similar to Neo4j Result
 */
export interface LocalQueryResult {
  records: LocalQueryRecord[];
  summary: {
    query: string;
    parameters: GraphParameters;
    counters: {
      nodesCreated: number;
      relationshipsCreated: number;
      nodesDeleted: number;
      relationshipsDeleted: number;
      propertiesSet: number;
    };
  };
}

/**
 * A create that names an id another node of the store already has (#58).
 *
 * Every label shares one node map here, so an arc cannot take an event's id
 * either. It carries the code Neo4j gives a uniqueness violation, so the
 * repositories refuse it as they refuse Neo4j's, and the label of the node
 * that holds the id, so the refusal can say which kind of thing that is.
 */
export class DuplicateNodeIdError extends Error {
  readonly code = 'Neo.ClientError.Schema.ConstraintValidationFailed';
  constructor(
    public readonly id: string,
    /** The label of the node that already has the id. */
    public readonly existingLabel: string | undefined
  ) {
    super(`A node with the id "${id}" already exists${existingLabel ? ` (${existingLabel})` : ''}`);
    this.name = 'DuplicateNodeIdError';
  }
}

/**
 * Basic Cypher query parser for local execution
 */
/** An ISO 8601 timestamp as the stores hold one: a four-digit year, or an expanded signed one. */
const ISO_TIMESTAMP = /^(?:[+-]\d{6,9}|\d{4})-\d{2}-\d{2}T/;

/**
 * Queries reach the local store as they reach Neo4j. A moment beyond a Date's
 * range is sent there as `datetime({epochMillis: $p})` (utils/temporal.ts);
 * here it is the ISO text the store keeps, so the form is turned back into
 * `datetime($p__iso)` with the text.
 */
export function readEpochMillis(
  query: string,
  parameters: GraphParameters
): { query: string; parameters: GraphParameters } {
  if (!query.includes('epochMillis')) return { query, parameters };
  const read: GraphParameters = { ...parameters };
  const text = query.replace(/datetime\(\{\s*epochMillis:\s*\$(\w+)\s*\}\)/g, (_whole, name: string) => {
    const iso = isoOfAxisTime(BigInt(String(parameters[name])));
    read[name + '__iso'] = iso;
    return 'datetime($' + name + '__iso)';
  });
  return { query: text, parameters: read };
}

/**
 * A relationship pattern with a length, read from the query with its strings,
 * quoted names and comments blanked (`cypherCode`): a `*` straight after the
 * variable and type list of a `-[` that follows a node (`(a)-[:CAUSES*1..3]->`,
 * `(a)<-[r:A|:B*]-`, `` (a)-[:`MY TYPE`* {w: {x: 1}} WHERE r.w > 0]-> ``),
 * or a quantified relationship (`(a)-[:R]->{1,3}`, `-[:R]->+`). A `*` in a
 * list, a string or a property map is not one.
 */
const VARIABLE_LENGTH_RELATIONSHIP =
  /\)\s*<?-\s*\[[\w\s:|&!%]*\*|\]\s*->?\s*(?:\{\s*\d*\s*(?:,\s*\d*\s*)?\}|\+|\*)\s*\(/;

export class CypherQueryParser {
  /**
   * Parse and execute a simple Cypher query
   */
  static execute(query: string, parameters: GraphParameters, graphData: GraphData): LocalQueryResult {
    const trimmedQuery = query.trim();

    // A variable-length relationship (`-[:CAUSES*1..3]->`) is a pattern this
    // interpreter has never understood. It used to fall through to the
    // single-node matcher and answer with no rows, so a causal chain or cycle
    // query reported success with nothing in it (#79). Refuse it instead: the
    // next caller that needs one fails loudly and walks the store itself.
    // Only a relationship's length counts (see `VARIABLE_LENGTH_RELATIONSHIP`).
    if (VARIABLE_LENGTH_RELATIONSHIP.test(cypherCode(trimmedQuery))) {
      throw new Error(`Unsupported query pattern (variable-length relationship): ${query}`);
    }

    // Handle CREATE queries
    if (trimmedQuery.startsWith('CREATE')) {
      return this.executeCreate(trimmedQuery, parameters, graphData);
    }

    // Handle DELETE queries (must check before MATCH since pattern is MATCH...DELETE)
    if (trimmedQuery.includes('DELETE') || trimmedQuery.includes('DETACH DELETE')) {
      return this.executeDelete(trimmedQuery, parameters, graphData);
    }

    // Handle SET queries (UPDATE)
    if (trimmedQuery.includes('SET')) {
      return this.executeSet(trimmedQuery, parameters, graphData);
    }

    // Handle CREATE queries that contain MATCH (e.g., MATCH ... CREATE ...)
    if (trimmedQuery.includes('CREATE')) {
      const matchCreateResult = this.executeMatchCreate(trimmedQuery, parameters, graphData);
      if (matchCreateResult) {
        return matchCreateResult;
      }
    }

    // Handle MATCH queries
    if (trimmedQuery.startsWith('MATCH')) {
      return this.executeMatch(trimmedQuery, parameters, graphData);
    }

    throw new Error(`Unsupported query type: ${query}`);
  }

  private static executeCreate(query: string, parameters: GraphParameters, graphData: GraphData): LocalQueryResult {
    const counters = {
      nodesCreated: 0,
      relationshipsCreated: 0,
      nodesDeleted: 0,
      relationshipsDeleted: 0,
      propertiesSet: 0,
    };
    const records: LocalQueryRecord[] = [];

    // Parse CREATE node pattern: CREATE (n:Label { props })
    const nodePattern = /CREATE\s*\((\w+):(\w+)\s*\{([^}]+)\}\)/i;
    const nodeMatch = query.match(nodePattern);

    if (nodeMatch) {
      const [, variable, label, propsStr] = nodeMatch;
      const props = this.parseProperties(propsStr, parameters);

      const node: GraphNode = {
        // Only a string id can address a node; anything else falls back to a
        // generated id, as a non-string id could never be looked up again.
        id: typeof props.id === 'string' ? props.id : this.generateId(),
        labels: [label],
        properties: props,
      };

      // A create never takes the place of a node that is there (#58): that
      // replaced it silently, links and all, under any label.
      const existing = graphData.nodes.get(node.id);
      if (existing) throw new DuplicateNodeIdError(node.id, existing.labels[0]);

      graphData.nodes.set(node.id, node);

      if (!graphData.nodesByLabel.has(label)) {
        graphData.nodesByLabel.set(label, new Set());
      }
      graphData.nodesByLabel.get(label)!.add(node.id);

      counters.nodesCreated = 1;
      counters.propertiesSet = Object.keys(props).length;

      // Create return record if RETURN clause exists
      if (query.includes('RETURN')) {
        const record = this.createRecord([variable], [node]);
        records.push(record);
      }
    }

    // Parse CREATE relationship pattern: CREATE (a)-[:TYPE { props }]->(b)
    const relPattern = /CREATE\s*\((\w+)\)-\[:(\w+)(?:\s*\{([^}]+)\})?\]->\((\w+)\)/i;
    const relMatch = query.match(relPattern);

    if (relMatch) {
      const [, startVar, type, propsStr, endVar] = relMatch;
      const props = propsStr ? this.parseProperties(propsStr, parameters) : {};

      // For relationship creation, we need to find the nodes first
      // This is a simplified implementation
      const startId = parameters[`${startVar}_id`];
      const endId = parameters[`${endVar}_id`];
      const relationship: GraphRelationship = {
        id: this.generateId(),
        type,
        startNodeId: typeof startId === 'string' ? startId : startVar,
        endNodeId: typeof endId === 'string' ? endId : endVar,
        properties: props,
      };

      graphData.relationships.set(relationship.id, relationship);

      if (!graphData.relationshipsByType.has(type)) {
        graphData.relationshipsByType.set(type, new Set());
      }
      graphData.relationshipsByType.get(type)!.add(relationship.id);

      counters.relationshipsCreated = 1;
      counters.propertiesSet += Object.keys(props).length;
    }

    return {
      records,
      summary: {
        query,
        parameters,
        counters,
      },
    };
  }

  private static executeMatch(query: string, parameters: GraphParameters, graphData: GraphData): LocalQueryResult {
    const records: LocalQueryRecord[] = [];
    const counters = {
      nodesCreated: 0,
      relationshipsCreated: 0,
      nodesDeleted: 0,
      relationshipsDeleted: 0,
      propertiesSet: 0,
    };

    // Remove single-line comments (// ...) before normalizing
    const queryWithoutComments = query.replace(/\/\/[^\n]*/g, '');

    // Normalize query: replace newlines and multiple spaces with single space
    const normalizedQuery = queryWithoutComments.replace(/\s+/g, ' ').trim();

    // Two correlated patterns (MATCH (a:Label { .. }) MATCH (b:Label) WHERE
    // b.x >= a.x ...) are handled separately; they do not fit the single-pattern
    // regexes below.
    const correlatedResult = this.executeCorrelatedMatch(normalizedQuery, parameters, graphData);
    if (correlatedResult) {
      return correlatedResult;
    }

    const relMatchResult = this.executeRelationshipMatch(normalizedQuery, parameters, graphData);
    if (relMatchResult) {
      return relMatchResult;
    }

    // Parse MATCH patterns - supports:
    // 1. MATCH (n:Label) WHERE conditions RETURN fields ORDER BY ... SKIP ... LIMIT ...
    // 2. MATCH (n:Label { props }) RETURN fields ORDER BY ... SKIP ... LIMIT ...
    // Updated patterns to capture full RETURN clause including aliases
    const matchWithPropsPattern =
      /MATCH\s*\((\w+):(\w+)\s*\{([^}]+)\}\)\s*RETURN\s+(.+?)(?:\s+ORDER\s+BY|\s+SKIP|\s+LIMIT|$)/i;
    const matchWithWherePattern =
      /MATCH\s*\((\w+):(\w+)\)(?:\s*WHERE\s+(.+?))?\s*RETURN\s+(.+?)(?:\s+ORDER\s+BY|\s+SKIP|\s+LIMIT|$)/i;

    let match = normalizedQuery.match(matchWithPropsPattern);
    let usePropsFilter = false;

    if (match) {
      usePropsFilter = true;
    } else {
      match = normalizedQuery.match(matchWithWherePattern);
    }

    if (match) {
      const [, variable, label, filterClause, returnClause] = match;

      // Get nodes with matching label
      const nodeIds = graphData.nodesByLabel.get(label) || new Set();
      let matchingNodes: GraphNode[] = [];

      for (const nodeId of nodeIds) {
        const node = graphData.nodes.get(nodeId);
        if (node) {
          // Apply filtering based on pattern type
          if (usePropsFilter) {
            // MATCH (n:Label { props }) - use property matching
            const props = this.parseProperties(filterClause, parameters);
            if (this.nodeMatchesProperties(node, props)) {
              matchingNodes.push(node);
            }
          } else {
            // MATCH (n:Label) WHERE condition - use WHERE clause
            if (!filterClause || this.evaluateWhereClause(filterClause, node.properties, parameters)) {
              matchingNodes.push(node);
            }
          }
        }
      }

      // Apply ORDER BY if present
      const orderByMatch = normalizedQuery.match(/ORDER\s+BY\s+(\w+)\.(\w+)(?:\s+(ASC|DESC))?/i);
      if (orderByMatch) {
        const [, , orderProperty, direction] = orderByMatch;
        const isDesc = direction?.toUpperCase() === 'DESC';
        matchingNodes.sort((a, b) => {
          const aVal = a.properties[orderProperty];
          const bVal = b.properties[orderProperty];
          if (aVal === bVal) {
            return 0;
          }
          // compareOrder returns null for values that are not ordered against
          // each other (NaN), which sorts as "equal" just as `<`/`>` did.
          const order = this.compareOrder(aVal, bVal);
          if (order === null || order === 0) {
            return 0;
          }
          return isDesc ? -order : order;
        });
      }

      // Apply SKIP if present (handle both literal and parameterized)
      const skipMatch = normalizedQuery.match(/SKIP\s+(\$?\w+)/i);
      if (skipMatch) {
        const skipValue = skipMatch[1];
        const skip = skipValue.startsWith('$')
          ? this.toIntegerParameter(parameters[skipValue.substring(1)])
          : parseInt(skipValue);
        if (!isNaN(skip) && skip > 0) {
          matchingNodes = matchingNodes.slice(skip);
        }
      }

      // Apply LIMIT if present (handle both literal and parameterized)
      const limitMatch = normalizedQuery.match(/LIMIT\s+(\$?\w+)/i);
      if (limitMatch) {
        const limitValue = limitMatch[1];
        const limit = limitValue.startsWith('$')
          ? this.toIntegerParameter(parameters[limitValue.substring(1)])
          : parseInt(limitValue);
        if (!isNaN(limit) && limit > 0) {
          matchingNodes = matchingNodes.slice(0, limit);
        }
      }

      // Create records based on RETURN clause
      if (returnClause) {
        // Check for count() function in return clause
        const countMatch = normalizedQuery.match(/RETURN\s+count\((\w+)\)(?:\s*>\s*(\d+))?\s+as\s+(\w+)/i);
        if (countMatch) {
          const [, , comparison, alias] = countMatch;
          if (comparison !== undefined) {
            // Handle count(n) > X as alias (returns boolean)
            const comparisonValue = parseInt(comparison);
            const result = matchingNodes.length > comparisonValue;
            records.push(this.createRecord([alias], [result]));
          } else {
            // Handle count(n) as alias (returns number)
            records.push(this.createRecord([alias], [matchingNodes.length]));
          }
        } else {
          // Regular field returns - parse fields with optional aliases
          // Supports: variable, variable.property, variable.property as alias
          const returnFields = returnClause.split(',').map((f) => f.trim());

          for (const node of matchingNodes) {
            const values: LocalRecordValue[] = [];
            const keys: string[] = [];

            for (const field of returnFields) {
              // Check for "field as alias" pattern
              const aliasMatch = field.match(/^(.+?)\s+as\s+(\w+)$/i);
              let fieldName: string;
              let keyName: string;

              if (aliasMatch) {
                fieldName = aliasMatch[1].trim();
                keyName = aliasMatch[2];
              } else {
                fieldName = field;
                keyName = field;
              }

              if (fieldName === variable) {
                values.push(node);
                keys.push(keyName);
              } else if (fieldName.startsWith(`${variable}.`)) {
                const property = fieldName.substring(variable.length + 1);
                values.push(node.properties[property]);
                keys.push(keyName);
              }
            }

            records.push(this.createRecord(keys, values));
          }
        }
      }
    }

    return {
      records,
      summary: {
        query,
        parameters,
        counters,
      },
    };
  }

  /**
   * Execute `MATCH (a:Label { .. }) MATCH (b:Label) [WHERE ..] RETURN b [ORDER BY ..] [SKIP ..] [LIMIT ..]`.
   *
   * Repositories derive relations that Cypher expresses by correlating two node
   * patterns — ArcRepository.findDirectChildren and findParentArcs bound a
   * parent arc by id and then correlated every other arc against it by time
   * range and level. The single-pattern matcher below cannot express that, so
   * these queries silently produced no rows in local execution mode.
   *
   * Returns null when the query is not this shape, leaving the caller to fall
   * back to the single-pattern matcher.
   */
  private static executeCorrelatedMatch(
    query: string,
    parameters: GraphParameters,
    graphData: GraphData
  ): LocalQueryResult | null {
    const head = query.match(/^MATCH\s*\((\w+):(\w+)\s*\{([^}]+)\}\)\s*MATCH\s*\((\w+):(\w+)\)/i);
    if (!head) {
      return null;
    }

    const [, outerVar, outerLabel, propsStr, innerVar, innerLabel] = head;
    const remainder = query.slice(head[0].length);
    const returnIndex = remainder.search(/\bRETURN\b/i);
    if (returnIndex < 0) {
      return null;
    }

    const whereClause = remainder.slice(0, returnIndex).match(/\bWHERE\s+([\s\S]+)$/i);
    const returnTail = remainder
      .slice(returnIndex)
      .replace(/^\bRETURN\b/i, '')
      .trim();

    // ORDER BY / SKIP / LIMIT trail the RETURN clause; strip them off in the
    // same order the single-pattern matcher applies them (sort, then skip,
    // then limit).
    let returnClause = returnTail;
    let orderByProperty: string | undefined;
    let orderByDescending = false;
    let skip: number | undefined;
    let limit: number | undefined;

    const orderMatch = returnClause.match(/\s*ORDER\s+BY\s+\w+\.(\w+)(?:\s+(ASC|DESC))?\s*$/i);
    if (orderMatch) {
      orderByProperty = orderMatch[1];
      orderByDescending = orderMatch[2]?.toUpperCase() === 'DESC';
      returnClause = returnClause.slice(0, orderMatch.index);
    }

    const limitMatch = returnClause.match(/\s*LIMIT\s+(\$?\w+)\s*$/i);
    if (limitMatch) {
      limit = this.toIntegerParameter(
        limitMatch[1].startsWith('$') ? parameters[limitMatch[1].substring(1)] : parseInt(limitMatch[1])
      );
      returnClause = returnClause.slice(0, limitMatch.index);
    }

    const skipMatch = returnClause.match(/\s*SKIP\s+(\$?\w+)\s*$/i);
    if (skipMatch) {
      skip = this.toIntegerParameter(
        skipMatch[1].startsWith('$') ? parameters[skipMatch[1].substring(1)] : parseInt(skipMatch[1])
      );
      returnClause = returnClause.slice(0, skipMatch.index);
    }

    returnClause = returnClause.trim();
    if (!returnClause) {
      return null;
    }

    const outerNodes: GraphNode[] = [];
    for (const nodeId of graphData.nodesByLabel.get(outerLabel) || new Set<string>()) {
      const node = graphData.nodes.get(nodeId);
      if (node && this.nodeMatchesProperties(node, this.parseProperties(propsStr, parameters))) {
        outerNodes.push(node);
      }
    }

    const innerNodes: GraphNode[] = [];
    for (const nodeId of graphData.nodesByLabel.get(innerLabel) || new Set<string>()) {
      const node = graphData.nodes.get(nodeId);
      if (node) {
        innerNodes.push(node);
      }
    }

    let bindings: Map<string, GraphNode>[] = [];
    for (const outer of outerNodes) {
      for (const inner of innerNodes) {
        const scope = new Map<string, GraphNode>([
          [outerVar, outer],
          [innerVar, inner],
        ]);
        if (whereClause && !this.evaluateWhereClause(whereClause[1], inner.properties, parameters, scope)) {
          continue;
        }
        bindings.push(scope);
      }
    }

    if (orderByProperty) {
      bindings.sort((a, b) => {
        const order = this.compareOrder(
          a.get(innerVar)?.properties[orderByProperty],
          b.get(innerVar)?.properties[orderByProperty]
        );
        if (order === null || order === 0) {
          return 0;
        }
        return orderByDescending ? -order : order;
      });
    }
    if (skip !== undefined && skip > 0) {
      bindings = bindings.slice(skip);
    }
    if (limit !== undefined && limit > 0) {
      bindings = bindings.slice(0, limit);
    }

    const records: LocalQueryRecord[] = [];
    for (const scope of bindings) {
      const values: LocalRecordValue[] = [];
      const keys: string[] = [];

      for (const field of returnClause.split(',').map((f) => f.trim())) {
        const aliasMatch = field.match(/^(.+?)\s+as\s+(\w+)$/i);
        const fieldName = aliasMatch ? aliasMatch[1].trim() : field;
        const keyName = aliasMatch ? aliasMatch[2] : field;
        const [referencedVar, property] = fieldName.split('.');
        const node = scope.get(referencedVar);
        if (!node) {
          continue;
        }
        keys.push(keyName);
        values.push(property ? node.properties[property] : node);
      }

      records.push(this.createRecord(keys, values));
    }

    return {
      records,
      summary: {
        query,
        parameters,
        counters: {
          nodesCreated: 0,
          relationshipsCreated: 0,
          nodesDeleted: 0,
          relationshipsDeleted: 0,
          propertiesSet: 0,
        },
      },
    };
  }

  private static executeMatchCreate(
    query: string,
    parameters: GraphParameters,
    graphData: GraphData
  ): LocalQueryResult | null {
    const normalizedQuery = query.replace(/\s+/g, ' ').trim();
    const matchCreatePattern =
      /^MATCH\s*\((\w+):(\w+)\s*\{([^}]+)\}\)\s*,\s*\((\w+):(\w+)\s*\{([^}]+)\}\)\s*CREATE\s*\(\1\)-\[:(\w+)(?:\s*\{([^}]+)\})?\]->\(\4\)(?:\s+RETURN\s+.+)?/i;
    const match = normalizedQuery.match(matchCreatePattern);
    if (!match) {
      return null;
    }

    const [, , startLabel, startPropsStr, , endLabel, endPropsStr, relType, relPropsStr] = match;
    const startProps = this.parseProperties(startPropsStr, parameters);
    const endProps = this.parseProperties(endPropsStr, parameters);
    const relProps = relPropsStr ? this.parseProperties(relPropsStr, parameters) : {};

    let startNode: GraphNode | undefined;
    let endNode: GraphNode | undefined;

    for (const node of graphData.nodes.values()) {
      if (!startNode && node.labels.includes(startLabel) && this.nodeMatchesProperties(node, startProps)) {
        startNode = node;
      }
      if (!endNode && node.labels.includes(endLabel) && this.nodeMatchesProperties(node, endProps)) {
        endNode = node;
      }
      if (startNode && endNode) break;
    }

    const counters = {
      nodesCreated: 0,
      relationshipsCreated: 0,
      nodesDeleted: 0,
      relationshipsDeleted: 0,
      propertiesSet: 0,
    };
    const records: LocalQueryRecord[] = [];

    if (startNode && endNode) {
      const relationship: GraphRelationship = {
        id: this.generateId(),
        type: relType,
        startNodeId: startNode.id,
        endNodeId: endNode.id,
        properties: relProps,
      };

      graphData.relationships.set(relationship.id, relationship);
      if (!graphData.relationshipsByType.has(relType)) {
        graphData.relationshipsByType.set(relType, new Set());
      }
      graphData.relationshipsByType.get(relType)!.add(relationship.id);

      counters.relationshipsCreated = 1;
      counters.propertiesSet += Object.keys(relProps).length;
    }

    return {
      records,
      summary: {
        query,
        parameters,
        counters,
      },
    };
  }

  private static executeRelationshipMatch(
    query: string,
    parameters: GraphParameters,
    graphData: GraphData
  ): LocalQueryResult | null {
    const relMatchPattern =
      /^MATCH\s*\((\w+):(\w+)\)-\[(\w+):(\w+)(?:\s*\{([^}]+)\})?\]->\((\w+):(\w+)\)(?:\s+WHERE\s+(.+?))?\s+RETURN\s+(.+)$/i;
    const match = query.match(relMatchPattern);
    if (!match) {
      return null;
    }

    const [, startVar, startLabel, relVar, relType, , endVar, endLabel, whereClause, returnClause] = match;

    const relIds = graphData.relationshipsByType.get(relType) || new Set();
    const records: LocalQueryRecord[] = [];
    const returnFields = returnClause.split(',').map((f) => f.trim());

    for (const relId of relIds) {
      const rel = graphData.relationships.get(relId);
      if (!rel) continue;

      const startNode = graphData.nodes.get(rel.startNodeId);
      const endNode = graphData.nodes.get(rel.endNodeId);

      if (!startNode || !startNode.labels.includes(startLabel)) continue;
      if (!endNode || !endNode.labels.includes(endLabel)) continue;

      if (whereClause) {
        const scope = new Map<string, GraphNode>([
          [startVar, startNode],
          [endVar, endNode],
        ]);
        if (!this.evaluateWhereClause(whereClause, startNode.properties, parameters, scope)) {
          continue;
        }
      }

      const recordValues: LocalRecordValue[] = [];
      const recordKeys: string[] = [];

      for (const field of returnFields) {
        recordKeys.push(field);
        if (field === startVar) {
          recordValues.push(startNode);
        } else if (field === relVar) {
          recordValues.push(rel);
        } else if (field === endVar) {
          recordValues.push(endNode);
        } else {
          recordValues.push(null);
        }
      }

      records.push(this.createRecord(recordKeys, recordValues));
    }

    return {
      records,
      summary: {
        query,
        parameters,
        counters: {
          nodesCreated: 0,
          relationshipsCreated: 0,
          nodesDeleted: 0,
          relationshipsDeleted: 0,
          propertiesSet: 0,
        },
      },
    };
  }

  private static executeSet(query: string, parameters: GraphParameters, graphData: GraphData): LocalQueryResult {
    const counters = {
      nodesCreated: 0,
      relationshipsCreated: 0,
      nodesDeleted: 0,
      relationshipsDeleted: 0,
      propertiesSet: 0,
    };
    const records: LocalQueryRecord[] = [];

    // Normalize query
    const normalizedQuery = query.replace(/\s+/g, ' ').trim();

    // Parse MATCH (n:Label {id: $id}) SET ... RETURN n pattern
    const matchSetPattern = /MATCH\s*\((\w+):(\w+)\s*\{([^}]+)\}\)\s*SET\s+(.+?)\s*RETURN\s+(\w+)/i;
    const match = normalizedQuery.match(matchSetPattern);

    if (match) {
      const [, variable, label, matchPropsStr, setClause, returnVar] = match;
      const matchProps = this.parseProperties(matchPropsStr, parameters);

      // Find the matching node
      const nodeIds = graphData.nodesByLabel.get(label) || new Set();
      let targetNode: GraphNode | null = null;

      for (const nodeId of nodeIds) {
        const node = graphData.nodes.get(nodeId);
        if (node && this.nodeMatchesProperties(node, matchProps)) {
          targetNode = node;
          break;
        }
      }

      if (targetNode) {
        // Parse SET assignments: n.prop1 = $val1, n.prop2 = $val2, ...
        const assignments = setClause.split(',').map((s) => s.trim());

        for (const assignment of assignments) {
          // Match: variable.property = value
          const assignMatch = assignment.match(/(\w+)\.(\w+)\s*=\s*(.+)/);
          if (assignMatch) {
            const [, , property, rawValue] = assignMatch;
            let value: GraphPropertyValue;

            // Parse the value
            if (rawValue.startsWith('datetime($')) {
              const paramMatch = rawValue.match(/datetime\(\$(\w+)\)/);
              if (paramMatch) {
                value = parameters[paramMatch[1]];
              }
            } else if (rawValue.startsWith('$')) {
              const paramName = rawValue.substring(1);
              value = parameters[paramName];
            } else if (rawValue === 'null') {
              value = null;
            } else if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
              value = rawValue.slice(1, -1);
            } else if (!isNaN(Number(rawValue))) {
              value = Number(rawValue);
            } else {
              value = rawValue;
            }

            targetNode.properties[property] = value;
            counters.propertiesSet++;
          }
        }

        // Update the node in graphData
        graphData.nodes.set(targetNode.id, targetNode);

        // Create return record
        if (returnVar === variable) {
          records.push(this.createRecord([variable], [targetNode]));
        }
      }
    }

    return {
      records,
      summary: {
        query,
        parameters,
        counters,
      },
    };
  }

  private static executeDelete(query: string, parameters: GraphParameters, graphData: GraphData): LocalQueryResult {
    const counters = {
      nodesCreated: 0,
      relationshipsCreated: 0,
      nodesDeleted: 0,
      relationshipsDeleted: 0,
      propertiesSet: 0,
    };

    // Normalize query: replace newlines and multiple spaces with single space
    const normalizedQuery = query.replace(/\s+/g, ' ').trim();

    // Parse MATCH...DELETE pattern
    const deletePattern = /MATCH\s*\((\w+):(\w+)\s*\{([^}]+)\}\)\s*(?:DETACH\s+)?DELETE\s+\1/i;
    const match = normalizedQuery.match(deletePattern);

    if (match) {
      const [, , label, propsStr] = match;
      const props = this.parseProperties(propsStr, parameters);

      // Find matching nodes
      const nodeIds = graphData.nodesByLabel.get(label) || new Set();
      const nodesToDelete: string[] = [];

      for (const nodeId of nodeIds) {
        const node = graphData.nodes.get(nodeId);
        if (node && this.nodeMatchesProperties(node, props)) {
          nodesToDelete.push(nodeId);
        }
      }

      // Delete nodes and their relationships
      for (const nodeId of nodesToDelete) {
        // Delete relationships first (DETACH DELETE behavior)
        const relationshipsToDelete: string[] = [];
        for (const [relId, rel] of graphData.relationships) {
          if (rel.startNodeId === nodeId || rel.endNodeId === nodeId) {
            relationshipsToDelete.push(relId);
          }
        }

        for (const relId of relationshipsToDelete) {
          const rel = graphData.relationships.get(relId)!;
          graphData.relationships.delete(relId);
          graphData.relationshipsByType.get(rel.type)?.delete(relId);
          counters.relationshipsDeleted++;
        }

        // Delete the node
        const node = graphData.nodes.get(nodeId)!;
        graphData.nodes.delete(nodeId);
        for (const label of node.labels) {
          graphData.nodesByLabel.get(label)?.delete(nodeId);
        }
        counters.nodesDeleted++;
      }
    }

    // Check if query returns count
    const countReturnMatch = normalizedQuery.match(/RETURN\s+count\(\w+\)\s+as\s+(\w+)/i);
    const records: LocalQueryRecord[] = [];
    if (countReturnMatch) {
      const alias = countReturnMatch[1];
      records.push(this.createRecord([alias], [counters.nodesDeleted]));
    }

    return {
      records,
      summary: {
        query,
        parameters,
        counters,
      },
    };
  }

  private static parseProperties(propsStr: string, parameters: GraphParameters): GraphProperties {
    const props: GraphProperties = {};

    // Simple property parsing: key: $param, key: value, or key: function($param)
    // Matches: $param, 'string', "string", numbers, true/false, datetime($param), etc.
    const propertyPattern = /(\w+):\s*(\$\w+|'[^']*'|"[^"]*"|\d+|true|false|datetime\(\$\w+\)|\{[^}]*\})/g;
    let match;

    while ((match = propertyPattern.exec(propsStr)) !== null) {
      const [, key, value] = match;

      if (value.startsWith('$')) {
        const paramName = value.substring(1);
        props[key] = parameters[paramName];
      } else if (value.startsWith('datetime($')) {
        // Handle Neo4j datetime function: datetime($param) -> extract param value
        const paramMatch = value.match(/datetime\(\$(\w+)\)/);
        if (paramMatch) {
          const paramName = paramMatch[1];
          props[key] = parameters[paramName]; // Store the ISO string directly
        }
      } else if (value.startsWith('"') || value.startsWith("'")) {
        props[key] = value.slice(1, -1);
      } else if (value === 'true' || value === 'false') {
        props[key] = value === 'true';
      } else if (value.startsWith('{')) {
        // Handle object/map values like metadata: $metadata
        // This is a simplification - in practice, this might be a JSON object
        try {
          const parsed: GraphPropertyValue = JSON.parse(value);
          props[key] = parsed;
        } catch {
          props[key] = {};
        }
      } else if (!isNaN(Number(value))) {
        props[key] = Number(value);
      } else {
        props[key] = value;
      }
    }

    return props;
  }

  /**
   * Evaluate a WHERE clause for a single node.
   *
   * `scope` carries the other variables bound by a correlated query
   * (`MATCH (a:Arc {id: $id}) MATCH (b:Arc) WHERE b.x >= a.x`), so that
   * conditions can compare two variables. It is empty for single-pattern
   * queries, where every reference resolves against `properties`.
   */
  private static evaluateWhereClause(
    whereClause: string,
    properties: GraphProperties,
    parameters: GraphParameters,
    scope: Map<string, GraphNode> = new Map()
  ): boolean {
    // Enhanced WHERE clause evaluation supporting complex conditions
    // Supports: AND, OR, NOT, comparison operators, datetime() functions

    // Handle OR conditions by splitting and evaluating each branch
    // Note: This is a simplified implementation that handles common patterns
    const orParts = this.splitByTopLevelOr(whereClause);
    if (orParts.length > 1) {
      return orParts.some((part) => this.evaluateWhereClause(part.trim(), properties, parameters, scope));
    }

    // Handle AND conditions
    const andParts = this.splitByTopLevelAnd(whereClause);

    for (const part of andParts) {
      const trimmedPart = part.trim();

      // Skip empty parts
      if (!trimmedPart) continue;

      // Handle NOT conditions: NOT (condition)
      const notMatch = trimmedPart.match(/^NOT\s*\((.+)\)$/i);
      if (notMatch) {
        if (this.evaluateWhereClause(notMatch[1], properties, parameters, scope)) {
          return false;
        }
        continue;
      }

      // Handle parenthesized conditions
      if (trimmedPart.startsWith('(') && trimmedPart.endsWith(')')) {
        if (!this.evaluateWhereClause(trimmedPart.slice(1, -1), properties, parameters, scope)) {
          return false;
        }
        continue;
      }

      // Membership: `<variable>.<property> IN $list` (the list filters of
      // `GET /api/events`, and a read by ids). Cypher's `IN`: the property
      // equals one of the list's values.
      const inMatch = trimmedPart.match(/^(\w+)\.(\w+)\s+IN\s+\$(\w+)$/i);
      if (inMatch) {
        const [, variable, property, paramName] = inMatch;
        const list = parameters[paramName];
        const value = scope.get(variable)?.properties[property] ?? properties[property];
        if (!Array.isArray(list) || !list.some((item) => item === value)) {
          return false;
        }
        continue;
      }

      // Text search: `toLower(<variable>.<property>) CONTAINS $text`. As in
      // Cypher, the parameter is compared as given (the caller lowers it), and
      // a property that is not text contains nothing.
      const containsMatch = trimmedPart.match(/^toLower\((\w+)\.(\w+)\)\s+CONTAINS\s+\$(\w+)$/i);
      if (containsMatch) {
        const [, variable, property, paramName] = containsMatch;
        const needle = parameters[paramName];
        const value = scope.get(variable)?.properties[property] ?? properties[property];
        if (typeof value !== 'string' || typeof needle !== 'string' || !value.toLowerCase().includes(needle)) {
          return false;
        }
        continue;
      }

      // Handle comparison: <variable>.<property> op <value>
      // Supports: =, !=, <>, <, >, <=, >=
      // Value can be: $param, datetime($param), 'string', "string", number, or
      // another variable's property (optionally offset, e.g. `parent.level + 1`)
      const comparisonMatch = trimmedPart.match(/(\w+)\.(\w+)\s*(<>|!=|<=|>=|[=<>])\s*(.+)/);
      if (comparisonMatch) {
        const [, variable, property, operator, rawValue] = comparisonMatch;

        const compareValue = this.parseOperand(rawValue.trim(), parameters, scope);
        const propertyValue = this.normalizePropertyValue(
          scope.get(variable)?.properties[property] ?? properties[property]
        );

        if (!this.compareValues(propertyValue, operator, compareValue)) {
          return false;
        }
        continue;
      }

      // Handle datetime comparison: datetime($param) op n.property
      const datetimeFirstMatch = trimmedPart.match(/datetime\(\$(\w+)\)\s*(<>|!=|<=|>=|[=<>])\s*(\w+)\.(\w+)/);
      if (datetimeFirstMatch) {
        const [, paramName, operator, variable, property] = datetimeFirstMatch;
        const compareValue = this.normalizePropertyValue(parameters[paramName]);
        const propertyValue = this.normalizePropertyValue(
          scope.get(variable)?.properties[property] ?? properties[property]
        );

        if (!this.compareValues(compareValue, operator, propertyValue)) {
          return false;
        }
        continue;
      }
    }

    return true;
  }

  /**
   * Resolve the right-hand side of a WHERE comparison. `$param`, literals and
   * `datetime($param)` come from `parameters`; `other.prop` and
   * `other.prop + n` resolve through the query scope.
   */
  private static parseOperand(
    rawValue: string,
    parameters: GraphParameters,
    scope: Map<string, GraphNode>
  ): GraphPropertyValue {
    const arithmeticMatch = rawValue.match(/^(\w+)\.(\w+)\s*([+-])\s*(\d+(?:\.\d+)?)$/);
    if (arithmeticMatch) {
      const [, variable, property, operator, amount] = arithmeticMatch;
      const bound = scope.get(variable);
      if (bound) {
        const base = Number(this.normalizePropertyValue(bound.properties[property]));
        const offset = Number(amount);
        return operator === '+' ? base + offset : base - offset;
      }
    }

    const referenceMatch = rawValue.match(/^(\w+)\.(\w+)$/);
    if (referenceMatch) {
      const bound = scope.get(referenceMatch[1]);
      if (bound) {
        // Normalize so a stored date string compares against another the same
        // way it does against a `datetime($param)` operand.
        return this.normalizePropertyValue(bound.properties[referenceMatch[2]]);
      }
    }

    return this.parseComparisonValue(rawValue, parameters);
  }

  private static splitByTopLevelOr(clause: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';

    for (let i = 0; i < clause.length; i++) {
      const char = clause[i];
      if (char === '(') depth++;
      else if (char === ')') depth--;

      if (depth === 0 && clause.substring(i, i + 4).toUpperCase() === ' OR ') {
        parts.push(current);
        current = '';
        i += 3; // Skip " OR "
      } else {
        current += char;
      }
    }

    if (current.trim()) {
      parts.push(current);
    }

    return parts.length > 0 ? parts : [clause];
  }

  private static splitByTopLevelAnd(clause: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';

    for (let i = 0; i < clause.length; i++) {
      const char = clause[i];
      if (char === '(') depth++;
      else if (char === ')') depth--;

      if (depth === 0 && clause.substring(i, i + 5).toUpperCase() === ' AND ') {
        parts.push(current);
        current = '';
        i += 4; // Skip " AND "
      } else {
        current += char;
      }
    }

    if (current.trim()) {
      parts.push(current);
    }

    return parts.length > 0 ? parts : [clause];
  }

  private static parseComparisonValue(rawValue: string, parameters: GraphParameters): GraphPropertyValue {
    // Handle datetime($param)
    const datetimeMatch = rawValue.match(/^datetime\(\$(\w+)\)$/);
    if (datetimeMatch) {
      return this.normalizePropertyValue(parameters[datetimeMatch[1]]);
    }

    // Handle $param
    if (rawValue.startsWith('$')) {
      return parameters[rawValue.substring(1)];
    }

    // Handle strings
    if ((rawValue.startsWith('"') && rawValue.endsWith('"')) || (rawValue.startsWith("'") && rawValue.endsWith("'"))) {
      return rawValue.slice(1, -1);
    }

    // Handle numbers
    if (!isNaN(Number(rawValue))) {
      return Number(rawValue);
    }

    return rawValue;
  }

  /**
   * A moment as a number of milliseconds to compare, or, beyond a Date's range
   * (where a double no longer tells two moments a second apart), as the exact
   * bigint. JavaScript orders a number against a bigint exactly.
   */
  private static momentValue(time: bigint | null): GraphPropertyValue {
    if (time === null) return Number.NaN;
    return inDateRange(time) ? Number(time) : (time as unknown as GraphPropertyValue);
  }

  private static normalizePropertyValue(value: GraphPropertyValue): GraphPropertyValue {
    // Convert date strings to moments for comparison
    if (typeof value === 'string') {
      // An ISO timestamp, its year four digits or expanded ("+300000-…")
      if (ISO_TIMESTAMP.test(value)) {
        return this.momentValue(toAxisTime(value));
      }
    }
    if (value instanceof Date) {
      return this.momentValue(toAxisTime(value));
    }
    return value;
  }

  /**
   * Three-way comparison used for ordering, mirroring the JavaScript relational
   * semantics the query engine previously relied on: two strings compare
   * lexicographically, everything else is coerced numerically, and `null` means
   * "not comparable" (what `NaN` comparisons used to produce).
   */
  private static compareOrder(left: GraphPropertyValue, right: GraphPropertyValue): number | null {
    if (typeof left === 'string' && typeof right === 'string') {
      // Two timestamps order as moments do, not as their text: "-000100-…" is
      // before "-000043-…", and "+300000-…" is after "2000-…".
      if (ISO_TIMESTAMP.test(left) && ISO_TIMESTAMP.test(right)) {
        const a = toAxisTime(left);
        const b = toAxisTime(right);
        if (a !== null && b !== null) return a < b ? -1 : a > b ? 1 : 0;
      }
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    }
    if (typeof left === 'bigint' || typeof right === 'bigint') {
      const a = left as unknown as bigint | number;
      const b = right as unknown as bigint | number;
      if (typeof a === 'number' && Number.isNaN(a)) return null;
      if (typeof b === 'number' && Number.isNaN(b)) return null;
      return a < b ? -1 : a > b ? 1 : 0;
    }
    const leftNumber = Number(left);
    const rightNumber = Number(right);
    if (Number.isNaN(leftNumber) || Number.isNaN(rightNumber)) {
      return null;
    }
    if (leftNumber < rightNumber) return -1;
    if (leftNumber > rightNumber) return 1;
    return 0;
  }

  /**
   * Read a numeric Cypher parameter used by SKIP/LIMIT. Neo4j integers reach the
   * engine either as plain numbers/strings or as driver `Integer`-like values
   * that expose `toNumber()`; anything else is not a usable offset.
   */
  private static toIntegerParameter(value: GraphPropertyValue): number {
    if (typeof value === 'number') {
      return value;
    }
    if (typeof value === 'string') {
      return parseInt(value);
    }
    if (isIntegerLikeValue(value)) {
      return value.toNumber();
    }
    return Number.NaN;
  }

  private static compareValues(left: GraphPropertyValue, operator: string, right: GraphPropertyValue): boolean {
    switch (operator) {
      case '=':
        return left === right;
      case '!=':
      case '<>':
        return left !== right;
      case '<': {
        const order = this.compareOrder(left, right);
        return order !== null && order < 0;
      }
      case '>': {
        const order = this.compareOrder(left, right);
        return order !== null && order > 0;
      }
      case '<=': {
        const order = this.compareOrder(left, right);
        return order !== null && order <= 0;
      }
      case '>=': {
        const order = this.compareOrder(left, right);
        return order !== null && order >= 0;
      }
      default:
        return true;
    }
  }

  private static nodeMatchesProperties(node: GraphNode, targetProps: GraphProperties): boolean {
    for (const [key, value] of Object.entries(targetProps)) {
      if (node.properties[key] !== value) {
        return false;
      }
    }
    return true;
  }

  private static createRecord(keys: string[], values: LocalRecordValue[]): LocalQueryRecord {
    return {
      keys,
      values,
      get(keyOrIndex: string | number): LocalRecordValue | undefined {
        if (typeof keyOrIndex === 'string') {
          const index = keys.indexOf(keyOrIndex);
          return index >= 0 ? values[index] : undefined;
        }
        return values[keyOrIndex];
      },
      has(key: string): boolean {
        return keys.includes(key);
      },
    };
  }

  private static generateId(): string {
    return `local_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  }
}

/**
 * The stores written inside one `deferLiveStoreSaves` scope. `closed` once the
 * scope has ended: a write that still carries the scope (work it started and
 * did not wait for) is saved as any other write is.
 */
interface DeferredSaves {
  readonly stores: Set<LocalGraphStore>;
  closed: boolean;
}

const deferredSaves = new AsyncLocalStorage<DeferredSaves>();

/**
 * Run `work` with the live-store saves of its writes held back, and save every
 * store it wrote once, when it ends -- whether it succeeded or failed, since a
 * failed step leaves its earlier writes in memory all the same.
 *
 * A write normally reaches the disk before it returns (`LocalGraphStore`
 * saves after every change). A rebuild or a batch writes thousands of
 * entities, and saving the whole store after each would cost the square of its
 * size; inside this scope the store is saved once at the end instead. The
 * scope's caller is the one that answers, so it still answers only once the
 * writes are on disk. Nested scopes fold into the outermost.
 */
export async function deferLiveStoreSaves<T>(work: () => Promise<T>): Promise<T> {
  if (deferredSaves.getStore()?.closed === false) return work();
  const scope: DeferredSaves = { stores: new Set(), closed: false };
  let result: T;
  try {
    result = await deferredSaves.run(scope, work);
  } catch (error) {
    scope.closed = true;
    await flushStores(scope.stores).catch((saveError: unknown) => {
      console.error('Failed to save a live store after a failed operation:', saveError);
    });
    throw error;
  }
  scope.closed = true;
  await flushStores(scope.stores);
  return result;
}

/**
 * Save now what the enclosing `deferLiveStoreSaves` scope has written so far
 * (nothing outside a scope: there every write is already saved). For a scope
 * whose work answers a request itself: called before the answer, so the
 * answer never acknowledges a write that is not yet on disk.
 */
export async function flushDeferredLiveStoreSaves(): Promise<void> {
  const scope = deferredSaves.getStore();
  if (!scope || scope.closed) return;
  await flushStores(scope.stores);
}

async function flushStores(stores: Iterable<LocalGraphStore>): Promise<void> {
  const results = await Promise.allSettled([...stores].map((store) => store.flush()));
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * The version of the graph's version store a live store is known to hold:
 * a version number; `null` for a graph with no version yet; `-1` for a store
 * that is being (or was being) rebuilt and holds no version for certain.
 * Absent (`undefined`) for a file written before stores recorded it.
 */
export type SyncedVersion = number | null | undefined;

/**
 * Additive construction options for `LocalGraphStore`.
 *
 * `dataFile` lets a caller bind a store to one specific file (for example the
 * per-graph live store) without mutating the process-wide config object. When it
 * is omitted the store keeps the historical behaviour of deriving its path from
 * `localExecution.dataDirectory` and `localExecution.graphFile`.
 */
export interface LocalGraphStoreOptions {
  dataFile?: string;
}

/**
 * Local graph store implementation with file-based persistence
 * Provides Neo4j-compatible interface for local execution
 */
export class LocalGraphStore {
  private config = loadConfig();
  private graphData: GraphData;
  private dataFile: string;
  private backupTimer?: NodeJS.Timeout;

  /**
   * Counts every change to what `save` writes. A save records the count its
   * snapshot was taken at, so `flush` knows whether the file already holds a
   * change without writing it again.
   */
  private generation = 0;
  /** The generation the file on disk holds. */
  private savedGeneration = 0;
  /** A save queued behind the one writing, whose snapshot is not taken yet: a new caller joins it. */
  private pendingSave?: Promise<void>;
  /** The save writing now, and the generation of its snapshot. */
  private writingSave?: { generation: number; done: Promise<void> };
  /** Saves run one after another, so an older snapshot can never land after a newer one (#56). */
  private saveChain: Promise<void> = Promise.resolve();
  /** The generation the last backup was taken at; an unchanged store is not backed up again. */
  private backedUpGeneration = -1;
  /** See `SyncedVersion`. A store with no file yet holds a graph with no versions. */
  private syncedVersion: SyncedVersion = null;
  /**
   * For a file from before the record (`syncedVersion` unknown): when it was
   * last saved by a process that recorded nothing. Kept in the file until the
   * startup repair settles the store, so a write made meanwhile (by a process
   * that did not repair it) cannot make a stale file look new to that repair.
   */
  private legacySavedAt: number | undefined;
  /** Set when writes to this store are refused (see `refuseWrites`). */
  private writesRefused: Error | undefined;

  /**
   * Refuse every write to this store from now on with `error` (reads go on):
   * for a graph whose startup repair failed, whose store may be stale, so a
   * write would build on what the head no longer holds (#56).
   */
  refuseWrites(error: Error): void {
    this.writesRefused = error;
  }

  /** Take writes again (see `refuseWrites`). */
  allowWrites(): void {
    this.writesRefused = undefined;
  }

  private assertWritable(): void {
    if (this.writesRefused) throw this.writesRefused;
  }
  /** The id of the snapshot the file holds (written with it), for the synced-version sidecar. */
  private lastSaveId: string | undefined;
  /**
   * The in-flight `shutdown`, if one is running. Two owners can ask for the same
   * instance's shutdown at once — a retirement whose shutdown overlaps a revival,
   * or the shutdown drain racing the eviction pass. They share this promise
   * so redundant concurrent saves of the same instance are collapsed, which
   * makes `shutdown` idempotent for the duration of a shutdown.
   */
  private shutdownInFlight?: Promise<void>;

  constructor(options: LocalGraphStoreOptions = {}) {
    this.graphData = {
      nodes: new Map(),
      relationships: new Map(),
      nodesByLabel: new Map(),
      relationshipsByType: new Map(),
      backups: [],
    };

    this.dataFile =
      options.dataFile ?? path.join(this.config.localExecution.dataDirectory, this.config.localExecution.graphFile);
    this.setupBackupTimer();
  }

  /**
   * Absolute or config-relative path this store reads from and writes to.
   * Exposed so a scoped owner (for example `GraphContextStore`) and its tests
   * can assert which file a store is bound to.
   */
  getDataFilePath(): string {
    return this.dataFile;
  }

  /**
   * Create a new node
   */
  async createNode(labels: string[], properties: GraphProperties): Promise<GraphNode> {
    this.assertWritable();
    beginCommit();
    // Only a string id can address a node; anything else falls back to a
    // generated id, as a non-string id could never be looked up again.
    const id = typeof properties.id === 'string' ? properties.id : this.generateId();
    const existing = this.graphData.nodes.get(id);
    if (existing) throw new DuplicateNodeIdError(id, existing.labels[0]);
    const node: GraphNode = {
      id,
      labels,
      properties: { ...properties, id },
    };

    this.graphData.nodes.set(id, node);

    // Update label index
    for (const label of labels) {
      if (!this.graphData.nodesByLabel.has(label)) {
        this.graphData.nodesByLabel.set(label, new Set());
      }
      this.graphData.nodesByLabel.get(label)!.add(id);
    }

    await this.persist();
    return node;
  }

  /**
   * Get a node by ID
   */
  async getNode(id: string): Promise<GraphNode | null> {
    return this.graphData.nodes.get(id) || null;
  }

  /**
   * Update a node's properties
   */
  async updateNode(id: string, properties: GraphProperties): Promise<GraphNode | null> {
    this.assertWritable();
    beginCommit();
    const node = this.graphData.nodes.get(id);
    if (!node) {
      return null;
    }

    const updatedNode: GraphNode = {
      ...node,
      properties: { ...node.properties, ...properties },
    };

    this.graphData.nodes.set(id, updatedNode);
    await this.persist();
    return updatedNode;
  }

  /**
   * Delete a node and all its relationships
   */
  async deleteNode(id: string): Promise<boolean> {
    this.assertWritable();
    beginCommit();
    const node = this.graphData.nodes.get(id);
    if (!node) {
      return false;
    }

    // Delete all relationships connected to this node
    const relationshipsToDelete: string[] = [];
    for (const [relId, rel] of this.graphData.relationships) {
      if (rel.startNodeId === id || rel.endNodeId === id) {
        relationshipsToDelete.push(relId);
      }
    }

    for (const relId of relationshipsToDelete) {
      this.removeRelationship(relId);
    }

    // Remove from label indices
    for (const label of node.labels) {
      this.graphData.nodesByLabel.get(label)?.delete(id);
    }

    // Delete the node
    this.graphData.nodes.delete(id);
    await this.persist();
    return true;
  }

  /**
   * Create a relationship between two nodes
   */
  async createRelationship(
    startNodeId: string,
    endNodeId: string,
    type: string,
    properties: GraphProperties = {},
    /** Keep this id (restoring a stored relationship); otherwise one is generated. */
    id: string = this.generateId()
  ): Promise<GraphRelationship | null> {
    this.assertWritable();
    beginCommit();
    // Verify both nodes exist
    if (!this.graphData.nodes.has(startNodeId) || !this.graphData.nodes.has(endNodeId)) {
      return null;
    }

    const relationship: GraphRelationship = {
      id,
      type,
      startNodeId,
      endNodeId,
      properties,
    };

    this.graphData.relationships.set(id, relationship);

    // Update type index
    if (!this.graphData.relationshipsByType.has(type)) {
      this.graphData.relationshipsByType.set(type, new Set());
    }
    this.graphData.relationshipsByType.get(type)!.add(id);

    await this.persist();
    return relationship;
  }

  /**
   * Get relationships for a node
   */
  async getRelationships(nodeId: string, direction?: 'incoming' | 'outgoing' | 'both'): Promise<GraphRelationship[]> {
    const relationships: GraphRelationship[] = [];

    for (const rel of this.graphData.relationships.values()) {
      const matchesDirection =
        !direction ||
        direction === 'both' ||
        (direction === 'outgoing' && rel.startNodeId === nodeId) ||
        (direction === 'incoming' && rel.endNodeId === nodeId);

      if ((rel.startNodeId === nodeId || rel.endNodeId === nodeId) && matchesDirection) {
        relationships.push(rel);
      }
    }

    return relationships;
  }

  /**
   * Delete a relationship
   */
  async deleteRelationship(id: string): Promise<boolean> {
    this.assertWritable();
    beginCommit();
    if (!this.removeRelationship(id)) return false;
    await this.persist();
    return true;
  }

  /** Remove a relationship from memory; false when there is none with the id. */
  private removeRelationship(id: string): boolean {
    const relationship = this.graphData.relationships.get(id);
    if (!relationship) {
      return false;
    }
    this.graphData.relationships.delete(id);
    this.graphData.relationshipsByType.get(relationship.type)?.delete(id);
    return true;
  }

  /**
   * Execute a Cypher query
   */
  async executeQuery(query: string, parameters: GraphParameters = {}): Promise<LocalQueryResult> {
    // A parsed write mutates `graphData` below without going through the
    // mutators above: it is the point of no return too, whichever path wrote.
    const writes = isWriteQuery(query);
    if (writes) {
      this.assertWritable();
      beginCommit();
    }
    let result: LocalQueryResult;
    try {
      const read = readEpochMillis(query, parameters);
      result = CypherQueryParser.execute(read.query, read.parameters, this.graphData);
    } catch (error) {
      // A refused id passes through as itself: the repositories turn it into a 400.
      if (error instanceof DuplicateNodeIdError) throw error;
      throw new Error(`Query execution failed: ${error}`);
    }
    if (writes) await this.persist();
    return result;
  }

  /**
   * Get nodes by label
   */
  async getNodesByLabel(label: string): Promise<GraphNode[]> {
    const nodeIds = this.graphData.nodesByLabel.get(label) || new Set();
    const nodes: GraphNode[] = [];

    for (const nodeId of nodeIds) {
      const node = this.graphData.nodes.get(nodeId);
      if (node) {
        nodes.push(node);
      }
    }

    return nodes;
  }

  /**
   * Get relationships by type
   */
  async getRelationshipsByType(type: string): Promise<GraphRelationship[]> {
    const relIds = this.graphData.relationshipsByType.get(type) || new Set();
    const relationships: GraphRelationship[] = [];

    for (const relId of relIds) {
      const rel = this.graphData.relationships.get(relId);
      if (rel) {
        relationships.push(rel);
      }
    }

    return relationships;
  }

  /**
   * Find a relationship by start and end node IDs
   */
  async findRelationshipByNodes(
    startNodeId: string,
    endNodeId: string,
    type?: string
  ): Promise<GraphRelationship | null> {
    for (const rel of this.graphData.relationships.values()) {
      if (rel.startNodeId === startNodeId && rel.endNodeId === endNodeId) {
        if (!type || rel.type === type) {
          return rel;
        }
      }
    }
    return null;
  }

  /**
   * Find all relationships of a specific type
   */
  async findRelationshipsByType(type: string): Promise<GraphRelationship[]> {
    const results: GraphRelationship[] = [];
    for (const rel of this.graphData.relationships.values()) {
      if (rel.type === type) {
        results.push(rel);
      }
    }
    return results;
  }

  /**
   * Update a relationship's properties
   */
  async updateRelationship(id: string, properties: GraphProperties): Promise<GraphRelationship | null> {
    this.assertWritable();
    beginCommit();
    const relationship = this.graphData.relationships.get(id);
    if (!relationship) {
      return null;
    }

    const updatedRelationship: GraphRelationship = {
      ...relationship,
      properties: { ...relationship.properties, ...properties },
    };

    this.graphData.relationships.set(id, updatedRelationship);
    await this.persist();
    return updatedRelationship;
  }

  /**
   * Remove any orphaned temporary files left by an abrupt termination during save
   */
  private async cleanupTempFiles(): Promise<void> {
    try {
      const dir = path.dirname(this.dataFile);
      const base = path.basename(this.dataFile);
      const entries = await fs.readdir(dir);
      for (const entry of entries) {
        if (entry.startsWith(`${base}.`) && entry.endsWith('.tmp')) {
          await fs.unlink(path.join(dir, entry)).catch(() => {});
        }
      }
    } catch {
      // Directory may not exist yet
    }
  }

  /**
   * Record that the store changed, and save it -- unless the caller runs in a
   * `deferLiveStoreSaves` scope, which saves it once when the scope ends.
   *
   * Every mutator awaits this before it returns, so a write is on disk when
   * the request that made it is answered (#56): before, a write lived only in
   * memory until an eviction or a clean shutdown, and a killed process lost it
   * while the version store, written on every commit, kept it.
   */
  private async persist(): Promise<void> {
    this.generation += 1;
    const scope = deferredSaves.getStore();
    if (scope && !scope.closed) {
      scope.stores.add(this);
      return;
    }
    await this.flush();
  }

  /**
   * Save the store if it holds a change the file does not, and wait until the
   * file holds every change made before the call. A save already writing a
   * snapshot that includes them is waited for, not repeated.
   */
  async flush(): Promise<void> {
    const target = this.generation;
    if (this.savedGeneration >= target) return;
    const writing = this.writingSave;
    if (writing && writing.generation >= target) return writing.done;
    return this.save();
  }

  /**
   * Save graph data to file atomically: a temporary file, flushed to disk,
   * renamed into place.
   *
   * Saves are serialised: one writes at a time, and a call made while one is
   * writing queues a single save behind it that every later caller joins
   * (its snapshot is taken when it starts, so it includes all of their
   * changes). Two overlapping saves can therefore never land an older snapshot
   * after a newer one (#56).
   */
  save(): Promise<void> {
    if (this.pendingSave) return this.pendingSave;
    const pending: Promise<void> = this.saveChain.catch(() => undefined).then(() => this.writeSnapshot(pending));
    this.pendingSave = pending;
    this.saveChain = pending;
    return pending;
  }

  private async writeSnapshot(own: Promise<void>): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.dataFile), { recursive: true });
      // The snapshot is taken here, in one synchronous step: a change made
      // from now on needs a save of its own.
      if (this.pendingSave === own) this.pendingSave = undefined;
      const generation = this.generation;
      const saveId = newSaveId();
      const content = JSON.stringify(this.toSerializable(saveId), null, 2);
      this.writingSave = { generation, done: own };
      await writeFileAtomically(this.dataFile, content);
      this.lastSaveId = saveId;
      if (generation > this.savedGeneration) this.savedGeneration = generation;
    } catch (error) {
      console.error('Failed to save graph data:', error);
      throw error;
    } finally {
      if (this.pendingSave === own) this.pendingSave = undefined;
      if (this.writingSave?.done === own) this.writingSave = undefined;
    }
  }

  /**
   * The store as its file holds it. `syncedVersion` and `saveId` come first,
   * so `readSyncedVersion` reads only the head of the file.
   */
  private toSerializable(saveId?: string): Record<string, unknown> {
    return {
      ...(this.syncedVersion !== undefined ? { syncedVersion: this.syncedVersion } : {}),
      ...(saveId !== undefined ? { saveId } : {}),
      ...(this.syncedVersion === undefined && this.legacySavedAt !== undefined
        ? { legacySavedAt: this.legacySavedAt }
        : {}),
      nodes: Object.fromEntries(this.graphData.nodes),
      relationships: Object.fromEntries(this.graphData.relationships),
      nodesByLabel: Object.fromEntries(
        Array.from(this.graphData.nodesByLabel.entries()).map(([k, v]) => [k, Array.from(v)])
      ),
      relationshipsByType: Object.fromEntries(
        Array.from(this.graphData.relationshipsByType.entries()).map(([k, v]) => [k, Array.from(v)])
      ),
      backups: this.graphData.backups,
    };
  }

  /** The version of the version store this store is known to hold (see `SyncedVersion`). */
  getSyncedVersion(): SyncedVersion {
    return this.syncedVersion;
  }

  /**
   * Record which version of the version store the store holds: after it was
   * rebuilt from that version, or found to hold it. Saved with the next save.
   */
  setSyncedVersion(version: number | null): void {
    if (this.syncedVersion === version) return;
    this.syncedVersion = version;
    this.legacySavedAt = undefined;
    this.generation += 1;
  }

  /**
   * A write this store already holds was committed as `version` on top of
   * `parentVersion`. The store holds `version` too only if it held its parent;
   * otherwise what it holds stays unknown to it, and the startup check rebuilds
   * it from the version store. Saved with the next save: a crash before then
   * leaves the older number, which only costs a rebuild that changes nothing.
   * Whether it advanced.
   */
  advanceSyncedVersion(parentVersion: number | null, version: number): boolean {
    // Unknown (a file from before the record that no startup repair has
    // settled yet) stays unknown: the store may be missing versions before
    // this one, and taking it for current would keep it from being rebuilt.
    if (this.syncedVersion === undefined || this.syncedVersion !== parentVersion) return false;
    this.setSyncedVersion(version);
    return true;
  }

  /**
   * A write this store holds was committed as `version` on top of
   * `parentVersion`: record that the store holds it (see `advanceSyncedVersion`),
   * without a second save of the whole store for it (#56, review 1).
   *
   * - Inside a `deferLiveStoreSaves` scope, the scope's save carries it.
   * - With changes not yet on disk (a save is pending or due), that save does.
   * - Otherwise the file already holds every change, the write included, and
   *   only a small sidecar is written: "the snapshot `saveId` holds `version`".
   *   A later save writes the number into the file itself, with a new
   *   `saveId`, so the sidecar no longer applies.
   *
   * A crash before the sidecar lands (or a power cut that loses it; it is not
   * flushed to disk) leaves the older number, which costs a rebuild from the
   * version store that changes nothing.
   */
  async recordCommitted(parentVersion: number | null, version: number): Promise<void> {
    const before = this.generation;
    if (!this.advanceSyncedVersion(parentVersion, version)) return;
    const scope = deferredSaves.getStore();
    if (scope && !scope.closed) {
      scope.stores.add(this);
      return;
    }
    const holdsAll =
      this.savedGeneration >= before && !this.pendingSave && !this.writingSave && this.lastSaveId !== undefined;
    if (!holdsAll) {
      await this.flush();
      return;
    }
    // The number is in memory and in the sidecar; the file need not be saved for it.
    this.generation = before;
    const saveId = this.lastSaveId!;
    const sidecar: Promise<void> = this.saveChain
      .catch(() => undefined)
      .then(() =>
        // Not flushed to disk: lost to a power cut, it only costs that rebuild.
        // It is written after the snapshot it names and the version it records
        // are both on disk, so it never claims more than they hold.
        writeFileAtomically(syncedSidecarPath(this.dataFile), JSON.stringify({ saveId, syncedVersion: version }), {
          durable: false,
        })
      );
    this.saveChain = sidecar;
    await sidecar;
  }

  /**
   * Load graph data from file
   */
  async load(): Promise<void> {
    await this.cleanupTempFiles();
    try {
      const data = await fs.readFile(this.dataFile, 'utf8');
      const parsed = JSON.parse(data);

      // Convert Objects back to Maps
      this.graphData.nodes = new Map(Object.entries(parsed.nodes || {}));
      this.graphData.relationships = new Map(Object.entries(parsed.relationships || {}));
      this.graphData.nodesByLabel = new Map(
        Object.entries(parsed.nodesByLabel || {}).map(([label, ids]) => [label, new Set(this.toIdList(ids))])
      );
      this.graphData.relationshipsByType = new Map(
        Object.entries(parsed.relationshipsByType || {}).map(([type, ids]) => [type, new Set(this.toIdList(ids))])
      );
      this.graphData.backups = parsed.backups || [];
      // A file from before stores recorded it holds a version nobody knows.
      this.syncedVersion = parseSyncedVersion(parsed.syncedVersion);
      if (this.syncedVersion === undefined) {
        this.legacySavedAt =
          typeof parsed.legacySavedAt === 'number' && Number.isFinite(parsed.legacySavedAt)
            ? parsed.legacySavedAt
            : (await fs.stat(this.dataFile)).mtimeMs;
      }
      this.lastSaveId = typeof parsed.saveId === 'string' ? parsed.saveId : undefined;
      const sidecar = await readSidecar(this.dataFile);
      if (sidecar && this.lastSaveId !== undefined && sidecar.saveId === this.lastSaveId) {
        this.syncedVersion = sidecar.syncedVersion;
      }
    } catch (error) {
      if (!isFileNotFoundError(error)) {
        console.error('Failed to load graph data:', error);
      }
      // File might not exist on first run, which is fine
    }
    // What was just read is what the file holds.
    this.savedGeneration = this.generation;
  }

  /**
   * Read an id list out of the persisted graph file. The file is JSON, so the
   * entries are expected to be arrays of strings; anything else is treated as an
   * empty index rather than seeding the in-memory map with unusable values.
   */
  private toIdList(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value.filter((entry): entry is string => typeof entry === 'string');
  }

  /**
   * Create a backup of the current graph data.
   *
   * The store is saved first, so the backup holds what the store holds now,
   * not what its file held at the last save (#56); and the backup is named
   * after the store's own file (`<graphId>_backup_<time>.json` for a graph's
   * live store), so one graph's backup can never be taken for another's. A
   * store that has not changed since its last backup is not backed up again,
   * so an idle graph keeps its history instead of rotating it away.
   */
  async createBackup(): Promise<void> {
    if (!this.config.localExecution.backupEnabled) {
      return;
    }
    if (this.backedUpGeneration === this.generation) {
      return;
    }

    try {
      await this.flush();
      if (!(await fs.stat(this.dataFile).catch(() => null))) {
        // Nothing was ever written: there is nothing to back up.
        return;
      }
      const timestamp = new Date();
      const stem = path.basename(this.dataFile, path.extname(this.dataFile));
      const backupFilename = `${stem}_backup_${timestamp.toISOString().replace(/[:.]/g, '-')}.json`;
      const backupDirectory = path.join(this.config.localExecution.dataDirectory, 'backups');
      const backupPath = path.join(backupDirectory, backupFilename);

      await fs.mkdir(backupDirectory, { recursive: true });
      // Copied whole into a temporary file first: a backup is complete or absent.
      await writeFileAtomically(backupPath, await fs.readFile(this.dataFile, 'utf8'));

      const stats = await fs.stat(backupPath);
      const backup: GraphBackup = {
        timestamp,
        filename: backupFilename,
        size: stats.size,
      };

      this.graphData.backups.push(backup);
      if (this.graphData.backups.length > MAX_BACKUPS)
        this.graphData.backups.splice(0, this.graphData.backups.length - MAX_BACKUPS);

      // Keep only the last 10 backups of this store, found by their names on
      // disk (the times in them sort), not by a list a kill could lose.
      const ours = (await fs.readdir(backupDirectory))
        .filter((name) => name.startsWith(`${stem}_backup_`) && name.endsWith('.json'))
        .sort();
      for (const old of ours.slice(0, Math.max(0, ours.length - MAX_BACKUPS))) {
        await fs.unlink(path.join(backupDirectory, old)).catch(() => {}); // Ignore errors
      }
      this.backedUpGeneration = this.generation;
    } catch (error) {
      console.error('Failed to create backup:', error);
    }
  }

  /**
   * Get graph statistics
   */
  getStats(): { nodeCount: number; relationshipCount: number; labelCount: number; relationshipTypeCount: number } {
    return {
      nodeCount: this.graphData.nodes.size,
      relationshipCount: this.graphData.relationships.size,
      labelCount: this.graphData.nodesByLabel.size,
      relationshipTypeCount: this.graphData.relationshipsByType.size,
    };
  }

  /**
   * Clear all graph data
   */
  async clear(): Promise<void> {
    this.assertWritable();
    beginCommit();
    this.graphData.nodes.clear();
    this.graphData.relationships.clear();
    this.graphData.nodesByLabel.clear();
    this.graphData.relationshipsByType.clear();
    // A cleared store is about to be rebuilt; until whoever rebuilds it says
    // which version it then holds, it holds none for certain.
    this.syncedVersion = -1;
    await this.persist();
  }

  /**
   * Shutdown the graph store.
   *
   * Saves the current in-memory state and stops the backup timer. Idempotent
   * while a shutdown is in flight: concurrent callers await the same save rather
   * than starting a second, interleaved write of the same file. A later call
   * after the shutdown completed starts a new save, so writing to a store and
   * shutting it down again still persists the newer state.
   */
  async shutdown(): Promise<void> {
    if (this.backupTimer) {
      clearInterval(this.backupTimer);
      this.backupTimer = undefined;
    }
    const inFlight = this.shutdownInFlight;
    if (inFlight) {
      return inFlight;
    }
    const pending = this.save();
    this.shutdownInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.shutdownInFlight === pending) {
        this.shutdownInFlight = undefined;
      }
    }
  }

  /**
   * Restart the automatic backup timer after a `shutdown`.
   *
   * A store that `GraphContextStore` evicted is the same instance a caller may
   * still hold; reviving it must also revive the timer `shutdown` cleared, or
   * that graph would silently stop receiving periodic backups.
   */
  resumeBackupTimer(): void {
    if (this.backupTimer === undefined) {
      this.setupBackupTimer();
    }
  }

  /**
   * Setup automatic backup timer
   */
  private setupBackupTimer(): void {
    if (!this.config.localExecution.backupEnabled) {
      return;
    }

    this.backupTimer = setInterval(() => {
      this.createBackup().catch(console.error);
    }, this.config.localExecution.backupInterval);
  }

  /**
   * Generate a unique ID
   */
  private generateId(): string {
    return `local_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  }
}
/** A stored `syncedVersion`, or undefined when the file has none (or an unusable one). */
function parseSyncedVersion(value: unknown): SyncedVersion {
  if (value === null) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= -1 ? value : undefined;
}

/** How many backups of one store are kept. */
const MAX_BACKUPS = 10;

function newSaveId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** The sidecar that records which version the live-store file's snapshot holds (see `recordCommitted`). */
export function syncedSidecarPath(dataFile: string): string {
  return `${dataFile}.synced`;
}

async function readSidecar(dataFile: string): Promise<{ saveId: string; syncedVersion: SyncedVersion } | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(syncedSidecarPath(dataFile), 'utf8')) as {
      saveId?: unknown;
      syncedVersion?: unknown;
    };
    if (typeof parsed.saveId !== 'string') return null;
    const syncedVersion = parseSyncedVersion(parsed.syncedVersion);
    return syncedVersion === undefined ? null : { saveId: parsed.saveId, syncedVersion };
  } catch {
    return null;
  }
}

/**
 * The `syncedVersion` a live-store file holds, and when the file was last
 * written, read without loading the store: the number and the snapshot's
 * `saveId` are the first fields of the file (see `toSerializable`), and the
 * sidecar's number wins when it names that snapshot. For a file from before
 * the record, `mtimeMs` is its `legacySavedAt` when it has one (see
 * `LocalGraphStore`). `exists: false` when there is no file.
 */
export async function readSyncedVersion(
  dataFile: string
): Promise<{ exists: boolean; syncedVersion: SyncedVersion; mtimeMs: number }> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(dataFile, 'r');
  } catch (error) {
    if (isFileNotFoundError(error)) return { exists: false, syncedVersion: undefined, mtimeMs: 0 };
    throw error;
  }
  let syncedVersion: SyncedVersion;
  let saveId: string | undefined;
  let mtimeMs: number;
  try {
    ({ mtimeMs } = await handle.stat());
    const head = Buffer.alloc(256);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const text = head.subarray(0, bytesRead).toString('utf8');
    const match =
      /^\{\s*(?:"syncedVersion":\s*(null|-?\d+)\s*(?:,|(?=\})))?\s*(?:"saveId":\s*"([^"\\]*)"\s*(?:,|(?=\})))?\s*(?:"legacySavedAt":\s*(\d+(?:\.\d+)?))?/.exec(
        text
      );
    syncedVersion = match?.[1] !== undefined ? parseSyncedVersion(JSON.parse(match[1])) : undefined;
    saveId = match?.[2];
    // A file from before the record is judged by when it was saved by a process that recorded nothing.
    if (syncedVersion === undefined && match?.[3] !== undefined) mtimeMs = Number(match[3]);
  } finally {
    await handle.close();
  }
  const sidecar = await readSidecar(dataFile);
  if (sidecar && saveId !== undefined && sidecar.saveId === saveId) syncedVersion = sidecar.syncedVersion;
  return { exists: true, syncedVersion, mtimeMs };
}

/**
 * `true` when the rejection came from the filesystem because the path does not
 * exist, which is the expected "first run" case when loading persisted state.
 */
function isFileNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/**
 * Neo4j `Integer`-like value. Cypher parameters such as `SKIP $offset` arrive in
 * this shape when they come from the driver rather than as plain JavaScript
 * numbers.
 */
interface IntegerLikeValue {
  toNumber(): number;
}

function isIntegerLikeValue(value: GraphPropertyValue): value is GraphPropertyValue & IntegerLikeValue {
  return typeof value === 'object' && value !== null && 'toNumber' in value && typeof value.toNumber === 'function';
}
