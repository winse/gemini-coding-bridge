#!/usr/bin/env bash
set -euo pipefail

REPO="winse/gemini-coding-bridge"
VERSION=""
APP_DIR="${GCB_APP_DIR:-$HOME/.local/share/gemini-coding-bridge}"
BIN_DIR="${GCB_INSTALL_DIR:-$HOME/.local/bin}"
EXTENSION_ID=""
EXTENSION_ZIP=""
AGENT_TARGET=""
VERIFY_SHA256="1"
SKIP_EXTENSION="0"
SKIP_REGISTER="0"
OPEN_DIR="0"

usage() {
  cat <<'EOF'
Gemini Coding Bridge All-in-One Installer (macOS / Linux)

Installs the unified single-binary `gcb-host` into ~/.local/share/gemini-coding-bridge,
creates `gcb-setup` and `gcb-host` symlinks in ~/.local/bin, downloads & verifies the
official Chrome extension into ~/.local/share/gemini-coding-bridge/extension, and
auto-binds Chrome Native Messaging with zero manual Extension ID copying.

Usage:
  install.sh [options]

Options:
  --version <vX.Y.Z>       Install a specific release tag (default: latest)
  --app-dir <dir>          Application directory for binary, manifest & unpacked extension
                           (default: ~/.local/share/gemini-coding-bridge)
  --install-dir <dir>      PATH symlink directory for `gcb-host` and `gcb-setup`
                           (default: ~/.local/bin)
  --extension-zip <path>   Extract a local extension .zip instead of downloading from GitHub
  --extension-id <id>      Optional extra 32-char Chrome Extension ID (default: auto-binds built-in IDs)
  --agent <target>         Run `gcb-setup install-agent <target>` after install
                           (antigravity | cursor | codex | claude | auto | all)
  --open-dir               Open the unpacked Chrome extension directory in Finder / file manager
  --skip-extension         Skip downloading & unpacking the Chrome extension
  --skip-register          Skip automatic Chrome Native Messaging registration
  --no-verify              Skip SHA256SUMS.txt verification (not recommended)
  -h, --help               Show this help message

Examples:
  curl -fsSL https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.sh | bash -s -- --agent auto
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --app-dir)
      APP_DIR="${2:-}"
      shift 2
      ;;
    --install-dir|--bin-dir)
      BIN_DIR="${2:-}"
      shift 2
      ;;
    --extension-zip|--zip)
      EXTENSION_ZIP="${2:-}"
      shift 2
      ;;
    --extension-id)
      EXTENSION_ID="${2:-}"
      shift 2
      ;;
    --agent)
      AGENT_TARGET="${2:-}"
      shift 2
      ;;
    --open-dir)
      OPEN_DIR="1"
      shift
      ;;
    --skip-extension)
      SKIP_EXTENSION="1"
      shift
      ;;
    --skip-register)
      SKIP_REGISTER="1"
      shift
      ;;
    --no-verify)
      VERIFY_SHA256="0"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' not found." >&2
    exit 1
  fi
}

require_cmd curl
require_cmd tar

detect_platform() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Linux)  os="linux" ;;
    Darwin) os="macos" ;;
    *)
      echo "Error: unsupported OS '$os'. On Windows, use scripts/install.ps1." >&2
      exit 1
      ;;
  esac

  case "$arch" in
    x86_64|amd64)  arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *)
      echo "Error: unsupported architecture '$arch'." >&2
      exit 1
      ;;
  esac

  case "${os}-${arch}" in
    linux-x64|macos-arm64)
      echo "${os}-${arch}"
      ;;
    *)
      echo "Error: prebuilt release binaries are currently published for linux-x64 and macos-arm64 (detected: ${os}-${arch})." >&2
      echo "Please build from source: cd host && cargo build --release --bin gcb-host" >&2
      exit 1
      ;;
  esac
}

resolve_latest_tag() {
  local api_url="https://api.github.com/repos/${REPO}/releases/latest"
  local tag
  tag="$(curl -fsSL -H "Accept: application/vnd.github+json" "$api_url" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1)"
  if [[ -z "$tag" ]]; then
    echo "Error: failed to resolve latest release tag from GitHub API." >&2
    exit 1
  fi
  echo "$tag"
}

