/**
 * Connection helpers for central NATS.
 *
 * The dashboard talks to central NATS over WebSocket only. This module turns the
 * server text a user types (with or without a scheme) into WebSocket URLs and connects
 * with the contents of a `.creds` file. The session's shared connection and the KV
 * reads and writes of LabJack configs are in `config-store.ts`.
 *
 * @module
 */
import { jetstream } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { wsconnect, credsAuthenticator, type ConnectionOptions, type NatsConnection } from "@nats-io/nats-core";

/** Matches server text that starts with a URL scheme such as `ws://`. */
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/** Encodes `.creds` text for the authenticator. */
const textEncoder = new TextEncoder();

/**
 * Removes one trailing slash from a URL string.
 *
 * @param url - URL text.
 * @returns `url` without its final `/`, or `url` unchanged if it has none.
 */
function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/**
 * Reports whether server text already starts with a URL scheme such as `ws://`.
 *
 * @param server - Server text, already trimmed.
 * @returns `true` if the text matches `<scheme>://` at the start.
 */
function hasScheme(server: string): boolean {
  return SCHEME_PATTERN.test(server);
}

/**
 * Chooses the WebSocket scheme that matches the page's own protocol.
 *
 * @returns `wss` when the page was loaded over HTTPS, otherwise `ws` (including
 *   during server-side rendering, where there is no `window`).
 */
function defaultWebsocketScheme(): "ws" | "wss" {
  if (typeof window !== "undefined" && window.location.protocol === "https:") {
    return "wss";
  }
  return "ws";
}

/**
 * Builds the WebSocket URLs to try, in order, for a NATS server value.
 *
 * The first candidate is the normalized URL: the text is trimmed, the scheme from
 * `defaultWebsocketScheme` is added when none is given, `http:` becomes `ws:` and
 * `https:` becomes `wss:`, and a bare `/` path and any trailing slash are dropped.
 * When the user omitted a scheme, the same URL with the other scheme (`ws` or `wss`)
 * follows, so the dashboard can connect from both local and HTTPS deployments.
 * An explicit scheme yields a single candidate. The text is parsed as a URL once.
 *
 * @param serverName - Server text as typed, e.g. `nats1.oats:8080` or
 *   `wss://nats.example.org`.
 * @returns Distinct candidate URLs, or an empty array for blank input. Text that does
 *   not parse as a URL yields a single candidate: the text with the scheme prefix
 *   added.
 */
