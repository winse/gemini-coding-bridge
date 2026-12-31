#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [[ -x "${SCRIPT_DIR}/gcb-setup" ]]; then
  exec "${SCRIPT_DIR}/gcb-setup" install "$@"
elif [[ -x "${SCRIPT_DIR}/gcb-host" ]]; then
  exec "${SCRIPT_DIR}/gcb-host" setup install "$@"
else
  echo "[Gemini Coding Bridge] Error: gcb-host binary not found in ${SCRIPT_DIR}." >&2
  exit 1
fi
