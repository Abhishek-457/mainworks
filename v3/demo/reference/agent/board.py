"""Reference task board for the offline Builder. Synthetic users and records only."""
import json, os, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

REVISION = os.environ.get("BOARD_REVISION", "unknown")
EDITORS = {"alice", "carol"}
USERS = EDITORS | {"bob"}
SEED = [(1, "Send invoice reminders", "alice"), (2, "Plan invoice export", "carol"), (3, "Fix mobile layout", "alice")]
# A real page: it renders the tasks in the browser, signs in a seeded user, searches and edits through the API.
PAGE = r"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Task board</title>
<style>
body{margin:0;font:16px/1.4 system-ui,sans-serif;background:#f4f6fb;color:#1c2333}
header{background:#24396b;color:#fff;padding:12px 20px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
h1{margin:0;font-size:1.3rem}
main{max-width:960px;margin:0 auto;padding:16px}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
input,select,button{font:inherit;padding:8px 10px;border-radius:6px;border:1px solid #9aa6c0;max-width:100%;box-sizing:border-box}
#search{flex:1;min-width:0}
button{background:#2f6fde;color:#fff;border-color:#2f6fde;cursor:pointer}
ul{list-style:none;padding:0;margin:0}
li{background:#fff;border:1px solid #d5dbe8;border-radius:8px;padding:12px;margin:8px 0;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
li .title{flex:1;min-width:12rem;font-weight:600}
li .owner{color:#5a6785;font-size:.9rem}
li form{display:flex;flex-wrap:wrap;gap:8px;width:100%}
li form input{flex:1;min-width:0}
#status{min-height:1.5em;margin:8px 0;padding:8px;border-radius:6px}
#status.error{background:#fde2e1;color:#8a1c14}
#status.ok{background:#dff5e3;color:#14612a}
@media (max-width:600px){header{padding:10px 12px}main{padding:10px}li .title{min-width:100%}}
</style></head>
<body><header><h1>Task board</h1><label>Signed in as <select id="user"><option>alice</option><option>carol</option><option>bob</option></select></label></header>
<main><div class="bar"><label for="search">Search tasks</label> <input id="search" type="search" autocomplete="off"></div>
<p id="status" role="status"></p><ul id="tasks" aria-live="polite"></ul></main>
<script>
const $ = id => document.getElementById(id)
let seq = 0
function say(text, kind) { $('status').textContent = text; $('status').className = kind || '' }
function node(tag, cls, text) { const n = document.createElement(tag); n.className = cls; n.textContent = text; return n }
async function load() {
  const mine = ++seq
  const response = await fetch('/api/tasks?q=' + encodeURIComponent($('search').value), { headers: { 'X-User': $('user').value } })
  const tasks = response.ok ? await response.json() : null
  if (mine !== seq) return
  const list = $('tasks')
  list.replaceChildren()
  if (!tasks) return say('Search failed (HTTP ' + response.status + ')', 'error')
  if (!tasks.length) list.append(node('li', 'empty', 'No tasks'))
  for (const task of tasks) {
    const li = node('li', 'task', '')
    li.dataset.id = task.id
    const edit = node('button', 'edit', 'Edit')
    edit.type = 'button'
    edit.onclick = () => startEdit(li, task)
    li.append(node('span', 'title', task.title), node('span', 'owner', 'Owner: ' + task.owner), edit)
    list.append(li)
  }
}
function startEdit(li, task) {
  const form = node('form', 'editor', '')
  const input = document.createElement('input')
  input.name = 'title'
  input.value = task.title
  input.setAttribute('aria-label', 'Task title')
  const save = node('button', 'save', 'Save')
  save.type = 'submit'
  form.append(input, save)
  li.replaceChildren(form)
  input.focus()
  form.onsubmit = async event => {
    event.preventDefault()
    const response = await fetch('/api/tasks/' + task.id, { method: 'POST', body: JSON.stringify({ title: input.value }),
      headers: { 'X-User': $('user').value, 'Content-Type': 'application/json' } })
    if (response.ok) say('Saved', 'ok')
    else if (response.status === 403) say('Not allowed: ' + $('user').value + ' cannot edit this task', 'error')
    else say('Save failed (HTTP ' + response.status + ')', 'error')
    await load()
  }
}
$('search').addEventListener('input', load)
$('user').addEventListener('change', () => { say(''); load() })
load()
</script></body></html>"""


class Board:
    def __init__(self):
        self.lock = threading.Lock()
        self.tasks = {i: {"id": i, "title": t, "owner": o} for i, t, o in SEED}

    def search(self, user, query):
        if user not in USERS:
            return 401, {"error": "sign in"}
        q = query.casefold()
        with self.lock:
            return 200, [dict(t) for _, t in sorted(self.tasks.items()) if q in t["title"].casefold()]

    def edit(self, user, number, title):
        if user not in USERS:
            return 401, {"error": "sign in"}
        title = title.strip() if isinstance(title, str) else ""
        if not title or len(title) > 120:
            return 400, {"error": "title must be 1 to 120 characters"}
        with self.lock:
            task = self.tasks.get(number)
            if task is None:
                return 404, {"error": "no such task"}
            if user not in EDITORS or task["owner"] != user: return 403, {"error": "forbidden"}  # permission check
            task["title"] = title
            return 200, dict(task)


BOARD = Board()


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body):
        html = isinstance(body, str)
        data = body.encode() if html else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8" if html else "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/":
            return self.reply(200, PAGE)
        if url.path == "/api/version":
            return self.reply(200, {"revision": REVISION})
        if url.path == "/api/tasks":
            return self.reply(*BOARD.search(self.headers.get("X-User"), parse_qs(url.query).get("q", [""])[0]))
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        number = self.path.removeprefix("/api/tasks/")
        if number == self.path or not number.isdigit():
            return self.reply(404, {"error": "not found"})
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 4096)) or b"{}")
        except ValueError:
            return self.reply(400, {"error": "invalid JSON"})
        title = body.get("title") if isinstance(body, dict) else None
        self.reply(*BOARD.edit(self.headers.get("X-User"), int(number), title))

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler)
    print(server.server_address[1], flush=True)
    server.serve_forever()
