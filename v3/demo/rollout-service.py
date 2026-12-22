#!/usr/bin/env python3
"""Probe a temporary mw serve instance through its loopback API."""
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import sys
import time

port = int(sys.argv[1])
titles = Path(sys.argv[2]).read_text().splitlines()
deadline = time.monotonic() + 6

def read(path):
    connection = HTTPConnection("127.0.0.1", port, timeout=1)
    try:
        connection.request("GET", path)
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f"{path} HTTP {response.status}")
        if path == "/api/version" and response.getheader("Cache-Control") != "no-store":
            raise RuntimeError("process version may be cached")
        return json.loads(response.read())
    finally:
        connection.close()

if os.environ.get("MW_DEACTIVATE") == "1":
    import socket
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                time.sleep(.05)
        except ConnectionRefusedError:
            sys.exit(0)
    sys.exit("rejected service still listening")

target = os.readlink(os.environ["MW_ACTIVE_BINARY"])
while True:
    try:
        actual = read("/api/version")["revision"]
        if actual != target:
            raise RuntimeError(f"still serving {actual}")
        state = read("/api/state")
        if [item["title"] for item in state["work"]] != titles:
            raise RuntimeError("the restored service cannot read the expected work")
        if read("/api/version")["revision"] != actual:
            raise RuntimeError("service changed during the probe")
        Path(os.environ["MW_OBSERVED_REVISION"]).write_text(actual + "\n")
        print(f"HTTP 200 on version and state, serving {actual} with {len(titles)} ledger rows")
        break
    except (OSError, HTTPException, RuntimeError) as error:
        if time.monotonic() >= deadline:
            raise SystemExit(str(error))
        time.sleep(0.05)
