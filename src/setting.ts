import { installedSetting } from "../bin/legacy-names.mjs";

/** Read the Mainworks setting first, then the existing install's compatibility value. */
export function setting(name: string, env: Record<string, string | undefined> = process.env) {
  return installedSetting(name, env);
}
