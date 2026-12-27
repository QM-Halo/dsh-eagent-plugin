import { setTimeout as delay } from 'node:timers/promises';
import { loopbackFetch } from './loopback-fetch.js';

export async function fetchAgentRun(url, options, { fetcher = globalThis.fetch, delayMs = 1500, busyTimeoutMs = 180000 } = {}) {
  const deadline = Date.now() + busyTimeoutMs;
  while (true) {
    const response = await loopbackFetch(url, options, { fetcher });
    if (response.status !== 409 || Date.now() >= deadline) return response;
    await response.body?.cancel();
    await delay(Math.min(delayMs, Math.max(0, deadline - Date.now())), undefined, { signal: options.signal });
  }
}
