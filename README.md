# Ring to ONVIF

Experimental standalone Ring camera service for ONVIF/RTSP clients such as
UniFi Protect. **Homebridge is not required, replaced, configured or restarted.**
Use your existing Homebridge Ring plugin for HomeKit independently.

**One physical Ring camera has been adopted in Protect, but live video has
shown black or corrupted frames.** Prove stable video, recordings and repeated
motion before relying on it. Ring cloud access remains necessary. This is not
an official Ring or Ubiquiti integration.

## What it provides

- Local, key-protected browser settings and a named-camera allowlist.
- Separate Ring login/token state, atomic token rotation, and private files.
- Authenticated ONVIF metadata, JPEG snapshots, PullPoint motion events,
  optional discovery, and H.264 RTSP-over-TCP forwarding without transcoding.
- Process memory/CPU, upstream-count and video-RTP input metrics.
- A macOS LaunchDaemon running as your regular user after boot, with its own
  pinned Node runtime. No changes to Homebridge or your system Node.

No exported audio, talkback, HEVC conversion, 4K guarantee, Ring clip replay,
virtual network setup or standalone HomeKit server.

## Install on an Intel Mac mini / Sonoma

The installer supports macOS 14+ on Intel and Apple Silicon. Intel Sonoma is
the intended first deployment; verify the actual target before installation.
CI uses GitHub's available Intel macOS 15 runner, not a Sonoma machine.
Node 22.23.5 is downloaded from nodejs.org and checked against pinned SHA-256
hashes. The runtime belongs exclusively to this service.

1. Download `ring-onvif-0.1.0.tar.gz` and `SHA256SUMS` from this repository's
   **v0.1.0 prerelease**. Do not execute an unverified archive.
2. In your own Terminal on the Mac mini, from that download directory:

   ```sh
   shasum -a 256 -c SHA256SUMS
   tar -xzf ring-onvif-0.1.0.tar.gz
   cd ring-onvif-0.1.0
   ./scripts/prepare-macos.sh
   sudo ./scripts/install-macos.sh --user "$(id -un)"
   ```

Preparation runs unprivileged and installs production dependencies in this
directory, not globally. Dependency install scripts are deliberately disabled:
video forwarding does not require the SDK's optional FFmpeg transcoder.
The administrator step copies only application files/dependencies/runtime,
not any account state, into a versioned release directory.

The daemon starts with **no Ring token and exports disabled** on a new install.
It restarts automatically if it exits. At boot it runs after macOS can access
the disk; FileVault still requires the usual disk unlock.

### Paths and isolation

| Purpose                                    | Location                                              |
| ------------------------------------------ | ----------------------------------------------------- |
| Installed releases / runtime               | `/Library/Application Support/RingONVIF/releases/`    |
| Active release                             | `/Library/Application Support/RingONVIF/current`      |
| Private credentials, configuration and log | `/Library/Application Support/RingONVIF/state/`       |
| Boot service                               | `/Library/LaunchDaemons/org.ring-onvif.service.plist` |
| CLI                                        | `/usr/local/bin/ring-onvif`                           |
| Browser administration                     | `http://127.0.0.1:9080`                               |

The daemon runs as the specified non-root user. State is mode 0700,
credentials/configuration are written atomically with mode 0600, and code is
root-owned. Preserve the private state securely for recovery; **never commit,
upload or share its files**. Logs contain diagnostics, not Ring tokens or
administration keys. Logs are local; monitor their size during this experiment.

## Configure privately

On the mini, run this privately as the service user:

```sh
ring-onvif --admin-key
```

Paste that key into the local settings page. It is not your Ring password.
Do not paste any key, password, code or token into chat or issue reports.
The browser keeps the administration key only in session storage; use
**Lock settings** when finished.

For remote access, open an SSH tunnel from your computer:

```sh
ssh -N -L 9080:127.0.0.1:9080 USER@MAC_MINI
```

Then open `http://127.0.0.1:9080` on your computer. Use the same local port
9080; settings are intentionally not exposed to the LAN. Do not change
firewall/router rules to publish the settings page.

1. In your own interactive Terminal on the mini, run `ring-onvif auth`.
   Sign in and complete Ring verification there. This uses the vendored
   upstream Ring auth CLI; no login credentials pass through chat.
