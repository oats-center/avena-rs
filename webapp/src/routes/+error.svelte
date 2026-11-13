<script lang="ts">
    import { page } from "$app/state";

    /** Short heading for the status code. */
    const heading = $derived(
        page.status === 404 ? "Page not found" : page.status >= 500 ? "Something went wrong" : "Request failed"
    );
</script>

<!--
@component
Error page for every route, shown by SvelteKit for unknown URLs (404) and for errors
thrown while loading a page. Shows the status code, a short heading, the error's message
when it has one, and links to the device list and the login page. It makes no NATS calls.
-->
<svelte:head>
    <title>{page.status} {heading} - Avena</title>
</svelte:head>

<div class="flex min-h-screen items-center justify-center bg-base-300 px-4 py-8 text-base-content">
    <div class="flex w-full max-w-[380px] flex-col gap-5">
        <h1 class="text-[22px] font-semibold tracking-tight"><span class="num text-primary">{page.status}</span> {heading}</h1>
        {#if page.error?.message && page.error.message !== "Not Found"}
            <p class="break-words text-sm text-soft">{page.error.message}</p>
        {/if}
        <div class="flex gap-2">
            <a href="/labjacks" class="btn-main">Devices</a>
            <a href="/" class="btn-line">Log in</a>
        </div>
    </div>
</div>
