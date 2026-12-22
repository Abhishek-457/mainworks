import { registerHooks } from 'node:module';

// Node tests import React page modules from web/pages/*.tsx that import their own .css sheets for Vite.
registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : nextLoad(url, context);
  },
});
