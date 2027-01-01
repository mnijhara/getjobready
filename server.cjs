const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const { generate, publicStatus } = require('./ai-router.cjs');
const app = express();
const PORT = process.env.PORT || 4173;
const root = __dirname;
// Deployment parity marker: keep the Hostinger Node entrypoint tied to the GitHub build.
const allowedOrigin = (process.env.PUBLIC_BASE_URL || 'https://getjobready.online').replace(/\/$/, '');
app.disable('x-powered-by');
// GetJobReady is normally behind a single trusted reverse proxy. Trust only that
// first hop so req.ip uses the real client address for per-student rate limiting.
app.set('trust proxy', 1);
app.use(cors({ origin: (origin, callback) => { if (!origin || !allowedOrigin || origin === allowedOrigin) return callback(null, true); return callback(null, false); }, methods: ['GET','POST','OPTIONS'], credentials: false }));
app.use((req,res,next)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','SAMEORIGIN');res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');res.setHeader('Permissions-Policy','microphone=(self), camera=(), geolocation=()');res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');if(req.path.startsWith('/api/')){res.setHeader('Cache-Control','no-store, max-age=0');res.setHeader('Pragma','no-cache');}next();});
const rateBuckets = new Map();
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 45;
const RATE_MAX_BUCKETS = 5_000;
const cleanupRateBuckets = (now) => { if (rateBuckets.size <= RATE_MAX_BUCKETS) return; for (const [key, bucket] of rateBuckets) { if (now - bucket.start > RATE_WINDOW_MS) rateBuckets.delete(key); if (rateBuckets.size <= RATE_MAX_BUCKETS) break; } };
// Rate-limit responses carry standard headers so clients (and students
// reading the error) know when to retry instead of guessing: RateLimit-*
// on every limited /api response, Retry-After (RFC 9110, delta-seconds)
// plus retryAfterSeconds in the body on the 429 itself.
app.use('/api', (req,res,next)=>{if(req.path==='/health'||req.path==='/ai-status')return next();const now=Date.now();const key=req.ip||req.socket.remoteAddress||'unknown';const bucket=rateBuckets.get(key)||{start:now,count:0};if(now-bucket.start>RATE_WINDOW_MS){bucket.start=now;bucket.count=0;}bucket.count+=1;rateBuckets.set(key,bucket);cleanupRateBuckets(now);const resetSeconds=Math.min(RATE_WINDOW_MS/1000,Math.max(1,Math.ceil((bucket.start+RATE_WINDOW_MS-now)/1000)));res.setHeader('RateLimit-Limit',String(RATE_LIMIT));res.setHeader('RateLimit-Remaining',String(Math.max(0,RATE_LIMIT-bucket.count)));res.setHeader('RateLimit-Reset',String(resetSeconds));if(bucket.count>RATE_LIMIT){res.setHeader('Retry-After',String(resetSeconds));return res.status(429).json({error:`Too many requests. Please try again in ${resetSeconds} second${resetSeconds===1?'':'s'}.`,retryAfterSeconds:resetSeconds});}next();});

// Route-scoped JSON body limits, parsed only after the rate limiter above so
// oversized/malformed bodies count against the caller's quota instead of
// being fully parsed for free. Only the CV-upload routes legitimately carry
// a base64 file (capped at 7,000,000 chars in the handlers, plus CV/JD text),
// so they keep 8mb; every other /api route's fields are capped at ~130k
// chars total, so 1mb is generous headroom for multi-byte text. Non-API
// paths get no JSON parser at all. Express routing is case-insensitive and
// tolerates a trailing slash, so normalize the same way when picking a limit
// or /API/EXTRACT-CV/ would silently fall into the small bucket (and a
// case-variant of a small route must not inherit the upload limit).
const uploadJson = express.json({ limit: '8mb' });
const standardJson = express.json({ limit: '1mb' });
const UPLOAD_ROUTES = new Set(['/api/analyze-upload', '/api/extract-cv', '/api/interview-turn']);
app.use((req, res, next) => {
  const normalized = req.path.toLowerCase().replace(/\/+$/, '') || '/';
  if (normalized !== '/api' && !normalized.startsWith('/api/')) return next();
  return (UPLOAD_ROUTES.has(normalized) ? uploadJson : standardJson)(req, res, next);
});

// Request-body coercion helpers. JSON clients (or probes) can send numbers,
// objects or null where a string is expected; calling .trim()/.includes() on
// those used to throw and surface as a 500. Coerce to '' so each route's own
// validation returns its normal 400/415 instead.
// Abort the upstream AI call when the student disconnects mid-request, so a
// closed tab does not keep a generation (or its retries) running for nobody.
const aiSignal = (res) => {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
};
const clientGone = (error) => error?.code === 'AI_CLIENT_ABORTED';
// When the AI proxy is cooling down or upstream asked us to wait
// (Retry-After, RFC 9110 section 10.2.3), say exactly how long instead of a
// vague "retry in a moment" that invites an immediate retry into the same
// cooldown: 503 + Retry-After header + retryAfterSeconds, matching this
// server's own 429 contract above. Returns true when it responded.
const aiBusy = (res, error, message) => {
  const seconds = Number(error?.retryAfterSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return false;
  const retryAfterSeconds = Math.min(300, Math.max(1, Math.ceil(seconds)));
  res.setHeader('Retry-After', String(retryAfterSeconds));
  res.status(503).json({
    error: `${message} Please try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`,
    retryAfterSeconds,
  });
  return true;
};
const str = (value, max = 100_000) => (typeof value === 'string' ? value.slice(0, max) : '');
const base64Data = (value) => (typeof value === 'string' ? value : '');
const CV_MIMES = ['application/pdf', 'text/plain', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
// Chat history goes into the AI prompt; cap its serialized size so a single
// request cannot inflate prompt cost with megabyte-sized history entries.
const safeHistory = (history) => JSON.stringify(Array.isArray(history) ? history.slice(-6) : []).slice(0, 12_000);

// The client-supplied MIME type is trivially spoofed (OWASP file-upload
// guidance: validate content, not headers). Check the decoded bytes actually
// match the declared CV type before anything reaches pdfjs/mammoth/Gemini:
// PDF header (allowed within the first 1024 bytes per spec), DOCX as a ZIP
// container, plain text as NUL-free valid UTF-8 that is not a disguised
// PDF/ZIP. Also rejects non-base64 payloads Buffer.from would silently mangle.
const cvBytesMatchMime = (data, mime) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1) return false;
  let buffer;
  try { buffer = Buffer.from(data, 'base64'); } catch { return false; }
  if (!buffer.length) return false;
  if (mime === 'application/pdf') return buffer.subarray(0, 1024).includes('%PDF-');
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
  }
  if (mime === 'text/plain') {
    if (buffer.includes(0) || buffer.subarray(0, 1024).includes('%PDF-')) return false;
    if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) return false;
    try { new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return false; }
    return true;
  }
  return false;
};

