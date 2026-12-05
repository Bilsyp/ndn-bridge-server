/**
 * websocket-controller.js — Bridge WS <-> NDN Repo <-> ndn-rl inference server (multi-model)
 *
 * Pipeline per INFERENCE_REQUEST:
 *   1. Validasi payload (balas fallback kalau rusak, supaya client tidak deadlock)
 *   2. Bridge cache: memo di NDN Repo yang masih segar           -> source "bridge_hit"
 *   3. Coalescing: memo yang sama sedang ditanyakan ke AI          -> source "coalesced"
 *   4. Antrean AI -> POST /predict (model_version dari client)    -> source "ai"
 *        sukses  : publish memo (kalau boleh) + balas
 *        gagal   : TIDAK publish, balas fallback                  -> source "fallback"
 *
 * Kompatibel dengan abr-ndnv4 (hanya membaca `action` & `token`, tidak kirim modelVersion
 * -> server memakai default model = v39-legacy).
 *
 * Field request (baru, semuanya opsional kecuali 3 yang pertama):
 *   observations, memoName, token
 *   modelVersion   "v42_gov_s42" | "v42_pure_s42" | ...  (kosong = default server)
 *   runId          id run eksperimen (diteruskan ke log bridge & server)
 *   bypassCache    true = jangan baca cache bridge & jangan coalesce
 *   noPublish      true = hasil AI tidak di-publish ke repo (mis. shadow)
 *   shadow         true = request shadow: otomatis bypassCache + noPublish, source "shadow"
 *   shadowAll      true = setelah dibalas, obs juga dikirim ke /predict_all (log agreement)
 *   lastExecIdx    index bitrate yang BENAR-BENAR dieksekusi client (untuk fallback, B5)
 *   memoLifetimeMs lifetime memo yang di-publish dari request ini (freshnessPeriod + expire).
 *                  Kosong = MEMO_LIFETIME_MS (default 5000). Di-clamp ke 500..600000 ms.
 *
 * Fix bug: B1 (field source), B2 (error AI dibalas), B3 (fallback ke job yang dibuang, lihat
 * queue-manager), B4 (budget waktu < timeout client), B5 (fallback = aksi yang dieksekusi client),
 * B6 (memo wajib ber-scope model + memo dari sebelum restart diabaikan), B7 (publish hanya SUCCESS).
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { getMemo, publishMemo, MEMO_LIFETIME_MS } from "./ndn-repo-manager.js";
import { aiQueue, queueStats } from "./queue-manager.js";
import {
  predict,
  predictAll,
  getModels,
  isKnownModel,
  refreshModels,
  startModelRefresh,
} from "./inference-client.js";

// =============================================================================
// KONFIG
// =============================================================================
const NUM_ACTIONS = 4;
const MEMO_PREFIX = "/ndn/memo";

// Client v4 punya safety timeout 2.5s. Bridge harus selesai lebih dulu (B4).
const BRIDGE_BUDGET_MS = Number(process.env.BRIDGE_BUDGET_MS ?? 2000);
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS ?? 1500);
const MIN_AI_BUDGET_MS = 100; // sisa budget lebih kecil dari ini -> tidak usah tanya AI
const SHADOW_ALL_TIMEOUT_MS = Number(process.env.SHADOW_ALL_TIMEOUT_MS ?? 3000);

// Batas lifetime memo yang boleh diminta client (sweep eksperimen)
const MEMO_LIFETIME_MIN_MS = 500;
const MEMO_LIFETIME_MAX_MS = 600_000;

const LOG_DIR = process.env.BRIDGE_LOG_DIR ?? "./logs/bridge";

// =============================================================================
// STATE
// =============================================================================
/** ws -> { clientId, lastAction, warnedUnscoped } */
const clients = new WeakMap();

