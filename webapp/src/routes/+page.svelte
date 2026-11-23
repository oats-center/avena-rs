<script lang="ts">
    import { onMount } from "svelte";
    import { goto } from "$app/navigation";
    import { env } from "$env/dynamic/public";
    import { openSharedConnection, readSession, writeSession } from "$lib/config-store";

    /** localStorage item holding the last server URL that connected. */
    const SERVER_ITEM = "avena.server";

    /**
     * WebSocket URL of central NATS as typed by the user. A bare host is accepted too
     * (see `connectWithReason` in `$lib/nats.svelte`). Starts from the server's
     * `PUBLIC_DEFAULT_SERVER`, else central NATS.
     */
    let serverName = $state(env.PUBLIC_DEFAULT_SERVER?.trim() || "ws://nats1.oats:8080");
    /** File chosen in the credentials input, kept to show its name. */
    let credentialsFile = $state<File | null>(null);
    let loading = $state(false);
    /** Error shown under the Connect button. Empty hides it. */
    let alert = $state("");
    /** Built-in login from the server (`/login-creds`), used when no file is chosen. */
    let builtInCreds = $state("");
    /** True when `/login-creds` failed or answered with a server error: the box is down. */
    let serverDown = $state(false);
    /** The credentials file input, read again at submit time. */
    let credentialsInput = $state<HTMLInputElement | null>(null);
    /** True while a connection attempt is running, so a second submit is ignored. */
    let connecting = false;

    // A tab that is already logged in goes on to the device list. Otherwise start from
    // the last server; a file picked before hydration fired no `change`, so show it.
    // When the server has a built-in login, connect with it at once, unless the URL
    // has `?manual` (set by logout).
    onMount(() => {
        if (readSession()) return void openDevices();
        serverName = localStorage.getItem(SERVER_ITEM) ?? serverName;
        credentialsFile = credentialsInput?.files?.[0] ?? credentialsFile;
        void loadBuiltInCreds().then(() => {
            const manual = new URLSearchParams(window.location.search).has("manual");
            if (builtInCreds && !manual) void connectToNats();
        });
    });

    /**
     * Fetches the server's built-in login into `builtInCreds`; leaves it empty if there is
     * none (404). When the request fails or the server answers with an error (the box is
     * offline behind a proxy, say), `alert` says so, since a credentials file will not
     * help then.
     */
    async function loadBuiltInCreds() {
        try {
            const response = await fetch("/login-creds", { cache: "no-store" });
            if (response.ok) builtInCreds = (await response.text()).trim();
            else if (response.status !== 404) {
                serverDown = true;
                alert = `The server is not responding (HTTP ${response.status}). Try again later.`;
            }
        } catch (error) {
            serverDown = true;
            alert = "The server cannot be reached. Try again later.";
            console.error("Error fetching built-in login:", error);
        }
    }

    /** Navigates to `/labjacks`, with a full page load if client-side navigation fails. */
    function openDevices() {
        return goto("/labjacks").catch(() => window.location.assign("/labjacks"));
    }

    /**
     * Connects with the server URL and credentials, then moves on to `/labjacks`.
     *
     * Opens the session's shared connection (`openSharedConnection`), which the other
     * pages then use instead of connecting again. On success it stores the login data
     * with `writeSession` and the server URL in localStorage, then navigates. On failure
     * it sets `alert` to the reason (see `ConnectFailure` in `$lib/nats.svelte`); the raw
     * error is in the console. Errors are caught, so the returned promise does not reject.
     *
     * The credentials file is read from the input here, at submit time, so a file chosen
     * before the page finished loading is still used. Only one attempt runs at a time; a
     * submit while one is running is ignored.
     */
    async function connectToNats() {
        if (connecting) return;
        if (!serverName.trim()) {
            alert = "Enter a server URL";
            return;
        }

        connecting = true;
        let creds = "";
        try {
            const file = credentialsInput?.files?.[0] ?? credentialsFile;
            if (file) {
                credentialsFile = file;
                creds = await file.text();
            }
        } catch (error) {
            connecting = false;
            alert = "Could not read the credentials file";
            console.error("Error reading file:", error);
            return;
        }
        creds ||= builtInCreds;
        if (!creds) {
            connecting = false;
            alert = "Choose a credentials file";
            return;
        }

        alert = "";
        loading = true;
        try {
            const session = { server: serverName, creds };
            const result = await openSharedConnection(session);
            if (result.ok) {
                writeSession(session);
                localStorage.setItem(SERVER_ITEM, serverName);
                await openDevices();
            } else {
                alert = result.message;
            }
        } catch (error) {
            alert = "Connection failed";
            console.error("Error Initializing NATS Connection:", error);
        } finally {
            loading = false;
            connecting = false;
        }
    }