// Gemini structured-output lesson, applied defensively server-side: the
// proxy already requests application/json, but shape is prompt-only, so a
// malformed/score-inflated AI reply could reach the UI (e.g. score 850,
// highlights as a string). Normalize the fields the frontend renders:
// clamp scores to 0-100, coerce lists to capped string arrays.
const clampScore = (value, fallback = 0) => {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : fallback;
};
const strList = (value, max, maxLen = 500) => (Array.isArray(value) ? value : [])
  .filter((item) => typeof item === 'string' && item.trim())
  .slice(0, max)
  .map((item) => item.trim().slice(0, maxLen));
const normalizeAnalysis = (data) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid AI analysis');
  return {
    score: clampScore(data.score),
    headline: str(data.headline, 300),
    summary: str(data.summary, 2000),
    highlights: strList(data.highlights, 4),
    gaps: strList(data.gaps, 5),
    cvImprovements: strList(data.cvImprovements, 5),
    rewrittenBullets: strList(data.rewrittenBullets, 4, 1000),
    plan: strList(data.plan, 7),
    interviewQuestions: strList(data.interviewQuestions, 5, 1000),
  };
};
const normalizeFeedback = (data) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid AI feedback');
  return {
    score: clampScore(data.score),
    strengths: strList(data.strengths, 4),
    improvements: strList(data.improvements, 4),
    nextAction: str(data.nextAction, 1000),
  };
};
// The remaining AI routes (coach/demo/mentor/roleplay) used to forward the
// model's JSON almost raw: an object where a string belongs crashes React
// rendering ("Objects are not valid as a React child"), a string where a
// list belongs crashes .map(), and scores were never clamped (850/100).
// Normalize to exactly the fields each frontend renders, capped like the
// analysis/feedback shapes above. Optional coach fields are only included
// when the model actually supplied usable content, so the UI's existing
// presence checks keep hiding empty sections.
const isRecord = (data) => Boolean(data) && typeof data === 'object' && !Array.isArray(data);
const normalizeCoach = (data) => {
  if (!isRecord(data)) throw new Error('Invalid AI coaching');
  const out = { diagnosis: str(data.diagnosis, 2000) };
  if (Number.isFinite(Number(data.score)) && data.score !== null && data.score !== '') out.score = clampScore(data.score);
  for (const [field, max] of [['workflows', 5], ['promptExamples', 5], ['guardrails', 5], ['actions', 5], ['sevenDayPlan', 7]]) {
    const list = strList(data[field], max, 1000);
    if (list.length) out[field] = list;
  }
  for (const field of ['weeklyHabit', 'reflectionQuestion', 'nextAction']) {
    const value = str(data[field], 1000).trim();
    if (value) out[field] = value;
  }
  return out;
};
const normalizeDemo = (data) => {
  if (!isRecord(data)) throw new Error('Invalid AI demo');
  return {
    title: str(data.title, 300),
    tagline: str(data.tagline, 1000),
    users: str(data.users, 1000),
    impact: str(data.impact, 1000),
    pitch: strList(data.pitch, 4, 1000),
    // Generated prototype HTML is rendered only in the sandboxed iframe;
    // cap its size so one reply cannot bloat the page/download.
    html: str(data.html, 300_000),
  };
};
const normalizeMentor = (data) => {
  if (!isRecord(data)) throw new Error('Invalid AI mentor response');
  const takeaways = strList(data.keyTakeaways, 3, 500);
  return {
    reply: str(data.reply, 8000).trim() || 'Here is how you can approach this with modern AI workflows.',
    recommendedPrompt: str(data.recommendedPrompt, 4000),
    keyTakeaways: takeaways.length ? takeaways : ['Structure prompts with Context, Task, and Constraints.', 'Always verify numbers and calculations independently.'],
    recommendedCourse: str(data.recommendedCourse, 500).trim() || 'DeepLearning.AI: Generative AI for Everyone (Coursera)',
    nextQuestion: str(data.nextQuestion, 1000).trim() || 'What specific project or document would you like to automate next?',
  };
};
const normalizeRoleplay = (data) => {
  if (!isRecord(data)) throw new Error('Invalid roleplay response');
  const reply = (str(data.characterReply, 4000) || str(data.reply, 4000)).trim();
  const resilienceScore = clampScore(data.resilienceScore ?? data.score, 80);
  const diplomacyScore = clampScore(data.diplomacyScore, Math.min(100, resilienceScore + 4));
  const whatWorked = str(data.whatWorked, 1000).trim() || 'Constructive communication.';
  const whatToImprove = str(data.whatToImprove, 1000).trim() || 'Ensure a clear timeline is provided.';
  const recommendedScript = (str(data.recommendedScript, 2000) || str(data.executiveScript, 2000)).trim();
  const frameworkTip = (str(data.frameworkTip, 1000) || str(data.reframingTip, 1000)).trim();
  return {
    characterReply: reply,
    reply,
    resilienceScore,
    diplomacyScore,
    score: resilienceScore,
    whatWorked,
    whatToImprove,
    recommendedScript,
    executiveScript: recommendedScript,
    frameworkTip,
    reframingTip: frameworkTip,
    done: Boolean(data.done),
    coaching: {
      score: resilienceScore,
      resilienceScore,
      diplomacyScore,
      whatWorked,
      whatToImprove,
      executiveScript: recommendedScript,
      reframingTip: frameworkTip,
    },
  };
};

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'getjobready', ai: publicStatus() }));
app.get('/api/ai-status', (req, res) => res.json(publicStatus()));

