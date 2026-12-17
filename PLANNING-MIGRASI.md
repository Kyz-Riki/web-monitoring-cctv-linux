# Planning Migrasi Server-Side & Integrasi Xiaomi C302

**Proyek:** CCTV Video Wall Management System (`web-monitoring-cctv-linux`)  
**Spek Server Aktual:** Intel Core i5-4460 (4c/4t @ 3.2GHz, Haswell 4th Gen), Intel HD Graphics 4600, RAM 12.1 GB, Linux Mint 22.3 Cinnamon (X11, Kernel 6.14, Python 3.12)  
**Stack Backend Target:** Python 3 + **FastAPI** + **Uvicorn (1 worker)** + File JSON (Atomic Write) + `go2rtc`

---

## 1. Latar Belakang & Tujuan

### Masalah pada Arsitektur Saat Ini (Client-Side)
1. **Konfigurasi tersimpan di `localStorage` browser lokal** (`web/js/presets.js`):
   - Preset custom dan penugasan Monitor 1 & 2 hanya ada di 1 browser pada 1 komputer.
   - PC/browser baru yang langsung membuka `/monitor.html?id=1` atau `?id=2` tidak mendapatkan pengaturan dari admin (selalu jatuh ke fallback preset pertama).
   - Data preset hilang jika cache/site-data browser dibersihkan.
2. **Sinkronisasi real-time terbatas di 1 PC** (`BroadcastChannel` + `storage` event):
   - Admin tidak bisa mengubah tampilan Monitor 1 atau 2 dari laptop/HP lain di jaringan lokal.
3. **Pengelolaan kamera masih manual**:
   - Tambah/edit/disable kamera harus mengedit dua file manual (`go2rtc.yaml` dan `web/config/cameras.json`) lalu restart server.
4. **Hambatan integrasi kamera Xiaomi C302**:
   - `static_dir: "./web"` di `go2rtc.yaml` menimpa WebUI bawaan `go2rtc` sehingga wizard bawaan (`Add > Xiaomi`) tidak dapat diakses langsung.
   - Xiaomi C302 tidak memiliki RTSP/ONVIF native dan memakai codec H.265 (HEVC).
5. **Beberapa bug di `web/js/monitor.js`** yang perlu dibenahi sebelum skala kamera & monitor bertambah.

### Tujuan Migrasi
- **Single Source of Truth di Server:** Semua data kamera, susunan preset layout, dan assignment Monitor 1, 2, dst. disimpan terpusat di server.
- **Zero-Touch Client Monitor:** PC/TV/Mini PC mana pun cukup membuka `http://<IP_SERVER>:8080/monitor.html?id=1` atau `?id=2` dan langsung menampilkan layout persis sesuai pengaturan server.
- **Remote Real-Time Control lintas PC:** Admin mengatur layout dari perangkat mana pun di LAN, layar monitor berubah otomatis tanpa refresh manual.
- **CRUD Kamera dari Dashboard:** Tambah/edit/hapus/toggle kamera (Dahua NVR, RTSP umum, maupun Xiaomi C302) langsung dari web UI dan otomatis tersinkron ke `go2rtc`.
- **Mudah Di-maintain & Tetap Ringan:** Memakai **FastAPI** dengan dependency seminimal mungkin (`fastapi`, `uvicorn`, `httpx`), single worker async (~50–80 MB RAM, ~0% CPU idle), mudah dibaca/edit langsung di server Linux tanpa proses compile ulang.

---

## 2. Arsitektur Target

