// Concern: GY-4884 — a build machine whose Docker hangs costs one detection: the helper's Docker calls end on a timeout, and its probe says so.

/** The probe's Docker line: 'docker-hung' when `docker info` does not answer in time, or when a helper call timed out (the mark file) and a deeper check still does not answer; an answering probe clears the mark. GY-3697: without Docker, one line says whether its user unit is enabled and active. */
export const dockerProbeLine = 'timeout 5 docker info --format "{{.ID}}" >/dev/null 2>&1; _d=$?; _h="$HOME/.mainworks/docker-hung"; '
  + 'if [ $_d = 124 ] || { [ $_d = 0 ] && [ -f "$_h" ] && ! { timeout 4 docker ps -aq && timeout 4 docker images -q; } >/dev/null 2>&1; }; then echo docker-hung; echo mainworks-no-docker; exit 0; fi; rm -f "$_h"; '
  + '[ $_d = 0 ] || { echo "docker-unit $(systemctl --user is-enabled docker.service 2>/dev/null) $(systemctl --user is-active docker.service 2>/dev/null)"; echo mainworks-no-docker; exit 0; }';
/** GY-4884: Python for the build-machine helper and its launcher: every Docker call runs under `timeout` (a session's `start` past its
 * 8 h cap, `load` and `compose up` 30 min, the rest `seconds`); one that times out (124, or 137 when killed after its grace; never a container's own 137 from `start`) leaves `marker`, so the probe says Docker is not answering. */
export const timedDocker = String.raw`
def time_docker(marker, seconds):
    class TimedDocker(subprocess.Popen):
        def __init__(self, args, *rest, **options):
            self.hung_marker, self.hung_codes = None, (124, 137)
            if isinstance(args, (list, tuple)) and args[:1] in (['docker'], ('docker',)):
                args = list(args)
                words = args[3:] if args[1:2] == ['--host'] else args[1:]
                limit = 32400 if words[:1] == ['start'] else 1800 if words[:1] == ['load'] or (words[:1] == ['compose'] and 'up' in words) else seconds
                args, self.hung_marker = ['timeout', '--foreground', '-k', '10', str(limit)] + args, marker
                if words[:1] == ['start']: self.hung_codes = (124,)
            super().__init__(args, *rest, **options)
        def wait(self, timeout=None):
            code = super().wait(timeout)
            if code in self.hung_codes and self.hung_marker:
                try:
                    os.makedirs(os.path.dirname(self.hung_marker), exist_ok=True)
                    open(self.hung_marker, 'a').close()
                except OSError: pass
            return code
    subprocess.Popen = TimedDocker
`;
/** The helper's own guards: its Docker calls are timed (MAINWORKS_DOCKER_SECONDS, default 300), and when the sshd session that started it ends (the reader of stdout closes) it ends that session's process group: itself and everything it started. */
export const helperGuards = String.raw`${timedDocker}
DOCKER_HUNG, DOCKER_SECONDS = os.path.join(os.path.expanduser('~'), '.mainworks', 'docker-hung'), int(os.environ.get('MAINWORKS_DOCKER_SECONDS') or 300)
time_docker(DOCKER_HUNG, DOCKER_SECONDS)
def end_with_session():
    poller = select.poll()
    poller.register(1, 0)
    if any(events & (select.POLLERR | select.POLLHUP) for _, events in poller.poll()): os.killpg(0, signal.SIGTERM)
if 'SSH_CONNECTION' in os.environ and os.getpgrp() == os.getsid(0): threading.Thread(target=end_with_session, daemon=True).start()
`;
