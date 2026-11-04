"""Minimal Pi RPC client: send JSONL commands, collect events until idle."""
import json, subprocess, sys, threading, time, queue, shutil

class Pi:
    def __init__(self, args):
        exe = shutil.which("pi") or shutil.which("pi.cmd")
        self.p = subprocess.Popen([exe, "--mode", "rpc", *args], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.q = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._err, daemon=True).start()
        self.n = 0
    def _read(self):
        for raw in self.p.stdout:
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            if not line: continue
            try: self.q.put(json.loads(line))
            except Exception: self.q.put({"type": "_raw", "text": line})
    def _err(self):
        for raw in self.p.stderr:
            self.q.put({"type": "_stderr", "text": raw.decode("utf-8", "replace").rstrip()})
    def send(self, cmd):
        self.n += 1
        cmd = {"id": f"r{self.n}", **cmd}
        self.p.stdin.write((json.dumps(cmd) + "\n").encode()); self.p.stdin.flush()
        return cmd["id"]
    def collect(self, until=None, timeout=120, quiet=5):
        out, start, last = [], time.time(), time.time()
        while time.time() - start < timeout:
            try: e = self.q.get(timeout=0.5)
            except queue.Empty:
                if until is None and time.time() - last > quiet: break
                continue
            out.append(e); last = time.time()
            if until and until(e): break
        return out
    def close(self):
        try: self.p.stdin.close()
        except Exception: pass
        try: self.p.wait(timeout=15)
        except Exception: self.p.kill()