verify_checksum() {
  local file_path="$1"
  local sums_path="$2"
  local asset_name="$3"

  local expected actual
  expected="$(awk -v name="$asset_name" '$2 == name || $2 == "*" name { print $1; exit }' "$sums_path")"
  if [[ -z "$expected" ]]; then
    echo "Error: checksum entry for '${asset_name}' not found in SHA256SUMS.txt." >&2
    exit 1
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file_path" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file_path" | awk '{ print $1 }')"
  else
    echo "Error: neither 'sha256sum' nor 'shasum' is available to verify SHA-256." >&2
    exit 1
  fi

  if [[ "$actual" != "$expected" ]]; then
    echo "Error: SHA-256 mismatch for ${asset_name}!" >&2
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    exit 1
  fi
  echo "[OK] SHA-256 verified: ${asset_name}"
}

PLATFORM="$(detect_platform)"
if [[ -z "$VERSION" ]]; then
  VERSION="$(resolve_latest_tag)"
else
  [[ "$VERSION" == v* ]] || VERSION="v${VERSION}"
fi

ASSET_NAME="GeminiCodingBridge-Setup-${VERSION}-${PLATFORM}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${ASSET_NAME} (${VERSION})..."
curl -fL --progress-bar "${BASE_URL}/${ASSET_NAME}" -o "${TMP_DIR}/${ASSET_NAME}"

if [[ "$VERIFY_SHA256" == "1" ]]; then
  echo "Downloading SHA256SUMS.txt..."
  curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"
  verify_checksum "${TMP_DIR}/${ASSET_NAME}" "${TMP_DIR}/SHA256SUMS.txt" "${ASSET_NAME}"
fi

mkdir -p "${TMP_DIR}/extract" "${APP_DIR}" "${BIN_DIR}"
tar -xzf "${TMP_DIR}/${ASSET_NAME}" -C "${TMP_DIR}/extract"

HOST_BIN="$(find "${TMP_DIR}/extract" -type f -name "gcb-host" | head -n 1)"
if [[ -z "$HOST_BIN" ]]; then
  echo "Error: 'gcb-host' binary not found inside ${ASSET_NAME}." >&2
  exit 1
fi

install -m 755 "$HOST_BIN" "${APP_DIR}/gcb-host"
ln -sfn "gcb-host" "${APP_DIR}/gcb-setup"
ln -sfn "${APP_DIR}/gcb-host" "${BIN_DIR}/gcb-host"
ln -sfn "${APP_DIR}/gcb-host" "${BIN_DIR}/gcb-setup"
echo "[OK] Installed unified binary ${APP_DIR}/gcb-host"
echo "[OK] Created symlinks ${BIN_DIR}/gcb-host and ${BIN_DIR}/gcb-setup"

SETUP_ARGS=(
  "install"
  "--version" "${VERSION}"
  "--install-dir" "${APP_DIR}"
  "--data-dir" "${APP_DIR}"
  "--bin-dir" "${BIN_DIR}"
  "--no-copy-host"
)

if [[ -n "$EXTENSION_ZIP" ]]; then
  SETUP_ARGS+=("--extension-zip" "${EXTENSION_ZIP}")
fi
if [[ -n "$EXTENSION_ID" ]]; then
  SETUP_ARGS+=("--extension-id" "${EXTENSION_ID}")
fi
if [[ -n "$AGENT_TARGET" ]]; then
  SETUP_ARGS+=("--agent" "${AGENT_TARGET}")
fi
if [[ "$SKIP_EXTENSION" == "1" ]]; then
  SETUP_ARGS+=("--skip-extension")
fi
if [[ "$SKIP_REGISTER" == "1" ]]; then
  SETUP_ARGS+=("--skip-register")
fi
if [[ "$VERIFY_SHA256" != "1" ]]; then
  SETUP_ARGS+=("--skip-verify")
fi
if [[ "$OPEN_DIR" == "1" ]]; then
  SETUP_ARGS+=("--open-dir")
fi

"${APP_DIR}/gcb-setup" "${SETUP_ARGS[@]}"

if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  echo ""
  echo "Note: ${BIN_DIR} is not currently in your PATH. Add it to your shell profile:"
  echo "  export PATH=\"${BIN_DIR}:\$PATH\""
fi
