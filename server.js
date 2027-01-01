var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// ai-router.cjs
var require_ai_router = __commonJS({
  "ai-router.cjs"(exports2, module2) {
    var DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3.7-flash";
    var WORKER_URL = (process.env.AI_PROXY_URL || "https://getjobready-ai-proxy.mnijhara.workers.dev").replace(/\/$/, "");
    var GENERATE_URL = `${WORKER_URL}/generate`;
    var workerFailures = 0;
    var workerCooldownUntil = 0;
    var workerRequests = 0;
    var lastWorkerUse = 0;
    function configured() {
      return Boolean(WORKER_URL);
    }
    var cooldownRemainingSeconds = () => Math.max(0, Math.ceil((workerCooldownUntil - Date.now()) / 1e3));
    function publicStatus2() {
      const healthy = Date.now() >= workerCooldownUntil;
      return {
        configured: configured(),
        healthy: configured() && healthy,
        router: "Cloudflare AI proxy with automatic failover",
        requests: workerRequests,
        lastRequestAt: lastWorkerUse || null,
        retryAfterSeconds: healthy ? 0 : cooldownRemainingSeconds()
      };
    }
    function markFailure(status, retryAfterMs = null) {
      workerFailures += 1;
      const baseSeconds = status === 429 ? Math.min(90, 10 * workerFailures) : status === 401 || status === 403 ? 300 : 15;
      const hintedSeconds = Number.isFinite(retryAfterMs) ? Math.min(300, Math.ceil(retryAfterMs / 1e3)) : 0;
      workerCooldownUntil = Date.now() + Math.max(baseSeconds, hintedSeconds) * 1e3;
    }
    function markSuccess() {
      workerFailures = 0;
      workerCooldownUntil = 0;
    }
    function parseJson(text) {
      const cleaned = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
      try {
        return JSON.parse(cleaned);
      } catch {
        throw new Error("Gemini returned invalid JSON");
      }
    }
    function extractText(data) {
      if (typeof data === "string") return data;
      if (data?.candidates?.[0]?.content?.parts) return data.candidates[0].content.parts.map((p) => p.text || "").join("");
      if (typeof data?.text === "string") return data.text;
      if (typeof data?.output === "string") return data.output;
      if (typeof data?.response === "string") return data.response;
      if (typeof data?.result === "string") return data.result;
      if (data?.result && typeof data.result === "object") return JSON.stringify(data.result);
      return "";
    }
    var sleep = (ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(codedError("Client disconnected", "AI_CLIENT_ABORTED"));
      const onAbort = () => {
        clearTimeout(timer);
        reject(codedError("Client disconnected", "AI_CLIENT_ABORTED"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    var jitteredBackoffMs = (attempt, baseMs) => {
      const ceiling = baseMs * 2 ** (attempt - 1);
      return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
    };
    var parseRetryAfterMs = (header, now = Date.now()) => {
      const value = String(header || "").trim();
      if (!value) return null;
      if (/^\d+$/.test(value)) return Number(value) * 1e3;
      const at = Date.parse(value);
      return Number.isFinite(at) ? Math.max(0, at - now) : null;
    };
    var clampEnvInt = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    var REQUEST_TIMEOUT_MS = clampEnvInt(process.env.AI_REQUEST_TIMEOUT_MS, 25e3, 1e3, 12e4);
    var MAX_RESPONSE_BYTES = clampEnvInt(process.env.AI_MAX_RESPONSE_BYTES, 2e6, 65536, 16e6);
    var MAX_RETRY_WAIT_MS = clampEnvInt(process.env.AI_MAX_RETRY_WAIT_MS, 2e3, 100, 1e4);
    var codedError = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
    async function readBodyCapped(response) {
      if (!response.body) {
        const text = await response.text();
        if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
          throw codedError("AI proxy response too large", "AI_RESPONSE_TOO_LARGE");
        }
        return text;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (; ; ) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {
          });
          throw codedError("AI proxy response too large", "AI_RESPONSE_TOO_LARGE");
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks).toString("utf8");
    }
    async function generate2(prompt, options = {}) {
      if (!configured()) throw Object.assign(new Error("AI_NOT_CONFIGURED"), { code: "AI_NOT_CONFIGURED" });
      if (options.signal?.aborted) throw codedError("Client disconnected", "AI_CLIENT_ABORTED");
      if (Date.now() < workerCooldownUntil) {
        throw codedError("AI_PROXY_COOLDOWN", "AI_PROXY_COOLDOWN", { retryAfterSeconds: cooldownRemainingSeconds() });
      }
      const suppliedParts = options.parts || (prompt ? [{ text: prompt }] : []);
      const allParts = suppliedParts.length ? suppliedParts : [{ text: prompt || "" }];
      const model = options.model || DEFAULT_MODEL;
      const generationConfig = {
        responseMimeType: options.responseMimeType || "application/json",
        maxOutputTokens: options.maxOutputTokens || 6e3
      };
      const body = {
        model,
        contents: [{ role: "user", parts: allParts }],
        generationConfig
      };
      workerRequests += 1;
      lastWorkerUse = Date.now();
      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const controller = new AbortController();
        let deadlineFired = false;
        const timeout = setTimeout(() => {
          deadlineFired = true;
          controller.abort();
        }, REQUEST_TIMEOUT_MS);
        const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
        try {
          const response = await fetch(GENERATE_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal
          });
          const rawBody = await readBodyCapped(response);
          if (!response.ok) {
            const retryable = response.status === 429 || response.status >= 500;
            const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
            if (retryable && retryAfterMs !== null && retryAfterMs > MAX_RETRY_WAIT_MS) {
              markFailure(response.status, retryAfterMs);
              throw codedError(`AI proxy ${response.status}: retry after ${cooldownRemainingSeconds()}s`, "AI_UPSTREAM_RETRY_AFTER", {
                status: response.status,
                retryAfterSeconds: cooldownRemainingSeconds()
              });
            }
            if (retryable && attempt < maxAttempts) {
              const waitMs = retryAfterMs !== null ? retryAfterMs + Math.round(Math.random() * 250) : jitteredBackoffMs(attempt, response.status === 429 ? 500 : 300);
              await sleep(waitMs, options.signal);
              continue;
            }
            markFailure(response.status, retryAfterMs);
            throw codedError(`AI proxy ${response.status}: ${rawBody.slice(0, 300)}`, "AI_PROXY_HTTP", {
              status: response.status,
              ...response.status === 429 || response.status === 503 ? { retryAfterSeconds: cooldownRemainingSeconds() } : {}
            });
          }
          let data;
          try {
            data = JSON.parse(rawBody);
          } catch {
            throw codedError("AI proxy returned invalid JSON", "AI_INVALID_RESPONSE", { retryable: true });
          }
          const text = extractText(data);
          if (!text) {
            if (data && typeof data === "object" && !Array.isArray(data)) {
              markSuccess();
              return options.json === false ? JSON.stringify(data) : data;
            }
            throw codedError("AI proxy returned an empty response", "AI_INVALID_RESPONSE", { retryable: true });
          }
          markSuccess();
          return options.json === false ? text : parseJson(text);
        } catch (error) {
          if (options.signal?.aborted) throw codedError("Client disconnected", "AI_CLIENT_ABORTED");
          if (deadlineFired) {
            markFailure(500);
            throw codedError("AI proxy request timed out", "AI_TIMEOUT");
          }
          if (error.code === "AI_PROXY_HTTP" || error.code === "AI_UPSTREAM_RETRY_AFTER") throw error;
          if (error.code === "AI_RESPONSE_TOO_LARGE") {
            markFailure(500);
            throw error;
          }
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
      throw new Error("AI proxy request failed");
    }
    module2.exports = { generate: generate2, publicStatus: publicStatus2, configured };
  }
});

// server.cjs
var express = require("express");
var path = require("path");
var fs = require("fs");
var cors = require("cors");
var { generate, publicStatus } = require_ai_router();
var app = express();
var PORT = process.env.PORT || 4173;
var root = __dirname;
var allowedOrigin = (process.env.PUBLIC_BASE_URL || "https://getjobready.online").replace(/\/$/, "");
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(cors({ origin: (origin, callback) => {
  if (!origin || !allowedOrigin || origin === allowedOrigin) return callback(null, true);
  return callback(null, false);
}, methods: ["GET", "POST", "OPTIONS"], credentials: false }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
  }
  next();
});
var rateBuckets = /* @__PURE__ */ new Map();
var RATE_WINDOW_MS = 6e4;
var RATE_LIMIT = 45;
var RATE_MAX_BUCKETS = 5e3;
var cleanupRateBuckets = (now) => {
  if (rateBuckets.size <= RATE_MAX_BUCKETS) return;
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.start > RATE_WINDOW_MS) rateBuckets.delete(key);
    if (rateBuckets.size <= RATE_MAX_BUCKETS) break;
  }
};
app.use("/api", (req, res, next) => {
  if (req.path === "/health" || req.path === "/ai-status") return next();
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const bucket = rateBuckets.get(key) || { start: now, count: 0 };
  if (now - bucket.start > RATE_WINDOW_MS) {
    bucket.start = now;
    bucket.count = 0;
  }
  bucket.count += 1;
  rateBuckets.set(key, bucket);
  cleanupRateBuckets(now);
  const resetSeconds = Math.min(RATE_WINDOW_MS / 1e3, Math.max(1, Math.ceil((bucket.start + RATE_WINDOW_MS - now) / 1e3)));
  res.setHeader("RateLimit-Limit", String(RATE_LIMIT));
  res.setHeader("RateLimit-Remaining", String(Math.max(0, RATE_LIMIT - bucket.count)));
  res.setHeader("RateLimit-Reset", String(resetSeconds));
  if (bucket.count > RATE_LIMIT) {
    res.setHeader("Retry-After", String(resetSeconds));
    return res.status(429).json({ error: `Too many requests. Please try again in ${resetSeconds} second${resetSeconds === 1 ? "" : "s"}.`, retryAfterSeconds: resetSeconds });
  }
  next();
});
var uploadJson = express.json({ limit: "8mb" });
var standardJson = express.json({ limit: "1mb" });
var UPLOAD_ROUTES = /* @__PURE__ */ new Set(["/api/analyze-upload", "/api/extract-cv", "/api/interview-turn"]);
app.use((req, res, next) => {
  const normalized = req.path.toLowerCase().replace(/\/+$/, "") || "/";
  if (normalized !== "/api" && !normalized.startsWith("/api/")) return next();
  return (UPLOAD_ROUTES.has(normalized) ? uploadJson : standardJson)(req, res, next);
});
var aiSignal = (res) => {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller.signal;
};
var clientGone = (error) => error?.code === "AI_CLIENT_ABORTED";
var aiBusy = (res, error, message) => {
  const seconds = Number(error?.retryAfterSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return false;
  const retryAfterSeconds = Math.min(300, Math.max(1, Math.ceil(seconds)));
  res.setHeader("Retry-After", String(retryAfterSeconds));
  res.status(503).json({
    error: `${message} Please try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}.`,
    retryAfterSeconds
  });
  return true;
};
var str = (value, max = 1e5) => typeof value === "string" ? value.slice(0, max) : "";
var base64Data = (value) => typeof value === "string" ? value : "";
var CV_MIMES = ["application/pdf", "text/plain", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];
var safeHistory = (history) => JSON.stringify(Array.isArray(history) ? history.slice(-6) : []).slice(0, 12e3);
var cvBytesMatchMime = (data, mime) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1) return false;
  let buffer;
  try {
    buffer = Buffer.from(data, "base64");
  } catch {
    return false;
  }
  if (!buffer.length) return false;
  if (mime === "application/pdf") return buffer.subarray(0, 1024).includes("%PDF-");
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return buffer.length > 4 && buffer[0] === 80 && buffer[1] === 75 && buffer[2] === 3 && buffer[3] === 4;
  }
  if (mime === "text/plain") {
    if (buffer.includes(0) || buffer.subarray(0, 1024).includes("%PDF-")) return false;
    if (buffer.length > 4 && buffer[0] === 80 && buffer[1] === 75) return false;
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      return false;
    }
    return true;
  }
  return false;
};
var clampScore = (value, fallback = 0) => {
  if (value === null || value === void 0 || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : fallback;
};
var strList = (value, max, maxLen = 500) => (Array.isArray(value) ? value : []).filter((item) => typeof item === "string" && item.trim()).slice(0, max).map((item) => item.trim().slice(0, maxLen));
var normalizeAnalysis = (data) => {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid AI analysis");
  return {
    score: clampScore(data.score),
    headline: str(data.headline, 300),
    summary: str(data.summary, 2e3),
    highlights: strList(data.highlights, 4),
    gaps: strList(data.gaps, 5),
    cvImprovements: strList(data.cvImprovements, 5),
    rewrittenBullets: strList(data.rewrittenBullets, 4, 1e3),
    plan: strList(data.plan, 7),
    interviewQuestions: strList(data.interviewQuestions, 5, 1e3)
  };
};
var normalizeFeedback = (data) => {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid AI feedback");
  return {
    score: clampScore(data.score),
    strengths: strList(data.strengths, 4),
    improvements: strList(data.improvements, 4),
    nextAction: str(data.nextAction, 1e3)
  };
};
var isRecord = (data) => Boolean(data) && typeof data === "object" && !Array.isArray(data);
var normalizeCoach = (data) => {
  if (!isRecord(data)) throw new Error("Invalid AI coaching");
  const out = { diagnosis: str(data.diagnosis, 2e3) };
  if (Number.isFinite(Number(data.score)) && data.score !== null && data.score !== "") out.score = clampScore(data.score);
  for (const [field, max] of [["workflows", 5], ["promptExamples", 5], ["guardrails", 5], ["actions", 5], ["sevenDayPlan", 7]]) {
    const list = strList(data[field], max, 1e3);
    if (list.length) out[field] = list;
  }
  for (const field of ["weeklyHabit", "reflectionQuestion", "nextAction"]) {
    const value = str(data[field], 1e3).trim();
    if (value) out[field] = value;
  }
  return out;
};
var normalizeDemo = (data) => {
  if (!isRecord(data)) throw new Error("Invalid AI demo");
  return {
    title: str(data.title, 300),
    tagline: str(data.tagline, 1e3),
    users: str(data.users, 1e3),
    impact: str(data.impact, 1e3),
    pitch: strList(data.pitch, 4, 1e3),
    // Generated prototype HTML is rendered only in the sandboxed iframe;
    // cap its size so one reply cannot bloat the page/download.
    html: str(data.html, 3e5)
  };
};
var normalizeMentor = (data) => {
  if (!isRecord(data)) throw new Error("Invalid AI mentor response");
  const takeaways = strList(data.keyTakeaways, 3, 500);
  return {
    reply: str(data.reply, 8e3).trim() || "Here is how you can approach this with modern AI workflows.",
    recommendedPrompt: str(data.recommendedPrompt, 4e3),
    keyTakeaways: takeaways.length ? takeaways : ["Structure prompts with Context, Task, and Constraints.", "Always verify numbers and calculations independently."],
    recommendedCourse: str(data.recommendedCourse, 500).trim() || "DeepLearning.AI: Generative AI for Everyone (Coursera)",
    nextQuestion: str(data.nextQuestion, 1e3).trim() || "What specific project or document would you like to automate next?"
  };
};
var normalizeRoleplay = (data) => {
  if (!isRecord(data)) throw new Error("Invalid roleplay response");
  const reply = (str(data.characterReply, 4e3) || str(data.reply, 4e3)).trim();
  const resilienceScore = clampScore(data.resilienceScore ?? data.score, 80);
  const diplomacyScore = clampScore(data.diplomacyScore, Math.min(100, resilienceScore + 4));
  const whatWorked = str(data.whatWorked, 1e3).trim() || "Constructive communication.";
  const whatToImprove = str(data.whatToImprove, 1e3).trim() || "Ensure a clear timeline is provided.";
  const recommendedScript = (str(data.recommendedScript, 2e3) || str(data.executiveScript, 2e3)).trim();
  const frameworkTip = (str(data.frameworkTip, 1e3) || str(data.reframingTip, 1e3)).trim();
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
      reframingTip: frameworkTip
    }
  };
};
app.get("/api/health", (req, res) => res.json({ ok: true, service: "getjobready", ai: publicStatus() }));
app.get("/api/ai-status", (req, res) => res.json(publicStatus()));
var analysisPrompt = (cv, jd, career, mode = "specific") => mode === "general" ? `You are an expert campus recruiter and CV strategist. Analyse this student's CV WITHOUT assuming a specific job. Return ONLY valid JSON with exactly these keys: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4; rewrite only when source evidence supports it and never invent facts), plan (exactly 7 actionable steps), interviewQuestions (exactly 5 general interview questions grounded in the CV). Questions must test the candidate's actual projects, experience, achievements, strengths, weaknesses, teamwork, ownership, problem solving and behavioural readiness. Do not invent employers, skills, achievements or a target role.

CV:
${String(cv).slice(0, 4e4)}` : `You are an expert campus recruiter, CV strategist and career coach. Analyse this student's CV against the target job description. Career mode: ${career}. Return ONLY valid JSON with exactly these keys: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4; rewrite only when source evidence supports it and never invent facts), plan (exactly 7 actionable steps), interviewQuestions (exactly 5 role-specific questions). Prioritise evidence, skills, role fit, measurable impact and realistic campus-placement advice.

CV:
${String(cv).slice(0, 4e4)}

JOB DESCRIPTION:
${String(jd).slice(0, 3e4)}`;
app.post("/api/analyze", async (req, res) => {
  const body = req.body || {};
  const cv = str(body.cv, 4e4), jd = str(body.jd, 3e4), career = str(body.career, 40) || "job", mode = str(body.mode, 20) || "specific";
  if (!cv.trim() && !jd.trim()) return res.status(400).json({ error: "CV or job description is required." });
  try {
    return res.json(normalizeAnalysis(await generate(analysisPrompt(cv, jd, career, mode), { signal: aiSignal(res) })));
  } catch (error) {
    if (clientGone(error)) return;
    console.error("analyze:", error.message);
    if (aiBusy(res, error, "AI analysis is temporarily unavailable.")) return;
    return res.status(503).json({ error: "AI analysis is temporarily unavailable. Please retry in a moment." });
  }
});
app.post("/api/analyze-upload", async (req, res) => {
  const body = req.body || {};
  const data = base64Data(body.data), mime = body.mime === void 0 ? "application/pdf" : str(body.mime, 100), jd = str(body.jd, 3e4), career = str(body.career, 40) || "job", mode = str(body.mode, 20) || "specific";
  if (!data) return res.status(400).json({ error: "CV file data is required." });
  if (data.length > 7e6) return res.status(413).json({ error: "CV file is too large. Please keep it under 5 MB." });
  if (!CV_MIMES.includes(mime)) return res.status(415).json({ error: "Unsupported CV file type." });
  if (!cvBytesMatchMime(data, mime)) return res.status(415).json({ error: "CV file content does not match its declared type." });
  try {
    const prompt = mode === "general" ? `You are an expert campus recruiter and CV strategist. Read the attached CV WITHOUT assuming a target job. Return ONLY valid JSON with exactly: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4 without inventing facts), plan (exactly 7 actionable steps), interviewQuestions (exactly 5 general interview questions grounded in this CV). Questions must cover the candidate's actual projects, experience, achievements, teamwork, ownership, problem solving and behavioural readiness. Do not invent facts or assume a role.` : `You are an expert campus recruiter. Read the attached CV and analyse it against the target job description. Career mode: ${career}. Return ONLY valid JSON with exactly: score (0-100), headline, summary, highlights (max 4), gaps (max 5), cvImprovements (max 5), rewrittenBullets (max 4 without inventing facts), plan (exactly 7), interviewQuestions (exactly 5 role-specific questions). Target JD:
${String(jd).slice(0, 3e4)}`;
    return res.json(normalizeAnalysis(await generate("", { parts: [{ text: prompt }, { inlineData: { mimeType: mime, data } }], signal: aiSignal(res) })));
  } catch (error) {
    if (clientGone(error)) return;
    console.error("analyze-upload:", error.message);
    if (aiBusy(res, error, "AI analysis is temporarily unavailable.")) return;
    return res.status(503).json({ error: "AI analysis is temporarily unavailable. Please retry in a moment." });
  }
});
app.post("/api/extract-cv", async (req, res) => {
  const body = req.body || {};
  const data = base64Data(body.data), mime = body.mime === void 0 ? "application/pdf" : str(body.mime, 100);
  if (!data) return res.status(400).json({ error: "CV file data is required." });
  if (data.length > 7e6) return res.status(413).json({ error: "CV file is too large. Please keep it under 5 MB." });
  if (!CV_MIMES.includes(mime)) return res.status(415).json({ error: "Unsupported CV file type." });
  if (!cvBytesMatchMime(data, mime)) return res.status(415).json({ error: "CV file content does not match its declared type." });
  if (mime === "application/pdf") {
    try {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const buffer = Buffer.from(data, "base64");
      const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), disableWorker: true }).promise;
      let out = "";
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const textContent = await page.getTextContent();
        out += textContent.items.map((x) => x.str).join(" ") + "\n";
      }
      const clean = out.replace(/(\b[A-Za-z]{2,})-\s+([a-z]{2,}\b)/g, "$1$2").replace(/\bTechnolo(?:\.|\b)(?!\w)/gi, "Technology").replace(/\bEngin(?:\.|\b)(?!\w)/gi, "Engineering").replace(/\s+([,;.])/g, "$1").trim();
      if (clean.length > 30 && !/^\s*%PDF-/i.test(clean) && !/\/FlateDecode|\/Linearized/i.test(clean)) {
        return res.json({ text: clean });
      }
    } catch (e) {
      console.warn("Server-side pdfjs extraction error:", e.message);
    }
  }
  if (mime.includes("wordprocessingml") || mime.includes("docx")) {
    try {
      const mammoth = require("mammoth");
      const buffer = Buffer.from(data, "base64");
      const result = await mammoth.extractRawText({ buffer });
      const text = String(result.value || "").trim();
      if (text.length > 20) {
        return res.json({ text });
      }
    } catch (e) {
      console.warn("Server-side mammoth extraction error:", e.message);
    }
  }
  try {
    const prompt = "Extract all readable text from this uploaded CV document faithfully and completely. Keep sections and bullet points. Return ONLY the plain extracted text without commentary.";
    const aiResult = await generate("", { parts: [{ text: prompt }, { inlineData: { mimeType: mime, data } }], signal: aiSignal(res) });
    const text = typeof aiResult === "string" ? aiResult : aiResult?.text || aiResult?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    if (text && text.trim().length > 30) {
      return res.json({ text: text.trim() });
    }
  } catch (e) {
    if (clientGone(e)) return;
    console.warn("Server-side AI extraction error:", e.message);
    if (aiBusy(res, e, "AI document extraction is temporarily unavailable.")) return;
  }
  return res.status(422).json({ error: "Could not extract text from this document." });
});
app.post("/api/interview-feedback", async (req, res) => {
  const body = req.body || {};
  const jd = str(body.jd, 3e4), mode = str(body.mode, 20) || "specific", cv = str(body.cv, 4e4);
  const safeAnswers = Array.isArray(body.answers) ? body.answers.slice(-10).map((a) => ({ question: str(a?.question, 1e3), answer: str(a?.answer, 5e3) })) : [];
  if (!safeAnswers.some((a) => a.answer.trim())) return res.status(400).json({ error: "At least one answered interview question is required." });
  const context = mode === "general" ? `GENERAL CV INTERVIEW. Use the candidate CV as the preparation context:
${String(cv).slice(0, 4e4)}` : `ROLE-SPECIFIC CV + JD INTERVIEW. Use BOTH sources when evaluating evidence, relevance and fit.

CANDIDATE CV:
${String(cv).slice(0, 4e4)}

TARGET JD:
${String(jd).slice(0, 3e4)}`;
  try {
    return res.json(normalizeFeedback(await generate(`You are a demanding but supportive campus interviewer. Evaluate these interview answers. Return ONLY valid JSON with exactly: score (0-100), strengths (max 4), improvements (max 4), nextAction. Assess clarity, structure, evidence, ownership, relevance, communication, confidence and business thinking.

${context}

ANSWERS:
${JSON.stringify(safeAnswers)}`, { signal: aiSignal(res) })));
  } catch (error) {
    if (clientGone(error)) return;
    console.error("interview-feedback:", error.message);
    if (aiBusy(res, error, "Interview feedback is temporarily unavailable.")) return;
    return res.status(503).json({ error: "Interview feedback is temporarily unavailable. Please retry in a moment." });
  }
});
function normalizeTechSpeech(str2) {
  if (!str2 || typeof str2 !== "string") return "";
  let s = " " + str2 + " ";
  s = s.replace(/\b(?:are\s+you|and\s+you|i\s+use|i\s+used)?\s*(?:charged|charge|shard|chat|chart)\s*gpt\b/gi, "used ChatGPT");
  s = s.replace(/\b(?:i\s+use|i\s+used|use|used)?\s*ai\s+(?:delhi|delly|dele)\b/gi, "I used AI daily");
  s = s.replace(/\bai\s+(?:delhi|delly|dele)\b/gi, "AI daily");
  s = s.replace(/\bi\s+use\s+(?:all\s+)?(?:kind|kinds)\s+of\s+clothes\b/gi, "and I used all kinds of tools like Claude");
  s = s.replace(/\b(?:all\s+)?(?:kind|kinds)\s+of\s+clothes\b/gi, "all kinds of tools like Claude");
  s = s.replace(/\b(?:tools|frameworks|models)\s+(?:like|such\s+as)\s+clothes\b/gi, "$1 like Claude");
  s = s.replace(/\b(claught|claud|clod|clawed|cloude)\b/gi, "Claude");
  s = s.replace(/\bi\s+use\s+claude\b/gi, "I used Claude");
  s = s.replace(/\b(?:coding|code)\s+(?:mode|mood)\b/gi, "coding more");
  s = s.replace(/\blearn\s+coding\s+mode\b/gi, "learn coding more");
  s = s.replace(/\bi\s+will\s+like\s+to\b/gi, "I would like to");
  s = s.replace(/\bmy\s+data\s+good\s+job\b/gi, "I did a good job");
  s = s.replace(/\bmy\s+data\b/gi, "I did");
  s = s.replace(/\bi\s+will\s+be\s+(?:your|a)\s+picture\b/gi, "I will do a good job");
  s = s.replace(/\bi\s+did\s+good\s+job\b/gi, "I did a good job");
  s = s.replace(/\bi\s+did\s+a\s+god\s+job\b/gi, "I did a good job");
  s = s.replace(/\btechnolo\b/gi, "technology");
  s = s.replace(/\b(chat\s*gpt|chad\s*gpt|chart\s*gpt|shard\s*gpt|charge\s*gpt|charged\s*gpt)\b/gi, "ChatGPT");
  s = s.replace(/\b(github\s*copilot|git\s*hub\s*co\s*pilot|co\s*pilot)\b/gi, "GitHub Copilot");
  s = s.replace(/\b(vs\s*code|v\s*s\s*code)\b/gi, "VS Code");
  s = s.replace(/\b(git\s*hub)\b/gi, "GitHub");
  s = s.replace(/\b(micro\s*services?)\b/gi, "microservices");
  s = s.replace(/\b(full\s*stack)\b/gi, "full-stack");
  s = s.replace(/\b(back\s*end)\b/gi, "backend");
  s = s.replace(/\b(front\s*end)\b/gi, "frontend");
  return s.replace(/\s+/g, " ").trim();
}
app.post("/api/interview-turn", async (req, res) => {
  const body = req.body || {};
  const jd = str(body.jd, 3e4), cv = str(body.cv, 4e4), mode = str(body.mode, 20) || "specific", career = str(body.career, 40) || "job", question = str(body.question, 1500), answer = str(body.answer, 7e3), history = body.history, turn = body.turn, maxTurns = body.maxTurns;
  const cvMime = CV_MIMES.includes(body.cvMime) ? body.cvMime : "";
  const cvData = cvMime && typeof body.cvData === "string" && body.cvData.length <= 7e6 && cvBytesMatchMime(body.cvData, cvMime) ? body.cvData : "";
  if (!question.trim() || !answer.trim()) return res.status(400).json({ error: "Question and answer are required." });
  const cleanAnswer = normalizeTechSpeech(answer);
  const safeTurn = Math.min(7, Math.max(1, Number(turn) || 1));
  const safeMax = Math.min(7, Math.max(3, Number(maxTurns) || 7));
  const context = mode === "general" ? `GENERAL CV INTERVIEW. The questions must be grounded in the candidate CV and general interview competencies. Candidate CV text (when available):
${String(cv).slice(0, 4e4)}` : `ROLE-SPECIFIC CV + JD INTERVIEW. Target job description:
${String(jd).slice(0, 3e4)}
Candidate CV context:
${String(cv).slice(0, 4e4)}`;
  const prompt = `You are conducting a realistic campus-to-corporate voice interview for a ${career === "internship" ? "summer internship" : "full-time role"}. This is a live conversation, not a questionnaire. Evaluate the candidate's latest spoken answer, decide whether to probe deeper or move to a new competency, and ask exactly ONE concise next question when continuing. Be natural and progressively harder. ${mode === "general" ? "For this general interview, base questions on the candidate CV and general interview readiness; do not assume a target role or invent facts." : "For this role-specific interview, every question must connect the CV evidence to the JD requirements, with role-specific follow-ups."} Do not repeat questions. If the candidate gives a vague claim, ask for evidence; if they give a strong example, probe impact or learning. After ${safeMax} turns, end the interview. Return ONLY JSON with exactly: done (boolean), nextQuestion (string), evaluation (object with score 0-100, strengths array max 2, improvement string), finalFeedback (object or null). If done=true, nextQuestion must be empty and finalFeedback must contain score (0-100), strengths (max 4), improvements (max 4), nextAction. If done=false, finalFeedback must be null.

${context}

TURN ${safeTurn} OF ${safeMax}
CURRENT QUESTION:
${String(question).slice(0, 1500)}

CANDIDATE ANSWER:
${String(cleanAnswer).slice(0, 7e3)}

PREVIOUS TURNS:
${JSON.stringify(Array.isArray(history) ? history.slice(-8) : []).slice(0, 12e3)}`;
  try {
    const parts = cvData && cvMime ? [{ text: prompt }, { inlineData: { mimeType: cvMime, data: cvData } }] : [{ text: prompt }];
    const data = await generate(prompt, { parts, maxOutputTokens: 2500, signal: aiSignal(res) });
    if (!data || typeof data !== "object") throw new Error("Invalid interview turn");
    if (safeTurn >= safeMax) data.done = true;
    data.done = Boolean(data.done);
    data.nextQuestion = data.done ? "" : str(data.nextQuestion, 1e3);
    const evaluation = data.evaluation && typeof data.evaluation === "object" ? data.evaluation : {};
    data.evaluation = {
      score: clampScore(evaluation.score),
      strengths: strList(evaluation.strengths, 2),
      improvement: str(evaluation.improvement, 1e3),
      ...typeof evaluation.modelAnswer === "string" ? { modelAnswer: evaluation.modelAnswer.slice(0, 3e3) } : {},
      ...typeof evaluation.notes === "string" ? { notes: evaluation.notes.slice(0, 2e3) } : {}
    };
    data.finalFeedback = data.done && data.finalFeedback && typeof data.finalFeedback === "object" ? normalizeFeedback(data.finalFeedback) : null;
    return res.json(data);
  } catch (error) {
    if (clientGone(error)) return;
    console.error("interview-turn:", error.message);
    if (aiBusy(res, error, "The AI interviewer is temporarily unavailable. Your answer was not scored.")) return;
    return res.status(503).json({ error: "The AI interviewer is temporarily unavailable. Your answer was not scored. Please retry this turn." });
  }
});
app.post("/api/coach", async (req, res) => {
  const body = req.body || {};
  const module2 = str(body.module, 20) || "corporate", context = str(body.context, 12e3), career = str(body.career, 40) || "job";
  if (!context.trim()) return res.status(400).json({ error: "Tell the coach a little about your goal or CV first." });
  const prompt = module2 === "ai" ? `Create a practical AI-at-work learning sprint for a student entering a ${career === "internship" ? "summer internship" : "corporate role"}. Focus on research, writing, analysis, meetings, automation, verification and responsible use. Return ONLY JSON with diagnosis, workflows (5), promptExamples (5), guardrails (5), sevenDayPlan (7). Context: ${String(context).slice(0, 12e3)}` : `Create a practical corporate-readiness micro-plan for a student entering a ${career === "internship" ? "summer internship" : "first full-time role"}. Focus on resilience, stress management, feedback, communication, priorities, boundaries and asking for help. Return ONLY JSON with score, diagnosis, actions (5), weeklyHabit, reflectionQuestion. Student context: ${String(context).slice(0, 12e3)}`;
  try {
    return res.json(normalizeCoach(await generate(prompt, { signal: aiSignal(res) })));
  } catch (error) {
    if (clientGone(error)) return;
    console.error("coach:", error.message);
    if (aiBusy(res, error, "AI coaching is temporarily unavailable.")) return;
    return res.status(503).json({ error: "AI coaching is temporarily unavailable. Please retry in a moment." });
  }
});
app.post("/api/aimentor", async (req, res) => {
  const body = req.body || {};
  const message = str(body.message || body.candidateMessage || body.userMessage, 3e3).trim();
  const history = body.history || body.messages || [];
  const career = str(body.career, 40) || "job";
  const cv = str(body.cv, 4e3);
  const topic = str(body.topic, 100) || "general";
  if (!message) return res.status(400).json({ error: "Message is required." });
  const prompt = `You are Alex Rivera, Principal AI Workflow Strategist & Enterprise AI Mentor at GetJobReady.
Your mission is to guide a student or early-career candidate entering a ${career === "internship" ? "summer internship" : "corporate job"} on how to use generative AI (ChatGPT, Claude, Microsoft Copilot, Cursor) effectively and responsibly in their daily work, and how they can learn more.

Candidate Context (CV/Profile):
${cv || "General student / early career candidate"}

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
    const data = await generate(prompt, { maxOutputTokens: 2e3, signal: aiSignal(res) });
    return res.json(normalizeMentor(data));
  } catch (error) {
    if (clientGone(error)) return;
    console.error("aimentor:", error.message);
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
    if (lower.includes("course") || lower.includes("learn") || lower.includes("start") || lower.includes("certif")) {
      reply = "To build a rock-solid foundation in workplace AI, start with Andrew Ng's 'Generative AI for Everyone' on Coursera (100% free audit) to understand foundational capabilities and limitations. Next, complete Vanderbilt University's 'Prompt Engineering for ChatGPT' to master advanced prompt design patterns, and earn Microsoft's free 'Career Essentials in Generative AI' certificate on LinkedIn Learning.";
      promptTemplate = `Act as a senior learning coach. Help me design a 14-day study sprint to master prompt engineering and AI workflow automation for my upcoming [insert role/industry]. Include daily 30-minute practice tasks and verification milestones.`;
      takeaways = [
        "Audit free courses on Coursera (select 'Audit course' to access all videos and materials for $0).",
        "Practice building 1 real workflow daily instead of just passively watching videos.",
        "Add verified credentials to your LinkedIn profile to signal forward-thinking agility."
      ];
      course = "Vanderbilt University: Prompt Engineering for ChatGPT (Coursera)";
      nextQ = "Are you looking to focus more on non-technical business workflows (writing/strategy) or technical workflows (coding/data analysis)?";
    } else if (lower.includes("memo") || lower.includes("writ") || lower.includes("scqa") || lower.includes("draft")) {
      reply = "For high-stakes executive writing, never ask AI to simply 'write a memo'. High-performing professionals use the SCQA framework (Situation, Complication, Key Question, and Answer) combined with strict length and tone constraints to eliminate fluff.";
      promptTemplate = `Act as an engagement manager at McKinsey. Convert the following bullet points into a crisp 1-page executive brief for senior leadership. Use the SCQA framework: Situation, Complication, Key Question, and Answer. Focus ruthlessly on bottom-line decisions and include a risk mitigation table. Input: [paste data].`;
      takeaways = [
        "Supply a strong reference persona and target audience.",
        "Set strict negative constraints (e.g. 'No corporate buzzwords or vague filler').",
        "Request alternative recommendation angles to stress-test your thinking."
      ];
      course = "University of Leeds: Communication and Interpersonal Skills at Work (FutureLearn)";
      nextQ = "Would you like to see how to adapt this prompt for a weekly Friday manager update?";
    } else if (lower.includes("meeting") || lower.includes("raci") || lower.includes("transcript") || lower.includes("notes")) {
      reply = "Transforming messy meeting transcripts into structured action tables is one of the highest-leverage AI workflows. The model excels at clustering dialogue into decisions, open risks, and strict RACI accountability matrices.";
      promptTemplate = `I have pasted the raw transcript of a team alignment meeting below. Extract: 1. Decisions agreed upon, 2. Key open questions or roadblocks, 3. A Markdown RACI table with columns: Action Item, Responsible Owner, Accountable Stakeholder, Deadline. Transcript: [paste transcript].`;
      takeaways = [
        "Instruct the model to distinguish between 'agreed decisions' and 'informal suggestions'.",
        "Always demand a table format with clear ownership columns.",
        "Verify timestamps and speaker names against the original recording."
      ];
      course = "Google: Project Execution: Running the Project & Managing Risk (Coursera)";
      nextQ = "Do your team meetings usually happen on Zoom, Teams, or Google Meet?";
    } else if (lower.includes("data") || lower.includes("excel") || lower.includes("anomal") || lower.includes("outlier")) {
      reply = "When analyzing spreadsheets and metrics with AI, use Python-assisted analysis (like Advanced Data Analysis in ChatGPT or Claude Artifacts). Always prompt the model to inspect column distributions, calculate percentage variances, and generate hypothesis explanations for anomalies.";
      promptTemplate = `I have provided tabular business performance data below. 1. Identify the top 3 statistical outliers or week-over-week drops. 2. Calculate variance percentages for key KPIs. 3. Formulate 3 testable business hypotheses that could explain these variances. Data: [paste tabular rows].`;
      takeaways = [
        "Ask the model to show the exact formula or code used to calculate metrics.",
        "Spot-check summary totals manually before presenting to stakeholders.",
        "Pair anomaly detection with qualitative hypotheses for executive impact."
      ];
      course = "Harvard CS50: Introduction to Artificial Intelligence with Python (edX)";
      nextQ = "What type of data are you working with \u2014 sales, marketing, finance, or operations?";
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
app.post("/api/roleplay", async (req, res) => {
  const body = req.body || {};
  const message = str(body.message || body.candidateMessage, 3e3).trim();
  const scenario = str(body.scenario || body.scenarioId, 50) || "criticism";
  const history = body.history || body.messages || [];
  const career = str(body.career, 40) || "job";
  const cv = str(body.cv, 4e3);
  if (!message) return res.status(400).json({ error: "Message is required." });
  const scenarios = {
    criticism: {
      persona: "Vikram Mehta (Director of Operations / Practice Lead)",
      context: "Critical manager feedback dilemma. You gave sharp, urgent feedback on a deliverable that lacks depth and data citations. The student is answering you."
    },
    "critical-feedback": {
      persona: "Vikram Mehta (Director of Operations / Practice Lead)",
      context: "Critical manager feedback dilemma. You gave sharp, urgent feedback on a deliverable that lacks depth and data citations. The student is answering you."
    },
    bandwidth: {
      persona: "Sarah Chen (Senior Product Manager & Core Stakeholder)",
      context: "Overloaded bandwidth dilemma. You urgently asked the student to drop their priorities and compile an unvetted 10-page competitor benchmark deck by 4 PM."
    },
    "overloaded-bandwidth": {
      persona: "Sarah Chen (Senior Product Manager & Core Stakeholder)",
      context: "Overloaded bandwidth dilemma. You urgently asked the student to drop their priorities and compile an unvetted 10-page competitor benchmark deck by 4 PM."
    },
    pushback: {
      persona: "Rajesh Nair (VP of Commercial Operations)",
      context: "Public stakeholder pushback dilemma. You challenged their sales cycle recommendations claiming assumptions were theoretical and customer realities were ignored."
    },
    "cross-functional-pushback": {
      persona: "Rajesh Nair (VP of Commercial Operations)",
      context: "Public stakeholder pushback dilemma. You challenged their sales cycle recommendations claiming assumptions were theoretical and customer realities were ignored."
    },
    setback: {
      persona: "Elena Rostova (Head of Client Engagements / Partner)",
      context: "First milestone missed dilemma. The weekly synthesis report was not delivered to the client by 9 AM and the partner heard from the client first."
    },
    "missed-deadline": {
      persona: "Elena Rostova (Head of Client Engagements / Partner)",
      context: "First milestone missed dilemma. The weekly synthesis report was not delivered to the client by 9 AM and the partner heard from the client first."
    }
  };
  const activeScenario = scenarios[scenario] || scenarios.criticism;
  const prompt = `You are running an interactive corporate resilience role-play training for a student in their ${career === "internship" ? "first internship" : "first full-time corporate role"}.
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
    console.error("roleplay:", error.message);
    const isDefensive = /not my fault|you didn't|wasn't me|confused by your|blame/i.test(message);
    const acknowledges = /thank you|appreciate|ownership|fix|update|priority|by \d|pm|am/i.test(message);
    const score = acknowledges && !isDefensive ? 85 : isDefensive ? 45 : 70;
    const replyText = acknowledges ? "I appreciate you addressing this head-on. Let's make sure the revised numbers are updated and verified. Please send me the updated draft before 3:45 PM so we can do a final review before leadership joins." : "I hear your explanation, but right now the client partner is walking into that room in 45 minutes. What is the immediate contingency plan to get these deliverables client-ready?";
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
app.post("/api/demo", async (req, res) => {
  const body = req.body || {};
  const company = str(body.company, 500) || "Target company", problem = str(body.problem, 12e3), idea = str(body.idea, 5e3);
  if (!problem.trim()) return res.status(400).json({ error: "Describe the company problem first." });
  try {
    return res.json(normalizeDemo(await generate(`You are a product strategist helping a student impress a corporate interviewer. Analyse the company problem and create a credible product concept. Return ONLY valid JSON with: title, tagline, users, impact, pitch (array of 4 bullets), html. The html must be a complete self-contained polished interactive HTML document, inline CSS only, responsive, no external assets. It must include an interactive "Simulate Workflow" button with an inline <script> that demonstrates an in-page animated workflow progression, updating DOM status, logs, or metrics visually when clicked (do NOT use alert()). Company: ${String(company).slice(0, 500)}. Problem: ${String(problem).slice(0, 12e3)}. Candidate idea: ${String(idea).slice(0, 5e3)}`, { signal: aiSignal(res) })));
  } catch (error) {
    if (clientGone(error)) return;
    console.error("demo:", error.message);
    if (aiBusy(res, error, "AI prototype generation is temporarily unavailable.")) return;
    return res.status(503).json({ error: "AI prototype generation is temporarily unavailable. Please retry in a moment." });
  }
});
app.get(/^\/pdf\.worker(?:-[^/]+)?\.(?:mjs|js)$/, (req, res) => {
  const candidates = [
    path.join(root, "dist", "pdf.worker.mjs"),
    path.join(root, "pdf.worker.mjs"),
    path.join(root, "dist", "pdf.worker.js"),
    path.join(root, "pdf.worker.js")
  ];
  const worker = candidates.find((p) => fs.existsSync(p));
  if (!worker) return res.status(503).type("text/plain").send("PDF worker is not available in this deployment.");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.setHeader("Content-Type", "text/javascript; charset=utf-8");
  return res.sendFile(worker);
});
app.use((err, req, res, next) => {
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "Request body is too large." });
  if (err instanceof SyntaxError && err?.status === 400 && Object.prototype.hasOwnProperty.call(err, "body")) return res.status(400).json({ error: "Invalid JSON request body." });
  console.error("request:", err?.message || "Unexpected request error");
  return res.status(500).json({ error: "Unexpected server error." });
});
app.use("/api", (req, res) => res.status(404).json({ error: "API route not found." }));
var PUBLIC_FILES = /* @__PURE__ */ new Set([
  "robots.txt",
  "sitemap.xml",
  "manifest.webmanifest",
  "favicon.svg",
  "favicon.png",
  "favicon.ico",
  "logo.svg",
  "logo.png",
  "og-image.jpg",
  "og-image.png",
  "share-card.png",
  "share-card.svg",
  "apple-touch-icon.png",
  "privacy.html",
  "terms.html"
]);
app.get(["/privacy", "/terms"], (req, res) => res.redirect(301, `${req.path}.html`));
var HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.[^.]+$/;
app.use("/assets", express.static(path.join(root, "assets"), {
  dotfiles: "deny",
  index: false,
  setHeaders: (res, filePath) => {
    res.setHeader("Cache-Control", HASHED_ASSET.test(path.basename(filePath)) ? "public, max-age=31536000, immutable" : "no-cache");
  }
}));
var publicCacheControl = (name) => {
  if (name.endsWith(".html")) return "no-cache";
  if (name === "robots.txt" || name === "sitemap.xml" || name === "manifest.webmanifest") return "public, max-age=3600";
  return "public, max-age=86400";
};
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const name = req.path.replace(/^\//, "");
  if (!PUBLIC_FILES.has(name)) return next();
  res.setHeader("Cache-Control", publicCacheControl(name));
  return res.sendFile(path.join(root, name));
});
app.get("*", (req, res) => {
  if (path.extname(req.path)) return res.status(404).type("text/plain").send("Not found.");
  const index = fs.existsSync(path.join(root, "index.html")) ? "index.html" : "index.src.html";
  res.setHeader("Cache-Control", "no-cache");
  return res.sendFile(path.join(root, index));
});
app.listen(PORT, () => console.log(`GetJobReady listening on ${PORT}`));
