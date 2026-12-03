import { ReplaySubject, Subject } from "rxjs";
import type { RtpPacket } from "werift";
import { beforeEach, expect, it, vi } from "vitest";
import { StreamingSession } from "../streaming/streaming-session.ts";
import type * as CameraUtils from "@homebridge/camera-utils";

type ProcessOptions = ConstructorParameters<
  typeof CameraUtils.FfmpegProcess
>[0];

const { created, stopped } = vi.hoisted(() => ({
  created: vi.fn(),
  stopped: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

vi.mock("@homebridge/camera-utils", async (importOriginal) => {
  const original = await importOriginal<typeof CameraUtils>();
  return {
    ...original,
    FfmpegProcess: class {
      private readonly options: ProcessOptions;

      constructor(options: ProcessOptions) {
        this.options = options;
        created();
      }

      writeStdin = vi.fn();
      stop() {
        stopped();
        this.options.exitCallback?.(null, "SIGTERM");
      }
    },
  };
});

it.each([true, false])(
  "stops HomeKit audio without ending shared Ring video (cancel before answer: %s)",
  async (cancelBeforeAnswer) => {
    const connection = {
        onAudioRtp: new Subject<RtpPacket>(),
        onVideoRtp: new Subject<RtpPacket>(),
        onCallAnswered: new ReplaySubject<string>(1),
        onCallEnded: new ReplaySubject<void>(1),
        onError: new ReplaySubject<void>(1),
        activateCameraSpeaker: vi.fn(),
        sendAudioPacket: vi.fn(),
        requestKeyFrame: vi.fn(),
        stop: vi.fn(),
      },
      session = new StreamingSession(
        { name: "Fictional shared camera" },
        connection,
      ),
      stopSignal = new ReplaySubject<void>(1),
      onExit = vi.fn(),
      onEnded = vi.fn(),
      ended = session.onCallEnded.subscribe(onEnded);
    if (!cancelBeforeAnswer) {
      connection.onCallAnswered.next(
        [
          "v=0",
          "o=- 0 0 IN IP4 127.0.0.1",
          "s=synthetic audio",
          "t=0 0",
          "m=audio 9998 RTP/AVP 0",
          "c=IN IP4 127.0.0.1",
          "a=rtpmap:0 PCMU/8000",
          "",
        ].join("\r\n"),
      );
    }
    try {
      const transcoding = session.startTranscoding(
        {
          video: false,
          audio: ["-acodec", "copy"],
          output: ["-f", "null", "-"],
        },
        { stopSignal, onExit },
      );
      if (cancelBeforeAnswer) {
        stopSignal.next();
      }
      await transcoding;
      expect(created).toHaveBeenCalledTimes(cancelBeforeAnswer ? 0 : 1);
      if (!cancelBeforeAnswer) {
        expect(session.onAudioRtp.observed).toBe(true);
        stopSignal.next();
        expect(stopped).toHaveBeenCalledTimes(1);
        expect(onExit).toHaveBeenCalledTimes(1);
      } else {
        expect(stopped).not.toHaveBeenCalled();
        expect(onExit).not.toHaveBeenCalled();
      }
      expect(session.onAudioRtp.observed).toBe(false);
      expect(connection.stop).not.toHaveBeenCalled();
      expect(onEnded).not.toHaveBeenCalled();
    } finally {
      stopSignal.next();
      session.stop();
      ended.unsubscribe();
    }
  },
  10_000,
);