```text
+------------------------------------------+
| Admin Dashboard (Laptop / PC / HP di LAN)|
| http://<IP_SERVER>:8080/                 |
+--------------------+---------------------+
                     | HTTP REST API
                     v
+------------------------------------------+      WebRTC Video (UDP/TCP :8555)
|  FastAPI + Uvicorn (1 worker async)      |  +----------------------------------+
|  Port :8080  (~50-80 MB RAM)             |  |                                  |
|  - Serve static frontend (./web)         |  |   +---------------------------+  |
|  - REST API: /api/cameras, /presets,     |  +-->| Client Monitor 1 & 2      |  |
|              /monitors                   |      | /monitor.html?id=1 & ?id=2|  |
|  - SSE: /api/events (real-time push) ----+----->| (Auto-sync, Kiosk-ready)  |  |
|  - Storage: ./data/*.json (atomic write) |      +---------------------------+  |
|  - Proxy: POST /api/webrtc (via httpx)   |                                     |
+--------------------+---------------------+                                     |
                     | Local HTTP (127.0.0.1:1984)                               |
                     | Signaling + Sync Stream API                               |
                     v                                                           |
+------------------------------------------+                                     |
|  go2rtc_linux_amd64 (v1.9.15+)           |-------------------------------------+
|  API: 127.0.0.1:1984 (internal only)     |
|  WebRTC: :8555 (UDP/TCP LAN)             |
|  - Tanpa static_dir (WebUI go2rtc utuh)  |
+--------+-------------------------+-------+
         |                         |
         | RTSP (H.264 Substream)  | xiaomi:// (MISS / cs2+tcp)
         v                         v
+------------------+     +-----------------------+
| Dahua NVR        |     | Xiaomi Smart Cam C302 |
| 192.168.1.100    |     | (xiaomi.camera.c302n) |
| 43+ Channels     |     | + opsional ffmpeg     |
+------------------+     +-----------------------+
```

### Optimasi FastAPI untuk Server Spek Kentang
- **Video stream tidak lewat FastAPI.** Aliran video WebRTC tetap langsung antara `go2rtc` dan browser lewat port `8555`. FastAPI hanya menangani JSON, SSE, dan 1× POST SDP signaling per stream.
- **Wajib `--workers 1`:** Cukup 1 proses Uvicorn async (sangat hemat RAM dan menjaga in-memory cache + daftar client SSE `asyncio.Queue` tetap dalam satu memori tanpa perlu Redis).
- **Dependency super ramping:** Hanya **3 library** (`fastapi`, `uvicorn`, `httpx`) — tanpa ORM berat (SQLAlchemy), tanpa database server, dan tanpa broker eksternal.
- **Gunakan `--no-access-log` di production** (opsional) agar disk I/O di server kentang minimal.

---

## 3. Struktur Direktori Target

```text
web-monitoring-cctv-linux/
├── go2rtc_linux_amd64          # Binary go2rtc (>= v1.9.15 untuk Xiaomi C302)
├── go2rtc.yaml                 # Config go2rtc (tanpa static_dir, bind 127.0.0.1:1984)
├── run_server.sh               # Menjalankan go2rtc + uvicorn FastAPI bersamaan
├── data/                       # Storage persisten server-side (di-backup rutin)
│   ├── cameras.json            # Master daftar kamera + source stream URL
│   ├── presets.json            # Semua layout preset
│   └── monitors.json           # Mapping Monitor 1, 2, ... -> active_preset_id
├── server/                     # Backend Python FastAPI
│   ├── requirements.txt        # fastapi, uvicorn, httpx
│   ├── main.py                 # FastAPI app, lifespan, static ./web, proxy /api/webrtc
│   ├── models.py               # Pydantic schema (validasi otomatis request/response)
│   ├── store.py                # In-memory cache + asyncio.Lock + atomic JSON write + auto-seed
│   ├── routers.py              # REST API cameras, presets, monitors
│   ├── sse.py                  # Hub Server-Sent Events (asyncio.Queue per client monitor)
│   └── go2rtc_sync.py          # Sinkronisasi stream ke go2rtc via httpx (/api/streams & /api/config)
└── web/                        # Frontend (HTML/CSS/JS vanilla existing)
    ├── index.html
    ├── monitor.html
    ├── css/
    └── js/
        ├── config.js           # Migrasi ke /api/cameras
        ├── presets.js          # Migrasi dari localStorage ke /api/presets & /api/monitors
        ├── app.js              # Tambah CRUD kamera & sync server-side
        ├── layout.js           # Penyesuaian async save preset
        ├── monitor.js          # Fetch /api/monitors/{id} + SSE + fix 6 bug existing
        └── webrtc.js           # Tetap (opsional optimasi STUN LAN-only)
```

---

## 4. Desain Penyimpanan Data (`data/*.json`)

Menggunakan **in-memory cache + `asyncio.Lock` + atomic file write** (tulis ke file `.tmp` → `fsync()` → `os.replace()`), sehingga pembacaan instan dari RAM dan file JSON tetap aman dari korupsi meski server mati lampu mendadak.