</script>

<!--
@component
Login page at `/`. It takes no URL parameters.

The user enters the WebSocket URL of central NATS and picks a `.creds` file. The URL
starts as the last one that connected from this browser (localStorage item
`avena.server`), else `ws://nats1.oats:8080`. On submit the page opens the session's
shared connection (`openSharedConnection` in `$lib/config-store`), which the other pages
reuse, and stores the login data with `writeSession` (sessionStorage, this tab only), so
a page reload can connect again. The credentials are never written to localStorage.

When the server sets `LOGIN_CREDS_FILE` (see `routes/login-creds`), the page connects
on load with that built-in login and the server URL, and the credentials field is
hidden; with `?manual` in the URL (after logout) it waits for Connect instead.

A failed attempt shows one line under the button saying why: the server cannot be
reached, it rejected the credentials, the file is not a NATS credentials file, an https
page was given a `ws://` URL, or else the server's own message.

It then navigates to `/labjacks`. A tab that already holds login data goes there at
once; log out there to connect to another server. The page subscribes to no subjects
and reads or writes no KV keys.
-->
<svelte:head>
    <title>Avena</title>
</svelte:head>

<div class="flex min-h-screen items-center justify-center bg-base-300 px-4 py-8 text-base-content">
    <form class="flex w-full max-w-[380px] flex-col gap-5" onsubmit={(event) => { event.preventDefault(); connectToNats(); }}>
        <div class="mb-3 flex items-center gap-3">
            <svg aria-hidden="true" class="text-primary" width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 14h5l3-9 5 18 4-13 2 4h5"/></svg>
            <h1 class="text-[22px] font-semibold tracking-tight">Avena</h1>
        </div>
        <div class="flex flex-col gap-2">
            <label class="cap" for="server">Server</label>
            <input id="server" type="text" class="field num bg-base-100" bind:value={serverName} autocomplete="url" />
        </div>
        {#if !builtInCreds && !serverDown}
        <div class="flex flex-col gap-2">
            <label class="cap" for="creds">Credentials</label>
            <label for="creds" class="field num flex cursor-pointer items-center justify-between gap-3 bg-base-100 focus-within:border-primary">
                <span class="flex min-w-0 items-center gap-2.5">
                    {#if credentialsFile}
                        <svg aria-hidden="true" class="shrink-0 text-success" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3L13 4.5"/></svg>
                    {/if}
                    <span class="truncate">{credentialsFile?.name ?? ".creds"}</span>
                </span>
                <span class="font-sans text-[13px] text-muted">{credentialsFile ? "Change" : "Choose"}</span>
                <input id="creds" type="file" accept=".creds,.txt" class="sr-only" bind:this={credentialsInput}
                    onchange={() => { credentialsFile = credentialsInput?.files?.[0] ?? credentialsFile; alert = ""; }} />
            </label>
        </div>
        {/if}
        <button id="connect" type="submit" class="btn-main mt-2 text-[15px]" disabled={loading} aria-busy={loading}>Connect</button>
        {#if alert}<p id="login-error" class="break-words text-sm text-error" role="alert">{alert}</p>{/if}
    </form>
</div>
