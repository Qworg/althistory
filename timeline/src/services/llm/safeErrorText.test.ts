/**
 * A provider's error text is shown to API clients in `llmError` (#61), so a
 * credential quoted in it -- a key in a URL, an echoed Authorization header,
 * a token -- must not survive. The model's own reason must.
 */
import { describe, expect, it } from 'vitest';
import { processorMs } from '@/test/processorMs';
import { requestFailure, safeErrorText } from './LLMClient';

/** A small seeded generator, so a failure names the case that broke. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
const run = (random: () => number, alphabet: string, length: number): string =>
  Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const HEX = '0123456789abcdef';
const BASE64 = `${ALNUM}+/`;

/** A secret of one of the shapes providers and proxies put in error text, and the text around it. */
const SHAPES: ReadonlyArray<(random: () => number) => { secret: string; text: string }> = [
  (r) => {
    const secret = `sk-proj-${run(r, ALNUM, 24)}`;
    return { secret, text: `Incorrect API key provided: ${secret}.` };
  },
  (r) => {
    const secret = `sk-ant-api03-${run(r, ALNUM, 20)}`;
    return { secret, text: `{"x-api-key":"${secret}"}` };
  },
  (r) => {
    const secret = `sk_live_${run(r, ALNUM, 16)}`;
    return { secret, text: `key "${secret}" invalid` };
  },
  (r) => {
    const secret = `AIza${run(r, ALNUM, 35)}`;
    return { secret, text: `GET https://gen.example/v1/models?key=${secret}&alt=json failed` };
  },
  (r) => {
    const secret = run(r, BASE64, 24);
    return { secret, text: `{"Authorization":"Basic ${secret}"}` };
  },
  (r) => {
    const secret = run(r, ALNUM, 20);
    return { secret, text: `Authorization = 'Bearer ${secret}'` };
  },
  (r) => {
    const secret = `tok_live_${run(r, ALNUM, 12)}`;
    return { secret, text: `Proxy-Authorization: ${secret}` };
  },
  (r) => {
    const secret = run(r, HEX, 32 + Math.floor(r() * 32));
    return { secret, text: `bad token ${secret} in request` };
  },
  (r) => {
    const secret = `ghp_${run(r, ALNUM, 36)}`;
    return { secret, text: `token=${secret}` };
  },
  (r) => {
    const secret = `github_pat_${run(r, ALNUM, 40)}`;
    return { secret, text: `push refused for ${secret}` };
  },
  (r) => {
    const secret = run(r, ALNUM, 12);
    return { secret, text: `OPENAI_API_KEY=${secret} not valid` };
  },
  (r) => {
    const secret = run(r, ALNUM, 10);
    return { secret, text: `?access_token=${secret}` };
  },
  (r) => {
    const secret = `AKIA${run(r, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0234567', 16)}`;
    return { secret, text: `signed with ${secret}` };
  },
  (r) => {
    const secret = `xoxb-${run(r, ALNUM, 24)}`;
    return { secret, text: `slack said ${secret}` };
  },
];

const AROUND = ['', '400 ', '502 upstream: ', 'Error: request failed. ', '{"error":{"message":"'];

