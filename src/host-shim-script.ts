// Concern: GY-5419 — the mainworks-host-shim shell script, byte for byte as hosts install it, and every value it embeds;
// src/host-shim.ts holds the coordinator's verb and capability checks and re-exports these.
import { createHash } from 'node:crypto';
import { trialLauncher } from './merge-writer/trial-container.js';
import { dockerProbeLine, helperGuards } from './helper-docker.js';
import { formerTrialAppArmorProfile, trialAppArmorProfile } from './merge-writer/trial-apparmor.js';
import { cpuSensorNames, defaultDiskFloorGb, e2eCpuShares, k10tempTctlHotCelsius, minimumTrialContainers, trialCpuShares, trialFaultLine, trialHotCelsius, trialPressureBoundSeconds, trialStartOrder } from './merge-writer/trial-load.js';
import { sessionNice } from './session-share.js';

/** GY-4008: the CPU's sysfs directory; the fixture points it elsewhere. */
export const cpuSysfs = '${MAINWORKS_CPU_SYSFS:-/sys/devices/system/cpu}';
const turboProbeLine = `_c=${cpuSysfs}; if [ -r "$_c/intel_pstate/no_turbo" ]; then echo "turbo-off $(cat "$_c/intel_pstate/no_turbo")"; elif [ -r "$_c/cpufreq/boost" ]; then [ "$(cat "$_c/cpufreq/boost")" = 0 ] && echo "turbo-off 1" || echo "turbo-off 0"; fi`;
/** Read-only: Docker's answer (GY-4884: or that it hangs), cores, load, the /proc/stat cpu line, CPU sensors (with GY-3948 5-sample median over ~2s; one sample when MAINWORKS_PROBE_SAMPLE_SECONDS=0, GY-4333) and the trial containers running now. */
export const hostProbeScript = [
  dockerProbeLine,
  'echo "cores $(nproc)"',
  'echo "load $(cut -d " " -f 1 /proc/loadavg)"',
  'head -n 1 /proc/stat',
  `_s=; _sn=; _sl=; _i=0; _n=5; [ "\${MAINWORKS_PROBE_SAMPLE_SECONDS:-0.5}" = 0 ] && _n=1; while [ $_i -lt $_n ]; do _m=; for d in /sys/class/hwmon/hwmon*; do n=$(cat "$d/name" 2>/dev/null); for t in "$d"/temp*_input; do [ -r "$t" ] || continue; v=$(cat "$t" 2>/dev/null); [ $_i -eq 0 ] && echo "temp $n $v"; case "$n" in ${cpuSensorNames.join('|')}) case "$v" in ''|*[!0-9]*) ;; *) v=$((v / 1000)); if [ -z "$_m" ] || [ "$v" -gt "$_m" ]; then _m=$v; l=$(cat "\${t%_input}_label" 2>/dev/null); _lim=${trialHotCelsius}; [ "$n" = k10temp ] && [ "$l" = Tctl ] && _lim=${k10tempTctlHotCelsius}; for _k in _crit _max; do _cv=$(cat "\${t%_input}$_k" 2>/dev/null); case "$_cv" in ''|*[!0-9]*) ;; *) if [ "$_cv" -gt 0 ]; then _c=$((_cv / 1000 - 3)); [ "$_c" -lt "$_lim" ] && _lim=$_c; break; fi ;; esac; done; _sl=$_lim; _sn="\${l:+$n $l}"; _sn="\${_sn:-$n}"; fi ;; esac ;; esac; done; done; [ -n "$_m" ] || break; _s="$_s$_m\\n"; _i=$((_i + 1)); [ $_i -lt $_n ] && sleep "\${MAINWORKS_PROBE_SAMPLE_SECONDS:-0.5}"; done; if [ -n "$_s" ]; then echo "temp-median $(printf "$_s" | sort -n | sed -n "$(((_i + 1) / 2))p")"; echo "temp-limit $_sl $_sn"; fi`,
  // GY-4884: a `ps` that does not answer in time says so at once, so a Docker that hangs (even one whose `info` answers) costs one probe, never a placed shard.
  '_runs=$(timeout 4 docker ps -q --filter name=^mainworks-trial-); if [ $? = 124 ]; then echo docker-hung; echo mainworks-no-docker; exit 0; fi; echo "runs $(printf "%s\\n" "$_runs" | grep -c .)"',
  // GY-4833: each trial container with its start, for lead diagnose; GY-4884: timed like every other Docker call.
  'timeout 4 docker ps --filter name=^mainworks-trial- --format "container {{.Names}} {{.CreatedAt}}"',
  // GY-4111: whether this user may make the user and mount namespaces the confined runtime sandbox (bwrap) needs.
  'unshare -Urm true >/dev/null 2>&1 && echo "sandbox 1"',
  // GY-4008: whether turbo (intel_pstate) or boost (cpufreq) is off now; no line on a CPU with neither.
  turboProbeLine,
  '_weight=$(cat "/sys/fs/cgroup/user.slice/user-$(id -u).slice/cpu.weight" 2>/dev/null) || _weight=unknown; echo "slice-cpu-weight $_weight"',
  // GY-5613: the slice's memory caps; the kernel reads "max" where none is set.
  '_slice="/sys/fs/cgroup/user.slice/user-$(id -u).slice"; echo "slice-memory $(cat "$_slice/memory.high" 2>/dev/null || echo unknown) $(cat "$_slice/memory.max" 2>/dev/null || echo unknown)"',
].join('\n');


const warmImagePattern = /^mainworks-warm:[0-9a-f]{12}-(?:[0-9a-f]{12}|none)(?:-[0-9a-f]{12})?$/;

/** GY-3405: no agent session runs longer on a host; Mainworks ends every session well before. */
const sessionHours = 8;
/** run-session's exit when every session slot on the host is taken: it answers at once (EX_TEMPFAIL, as a trial start that gave up waiting). */
export const noSessionSlotExit = 75;
/** The line the helper prints when it ends a run holding a borrowed share because the share's own install took it back. */
export const yieldedShareLine = 'mainworks-host-shim: yielded borrowed share';
/** GY-3517: the verbs this shim speaks, each with a revision; bump only when a release changes behaviour a trial relies on. */
export const hostShimVerbs = ['probe:1', 'probe:2', 'probe:3', 'receive-pack:1', 'receive-image:3', 'receive-image:4', 'prepare-run:2', 'run-shard:3', 'run-shard:4', 'run-shard:5', 'run-shard:6', 'run-e2e:1', 'run-e2e:2', 'run-e2e:3', 'fetch-records:1', 'clean:1', 'run-session:1', 'update-shim:2', 'share:1', 'share:2', 'shares:1'];

