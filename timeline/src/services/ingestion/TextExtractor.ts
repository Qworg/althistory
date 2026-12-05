/**
 * Text extractor (spec Req 9).
 *
 * Pattern-based extraction always works offline. When an {@link LLMClient} is
 * configured and `useLLM` is not disabled, the LLM is tried first; a failure
 * falls back to the pattern path (spec Req 10.3), and the result says why in
 * `llmError` rather than passing the pattern rows off as the model's answer.
 * The resulting entities carry their provenance, so a reviewer can tell
 * AI-generated rows from pattern ones (spec Req 10.4).
 *
 * On the LLM path the extractor also asks the model for causal relationships
 * between the events it just returned (`suggestRelationships`), which is the
 * only way an extraction acquires relationships today; no source produces arcs.
 * Relationship suggestion is best-effort: when the call fails the events are
 * still returned, with the failure in `llmError`, and links pointing outside
 * the event set are dropped.
 *
 * `enrichDescription` is deliberately NOT called from here or from anywhere
 * else in production code yet. See the disclosure in `./index.ts`.
 *
 * Selection rule, on both paths: an entity whose actor or target is empty is
 * emitted with `selected: false`. `validateExtraction` and `ImportService` both
 * treat an empty actor or target as an error, and the approval default imports
 * the `selected` rows, so marking such a row selected would make a default
 * approve fail on a row the reviewer never chose. The row is still shown, so the
 * reviewer can fill the field and select it.
 */

import { hasLinkEvidence } from '@/utils/linkEvidence';
import { DataSource } from '../ExportService';
import { LLMClient, describeLLMError } from '../llm/LLMClient';
import { newTempId } from './ids';
import {
  DatePrecision,
  extractCapitalizedEntities,
  extractDates,
  splitSentences,
  stripLeadingDate,
  shapedConfidence,
} from './text-patterns';
import {
  ExtractedEvent,
  ExtractedRelationship,
  ExtractionContext,
  ExtractionResult,
  Extractor,
  TextExtractionInput,
} from './types';

export interface TextExtractorDeps {
  llmClient?: LLMClient | null;
  now?: () => Date;
}

const TEXT_SOURCE_TYPE = 'text-extraction';
const LLM_SOURCE_TYPE = 'llm-generated';

/** Confidence for a pattern match, from date precision and field completeness. */
export function patternConfidence(precision: DatePrecision, hasActor: boolean, hasTarget: boolean): number {
  let confidence = precision === 'day' ? 0.6 : precision === 'month' ? 0.5 : 0.4;
  if (hasActor) confidence += 0.15;
  if (hasTarget) confidence += 0.15;
  return Math.min(0.95, confidence);
}

function averageConfidence(events: ExtractedEvent[]): number {
  if (events.length === 0) return 0;
  const total = events.reduce((sum, event) => sum + event.confidence, 0);
  return total / events.length;
}

export class TextExtractor implements Extractor<TextExtractionInput> {
  readonly sourceType = 'text' as const;
  private readonly llmClient: LLMClient | null;
  private readonly now: () => Date;

  constructor(deps: TextExtractorDeps = {}) {
    this.llmClient = deps.llmClient ?? null;
    this.now = deps.now ?? (() => new Date());
  }

  async extract(input: TextExtractionInput, context?: ExtractionContext): Promise<ExtractionResult> {
    const wantsLLM = input.useLLM !== false && this.llmClient !== null;

    if (wantsLLM && this.llmClient) {
      let llmResult: ExtractionResult | null;
      try {
        llmResult = await this.extractWithLLM(input, context);
      } catch (error) {
        // The patterns still read the text, and the result says the model was not used, and why.
        return { ...this.extractWithPatterns(input.text, context), llmError: describeLLMError(error) };
      }
      if (llmResult && llmResult.events.length > 0) {
        return llmResult;
      }
    }

    return this.extractWithPatterns(input.text, context);
  }

  /**
   * Extract with the language model only.
   *
   * Returns `null` when no model is configured, and an empty result when the
   * model found no events. A failed request -- a refused key, a retired
   * model, an answer cut off at the token limit -- is thrown, not turned into
   * `null`: the CLI's `llm` mode reports it, and `hybrid` keeps the pattern
   * reading and says why the model's is missing. A failure to suggest links
   * keeps the model's events and is reported in `llmError`.
   */
  async extractWithLLM(input: TextExtractionInput, context?: ExtractionContext): Promise<ExtractionResult | null> {
    if (!this.llmClient) return null;
    const events = await this.llmClient.extractEvents(input.text, context);
    if (events.length === 0) return this.toResult([], 'llm', []);
    const links = await this.suggestRelationships(events, context);
    return { ...this.toResult(events, 'llm', links.relationships), ...(links.error ? { llmError: links.error } : {}) };
  }

