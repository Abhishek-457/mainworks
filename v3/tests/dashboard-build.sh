#!/bin/bash
# Offline Linux test. Supply a clean checkout, Go, modules and optional seed.
set -euo pipefail
[[ $# == 3 || $# == 4 ]]
build=$(realpath "$(dirname "$0")/../scripts/dashboard-build")
tree=$(realpath "$1")
go=$(realpath "$2")
modules=$(realpath "$3")
rev=$(git -C "$tree" rev-parse HEAD)
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir "$root/seed"
if [[ $# == 4 ]]; then cp -R "$4/." "$root/seed"; fi
artifact() {
    "$build" "$root/cache" "$tree" "$1" "$go" "$modules" "$root/seed"
}

# Separate invocations model the three trusted host adapters. Each sandbox
# gets only the selected executable, with a new writable scratch filesystem.
for stage in test validation preview; do
    start=$(date +%s%N)
    file=$(artifact "$rev" 2>"$root/$stage.log") || { cat "$root/$stage.log" >&2; exit 1; }
    echo "$stage $(( ($(date +%s%N)-start)/1000000 )) ms"
    if [[ $stage == test ]]; then
        first=$file
        grep -Fx "dashboard build miss $rev" "$root/$stage.log"
    else
        [[ $file == "$first" ]]
        grep -Fx "dashboard build hit $rev" "$root/$stage.log"
    fi
    env -i /usr/bin/bwrap --unshare-all --unshare-user --disable-userns --die-with-parent --new-session \
        --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
        --ro-bind "$file" /dashboard-mw --ro-bind "$go" /go --proc /proc --dev /dev --tmpfs /tmp --remount-ro / \
        --setenv PATH /go/bin:/usr/bin:/bin --setenv HOME /tmp --chdir /tmp \
        -- /bin/bash -ec '
            test ! -e /tmp/previous && touch /tmp/previous
            test ! -e "$1"
            test -x /dashboard-mw && test ! -w /dashboard-mw
            go version -m /dashboard-mw | grep -F "vcs.revision=$2"
        ' verify "$root/cache" "$rev"
done
if artifact "$(printf %040d 0)"; then exit 1; fi
# A damaged binary cannot count as a hit.
chmod u+w "$first"
printf corrupt >"$first"
artifact "$rev" 2>"$root/repair.log" >/dev/null
grep -Fx "dashboard build miss $rev" "$root/repair.log"
(cd "$(dirname "$first")" && sha256sum -c digest)
# Even the operator seed is part of the build contract.
touch "$root/seed/changed"
[[ $(artifact "$rev") != "$first" ]]
