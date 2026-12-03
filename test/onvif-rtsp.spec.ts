import { createConnection, type Socket } from "node:net";
import { once } from "node:events";
import { ReplaySubject, Subject, Subscription } from "rxjs";
import { RtpHeader, RtpPacket } from "werift";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CameraAuth } from "../src/onvif/auth.ts";
import { RtspServer, parameterSets } from "../src/onvif/rtsp.ts";
import { authorization } from "./onvif-helpers.ts";

class Client {
  private buffer = Buffer.alloc(0);
  readonly responses = new ReplaySubject<string>();
  readonly frames: Buffer[] = [];
  private sequence = 0;
  private readonly socket;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (data) => {
      this.buffer = Buffer.concat([
        this.buffer,
        Buffer.isBuffer(data) ? data : Buffer.from(data),
      ]);
      while (this.buffer.length) {
        if (this.buffer[0] === 0x24) {
          if (
            this.buffer.length < 4 ||
            this.buffer.length < this.buffer.readUInt16BE(2) + 4
          ) {
            return;
          }
          const length = this.buffer.readUInt16BE(2) + 4;
          this.frames.push(this.buffer.subarray(0, length));
          this.buffer = this.buffer.subarray(length);
          continue;
        }
        const end = this.buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          return;
        }
        const header = this.buffer.subarray(0, end).toString(),
          length = Number(/Content-Length: (\d+)/i.exec(header)?.[1] || 0);
        if (this.buffer.length < end + 4 + length) {
          return;
        }
        this.responses.next(
          this.buffer.subarray(0, end + 4 + length).toString(),
        );
        this.buffer = this.buffer.subarray(end + 4 + length);
      }
    });
  }

  request(
    method: string,
    uri: string,
    auth?: CameraAuth,
    headers: Record<string, string> = {},
  ) {
    const cseq = String(++this.sequence),
      response = new Promise<string>((resolve, reject) => {
        const subscription = new Subscription(),
          timer = setTimeout(() => {
            subscription.unsubscribe();
            reject(new Error(`RTSP ${method} timed out`));
          }, 3000);
        subscription.add(
          this.responses.subscribe((value) => {
            if (value.includes(`CSeq: ${cseq}\r\n`)) {
              clearTimeout(timer);
              subscription.unsubscribe();
              resolve(value);
            }
          }),
        );
      });
    this.socket.write(
      `${method} ${uri} RTSP/1.0\r\nCSeq: ${cseq}\r\n${auth ? `Authorization: ${authorization(auth, method, uri)}\r\n` : ""}${Object.entries(
        headers,
      )
        .map(([key, value]) => `${key}: ${value}\r\n`)
        .join("")}\r\n`,
    );
    return response;
  }
}

describe("authenticated Ring RTSP output", () => {
  let server: RtspServer,
    socket: Socket,
    client: Client,
    uri: string,
    auth: CameraAuth;
  const onVideoRtp = new Subject<RtpPacket>(),
    release = vi.fn(),
    errors = vi.fn(),
    packet = (payload: Buffer, sequenceNumber = 1) =>
      new RtpPacket(
        new RtpHeader({
          payloadType: 102,
          ssrc: 1234,
          sequenceNumber,
          timestamp: 90000,
        }),
        payload,
      ),
    session = {
      onVideoRtp,
      onCallEnded: new ReplaySubject<void>(),
      requestKeyFrame: vi.fn(() => {
        onVideoRtp.next(
          packet(Buffer.from("6742c01eda0280b7fe05050502", "hex")),
        );
        onVideoRtp.next(packet(Buffer.from("68ce3c80", "hex"), 2));
      }),
    },
    acquire = vi.fn(() => Promise.resolve({ session, release }));

  beforeEach(async () => {
    release.mockClear();
    errors.mockClear();
    acquire.mockClear();
    auth = new CameraAuth("protect", "fictional-password-only");
    server = new RtspServer({ acquire }, auth, errors);
    await server.listen(0, "127.0.0.1");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test RTSP listener did not bind");
    }
    uri = `rtsp://127.0.0.1:${address.port}/stream`;
    socket = createConnection(address.port, "127.0.0.1");
    await once(socket, "connect");
    client = new Client(socket);
  });

  afterEach(async () => {
    socket.destroy();
    await server.close();
  });

  it("does not open a Ring stream before authenticating", async () => {
    expect(await client.request("DESCRIBE", uri)).toContain("401 Unauthorized");
    expect(acquire).not.toHaveBeenCalled();
    expect(await client.request("DESCRIBE", uri, auth)).toContain(
      "a=rtpmap:96 H264/90000",
    );
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("streams interleaved RTP without modifying shared Ring packets and releases on teardown", async () => {
    expect(await client.request("DESCRIBE", uri, auth)).toContain(
      "sprop-parameter-sets=",
    );
    expect(
      await client.request("SETUP", uri + "/trackID=0", auth, {
        Transport: "RTP/AVP;unicast;client_port=4000-4001",
      }),
    ).toContain("461 Unsupported Transport");
    const setup = await client.request("SETUP", uri + "/trackID=0", auth, {
        Transport: "RTP/AVP/TCP;unicast;interleaved=2-3",
      }),
      sessionId = /Session: ([^;\r]+)/.exec(setup)![1];
    expect(
      await client.request("PLAY", uri, auth, { Session: "wrong" }),
    ).toContain("454 Session Not Found");
    expect(
      await client.request("PLAY", uri, auth, { Session: sessionId }),
    ).toContain("200 OK");
    const original = packet(Buffer.from([0x65, 1, 2, 3]), 3);
    onVideoRtp.next(original);
    await vi.waitFor(() =>
      expect(
        client.frames.some(
          (frame) =>
            frame[1] === 2 &&
            RtpPacket.deSerialize(frame.subarray(4)).payload.equals(
              original.payload,
            ),
        ),
      ).toBe(true),
    );
    const video = client.frames
      .filter((frame) => frame[1] === 2)
      .map((frame) => RtpPacket.deSerialize(frame.subarray(4)));
    expect(video.some((value) => value.payload.equals(original.payload))).toBe(
      true,
    );
    expect(video.every((value) => value.header.payloadType === 96)).toBe(true);
    expect(original.header.payloadType).toBe(102);
    expect(
      client.frames.some((frame) => frame[1] === 3 && frame[5] === 200),
    ).toBe(true);
    expect(
      await client.request("TEARDOWN", uri, auth, { Session: sessionId }),
    ).toContain("200 OK");
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  });

  it("extracts H.264 parameter sets from aggregated packets and ignores truncated data", () => {
    const sps = Buffer.from([0x67, 1, 2]),
      pps = Buffer.from([0x68, 3]),
      stap = Buffer.concat([
        Buffer.from([24, 0, sps.length]),
        sps,
        Buffer.from([0, pps.length]),
        pps,
      ]);
    expect(parameterSets(stap)).toEqual([sps, pps]);
    expect(parameterSets(Buffer.from([24, 0, 20, 1]))).toEqual([]);
  });

  it("releases Ring video if the RTSP client disconnects without teardown", async () => {
    await client.request("DESCRIBE", uri, auth);
    socket.destroy();
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  });
});
