// GY-5254: the two scripts a session on an added host runs, which src/remote-session.ts runOnHost hands over: the
// container's boot process and the relay its `mainworks` calls go through, with the constants they interpolate.
import { testCommand } from './master/local-jobs.js';

export const sessionDirectory = '/tmp/mainworks-session', syncSeconds = 5, defaultMaxWorkBundleBytes = 32 * 1024 * 1024;
/** GY-5122: the words a host's boot says when a lent file is not byte-identical to what the login home sent. */
export const lentIncomplete = 'lent file arrived incomplete:';

/** Container boot process: installs handed-over files in tmpfs, relays calls/work frames over stderr, and returns changed login files. */
export const sessionBoot = String.raw`import base64, hashlib, json, os, re, shutil, subprocess, sys, threading, time
session = '${sessionDirectory}'
received = bytearray()
def line():
    while (end := received.find(b'\n')) < 0:
        chunk = os.read(0, 65536)
        if not chunk:
            data = bytes(received)
            received.clear()
            return data or None
        received.extend(chunk)
    data = bytes(received[:end])
    del received[:end + 1]
    return data
handover = json.loads(line())
files = {path: base64.b64decode(text) for path, text in handover['files'].items()}
for path, data in files.items():
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'wb') as out_file: out_file.write(data)
for path, (size, digest) in handover.get('whole', {}).items():
    data = open(path, 'rb').read() if os.path.isfile(path) else b''
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        sys.stderr.write('mainworks: ${lentIncomplete} %s (%d of %d bytes) before the agent started\n' % (path, len(data), size))
        sys.exit(1)
# GY-5114: the token files this session was lent, as last written here or handed back, so each refresh is sent once.
login_lock = threading.Lock()
checkpoint = {path: files[path] for path in handover.get('tokens', [])}
def install(path, data):
    open(path + '.mainworks-part', 'wb').write(data)
    os.replace(path + '.mainworks-part', path)
def given(files_in):
    # The login home sends a login this session's lease holder refreshed.
    with login_lock:
        for path, data in files_in.items():
            if path in handover['back']:
                raw = base64.b64decode(data)
                install(path, raw)
                files[path] = raw
                checkpoint[path] = raw
def refreshed():
    # A login this session's own runtime refreshed goes back to the login home while it runs.
    with login_lock:
        changed = {}
        for path in handover.get('tokens', []):
            try: now = open(path, 'rb').read()
            except OSError: continue
            if now == checkpoint.get(path): continue
            # A token file its runtime is still writing is not whole JSON yet: it waits for the next tick.
            try: json.loads(now)
            except ValueError: continue
            checkpoint[path] = now
            changed[path] = base64.b64encode(now).decode()
        if changed: say('refresh', json.dumps(changed))
os.makedirs(os.environ['HOME'], mode=0o700, exist_ok=True)
os.makedirs(session, mode=0o700, exist_ok=True)
git = lambda *words, env=None: subprocess.run(['git'] + list(words), capture_output=True, env=env)
out = lambda *words, env=None: git(*words, env=env).stdout.decode().strip()
start = out('rev-parse', 'HEAD')
fifo_path = os.path.join(session, 'calls')
if os.path.exists(fifo_path): os.remove(fifo_path)
os.mkfifo(fifo_path, 0o600)
lock, state, pending, sent, unfinished = threading.Lock(), threading.Lock(), set(), {}, False
def write(data):
    while data: data = data[os.write(2, data):]
def say(kind, text):
    global unfinished
    with lock:
        write((b'\n' if unfinished else b'') + ('\x1emainworks-' + kind + ' ' + text + '\n').encode())
        unfinished = False
def notice(text):
    global unfinished
    with lock:
        write((b'\n' if unfinished else b'') + (text + '\n').encode())
        unfinished = False
def unbundle(name, data):
    path = os.path.join(session, name)
    open(path, 'wb').write(base64.b64decode(data))
    return out('bundle', 'unbundle', path).split()
# GY-5185, GY-5261: the commits of earlier attempts' branches and of the refs the item names (under refs/mainworks/source/), as one bundle against the base.
commits = handover.get('commits')
if commits:
    if commits.get('bundle'):
        path = os.path.join(session, 'commits.bundle')
        open(path, 'wb').write(base64.b64decode(commits['bundle']))
        res = git('bundle', 'unbundle', path)
        if res.returncode != 0:
            sys.stderr.write('could not unbundle session commits: %s\n' % (res.stderr.decode(errors='replace').strip() or 'git bundle unbundle failed'))
            sys.exit(1)
    for ref, oid in commits.get('refs', {}).items():
        res = git('update-ref', ref, oid)
        if res.returncode != 0:
            sys.stderr.write('could not resolve %s (%s): %s\n' % (ref, oid, res.stderr.decode(errors='replace').strip() or 'git update-ref failed'))
            sys.exit(1)
def sync():
    try: send()
    except Exception: pass
def send():
    with state:
        head = out('rev-parse', 'HEAD')
        if not head: return
        merge_head = out('rev-parse', '-q', '--verify', 'MERGE_HEAD') or None
        unmerged = [entry for entry in out('diff', '--name-only', '--diff-filter=U').splitlines() if entry] if merge_head else []
        msg_path = merge_head and out('rev-parse', '--path-format=absolute', '--git-path', 'MERGE_MSG')
        merge_msg = open(msg_path, 'r', encoding='utf-8', errors='replace').read() if msg_path and os.path.exists(msg_path) else None
        index = os.path.join(session, 'index')
        shutil.copyfile(out('rev-parse', '--path-format=absolute', '--git-path', 'index'), index)
        env = dict(os.environ, GIT_INDEX_FILE=index, GIT_AUTHOR_NAME='Mainworks', GIT_AUTHOR_EMAIL='mainworks@localhost', GIT_COMMITTER_NAME='Mainworks', GIT_COMMITTER_EMAIL='mainworks@localhost')
        git('add', '-A', '--', '.', ':(exclude)node_modules', env=env)
        tree = out('write-tree', env=env)
        if sent.get('state') == (head, tree, merge_head, tuple(unmerged)): return
        work = head if tree == out('rev-parse', 'HEAD^{tree}') else out('commit-tree', tree, '-p', head, '-m', 'uncommitted work', env=env)
        if not work: return
        max_bundle = handover.get('maxWorkBundleBytes', ${defaultMaxWorkBundleBytes})
        bundle = None
        if work != start:
            git('update-ref', 'refs/mainworks/work', work)
            path = os.path.join(session, 'work.bundle')
            if git('bundle', 'create', path, 'refs/mainworks/work', '^' + start, *(['^' + sent['head']] if sent.get('head') else [])).returncode == 0:
                size = os.path.getsize(path)
                if size <= max_bundle:
                    bundle = base64.b64encode(open(path, 'rb').read()).decode()
                elif work != head:
                    work = head
                    if head != start and head != sent.get('head'):
                        git('update-ref', 'refs/mainworks/work', head)
                        if git('bundle', 'create', path, 'refs/mainworks/work', '^' + start, *(['^' + sent['head']] if sent.get('head') else [])).returncode == 0:
                            head_size = os.path.getsize(path)
                            if head_size <= max_bundle:
                                bundle = base64.b64encode(open(path, 'rb').read()).decode()
                            else:
                                notice('mainworks: skipped oversized work bundle (%d bytes)' % head_size)
                                sent.update(state=(head, tree, merge_head, tuple(unmerged)))
                                return
                else:
                    notice('mainworks: skipped oversized work bundle (%d bytes)' % size)
                    sent.update(state=(head, tree, merge_head, tuple(unmerged)))
                    return
        payload = {'head': head, 'work': work, 'bundle': bundle, **({'mergeHead': merge_head, 'unmerged': unmerged, 'mergeMsg': merge_msg} if merge_head else {})}
        say('work', json.dumps(payload))
        sent.update(head=head, state=(head, tree, merge_head, tuple(unmerged)))
def said():
    global unfinished
    while (data := os.read(runtime.stderr.fileno(), 65536)):
        with lock:
            write(data.replace(b'\x1e', b'^'))
            unfinished = not data.endswith(b'\n')
def calls():
    while True:
        with open(fifo_path) as fifo:
            for request in fifo:
                pending.add(json.loads(request)['id'])
                sync()
                say('call', request.strip())
def answers():
    while (text := line()) is not None:
        reply = json.loads(text)
        if reply.get('refresh'):
            given(reply['refresh'])
            continue
        if reply.get('commits'):
            with state:
                tips = unbundle('answer.bundle', reply['commits'])
                if tips: git('reset', '-q', '--hard', tips[0]) if out('rev-parse', '-q', '--verify', 'MERGE_HEAD') else git('merge', '-q', '--ff-only', tips[0])
                if reply.get('originRef') and reply.get('originSha'): git('update-ref', reply['originRef'], reply['originSha'])
        elif reply.get('merge'):
            merge = reply['merge']
            with state:
                if merge.get('bundle'): unbundle('merge.bundle', merge['bundle'])
                if merge.get('ref'): git('update-ref', merge['ref'], merge['head'])
                if out('rev-parse', '-q', '--verify', 'MERGE_HEAD') != merge['head']: git('merge', '--no-commit', '--no-edit', merge.get('ref') or merge['head'])
        target = os.path.join(session, 'answer-' + reply['id'] + '.json')
        open(target + '.part', 'wb').write(text)
        os.rename(target + '.part', target)
        pending.discard(reply['id'])
    runtime.terminate()
def watch():
    while True:
        time.sleep(handover.get('syncSeconds', ${syncSeconds}))
        if not pending: sync()
        refreshed()
# GY-5324: a test run in this checkout changes no file; the Lead cannot see it, so each tick says whether one is live.
# Its own thread, reading a command line only for a process working in the checkout, so a busy host never slows the work sync.
checkout, test_command = os.path.realpath(os.getcwd()), re.compile(${JSON.stringify(testCommand.source)})
def testing():
    for pid in filter(str.isdigit, os.listdir('/proc')):
        try:
            cwd = os.readlink('/proc/%s/cwd' % pid)
            if cwd != checkout and not cwd.startswith(checkout + '/'): continue
            words = open('/proc/%s/cmdline' % pid, 'rb').read().decode(errors='replace').split('\0')
        except OSError: continue
        if test_command.search(' '.join(word for word in words if word and len(word) < 200)): return True
    return False
def tests():
    reported = False
    while True:
        time.sleep(handover.get('syncSeconds', ${syncSeconds}))
        live = testing()
        if live or reported: say('testing', json.dumps(live))
        reported = live
runtime = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stderr=subprocess.PIPE)
say('started', '{}')
errors = threading.Thread(target=said, daemon=True)
errors.start()
for task in (calls, answers, watch, tests): threading.Thread(target=task, daemon=True).start()
code = runtime.wait()
errors.join(5)
sync()
paths = list(handover['back'])
for root in handover.get('conversation', []):
    if os.path.isfile(root) and not os.path.islink(root): paths.append(root)
    elif os.path.isdir(root) and not os.path.islink(root):
        for directory, dirs, names in os.walk(root):
            dirs[:] = [name for name in dirs if not os.path.islink(os.path.join(directory, name))]
            paths.extend(os.path.join(directory, name) for name in names if not os.path.islink(os.path.join(directory, name)))
back = {}
for path in paths:
    try: now = open(path, 'rb').read()
    except OSError: continue
    if path not in handover['back'] or now != files.get(path): back[path] = base64.b64encode(now).decode()
say('login', json.dumps(back))
sys.exit(code)
`;

export const sessionRelay = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const session = ${JSON.stringify(sessionDirectory)}, id = randomUUID();
writeFileSync(session + '/calls', JSON.stringify({ id, argv: process.argv.slice(2) }) + '\\n', { flag: 'a' });
const answer = session + '/answer-' + id + '.json';
while (!existsSync(answer)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
const reply = JSON.parse(readFileSync(answer, 'utf8'));
process.stdout.write(reply.stdout); process.stderr.write(reply.stderr); process.exitCode = reply.status;
`;
