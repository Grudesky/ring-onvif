import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { Subscription } from "rxjs";
import { RtpPacket, type RtpHeader } from "werift";
import type { StreamingSession } from "#ring/streaming/streaming-session";
import type { CameraAuth } from "./auth.ts";
import { RtpReorderBuffer } from "./rtp-reorder.ts";

export interface VideoSource {
  acquire(): Promise<{
    session: Pick<
      StreamingSession,
      "onVideoRtp" | "onCallEnded" | "requestKeyFrame"
    >;
    release(): void;
  }>;
}

export function parameterSets(payload: Buffer) {
  const type = payload[0] & 31;
  if (type === 7 || type === 8) {
    return [payload];
  }
  const result: Buffer[] = [];
  if (type === 24) {
    for (let offset = 1; offset + 2 <= payload.length;) {
      const length = payload.readUInt16BE(offset);
      offset += 2;
      if (!length || offset + length > payload.length) {
        break;
      }
      const nal = payload.subarray(offset, offset + length);
      if ([7, 8].includes(nal[0] & 31)) {
        result.push(nal);
      }
      offset += length;
    }
  }
  return result;
}

export class RtpFrameClock {
  private sourceTimestamp?: number;
  private sourceSsrc?: number;
  private frameEnded = true;
  private initialTimestamp?: number;
  private initialArrival?: number;
  private frameTimestamp = 0;
  private previousTimestamp?: number;

  timestamp(
    header: Pick<RtpHeader, "timestamp" | "ssrc" | "marker">,
    arrival: number,
  ) {
    if (
      this.frameEnded ||
      this.sourceTimestamp !== header.timestamp ||
      this.sourceSsrc !== header.ssrc
    ) {
      if (this.initialTimestamp === undefined) {
        this.initialTimestamp = header.timestamp;
        this.initialArrival = arrival;
      }
      let next = this.at(arrival);
      if (this.previousTimestamp !== undefined) {
        const advance = (next - this.previousTimestamp) >>> 0;
        if (advance === 0 || advance >= 0x80000000) {
          next = (this.previousTimestamp + 1) >>> 0;
        }
      }
      this.frameTimestamp = next;
      this.previousTimestamp = next;
      this.sourceTimestamp = header.timestamp;
      this.sourceSsrc = header.ssrc;
    }
    this.frameEnded = header.marker;
    return this.frameTimestamp;
  }

  at(arrival: number) {
    if (
      this.initialTimestamp === undefined ||
      this.initialArrival === undefined
    ) {
      throw new Error("RTSP video clock has not started");
    }
    return (
      (this.initialTimestamp +
        Math.round((arrival - this.initialArrival) * 90)) >>>
      0
    );
  }
}

export class RtspServer {
  private readonly clients = new Map<Socket, () => void>();
  private readonly server;