function buildServerCandidates(serverName: string): string[] {
  const trimmed = serverName.trim();
  if (!trimmed) return [];

  const explicitScheme = hasScheme(trimmed);
  const candidate = explicitScheme ? trimmed : `${defaultWebsocketScheme()}://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return [candidate];
  }
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.pathname === "/") parsed.pathname = "";

  const candidates = new Set<string>([stripTrailingSlash(parsed.toString())]);
  if (!explicitScheme && parsed.protocol === "ws:") {
    parsed.protocol = "wss:";
    candidates.add(stripTrailingSlash(parsed.toString()));
  } else if (!explicitScheme && parsed.protocol === "wss:") {
    parsed.protocol = "ws:";
    candidates.add(stripTrailingSlash(parsed.toString()));
  }

  return Array.from(candidates);
}

/**
 * Open connection to central NATS plus the KV manager bound to it.
 *
 * Returned by {@link connectWithReason} and {@link connect} and used by the config store, the live feed and the
 * exporter client.
 */
export class NatsService {
  /** Open WebSocket connection to central NATS. */
  public connection: NatsConnection;
  /** Key-Value manager bound to the active connection. */
  public kvm: Kvm;
  /** Buckets opened by {@link NatsService.bucket}, by name. */
  private buckets = new Map<string, Promise<KV>>();
  /**
   * Wraps an established connection and its KV manager.
   *
   * @param connection - Open NATS connection.
   * @param kvm - KV manager created from `connection`.
   */
  constructor (
    connection: NatsConnection,
    kvm: Kvm
  ) {
    this.connection = connection;
    this.kvm = kvm;
  }

  /**
   * Opens a KV bucket once per connection and returns the same handle afterwards.
   *
   * Opening costs one round trip (the stream's info). A failed open is not kept, so the
   * next call tries again.
   *
   * @param name - KV bucket name, e.g. `avenabox`.
   * @returns The bucket handle.
   */
  bucket(name: string): Promise<KV> {
    let opened = this.buckets.get(name);
    if (!opened) {
      opened = this.kvm.open(name);
      this.buckets.set(name, opened);
      opened.catch(() => {
        if (this.buckets.get(name) === opened) this.buckets.delete(name);
      });
    }
    return opened;
  }
}

/** Why {@link connectWithReason} could not open a connection. */
export type ConnectFailure =
  /** The WebSocket did not open: wrong host or port, server down, DNS, or a timeout. */
  | "unreachable"
  /** The server answered and refused the credentials (violation, expired, revoked). */
  | "auth"
  /** The credentials text is not a NATS `.creds` file, or its seed does not decode. */
  | "creds-file"
  /** The page was loaded over HTTPS and the URL is `ws://`, which browsers block. */
  | "mixed-content"
  /** Anything else; `message` is the server's or the client's own text. */
  | "other";

/** Outcome of {@link connectWithReason}. `message` is one short line for the login page. */
export type ConnectResult =
  | { ok: true; service: NatsService }
  | { ok: false; reason: ConnectFailure; message: string };

/** Opens a NATS connection; `wsconnect` outside tests. */
export type Dial = (options: ConnectionOptions) => Promise<NatsConnection>;

/**
 * Reports whether text has the two blocks of a NATS `.creds` file.
 *
 * @param text - Contents of the chosen file.
 * @returns `true` if it holds both a `BEGIN NATS USER JWT` and a `BEGIN USER NKEY SEED`
 *   block. The blocks' contents are not checked.
 */
export function isCredsFile(text: string): boolean {
  return text.includes("BEGIN NATS USER JWT") && text.includes("BEGIN USER NKEY SEED");
}

/**
 * Reports whether the browser blocks a WebSocket URL as mixed content.
 *
 * @param url - Candidate URL, scheme in lower case.
 * @returns `true` for a `ws:` URL on a page loaded over HTTPS, unless the host is the
 *   local machine (`localhost`, `127.0.0.1`, `[::1]`), which browsers allow.
 */
function isMixedContent(url: string): boolean {
  if (typeof window === "undefined" || window.location?.protocol !== "https:") return false;
  if (!url.startsWith("ws:")) return false;
  try {
    return !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Sorts an error thrown while connecting into a {@link ConnectFailure}.
 *
 * Uses the client's error classes by `name` (so it also works across bundles) and, for
 * server texts the client has no class for, the message:
 * - `AuthorizationError`, `UserAuthenticationExpiredError`, or a message naming an
 *   authorization violation or an expired or revoked authentication: `auth`.
 * - `unable to parse credentials` (the creds authenticator) or an `NKeysError` (the
 *   seed does not decode): `creds-file`.
 * - A `SecurityError` (`new WebSocket("ws://…")` on an HTTPS page): `mixed-content`.
 * - `ConnectionError` (the socket's `error` event, or "connection refused") or
 *   `TimeoutError` (no answer within the client's 20 s): `unreachable`.
 * - Anything else: `other`.
 *
 * @param error - The value `wsconnect` rejected with.
 * @returns The class of the failure.
 */
export function classifyConnectError(error: unknown): ConnectFailure {
  const name = error instanceof Error ? error.name : "";
  const text = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (
    name === "AuthorizationError" ||
    name === "UserAuthenticationExpiredError" ||
    /authorization violation|authentication (expired|revoked|timeout)|revoked/.test(text)
  ) {
    return "auth";
  }
  if (name === "NKeysError" || text.includes("unable to parse credentials")) return "creds-file";
  if (name === "SecurityError") return "mixed-content";
  if (name === "ConnectionError" || name === "TimeoutError" || text.includes("connection refused")) {
    return "unreachable";
  }
  return "other";
}

/** Which failure to report when the candidate URLs fail differently: the highest. */
const FAILURE_RANK: Record<ConnectFailure, number> = {
  unreachable: 0,
  "mixed-content": 1,
  other: 2,
  "creds-file": 3,
  auth: 3
};

/**
 * Writes the login page's line for a failure.
 *
 * @param reason - Class of the failure.
 * @param server - Server text as typed, trimmed.
 * @param error - The error behind it, if any.
 * @returns One short sentence without a full stop.
 */
function failureMessage(reason: ConnectFailure, server: string, error: unknown): string {
  const text = error instanceof Error ? error.message : "";
  switch (reason) {
    case "unreachable":
      return `Can't reach ${server}`;
    case "auth":
      return /expired/i.test(text) ? "These credentials have expired" : "The server rejected these credentials";
    case "creds-file":
      return "Not a NATS credentials file";
    case "mixed-content":
      return "This page is https, so the server must be wss://";
    default:
      return text || "Connection failed";
  }
}

/**
 * Connects to central NATS over WebSocket and creates a KV manager.
 *
 * Checks first that the credentials text is a `.creds` file ({@link isCredsFile}), then
 * tries each URL from `buildServerCandidates` in order and returns the first
 * connection that succeeds. A `ws:` URL the browser would block as mixed content is
 * not tried. TLS is turned off explicitly for `ws:` URLs. Every failure is logged to
 * the console with its raw error, and the function resolves to a failure instead of
 * rejecting. When the candidates fail differently, the most telling failure is
 * returned (refused credentials over an unreachable server), and refused or
 * unreadable credentials end the attempts at once.
 *
 * The KV manager's JetStream client skips the JetStream account check
 * (`checkAPI: false`), which would otherwise cost one extra round trip each time a
 * bucket is opened. An account without JetStream then fails on the first KV request
 * instead of on open.
 *
 * Once connected, the client reconnects without limit (`maxReconnectAttempts: -1`)
 * instead of closing the connection after about 20 s without the server. The first
 * connection attempt is still made once per candidate URL.
 *
 * @param serverName - Server text as typed, e.g. `nats1.oats:8080`. A missing
 *   scheme is filled in from the page protocol, and the other scheme is tried next.
 * @param credentialsContent - Contents of a `.creds` file, not a path. Omit to
 *   connect without credentials.
 * @param dial - Opens the connection. Default: `wsconnect`; tests pass a fake.
 * @returns The connected service, or why there is none (see {@link ConnectFailure}).
 *
 * @example
 * ```ts
 * const result = await connectWithReason("nats1.oats:8080", credsText);
 * if (!result.ok) throw new Error(result.message);
 * const nats = result.service;
 * ```
 */
export async function connectWithReason(
  serverName: string,
  credentialsContent?: string,
  dial: Dial = wsconnect
): Promise<ConnectResult> {
  const typed = serverName.trim();
  const servers = buildServerCandidates(serverName);
  if (servers.length === 0) return { ok: false, reason: "other", message: "Enter a server URL" };
  const fail = (reason: ConnectFailure, error?: unknown): ConnectResult => ({
    ok: false,
    reason,
    message: failureMessage(reason, typed, error)
  });

  const connectionOptions: ConnectionOptions = { maxReconnectAttempts: -1 };
  if (credentialsContent) {
    if (!isCredsFile(credentialsContent)) {
      console.error("The credentials text has no NATS USER JWT and USER NKEY SEED blocks.");
      return fail("creds-file");
    }
    try {
      const creds = textEncoder.encode(credentialsContent);
      connectionOptions.authenticator = credsAuthenticator(creds);
    } catch (error) {
      console.error("Failed to process credentials:", error);
      return fail("creds-file", error);
    }
  }

  let worst: { reason: ConnectFailure; error?: unknown } | null = null;
  const note = (reason: ConnectFailure, error?: unknown) => {
    if (!worst || FAILURE_RANK[reason] > FAILURE_RANK[worst.reason]) worst = { reason, error };
  };
  for (const server of servers) {
    if (isMixedContent(server)) {
      console.error(`Not connecting to ${server}: an https page cannot open a ws:// WebSocket.`);
      note("mixed-content");
      continue;
    }
    try {
      // Candidates come from `URL.toString()`, so the scheme is already lower case.
      const nc = await dial({
        ...connectionOptions,
        servers: server,
        tls: server.startsWith("ws:") ? null : undefined
      });
      const kvm = new Kvm(jetstream(nc, { checkAPI: false }));
      return { ok: true, service: new NatsService(nc, kvm) };
    } catch (error) {
      console.error(`Failed to connect to NATS at ${server}:`, error);
      const reason = classifyConnectError(error);
      note(reason, error);
      if (FAILURE_RANK[reason] === FAILURE_RANK.auth) break;
    }
  }

  const { reason, error } = worst!;
  return fail(reason, error);
}

/**
 * Connects like {@link connectWithReason}, without the reason for a failure.
 *
 * @param serverName - Server text as typed, e.g. `nats1.oats:8080`.
 * @param credentialsContent - Contents of a `.creds` file, not a path. Omit to
 *   connect without credentials.
 * @returns The connected service, or `null` when no connection could be opened
 *   (logged). Never rejects.
 *
 * @example
 * ```ts
 * const nats = await connect("nats1.oats:8080", credsText);
 * if (!nats) throw new Error("Could not reach central NATS");
 * ```
 */
export async function connect(serverName: string, credentialsContent?: string): Promise<NatsService | null> {
  const result = await connectWithReason(serverName, credentialsContent);
  return result.ok ? result.service : null;
}

/**
 * Closes a connection without waiting, logging instead of throwing if closing fails.
 *
 * @param service - Service to close, or `null`.
 */
export function closeQuietly(service: NatsService | null): void {
  if (!service) return;
  try {
    service.connection.close().catch((error) => console.error("Failed to close NATS connection:", error));
  } catch (error) {
    console.error("Failed to close NATS connection:", error);
  }
}
