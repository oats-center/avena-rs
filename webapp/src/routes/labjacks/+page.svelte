<script lang="ts">
    import { onMount, onDestroy } from "svelte";
    import { clearSession, configStore, readSession, sharedConnection } from "$lib/config-store";
    import DeviceCard from "$lib/components/DeviceCard.svelte";
    import DeviceSetup from "$lib/components/DeviceSetup.svelte";
    import { planSparklines } from "$lib/device-live";
    import { newLabJackConfig, newVwireConfig, type LabJackConfig } from "$lib/labjack-config";
    import type { NatsService } from "$lib/nats.svelte";

    /** Where the first load (or a retry) stands. Cards and "Add" exist only in `ready`. */
    type Load =
        | { s: "loading" }
        | { s: "needLogin" }
        | { s: "failed"; message: string }
        | { s: "ready" };

    /** What the setup screen is doing. `key` is the KV key the edited config was loaded from. */
    type Editor =
        | { s: "closed" }
        | { s: "adding"; draft: LabJackConfig }
        | { s: "editing"; key: string; original: LabJackConfig };
    
    /**
     * Configs shown as cards, keyed by their KV key in `avenabox`: a copy of the config
     * store's. Replaced, not mutated, on change.
     */
    let labjacks = $state<Map<string, LabJackConfig>>(new Map());
    let load = $state<Load>({ s: "loading" });
    /** The shared connection the cards subscribe on; `null` until the first load. */
    let service = $state.raw<NatsService | null>(null);
    /**
     * Keys of devices above 2000 Hz whose streamer publishes no view stream (reported
     * by their card): they count at their full rate in the budget and use the live
     * subjects. Kept until the page is left. Replaced, not mutated.
     */
    let noView = $state.raw<ReadonlySet<string>>(new Set());
    /**
     * Which cards draw sparklines, in card order: the page's cards share one bandwidth
     * budget (see `planSparklines`); the others only probe for their state.
     */
    const sparklines = $derived(
        planSparklines(
            Array.from(labjacks.values(), (config) => config.sensor_settings),
            undefined,
            Array.from(labjacks.keys(), (key) => noView.has(key))
        )
    );
    let editor = $state<Editor>({ s: "closed" });
    /** Why the last save failed; shown at the top of the setup screen. */
    let saveError = $state<string>("");
    /**
     * A failed delete, or a move whose old key could not be removed; a dismissible alert
     * above the cards. Never a load failure, so it offers no Retry.
     */
    let actionError = $state<string>("");
    /** Config the setup screen edits, or `null` while it is closed. */
    const editorConfig = $derived(
        editor.s === "adding" ? editor.draft : editor.s === "editing" ? editor.original : null
    );
    /** Every loaded config except the one being edited, for the duplicate checks. */
    const otherConfigs = $derived(
        Array.from(labjacks).filter(([key]) => editor.s !== "editing" || key !== editor.key).map(([, config]) => config)
    );
    /** Host of the server this session is connected to, for the header. */
    let host = $state("");
    /** Incremented by each {@link loadLabJacks} call; older calls see they are stale. */
    let loadGeneration = 0;

    onMount(() => {
        host = (readSession()?.server ?? "").replace(/^\w+:\/\//, "").replace(/[:/].*$/, "");
        loadLabJacks();
    });
    // A load still waiting must not touch the page after it is gone.
    onDestroy(() => {
        loadGeneration++;
    });

    /**
     * Loads all LabJack configs over the session's shared connection.
     *
     * `configStore.list()` reads every `*.*.*.config` key of bucket `avenabox` with one
     * consumer; a value that does not parse is logged and skipped. Replaces
     * {@link labjacks} with the result and sets `load` to `ready`, or to `needLogin`
     * when login data is missing, or to `failed` when the connection or the listing
     * fails; the promise does not reject.
     *
     * @remarks
     * Also used by the Retry button. If a newer call starts, or the page is destroyed,
     * while this one is waiting, this one changes nothing.
     */
    async function loadLabJacks() {
        const generation = ++loadGeneration;
        load = { s: "loading" };
        if (!readSession()) {
            load = { s: "needLogin" };
            return;
        }
        try {
            const connected = await sharedConnection();
            if (generation !== loadGeneration) return;
            if (!connected) {
                load = { s: "failed", message: "Failed to connect to NATS server" };
                return;
            }
            const configs = await configStore.list();
            if (generation !== loadGeneration) return;
            service = connected;
            labjacks = configs;
            load = { s: "ready" };
        } catch (err) {
            if (generation !== loadGeneration) return;
            console.error("Error loading LabJacks:", err);
            load = { s: "failed", message: "Failed to load LabJack configurations" };
        }
    }

    /**
     * Opens or closes the setup screen, clearing the previous save failure.
     *
     * @param next - `adding` with a starter config (see `newLabJackConfig`), `editing`
     *   with the card's key and config (the screen deep-copies it, so edits never reach
     *   the card's object until they are saved; saves go back to that key), or `closed`.
     */
    function setEditor(next: Editor) {
        saveError = "";
        editor = next;
    }

    /**
     * Deletes a config from KV after the user confirms. On success the card is removed
     * from {@link labjacks} and the setup screen closes; on failure `actionError` is set
     * (and shown once the screen is closed).
     *
     * @param key - KV key in `avenabox` to delete.
     */
    async function handleDelete(key: string) {
        const name = labjacks.get(key)?.labjack_name ?? key;
        if (!confirm(`Delete LabJack "${name}" (key "${key}") from KV? This cannot be undone.`)) {
            return;
        }

        actionError = "";
        if (await configStore.remove(key)) {
            labjacks = configStore.configs();
            setEditor({ s: "closed" });
        } else {
            actionError = `Failed to delete LabJack "${name}".`;
        }
    }

    /**
     * Writes a config from the setup screen to KV with `configStore.save` and updates the
     * card list.
     *
     * The store chooses the key: a new config goes to `<site>.<box>.<source>.config`;
     * an edit that keeps site, box and source stays under the key it was loaded from;
     * an edit that changes any of them moves to the key of the new identity, after the
     * user confirms. Saving onto a key that already holds another config is refused.
     *
     * A move writes the new key and only then deletes the old one. If the delete
     * fails, both keys remain and `actionError` says so. Edge boxes read the key named
     * in their `CFG_KEY` setting and ignore deletes, so a box keeps running its last
     * config until `CFG_KEY` is changed to the new key.
     *
     * On success the screen closes; on failure it stays open and shows `saveError`.
     *
     * @param config - Config returned by `DeviceSetup`.
     */
    async function handleSave(config: LabJackConfig) {
        if (editor.s === "closed") return;
        saveError = "";
        const result = await configStore.save(config, editor.s === "editing" ? editor : null, (oldKey, newKey) =>
            confirm(
                `Site, box or source changed, so this configuration moves from "${oldKey}" to "${newKey}".\n\n` +
                `An edge box reads the key named in its CFG_KEY setting. Until that is changed to "${newKey}", ` +
                `the box keeps running its last configuration and does not see this edit.\n\nContinue?`
            )
        );
        if (result.ok || result.reason === "old-key-left") {
            if (!result.ok) actionError = result.message;
            labjacks = configStore.configs();
            setEditor({ s: "closed" });
        } else {
            saveError = result.message;
        }
    }

    /**
     * Saves a device's `labjack_on_off` from its card's Stop/Start button, under the
     * key it was loaded from. On failure `actionError` says so and the card keeps its
     * state.
     *
     * @param key - The device's KV key.
     * @param config - The device as shown.
     * @param on - The new state.
     */
    async function setPower(key: string, config: LabJackConfig, on: boolean) {
        actionError = "";
        const updated = { ...config, sensor_settings: { ...config.sensor_settings, labjack_on_off: on } };
        const result = await configStore.save(updated, { key });
        if (result.ok) {
            labjacks = configStore.configs();
        } else {
            actionError = `Could not ${on ? "start" : "stop"} "${config.labjack_name}": ${result.message}`;
        }
    }

    /**
     * Ends the session (login data and shared connection) and does a full page load of
     * `/?manual`, so the login page waits instead of using a built-in login again.
     */
    function logout() {
        clearSession();
        window.location.href = "/?manual";
    }
</script>

<!--
@component
Device list at `/labjacks`. It takes no URL parameters.

Uses the session's shared connection to central NATS (`sharedConnection` in
`$lib/config-store`: the one the login page opened, or a new one from the stored login
data after a page reload) and never closes it. Without login data it shows only a link
back to `/`. The header shows the server's host with a dot (green once the configs are
loaded, red when loading failed) and the logout button, which closes the shared
connection.