/** GY-4010: the shares files this release ships (deploy/shares/*.json, which the owner copies to a host), by machine hostname. */
export const shippedShares: Record<string, object> = {
  'worker-east': { host: 'worker-east-compute', hostname: 'worker-east', totals: { shards: 30, containers: 16, sessions: 4 }, owner: { shards: 16, containers: 8, sessions: 2 }, default: { shards: 14, containers: 8, sessions: 2 }, installs: {} },
  'worker-west': { host: 'worker-west-compute', hostname: 'worker-west', totals: { shards: 22, containers: 12, sessions: 4 }, owner: { shards: 12, containers: 6, sessions: 2 }, default: { shards: 10, containers: 6, sessions: 2 }, installs: {} },
};
const shimDigestSlot = '@MAINWORKS_SHIM_DIGEST@';
const shimSignerSlot = '@MAINWORKS_FALLBACK_SIGNER@';
const shimTemplate = `#!/bin/sh
# mainworks-host-shim: the only command Mainworks's SSH key may run here (mainworks host prepare).
refuse() { echo "mainworks-host-shim refuses: $SSH_ORIGINAL_COMMAND" >&2; exit 1; }
[ $# -eq 0 ] || { [ $# -eq 2 ] && [ "$1" = --home ]; } || refuse
# GY-3780: run this user's own updated copy when there is one, one per installed helper and coordinator address: another install's update is not this one's.
if [ -z "$MAINWORKS_SHIM" ]; then
  export MAINWORKS_SHIM="\${2:-$HOME}/.mainworks/shims/\${0##*/}-\${SSH_CLIENT%% *}" MAINWORKS_SIGNERS=/etc/ssh/mainworks_helper_signers
  [ ! -f "$MAINWORKS_SHIM" ] || exec sh "$MAINWORKS_SHIM" "$@"
fi
# GY-3896: a copy migrated without sudo stores the coordinator's signer beside itself when it first runs; later signed updates verify against it.
signer=${shimSignerSlot}
[ -n "$MAINWORKS_SIGNERS" ] || [ -z "$signer" ] || [ -s "$MAINWORKS_SHIM.signers" ] || printf 'mainworks-helper namespaces="mainworks-helper" %s\\n' "$signer" > "$MAINWORKS_SHIM.signers"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
run_verbs() {
  exec python3 -I -c "$(cat <<'MAINWORKS_VERBS'
import contextlib, fcntl, glob, hashlib, json, os, re, select, shutil, signal, subprocess, sys, tempfile, threading, time, zlib
LAUNCHER = ${JSON.stringify(trialLauncher)}
${helperGuards}asked = os.environ.get('SSH_ORIGINAL_COMMAND', '')
def refuse():
    sys.exit('mainworks-host-shim refuses: ' + asked)
shared = len(sys.argv) == 3
base_home = os.path.expanduser('~')
home = sys.argv[2] if shared else base_home
# GY-4010: each install key's share of this machine: ~/.mainworks/shares.json, else shipped shares for gy-compute.
SHARES_FILE = os.path.join(base_home, '.mainworks', 'shares.json')
SHARES_STATE = os.path.join(base_home, '.mainworks', 'shares-state')
SHIPPED_SHARES = json.loads(${JSON.stringify(JSON.stringify(shippedShares))})
def _drop(path, fd=None):
    with contextlib.suppress(OSError): os.unlink(path)
    with contextlib.suppress(OSError, TypeError): os.close(fd)
@contextlib.contextmanager
def shares_lock():
    os.makedirs(SHARES_STATE, exist_ok=True)
    fd = os.open(os.path.join(SHARES_STATE, 'lock'), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)
def load_shares():
    import pwd, socket
    try:
        data = json.load(open(SHARES_FILE)) if os.path.isfile(SHARES_FILE) else SHIPPED_SHARES.get(socket.gethostname().split('.')[0]) if pwd.getpwuid(os.getuid()).pw_name == 'gy-compute' else None
    except (OSError, ValueError): return None
    if not isinstance(data, dict) or not isinstance(data.get('totals'), dict): return None
    totals = {kind: int(data['totals'].get(kind, 0)) for kind in ('shards', 'containers', 'sessions')}
    named = data.get('installs') or {}
    me = os.path.basename(os.path.normpath(home)) if shared else 'owner'
    def share_of(inst, kind):
        entry = named.get(inst) if inst in named else (data.get('owner') if inst == 'owner' and isinstance(data.get('owner'), dict) else data.get('default'))
        return max(0, int((entry or {}).get(kind, 0)))
    return me, totals, share_of
def _read_locked_json(path):
    try: fd = os.open(path, os.O_RDWR)
    except OSError: return None
    try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        try: return json.loads(os.pread(fd, 4096, 0).decode('utf-8', 'replace'))
        except (OSError, ValueError): return None
        finally: os.close(fd)
    # Lock succeeded: owner is dead, reap it.
    _drop(path, fd)
    return None
def scan_shares(kind):
    running, run_by, wait_by = [], {}, {}
    for prefix, is_run in (('run-' + kind + '-', True), ('wait-' + kind + '-', False)):
        for path in sorted(glob.glob(os.path.join(SHARES_STATE, prefix + '*'))):
            info = _read_locked_json(path)
            if not isinstance(info, dict) or not info.get('install'): continue
            inst = info['install']
            if is_run: running.append(dict(info, path=path))
            by = run_by if is_run else wait_by
            by[inst] = by.get(inst, 0) + 1
    return running, run_by, wait_by
def _lock_file(path, payload):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    os.write(fd, json.dumps(payload).encode())
    return fd
def _record_slots(prefix, needs, pid, payload_of):
    return [(p, _lock_file(p, payload_of(k))) for i, k in enumerate(needs) for p in (os.path.join(SHARES_STATE, '%s-%s-%d-%d' % (prefix, k, pid, i)),)]
def acquire_shares(needs, wait=True):
    loaded = load_shares()
    if loaded is None: return None
    me, totals, share_of = loaded
    pid, signaled = os.getpid(), set()
    with shares_lock(): waits = _record_slots('wait', needs, pid, lambda _: {'install': me, 'pid': pid})
    try:
        while True:
            with shares_lock():
                admit, can_admit = {}, True
                for kind in needs:
                    if totals[kind] <= 0: sys.exit('mainworks-host-shim refuses: no ' + kind + ' share on this host')
                    entries, run_by, wait_by = scan_shares(kind)
                    run_total, my_run, my_share = sum(run_by.values()), run_by.get(me, 0), share_of(me, kind)
                    owner_waiting = any(other != me and wait_by.get(other, 0) > 0 and run_by.get(other, 0) < share_of(other, kind) for other in wait_by)
                    if run_total < totals[kind]:
                        if my_run < my_share: admit[kind] = False
                        elif not owner_waiting: admit[kind] = True
                        else: can_admit = False
                    else:
                        can_admit = False
                        if my_run < my_share:
                            over = [e for e in entries if e.get('borrowed') and e['install'] != me and run_by.get(e['install'], 0) > share_of(e['install'], kind)]
                            if over and (kind, over[0]['path']) not in signaled:
                                signaled.add((kind, over[0]['path']))
                                try: os.kill(int(over[0]['pid']), signal.SIGTERM)
                                except OSError: pass
                if can_admit:
                    held = _record_slots('run', needs, pid, lambda k: {'install': me, 'pid': pid, 'borrowed': admit[k]})
                    return {'held': held, 'borrowed': any(admit.values()), 'totals': totals}
                # No wait: a full machine answers at once, unless a borrowed slot was just asked to yield to us.
                if not wait and not signaled: return False
            time.sleep(0.05)
    finally:
        for wpath, wfd in waits: _drop(wpath, wfd)
def release_shares(slot):
    if not slot: return
    for rpath, rfd in slot['held']: _drop(rpath, rfd)
    slot['held'] = []
if asked == 'probe':
    loaded = load_shares()
    if loaded is not None:
        me, totals, share_of = loaded
        with shares_lock(): runs_by = {k: scan_shares(k)[1] for k in ('shards', 'containers', 'sessions')}
        used = {k: sum(v.values()) for k, v in runs_by.items()}
        print('share install=%s shards=%d shards-total=%d shards-used=%d shards-others=%d containers=%d containers-total=%d containers-used=%d sessions=%d sessions-total=%d sessions-used=%d sessions-others=%d' % (
            me, share_of(me, 'shards'), totals['shards'], used['shards'], used['shards'] - runs_by['shards'].get(me, 0),
            share_of(me, 'containers'), totals['containers'], used['containers'],
            share_of(me, 'sessions'), totals['sessions'], used['sessions'], used['sessions'] - runs_by['sessions'].get(me, 0)))
    sys.exit(0)
words = asked.split(' ')
verb, args = words[0], words[1:]
NAME = r'[A-Za-z0-9][A-Za-z0-9._-]{0,99}'
SHA = r'[0-9a-f]{40}(?:[0-9a-f]{24})?'
RUN = r'trial-[A-Za-z0-9_]{6,40}'
IMAGE = ${JSON.stringify(warmImagePattern.source.slice(1, -1))}
BASE_IMAGE = r'(?:[a-z0-9.-]+(?::\\d+)?/)?(?:[a-z0-9._-]+/)*(?:mainworks-trial|mainworks-trial-repo):[A-Za-z0-9._-]{1,128}'
CHECK_FILE = r'[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}'
CHECK_IMAGE = r'[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}'
IMAGE_ID = r'sha256:[0-9a-f]{64}'
INDEX = r'[1-9][0-9]{0,3}'
SHAPES = {'receive-pack': [NAME, SHA], 'receive-image': [IMAGE], 'prepare-run': [NAME, SHA, r'(?:' + IMAGE + r'|' + BASE_IMAGE + r')'],
          'run-shard': [RUN, INDEX], 'run-e2e': [RUN, INDEX], 'run-check': [RUN], 'fetch-records': [RUN, INDEX], 'clean': [RUN], 'run-session': [RUN], 'update-shim': [r'[0-9a-f]{64}'], 'share': [], 'unshare': [], 'share-key': [], 'share-sessions': [r'[0-9]{1,2}']}
def matches_shape(shape, values):
    return len(values) == len(shape) and all(re.fullmatch(pattern, value) for pattern, value in zip(shape, values))
check_image_receive = verb == 'receive-image' and (matches_shape([RUN, CHECK_FILE, CHECK_IMAGE, IMAGE_ID], args) or matches_shape([RUN, CHECK_FILE, CHECK_IMAGE, IMAGE_ID, r'check'], args))
base_image_receive = verb == 'receive-image' and (matches_shape([BASE_IMAGE], args) or matches_shape([BASE_IMAGE, IMAGE_ID], args) or matches_shape([BASE_IMAGE, IMAGE_ID, r'check'], args))
if shared and verb in ('update-shim', 'share', 'unshare', 'share-key', 'share-sessions') or not check_image_receive and not base_image_receive and (verb not in SHAPES or not matches_shape(SHAPES[verb], args)):
    refuse()
mirrors, runs, check_images = os.path.join(home, '.mainworks', 'mirrors'), os.path.join(home, '.mainworks', 'runs'), os.path.join(home, '.mainworks', 'check-images')
def quiet(*command, **options): return subprocess.call(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options) == 0
def has_image(image): return quiet('docker', 'image', 'inspect', image)
def atomic_write(path, data, mode=None, dir_mode=None):
    parent = os.path.dirname(path)
    os.makedirs(parent, exist_ok=True) if dir_mode is None else os.makedirs(parent, mode=dir_mode, exist_ok=True)
    with tempfile.NamedTemporaryFile('wb' if isinstance(data, bytes) else 'w', dir=parent, delete=False) as fh: fh.write(data)
    if mode is not None: os.chmod(fh.name, mode)
    os.replace(fh.name, path)
def valid_rel_path(value): return isinstance(value, str) and bool(value) and not value.startswith('/') and '..' not in value.split('/') and '\\0' not in value
def mem_total_mb(): return next((int(line.split()[1]) for line in open('/proc/meminfo') if line.startswith('MemTotal:')), 4 << 20) // 1024
def has_apparmor(): return 'apparmor' in subprocess.run(['docker', 'info', '--format', '{{json .SecurityOptions}}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout
# GY-5025: the profile this host loads: this release's, else the one an install under the former name loaded (the same rules under its former name).
def trial_apparmor(): return next((name for name in ('${trialAppArmorProfile}', '${formerTrialAppArmorProfile}') if os.path.exists('/etc/apparmor.d/' + name)), '${trialAppArmorProfile}')
def require_run_image(run_dir):
    img = open(os.path.join(run_dir, 'image')).read().strip()
    if not has_image(img): sys.exit('${trialFaultLine}missing image ' + img)
    return img
def yield_borrowed(code): print('${yieldedShareLine}', file=sys.stderr, flush=True); sys.exit(code)
def read_or_empty(path):
    try: return open(path).read()
    except OSError: return ''
def compose_down(*base_cmd): return quiet(*base_cmd, 'down', '--volumes', '--remove-orphans', '--rmi', 'local', '--timeout', '5')
# GY-3952: when a run of this install last named each warm image; no upload on this host removes one any install named within the hour.
named = os.path.join(home, '.mainworks', 'warm-named')
def name_image(image): os.makedirs(named, exist_ok=True); open(os.path.join(named, image.replace(':', '_').replace('/', '_')), 'w').close()
def image_id(image):
    result = subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image], capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else ''
def record_check_image(img_id, name):
    os.makedirs(check_images, exist_ok=True)
    marker = os.path.join(check_images, img_id.replace(':', '_') + '.json')
    try: names = list(json.load(open(marker)).get('names') or []) if os.path.isfile(marker) else []
    except (OSError, ValueError): names = []
    with open(marker, 'w') as fh: json.dump({'id': img_id, 'names': names + [name] * (name not in names)}, fh)
    os.utime(marker, None)
def verify_signed(limit, noun, digest=None):
    signature, signed, content = sys.stdin.buffer.read(limit).partition(b'-----END SSH SIGNATURE-----\\n')
    if not signed: signature, content = b'', signature
    if digest is not None and hashlib.sha256(content).hexdigest() != digest:
        sys.exit('mainworks-host-shim refuses the update: its content does not match ' + digest)
    if not signed: sys.exit('mainworks-host-shim refuses the ' + noun + ': no key this host was prepared with signed it')
    own = os.environ['MAINWORKS_SHIM']
    extra_signers = os.path.join(base_home, '.mainworks', 'helper-signers')
    signer_lines = []
    for candidate in (os.environ.get('MAINWORKS_SIGNERS'), '/etc/ssh/mainworks_helper_signers', extra_signers, own + '.signers'):
        with contextlib.suppress(OSError): signer_lines += open(candidate).read().splitlines() if candidate and os.path.isfile(candidate) else []
    signer_lines = list(dict.fromkeys(line.strip() for line in signer_lines if line.strip()))
    if not signer_lines: sys.exit('this helper has no trusted signer: run mainworks host add USER@HOST once')
    with tempfile.NamedTemporaryFile('w') as combined, tempfile.NamedTemporaryFile() as sig_file:
        combined.write('\\n'.join(signer_lines) + '\\n'); combined.flush()
        sig_file.write(signature + signed); sig_file.flush()
        verified = subprocess.run(['ssh-keygen', '-Y', 'verify', '-f', combined.name, '-I', 'mainworks-helper', '-n', 'mainworks-helper', '-s', sig_file.name],
                                  input=content, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if verified.returncode != 0 or b'Good "mainworks-helper" signature' not in verified.stdout:
        sys.exit('mainworks-host-shim refuses the ' + noun + ': no key this host was prepared with signed it')
    return content, signer_lines, own, extra_signers
def update_authorized_keys(key_text, mode):
    found = re.fullmatch(r'(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})( [A-Za-z0-9@._+-]{1,100})?\\n?', key_text)
    if not found: sys.exit('mainworks-host-shim refuses: not one ssh-ed25519 public key line')
    key, keys = found.group(1), os.path.join(base_home, '.ssh', 'authorized_keys')
    lines = open(keys).read().splitlines() if os.path.exists(keys) else []
    holds = lambda line: (' ' + key + ' ') in (line + ' ')
    if any(holds(line) and ' --home ' not in line for line in lines):
        if mode == 'share': sys.exit("mainworks-host-shim refuses: that key is this host's own")
        if mode == 'share-key': return
    # Only a shared line goes: the host's own lines stay whatever key is named.
    lines = [line for line in lines if line and not (holds(line) and ' --home ' in line)]
    if mode != 'unshare':
        helper = re.match(r'mainworks-host-shim(?:-[0-9a-f]{64})?', os.path.basename(os.environ['MAINWORKS_SHIM'])).group(0)
        state = os.path.join(base_home, '.mainworks', 'installs', hashlib.sha256(key.encode()).hexdigest()[:12])
        os.makedirs(state, exist_ok=True)
        lines.append('restrict,command="' + helper + ' --home ' + state + '" ' + key + (found.group(2) or ''))
    atomic_write(keys, ''.join(line + '\\n' for line in lines), 0o600, 0o700)
def load_compose_config(run_dir, project_name, file_path):
    if not valid_rel_path(file_path): refuse()
    repo = os.path.realpath(os.path.join(run_dir, 'repo'))
    compose = os.path.realpath(os.path.join(repo, file_path))
    committed = subprocess.run(['git', '-C', repo, 'cat-file', 'blob', 'HEAD:' + file_path], capture_output=True)
    if not compose.startswith(repo + os.sep) or committed.returncode != 0 or not os.path.isfile(compose) or open(compose, 'rb').read() != committed.stdout:
        refuse()
    base = ['docker', 'compose', '-p', project_name, '--project-directory', os.path.dirname(compose), '--env-file', os.devnull, '-f', compose]
    if re.search(r'\\b(?:include|extends|label_file)\\b|\\\\[xuU]', open(compose, errors='replace').read()):
        sys.exit('mainworks-host-shim refuses: ' + file_path + ' includes or extends other files, or writes a character by an escape')
    try: config = json.loads(subprocess.run(base + ['config', '--format', 'json'], capture_output=True, text=True).stdout)
    except ValueError: sys.exit('mainworks-host-shim: docker compose cannot read ' + file_path)
    within = lambda path: isinstance(path, str) and (os.path.realpath(os.path.join(os.path.dirname(compose), path)) + os.sep).startswith(os.path.realpath(run_dir) + os.sep)
    problems = []
    for name, entry in (config.get('services') or {}).items():
        for volume in entry.get('volumes') or []:
            if volume.get('type') == 'bind' and not within(volume.get('source')): problems.append('binds ' + str(volume.get('source')) + ', outside the run directory')
            elif volume.get('type') not in ('bind', 'volume', 'tmpfs'): problems.append('service ' + name + ' mounts a ' + str(volume.get('type')) + ' volume')
        for env in entry.get('env_file') or []:
            if not within(env.get('path') if isinstance(env, dict) else env): problems.append('service ' + name + ' reads an env file outside the run directory')
        for key in ('build', 'privileged', 'cap_add', 'devices', 'device_cgroup_rules', 'use_api_socket', 'volumes_from', 'external_links', 'security_opt', 'post_start', 'pre_stop', 'provider', 'runtime', 'storage_opt', 'credential_spec'):
            if entry.get(key): problems.append('service ' + name + ' sets ' + key)
        for key in ('network_mode', 'pid', 'ipc', 'userns_mode', 'uts', 'cgroup'):
            if re.match('host|container:|service:', str(entry.get(key) or '')):
                problems.append('service ' + name + ' shares the ' + key + ' ' + entry[key])
    for kind, default in (('volumes', 'local'), ('networks', 'bridge')):
        for name, entry in (config.get(kind) or {}).items():
            if entry and (entry.get('external') or entry.get('driver_opts') or entry.get('driver', default) != default):
                problems.append(kind[:-1] + ' ' + name + ' is external or set by driver options')
    for kind in ('secrets', 'configs'):
        for name, entry in (config.get(kind) or {}).items():
            if entry and (entry.get('external') or entry.get('environment') or ('file' in entry and not within(entry['file']))):
                problems.append(kind[:-1] + ' ' + name + ' reads from outside the run directory')
    if problems: sys.exit('mainworks-host-shim refuses: ' + file_path + ' ' + '; '.join(problems))
    return base, config
if verb in ('receive-pack', 'prepare-run'):
    mirror = os.path.join(mirrors, args[0] + '.git')
    # GY-5261: a mirror that is missing or not a valid repository (an empty or half-written directory) is made anew.
    valid = lambda: quiet('git', '--git-dir=' + mirror, 'rev-parse', '--git-dir')
    if not valid():
        os.makedirs(mirrors, exist_ok=True)
        with open(mirror + '.lock', 'a') as init_lock:
            fcntl.flock(init_lock, fcntl.LOCK_EX)
            if not valid():
                shutil.rmtree(mirror, ignore_errors=True)
                subprocess.check_call(['git', 'init', '-q', '--bare', mirror])
    def has_commit(sha):
        return quiet('git', '--git-dir=' + mirror, 'cat-file', '-e', sha + '^{commit}')
if verb == 'receive-pack':
    subprocess.check_call(['git', '--git-dir=' + mirror, 'index-pack', '--stdin'], stdout=subprocess.DEVNULL)
    if not has_commit(args[1]): sys.exit('mainworks-host-shim: the pack does not hold ' + args[1])
    with open(mirror + '.lock', 'a') as ref_lock:
        fcntl.flock(ref_lock, fcntl.LOCK_EX)
        subprocess.check_call(['git', '--git-dir=' + mirror, 'update-ref', 'refs/mainworks/last', args[1]])
    quiet('git', '--git-dir=' + mirror, 'gc', '--auto', '-q')
elif verb == 'receive-image':
    if check_image_receive:
        run_dir = os.path.join(runs, args[0])
        if not os.path.isdir(run_dir): refuse()
        _, config = load_compose_config(run_dir, 'mainworks-check-' + args[0][6:].lower(), args[1])
        declared_images = {entry.get('image') for entry in (config.get('services') or {}).values() if isinstance(entry, dict) and isinstance(entry.get('image'), str)}
        if args[2] not in declared_images: refuse()
        target, expected_id, check_only = args[2], args[3], len(args) == 5
        record = lambda: record_check_image(expected_id, target)
    else:
        target, expected_id, check_only = args[0], (args[1] if len(args) >= 2 else None), len(args) == 3
        record = lambda: name_image(target)
    before = image_id(target)
    if shared and expected_id and before not in ('', expected_id): refuse()
    if check_only:
        if has_image(expected_id):
            if before != expected_id: subprocess.check_call(['docker', 'tag', expected_id, target], stdout=subprocess.DEVNULL)
            record()
            print('have')
        else: print('need-image')
        sys.exit(0)
    head, proc = sys.stdin.buffer.read(2), subprocess.Popen(['docker', 'load', '-q'], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
    dec = zlib.decompressobj(16 + zlib.MAX_WBITS) if head == b'\\x1f\\x8b' else None
    try:
        while head:
            data = dec.decompress(head) if dec else head
            if data: proc.stdin.write(data)
            head = sys.stdin.buffer.read(65536)
        if dec: proc.stdin.write(dec.flush())
    except (BrokenPipeError, zlib.error) as err:
        if isinstance(err, zlib.error): proc.kill(); proc.wait(); sys.exit('mainworks-host-shim: invalid compressed image stream')
    finally:
        with contextlib.suppress(OSError): proc.stdin.close()
    if proc.wait() != 0 or (dec and not dec.eof): sys.exit('mainworks-host-shim: image stream failed to load')
    if not has_image(expected_id or target): sys.exit('mainworks-host-shim: the image stream does not hold ' + target)
    if expected_id and image_id(target) != expected_id: subprocess.check_call(['docker', 'tag', expected_id, target], stdout=subprocess.DEVNULL)
    elif not expected_id and shared and before and image_id(target) != before:
        quiet('docker', 'tag', before, target)
        refuse()
    record()
    if not check_image_receive and not base_image_receive:
        owned = os.path.join(home, '.mainworks', 'images')
        os.makedirs(owned, exist_ok=True)
        open(os.path.join(owned, target.replace(':', '_')), 'w').close()
        # GY-3952, GY-4160: prune an older warm image of this family only when this install alone loaded it, no active run names it, and no run named it for an hour.
        family = target.rsplit('-', 1)[0] + '-'
        states = {os.path.realpath(s) for s in [os.path.join(home, '.mainworks'), os.path.join(base_home, '.mainworks')] + glob.glob(os.path.join(base_home, '.mainworks', 'installs', '*', '.mainworks'))}
        others = [os.path.join(s, 'images') for s in states if s != os.path.realpath(os.path.join(home, '.mainworks'))]
        active_run_images = {read_or_empty(img_file).strip() for s in states for img_file in glob.glob(os.path.join(s, 'runs', '*', 'image'))}
        for image in subprocess.run(['docker', 'images', 'mainworks-warm', '--format', '{{.Repository}}:{{.Tag}}'], capture_output=True, text=True).stdout.split():
            marker = image.replace(':', '_')
            if image == target or image in active_run_images or not image.startswith(family) or not os.path.exists(os.path.join(owned, marker)) or any(os.path.exists(os.path.join(store, marker)) for store in others):
                continue
            if time.time() - max(os.path.getmtime(p) for p in [os.path.join(owned, marker)] + [os.path.join(s, 'warm-named', marker) for s in states] if os.path.exists(p)) < 3600:
                continue
            if quiet('docker', 'image', 'rm', image): os.remove(os.path.join(owned, marker))
elif verb == 'prepare-run':
    if not has_commit(args[1]):
        last = subprocess.run(['git', '--git-dir=' + mirror, 'rev-parse', '-q', '--verify', 'refs/mainworks/last'], capture_output=True, text=True).stdout.strip()
        print('need-pack ' + (last or '-'))
        sys.exit(0)
    if not has_image(args[2]):
        print('need-image')
        sys.exit(0)
    name_image(args[2])
    os.makedirs(runs, exist_ok=True)
    # Run directories a killed trial left behind over a day ago go first.
    for name in os.listdir(runs):
        with contextlib.suppress(FileNotFoundError):
            if re.fullmatch(RUN, name) and time.time() - os.path.getmtime(os.path.join(runs, name)) > 86400: shutil.rmtree(os.path.join(runs, name), ignore_errors=True)
    run = tempfile.mkdtemp(prefix='trial-', dir=runs)
    checkout = os.path.join(run, 'repo')
    # Keep history, but copy objects: per-run permissions must never change the mirror.
    subprocess.check_call(['git', 'clone', '-q', '--local', '--no-hardlinks', '--no-checkout', mirror, checkout])
    subprocess.check_call(['git', '-C', checkout, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', args[1]])
    parts = args[2].split(':', 1)[1].split('-')
    if args[2].startswith('mainworks-warm:') and len(parts) > 1 and parts[1] != 'none' and not os.path.lexists(os.path.join(checkout, 'node_modules')):
        os.symlink('/home/node/deps/node_modules', os.path.join(checkout, 'node_modules'))
    with open(os.path.join(run, 'image'), 'w') as file: file.write(args[2])
    # Container GID 0 maps to the host user's group under rootless Docker; UID 1000 can start Postgres without being root.
    for directory, dirs, files in os.walk(run):
        os.chmod(directory, os.stat(directory).st_mode | 0o2070)
        for name in files:
            path = os.path.join(directory, name)
            if not os.path.islink(path): os.chmod(path, os.stat(path).st_mode | 0o060)
    print('run ' + os.path.basename(run))
elif verb == 'update-shim':
    content, signer_lines, own, extra_signers = verify_signed(1 << 20, 'update', args[0])
    # GY-4243: a verified signed helper carrying a new signer adds it to gy-compute's helper-signers with no sudo.
    embedded = re.search(rb'^signer="((?:ssh|ecdsa|sk)-[A-Za-z0-9@._-]+ [A-Za-z0-9+/=]+)"$', content, re.M)
    new_line = embedded and 'mainworks-helper namespaces="mainworks-helper" ' + embedded.group(1).decode('ascii')
    existing_extra = open(extra_signers).read().splitlines() if new_line and new_line not in signer_lines and os.path.isfile(extra_signers) else []
    if new_line and new_line not in signer_lines and new_line not in existing_extra:
        atomic_write(extra_signers, '\\n'.join([l for l in existing_extra if l.strip()] + [new_line]) + '\\n', 0o600)
    os.makedirs(os.path.dirname(own), exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=os.path.dirname(own), delete=False) as file: file.write(content)
    os.replace(file.name, own)
elif verb == 'share-key':
    content, _, _, _ = verify_signed(8192, 'key')
    try: key_text = content.decode('utf8')
    except UnicodeDecodeError: sys.exit('mainworks-host-shim refuses: not one ssh-ed25519 public key line')
    update_authorized_keys(key_text, 'share-key')
elif verb in ('share', 'unshare'): update_authorized_keys(sys.stdin.read(4096), verb)
elif verb == 'share-sessions':
    # GY-5502: mainworks host sessions sets this machine's shared Builder session total.
    import socket
    with shares_lock():
        data = json.load(open(SHARES_FILE)) if os.path.isfile(SHARES_FILE) else SHIPPED_SHARES.get(socket.gethostname().split('.')[0]) or {}
        data.setdefault('totals', {})['sessions'] = int(args[0])
        atomic_write(SHARES_FILE, json.dumps(data, indent=2) + '\\n')
elif verb == 'run-session':
    # Only the first line is the shim's: read unbuffered, so the login after it reaches the container's stdin and never a file here.
    line = b''
    while not line.endswith(b'\\n'):
        byte = os.read(0, 1)
        if not byte: break
        line += byte
    try: session = json.loads(line)
    except ValueError: refuse()
    if not isinstance(session, dict) or set(session) != {'argv', 'env', 'cwd', 'homes'}: refuse()
    argv, env, cwd, homes = session['argv'], session['env'], session['cwd'], session['homes']
    path = lambda value: isinstance(value, str) and re.fullmatch(r'/[A-Za-z0-9._/@+-]{1,400}', value) and '..' not in value.split('/')
    if not (isinstance(argv, list) and 0 < len(argv) <= 5000 and all(isinstance(word, str) and '\\0' not in word for word in argv)) or not path(cwd) \\
            or not (isinstance(homes, list) and len(homes) <= 20 and all(path(home) for home in homes)) \\
            or not (isinstance(env, dict) and len(env) <= 200 and all(re.fullmatch(r'[A-Z_][A-Z0-9_]{0,99}', key) and isinstance(value, str) and not set('\\0\\n') & set(value) for key, value in env.items())):
        refuse()
    run = os.path.join(runs, args[0])
    if not os.path.isdir(run): sys.exit('mainworks-host-shim: no run ' + args[0])
    held_share = acquire_shares(('sessions',), wait=False)
    if held_share is False:
        print('mainworks-host-shim: no session slot is free on this host', file=sys.stderr, flush=True)
        sys.exit(${noSessionSlotExit})
    name = 'mainworks-session-' + args[0][len('trial-'):]
    create = ['docker', 'create', '-i', '--init', '--name', name, '--user', '1000:0', '--workdir', cwd, '--log-driver', 'none', '--memory', '%dm' % max(1024, mem_total_mb() // 2),
              '--cpu-shares', '${trialCpuShares}', '--pids-limit', '4096', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--security-opt', 'seccomp=unconfined', '--tmpfs', '/tmp:mode=1777']
    if has_apparmor(): create += ['--security-opt', 'apparmor=' + trial_apparmor()]
    create += [word for h in homes for word in ('--tmpfs', h + ':uid=1000,gid=0,mode=0700')] + ['--mount', 'type=bind,src=' + os.path.join(run, 'repo') + ',dst=' + cwd]
    create += [word for key, value in sorted(env.items()) for word in ('--env', key + '=' + value)]
    create += ['--entrypoint', '/usr/bin/timeout', require_run_image(run), '--kill-after=10', '${sessionHours}h', 'ionice', '-c', '3', 'nice', '-n', '${sessionNice}'] + argv
    if not quiet(*create):
        release_shares(held_share)
        sys.exit('mainworks-host-shim: the session container could not be created')
    # A guardian outside this process tree removes the container once the shim is gone.
    reader, writer = os.pipe()
    if os.fork() == 0:
        os.close(writer)
        os.setsid()
        if os.fork() == 0:
            os.chdir('/')
            devnull = os.open(os.devnull, os.O_RDWR)
            for fd in (0, 1, 2): os.dup2(devnull, fd)
            os.read(reader, 1)
            quiet('docker', 'rm', '-f', name)
        os._exit(0)
    os.close(reader)
    os.wait()
    proc, yielded = [None], [False]
    def on_term(number, frame):
        yielded[0] = True
        if proc[0] is not None and proc[0].poll() is None: proc[0].terminate()
    signal.signal(signal.SIGTERM, on_term)
    try:
        proc[0] = subprocess.Popen(['docker', 'start', '-a', '-i', name])
        code = proc[0].wait()
    finally:
        quiet('docker', 'rm', '-f', name)
        release_shares(held_share)
    if yielded[0] and held_share and held_share['borrowed']: yield_borrowed(143)
    sys.exit(code)
else:
    run = os.path.join(runs, args[0])
    project = 'mainworks-check-' + args[0][6:].lower()
    if verb in ('run-shard', 'run-e2e', 'run-check'):
        try: request = json.load(sys.stdin)
        except ValueError: refuse()
        needs, may = {'file', 'services', 'argv', 'cpus', 'deadline'}, {'hotCelsius'}
        if verb in ('run-shard', 'run-e2e'):
            needs, may = {'files', 'argv', 'cpus', 'deadline'}, {'nonce', 'hotCelsius'}
        if not isinstance(request, dict) or not needs <= set(request) <= needs | may: refuse()
        argv, cpus, deadline = request['argv'], request['cpus'], request['deadline']
        strings = lambda values, forbidden: isinstance(values, list) and 0 < len(values) <= 5000 and all(isinstance(value, str) and not set(forbidden) & set(value) for value in values)
        nonce = request.get('nonce') if verb in ('run-shard', 'run-e2e') else None
        hot_celsius = request.get('hotCelsius')
        if not strings(argv, '\\0') or type(cpus) is not int or type(deadline) is not int or (nonce is not None and not (isinstance(nonce, str) and re.fullmatch(r'[0-9a-f]{16,128}', nonce))) or (hot_celsius is not None and not (type(hot_celsius) is int and 40 <= hot_celsius <= 120)):
            refuse()
    if not os.path.isdir(run): sys.exit('mainworks-host-shim: no run ' + args[0])
    if verb in ('run-shard', 'run-e2e', 'run-check'): name_image(open(os.path.join(run, 'image')).read().strip())
    def launch(network, command, variables={}, held_share=None, hot_override=None, extra_mounts=(), **options):
        run_image = require_run_image(run)
        cores = len(os.sched_getaffinity(0))
        cap = held_share['totals']['containers'] if held_share else max(2, max(${minimumTrialContainers}, cores // 2))
        # GY-4929: an e2e container (a trial's e2e and browser steps, and its networked steps) weighs e2eCpuShares beside every shard's trialCpuShares, and is never capped under 4 CPUs.
        load_spec = {'slots': os.path.join(base_home, '.gy', 'trial-slots'), 'cap': cap, 'order': ${trialStartOrder.merge}, 'hotCelsius': ${trialHotCelsius}, **({'cpuShares': ${e2eCpuShares}} if verb == 'run-e2e' else {}),
                     'floorBytes': float(os.environ.get('MAINWORKS_HOST_FLOOR_GB', ${defaultDiskFloorGb})) * 1e9, 'hwmon': '/sys/class/hwmon', 'pressureBoundSeconds': ${trialPressureBoundSeconds}}
        if hot_override is not None: load_spec['hotCelsiusOverride'] = hot_override
        scratch = tempfile.mkdtemp(prefix='var-tmp-', dir=run); os.chmod(scratch, 0o1777)
        spec = {'image': run_image, 'mounts': [[run, run, False], [scratch, '/var/tmp', False], *extra_mounts], 'network': network,
                'deadline': min(deadline, int(time.time() * 1000) + 3 * 3600 * 1000), 'docker': os.environ['DOCKER_HOST'], 'user': '1000:0', 'dockerHung': DOCKER_HUNG, 'dockerSeconds': DOCKER_SECONDS,
                'limits': {'cpus': max(min(4, cores) if verb == 'run-e2e' else 1, min(cpus, cores)), 'pids': 4096},
                'apparmor': trial_apparmor() if has_apparmor() else None, 'load': load_spec}
        prelude = ('umask 0002; warm="\${MAINWORKS_WARM_DIR:-/warm}"; if [ ! -e node_modules ] && [ -d /deps/node_modules ]; then ln -sfn /deps/node_modules node_modules; fi; '
            'if [ -d "$warm/compile-cache" ] && [ -z "\${NODE_COMPILE_CACHE:-}" ]; then export NODE_COMPILE_CACHE="$warm/compile-cache"; fi; '
            'if [ -f "$warm/commit" ] && [ -f "$warm/dist/cli.mjs" ]; then   mkdir -p dist; exec 9>dist/.warm-lock; flock 9;   if [ ! -f dist/.warm-done ]; then '
            '    if git diff --quiet "$(cat "$warm/commit")" HEAD -- src bin/built-entry.mjs package.json 2>/dev/null; then '
            '      for f in "$warm"/dist/*.mjs; do [ -f "$f" ] || continue; ln -sf "$f" "dist/$(basename "$f")"; done; '
            '    elif [ -f bin/built-entry.mjs ]; then node bin/built-entry.mjs; fi;     : > dist/.warm-done;   fi; exec 9>&-; fi; exec "$@"')
        os.chdir(os.path.join(run, 'repo'))
        sys.stdout.flush()
        proc = subprocess.Popen([sys.executable, '-I', '-S', '-c', LAUNCHER, json.dumps(spec), '/bin/sh', '-c', prelude, 'sh'] + command, **options,
                                env={'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': '/tmp', 'CI': '1', **variables,
                                     'GIT_AUTHOR_NAME': 'Mainworks', 'GIT_AUTHOR_EMAIL': 'mainworks@localhost',
                                     'GIT_COMMITTER_NAME': 'Mainworks', 'GIT_COMMITTER_EMAIL': 'mainworks@localhost',
                                     'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'safe.directory', 'GIT_CONFIG_VALUE_0': os.getcwd()})
        yielded, prev = [False], signal.getsignal(signal.SIGTERM)
        def on_term(number, frame):
            yielded[0] = True
            if proc.poll() is None: proc.terminate()
        if held_share and held_share['borrowed']: signal.signal(signal.SIGTERM, on_term)
        try: code = proc.wait()
        finally: signal.signal(signal.SIGTERM, prev)
        if yielded[0] and held_share and held_share['borrowed']:
            release_shares(held_share)
            yield_borrowed(75)
        return code
    if verb == 'clean':
        if os.path.exists(os.path.join(run, 'compose-project')): compose_down('docker', 'compose', '-p', project)
        shutil.rmtree(run, ignore_errors=True)
        # GY-3825: remove received check images unused by any run for 7 days.
        if os.path.isdir(check_images):
            cutoff = time.time() - 7 * 86400
            for entry in os.listdir(check_images):
                marker = os.path.join(check_images, entry)
                try:
                    if os.path.getmtime(marker) >= cutoff: continue
                    record = json.load(open(marker))
                except (OSError, ValueError): continue
                rec_id, tags = record.get('id'), record.get('names') or []
                if any(re.fullmatch(BASE_IMAGE, tag) or re.fullmatch(IMAGE, tag) for tag in tags): continue
                removed = all([not (rec_id and image_id(tag) == rec_id) or quiet('docker', 'image', 'rm', tag) for tag in tags])
                if rec_id and has_image(rec_id) and not quiet('docker', 'image', 'rm', rec_id): removed = False
                if removed: _drop(marker)
    elif verb == 'fetch-records': sys.stdout.write(read_or_empty(os.path.join(run, 'tests-' + args[1] + '.jsonl')))
    elif verb in ('run-shard', 'run-e2e'):
        if not strings(request['files'], '\\0\\n'): refuse()
        listed, records = os.path.join(run, 'tests-' + args[1] + '.txt'), os.path.join(run, 'tests-' + args[1] + '.jsonl')
        with open(listed, 'w') as file: file.write('\\n'.join(request['files']) + '\\n')
        # The container-local /mnt stays visible when confinement masks /tmp and /var/tmp.
        held_share, shard_root = acquire_shares(('shards', 'containers')), None
        try:
            shard_root = tempfile.mkdtemp(prefix='g-', dir=run) if verb == 'run-e2e' else None
            if shard_root: os.chmod(shard_root, 0o2770)
            code = launch('bridge' if verb == 'run-e2e' else 'none', [{'{list}': listed, '{records}': records}.get(word, word) for word in argv], {'MAINWORKS_E2E_ROOT': '/mnt'} if shard_root else {}, held_share=held_share, hot_override=hot_celsius, extra_mounts=[[shard_root, "/mnt", False]] if shard_root else ())
        finally:
            if shard_root: shutil.rmtree(shard_root, ignore_errors=True)
            release_shares(held_share)
        if nonce is not None: print('\\nmainworks-verdict:' + nonce + ' ' + json.dumps({'status': code, 'records': read_or_empty(records)}), flush=True)
        sys.exit(code)
    else:
        file, services = request['file'], request['services']
        if not valid_rel_path(file) or not isinstance(services, list) or not 0 < len(services) <= 8 \\
                or not all(isinstance(entry, dict) and set(entry) == {'service', 'port'} and isinstance(entry['service'], str) and re.fullmatch(NAME, entry['service']) and type(entry['port']) is int for entry in services):
            refuse()
        base, config = load_compose_config(run, project, file)
        names, steps, svc_map = [entry['service'] for entry in services], [], config.get('services') or {}
        needed, queue = [], list(names)
        while queue:
            svc = queue.pop(0)
            if svc in needed or svc not in svc_map: continue
            needed.append(svc)
            deps = svc_map[svc].get('depends_on') or []
            queue.extend(deps.keys() if isinstance(deps, dict) else deps)
        for svc in needed:
            img = (svc_map.get(svc) or {}).get('image')
            if isinstance(img, str):
                cur_id = image_id(img)
                if cur_id and os.path.isfile(os.path.join(check_images, cur_id.replace(':', '_') + '.json')): record_check_image(cur_id, img)
        held_share = None
        def stop(number, frame):
            if number == signal.SIGTERM and held_share and held_share['borrowed']: yield_borrowed(75)
            raise SystemExit(128 + number)
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGHUP, stop)
        open(os.path.join(run, 'compose-project'), 'w').close()
        held_share = acquire_shares(('shards', 'containers'))
        try:
            at = time.time()
            up = subprocess.run(base + ['up', '-d', '--quiet-pull'] + names, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            container = subprocess.run(base + ['ps', '-q', names[0]], capture_output=True, text=True).stdout.split() if up.returncode == 0 else []
            if not container:
                missing = next(((svc, svc_map[svc]['image']) for svc in needed if isinstance((svc_map.get(svc) or {}).get('image'), str) and not has_image(svc_map[svc]['image'])), None) if up.returncode != 0 and re.search(r'pull access denied|manifest unknown|not found|repository does not exist|unauthorized|no such image|failed to resolve', up.stdout, re.I) else None
                if missing:
                    print('service %s: image %s is neither local nor pullable' % missing)
                    status = 1
                else: sys.exit('mainworks-host-shim: the services did not start: ' + up.stdout[-500:])
            else:
                steps.append('services %d' % ((time.time() - at) * 1000))
                variables = {'MAINWORKS_SERVICE_' + re.sub('[^A-Z0-9]', '_', e['service'].upper()) + k: v for e in services for k, v in (('_HOST', e['service']), ('_PORT', str(e['port'])))}
                at = time.time()
                status = launch('container:' + container[0], argv, variables, held_share=held_share, hot_override=hot_celsius, stderr=subprocess.STDOUT)
                steps.append('command %d' % ((time.time() - at) * 1000))
        finally:
            at = time.time()
            if compose_down(*base): os.remove(os.path.join(run, 'compose-project'))
            release_shares(held_share)
            steps.append('teardown %d' % ((time.time() - at) * 1000))
        print('\\n' + '\\n'.join('mainworks-check ' + step for step in steps) + '\\nmainworks-check exit %d' % status)
MAINWORKS_VERBS
)" "$@"
}
case "$SSH_ORIGINAL_COMMAND" in
  probe)
    echo "shim ${shimDigestSlot}"
    echo "verbs ${hostShimVerbs.join(' ')}"
    [ -n "$MAINWORKS_SIGNERS" ] || echo "migrated 1"
    echo "user $(id -u) $(id -Gn)"
${hostProbeScript.split('\n').map(line => `    ${line}`).join('\n')}
    echo "compose $(timeout 4 docker compose version --short 2>/dev/null)"
    case "$(id -un)@$(uname -n | cut -d. -f1)" in gy-compute@${Object.keys(shippedShares).join('|gy-compute@')}) run_verbs "$@" ;; esac
    [ ! -f "$HOME/.mainworks/shares.json" ] || run_verbs "$@"
    ;;
  receive-pack\\ *|receive-image\\ *|prepare-run\\ *|run-shard\\ *|run-e2e\\ *|run-check\\ *|fetch-records\\ *|clean\\ *|run-session\\ *|update-shim\\ *|share-sessions\\ *|share|unshare|share-key)
    run_verbs "$@" ;;
  *) refuse ;;
esac
`;
/** GY-3476: this release's shim, named by the digest its probe prints; GY-3517: a host on another digest stays ready while it speaks every trial verb. */
export const hostShimDigest = createHash('sha256').update(shimTemplate).digest('hex');
/** GY-3891, GY-3896: this release's shim carrying the coordinator's signing key, which a copy run without /etc/ssh/mainworks_helper_signers stores beside itself. */
export const hostShimScriptWithSigner = (signer: string) =>
  shimTemplate.replace(shimDigestSlot, hostShimDigest).replace(shimSignerSlot, JSON.stringify(signer));
export const hostShimScript = hostShimScriptWithSigner('');
