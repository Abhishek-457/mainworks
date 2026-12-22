from datetime import datetime, timedelta, timezone
from pathlib import Path
import runpy

snapshot = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/mw-account-snapshot'))['snapshot']
now = datetime.now(timezone.utc)
account = dict(name="one", host="here", roles=[dict(role="worker"),dict(role="reviewer")],
               held=[dict(role="reviewer")], eligible=True, loggedIn=True, quota="available",
               maxSessions=2, liveSessions=[{}], observedAt=now.isoformat())


def status(**changes):
    return snapshot([account | changes], now)["one"]


assert status()["roles"] == ["worker"]
assert status()["slots"] == 1 and status()["state"] == "available"
assert status(liveSessions=[{}, {}])["state"] == "unavailable"
assert status(quota="exhausted")["state"] == "exhausted"
assert status(eligible=False)["state"] == "unavailable"
assert status(observedAt=(now - timedelta(hours=1)).isoformat())["state"] == "stale"
assert status(observedAt=None)["state"] == "stale"
assert status(maxSessions=0, liveSessions=[])["state"] == "unavailable"
