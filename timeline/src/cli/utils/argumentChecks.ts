/**
 * Arguments the CLI, the engines and the MCP tools read by one rule, so none
 * of them runs a command on something other than what was typed.
 */

import { InvalidArgumentError, Option } from 'commander';
import { ValidationErrorCLI } from './exitCodes';

/**
 * A graph version as `graph rollback` takes it: `2`, or `v2` as the CLI prints
 * it. Anything else is refused; `parseInt(text) || 0` rolled "v2" and "latest"
 * back to version 0 and reported success.
 */
export function parseVersionArgument(text: string | number): number {
  const match = /^v?(\d+)$/i.exec(String(text).trim());
  const version = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(version)) {
    throw new ValidationErrorCLI(
      `Version must be a number such as 2 or v2 (got "${text}"); "graph versions <id>" lists them`
    );
  }
  return version;
}

/**
 * An option that takes a number in a range, refused otherwise ("many" and
 * "3abc" are not read as a default or as 3). The value stays the text typed.
 */
export function numberArgument(
  flags: string,
  description: string,
  range: { min?: number; max?: number; integer?: boolean }
): Option {
  return new Option(flags, description).argParser((text: string) => {
    const value = text.trim() === '' ? Number.NaN : Number(text);
    const whole = range.integer ? Number.isSafeInteger(value) : Number.isFinite(value);
    if (!whole || value < (range.min ?? -Infinity) || value > (range.max ?? Infinity)) {
      const bounds = range.max === undefined ? `of at least ${range.min}` : `from ${range.min} to ${range.max}`;
      throw new InvalidArgumentError(`Expected a ${range.integer ? 'whole ' : ''}number ${bounds}.`);
    }
    return text.trim();
  });
}
