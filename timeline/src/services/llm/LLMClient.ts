/**
 * LLM client contract and shared response parsing (spec Req 10).
 *
 * Provider implementations (`OpenAIClient`, `AnthropicClient`) only translate
 * request/response shapes; the parsing of the model's JSON payload to
 * `{@link ExtractedEvent}`s lives here so both providers share one validator.
 *
 * The provider implementations additionally expose `suggestRelationships`
 * (wired: `TextExtractor` calls it on the LLM path) and `enrichDescription`
 * (NOT wired into any production path yet -- see the disclosure in
 * `../ingestion/index.ts`).
 */

import { createLogger } from '@/utils/logger';
import { type WorldCalendarSet, readWorldTimestamp } from '@althistory/calendar';
import { ExtractedEvent, ExtractedRelationship, ExtractionContext, ExtractionSource } from '../ingestion/types';
import { JsonValue, parseJsonBody } from '../ingestion/http';
import { newTempId } from '../ingestion/ids';

export interface LLMConfig {
  enabled: boolean;
  provider: 'openai' | 'anthropic' | 'none';
  model?: string;
  maxTokens?: number;
  temperature?: number;
  timeout?: number;
}

export interface LLMClient {
  readonly provider: string;

  extractEvents(text: string, context?: ExtractionContext): Promise<ExtractedEvent[]>;
  /** `context.calendar`, when given, is how the events' dates are shown to the model. */
  suggestRelationships(events: ExtractedEvent[], context?: ExtractionContext): Promise<ExtractedRelationship[]>;
  enrichDescription(event: ExtractedEvent): Promise<string>;
}

/** Raised when a model response cannot be parsed into extractable entities. */
export class LLMResponseParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LLMResponseParseError';
  }
}

/**
 * The provider did not answer: a refused key, a retired or unknown model, a
 * rate limit that outlasted the SDK's retries, a network failure. The message
 * names the provider and the model, so a caller can say why the model was not used.
 */
export class LLMRequestError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'LLMRequestError';
    if (options && 'cause' in options) (this as { cause?: unknown }).cause = options.cause;
  }
}

const llmLogger = createLogger('LLMClient');

/**
 * A provider's failed request, said safely: the provider, the model, the
 * status and a short reason, with anything that looks like a key taken out.
 * The provider's own text (an OpenAI 401 quotes the key's last characters)
 * goes to the server's log, not to a result an API client reads.
 */
export function requestFailure(provider: string, model: string, error: unknown): LLMRequestError {
  llmLogger.warn('Language model request failed', {
    provider,
    model,
    error: error instanceof Error ? error.message : String(error),
  });
  const rawStatus = (error as { status?: unknown } | null)?.status;
  const status =
    typeof rawStatus === 'number'
      ? rawStatus
      : typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus)
        ? Number(rawStatus)
        : undefined;
  const reason =
    status === 401 || status === 403
      ? `${status}: the provider refused the API key`
      : safeErrorText(error instanceof Error ? error.message : String(error));
  return new LLMRequestError(`${provider} request to ${model} failed: ${reason}`, { cause: error });
}

/** The most of a provider's error text that is read (and shown): enough for any reason, and a bound on the work. */
const SAFE_TEXT_INPUT_LIMIT = 4096;

/** A field named for what it counts (`max_tokens`, `prompt_tokens`, `tokens`), whose value is a number, not a secret. */
const COUNTS_TOKENS = /tokens$/i;

/**
 * Error text with anything that looks like a credential taken out, on one
 * line, at most 240 characters: provider keys and tokens by their prefixes
 * (`sk-`, `sk_live_`, `ghp_`, `github_pat_`, `AIza`, `AKIA`, `xoxb-`, ...),
 * whatever follows `Authorization:` or `Proxy-Authorization:` up to the end
 * of the line or the quote, credential query parameters, `name=value` and
 * `"name": "value"` pairs (escaped JSON too) whose name holds key, secret,
 * token, password or credential anywhere in it, a URL's userinfo, and any
 * long run of letters and digits (32 characters or more). Kept: the number a
 * token count holds (`max_tokens: 64000`, `prompt_tokens=1234`; any other
 * value of such a name, and a number under any other credential name, is
 * taken out) and a `model` field's name (`anthropic/claude-3-5-sonnet-20241022`).
 *
 * Only the first 4 KB is read, so the work is bounded whatever a provider
 * sends back; every pattern's own repetition is bounded too.
 */
