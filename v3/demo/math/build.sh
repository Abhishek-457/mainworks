set -eu
d=$(dirname "$0")
if [ -d "$HOME/previous" ] && [ -z "${MW_RESUMED:-}" ]; then cp -r "$HOME/previous"/{src,public,tests} .; fi
export CODEX_HOME=$(cat "$d/codex-home")
"$(cat "$d/codex-bin")" exec --ephemeral --sandbox workspace-write --skip-git-repo-check "You are the single Builder on a V3 pilot. $MW_TITLE. $MW_CRITERIA. Work only in the current disposable repo, follow CONTRACT.md exactly. Your assigned checkout is detached. V3 wrapper handles commit and completion instead of old Mainworks commands. Do not call any other agents, access external files or services, install packages or use a CAS. Implement and test fully, including CLI, HTTP and browser adapter. Keep frozen starter files except src/solver.mjs, public/app.mjs and new source modules and tests. Efficient primitive integer Sturm chains and exact dyadic evaluation may help. Prior findings: $MW_REASON" >"$d/agent-$MW_ID.log" 2>&1 || exit 75
npm run build
npm test
git add src public tests
git -c user.name=Builder -c user.email=builder@localhost commit -qm "Implement certified root isolation and browser interface"
