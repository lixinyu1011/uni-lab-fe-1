#!/usr/bin/env bash
# Start the station's offline simulation API for the native Windy material scene.
set -euo pipefail
projects_dir="$(cd "$(dirname "$0")/../.." && pwd)"
station_repo="${STATION05_REPO:-$projects_dir/05_station_oganic}"
kernel_repo="${STATION05_OS_REPO:-$projects_dir/uni-lab-os-new}"
station_python="${STATION05_PYTHON:-$HOME/miniforge3/envs/unilabos-env/bin/python}"
api_port="${STATION05_API_PORT:-59305}"
launcher="$station_repo/Mechanical_model/station05_twin/simulation/frontend/product_api.py"

if python3 - "$api_port" <<'PY'
import json
import sys
from urllib.request import urlopen

try:
    with urlopen(f"http://127.0.0.1:{sys.argv[1]}/simulation/modules", timeout=3) as reply:
        modules = {module["id"] for module in json.load(reply)["modules"]}
    ok = {"station_context", "robot", "enclosure", "four_channel", "magnetic_stirrers",
          "left_capper", "rotary_storage"} <= modules
except (OSError, KeyError, ValueError, TypeError):
    ok = False
sys.exit(0 if ok else 1)
PY
then
    echo "05 站仿真 API 已运行 http://127.0.0.1:$api_port"
    exit 0
fi
if lsof -nP -iTCP:"$api_port" -sTCP:LISTEN >/dev/null; then
    echo "端口 $api_port 已由其他服务占用。" >&2
    exit 1
fi
[[ -f "$launcher" ]] || { echo "请设置 STATION05_REPO 指向 05_station_oganic。" >&2; exit 1; }
[[ -x "$station_python" ]] || { echo "请设置 STATION05_PYTHON 指向工站 Python 环境。" >&2; exit 1; }

# This is the kernel version pinned by the station's product launcher.
kernel_revision=f5a197e848efce6ed8d30a6837e480bd4376eeb6
session="$(mktemp -d "${TMPDIR:-/tmp}/windy-station05.XXXXXXXX")"
mkdir "$session/kernel"
git -C "$kernel_repo" archive "$kernel_revision" | tar -xf - -C "$session/kernel"
echo "05 站仿真 API http://127.0.0.1:${api_port}，仿真记录 $session/run"
exec "$station_python" -B "$launcher" --kernel "$session/kernel" --state "$session/run" --port "$api_port"
