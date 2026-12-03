#!/usr/bin/env node
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "./store.ts";
import { Service } from "./service.ts";
import { Admin } from "./admin.ts";

async function main() {
  const { values } = parseArgs({
    options: {
      state: { type: "string", default: join(homedir(), ".ring-onvif") },
      port: { type: "string", default: "9080" },
      "admin-key": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.info(
      "ring-onvif [--state PRIVATE_DIRECTORY] [--port 9080] [--admin-key]\nSee README.md. Homebridge is never accessed.",
    );
    return;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Admin port must be 1024–65535");
  const store = new Store(resolve(values.state));
  if (values["admin-key"]) {
    console.info(store.adminKey);
    return;
  }
  const service = new Service(store);
  const admin = new Admin(service);
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await Promise.all([admin.close(), service.close()]);
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void stop().catch(() => {
        console.error("Service shutdown failed");
        process.exitCode = 1;
      });
    });
  }
  try {
    await admin.listen(port);
  } catch (error) {
    await service.close();
    throw error;
  }
  console.info(
    `Ring ONVIF administration: http://127.0.0.1:${port}. Use --admin-key privately to obtain the login key.`,
  );
  void service.start().catch(() => {
    console.error(
      "Ring startup failed; administration remains available for retry.",
    );
  });
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "Service startup failed",
  );
  process.exitCode = 1;
});
