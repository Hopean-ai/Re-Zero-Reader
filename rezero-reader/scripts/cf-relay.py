# Local relay so wrangler can deploy with a proxy-injected Cloudflare API token.
#   mode "api":    forwards to api.cloudflare.com; run WITH the credential (auth is injected).
#   mode "router": wrangler talks to this one. /pages/assets/* (which use wrangler's own short-lived
#                  upload JWT) go straight to Cloudflare without credential injection; everything
#                  else goes to the "api" relay.
import sys, os, requests
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
mode, port = sys.argv[1], int(sys.argv[2]); api_relay = sys.argv[3] if len(sys.argv) > 3 else None
CF = 'https://api.cloudflare.com'
HOP = {'host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding'}
class H(BaseHTTPRequestHandler):
    def _go(self):
        n = int(self.headers.get('content-length') or 0); body = self.rfile.read(n) if n else None
        hdrs = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        if mode == 'api':
            # Started with the credential: the platform exposes a proxy URL + key; it adds the real token.
            base = os.environ['CUSTOM_CRED_API_CLOUDFLARE_COM_URL'].rstrip('/')
            [hdrs.pop(k) for k in list(hdrs) if k.lower() == 'authorization']
            hdrs['x-api-key'] = os.environ['CUSTOM_CRED_API_CLOUDFLARE_COM_PROXY_AUTH_KEY']
        else: base = CF if '/pages/assets/' in self.path else api_relay
        r = requests.request(self.command, base + self.path, headers=hdrs, data=body, timeout=300)
        out = r.content
        self.send_response(r.status_code)
        for k, v in r.headers.items():
            if k.lower() not in HOP | {'content-encoding'}: self.send_header(k, v)
        self.send_header('content-length', str(len(out))); self.end_headers(); self.wfile.write(out)
    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _go
    def log_message(self, *a): pass
ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
