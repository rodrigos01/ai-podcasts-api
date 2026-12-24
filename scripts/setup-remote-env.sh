#!/usr/bin/env bash
set -euo pipefail

# Shared remote-environment setup script for both:
#   - Antigravity Remote Agents (.agents/environment.json -> `--remote`)
#   - Claude Code cloud sessions (.claude/settings.json SessionStart hook -> CLAUDE_CODE_REMOTE=true)
#
# Exits cleanly on local workstations so developer .env, packages, and credentials
# are never modified.
REMOTE_MODE="false"
if [ "${1:-}" = "--remote" ] || [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
  REMOTE_MODE="true"
fi
if [ "$REMOTE_MODE" != "true" ]; then
  exit 0
fi

# Always anchor REPO_ROOT to this script's own location (<repo-root>/scripts/setup-remote-env.sh)
# so .env lands in the actual repo root regardless of cwd or CLAUDE_PROJECT_DIR.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

generate_hex_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import secrets; print(secrets.token_hex(32))'
  elif command -v node >/dev/null 2>&1; then
    node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
  else
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
  fi
}

# ---------------------------------------------------------------------------
# 1. GCP service account credentials (runs first: fast, zero-network)
#    Priority:
#      a) Uploaded JSON file in /home/antigravity/upload/ (Antigravity resource)
#      b) Base64-encoded JSON in GOOGLE_APPLICATION_CREDENTIALS_BASE64
#         (Claude Code cloud env var, or Antigravity env var)
# ---------------------------------------------------------------------------
CRED_DIR="${HOME}/credentials"
CRED_FILE="${CRED_DIR}/service-account.json"
CRED_READY="false"

