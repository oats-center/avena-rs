/**
 * The browser session: its login data, its one shared connection to central NATS, and
 * the LabJack configs read and written over that connection.
 *
 * The login page writes the session; every page then uses {@link sharedConnection}
 * instead of opening a connection of its own (a handshake costs 3 to 5 round trips on
 * a slow link), and reads and writes configs through {@link configStore}, the only
 * code that knows the KV bucket, its key layout and its JSON values.
 *
 * @module
 */
import type { KV } from "@nats-io/kv";
import { normalizeLabJackConfig, type LabJackConfig } from "./labjack-config";
import { closeQuietly, connectWithReason, type ConnectResult, type NatsService } from "./nats.svelte";
import { labjackConfigKey } from "./subjects";

/** KV bucket that holds the LabJack configs. */
const BUCKET = "avenabox";
/** Key filter matching every LabJack config: `<site>.<box>.<source>.config`. */
const CONFIG_KEYS = "*.*.*.config";
/** sessionStorage item holding {@link Session.server}. */
const SERVER_ITEM = "serverName";
/** sessionStorage item holding {@link Session.creds}. */
const CREDS_ITEM = "credentialsContent";

/** Login data of this browser tab. */
export interface Session {
  /** Server text as typed on the login page, e.g. `ws://nats1.oats:8080`. */
  server: string;
  /** Full text of the `.creds` file. */
  creds: string;
}

/**
 * Reads the login data the login page stored for this tab.
 *
 * @returns The session, or `null` when either value is missing or there is no
 *   sessionStorage (server-side rendering).
 */
export function readSession(): Session | null {
  if (typeof sessionStorage === "undefined") return null;
  const server = sessionStorage.getItem(SERVER_ITEM);
  const creds = sessionStorage.getItem(CREDS_ITEM);
  return server && creds ? { server, creds } : null;
}

/**
 * Stores the login data for this tab.
 *
 * @remarks
 * The credentials are stored as plain text in sessionStorage, so they last for this
 * browser tab only and are visible to any script on the origin.
 *
 * @param session - Login data that just connected.
 */
export function writeSession(session: Session): void {
  sessionStorage.setItem(SERVER_ITEM, session.server);
  sessionStorage.setItem(CREDS_ITEM, session.creds);
}

/** Logs out: removes the login data, closes the shared connection and forgets the configs. */
export function clearSession(): void {
  sessionStorage.removeItem(SERVER_ITEM);
  sessionStorage.removeItem(CREDS_ITEM);
  dropShared();
}

/** The shared connection (or the attempt to open it) and the login it belongs to. */
let shared: { session: Session; result: Promise<ConnectResult> } | null = null;

/** Closes the shared connection, if any, and empties the config cache. */
function dropShared(): void {
  const previous = shared;
  shared = null;
  previous?.result.then((result) => closeQuietly(result.ok ? result.service : null));
  configStore.forget();
}

/**
 * Returns the session's connection to central NATS, opening it on first use, or why it
 * could not be opened.
 *
 * All pages share this one connection: they subscribe and unsubscribe on it and never
 * close it. It is opened again only after it has closed (the client itself reconnects
 * without limit, so that means a logout or a refused login), after a failed attempt,
 * or when `login` differs from the login it was opened with; the old connection is
 * then closed and the cached configs are forgotten. Callers that arrive while it is
 * being opened wait for the same attempt.
 *
 * A failed attempt is not kept, whether `connectWithReason` resolved to a failure or threw, so
 * the next call connects again even with the same login data.
 *
 * @param login - Login data to connect with. Default: {@link readSession}.
 * @returns The connected service, or the reason there is none (`other` without login
 *   data). Never rejects.
 */
export function openSharedConnection(login: Session | null = readSession()): Promise<ConnectResult> {
  if (!login) return Promise.resolve({ ok: false, reason: "other", message: "Not logged in" });
  if (shared && shared.session.server === login.server && shared.session.creds === login.creds) {
    return shared.result;
  }
  dropShared();
  const attempt = (async (): Promise<ConnectResult> => {
    try {
      return await connectWithReason(login.server, login.creds);
    } catch (error) {
      console.error("Connecting to NATS threw:", error);
      return { ok: false, reason: "other", message: error instanceof Error && error.message ? error.message : "Connection failed" };
    }
  })();
  const holder = { session: login, result: attempt };
  shared = holder;
  const release = () => {
    if (shared === holder) shared = null;
  };
  attempt.then((result) => {
    if (result.ok) result.service.connection.closed().then(release);
    else release();
  });
  return attempt;
}

