/**
 * NATS subject and KV key builders for LabJack live data, configs and exports.
 *
 * These mirror the builders in `rust-ljm/src/subjects.rs`, which the streamer,
 * archiver and exporter use, so the dashboard subscribes and publishes on the same
 * names. Two live-data layouts exist:
 *
 * - Legacy, keyed by asset number: `<root>.<asset>.data.chNN`, for example
 *   `avenabox.1456.data.ch11`. The root is used exactly as configured.
 * - Structured, keyed by identity: `avenars.<site>.<box>.<source>.live.chNN`, for
 *   example `avenars.i69.i69-mu1.i69-lj2.live.ch11`. Every token is sanitized.
 *
 * Above 2000 Hz each channel also has a view subject, the same name with `view` in
 * place of `live` (legacy: of `data`), carrying a decimated copy for live plots.
 *
 * The structured layout is used when the root is `avenars` or any of site, box or
 * source ID is set.
 *
 * @module
 */

/** Fields of a LabJack config (KV bucket `avenabox`) that name its subjects. */
export interface LabJackSubjectConfig {
  /** Root subject token, such as `avenabox` (legacy) or `avenars` (structured). */
  nats_subject: string;
  /** Asset number. Used in legacy subjects and as the last source ID fallback. */
  asset_number: number;
  /** LabJack name. Used as the source ID when `source_id` is empty. */
  labjack_name?: string;
  /** Site ID, the `<site>` token of structured subjects. */
  site_id?: string | null;
  /** Edge box ID, the `<box>` token of structured subjects. */
  box_id?: string | null;
  /** Source type. Kept for config compatibility; no builder here reads it. */
  source_type?: string | null;
  /** Source ID, the `<source>` token of structured subjects. */
  source_id?: string | null;
}

/**
 * Reports whether a UTF-16 code unit is a character Rust's `char::is_whitespace`
 * accepts (the Unicode `White_Space` set, all in the BMP). JavaScript's `\s` differs
 * from it: it also matches U+FEFF and misses U+0085.
 *
 * @param code - UTF-16 code unit.
 * @returns `true` for U+0009-U+000D, space, U+0085, U+00A0, U+1680, U+2000-U+200A,
 *   U+2028, U+2029, U+202F, U+205F and U+3000.
 */
function isRustWhitespace(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0x85) return false;
  return (
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

/**
 * Converts free-form identity text into a single NATS subject token.
 *
 * Works character by character, exactly like the Rust `sanitize_token`: ASCII letters
 * are lowercased, ASCII digits, `_` and `-` are kept, each whitespace character, `.`
 * and `/` becomes its own `-`, and every other character (including non-ASCII
 * letters) is dropped. Leading and trailing `-` are then stripped. This keeps `.` and
 * the wildcards `*` and `>` out of the token.
 *
 * @param raw - Identity text such as a site ID, box ID or LabJack name.
 * @returns The token, or `unknown` if nothing usable remains.
 *
 * @example
 * ```ts
 * sanitizeToken("I69 MU1");  // "i69-mu1"
 * sanitizeToken("a  b");     // "a--b"
 * sanitizeToken("site.a/b"); // "site-a-b"
 * sanitizeToken(" *> ");     // "unknown"
 * ```
 */
function sanitizeToken(raw: string): string {
  // Code units, not code points: every character kept or mapped is in the BMP, and
  // both halves of a surrogate pair are dropped, just as the whole character was.
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 0x20); // A-Z to a-z
    } else if ((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x5f || code === 0x2d) {
      out += raw[i]; // a-z, 0-9, `_`, `-`
    } else if (code === 0x2e || code === 0x2f || isRustWhitespace(code)) {
      out += "-"; // `.`, `/`, whitespace
    }
  }

  // Trim leading and trailing `-`.
  let start = 0;
  let end = out.length;
  while (start < end && out.charCodeAt(start) === 0x2d) start++;
  while (end > start && out.charCodeAt(end - 1) === 0x2d) end--;
  const trimmed = out.slice(start, end);
  return trimmed || "unknown";
}

/**
 * Formats an asset number with the three-digit legacy subject width.
 *
 * @param asset - Asset number.
 * @returns The number zero-padded to at least three digits, e.g. `7` gives `007`.
 *   Longer numbers are not truncated.
 */
function padAsset(asset: number): string {
  return String(asset).padStart(3, "0");
}

/**
 * Formats a LabJack channel number as the `chNN` token used in subjects.
 *
 * @param channel - LabJack channel number.
 * @returns `ch` followed by the number zero-padded to at least two digits.
 *
 * @example
 * ```ts
 * padChannel(3);   // "ch03"
 * padChannel(120); // "ch120"
 * ```
 */
