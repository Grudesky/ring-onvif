import { Socket } from "node:dgram";
import { ReplaySubject, Subject } from "rxjs";
import { beforeEach, expect, it, vi } from "vitest";
import type * as CameraUtils from "@homebridge/camera-utils";
import type { RtpPacket } from "werift";
import { CameraSessions } from "../src/camera-sessions.ts";
import {
  createTranscodedSessions,
  getVideoInputSdp,
  startX264VideoSession,
} from "../src/onvif/transcoded-video.ts";

type ProcessOptions = ConstructorParameters<
  typeof CameraUtils.FfmpegProcess
>[0];

const { instances, splitterPorts } = vi.hoisted(() => ({
  instances: [] as { options: ProcessOptions; stopped: boolean }[],
  splitterPorts: { next: 20_000 },
}));

beforeEach(() => {
  instances.length = 0;
  splitterPorts.next = 20_000;
});

vi.mock("@homebridge/camera-utils", async (importOriginal) => {
  const original = await importOriginal<typeof CameraUtils>();
  return {
    ...original,
    FfmpegProcess: class {
      private readonly instance: { options: ProcessOptions; stopped: boolean };

      constructor(options: ProcessOptions) {
        this.instance = { options, stopped: false };
        instances.push(this.instance);
      }

      writeStdin = vi.fn();

      stop() {
        this.instance.stopped = true;
        this.instance.options.exitCallback?.();
      }
    },
    RtpSplitter: class {
      portPromise = Promise.resolve(splitterPorts.next++);
      send = vi.fn(() => Promise.resolve());
      close = vi.fn();

      constructor(
        private readonly onMessage?: (value: { message: Buffer }) => unknown,
      ) {
        void this.onMessage;
      }
    },
  };
});

const sdp = [
  "v=0",
  "o=- 0 0 IN IP4 127.0.0.1",
  "s=Ring camera",
  "t=0 0",
  "m=video 9 UDP/TLS/RTP/SAVPF 102 103",
  "a=rtpmap:102 H264/90000",
  "a=fmtp:102 packetization-mode=1;profile-level-id=42e01f",
  "",
].join("\r\n");

it("builds a plain RTP H.264 input SDP and rejects non-H.264 negotiation", () => {
  const input = getVideoInputSdp(sdp, 19_000);
  expect(input).toContain("m=video 19000 RTP/AVP 102");
  expect(input).toContain(
    "a=fmtp:102 packetization-mode=1;profile-level-id=42e01f",
  );
  expect(() =>
    getVideoInputSdp(sdp.replace("H264/90000", "VP8/90000"), 19000),
  ).toThrow("H.264");
});

it("starts the one-thread libx264 RTP pipeline and shuts it down cleanly", async () => {
  const onCallAnswered = new ReplaySubject<string>(1),
    onCallEnded = new ReplaySubject<void>(1),
    source = {
      onCallAnswered,
      onCallEnded,
      onVideoRtp: new Subject<RtpPacket>(),
      requestKeyFrame: vi.fn(),
      reservePort: vi.fn(async () => 19_000),
    };
  onCallAnswered.next(sdp);

  const setRecvBufferSize = vi.spyOn(Socket.prototype, "setRecvBufferSize");
  let session: Awaited<ReturnType<typeof startX264VideoSession>> | undefined;
  try {
    session = await startX264VideoSession(source, 15, vi.fn());
    const { options } = instances[0];
    expect(setRecvBufferSize).toHaveBeenCalledWith(4 * 1024 * 1024);
    expect(options.ffmpegArgs).toContain("libx264");
    const threadOption = options.ffmpegArgs.indexOf("-threads");
    expect(options.ffmpegArgs.slice(threadOption, threadOption + 2)).toEqual([
      "-threads",
      "1",
    ]);
    expect(options.ffmpegArgs).toContain("slices=1:repeat-headers=1:ref=1");
    const maxRate = options.ffmpegArgs.indexOf("-maxrate");
    expect(options.ffmpegArgs.slice(maxRate, maxRate + 2)).toEqual([
      "-maxrate",
      "8M",
    ]);
    expect(options.ffmpegArgs.at(-1)).toMatch(/^rtp:\/\/127\.0\.0\.1:/);
    expect(source.requestKeyFrame).toHaveBeenCalledTimes(1);
    session.stop();
    expect(instances[0].stopped).toBe(true);
    expect(session.onCallEnded.isStopped).toBe(true);
  } finally {
    session?.stop();
    setRecvBufferSize.mockRestore();
  }
});

it("shares one transcoder for concurrent RTSP leases and releases it after the last client", async () => {
  const upstreamEnded = new ReplaySubject<void>(1),
    upstreamSession = {
      onCallAnswered: new ReplaySubject<string>(1),
      onCallEnded: upstreamEnded,
      onVideoRtp: new Subject<RtpPacket>(),
      requestKeyFrame: vi.fn(),
      reservePort: vi.fn(async () => 19_000),
      stop: vi.fn(),
    },
    upstreamStart = vi.fn(async () => upstreamSession),
    upstream = new CameraSessions({ startLiveCall: upstreamStart }),
    transcodedEnded = new ReplaySubject<void>(1),
    transcoded = {
      onVideoRtp: new Subject<RtpPacket>(),
      onCallEnded: transcodedEnded,
      requestKeyFrame: vi.fn(),
      stop: vi.fn(() => transcodedEnded.next()),
    },
    startTranscoding = vi.fn(async () => transcoded),
    manager = createTranscodedSessions(upstream, 15, vi.fn(), startTranscoding),
    [first, second] = await Promise.all([manager.acquire(), manager.acquire()]);

  expect(upstreamStart).toHaveBeenCalledTimes(1);
  expect(startTranscoding).toHaveBeenCalledTimes(1);
  first.release();
  expect(transcoded.stop).not.toHaveBeenCalled();
  second.release();
  expect(transcoded.stop).toHaveBeenCalledTimes(1);
  expect(upstreamSession.stop).toHaveBeenCalledTimes(1);
  await Promise.all([manager.close(), upstream.close()]);
});
