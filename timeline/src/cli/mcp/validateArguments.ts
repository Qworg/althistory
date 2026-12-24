/**
 * A tool call's arguments checked against the tool's own input schema, so a
 * value is never run as something else: `"false"` was truthy and repaired a
 * graph, an object became "[object Object]", and an unknown mode or format was
 * silently replaced by the default.
 *
 * A boolean or a number sent as text is read by what it says ("false", "8");
 * anything else is refused, naming the argument.
 */

import { ValidationErrorCLI } from '../utils/exitCodes';
import type { McpToolDefinition, McpToolProperty } from './toolDefinitions';

const describe = (value: unknown): string => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

/** A list or an object some clients send as its JSON text, read; other text as it is. */
function fromJsonText(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function readValue(name: string, property: McpToolProperty, given: unknown): unknown {
  // Text that a number says as well (a version: 2 or "v2").
  if (Array.isArray(property.type)) {
    if (typeof given === 'number' && Number.isSafeInteger(given) && given >= 0) return String(given);
    return readValue(name, { ...property, type: 'string' }, given);
  }
  const value = property.type === 'array' || property.type === 'object' ? fromJsonText(given) : given;
  const refuse = (expected: string): never => {
    throw new ValidationErrorCLI(`${name} must be ${expected} (got ${describe(value)})`);
  };
  const range = (): string => {
    const kind = property.type === 'integer' ? 'a whole number' : 'a number';
    const { minimum, maximum } = property;
    if (minimum !== undefined && maximum !== undefined) return `${kind} from ${minimum} to ${maximum}`;
    return minimum !== undefined ? `${kind} of at least ${minimum}` : kind;
  };
  switch (property.type) {
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (text === 'true' || text === 'false') return text === 'true';
      return refuse('true or false');
    }
    case 'number':
    case 'integer': {
      const number =
        typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
      if (
        !Number.isFinite(number) ||
        (property.type === 'integer' && !Number.isSafeInteger(number)) ||
        number < (property.minimum ?? -Infinity) ||
        number > (property.maximum ?? Infinity)
      ) {
        return refuse(range());
      }
      return number;
    }
    case 'array': {
      // Month names are also read one per line or separated by commas (`calendarFrom`).
      if (name === 'monthNames' && typeof value === 'string') return value;
      if (!Array.isArray(value)) return refuse('a list');
      if (property.items?.type === 'string' && !value.every((item) => typeof item === 'string')) {
        return refuse('a list of text');
      }
      return value;
    }
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : refuse('an object');
    default: {
      if (typeof value !== 'string') return refuse('text');
      if (property.enum && !property.enum.includes(value)) return refuse(`one of ${property.enum.join(', ')}`);
      return value;
    }
  }
}

/** The call's arguments as the schema types them; an argument left empty is left out. */
export function readArguments(tool: McpToolDefinition, args: unknown): Record<string, unknown> {
  if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
    throw new ValidationErrorCLI(`${tool.name} takes its arguments as an object`);
  }
  const given = (args ?? {}) as Record<string, unknown>;
  const { properties, required = [] } = tool.inputSchema;
  const unknown = Object.keys(given).filter((key) => !Object.prototype.hasOwnProperty.call(properties, key));
  if (unknown.length > 0) {
    const takes = Object.keys(properties);
    throw new ValidationErrorCLI(
      `${tool.name} does not take ${unknown.map((key) => `"${key}"`).join(', ')}. ` +
        (takes.length > 0 ? `It takes: ${takes.join(', ')}` : 'It takes no arguments')
    );
  }
  const empty = (value: unknown): boolean => value === undefined || value === null || value === '';
  const missing = required.filter((key) => empty(given[key]));
  if (missing.length > 0) {
    throw new ValidationErrorCLI(`${tool.name} needs ${missing.map((key) => `"${key}"`).join(', ')}`);
  }
  const read: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(given)) {
    if (!empty(value)) read[key] = readValue(key, properties[key], value);
  }
  return read;
}