const analysisPrompt = (cv, jd, career, mode='specific') => mode === 'general'
  ? `You are an expert campus recruiter and CV strategist. Analyse this student's CV WITHOUT assuming a specific job. Return ONLY valid JSON with exactly these keys: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4; rewrite only when source evidence supports it and never invent facts), plan (exactly 7 actionable steps), interviewQuestions (exactly 5 general interview questions grounded in the CV). Questions must test the candidate's actual projects, experience, achievements, strengths, weaknesses, teamwork, ownership, problem solving and behavioural readiness. Do not invent employers, skills, achievements or a target role.\n\nCV:\n${String(cv).slice(0,40000)}`
  : `You are an expert campus recruiter, CV strategist and career coach. Analyse this student's CV against the target job description. Career mode: ${career}. Return ONLY valid JSON with exactly these keys: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4; rewrite only when source evidence supports it and never invent facts), plan (exactly 7 actionable steps), interviewQuestions (exactly 5 role-specific questions). Prioritise evidence, skills, role fit, measurable impact and realistic campus-placement advice.\n\nCV:\n${String(cv).slice(0,40000)}\n\nJOB DESCRIPTION:\n${String(jd).slice(0,30000)}`;

app.post('/api/analyze', async (req, res) => {
  const body = req.body || {};
  const cv = str(body.cv, 40000), jd = str(body.jd, 30000), career = str(body.career, 40) || 'job', mode = str(body.mode, 20) || 'specific';
  if (!cv.trim() && !jd.trim()) return res.status(400).json({ error: 'CV or job description is required.' });
  try { return res.json(normalizeAnalysis(await generate(analysisPrompt(cv, jd, career, mode), { signal: aiSignal(res) }))); }
  catch (error) { if (clientGone(error)) return; console.error('analyze:', error.message); if (aiBusy(res, error, 'AI analysis is temporarily unavailable.')) return; return res.status(503).json({ error: 'AI analysis is temporarily unavailable. Please retry in a moment.' }); }
});

app.post('/api/analyze-upload', async (req, res) => {
  const body = req.body || {};
  const data = base64Data(body.data), mime = body.mime === undefined ? 'application/pdf' : str(body.mime, 100), jd = str(body.jd, 30000), career = str(body.career, 40) || 'job', mode = str(body.mode, 20) || 'specific';
  if (!data) return res.status(400).json({ error: 'CV file data is required.' });
  if (data.length > 7_000_000) return res.status(413).json({ error: 'CV file is too large. Please keep it under 5 MB.' });
  if (!CV_MIMES.includes(mime)) return res.status(415).json({ error: 'Unsupported CV file type.' });
  if (!cvBytesMatchMime(data, mime)) return res.status(415).json({ error: 'CV file content does not match its declared type.' });
  try {
    const prompt = mode === 'general'
      ? `You are an expert campus recruiter and CV strategist. Read the attached CV WITHOUT assuming a target job. Return ONLY valid JSON with exactly: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4 without inventing facts), plan (exactly 7 actionable steps), interviewQuestions (exactly 5 general interview questions grounded in this CV). Questions must cover the candidate's actual projects, experience, achievements, teamwork, ownership, problem solving and behavioural readiness. Do not invent facts or assume a role.`
      : `You are an expert campus recruiter. Read the attached CV and analyse it against the target job description. Career mode: ${career}. Return ONLY valid JSON with exactly: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4 without inventing facts), plan (exactly 7), interviewQuestions (exactly 5 role-specific questions). Target JD:\n${String(jd).slice(0,30000)}`;
    return res.json(normalizeAnalysis(await generate('', { parts: [{ text: prompt }, { inlineData: { mimeType: mime, data } }], signal: aiSignal(res) })));
  } catch (error) { if (clientGone(error)) return; console.error('analyze-upload:', error.message); if (aiBusy(res, error, 'AI analysis is temporarily unavailable.')) return; return res.status(503).json({ error: 'AI analysis is temporarily unavailable. Please retry in a moment.' }); }
});

app.post('/api/extract-cv', async (req, res) => {
  const body = req.body || {};
  const data = base64Data(body.data), mime = body.mime === undefined ? 'application/pdf' : str(body.mime, 100);
  if (!data) return res.status(400).json({ error: 'CV file data is required.' });
  if (data.length > 7_000_000) return res.status(413).json({ error: 'CV file is too large. Please keep it under 5 MB.' });
  if (!CV_MIMES.includes(mime)) return res.status(415).json({ error: 'Unsupported CV file type.' });
  if (!cvBytesMatchMime(data, mime)) return res.status(415).json({ error: 'CV file content does not match its declared type.' });

  // 1. Local PDF extraction using pdfjs on the server
  if (mime === 'application/pdf') {
    try {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const buffer = Buffer.from(data, 'base64');
      const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), disableWorker: true }).promise;
      let out = '';
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const textContent = await page.getTextContent();
        out += textContent.items.map(x => x.str).join(' ') + '\n';
      }
      const clean = out
        .replace(/(\b[A-Za-z]{2,})-\s+([a-z]{2,}\b)/g, '$1$2')
        .replace(/\bTechnolo(?:\.|\b)(?!\w)/gi, 'Technology')
        .replace(/\bEngin(?:\.|\b)(?!\w)/gi, 'Engineering')
        .replace(/\s+([,;.])/g, '$1')
        .trim();
      if (clean.length > 30 && !/^\s*%PDF-/i.test(clean) && !/\/FlateDecode|\/Linearized/i.test(clean)) {
        return res.json({ text: clean });
      }
    } catch (e) {
      console.warn('Server-side pdfjs extraction error:', e.message);
    }
  }

  // 2. Local DOCX extraction using mammoth on the server
  if (mime.includes('wordprocessingml') || mime.includes('docx')) {
    try {
      const mammoth = require('mammoth');
      const buffer = Buffer.from(data, 'base64');
      const result = await mammoth.extractRawText({ buffer });
      const text = String(result.value || '').trim();
      if (text.length > 20) {
        return res.json({ text });
      }
    } catch (e) {
      console.warn('Server-side mammoth extraction error:', e.message);
    }
  }

  // 3. Fallback: Multimodal Gemini AI document extraction
  try {
    const prompt = 'Extract all readable text from this uploaded CV document faithfully and completely. Keep sections and bullet points. Return ONLY the plain extracted text without commentary.';
    const aiResult = await generate('', { parts: [{ text: prompt }, { inlineData: { mimeType: mime, data } }], signal: aiSignal(res) });
    const text = typeof aiResult === 'string' ? aiResult : (aiResult?.text || aiResult?.candidates?.[0]?.content?.parts?.[0]?.text || '');
    if (text && text.trim().length > 30) {
      return res.json({ text: text.trim() });
    }
  } catch (e) {
    if (clientGone(e)) return; console.warn('Server-side AI extraction error:', e.message); if (aiBusy(res, e, 'AI document extraction is temporarily unavailable.')) return;
  }

  return res.status(422).json({ error: 'Could not extract text from this document.' });
});

