"""Run from the isolated trial directory after importing the same image into k3d."""
import json, subprocess, time, pathlib, sys, statistics
image="mw3-frozen:c93f811"
k=["docker","exec","-i","k3d-mw3-test-server-0","kubectl"]
def run(cmd,stdin=None):
    return subprocess.run(cmd,input=stdin,capture_output=True,text=True,check=True,timeout=100).stdout
def trial(kind):
    start=time.monotonic()
    if kind=="docker":
        out=run(["docker","run","--rm","--cpus=1","--memory=512m","--network=none",image])
    else:
        name="roots-"+str(time.time_ns())
        spec={"apiVersion":"batch/v1","kind":"Job","metadata":{"name":name},
            "spec":{"backoffLimit":0,"activeDeadlineSeconds":90,"ttlSecondsAfterFinished":120,
            "template":{"spec":{"automountServiceAccountToken":False,"restartPolicy":"Never","containers":[
                {"name":"test","image":image,"imagePullPolicy":"Never","resources":{
                 "requests":{"cpu":"1","memory":"512Mi","ephemeral-storage":"64Mi"},
                 "limits":{"cpu":"1","memory":"512Mi","ephemeral-storage":"64Mi"}}}]}}}}
        run(k+["create","-f","-"],json.dumps(spec))
        try:
            run(k+["wait","--for=condition=Complete","--timeout=90s","job/"+name])
            out=run(k+["logs","job/"+name])
        finally:
            run(k+["delete","job/"+name,"--wait=false"])
    elapsed=time.monotonic()-start
    answers=[json.loads(row) for row in out.splitlines()]
    requests=[json.loads(row) for row in pathlib.Path("input").read_text().splitlines()]
    assert len(answers)==len(requests)==24
    data="".join(json.dumps(dict(request=a,output=b))+"\n" for a,b in zip(requests,answers))
    results=run([sys.argv[1],sys.argv[2]],data).splitlines()
    assert len(results)==24 and all(json.loads(row)["pass"] for row in results)
    print(kind,round(elapsed,3),len(answers),flush=True)
    return elapsed
times={"docker":[],"k3s":[]}
for i in range(5):
    for kind in list(times)[::1 if i%2==0 else -1]:
        times[kind].append(trial(kind))
for kind,values in times.items():print(kind,"median",statistics.median(values))
