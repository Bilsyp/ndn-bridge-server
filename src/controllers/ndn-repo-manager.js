import {
  makePersistentDataStore,
  RepoProducer,
  PrefixRegStatic,
} from "@ndn/repo";
import { Data, Name } from "@ndn/packet";
import { fromUtf8, toUtf8 } from "@ndn/util";

export let ndnDataStore = null;

const NDN_MEMO_PREFIX = "/ndn/memo";

// Lifetime default Decision Object (bisa di-override lewat env MEMO_LIFETIME_MS).
// Client boleh minta lifetime lain per request (field memoLifetimeMs), lihat websocket-controller.
// FreshnessPeriod dan expireTime selalu pakai nilai yang sama supaya lifecycle konsisten.
export const MEMO_LIFETIME_MS = Number(process.env.MEMO_LIFETIME_MS ?? 5000);

const REPO_PATH = "./data/ndn-repo";
const memoPublishStats = new Map();

const getWIBInfo = () => {
  const now = new Date();

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);

  const values = Object.fromEntries(
    parts
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, value]),
  );

  return {
    date: `${values.year}-${values.month}-${values.day}`,
    timestamp: `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}:${values.second} WIB`,
  };
};
export const initNDNRepo = async () => {
  if (ndnDataStore) return;

  try {
    // Persistent DataStore
    ndnDataStore = await makePersistentDataStore(REPO_PATH);

    // Expose DataStore melalui NDN endpoint
    RepoProducer.create(ndnDataStore, {
      reg: PrefixRegStatic(new Name(NDN_MEMO_PREFIX)),
    });

    console.log(`📂 [NDN Repo] Persistent Data Store Ready: ${REPO_PATH}`);
    console.log(`📡 [NDN Repo] Prefix registered: ${NDN_MEMO_PREFIX}`);
    console.log(`⏱️ [NDN Repo] Memo lifetime default: ${MEMO_LIFETIME_MS}ms`);
  } catch (error) {
    console.error(
      "❌ [NDN Repo] Gagal menginisialisasi repository:",
      error.message,
    );

    ndnDataStore = null;
    throw error;
  }
};

/**
 * Menyimpan keputusan bitrate ke dalam NDN DataStore.
 *
 * Lifecycle:
 * - FreshnessPeriod menentukan freshness Data dalam konteks NDN.
 * - expireTime menentukan kapan Data dihapus dari DataStore.
 *
 * Keduanya menggunakan lifetime yang sama agar lifecycle konsisten.
 *
 * @param {string} memoName
 * @param {string|number} bitrateIndex
 * @param {number} [lifetimeMs]  default MEMO_LIFETIME_MS
 * @returns {Promise<boolean>} true kalau berhasil disimpan
 */
export const publishMemo = async (
  memoName,
  bitrateIndex,
  lifetimeMs = MEMO_LIFETIME_MS,
) => {
  if (!ndnDataStore) {
    console.warn(
      "⚠️ [NDN Repo] Gagal publish: ndnDataStore belum diinisialisasi.",
    );
    return false;
  }

  if (!Number.isInteger(Number(bitrateIndex))) {
    console.warn(
      `⚠️ [NDN Repo] Gagal publish untuk ${memoName}: Data bitrate tidak valid (${bitrateIndex}).`,
    );
    return false;
  }

  if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0) {
    lifetimeMs = MEMO_LIFETIME_MS;
  }

  try {
    const ndnName = new Name(memoName);

    const decisionData = new Data(ndnName);

    const stringPayload = String(bitrateIndex);
    decisionData.content = toUtf8(stringPayload);

    // NDN freshness lifetime.
    decisionData.freshnessPeriod = lifetimeMs;
    // Tracking dilakukan setelah publish berhasil
    const expireTime = Date.now() + lifetimeMs;

    await ndnDataStore.insert({ expireTime }, decisionData);

    const nowMs = Date.now();
    const wib = getWIBInfo();

    const existing = memoPublishStats.get(memoName);

    if (!existing) {
      memoPublishStats.set(memoName, {
        total: 1,
        todayCount: 1,
        lastPublishedDate: wib.date,
        lastPublishedAt: wib.timestamp,
        lastPublishedAtMs: nowMs,
        lastLifetimeMs: lifetimeMs,
      });

      console.log(
        `🆕 [NDN Repo] FIRST PUBLISH`,
        `| Memo: ${memoName}`,
        `| Lifetime: ${(lifetimeMs / 1000).toFixed(2)}s`,
        `| ${wib.timestamp}`,
      );
    } else {
      const previousPublishedAt = existing.lastPublishedAt;
      const previousPublishedAtMs = existing.lastPublishedAtMs;
      const previousLifetimeMs = existing.lastLifetimeMs ?? lifetimeMs;

      const elapsedMs = nowMs - previousPublishedAtMs;
      const elapsedSec = (elapsedMs / 1000).toFixed(2);

      // Dibandingkan dengan lifetime memo SEBELUMNYA (yang mungkin beda nilainya)
      const expiredBeforeRepublish = elapsedMs >= previousLifetimeMs;

      const isSameDay = existing.lastPublishedDate === wib.date;

      existing.total += 1;
      existing.todayCount = isSameDay ? existing.todayCount + 1 : 1;

      existing.lastPublishedDate = wib.date;
      existing.lastPublishedAt = wib.timestamp;
      existing.lastPublishedAtMs = nowMs;
      existing.lastLifetimeMs = lifetimeMs;

      console.log(`🔁 [NDN Repo] RE-PUBLISH | Memo: ${memoName}`);

      console.log(`   ↳ Previous : ${previousPublishedAt}`);

      console.log(`   ↳ Current  : ${wib.timestamp}`);

      console.log(`   ↳ Elapsed  : ${elapsedSec}s`);

      console.log(`   ↳ Lifetime : ${(lifetimeMs / 1000).toFixed(2)}s`);

      console.log(`   ↳ Expired before republish: ${expiredBeforeRepublish}`);

      console.log(
        `   ↳ Total: ${existing.total}`,
        `| Today: ${existing.todayCount}`,
        `| Previously today: ${isSameDay}`,
      );
    }
    return true;
  } catch (error) {
    console.error(
      `❌ [NDN Repo] Gagal menyimpan data untuk nama [${memoName}]:`,
      error.message,
    );
    return false;
  }
};

/**
 * Mencari Decision Object berdasarkan nama.
 *
 * @param {string} memoName
 * @returns {Promise<string|null>}
 */
export const getMemo = async (memoName) => {
  if (!ndnDataStore) {
    console.warn("⚠️ [NDN Repo] Gagal lookup: ndnDataStore belum siap.");
    return null;
  }

  try {
    const ndnName = new Name(memoName);

    // DataStore menggunakan Interest untuk lookup.
    const dataPacket = await ndnDataStore.get(ndnName);

    if (!dataPacket) {
      return null;
    }

    return fromUtf8(dataPacket.content);
  } catch (error) {
    console.error(
      `❌ [NDN Repo] Error saat lookup nama [${memoName}]:`,
      error.message,
    );

    return null;
  }
};
