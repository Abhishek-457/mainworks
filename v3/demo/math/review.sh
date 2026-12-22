set -eu
git diff --check "$MW_BASE" HEAD
git diff --name-only "$MW_BASE" HEAD | while read -r f; do
 case "$f" in
 src/integer.mjs|src/solver.mjs|src/arithmetic.mjs|src/isolate.mjs|src/square-free.mjs|public/app.mjs|tests/*.test.mjs) ;;
 *) echo "Unexpected change $f"; exit 1 ;;
 esac
done
for module in arithmetic square-free isolate solver; do test -s src/$module.mjs; done
if grep -nE 'child_process|sympy|Math\.roots|mathjs|nerdamer|algebrite' src/*.mjs; then exit 1; fi
echo 'Module and scope checks passed'