app.post('/api/interview-feedback', async (req, res) => {
  const body = req.body || {};
  const jd = str(body.jd, 30000), mode = str(body.mode, 20) || 'specific', cv = str(body.cv, 40000);
  const safeAnswers = Array.isArray(body.answers) ? body.answers.slice(-10).map(a=>({question:str(a?.question,1000),answer:str(a?.answer,5000)})) : [];
  // No answered question means nothing to evaluate; do not burn an AI call
  // (or invent a score) for an empty submission.
  if (!safeAnswers.some(a => a.answer.trim())) return res.status(400).json({ error: 'At least one answered interview question is required.' });
  const context = mode === 'general'
    ? `GENERAL CV INTERVIEW. Use the candidate CV as the preparation context:\n${String(cv).slice(0,40000)}`
    : `ROLE-SPECIFIC CV + JD INTERVIEW. Use BOTH sources when evaluating evidence, relevance and fit.\n\nCANDIDATE CV:\n${String(cv).slice(0,40000)}\n\nTARGET JD:\n${String(jd).slice(0,30000)}`;
  try { return res.json(normalizeFeedback(await generate(`You are a demanding but supportive campus interviewer. Evaluate these interview answers. Return ONLY valid JSON with exactly: score (0-100), strengths (max 4), improvements (max 4), nextAction. Assess clarity, structure, evidence, ownership, relevance, communication, confidence and business thinking.\n\n${context}\n\nANSWERS:\n${JSON.stringify(safeAnswers)}`, { signal: aiSignal(res) }))); }
  catch (error) { if (clientGone(error)) return; console.error('interview-feedback:', error.message); if (aiBusy(res, error, 'Interview feedback is temporarily unavailable.')) return; return res.status(503).json({ error: 'Interview feedback is temporarily unavailable. Please retry in a moment.' }); }
});

function normalizeTechSpeech(str) {
  if (!str || typeof str !== 'string') return '';
  let s = ' ' + str + ' ';
  s = s.replace(/\b(?:are\s+you|and\s+you|i\s+use|i\s+used)?\s*(?:charged|charge|shard|chat|chart)\s*gpt\b/gi, 'used ChatGPT');
  s = s.replace(/\b(?:i\s+use|i\s+used|use|used)?\s*ai\s+(?:delhi|delly|dele)\b/gi, 'I used AI daily');
  s = s.replace(/\bai\s+(?:delhi|delly|dele)\b/gi, 'AI daily');
  s = s.replace(/\bi\s+use\s+(?:all\s+)?(?:kind|kinds)\s+of\s+clothes\b/gi, 'and I used all kinds of tools like Claude');
  s = s.replace(/\b(?:all\s+)?(?:kind|kinds)\s+of\s+clothes\b/gi, 'all kinds of tools like Claude');
  s = s.replace(/\b(?:tools|frameworks|models)\s+(?:like|such\s+as)\s+clothes\b/gi, '$1 like Claude');
  s = s.replace(/\b(claught|claud|clod|clawed|cloude)\b/gi, 'Claude');
  s = s.replace(/\bi\s+use\s+claude\b/gi, 'I used Claude');
  s = s.replace(/\b(?:coding|code)\s+(?:mode|mood)\b/gi, 'coding more');
  s = s.replace(/\blearn\s+coding\s+mode\b/gi, 'learn coding more');
  s = s.replace(/\bi\s+will\s+like\s+to\b/gi, 'I would like to');
  s = s.replace(/\bmy\s+data\s+good\s+job\b/gi, 'I did a good job');
  s = s.replace(/\bmy\s+data\b/gi, 'I did');
  s = s.replace(/\bi\s+will\s+be\s+(?:your|a)\s+picture\b/gi, 'I will do a good job');
  s = s.replace(/\bi\s+did\s+good\s+job\b/gi, 'I did a good job');
  s = s.replace(/\bi\s+did\s+a\s+god\s+job\b/gi, 'I did a good job');
  s = s.replace(/\btechnolo\b/gi, 'technology');
  s = s.replace(/\b(chat\s*gpt|chad\s*gpt|chart\s*gpt|shard\s*gpt|charge\s*gpt|charged\s*gpt)\b/gi, 'ChatGPT');
  s = s.replace(/\b(github\s*copilot|git\s*hub\s*co\s*pilot|co\s*pilot)\b/gi, 'GitHub Copilot');
  s = s.replace(/\b(vs\s*code|v\s*s\s*code)\b/gi, 'VS Code');
  s = s.replace(/\b(git\s*hub)\b/gi, 'GitHub');
  s = s.replace(/\b(micro\s*services?)\b/gi, 'microservices');
  s = s.replace(/\b(full\s*stack)\b/gi, 'full-stack');
  s = s.replace(/\b(back\s*end)\b/gi, 'backend');
  s = s.replace(/\b(front\s*end)\b/gi, 'frontend');
  return s.replace(/\s+/g, ' ').trim();
}

