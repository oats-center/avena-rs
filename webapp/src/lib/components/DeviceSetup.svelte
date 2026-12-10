<script lang="ts">
    import { strainBridgeCalibration, type CalibrationSpec } from "$lib/calibration";
    import {
        channelsMissingUnit,
        channelsOf,
        duplicateErrors,
        findSensorType,
        gaugeCount,
        GAUGES_PER_MODULE,
        inputName,
        normalizeLabJackConfig,
        rawUnit,
        SDI12_VALUES,
        sdi12Count,
        sensorTypes,
        sweepOf,
        TEMPERATURE_OFFSET,
        toggleChannel,
        validateConfig,
        VW_RATES,
        withChannels,
        type ChannelConfig,
        type LabJackConfig
    } from "$lib/labjack-config";
    import type { ChannelFilterSettings } from "$lib/filter-settings";
    import { planFilters } from "$lib/filters";
    import { GAINS, gigabytesPerDay, inputRange, maxScanRate, streamGain } from "$lib/rate-limit";
    import {
        copyToSameType,
        geophoneCalibration,
        geophoneInputs,
        vwStrainCalibration,
        vwStrainInputs,
        withSensorType,
        type GeophoneInputs,
        type VwStrainInputs
    } from "$lib/sensor-presets";

    /** Component props. See the `@component` block below. */
    interface Props {
        config: LabJackConfig;
        isAddingNew: boolean;
        others: LabJackConfig[];
        saveError?: string;
        onSave: (config: LabJackConfig) => void;
        onClose: () => void;
        onDelete?: () => void;
    }

    let { config, isAddingNew, others, saveError = "", onSave, onClose, onDelete }: Props = $props();

    /** Column layout shared by the channel table's header and rows; a vibrating-wire table has a thermistor column. */
    const GRID = "grid grid-cols-[64px_76px_150px_200px_minmax(0,1fr)_44px] items-center gap-3 px-4";
    const VW_GRID = "grid grid-cols-[64px_76px_150px_200px_minmax(0,1fr)_72px_44px] items-center gap-3 px-4";
    /** Layout of a group of parameter fields. */
    const FIELDS = "grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3.5";
    /** Checkbox look. */
    const CHECK = "h-[18px] w-[18px] accent-primary";
    /** Fields inside the Advanced section; an error on one of them opens it. */
    const ADVANCED = ["asset_number", "max_channels", "rotate_secs", "nats_subject", "nats_stream", "scans_per_read"];
    /** Bridge helper boxes: key, label and unit. */
    const BRIDGE = [
        ["factor", "Gauge factor", "µε/(mV/V)"],
        ["excitation", "Excitation", "V"],
        ["gain", "Amplifier gain", ""],
        ["zero", "Zero reading", "V"]
    ] as const;
    /** The on/off filters: field and label. */
    const REMOVE = [
        ["despike", "Spikes"],
        ["remove_10hz", "10 Hz"],
        ["remove_11_9hz", "11.9 Hz"]
    ] as const;
    /** Sensor type names for "Apply to all …". */
    const PLURAL: Record<string, string> = {
        voltage: "voltage channels",
        geophone: "geophones",
        strain: "strain gauges",
        pressure: "pressure cells",
        moisture: "moisture sensors",
        custom: "custom channels"
    };

    /**
     * Working copy being edited: a normalized deep copy of `config` taken once at mount,
     * so Discard leaves the caller's object untouched. Its per-channel fields are read
     * through {@link rows} and written only through {@link setRows}.
     */
    let formData = $state<LabJackConfig>(normalizeLabJackConfig($state.snapshot(config))!);
    /** `formData` as JSON at mount, used to tell whether there are unsaved edits. */
    const initialJson = JSON.stringify($state.snapshot(formData));
    const sensor = $derived(formData.sensor_settings);
    /** The CR6 settings of a vibrating-wire device; `undefined` for a LabJack. The kind never changes while editing. */
    const vw = $derived(sensor.vwire);
    /** The bridge and sensors of an SDI-12 device; `undefined` otherwise. */
    const sdi = $derived(sensor.sdi12);
    /** Inputs listed in the channel table: LabJack inputs below `max_channels`, the gauges of the modules, or the SDI-12 values. */
    const inputs = $derived(Array.from({ length: vw ? gaugeCount(sensor) : sdi ? sdi12Count(sensor) : formData.max_channels || 0 }, (_, index) => index));
    /** One row per enabled channel, in channel order. */
    const rows = $derived(channelsOf(sensor));
    const byChannel = $derived(new Map(rows.map((row) => [row.channel, row])));
    /** Gain shown as pressed. A stored value the T7 does not offer shows as 1 and is rewritten only on save. */
    const gain = $derived(streamGain(sensor.gains));
    /** Fastest scan rate at this gain and channel count; `null` when the gain cannot stream them. */
    const maxRate = $derived(maxScanRate(gain, rows.length));
    const overRate = $derived(maxRate !== null && sensor.scan_rate_hz > maxRate);
    const perDay = $derived(gigabytesPerDay(Number(sensor.scan_rate_hz) || 0, rows.filter((row) => row.channel < TEMPERATURE_OFFSET).length, !!vw));
    /** Set by the first Save, after which every validation message is shown. */
    let saveAttempted = $state(false);
    /**
     * Validation messages keyed by field name, following the form. Before the first Save
     * only a name or asset number another device uses is flagged.
     */
    const errors = $derived(saveAttempted ? validateConfig(formData, others) : duplicateErrors(formData, others));
    let saving = $state(false);
    /** Channel whose parameters are shown, if any. */
    let expanded = $state<number | null>(null);
    let advancedOpen = $state(isAddingNew);
    /** Text of the strain bridge helper boxes of the expanded channel. */
    let bridge = $state({ factor: "", excitation: "", gain: "", zero: "" });
    /** Calibration the bridge helper computes, or `null` while its boxes are incomplete. */
    const bridgeResult = $derived(
        strainBridgeCalibration({
            factor: boxNumber(bridge.factor, NaN),
            excitation: boxNumber(bridge.excitation, NaN),
            gain: boxNumber(bridge.gain, NaN),
            zero: boxNumber(bridge.zero, 0)
        })
    );

    /**
     * Reads a text box as a number.
     *
     * @param text - Box contents.
     * @param blank - Value of an empty box.
     */
    function boxNumber(text: string, blank: number): number {
        return text.trim() === "" ? blank : Number(text);
    }

    /**
     * Formats a parameter for its box, to 10 significant digits.
     *
     * @param value - The number; `undefined` or non-finite gives an empty box.
     */
    function show(value: number | undefined): string {
        return value === undefined || !Number.isFinite(value) ? "" : String(Number(value.toPrecision(10)));
    }

    /** Stores new channel rows; `withChannels` is the only writer of the per-channel fields. */
    function setRows(next: ChannelConfig[]) {
        formData.sensor_settings = withChannels(formData.sensor_settings, next);
    }

    /**
     * Changes fields of one enabled channel. A new calibration also drops the row's
     * resolved unit, so the calibration's own unit is the one stored.
     *
     * @param channel - Channel number.
     * @param patch - Fields of the channel's row to replace.
     */
    function patchChannel(channel: number, patch: Partial<ChannelConfig>) {
        setRows(
            rows.map((row) =>
                row.channel === channel ? { ...row, ...patch, ...(patch.calibration && { unit: undefined }) } : row
            )
        );
    }

    /**
     * Unit a channel's parameters are in: its calibration's, else its sensor type's
     * first unit. `undefined` for a custom channel that has none yet.
     */
    function unitOf(row: ChannelConfig): string | undefined {
        const own = row.calibration.type === "identity" ? undefined : row.calibration.unit;
        return own ?? findSensorType(row.format)?.units[0];
    }

    /** Slope and offset of a channel; `1` and `0` when its calibration is not linear. */
    function linearOf(row: ChannelConfig): { a: number; b: number } {
        const cal = row.calibration;
        return cal.type === "linear" ? { a: cal.a, b: cal.b } : { a: 1, b: 0 };
    }

    /** Stores a calibration for a channel in the channel's unit. */
    function setCalibration(row: ChannelConfig, formula: CalibrationSpec) {
        const unit = unitOf(row);
        patchChannel(row.channel, { calibration: { ...formula, ...(unit && { unit }) } });
    }

    /** Sets the slope (`a`) or offset (`b`) of a channel's linear calibration. */
    function setLinear(row: ChannelConfig, patch: { a?: number; b?: number }) {
        setCalibration(row, { type: "linear", ...linearOf(row), ...patch });
    }

    /** Switches a channel between a linear and a polynomial formula, keeping its numbers. */
    function setFormula(row: ChannelConfig, type: "linear" | "polynomial") {
        const cal = row.calibration;
        if (cal.type === type) return;
        const { a, b } = linearOf(row);
        if (type === "polynomial") setCalibration(row, { type, coeffs: [b, a] });
        else setCalibration(row, { type, a: cal.type === "polynomial" ? cal.coeffs[1] ?? 1 : a, b: cal.type === "polynomial" ? cal.coeffs[0] ?? 0 : b });
    }

    /** Reads the coefficient box (`c0, c1, c2…`); restores it when it holds no number. */
    function setCoeffs(row: ChannelConfig, input: HTMLInputElement, shown: string) {
        const coeffs = input.value.split(",").map((part) => part.trim()).filter(Boolean).map(Number).filter(Number.isFinite);
        if (coeffs.length > 0) setCalibration(row, { type: "polynomial", coeffs });
        else input.value = shown;
    }

    /** Sets a custom channel's unit; a channel without a calibration gets `1·x + 0`. */
    function setUnit(row: ChannelConfig, unit: string) {
        const cal = row.calibration.type === "identity" ? { type: "linear" as const, a: 1, b: 0 } : row.calibration;
        patchChannel(row.channel, { calibration: { ...cal, unit } });
    }

    /** Changes the gauge factor or zero frequency of a vibrating-wire strain gauge. */
    function setVwStrain(row: ChannelConfig, patch: Partial<VwStrainInputs>): boolean {
        const calibration = vwStrainCalibration({ ...vwStrainInputs(row.calibration), ...patch });
        if (calibration) patchChannel(row.channel, { calibration });
        return calibration !== null;
    }

    /** Sets one end of a gauge's sweep, Hz. */
    function setSweep(channel: number, end: 0 | 1, hz: number) {
        if (!formData.sensor_settings.vwire) return;
        const sweep = sweepOf(formData.sensor_settings.vwire, channel);
        sweep[end] = hz;
        formData.sensor_settings.vwire.sweeps = { ...formData.sensor_settings.vwire.sweeps, [String(channel)]: sweep };
    }

    /** Reads the module address box (`20, 10`); keeps the box when it holds no address. */
    function setModules(input: HTMLInputElement) {
        const modules = input.value.split(/[\s,]+/).filter(Boolean).map(Number);
        if (!formData.sensor_settings.vwire || modules.length === 0 || !modules.every(Number.isInteger)) {
            input.value = formData.sensor_settings.vwire?.modules.join(", ") ?? "";
            return;
        }
        formData.sensor_settings.vwire.modules = modules;
        formData.max_channels = modules.length * GAUGES_PER_MODULE;
    }

    /** Reads the SDI-12 sensor address box (`0, 1`); keeps the box when it holds no address. */
    function setSensors(input: HTMLInputElement) {
        const sensors = input.value.split(/[\s,]+/).filter(Boolean);
        if (!formData.sensor_settings.sdi12 || sensors.length === 0) {
            input.value = formData.sensor_settings.sdi12?.sensors.join(", ") ?? "";
            return;
        }
        formData.sensor_settings.sdi12.sensors = sensors;
        formData.max_channels = sensors.length * SDI12_VALUES;
    }

    /** Changes one geophone parameter. Returns `false` when the result is not a calibration. */
    function setGeophone(row: ChannelConfig, patch: Partial<GeophoneInputs>): boolean {
        const calibration = geophoneCalibration({ ...geophoneInputs(row.calibration), ...patch });
        if (calibration) patchChannel(row.channel, { calibration });
        return calibration !== null;
    }

    /** Turns one noise filter on or off, or sets a cutoff (`undefined` is off). */
    function setFilter(row: ChannelConfig, field: keyof ChannelFilterSettings, value: boolean | number | undefined) {
        patchChannel(row.channel, { filters: { ...row.filters, [field]: value } });
    }

    /**
     * Stores the number typed in a parameter box when the box loses focus.
     *
     * @param event - `change` event of the box.
     * @param shown - Text the box had; put back when the input is refused.
     * @param set - Stores the number; returning `false` refuses it.
     * @param optional - An empty box calls `set(undefined)` instead of being refused.
     */
    function commit(event: Event, shown: string, set: (value: number | undefined) => boolean | void, optional: boolean) {
        const input = event.currentTarget as HTMLInputElement;
        const text = input.value.trim();
        const ok = text === "" ? optional && set(undefined) !== false : Number.isFinite(Number(text)) && set(Number(text)) !== false;
        if (!ok) input.value = shown;
    }

    /** Shows or hides a channel's parameters, emptying the bridge helper. */
    function toggleExpanded(channel: number) {
        expanded = expanded === channel ? null : channel;
        bridge = { factor: "", excitation: "", gain: "", zero: "" };
    }

    /**
     * Validates (see `validateConfig`) and, when there is no message, passes the config
     * to `onSave`. A failed check opens whatever hides the first problem: Advanced, or
     * the channel whose calibration lacks a unit.
     */
    async function handleSave() {
        formData.sensor_settings.gains = gain;
        saveAttempted = true;
        if (Object.keys(errors).length > 0) {
            if (ADVANCED.some((field) => errors[field])) advancedOpen = true;
            if (errors.calibration_units) expanded = channelsMissingUnit(sensor)[0] ?? expanded;
            return;
        }
        saving = true;
        try {
            await onSave(formData);
        } finally {
            saving = false;
        }
    }

    /** Closes without saving, asking first when there are unsaved edits. */
    function requestClose() {
        if (saving) return;
        const dirty = JSON.stringify($state.snapshot(formData)) !== initialJson;
        if (!dirty || confirm("Discard your changes?")) onClose();
    }