  constructor(
    source: VideoSource,
    auth: CameraAuth,
    logError: (message: string) => void,
  ) {
    this.server = createServer((socket) => {
      if (this.clients.size >= 16) {
        socket.end("RTSP/1.0 503 Service Unavailable\r\nCSeq: 0\r\n\r\n");
        return;
      }
      socket.setTimeout(60_000, () => socket.destroy());
      socket.setNoDelay();

      const sessionId = randomBytes(16).toString("hex"),
        subscriptions = new Subscription(),
        arrivals = new WeakMap<RtpPacket, number>(),
        frameClock = new RtpFrameClock();
      let buffer = Buffer.alloc(0),
        processing = false,
        closed = false,
        lease: Awaited<ReturnType<VideoSource["acquire"]>> | undefined,
        playing = false,
        setup = false,
        videoChannel = 0,
        rtcpChannel = 1,
        sps: Buffer | undefined,
        pps: Buffer | undefined,
        ready: (() => void) | undefined,
        packetCount = 0,
        octetCount = 0,
        lastReport = 0;

      const cleanup = () => {
          if (closed) {
            return;
          }
          closed = true;
          reorder.close();
          subscriptions.unsubscribe();
          lease?.release();
          this.clients.delete(socket);
        },
        sendFrame = (channel: number, packet: Buffer) => {
          if (closed || socket.writableLength > 2 * 1024 * 1024) {
            if (!closed) {
              logError("RTSP client disconnected: video consumer is too slow");
              socket.destroy();
            }
            return;
          }
          const header = Buffer.alloc(4);
          header[0] = 0x24;
          header[1] = channel;
          header.writeUInt16BE(packet.length, 2);
          socket.write(Buffer.concat([header, packet]));
        },
        forwardVideo = (packet: RtpPacket) => {
          const arrival = arrivals.get(packet);
          if (arrival === undefined) {
            logError("RTSP video packet is missing its arrival time");
            socket.destroy();
            return;
          }
          arrivals.delete(packet);
          // HomeKit uses its own payload type and SSRC. Never mutate the shared packet.
          const copy = RtpPacket.deSerialize(packet.serialize());
          copy.header.payloadType = 96;
          copy.header.timestamp = frameClock.timestamp(packet.header, arrival);
          sendFrame(videoChannel, copy.serialize());
          packetCount = (packetCount + 1) >>> 0;
          octetCount = (octetCount + copy.payload.length) >>> 0;
          const now = Date.now();
          if (now - lastReport >= 5000) {
            lastReport = now;
            const report = Buffer.alloc(28);
            report[0] = 0x80;
            report[1] = 200;
            report.writeUInt16BE(6, 2);
            report.writeUInt32BE(copy.header.ssrc, 4);
            report.writeUInt32BE(Math.floor(now / 1000) + 2_208_988_800, 8);
            report.writeUInt32BE(
              Math.floor(((now % 1000) / 1000) * 0x100000000),
              12,
            );
            report.writeUInt32BE(frameClock.at(performance.now()), 16);
            report.writeUInt32BE(packetCount, 20);
            report.writeUInt32BE(octetCount, 24);
            sendFrame(rtcpChannel, report);
          }
        },
        reorder = new RtpReorderBuffer(forwardVideo, logError),
        connect = async () => {
          if (lease) {
            return;
          }
          const acquired = await source.acquire();
          if (closed) {
            acquired.release();
            throw new Error(
              "RTSP client disconnected during camera connection",
            );
          }
          lease = acquired;
          subscriptions.add(
            acquired.session.onCallEnded.subscribe(() => {
              logError("RTSP stream ended upstream; client must reconnect");
              socket.destroy();
            }),
          );
          subscriptions.add(
            acquired.session.onVideoRtp.subscribe((packet) => {
              for (const nal of parameterSets(packet.payload)) {
                if ((nal[0] & 31) === 7) {
                  sps = Buffer.from(nal);
                } else {
                  pps = Buffer.from(nal);
                }
              }
              if (sps && pps) {
                ready?.();
              }
              if (!playing) {
                return;
              }
              arrivals.set(packet, performance.now());
              reorder.push(packet);
            }),
          );
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                ready = undefined;
                reject(
                  new Error("Timed out waiting for Ring H.264 parameter sets"),
                );
              }, 15_000),
              ended = () => {
                clearTimeout(timer);
                ready = undefined;
                reject(
                  new Error("Camera connection closed before video was ready"),
                );
              };
            socket.once("close", ended);
            ready = () => {
              clearTimeout(timer);
              socket.removeListener("close", ended);
              ready = undefined;
              resolve();
            };
            acquired.session.requestKeyFrame();
          });
        },
        handle = async (text: string) => {
          const [line, ...lines] = text.split("\r\n"),
            [method, uri, version] = line.split(" "),
            headers: Record<string, string> = {};
          for (const value of lines) {
            const index = value.indexOf(":");
            if (index > 0) {
              headers[value.slice(0, index).toLowerCase()] = value
                .slice(index + 1)
                .trim();
            }
          }
          const cseq = /^\d{1,10}$/.test(headers.cseq) ? headers.cseq : "0",
            respond = (
              status: string,
              extra: Record<string, string> = {},
              body = "",
            ) => {
              if (closed) {
                return;
              }
              socket.write(
                `RTSP/1.0 ${status}\r\nCSeq: ${cseq}\r\n${Object.entries(extra)
                  .map(([key, value]) => `${key}: ${value}\r\n`)
                  .join(
                    "",
                  )}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
              );
            };
          if (
            version !== "RTSP/1.0" ||
            !uri ||
            !/^\d{1,10}$/.test(headers.cseq)
          ) {
            respond("400 Bad Request");
            return;
          }
          if (!auth.authorize(headers.authorization, method, uri, true)) {
            if (headers.authorization) {
              logError(
                `RTSP authentication failed: ${auth.describeFailure(headers.authorization, method, uri)}`,
              );
            }
            respond("401 Unauthorized", {
              "WWW-Authenticate": auth.challenge(),
            });
            return;
          }
          let url: URL;
          try {
            url = new URL(uri);
          } catch {
            respond("400 Bad Request");
            return;
          }
          if (
            !["/stream", "/stream/", "/stream/trackID=0"].includes(url.pathname)
          ) {
            respond("404 Not Found");
            return;
          }
          if (method === "OPTIONS") {
            respond("200 OK", {
              Public: "OPTIONS, DESCRIBE, SETUP, PLAY, GET_PARAMETER, TEARDOWN",
            });
          } else if (method === "DESCRIBE") {
            try {
              await connect();
              if (!sps || !pps) {
                throw new Error("Ring did not provide H.264 parameter sets");
              }
              const base = `${url.origin.replace("null", `rtsp://${url.host}`)}/stream/`,
                sdp = [
                  "v=0",
                  "o=- 0 0 IN IP4 127.0.0.1",
                  "s=Ring camera",
                  "c=IN IP4 0.0.0.0",
                  "t=0 0",
                  "a=control:*",
                  "m=video 0 RTP/AVP 96",
                  "a=rtpmap:96 H264/90000",
                  `a=fmtp:96 packetization-mode=1;profile-level-id=${sps.subarray(1, 4).toString("hex")};sprop-parameter-sets=${sps.toString("base64")},${pps.toString("base64")}`,
                  "a=control:trackID=0",
                  "",
                ].join("\r\n");
              respond(
                "200 OK",
                { "Content-Type": "application/sdp", "Content-Base": base },
                sdp,
              );
            } catch (error) {
              logError(
                `RTSP video unavailable: ${error instanceof Error ? error.message : "unknown error"}`,
              );
              respond("503 Service Unavailable", { "Retry-After": "5" });
              socket.end();
            }
          } else if (method === "SETUP") {
            const transport = headers.transport || "",
              channels = /interleaved=(\d+)-(\d+)/i.exec(transport);
            if (
              !/^RTP\/AVP\/TCP(?:;|$)/i.test(transport) ||
              !channels ||
              Number(channels[1]) > 254 ||
              Number(channels[2]) !== Number(channels[1]) + 1
            ) {
              respond("461 Unsupported Transport");
              return;
            }
            if (!lease) {
              respond("455 Method Not Valid in This State");
              return;
            }
            videoChannel = Number(channels[1]);
            rtcpChannel = Number(channels[2]);
            setup = true;
            respond("200 OK", {
              Transport: `RTP/AVP/TCP;unicast;interleaved=${videoChannel}-${rtcpChannel}`,
              Session: `${sessionId};timeout=60`,
            });
          } else if (["PLAY", "GET_PARAMETER", "TEARDOWN"].includes(method)) {
            if (!setup || headers.session?.split(";")[0] !== sessionId) {
              respond("454 Session Not Found");
              return;
            }
            respond("200 OK", { Session: sessionId });
            if (method === "PLAY") {
              playing = true;
              lease?.session.requestKeyFrame();
            } else if (method === "TEARDOWN") {
              playing = false;
              cleanup();
              socket.end();
            }
          } else {
            respond("405 Method Not Allowed");
          }
        },
        processBuffer = async () => {
          if (processing) {
            return;
          }
          processing = true;
          try {
            while (!closed && buffer.length) {
              if (buffer[0] === 0x24) {
                if (
                  buffer.length < 4 ||
                  buffer.length < 4 + buffer.readUInt16BE(2)
                ) {
                  break;
                }
                buffer = buffer.subarray(4 + buffer.readUInt16BE(2));
                continue;
              }
              const end = buffer.indexOf("\r\n\r\n");
              if (end < 0) {
                break;
              }
              const text = buffer.subarray(0, end).toString(),
                lengthHeader = /\r\nContent-Length:\s*(\d+)/i.exec(text),
                length = lengthHeader ? Number(lengthHeader[1]) : 0;
              if (length > 65_536) {
                throw new Error("RTSP request body is too large");
              }
              if (buffer.length < end + 4 + length) {
                break;
              }
              buffer = buffer.subarray(end + 4 + length);
              await handle(text);
            }
          } catch (error) {
            logError(
              `RTSP request failed: ${error instanceof Error ? error.message : "unknown error"}`,
            );
            socket.destroy();
          } finally {
            processing = false;
          }
        };

      this.clients.set(socket, cleanup);
      socket.on("data", (data) => {
        const incoming = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buffer.length + incoming.length > 131_072) {
          logError(
            "RTSP client disconnected: request buffer exceeded its limit",
          );
          socket.destroy();
          return;
        }
        buffer = Buffer.concat([buffer, incoming]);
        processBuffer().catch((error: unknown) => {
          logError(`RTSP processing failed: ${String(error)}`);
          socket.destroy();
        });
      });
      socket.on("error", (error) =>
        logError(`RTSP socket error: ${error.message}`),
      );
      socket.once("close", cleanup);
      socket.once("end", cleanup);
    });
    this.server.on("error", (error) =>
      logError(`RTSP listener error: ${error.message}`),
    );
  }

  async listen(port: number, address: string) {
    this.server.listen(port, address);
    await once(this.server, "listening");
  }

  address() {
    return this.server.address();
  }

  async close() {
    for (const [client, cleanup] of this.clients) {
      cleanup();
      client.destroy();
    }
    if (this.server.listening) {
      await new Promise<void>((resolve, reject) =>
        this.server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
}
