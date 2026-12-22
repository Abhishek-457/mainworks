/** Run after the mounts are established, before any agent code. Linux Landlock ABI 9
 * mediates pathname socket resolution, including sockets published after launch;
 * ABI 6's IPC scope also denies connections to host abstract sockets. Mounts alone
 * cannot enforce either boundary. Python's isolated mode avoids host startup hooks.
 */
const restrictSockets = String.raw`
import ctypes, json, os, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
def checked(result):
    if result < 0:
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
    return result
class Ruleset(ctypes.Structure):
    _fields_ = [('fs', ctypes.c_uint64), ('net', ctypes.c_uint64), ('scoped', ctypes.c_uint64)]
try:
    if checked(libc.syscall(444, 0, 0, 1)) < 9:
        raise RuntimeError('Linux Landlock ABI 9 or newer is required')
    resolve_unix = 1 << 16
    # REFER is denied even when omitted from handled_access_fs. Handle it here
    # so this socket domain does not veto moves inside the writable mounts.
    refer = 1 << 13
    rules = Ruleset(resolve_unix | refer, 0, 1)
    rules_fd = checked(libc.syscall(444, ctypes.byref(rules), ctypes.sizeof(rules), 0))
    writable, keyring_sockets = json.loads(sys.argv[1])
    for path, access in [(path, resolve_unix | refer) for path in writable] + [(path, resolve_unix) for path in keyring_sockets]:
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        try:
            rule = ctypes.create_string_buffer(struct.pack('=Qi', access, fd))
            checked(libc.syscall(445, rules_fd, 1, ctypes.byref(rule), 0))
        finally:
            os.close(fd)
    checked(libc.prctl(38, 1, 0, 0, 0))
    checked(libc.syscall(446, rules_fd, 0))
    os.close(rules_fd)
except Exception as error:
    sys.exit('Mainworks socket confinement failed; no command started: ' + str(error))
command = sys.argv[2:]
if command[0] == '--':
    command = command[1:]
try:
    os.execvp(command[0], command)
except OSError as error:
    sys.exit('Mainworks confinement: execvp ' + command[0] + ': ' + error.strerror)
`;

export function socketConfinementWords(writable: readonly string[], keyringSockets: readonly string[] = []): string[] {
  return ['/usr/bin/python3', '-I', '-S', '-c', restrictSockets,
    JSON.stringify([[...new Set(['/tmp', '/var/tmp', ...writable])], [...new Set(keyringSockets)]]), '--'];
}

/** The confinement's own stderr line when it could not start the runtime binary (GY-5260): a launch failure of that runtime on this host, never the item's. */
export const confinedExecFailure = (stderr: string) => /^Mainworks confinement: execvp [^\n]+$/m.exec(stderr)?.[0] ?? null;
