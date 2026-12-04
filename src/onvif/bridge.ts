import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import { Subscription } from "rxjs";
import type { RingCamera } from "#ring";
import { CameraAuth } from "./auth.ts";
import {
  ringProfileLevelId,
  validateOnvifConfig,
  type OnvifConfig,
} from "./config.ts";
import { OnvifServer, xml } from "./server.ts";
import { RtspServer, type VideoSource } from "./rtsp.ts";
import { cameraSessions, type CameraSessions } from "../camera-sessions.ts";
import { createTranscodedSessions } from "./transcoded-video.ts";

export class OnvifBridge {
  private readonly services: {
    onvif: OnvifServer;
    rtsp: RtspServer;
    transcodedSessions?: Pick<CameraSessions, "close">;
  }[] = [];
  private readonly subscriptions = new Subscription();
  private discovery?: Socket;
  private readonly config;
  private readonly cameras;
  private readonly log;
  private readonly sessionsForCamera;
  private readonly password;

  constructor(
    config: OnvifConfig,
    cameras: RingCamera[],
    log: { info(message: string): void; error(message: string): void },
    sessionsForCamera = cameraSessions,
    password?: string,
  ) {
    this.config = config;
    this.cameras = cameras;
    this.log = log;
    this.sessionsForCamera = sessionsForCamera;
    this.password = password;
  }

  async start() {
    const password = validateOnvifConfig(this.config, this.password),
      addresses = new Set(
        Object.values(networkInterfaces()).flatMap(
          (entries) => entries?.map((entry) => entry.address) || [],
        ),
      );
    for (const config of this.config.cameras) {
      if (config.address.startsWith("127.")) {
        this.log.info(
          "ONVIF is bound to loopback for local testing only; Protect on another host cannot reach this address.",
        );
      }
      if (!addresses.has(config.address)) {
        throw new Error(
          `ONVIF address ${config.address} is not assigned to this host; no network settings were changed`,
        );
      }
      if (!this.cameras.some((camera) => camera.id === config.cameraId)) {
        throw new Error(
          `ONVIF cameraId ${config.cameraId} was not found in the configured Ring locations`,
        );
      }
    }
    try {
      for (const config of this.config.cameras) {
        const camera = this.cameras.find(
            (entry) => entry.id === config.cameraId,
          )!,
          auth = new CameraAuth(this.config.username, password),
          logError = (message: string) =>
            this.log.error(`ONVIF camera ${camera.id}: ${message}`),
          sessions = this.sessionsForCamera(
            camera,
            ringProfileLevelId(config.resolution),
          ),
          transcodedSessions = config.transcodeVideo
            ? createTranscodedSessions(sessions, config.frameRate, logError)
            : undefined,
          source: VideoSource = transcodedSessions || sessions,
          onvif = new OnvifServer(camera, config, auth, logError),
          rtsp = new RtspServer(source, auth, logError);
        this.services.push({ onvif, rtsp, transcodedSessions });
        this.subscriptions.add(
          camera.onMotionDetected.subscribe((motion) =>
            onvif.setMotion(motion),
          ),
        );
        await rtsp.listen(config.rtspPort, config.address);
        await onvif.listen();
        this.log.info(
          `Experimental ONVIF camera ${camera.id}: ${onvif.base}/onvif/device_service (video only, H.264)`,
        );
      }
      if (this.config.discovery) {
        await this.startDiscovery();
      }
      this.log.info(
        "ONVIF streaming remains Ring-cloud dependent. Verify repeated motion events while Protect is connected; continuous streaming can suppress Ring motion notifications.",
      );
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async startDiscovery() {
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    this.discovery = socket;
    socket.on("error", (error) =>
      this.log.error(`ONVIF discovery error: ${error.message}`),
    );
    let responses = 0,
      windowStart = Date.now();
    socket.on("message", (message, remote) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        responses = 0;
        windowStart = now;
      }
      if (
        message.length > 8192 ||
        responses >= 10 ||
        !/<(?:\w+:)?Probe(?:\s|>)/.test(message.toString())
      ) {
        return;
      }
      responses++;
      const requestId = /<(?:\w+:)?MessageID(?:\s[^>]*)?>([^<]{1,256})<\//.exec(
        message.toString(),
      )?.[1];
      if (!requestId || /<!DOCTYPE|<!ENTITY/i.test(message.toString())) {
        return;
      }
      for (const { onvif } of this.services) {
        const reply = `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl"><s:Header><a:MessageID>urn:uuid:${randomUUID()}</a:MessageID><a:RelatesTo>${xml(requestId)}</a:RelatesTo><a:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:To><a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches</a:Action></s:Header><s:Body><d:ProbeMatches><d:ProbeMatch><a:EndpointReference><a:Address>urn:uuid:${onvif.uuid}</a:Address></a:EndpointReference><d:Types>dn:NetworkVideoTransmitter</d:Types><d:Scopes>${xml(onvif.scopes)}</d:Scopes><d:XAddrs>${onvif.base}/onvif/device_service</d:XAddrs><d:MetadataVersion>1</d:MetadataVersion></d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>`;
        socket.send(reply, remote.port, remote.address, (error) => {
          if (error) {
            this.log.error(`ONVIF discovery response failed: ${error.message}`);
          }
        });
      }
    });
    socket.bind(3702, "0.0.0.0");
    await once(socket, "listening");
    for (const address of new Set(
      this.config.cameras.map((camera) => camera.address),
    )) {
      socket.addMembership("239.255.255.250", address);
    }
  }

  async close() {
    this.subscriptions.unsubscribe();
    if (this.discovery) {
      const socket = this.discovery;
      this.discovery = undefined;
      await new Promise<void>((resolve) => socket.close(() => resolve()));
    }
    await Promise.all(
      this.services.map(async ({ onvif, rtsp, transcodedSessions }) => {
        await Promise.all([onvif.close(), rtsp.close()]);
        await transcodedSessions?.close();
      }),
    );
    this.services.length = 0;
  }
}