2. Paste only the **new** refresh token into the settings page. Do not copy
   Homebridge's token. Clear your clipboard afterward.
3. Check one named camera. Choose an IPv4 address already assigned to the
   mini, unused ONVIF/RTSP ports, and the actual H.264 source dimensions/FPS.
   The format fields advertise the stream; they do not change it.
4. Enable exports and **Save and apply**.
5. Reveal the separate ONVIF credentials briefly and use them to adopt the
   endpoint in Protect. Restrict its ONVIF/RTSP ports to a trusted LAN.
6. After adoption, turn off **Enable LAN discovery** and **Save and apply**.
   Protect identifies the adopted camera by the per-camera MAC reported over
   ONVIF, but lists discovered devices by the mini's own network MAC, so the
   camera otherwise keeps reappearing as "Click to Adopt". Protect reconnects
   to adopted cameras by address; discovery is only needed for adoption.

Saving camera configuration ends this service's existing streams and rebuilds
its endpoints. Homebridge is unaffected. Configured cameras absent from the
current inventory stay selected until explicitly unchecked.

If startup fails, settings remain available with an error and retry control.
For address/port problems, correct the settings or disable exports, save,
then reconnect. A failed apply is not reported as a successful export.

## Important limitations / first-camera acceptance

- Protect may hold RTSP open even when nobody is viewing and recording is
  set to motion-only. Ring can suppress later motion events during a live
  session. Test repeated real motion while Protect stays connected.
- Ring packets can arrive out of order. The RTSP relay waits briefly for
  missing packets and reports gaps it cannot recover. It also regenerates
  frame timestamps from packet arrival times without transcoding; this has
  not yet been verified to fix playback in Protect.
- HomeKit live viewing of the same camera uses an independent Ring session.
  Prove simultaneous viewing does not interrupt video or events. HomeKit
  snapshot tiles are not normally continuous live streams.
- Different ports or reported software identities may not be sufficient
  for multiple-camera adoption: Protect can deduplicate by network MAC.
  This service does not provision additional IP/MAC identities. Prove one
  camera before selecting several; do not assume macOS IP aliases solve it.
- Ring may end cloud sessions. Clients must reconnect. No claim is made
  about 24/7 recording reliability or particular Ring resolutions.
- This service has no TLS on ONVIF/RTSP. Never port-forward it to the Internet.
- Confirm streams close when clients disconnect; inspect active-upstream
  metrics. Video-RTP counters are not total WAN usage or Homebridge usage.

The earlier synthetic comparison showed modest forwarding CPU/RAM but
approximately doubled source video ingress for two independent processes.
It did not measure real Ring, WebRTC, Homebridge/HAP encryption or audio.

## Stop / rollback

To disable automatic startup and stop only this service, in your own Terminal:

```sh
sudo launchctl disable system/org.ring-onvif.service
sudo launchctl bootout system/org.ring-onvif.service
```

Keep the state directory and installed releases for recovery. No Homebridge
rollback is necessary. To re-enable the installed service:

```sh
sudo launchctl enable system/org.ring-onvif.service
sudo launchctl bootstrap system /Library/LaunchDaemons/org.ring-onvif.service.plist
```

An upgrade installs a new versioned release, preserves private state and
changes only this service. The installer refuses to overwrite a release with
the same version or an unrelated CLI command.

## Develop / verify

Use Node 22.19+ (22, 24 or 26), with npm:

```sh
npm ci
npm run check
npm run build
npm test
npm run format:check
npm audit --omit=dev
npm run package
```

The package command creates a built archive under `release/`, excluding
`node_modules`, runtime downloads and private state. Production preparation
installs dependencies for the actual target architecture.

For a local no-account run:

```sh
node dist/index.js --state /absolute/path/to/DEDICATED_PRIVATE_DIRECTORY --port 9080
```

Never point `--state` at Homebridge storage. Tests use fictional records and
temporary directories. `node --conditions=ring-dev test/ui-fixture.ts` runs
an explicitly fictional eight-camera UI fixture on loopback port 49090.

See [source provenance and attribution](UPSTREAM.md). The Ring API is vendored
with its MIT license and tested lifecycle fixes, not installed from or linked
to your existing Homebridge instance.
