"""Additional deterministic cases outside the original frozen score."""
from pathlib import Path
import subprocess,json,random,sys
d=Path(__file__).resolve().parent
rng=random.Random(20261213)
cases=[]
def add(cs,bits=64):
 cases.append(dict(coefficients=list(map(str,cs)),precisionBits=bits))
for i in range(30):
 add([rng.randint(-9,9) for _ in range(rng.randint(2,12))],rng.choice([1,8,32,64,96]))
for i in range(20):
 p=[1]
 for j in range(4):
  n=rng.randint(-3,3)
  for repeat in range(rng.randint(1,3)):
   p=[a-n*b for a,b in zip(p+[0],[0]+p)]
 add(p)
add([1,-(2**99),0]);add([0,-7]);add([1,0,0,0,0])
def run(cmd,values):
 p=subprocess.run(cmd,input=''.join(json.dumps(x)+'\n' for x in values),text=True,capture_output=True,check=True,timeout=120)
 rows=list(map(json.loads,p.stdout.splitlines()))
 assert len(rows)==len(values)
 return rows
answers=run(['node','src/cli.mjs'],cases)
results=run([d/'venv/bin/python',d/'benchmarks/hard-math/oracle/verify.py'],[dict(request=a,output=b) for a,b in zip(cases,answers)])
for i,r in enumerate(results):
 if not r['pass']:print(i,cases[i],r)
print(sum(r['pass'] for r in results),'of',len(results))
sys.exit(not all(r['pass'] for r in results))
