import type { RingCamera } from "#ring";
import type { StreamingSession } from "#ring/streaming/streaming-session";
import { take } from "rxjs/operators";
import type { Observable } from "rxjs";

export class CameraSessions<
  Session extends { onCallEnded: Observable<unknown>; stop(): void } =
    StreamingSession,
> {
  private current?: { pending: Promise<Session>; users: number };
  private closed = false;

  constructor(privateCamera: { startLiveCall(): Promise<Session> }) {
    this.camera = privateCamera;
  }

  private readonly camera;

  async acquire() {
    if (this.closed) {
      throw new Error("Camera stream manager is shut down");
    }

    if (!this.current) {
      const entry = {
        pending: Promise.resolve()
          .then(() => this.camera.startLiveCall())
          .then((session) => {
            if (this.closed) {
              session.stop();
              throw new Error(
                "Camera stream manager shut down during connection",
              );
            }
            session.onCallEnded.pipe(take(1)).subscribe(() => {
              if (this.current === entry) {
                this.current = undefined;
              }
            });
            return session;
          }),
        users: 0,
      };
      this.current = entry;
      entry.pending.catch(() => {
        if (this.current === entry) {
          this.current = undefined;
        }
      });
    }

    const entry = this.current;
    entry.users++;
    let session: Session;
    try {
      session = await entry.pending;
    } catch (error) {
      entry.users--;
      throw error;
    }

    let released = false;
    return {
      session,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        entry.users--;
        if (!entry.users && this.current === entry) {
          this.current = undefined;
          session.stop();
        }
      },
    };
  }

  async close() {
    this.closed = true;
    const entry = this.current;
    this.current = undefined;
    if (entry) {
      // An unsuccessful start already reports its error to the acquiring caller.
      const session = await entry.pending.catch(() => undefined);
      session?.stop();
    }
  }
}

const managers = new WeakMap<RingCamera, CameraSessions>();

export function cameraSessions(camera: RingCamera) {
  let manager = managers.get(camera);
  if (!manager) {
    manager = new CameraSessions(camera);
    managers.set(camera, manager);
  }
  return manager;
}
