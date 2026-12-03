import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { promisify } from "node:util";
import { ReplaySubject, Subject } from "rxjs";
import { RtpPacket } from "werift";
import { defaultFfmpegPath } from "@homebridge/camera-utils";
import { expect, it, vi } from "vitest";
import { CameraAuth } from "../src/onvif/auth.ts";
import { RtspServer } from "../src/onvif/rtsp.ts";

it("decodes synthetic H.264 frames through authenticated RTSP with the real FFmpeg client", async () => {
  let keyframeRequests = 0,
    swapped = false,
    heldPacket: RtpPacket | undefined;
  const udp = createSocket("udp4"),
    onVideoRtp = new Subject<RtpPacket>(),
    onCallEnded = new ReplaySubject<void>(1),
    errors: string[] = [],
    release = vi.fn(),
    rtsp = new RtspServer(
      {
        acquire: () =>
          Promise.resolve({
            session: {
              onVideoRtp,
              onCallEnded,
              requestKeyFrame() {
                keyframeRequests++;
              },
            },
            release,
          }),
      },
      new CameraAuth("protect", "fictional-password-only"),
      (message) => errors.push(message),
    );
  let encoder: ChildProcess | undefined,
    encoderLog = "";
  try {
    udp.on("message", (message) => {
      const packet = RtpPacket.deSerialize(message);
      if (keyframeRequests >= 2 && !swapped) {
        if (!heldPacket) {
          heldPacket = packet;
          return;
        }
        onVideoRtp.next(packet);
        onVideoRtp.next(heldPacket);
        heldPacket = undefined;
        swapped = true;
        return;
      }
      onVideoRtp.next(packet);
    });
    udp.bind(0, "127.0.0.1");
    await once(udp, "listening");
    await rtsp.listen(0, "127.0.0.1");
    const address = rtsp.address();
    if (!address || typeof address === "string") {
      throw new Error("Synthetic RTSP listener did not bind");
    }
    encoder = spawn(
      defaultFfmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-re",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=5",
        "-an",
        "-c:v",
        "libx264",
        "-profile:v",
        "baseline",
        "-preset",
        "ultrafast",
        "-tune",
        "zerolatency",
        "-g",
        "5",
        "-keyint_min",
        "5",
        "-x264-params",
        "repeat-headers=1",
        "-payload_type",
        "102",
        "-f",
        "rtp",
        `rtp://127.0.0.1:${udp.address().port}?pkt_size=1200`,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    encoder.stderr?.on("data", (data: Buffer) => {
      encoderLog = (encoderLog + data.toString()).slice(-8192);
    });
    encoder.on("error", (error) => {
      encoderLog += error.message;
      onCallEnded.next();
    });
    encoder.on("exit", () => onCallEnded.next());
    const decoded = await promisify(execFile)(
      defaultFfmpegPath,
      [
        "-hide_banner",
        "-rtsp_transport",
        "tcp",
        "-i",
        `rtsp://protect:fictional-password-only@127.0.0.1:${address.port}/stream`,
        "-an",
        "-frames:v",
        "3",
        "-f",
        "null",
        "-",
      ],
      { timeout: 20_000 },
    );
    expect(decoded.stderr).toMatch(/Video: h264/);
    expect(decoded.stderr).toContain("320x180");
    expect(decoded.stderr).toMatch(/frame=\s*3/);
    expect(swapped).toBe(true);
    expect(encoderLog).toBe("");
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    // FFmpeg can close TCP after its frame limit without draining queued RTP.
    expect(
      errors.filter(
        (message) =>
          !/^RTSP socket error: ((read|write) ECONNRESET|write EPIPE)$/.test(
            message,
          ),
      ),
    ).toEqual([]);
  } finally {
    await rtsp.close();
    if (encoder && encoder.exitCode === null && encoder.signalCode === null) {
      const exited = once(encoder, "exit");
      encoder.kill("SIGTERM");
      await exited;
    }
    udp.close();
  }
}, 25_000);
