/**
 * Tests for the LLM clients, driven by recorded provider responses.
 *
 * The official `openai` and `@anthropic-ai/sdk` modules are mocked, so no test
 * touches the network or reads a real key. The env-var factory is exercised
 * with an explicit env object.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FetchHttpClient } from '../ingestion/http';
import { readWorldTimestamp } from '@althistory/calendar';
import openAiFixture from './fixtures/openai-chat-completions.json';
import anthropicFixture from './fixtures/anthropic-messages.json';

const mocks = vi.hoisted(() => ({
  openAiCreate: vi.fn(),
  openAiConstructor: vi.fn(),
  // The Anthropic client streams; the stream's final message is what this answers.
  anthropicCreate: vi.fn(),
  anthropicConstructor: vi.fn(),
}));

vi.mock('openai', () => ({
  default: vi.fn().mockImplementation(function (options: unknown) {
    mocks.openAiConstructor(options);
    return { chat: { completions: { create: mocks.openAiCreate } } };
  }),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(function (options: unknown) {
    mocks.anthropicConstructor(options);
    return {
      messages: {
        stream: (params: unknown) => ({ finalMessage: () => mocks.anthropicCreate(params) }),
      },
    };
  }),
}));

import { OpenAIClient, isOpenAIReasoningModel } from './OpenAIClient';
import { AnthropicClient, DEFAULT_ANTHROPIC_MODEL } from './AnthropicClient';
import { createLLMClient, resolveLLMConfig } from './index';
import { LLMOutputTruncatedError, LLMRefusalError, LLMRequestError, describeLLMError } from './LLMClient';

/**
 * Model ids Anthropic has retired: a request naming one is refused. The
 * default used to be `claude-3-5-haiku-latest` (Claude Haiku 3.5, retired
 * 2026-02-19), and every request without --model failed.
 */
const RETIRED_ANTHROPIC_MODELS = [
  'claude-3-5-haiku-latest',
  'claude-3-5-haiku-20241022',
  'claude-3-haiku-20240307',
  'claude-3-5-sonnet-latest',
  'claude-3-5-sonnet-20241022',
  'claude-3-5-sonnet-20240620',
  'claude-3-7-sonnet-20250219',
  'claude-3-opus-20240229',
  'claude-3-sonnet-20240229',
  'claude-opus-4-20250514',
  'claude-sonnet-4-20250514',
  'claude-opus-4-1-20250805',
  'claude-sonnet-4-5-20250929',
  'claude-2.1',
  'claude-2.0',
];

