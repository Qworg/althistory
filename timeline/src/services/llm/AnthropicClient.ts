/**
 * Anthropic client built on the official `@anthropic-ai/sdk` (spec Req 10.1).
 *
 * Anthropic has no `response_format` flag, so the prompt asks for JSON and the
 * shared parser strips any markdown fence. Tests mock the SDK module, so no
 * test needs a real key or network.
 */

import Anthropic from '@anthropic-ai/sdk';
import { ExtractedEvent, ExtractedRelationship, ExtractionContext, ExtractionSource } from '../ingestion/types';
import {
  LLMClient,
  LLMOutputTruncatedError,
  LLMRefusalError,
  LLMRequestError,
  requestFailure,
  coerceJsonPayload,
  parseDescriptionPayload,
  parseExtractedEvents,
  parseRelationshipPayload,
} from './LLMClient';
import { buildDescriptionPrompt, buildEventExtractionPrompt, buildRelationshipPrompt } from './prompts';

export interface AnthropicClientConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  now?: () => Date;
}

/**
 * The current Haiku: fast and cheap, for extraction. A pinned id, not an alias
 * that a retirement turns into a 404 (`claude-3-5-haiku-latest` was retired on
 * 2026-02-19, and every request without `--model` failed). Claude Haiku 5.5
 * takes no `temperature` other than its default, so none is sent unless asked
 * for, and it thinks before it answers, which counts against `max_tokens`.
 */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5';

/**
 * Room for the thinking and a long answer: an extraction of a few dozen events
 * is several thousand tokens of JSON. The request streams, so a large cap does
 * not run into the SDK's limit on non-streaming requests.
 */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 32000;

export class AnthropicClient implements LLMClient {
  readonly provider = 'anthropic';
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly temperature: number | undefined;
  private readonly now: () => Date;

  constructor(config: AnthropicClientConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      // Time to the first byte of the stream; the SDK's own retries (two, with
      // backoff) take care of a 429 or a 529 rather than giving up on the first.
      timeout: config.timeoutMs ?? 60000,
    });
    this.model = config.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.maxTokens = config.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
    this.temperature = config.temperature;
    this.now = config.now ?? (() => new Date());
  }

  private async message(systemPrompt: string, userPrompt: string): Promise<string> {
    let response: Anthropic.Message;
    try {
      response = await this.client.messages
        .stream({
          model: this.model,
          max_tokens: this.maxTokens,
          ...(this.temperature !== undefined ? { temperature: this.temperature } : {}),
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        })
        .finalMessage();
    } catch (error) {
      throw requestFailure('Anthropic', this.model, error);
    }

    // A cut-off answer is half a JSON document: said as what it is, not as the parse error it would become.
    if (response.stop_reason === 'max_tokens') {
      throw new LLMOutputTruncatedError(
        `Anthropic ${this.model} stopped at max_tokens (${this.maxTokens}) before finishing its answer; give the text in smaller parts`
      );
    }
    if (response.stop_reason === 'refusal') {
      // The category (cyber, bio, ...) says what the classifier saw, when it says.
      const category = response.stop_details?.type === 'refusal' ? response.stop_details.category : null;
      throw new LLMRefusalError(
        `Anthropic ${this.model} declined the request (stop reason "refusal"${category ? `, category "${category}"` : ''})`
      );
    }

    // Read by type: the answer can begin with thinking blocks.
    const content = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');

    if (!content) {
      throw new LLMRequestError(`Anthropic ${this.model} answered without any text`);
    }
    return content;
  }

  private source(): ExtractionSource {
    return { type: 'llm', extractedAt: this.now().toISOString() };
  }

  async extractEvents(text: string, context?: ExtractionContext): Promise<ExtractedEvent[]> {
    const prompt = buildEventExtractionPrompt(text, context);
    const content = await this.message(prompt.systemPrompt, prompt.userPrompt);
    return parseExtractedEvents(coerceJsonPayload(content), this.source(), context?.calendar);
  }

  async suggestRelationships(events: ExtractedEvent[], context?: ExtractionContext): Promise<ExtractedRelationship[]> {
    if (events.length === 0) return [];
    const prompt = buildRelationshipPrompt(events, context);
    const content = await this.message(prompt.systemPrompt, prompt.userPrompt);
    const parsed = parseRelationshipPayload(coerceJsonPayload(content));
    return parsed
      .filter((rel) => rel.causeIndex >= 0 && rel.causeIndex < events.length)
      .filter((rel) => rel.effectIndex >= 0 && rel.effectIndex < events.length)
      .map((rel) => ({
        tempId: `anthropic-rel-${rel.causeIndex}-${rel.effectIndex}`,
        causeEventTempId: events[rel.causeIndex].tempId,
        effectEventTempId: events[rel.effectIndex].tempId,
        weight: rel.weight,
        confidence: rel.confidence,
        reasoning: rel.reasoning,
        source: this.source(),
        selected: true,
      }));
  }

  async enrichDescription(event: ExtractedEvent): Promise<string> {
    const prompt = buildDescriptionPrompt(event);
    const content = await this.message(prompt.systemPrompt, prompt.userPrompt);
    return parseDescriptionPayload(coerceJsonPayload(content));
  }
}
