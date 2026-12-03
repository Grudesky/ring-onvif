import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { networkInterfaces } from "node:os";
import type { CameraAuth } from "./auth.ts";
import type { OnvifCameraConfig } from "./config.ts";

const namespaces =
    'xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:tev="http://www.onvif.org/ver10/events/wsdl" xmlns:wsnt="http://docs.oasis-open.org/wsn/b-2" xmlns:wsa="http://www.w3.org/2005/08/addressing" xmlns:tns1="http://www.onvif.org/ver10/topics"',
  parser = new XMLParser({
    removeNSPrefix: true,
    ignoreAttributes: false,
    parseTagValue: false,
  }),
  profile = "ring_main",
  videoSource = "ring_video",
  motionTopic = "tns1:RuleEngine/CellMotionDetector/Motion";

export function xml(value: string | number) {
  return String(value).replace(
    /[<>&"']/g,
    (character) =>
      ({
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        '"': "&quot;",
        "'": "&apos;",
      })[character]!,
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function text(value: unknown) {
  return typeof value === "string"
    ? value
    : typeof object(value)["#text"] === "string"
      ? String(object(value)["#text"])
      : "";
}

function duration(value: unknown, fallback: number, maximum: number) {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(
    text(value),
  );
  if (!match) {
    return fallback;
  }
  return Math.min(
    maximum,
    Math.max(
      0,
      Number(match[1] || 0) * 3600 +
        Number(match[2] || 0) * 60 +
        Number(match[3] || 0),
    ),
  );
}

interface MotionEvent {
  motion: boolean;
  time: string;
  operation: "Initialized" | "Changed";
}

interface PullPoint {
  expires: number;
  queue: MotionEvent[];
  wake?: () => void;
}

export interface OnvifCamera {
  id: number;
  name: string;
  model: string;
  getSnapshot(): Promise<Buffer>;
}

export class OnvifServer {
  readonly uuid;
  readonly scopes;
  private readonly server;
  private readonly subscriptions = new Map<string, PullPoint>();
  private motion = false;
  private readonly sweep;
  private readonly camera;
  private readonly config;
  private readonly auth;
  private readonly logError;

  constructor(
    camera: OnvifCamera,
    config: OnvifCameraConfig,
    auth: CameraAuth,
    logError: (message: string) => void,
  ) {
    this.camera = camera;
    this.config = config;
    this.auth = auth;
    this.logError = logError;
    const hash = createHash("sha256")
      .update(`ring-onvif:${camera.id}`)
      .digest("hex");
    this.uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    this.scopes = `onvif://www.onvif.org/type/video_encoder onvif://www.onvif.org/Profile/Streaming onvif://www.onvif.org/name/${encodeURIComponent(camera.name)}`;
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        logError(
          `ONVIF request failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
        if (!response.headersSent && !response.destroyed) {
          this.fault(response, "Receiver", "Camera service unavailable", 503);
        } else {
          response.destroy();
        }
      });
    });
    this.server.maxConnections = 32;
    this.server.requestTimeout = 20_000;
    this.server.headersTimeout = 10_000;
    this.server.on("error", (error) =>
      logError(`ONVIF listener error: ${error.message}`),
    );
    this.sweep = setInterval(() => this.expire(), 30_000).unref();
  }

  get base() {
    const address = this.server.address(),
      port =
        address && typeof address !== "string"
          ? address.port
          : this.config.onvifPort;
    return `http://${this.config.address}:${port}`;
  }

  private expire() {
    for (const [id, subscription] of this.subscriptions) {
      if (subscription.expires <= Date.now()) {
        this.subscriptions.delete(id);
        subscription.wake?.();
      }
    }
  }

  setMotion(motion: boolean) {
    if (this.motion === motion) {
      return;
    }
    this.motion = motion;
    this.expire();
    for (const subscription of this.subscriptions.values()) {
      subscription.queue.push({
        motion,
        time: new Date().toISOString(),
        operation: "Changed",
      });
      if (subscription.queue.length > 256) {
        subscription.queue.shift();
        this.logError(
          "ONVIF motion event queue overflow; oldest event discarded",
        );
      }
      subscription.wake?.();
    }
  }

  private send(
    response: ServerResponse,
    body: string,
    relatesTo = "",
    action = "",
  ) {
    if (response.destroyed) {
      return;
    }
    response.writeHead(200, {
      "Content-Type": "application/soap+xml; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(
      `<?xml version="1.0" encoding="UTF-8"?><s:Envelope ${namespaces}><s:Header>${relatesTo ? `<wsa:RelatesTo>${xml(relatesTo)}</wsa:RelatesTo>` : ""}${action ? `<wsa:Action>${xml(action)}</wsa:Action>` : ""}</s:Header><s:Body>${body}</s:Body></s:Envelope>`,
    );
  }

  private fault(
    response: ServerResponse,
    code: string,
    reason: string,
    status = 400,
  ) {
    response.writeHead(status, {
      "Content-Type": "application/soap+xml; charset=utf-8",
    });
    response.end(
      `<s:Envelope ${namespaces}><s:Body><s:Fault><s:Code><s:Value>s:${code}</s:Value></s:Code><s:Reason><s:Text xml:lang="en">${xml(reason)}</s:Text></s:Reason></s:Fault></s:Body></s:Envelope>`,
    );
  }

  private encoder() {
    const { width, height, frameRate } = this.config;
    return `<tt:Name>Ring H264</tt:Name><tt:UseCount>1</tt:UseCount><tt:Encoding>H264</tt:Encoding><tt:Resolution><tt:Width>${width}</tt:Width><tt:Height>${height}</tt:Height></tt:Resolution><tt:Quality>4</tt:Quality><tt:RateControl><tt:FrameRateLimit>${frameRate}</tt:FrameRateLimit><tt:EncodingInterval>1</tt:EncodingInterval><tt:BitrateLimit>4000</tt:BitrateLimit></tt:RateControl><tt:H264><tt:GovLength>${frameRate * 2}</tt:GovLength><tt:H264Profile>Baseline</tt:H264Profile></tt:H264><tt:Multicast><tt:Address><tt:Type>IPv4</tt:Type><tt:IPv4Address>0.0.0.0</tt:IPv4Address></tt:Address><tt:Port>0</tt:Port><tt:TTL>1</tt:TTL><tt:AutoStart>false</tt:AutoStart></tt:Multicast><tt:SessionTimeout>PT60S</tt:SessionTimeout>`;
  }

  private sourceConfig() {
    return `<tt:Name>Ring video</tt:Name><tt:UseCount>1</tt:UseCount><tt:SourceToken>${videoSource}</tt:SourceToken><tt:Bounds x="0" y="0" width="${this.config.width}" height="${this.config.height}"/>`;
  }

  private profileXml() {
    return `<trt:Profiles token="${profile}" fixed="true"><tt:Name>${xml(this.camera.name)}</tt:Name><tt:VideoSourceConfiguration token="ring_source">${this.sourceConfig()}</tt:VideoSourceConfiguration><tt:VideoEncoderConfiguration token="ring_encoder">${this.encoder()}</tt:VideoEncoderConfiguration></trt:Profiles>`;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const path = request.url || "",
      httpAuthenticated = this.auth.authorize(
        request.headers.authorization,
        request.method || "",
        path,
      );
    if (request.method === "GET" && path === "/snapshot.jpg") {
      if (!httpAuthenticated) {
        response
          .writeHead(401, { "WWW-Authenticate": this.auth.challenge() })
          .end();
        return;
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const image = await Promise.race([
        this.camera.getSnapshot(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Ring snapshot timed out")),
            15_000,
          );
        }),
      ]).finally(() => clearTimeout(timeout));
      if (image[0] !== 0xff || image[1] !== 0xd8) {
        throw new Error("Ring did not return a JPEG snapshot");
      }
      response.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "no-store",
      });
      response.end(image);
      return;
    }
    if (
      request.method !== "POST" ||
      !/^\/onvif\/(?:device_service|media_service|events_service|subscription\/[a-f0-9-]+)$/.test(
        path,
      )
    ) {
      response.writeHead(404).end();
      return;
    }
    let length = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      const data: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += data.length;
      if (length > 65_536) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(data);
    }
    const body = Buffer.concat(chunks).toString("utf8");
    if (
      /<!DOCTYPE|<!ENTITY/i.test(body) ||
      XMLValidator.validate(body) !== true
    ) {
      this.fault(response, "Sender", "Invalid SOAP XML");
      return;
    }
    const envelope = object(object(parser.parse(body)).Envelope),
      header = object(envelope.Header),
      token = object(object(header.Security).UsernameToken),
      password = object(token.Password),
      tokenAuthenticated =
        text(password["@_Type"]).endsWith("#PasswordDigest") &&
        this.auth.authorizeToken({
          Username: text(token.Username),
          Password: text(token.Password),
          Nonce: text(token.Nonce),
          Created: text(token.Created),
        }),
      operations = Object.entries(object(envelope.Body)).filter(
        ([key]) => !key.startsWith("@_"),
      ),
      [operation, rawArgs] = operations[0] || [],
      args = object(rawArgs);
    if (operations.length !== 1) {
      this.fault(response, "Sender", "Exactly one SOAP operation is required");
      return;
    }
    if (
      !httpAuthenticated &&
      !tokenAuthenticated &&
      operation !== "GetSystemDateAndTime"
    ) {
      response
        .writeHead(401, { "WWW-Authenticate": this.auth.challenge() })
        .end();
      return;
    }
    const relatesTo = text(header.MessageID),
      reply = (value: string, action = "") =>
        this.send(response, value, relatesTo, action),
      now = () => new Date().toISOString(),
      service = (name: string) => `${this.base}/onvif/${name}_service`;

    switch (operation) {
      case "GetSystemDateAndTime": {
        const date = new Date();
        reply(
          `<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime><tt:DateTimeType>NTP</tt:DateTimeType><tt:DaylightSavings>false</tt:DaylightSavings><tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone><tt:UTCDateTime><tt:Time><tt:Hour>${date.getUTCHours()}</tt:Hour><tt:Minute>${date.getUTCMinutes()}</tt:Minute><tt:Second>${date.getUTCSeconds()}</tt:Second></tt:Time><tt:Date><tt:Year>${date.getUTCFullYear()}</tt:Year><tt:Month>${date.getUTCMonth() + 1}</tt:Month><tt:Day>${date.getUTCDate()}</tt:Day></tt:Date></tt:UTCDateTime></tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>`,
        );
        break;
      }
      case "GetDeviceInformation":
        reply(
          `<tds:GetDeviceInformationResponse><tds:Manufacturer>Ring ONVIF</tds:Manufacturer><tds:Model>${xml(this.camera.model)}</tds:Model><tds:FirmwareVersion>0.1.0-experimental</tds:FirmwareVersion><tds:SerialNumber>ring-${this.camera.id}</tds:SerialNumber><tds:HardwareId>${this.uuid}</tds:HardwareId></tds:GetDeviceInformationResponse>`,
        );
        break;
      case "GetServices":
        reply(
          `<tds:GetServicesResponse>${[
            ["device", "http://www.onvif.org/ver10/device/wsdl"],
            ["media", "http://www.onvif.org/ver10/media/wsdl"],
            ["events", "http://www.onvif.org/ver10/events/wsdl"],
          ]
            .map(
              ([name, namespace]) =>
                `<tds:Service><tds:Namespace>${namespace}</tds:Namespace><tds:XAddr>${service(name)}</tds:XAddr><tds:Version><tt:Major>2</tt:Major><tt:Minor>0</tt:Minor></tds:Version></tds:Service>`,
            )
            .join("")}</tds:GetServicesResponse>`,
        );
        break;
      case "GetCapabilities":
        reply(
          `<tds:GetCapabilitiesResponse><tds:Capabilities><tt:Device><tt:XAddr>${service("device")}</tt:XAddr></tt:Device><tt:Media><tt:XAddr>${service("media")}</tt:XAddr><tt:StreamingCapabilities><tt:RTPMulticast>false</tt:RTPMulticast><tt:RTP_TCP>true</tt:RTP_TCP><tt:RTP_RTSP_TCP>true</tt:RTP_RTSP_TCP></tt:StreamingCapabilities></tt:Media><tt:Events><tt:XAddr>${service("events")}</tt:XAddr><tt:WSSubscriptionPolicySupport>false</tt:WSSubscriptionPolicySupport><tt:WSPullPointSupport>true</tt:WSPullPointSupport><tt:WSPausableSubscriptionManagerInterfaceSupport>false</tt:WSPausableSubscriptionManagerInterfaceSupport></tt:Events></tds:Capabilities></tds:GetCapabilitiesResponse>`,
        );
        break;
      case "GetScopes":
        reply(
          `<tds:GetScopesResponse>${this.scopes
            .split(" ")
            .map(
              (scope) =>
                `<tds:Scopes><tt:ScopeDef>Fixed</tt:ScopeDef><tt:ScopeItem>${xml(scope)}</tt:ScopeItem></tds:Scopes>`,
            )
            .join("")}</tds:GetScopesResponse>`,
        );
        break;
      case "GetHostname":
        reply(
          `<tds:GetHostnameResponse><tds:HostnameInformation><tt:FromDHCP>false</tt:FromDHCP><tt:Name>ring-${this.camera.id}</tt:Name></tds:HostnameInformation></tds:GetHostnameResponse>`,
        );
        break;
      case "GetNetworkInterfaces": {
        const mac = `02:${createHash("sha256").update(this.uuid).digest("hex").slice(0, 10).match(/../g)!.join(":")}`,
          network = Object.values(networkInterfaces())
            .flat()
            .find((entry) => entry?.address === this.config.address);
        if (!network?.cidr) {
          throw new Error(
            "Configured ONVIF address is no longer assigned to this host",
          );
        }
        const prefix = Number(network.cidr.split("/")[1]);
        reply(
          `<tds:GetNetworkInterfacesResponse><tds:NetworkInterfaces token="ring"><tt:Enabled>true</tt:Enabled><tt:Info><tt:Name>ring</tt:Name><tt:HwAddress>${mac}</tt:HwAddress><tt:MTU>1500</tt:MTU></tt:Info><tt:IPv4><tt:Enabled>true</tt:Enabled><tt:Config><tt:Manual><tt:Address>${this.config.address}</tt:Address><tt:PrefixLength>${prefix}</tt:PrefixLength></tt:Manual><tt:DHCP>false</tt:DHCP></tt:Config></tt:IPv4></tds:NetworkInterfaces></tds:GetNetworkInterfacesResponse>`,
        );
        break;
      }
      case "GetProfiles":
        reply(
          `<trt:GetProfilesResponse>${this.profileXml()}</trt:GetProfilesResponse>`,
        );
        break;
      case "GetProfile":
        if (text(args.ProfileToken) !== profile) {
          this.fault(response, "Sender", "Unknown profile token");
          break;
        }
        reply(
          `<trt:GetProfileResponse>${this.profileXml().replace(/trt:Profiles/g, "trt:Profile")}</trt:GetProfileResponse>`,
        );
        break;
      case "GetVideoSources":
        reply(
          `<trt:GetVideoSourcesResponse><trt:VideoSources token="${videoSource}"><tt:Framerate>${this.config.frameRate}</tt:Framerate><tt:Resolution><tt:Width>${this.config.width}</tt:Width><tt:Height>${this.config.height}</tt:Height></tt:Resolution></trt:VideoSources></trt:GetVideoSourcesResponse>`,
        );
        break;
      case "GetVideoSourceConfigurations":
        reply(
          `<trt:GetVideoSourceConfigurationsResponse><trt:Configurations token="ring_source">${this.sourceConfig()}</trt:Configurations></trt:GetVideoSourceConfigurationsResponse>`,
        );
        break;
      case "GetVideoEncoderConfigurations":
        reply(
          `<trt:GetVideoEncoderConfigurationsResponse><trt:Configurations token="ring_encoder">${this.encoder()}</trt:Configurations></trt:GetVideoEncoderConfigurationsResponse>`,
        );
        break;
      case "GetVideoEncoderConfigurationOptions":
        reply(
          `<trt:GetVideoEncoderConfigurationOptionsResponse><trt:Options><tt:QualityRange><tt:Min>4</tt:Min><tt:Max>4</tt:Max></tt:QualityRange><tt:H264><tt:ResolutionsAvailable><tt:Width>${this.config.width}</tt:Width><tt:Height>${this.config.height}</tt:Height></tt:ResolutionsAvailable><tt:GovLengthRange><tt:Min>${this.config.frameRate * 2}</tt:Min><tt:Max>${this.config.frameRate * 2}</tt:Max></tt:GovLengthRange><tt:FrameRateRange><tt:Min>${this.config.frameRate}</tt:Min><tt:Max>${this.config.frameRate}</tt:Max></tt:FrameRateRange><tt:EncodingIntervalRange><tt:Min>1</tt:Min><tt:Max>1</tt:Max></tt:EncodingIntervalRange><tt:H264ProfilesSupported>Baseline</tt:H264ProfilesSupported></tt:H264></trt:Options></trt:GetVideoEncoderConfigurationOptionsResponse>`,
        );
        break;
      case "GetVideoEncoderConfiguration":
        if (text(args.ConfigurationToken) !== "ring_encoder") {
          this.fault(response, "Sender", "Unknown encoder token");
          break;
        }
        reply(
          `<trt:GetVideoEncoderConfigurationResponse><trt:Configuration token="ring_encoder">${this.encoder()}</trt:Configuration></trt:GetVideoEncoderConfigurationResponse>`,
        );
        break;
      case "GetStreamUri":
      case "GetSnapshotUri": {
        if (text(args.ProfileToken) !== profile) {
          this.fault(response, "Sender", "Unknown profile token");
          break;
        }
        const stream = operation === "GetStreamUri",
          uri = stream
            ? `rtsp://${this.config.address}:${this.config.rtspPort}/stream`
            : `${this.base}/snapshot.jpg`;
        reply(
          `<trt:${operation}Response><trt:MediaUri><tt:Uri>${xml(uri)}</tt:Uri><tt:InvalidAfterConnect>false</tt:InvalidAfterConnect><tt:InvalidAfterReboot>false</tt:InvalidAfterReboot><tt:Timeout>PT60S</tt:Timeout></trt:MediaUri></trt:${operation}Response>`,
        );
        break;
      }
      case "GetEventProperties":
        reply(
          '<tev:GetEventPropertiesResponse xmlns:wstop="http://docs.oasis-open.org/wsn/t-1"><tev:TopicNamespaceLocation>http://www.onvif.org/onvif/ver10/topics/topicns.xml</tev:TopicNamespaceLocation><wsnt:FixedTopicSet>true</wsnt:FixedTopicSet><wstop:TopicSet><tns1:RuleEngine><CellMotionDetector><Motion wstop:topic="true"><tt:MessageDescription IsProperty="true"><tt:Source><tt:SimpleItemDescription Name="VideoSourceConfigurationToken" Type="tt:ReferenceToken"/></tt:Source><tt:Data><tt:SimpleItemDescription xmlns:xs="http://www.w3.org/2001/XMLSchema" Name="IsMotion" Type="xs:boolean"/></tt:Data></tt:MessageDescription></Motion></CellMotionDetector></tns1:RuleEngine></wstop:TopicSet><tev:TopicExpressionDialect>http://www.onvif.org/ver10/tev/topicExpression/ConcreteSet</tev:TopicExpressionDialect><tev:MessageContentFilterDialect>http://www.onvif.org/ver10/tev/messageContentFilter/ItemFilter</tev:MessageContentFilterDialect><tev:MessageContentSchemaLocation>http://www.onvif.org/onvif/ver10/schema/onvif.xsd</tev:MessageContentSchemaLocation></tev:GetEventPropertiesResponse>',
        );
        break;
      case "GetServiceCapabilities":
        if (path === "/onvif/events_service") {
          reply(
            '<tev:GetServiceCapabilitiesResponse><tev:Capabilities WSSubscriptionPolicySupport="false" WSPullPointSupport="true" WSPausableSubscriptionManagerInterfaceSupport="false" MaxNotificationProducers="0" MaxPullPoints="16" PersistentNotificationStorage="false"/></tev:GetServiceCapabilitiesResponse>',
          );
        } else if (path === "/onvif/media_service") {
          reply(
            '<trt:GetServiceCapabilitiesResponse><trt:Capabilities SnapshotUri="true"><trt:ProfileCapabilities MaximumNumberOfProfiles="1"/><trt:StreamingCapabilities RTPMulticast="false" RTP_TCP="true" RTP_RTSP_TCP="true"/></trt:Capabilities></trt:GetServiceCapabilitiesResponse>',
          );
        } else {
          reply(
            '<tds:GetServiceCapabilitiesResponse><tds:Capabilities><tds:Network IPFilter="false" ZeroConfiguration="false" IPVersion6="false" DynDNS="false"/><tds:Security TLS1.2="false" UsernameToken="true" HttpDigest="true"/><tds:System DiscoveryResolve="false" DiscoveryBye="false" RemoteDiscovery="false" SystemBackup="false" SystemLogging="false" FirmwareUpgrade="false"/></tds:Capabilities></tds:GetServiceCapabilitiesResponse>',
          );
        }
        break;
      case "CreatePullPointSubscription": {
        this.expire();
        if (this.subscriptions.size >= 16) {
          this.fault(response, "Receiver", "Too many event subscriptions", 503);
          break;
        }
        if (args.Filter) {
          const filter = object(args.Filter),
            topic = text(filter.TopicExpression);
          if (
            Object.keys(filter).some((key) => key !== "TopicExpression") ||
            (topic &&
              !/^(?:\w+:)?RuleEngine\/CellMotionDetector(?:\/Motion|\/\.)?$/.test(
                topic,
              ))
          ) {
            this.fault(response, "Sender", "Unsupported event filter");
            break;
          }
        }
        const id = randomUUID(),
          expires =
            Date.now() +
            Math.max(1, duration(args.InitialTerminationTime, 60, 300)) * 1000;
        this.subscriptions.set(id, {
          expires,
          queue: [
            { motion: this.motion, time: now(), operation: "Initialized" },
          ],
        });
        reply(
          `<tev:CreatePullPointSubscriptionResponse><tev:SubscriptionReference><wsa:Address>${this.base}/onvif/subscription/${id}</wsa:Address></tev:SubscriptionReference><wsnt:CurrentTime>${now()}</wsnt:CurrentTime><wsnt:TerminationTime>${new Date(expires).toISOString()}</wsnt:TerminationTime></tev:CreatePullPointSubscriptionResponse>`,
          "http://www.onvif.org/ver10/events/wsdl/EventPortType/CreatePullPointSubscriptionResponse",
        );
        break;
      }
      case "PullMessages":
      case "Renew":
      case "Unsubscribe":
      case "SetSynchronizationPoint": {
        this.expire();
        const id = path.split("/").pop() || "",
          subscription = this.subscriptions.get(id);
        if (!subscription) {
          this.fault(
            response,
            "Sender",
            "Event subscription expired or not found",
          );
          break;
        }
        if (operation === "Unsubscribe") {
          this.subscriptions.delete(id);
          subscription.wake?.();
          reply("<wsnt:UnsubscribeResponse/>");
        } else if (operation === "Renew") {
          subscription.expires =
            Date.now() +
            Math.max(1, duration(args.TerminationTime, 60, 300)) * 1000;
          reply(
            `<wsnt:RenewResponse><wsnt:TerminationTime>${new Date(subscription.expires).toISOString()}</wsnt:TerminationTime><wsnt:CurrentTime>${now()}</wsnt:CurrentTime></wsnt:RenewResponse>`,
          );
        } else if (operation === "SetSynchronizationPoint") {
          subscription.queue.push({
            motion: this.motion,
            time: now(),
            operation: "Initialized",
          });
          subscription.wake?.();
          reply("<tev:SetSynchronizationPointResponse/>");
        } else {
          if (subscription.wake) {
            this.fault(
              response,
              "Sender",
              "Only one concurrent pull per subscription is supported",
            );
            break;
          }
          const limit =
            args.MessageLimit === undefined
              ? 100
              : Number(text(args.MessageLimit));
          if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
            this.fault(
              response,
              "Sender",
              "MessageLimit must be between 1 and 256",
            );
            break;
          }
          if (!subscription.queue.length) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(
                  () => subscription.wake?.(),
                  Math.min(
                    duration(args.Timeout, 10, 30) * 1000,
                    Math.max(0, subscription.expires - Date.now()),
                  ),
                ),
                finish = () => {
                  clearTimeout(timer);
                  response.removeListener("close", finish);
                  subscription.wake = undefined;
                  resolve();
                };
              subscription.wake = finish;
              response.once("close", finish);
            });
          }
          if (response.destroyed) {
            break;
          }
          const events = subscription.queue
            .splice(0, limit)
            .map(
              (event) =>
                `<wsnt:NotificationMessage><wsnt:Topic Dialect="http://www.onvif.org/ver10/tev/topicExpression/ConcreteSet">${motionTopic}</wsnt:Topic><wsnt:Message><tt:Message UtcTime="${event.time}" PropertyOperation="${event.operation}"><tt:Source><tt:SimpleItem Name="VideoSourceConfigurationToken" Value="ring_source"/></tt:Source><tt:Data><tt:SimpleItem Name="IsMotion" Value="${event.motion}"/></tt:Data></tt:Message></wsnt:Message></wsnt:NotificationMessage>`,
            )
            .join("");
          reply(
            `<tev:PullMessagesResponse><tev:CurrentTime>${now()}</tev:CurrentTime><tev:TerminationTime>${new Date(subscription.expires).toISOString()}</tev:TerminationTime>${events}</tev:PullMessagesResponse>`,
            "http://www.onvif.org/ver10/events/wsdl/PullPointSubscription/PullMessagesResponse",
          );
        }
        break;
      }
      default:
        this.logError(
          `ONVIF unsupported operation: ${String(operation)
            .slice(0, 80)
            .replace(/[\r\n]/g, "")}`,
        );
        this.fault(
          response,
          "Sender",
          "Operation is not supported by this read-only bridge",
        );
    }
  }

  async listen(port = this.config.onvifPort, address = this.config.address) {
    this.server.listen(port, address);
    await once(this.server, "listening");
  }

  address() {
    return this.server.address();
  }

  async close() {
    clearInterval(this.sweep);
    for (const subscription of this.subscriptions.values()) {
      subscription.wake?.();
    }
    this.subscriptions.clear();
    this.server.closeAllConnections();
    if (this.server.listening) {
      await new Promise<void>((resolve, reject) =>
        this.server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
}
