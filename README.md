# ndn-bridge-server

Bridge antara client video NDN (`ndn-memoization-video-client-v1`, ABR `abr-ndnv6`) dan
inference server AI (ndn-rl, model V42).

- Client kirim request keputusan bitrate lewat **WebSocket** (`PORT`).
- Bridge meneruskannya ke inference server lewat **HTTP** (`AI_SERVER_URL`: `/predict`,
  `/predict_all`, `/models`).
- Keputusan yang didapat dipublikasikan sebagai Data NDN di bawah prefix **`/ndn/memo`**
  (`/ndn/memo/<modelVersion>/<buf>/<tp>`) dan disimpan di repo lokal `./data/ndn-repo`,
  supaya client lain bisa me-reuse keputusan lewat NDN tanpa bertanya ke AI lagi.

## Menjalankan

Butuh Node.js dan NFD yang jalan di mesin yang sama (atau set `NDNTS_UPLINK`).

```bash
npm install
# buat .env dulu, lihat bagian Konfigurasi
npm run dev   # nodemon server.js
```

Tanpa nodemon: `node server.js`.

## Konfigurasi (`.env`)

`.env` **tidak** di-commit (ada di `.gitignore`). Buat sendiri di root repo. Semua variabel
dibaca lewat `dotenv`; variabel environment biasa juga berlaku.

### Wajib

| Variabel | Contoh | Dipakai di | Keterangan |
|---|---|---|---|
| `PORT` | `5152` | `src/connections/WebsocketCore.js` | Port WebSocket bridge. Harus sama dengan alamat "AI bridge" di client (default client `ws://10.10.10.4:5152/ws/`). |

### Opsional (ada default di kode)

| Variabel | Default | Dipakai di | Keterangan |
|---|---|---|---|
| `AI_SERVER_URL` | `http://192.168.1.17:8000` | `src/controllers/inference-client.js` | Base URL inference server. URL lama yang berakhiran `/predict` juga diterima. |
| `AI_MODELS_REFRESH_MS` | `60000` | `inference-client.js` | Interval refresh daftar model (`GET /models`). |
| `AI_TIMEOUT_MS` | `1500` | `src/controllers/websocket-controller.js` | Timeout satu request ke AI. |
| `BRIDGE_BUDGET_MS` | `2000` | `websocket-controller.js` | Batas waktu total bridge menjawab client (client timeout 2,5 s). |
| `SHADOW_ALL_TIMEOUT_MS` | `3000` | `websocket-controller.js` | Timeout request shadow (`/predict_all`). |
| `AI_MAX_CONCURRENT` | `2` | `src/controllers/queue-manager.js` | Maksimum request AI paralel. |
| `AI_MAX_QUEUE` | `3` | `queue-manager.js` | Maksimum request AI yang boleh antre. |
| `MEMO_LIFETIME_MS` | `5000` | `src/controllers/ndn-repo-manager.js` | Umur default memo (FreshnessPeriod & expire). Client boleh minta nilai lain per request. |
| `BRIDGE_LOG_DIR` | `./logs/bridge` | `websocket-controller.js` | Folder log keputusan. |

### Koneksi ke NFD (`@ndn/cli-common`)

`openUplinks()` di `src/connections/NfdCore.js` membaca variabel dari NDNts. Yang paling sering perlu:

| Variabel | Default | Keterangan |
|---|---|---|
| `NDNTS_UPLINK` | Linux: `unix:///run/nfd/nfd.sock` (fallback `/run/nfd.sock`, `/run/ndn/nfd.sock`); Windows: `tcp://127.0.0.1:6363` | Alamat NFD. |
| `NDNTS_NFDREG` | `true` | Daftarkan prefix (mis. `/ndn/memo`) ke NFD. |
| `NDNTS_KEYCHAIN`, `NDNTS_KEY` | – | Keychain/key untuk command prefix registration, kalau NFD mewajibkan. |
| `NDNTS_MTU` | `1400` | MTU uplink. |

### Contoh `.env`

```dotenv
PORT=5152
# AI_SERVER_URL=http://10.10.10.5:8000
# NDNTS_UPLINK=unix:///run/nfd/nfd.sock
```

### Variabel lama yang tidak dipakai lagi

- `PREFIX`: dibaca ke `NDN_PREFIX` di `server.js` tapi tidak dipakai di mana pun. Prefix
  memo di-hardcode `/ndn/memo`.
- `DB_URL`: tidak dibaca di kode mana pun. Boleh dihapus dari `.env`.

## `reset-bridge.sh`

Script untuk membuat bridge fresh sebelum tiap run eksperimen (stop, hapus repo memo, start,
tunggu siap). Lihat komentar di kepala script (`./reset-bridge.sh --help`).

Perhatikan dua default di script ini:

- `WS_PORT` default **`5153`**, sedangkan `.env` contoh di atas memakai `5152`. Set
  `WS_PORT` sama dengan `PORT`, misalnya `WS_PORT=5152 ./reset-bridge.sh`.
- `START_CMD` default `npm run start`, padahal `package.json` hanya punya script `dev`.
  Jalankan dengan `START_CMD="node server.js" ./reset-bridge.sh` (atau tambahkan script
  `start`).
