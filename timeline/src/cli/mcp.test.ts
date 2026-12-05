import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DirectEngine } from './engine/DirectEngine';
import { McpServer } from './mcp/McpServer';
import { MCP_TOOLS, STORED_DATE_NOTE } from './mcp/toolDefinitions';
import { timestampRule } from '../services/llm/prompts';
import { formatDateEntry } from '@althistory/calendar';
import { runCLI } from './index';
import { ExitCode } from './utils/exitCodes';

describe('CLI Phase 6: Model Context Protocol (MCP) Server & Tooling', () => {
  let engine: DirectEngine;
  let testGraphId: string;
  let server: McpServer;

  beforeEach(async () => {
    engine = new DirectEngine();
    const graph = await engine.createGraph(
      'MCP Test Graph',
      'Graph for testing Model Context Protocol tools and JSON-RPC dispatch'
    );
    testGraphId = graph.id;
    server = new McpServer(engine);
  });

  afterEach(async () => {
    try {
      await engine.deleteGraph(testGraphId);
    } catch {
      // Best-effort cleanup
    }
    await engine.shutdown();
  });

  describe('JSON-RPC 2.0 Protocol & Lifecycle', () => {
    it('handles initialize handshake with protocolVersion 2024-11-05', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'test-agent', version: '1.0' },
          },
        })
      );

      expect(responseStr).toBeDefined();
      const response = JSON.parse(responseStr!);
      expect(response.jsonrpc).toBe('2.0');
      expect(response.id).toBe(1);
      expect(response.result.protocolVersion).toBe('2024-11-05');
      expect(response.result.capabilities.tools).toBeDefined();
      expect(response.result.serverInfo.name).toBe('althistory-mcp');
    });

    it('handles ping request', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'ping-123',
          method: 'ping',
        })
      );

      const response = JSON.parse(responseStr!);
      expect(response.jsonrpc).toBe('2.0');
      expect(response.id).toBe('ping-123');
      expect(response.result).toEqual({});
    });

    it('silently ignores notifications (messages without id)', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        })
      );

      expect(responseStr).toBeNull();
    });

    it('returns parse error on invalid JSON payload', async () => {
      const responseStr = await server.handleMessage('{ invalid json payload');
      expect(responseStr).toBeDefined();
      const response = JSON.parse(responseStr!);
      expect(response.error.code).toBe(-32700);
      expect(response.error.message).toContain('Parse error');
    });

    it('returns method not found on unknown JSON-RPC method', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'unknown/method',
        })
      );

      const response = JSON.parse(responseStr!);
      expect(response.id).toBe(99);
      expect(response.error).toBeDefined();
      expect(response.error.message).toContain('Method not found');
    });
  });

  describe('MCP Tools Discovery & Invocation', () => {
    it('lists all registered tools with valid JSON schemas', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
        })
      );

      const response = JSON.parse(responseStr!);
      expect(response.result.tools).toBeDefined();
      expect(response.result.tools.length).toBe(MCP_TOOLS.length);

      const toolNames = response.result.tools.map((t: { name: string }) => t.name);
      expect(toolNames).toContain('althistory_list_graphs');
      expect(toolNames).toContain('althistory_create_event');
      expect(toolNames).toContain('althistory_ingest_text');
      expect(toolNames).toContain('althistory_generate_timeline');
      expect(toolNames).toContain('althistory_branch_timeline');
      expect(toolNames).toContain('althistory_query_causal_path');
      expect(toolNames).toContain('althistory_validate_graph');
      expect(toolNames).toContain('althistory_export_context');
    });

    it('invokes althistory_list_graphs via tools/call', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'althistory_list_graphs',
            arguments: {},
          },
        })
      );

      const response = JSON.parse(responseStr!);
      expect(response.result.content).toBeDefined();
      expect(response.result.content[0].type).toBe('text');

      const parsedData = JSON.parse(response.result.content[0].text);
      expect(Array.isArray(parsedData)).toBe(true);
      expect(parsedData.some((g: { id: string }) => g.id === testGraphId)).toBe(true);
    });

    it('invokes althistory_create_event via tools/call', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'althistory_create_event',
            arguments: {
              graphId: testGraphId,
              description: 'Boston Tea Party',
              timestamp: '1773-12-16T19:00:00Z',
              actor: 'Sons of Liberty',
              target: 'British East India Company',
            },
          },
        })
      );

      const response = JSON.parse(responseStr!);
      expect(response.result.content).toBeDefined();
      const eventDto = JSON.parse(response.result.content[0].text);
      expect(eventDto.description).toBe('Boston Tea Party');
      expect(eventDto.actor).toBe('Sons of Liberty');

      // Verify event persists in graph
      const events = await engine.listEvents(testGraphId);
      expect(events.some((e) => e.description === 'Boston Tea Party')).toBe(true);
    });

    it('invokes althistory_validate_graph and althistory_export_context via tools/call', async () => {
      // 1. Add event
      await engine.createEvent(testGraphId, {
        description: 'Signing of the Declaration of Independence',
        timestamp: '1776-07-04T00:00:00Z',
        actor: 'Continental Congress',
        target: 'Great Britain',
      });

      // 2. Validate
      const validateResStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'althistory_validate_graph',
            arguments: {
              graphId: testGraphId,
              strict: false,
            },
          },
        })
      );
      const validateRes = JSON.parse(validateResStr!);
      const report = JSON.parse(validateRes.result.content[0].text);
      expect(report.valid).toBe(true);

      // 3. Export Context in Markdown
      const exportResStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'althistory_export_context',
            arguments: {
              graphId: testGraphId,
              format: 'markdown',
            },
          },
        })
      );
      const exportRes = JSON.parse(exportResStr!);
      const mdContent = exportRes.result.content[0].text;
      expect(mdContent).toContain('# Timeline Context');
      expect(mdContent).toContain('Signing of the Declaration of Independence');
    });

    it('returns tool error payload when unknown tool is called', async () => {
      const responseStr = await server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'nonexistent_tool',
            arguments: {},
          },
        })
      );

      const response = JSON.parse(responseStr!);
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toContain('Unknown tool: nonexistent_tool');
    });
  });

  describe('link evidence (#31)', () => {
    const link = (args: Record<string, unknown>) =>
      server.handleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: { name: 'althistory_link_events', arguments: args },
        })
      );

    it('documents evidence and its alias reasoning in the tool schema', () => {
      const tool = MCP_TOOLS.find((t) => t.name === 'althistory_link_events')!;
      const schema = tool.inputSchema as { properties: Record<string, unknown> };
      expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['evidence', 'reasoning']));
    });

    it('accepts reasoning alone as the evidence', async () => {
      const a = await engine.createEvent(testGraphId, { description: 'A', timestamp: '1700-01-01T00:00:00Z' });
      const b = await engine.createEvent(testGraphId, { description: 'B', timestamp: '1701-01-01T00:00:00Z' });
      const response = JSON.parse(
        (await link({ graphId: testGraphId, causeId: a.id, effectId: b.id, reasoning: 'An older client' }))!
      );
      expect(response.result.isError).toBeUndefined();
      expect((await engine.listCausalLinks(testGraphId)).map((l) => l.reasoning)).toEqual(['An older client']);
    });

    it('refuses blank evidence even when reasoning is blank too', async () => {
      const a = await engine.createEvent(testGraphId, { description: 'A', timestamp: '1700-01-01T00:00:00Z' });
      const b = await engine.createEvent(testGraphId, { description: 'B', timestamp: '1701-01-01T00:00:00Z' });
      const response = JSON.parse(
        (await link({ graphId: testGraphId, causeId: a.id, effectId: b.id, evidence: ' ', reasoning: '' }))!
      );
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toMatch(/evidence is required/);
    });

    it.each([
      ['missing', {}],
      ['empty', { evidence: '' }],
      ['whitespace', { evidence: '   ' }],
    ])('refuses a link whose evidence is %s, and writes nothing', async (_name, extra) => {
      const a = await engine.createEvent(testGraphId, { description: 'A', timestamp: '1700-01-01T00:00:00Z' });
      const b = await engine.createEvent(testGraphId, { description: 'B', timestamp: '1701-01-01T00:00:00Z' });
      const response = JSON.parse((await link({ graphId: testGraphId, causeId: a.id, effectId: b.id, ...extra }))!);
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toMatch(/evidence is required/);
      expect(await engine.listCausalLinks(testGraphId)).toEqual([]);
    });

    it('stores the evidence it is given', async () => {
      const a = await engine.createEvent(testGraphId, { description: 'A', timestamp: '1700-01-01T00:00:00Z' });
      const b = await engine.createEvent(testGraphId, { description: 'B', timestamp: '1701-01-01T00:00:00Z' });
      await link({ graphId: testGraphId, causeId: a.id, effectId: b.id, evidence: 'A chronicle says so' });
      const links = await engine.listCausalLinks(testGraphId);
      expect(links.map((l) => l.reasoning)).toEqual(['A chronicle says so']);
    });
  });

  describe('epochYear in the tool schemas', () => {
    it('gives an example of a BCE epoch that names the year it says (stored years are astronomical)', () => {
      const described = MCP_TOOLS.flatMap((tool) => {
        const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {};
        return props.epochYear ? [props.epochYear.description ?? ''] : [];
      });
      expect(described.length).toBeGreaterThan(0);
      // Year -199999 is 200,000 BCE (0 is 1 BCE), so that is what the text must say.
      expect(formatDateEntry('-199999-01-01T00:00:00.000Z', 'year', null, 'start')).toBe('200000 BCE');
      for (const text of described) {
        expect(text).toContain('-199999 for 200,000 BCE');
        expect(text).not.toContain('-200000 for');
      }
    });
  });

  describe('the date notes a model reads (ISO years are astronomical)', () => {
    it('names the BCE year each signed example stands for, so that a model writes the year a source says', () => {
      // 0000 is 1 BCE, so a source's "500,000 BCE" is year -499999, and 44 BCE is -000043.
      expect(formatDateEntry('-499999-01-01T00:00:00.000Z', 'year', null, 'start')).toBe('500000 BCE');
      expect(formatDateEntry('-000043-01-01T00:00:00.000Z', 'year', null, 'start')).toBe('44 BCE');
      const texts = [STORED_DATE_NOTE, timestampRule(undefined)];
      for (const text of texts) {
        expect(text).toContain('astronomical');
        expect(text).toContain('-499999 is 500,000 BCE');
        expect(text).toContain('-000043 is 44 BCE');
        // Every negative example reads as a year the text is not wrong about: none is -500000, which is 500,001 BCE.
        for (const example of text.match(/-\d{6}(?=-\d\d-\d\d)/g) ?? []) {
          expect(example).not.toBe('-500000');
          expect(formatDateEntry(`${example}-01-01T00:00:00.000Z`, 'year', null, 'start')).toMatch(/^(500000|44) BCE$/);
        }
      }
    });
  });

  describe('CLI Schema Command', () => {
    it('outputs the JSON schema of the commands', async () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const exitCode = await runCLI(['node', 'althistory', 'schema', '--direct', '--json']);
      expect(exitCode).toBe(ExitCode.SUCCESS);
      expect(stdoutSpy).toHaveBeenCalled();
      const output = stdoutSpy.mock.calls.map((c) => c[0].toString()).join('');
      expect(output).toContain('json-schema.org/draft/2020-12/schema');
      expect(output).toContain('ingest text');
      expect(output).toContain('generate timeline');
      stdoutSpy.mockRestore();
    });

    it('outputs the MCP tool schemas when --mcp is specified', async () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const exitCode = await runCLI(['node', 'althistory', 'schema', '--mcp', '--direct', '--json']);
      expect(exitCode).toBe(ExitCode.SUCCESS);
      expect(stdoutSpy).toHaveBeenCalled();
      const output = stdoutSpy.mock.calls.map((c) => c[0].toString()).join('');
      expect(output).toContain('althistory_ingest_text');
      expect(output).toContain('althistory_generate_timeline');
      stdoutSpy.mockRestore();
    });

    it('outputs specific tool schema when --tool is specified', async () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const exitCode = await runCLI([
        'node',
        'althistory',
        'schema',
        '--tool',
        'althistory_validate_graph',
        '--direct',
        '--json',
      ]);
      expect(exitCode).toBe(ExitCode.SUCCESS);
      expect(stdoutSpy).toHaveBeenCalled();
      const output = stdoutSpy.mock.calls.map((c) => c[0].toString()).join('');
      expect(output).toContain('althistory_validate_graph');
      expect(output).toContain('autoRepair');
      stdoutSpy.mockRestore();
    });

    it('returns NOT_FOUND exit code on unknown tool in schema command', async () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const exitCode = await runCLI([
        'node',
        'althistory',
        'schema',
        '--tool',
        'nonexistent_tool',
        '--direct',
        '--json',
      ]);
      expect(exitCode).toBe(ExitCode.NOT_FOUND);
      stdoutSpy.mockRestore();
    });
  });
});
