/**
 * inference-client.js
 * Klien HTTP ke ndn-rl inference server (multi-model V42).
 *
 * Kontrak server:
 *   POST /predict      {observations, model_version?, request_id?, run_id?, source?}
 *                      -> 200 {status:"SUCCESS", model_version, bitrate_index, probs, confidence,
 *                              margin, inference_ms, deploy_governor, obs_clipped}
 *                      -> 4xx/5xx {detail}   (TIDAK ada bitrate_index)
 *   POST /predict_all  {observations, models?, request_id?, run_id?}
 *   GET  /models       {default_model, models:[{model_version, deploy_governor, ...}]}
 *
 * Semua fungsi di sini tidak pernah throw: hasilnya {ok:true,...} atau {ok:false, reason, ...}.
 */
import axios from "axios";

// Boleh diisi base URL ("http://host:8000") atau URL lama lengkap (".../predict")
export const AI_BASE_URL = (
  process.env.AI_SERVER_URL ?? "http://192.168.1.17:8000"
)
  .replace(/\/predict\/?$/, "")
  .replace(/\/+$/, "");

const MODELS_REFRESH_MS = Number(process.env.AI_MODELS_REFRESH_MS ?? 60_000);

const http = axios.create({ baseURL: AI_BASE_URL });

let modelsCache = { defaultModel: null, models: [], fetchedAt: 0 };

function errorReason(err) {
  if (
    err.code === "ECONNABORTED" ||
    err.code === "ETIMEDOUT" ||
    err.name === "CanceledError"
  ) {
    return "AI_TIMEOUT";
  }
  if (err.response) {
    if (err.response.status === 404) return "UNKNOWN_MODEL";
    if (err.response.status === 422) return "BAD_OBSERVATION";
    return "AI_ERROR";
  }
  return "AI_UNREACHABLE";
}

function errorDetail(err) {
  const d = err.response?.data?.detail;
  if (typeof d === "string") return d;
  if (d) return JSON.stringify(d);
  return err.message;
}

/**
 * @returns {Promise<{ok:true, data:object, rttMs:number} | {ok:false, reason:string, detail:string, rttMs:number}>}
 */
export async function predict(
  { observations, modelVersion, requestId, runId, source = "ai" },
  timeoutMs,
) {
  const t0 = performance.now();
  try {
    const { data } = await http.post(
      "/predict",
      {
        observations,
        model_version: modelVersion ?? null,
        request_id: requestId ?? null,
        run_id: runId ?? null,
        source,
      },
      { timeout: Math.max(1, Math.round(timeoutMs)) },
    );
    const rttMs = performance.now() - t0;

    // B7: hanya balasan SUCCESS dengan aksi valid yang dianggap keputusan
    if (data?.status !== "SUCCESS" || !Number.isInteger(data.bitrate_index)) {
      return {
        ok: false,
        reason: "AI_INVALID_RESPONSE",
        detail: JSON.stringify(data),
        rttMs,
      };
    }
    return { ok: true, data, rttMs };
  } catch (err) {
    return {
      ok: false,
      reason: errorReason(err),
      detail: errorDetail(err),
      rttMs: performance.now() - t0,
    };
  }
}

/** Satu obs ke beberapa model (shadow / agreement). */
export async function predictAll(
  { observations, models, requestId, runId },
  timeoutMs,
) {
  const t0 = performance.now();
  try {
    const { data } = await http.post(
      "/predict_all",
      {
        observations,
        models: models ?? null,
        request_id: requestId ?? null,
        run_id: runId ?? null,
      },
      { timeout: Math.max(1, Math.round(timeoutMs)) },
    );
    return { ok: true, data, rttMs: performance.now() - t0 };
  } catch (err) {
    return {
      ok: false,
      reason: errorReason(err),
      detail: errorDetail(err),
      rttMs: performance.now() - t0,
    };
  }
}

export async function refreshModels(timeoutMs = 3000) {
  try {
    const { data } = await http.get("/models", { timeout: timeoutMs });
    modelsCache = {
      defaultModel: data.default_model ?? null,
      models: Array.isArray(data.models) ? data.models : [],
      fetchedAt: Date.now(),
    };
    console.log(
      `🧠 [AI] ${AI_BASE_URL} | default=${modelsCache.defaultModel} | models=${modelsCache.models
        .map((m) => m.model_version)
        .join(", ")}`,
    );
  } catch (err) {
    console.warn(
      `⚠️ [AI] Gagal ambil daftar model dari ${AI_BASE_URL}: ${errorDetail(err)}`,
    );
  }
  return modelsCache;
}

export function getModels() {
  return modelsCache;
}

/** true = model dikenal, false = pasti tidak ada, null = daftar belum pernah didapat (biarkan server yang menilai) */
export function isKnownModel(modelVersion) {
  if (!modelsCache.fetchedAt) return null;
  return modelsCache.models.some((m) => m.model_version === modelVersion);
}

export function startModelRefresh() {
  refreshModels();
  const t = setInterval(refreshModels, MODELS_REFRESH_MS);
  t.unref?.();
}
