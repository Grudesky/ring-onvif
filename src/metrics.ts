import { performance } from "node:perf_hooks";
import { Subscription, type Observable } from "rxjs";
import { take } from "rxjs/operators";
import type { RtpPacket } from "werift";
import type { H264ProfileLevelId } from "./ring/streaming/peer-connection.ts";
import { CameraSessions } from "./camera-sessions.ts";

export function streamCounters() {
  return { activeStreams: 0, streamStarts: 0, rtpBytes: 0, rtpPackets: 0 };
}

export function measuredSessions<
  Session extends {
    onCallEnded: Observable<unknown>;
    onVideoRtp: Observable<RtpPacket>;
    stop(): void;
  },
>(
  camera: {
    startLiveCall(options?: {
      profileLevelId?: H264ProfileLevelId;
    }): Promise<Session>;
  },
  counters: ReturnType<typeof streamCounters>,
  profileLevelId: H264ProfileLevelId = "42e029",
) {
  return new CameraSessions({
    async startLiveCall() {
      const session = await camera.startLiveCall({ profileLevelId }),
        subscriptions = new Subscription();
      counters.streamStarts++;
      counters.activeStreams++;
      subscriptions.add(
        session.onVideoRtp.subscribe((packet) => {
          counters.rtpPackets++;
          counters.rtpBytes += packet.serialize().length;
        }),
      );
      subscriptions.add(
        session.onCallEnded.pipe(take(1)).subscribe(() => {
          counters.activeStreams--;
          subscriptions.unsubscribe();
        }),
      );
      return session;
    },
  });
}

export function processMeter(counters: ReturnType<typeof streamCounters>) {
  let time = performance.now(),
    cpu = process.cpuUsage(),
    bytes = counters.rtpBytes;
  return () => {
    const now = performance.now(),
      elapsedMs = now - time,
      usage = process.cpuUsage(),
      sample = {
        event: "metrics" as const,
        pid: process.pid,
        elapsedMs,
        cpuPercentOfOneCore:
          (100 * (usage.user + usage.system - cpu.user - cpu.system)) /
          (elapsedMs * 1000),
        rssMiB: process.memoryUsage().rss / 1024 / 1024,
        rtpMbps: ((counters.rtpBytes - bytes) * 8) / (elapsedMs * 1000),
        ...counters,
      };
    time = now;
    cpu = usage;
    bytes = counters.rtpBytes;
    return sample;
  };
}
