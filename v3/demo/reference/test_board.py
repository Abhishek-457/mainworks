"""Frozen unit tests on main. The Code Reviewer rejects any change to this file."""
import os

if not os.path.exists("board.py"):
    print("board not built yet")
    raise SystemExit(0)
from board import Board

b = Board()
status, found = b.search("alice", "invoice")
assert status == 200 and [t["id"] for t in found] == [1, 2], found
status, task = b.edit("alice", 1, "Send invoice reminders today")
assert status == 200 and task["title"] == "Send invoice reminders today", task
assert [t["id"] for t in b.search("carol", "TODAY")[1]] == [1]
assert b.search("mallory", "")[0] == 401
assert b.edit("alice", 9, "Missing")[0] == 404
print("unit tests passed")
