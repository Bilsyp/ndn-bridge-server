/**
 * queue-manager.js
 * Membatasi konkurensi request ke AI server.
 *
 * Perubahan dari versi lama:
 *  - B3: kalau antrean penuh, yang dibuang (drop-oldest) adalah job TERTUA dan
 *        fallback dikirim ke PEMILIK job itu, bukan ke request yang baru masuk.
 *  - B4: tiap job punya deadline. Job yang sudah basi waktu gilirannya tiba
 *        tidak dijalankan (client sudah keburu timeout), langsung onDrop("EXPIRED").
 *  - Error di dalam job tidak ditelan diam-diam: diteruskan ke onDrop("TASK_ERROR").
 */

const MAX_CONCURRENT = Number(process.env.AI_MAX_CONCURRENT ?? 2);
const MAX_QUEUE = Number(process.env.AI_MAX_QUEUE ?? 3);

let activeCount = 0;
const jobQueue = [];

function runNext() {
  while (activeCount < MAX_CONCURRENT && jobQueue.length > 0) {
    const job = jobQueue.shift();

    if (job.deadline && Date.now() >= job.deadline) {
      job.onDrop?.("EXPIRED");
      continue;
    }

    activeCount++;
    const queueMs = Date.now() - job.enqueuedAt;

    Promise.resolve()
      .then(() => job.run(queueMs))
      .catch((err) => {
        console.error("[Queue] Task error:", err?.message ?? err);
        job.onDrop?.("TASK_ERROR");
      })
      .finally(() => {
        activeCount--;
        runNext();
      });
  }
}

/**
 * @param {object} job
 * @param {(queueMs:number) => Promise<void>} job.run  dipanggil saat slot tersedia
 * @param {(reason:"QUEUE_FULL"|"EXPIRED"|"TASK_ERROR") => void} job.onDrop
 * @param {number} [job.deadline]  epoch ms; lewat dari ini job tidak dijalankan
 */
export function aiQueue(job) {
  if (jobQueue.length >= MAX_QUEUE) {
    const dropped = jobQueue.shift();
    dropped.onDrop?.("QUEUE_FULL");
  }
  jobQueue.push({ ...job, enqueuedAt: Date.now() });
  runNext();
}

export function queueStats() {
  return {
    active: activeCount,
    queued: jobQueue.length,
    maxConcurrent: MAX_CONCURRENT,
    maxQueue: MAX_QUEUE,
  };
}