export function safeErrorText(text: string): string {
  const capped = text.length > SAFE_TEXT_INPUT_LIMIT ? `${text.slice(0, SAFE_TEXT_INPUT_LIMIT)}…` : text;
  const redacted = capped
    // A URL's userinfo (https://user:password@host).
    .replace(/\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@"'\\]{1,200}@/gi, '$1[redacted]@')
    // Authorization headers: the scheme and the credential, to the end of the line or the quote.
    .replace(/\b((?:proxy-)?authorization)(\\?["']?[ \t]*[:=][ \t]*\\?["']?)[^"'\\\r\n]+/gi, '$1$2[redacted]')
    .replace(/\b(bearer|basic)[ \t]+[A-Za-z0-9+/_.~=*-]{1,500}/gi, '$1 [redacted]')
    // Query parameters that carry a credential.
    .replace(
      /([?&](?:key|api[_-]?key|apikey|token|access[_-]?token|auth|sig|signature|secret|password)=)[^&\s"'#\\]+/gi,
      '$1[redacted]'
    )
    // name=value and "name": "value" pairs whose name says what they hold, anywhere in it.
    .replace(
      /\b([A-Za-z0-9_-]{0,40}?(?:api[_-]?key|apikey|secret|token|password|passwd|credential)[A-Za-z0-9_-]{0,40})(\\?["']?[ \t]*[:=][ \t]*\\?["']?)([^\s"'\\,}&]+)/gi,
      (whole: string, name: string, separator: string, value: string) =>
        // Only a count of tokens (`max_tokens: 64000`) is kept, and only when it is a number.
        COUNTS_TOKENS.test(name) && /^\d+(?:\.\d+)?$/.test(value) ? whole : `${name}${separator}[redacted]`
    )
    // Keys and tokens by their prefixes.
    .replace(/\b(?:sk|pk|rk|tok)[-_][A-Za-z0-9_*.-]{4,200}/g, '[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{8,200}/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,200}/g, '[redacted]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]')
    // Any long run of letters and digits (hex, base64), unless it is a model's name.
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, (run: string, offset: number, whole: string) =>
      /\bmodel\\?["']?[ \t]*[:=][ \t]*\\?["']?$/i.test(whole.slice(Math.max(0, offset - 24), offset))
        ? run
        : '[redacted]'
    )
    .replace(/\s+/g, ' ')
    .trim();
  return redacted.length > 240 ? `${redacted.slice(0, 239)}…` : redacted;
}

/**
 * The model ran out of output tokens before it finished its answer. Reported
 * as itself rather than as the parse error a cut-off JSON document would raise.
 */
export class LLMOutputTruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LLMOutputTruncatedError';
  }
}

/** The model declined the request (Anthropic's `refusal` stop reason, with its category when given; OpenAI's content filter). */
export class LLMRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LLMRefusalError';
  }
}

/**
 * Why a model call failed, as one line for a result's `llmError` or a CLI
 * message. The clients' own errors are already safe to show; any other
 * error's text has key-like strings taken out and is shortened.
 */
export function describeLLMError(error: unknown): string {
  if (error instanceof LLMRequestError || error instanceof LLMOutputTruncatedError || error instanceof LLMRefusalError)
    return error.message;
  return safeErrorText(error instanceof Error ? error.message : String(error));
}

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strip a leading/trailing markdown code fence from model text. */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** Parse a JSON payload that may be a raw string, or an already-parsed value. */
export function coerceJsonPayload(payload: string | JsonValue): JsonValue {
  if (typeof payload === 'string') {
    return parseJsonBody(stripCodeFence(payload), 'LLM response');
  }
  return payload;
}