### 4.1 `data/cameras.json`
Menyatukan metadata tampilan dan sumber stream di server. **Kredensial RTSP / `sources` tidak pernah dikirim ke endpoint publik monitor** (hanya tampil di endpoint admin melalui Pydantic response model terpisah).

```json
{
  "cameras": [
    {
      "id": "cam-001",
      "name": "Gerbang Depan 1",
      "area": "Area Depan",
      "type": "dahua_nvr",
      "channel": 1,
      "stream_id": "cam-001",
      "sources": [
        "rtsp://admin:admin123@192.168.1.100:554/cam/realmonitor?channel=1&subtype=1#transport=tcp"
      ],
      "enabled": true,
      "description": ""
    },
    {
      "id": "cam-044",
      "name": "Xiaomi C302 - Ruang Baru",
      "area": "Area Depan",
      "type": "xiaomi_c302",
      "channel": null,
      "stream_id": "cam-044",
      "sources": [
        "ffmpeg:cam-044-raw#video=h264"
      ],
      "raw_stream": {
        "stream_id": "cam-044-raw",
        "source": "xiaomi://USER_ID:sg@192.168.1.XXX?did=DEVICE_ID&model=xiaomi.camera.c302n&subtype=sd"
      },
      "enabled": true,
      "description": "Xiaomi Smart Camera C302"
    }
  ]
}
```

### 4.2 `data/presets.json`
Format tetap kompatibel dengan `web/config/presets.json` existing:
```json
{
  "presets": [
    {
      "id": "preset-monitor-1",
      "name": "Preset Monitor 1",
      "columns": 7,
      "rows": 4,
      "slots": [
        { "position": 0, "camera_id": "cam-001" }
      ],
      "updated_at": "2026-12-16T08:00:00Z"
    }
  ]
}
```

### 4.3 `data/monitors.json`
Menyimpan state aktif setiap monitor (siap dikembangkan ke Monitor 3, 4, dst.):
```json
{
  "monitors": [
    {
      "id": "1",
      "name": "Monitor 1",
      "active_preset_id": "preset-monitor-1",
      "updated_at": "2026-12-16T08:00:00Z"
    },
    {
      "id": "2",
      "name": "Monitor 2",
      "active_preset_id": "preset-monitor-2",
      "updated_at": "2026-12-16T08:00:00Z"
    }
  ]
}
```

### 4.4 Auto-Seed Migrasi Awal (via FastAPI `lifespan`)
Saat FastAPI pertama kali dijalankan dan folder `data/` belum ada:
1. Membaca `web/config/cameras.json` + parsing baris `streams:` dari `go2rtc.yaml` → menghasilkan `data/cameras.json`.
2. Menyalin `web/config/presets.json` → `data/presets.json`.
3. Membuat default `data/monitors.json` (Monitor 1 → `preset-monitor-1`, Monitor 2 → `preset-monitor-2`).

---

## 5. Kontrak API Backend & Real-Time Sync

FastAPI juga otomatis menyediakan dokumentasi interaktif di `/docs` (Swagger UI) untuk memudahkan testing API selama migrasi.

### REST API

| Method | Endpoint | Konsumen | Fungsi |
|---|---|---|---|
| `GET` | `/api/cameras` | Monitor & Dashboard | Ambil daftar kamera **tanpa** `sources` / password RTSP |
| `GET` | `/api/admin/cameras` | Dashboard Admin | Ambil daftar kamera lengkap termasuk `sources` |
| `POST` | `/api/cameras` | Dashboard Admin | Tambah kamera baru + otomatis push ke `go2rtc` + broadcast SSE |
| `PUT` | `/api/cameras/{id}` | Dashboard Admin | Edit nama/area/enabled/source kamera + sync `go2rtc` + broadcast SSE |
| `DELETE` | `/api/cameras/{id}` | Dashboard Admin | Hapus kamera + hapus stream dari `go2rtc` + broadcast SSE |
| `GET` | `/api/presets` | Dashboard | Ambil semua preset |
| `POST` | `/api/presets` | Dashboard | Buat preset baru |
| `PUT` | `/api/presets/{id}` | Dashboard | Update preset + broadcast `preset-updated` ke monitor yang memakainya |
| `DELETE` | `/api/presets/{id}` | Dashboard | Hapus preset + clear monitor terkait + broadcast `preset-deleted` |
| `GET` | `/api/monitors` | Dashboard | Daftar semua monitor & preset aktifnya |
| `GET` | `/api/monitors/{id}` | **Client Monitor** | **Payload gabungan:** info monitor + objek preset aktif + daftar kamera terkait (1 request langsung render grid!) |
| `PUT` | `/api/monitors/{id}` | Dashboard | Ganti `active_preset_id` monitor + broadcast `monitor-changed` |
| `GET` | `/api/events` | **Client Monitor** | **SSE stream** (`StreamingResponse`, `text/event-stream`) + keepalive ping tiap 30 detik |
| `POST` | `/api/webrtc` | **Client Monitor** | Proxy SDP offer/answer ke `http://127.0.0.1:1984/api/webrtc` via `httpx.AsyncClient` |
| `GET` | `/api/streams/status` | Dashboard (opsional) | Proxy status stream aktif dari `go2rtc` (`GET /api/streams`) |

