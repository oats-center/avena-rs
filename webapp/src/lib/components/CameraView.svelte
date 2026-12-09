<!--
@component
Live camera view: plays a box's camera over NATS (`nats`: the connection and the
box's camera subject prefix, with `playNatsCamera`), or the fragmented-MP4 stream at
`src` (the webapp's `/camera` route, with `playLiveMp4`). The stream runs only while
the view is mounted and the tab is visible, so the box reads its camera only while
someone is watching. While
(re)connecting, the last frame is dimmed under a spinner. Double-click for fullscreen.
-->
<script lang="ts">
    import { onMount } from "svelte";
    import type { NatsConnection } from "@nats-io/nats-core";
    import { playLiveMp4, playNatsCamera } from "$lib/camera";

    let { src, nats }: { src?: string; nats?: { connection: NatsConnection; prefix: string } } = $props();

    let video: HTMLVideoElement;
    let live = $state(false);

    onMount(() => {
        let stop: (() => void) | null = null;
        const sync = () => {
            stop?.();
            const onLive = (value: boolean) => (live = value);
            stop = document.hidden
                ? null
                : nats
                  ? playNatsCamera(video, nats.connection, nats.prefix, onLive)
                  : src
                    ? playLiveMp4(video, src, onLive)
                    : null;
        };
        sync();
        document.addEventListener("visibilitychange", sync);
        return () => {
            document.removeEventListener("visibilitychange", sync);
            stop?.();
        };
    });
</script>

<div class="relative aspect-[7/4] overflow-hidden rounded-xl bg-black">
    <video
        bind:this={video}
        class="h-full w-full transition-opacity"
        class:opacity-40={!live}
        muted
        playsinline
        aria-label="Camera"
        ondblclick={() => video.requestFullscreen()}
    ></video>
    {#if !live}
        <span class="spinner absolute inset-0 m-auto text-white"></span>
    {/if}
</div>