/**
 * memoName -> { action, modelVersion, expireAt }
 * Diisi hanya oleh publish di proses ini. Memo di repo persistent yang tidak tercatat di sini
 * (mis. dari sebelum restart / dari model lain) diperlakukan sebagai MISS (B6).
 */
const memoMeta = new Map();

/** memoName -> Promise<hasil AI> yang sedang berjalan (coalescing) */
const inflight = new Map();

startModelRefresh();

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of memoMeta) if (v.expireAt <= now) memoMeta.delete(k);
}, 30_000);
sweep.unref?.();

// =============================================================================
// LOG CSV
// =============================================================================
const LOG_COLUMNS = [
  "ts_iso",
  "run_id",
  "client_id",
  "token",
  "request_id",
  "memo_name",
  "model_req",
  "model_used",
  "source",
  "status",
  "reason",
  "action",
  "confidence",
  "margin",
  "inference_ms",
  "queue_ms",
  "ai_rtt_ms",
  "bridge_ms",
  "published",
  "memo_lifetime_ms",
  "obs",
];

let logStream = null;
let logDay = null;

function csvCell(v) {
  if (v === null || v === undefined) return "";
  const s =
    typeof v === "number"
      ? Number.isInteger(v)
        ? String(v)
        : v.toFixed(4)
      : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeLog(row) {
  try {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    if (day !== logDay) {
      logStream?.end();
      fs.mkdirSync(LOG_DIR, { recursive: true });
      // Header berubah (kolom memo_lifetime_ms) -> nama file baru supaya tidak campur format lama
      const file = path.join(LOG_DIR, `bridge_${day}_v2.csv`);
      const isNew = !fs.existsSync(file);
      logStream = fs.createWriteStream(file, { flags: "a" });
      if (isNew) logStream.write(LOG_COLUMNS.join(",") + "\n");
      logDay = day;
    }
    logStream.write(LOG_COLUMNS.map((c) => csvCell(row[c])).join(",") + "\n");
  } catch (err) {
    console.error("❌ [Log] Gagal menulis log bridge:", err.message);
  }
}

// =============================================================================
// HELPER
// =============================================================================
function getClient(ws) {
  let c = clients.get(ws);
  if (!c) {
    c = {
      clientId: randomUUID().slice(0, 8),
      lastAction: null,
      warnedUnscoped: false,
    };
    clients.set(ws, c);
  }
  return c;
}

function send(ws, payload) {
  if (ws.readyState !== 1) return false; // 1 = OPEN
  ws.send(JSON.stringify(payload));
  return true;
}

function clampAction(a) {
  return Math.max(0, Math.min(NUM_ACTIONS - 1, Math.trunc(a)));
}

/** Lifetime memo dari request: kosong/invalid -> default, di luar batas -> di-clamp. */
function parseLifetime(v) {
  if (v === undefined || v === null || v === "") return MEMO_LIFETIME_MS;
  const n = Number(v);
  if (!Number.isFinite(n)) return MEMO_LIFETIME_MS;
  return Math.min(
    Math.max(Math.round(n), MEMO_LIFETIME_MIN_MS),
    MEMO_LIFETIME_MAX_MS,
  );
}

/**
 * B5: fallback = aksi yang SEDANG dieksekusi client.
 * Urutan: lastExecIdx eksplisit -> obs[2] (lastBrNorm = idx/3) -> aksi terakhir yang dikirim -> 0
 */
function holdAction(req, client) {
  if (Number.isInteger(req.lastExecIdx)) return clampAction(req.lastExecIdx);
  const lastBrNorm = req.observations?.[2];
  if (typeof lastBrNorm === "number" && Number.isFinite(lastBrNorm)) {
    return clampAction(Math.round(lastBrNorm * (NUM_ACTIONS - 1)));
  }
  return client.lastAction ?? 0;
}

/** Komponen nama setelah prefix: /ndn/memo/<a>/<b>/... -> ["a","b",...] */
function memoComponents(memoName) {
  return memoName.slice(MEMO_PREFIX.length).split("/").filter(Boolean);
}

/**
 * B6: kalau client memilih model, memo WAJIB diawali nama model
 * (/ndn/memo/<modelVersion>/<buf>/<tp>). Kalau tidak, keputusan antar model bisa ketuker
 * di cache, jadi cache & publish dimatikan untuk request itu.
 */
function isScopedToModel(memoName, modelVersion) {
  if (!modelVersion) return true; // legacy v4: namespace lama, hanya dipakai model default
  return memoComponents(memoName)[0] === modelVersion;
}

function reply(ws, ctx, result) {
  const msg = {
    type: "INFERENCE_RESULT",
    token: ctx.token,
    action: result.action,
    status: result.status,
    source: result.source,
    reason: result.reason ?? null,
    modelVersion: result.modelVersion ?? ctx.modelVersion ?? null,
    probs: result.probs ?? null,
    confidence: result.confidence ?? null,
    margin: result.margin ?? null,
    inferenceMs: result.inferenceMs ?? null,
    queueMs: result.queueMs ?? null,
    aiRttMs: result.aiRttMs ?? null,
    bridgeMs: performance.now() - ctx.t0,
    published: result.published ?? false,
    memoLifetimeMs: result.published ? ctx.memoLifetimeMs : null,
    requestId: ctx.requestId,
  };

  if (result.source !== "fallback" && result.source !== "shadow")
    ctx.client.lastAction = msg.action;
  send(ws, msg);

  writeLog({
    ts_iso: new Date().toISOString(),
    run_id: ctx.runId,
    client_id: ctx.client.clientId,
    token: ctx.token,
    request_id: ctx.requestId,
    memo_name: ctx.memoName,
    model_req: ctx.modelVersion,
    model_used: msg.modelVersion,
    source: msg.source,
    status: msg.status,
    reason: msg.reason,
    action: msg.action,
    confidence: msg.confidence,
    margin: msg.margin,
    inference_ms: msg.inferenceMs,
    queue_ms: msg.queueMs,
    ai_rtt_ms: msg.aiRttMs,
    bridge_ms: msg.bridgeMs,
    published: msg.published,
    memo_lifetime_ms: msg.memoLifetimeMs,
    obs: JSON.stringify(ctx.observations),
  });

  const tag =
    {
      bridge_hit: "🎯",
      coalesced: "🔗",
      ai: "🧠",
      shadow: "👻",
      fallback: "⚠️",
    }[msg.source] ?? "•";
  const life = msg.published ? `, memo ${(ctx.memoLifetimeMs / 1000).toFixed(1)}s` : "";
  console.log(
    `${tag} [${msg.source}] ${ctx.client.clientId}#${ctx.token} ${ctx.memoName} -> ${msg.action}` +
      ` (${msg.modelVersion ?? "default"}${msg.reason ? `, ${msg.reason}` : ""}${life}, ${msg.bridgeMs.toFixed(0)}ms)`,
  );
}

function replyFallback(ws, ctx, reason, extra = {}) {
  reply(ws, ctx, {
    action: holdAction(ctx, ctx.client),
    status: "FALLBACK_HOLD",
    source: "fallback",
    reason,
    ...extra,
  });
}

// =============================================================================
// AI
// =============================================================================
/** Antre ke AI. Resolve {ok, data?, reason?, detail?, rttMs?, queueMs}; tidak pernah reject. */
function askAi(ctx, source) {
  return new Promise((resolve) => {
    aiQueue({
      deadline: ctx.deadline,
      onDrop: (reason) => resolve({ ok: false, reason, queueMs: null }),
      run: async (queueMs) => {
        const remaining = ctx.deadline - Date.now();
        if (remaining < MIN_AI_BUDGET_MS) {
          resolve({ ok: false, reason: "EXPIRED", queueMs });
          return;
        }
        const r = await predict(
          {
            observations: ctx.observations,
            modelVersion: ctx.modelVersion,
            requestId: ctx.requestId,
            runId: ctx.runId,
            source,
          },
          Math.min(AI_TIMEOUT_MS, remaining),
        );
        resolve({ ...r, queueMs });
      },
    });
  });
}

function aiResultFields(r) {
  return {
    action: r.data.bitrate_index,
    modelVersion: r.data.model_version,
    probs: r.data.probs,
    confidence: r.data.confidence,
    margin: r.data.margin,
    inferenceMs: r.data.inference_ms,
    queueMs: r.queueMs,
    aiRttMs: r.rttMs,
  };
}

function fireShadowAll(ctx) {
  predictAll(
    {
      observations: ctx.observations,
      requestId: ctx.requestId,
      runId: ctx.runId,
    },
    SHADOW_ALL_TIMEOUT_MS,
  ).then((r) => {
    if (!r.ok)
      console.warn(
        `👻 [shadowAll] ${ctx.requestId} gagal: ${r.reason} ${r.detail ?? ""}`,
      );
  });
}

// =============================================================================
// PIPELINE
// =============================================================================
async function processInference(ws, ctx) {
  try {
    // Model yang pasti tidak ada -> jangan bebani antrean
    if (ctx.modelVersion && isKnownModel(ctx.modelVersion) === false) {
      refreshModels(); // siapa tahu server baru reload
      replyFallback(ws, ctx, "UNKNOWN_MODEL");
      return;
    }

    // ---------- Shadow: selalu ke AI, tidak menyentuh cache ----------
    if (ctx.shadow) {
      const r = await askAi(ctx, "shadow");
      if (!r.ok)
        return replyFallback(ws, ctx, r.reason, {
          queueMs: r.queueMs,
          aiRttMs: r.rttMs,
        });
      return reply(ws, ctx, {
        ...aiResultFields(r),
        status: "SUCCESS",
        source: "shadow",
      });
    }

    const scoped = isScopedToModel(ctx.memoName, ctx.modelVersion);
    if (!scoped && !ctx.client.warnedUnscoped) {
      ctx.client.warnedUnscoped = true;
      console.warn(
        `⚠️ [WS] ${ctx.client.clientId}: memo "${ctx.memoName}" tidak diawali model "${ctx.modelVersion}". ` +
          `Cache & publish dimatikan. Pakai ${MEMO_PREFIX}/${ctx.modelVersion}/<buf>/<tp>.`,
      );
    }
    const canCache = scoped && !ctx.bypassCache;
    const canPublish = scoped && !ctx.noPublish;

    // ---------- 1. Bridge cache ----------
    if (canCache) {
      const meta = memoMeta.get(ctx.memoName);
      if (meta && meta.expireAt > Date.now()) {
        const cached = await getMemo(ctx.memoName);
        const action = cached === null ? NaN : Number(cached);
        if (Number.isInteger(action)) {
          return reply(ws, ctx, {
            action,
            status: "CACHE_HIT",
            source: "bridge_hit",
            modelVersion: meta.modelVersion,
          });
        }
      }
    }

    // ---------- 2. Coalescing ----------
    if (canCache && inflight.has(ctx.memoName)) {
      const r = await inflight.get(ctx.memoName);
      if (!r.ok) return replyFallback(ws, ctx, r.reason);
      return reply(ws, ctx, {
        ...aiResultFields(r),
        status: "SUCCESS",
        source: "coalesced",
      });
    }

    // ---------- 3. AI ----------
    const pending = askAi(ctx, "ai");
    if (canCache) inflight.set(ctx.memoName, pending);

    let r;
    try {
      r = await pending;
    } finally {
      if (inflight.get(ctx.memoName) === pending) inflight.delete(ctx.memoName);
    }

    if (!r.ok) {
      // B2 + B7: error dibalas, dan tidak ada yang di-publish
      if (r.detail)
        console.warn(`❌ [AI] ${ctx.requestId} ${r.reason}: ${r.detail}`);
      return replyFallback(ws, ctx, r.reason, {
        queueMs: r.queueMs,
        aiRttMs: r.rttMs,
      });
    }

    let published = false;
    if (canPublish) {
      published = await publishMemo(
        ctx.memoName,
        r.data.bitrate_index,
        ctx.memoLifetimeMs,
      );
      if (published) {
        memoMeta.set(ctx.memoName, {
          action: r.data.bitrate_index,
          modelVersion: r.data.model_version,
          expireAt: Date.now() + ctx.memoLifetimeMs,
        });
      }
    }

    reply(ws, ctx, {
      ...aiResultFields(r),
      status: "SUCCESS",
      source: "ai",
      published,
    });

    if (ctx.shadowAll) fireShadowAll(ctx);
  } catch (error) {
    console.error(
      `❌ [WS Controller] ${ctx.requestId} ${ctx.memoName}:`,
      error.message,
    );
    replyFallback(ws, ctx, "BRIDGE_ERROR");
  }
}

// =============================================================================
// HANDLER WS (signature sama dengan versi lama -> WebsocketCore.js tidak perlu diubah)
// =============================================================================
function validateRequest(p) {
  if (!Array.isArray(p.observations) || p.observations.length === 0)
    return "observations harus array";
  if (
    typeof p.memoName !== "string" ||
    !p.memoName.startsWith(MEMO_PREFIX + "/")
  ) {
    return `memoName harus diawali ${MEMO_PREFIX}/`;
  }
  if (p.token === undefined || p.token === null) return "token wajib";
  if (
    p.modelVersion !== undefined &&
    p.modelVersion !== null &&
    typeof p.modelVersion !== "string"
  ) {
    return "modelVersion harus string";
  }
  return null;
}

export function handleMessage(ws, rawMessage) {
  let payload;
  try {
    payload = JSON.parse(rawMessage);
  } catch {
    console.warn("⚠️ [WS] Pesan bukan JSON, diabaikan.");
    return;
  }

  const client = getClient(ws);

  // Info untuk client v6: daftar model + status antrean
  if (payload?.type === "MODELS_REQUEST") {
    const m = getModels();
    send(ws, {
      type: "MODELS",
      defaultModel: m.defaultModel,
      models: m.models,
      fetchedAt: m.fetchedAt,
      queue: queueStats(),
      memoLifetimeDefaultMs: MEMO_LIFETIME_MS,
      clientId: client.clientId,
    });
    return;
  }

  if (payload?.type !== "INFERENCE_REQUEST") return;

  const shadow = payload.shadow === true;
  const ctx = {
    t0: performance.now(),
    deadline: Date.now() + BRIDGE_BUDGET_MS,
    client,
    token: payload.token,
    memoName: payload.memoName,
    observations: payload.observations,
    modelVersion: payload.modelVersion || null,
    runId: payload.runId ?? null,
    requestId: `${client.clientId}-${payload.token ?? "x"}`,
    bypassCache: shadow || payload.bypassCache === true,
    noPublish: shadow || payload.noPublish === true,
    shadow,
    shadowAll: payload.shadowAll === true,
    lastExecIdx: payload.lastExecIdx,
    memoLifetimeMs: parseLifetime(payload.memoLifetimeMs),
  };

  const invalid = validateRequest(payload);
  if (invalid) {
    console.warn(`⚠️ [WS] ${client.clientId}: request ditolak (${invalid}).`);
    // Tetap dibalas kalau ada token, supaya client tidak menunggu sampai timeout
    if (payload.token !== undefined && payload.token !== null)
      replyFallback(ws, ctx, "BAD_REQUEST");
    return;
  }

  processInference(ws, ctx);
}

export function handleClose() {
  console.log("🔌 [WS] Client terputus.");
}
