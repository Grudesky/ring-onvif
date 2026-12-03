import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnvifServer } from "../src/onvif/server.ts";
import { CameraAuth } from "../src/onvif/auth.ts";
import { authorization, soap } from "./onvif-helpers.ts";

describe("ONVIF HTTP service", () => {
  let server: OnvifServer, auth: CameraAuth, base: string;
  const errors = vi.fn(),
    getSnapshot = vi.fn(() =>
      Promise.resolve(Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
    );

  beforeEach(async () => {
    errors.mockClear();
    getSnapshot.mockClear();
    auth = new CameraAuth("protect", "fictional-password-only");
    server = new OnvifServer(
      {
        id: 1002,
        name: "Fictional & Camera",
        model: "Synthetic Spotlight",
        getSnapshot,
      },
      {
        cameraId: 1002,
        address: "127.0.0.1",
        onvifPort: 8000,
        rtspPort: 8554,
        width: 1920,
        height: 1080,
        frameRate: 15,
      },
      auth,
      errors,
    );
    await server.listen(0, "127.0.0.1");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test HTTP listener did not bind");
    }
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => server.close());

  function post(
    operation: string,
    path = "/onvif/device_service",
    authenticated = true,
  ) {
    return fetch(base + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/soap+xml",
        ...(authenticated
          ? { Authorization: authorization(auth, "POST", path) }
          : {}),
      },
      body: soap(operation),
    });
  }

  async function subscription() {
    const response = await post(
        "<CreatePullPointSubscription/>",
        "/onvif/events_service",
      ),
      body = await response.text(),
      path =
        /<wsa:Address>http:\/\/[^<]+(\/onvif\/subscription\/[^<]+)<\/wsa:Address>/.exec(
          body,
        )?.[1];
    expect(response.status).toBe(200);
    if (!path) {
      throw new Error("ONVIF did not return a subscription address");
    }
    return path;
  }

  it("requires credentials except for clock bootstrap, and escapes camera names", async () => {
    expect(
      (await post("<GetDeviceInformation/>", undefined, false)).status,
    ).toBe(401);
    expect(
      (await post("<GetSystemDateAndTime/>", undefined, false)).status,
    ).toBe(200);
    const response = await post("<GetProfiles/>", "/onvif/media_service"),
      body = await response.text();
    expect(body).toContain("Fictional &amp; Camera");
    expect(body).toContain("<tt:Encoding>H264</tt:Encoding>");
    expect(body).toContain("<tt:H264Profile>Baseline</tt:H264Profile>");
    expect(body).not.toContain("AudioEncoderConfiguration");
    const options = await post(
      "<GetVideoEncoderConfigurationOptions/>",
      "/onvif/media_service",
    );
    expect(await options.text()).toContain(
      "<tt:H264ProfilesSupported>Baseline</tt:H264ProfilesSupported>",
    );
  });

  it("accepts a WS-Security UsernameToken without an HTTP authorization header", async () => {
    const created = new Date().toISOString(),
      nonce = Buffer.from("synthetic-nonce"),
      password = createHash("sha1")
        .update(
          Buffer.concat([
            nonce,
            Buffer.from(created),
            Buffer.from("fictional-password-only"),
          ]),
        )
        .digest("base64"),
      header = `<wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd"><wsse:UsernameToken><wsse:Username>protect</wsse:Username><wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${password}</wsse:Password><wsse:Nonce>${nonce.toString("base64")}</wsse:Nonce><wsu:Created>${created}</wsu:Created></wsse:UsernameToken></wsse:Security>`,
      response = await fetch(base + "/onvif/device_service", {
        method: "POST",
        body: soap("<GetDeviceInformation/>", header),
      });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Synthetic Spotlight");
  });

  it("advertises credential-free RTSP and snapshot URLs and rejects unknown profiles", async () => {
    const response = await post(
        "<GetStreamUri><ProfileToken>ring_main</ProfileToken></GetStreamUri>",
        "/onvif/media_service",
      ),
      body = await response.text();
    expect(body).toContain("rtsp://127.0.0.1:8554/stream");
    expect(body).not.toContain("fictional-password");
    expect(
      (
        await post(
          "<GetStreamUri><ProfileToken>missing</ProfileToken></GetStreamUri>",
        )
      ).status,
    ).toBe(400);
    expect((await post("<SetVideoEncoderConfiguration/>")).status).toBe(400);
  });

  it("serves authenticated snapshots only and rejects malformed/oversized XML", async () => {
    expect((await fetch(base + "/snapshot.jpg")).status).toBe(401);
    expect(getSnapshot).not.toHaveBeenCalled();
    const snapshot = await fetch(base + "/snapshot.jpg", {
      headers: { Authorization: authorization(auth, "GET", "/snapshot.jpg") },
    });
    expect(snapshot.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await snapshot.arrayBuffer())).toEqual(
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    );
    expect(
      (
        await fetch(base + "/onvif/device_service", {
          method: "POST",
          body: "<!DOCTYPE test><broken",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(base + "/onvif/device_service", {
          method: "POST",
          body: "x".repeat(65_537),
        })
      ).status,
    ).toBe(413);
  });

  it("delivers initial state, motion transitions, renewal and unsubscribe via PullPoint", async () => {
    const path = await subscription(),
      pull = () =>
        post(
          "<PullMessages><Timeout>PT0S</Timeout><MessageLimit>10</MessageLimit></PullMessages>",
          path,
        );
    expect(await (await pull()).text()).toContain(
      'PropertyOperation="Initialized"',
    );
    server.setMotion(true);
    server.setMotion(true);
    server.setMotion(false);
    const events = await (await pull()).text();
    expect(events.match(/<wsnt:NotificationMessage>/g)).toHaveLength(2);
    expect(events).toContain('Name="IsMotion" Value="true"');
    expect(events).toContain('Name="IsMotion" Value="false"');
    expect(
      (
        await post(
          "<Renew><TerminationTime>PT120S</TerminationTime></Renew>",
          path,
        )
      ).status,
    ).toBe(200);
    expect((await post("<Unsubscribe/>", path)).status).toBe(200);
    expect((await pull()).status).toBe(400);
  });

  it("wakes a pending long poll for new motion and supports synchronization", async () => {
    const path = await subscription();
    await post(
      "<PullMessages><Timeout>PT0S</Timeout><MessageLimit>10</MessageLimit></PullMessages>",
      path,
    );
    const pending = post(
      "<PullMessages><Timeout>PT10S</Timeout><MessageLimit>10</MessageLimit></PullMessages>",
      path,
    );
    setTimeout(() => server.setMotion(true), 30);
    expect(await (await pending).text()).toContain(
      'Name="IsMotion" Value="true"',
    );
    await post("<SetSynchronizationPoint/>", path);
    expect(
      await (
        await post(
          "<PullMessages><Timeout>PT0S</Timeout><MessageLimit>10</MessageLimit></PullMessages>",
          path,
        )
      ).text(),
    ).toContain('PropertyOperation="Initialized"');
  });
});