KV bucket `avenabox`, through `configStore`:
- Reads every key matching `*.*.*.config` (one LabJack config each, shown as a card).
- Writes a config to `<site>.<box>.<source>.config` on save (an edit that changes site,
  box or source moves it to the new key and then deletes the old one), deletes a config
  key on delete.

Each card (`DeviceCard`) shows the name, a live state, scan rate, channel count, input
range and its channels. The state comes from the device's live subjects
(`avenars.<site>.<box>.<source>.live.chNN`, core NATS subscriptions on the shared
connection): Recording while messages arrive, No data when `labjack_on_off` is set but
none arrived for 5 s, Stopped when it is not. All cards together may receive 20 kS/s
(received rate x channels, `planSparklines` in `$lib/device-live`; above 2000 Hz a
device is received on its view subjects at no more than 2000 Hz, so six channels at
10 kHz count 12 kS/s, unless its streamer publishes no view stream): a device inside that
budget subscribes to its first 6 channels and draws each as a 5 s sparkline with its
latest calibrated value; any other device receives one message every 2 s from one
channel, for the state only. Cards unsubscribe when the page is left, the setup screen
opens or their config changes. The card body links to
`/labjacks/plots/<asset_number>?key=<kv key>`; the settings button
opens `DeviceSetup` in place of the list, as do the add tile's halves (LabJack, vibrating
wire) with a starter config. Delete is inside the setup screen. A failed delete, or a move that left its old
key behind, is a dismissible line above the cards.
-->
<svelte:head>
    <title>Devices - Avena</title>
