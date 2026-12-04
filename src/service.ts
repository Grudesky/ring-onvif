import { networkInterfaces } from "node:os";
import { Subscription, type Observable } from "rxjs";
import { RingApi, type RingCamera } from "#ring";
import { useLogger } from "#ring/util";
import { OnvifBridge } from "./onvif/bridge.ts";
import { measuredSessions, processMeter, streamCounters } from "./metrics.ts";
import type { CameraSessions } from "./camera-sessions.ts";
import { Store, validateConfiguration } from "./store.ts";

export interface RingConnection {
  onRefreshTokenUpdated: Observable<{ newRefreshToken: string }>;
  getCameras(): Promise<RingCamera[]>;
  disconnect(): void;
}

export type RingFactory = (options: {
  refreshToken: string;
  systemId: string;
}) => RingConnection;

export class Service {
  readonly store: Store;
  private readonly factory: RingFactory;
  private api?: RingConnection;
  private tokenSubscription?: Subscription;
  private bridge?: OnvifBridge;
  private managers: CameraSessions[] = [];
  private cameras: RingCamera[] = [];
  private counters = streamCounters();
  private meter = processMeter(this.counters);
  private metrics = this.meter();
  private phase = "waiting-token";
  private lastError: string | null = null;
  private chain = Promise.resolve();
  private closing = false;
  private readonly metricsTimer: ReturnType<typeof setInterval>;

  constructor(
    store: Store,
    factory: RingFactory = (options) =>
      new RingApi({ ...options, controlCenterDisplayName: "Ring ONVIF" }),
  ) {
    this.store = store;
    this.factory = factory;
    useLogger({
      logInfo: () => {},
      logError: () =>
        this.report(
          "Ring reported a connection or device error; check account/network availability.",
        ),
    });
    this.metricsTimer = setInterval(() => {
      this.metrics = this.meter();
    }, 1000);
    this.metricsTimer.unref();
  }

  private report(message: string) {
    this.lastError = message;
    console.error(message);
  }

  private queue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(operation);
    this.chain = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  status() {
    return {
      phase: this.phase,
      error: this.lastError,
      exporting: Boolean(this.bridge),
      hasToken: Boolean(this.store.ringCredentials.refreshToken),
      config: this.store.configuration,
      cameras: this.cameras.map(({ id, name, model }) => ({
        cameraId: id,
        name,
        model,
      })),
      addresses: Object.values(networkInterfaces()).flatMap(
        (entries) =>
          entries
            ?.filter((item) => item.family === "IPv4" && !item.internal)
            .map((item) => item.address) ?? [],
      ),
      metrics: this.metrics,
    };
  }

  start() {
    return this.queue(() => this.connect());
  }

  async importToken(token: string) {
    return this.queue(async () => {
      this.store.saveToken(token);
      await this.connect();
    });
  }

  retry() {
    return this.queue(() => this.connect());
  }

  configure(value: unknown) {
    const next = validateConfiguration(value);
    return this.queue(async () => {
      await this.closeBridge();
      try {
        this.store.saveConfiguration(next);
        this.lastError = null;
        await this.openBridge();
      } catch (error) {
        this.phase = "error";
        this.report(
          error instanceof Error
            ? error.message
            : "Unable to apply camera configuration",
        );
        throw error;
      }
    });
  }

  private async connect() {
    await this.disconnect();
    if (this.closing) return;
    const credentials = this.store.ringCredentials;
    if (!credentials.refreshToken) {
      this.phase = "waiting-token";
      return;
    }
    this.phase = "connecting";
    this.lastError = null;
    const api = this.factory({
      ...credentials,
      refreshToken: credentials.refreshToken,
    });
    this.api = api;
    let tokenWriteFailed = false;
    this.tokenSubscription = api.onRefreshTokenUpdated.subscribe(
      ({ newRefreshToken }) => {
        try {
          this.store.saveToken(newRefreshToken);
        } catch {
          tokenWriteFailed = true;
          this.phase = "error";
          this.report(
            "Unable to save refreshed Ring credentials. Check private-state disk access; exports are stopping.",
          );
          void this.queue(() => this.disconnect()).catch(() =>
            this.report(
              "Unable to shut down after a credentials write failure",
            ),
          );
        }
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.cameras = await Promise.race([
        api.getCameras(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("Ring connection timed out")),
            30000,
          );
        }),
      ]);
      if (tokenWriteFailed) throw new Error("Cannot persist Ring credentials");
      if (this.closing) return;
      this.phase = "ready";
      await this.openBridge();
    } catch {
      await this.disconnect();
      this.phase = "error";
      this.report(
        "Ring connection or camera startup failed. Check the separate token, assigned addresses and free ports, then retry.",
      );
      throw new Error(this.lastError!);
    } finally {
      clearTimeout(timer);
    }
  }

  private async openBridge() {
    const config = this.store.configuration;
    if (!config.enabled) return;
    if (!this.api || this.phase !== "ready") {
      throw new Error("Connect to Ring before enabling camera exports");
    }
    const bridge = new OnvifBridge(
      { ...config, passwordEnv: "RING_ONVIF_BRIDGE_PASSWORD" },
      this.cameras,
      {
        info: (message) => console.info(message),
        error: (message) => this.report(message),
      },
      (camera, profileLevelId) => {
        const manager = measuredSessions(camera, this.counters, profileLevelId);
        this.managers.push(manager);
        return manager;
      },
      this.store.bridgePassword,
    );
    try {
      await bridge.start();
      this.bridge = bridge;
    } catch (error) {
      await bridge.close();
      await this.closeBridge();
      throw error;
    }
  }

  private async closeBridge() {
    const bridge = this.bridge;
    this.bridge = undefined;
    await bridge?.close();
    await Promise.all(this.managers.map((manager) => manager.close()));
    this.managers = [];
  }

  private async disconnect() {
    await this.closeBridge();
    this.tokenSubscription?.unsubscribe();
    this.api?.disconnect();
    this.api = undefined;
    this.cameras = [];
  }

  async close() {
    this.closing = true;
    clearInterval(this.metricsTimer);
    await this.queue(() => this.disconnect());
    this.phase = "stopped";
  }
}
