import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// ghl-client.js refuses to load without these. fetch is replaced below, so nothing reaches GHL.
process.env.GHL_API_TOKEN ||= 'test';
process.env.GHL_LOCATION_ID ||= 'test';
process.env.DOTENV_CONFIG_QUIET = 'true';
process.env.GHL_RATE_LIMIT_BASE_MS = '1';
process.env.GHL_RATE_LIMIT_RETRIES = '3';

const { getContactById, retryDelayMs, RateLimitedError } = await import('../ghl-client.js');
const { assertContactAccess, AccessDeniedError } = await import('../access.js');
const { registerTools } = await import('../tools.js');

const realFetch = globalThis.fetch;
let calls;

/** fetch answers 429 `limited` times, then returns the contact. Infinity: always 429. */
function stubFetch(limited, contact = { id: 'c1', firstName: 'Greg', assignedTo: 'u-cheryl' }) {
  calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls <= limited) return new Response('{"statusCode":429,"message":"Too Many Requests"}', { status: 429 });
    return new Response(JSON.stringify({ contact }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const cheryl = { name: 'Cheryl Hazel', role: 'broker', ghlUserId: 'u-cheryl' };

describe('GHL rate limits (429)', () => {
  let warn;
  beforeEach(() => {
    warn = console.warn;
    console.warn = () => {};
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.warn = warn;
  });

  test('waits and retries, then returns the answer', async () => {
    stubFetch(2);
    const contact = await getContactById('c1');
    assert.equal(contact.id, 'c1');
    assert.equal(calls, 3);
  });

  test('gives up after the retries with RateLimitedError', async () => {
    stubFetch(Infinity);
    await assert.rejects(getContactById('c1'), (err) => err instanceof RateLimitedError && /^Rate-limited:/.test(err.message));
    assert.equal(calls, 4); // first try + 3 retries
  });

  test('the ownership check reports a rate limit as rate-limited, never access denied', async () => {
    stubFetch(Infinity);
    await assert.rejects(assertContactAccess('c1', cheryl), (err) => {
      assert.ok(!(err instanceof AccessDeniedError), 'must not be access denied');
      assert.ok(err instanceof RateLimitedError);
      return true;
    });
  });

  test('the ownership check still passes once GHL answers', async () => {
    stubFetch(1);
    await assertContactAccess('c1', cheryl);
  });

  test('get_contact_notes fails with "Rate-limited", not "Access denied"', async () => {
    const handlers = {};
    registerTools({ tool: (name, ...rest) => (handlers[name] = rest.at(-1)) }, cheryl);
    stubFetch(Infinity);
    await assert.rejects(handlers.get_contact_notes({ contactId: 'c1' }), (err) => {
      assert.match(err.message, /^Rate-limited:/);
      assert.doesNotMatch(err.message, /access denied/i);
      return true;
    });
  });

  test('backoff doubles, follows Retry-After, and is capped', () => {
    process.env.GHL_RATE_LIMIT_BASE_MS = '2000';
    try {
      const noJitter = () => 0;
      assert.deepEqual([0, 1, 2, 3, 4].map((a) => retryDelayMs(a, null, noJitter)), [2000, 4000, 8000, 16000, 16000]);
      assert.equal(retryDelayMs(0, '5', noJitter), 5000);
      assert.equal(retryDelayMs(0, '120', noJitter), 16000);
      assert.ok(retryDelayMs(0, null, () => 0.999) < 3000);
    } finally {
      process.env.GHL_RATE_LIMIT_BASE_MS = '1';
    }
  });
});
