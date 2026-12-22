// GY-5655: the seam tests/e2e-typecheck-memory-headroom-pinned.test.ts preloads into the type check's process
// (NODE_OPTIONS=--import). tsc's "Memory used" line samples its heap at the end, garbage not yet collected included,
// so how much a reading carries depends on when the collector last ran. This holds 512 MB of arrays in tsc's heap until
// tsc goes to read its memory, then lets go of it: a reading taken without collecting first counts the arrays, the reading
// tsc takes under --expose-gc, after collecting, does not. In any other process it does nothing.
if (/typescript[\\/]bin[\\/]tsc$/.test(process.argv[1] ?? '')) {
  let held = Array.from({ length: 64 }, () => new Array(1 << 20).fill(0.5));
  const release = () => {
    if (!held) return;
    held = null;
    process.stderr.write('[garbage seam] released its 512 MB as the type check read its memory\n');
  };
  if (global.gc) { const collect = global.gc; global.gc = () => { release(); collect(); }; }
  const memoryUsage = process.memoryUsage;
  process.memoryUsage = function () { release(); return memoryUsage.call(process); };
}