describe('safeErrorText', () => {
  it('takes out the credential in each case the review found', () => {
    const cases: Array<[string, string]> = [
      ['400 bad request for https://gen.example/v1/models?key=AIzaSyD-abcdefghijklmnopqrstuvwxyz012', 'AIzaSyD'],
      ['502 {"echo":{"headers":{"Authorization":"Basic dXNlcjpzZWNyZXRwYXNz"}}}', 'dXNlcjpzZWNyZXRwYXNz'],
      ['500 upstream: {"x-api-key":"sk-ant-api03-AAAAAAAABBBBBBB"}', 'AAAAAAAABBBBBBB'],
      ['error api-key: 0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef'],
      ['bad token 0123456789abcdef0123456789abcdef in request', '0123456789abcdef0123456789abcdef'],
      ["proxy said: Authorization = 'Bearer sk-proj-aaaaaaaaaaaa'", 'aaaaaaaaaaaa'],
      ['header Proxy-Authorization: tok_live_abcdefghijkl', 'abcdefghijkl'],
      ['OPENAI_API_KEY=sk-proj-abcdef123456 not valid', 'abcdef123456'],
      ['key "sk_live_abcdefghijklmn" invalid', 'abcdefghijklmn'],
      ['token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ghp_'],
    ];
    for (const [text, secret] of cases) expect(safeErrorText(text), text).not.toContain(secret);
  });

  it('never lets a generated credential through, wherever it sits in the text (property)', () => {
    for (let seed = 1; seed <= 600; seed++) {
      const random = generator(seed);
      const { secret, text } = pick(random, SHAPES)(random);
      const message = `${pick(random, AROUND)}${text}${pick(random, ['', ' (request id req_1)', '"}}'])}`;
      expect(safeErrorText(message), `seed ${seed}: ${message}`).not.toContain(secret);
    }
  });

  it('takes out what the third review found: any Authorization scheme, escaped JSON, a name holding "secret" anywhere', () => {
    const cases: Array<[string, string]> = [
      ['Authorization: ApiKey abcd1234efgh', 'abcd1234efgh'],
      ['{\\"api_key\\":\\"abcd1234efgh\\"}', 'abcd1234efgh'],
      ['aws_secret_access_key=abc/def+ghi', 'abc/def+ghi'],
      ['x-goog-api-key: shortkey123', 'shortkey123'],
      ['password=hunter2&next=1', 'hunter2'],
    ];
    for (const [text, secret] of cases) expect(safeErrorText(text), text).not.toContain(secret);
  });

  it('takes out what the fourth review found: a number under a credential name, a token list, a short bearer, URL userinfo', () => {
    const cases: Array<[string, string]> = [
      ['password=12345678 pin: 987654', '12345678'],
      ['api_key=98765432101234', '98765432101234'],
      ['refresh_tokens=ya29.a0AfH6SM abc', 'ya29'],
      ['{"auth_tokens":"abcDEF123456"}', 'abcDEF123456'],
      ['Authorization Bearer abc123', 'abc123'],
      ['https://user:hunter2@example.com/v1', 'hunter2'],
    ];
    for (const [text, secret] of cases) expect(safeErrorText(text), text).not.toContain(secret);
    expect(safeErrorText('https://user:hunter2@example.com/v1')).toBe('https://[redacted]@example.com/v1');
  });

  it('keeps the numbers a token limit is about, and a model named with a slash', () => {
    const kept = [
      '400 invalid_request_error: max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for claude-haiku-5-5',
      'prompt_tokens=1234 completion_tokens=16384 total_tokens=17618',
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
      'token limit exceeded: tokens: 5000',
      'model: anthropic/claude-3-5-sonnet-20241022 not found',
    ];
    for (const text of kept) expect(safeErrorText(text)).toBe(text);
  });

  it('reads at most 4 KB, so a long run of text cannot hold the event loop', async () => {
    for (const text of ['a-'.repeat(500_000), 'a_'.repeat(500_000), 'x='.repeat(500_000), 'token '.repeat(170_000)]) {
      let result = '';
      expect(await processorMs(() => (result = safeErrorText(text)))).toBeLessThan(200);
      expect(result.length).toBeLessThanOrEqual(240);
    }
  });

  it("keeps the model's own reason readable", () => {
    expect(
      safeErrorText(
        '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-3-5-haiku-latest"}}'
      )
    ).toBe('404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-3-5-haiku-latest"}}');
    expect(safeErrorText('429 Rate limit reached for gpt-4o-mini in organization on tokens per min')).toBe(
      '429 Rate limit reached for gpt-4o-mini in organization on tokens per min'
    );
  });

  it('reads a status given as text, so a refused key is still only said to be refused', () => {
    const refused = Object.assign(new Error('401 Incorrect API key provided: sk-proj-****WXYZ'), { status: '401' });
    expect(requestFailure('OpenAI', 'gpt-4o-mini', refused).message).toBe(
      'OpenAI request to gpt-4o-mini failed: 401: the provider refused the API key'
    );
  });
});
