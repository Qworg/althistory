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
 * The pattern path does not guess what a sentence does not plainly say: an
 * actor or target it cannot read is left empty. In a graph with a world
 * calendar it reads dates in the world's notation, and a sentence with none
 * becomes an undated row for the reviewer to date.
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
  DateMatch,
  DatePrecision,
  datesReader,
  findDates,
  findWorldDates,
  guessParties,
  splitSentences,
  stripLeadingDate,
  shapedConfidence,
} from './text-patterns';
import { ValidationError } from '../../utils/errors';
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

/** The most a row with an empty actor or target scores: below the review's preselection. */
export const INCOMPLETE_CONFIDENCE = 0.5;
/** Pasted text longer than this is refused: read it in parts. */
export const MAX_TEXT_LENGTH = 500_000;
/** What an undated row scores: there is nothing to import until someone dates it. */
export const UNDATED_CONFIDENCE = 0.2;

/** Confidence for a pattern match, from date precision and field completeness. */
export function patternConfidence(precision: DatePrecision, hasActor: boolean, hasTarget: boolean): number {
  let confidence = precision === 'day' ? 0.6 : precision === 'month' ? 0.5 : 0.4;
  if (hasActor) confidence += 0.15;
  if (hasTarget) confidence += 0.15;
  if (!hasActor || !hasTarget) return Math.min(INCOMPLETE_CONFIDENCE, confidence);
  return Math.min(0.95, confidence);
}

/**
 * A pattern row's actor, target and score, from its sentence and date. A row is
 * `sure` only when the sentence's shape is plain (see `guessParties`); any
 * other scores below the review's preselection.
 */
export function patternParties(
  sentence: string,
  precision: DatePrecision,
  defaultActor?: string
): { actor: string; target: string; confidence: number; sure: boolean } {
  const parties = guessParties(sentence);
  // The default is for a sentence that names no actor, never over the one it names.
  const actor = parties.actor || defaultActor || '';
  const target = parties.target === actor ? '' : parties.target;
  const base = patternConfidence(precision, actor.length > 0, target.length > 0);
  const confidence = shapedConfidence(base - (parties.turned ? 0.1 : 0), sentence, target);
  const sure = parties.sure && actor.length > 0 && target.length > 0;
  return { actor, target, confidence: sure ? confidence : Math.min(INCOMPLETE_CONFIDENCE, confidence), sure };
}

/** "from September 1793 to July 1794" is one span, not two events: its start is kept. */
function withoutRangeEnds(sentence: string, dates: DateMatch[]): DateMatch[] {
  return dates.filter((date, i) => {
    const before = dates[i - 1];
    if (!before) return true;
    const between = sentence.slice(before.index + before.raw.length, date.index);
    return !/^\s*(?:to|until|till|and|\u2013|\u2014|-)\s*$/.test(between);
  });
}

/**
 * A sentence with several dates as one part per date, where its clauses each
 * hold one ("elected in 1229, and by 1241 he ruled"); else the whole sentence
 * at its first date, so two events never share a description.
 */
function datedParts(sentence: string, dates: DateMatch[]): Array<{ text: string; date: DateMatch }> {
  if (dates.length > 1) {
    const clauses = sentence.split(/;\s+|,\s+(?:and|but|then|while|until)\s+/);
    const parts = clauses.map((clause) => ({ clause, dates: findDates(clause).dates }));
    if (parts.length === dates.length && parts.every((part) => part.dates.length === 1)) {
      return parts.map((part, i) => ({
        text: part.clause.charAt(0).toUpperCase() + part.clause.slice(1),
        date: dates[i]!,
      }));
    }
  }
  return dates.slice(0, 1).map((date) => ({ text: sentence, date }));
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
    // Before any model is asked.
    if (input.text.length > MAX_TEXT_LENGTH) {
      throw new ValidationError(
        `The text is too long to read at once (over ${MAX_TEXT_LENGTH.toLocaleString('en-US')} characters). Paste it in parts.`,
        'text'
      );
    }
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
    const impossibleDates: Array<{ date: string; sentence: string }> = [];
    const calendar = context?.calendar;
    const defaultActor = context?.defaultActors?.[0];

    const add = (description: string, sentence: string, date: DateMatch | null): void => {
      const key = `${description}\u0000${date?.iso ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      const parties = patternParties(sentence, date?.precision ?? 'year', defaultActor);
      // An era nobody wrote is for the reviewer to confirm.
      const assumed = date?.eraAssumed;
      // So is a date the text only gives as a limit ("until 1940").
      const unsure = Boolean(assumed || date?.bound);
      events.push({
        tempId: newTempId('text'),
        description,
        actor: parties.actor,
        target: parties.target,
        timestamp: date?.iso ?? '',
        datePrecision: date?.precision,
        confidence: !date
          ? UNDATED_CONFIDENCE
          : unsure
            ? Math.min(INCOMPLETE_CONFIDENCE, parties.confidence)
            : parties.confidence,
        ...(assumed ? { eraAssumed: assumed } : {}),
        source: { type: 'text', extractedAt },
        selected: parties.sure && date !== null && !unsure,
        edited: false,
      });
    };

    const read = datesReader(text);
    for (const sentence of splitSentences(text)) {
      // In a world, "1312" is no date of its (Req 16): only its own notation is
      // read, and a sentence without one goes to the review undated.
      if (calendar) {
        const [date] = findWorldDates(sentence, calendar);
        add(date ? stripLeadingDate(sentence, date.raw) : sentence, sentence, date ?? null);
        continue;
      }
      const found = read(sentence);
      for (const date of found.impossible) {
        if (impossibleDates.length < 20) impossibleDates.push({ date, sentence });
      }
      const dates = withoutRangeEnds(sentence, found.dates);
      if (dates.length === 0) {
        skippedSentences += 1;
        if (skippedSentenceTexts.length < 20) skippedSentenceTexts.push(sentence.slice(0, 500));
        continue;
      }
      for (const part of datedParts(sentence, dates)) {
        // One date: drop it from the head of the description (the event
        // carries it). A range keeps it, or "to July 1794" would be left.
        const only = found.dates.length === 1 || part.text !== sentence;
        // A range stays in the words: its end is nowhere else.
        add(only && !part.date.range ? stripLeadingDate(part.text, part.date.raw) : part.text, part.text, part.date);
      }
    }

    return {
      ...this.toResult(events, 'text', []),
      skippedSentences,
      skippedSentenceTexts,
      ...(impossibleDates.length > 0 ? { impossibleDates } : {}),
    };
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
