#!/usr/bin/env bash
# AwanStream autoinstaller (Docker).
# Aman dijalankan ulang: update image + restart, .env dan data tidak ditimpa.
#
#   curl -fsSL https://raw.githubusercontent.com/awanservers/AwanStream/main/install.sh | bash
#
# Opsi lewat environment:
#   INSTALL_DIR=~/awanstream   folder instalasi
#   PORT=8080                  port HTTP
#   AWANSTREAM_VERSION=0.2.9   pin versi image (default: release terbaru)
set -euo pipefail

REPO="awanservers/AwanStream"
INSTALL_DIR="${INSTALL_DIR:-$HOME/awanstream}"
PORT="${PORT:-8080}"
AWANSTREAM_VERSION="${AWANSTREAM_VERSION:-}"

log()  { printf '\033[1;36m[AwanStream]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[AwanStream]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[AwanStream]\033[0m %s\n' "$*" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

# ─── Docker ────────────────────────────────────────────────────────────────
if ! command -v docker >/dev/null 2>&1; then
  log "Docker belum ada, menginstall dari get.docker.com ..."
  command -v curl >/dev/null 2>&1 || die "curl dibutuhkan. Install curl dulu, lalu jalankan lagi."
  curl -fsSL https://get.docker.com | $SUDO sh
fi

# Daemon + izin: pakai docker langsung bila bisa, selain itu sudo docker.
DOCKER="docker"
if ! docker info >/dev/null 2>&1; then
  if [ -n "$SUDO" ] && $SUDO docker info >/dev/null 2>&1; then
    DOCKER="$SUDO docker"
    # Tambahkan user ke grup docker supaya berikutnya tanpa sudo.
    if [ "$(id -u)" -ne 0 ] && ! id -nG "$USER" | grep -qw docker; then
      $SUDO usermod -aG docker "$USER" || true
      warn "User $USER ditambahkan ke grup docker. Logout/login ulang agar berlaku tanpa sudo."
    fi
  else
    warn "Docker daemon belum jalan, mencoba menyalakan ..."
    $SUDO systemctl enable --now docker 2>/dev/null || $SUDO service docker start 2>/dev/null || true
    sleep 2
    if docker info >/dev/null 2>&1; then
      DOCKER="docker"
    elif [ -n "$SUDO" ] && $SUDO docker info >/dev/null 2>&1; then
      DOCKER="$SUDO docker"
    else
      die "Docker daemon tidak bisa diakses. Jalankan Docker lalu ulangi script ini."
    fi
  fi
fi

if ! $DOCKER compose version >/dev/null 2>&1; then
  die "Plugin Docker Compose tidak ditemukan. Install docker-compose-plugin lalu ulangi."
fi

# ─── Versi image ───────────────────────────────────────────────────────────
if [ -z "$AWANSTREAM_VERSION" ]; then
  # Release semver terbaru dari GitHub API; fallback ke tag main.
  AWANSTREAM_VERSION="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null \
    | sed -n 's/.*"tag_name":[[:space:]]*"v\([^"]*\)".*/\1/p' | head -n1 || true)"
  [ -n "$AWANSTREAM_VERSION" ] || AWANSTREAM_VERSION="main"
fi
log "Versi image: ghcr.io/awanservers/awanstream:${AWANSTREAM_VERSION}"

# ─── File compose + .env ───────────────────────────────────────────────────
mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo "")"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/docker-compose.yml" ] && [ "$SCRIPT_DIR" != "$INSTALL_DIR" ]; then
  log "Memakai docker-compose.yml dari folder script."
  cp "$SCRIPT_DIR/docker-compose.yml" docker-compose.yml
elif [ ! -f docker-compose.yml ]; then
  log "Mengunduh docker-compose.yml dari GitHub ..."
  curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/docker-compose.yml" -o docker-compose.yml
else
  log "docker-compose.yml sudah ada, mengunduh versi terbaru ..."
  curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/docker-compose.yml" -o docker-compose.yml.new \
    && mv docker-compose.yml.new docker-compose.yml || warn "Gagal unduh compose terbaru, memakai yang ada."
fi

gen_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 48
  else
    head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

if [ ! -f .env ]; then
  log "Membuat .env dengan SESSION_SECRET acak ..."
  umask 077
  {
    printf 'SESSION_SECRET=%s\n' "$(gen_secret)"
    printf 'PORT=%s\n' "$PORT"
    printf 'AWANSTREAM_VERSION=%s\n' "$AWANSTREAM_VERSION"
  } > .env
  chmod 600 .env
else
  log ".env sudah ada, secret tidak ditimpa."
  if ! grep -q '^SESSION_SECRET=.\+' .env; then
    warn "SESSION_SECRET kosong di .env, membuat yang baru ..."
    # Hapus baris SESSION_SECRET lama (kosong) lalu tambah yang baru.
    grep -v '^SESSION_SECRET=' .env > .env.tmp || true
    printf 'SESSION_SECRET=%s\n' "$(gen_secret)" >> .env.tmp
    mv .env.tmp .env
  fi
  # Samakan PORT + versi dengan pilihan saat ini (update).
  for kv in "PORT=$PORT" "AWANSTREAM_VERSION=$AWANSTREAM_VERSION"; do
    key="${kv%%=*}"
    if grep -q "^${key}=" .env; then
      sed -i.bak "s|^${key}=.*|${kv}|" .env && rm -f .env.bak
    else
      printf '%s\n' "$kv" >> .env
    fi
  done
  chmod 600 .env
fi

# ─── Jalankan ──────────────────────────────────────────────────────────────
log "Menarik image dan menjalankan container ..."
$DOCKER compose pull
$DOCKER compose up -d

log "Menunggu AwanStream siap di port ${PORT} ..."
ready=""
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:${PORT}/login" 2>/dev/null || echo 000)"
  if [ "$code" = "200" ] || [ "$code" = "302" ]; then
    ready=1
    break
  fi
  sleep 2
done

echo
if [ -n "$ready" ]; then
  log "Selesai. Buka http://localhost:${PORT} lalu buat admin pertama di halaman setup."
else
  warn "Container jalan tapi belum merespons dalam 60 detik. Cek log:"
  warn "  cd $INSTALL_DIR && $DOCKER compose logs -f"
fi
cat <<EOF

Perintah berguna (di $INSTALL_DIR):
  $DOCKER compose logs -f     lihat log
  $DOCKER compose restart     restart
  $DOCKER compose down        stop (data tetap aman di volume)
  Update: jalankan lagi script installer ini.
EOF
