/**
 * `ingest text` when the configured model fails (#61): the failure reaches
 * the caller, rather than turning into a silent pattern-only result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LLMClient } from '@/services/llm/LLMClient';

const model = vi.hoisted(() => ({ client: null as LLMClient | null }));

vi.mock('@/services/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/llm')>();
  return { ...actual, createLLMClient: () => model.client };
});

import { DirectEngine } from './engine/DirectEngine';
import { LLMRequestError } from '@/services/llm/LLMClient';
import type { HttpClient } from '@/services/ingestion/http';

const TEXT = 'The Treaty of Paris was signed on 10 February 1763 by Great Britain and France.';

describe('ingest text with a model that fails', () => {
  let engine: DirectEngine;

  beforeEach(() => {
    engine = new DirectEngine();
    model.client = {
      provider: 'anthropic',
      extractEvents: vi
        .fn()
        .mockRejectedValue(
          new LLMRequestError(
            'Anthropic request to claude-3-5-haiku-latest failed: 404 {"type":"not_found_error","message":"model: claude-3-5-haiku-latest"}'
          )
        ),
      suggestRelationships: vi.fn().mockResolvedValue([]),
      enrichDescription: vi.fn(),
    };
  });

  afterEach(async () => {
    model.client = null;
    await engine.shutdown();
  });

  it('fails in llm mode with the provider\'s reason, not "no provider is configured"', async () => {
    await expect(engine.ingestText(undefined, TEXT, { mode: 'llm', dryRun: true })).rejects.toThrow(
      /LLM extraction failed: Anthropic request to claude-3-5-haiku-latest failed: 404/
    );
  });

  it('keeps the pattern reading in hybrid mode and says why the model was not used', async () => {
    const result = await engine.ingestText(undefined, TEXT, { mode: 'hybrid', dryRun: true });
    expect(result.eventsCreated).toBe(1);
    expect(result.llmError).toMatch(/claude-3-5-haiku-latest failed: 404/);
  });

  it('says so when a provider is asked for by name and has no key', async () => {
    model.client = null;
    const result = await engine.ingestText(undefined, TEXT, { mode: 'hybrid', provider: 'anthropic', dryRun: true });
    expect(result.llmError).toMatch(/--provider anthropic was asked for, but ANTHROPIC_API_KEY is not set/);
  });

  it('says so for a web page too, when the provider asked for has no key', async () => {
    model.client = null;
    const page: HttpClient = {
      request: async () => ({
        status: 200,
        body: `<html><body><p>${TEXT}</p></body></html>`,
        headers: { 'content-type': 'text/html' },
      }),
    };
    const web = new DirectEngine({ httpClient: page });
    try {
      const result = await web.ingestUrl(undefined, 'https://example.org/history', {
        provider: 'openai',
        dryRun: true,
      });
      expect(result.llmError).toMatch(
        /--provider openai was asked for, but OPENAI_API_KEY is not set: the page was read by pattern only/
      );
    } finally {
      await web.shutdown();
    }
  });

  it('says so for a generation, when the provider asked for has no key and the template wrote the events', async () => {
    model.client = null;
    const result = await engine.generateTimeline({
      premise: 'What if Vienna fell in 1683?',
      divergencePoint: 'Ottomans breach the walls',
      eventCount: 3,
      dryRun: true,
      provider: 'anthropic',
    });
    expect(result.source).toBe('template');
    expect(result.modelError).toMatch(
      /--provider anthropic was asked for, but ANTHROPIC_API_KEY is not set: the template wrote the events/
    );
  });
});
