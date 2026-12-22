"""Exercise the candidate or installed app through its real HTTP interface."""
from http.client import HTTPConnection
from http.server import HTTPServer
from threading import Thread
import json, os
from invoice import Handler

observations = {}

with HTTPServer(("127.0.0.1", 0), Handler) as server:
    Thread(target=server.serve_forever, daemon=True).start()
    for user, expected, data in [("Alice", 200, b"Invoice 123"), ("Bob", 403, b"")]:
        client = HTTPConnection(*server.server_address, timeout=2)
        client.request("GET", "/invoices/123", headers={"Demo-User":user})
        response = client.getresponse()
        body = response.read()
        print(user, response.status, len(body), "bytes")
        if (response.status, body) != (expected, data):
            raise SystemExit("Wrong invoice response for " + user)
        observations[user] = f"HTTP {response.status}, {len(body)} bytes"
        client.close()
    server.shutdown()

if "MW_EVIDENCE" in os.environ:
    with open(os.environ["MW_EVIDENCE"], "x") as output:
        json.dump(dict(revision=os.environ["MW_REVISION"],
                       environment=os.environ["MW_ENVIRONMENT"],
                       passed=observations), output)
