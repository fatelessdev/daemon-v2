"""Usage: python3 label.py items.jsonl --out labels.jsonl [--model M] [--parallel 8] [--max-credits N] [--cache-dir D]"""
import argparse, hashlib, json, os, re, subprocess, sys, tempfile, threading
from concurrent.futures import ThreadPoolExecutor

MAX_CHARS, TIMEOUT = 20000, 300
ap = argparse.ArgumentParser()
ap.add_argument('items')
ap.add_argument('--out', required=True)
# `droid exec --help` lists no prices; gpt-5.6-luna is the cheap model Track A measured (~200 credits per tiny call).
ap.add_argument('--model', default='gpt-5.6-luna')
ap.add_argument('--parallel', type=int, default=8)
ap.add_argument('--max-credits', type=float, default=float('inf'))
ap.add_argument('--cache-dir')
a = ap.parse_args()
cache = a.cache_dir or os.path.join(os.path.dirname(os.path.abspath(a.out)), '.label-cache')
os.makedirs(cache, exist_ok=True)
lock, spent, stopped = threading.Lock(), [0.0], [False]

def parse_label(text):
    text = re.sub(r'```(?:json)?', '', text)
    for m in reversed(list(re.finditer(r'\{', text))):
        try:
            obj, _ = json.JSONDecoder().raw_decode(text, m.start())
            return obj
        except ValueError:
            continue
    raise ValueError('no JSON object in result')

def run(item):
    key = hashlib.sha256((a.model + '\0' + item['prompt']).encode()).hexdigest()
    cf = os.path.join(cache, key + '.json')
    if os.path.exists(cf):
        return {'id': item['id'], 'label': json.load(open(cf)), 'error': None, 'credits': 0, 'cached': True}
    with lock:
        if spent[0] > a.max_credits:
            stopped[0] = True
            return {'id': item['id'], 'label': None, 'error': 'skipped: --max-credits reached', 'credits': 0}
    wd = tempfile.mkdtemp(prefix='label-')
    pf = os.path.join(wd, 'prompt.txt')
    open(pf, 'w').write(item['prompt'])
    # TodoWrite is the narrowest accepted value: --only-tools rejects '' and unknown ids; any tool call shows up as num_turns > 1.
    cmd = ['droid', 'exec', '--auto', 'high', '-m', a.model, '--disable-builtin-skills',
           '--only-tools', 'TodoWrite', '-o', 'json', '-f', pf]
    credits, label, err = 0, None, None
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT, cwd=wd)
        data = json.loads(p.stdout) if p.stdout.strip() else {}
        credits = (data.get('usage') or {}).get('factory_credits') or 0
        res = data.get('result') or ''
        if p.returncode != 0 or data.get('is_error'):
            err = f'exit {p.returncode}: ' + (res or p.stderr or p.stdout)[-200:].strip()
        elif (data.get('num_turns') or 1) > 1:
            err = f"multi-turn ({data['num_turns']} turns)"
        elif len(res) > MAX_CHARS:
            err = f'result over {MAX_CHARS} chars'
        else:
            label = parse_label(res)
    except subprocess.TimeoutExpired:
        err = f'timeout after {TIMEOUT}s'
    except ValueError as e:
        err = f'unparsable: {e}'[:200]
    with lock:
        spent[0] += credits
    if err is None:
        json.dump(label, open(cf, 'w'))
    return {'id': item['id'], 'label': label, 'error': err, 'credits': credits}

items = [json.loads(l) for l in open(a.items) if l.strip()]
with ThreadPoolExecutor(a.parallel) as ex:
    rows = list(ex.map(run, items))
cached = sum(1 for r in rows if r.pop('cached', False))
with open(a.out, 'w') as f:
    for r in rows:
        f.write(json.dumps(r) + '\n')
ok = sum(1 for r in rows if r['error'] is None)
stop = ' (stopped: --max-credits reached)' if stopped[0] else ''
print(f'ok={ok} failed={len(rows) - ok} cached={cached} credits={spent[0]:g}{stop}')