describe('OpenAIClient', () => {
  beforeEach(() => {
    mocks.openAiCreate.mockReset();
    mocks.openAiConstructor.mockReset();
  });

  it('lets the SDK retry, and reports an answer cut off by the token limit as truncated', async () => {
    mocks.openAiCreate.mockResolvedValue({
      choices: [{ finish_reason: 'length', message: { content: '{"events":[{"descr' } }],
    });
    const client = new OpenAIClient({ apiKey: 'k' });
    await expect(client.extractEvents('text')).rejects.toBeInstanceOf(LLMOutputTruncatedError);
    expect(mocks.openAiConstructor.mock.calls[0]![0]).not.toHaveProperty('maxRetries', 0);
    expect(mocks.openAiCreate.mock.calls[0]![0]).toMatchObject({ max_tokens: 16384 });
  });

  it('asks a known model for its own output limit, and sends none for a model it does not know', async () => {
    mocks.openAiCreate.mockResolvedValue({
      choices: [{ finish_reason: 'stop', message: { content: '{"events":[]}' } }],
    });
    const sent = async (model: string): Promise<Record<string, unknown>> => {
      mocks.openAiCreate.mockClear();
      await new OpenAIClient({ apiKey: 'k', model }).extractEvents('text');
      return mocks.openAiCreate.mock.calls[0]![0] as Record<string, unknown>;
    };
    expect(await sent('gpt-4-turbo')).toMatchObject({ max_tokens: 4096 });
    // A stronger model is not held to a weaker one's limit.
    expect(await sent('gpt-4o')).toMatchObject({ max_tokens: 16384 });
    expect(await sent('gpt-4.1-mini')).toMatchObject({ max_tokens: 32768 });
    // A dated variant is its model, and the narrower name wins.
    expect(await sent('gpt-4o-mini-2024-07-18')).toMatchObject({ max_tokens: 16384 });
    expect(await sent('gpt-4o-2024-05-13')).toMatchObject({ max_tokens: 4096 });
    // Unknown: the provider applies the model's own maximum.
    expect(await sent('some-new-model')).not.toHaveProperty('max_tokens');
  });

  it('sends a reasoning model no max_tokens and no temperature, and an asked-for limit as max_completion_tokens', async () => {
    mocks.openAiCreate.mockResolvedValue({
      choices: [{ finish_reason: 'stop', message: { content: '{"events":[]}' } }],
    });
    await new OpenAIClient({ apiKey: 'k', model: 'o3-mini' }).extractEvents('text');
    const plain = mocks.openAiCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(plain).not.toHaveProperty('max_tokens');
    expect(plain).not.toHaveProperty('max_completion_tokens');
    expect(plain).not.toHaveProperty('temperature');
    await new OpenAIClient({ apiKey: 'k', model: 'gpt-5', maxTokens: 50000 }).extractEvents('text');
    const limited = mocks.openAiCreate.mock.calls[1]![0] as Record<string, unknown>;
    expect(limited).toMatchObject({ max_completion_tokens: 50000 });
    expect(limited).not.toHaveProperty('max_tokens');
  });

  it('knows a point version of a reasoning model as one, and names the parameter it hit when cut off', async () => {
    for (const model of ['gpt-5.1', 'gpt-5.2', 'gpt-5.1-codex', 'o3', 'o4-mini'])
      expect(isOpenAIReasoningModel(model), model).toBe(true);
    for (const model of ['gpt-4o', 'gpt-50', 'o10', 'gpt-4.1'])
      expect(isOpenAIReasoningModel(model), model).toBe(false);
    mocks.openAiCreate.mockResolvedValue({
      choices: [{ finish_reason: 'length', message: { content: '{"events":[' } }],
    });
    await expect(
      new OpenAIClient({ apiKey: 'k', model: 'gpt-5.1', maxTokens: 9000 }).extractEvents('text')
    ).rejects.toThrow(/stopped at max_completion_tokens \(9000\)/);
    expect(mocks.openAiCreate.mock.calls.at(-1)![0]).toMatchObject({ max_completion_tokens: 9000 });
  });

  it('keeps the key out of a refused request, saying only that the key was refused', async () => {
    const refused = Object.assign(
      new Error(
        '401 Incorrect API key provided: sk-proj-****WXYZ. You can find your API key at https://platform.openai.com/account/api-keys.'
      ),
      { status: 401 }
    );
    mocks.openAiCreate.mockRejectedValue(refused);
    const failure = new OpenAIClient({ apiKey: 'k' }).extractEvents('text');
    await expect(failure).rejects.toThrow(
      'OpenAI request to gpt-4o-mini failed: 401: the provider refused the API key'
    );
    // And a key quoted in any other error's text is taken out.
    expect(describeLLMError(new Error('upstream said: bad key sk-ant-api03-abcdefgh used'))).toBe(
      'upstream said: bad key [redacted] used'
    );
  });

  it('reports a request that failed with the model it was for', async () => {
    mocks.openAiCreate.mockRejectedValue(new Error('429 Rate limit reached'));
    await expect(new OpenAIClient({ apiKey: 'k', model: 'gpt-4o-mini' }).extractEvents('text')).rejects.toThrow(
      /OpenAI request to gpt-4o-mini failed: 429 Rate limit reached/
    );
  });

  it('parses events from a recorded chat-completions response and drops the invalid one', async () => {
    mocks.openAiCreate.mockResolvedValue(openAiFixture);
    const client = new OpenAIClient({ apiKey: 'test-key', model: 'gpt-4o-mini' });

    const events = await client.extractEvents('The Battle of Hastings was fought in 1066.');

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      actor: 'William, Duke of Normandy',
      target: 'Harold Godwinson',
      timestamp: '1066-10-14T00:00:00.000Z',
      confidence: 0.94,
      source: { type: 'llm' },
      selected: true,
      edited: false,
    });
    expect(events[0].tempId).toContain('llm-');
  });

  it('leaves a model event with an empty actor or target unselected', async () => {
    mocks.openAiCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content:
              '{"events":[{"description":"Something happened","actor":"","target":"","timestamp":"1066-10-14T00:00:00Z","confidence":0.5}]}',
          },
        },
      ],
    });
    const client = new OpenAIClient({ apiKey: 'k' });

    const events = await client.extractEvents('text');

    // Kept so the reviewer can complete it, but not selected: `validateExtraction`
    // and `ImportService` reject an empty actor or target, and the approval
    // default imports the selected rows.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: '', target: '', selected: false });
  });

  it('requests a JSON response from the configured model', async () => {
    mocks.openAiCreate.mockResolvedValue(openAiFixture);
    const client = new OpenAIClient({ apiKey: 'secret-key', model: 'gpt-4o-mini' });

    await client.extractEvents('text');

    expect(mocks.openAiCreate).toHaveBeenCalledTimes(1);
    expect(mocks.openAiCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'system' }),
          expect.objectContaining({ role: 'user' }),
        ]),
      })
    );
  });

  it('parses an enriched description', async () => {
    mocks.openAiCreate.mockResolvedValue({
      choices: [{ message: { content: '{"description":"Improved"}' } }],
    });
    const client = new OpenAIClient({ apiKey: 'k' });

    const description = await client.enrichDescription({
      tempId: 'x',
      description: 'Old',
      actor: 'A',
      target: 'B',
      timestamp: '1066-01-01T00:00:00Z',
      confidence: 0.5,
      source: { type: 'text', extractedAt: '2020-01-01T00:00:00Z' },
      selected: true,
      edited: false,
    });

    expect(description).toBe('Improved');
  });
});

