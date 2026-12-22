# Local Docker and K3s comparison

Use a disposable Linux host and the [frozen roots project](../demo/math/README.md). In a scratch directory copy this Dockerfile and the candidate src directory. Write the following output to input, substituting the absolute path of the extracted V1 generator.

```sh
node --input-type=module -e 'import {generate} from "/absolute/path/generator.ts"; for(const seed of [1,2,3]) for(const {coefficients,precisionBits} of generate(seed))console.log(JSON.stringify({coefficients,precisionBits}))'
docker build -t mw3-frozen:c93f811 .
k3d cluster create mw3-test --api-port 127.0.0.1:16547 --kubeconfig-update-default=false --kubeconfig-switch-context=false --k3s-arg '--disable=traefik,servicelb,metrics-server@server:*' --no-lb --agents 1
k3d image import mw3-frozen:c93f811 -c mw3-test
python3 /path/to/benchmarks/compute.py /path/to/venv/bin/python /path/to/oracle/verify.py
k3d cluster delete mw3-test
```

Use a fresh name if that cluster already exists and adjust compute.py accordingly. This trial used k3d 5.9.0 and a single preloaded image for both paths. The base tag can change between reproductions. Do not extrapolate a single host trial to independent machines.
