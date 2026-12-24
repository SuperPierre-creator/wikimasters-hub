"""Client minimal du protocole DevTools (websocket) pour un Chrome local lancé avec --remote-debugging-port."""
import base64, json, os, socket, struct, sys, urllib.request
class Page:
    def __init__(self, port, ws_url):
        host, path = ws_url[len("ws://"):].split("/", 1)
        self.s = socket.create_connection(("127.0.0.1", port), timeout=60)
        k = base64.b64encode(os.urandom(16)).decode()
        self.s.send(f"GET /{path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {k}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
        h = b""
        while b"\r\n\r\n" not in h: h += self.s.recv(1)
        self.n = 0
    def _send(self, obj):
        d = json.dumps(obj).encode(); m = os.urandom(4); n = len(d)
        hdr = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n) if n < 65536 else bytes([0x80 | 127]) + struct.pack(">Q", n))
        self.s.send(hdr + m + bytes(b ^ m[i % 4] for i, b in enumerate(d)))
    def _rn(self, n):
        b = b""
        while len(b) < n: b += self.s.recv(n - len(b))
        return b
    def _recv(self):
        a, b = self._rn(2); n = b & 0x7F
        if n == 126: n = struct.unpack(">H", self._rn(2))[0]
        elif n == 127: n = struct.unpack(">Q", self._rn(8))[0]
        return json.loads(self._rn(n))
    def call(self, method, params=None):
        self.n += 1; self._send({"id": self.n, "method": method, "params": params or {}})
        while True:
            r = self._recv()
            if r.get("id") == self.n: return r
    def ev(self, expr):
        r = self.call("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True})
        return r.get("result", {}).get("result", {}).get("value")
def new_tab(port, url):
    pg = json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/json/new?{url}", method="PUT"), timeout=15))
    return pg, Page(port, pg["webSocketDebuggerUrl"])
def close_tab(port, pg):
    urllib.request.urlopen(f"http://127.0.0.1:{port}/json/close/{pg['id']}", timeout=10)


def chrome_binary():
    """Chemin de Google Chrome : variable WMA_CHROME (ou CHROME), sinon emplacements habituels (Linux, macOS, Windows)."""
    import shutil
    env = os.environ.get("WMA_CHROME") or os.environ.get("CHROME")
    if env:
        return env
    for name in ("google-chrome", "google-chrome-stable", "chrome"):
        p = shutil.which(name)
        if p:
            return p
    for p in ("/opt/google/chrome/chrome",
              "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
              os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
              os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
              os.path.expandvars(r"%LocalAppData%\Google\Chrome\Application\chrome.exe")):
        if os.path.isfile(p):
            return p
    raise SystemExit("Google Chrome introuvable : indiquer son chemin dans la variable WMA_CHROME")


if __name__ == "__main__" and len(sys.argv) > 1 and sys.argv[1] == "--chrome":
    print(chrome_binary())
