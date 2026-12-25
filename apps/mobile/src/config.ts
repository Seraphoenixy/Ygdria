import { Preferences } from "@capacitor/preferences";
import { mobileEndpoint } from "@ygdria/contracts/mobile-endpoint";
/** Android only talks to an HTTPS Fastify deployment; credentials remain in platform storage. */
export async function setApiEndpoint(url: string) {
  const endpoint = mobileEndpoint(url);
  if (!endpoint) throw new Error("Ygdria mobile requires HTTPS");
  await Preferences.set({ key: "ygdria.api", value: endpoint });
}
export async function getApiEndpoint() {
  return mobileEndpoint((await Preferences.get({ key: "ygdria.api" })).value) ?? null;
}
// TODO: add network retry/offline banner and local draft cache without claiming offline sync.