app.post('/api/interview-turn', async (req, res) => {
  const body = req.body || {};
  const jd = str(body.jd, 30000), cv = str(body.cv, 40000), mode = str(body.mode, 20) || 'specific', career = str(body.career, 40) || 'job', question = str(body.question, 1500), answer = str(body.answer, 7000), history = body.history, turn = body.turn, maxTurns = body.maxTurns;
  // Only forward a CV attachment the AI document reader actually accepts,
  // and never an oversized one; otherwise fall back to the text context.
  const cvMime = CV_MIMES.includes(body.cvMime) ? body.cvMime : '';
  const cvData = cvMime && typeof body.cvData === 'string' && body.cvData.length <= 7_000_000 && cvBytesMatchMime(body.cvData, cvMime) ? body.cvData : '';
  if (!question.trim() || !answer.trim()) return res.status(400).json({ error: 'Question and answer are required.' });
  const cleanAnswer = normalizeTechSpeech(answer);
  const safeTurn = Math.min(7, Math.max(1, Number(turn)||1)); const safeMax = Math.min(7, Math.max(3, Number(maxTurns)||7));
  const context = mode === 'general'
    ? `GENERAL CV INTERVIEW. The questions must be grounded in the candidate CV and general interview competencies. Candidate CV text (when available):\n${String(cv).slice(0,40000)}`
    : `ROLE-SPECIFIC CV + JD INTERVIEW. Target job description:\n${String(jd).slice(0,30000)}\nCandidate CV context:\n${String(cv).slice(0,40000)}`;
  const prompt = `You are conducting a realistic campus-to-corporate voice interview for a ${career === 'internship' ? 'summer internship' : 'full-time role'}. This is a live conversation, not a questionnaire. Evaluate the candidate's latest spoken answer, decide whether to probe deeper or move to a new competency, and ask exactly ONE concise next question when continuing. Be natural and progressively harder. ${mode === 'general' ? 'For this general interview, base questions on the candidate CV and general interview readiness; do not assume a target role or invent facts.' : 'For this role-specific interview, every question must connect the CV evidence to the JD requirements, with role-specific follow-ups.'} Do not repeat questions. If the candidate gives a vague claim, ask for evidence; if they give a strong example, probe impact or learning. After ${safeMax} turns, end the interview. Return ONLY JSON with exactly: done (boolean), nextQuestion (string), evaluation (object with score 0-100, strengths array max 2, improvement string), finalFeedback (object or null). If done=true, nextQuestion must be empty and finalFeedback must contain score (0-100), strengths (max 4), improvements (max 4), nextAction. If done=false, finalFeedback must be null.\n\n${context}\n\nTURN ${safeTurn} OF ${safeMax}\nCURRENT QUESTION:\n${String(question).slice(0,1500)}\n\nCANDIDATE ANSWER:\n${String(cleanAnswer).slice(0,7000)}\n\nPREVIOUS TURNS:\n${JSON.stringify(Array.isArray(history)?history.slice(-8):[]).slice(0,12000)}`;
  try {
    const parts = cvData && cvMime ? [{ text: prompt }, { inlineData: { mimeType: cvMime, data: cvData } }] : [{ text: prompt }];
    const data = await generate(prompt, { parts, maxOutputTokens: 2500, signal: aiSignal(res) });
    if (!data || typeof data !== 'object') throw new Error('Invalid interview turn');
    if (safeTurn >= safeMax) data.done = true;
    data.done = Boolean(data.done);
    data.nextQuestion = data.done ? '' : str(data.nextQuestion, 1000);
    const evaluation = (data.evaluation && typeof data.evaluation === 'object') ? data.evaluation : {};
    data.evaluation = {
      score: clampScore(evaluation.score),
      strengths: strList(evaluation.strengths, 2),
      improvement: str(evaluation.improvement, 1000),
      ...(typeof evaluation.modelAnswer === 'string' ? { modelAnswer: evaluation.modelAnswer.slice(0, 3000) } : {}),
      ...(typeof evaluation.notes === 'string' ? { notes: evaluation.notes.slice(0, 2000) } : {}),
    };
    data.finalFeedback = data.done && data.finalFeedback && typeof data.finalFeedback === 'object'
      ? normalizeFeedback(data.finalFeedback)
      : null;
    return res.json(data);
  } catch (error) {
    if (clientGone(error)) return;
    console.error('interview-turn:', error.message);
    if (aiBusy(res, error, 'The AI interviewer is temporarily unavailable. Your answer was not scored.')) return;
    return res.status(503).json({ error: 'The AI interviewer is temporarily unavailable. Your answer was not scored. Please retry this turn.' });
  }
});

app.post('/api/coach', async (req, res) => {
  const body = req.body || {};
  const module = str(body.module, 20) || 'corporate', context = str(body.context, 12000), career = str(body.career, 40) || 'job';
  if (!context.trim()) return res.status(400).json({ error: 'Tell the coach a little about your goal or CV first.' });
  const prompt = module === 'ai' ? `Create a practical AI-at-work learning sprint for a student entering a ${career === 'internship' ? 'summer internship' : 'corporate role'}. Focus on research, writing, analysis, meetings, automation, verification and responsible use. Return ONLY JSON with diagnosis, workflows (5), promptExamples (5), guardrails (5), sevenDayPlan (7). Context: ${String(context).slice(0,12000)}` : `Create a practical corporate-readiness micro-plan for a student entering a ${career === 'internship' ? 'summer internship' : 'first full-time role'}. Focus on resilience, stress management, feedback, communication, priorities, boundaries and asking for help. Return ONLY JSON with score, diagnosis, actions (5), weeklyHabit, reflectionQuestion. Student context: ${String(context).slice(0,12000)}`;
  try { return res.json(normalizeCoach(await generate(prompt, { signal: aiSignal(res) }))); } catch (error) { if (clientGone(error)) return; console.error('coach:', error.message); if (aiBusy(res, error, 'AI coaching is temporarily unavailable.')) return; return res.status(503).json({ error: 'AI coaching is temporarily unavailable. Please retry in a moment.' }); }
});

