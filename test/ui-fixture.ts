import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Subject } from "rxjs";
import { RingCamera } from "../src/ring/ring-camera.ts";
import { RingRestClient } from "../src/ring/rest-client.ts";
import { doorbellCamera } from "../src/ring/test/fixtures/ring-devices.ts";
import { Store } from "../src/store.ts";
import { Service } from "../src/service.ts";
import { Admin } from "../src/admin.ts";

const directory = await mkdtemp(join(tmpdir(), "ring-onvif-ui-"));
await writeFile(
  join(directory, "credentials.json"),
  JSON.stringify({
    adminKey: "fictional-ui-admin-key-for-testing-only",
    bridgePassword: "fictional-onvif-password",
    systemId: "fictional-ui-system",
    refreshToken: "fictional-ui-token",
  }),
  { mode: 0o600 },
);
class FixtureCamera extends RingCamera {
  override async subscribeToDingEvents() {
    return {};
  }
  override async subscribeToMotionEvents() {
    return {};
  }
  override async startLiveCall(): Promise<never> {
    throw new Error("Fictional UI fixture cannot open real Ring video");
  }
  override async getSnapshot(): Promise<Buffer> {
    throw new Error("Fictional UI fixture has no snapshots");
  }
}
const cameras = Array.from(
  { length: 8 },
  (_, index) =>
    new FixtureCamera(
      {
        ...doorbellCamera,
        id: 7001 + index,
        description: [
          "Front door",
          "Back yard",
          "Driveway",
          "Side gate",
          "Garage",
          "Porch",
          "Garden",
          "Cabin",
        ][index]!,
      },
      true,
      new RingRestClient({ refreshToken: "fictional-never-used" }),
      false,
    ),
);
class FixtureService extends Service {
  override status() {
    return { ...super.status(), addresses: ["127.0.0.1"] };
  }
}
const service = new FixtureService(new Store(directory), () => ({
  onRefreshTokenUpdated: new Subject(),
  getCameras: async () => cameras,
  disconnect() {
    cameras.forEach((camera) => camera.disconnect());
  },
}));
const admin = new Admin(service);
await service.start();
await admin.listen(49090);
console.info(
  "Fictional UI fixture: http://127.0.0.1:49090; key fictional-ui-admin-key-for-testing-only",
);
process.once("SIGTERM", () => {
  void Promise.all([service.close(), admin.close()]).then(() =>
    rm(directory, { recursive: true, force: true }),
  );
});
