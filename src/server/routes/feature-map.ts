import { defineRoutes } from '../routes.js';
import { readAppOnboarding } from '../../app-feature-check.js';
import { configJsonAt, readMainAndPending } from '../../deploy-watch.js';
import { extractFeatureMap } from '../../feature-map/extract.js';
import { appOnboarding } from '../../model/onboarding-work.js';
import { servingCheckout } from '../serving-checkout.js';

/** GY-5392: the living Feature Map, derived on each read from the work ledger and the served checkout's declared features. */
export const featureMapRoutes = defineRoutes('feature-map', [
  { method: 'GET', path: '/api/feature-map', async handle({ services, operatorVisible }) {
    const { servingRoot, read } = servingCheckout(services.engine);
    const git = read ? async (args: readonly string[]) => (await read(args)).trim() : null;
    let appFeatures: ReturnType<typeof readAppOnboarding>['features'] = [];
    if (servingRoot && git) {
      const { main } = await readMainAndPending(servingRoot, services.engine.baseBranch, null, git, true);
      if (main) {
        try { appFeatures = appOnboarding(JSON.parse(await configJsonAt(git, main))).features; } catch { /* missing or invalid */ }
      }
    }
    if (!appFeatures.length && servingRoot) appFeatures = readAppOnboarding(servingRoot).features;
    return extractFeatureMap({
      work: operatorVisible(await services.engine.store.fleet()),
      appFeatures,
      now: new Date(),
    });
  } },
]);
