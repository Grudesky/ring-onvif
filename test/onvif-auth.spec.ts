import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CameraAuth } from "../src/onvif/auth.ts";
import { validateOnvifConfig, type OnvifConfig } from "../src/onvif/config.ts";
import { authorization } from "./onvif-helpers.ts";

describe("camera credentials", () => {
  it("authenticates digest requests and rejects replay, wrong secrets and request substitution", () => {
    const auth = new CameraAuth("protect", "fictional-password-only"),
      header = authorization(auth, "POST", "/onvif/device_service");
    expect(auth.authorize(header, "GET", "/onvif/device_service")).toBe(false);
    expect(auth.authorize(header, "POST", "/other")).toBe(false);
    expect(
      auth.authorize(
        authorization(auth, "POST", "/onvif/device_service", "wrong"),
        "POST",
        "/onvif/device_service",
      ),
    ).toBe(false);
    expect(auth.authorize(header, "POST", "/onvif/device_service")).toBe(true);
    expect(auth.authorize(header, "POST", "/onvif/device_service")).toBe(false);
  });

  it("accepts RFC 2069 digest without qop only when legacy digest is allowed", () => {
    const auth = new CameraAuth("protect", "fictional-password-only"),
      nonce = /nonce="([^"]+)"/.exec(auth.challenge())![1],
      md5 = (value: string) => createHash("md5").update(value).digest("hex"),
      header = (password: string) =>
        `Digest username="protect", realm="${auth.realm}", nonce="${nonce}", uri="rtsp://camera/stream", response="${md5(`${md5(`protect:${auth.realm}:${password}`)}:${nonce}:${md5("DESCRIBE:rtsp://camera/stream")}`)}"`;
    expect(
      auth.authorize(
        header("fictional-password-only"),
        "DESCRIBE",
        "rtsp://camera/stream",
      ),
    ).toBe(false);
    expect(
      auth.authorize(
        header("fictional-password-only"),
        "DESCRIBE",
        "rtsp://camera/stream",
        true,
      ),
    ).toBe(true);
    expect(
      auth.authorize(
        header("fictional-bad-secret"),
        "DESCRIBE",
        "rtsp://camera/stream",
        true,
      ),
    ).toBe(false);
    expect(
      auth.describeFailure(
        header("fictional-bad-secret"),
        "DESCRIBE",
        "rtsp://camera/stream",
      ),
    ).toBe("DESCRIBE digest rejected (wrong password or replay; qop absent)");
  });

  it("rejects expired digest nonces and accepts increasing nonce counts", () => {
    vi.useFakeTimers();
    try {
      const auth = new CameraAuth("protect", "fictional-password-only"),
        challenge = auth.challenge();
      expect(
        auth.authorize(
          authorization(auth, "GET", "/", undefined, 1, challenge),
          "GET",
          "/",
        ),
      ).toBe(true);
      expect(
        auth.authorize(
          authorization(auth, "GET", "/", undefined, 2, challenge),
          "GET",
          "/",
        ),
      ).toBe(true);
      vi.advanceTimersByTime(301_000);
      expect(
        auth.authorize(
          authorization(auth, "GET", "/", undefined, 3, challenge),
          "GET",
          "/",
        ),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts WS-Security password digests but not plaintext or stale timestamps", () => {
    const auth = new CameraAuth("protect", "fictional-password-only"),
      Created = new Date().toISOString(),
      Nonce = Buffer.from("synthetic nonce").toString("base64"),
      Password = createHash("sha1")
        .update(
          Buffer.concat([
            Buffer.from(Nonce, "base64"),
            Buffer.from(Created),
            Buffer.from("fictional-password-only"),
          ]),
        )
        .digest("base64"),
      token = { Username: "protect", Nonce, Created, Password };
    expect(auth.authorizeToken(token)).toBe(true);
    expect(auth.authorizeToken(token)).toBe(false);
    expect(
      auth.authorizeToken({ ...token, Password: "fictional-password-only" }),
    ).toBe(false);
    expect(
      auth.authorizeToken({ ...token, Created: "2000-01-01T00:00:00Z" }),
    ).toBe(false);
  });
});

describe("opt-in configuration", () => {
  const config: OnvifConfig = {
    username: "protect",
    passwordEnv: "RING_ONVIF_TEST_PASSWORD",
    cameras: [
      {
        cameraId: 1002,
        address: "192.0.2.10",
        onvifPort: 8000,
        rtspPort: 8554,
        width: 1920,
        height: 1080,
        frameRate: 15,
      },
    ],
  };
  it("requires an environment secret, explicit dimensions, and non-conflicting listener addresses", () => {
    vi.stubEnv("RING_ONVIF_TEST_PASSWORD", "");
    expect(() => validateOnvifConfig(config)).toThrow("at least 16");
    vi.stubEnv("RING_ONVIF_TEST_PASSWORD", "fictional-password-only");
    try {
      expect(validateOnvifConfig(config)).toBe("fictional-password-only");
      expect(() =>
        validateOnvifConfig({
          ...config,
          cameras: [...config.cameras, ...config.cameras],
        }),
      ).toThrow("unique");
      expect(() =>
        validateOnvifConfig({
          ...config,
          cameras: [{ ...config.cameras[0], rtspPort: 8000 }],
        }),
      ).toThrow("unique");
      expect(() =>
        validateOnvifConfig({
          ...config,
          cameras: [{ ...config.cameras[0], address: "0.0.0.0" }],
        }),
      ).toThrow("LAN-reachable");
      expect(() =>
        validateOnvifConfig({
          ...config,
          cameras: [{ ...config.cameras[0], width: Number.NaN }],
        }),
      ).toThrow("positive integers");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
