import { readFileSync } from "node:fs";
export const label = "org.ring-onvif.service";
export const base = "/Library/Application Support/RingONVIF";
export function launchd(user, version) {
  if (!/^[A-Za-z0-9._-]+$/.test(user) || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("Invalid service user or release version");
  }
  const release = `${base}/releases/${version}`;
  const args = [
    `${release}/runtime/bin/node`,
    `${release}/dist/index.js`,
    "--state",
    `${base}/state`,
    "--port",
    "9080",
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>UserName</key><string>${user}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${arg}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${release}</string>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>ExitTimeOut</key><integer>40</integer>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${base}/state/service.log</string>
<key>StandardErrorPath</key><string>${base}/state/service.log</string>
</dict></plist>
`;
}
if (process.argv[2] === "--generate") {
  const version = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url)),
  ).version;
  process.stdout.write(launchd(process.argv[3] ?? "", version));
}
