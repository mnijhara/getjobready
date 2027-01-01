const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.7-flash';
const WORKER_URL = (process.env.AI_PROXY_URL || 'https://getjobready-ai-proxy.mnijhara.workers.dev').replace(/\/$/, '');
const GENERATE_URL = `${WORKER_URL}/generate`;

// Gemini keys live in the Cloudflare Worker. GetJobReady never receives or stores them.
let workerFailures = 0;
let workerCooldownUntil = 0;
let workerRequests = 0;
let lastWorkerUse = 0;

function configured() { return Boolean(WORKER_URL); }
const cooldownRemainingSeconds = () => Math.max(0, Math.ceil((workerCooldownUntil - Date.now()) / 1000));
function publicStatus() {
  const healthy = Date.now() >= workerCooldownUntil;
  return {
    configured: configured(),
    healthy: configured() && healthy,
    router: 'Cloudflare AI proxy with automatic failover',
    requests: workerRequests,
    lastRequestAt: lastWorkerUse || null,
    retryAfterSeconds: healthy ? 0 : cooldownRemainingSeconds(),
  };
}
function markFailure(status, retryAfterMs = null) {
  workerFailures += 1;
  const baseSeconds = status === 429 ? Math.min(90, 10 * workerFailures) : status === 401 || status === 403 ? 300 : 15;
  // An upstream Retry-After is the earliest moment a retry may succeed, so
  // the cooldown must not end before it. Cap it at the existing 300s auth
  // ceiling so a bogus/absurd header cannot lock AI out for hours.
  const hintedSeconds = Number.isFinite(retryAfterMs) ? Math.min(300, Math.ceil(retryAfterMs / 1000)) : 0;
  workerCooldownUntil = Date.now() + Math.max(baseSeconds, hintedSeconds) * 1000;
}
function markSuccess() {
  workerFailures = 0;
  workerCooldownUntil = 0;
}
function parseJson(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try { return JSON.parse(cleaned); } catch { throw new Error('Gemini returned invalid JSON'); }
}
function extractText(data) {
  if (typeof data === 'string') return data;
  if (data?.candidates?.[0]?.content?.parts) return data.candidates[0].content.parts.map(p => p.text || '').join('');
  if (typeof data?.text === 'string') return data.text;
  if (typeof data?.output === 'string') return data.output;
  if (typeof data?.response === 'string') return data.response;
  if (typeof data?.result === 'string') return data.result;
  if (data?.result && typeof data.result === 'object') return JSON.stringify(data.result);
  return '';
}

// Backoff waits must also stop when the student disconnects: sleeping
// through a disconnect only delays the abort classification and holds the
// request (and its socket) for nobody.
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(codedError('Client disconnected', 'AI_CLIENT_ABORTED'));
  const onAbort = () => { clearTimeout(timer); reject(codedError('Client disconnected', 'AI_CLIENT_ABORTED')); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});
// Equal jitter (AWS Architecture Blog, "Exponential Backoff and Jitter"):
// keep half the exponential backoff, randomize the other half, so students
// who failed together do not retry in lockstep and recreate the spike.
const jitteredBackoffMs = (attempt, baseMs) => {
  const ceiling = baseMs * 2 ** (attempt - 1);
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
};
// Retry-After (RFC 9110 section 10.2.3) is delay-seconds or an HTTP-date.
// Anything else is ignored rather than guessed at.
const parseRetryAfterMs = (header, now = Date.now()) => {
  const value = String(header || '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
};
// The deadline must cover the whole upstream exchange, headers AND body:
// clearing it when headers arrive let a slow-drip body hang a student's
// request forever, and the body was buffered unbounded. Both limits are
// env-tunable for operations/testing but clamped so a bad value cannot
// disable them. maxOutputTokens caps replies at ~6k tokens, so 2MB is
// generous headroom for the JSON envelope.
const clampEnvInt = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};
const REQUEST_TIMEOUT_MS = clampEnvInt(process.env.AI_REQUEST_TIMEOUT_MS, 25_000, 1_000, 120_000);
const MAX_RESPONSE_BYTES = clampEnvInt(process.env.AI_MAX_RESPONSE_BYTES, 2_000_000, 65_536, 16_000_000);
// Longest upstream Retry-After we will wait out inside a student's request.
// Beyond this, fail fast and tell the student when to retry instead of
// holding the request open (or retrying sooner than upstream asked).
const MAX_RETRY_WAIT_MS = clampEnvInt(process.env.AI_MAX_RETRY_WAIT_MS, 2_000, 100, 10_000);

const codedError = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra });

