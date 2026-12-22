# Pi relay · keep active sessions through temporary provider rate limits

On Dec 20 near 14:22 PST the trusted account alias `pi-a` had 98 of 574 model requests throttled
in ten minutes, including request #6089 during rework. The native relay's
`subscriptions/native.py` `Completion.do_POST` discarded `Retry-After` and answered
`Provider unavailable` on every HTTP 429, so healthy sessions were torn down and rework lost its
progress. The same pattern recurred at 15:31 PST (#6012, #6101) and on Dec 20 17:38:50 PST
(#6085, a builder that lost its session after 44 successful model calls and four 429s).

[`scripts/pi-relay`](../scripts/pi-relay) is the reusable V3 integration that fixes this. It is a
trusted standalone Python streaming relay, faithful to the native contract:
`http.server.BaseHTTPRequestHandler` on `POST /v1/chat/completions` forwarding through
`http.client.HTTPSConnection('api.z.ai', timeout=300)` to
`POST /api/coding/paas/v4/chat/completions`.

## Behaviour

- **Honour the provider.** A valid `Retry-After` (delta-seconds or HTTP date, in any header
  letter case) is waited in full and never shortened, capped or split. Without a valid one, a
  bounded jittered exponential backoff runs, capped by `PI_RELAY_MAX_DELAY_MS`. When a valid
  `Retry-After` exceeds the request's remaining allowance (`PI_RELAY_MAX_WAIT_MS`), the relay
  stops without replaying the request and keeps the full shared cooldown.
- **Coordinate concurrent sessions per account.** All sessions of one account alias share a state
  directory, so relay processes on the same host coordinate across processes: once one session
  learns a throttle end — from a valid `Retry-After` or from the bounded fallback after a
  headerless 429 — the others wait before spending another paid request into the limit. The
  shared window is re-read after every wait, so a window another relay extends during a wait is
  still honoured before anything is forwarded. Locks are advisory `O_EXCL` files held only across
  one small read or write — never across a wait — and break after a bounded stale age, so a
  killed relay never wedges the account. Independent aliases keep independent state and never
  wait on each other.
- **Preserve session progress.** The session's HTTP request is held open while the relay waits,
  so an in-flight session keeps its context. The relay never restarts or replays a session.
- **Never replay ambiguity or duplicate paid work.** Only the unambiguous 429 — a refusal before
  any provider work — is forwarded again. A transport failure after the request was sent answers
  a typed `502 relay_upstream_unreachable`; no stream is replayed and no client retry is
  multiplied. Every other status passes through exactly once, headers and body untouched, and an
  SSE chat-completion stream is forwarded incrementally as it is produced.
- **Exhaustion is a typed infrastructure retry.** When the budget runs out the relay answers
  `503` with `{"error": "infrastructure_retry", "retryable": true, ...}` and a `Retry-After`
  header for the remaining shared cooldown. The caller retries the whole step later; nothing
  blames the candidate and no partial result is accepted.
- **Safe observability.** `GET /_relay/status` and the log lines record per-alias counts
  (requests, throttled 429s, waits, forwards, exhausted, cancelled) and delays in milliseconds.
  Prompts, bodies, keys and endpoints are never logged.

## Installation

On the trusted control host, from this checkout:

```sh
# 1. Choose a state directory only the operator and the relay can write.
sudo mkdir -p /var/lib/mainworks/pi-relay && sudo chmod 0700 /var/lib/mainworks/pi-relay

# 2. Run the relay (stdlib only, no extra packages).
PI_RELAY_STATE_DIR=/var/lib/mainworks/pi-relay \
PI_RELAY_LISTEN=127.0.0.1:18762 \
  python3 scripts/pi-relay
```

Environment:

| Variable | Meaning | Default |
| --- | --- | --- |
| `PI_RELAY_LISTEN` | `host:port` to bind | `127.0.0.1:18762` |
| `PI_RELAY_STATE_DIR` | shared throttle-state directory | `/var/lib/mainworks/pi-relay` |
| `PI_RELAY_UPSTREAM` | provider API host, or `host:port` | `api.z.ai` |
| `PI_RELAY_INSECURE` | set to `1` to forward over plain HTTP (offline checks only) | unset |
| `PI_RELAY_MAX_WAIT_MS` | whole-request throttle budget | `120000` |
| `PI_RELAY_MAX_DELAY_MS` | cap for the jittered fallback backoff | `30000` |

Run it under your service supervisor (systemd unit, `herdr`, or `tmux`); it exits cleanly on
SIGINT and SIGTERM.

### Point sessions at it

Point the trusted launcher's provider base URL for the Pi sessions at the relay and give each
session its account alias, without changing any provider permission and with the key environment
flowing unchanged:

```sh
export ZAI_BASE_URL=http://127.0.0.1:18762      # the session's provider base URL rides the relay
export PI_RELAY_ALIAS=pi-a                       # the account alias the sessions coordinate under
```

The relay picks the alias up from the `X-Pi-Relay-Alias` header (or the `PI_RELAY_ALIAS`
environment passed through as `X-Pi-Relay-Alias` by the launcher). Sessions that do not set the
variables run exactly as before; the relay is opt-in per coordinator. Never put credentials in
the registry, the alias header or the state directory.

### Mounting it from a trusted native adapter

A trusted native relay such as `subscriptions/native.py`'s `Completion` class mounts the same
engine inside its own `do_POST` instead of answering `Provider unavailable` on a 429:

```python
import runpy
pi_relay = runpy.run_path("/srv/mainworks/scripts/pi-relay")
relay = pi_relay["Relay"]("/var/lib/mainworks/pi-relay")

def on_429(self, headers, cancel, attempts, started):
    retry_after = pi_relay["parse_retry_after"](headers.get("Retry-After"), relay.clock.now())
    if retry_after is None:
        # No valid header: share the bounded fallback window so concurrent sessions wait too.
        retry_after = pi_relay["backoff_delay"](attempts - 1, max_seconds=relay.max_delay_seconds)
    relay.book.mark(alias, relay.clock.now() + retry_after)   # share the FULL window
    # ride_out receives the ONE computed delay: shared window, logged delay and actual wait
    # are exactly that value — no second draw, no divergence.
    relay.ride_out(self, alias, retry_after, cancel, attempts, started)
```

`ride_out` never shortens a valid `Retry-After`; when the window exceeds the remaining
allowance it raises `RelayExhausted` (answer a typed `infrastructure_retry` 503) without
replaying anything. `wait_until` and `ride_out` take any handler: a `peer_gone` method is used
when present and skipped otherwise, and `cancel` may be `None`.

## Check it offline

From `v3/`:

```sh
python3 tests/pi-relay.py
```

The checks script a fake provider over loopback: a 429 then a success (including the full
`Retry-After` being waited and shared), lowercase and headerless 429s, a window beyond the
allowance stopped without replay, a valid window never shortened by the delay cap, a junk or
malformed header (`--5`, superscript digits) falling back safely to bounded jittered backoff with
exactly one RNG draw per 429, a sustained throttle exhausting into the typed infrastructure
retry, independent aliases, concurrent workers of one alias coordinating through a genuinely
separate relay process, concurrent shared-window extension during an active wait (both an
extension inside the budget that the forward then honours, and an extension beyond the budget
that stops typed with zero forwards while independent aliases continue), client cancellation
without a second upstream request, non-429 failures passing through exactly once, an ambiguous
transport failure answered typed and never replayed, a plain `BaseHTTPRequestHandler` adapter
mounting the engine, and the CLI entrypoint serving the contract and exiting cleanly on SIGTERM.
No live provider, credential, service or project file is touched.
