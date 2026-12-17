#!/bin/bash
set -e

# Pindah ke direktori tempat script ini berada
cd "$(dirname "$0")"

APP_PORT="${APP_PORT:-8080}"
GO2RTC_URL="${GO2RTC_URL:-http://127.0.0.1:1984}"
export GO2RTC_URL

# Pastikan binary go2rtc bisa dieksekusi
chmod +x go2rtc_linux_amd64

# Siapkan virtualenv Python jika belum siap
if [ ! -x ".venv/bin/uvicorn" ]; then
  echo "Menyiapkan virtualenv Python (.venv) dan menginstall dependency FastAPI..."
  rm -rf .venv
  if ! python3 -m venv .venv; then
    rm -rf .venv
    echo "ERROR: Gagal membuat virtualenv. Jalankan dulu: sudo apt install python3-venv"
    exit 1
  fi
  .venv/bin/pip install --no-cache-dir -r server/requirements.txt
fi

# Pastikan go2rtc & uvicorn ikut berhenti bersih saat script dimatikan (Ctrl+C / SIGTERM)
GO2RTC_PID=""
UVICORN_PID=""
cleanup() {
  trap - EXIT INT TERM
  if [ -n "$UVICORN_PID" ] && kill -0 "$UVICORN_PID" 2>/dev/null; then
    kill -TERM "$UVICORN_PID" 2>/dev/null || true
    wait "$UVICORN_PID" 2>/dev/null || true
  fi
  if [ -n "$GO2RTC_PID" ] && kill -0 "$GO2RTC_PID" 2>/dev/null; then
    echo "Menghentikan go2rtc (PID $GO2RTC_PID)..."
    kill -TERM "$GO2RTC_PID" 2>/dev/null || true
    wait "$GO2RTC_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

echo "================================================="
echo "     SERVER CCTV VIDEO WALL (FastAPI + go2rtc)   "
echo "================================================="
echo "Dashboard  : http://localhost:${APP_PORT}"
echo "Monitor 1  : http://localhost:${APP_PORT}/monitor.html?id=1"
echo "Monitor 2  : http://localhost:${APP_PORT}/monitor.html?id=2"
echo "API Docs   : http://localhost:${APP_PORT}/docs"
echo "go2rtc UI  : ${GO2RTC_URL} (lokal)"
echo "Tekan Ctrl+C untuk menghentikan seluruh server."
echo "================================================="

# Jalankan go2rtc di background
./go2rtc_linux_amd64 &
GO2RTC_PID=$!

# Tunggu sebentar agar go2rtc siap menerima koneksi lokal
sleep 2

# Jalankan FastAPI (1 worker async — hemat RAM untuk server Linux)
.venv/bin/uvicorn server.main:app \
  --host 0.0.0.0 \
  --port "${APP_PORT}" \
  --workers 1 \
  --timeout-graceful-shutdown 3 \
  --no-access-log &
UVICORN_PID=$!

# Tunggu proses uvicorn selesai (agar trap cleanup tetap aktif)
wait "$UVICORN_PID"
