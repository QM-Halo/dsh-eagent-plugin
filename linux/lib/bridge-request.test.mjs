import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchAgentRun } from './bridge-request.js';

test('busy rejection waits and retries without repeating an accepted task', async () => {
  let calls = 0;
  const response = await fetchAgentRun('http://127.0.0.1:8788/agent/run', { method: 'POST', body: '{}' }, {
    delayMs: 0,
    fetcher: async () => { calls += 1; return new Response('{}', { status: calls === 1 ? 409 : 200 }); },
  });
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
});

test('busy wait is bounded and can be cancelled before another task is sent', async () => {
  let calls = 0;
  const controller = new AbortController();
  const response = await fetchAgentRun('http://127.0.0.1:8788/agent/run', { method: 'POST' }, {
    busyTimeoutMs: 0, fetcher: async () => { calls += 1; return new Response('{}', { status: 409 }); },
  });
  assert.equal(response.status, 409);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(fetchAgentRun('http://127.0.0.1:8788/agent/run', { method: 'POST', signal: controller.signal }, {
    fetcher: async () => { calls += 1; controller.abort(); return new Response('{}', { status: 409 }); },
  }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('uncertain POST failure and non-busy HTTP errors are never resent', async () => {
  let calls = 0;
  await assert.rejects(fetchAgentRun('http://127.0.0.1:8788/agent/run', { method: 'POST' }, {
    fetcher: async () => { calls += 1; throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); },
  }));
  assert.equal(calls, 1);
  calls = 0;
  const response = await fetchAgentRun('http://127.0.0.1:8788/agent/run', { method: 'POST' }, {
    fetcher: async () => { calls += 1; return new Response('{}', { status: 500 }); },
  });
  assert.equal(response.status, 500);
  assert.equal(calls, 1);
});
