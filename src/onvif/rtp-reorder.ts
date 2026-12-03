import type { RtpPacket } from "werift";

const maxBufferedPackets = 256,
  maxWaitMs = 50;

function distance(sequence: number, expected: number) {
  return (sequence - expected + 0x10000) & 0xffff;
}

export class RtpReorderBuffer {
  private readonly pending = new Map<number, RtpPacket>();
  private expected?: number;
  private ssrc?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private readonly forward;
  private readonly logError;

  constructor(
    forward: (packet: RtpPacket) => void,
    logError: (message: string) => void,
  ) {
    this.forward = forward;
    this.logError = logError;
  }

  push(packet: RtpPacket) {
    if (this.stopped) {
      return;
    }
    const { sequenceNumber, ssrc } = packet.header;
    if (this.ssrc !== undefined && this.ssrc !== ssrc) {
      this.cancelTimer();
      this.pending.clear();
      this.expected = undefined;
      this.logError("RTSP video source changed; packet ordering was reset");
    }
    this.ssrc = ssrc;
    this.expected ??= sequenceNumber;

    const ahead = distance(sequenceNumber, this.expected);
    if (ahead >= 0x8000) {
      return;
    }
    if (ahead === 0) {
      this.deliver(packet);
      let next = this.pending.get(this.expected!);
      while (next && !this.stopped) {
        this.pending.delete(this.expected!);
        this.deliver(next);
        next = this.pending.get(this.expected!);
      }
      if (!this.pending.size) {
        this.cancelTimer();
      }
      return;
    }

    if (this.pending.has(sequenceNumber)) {
      return;
    }
    this.pending.set(sequenceNumber, packet);
    if (this.pending.size >= maxBufferedPackets) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), maxWaitMs).unref();
    }
  }

  private deliver(packet: RtpPacket) {
    this.expected = (packet.header.sequenceNumber + 1) & 0xffff;
    this.forward(packet);
  }

  private flush() {
    this.cancelTimer();
    if (this.expected === undefined || !this.pending.size) {
      return;
    }
    const firstExpected = this.expected,
      packets = [...this.pending.values()].sort(
        (a, b) =>
          distance(a.header.sequenceNumber, firstExpected) -
          distance(b.header.sequenceNumber, firstExpected),
      );
    this.pending.clear();
    let missing = 0;
    for (const packet of packets) {
      if (this.stopped) {
        break;
      }
      missing += distance(packet.header.sequenceNumber, this.expected!);
      this.deliver(packet);
    }
    if (missing) {
      this.logError(
        `RTSP video skipped ${missing} missing RTP packet${missing === 1 ? "" : "s"}`,
      );
    }
  }

  private cancelTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  close() {
    this.stopped = true;
    this.cancelTimer();
    this.pending.clear();
  }
}