</script>

<!--
@component
Full-page setup of one LabJack config document: add a device or edit one. The document
lives in KV bucket `avenabox` under `<site_id>.<box_id>.<source_id>.config` (see
`docs/src/reference/kv-config.md`). The component does no NATS I/O: it edits a copy and
hands it to `onSave`; the `/labjacks` page writes it.

- Header: back, the name (`labjack_name`), Recording (`labjack_on_off`), Discard, Save.
- Tiles: scan rate with the T7's maximum for the gain and channel count (`maxScanRate`),
  gain 1/10/100/1000 with its input range (a gain that cannot stream the enabled
  channels is disabled), and the estimated archive size per day.
- Channel table, one row per input below `max_channels`: on/off, name
  (`channel_names`), sensor type (`data_formats`) and output unit. Expanding a row shows
  the sensor's parameters, which are its calibration (see `sensor-presets.ts`), the
  noise filters, and "Apply to all …", which copies both to every channel of that type.
  Choosing a sensor type gives the channel that type's starting setup.
- Advanced: asset number, site, box, source, NATS subject and stream, rotate seconds,
  scans per read, max channels, and Delete device.

Saving runs `validateConfig`; from then on its messages follow the form, each next to
its field. A name or asset number another device uses is flagged from the start. A
failed save (`saveError`) is shown at the top. A disabled channel keeps its calibration,
filters and name in the config. Escape, back and Discard close without saving, asking
first when something changed.