### Sinkronisasi Stream ke `go2rtc`
Setiap ada perubahan kamera (`POST`/`PUT`/`DELETE /api/cameras`):
1. Jika kamera `enabled: true`: FastAPI mengirim `PUT http://127.0.0.1:1984/api/streams?name=<stream_id>&src=<url>` via `httpx` agar stream langsung aktif **tanpa restart `go2rtc`**.
2. FastAPI juga menyimpan persistensi ke `go2rtc.yaml` lewat `PATCH http://127.0.0.1:1984/api/config` sehingga saat server reboot, semua stream tetap tersimpan.
3. Jika kamera `enabled: false` atau dihapus: FastAPI menghapus stream dari runtime (`DELETE /api/streams?src=<stream_id>`) agar tidak memakan resource.

### Event SSE (`/api/events`)
```json
{ "type": "monitor-changed", "monitor_id": "1", "preset_id": "preset-monitor-1" }
{ "type": "preset-updated",  "preset_id": "preset-monitor-1" }
{ "type": "preset-deleted",  "preset_id": "preset-monitor-1" }
{ "type": "cameras-updated", "camera_id": "cam-044" }
```
Client `monitor.html?id=1` hanya akan me-reload grid jika event menyangkut `monitor_id === "1"`, preset yang sedang tampil, atau kamera yang ada di grid aktifnya.

---

## 6. Rencana Integrasi Xiaomi Smart Camera C302

### Prasyarat Teknis
1. **Update `go2rtc_linux_amd64`** ke rilis **v1.9.15 atau lebih baru** (dukungan native `xiaomi.camera.c302n` melalui protokol lokal `cs2+tcp`).
2. **Jaringan:**
   - Set **DHCP Static / IP Reservation** untuk Xiaomi C302 di router.
   - Pastikan C302 dan PC Server Linux berada di **subnet LAN yang sama**.
   - Update firmware C302 lewat aplikasi Xiaomi Home ke versi terbaru.
3. **Pengambilan Token & `did`:**
   - Karena `static_dir` sudah dilepas dari `go2rtc.yaml`, WebUI bawaan `go2rtc` dapat dibuka secara lokal (`http://127.0.0.1:1984` langsung di PC server atau via SSH port-forward `ssh -L 1984:127.0.0.1:1984 user@server`).
   - Buka menu **Add → Xiaomi**, login akun Xiaomi (region Indonesia umumnya `sg`), lalu ambil `user_id`, `passToken`, dan `did`.

### Strategi Codec H.265 pada Spek Server Aktual (Intel i5-4460 / HD 4600 Haswell)
> **PENTING (Limitasi Hardware Haswell):** GPU terintegrasi **Intel HD Graphics 4600 (4th Gen Haswell)** **TIDAK memiliki hardware decoder H.265/HEVC** (HW HEVC baru tersedia mulai Intel 6th Gen Skylake). Oleh karena itu:
> - **JANGAN pakai `#hardware=vaapi`** pada stream H.265 Xiaomi C302 di server ini (akan error di driver `i965`).
> - Browser di PC server ini juga tidak bisa mengandalkan HW HEVC WebRTC.
> - **Solusi aman & ringan:** Gunakan **`subtype=sd`** lalu transcode ke H.264 di **CPU** (i5-4460 sudah mendukung AVX2; transcode 1–2 kamera resolusi SD masih enteng, ~8–15% CPU per kamera) atau hybrid *CPU decode HEVC → `h264_vaapi` encode* via driver `i965-va-driver` jika nanti jumlah C302 bertambah banyak.

