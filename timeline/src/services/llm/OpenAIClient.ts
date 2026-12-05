/**
 * OpenAI client built on the official `openai` SDK (spec Req 10.1).
 *
 * The SDK performs the HTTP call; response parsing goes through the shared
 * helpers in `LLMClient.ts`. Tests mock the SDK module, so no test needs a real
 * key or network.
 */

import OpenAI from 'openai';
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

export interface OpenAIClientConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  now?: () => Date;
}

const DEFAULT_MODEL = 'gpt-4o-mini';

/**
 * The most output tokens a known model accepts, by name: the name itself or
 * a dated variant of it (`gpt-4o-mini-2024-07-18`). The first match wins, so
 * a narrower name comes before a wider one. A whole-document extraction is
 * many thousands of tokens of JSON, so a model is asked for all it can give.
 */
const OUTPUT_LIMITS: ReadonlyArray<readonly [string, number]> = [
  ['gpt-4o-2024-05-13', 4096],
  ['gpt-4o-mini', 16384],
  ['gpt-4o', 16384],
  ['gpt-4.1', 32768],
  ['gpt-4-turbo', 4096],
  ['gpt-3.5-turbo', 4096],
];

/**
 * Reasoning models: they refuse `max_tokens` (the limit is
 * `max_completion_tokens`, and counts their reasoning) and any temperature
 * but their default.
 */
const REASONING_MODELS: readonly string[] = ['o1', 'o3', 'o4', 'gpt-5'];

/** A model is a name, a dated or sized variant of it (`-2024-07-18`, `-mini`), or a point version (`gpt-5.1`, `gpt-5.1-codex`). */
const named = (model: string, name: string): boolean =>
  model === name || model.startsWith(`${name}-`) || model.startsWith(`${name}.`);

/** The output limit to ask a model for: a known model's own, or none (the provider then applies the model's maximum). */
export function openAIOutputLimit(model: string): number | undefined {
  return OUTPUT_LIMITS.find(([name]) => named(model, name))?.[1];
}

/** Whether a model is one of OpenAI's reasoning models (o1, o3, o4, gpt-5 and their variants and point versions). */
export function isOpenAIReasoningModel(model: string): boolean {
  return REASONING_MODELS.some((name) => named(model, name));
}

export class OpenAIClient implements LLMClient {
  readonly provider = 'openai';
  private readonly client: OpenAI;
  private readonly model: string;
  private readonly maxTokens: number | undefined;
  private readonly temperature: number | undefined;
  private readonly reasoning: boolean;
  private readonly now: () => Date;

  constructor(config: OpenAIClientConfig) {
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      // The SDK's own retries (two, with backoff) take care of a 429 rather
      // than giving up on the first.
      timeout: config.timeoutMs ?? 60000,
    });
    this.model = config.model ?? DEFAULT_MODEL;
    this.reasoning = isOpenAIReasoningModel(this.model);
    // A known model's own limit; for any other, none is sent, and the
    // provider applies the model's maximum (a guessed one would either be
    // refused or cut a stronger model's answer short).
    this.maxTokens = config.maxTokens ?? (this.reasoning ? undefined : openAIOutputLimit(this.model));
    // A reasoning model takes only its default temperature.
    this.temperature = config.temperature ?? (this.reasoning ? undefined : 0);
    this.now = config.now ?? (() => new Date());
  }

  private async chat(systemPrompt: string, userPrompt: string): Promise<string> {
    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await this.client.chat.completions.create({
        model: this.model,
        ...(this.maxTokens === undefined
          ? {}
          : this.reasoning
            ? { max_completion_tokens: this.maxTokens }
            : { max_tokens: this.maxTokens }),
        ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      });
    } catch (error) {
      throw requestFailure('OpenAI', this.model, error);
    }

    const choice = completion.choices[0];
    // A cut-off answer is half a JSON document: said as what it is, not as the parse error it would become.
    if (choice?.finish_reason === 'length') {
      throw new LLMOutputTruncatedError(
        `OpenAI ${this.model} stopped at ${this.reasoning ? 'max_completion_tokens' : 'max_tokens'} (${this.maxTokens ?? "the model's own limit"}) before finishing its answer; give the text in smaller parts`
      );
    }
    if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) {
      throw new LLMRefusalError(
        `OpenAI ${this.model} declined the request${choice?.message?.refusal ? `: ${choice.message.refusal}` : ' (content filter)'}`
      );
    }
    const content = choice?.message?.content;
    if (!content) {
      throw new LLMRequestError(`OpenAI ${this.model} answered without any content`);
    }
    return content;
  }

  private source(): ExtractionSource {
    return { type: 'llm', extractedAt: this.now().toISOString() };
  }

  async extractEvents(text: string, context?: ExtractionContext): Promise<ExtractedEvent[]> {
    const prompt = buildEventExtractionPrompt(text, context);
    const content = await this.chat(prompt.systemPrompt, prompt.userPrompt);
    return parseExtractedEvents(coerceJsonPayload(content), this.source(), context?.calendar);
  }

  async suggestRelationships(events: ExtractedEvent[], context?: ExtractionContext): Promise<ExtractedRelationship[]> {
    if (events.length === 0) return [];
    const prompt = buildRelationshipPrompt(events, context);
    const content = await this.chat(prompt.systemPrompt, prompt.userPrompt);
    const parsed = parseRelationshipPayload(coerceJsonPayload(content));
    return parsed
      .filter((rel) => rel.causeIndex >= 0 && rel.causeIndex < events.length)
      .filter((rel) => rel.effectIndex >= 0 && rel.effectIndex < events.length)
      .map((rel) => ({
        tempId: `llm-rel-${rel.causeIndex}-${rel.effectIndex}`,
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
    const content = await this.chat(prompt.systemPrompt, prompt.userPrompt);
    return parseDescriptionPayload(coerceJsonPayload(content));
  }
}
