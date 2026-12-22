#!/bin/bash
set -eu
export HOME=$(mktemp -d)
trap 'rm -rf "$HOME"' EXIT
export MW_REVISION=$(printf %040d 1) MW_ENVIRONMENT=live MW_PROOFS='["dashboard-http"]'
export MW_OBSERVED_REVISION="$HOME/observed" MW_EVIDENCE="$HOME/proof"
curl() {
    while [[ $1 != -o ]]; do shift; done
    case ${!#} in
        */api/version) echo "{\"revision\":\"$MW_REVISION\"}" > "$2"; echo 200;;
        */api/state) echo '{"paused":false,"work":[],"events":[]}' > "$2"; echo "$status";;
        */factory) echo '<title>Mainworks · Factory</title>' > "$2"; echo 200;;
    esac
}
export -f curl
status=0
status=503 scripts/dashboard-producer a b c http://fixture || status=$?
test "$status" = 75
test ! -e "$MW_EVIDENCE"
status=200 scripts/dashboard-producer a b c http://fixture
test -s "$MW_EVIDENCE"
bwrap() { return "$sandbox"; }
export -f bwrap
# The trial mounts a fresh /run without a login session.
mkdir -p -m 700 "/run/user/$(id -u)"
export MW_ENVIRONMENT=candidate MW_SCENARIO_TREE=/fixture
for sandbox in 1 42; do
    status=0
    sandbox=$sandbox scripts/dashboard-producer a b c http://fixture || status=$?
    if [[ $sandbox == 1 ]]; then test "$status" = 75; else test "$status" = 1; fi
done

# Exercise the actual sandbox build command in each checkout layout. Stop
# at the compiler so this test needs neither user namespaces nor a server.
producer=$PWD/scripts/dashboard-producer
bwrap() {
    while [[ $1 != -- ]]; do shift; done
    shift
    "$@"
}
go() {
    printf '%s %s\n' "$PWD" "$*" >&3
    exit 75
}
curl() { return 1; }
export -f bwrap go curl
for layout in standalone combined; do
    checkout=$HOME/$layout
    module=$checkout
    if [[ $layout == combined ]]; then module=$checkout/v3; fi
    mkdir -p "$module"
    touch "$module/go.mod"
    status=0
    (cd "$checkout" && "$producer" --observe "$MW_REVISION") 3>"$HOME/build" || status=$?
    test "$status" = 75
    test "$(cat "$HOME/build")" = "$module build -mod=readonly -buildvcs=true -o /tmp/mw ./cmd/mw"
done