export function padChannel(channel: number): string {
  return `ch${String(channel).padStart(2, "0")}`;
}

/**
 * Reports whether a config uses the structured site/box/source layout.
 *
 * @param config - LabJack config.
 * @returns `true` if the trimmed root is `avenars` or any of `site_id`, `box_id` or
 *   `source_id` is non-empty.
 *
 * @remarks
 * `normalizeLabJackConfig` (`labjack-config.ts`) fills an absent `source_id` with
 * `labjack_name` and an absent `nats_subject` with `avenars`, and every config the
 * dashboard uses goes through it. So the legacy layout is reached only by a stored
 * config with a root other than `avenars`, no site and box, and either an explicitly
 * empty `source_id` or an empty `labjack_name`.
 */
function usesStructuredNamespace(config: LabJackSubjectConfig): boolean {
  return config.nats_subject.trim() === "avenars" || Boolean(config.site_id || config.box_id || config.source_id);
}

/**
 * Derives the sanitized tokens that name one source in structured subjects and keys.
 *
 * Missing or empty values fall back to `unknown-site` and `unknown-box`, and the source
 * falls back from `source_id` to `labjack_name` to `asset<NNN>`, like Rust's
 * `source_token`.
 *
 * @param config - Identity fields of the config.
 * @param sourceWithoutAsset - Source text to use in place of `asset<NNN>`. Only
 *   {@link labjackConfigKey} passes it, for a config without a usable asset number; the
 *   subject builders format whatever number they are given.
 * @returns The tokens. `root` is the sanitized `nats_subject` (`unknown` without one).
 */
function sourceIdentity(
  config: {
    nats_subject?: string;
    site_id?: string | null;
    box_id?: string | null;
    source_id?: string | null;
    labjack_name?: string | null;
    asset_number?: number | null;
  },
  sourceWithoutAsset?: string
): { root: string; site: string; box: string; source: string } {
  return {
    root: sanitizeToken(config.nats_subject ?? ""),
    site: sanitizeToken(config.site_id || "unknown-site"),
    box: sanitizeToken(config.box_id || "unknown-box"),
    source: sanitizeToken(
      config.source_id || config.labjack_name || sourceWithoutAsset || `asset${padAsset(config.asset_number as number)}`
    )
  };
}

/**
 * Builds the live-data subject for one LabJack channel.
 *
 * Legacy configs give `<root>.<asset>.data.chNN`, with the root used as configured
 * and the asset padded to three digits. Structured configs give
 * `<root>.<site>.<box>.<source>.live.chNN` with every token sanitized. Missing
 * values fall back to `unknown-site` and `unknown-box`, and the source falls back
 * from `source_id` to `labjack_name` to `asset<NNN>`.
 *
 * @param config - LabJack config.
 * @param channel - LabJack channel number.
 * @returns The subject the streamer publishes that channel's FlatBuffer `Scan`
 *   messages on.
 *
 * @example
 * ```ts
 * liveLabJackChannelSubject({ nats_subject: "avenabox", asset_number: 1456 }, 11);
 * // "avenabox.1456.data.ch11"
 * liveLabJackChannelSubject({
 *   nats_subject: "avenars", asset_number: 1456,
 *   site_id: "i69", box_id: "i69-mu1", source_id: "i69-lj2",
 * }, 11);
 * // "avenars.i69.i69-mu1.i69-lj2.live.ch11"
 * ```
 */
export function liveLabJackChannelSubject(config: LabJackSubjectConfig, channel: number): string {
  return channelSubject(config, "live", padChannel(channel));
}

/**
 * Builds a per-channel data subject of one source: the one place that knows both
 * layouts, shared by the live and view builders.
 *
 * @param config - LabJack config.
 * @param stream - `live` for the full-rate stream, `view` for the thinned copy. The
 *   legacy layout names the full-rate stream `data`.
 * @param channelToken - Last token, `chNN` (or `ch##` for a display pattern).
 */
function channelSubject(config: LabJackSubjectConfig, stream: "live" | "view", channelToken: string): string {
  if (!usesStructuredNamespace(config)) {
    return `${config.nats_subject}.${padAsset(config.asset_number)}.${stream === "live" ? "data" : "view"}.${channelToken}`;
  }

  const { root, site, box, source } = sourceIdentity(config);
  return `${root}.${site}.${box}.${source}.${stream}.${channelToken}`;
}

