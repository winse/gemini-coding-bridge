#!/usr/bin/env bash
set -euo pipefail

REPO="winse/gemini-coding-bridge"
VERSION=""
INSTALL_DIR="${GCB_INSTALL_DIR:-$HOME/.local/bin}"
EXTENSION_ID=""
AGENT_TARGET=""
VERIFY_SHA256="1"
SKIP_REGISTER="0"

usage() {
  cat <<'EOF'
Gemini Coding Bridge (gcb-host / gcb-setup) Cross-Platform Installer

Usage:
  install.sh [options]

Options:
  --version <vX.Y.Z>       Install a specific release tag (default: latest)
  --install-dir <dir>      Target bin directory (default: ~/.local/bin)
  --extension-id <id>      Optional custom 32-char Chrome Extension ID (default: auto-binds all 3 built-in flavor IDs)
  --agent <target>         Run `gcb-setup install-agent <target>` after install
                           (antigravity | cursor | codex | claude | auto | all)
  --skip-register          Skip automatic `gcb-host register` after install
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
    --install-dir)
      INSTALL_DIR="${2:-}"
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
    --no-verify)
      VERIFY_SHA256="0"
      shift
      ;;
    --skip-register)
      SKIP_REGISTER="1"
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
      echo "Please build from source: cd host && cargo build --release --bin gcb-host --bin gcb-setup" >&2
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

ASSET_NAME="gemini-coding-bridge-host-${VERSION}-${PLATFORM}.tar.gz"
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

mkdir -p "${TMP_DIR}/extract" "${INSTALL_DIR}"
tar -xzf "${TMP_DIR}/${ASSET_NAME}" -C "${TMP_DIR}/extract"

HOST_BIN="$(find "${TMP_DIR}/extract" -type f -name "gcb-host" | head -n 1)"
SETUP_BIN="$(find "${TMP_DIR}/extract" -type f -name "gcb-setup" | head -n 1)"

if [[ -z "$HOST_BIN" ]]; then
  echo "Error: 'gcb-host' binary not found inside ${ASSET_NAME}." >&2
  exit 1
fi

install -m 755 "$HOST_BIN" "${INSTALL_DIR}/gcb-host"
echo "[OK] Installed ${INSTALL_DIR}/gcb-host"

if [[ -n "$SETUP_BIN" ]]; then
  install -m 755 "$SETUP_BIN" "${INSTALL_DIR}/gcb-setup"
  echo "[OK] Installed ${INSTALL_DIR}/gcb-setup"
fi

if [[ "$SKIP_REGISTER" != "1" ]]; then
  if [[ -n "$EXTENSION_ID" ]]; then
    echo "Registering Chrome Native Messaging Host (custom ID ${EXTENSION_ID} + built-in 3-flavor IDs)..."
    "${INSTALL_DIR}/gcb-host" register --extension-id "$EXTENSION_ID"
  else
    echo "Auto-registering Chrome Native Messaging Host for all 3 built-in extension flavors (zero-copy bind)..."
    "${INSTALL_DIR}/gcb-host" register
  fi
  "${INSTALL_DIR}/gcb-host" doctor || true
fi

if [[ -n "$AGENT_TARGET" ]]; then
  if [[ -x "${INSTALL_DIR}/gcb-setup" ]]; then
    echo "Installing gcb-dock MCP config for target '${AGENT_TARGET}'..."
    "${INSTALL_DIR}/gcb-setup" install-agent "$AGENT_TARGET"
  else
    echo "Warning: gcb-setup binary was not bundled; skipping --agent setup." >&2
  fi
fi

echo ""
echo "Installation complete (${VERSION}, ${PLATFORM})."
if [[ ":${PATH}:" != *":${INSTALL_DIR}:"* ]]; then
  echo ""
  echo "Note: ${INSTALL_DIR} is not currently in your PATH. Add it to your shell profile:"
  echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
fi

echo ""
echo "Next steps:"
echo "  1. Download and load your preferred Chrome extension zip from:"
echo "     https://github.com/${REPO}/releases/tag/${VERSION}"
echo "     (All 3 official flavor zips auto-bind with zero manual ID copying!)"
if [[ -z "$AGENT_TARGET" ]]; then
  echo "  2. Auto-detect and connect Cursor / Claude Code / Codex / Antigravity:"
  echo "     ${INSTALL_DIR}/gcb-setup install-agent auto"
fi
echo "  3. (Optional) Create an isolated Chrome profile for secondary accounts:"
echo "     ${INSTALL_DIR}/gcb-setup init-profile"