app.post('/api/aimentor', async (req, res) => {
  const body = req.body || {};
  const message = str(body.message || body.candidateMessage || body.userMessage, 3000).trim();
  const history = body.history || body.messages || [];
  const career = str(body.career, 40) || 'job';
  const cv = str(body.cv, 4000);
  const topic = str(body.topic, 100) || 'general';

  if (!message) return res.status(400).json({ error: 'Message is required.' });

  const prompt = `You are Alex Rivera, Principal AI Workflow Strategist & Enterprise AI Mentor at GetJobReady.
Your mission is to guide a student or early-career candidate entering a ${career === 'internship' ? 'summer internship' : 'corporate job'} on how to use generative AI (ChatGPT, Claude, Microsoft Copilot, Cursor) effectively and responsibly in their daily work, and how they can learn more.

Candidate Context (CV/Profile):
${cv || 'General student / early career candidate'}

Recent discussion history:
${safeHistory(history)}

The student just asked or said:
"${message}"

Respond with elite, practical, enterprise-grade mentorship.
Return ONLY valid JSON with exactly these fields:
- reply: (string) Your direct, encouraging, and actionable response (3-4 concise paragraphs max). Explain the strategy, recommended tooling, how to structure the workflow, and what mistakes to avoid.
- recommendedPrompt: (string) A production-grade copyable prompt template with clear bracketed placeholders [like this] that they can paste directly into ChatGPT or Claude.
- keyTakeaways: (array of 2-3 strings) Short, punchy rules or principles (e.g. "Always use Context + Task + Constraints + Format").
- recommendedCourse: (string) Specific course recommendation (e.g. "DeepLearning.AI: Generative AI for Everyone (Coursera)" or "Vanderbilt University: Prompt Engineering for ChatGPT").
- nextQuestion: (string) A proactive follow-up question to help them deepen their AI skills.`;

  try {
    const data = await generate(prompt, { maxOutputTokens: 2000, signal: aiSignal(res) });
    return res.json(normalizeMentor(data));
  } catch (error) {
    if (clientGone(error)) return;
    console.error('aimentor:', error.message);
    const lower = message.toLowerCase();
    let reply = "Generative AI can 3x your productivity when applied to repetitive drafting, synthesis, and structured analysis. The key is never treating the model as an oracle, but rather as a brilliant junior analyst that requires clear context, precise constraints, and independent verification.";
    let promptTemplate = `Act as an expert business consultant. Review the following notes and draft an executive synthesis using the Situation, Complication, Question, and Answer (SCQA) framework. Notes: [insert your rough notes here]. Keep recommendations prioritized with estimated business impact.`;
    let takeaways = [
      "Use the CTC-F model: Context, Task, Constraints, and Format.",
      "Never paste unredacted confidential company data into public models.",
      "Human in the loop: you remain 100% accountable for every number and fact."
    ];
    let course = "DeepLearning.AI: Generative AI for Everyone by Andrew Ng";
    let nextQ = "Would you like to explore an executive memo prompt or meeting transcript summarization next?";

    if (lower.includes('course') || lower.includes('learn') || lower.includes('start') || lower.includes('certif')) {
      reply = "To build a rock-solid foundation in workplace AI, start with Andrew Ng's 'Generative AI for Everyone' on Coursera (100% free audit) to understand foundational capabilities and limitations. Next, complete Vanderbilt University's 'Prompt Engineering for ChatGPT' to master advanced prompt design patterns, and earn Microsoft's free 'Career Essentials in Generative AI' certificate on LinkedIn Learning.";
      promptTemplate = `Act as a senior learning coach. Help me design a 14-day study sprint to master prompt engineering and AI workflow automation for my upcoming [insert role/industry]. Include daily 30-minute practice tasks and verification milestones.`;
      takeaways = [
        "Audit free courses on Coursera (select 'Audit course' to access all videos and materials for $0).",
        "Practice building 1 real workflow daily instead of just passively watching videos.",
        "Add verified credentials to your LinkedIn profile to signal forward-thinking agility."
      ];
      course = "Vanderbilt University: Prompt Engineering for ChatGPT (Coursera)";
      nextQ = "Are you looking to focus more on non-technical business workflows (writing/strategy) or technical workflows (coding/data analysis)?";
    } else if (lower.includes('memo') || lower.includes('writ') || lower.includes('scqa') || lower.includes('draft')) {
      reply = "For high-stakes executive writing, never ask AI to simply 'write a memo'. High-performing professionals use the SCQA framework (Situation, Complication, Key Question, and Answer) combined with strict length and tone constraints to eliminate fluff.";
      promptTemplate = `Act as an engagement manager at McKinsey. Convert the following bullet points into a crisp 1-page executive brief for senior leadership. Use the SCQA framework: Situation, Complication, Key Question, and Answer. Focus ruthlessly on bottom-line decisions and include a risk mitigation table. Input: [paste data].`;
      takeaways = [
        "Supply a strong reference persona and target audience.",
        "Set strict negative constraints (e.g. 'No corporate buzzwords or vague filler').",
        "Request alternative recommendation angles to stress-test your thinking."
      ];
      course = "University of Leeds: Communication and Interpersonal Skills at Work (FutureLearn)";
      nextQ = "Would you like to see how to adapt this prompt for a weekly Friday manager update?";
    } else if (lower.includes('meeting') || lower.includes('raci') || lower.includes('transcript') || lower.includes('notes')) {
      reply = "Transforming messy meeting transcripts into structured action tables is one of the highest-leverage AI workflows. The model excels at clustering dialogue into decisions, open risks, and strict RACI accountability matrices.";
      promptTemplate = `I have pasted the raw transcript of a team alignment meeting below. Extract: 1. Decisions agreed upon, 2. Key open questions or roadblocks, 3. A Markdown RACI table with columns: Action Item, Responsible Owner, Accountable Stakeholder, Deadline. Transcript: [paste transcript].`;
      takeaways = [
        "Instruct the model to distinguish between 'agreed decisions' and 'informal suggestions'.",
        "Always demand a table format with clear ownership columns.",
        "Verify timestamps and speaker names against the original recording."
      ];
      course = "Google: Project Execution: Running the Project & Managing Risk (Coursera)";
      nextQ = "Do your team meetings usually happen on Zoom, Teams, or Google Meet?";
    } else if (lower.includes('data') || lower.includes('excel') || lower.includes('anomal') || lower.includes('outlier')) {
      reply = "When analyzing spreadsheets and metrics with AI, use Python-assisted analysis (like Advanced Data Analysis in ChatGPT or Claude Artifacts). Always prompt the model to inspect column distributions, calculate percentage variances, and generate hypothesis explanations for anomalies.";
      promptTemplate = `I have provided tabular business performance data below. 1. Identify the top 3 statistical outliers or week-over-week drops. 2. Calculate variance percentages for key KPIs. 3. Formulate 3 testable business hypotheses that could explain these variances. Data: [paste tabular rows].`;
      takeaways = [
        "Ask the model to show the exact formula or code used to calculate metrics.",
        "Spot-check summary totals manually before presenting to stakeholders.",
        "Pair anomaly detection with qualitative hypotheses for executive impact."
      ];
      course = "Harvard CS50: Introduction to Artificial Intelligence with Python (edX)";
      nextQ = "What type of data are you working with — sales, marketing, finance, or operations?";
    }

    return res.json({
      reply,
      recommendedPrompt: promptTemplate,
      keyTakeaways: takeaways,
      recommendedCourse: course,
      nextQuestion: nextQ
    });
  }
});

