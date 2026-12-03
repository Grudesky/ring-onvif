import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { Subject } from "rxjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Store } from "../src/store.ts";
import { Service } from "../src/service.ts";
import { Admin } from "../src/admin.ts";
import { launchd } from "../scripts/launchd.mjs";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ring-onvif-test-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("keeps credentials private, rotates independently and rejects invalid exports without changing saved configuration", async () => {
  const store = new Store(directory);
  store.saveToken("fictional-separate-token");
  store.saveToken("fictional-rotated-token");
  expect(new Store(directory).ringCredentials.refreshToken).toBe(
    "fictional-rotated-token",
  );
  expect((await stat(join(directory, "credentials.json"))).mode & 0o777).toBe(
    0o600,
  );
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  expect(
    await readFile(join(directory, "credentials.json"), "utf8"),
  ).not.toContain("fictional-separate-token");
  expect(() =>
    store.saveConfiguration({ ...store.configuration, enabled: true }),
  ).toThrow("at least one");
  expect(store.configuration.enabled).toBe(false);
  expect(await readdir(directory)).toEqual(["credentials.json"]);
  store.saveConfiguration(store.configuration);
  await rm(join(directory, "credentials.json"));
  expect(() => new Store(directory)).toThrow("restore the private credentials");
  expect(await readdir(directory)).toEqual(["configuration.json"]);
});

it("requires authenticated same-origin loopback administration and never returns Ring or admin credentials in status", async () => {
  const store = new Store(directory);
  const disconnect = vi.fn();
  const updates = new Subject<{ newRefreshToken: string }>();
  const service = new Service(store, () => ({
    onRefreshTokenUpdated: updates,
    getCameras: async () => [],
    disconnect,
  }));
  const admin = new Admin(service);
  await admin.listen(0);
  const address = admin.server.address();
  if (!address || typeof address === "string")
    throw new Error("No test address");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = {
    Authorization: `Bearer ${store.adminKey}`,
    "Content-Type": "application/json",
  };
  try {
    expect((await fetch(base + "/api/status")).status).toBe(401);
    expect(
      (
        await fetch(base + "/api/status", {
          headers: { ...headers, Origin: "https://foreign.example" },
        })
      ).status,
    ).toBe(403);
    const foreignHostStatus = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        base + "/api/status",
        { headers: { ...headers, Host: "foreign.example" } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on("error", reject);
      request.end();
    });
    expect(foreignHostStatus).toBe(403);
    const token = await fetch(base + "/api/token", {
      method: "POST",
      headers,
      body: JSON.stringify({ token: "fictional-ui-token" }),
    });
    expect(token.status).toBe(200);
    updates.next({ newRefreshToken: "fictional-new-token" });
    const status = await (
      await fetch(base + "/api/status", { headers })
    ).text();
    expect(JSON.parse(status)).toMatchObject({
      hasToken: true,
      phase: "ready",
      exporting: false,
    });
    for (const secret of [
      store.adminKey,
      store.bridgePassword,
      "fictional-ui-token",
      "fictional-new-token",
    ])
      expect(status).not.toContain(secret);
    expect(new Store(directory).ringCredentials.refreshToken).toBe(
      "fictional-new-token",
    );
  } finally {
    await Promise.all([admin.close(), service.close()]);
  }
  expect(disconnect).toHaveBeenCalledOnce();
});

it("reports Ring discovery failure explicitly while leaving the settings server available for retry", async () => {
  const store = new Store(directory);
  store.saveToken("fictional-invalid-token");
  const disconnect = vi.fn();
  const service = new Service(store, () => ({
    onRefreshTokenUpdated: new Subject(),
    getCameras: async () => {
      throw new Error("fictional auth failure");
    },
    disconnect,
  }));
  try {
    await expect(service.start()).rejects.toThrow("Ring connection");
    expect(service.status()).toMatchObject({
      phase: "error",
      exporting: false,
      error: expect.stringContaining("retry"),
    });
    expect(disconnect).toHaveBeenCalledOnce();
  } finally {
    await service.close();
  }
});

it("runs the real no-token daemon and exits on SIGTERM without exposing its generated key", async () => {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string")
    throw new Error("No test address");
  await new Promise<void>((done) => reservation.close(() => done()));
  const child = spawn(
    process.execPath,
    [
      "--conditions=ring-dev",
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
      "--state",
      directory,
      "--port",
      String(address.port),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  try {
    await once(child.stdout, "data");
    expect(
      (await fetch(`http://127.0.0.1:${address.port}/api/status`)).status,
    ).toBe(401);
    const exiting = once(child, "exit");
    child.kill("SIGTERM");
    expect(await exiting).toEqual([0, null]);
    const credentials = JSON.parse(
      await readFile(join(directory, "credentials.json"), "utf8"),
    );
    expect(output).not.toContain(credentials.adminKey);
    expect(output).not.toContain(credentials.bridgePassword);
    expect(await readdir(directory)).toEqual(["credentials.json"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
}, 15000);

it("generates a valid boot daemon with an unprivileged user and its own fixed runtime and state paths", () => {
  const plist = launchd("fixtureuser", "0.1.0");
  expect(plist).toContain("<key>UserName</key><string>fixtureuser</string>");
  expect(plist).toContain("/releases/0.1.0/runtime/bin/node");
  expect(plist).toContain("/RingONVIF/state");
  expect(plist).not.toContain("Homebridge");
  if (process.platform === "darwin")
    execFileSync("plutil", ["-lint", "-"], { input: plist });
  expect(() => launchd("<invalid>", "0.1.0")).toThrow();
});
