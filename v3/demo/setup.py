"""Create an independent pilot project at a new disposable path."""
from pathlib import Path
import json, shlex, subprocess, sys

root = Path(sys.argv[1]).resolve()
root.mkdir(mode=0o700)
source = Path(__file__).parent.resolve()
repo = root / "origin.git"
seed = root / "seed"
seed.mkdir()
def git(*args):
    subprocess.run(["git", "-C", seed, *args], check=True)

git("init", "-q", "-b", "main")
(seed / "README").write_text("Synthetic invoice demo\n")
git("add", "README")
git("-c", "user.email=demo@localhost", "-c", "user.name=Demo", "commit", "-qm", "Seed")
git("clone", "-q", "--bare", ".", repo)
quote = lambda path: shlex.quote(str(path))
current = quote(root / "current")
# The first submission misses the negative case. Rework repairs it.
config = dict(Repo=str(repo), Seconds=20,
    Builder=f'''test -z "$MW_DATABASE_URL"
if [ -z "$MW_RESUMED" ]; then
cp {quote(source/"invoice.py")} .
if test -d "$HOME/previous"; then
  sed -i '/def invoice(user, number):/a\\    if user != "Alice": return 403, b""' invoice.py
fi
fi
python3 -m py_compile invoice.py
git add invoice.py
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"''',
    TestRunner="""python3 -c 'from invoice import invoice; assert invoice("Alice","123")== (200,b"Invoice 123"); assert invoice("Alice","444")[0]==404'""",
    Review='test "$(git diff --name-only "$MW_BASE" HEAD)" = invoice.py && git diff --check "$MW_BASE" HEAD || exit 1',
    Validate=f'python3 -B < {quote(source/"check.py")}',
    Deploy=f'''d={quote(root)}
mkdir -p "$d/$MW_REVISION"
cp invoice.py "$d/$MW_REVISION/invoice.new"
mv "$d/$MW_REVISION/invoice.new" "$d/$MW_REVISION/invoice.py"
git rev-parse HEAD > "$d/$MW_REVISION/.revision"
ln -sfn "$MW_REVISION" "$d/current.next"
mv -Tf "$d/current.next" "$d/current"
cat "$d/current/.revision" > "$MW_OBSERVED_REVISION"''',
    Live=f'''cmp invoice.py {current}/invoice.py
cd {current}
python3 -B < {quote(source/"check.py")}
cat .revision > "$MW_OBSERVED_REVISION"''')
(root / "project.json").write_text(json.dumps(config, indent=2))
print(root / "project.json")
