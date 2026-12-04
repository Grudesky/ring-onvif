import { isIPv4 } from "node:net";

export type CameraResolution = "1080p" | "4k" | "custom";

export interface OnvifCameraConfig {
  cameraId: number;
  address: string;
  onvifPort: number;
  rtspPort: number;
  width: number;
  height: number;
  frameRate: number;
  resolution?: CameraResolution;
  transcodeVideo?: boolean;
}

export interface OnvifConfig {
  enabled?: boolean;
  username: string;
  passwordEnv: string;
  discovery?: boolean;
  cameras: OnvifCameraConfig[];
}

export function validateOnvifConfig(
  config: OnvifConfig,
  password = process.env[config.passwordEnv],
) {
  if (!config.username || !/^[A-Za-z0-9_.-]{1,64}$/.test(config.username)) {
    throw new Error(
      "ONVIF username must contain 1-64 letters, digits, _, . or -",
    );
  }
  if (
    !config.passwordEnv ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.passwordEnv)
  ) {
    throw new Error("ONVIF passwordEnv must name an environment variable");
  }
  if (!password || password.length < 16) {
    throw new Error(
      `ONVIF requires a password of at least 16 characters in ${config.passwordEnv}`,
    );
  }
  if (!Array.isArray(config.cameras) || !config.cameras.length) {
    throw new Error("ONVIF requires at least one configured camera");
  }
  const ids = new Set<number>(),
    endpoints = new Set<string>();
  for (const camera of config.cameras) {
    if (
      !Number.isSafeInteger(camera.cameraId) ||
      camera.cameraId <= 0 ||
      ids.has(camera.cameraId)
    ) {
      throw new Error("ONVIF cameraId values must be unique positive integers");
    }
    ids.add(camera.cameraId);
    if (!isIPv4(camera.address) || /^(0|224|255)\./.test(camera.address)) {
      throw new Error(
        "ONVIF address must be an assigned, unicast IPv4 address (LAN-reachable for Protect)",
      );
    }
    for (const port of [camera.onvifPort, camera.rtspPort]) {
      const endpoint = `${camera.address}:${port}`;
      if (
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535 ||
        endpoints.has(endpoint)
      ) {
        throw new Error(
          "ONVIF/RTSP ports must be unique per address and between 1024 and 65535",
        );
      }
      endpoints.add(endpoint);
    }
    for (const dimension of [camera.width, camera.height, camera.frameRate]) {
      if (!Number.isInteger(dimension) || dimension <= 0 || dimension > 8192) {
        throw new Error(
          "ONVIF width, height and frameRate must be positive integers no greater than 8192",
        );
      }
    }
    if (
      camera.transcodeVideo !== undefined &&
      typeof camera.transcodeVideo !== "boolean"
    ) {
      throw new Error("ONVIF transcodeVideo must be a boolean");
    }
    if (
      camera.resolution !== undefined &&
      !["1080p", "4k", "custom"].includes(camera.resolution)
    ) {
      throw new Error("ONVIF resolution must be 1080p, 4k or custom");
    }
    if (
      (camera.resolution === "1080p" &&
        (camera.width !== 1920 || camera.height !== 1080)) ||
      (camera.resolution === "4k" &&
        (camera.width !== 3840 || camera.height !== 2160))
    ) {
      throw new Error(
        "ONVIF resolution dimensions must match the selected preset",
      );
    }
    if (camera.resolution === "4k" && !camera.transcodeVideo) {
      throw new Error("4K ONVIF output requires software transcoding");
    }
  }
  return password;
}

export function ringProfileLevelId(resolution?: CameraResolution) {
  return resolution === "4k" ? "42e033" : "42e029";
}
