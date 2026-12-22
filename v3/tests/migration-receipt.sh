#!/bin/bash
# An internally consistent legacy verify report cannot override a wrong digest.
set -eu
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export DATABASE_URL=source MW_RESTORE_URL=restore MW_DATABASE_URL=archive MW_BIN=$d/mw
cat >"$d/legacy" <<'SH'
#!/bin/sh
case "$2" in
 backup|verify) printf '{"valid":true,"rows":{"work_items":1},"schema":1,"digest":"sha256:%064d"}\n' 1;;
 restore) touch "$MW_BIN.restore";;
esac
SH
cat >"$d/mw" <<'SH'
#!/bin/sh
case "$1 $2" in
 "archive check-empty"|"archive check-isolated") exit 0;;
 migrate*) printf '{"work_items":1,"schema":1,"omitted_tables":{},"digest":"sha256:%064d"}\n' 2;;
 *) touch "$MW_BIN.archive"; exit 1;;
esac
SH
chmod +x "$d/mw" "$d/legacy"
if scripts/migrate-legacy --from "$d/legacy" "$d/output" 2>"$d/error"; then exit 1; fi
grep -q 'Backup does not match source receipt' "$d/error"
test ! -e "$d/mw.restore"
test ! -e "$d/mw.archive"
