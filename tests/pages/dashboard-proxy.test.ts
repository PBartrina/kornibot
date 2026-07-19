import { describe, expect, it, vi } from "vitest";

import { onRequest } from "../../src/dashboard/functions/[[path]]";
import routes from "../../src/dashboard/public/_routes.json";

describe("dashboard Pages proxy", () => {
  it("invokes Pages Functions only for Worker-backed dashboard paths", () => {
    expect(routes).toEqual({
      version: 1,
      include: [
        "/auth/*",
        "/api/*",
        "/assets/kornibot-judge.gif",
        "/assets/kornibot-profile.png",
      ],
      exclude: [],
    });
  });

  it.each([
    "/auth/session",
    "/api/setup/status",
    "/assets/kornibot-judge.gif",
    "/assets/kornibot-profile.png",
  ])("forwards %s to the bound Worker", async (path) => {
    const request = new Request(`https://kornibot-console.pages.dev${path}`);
    const workerResponse = new Response("proxied", {
      headers: {
        "set-cookie": "kornibot_session=signed; Path=/; HttpOnly; Secure; SameSite=Lax",
      },
    });
    const fetch = vi.fn(async () => workerResponse);
    const next = vi.fn(async () => new Response("static"));

    const response = await onRequest({
      env: { KORNIBOT_API: { fetch } },
      next,
      request,
    } as never);

    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(request);
    expect(next).not.toHaveBeenCalled();
    expect(await response.text()).toBe("proxied");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("leaves non-dashboard routes to Pages static assets", async () => {
    const fetch = vi.fn();
    const next = vi.fn(async () => new Response("static"));

    const response = await onRequest({
      env: { KORNIBOT_API: { fetch } },
      next,
      request: new Request("https://kornibot-console.pages.dev/resum"),
    } as never);

    expect(fetch).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(await response.text()).toBe("static");
  });

  it("leaves Vite bundle assets to Pages static assets", async () => {
    const fetch = vi.fn();
    const next = vi.fn(async () => new Response("javascript"));

    const response = await onRequest({
      env: { KORNIBOT_API: { fetch } },
      next,
      request: new Request("https://kornibot-console.pages.dev/assets/index-BKx_kf7P.js"),
    } as never);

    expect(fetch).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(await response.text()).toBe("javascript");
  });
});
