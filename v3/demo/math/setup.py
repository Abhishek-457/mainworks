"""Extract only the original benchmark and its validation dependencies."""
from pathlib import Path
import json, os, shlex, shutil, subprocess, sys

legacy, target, runtime = [Path(a).resolve() for a in sys.argv[1:]]
revision = "680607b5d5a145669cbd301f109f8e43f5e954bb"
target.mkdir(mode=0o700)

def run(*args, cwd=target):
    subprocess.run(args, cwd=cwd, check=True)

with subprocess.Popen(["git", "-C", legacy, "archive", revision, "bin", "src", "package.json", "benchmarks/hard-math"],stdout=subprocess.PIPE) as archive:
    subprocess.run(["tar","-x"],stdin=archive.stdout,cwd=target,check=True)
    if archive.wait():
        raise SystemExit("Failed to load the pinned commit")
(target/"node_modules").symlink_to(legacy/"node_modules")
run("uv","venv","venv")
run("uv","pip","install","--python","venv/bin/python","-r","benchmarks/hard-math/oracle/requirements.txt")
seed = target/"seed"
shutil.copytree(target/"benchmarks/hard-math/seed",seed)
run("git","init","-qb","main",cwd=seed)
run("git","add",".",cwd=seed)
run("git","-c","user.name=Pilot","-c","user.email=seed@localhost","commit","-qm","Frozen v1 seed",cwd=seed)
run("git","clone","-q","--bare","seed","repo.git")
for name in ["build.sh","verify.sh","review.sh","deploy.sh","validate.mts","probe.py"]:
    shutil.copy(Path(__file__).parent/name,target/name)
(target/"codex-home").write_text(str(Path(os.environ.get("CODEX_HOME","~/.codex")).expanduser().resolve()))
(target/"codex-bin").write_text(str(runtime))
d=shlex.quote(str(target))
validate=f'node --import {d}/node_modules/tsx/dist/loader.mjs {d}/validate.mts'
config=dict(Repo=str(target/"repo.git"),Seconds=1800,Builder=f'bash {d}/build.sh',TestRunner=f'bash {d}/verify.sh',Review=f'bash {d}/review.sh',Validate=validate,Deploy=f'bash {d}/deploy.sh',Live=f'cd {d}/releases/current && {validate} && cat .revision > "$MW_OBSERVED_REVISION"')
(target/"project.json").write_text(json.dumps(config,indent=2))
print(target/"project.json")
