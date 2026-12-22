set -euo pipefail
d=$(dirname "$0")/releases
mkdir -p "$d"
if ! test -d "$d/$MW_REVISION"; then
 stage=$(mktemp -d "$d"/stage.XXXXXX)
 git archive "$MW_REVISION" | tar -x -C "$stage"
 git rev-parse HEAD > "$stage/.revision"
 mv "$stage" "$d/$MW_REVISION"
fi
ln -sfn "$MW_REVISION" "$d/current.next"
mv -Tf "$d/current.next" "$d/current"
cat "$d/current/.revision" > "$MW_OBSERVED_REVISION"