Props:
- `config: LabJackConfig`: document to edit, or the defaults for a new one. Copied once
  at mount.
- `isAddingNew: boolean`: new device; Advanced starts open and Save reads "Add device".
- `others: LabJackConfig[]`: every other loaded config, for the duplicate checks.
- `saveError?: string`: why the last `onSave` failed. Default `""`.
- `onSave: (config: LabJackConfig) => void`: called with the edited document once it
  validates. Awaited, so it may return a promise.
- `onClose: () => void`: called to close the screen.
- `onDelete?: () => void`: called by Delete device; the button is absent without it.
-->

<svelte:window onkeydown={(event) => event.key === "Escape" && requestClose()} />

{#snippet err(field: string)}
    {#if errors[field]}<p class="text-[13px] text-error">{errors[field]}</p>{/if}
{/snippet}

{#snippet num(id: string, label: string, value: number | undefined, unit: string, set: (value: number | undefined) => boolean | void, optional = false)}
    <div class="flex flex-col gap-1.5">
        <label class="cap" for={id}>{label}</label>
        <div class="flex items-center gap-2">
            <input {id} type="text" inputmode="decimal" class="field num h-10 w-24" value={show(value)}
                onchange={(event) => commit(event, show(value), set, optional)} />
            {#if unit}<span class="num text-[13px] text-muted">{unit}</span>{/if}
        </div>
    </div>
{/snippet}

{#snippet field(id: string, label: string, value: string | number | undefined, set: (value: any) => void, type: "text" | "number" = "text")}
    <div class="flex flex-col gap-1.5">
        <label class="cap" for={id}>{label}</label>
        <input {id} {type} class="field {type === 'number' ? 'num' : ''}" value={value ?? ""}
            oninput={(event) => set(type === "number" ? event.currentTarget.valueAsNumber : event.currentTarget.value)} />
        {@render err(id)}
    </div>
{/snippet}

{#snippet params(row: ChannelConfig)}
    {@const ch = row.channel}
    {@const cal = row.calibration}
    {@const kind = findSensorType(row.format)?.format ?? "custom"}
    {@const unit = unitOf(row) ?? ""}
    {@const filters = row.filters ?? {}}
    {@const skipped = planFilters(filters, sensor.scan_rate_hz).skipped}
    <div class="{FIELDS} border-b border-line bg-base-200 py-4 pl-[92px] pr-4">
        {#if vw}
            {@const sweep = sweepOf(vw, ch)}
            {@render num(`sweep-low-${ch}`, "Sweep from", sweep[0], "Hz", (n) => n !== undefined && setSweep(ch, 0, n))}
            {@render num(`sweep-high-${ch}`, "Sweep to", sweep[1], "Hz", (n) => n !== undefined && setSweep(ch, 1, n))}
        {/if}
        {#if vw && kind === "strain"}
            {@const strain = vwStrainInputs(cal)}
            {@render num(`factor-${ch}`, "Gauge factor", strain.factor, "", (n) => setVwStrain(row, { factor: n }))}
            {@render num(`zero-${ch}`, "Zero reading", strain.zeroHz, "Hz", (n) => setVwStrain(row, { zeroHz: n }))}
        {:else if kind === "geophone"}
            {@const geophone = geophoneInputs(cal)}
            {@render num(`sensitivity-${ch}`, "Sensitivity", geophone.sensitivity, "V/(m/s)", (n) => setGeophone(row, { sensitivity: n }))}
            {@render num(`f0-${ch}`, "Natural frequency", geophone.f0, "Hz", (n) => setGeophone(row, { f0: n }))}
            {@render num(`damping-${ch}`, "Damping", geophone.damping, "", (n) => setGeophone(row, { damping: n }))}
        {:else if kind !== "voltage" && kind !== "frequency"}
            {#if kind === "moisture" || kind === "custom" || cal.type === "polynomial"}
                <div class="flex flex-col gap-1.5">
                    <span id="formula-{ch}" class="cap">Formula</span>
                    <div role="group" aria-labelledby="formula-{ch}" class="seg self-start">
                        <button type="button" aria-pressed={cal.type !== "polynomial"} onclick={() => setFormula(row, "linear")}>Linear</button>
                        <button type="button" aria-pressed={cal.type === "polynomial"} onclick={() => setFormula(row, "polynomial")}>Polynomial</button>
                    </div>
                </div>
            {/if}
            {#if cal.type === "polynomial"}
                {@const shown = cal.coeffs.join(", ")}
                <div class="flex flex-col gap-1.5">
                    <label class="cap" for="coeffs-{ch}">Coefficients c0, c1, c2…</label>
                    <input id="coeffs-{ch}" type="text" class="field num h-10" value={shown}
                        onchange={(event) => setCoeffs(row, event.currentTarget, shown)} />
                </div>
            {:else}
                {@const linear = linearOf(row)}
                {@render num(`slope-${ch}`, "Slope", linear.a, unit && `${unit}/${rawUnit(sensor, ch)}`, (a) => setLinear(row, { a }))}
                {@render num(`offset-${ch}`, "Offset", linear.b, unit, (b) => setLinear(row, { b }))}
            {/if}
            {#if kind === "custom" || (cal.type !== "identity" && !cal.unit)}
                <div class="flex flex-col gap-1.5">
                    <label class="cap" for="unit-{ch}">Unit</label>
                    <input id="unit-{ch}" type="text" class="field h-10 w-24" value={cal.type === "identity" ? "" : cal.unit ?? ""}
                        onchange={(event) => setUnit(row, event.currentTarget.value)} />
                    {#if !unit}{@render err("calibration_units")}{/if}
                </div>
            {/if}
            {#if kind === "strain" && !vw}
                <div role="group" aria-label="Bridge" class="{FIELDS} col-span-full border-t border-line pt-3.5">
                    {#each BRIDGE as [key, label, boxUnit]}
                        <div class="flex flex-col gap-1.5">
                            <label class="cap" for="bridge-{key}-{ch}">{label}</label>
                            <div class="flex items-center gap-2">
                                <input id="bridge-{key}-{ch}" type="text" inputmode="decimal" class="field num h-10 w-24" bind:value={bridge[key]} />
                                {#if boxUnit}<span class="num text-[13px] text-muted">{boxUnit}</span>{/if}
                            </div>
                        </div>
                    {/each}
                    <div class="flex items-end">
                        <button type="button" class="btn-line h-10" disabled={!bridgeResult}
                            onclick={() => bridgeResult && patchChannel(ch, { calibration: bridgeResult })}>Set slope and offset</button>
                    </div>
                </div>
            {/if}
        {/if}

        <div role="group" aria-label="Filters" class="{FIELDS} col-span-full border-t border-line pt-3.5">
            {@render num(`highpass-${ch}`, "High-pass", filters.highpass_hz, "Hz", (n) => (n === undefined || n > 0) && setFilter(row, "highpass_hz", n), true)}
            {@render num(`lowpass-${ch}`, "Low-pass", filters.lowpass_hz, "Hz", (n) => (n === undefined || n > 0) && setFilter(row, "lowpass_hz", n), true)}
            <div role="group" aria-labelledby="remove-{ch}" class="flex flex-col gap-1.5">
                <span id="remove-{ch}" class="cap">Remove</span>
                <div class="flex flex-wrap gap-x-4">
                    {#each REMOVE as [name, label]}
                        <label class="flex h-10 items-center gap-2 text-sm">
                            <input type="checkbox" class={CHECK} checked={filters[name] === true}
                                onchange={(event) => setFilter(row, name, event.currentTarget.checked)} />{label}
                        </label>
                    {/each}
                </div>
            </div>
            {#if rows.some((other) => other.channel !== ch && other.format === row.format)}
                <div class="flex items-end">
                    <button type="button" class="btn-line h-10" onclick={() => setRows(copyToSameType(rows, row))}>
                        Apply to all {PLURAL[kind] ?? `${row.format} channels`}
                    </button>
                </div>
            {/if}
            {#if skipped.length > 0}
                <p class="col-span-full text-[13px] text-warning" role="status">Not applied at {sensor.scan_rate_hz} Hz: {skipped.join("; ")}</p>
            {/if}
        </div>
    </div>
{/snippet}

<div class="min-h-screen bg-base-300 text-base-content">
    <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2.5 pl-2 pr-4">
        <div class="flex flex-wrap items-center gap-1">
            <button type="button" class="btn-icon" aria-label="Back to devices" onclick={requestClose}>
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4L6 9l5 5"/></svg>
            </button>
            <input id="device-name" aria-label="Device name" type="text" placeholder="Name" bind:value={formData.labjack_name}
                class="h-11 w-40 rounded-lg border bg-transparent px-2.5 text-lg font-semibold outline-none hover:border-edge focus:border-primary {formData.labjack_name ? 'border-transparent' : 'border-edge'}" />
            {@render err("labjack_name")}
        </div>
        <div class="flex flex-wrap items-center gap-2">
            <label class="flex h-11 items-center gap-2 px-2 text-sm">
                <input id="recording" type="checkbox" class={CHECK} bind:checked={formData.sensor_settings.labjack_on_off} />Recording
            </label>
            <button type="button" id="discard" class="h-11 rounded-lg px-4 text-sm text-soft" onclick={requestClose}>Discard</button>
            <button type="button" id="save" class="btn-main" disabled={saving} aria-busy={saving} onclick={handleSave}>
                {isAddingNew ? "Add device" : "Save and restart stream"}
            </button>
        </div>
    </header>

    <main class="mx-auto flex max-w-[1200px] flex-col gap-5 p-4 sm:p-6">
        {#if saveError}<p class="text-sm text-error" role="alert">{saveError}</p>{/if}

        <section aria-label="Acquisition" class="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
            {#if vw}
            <div class="panel flex flex-col gap-3 p-4">
                <span id="rate-label" class="cap">Rate</span>
                <div role="group" aria-labelledby="rate-label" class="seg num grid grid-cols-5">
                    {#each VW_RATES as option}
                        <button type="button" id="rate-{option}" aria-pressed={sensor.scan_rate_hz === option}
                            onclick={() => (formData.sensor_settings.scan_rate_hz = option)}>{option}</button>
                    {/each}
                </div>
                <span class="num text-[13px] text-soft">Hz</span>
                {@render err("scan_rate_hz")}
            </div>
            <div class="panel flex flex-col gap-3 p-4">
                <label class="cap" for="logger">Logger</label>
                <input id="logger" type="text" class="field num" placeholder="192.168.1.20" bind:value={vw.logger} />
                {@render err("logger")}
                <label class="cap" for="modules">Modules</label>
                <input id="modules" type="text" class="field num" value={vw.modules.join(", ")} onchange={(event) => setModules(event.currentTarget)} />
                {@render err("modules")}
            </div>
            {:else if sdi}
            <div class="panel flex flex-col gap-3 p-4">
                <label class="cap" for="interval">Interval</label>
                <div class="flex items-baseline gap-2">
                    <input id="interval" type="number" min="1" value={Math.round(1 / sensor.scan_rate_hz)}
                        onchange={(event) => (formData.sensor_settings.scan_rate_hz = 1 / Math.max(1, Number(event.currentTarget.value) || 60))}
                        class="field num w-28 text-lg [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" />
                    <span class="num text-sm text-muted">s</span>
                </div>
                {@render err("scan_rate_hz")}
            </div>
            <div class="panel flex flex-col gap-3 p-4">
                <label class="cap" for="port">Serial port</label>
                <input id="port" type="text" class="field num" placeholder="/dev/serial/by-id/..." bind:value={sdi.port} />
                {@render err("port")}
                <label class="cap" for="sensors">Sensor addresses</label>
                <input id="sensors" type="text" class="field num" value={sdi.sensors.join(", ")} onchange={(event) => setSensors(event.currentTarget)} />
                {@render err("sensors")}
            </div>
            {:else}
            <div class="panel flex flex-col gap-3 p-4">
                <label class="cap" for="rate">Rate</label>
                <div class="flex items-baseline gap-2">
                    <input id="rate" type="number" min="1" bind:value={formData.sensor_settings.scan_rate_hz}
                        class="field num w-28 text-lg [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" />
                    <span class="num text-sm text-muted">Hz</span>
                </div>
                {#if maxRate !== null}
                    <div class="h-1.5 overflow-hidden rounded-full bg-base-300">
                        <div class="h-full {overRate ? 'bg-error' : 'bg-success'}" style:width="{Math.min(100, (100 * sensor.scan_rate_hz) / maxRate) || 0}%"></div>
                    </div>
                    <span id="rate-max" class="num text-[13px] {overRate ? 'text-error' : 'text-soft'}">max {maxRate.toLocaleString("en-US")} Hz</span>
                {/if}
                {#if !overRate}{@render err("scan_rate_hz")}{/if}
            </div>
            <div class="panel flex flex-col gap-3 p-4">
                <span id="gain-label" class="cap">Gain</span>
                <div role="group" aria-labelledby="gain-label" class="seg num grid grid-cols-4">
                    {#each GAINS as option}
                        <button type="button" id="gain-{option}" aria-pressed={gain === option} class="disabled:line-through disabled:opacity-50"
                            disabled={gain !== option && maxScanRate(option, rows.length) === null}
                            onclick={() => (formData.sensor_settings.gains = option)}>{option}</button>
                    {/each}
                </div>
                <span class="num text-[13px] text-soft">{inputRange(gain)}</span>
                {#if maxRate === null}<p class="text-[13px] text-error">Gain 1000 supports one channel</p>{/if}
            </div>
            {/if}
            <div class="panel flex flex-col gap-3 p-4">
                <span class="cap">Storage</span>
                <span class="num text-lg">{perDay < 1 ? (perDay * 1000).toFixed(0) : perDay.toFixed(perDay < 10 ? 1 : 0)} {perDay < 1 ? "MB" : "GB"}<span class="text-sm text-muted"> / day</span></span>
            </div>
        </section>

        <section aria-label="Channels" class="panel overflow-x-auto">
            <div class="min-w-[760px]">
                <div class="{vw ? VW_GRID : GRID} cap border-b border-line py-2.5">
                    <span>On</span><span>Input</span><span>Name</span><span>Sensor</span><span>Output</span>{#if vw}<span>°C</span>{/if}<span></span>
                </div>
                {#each inputs as channel (channel)}
                    {@const row = byChannel.get(channel)}
                    {@const open = expanded === channel}
                    {@const input = inputName(sensor, channel)}
                    <div class="{vw ? VW_GRID : GRID} border-b border-line py-1.5">
                        <label class="-ml-3 grid h-11 w-11 place-items-center">
                            <input type="checkbox" aria-label="{input} on" class={CHECK} checked={!!row}
                                onchange={() => setRows(toggleChannel(rows, channel, sensor))} />
                        </label>
                        <span class="num text-[13px] {row ? 'text-soft' : 'text-muted'}">{input}</span>
                        {#if row}
                            <input type="text" aria-label="{input} name" class="field h-10 min-w-0" value={row.name ?? ""}
                                onchange={(event) => patchChannel(channel, { name: event.currentTarget.value })} />
                            <select id="sensor-{channel}" aria-label="{input} sensor" class="field h-10 min-w-0" value={row.format}
                                onchange={(event) => patchChannel(channel, withSensorType(row, event.currentTarget.value, !!vw))}>
                                {#each sensorTypes(sensor) as type}<option value={type.format}>{type.label}</option>{/each}
                                {#if !sensorTypes(sensor).some((type) => type.format === row.format)}<option value={row.format}>{row.format}</option>{/if}
                            </select>
                            <span class="num text-[13px] text-soft">{row.unit ?? ""}</span>
                        {:else}
                            <span></span><span></span><span></span>
                        {/if}
                        {#if vw}
                            <label class="-ml-3 grid h-11 w-11 place-items-center">
                                <input type="checkbox" aria-label="{inputName(sensor, channel + TEMPERATURE_OFFSET)} on" class={CHECK}
                                    checked={byChannel.has(channel + TEMPERATURE_OFFSET)}
                                    onchange={() => setRows(toggleChannel(rows, channel + TEMPERATURE_OFFSET, sensor))} />
                            </label>
                        {/if}
                        {#if row}
                            <button type="button" class="btn-icon" aria-label="{open ? 'Collapse' : 'Expand'} {input}" aria-expanded={open}
                                onclick={() => toggleExpanded(channel)}>
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d={open ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"}/></svg>
                            </button>
                        {/if}
                    </div>
                    {#if row && open}{@render params(row)}{/if}
                {/each}
            </div>
        </section>
        {@render err("channels_enabled")}
        {@render err("sweeps")}

        <details class="panel px-4" bind:open={advancedOpen}>
            <summary class="flex min-h-[48px] cursor-pointer items-center text-sm text-soft">Advanced</summary>
            <div class="flex flex-col gap-4 pb-4">
                <div class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3.5">
                    {@render field("asset_number", "Asset number", formData.asset_number, (v) => (formData.asset_number = v), "number")}
                    {@render field("site_id", "Site", formData.site_id, (v) => (formData.site_id = v))}
                    {@render field("box_id", "Box", formData.box_id, (v) => (formData.box_id = v))}
                    {#if !vw && !sdi}{@render field("source_type", "Source type", formData.source_type, (v) => (formData.source_type = v))}{/if}
                    {@render field("source_id", "Source", formData.source_id, (v) => (formData.source_id = v))}
                    {@render field("nats_subject", "NATS subject", formData.nats_subject, (v) => (formData.nats_subject = v))}
                    {@render field("nats_stream", "NATS stream", formData.nats_stream, (v) => (formData.nats_stream = v))}
                    {@render field("rotate_secs", "Rotate seconds", formData.rotate_secs, (v) => (formData.rotate_secs = v), "number")}
                    {#if !vw && !sdi}
                        {@render field("scans_per_read", "Scans per read", sensor.scans_per_read, (v) => (formData.sensor_settings.scans_per_read = v), "number")}
                        {@render field("max_channels", "Max channels", formData.max_channels, (v) => (formData.max_channels = v), "number")}
                    {/if}
                </div>
                {#if onDelete}
                    <button type="button" id="delete" class="btn-line self-start border-error/50 text-error" onclick={onDelete}>Delete device</button>
                {/if}
            </div>
        </details>
    </main>
</div>