describe('AnthropicClient', () => {
  beforeEach(() => {
    mocks.anthropicCreate.mockReset();
    mocks.anthropicConstructor.mockReset();
  });

  it('defaults to a current model, not a retired one, and lets the SDK retry', async () => {
    expect(RETIRED_ANTHROPIC_MODELS).not.toContain(DEFAULT_ANTHROPIC_MODEL);
    expect(DEFAULT_ANTHROPIC_MODEL).not.toMatch(/^claude-[23]|-latest$/);
    expect(DEFAULT_ANTHROPIC_MODEL).toBe('claude-haiku-5-5');

    mocks.anthropicCreate.mockResolvedValue({ ...anthropicFixture, stop_reason: 'end_turn' });
    const client = new AnthropicClient({ apiKey: 'k' });
    await client.extractEvents('text');

    const request = mocks.anthropicCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(request.model).toBe('claude-haiku-5-5');
    // Room for an extraction of dozens of events (and the thinking before it).
    expect(request.max_tokens).toBeGreaterThanOrEqual(16000);
    // Claude Haiku 5.5 refuses any temperature but its default: none is sent unless asked for.
    expect(request).not.toHaveProperty('temperature');
    // The SDK's default retries run: a single 429 or 529 is not the end of the run.
    expect(mocks.anthropicConstructor.mock.calls[0]![0]).not.toHaveProperty('maxRetries', 0);
  });

  it('sends a temperature only when one is asked for', async () => {
    mocks.anthropicCreate.mockResolvedValue(anthropicFixture);
    await new AnthropicClient({ apiKey: 'k', model: 'claude-sonnet-4-6', temperature: 0.2 }).extractEvents('text');
    expect(mocks.anthropicCreate.mock.calls[0]![0]).toMatchObject({ model: 'claude-sonnet-4-6', temperature: 0.2 });
  });

  it('reports an answer cut off at max_tokens as truncated, not as a parse error', async () => {
    mocks.anthropicCreate.mockResolvedValue({
      content: [{ type: 'text', text: '{"events":[{"description":"Half' }],
      stop_reason: 'max_tokens',
    });
    const failure = new AnthropicClient({ apiKey: 'k', maxTokens: 500 }).extractEvents('text');
    await expect(failure).rejects.toBeInstanceOf(LLMOutputTruncatedError);
    await expect(failure).rejects.toThrow(/stopped at max_tokens \(500\)/);
  });

  it('reports a refusal as one, with its category when the API gives one', async () => {
    mocks.anthropicCreate.mockResolvedValue({ content: [], stop_reason: 'refusal' });
    await expect(new AnthropicClient({ apiKey: 'k' }).extractEvents('text')).rejects.toBeInstanceOf(LLMRefusalError);
    mocks.anthropicCreate.mockResolvedValue({
      content: [],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'cyber', explanation: null },
    });
    await expect(new AnthropicClient({ apiKey: 'k' }).extractEvents('text')).rejects.toThrow(
      /stop reason "refusal", category "cyber"/
    );
  });

  it('names the model when the request fails, so the caller can say why the model was not used', async () => {
    mocks.anthropicCreate.mockRejectedValue(
      new Error('404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-3-5-haiku-latest"}}')
    );
    const failure = new AnthropicClient({ apiKey: 'k', model: 'claude-3-5-haiku-latest' }).extractEvents('text');
    await expect(failure).rejects.toBeInstanceOf(LLMRequestError);
    await expect(failure).rejects.toThrow(/Anthropic request to claude-3-5-haiku-latest failed: 404 .*not_found_error/);
  });

  it('reads the answer by block type, past the thinking that can come first', async () => {
    mocks.anthropicCreate.mockResolvedValue({
      content: [{ type: 'thinking', thinking: '', signature: 'sig' }, ...anthropicFixture.content],
      stop_reason: 'end_turn',
    });
    await expect(new AnthropicClient({ apiKey: 'k' }).extractEvents('text')).resolves.toHaveLength(1);
  });

  it('strips a markdown fence around the recorded JSON response', async () => {
    mocks.anthropicCreate.mockResolvedValue(anthropicFixture);
    const client = new AnthropicClient({ apiKey: 'test-key' });

    const events = await client.extractEvents('The Battle of Hastings was fought in 1066.');

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      description: 'The Battle of Hastings was fought',
      source: { type: 'llm' },
    });
  });

  it("shows the model a world's events and range in the world's notation, never as ISO dates", async () => {
    const vael = {
      version: 2 as const,
      dayLength: 86_400,
      primary: 'reckoning',
      calendars: [
        {
          id: 'reckoning',
          name: 'the Reckoning',
          parts: [
            { name: 'Thaw', days: 30 },
            { name: 'Gale', days: 30 },
          ],
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
        },
      ],
    };
    const thaw = readWorldTimestamp(vael, 'Thaw 312 AR')!;
    mocks.anthropicCreate.mockResolvedValue({ content: [{ type: 'text', text: '{"relationships":[]}' }] });
    const client = new AnthropicClient({ apiKey: 'test-key' });
    const event = (tempId: string) => ({
      tempId,
      description: `The river rose ${tempId}`,
      actor: 'A',
      target: 'B',
      timestamp: thaw.iso,
      datePrecision: 'month' as const,
      confidence: 0.5,
      source: { type: 'llm' as const, extractedAt: '2020-01-01T00:00:00Z' },
      selected: true,
      edited: false,
    });
    await client.suggestRelationships([event('a'), event('b')], { calendar: vael });
    const sent = JSON.stringify(mocks.anthropicCreate.mock.calls[0]![0]);
    expect(sent).toContain('(Thaw 312 AR)');

    mocks.anthropicCreate.mockResolvedValue({ content: [{ type: 'text', text: '{"events":[]}' }] });
    await client
      .extractEvents('text', { calendar: vael, defaultTimeRange: { start: thaw.iso, end: thaw.iso } })
      .catch(() => []);
    const extraction = JSON.stringify(mocks.anthropicCreate.mock.calls[1]![0]);
    expect(extraction).toContain('Default time range: Thaw 1, 312 AR to Thaw 1, 312 AR');
    expect(extraction).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it('sends the prompt through the messages endpoint', async () => {
    mocks.anthropicCreate.mockResolvedValue(anthropicFixture);
    const client = new AnthropicClient({ apiKey: 'secret-key' });

    await client.extractEvents('text');

    expect(mocks.anthropicCreate).toHaveBeenCalledTimes(1);
    expect(mocks.anthropicCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([expect.objectContaining({ role: 'user' })]),
      })
    );
  });
});

