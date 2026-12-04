import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { FfmpegProcess, RtpSplitter } from "@homebridge/camera-utils";
import {
  firstValueFrom,
  merge,
  ReplaySubject,
  Subject,
  Subscription,
  type Observable,
} from "rxjs";
import { concatMap, map, take, timeout } from "rxjs/operators";
import { RtpPacket } from "werift";
import { CameraSessions } from "../camera-sessions.ts";
import { getFfmpegPath } from "../ring/ffmpeg.ts";
import type { StreamingSession } from "../ring/streaming/streaming-session.ts";
import { logDebug } from "../ring/util.ts";

type SourceSession = Pick<
  StreamingSession,
  | "onCallAnswered"
  | "onCallEnded"
  | "onVideoRtp"
  | "requestKeyFrame"
  | "reservePort"
>;

export interface TranscodedVideoSession {
  onVideoRtp: Subject<RtpPacket>;
  onCallEnded: ReplaySubject<void>;
  requestKeyFrame(): void;
  stop(): void;
}

type UpstreamSession = SourceSession & {
  onCallEnded: Observable<unknown>;
  stop(): void;
};

export function getVideoInputSdp(answer: string, port: number) {
  const section = answer
      .split(/\r?\n(?=m=)/)
      .find((entry) => entry.startsWith("m=video ")),
    payloads = section?.match(/^m=video \d+ \S+ (.+)$/m)?.[1]?.split(/\s+/),
    mapping = section?.match(/^a=rtpmap:(\d+) H264\/90000\b/im),
    payloadType = mapping?.[1];
  if (!section || !payloadType || !payloads?.includes(payloadType)) {
    throw new Error("Ring did not negotiate an H.264 video stream");
  }
  const fmtp = section.match(
    new RegExp(`^a=fmtp:${payloadType}\\s+(.+)$`, "im"),
  )?.[1];
  return [
    "v=0",
    "o=- 0 0 IN IP4 127.0.0.1",
    "s=Ring camera",
    "c=IN IP4 127.0.0.1",
    "t=0 0",
    `m=video ${port} RTP/AVP ${payloadType}`,
    `a=rtpmap:${payloadType} H264/90000`,
    `a=fmtp:${payloadType} ${fmtp || "packetization-mode=1"}`,
    "",
  ].join("\r\n");
}

export function x264Arguments(frameRate: number, outputPort: number) {
  const keyFrameInterval = Math.max(1, frameRate) * 2;
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-protocol_whitelist",
    "pipe,udp,rtp,file,crypto",
    "-f",
    "sdp",
    "-i",
    "pipe:",
    "-an",
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-preset",
    "ultrafast",
    "-tune",
    "zerolatency",
    "-profile:v",
    "baseline",
    "-pix_fmt",
    "yuv420p",
    // Uncapped ultrafast 4K output reached ~35 Mbps and overran Protect's RTSP reader.
    "-b:v",
    "8M",
    "-maxrate",
    "8M",
    "-bufsize",
    "8M",
    "-refs",
    "1",
    "-bf",
    "0",
    "-r",
    String(frameRate),
    "-g",
    String(keyFrameInterval),
    "-keyint_min",
    String(keyFrameInterval),
    "-sc_threshold",
    "0",
    "-x264-params",
    "slices=1:repeat-headers=1:ref=1",
    "-f",
    "rtp",
    "-payload_type",
    "96",
    `rtp://127.0.0.1:${outputPort}?pkt_size=1200`,
  ];
}

