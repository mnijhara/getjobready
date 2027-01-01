// Regression checks for ai-router.cjs upstream lifecycle integrity, against a
// local stub of the Cloudflare AI proxy (no real AI calls, no keys).
// Covers: deadline covering headers+body, bounded response size, client
// disconnect aborting upstream without tripping the cooldown, no retry after
// a full timeout, preserved retries for 5xx / malformed model output, and
// upstream Retry-After backpressure (honored when short, fail-fast with a
// propagated wait when long, disconnect during backoff).
import http from 'node:http';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const routerPath = require.resolve('../ai-router.cjs');

let mode = 'ok';
let hits = 0;
const stub = http.createServer((req, res) => {
  hits += 1;
  req.resume();
  const ok = () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"text":"{\\"a\\":1}"}');
  };
  switch (mode) {
    case 'stall-body': // headers + partial body, then silence forever
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"text":"{\\"a\\":1}');
      return;
    case 'slow-headers': // slower than the 1s test deadline
      return setTimeout(ok, 2_500);
    case 'oversized':
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ result: { pad: 'x'.repeat(4_000_000) } }));
    case 'flaky-500':
      if (hits === 1) { res.writeHead(500); return res.end('boom'); }
      return ok();
    case 'bad-json-then-ok':
      if (hits === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"text":"not json at all"}');
      }
      return ok();
    case 'http-400':
      res.writeHead(400);
      return res.end('bad request');
    case 'retry-after-long': // upstream asks for 30s: never retry sooner
      res.writeHead(429, { 'Retry-After': '30' });
      return res.end('slow down');
    case 'retry-after-short': // 1s wait, then success
      if (hits === 1) { res.writeHead(429, { 'Retry-After': '1' }); return res.end('slow down'); }
      return ok();
    case 'retry-after-date': // HTTP-date form, ~2s ahead, then success
      if (hits === 1) {
        res.writeHead(503, { 'Retry-After': new Date(Date.now() + 2_000).toUTCString() });
        return res.end('busy');
      }
      return ok();
    case 'retry-after-invalid': // unparseable hint falls back to backoff
      if (hits === 1) { res.writeHead(429, { 'Retry-After': 'soon' }); return res.end('slow down'); }
      return ok();
    default:
      return ok();
  }
});
await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
process.env.AI_PROXY_URL = `http://127.0.0.1:${stub.address().port}`;
process.env.AI_REQUEST_TIMEOUT_MS = '1000';

// Fresh module per case so cooldown/failure counters never leak between them.
const freshRouter = () => {
  delete require.cache[routerPath];
  return require(routerPath);
};
const run = async (caseMode, fn) => {
  mode = caseMode;
  hits = 0;
  const started = Date.now();
  const result = await fn(freshRouter());
  return { ...result, hits, elapsed: Date.now() - started };
};
const settle = promise => promise.then(
  value => ({ ok: true, value }),
  error => ({ ok: false, code: error.code, message: error.message, retryAfterSeconds: error.retryAfterSeconds }),
);