if [ -d "/home/antigravity/upload" ]; then
  for f in /home/antigravity/upload/*.json; do
    [ -f "$f" ] || continue
    if grep -q '"type"[[:space:]]*:[[:space:]]*"service_account"' "$f"; then
      mkdir -p "$CRED_DIR"
      chmod 700 "$CRED_DIR"
      cp "$f" "$CRED_FILE"
      chmod 600 "$CRED_FILE"
      CRED_READY="true"

      # Antigravity symlinks uploaded resources into the repo root; ensure Git
      # ignores the symlink locally even if the filename isn't in .gitignore.
      base="$(basename "$f")"
      exclude_rel="$(git -C "${REPO_ROOT}" rev-parse --git-path info/exclude 2>/dev/null || true)"
      if [ -n "$exclude_rel" ]; then
        case "$exclude_rel" in
          /*) exclude_file="$exclude_rel" ;;
          *)  exclude_file="${REPO_ROOT}/${exclude_rel}" ;;
        esac
        mkdir -p "$(dirname "$exclude_file")"
        touch "$exclude_file"
        if ! grep -qxF "/${base}" "$exclude_file"; then
          echo "/${base}" >> "$exclude_file"
        fi
      fi
      break
    fi
  done
fi

if [ "$CRED_READY" != "true" ] && [ -n "${GOOGLE_APPLICATION_CREDENTIALS_BASE64:-}" ]; then
  mkdir -p "$CRED_DIR"
  chmod 700 "$CRED_DIR"
  # -d works on GNU coreutils, -D on macOS/BSD base64
  printf '%s' "$GOOGLE_APPLICATION_CREDENTIALS_BASE64" | tr -d '\r\n ' \
    | base64 --decode > "$CRED_FILE" 2>/dev/null \
    || printf '%s' "$GOOGLE_APPLICATION_CREDENTIALS_BASE64" | tr -d '\r\n ' | base64 -D > "$CRED_FILE"
  chmod 600 "$CRED_FILE"

  if ! grep -q '"type"[[:space:]]*:[[:space:]]*"service_account"' "$CRED_FILE"; then
    echo "Decoded GOOGLE_APPLICATION_CREDENTIALS_BASE64 doesn't look like a service account key" >&2
    rm -f "$CRED_FILE"
    exit 1
  fi
  CRED_READY="true"
fi

if [ "$CRED_READY" != "true" ]; then
  echo "No uploaded service account JSON or GOOGLE_APPLICATION_CREDENTIALS_BASE64 found; skipping GCP credential setup" >&2
fi

# ---------------------------------------------------------------------------
# 2. Write gitignored .env at repo root (runs before any network installs so
#    proxy/apt/npm hiccups can never prevent .env from being created)
# ---------------------------------------------------------------------------
ENV_FILE="${REPO_ROOT}/.env"
if [ ! -f "$ENV_FILE" ]; then
  audio_secret="${AUDIO_URL_SECRET:-$(generate_hex_secret)}"
  {
    echo "PORT=${PORT:-3000}"
    echo "FIREBASE_PROJECT_ID=${FIREBASE_PROJECT_ID:-ai-audio-book}"
    echo "FIREBASE_STORAGE_BUCKET=${FIREBASE_STORAGE_BUCKET:-ai-audio-book-podcast-audio}"
    echo "FIRESTORE_DATABASE_ID=${FIRESTORE_DATABASE_ID:-podcasts}"
    echo "AUDIO_URL_SECRET=${audio_secret}"
    if [ "$CRED_READY" = "true" ]; then
      echo "FIREBASE_SERVICE_ACCOUNT_PATH=${CRED_FILE}"
    fi
  } > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
elif [ "$CRED_READY" = "true" ] && ! grep -q '^FIREBASE_SERVICE_ACCOUNT_PATH=' "$ENV_FILE"; then
  echo "FIREBASE_SERVICE_ACCOUNT_PATH=${CRED_FILE}" >> "$ENV_FILE"
fi
echo "ENV_FILE=${ENV_FILE}"

# ---------------------------------------------------------------------------
# 3. Export GOOGLE_APPLICATION_CREDENTIALS for ADC consumers
# ---------------------------------------------------------------------------
if [ "$CRED_READY" = "true" ]; then
  # Claude Code session env file
  if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
    export_line="export GOOGLE_APPLICATION_CREDENTIALS=\"${CRED_FILE}\""
    grep -qxF "$export_line" "$CLAUDE_ENV_FILE" 2>/dev/null || echo "$export_line" >> "$CLAUDE_ENV_FILE"
  fi

  # Non-interactive bash shells (Antigravity run_command sources ~/.bashrc via BASH_ENV)
  if [ -f "${HOME}/.bashrc" ]; then
    sed -i '/case \$- in/,/esac/d' "${HOME}/.bashrc" 2>/dev/null || true
    export_line="export GOOGLE_APPLICATION_CREDENTIALS=\"${CRED_FILE}\""
    grep -qxF "$export_line" "${HOME}/.bashrc" 2>/dev/null || echo "$export_line" >> "${HOME}/.bashrc"
  fi

  echo "GOOGLE_APPLICATION_CREDENTIALS=${CRED_FILE}"
fi

# ---------------------------------------------------------------------------
# 4. System tools: ffmpeg (PCM -> ADTS AAC encoding in src/utils/aac.ts)
#    Non-fatal if apt repos are blocked by a sandbox egress proxy.
# ---------------------------------------------------------------------------
if ! command -v ffmpeg >/dev/null 2>&1; then
  if command -v sudo >/dev/null 2>&1; then
    (sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq \
      && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg) \
      || echo "Could not install ffmpeg via apt-get; skipping" >&2
  elif [ "$(id -u)" -eq 0 ]; then
    (DEBIAN_FRONTEND=noninteractive apt-get update -qq \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg) \
      || echo "Could not install ffmpeg via apt-get; skipping" >&2
  else
    echo "ffmpeg not installed and cannot run apt-get without root/sudo; skipping" >&2
  fi
fi

# ---------------------------------------------------------------------------
# 5. Claude Code only: install gcloud CLI if missing and activate service account
#    (Antigravity preinstalls gcloud and manages auth via its Google Cloud plugin.)
# ---------------------------------------------------------------------------
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
  if ! command -v gcloud >/dev/null 2>&1 && [ ! -x /opt/google-cloud-sdk/bin/gcloud ]; then
    GCLOUD_TARBALL="$(mktemp -u)/google-cloud-cli.tar.gz"
    mkdir -p "$(dirname "$GCLOUD_TARBALL")"
    if curl -fsSL -o "$GCLOUD_TARBALL" "https://storage.googleapis.com/cloud-sdk-release/google-cloud-cli-linux-x86_64.tar.gz"; then
      tar -xzf "$GCLOUD_TARBALL" -C /opt
      rm -rf "$(dirname "$GCLOUD_TARBALL")"
      ln -sf /opt/google-cloud-sdk/bin/gcloud /usr/local/bin/gcloud
      ln -sf /opt/google-cloud-sdk/bin/gsutil /usr/local/bin/gsutil
    else
      echo "Could not download gcloud CLI (storage.googleapis.com unreachable?); skipping" >&2
    fi
  fi

  if [ "$CRED_READY" = "true" ] \
    && (command -v gcloud >/dev/null 2>&1 || [ -x /opt/google-cloud-sdk/bin/gcloud ]); then
    env -u CLOUDSDK_AUTH_ACCESS_TOKEN gcloud config set project "${FIREBASE_PROJECT_ID:-ai-audio-book}" >/dev/null 2>&1 || true
    env -u CLOUDSDK_AUTH_ACCESS_TOKEN gcloud auth activate-service-account --key-file="$CRED_FILE" >/dev/null 2>&1 || true
  fi
fi

# ---------------------------------------------------------------------------
# 6. Node dependencies (skip if node_modules already matches package-lock.json)
# ---------------------------------------------------------------------------
if [ -f "${REPO_ROOT}/package-lock.json" ] && command -v npm >/dev/null 2>&1; then
  if [ ! -f "${REPO_ROOT}/node_modules/.package-lock.json" ] \
    || [ "${REPO_ROOT}/package-lock.json" -nt "${REPO_ROOT}/node_modules/.package-lock.json" ]; then
    if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
      (cd "${REPO_ROOT}" && npm ci) || echo "npm ci failed; skipping" >&2
    else
      (cd "${REPO_ROOT}" && npm ci)
    fi
  fi
fi