Konfigurasi stream yang disarankan (paling stabil di i5-4460):
```yaml
streams:
  cam-044-raw:
    - xiaomi://<USER_ID>:sg@<IP_C302>?did=<DEVICE_ID>&model=xiaomi.camera.c302n&subtype=sd
  cam-044:
    - ffmpeg:cam-044-raw#video=h264
```
*Catatan:*
- Pastikan `ffmpeg` terinstall di Linux Mint (`sudo apt install ffmpeg`).
- Karena `webrtc.js` memakai `video` recvonly (tanpa audio), tidak perlu transcode audio (`#audio=opus`).
- Jika PC server juga dipakai memutar grid 43 kamera H.264 di Chromium, pastikan driver `i965-va-driver` terinstall (`sudo apt install i965-va-driver`) karena Haswell memakai driver `i965` untuk hardware decode H.264 di browser.

### Mitigasi Risiko Operasional Xiaomi C302
- **Token Cloud Expire (~3 hari / `421 Unauthorized`):** Keterbatasan ekosistem cloud Xiaomi pada `go2rtc` (GitHub Issue #2233) dapat membuat `passToken` kedaluwarsa tiap ~72 jam.
  - **Mitigasi di sistem baru:** Karena WebUI `go2rtc` tetap dapat diakses internal (tanpa mengganggu `./web`), re-login token dapat dilakukan cepat tanpa mengedit `static_dir` atau mematikan dashboard. Selain itu, Dashboard dapat menampilkan status online/offline stream dari `/api/streams/status` untuk deteksi dini.
- **Catatan jangka panjang:** Untuk titik kamera 24/7 yang sangat kritis, tetap prioritaskan IP camera dengan RTSP/ONVIF native yang terhubung ke NVR Dahua.

---

## 7. Perubahan Frontend & Perbaikan Bug Existing

### 7.1 Migrasi Modul Frontend
| File | Perubahan |
|---|---|
| `web/js/config.js` | Ganti fetch static `config/cameras.json` menjadi `GET /api/cameras` (atau `/api/admin/cameras` di dashboard); tambah helper `createCamera`, `updateCamera`, `deleteCamera`. |
| `web/js/presets.js` | Hapus ketergantungan `localStorage` (`cctv_user_presets`, `cctv_hidden_defaults`, `cctv_monitor_*`). Semua operasi CRUD & monitor assignment langsung hit API server (`async/await`). |
| `web/index.html` & `web/js/app.js` | Tambahkan form/modal **Tambah / Edit / Hapus / Toggle Aktif Kamera** di tab *Daftar Kamera*; sesuaikan semua pemanggil `PresetManager` menjadi `async`; hapus `BroadcastChannel`. |
| `web/js/layout.js` | Sesuaikan `handleSave()` & `handleSaveAsNew()` menjadi `async/await` ke API server. |
| `web/js/monitor.js` | Ambil konfigurasi langsung dari `GET /api/monitors/{id}` dan ganti `storage` + `BroadcastChannel` menjadi `EventSource('/api/events')` (dengan auto-reconnect SSE jika jaringan sempat putus). |
| `web/js/webrtc.js` | Endpoint `/api/webrtc?src=...` tetap sama. Opsional: sediakan mode ICE lokal tanpa ketergantungan STUN Google agar tetap cepat jika jaringan LAN sedang tanpa internet. |

### 7.2 Daftar Bug Existing di `web/js/monitor.js` yang Sekaligus Diperbaiki
1. **`stream_id` diabaikan (`L196-L200` & `L158-L162`):** Memakai `camera.stream_id` (fallback ke `camera.id`), bukan hardcode `camId`.
2. **Double-reload saat ganti preset (`L34-L48`):** Hilang total setelah `storage` + `BroadcastChannel` digantikan oleh satu jalur SSE `/api/events`.
3. **Kamera `enabled: false` tetap dipaksa connect (`L114-L118`, `L194-L207`):** Tile kamera yang dinonaktifkan/terhapus ditampilkan sebagai status *Nonaktif* tanpa membuka sesi WebRTC maupun spam reconnect.
4. **Tombol "Reconnect" nyangkut tampil saat sudah online (`L224-L246`):** Reset `reconnectBtn.style.display = ''` (atau kontrol murni lewat CSS class) pada `case 'connected'`.
5. **Memory/event leak `mousemove` setelah keluar fullscreen (`L298-L306`):** Tambahkan `document.removeEventListener('mousemove', resetIdleTimer)` saat `!document.fullscreenElement`.
6. **Cleanup & dead code (`L191-L192`):** Hapus variabel `slotMap` yang tidak terpakai di `connectAllStreams()` dan tambahkan `window.addEventListener('beforeunload', disconnectAllStreams)`.

---

## 8. Konfigurasi Jaringan & Deployment Linux

### 8.1 Penyesuaian `go2rtc.yaml`
```yaml
api:
  listen: "127.0.0.1:1984"   # Hanya diakses lokal oleh FastAPI (dan SSH tunnel admin)
  # static_dir dihapus agar WebUI bawaan go2rtc tetap utuh

webrtc:
  listen: ":8555"
  candidates:
    - 192.168.1.XX:8555      # Ganti dengan IP LAN statis PC Server Linux
```

### 8.2 Firewall Server Linux
Buka port yang dibutuhkan di LAN:
- **TCP `8080`** (FastAPI: Dashboard, Monitor UI, API, SSE, WebRTC Signaling)
- **UDP & TCP `8555`** (WebRTC Media langsung dari `go2rtc` ke browser client)
- Port `1984` **tidak perlu dibuka ke LAN** (bind `127.0.0.1`).

### 8.3 Setup Environment Python di Linux (Sekali Saja)
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install --no-cache-dir -r server/requirements.txt
```

Isi `server/requirements.txt` (minimalis):
```text
fastapi>=0.115.0
uvicorn>=0.32.0
httpx>=0.27.0
```

Menjalankan FastAPI (hemat resource):
```bash
.venv/bin/uvicorn server.main:app --host 0.0.0.0 --port 8080 --workers 1 --no-access-log
```

### 8.4 Auto-Start di Linux (`run_server.sh` / `systemd`)
- `run_server.sh` diperbarui untuk menyalakan `go2rtc_linux_amd64` (background) + `uvicorn` (foreground) dengan `trap` agar keduanya mati bersih saat `Ctrl+C`.
- Untuk operasional 24/7, disarankan membuat 2 unit `systemd` (`go2rtc.service` dan `cctv-fastapi.service`) dengan `Restart=always` agar otomatis nyala kembali setelah server reboot / mati listrik.

### 8.5 Setup PC Client Display (Kiosk Mode)
Di PC/Mini PC yang terhubung ke TV/Monitor 1 & 2, cukup buka langsung URL tanpa perlu membuka Dashboard:
- Layar 1: `http://<IP_SERVER>:8080/monitor.html?id=1`
- Layar 2: `http://<IP_SERVER>:8080/monitor.html?id=2`

---

## 9. Roadmap & Tahapan Eksekusi

### Fase 0 — Persiapan & Uji Awal (Prasyarat)
- [ ] Backup seluruh file konfigurasi existing (`go2rtc.yaml`, `web/config/cameras.json`, `web/config/presets.json`).
- [ ] Pastikan `python3-venv`, `ffmpeg`, dan `i965-va-driver` terinstall di Linux Mint 22.3 (`sudo apt install python3-venv ffmpeg i965-va-driver`).
- [ ] Cek versi binary `go2rtc_linux_amd64` di server Linux (`./go2rtc_linux_amd64 -version`) dan update ke **v1.9.15+**.
- [ ] Set IP static untuk Xiaomi C302 di router & uji koneksi `xiaomi://` + transcode CPU `ffmpeg:cam-044-raw#video=h264` dengan `subtype=sd`.

### Fase 1 — Pembuatan Backend FastAPI (`server/`)
- [ ] Buat `server/requirements.txt` (`fastapi`, `uvicorn`, `httpx`).
- [ ] Implementasi `models.py`: Pydantic schema untuk Camera (publik vs admin), Preset, dan Monitor.
- [ ] Implementasi `store.py`: in-memory cache + `asyncio.Lock` + atomic JSON writer (`os.replace`) + auto-seed dari file konfigurasi lama.
- [ ] Implementasi `sse.py`: broadcaster `asyncio.Queue` per client monitor + heartbeat keepalive 30 detik.
- [ ] Implementasi `go2rtc_sync.py`: sinkronisasi stream via `httpx.AsyncClient` ke `go2rtc` (`/api/streams` & `/api/config`).
- [ ] Implementasi `routers.py` & `main.py`: seluruh REST API, proxy `POST /api/webrtc`, mount static `./web`, dan (opsional) dependency auth admin.
- [ ] Uji endpoint lewat Swagger UI (`/docs`) dan cek koneksi WebRTC via proxy.

### Fase 2 — Migrasi Frontend & Perbaikan Bug
- [ ] Refactor `web/js/config.js` dan `web/js/presets.js` ke API server-side.
- [ ] Refactor `web/js/layout.js` dan `web/js/app.js` ke `async/await` + tambahkan UI CRUD Kamera (termasuk preset form Dahua NVR / RTSP / Xiaomi C302).
- [ ] Refactor `web/js/monitor.js` ke `GET /api/monitors/{id}` + `EventSource('/api/events')`.
- [ ] Terapkan seluruh 6 perbaikan bug di `web/js/monitor.js` (termasuk `stream_id`, `enabled: false`, tombol Reconnect, fullscreen listener leak, `beforeunload`).

### Fase 3 — Integrasi Xiaomi C302 ke Grid
- [ ] Tambahkan Xiaomi C302 melalui Dashboard (atau konfigurasi `go2rtc.yaml` + `data/cameras.json`) dengan `subtype=sd`.
- [ ] Masukkan ke salah satu slot kosong di Monitor 1 atau Monitor 2 melalui *Layout Designer*.
- [ ] Pantau penggunaan CPU & RAM di server Linux (`htop`) dan browser client selama minimal 30 menit.

### Fase 4 — Deployment & Verifikasi Akhir
- [ ] Update `go2rtc.yaml` (`127.0.0.1:1984`, `webrtc.candidates`) dan `run_server.sh` / `systemd`.
- [ ] Jalankan seluruh checklist pengujian di bawah ini.

---

## 10. Checklist Verifikasi (Acceptance Criteria)

- [ ] **Client Baru / Incognito:** Membuka `http://<IP_SERVER>:8080/monitor.html?id=1` dan `?id=2` dari komputer berbeda langsung menampilkan preset & susunan kamera yang sama persis dengan server.
- [ ] **Real-Time Lintas PC:** Mengubah preset Monitor 1 dari laptop/HP admin langsung mengganti tampilan TV Monitor 1 dalam < 2 detik tanpa refresh manual.
- [ ] **Edit Preset Aktif:** Memindahkan slot kamera atau menambah Xiaomi C302 di *Layout Designer* lalu klik *Simpan* langsung memperbarui monitor yang memakai preset tersebut.
- [ ] **CRUD Kamera Live:** Menambah/menonaktifkan kamera di Dashboard langsung tersinkron ke `go2rtc` dan tercermin di layar monitor tanpa restart server.
- [ ] **Keamanan Kredensial:** Response `GET /api/cameras` dan `GET /api/monitors/1` tidak membocorkan username/password RTSP maupun `passToken` Xiaomi.
- [ ] **Persisten Setelah Restart:** Restart `uvicorn` + `go2rtc` maupun restart PC client tetap memulihkan semua konfigurasi terakhir.
- [ ] **Beban Resource Server Kentang:** Penggunaan RAM FastAPI (`--workers 1`) < 100 MB dan CPU idle < 2%; stream Dahua tetap zero-transcode; Xiaomi C302 berjalan stabil di grid.

---

## 11. Keputusan yang Perlu Dikonfirmasi Sebelum Mulai Coding

1. **Autentikasi Admin:** Apakah halaman Dashboard & API edit (`POST/PUT/DELETE`) perlu dilindungi password login (sementara `/monitor.html?id=1` & `2` tetap bebas login), atau jaringan LAN sudah cukup tertutup sehingga belum perlu login?
2. **Jumlah Monitor:** Saat ini 2 monitor (`id=1`, `id=2`) — apakah perlu tombol tambah monitor baru langsung di Dashboard, atau cukup fix 2 monitor dulu (dengan data siap dikembangkan)?
3. **Port Aplikasi:** Mau pakai port `8080`, tetap di `1984` (pindahkan `go2rtc` internal ke `1985` agar bookmark `url.md` lama tidak berubah!), atau port lain?
4. **Jumlah Xiaomi C302 & Peran PC:** Berapa unit Xiaomi C302 yang akan dipasang, dan apakah PC i5-4460 ini hanya jadi server atau sekaligus membuka 2 layar monitor?