// Stream the upstream body with a hard byte cap instead of buffering an
// arbitrary amount into memory before any size check could run.
async function readBodyCapped(response) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
      throw codedError('AI proxy response too large', 'AI_RESPONSE_TOO_LARGE');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw codedError('AI proxy response too large', 'AI_RESPONSE_TOO_LARGE');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function generate(prompt, options = {}) {
  if (!configured()) throw Object.assign(new Error('AI_NOT_CONFIGURED'), { code: 'AI_NOT_CONFIGURED' });
  if (options.signal?.aborted) throw codedError('Client disconnected', 'AI_CLIENT_ABORTED');
  if (Date.now() < workerCooldownUntil) {
    throw codedError('AI_PROXY_COOLDOWN', 'AI_PROXY_COOLDOWN', { retryAfterSeconds: cooldownRemainingSeconds() });
  }

  const suppliedParts = options.parts || (prompt ? [{ text: prompt }] : []);
  const allParts = suppliedParts.length ? suppliedParts : [{ text: prompt || '' }];
  const model = options.model || DEFAULT_MODEL;
  const generationConfig = {
    responseMimeType: options.responseMimeType || 'application/json',
    maxOutputTokens: options.maxOutputTokens || 6000,
  };
  const body = {
    model,
    contents: [{ role: 'user', parts: allParts }],
    generationConfig,
  };

  workerRequests += 1;
  lastWorkerUse = Date.now();
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    let deadlineFired = false;
    const timeout = setTimeout(() => { deadlineFired = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
    // A student closing the tab must stop the upstream generation (quota is
    // spent either way once sent, but a retry after disconnect is pure
    // waste), so the caller's signal shares the attempt's abort.
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    try {
      const response = await fetch(GENERATE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      const rawBody = await readBodyCapped(response);
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        if (retryable && retryAfterMs !== null && retryAfterMs > MAX_RETRY_WAIT_MS) {
          // Upstream named a wait longer than a student request should be
          // held open. Retrying sooner ignores the signal that protects the
          // shared quota; waiting it out ties up the request. Fail fast,
          // cool down until at least that moment, and pass the wait on.
          markFailure(response.status, retryAfterMs);
          throw codedError(`AI proxy ${response.status}: retry after ${cooldownRemainingSeconds()}s`, 'AI_UPSTREAM_RETRY_AFTER', {
            status: response.status,
            retryAfterSeconds: cooldownRemainingSeconds(),
          });
        }
        if (retryable && attempt < maxAttempts) {
          // Honor a short Retry-After exactly (plus a little jitter so a
          // cohort told the same wait does not return in one spike);
          // otherwise exponential backoff with equal jitter.
          const waitMs = retryAfterMs !== null
            ? retryAfterMs + Math.round(Math.random() * 250)
            : jitteredBackoffMs(attempt, response.status === 429 ? 500 : 300);
          await sleep(waitMs, options.signal);
          continue;
        }
        markFailure(response.status, retryAfterMs);
        throw codedError(`AI proxy ${response.status}: ${rawBody.slice(0, 300)}`, 'AI_PROXY_HTTP', {
          status: response.status,
          ...(response.status === 429 || response.status === 503
            ? { retryAfterSeconds: cooldownRemainingSeconds() }
            : {}),
        });
      }
      let data;
      try { data = JSON.parse(rawBody); } catch { throw codedError('AI proxy returned invalid JSON', 'AI_INVALID_RESPONSE', { retryable: true }); }
      const text = extractText(data);
      if (!text) {
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          markSuccess();
          return options.json === false ? JSON.stringify(data) : data;
        }
        throw codedError('AI proxy returned an empty response', 'AI_INVALID_RESPONSE', { retryable: true });
      }
      markSuccess();
      return options.json === false ? text : parseJson(text);
    } catch (error) {
      // Classify aborts by who fired them. A client disconnect is not an
      // upstream failure: no retry, no cooldown. A deadline expiry already
      // consumed the full timeout, so retrying would triple the student's
      // wait (and quota) for the same likely outcome: fail fast instead.
      if (options.signal?.aborted) throw codedError('Client disconnected', 'AI_CLIENT_ABORTED');
      if (deadlineFired) {
        markFailure(500);
        throw codedError('AI proxy request timed out', 'AI_TIMEOUT');
      }
      if (error.code === 'AI_PROXY_HTTP' || error.code === 'AI_UPSTREAM_RETRY_AFTER') throw error;
      if (error.code === 'AI_RESPONSE_TOO_LARGE') {
        markFailure(500);
        throw error;
      }
      // Remaining failures are network errors or malformed/empty model
      // output, both of which a fresh attempt can plausibly fix.
      if (attempt < maxAttempts) {
        await sleep(jitteredBackoffMs(attempt, 300), options.signal);
        continue;
      }
      markFailure(500);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error('AI proxy request failed');
}

module.exports = { generate, publicStatus, configured };
