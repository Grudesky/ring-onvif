import type { CameraAuth } from "../src/onvif/auth.ts";
import { digest } from "../src/onvif/auth.ts";

export function authorization(
  auth: CameraAuth,
  method: string,
  uri: string,
  password = "fictional-password-only",
  count = 1,
  challenge = auth.challenge(),
) {
  const nonce = /nonce="([^"]+)"/.exec(challenge)![1],
    nc = count.toString(16).padStart(8, "0"),
    cnonce = "fictional-client",
    response = digest(
      `${digest(`protect:${auth.realm}:${password}`)}:${nonce}:${nc}:${cnonce}:auth:${digest(`${method}:${uri}`)}`,
    );
  return `Digest username="protect", realm="${auth.realm}", nonce="${nonce}", uri="${uri}", response="${response}", qop=auth, nc=${nc}, cnonce="${cnonce}"`;
}

export function soap(operation: string, header = "") {
  return `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:t="http://www.onvif.org/ver10/media/wsdl"><s:Header>${header}</s:Header><s:Body>${operation}</s:Body></s:Envelope>`;
}