describe('createLLMClient', () => {
  it('returns null when no key is configured', () => {
    expect(createLLMClient({}, {})).toBeNull();
    expect(resolveLLMConfig(null, {}, {})).toEqual({ enabled: false, provider: 'none' });
  });

  it('selects OpenAI when OPENAI_API_KEY is set', () => {
    const client = createLLMClient({}, { OPENAI_API_KEY: 'k' });
    expect(client?.provider).toBe('openai');
    expect(resolveLLMConfig(client, {}, { OPENAI_API_KEY: 'k' })).toMatchObject({
      enabled: true,
      provider: 'openai',
    });
  });

  it('selects Anthropic when requested and its key is present', () => {
    const client = createLLMClient({ provider: 'anthropic' }, { ANTHROPIC_API_KEY: 'k' });
    expect(client?.provider).toBe('anthropic');
  });

  it('returns null when the requested provider has no key', () => {
    expect(createLLMClient({ provider: 'anthropic' }, { OPENAI_API_KEY: 'k' })).toBeNull();
  });
});

describe('FetchHttpClient allowlist', () => {
  it('refuses a non-HTTPS URL before making a request', async () => {
    const client = new FetchHttpClient(1000);
    await expect(client.request({ url: 'http://en.wikipedia.org/wiki/X' })).rejects.toThrow(/non-HTTPS/);
  });

  it('refuses a host outside the allowlist', async () => {
    const client = new FetchHttpClient(1000);
    await expect(client.request({ url: 'https://evil.example.com/steal' })).rejects.toThrow(/disallowed host/);
  });

  it('does not call global fetch for a rejected host', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const client = new FetchHttpClient(1000);
    await expect(client.request({ url: 'https://evil.example.com/' })).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