export async function startX264VideoSession(
  source: SourceSession,
  frameRate: number,
  reportError: (message: string) => void,
): Promise<TranscodedVideoSession> {
  const output = {
    onVideoRtp: new Subject<RtpPacket>(),
    onCallEnded: new ReplaySubject<void>(1),
  };
  const inputForwarder = new RtpSplitter();
  let outputSocket: Socket | undefined,
    outputSocketListening = false,
    ffmpeg: FfmpegProcess | undefined,
    stopping = false;
  const forwarding = new Subscription(),
    stop = () => {
      if (stopping) return;
      stopping = true;
      forwarding.unsubscribe();
      ffmpeg?.stop();
      inputForwarder.close();
      if (outputSocketListening) {
        outputSocketListening = false;
        outputSocket?.close();
      }
      output.onVideoRtp.complete();
      output.onCallEnded.next();
      output.onCallEnded.complete();
    };

  try {
    const answer = await firstValueFrom(
        merge(
          source.onCallAnswered,
          source.onCallEnded.pipe(map(() => undefined)),
        ).pipe(take(1), timeout({ first: 15_000 })),
      ),
      videoPort = await source.reservePort();
    if (!answer) {
      throw new Error("Ring ended before answering the video request");
    }
    outputSocket = createSocket("udp4");
    outputSocket.on("message", (message) => {
      if (stopping) return;
      try {
        output.onVideoRtp.next(RtpPacket.deSerialize(message));
      } catch {
        reportError("FFmpeg produced an invalid RTP packet");
        stop();
      }
    });
    outputSocket.on("error", (error) => {
      if (stopping) return;
      reportError(`FFmpeg RTP output socket failed: ${error.message}`);
      stop();
    });
    outputSocket.bind(0, "127.0.0.1");
    await once(outputSocket, "listening");
    outputSocketListening = true;
    outputSocket.setRecvBufferSize(4 * 1024 * 1024);
    const address = outputSocket.address();
    if (typeof address === "string") {
      throw new Error("Unable to determine FFmpeg RTP output port");
    }
    const outputPort = address.port,
      inputSdp = getVideoInputSdp(answer, videoPort);
    ffmpeg = new FfmpegProcess({
      ffmpegArgs: x264Arguments(frameRate, outputPort),
      ffmpegPath: getFfmpegPath(),
      exitCallback: () => {
        if (!stopping) {
          reportError("FFmpeg x264 transcoder exited unexpectedly");
          stop();
        }
      },
      logLabel: "Ring ONVIF x264",
      logger: { error: reportError, info: logDebug },
    });
    forwarding.add(
      source.onVideoRtp
        .pipe(
          concatMap((packet) =>
            inputForwarder.send(packet.serialize(), { port: videoPort }),
          ),
        )
        .subscribe({
          error: (error: Error) => {
            reportError(
              `Unable to forward Ring video to FFmpeg: ${error.message}`,
            );
            stop();
          },
        }),
    );
    forwarding.add(source.onCallEnded.pipe(take(1)).subscribe(stop));
    if (stopping) {
      throw new Error("Ring ended before the transcoder finished starting");
    }
    ffmpeg.writeStdin(inputSdp);
    source.requestKeyFrame();
    return {
      ...output,
      requestKeyFrame: () => source.requestKeyFrame(),
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}

export function createTranscodedSessions<Session extends UpstreamSession>(
  upstream: CameraSessions<Session>,
  frameRate: number,
  reportError: (message: string) => void,
  startTranscoding: (
    source: Session,
    frameRate: number,
    reportError: (message: string) => void,
  ) => Promise<TranscodedVideoSession> = startX264VideoSession,
) {
  return new CameraSessions<TranscodedVideoSession>({
    startLiveCall: async () => {
      const lease = await upstream.acquire();
      let session: TranscodedVideoSession;
      try {
        session = await startTranscoding(lease.session, frameRate, reportError);
      } catch (error) {
        lease.release();
        throw error;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        lease.release();
      };
      session.onCallEnded.pipe(take(1)).subscribe(release);
      return {
        onVideoRtp: session.onVideoRtp,
        onCallEnded: session.onCallEnded,
        requestKeyFrame: session.requestKeyFrame,
        stop() {
          session.stop();
          release();
        },
      };
    },
  });
}