function asNumber(value: JsonValue | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asString(value: JsonValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

/** Items may be under `events` or the payload may be the array itself. */
function extractItems(payload: JsonValue, key: string): JsonValue[] {
  if (Array.isArray(payload)) return payload;
  if (isJsonObject(payload) && Array.isArray(payload[key])) return payload[key];
  throw new LLMResponseParseError(`LLM response did not contain a "${key}" array`);
}

/**
 * Convert a model's event JSON into {@link ExtractedEvent}s.
 *
 * Entries missing a description or a parseable timestamp are dropped rather
 * than coerced: an entity that `ImportService` would reject is worse than
 * returning fewer. A caller can compare counts to detect that.
 *
 * An entry with an empty actor or target is kept but returned unselected. The
 * prompt tells the model to leave an unstated field empty, and
 * `validateExtraction` / `ImportService` reject an empty actor or target, so a
 * selected row would make a default approve fail. Unselected keeps the model's
 * dated event visible for the reviewer to complete without importing it by
 * default.
 */
export function parseExtractedEvents(
  payload: JsonValue,
  source: ExtractionSource,
  calendar?: WorldCalendarSet
): ExtractedEvent[] {
  const items = extractItems(payload, 'events');
  const events: ExtractedEvent[] = [];

  for (const item of items) {
    if (!isJsonObject(item)) continue;

    const description = asString(item.description).trim();
    // ISO 8601, read once here as the app and the review read it, and kept as
    // toISOString's spelling, which everything downstream reads alike: a
    // zone-less "1870-02-14 09:30" is 09:30 UTC on any server. A month or a
    // year alone ("1871-03") is stored as its first day with its precision,
    // as the text extractor stores one.
    // In a world calendar's notation first ("Thaw 4, 312 AR"), then ISO 8601.
    const read = readWorldTimestamp(calendar, asString(item.timestamp));
    if (!description || !read) continue;

    const actor = asString(item.actor).trim();
    const target = asString(item.target).trim();

    events.push({
      tempId: newTempId('llm'),
      description,
      actor,
      target,
      timestamp: read.iso,
      ...(read.precision !== 'day'
        ? { datePrecision: read.precision, ...(read.calendar ? { dateCalendar: read.calendar } : {}) }
        : {}),
      confidence: Math.max(0, Math.min(1, asNumber(item.confidence, 0.5))),
      source,
      selected: actor.length > 0 && target.length > 0,
      edited: false,
    });
  }

  return events;
}

export interface ParsedRelationship {
  causeIndex: number;
  effectIndex: number;
  weight: number;
  confidence: number;
  reasoning: string;
}

/** Convert a model's relationship JSON. `cause`/`effect` are event indices. */
export function parseRelationshipPayload(payload: JsonValue): ParsedRelationship[] {
  const items = extractItems(payload, 'relationships');
  const relationships: ParsedRelationship[] = [];

  for (const item of items) {
    if (!isJsonObject(item)) continue;
    const cause = item.cause;
    const effect = item.effect;
    if (typeof cause !== 'number' || typeof effect !== 'number') continue;
    relationships.push({
      causeIndex: cause,
      effectIndex: effect,
      weight: Math.max(0, Math.min(1, asNumber(item.weight, 0.5))),
      confidence: Math.max(0, Math.min(1, asNumber(item.confidence, 0.5))),
      reasoning: asString(item.reasoning),
    });
  }

  return relationships;
}

/** Parse a model response that returns a plain string (description enrichment). */
export function parseDescriptionPayload(payload: JsonValue): string {
  if (typeof payload === 'string') return payload.trim();
  if (isJsonObject(payload) && typeof payload.description === 'string') {
    return payload.description.trim();
  }
  throw new LLMResponseParseError('LLM response did not contain a description');
}
