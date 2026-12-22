"""Publish only the scripted exercise's known denial failure, never command output."""
import json
import sys

item = int(sys.argv[1])
event, = [e for e in json.load(sys.stdin)["events"]
          if e["work_id"] == item and e["actor"] == "Validator" and e["action"] == "failed"
          and "Bob 200" in e["detail"]]
note = {key: event[key] for key in ("work_id", "actor", "action", "revision")}
note["summary"] = "Bob received Alice’s invoice. The download must refuse Bob with HTTP 403 and send no bytes."
print(json.dumps({event["id"]: note}))
