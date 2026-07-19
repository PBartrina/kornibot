interface DashboardProxyEnv {
  KORNIBOT_API: Fetcher;
}

const PROXY_PATH_PREFIXES = ["/auth/", "/api/"];
const PROXY_ASSET_PATHS = new Set([
  "/assets/kornibot-judge.gif",
  "/assets/kornibot-profile.png",
]);

export const onRequest: PagesFunction<DashboardProxyEnv> = async ({ env, next, request }) => {
  const path = new URL(request.url).pathname;

  if (!PROXY_PATH_PREFIXES.some((prefix) => path.startsWith(prefix)) && !PROXY_ASSET_PATHS.has(path)) {
    return next();
  }

  return env.KORNIBOT_API.fetch(request);
};
