import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

const port = 4174;
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server.cjs'], {
  env: { ...process.env, PORT: String(port), PUBLIC_BASE_URL: 'https://getjobready.online' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
child.stdout.on('data', chunk => { output += chunk.toString(); });
child.stderr.on('data', chunk => { output += chunk.toString(); });

const stop = () => { if (!child.killed) child.kill('SIGTERM'); };
process.on('exit', stop);
process.on('SIGINT', () => { stop(); process.exit(1); });

try {
  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!ready) throw new Error(`Server did not become ready within 10 seconds. ${output}`);

  const allowed = await fetch(`${base}/api/health`, {
    headers: { Origin: 'https://getjobready.online' },
  });
  if (allowed.headers.get('access-control-allow-origin') !== 'https://getjobready.online') {
    throw new Error('Allowed production origin was not reflected by CORS.');
  }
  if (allowed.headers.get('x-content-type-options') !== 'nosniff') {
    throw new Error('Missing X-Content-Type-Options: nosniff.');
  }
  if (allowed.headers.get('x-frame-options') !== 'SAMEORIGIN') {
    throw new Error('Missing X-Frame-Options: SAMEORIGIN.');
  }
  if (allowed.headers.get('referrer-policy') !== 'strict-origin-when-cross-origin') {
    throw new Error('Missing strict Referrer-Policy.');
  }
  if (allowed.headers.get('permissions-policy') !== 'microphone=(self), camera=(), geolocation=()') {
    throw new Error('Permissions-Policy does not keep microphone access scoped to self.');
  }
  if (allowed.headers.get('cache-control') !== 'no-store, max-age=0') {
    throw new Error('Student API responses must explicitly disable intermediary/browser caching.');
  }
  if (allowed.headers.get('pragma') !== 'no-cache') {
    throw new Error('Student API responses must include the no-cache compatibility header.');
  }

  const blocked = await fetch(`${base}/api/health`, {
    headers: { Origin: 'https://evil.example' },
  });
  if (blocked.headers.has('access-control-allow-origin')) {
    throw new Error('Untrusted origin received an Access-Control-Allow-Origin header.');
  }

  const healthExemption = await fetch(`${base}/api/health`, {
    headers: { 'X-Forwarded-For': '198.51.100.10' },
  });
  if (!healthExemption.ok) throw new Error('Health endpoint should remain available to monitoring.');
  if (healthExemption.headers.has('ratelimit-limit')) {
    throw new Error('Exempt health endpoint must not carry rate-limit headers.');
  }

  const malformed = await fetch(`${base}/api/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.12' },
    body: '{"cv":',
  });
  if (malformed.status !== 400) throw new Error(`Malformed JSON should return 400, received ${malformed.status}.`);
  const malformedBody = await malformed.json();
  if (malformedBody.error !== 'Invalid JSON request body.') {
    throw new Error('Malformed JSON exposed an unexpected or unsafe error message.');
  }

  const oversized = await fetch(`${base}/api/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.13' },
    body: `{"cv":"${'x'.repeat(8 * 1024 * 1024)}"}`,
  });
  if (oversized.status !== 413) throw new Error(`Oversized JSON should return 413, received ${oversized.status}.`);
  const oversizedBody = await oversized.json();
  if (oversizedBody.error !== 'Request body is too large.') {
    throw new Error('Oversized JSON exposed an unexpected or unsafe error message.');
  }

  // Route-scoped body limits: only CV-upload routes may carry multi-MB
  // base64; a 2MB body on a chat route, an unknown API route, or a case /
  // trailing-slash variant of a small route must 413 instead of being fully
  // parsed, while a 2MB (invalid-content) upload body still reaches the
  // handler's own 415 validation. Non-API paths get no JSON parser, so a
  // large JSON POST there must not surface the API 413 JSON either.
  const pad2mb = 'x'.repeat(2 * 1024 * 1024);
  for (const route of ['/api/aimentor', '/api/does-not-exist', '/API/AIMENTOR/', '/api/coach/']) {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.15' },
      body: `{"message":"","pad":"${pad2mb}"}`,
    });
    if (response.status !== 413) {
      throw new Error(`2MB body on ${route} should return 413, received ${response.status}.`);
    }
  }
  const uploadSized = await fetch(`${base}/API/EXTRACT-CV/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.15' },
    body: `{"data":"${pad2mb}","mime":"application/pdf"}`,
  });
  if (uploadSized.status !== 415) {
    throw new Error(`2MB upload-route body should reach content validation (415), received ${uploadSized.status}.`);
  }
  const nonApi = await fetch(`${base}/some-page`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.15' },
    body: `{"pad":"${pad2mb}"}`,
  });
  if (nonApi.status === 413) {
    throw new Error('Non-API paths must not run the JSON body parser.');
  }

  let rateLimited = null;
  for (let i = 0; i < 46; i += 1) {
    const response = await fetch(`${base}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
      body: '{}',
    });
    if (response.status === 429) {
      rateLimited = response;
      break;
    }
    if (response.status !== 400) {
      throw new Error(`Unexpected protected API status during rate-limit test: ${response.status}`);
    }
    if (i === 0 && (response.headers.get('ratelimit-limit') !== '45' || response.headers.get('ratelimit-remaining') !== '44')) {
      throw new Error('Limited API responses must advertise RateLimit-Limit/Remaining.');
    }
  }
  if (!rateLimited) throw new Error('API rate limiter did not reject the protected route after the configured threshold.');
  // The 429 must tell the client when to retry: Retry-After delta-seconds
  // inside the 60s window, matching RateLimit-Reset and the JSON body, with
  // no quota remaining.
  const retryAfter = Number(rateLimited.headers.get('retry-after'));
  if (!Number.isInteger(retryAfter) || retryAfter < 1 || retryAfter > 60) {
    throw new Error(`429 must carry an integer Retry-After within the window, got: ${rateLimited.headers.get('retry-after')}`);
  }
  if (rateLimited.headers.get('ratelimit-limit') !== '45' || rateLimited.headers.get('ratelimit-remaining') !== '0'
      || Number(rateLimited.headers.get('ratelimit-reset')) !== retryAfter) {
    throw new Error('429 RateLimit-Limit/Remaining/Reset must agree with Retry-After.');
  }
  const rateLimitedBody = await rateLimited.json();
  if (rateLimitedBody.retryAfterSeconds !== retryAfter || !rateLimitedBody.error.includes(`${retryAfter} second`)) {
    throw new Error('429 body must state the same retry delay as the Retry-After header.');
  }

  const independentClient = await fetch(`${base}/api/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.12' },
    body: '{}',
  });
  if (independentClient.status !== 400) {
    throw new Error(`Rate limiting should be isolated by client IP behind the trusted proxy; received ${independentClient.status}.`);
  }
  // 198.51.100.12 already sent the malformed-JSON request above; parsing now
  // happens after the rate limiter, so that request counted too (45 - 2 = 43).
  if (independentClient.headers.get('ratelimit-remaining') !== '43') {
    throw new Error('Rate-limit quota must also count malformed-body requests from the same client.');
  }

  for (const exposed of ['/server.cjs', '/ai-router.cjs', '/package.json', '/scripts/security-smoke.mjs', '/src/main.jsx']) {
    const response = await fetch(`${base}${exposed}`);
    if (response.status !== 404) {
      throw new Error(`Repository file ${exposed} must not be publicly served; received ${response.status}.`);
    }
  }

  const unknownApi = await fetch(`${base}/api/does-not-exist`);
  if (unknownApi.status !== 404 || !(unknownApi.headers.get('content-type') || '').includes('application/json')) {
    throw new Error('Unknown API routes must return a JSON 404, not the SPA shell.');
  }

  const missingAsset = await fetch(`${base}/assets/does-not-exist.js`);
  if (missingAsset.status !== 404) {
    throw new Error(`Missing assets must return 404, received ${missingAsset.status}.`);
  }

  const robots = await fetch(`${base}/robots.txt`);
  if (!robots.ok || !(await robots.text()).includes('Disallow: /api/')) {
    throw new Error('robots.txt must be served and keep crawlers out of /api/.');
  }

  const spaRoute = await fetch(`${base}/some-student-route`);
  if (!spaRoute.ok || !(spaRoute.headers.get('content-type') || '').includes('text/html')) {
    throw new Error('Extensionless client routes must still receive the SPA shell.');
  }
  if (!(spaRoute.headers.get('strict-transport-security') || '').includes('max-age=31536000')) {
    throw new Error('Missing Strict-Transport-Security header.');
  }

  // Cache policy: the HTML shell and legal pages must revalidate so a deploy
  // is picked up immediately, content-hashed bundles are immutable for a
  // year, and unhashed public files get only short lifetimes.
  if (spaRoute.headers.get('cache-control') !== 'no-cache') {
    throw new Error(`SPA shell must revalidate (no-cache), got: ${spaRoute.headers.get('cache-control')}`);
  }
  const hashedAsset = readdirSync(new URL('../assets', import.meta.url))
    .find(name => /-[A-Za-z0-9_-]{8}\.js$/.test(name));
  if (hashedAsset) {
    const asset = await fetch(`${base}/assets/${hashedAsset}`, { method: 'HEAD' });
    if (!asset.ok || asset.headers.get('cache-control') !== 'public, max-age=31536000, immutable') {
      throw new Error(`Hashed asset ${hashedAsset} must be immutable for a year, got: ${asset.headers.get('cache-control')}`);
    }
  }
  for (const [route, expected] of [['/privacy.html', 'no-cache'], ['/manifest.webmanifest', 'public, max-age=3600'], ['/robots.txt', 'public, max-age=3600'], ['/logo.png', 'public, max-age=86400']]) {
    const response = await fetch(`${base}${route}`, { method: 'HEAD' });
    if (!response.ok || response.headers.get('cache-control') !== expected) {
      throw new Error(`${route} must carry Cache-Control: ${expected}, got: ${response.headers.get('cache-control')}`);
    }
  }

  // Type-confused JSON (numbers/objects/null where strings are expected) must
  // get each route's normal validation response, never a 500.
  const typeConfused = [
    ['/api/analyze', { cv: 123, jd: {} }, 400],
    ['/api/analyze-upload', { data: 123, mime: 'application/pdf' }, 400],
    ['/api/analyze-upload', { data: 'aGVsbG8=', mime: 123 }, 415],
    ['/api/extract-cv', { data: 'aGVsbG8=', mime: 123 }, 415],
    ['/api/extract-cv', { data: 'aGVsbG8=', mime: 'application/x-msdownload' }, 415],
    ['/api/interview-turn', { question: 1, answer: 'hello' }, 400],
    ['/api/demo', { problem: 123 }, 400],
    // Empty coach/feedback submissions must 400 before any AI call is burned.
    ['/api/coach', { module: 'ai', context: '   ' }, 400],
    ['/api/coach', { module: 'corporate', context: 123 }, 400],
    ['/api/interview-feedback', { answers: [] }, 400],
    ['/api/interview-feedback', { answers: [{ question: 'Q', answer: '  ' }, null] }, 400],
    // Non-string chat messages must 400, not reach the AI as "[object Object]".
    ['/api/aimentor', { message: { text: 'hi' }, cv: {}, career: 1, topic: [] }, 400],
    ['/api/aimentor', { message: 123 }, 400],
    ['/api/roleplay', { message: ['hi'], scenario: {}, career: 1, cv: {} }, 400],
    ['/api/roleplay', { candidateMessage: { text: 'hi' } }, 400],
    // Spoofed CV content: declared MIME must match the actual bytes
    // (magic-byte check), and non-base64 payloads must not reach parsers/AI.
    ['/api/analyze-upload', { data: 'aGVsbG8=', mime: 'application/pdf' }, 415],
    ['/api/extract-cv', { data: 'aGVsbG8=', mime: 'application/pdf' }, 415],
    ['/api/extract-cv', { data: '!!!not-base64!!!', mime: 'application/pdf' }, 415],
    ['/api/extract-cv', { data: Buffer.from('%PDF-1.4 disguised').toString('base64'), mime: 'text/plain' }, 415],
    ['/api/analyze-upload', { data: Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]).toString('base64'), mime: 'application/pdf' }, 415],
    ['/api/extract-cv', { data: Buffer.from('plain text, not a docx').toString('base64'), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, 415],
  ];
  for (const [route, payload, expected] of typeConfused) {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.14' },
      body: JSON.stringify(payload),
    });
    if (response.status !== expected) {
      throw new Error(`Type-confused body for ${route} should return ${expected}, received ${response.status}.`);
    }
  }

  // Generated-HTML isolation contract: AI prototype HTML and the CV preview
  // must never run with same-origin access (allow-scripts + allow-same-origin
  // exposes localStorage/session and lets a frame drop its own sandbox), and
  // the new-tab prototype must be wrapped in a sandboxed iframe because a
  // blob: URL inherits this origin.
  const mainV2 = readFileSync(new URL('../src/main-v2.jsx', import.meta.url), 'utf8');
  const roadmap = readFileSync(new URL('../src/roadmap-modules.js', import.meta.url), 'utf8');
  for (const [name, source] of [['src/main-v2.jsx', mainV2], ['src/roadmap-modules.js', roadmap]]) {
    if (source.includes('allow-same-origin')) {
      throw new Error(`${name} must not grant allow-same-origin to generated-HTML iframes.`);
    }
  }
  if (!mainV2.includes('sandbox="allow-scripts"') || !mainV2.includes('sandbox=""')) {
    throw new Error('Prototype iframe must be scripts-only and CV preview fully sandboxed.');
  }
  if (!mainV2.includes('sandbox="allow-scripts" srcdoc=')) {
    throw new Error('New-tab prototype must be wrapped in a sandboxed iframe, not opened as a raw blob.');
  }
  if (!mainV2.includes('escHtml(sections.summary') || !mainV2.includes('<h1>${escHtml(name)}</h1>')) {
    throw new Error('CV fields must be HTML-escaped before interpolation into generated documents.');
  }

  // AI replies are prompt-shaped JSON only; the server must normalize/clamp
  // them before the UI renders scores and lists.
  const serverSource = readFileSync(new URL('../server.cjs', import.meta.url), 'utf8');
  for (const marker of ['normalizeAnalysis(await generate', 'normalizeFeedback(await generate', 'normalizeCoach(await generate', 'normalizeDemo(await generate', 'normalizeMentor(data)', 'normalizeRoleplay(data)', 'clampScore(evaluation.score)', 'cvBytesMatchMime(data, mime)']) {
    if (!serverSource.includes(marker)) {
      throw new Error(`server.cjs is missing the AI-output/CV-content guard: ${marker}`);
    }
  }

  // AI upstream lifecycle: every route must pass a disconnect signal so a
  // closed tab aborts the generation, and the router must keep its deadline
  // over the body read with a bounded response size (behavioural coverage in
  // scripts/ai-router-regression.mjs).
  if ((serverSource.match(/aiSignal\(res\)/g) || []).length < 9) {
    throw new Error('Every AI route must pass aiSignal(res) so client disconnects abort upstream work.');
  }
  const routerSource = readFileSync(new URL('../ai-router.cjs', import.meta.url), 'utf8');
  for (const marker of ['AbortSignal.any', 'readBodyCapped(response)', 'AI_CLIENT_ABORTED', 'AI_RESPONSE_TOO_LARGE', 'AI_TIMEOUT', 'AI_UPSTREAM_RETRY_AFTER', 'parseRetryAfterMs']) {
    if (!routerSource.includes(marker)) {
      throw new Error(`ai-router.cjs is missing the upstream-lifecycle guard: ${marker}`);
    }
  }

  // Upstream backpressure: AI routes that 503 must pass the cooldown /
  // Retry-After wait to the student (header + body) instead of inviting an
  // immediate retry into the same cooldown. Mentor/roleplay deliberately
  // keep their deterministic fallback content instead.
  if ((serverSource.match(/aiBusy\(res,/g) || []).length < 7) {
    throw new Error('AI 503 routes must propagate Retry-After via aiBusy(res, ...).');
  }

  // Trust/legal surface: privacy + terms must be served, extensionless
  // aliases must redirect to them, the sitemap must list them, and the
  // homepage must link them without unverified institutional claims.
  for (const [route, marker] of [['/privacy.html', 'Privacy Policy'], ['/terms.html', 'Terms of Use']]) {
    const page = await fetch(`${base}${route}`);
    if (!page.ok || !(await page.text()).includes(marker)) {
      throw new Error(`${route} must be served with its ${marker} content.`);
    }
  }
  for (const alias of ['/privacy', '/terms']) {
    const redirect = await fetch(`${base}${alias}`, { redirect: 'manual' });
    if (redirect.status !== 301 || redirect.headers.get('location') !== `${alias}.html`) {
      throw new Error(`${alias} must 301 to ${alias}.html, received ${redirect.status} -> ${redirect.headers.get('location')}.`);
    }
  }
  const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
  if (!sitemap.includes('https://getjobready.online/privacy.html') || !sitemap.includes('https://getjobready.online/terms.html')) {
    throw new Error('sitemap.xml must list the privacy and terms pages.');
  }
  if (!mainV2.includes('href="/privacy.html"') || !mainV2.includes('href="/terms.html"')) {
    throw new Error('Homepage footer must link the privacy and terms pages.');
  }
  if (/Trusted by students at IIMs|No sign-up/.test(mainV2)) {
    throw new Error('Homepage must not carry unverified institutional or no-sign-up claims.');
  }

  // Discoverability/installability surface: structured data must parse and
  // stay claim-free (no ratings/prices), a no-JS fallback must explain the
  // app instead of a blank page, and the manifest must offer real PNG icons
  // (SVG-only manifests are not installable) that the build copies to dist.
  const nativeHtml = readFileSync(new URL('../native.html', import.meta.url), 'utf8');
  const ldMatch = nativeHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  if (!ldMatch) throw new Error('native.html must carry JSON-LD structured data.');
  const ld = JSON.parse(ldMatch[1]);
  if (ld['@type'] !== 'WebApplication' || ld.url !== 'https://getjobready.online/') {
    throw new Error('JSON-LD must describe the GetJobReady WebApplication at its canonical URL.');
  }
  if ('aggregateRating' in ld || 'offers' in ld || 'review' in ld) {
    throw new Error('JSON-LD must not carry unverified rating/price claims.');
  }
  if (!nativeHtml.includes('<noscript>') || !nativeHtml.includes('needs JavaScript')) {
    throw new Error('native.html must include a no-JS fallback instead of a blank page.');
  }
  const manifest = JSON.parse(readFileSync(new URL('../manifest.webmanifest', import.meta.url), 'utf8'));
  const pngSizes = (manifest.icons || []).filter(i => i.type === 'image/png').map(i => i.sizes);
  if (!pngSizes.includes('512x512') || !pngSizes.includes('180x180')) {
    throw new Error(`Manifest must offer 512x512 and 180x180 PNG icons, got: ${pngSizes.join(', ')}`);
  }
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (!pkg.scripts.build.includes('cp manifest.webmanifest dist/manifest.webmanifest')) {
    throw new Error('Build must copy manifest.webmanifest into dist for static hosting.');
  }

  console.log('PASS: CORS, security headers, API privacy headers, safe parser errors, health exemption, per-client API rate limiting with Retry-After/RateLimit headers, type-confused body validation, spoofed-CV rejection, AI-output normalization and generated-HTML isolation, the privacy/terms surface, the discoverability/installability surface, the static cache policy and upstream Retry-After backpressure behave as expected.');
} finally {
  stop();
  await new Promise(resolve => child.once('exit', resolve));
  if (output && !output.includes('GetJobReady listening')) console.error(output);
}