try {
  let r = await run('ok', router => settle(router.generate('hi')));
  assert.equal(r.ok, true, 'happy path resolves');
  assert.deepEqual(r.value, { a: 1 });
  assert.equal(r.hits, 1);

  r = await run('stall-body', router => settle(router.generate('hi')));
  assert.equal(r.ok, false, 'stalled body must not hang');
  assert.equal(r.code, 'AI_TIMEOUT');
  assert.equal(r.hits, 1, 'a full timeout is not retried');
  assert.ok(r.elapsed < 2_500, `deadline covers body read (took ${r.elapsed}ms)`);

  r = await run('slow-headers', router => settle(router.generate('hi')));
  assert.equal(r.code, 'AI_TIMEOUT');
  assert.equal(r.hits, 1, 'header timeout is not retried either');
  assert.ok(r.elapsed < 2_500, `took ${r.elapsed}ms`);

  r = await run('oversized', router => settle(router.generate('hi')));
  assert.equal(r.ok, false, 'oversized upstream body is rejected');
  assert.equal(r.code, 'AI_RESPONSE_TOO_LARGE');
  assert.equal(r.hits, 1, 'oversized body is not retried');

  // Client disconnect: aborts promptly, is not an upstream failure (no
  // cooldown), and the next student request still goes through.
  mode = 'slow-headers';
  hits = 0;
  const router = freshRouter();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const started = Date.now();
  r = await settle(router.generate('hi', { signal: controller.signal }));
  assert.equal(r.code, 'AI_CLIENT_ABORTED');
  assert.ok(Date.now() - started < 1_500, 'disconnect aborts upstream promptly');
  assert.equal(router.publicStatus().healthy, true, 'disconnect must not trip the cooldown');
  mode = 'ok';
  r = await settle(router.generate('hi again'));
  assert.equal(r.ok, true, 'next request after a disconnect succeeds');

  r = await run('flaky-500', router => settle(router.generate('hi')));
  assert.equal(r.ok, true, 'transient 500 still recovers via retry');
  assert.equal(r.hits, 2);

  r = await run('bad-json-then-ok', router => settle(router.generate('hi')));
  assert.equal(r.ok, true, 'malformed model JSON still recovers via retry');
  assert.equal(r.hits, 2);

  r = await run('http-400', router => settle(router.generate('hi')));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'AI_PROXY_HTTP');
  assert.equal(r.hits, 1, 'non-retryable 4xx is not retried');

  // Long Retry-After: fail fast after ONE upstream hit (previously three
  // hits inside a second, ignoring the header), propagate the wait, and
  // cool down so the next student gets the same honest wait with no
  // upstream call at all.
  mode = 'retry-after-long';
  hits = 0;
  const busyRouter = freshRouter();
  const busyStarted = Date.now();
  r = await settle(busyRouter.generate('hi'));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'AI_UPSTREAM_RETRY_AFTER');
  assert.equal(hits, 1, 'long Retry-After is not retried inside the request');
  assert.ok(Date.now() - busyStarted < 1_000, 'long Retry-After fails fast instead of holding the request');
  assert.ok(r.retryAfterSeconds >= 29 && r.retryAfterSeconds <= 30, `wait propagated, got ${r.retryAfterSeconds}`);
  assert.equal(busyRouter.publicStatus().healthy, false);
  assert.ok(busyRouter.publicStatus().retryAfterSeconds >= 29, 'status reports the cooldown wait');
  r = await settle(busyRouter.generate('hi again'));
  assert.equal(r.code, 'AI_PROXY_COOLDOWN');
  assert.ok(r.retryAfterSeconds >= 29 && r.retryAfterSeconds <= 30, 'cooldown carries its remaining wait');
  assert.equal(hits, 1, 'cooldown makes no upstream call');

  // Short Retry-After is honored (waited out, not shortcut by the old fixed
  // 250ms sleep) and the retry then succeeds.
  r = await run('retry-after-short', router => settle(router.generate('hi')));
  assert.equal(r.ok, true, 'short Retry-After recovers via retry');
  assert.equal(r.hits, 2);
  assert.ok(r.elapsed >= 950, `Retry-After wait honored (took ${r.elapsed}ms)`);

  // HTTP-date form of Retry-After is parsed too.
  r = await run('retry-after-date', router => settle(router.generate('hi')));
  assert.equal(r.ok, true, 'HTTP-date Retry-After recovers via retry');
  assert.equal(r.hits, 2);
  assert.ok(r.elapsed >= 900, `HTTP-date wait honored (took ${r.elapsed}ms)`);

  // An unparseable hint is ignored in favour of jittered backoff.
  r = await run('retry-after-invalid', router => settle(router.generate('hi')));
  assert.equal(r.ok, true, 'invalid Retry-After falls back to backoff');
  assert.equal(r.hits, 2);
  assert.ok(r.elapsed < 1_500, `invalid hint does not stall the request (took ${r.elapsed}ms)`);

  // Disconnect during the backoff wait aborts immediately, trips no
  // cooldown, and the next student request still goes through.
  mode = 'retry-after-short';
  hits = 0;
  const backoffRouter = freshRouter();
  const backoffController = new AbortController();
  setTimeout(() => backoffController.abort(), 200);
  const backoffStarted = Date.now();
  r = await settle(backoffRouter.generate('hi', { signal: backoffController.signal }));
  assert.equal(r.code, 'AI_CLIENT_ABORTED');
  assert.ok(Date.now() - backoffStarted < 900, 'disconnect during backoff aborts promptly');
  assert.equal(hits, 1, 'no retry is sent after a disconnect during backoff');
  assert.equal(backoffRouter.publicStatus().healthy, true, 'backoff disconnect must not trip the cooldown');
  mode = 'ok';
  r = await settle(backoffRouter.generate('hi again'));
  assert.equal(r.ok, true, 'next request after a backoff disconnect succeeds');

  console.log('PASS: AI proxy deadline covers headers+body, oversized bodies are capped, client disconnect aborts without cooldown, timeouts fail fast, 5xx/malformed-output retries still recover, and upstream Retry-After is honored or propagated without retry storms.');
} finally {
  stub.closeAllConnections?.();
  stub.close();
}
