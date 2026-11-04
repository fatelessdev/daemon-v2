#!/bin/bash
# usage: r3.sh <out> <target> <arms> <kind> <slice-start> <slice-end>
cd "$(dirname "$0")/harness"
mapfile -t S < <(python -I -c "import json;[print(p) for p in json.load(open('../r3_sessions.json'))['$4'][$5:$6]]" | tr -d '\r')
exec python -I run.py --plants 2 --out "../runs/$1" --target "$2" --arms "$3" "${S[@]}"
