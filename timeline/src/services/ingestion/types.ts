/**
 * Shared models and the extractor contract for web ingestion
 * (Requirements 7-10 of `docs/specs/input-output-system.md`).
 *
 * They are deliberately kept independent of Express and of the import
 * pipeline so every source can be exercised against recorded fixtures without
 * a network call.
 */

import { DataSource } from '../ExportService';
import type { WorldCalendarSet } from '@althistory/calendar';

/** Which source produced an extracted entity. */
export type ExtractionSourceType = 'wikipedia' | 'wikidata' | 'text' | 'llm';

/** Where an entity came from, recorded on every extracted entity. */
export interface ExtractionSource {
  type: ExtractionSourceType;
  url?: string;
  articleTitle?: string;
  wikidataId?: string;
  extractedAt: string;
}

export interface ExtractedEvent {
  tempId: string;
  description: string;
  actor: string;
  target: string;
  /** Empty when no date was read: the reviewer gives one before the row can be imported. */
  timestamp: string;
  /**
   * How much of `timestamp` the source actually stated. "In March 1871" is
   * `month`: the timestamp is 1871-03-01 because a timestamp needs a day, but
   * the day was never given. Absent means a full date (or unknown).
   */
  datePrecision?: 'day' | 'month' | 'year';
  /** The world calendar a month or year was given in ("Flooding 312 TC" is the Tide-count's). */
  dateCalendar?: string;
  /** The year was written with no BC or AD and under four digits: the era it was read with. */
  eraAssumed?: 'BC' | 'AD';
  confidence: number;
  source: ExtractionSource;
  /** Whether the reviewer has selected this entity for import. */
  selected: boolean;
  /** Whether the reviewer changed any field. */
  edited: boolean;
}

export interface ExtractedArc {
  tempId: string;
  name: string;
  description: string;
  start_time: string;
  end_time: string;
  level: number;
  confidence: number;
  source: ExtractionSource;
  selected: boolean;
  edited: boolean;
}

export interface ExtractedRelationship {
  tempId: string;
  causeEventTempId: string;
  effectEventTempId: string;
  weight: number;
  confidence: number;
  reasoning: string;
  source: ExtractionSource;
  selected: boolean;
}

export interface ExtractionResult {
  events: ExtractedEvent[];
  arcs: ExtractedArc[];
  relationships: ExtractedRelationship[];
  sources: DataSource[];
  overallConfidence: number;
  /**
   * Text extraction by pattern: sentences of the input that held no date the
   * patterns recognise, and so produced no event. Reported so the review can
   * say what was left out instead of dropping it silently.
   */
  skippedSentences?: number;
  /** The skipped sentences, up to 20, so a reviewer can see and date them. */
  skippedSentenceTexts?: string[];
  /** Dates written in full that do not exist ("31 February 1900"), up to 20: reported, never changed. */
  impossibleDates?: Array<{ date: string; sentence: string }>;
  /**
   * Why the language model's answer was not used, or not all of it: the
   * provider refused the request (a retired model, a bad key, a rate limit
   * past the retries), the answer was cut off at the token limit, or the
   * model declined. Set when a configured model failed and the extraction fell
   * back to patterns (or kept the model's events without its links), so the
   * CLI, the API and the review can say the model was not used, and why.
   * Absent when the model answered, or when no model was configured.
   */
  llmError?: string;
  /**
   * Wikidata: rows the query returned that became no event, counted by why
   * (no date, an unreadable one, one beyond the timeline, one outside the
   * requested range, or a confidence below the minimum). Absent when every row was kept.
   */
  droppedRows?: DroppedRows;
}

export type DroppedRowReason =
  | 'no-date'
  | 'unreadable'
  | 'before-timeline'
  | 'after-timeline'
  | 'outside-range'
  | 'below-confidence';

export interface DroppedRows {
  /** Every row left out. */
  total: number;
  /** One entry per reason that occurred, most common first. */
  reasons: Array<{
    reason: DroppedRowReason;
    /** Wikidata results (one per binding of the answer, so one per place of an item). */
    count: number;
    /** How many distinct items those results belong to. */
    items: number;
    /** Wikidata ids of those items, the first ten. */
    itemIds: string[];
    /** The reason as it completes "N Wikidata results were left out: ...". */
    description: string;
  }>;
}

/** Optional hints that improve extraction accuracy (spec Req 9.4). */
export interface ExtractionContext {
  defaultTimeRange?: { start: string; end: string };
  defaultActors?: string[];
  knownEntities?: string[];
  locale?: string;
  instructions?: string;
  /**
   * The graph's world calendars, when it has them: the model writes dates in
   * the world's notation, and they are read with these (`readWorldTimestamp`).
   */
  calendar?: WorldCalendarSet;
}

export interface ValidationIssue {
  entityTempId: string;
  entityType: 'event' | 'arc' | 'relationship';
  severity: 'error' | 'warning';
  message: string;
}

/** Result of an extraction, held for review before import. */
export interface IngestionPreview {
  jobId: string;
  /** 'imported' says the entities are in a graph already, and the extraction is empty. */
  status: 'extracting' | 'review' | 'importing' | 'imported' | 'failed';
  extraction: ExtractionResult;
  validationIssues: ValidationIssue[];
}

/**
 * A source is interchangeable behind this interface: the orchestrator selects
 * one by `sourceType` and calls `extract`. Adding a source means implementing
 * this interface, not editing the orchestrator's branches (though the request
 * union in the orchestrator still names the supported source types).
 */
export interface Extractor<TInput> {
  readonly sourceType: ExtractionSourceType;
  extract(input: TInput, context?: ExtractionContext): Promise<ExtractionResult>;
}

export interface WikipediaExtractionInput {
  url: string;
  options?: {
    followLinks?: boolean;
    /** Clamped to the spec maximum of 3. */
    linkDepth?: number;
    /** Regular expression (as a string) applied to linked article titles. */
    linkFilter?: string;
    /** Upper bound on pages fetched when link following is enabled. */
    maxPages?: number;
  };
}

export interface WikidataExtractionInput {
  queryType: 'historical-events' | 'person-timeline' | 'custom';
  parameters?: Record<string, string>;
  customQuery?: string;
  limit?: number;
}

export interface TextExtractionInput {
  text: string;
  /** Ask the configured LLM to attempt extraction first (spec Req 9.2). */
  useLLM?: boolean;
}

export type IngestionRequest =
  | { source: 'wikipedia'; wikipedia: WikipediaExtractionInput }
  | { source: 'wikidata'; wikidata: WikidataExtractionInput }
  | { source: 'text'; text: TextExtractionInput };

/** Response returned by the synchronous ingest endpoints. */
export interface IngestResponse extends IngestionPreview {
  estimatedPages?: number;
}
