#!/bin/bash
# usage: wp1b.sh <out-suffix> <kind> <target> <arms> <slice-start> <slice-end>
# Phase B: old vs new writer prompt, plants v3 (held-out U3c), Gemini probes 3 at a time
cd "$(dirname "$0")/harness"
mapfile -t S < <(python -I -c "import json;[print(p) for p in json.load(open('../r3_sessions.json'))['$2'][$5:$6]]" | tr -d '\r')
exec python -I -u run.py --plants 3 --probe-par 3 --out "../runs/wp1-b-$1" --target "$3" --arms "$4" "${S[@]}" > "../runs/wp1-b-$1.log" 2>&1
