/**
 * Signing a webhook, so its receiver can tell this server sent it and when.
 *
 * Each job's webhook has its own secret. The signature is HMAC-SHA256, keyed
 * with the secret's text, over the timestamp, a dot and the body exactly as it
 * is sent. The timestamp is inside what is signed, so an old delivery cannot
 * be replayed with a new time. `docs/api-integration.md` shows the check.
 */

import { createHmac, randomBytes } from 'crypto';
import { ValidationError } from './errors';

export const WEBHOOK_TIMESTAMP_HEADER = 'X-Althistory-Timestamp';
export const WEBHOOK_SIGNATURE_HEADER = 'X-Althistory-Signature';

/** A new secret: 256 random bits, marked as what it is. */
export function createWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

/** Refuse a secret that is no secret. The value itself is never put in the error. */
export function assertWebhookSecret(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{16,256}$/.test(value)) {
    throw new ValidationError(
      'webhookSecret must be 16 to 256 printable ASCII characters, without spaces',
      'webhookSecret'
    );
  }
}

/** The headers that sign `body` as sent at `at` (epoch milliseconds). */
export function webhookSignatureHeaders(secret: string, body: string, at: number = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(at / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return { [WEBHOOK_TIMESTAMP_HEADER]: timestamp, [WEBHOOK_SIGNATURE_HEADER]: `v1=${signature}` };
}