/**
 * Builds the view subject for one LabJack channel: the live subject with the token
 * `live` (legacy: `data`) replaced by `view`.
 *
 * Above 2000 Hz the streamer also publishes each channel there, low-pass filtered and
 * decimated, for live plots over a slow link (see `view-stream.ts`). At lower rates
 * nothing is published on it. Identity, sanitizing and fallbacks are those of
 * {@link liveLabJackChannelSubject}.
 *
 * @param config - LabJack config.
 * @param channel - LabJack channel number.
 * @returns The subject of that channel's decimated FlatBuffer `Scan` messages.
 *
 * @example
 * ```ts
 * viewLabJackChannelSubject({ nats_subject: "avenabox", asset_number: 1456 }, 11);
 * // "avenabox.1456.view.ch11"
 * viewLabJackChannelSubject({
 *   nats_subject: "avenars", asset_number: 1456,
 *   site_id: "i69", box_id: "i69-mu1", source_id: "i69-lj2",
 * }, 11);
 * // "avenars.i69.i69-mu1.i69-lj2.view.ch11"
 * ```
 */
export function viewLabJackChannelSubject(config: LabJackSubjectConfig, channel: number): string {
  return channelSubject(config, "view", padChannel(channel));
}

/**
 * Builds a label describing the live subjects of all channels of one source.
 *
 * Same layout and fallbacks as {@link liveLabJackChannelSubject}, with `ch##` in
 * place of the channel token. `ch##` is not a NATS wildcard, so the result is for
 * display only and cannot be subscribed to.
 *
 * @param config - LabJack config.
 * @returns For example `avenars.i69.i69-mu1.i69-lj2.live.ch##`.
 */
export function liveLabJackChannelPattern(config: LabJackSubjectConfig): string {
  return channelSubject(config, "live", "ch##");
}

/**
 * Builds the key of a LabJack config in the KV bucket `avenabox`.
 *
 * Every token is sanitized. Missing or empty values fall back to `unknown-site` and
 * `unknown-box`, and the source falls back from `source_id` to `labjack_name` to
 * `asset<NNN>`, the same order as the subject builders and Rust's `source_token`.
 * Only without an asset number does the source become `unknown-source`.
 *
 * @param config - Identity fields of the config.
 * @returns `<site>.<box>.<source>.config`, e.g. `i69.i69-mu1.i69-lj2.config`.
 *
 * @example
 * ```ts
 * labjackConfigKey({ site_id: "i69", box_id: "i69-mu1", source_id: "i69-lj2" });
 * // "i69.i69-mu1.i69-lj2.config"
 * labjackConfigKey({ site_id: "i69", box_id: "i69-mu1", source_id: "", labjack_name: "", asset_number: 7 });
 * // "i69.i69-mu1.asset007.config"
 * ```
 */
export function labjackConfigKey(config: {
  site_id?: string | null;
  box_id?: string | null;
  source_id?: string | null;
  labjack_name?: string | null;
  asset_number?: number | null;
}): string {
  const asset = config.asset_number;
  const hasAsset = typeof asset === "number" && Number.isSafeInteger(asset) && asset >= 0;
  const { site, box, source } = sourceIdentity(config, hasAsset ? undefined : "unknown-source");
  return `${site}.${box}.${source}.config`;
}

/**
 * Builds the export request subject for one archived source.
 *
 * Always uses the structured layout, even for legacy configs, with the same token
 * sanitizing and fallbacks as {@link liveLabJackChannelSubject}. The exporter on the
 * edge box listens on this subject.
 *
 * @param config - LabJack config.
 * @returns `<root>.<site>.<box>.<source>.export.request`, e.g.
 *   `avenars.i69.i69-mu1.i69-lj2.export.request`.
 */
export function archiveExportRequestSubject(config: LabJackSubjectConfig): string {
  const { root, site, box, source } = sourceIdentity(config);
  return `${root}.${site}.${box}.${source}.export.request`;
}

/**
 * Builds the prefix of a box's camera subjects, served by the `camera` service on the
 * box (`rust-ljm/src/camera.rs`).
 *
 * The camera belongs to the box, so `camera` takes the source token's place. Tokens
 * are sanitized like {@link liveLabJackChannelSubject}'s; a blank root, site or box
 * becomes `avenars`, `unknown-site` or `unknown-box`.
 *
 * @param config - Any device config of the box.
 * @returns `<root>.<site>.<box>.camera.video`, e.g. `avenars.i69.i69-mu1.camera.video`.
 */
export function cameraVideoPrefix(config: {
  nats_subject?: string;
  site_id?: string | null;
  box_id?: string | null;
}): string {
  const token = (value: string | null | undefined, fallback: string) =>
    sanitizeToken(value?.trim() ? value : fallback);
  return `${token(config.nats_subject, "avenars")}.${token(config.site_id, "unknown-site")}.${token(config.box_id, "unknown-box")}.camera.video`;
}