</svelte:head>

{#if editorConfig}
    <DeviceSetup
        config={editorConfig}
        isAddingNew={editor.s === "adding"}
        others={otherConfigs}
        {saveError}
        onSave={handleSave}
        onClose={() => setEditor({ s: "closed" })}
        onDelete={editor.s === "editing" ? () => editor.s === "editing" && handleDelete(editor.key) : undefined}
    />
{:else}
    <div class="min-h-screen bg-base-300 text-base-content">
        <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-6">
            <div class="flex items-center gap-2.5">
                <svg aria-hidden="true" class="text-primary" width="22" height="22" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 14h5l3-9 5 18 4-13 2 4h5"/></svg>
                <span class="font-semibold">Avena</span>
            </div>
            {#if load.s === "needLogin"}
                <a href="/" class="btn-line">Log in</a>
            {:else}
                <div class="flex items-center gap-4">
                    <span id="server-host" class="num flex items-center gap-2 text-[13px] text-muted">
                        <span class="h-2 w-2 rounded-full {load.s === 'ready' ? 'bg-success' : load.s === 'failed' ? 'bg-error' : 'bg-edge'}"></span>{host}
                    </span>
                    <button type="button" id="logout" class="btn-icon" aria-label="Log out" onclick={logout}>
                        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3M12 12l3-3-3-3M15 9H7"/></svg>
                    </button>
                </div>
            {/if}
        </header>

        <main class="mx-auto flex max-w-[1200px] flex-col gap-5 px-4 py-8 sm:px-6">
            {#if actionError}
                <p class="flex items-center justify-between gap-3 text-sm text-error" role="alert">
                    {actionError}
                    <button type="button" class="btn-line" onclick={() => (actionError = "")}>Dismiss</button>
                </p>
            {/if}

            {#if load.s === "loading"}
                <p class="text-sm text-muted" role="status">Loading…</p>
            {:else if load.s === "failed"}
                <p class="flex items-center justify-between gap-3 text-sm text-error" role="alert">
                    {load.message}
                    <button type="button" class="btn-line" onclick={loadLabJacks}>Retry</button>
                </p>
            {:else if load.s === "ready"}
                <div class="grid grid-cols-[repeat(auto-fill,minmax(min(340px,100%),1fr))] gap-5">
                    {#each Array.from(labjacks) as [key, config], index (key)}
                        <DeviceCard id={key} {config} {service} sparklines={sparklines[index] ?? false}
                            fullRate={noView.has(key)} onNoView={() => (noView = new Set(noView).add(key))}
                            onEdit={() => setEditor({ s: "editing", key, original: config })}
                            onPower={(on) => setPower(key, config, on)} />
                    {/each}
                    <div class="grid min-h-[240px] grid-rows-2 divide-y divide-dashed divide-edge rounded-xl border border-dashed border-edge text-[15px] text-muted">
                        {#each [["add-device", "LabJack", newLabJackConfig], ["add-vwire", "Vibrating wire", newVwireConfig]] as const as [id, label, starter]}
                            <button type="button" {id} class="flex items-center justify-center gap-2.5 hover:text-base-content"
                                onclick={() => setEditor({ s: "adding", draft: starter() })}>
                                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 3v12M3 9h12"/></svg>
                                {label}
                            </button>
                        {/each}
                    </div>
                </div>
            {/if}
        </main>
    </div>
{/if}