/**
 * Returns the session's connection to central NATS, opening it on first use.
 *
 * Same connection and rules as {@link openSharedConnection}, without the reason for a
 * failure.
 *
 * @param login - Login data to connect with. Default: {@link readSession}.
 * @returns The connected service, or `null` without login data or when no connection
 *   can be opened.
 */
export function sharedConnection(login: Session | null = readSession()): Promise<NatsService | null> {
  return openSharedConnection(login).then((result) => (result.ok ? result.service : null));
}

/** Outcome of {@link ConfigStore.save}. */
export type SaveResult =
  | { ok: true; key: string }
  /** Nothing was written: the key is taken, the write failed, or the move was declined. */
  | { ok: false; reason: "conflict" | "write" | "declined"; message: string }
  /** The config is stored under `key`, but the key it moved away from is still there. */
  | { ok: false; reason: "old-key-left"; key: string; message: string };

/**
 * Decides which key a config is saved under.
 *
 * - New config: the key of its identity (`labjackConfigKey`).
 * - Edit that keeps the identity (same derived key as before the edit): the key it was
 *   loaded from, even if that key does not follow the current naming.
 * - Edit that changes site, box or source: the key of the new identity, with the old
 *   key returned as `previousKey`, to delete after the write succeeds.
 *
 * @param fromKey - Key the edited config was loaded from, or `null` for a new one.
 * @param original - The config as loaded, before the edit, if known.
 * @param updated - The config to save.
 * @param taken - Reports whether a key already holds a config.
 * @returns The key to write, the key to delete afterwards, and whether `key` is taken
 *   by another config.
 */
function planSave(
  fromKey: string | null,
  original: LabJackConfig | null,
  updated: LabJackConfig,
  taken: (key: string) => boolean
): { key: string; previousKey: string | null; conflict: boolean } {
  const identityKey = labjackConfigKey(updated);
  if (!fromKey) return { key: identityKey, previousKey: null, conflict: taken(identityKey) };
  const identityChanged = !original || labjackConfigKey(original) !== identityKey;
  if (!identityChanged || identityKey === fromKey) return { key: fromKey, previousKey: null, conflict: false };
  return { key: identityKey, previousKey: fromKey, conflict: taken(identityKey) };
}

/**
 * Parses the stored value of a config key.
 *
 * @param key - The key, for the log.
 * @param text - Stored JSON text; empty for a key without a value.
 * @returns The normalized config, or `null` when the value is empty, not JSON or not
 *   an object (logged).
 */
function parseConfig(key: string, text: string | undefined): LabJackConfig | null {
  if (!text) return null;
  try {
    return normalizeLabJackConfig(JSON.parse(text));
  } catch (error) {
    console.error(`Failed to parse config for key ${key}:`, error);
    return null;
  }
}

/**
 * LabJack configs in the KV bucket `avenabox`, with a copy of every config read or
 * written kept in memory by key.
 *
 * The copy lets the plot page start from the config the list page already loaded, and
 * gives {@link ConfigStore.save} the stored identity and the taken keys without
 * another read.
 */
export class ConfigStore {
  /** Configs by key, in listing order; later saves are appended. */
  private cache = new Map<string, LabJackConfig>();

  /**
   * @param connection - Returns the connection to use for each call, or `null` when
   *   there is none; {@link sharedConnection} outside tests.
   */
  constructor(private readonly connection: () => Promise<NatsService | null>) {}

  /** Opens the bucket on the current connection. Throws without a connection. */
  private async kv(): Promise<KV> {
    const service = await this.connection();
    if (!service) throw new Error("No NATS connection");
    return service.bucket(BUCKET);
  }

  /** Empties the in-memory copy (logout, or a login with other credentials). */
  forget(): void {
    this.cache.clear();
  }

  /**
   * Returns the in-memory copy of one config, without a round trip.
   *
   * @param key - KV key.
   * @returns The config as last read or written here, or `undefined`.
   */
  cached(key: string): LabJackConfig | undefined {
    return this.cache.get(key);
  }

  /** Returns a new map of the in-memory copy, in listing order. */
  configs(): Map<string, LabJackConfig> {
    return new Map(this.cache);
  }