app.post('/api/roleplay', async (req, res) => {
  const body = req.body || {};
  const message = str(body.message || body.candidateMessage, 3000).trim();
  const scenario = str(body.scenario || body.scenarioId, 50) || 'criticism';
  const history = body.history || body.messages || [];
  const career = str(body.career, 40) || 'job';
  const cv = str(body.cv, 4000);
  if (!message) return res.status(400).json({ error: 'Message is required.' });
  
  const scenarios = {
    criticism: {
      persona: 'Vikram Mehta (Director of Operations / Practice Lead)',
      context: 'Critical manager feedback dilemma. You gave sharp, urgent feedback on a deliverable that lacks depth and data citations. The student is answering you.'
    },
    'critical-feedback': {
      persona: 'Vikram Mehta (Director of Operations / Practice Lead)',
      context: 'Critical manager feedback dilemma. You gave sharp, urgent feedback on a deliverable that lacks depth and data citations. The student is answering you.'
    },
    bandwidth: {
      persona: 'Sarah Chen (Senior Product Manager & Core Stakeholder)',
      context: 'Overloaded bandwidth dilemma. You urgently asked the student to drop their priorities and compile an unvetted 10-page competitor benchmark deck by 4 PM.'
    },
    'overloaded-bandwidth': {
      persona: 'Sarah Chen (Senior Product Manager & Core Stakeholder)',
      context: 'Overloaded bandwidth dilemma. You urgently asked the student to drop their priorities and compile an unvetted 10-page competitor benchmark deck by 4 PM.'
    },
    pushback: {
      persona: 'Rajesh Nair (VP of Commercial Operations)',
      context: 'Public stakeholder pushback dilemma. You challenged their sales cycle recommendations claiming assumptions were theoretical and customer realities were ignored.'
    },
    'cross-functional-pushback': {
      persona: 'Rajesh Nair (VP of Commercial Operations)',
      context: 'Public stakeholder pushback dilemma. You challenged their sales cycle recommendations claiming assumptions were theoretical and customer realities were ignored.'
    },
    setback: {
      persona: 'Elena Rostova (Head of Client Engagements / Partner)',
      context: 'First milestone missed dilemma. The weekly synthesis report was not delivered to the client by 9 AM and the partner heard from the client first.'
    },
    'missed-deadline': {
      persona: 'Elena Rostova (Head of Client Engagements / Partner)',
      context: 'First milestone missed dilemma. The weekly synthesis report was not delivered to the client by 9 AM and the partner heard from the client first.'
    }
  };
  
  const activeScenario = scenarios[scenario] || scenarios.criticism;
  const prompt = `You are running an interactive corporate resilience role-play training for a student in their ${career === 'internship' ? 'first internship' : 'first full-time corporate role'}.
You are roleplaying as: ${activeScenario.persona}.
Scenario Context: ${activeScenario.context}

Recent conversation history:
${safeHistory(history)}

The student just replied:
"${message}"

Respond in character as ${activeScenario.persona}, while evaluating their emotional resilience, composure, ownership, and diplomacy.
Return ONLY valid JSON with exactly these fields:
- characterReply: (string) Your in-character response (2-3 sentences max). Stay realistic and firm but professional. If the student offered a clear, structured solution and took ownership without defensiveness, acknowledge it and guide toward next steps. If they were defensive, vague, or overly apologetic, press them constructively.
- resilienceScore: (integer 0-100) How well they stayed calm, objective, and non-defensive under pressure.
- diplomacyScore: (integer 0-100) Professionalism, tact, and constructive solution-focus.
- whatWorked: (string) Specific strong element in their phrasing or attitude (1 sentence).
- whatToImprove: (string) Constructive advice on what sounded defensive, weak, or unclear (1 sentence).
- recommendedScript: (string) The exact executive word-for-word rephrase they could have used instead.
- frameworkTip: (string) Practical resilience framework tip (e.g. ABCD model, Separating self from work, Trade-off matrix).
- done: (boolean) true if the situation reached an agreed resolution, false if another turn is needed.`;

  try {
    const data = await generate(prompt, { maxOutputTokens: 1800, signal: aiSignal(res) });
    return res.json(normalizeRoleplay(data));
  } catch (error) {
    if (clientGone(error)) return;
    console.error('roleplay:', error.message);
    const isDefensive = /not my fault|you didn't|wasn't me|confused by your|blame/i.test(message);
    const acknowledges = /thank you|appreciate|ownership|fix|update|priority|by \d|pm|am/i.test(message);
    const score = acknowledges && !isDefensive ? 85 : isDefensive ? 45 : 70;
    const replyText = acknowledges
      ? "I appreciate you addressing this head-on. Let's make sure the revised numbers are updated and verified. Please send me the updated draft before 3:45 PM so we can do a final review before leadership joins."
      : "I hear your explanation, but right now the client partner is walking into that room in 45 minutes. What is the immediate contingency plan to get these deliverables client-ready?";
    const script = '"Thank you for pointing that out clearly. I take full ownership. Here is what I will adjust immediately to prevent this, and I will share an updated draft by 4 PM for your quick review."';
    const tip = "The ABCD Model: Separate your personal identity from the draft deliverable. Criticism of work is an invitation to refine the output.";
    const coaching = {
      score,
      resilienceScore: score,
      diplomacyScore: Math.min(95, score + 5),
      whatWorked: acknowledges ? "You focused on the deliverable and offered a proactive timeline." : "You responded promptly to the critique.",
      whatToImprove: isDefensive ? "Avoid defensive explanations that shift blame; focus immediately on what can be adjusted now." : "State an exact time commitment for when the revised version will be in their inbox.",
      executiveScript: script,
      reframingTip: tip
    };

    return res.json({
      characterReply: replyText,
      reply: replyText,
      resilienceScore: score,
      diplomacyScore: Math.min(95, score + 5),
      score,
      whatWorked: coaching.whatWorked,
      whatToImprove: coaching.whatToImprove,
      recommendedScript: script,
      executiveScript: script,
      frameworkTip: tip,
      reframingTip: tip,
      coaching,
      done: acknowledges && !isDefensive
    });
  }
});

