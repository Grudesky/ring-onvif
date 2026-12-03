import { describe, expect, it } from "vitest";
import { WeriftPeerConnection } from "../streaming/peer-connection.ts";

describe("Ring WebRTC codec negotiation", () => {
  it("requests H.264 Baseline for ONVIF decoder compatibility", async () => {
    const connection = new WeriftPeerConnection();
    try {
      const { sdp } = await connection.createOffer();
      expect(sdp).toContain("profile-level-id=42e029");
    } finally {
      connection.close();
    }
  });
});