  /**
   * Reads every LabJack config and replaces the in-memory copy with the result.
   *
   * One consumer delivers the values (`kv.history` over `*.*.*.config`): one round
   * trip to create it, where listing the keys and then reading them took three. It
   * delivers every stored revision in stream order, so the last entry of a key wins,
   * and a key whose last entry is a delete or purge marker is left out. Keys are
   * ordered by their newest revision, as the key listing was. A value that does not
   * parse is logged and skipped.
   *
   * @returns The configs by key.
   * @throws If there is no connection, the bucket cannot be opened or the read fails.
   */
  async list(): Promise<Map<string, LabJackConfig>> {
    const kv = await this.kv();
    const found = new Map<string, LabJackConfig>();
    for await (const entry of await kv.history({ key: CONFIG_KEYS })) {
      found.delete(entry.key);
      if (entry.operation !== "PUT") continue;
      const config = parseConfig(entry.key, entry.string());
      if (config) found.set(entry.key, config);
    }
    this.cache = found;
    return this.configs();
  }

  /**
   * Finds the config of an asset.
   *
   * Reads `preferredKey` first (one round trip) and uses it when its `asset_number`
   * matches. Otherwise reads every config with {@link ConfigStore.list} and takes the
   * first match in listing order.
   *
   * @param asset - Asset number to look for.
   * @param preferredKey - Key the config is expected under, such as the plot page's
   *   `key` query parameter.
   * @returns The key and config, or `null` when no config has that asset number.
   * @throws If there is no connection or listing fails. A failed read of
   *   `preferredKey` is logged and followed by the listing.
   */
  async findByAsset(asset: number, preferredKey?: string): Promise<{ key: string; config: LabJackConfig } | null> {
    const kv = await this.kv();
    if (preferredKey) {
      try {
        const config = parseConfig(preferredKey, (await kv.get(preferredKey))?.string());
        if (config) this.cache.set(preferredKey, config);
        if (config?.asset_number === asset) return { key: preferredKey, config };
      } catch (error) {
        console.error(`Failed to load preferred config key ${preferredKey}:`, error);
      }
    }
    for (const [key, config] of await this.list()) {
      if (config.asset_number === asset) return { key, config };
    }
    return null;
  }

  /**
   * Normalizes a config and writes it as JSON (two-space indentation).
   *
   * A new config goes to `<site>.<box>.<source>.config`; an edit that keeps site, box
   * and source stays under the key it was loaded from; an edit that changes any of
   * them moves to the key of the new identity. A move writes the new key first and
   * deletes the old key only after that write succeeded, so a failed write never
   * loses the config. Saving onto a key that holds another config is refused; taken
   * keys and the stored identity come from the in-memory copy.
   *
   * @param config - Config from the form.
   * @param from - Key the config was loaded from, or `null` for a new config.
   * @param confirmMove - Asked before a move with the old and the new key; returning
   *   `false` stops the save (`declined`). Without it a move is not confirmed.
   * @returns The key written, or why not. Never rejects; failures are logged.
   */
  async save(
    config: LabJackConfig,
    from: { key: string } | null,
    confirmMove?: (oldKey: string, newKey: string) => boolean
  ): Promise<SaveResult> {
    const updated = normalizeLabJackConfig(config)!;
    const original = from ? this.cache.get(from.key) ?? null : null;
    const { key, previousKey, conflict } = planSave(from?.key ?? null, original, updated, (k) => this.cache.has(k));
    if (conflict) {
      return {
        ok: false,
        reason: "conflict",
        message: `Not saved: another configuration already uses key "${key}". Change the site, box or source.`
      };
    }
    if (previousKey && confirmMove && !confirmMove(previousKey, key)) {
      return { ok: false, reason: "declined", message: "" };
    }

    let kv: KV;
    try {
      kv = await this.kv();
      await kv.put(key, JSON.stringify(updated, null, 2));
    } catch (error) {
      console.error("Failed to update config:", error);
      return { ok: false, reason: "write", message: "Failed to save LabJack configuration" };
    }
    this.cache.set(key, updated);

    if (previousKey) {
      try {
        await kv.delete(previousKey);
        this.cache.delete(previousKey);
      } catch (error) {
        console.error("Failed to delete key:", error);
        return {
          ok: false,
          reason: "old-key-left",
          key,
          message: `Saved under "${key}", but the old key "${previousKey}" could not be deleted. Delete it by hand.`
        };
      }
    }
    return { ok: true, key };
  }

  /**
   * Deletes one config key. Uses the KV `delete` operation, which records a delete
   * marker rather than purging the key's history.
   *
   * @param key - Key to delete.
   * @returns `true` if the key was deleted; `false` (logged) otherwise.
   */
  async remove(key: string): Promise<boolean> {
    try {
      await (await this.kv()).delete(key);
      this.cache.delete(key);
      return true;
    } catch (error) {
      console.error("Failed to delete key:", error);
      return false;
    }
  }
}

/** The session's config store, on {@link sharedConnection}. */
export const configStore = new ConfigStore(() => sharedConnection());