  /**
   * Ask the configured model for causal links between the extracted events.
   *
   * Best-effort by design: a failure (or a link naming an event outside `events`)
   * must not lose the events, so it returns no relationships, and the reason,
   * rather than failing the extraction. Fewer than two events cannot have a
   * causal link, so that case skips the provider call entirely.
   */
  private async suggestRelationships(
    events: ExtractedEvent[],
    context?: ExtractionContext
  ): Promise<{ relationships: ExtractedRelationship[]; error?: string }> {
    if (!this.llmClient || events.length < 2) return { relationships: [] };
    try {
      const suggested = await this.llmClient.suggestRelationships(events, context);
      const eventIds = new Set(events.map((event) => event.tempId));
      // A link the model gave no reason for has no evidence, and a link needs
      // evidence (utils/linkEvidence): it is not suggested.
      return {
        relationships: suggested.filter(
          (relationship) =>
            eventIds.has(relationship.causeEventTempId) &&
            eventIds.has(relationship.effectEventTempId) &&
            hasLinkEvidence(relationship.reasoning)
        ),
      };
    } catch (error) {
      return {
        relationships: [],
        error: `The model's events were kept, but it suggested no links: ${describeLLMError(error)}`,
      };
    }
  }

  private extractWithPatterns(text: string, context?: ExtractionContext): ExtractionResult {
    const extractedAt = this.now().toISOString();
    const events: ExtractedEvent[] = [];
    const seen = new Set<string>();
    let skippedSentences = 0;
    // The sentences themselves (up to a page of them), so the review can show
    // what was left out and let the reviewer date it, not only count it.
    const skippedSentenceTexts: string[] = [];

    for (const sentence of splitSentences(text)) {
      // The patterns read Gregorian dates ("1312", "March 4, 1871"). In a world
      // those are no dates of its (Req 16): every sentence goes to the review
      // undated, for the reviewer to date in the world's notation, rather than
      // stored as a Gregorian day the world shows as another year.
      const dates = context?.calendar ? [] : extractDates(sentence);
      if (dates.length === 0) {
        skippedSentences += 1;
        if (skippedSentenceTexts.length < 20 && sentence.trim()) skippedSentenceTexts.push(sentence.trim());
        continue;
      }

      const entities = extractCapitalizedEntities(sentence);
      const defaultActor = context?.defaultActors?.[0];
      const actor = defaultActor ?? entities[0] ?? '';
      // With a single named entity there is nothing to point the target at, so
      // it repeats the actor; `validateExtraction` only requires that it is not
      // empty. With no named entity at all both stay empty and the row is left
      // unselected (see the class comment).
      const target = entities.find((entity) => entity !== actor) ?? actor;
      const selected = actor.length > 0 && target.length > 0;

      for (const date of dates) {
        const dedupeKey = `${sentence}\u0000${date.iso}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        events.push({
          tempId: newTempId('text'),
          // One date: drop it from the head of the description (the event
          // carries it). With several, the sentence says which is which.
          description: dates.length === 1 ? stripLeadingDate(sentence, date.raw) : sentence,
          actor,
          target,
          timestamp: date.iso,
          datePrecision: date.precision,
          confidence: shapedConfidence(
            patternConfidence(date.precision, actor.length > 0, target.length > 0),
            sentence,
            target
          ),
          source: { type: 'text', extractedAt },
          selected,
          edited: false,
        });
      }
    }

    return { ...this.toResult(events, 'text', []), skippedSentences, skippedSentenceTexts };
  }

  private toResult(
    events: ExtractedEvent[],
    origin: 'text' | 'llm',
    relationships: ExtractedRelationship[]
  ): ExtractionResult {
    const source: DataSource = {
      id: `${origin}-source`,
      type: origin === 'llm' ? LLM_SOURCE_TYPE : TEXT_SOURCE_TYPE,
      accessedAt: this.now().toISOString(),
      confidence: averageConfidence(events),
      entityIds: events.map((event) => event.tempId),
    };

    return {
      events,
      arcs: [],
      relationships,
      sources: events.length > 0 ? [source] : [],
      overallConfidence: averageConfidence(events),
    };
  }
}