app.post('/api/demo', async (req, res) => {
  const body = req.body || {};
  const company = str(body.company, 500) || 'Target company', problem = str(body.problem, 12000), idea = str(body.idea, 5000);
  if (!problem.trim()) return res.status(400).json({ error: 'Describe the company problem first.' });
  try { return res.json(normalizeDemo(await generate(`You are a product strategist helping a student impress a corporate interviewer. Analyse the company problem and create a credible product concept. Return ONLY valid JSON with: title, tagline, users, impact, pitch (array of 4 bullets), html. The html must be a complete self-contained polished interactive HTML document, inline CSS only, responsive, no external assets. It must include an interactive "Simulate Workflow" button with an inline <script> that demonstrates an in-page animated workflow progression, updating DOM status, logs, or metrics visually when clicked (do NOT use alert()). Company: ${String(company).slice(0,500)}. Problem: ${String(problem).slice(0,12000)}. Candidate idea: ${String(idea).slice(0,5000)}`, { signal: aiSignal(res) }))); }
  catch (error) { if (clientGone(error)) return; console.error('demo:', error.message); if (aiBusy(res, error, 'AI prototype generation is temporarily unavailable.')) return; return res.status(503).json({ error: 'AI prototype generation is temporarily unavailable. Please retry in a moment.' }); }
});

app.get(/^\/pdf\.worker(?:-[^/]+)?\.(?:mjs|js)$/, (req, res) => {
  const candidates = [
    path.join(root, 'dist', 'pdf.worker.mjs'),
    path.join(root, 'pdf.worker.mjs'),
    path.join(root, 'dist', 'pdf.worker.js'),
    path.join(root, 'pdf.worker.js')
  ];
  const worker = candidates.find(p => fs.existsSync(p));
  if (!worker) return res.status(503).type('text/plain').send('PDF worker is not available in this deployment.');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  return res.sendFile(worker);
});

app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
  if (err instanceof SyntaxError && err?.status === 400 && Object.prototype.hasOwnProperty.call(err, 'body')) return res.status(400).json({ error: 'Invalid JSON request body.' });
  console.error('request:', err?.message || 'Unexpected request error');
  return res.status(500).json({ error: 'Unexpected server error.' });
});

// Unknown API routes must fail as JSON, not fall through to the SPA shell.
app.use('/api', (req, res) => res.status(404).json({ error: 'API route not found.' }));

// Serve only the built frontend assets and named public files. The repository
// root also contains server source, scripts, audit reports and node_modules;
// none of that may be downloadable from the production origin.
const PUBLIC_FILES = new Set([
  'robots.txt', 'sitemap.xml', 'manifest.webmanifest',
  'favicon.svg', 'favicon.png', 'favicon.ico',
  'logo.svg', 'logo.png', 'og-image.jpg', 'og-image.png',
  'share-card.png', 'share-card.svg', 'apple-touch-icon.png',
  'privacy.html', 'terms.html',
]);
// Canonical legal-page URLs: extensionless aliases redirect to the files.
app.get(['/privacy', '/terms'], (req, res) => res.redirect(301, `${req.path}.html`));
// Cache policy parity with .htaccess (which only applies on static hosting):
// Vite emits content-hashed bundles under /assets, so a hashed name can be
// cached immutably for a year — the URL changes when the content does.
// Anything unhashed must revalidate, or a deploy would keep serving the old
// file. HTML always revalidates (no-cache still allows a cheap 304 via
// ETag) so students never get a stale shell pointing at deleted bundles;
// unhashed public files get short lifetimes instead of revalidating on
// every visit.
const HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.[^.]+$/;
app.use('/assets', express.static(path.join(root, 'assets'), {
  dotfiles: 'deny',
  index: false,
  setHeaders: (res, filePath) => {
    res.setHeader('Cache-Control', HASHED_ASSET.test(path.basename(filePath))
      ? 'public, max-age=31536000, immutable'
      : 'no-cache');
  },
}));
const publicCacheControl = (name) => {
  if (name.endsWith('.html')) return 'no-cache';
  if (name === 'robots.txt' || name === 'sitemap.xml' || name === 'manifest.webmanifest') return 'public, max-age=3600';
  return 'public, max-age=86400';
};
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const name = req.path.replace(/^\//, '');
  if (!PUBLIC_FILES.has(name)) return next();
  res.setHeader('Cache-Control', publicCacheControl(name));
  return res.sendFile(path.join(root, name));
});
app.get('*', (req, res) => {
  // A missing file (stale hashed bundle, typo'd asset) is a real 404.
  // Returning index.html for it masks deploy skew and can loop reloads.
  if (path.extname(req.path)) return res.status(404).type('text/plain').send('Not found.');
  const index = fs.existsSync(path.join(root, 'index.html')) ? 'index.html' : 'index.src.html';
  res.setHeader('Cache-Control', 'no-cache');
  return res.sendFile(path.join(root, index));
});
app.listen(PORT, () => console.log(`GetJobReady listening on ${PORT}`));