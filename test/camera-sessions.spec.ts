import { ReplaySubject } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { CameraSessions } from "../src/camera-sessions.ts";

function fakeSession() {
  const onCallEnded = new ReplaySubject<void>(1);
  return { onCallEnded, stop: vi.fn(() => onCallEnded.next()) };
}

describe("shared Ring camera sessions", () => {
  it("shares concurrent connections and keeps Protect alive when HomeKit releases its lease", async () => {
    const session = fakeSession(),
      startLiveCall = vi.fn(() => Promise.resolve(session)),
      manager = new CameraSessions({ startLiveCall }),
      [homekit, protect] = await Promise.all([
        manager.acquire(),
        manager.acquire(),
      ]);
    expect(startLiveCall).toHaveBeenCalledTimes(1);
    homekit.release();
    homekit.release();
    expect(session.stop).not.toHaveBeenCalled();
    protect.release();
    expect(session.stop).toHaveBeenCalledTimes(1);
    await manager.close();
  });

  it("recovers after upstream disconnect without old leases pinning a replacement session", async () => {
    const first = fakeSession(),
      second = fakeSession(),
      startLiveCall = vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second),
      manager = new CameraSessions({ startLiveCall }),
      old = await manager.acquire();
    first.onCallEnded.next();
    const current = await manager.acquire();
    expect(current.session).toBe(second);
    current.release();
    expect(second.stop).toHaveBeenCalledTimes(1);
    old.release();
    await manager.close();
  });

  it("retries failed starts and stops a connection completed after shutdown", async () => {
    const session = fakeSession(),
      startLiveCall = vi
        .fn<() => Promise<typeof session>>()
        .mockRejectedValueOnce(new Error("synthetic failure")),
      manager = new CameraSessions({ startLiveCall });
    await expect(manager.acquire()).rejects.toThrow("synthetic failure");
    let connected: (value: typeof session) => void = () => {
      throw new Error("test connection was not initialized");
    };
    startLiveCall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          connected = resolve;
        }),
    );
    const acquiring = manager.acquire();
    await Promise.resolve();
    const closing = manager.close();
    connected(session);
    await expect(acquiring).rejects.toThrow("shut down");
    await closing;
    expect(session.stop).toHaveBeenCalledTimes(1);
    await expect(manager.acquire()).rejects.toThrow("shut down");
  });
});
