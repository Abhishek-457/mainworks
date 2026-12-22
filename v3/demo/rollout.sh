#!/bin/sh
# A binary identity check for the disposable engine trial. A serving endpoint
# requires a separate probe that checks the running service.
set -eu
if [ "${MW_DEACTIVATE:-}" = 1 ]; then
    # This fixture starts no process. Confirm the installation link is gone.
    test ! -e "$MW_ACTIVE_BINARY" && test ! -L "$MW_ACTIVE_BINARY"
    exit
fi
"$MW_ACTIVE_BINARY" version --json | python3 -c '
import json, os, sys
from pathlib import Path
version = json.load(sys.stdin)
if not version["version"].startswith("3."):
    raise SystemExit("Expected Mainworks V3")
Path(os.environ["MW_OBSERVED_REVISION"]).write_text(version["revision"] + "\n")
'
