#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

if [[ -x "${SCRIPT_DIR}/gcb-setup" ]]; then
  "${SCRIPT_DIR}/gcb-setup" install --open-dir "$@"
elif [[ -x "${SCRIPT_DIR}/gcb-host" ]]; then
  "${SCRIPT_DIR}/gcb-host" setup install --open-dir "$@"
else
  echo "[Gemini Coding Bridge] Error: gcb-host binary not found in ${SCRIPT_DIR}." >&2
  exit 1
fi

if [[ -t 0 ]]; then
  echo ""
  read -r -p "按回车键关闭窗口 / Press Enter to close..." _
fi
