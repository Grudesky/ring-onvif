import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  validateOnvifConfig,
  type CameraResolution,
  type OnvifCameraConfig,
} from "./onvif/config.ts";

export interface Configuration {
  enabled: boolean;
  username: string;
  discovery: boolean;
  cameras: OnvifCameraConfig[];
}

interface Secrets {
  // Retained in private state for compatibility with earlier releases.
  adminKey: string;
  bridgePassword: string;
  systemId: string;
  refreshToken?: string;
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cameraResolution(
  value: unknown,
  width: number,
  height: number,
): CameraResolution {
  if (value === undefined) {
    return width === 1920 && height === 1080 ? "1080p" : "custom";
  }
  if (value === "1080p" || value === "4k" || value === "custom") {
    return value;
  }
  throw new Error("Camera resolution must be 1080p, 4k or custom");
}

export function validateConfiguration(value: unknown): Configuration {
  if (
    !object(value) ||
    typeof value.enabled !== "boolean" ||
    typeof value.discovery !== "boolean" ||
    typeof value.username !== "string" ||
    !/^[A-Za-z0-9_.-]{1,64}$/.test(value.username) ||
    !Array.isArray(value.cameras)
  ) {
    throw new Error(
      "Invalid configuration; check the username and camera fields",
    );
  }
  for (const camera of value.cameras) {
    if (
      !object(camera) ||
      typeof camera.cameraId !== "number" ||
      typeof camera.address !== "string" ||
      typeof camera.onvifPort !== "number" ||
      typeof camera.rtspPort !== "number" ||
      typeof camera.width !== "number" ||
      typeof camera.height !== "number" ||
      typeof camera.frameRate !== "number" ||
      (camera.transcodeVideo !== undefined &&
        typeof camera.transcodeVideo !== "boolean")
    ) {
      throw new Error(
        "Each selected camera needs an ID, address, ports and video format",
      );
    }
  }
  const cameras: OnvifCameraConfig[] = value.cameras.map((camera) => ({
    cameraId: camera.cameraId,
    address: camera.address,
    onvifPort: camera.onvifPort,
    rtspPort: camera.rtspPort,
    width: camera.width,
    height: camera.height,
    frameRate: camera.frameRate,
    resolution: cameraResolution(
      camera.resolution,
      camera.width,
      camera.height,
    ),
    transcodeVideo: camera.transcodeVideo ?? false,
  }));
  if (value.enabled || cameras.length) {
    validateOnvifConfig(
      {
        username: value.username,
        passwordEnv: "RING_ONVIF_BRIDGE_PASSWORD",
        cameras,
      },
      "configuration-validation-only",
    );
  }
  return {
    enabled: value.enabled,
    username: value.username,
    discovery: value.discovery,
    cameras,
  };
}

export class Store {
  readonly directory: string;
  private readonly secrets: Secrets;
  private config: Configuration;

  constructor(directory: string) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const secretPath = join(directory, "credentials.json");
    if (
      !existsSync(secretPath) &&
      existsSync(join(directory, "configuration.json"))
    ) {
      throw new Error(
        "Saved configuration exists without credentials; restore the private credentials file before starting",
      );
    }
    if (existsSync(secretPath)) {
      let value: unknown;
      try {
        value = JSON.parse(readFileSync(secretPath, "utf8"));
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new Error(
            "Private credentials file is not valid JSON; restore it before starting",
          );
        }
        throw error;
      }
      if (
        !object(value) ||
        typeof value.adminKey !== "string" ||
        value.adminKey.length < 32 ||
        typeof value.bridgePassword !== "string" ||
        value.bridgePassword.length < 16 ||
        typeof value.systemId !== "string" ||
        !value.systemId ||
        (value.refreshToken !== undefined &&
          (typeof value.refreshToken !== "string" || !value.refreshToken))
      ) {
        throw new Error(
          "Invalid private credentials file; restore it before starting",
        );
      }
      this.secrets = {
        adminKey: value.adminKey,
        bridgePassword: value.bridgePassword,
        systemId: value.systemId,
        refreshToken: value.refreshToken,
      };
      chmodSync(secretPath, 0o600);
    } else {
      this.secrets = {
        adminKey: randomBytes(32).toString("base64url"),
        bridgePassword: randomBytes(24).toString("base64url"),
        systemId: randomUUID(),
      };
      this.write("credentials.json", this.secrets);
    }
    const configPath = join(directory, "configuration.json");
    this.config = existsSync(configPath)
      ? validateConfiguration(JSON.parse(readFileSync(configPath, "utf8")))
      : { enabled: false, username: "protect", discovery: false, cameras: [] };
  }

  private write(name: string, value: unknown) {
    const temporary = join(this.directory, `.write-${randomUUID()}`);
    try {
      writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(temporary, join(this.directory, name));
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  get ringCredentials() {
    return {
      refreshToken: this.secrets.refreshToken,
      systemId: this.secrets.systemId,
    };
  }
  get bridgePassword() {
    return this.secrets.bridgePassword;
  }
  get configuration(): Configuration {
    return structuredClone(this.config);
  }

  saveConfiguration(value: unknown) {
    const next = validateConfiguration(value);
    this.write("configuration.json", next);
    this.config = next;
  }

  saveToken(refreshToken: string) {
    if (
      !refreshToken ||
      refreshToken.length > 65536 ||
      /\s/.test(refreshToken)
    ) {
      throw new Error("Supply only a separately generated Ring refresh token");
    }
    const next = { ...this.secrets, refreshToken };
    this.write("credentials.json", next);
    this.secrets.refreshToken = refreshToken;
  }
}
