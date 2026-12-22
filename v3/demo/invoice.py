"""Disposable example. The caller identity stands in for a trusted session."""
from http.server import BaseHTTPRequestHandler

def invoice(user, number):
    if number != "123":
        return 404, b""
    return 200, b"Invoice 123"

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        status, data = invoice(self.headers.get("Demo-User"), self.path.removeprefix("/invoices/"))
        self.send_response(status)
        self.end_headers()
        self.wfile.write(data)
