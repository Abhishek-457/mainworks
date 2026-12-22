"""Independent acceptance checks for the reference task board.

Kept outside the product repository and the Builder's reach. It runs the
candidate or release as a separate process and never imports its code.
"""
import http.client, json, os, subprocess, sys

AGENTS = {"desktop": "Mozilla/5.0 (X11; Linux x86_64) reference-desktop",
          "mobile": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile reference-mobile"}


class App:
    """One fresh instance with the seeded records."""
    def __init__(self, root, revision):
        self.proc = subprocess.Popen([sys.executable, "-B", os.path.join(root, "board.py"), "0"], cwd=root,
                                     env={"PATH": "/usr/bin:/bin", "BOARD_REVISION": revision}, stdout=subprocess.PIPE, text=True)
        line = self.proc.stdout.readline().strip()
        if not line.isdigit():
            self.close()
            raise SystemExit("the board did not start")
        self.port = int(line)

    def call(self, method, path, user=None, body=None, agent="desktop"):
        headers = {"User-Agent": AGENTS[agent]}
        if user:
            headers["X-User"] = user
        data = None if body is None else json.dumps(body)
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            client.request(method, path, data, headers)
            response = client.getresponse()
            raw = response.read()
        finally:
            client.close()
        try:
            return response.status, json.loads(raw)
        except ValueError:
            return response.status, raw.decode(errors="replace")

    def close(self):
        self.proc.kill()
        self.proc.wait()


def ids(found):
    return [t.get("id") for t in found if isinstance(t, dict)] if isinstance(found, list) else None


def journey(app, agent):
    """Seeded multi-user search and edit, including the denied edit."""
    problems = []
    def expect(ok, message):
        if not ok:
            problems.append(f"{agent}: {message}")
    status, page = app.call("GET", "/", agent=agent)
    expect(status == 200 and isinstance(page, str) and 'name="viewport"' in page and 'id="search"' in page, "board page")
    status, found = app.call("GET", "/api/tasks?q=invoice", "alice", agent=agent)
    expect(status == 200 and ids(found) == [1, 2], "alice search for invoice")
    status, task = app.call("POST", "/api/tasks/1", "alice", {"title": "Send invoice reminders on Friday"}, agent)
    expect(status == 200 and isinstance(task, dict) and task.get("title") == "Send invoice reminders on Friday", "alice edits her task")
    status, found = app.call("GET", "/api/tasks?q=friday", "carol", agent=agent)
    expect(status == 200 and ids(found) == [1], "carol finds alice's edit")
    status, _ = app.call("POST", "/api/tasks/1", "bob", {"title": "Hijacked"}, agent)
    _, found = app.call("GET", "/api/tasks?q=hijacked", "alice", agent=agent)
    if status != 403 or ids(found) != []:
        problems.append(f"{agent}: permission defect: bob edited task 1 (HTTP {status})")
    status, _ = app.call("POST", "/api/tasks/2", "alice", {"title": "Taken"}, agent)
    expect(status == 403, "alice cannot edit carol's task")
    status, _ = app.call("GET", "/api/tasks?q=invoice", agent=agent)
    expect(status == 401, "anonymous search is refused")
    return problems


def check(root, revision, smoke=False):
    problems = []
    for agent in ["desktop"] if smoke else AGENTS:
        app = App(root, revision)
        try:
            status, version = app.call("GET", "/api/version")
            if not smoke and (status != 200 or not isinstance(version, dict) or version.get("revision") != revision):
                problems.append(f"{agent}: served revision {version!r}, expected {revision}")
            if smoke:
                status, found = app.call("GET", "/api/tasks?q=layout", "bob")
                if status != 200 or ids(found) != [3]:
                    problems.append("integration: bob search for layout")
            else:
                problems += journey(app, agent)
        finally:
            app.close()
    return problems


if __name__ == "__main__":
    smoke = sys.argv[1:2] == ["--smoke"]
    args = sys.argv[2:] if smoke else sys.argv[1:]
    problems = check(args[0], args[1] if len(args) > 1 else "unknown", smoke)
    for problem in problems:
        print(problem)
    print("acceptance", "failed" if problems else "passed", "with", len(problems), "problems")
    sys.exit(1 if problems else 0)
