import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const script = await readFile(
  new URL("../public/app.js", import.meta.url),
  "utf8",
);

function dashboard(failFirstStatus = false) {
  const elements = new Map<string, ReturnType<typeof createElement>>();
  function createElement() {
    return {
      textContent: "",
      value: "",
      hidden: false,
      checked: false,
      disabled: false,
      isConnected: true,
      className: "",
      addEventListener: vi.fn(),
      replaceChildren: vi.fn(),
      append: vi.fn(),
    };
  }
  function element(selector: string) {
    let result = elements.get(selector);
    if (!result) {
      result = createElement();
      elements.set(selector, result);
    }
    return result;
  }
  const status = {
      phase: "ready",
      error: null,
      exporting: false,
      hasToken: true,
      config: {
        enabled: false,
        username: "protect",
        discovery: false,
        cameras: [],
      },
      cameras: [],
      addresses: [],
      metrics: {
        activeStreams: 0,
        rssMiB: 10,
        cpuPercentOfOneCore: 0,
        rtpMbps: 0,
      },
    },
    credentials = {
      username: "protect",
      password: "fictional-onvif-password",
    },
    fetch = vi.fn(async (url: string, _options: RequestInit) => {
      if (url === "/api/status" && failFirstStatus) {
        failFirstStatus = false;
        return {
          ok: false,
          json: async () => ({ error: "Fictional connection failure" }),
        };
      }
      if (url === "/api/status") return { ok: true, json: async () => status };
      if (url === "/api/credentials")
        return { ok: true, json: async () => ({ ...credentials }) };
      throw new Error(`Unexpected dashboard request: ${url}`);
    });
  let poll: (() => Promise<void>) | undefined;
  runInNewContext(script, {
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      createElement,
    },
    window: { addEventListener: vi.fn() },
    fetch,
    setInterval: (callback: () => Promise<void>) => {
      poll = callback;
    },
  });
  if (!poll) throw new Error("Dashboard polling was not registered");
  return { element, credentials, fetch, poll };
}

it("loads and updates visible ONVIF credentials without unlocking", async () => {
  const page = dashboard();
  await vi.waitFor(() =>
    expect(page.element("#credential-password").textContent).toBe(
      "fictional-onvif-password",
    ),
  );
  expect(page.element("#credential-username").textContent).toBe("protect");
  expect(page.fetch).toHaveBeenCalledWith(
    "/api/credentials",
    expect.objectContaining({ method: "POST" }),
  );
  for (const [, options] of page.fetch.mock.calls) {
    expect(options.headers).not.toHaveProperty("Authorization");
  }

  page.credentials.password = "fictional-new-password";
  await page.poll();
  expect(page.element("#credential-password").textContent).toBe(
    "fictional-new-password",
  );
});

it("recovers automatically when the initial dashboard load fails", async () => {
  const page = dashboard(true);
  await vi.waitFor(() =>
    expect(page.element("#action-error").textContent).toBe(
      "Fictional connection failure",
    ),
  );

  await page.poll();
  expect(page.element("#credential-password").textContent).toBe(
    "fictional-onvif-password",
  );
  expect(page.element("#action-error").hidden).toBe(true);
});
