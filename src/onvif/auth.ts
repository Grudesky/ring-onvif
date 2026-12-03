import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export function digest(value: string | Buffer, algorithm = "md5") {
  return createHash(algorithm).update(value).digest("hex");
}

function equal(left: string, right: string) {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class CameraAuth {
  readonly realm = "Ring ONVIF";
  private readonly secret = randomBytes(32);
  private readonly counts = new Map<
    string,
    { count: number; expires: number }
  >();
  private readonly tokens = new Map<string, number>();

  constructor(username: string, password: string) {
    this.username = username;
    this.password = password;
  }

  private readonly username;
  private readonly password;

  challenge() {
    const issued = Math.floor(Date.now() / 1000).toString(),
      salt = randomBytes(12).toString("hex"),
      value = `${issued}:${salt}`,
      signature = createHmac("sha256", this.secret).update(value).digest("hex"),
      nonce = Buffer.from(`${value}:${signature}`).toString("base64");
    return `Digest realm="${this.realm}", nonce="${nonce}", algorithm=MD5, qop="auth"`;
  }

  private validNonce(nonce: string) {
    const [issued, salt, signature, extra] = Buffer.from(nonce, "base64")
        .toString()
        .split(":"),
      time = Number(issued),
      now = Date.now() / 1000;
    if (
      !issued ||
      !salt ||
      !signature ||
      extra ||
      !Number.isFinite(time) ||
      time > now + 5 ||
      now - time > 300
    ) {
      return false;
    }
    return equal(
      signature,
      createHmac("sha256", this.secret)
        .update(`${issued}:${salt}`)
        .digest("hex"),
    );
  }

  private fields(header: string) {
    const fields: Record<string, string> = {};
    for (const match of header
      .slice(7)
      .matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)) {
      fields[match[1]] = match[2] ?? match[3];
    }
    return fields;
  }

  /** Describes a rejected header without exposing credential values. */
  describeFailure(header: string | undefined, method: string, uri: string) {
    if (!header) {
      return "no credentials";
    }
    const scheme = header.split(" ", 1)[0];
    if (scheme !== "Digest") {
      return `unsupported ${scheme.slice(0, 16)} scheme`;
    }
    const fields = this.fields(header),
      problems = [
        fields.username !== this.username && "username",
        fields.realm !== this.realm && "realm",
        fields.uri !== uri && "uri",
        (!fields.nonce || !this.validNonce(fields.nonce)) && "nonce",
        fields.qop && fields.qop !== "auth" && "qop",
      ].filter(Boolean);
    return `${method} digest rejected (${problems.length ? `mismatched ${problems.join(", ")}` : "wrong password or replay"}; qop ${fields.qop ? "present" : "absent"})`;
  }

  /**
   * RTSP clients commonly send RFC 2069 digest responses without qop. HTTP
   * ONVIF requests continue to require qop=auth.
   */
  authorize(
    header: string | undefined,
    method: string,
    uri: string,
    allowLegacyDigest = false,
  ) {
    if (!header?.startsWith("Digest ") || header.length > 4096) {
      return false;
    }
    const fields = this.fields(header),
      { username, realm, nonce, response, qop, nc, cnonce } = fields;
    if (
      allowLegacyDigest &&
      qop === undefined &&
      nc === undefined &&
      cnonce === undefined
    ) {
      return (
        username === this.username &&
        realm === this.realm &&
        fields.uri === uri &&
        !!nonce &&
        !!response &&
        this.validNonce(nonce) &&
        (!fields.algorithm || fields.algorithm.toUpperCase() === "MD5") &&
        equal(
          response.toLowerCase(),
          digest(
            `${digest(`${username}:${realm}:${this.password}`)}:${nonce}:${digest(`${method}:${uri}`)}`,
          ),
        )
      );
    }
    if (
      username !== this.username ||
      realm !== this.realm ||
      fields.uri !== uri ||
      qop !== "auth" ||
      !/^[0-9a-f]{8}$/i.test(nc || "") ||
      !cnonce ||
      !nonce ||
      !response ||
      !this.validNonce(nonce) ||
      (fields.algorithm && fields.algorithm.toUpperCase() !== "MD5")
    ) {
      return false;
    }
    const expected = digest(
        `${digest(`${username}:${realm}:${this.password}`)}:${nonce}:${nc}:${cnonce}:auth:${digest(`${method}:${uri}`)}`,
      ),
      key = `${nonce}:${cnonce}`,
      count = Number.parseInt(nc, 16),
      now = Date.now();
    for (const [entry, value] of this.counts) {
      if (value.expires < now) {
        this.counts.delete(entry);
      }
    }
    if (
      !equal(response.toLowerCase(), expected) ||
      count <= (this.counts.get(key)?.count ?? 0) ||
      this.counts.size >= 4096
    ) {
      return false;
    }
    this.counts.set(key, { count, expires: now + 300_000 });
    return true;
  }

  authorizeToken(token: {
    Username?: unknown;
    Password?: unknown;
    Nonce?: unknown;
    Created?: unknown;
  }) {
    const { Username, Password, Nonce, Created } = token;
    if (
      Username !== this.username ||
      typeof Password !== "string" ||
      typeof Nonce !== "string" ||
      typeof Created !== "string" ||
      Nonce.length > 256 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(Nonce)
    ) {
      return false;
    }
    const created = Date.parse(Created);
    if (!Number.isFinite(created) || Math.abs(Date.now() - created) > 300_000) {
      return false;
    }
    const expected = createHash("sha1")
      .update(
        Buffer.concat([
          Buffer.from(Nonce, "base64"),
          Buffer.from(Created),
          Buffer.from(this.password),
        ]),
      )
      .digest("base64");
    if (!equal(Password, expected)) {
      return false;
    }
    const now = Date.now(),
      key = `${Nonce}:${Created}`;
    for (const [entry, expires] of this.tokens) {
      if (expires < now) {
        this.tokens.delete(entry);
      }
    }
    if (this.tokens.has(key) || this.tokens.size >= 4096) {
      return false;
    }
    this.tokens.set(key, created + 300_000);
    return true;
  }
}
