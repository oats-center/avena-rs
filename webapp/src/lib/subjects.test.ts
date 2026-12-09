import { describe, expect, it } from 'vitest';
import {
    cameraVideoPrefix,
    archiveExportRequestSubject,
    labjackConfigKey,
    liveLabJackChannelPattern,
    liveLabJackChannelSubject,
    viewLabJackChannelSubject,
    padChannel
} from './subjects';
import { normalizeLabJackConfig } from './labjack-config';

describe('labjackConfigKey', () => {
    it('leaves keys with a full identity unchanged', () => {
        const mu1 = { site_id: 'i69', box_id: 'i69-mu1', source_id: 'i69-lj2', labjack_name: 'LJ2', asset_number: 1456 };
        expect(labjackConfigKey(mu1)).toBe('i69.i69-mu1.i69-lj2.config');
        expect(labjackConfigKey({ ...mu1, box_id: 'i69-mu2' })).toBe('i69.i69-mu2.i69-lj2.config');
        expect(labjackConfigKey({ site_id: 'i69', box_id: 'i69-mu1', source_id: 'i69-lj2' })).toBe('i69.i69-mu1.i69-lj2.config');
    });

    it('falls back like the subjects: source_id, labjack_name, asset<NNN>', () => {
        const base = { site_id: 'i69', box_id: 'i69-mu1', asset_number: 7 };
        expect(labjackConfigKey({ ...base, labjack_name: 'Unit A' })).toBe('i69.i69-mu1.unit-a.config');
        expect(labjackConfigKey(base)).toBe('i69.i69-mu1.asset007.config');
        expect(labjackConfigKey({ ...base, asset_number: 1456 })).toBe('i69.i69-mu1.asset1456.config');
    });

    it('treats empty strings as missing, like Rust', () => {
        const empty = { site_id: '', box_id: '', source_id: '', labjack_name: '', asset_number: 7 };
        expect(labjackConfigKey(empty)).toBe('unknown-site.unknown-box.asset007.config');
    });

    it('uses the same source token as the live and export subjects', () => {
        const config = { nats_subject: 'avenars', site_id: 'i69', box_id: 'i69-mu1', source_id: '', labjack_name: '', asset_number: 42 };
        const source = labjackConfigKey(config).split('.')[2];
        expect(liveLabJackChannelSubject(config, 1).split('.')[3]).toBe(source);
        expect(archiveExportRequestSubject(config).split('.')[3]).toBe(source);
    });

    it('uses unknown-source only without an asset number', () => {
        expect(labjackConfigKey({ site_id: 'a', box_id: 'b' })).toBe('a.b.unknown-source.config');
        expect(labjackConfigKey({ site_id: 'a', box_id: 'b', asset_number: null })).toBe('a.b.unknown-source.config');
        expect(labjackConfigKey({ site_id: 'a', box_id: 'b', asset_number: Number.NaN })).toBe('a.b.unknown-source.config');
    });
});

/** Every builder's output for one config, so a change to any string shows up. */
function all(config: Parameters<typeof liveLabJackChannelSubject>[0]) {
    return [
        liveLabJackChannelSubject(config, 3),
        liveLabJackChannelPattern(config),
        archiveExportRequestSubject(config),
        labjackConfigKey(config)
    ];
}

describe('subject strings (pinned)', () => {
    it('structured config with a full identity', () => {
        expect(all({ nats_subject: 'avenars', asset_number: 1456, labjack_name: 'LJ2', site_id: 'i69', box_id: 'i69-mu1', source_id: 'i69-lj2' })).toEqual([
            'avenars.i69.i69-mu1.i69-lj2.live.ch03',
            'avenars.i69.i69-mu1.i69-lj2.live.ch##',
            'avenars.i69.i69-mu1.i69-lj2.export.request',
            'i69.i69-mu1.i69-lj2.config'
        ]);
    });

    it('legacy config: live subjects by asset with the root as configured, export and key structured', () => {
        expect(all({ nats_subject: 'avenabox', asset_number: 1456 })).toEqual([
            'avenabox.1456.data.ch03',
            'avenabox.1456.data.ch##',
            'avenabox.unknown-site.unknown-box.asset1456.export.request',
            'unknown-site.unknown-box.asset1456.config'
        ]);
        expect(all({ nats_subject: 'Avena Box', asset_number: 7, labjack_name: 'Unit A', site_id: '', box_id: null, source_id: '' })).toEqual([
            'Avena Box.007.data.ch03',
            'Avena Box.007.data.ch##',
            'avena-box.unknown-site.unknown-box.unit-a.export.request',
            'unknown-site.unknown-box.unit-a.config'
        ]);
    });

    it('is structured when the root is avenars or any of site, box or source is set', () => {
        expect(all({ nats_subject: ' avenars ', asset_number: 7 })).toEqual([
            'avenars.unknown-site.unknown-box.asset007.live.ch03',
            'avenars.unknown-site.unknown-box.asset007.live.ch##',
            'avenars.unknown-site.unknown-box.asset007.export.request',
            'unknown-site.unknown-box.asset007.config'
        ]);
        expect(liveLabJackChannelSubject({ nats_subject: 'avenabox', asset_number: 7, site_id: 'i69' }, 3)).toBe('avenabox.i69.unknown-box.asset007.live.ch03');
        expect(liveLabJackChannelSubject({ nats_subject: 'avenabox', asset_number: 7, box_id: 'mu1' }, 3)).toBe('avenabox.unknown-site.mu1.asset007.live.ch03');
        expect(liveLabJackChannelSubject({ nats_subject: 'avenabox', asset_number: 7, source_id: 'lj' }, 3)).toBe('avenabox.unknown-site.unknown-box.lj.live.ch03');
    });

    it('sanitizes every structured token', () => {
        expect(all({ nats_subject: 'Avena.RS', asset_number: 1, labjack_name: 'ignored', site_id: 'I69 Site', box_id: 'site.a/b', source_id: ' *> ' })).toEqual([
            'avena-rs.i69-site.site-a-b.unknown.live.ch03',
            'avena-rs.i69-site.site-a-b.unknown.live.ch##',
            'avena-rs.i69-site.site-a-b.unknown.export.request',
            'i69-site.site-a-b.unknown.config'
        ]);
    });

    it('without a usable asset number only the key says unknown-source', () => {
        expect(all({ nats_subject: 'avenars', asset_number: Number.NaN, site_id: 'a', box_id: 'b' })).toEqual([
            'avenars.a.b.assetnan.live.ch03',
            'avenars.a.b.assetnan.live.ch##',
            'avenars.a.b.assetnan.export.request',
            'a.b.unknown-source.config'
        ]);
        expect(all({ nats_subject: 'avenars', asset_number: -5, site_id: 'a', box_id: 'b' })).toEqual([
            'avenars.a.b.asset0-5.live.ch03',
            'avenars.a.b.asset0-5.live.ch##',
            'avenars.a.b.asset0-5.export.request',
            'a.b.unknown-source.config'
        ]);
    });

    it('pads channels to two digits', () => {
        expect([padChannel(3), padChannel(11), padChannel(120)]).toEqual(['ch03', 'ch11', 'ch120']);
    });

    it('a normalized stored config without a root or identity still gets structured subjects', () => {
        // normalizeLabJackConfig defaults nats_subject to avenars and source_id to labjack_name.
        const config = normalizeLabJackConfig({ labjack_name: 'LJ2', asset_number: 1456 })!;
        expect(liveLabJackChannelSubject(config, 3)).toBe('avenars.unknown-site.unknown-box.lj2.live.ch03');
        const legacy = normalizeLabJackConfig({ labjack_name: 'LJ2', asset_number: 1456, nats_subject: 'avenabox' })!;
        expect(liveLabJackChannelSubject(legacy, 3)).toBe('avenabox.unknown-site.unknown-box.lj2.live.ch03');
        const unnamed = normalizeLabJackConfig({ labjack_name: '', asset_number: 1456, nats_subject: 'avenabox' })!;
        expect(liveLabJackChannelSubject(unnamed, 3)).toBe('avenabox.1456.data.ch03');
    });
});

describe('viewLabJackChannelSubject', () => {
    it('is the live subject with `view` in place of `live` or `data`', () => {
        const structured = { nats_subject: 'avenars', asset_number: 1456, labjack_name: 'LJ2', site_id: 'I69', box_id: 'i69 mu1', source_id: 'i69-lj2' };
        expect(viewLabJackChannelSubject(structured, 3)).toBe('avenars.i69.i69-mu1.i69-lj2.view.ch03');
        expect(viewLabJackChannelSubject({ nats_subject: 'avenabox', asset_number: 7 }, 11)).toBe('avenabox.007.view.ch11');
        expect(viewLabJackChannelSubject({ nats_subject: 'avenabox', asset_number: 7, labjack_name: 'LJ.2' }, 3)).toBe('avenabox.007.view.ch03');
        for (const config of [
            structured,
            { nats_subject: 'avenars', asset_number: 7 },
            { nats_subject: 'avenabox', asset_number: 7, box_id: 'mu1' },
            { nats_subject: 'avenabox', asset_number: 1456 }
        ]) {
            const live = liveLabJackChannelSubject(config, 12).split('.');
            const view = viewLabJackChannelSubject(config, 12).split('.');
            const at = live.length - 2;
            expect(['live', 'data']).toContain(live[at]);
            expect(view).toEqual([...live.slice(0, at), 'view', live[at + 1]]);
        }
    });
});

describe('cameraVideoPrefix', () => {
    it('matches the camera service on the box (rust-ljm subjects::camera_video)', () => {
        expect(cameraVideoPrefix({ nats_subject: 'avenars', site_id: 'i69', box_id: 'I69 MU1' })).toBe(
            'avenars.i69.i69-mu1.camera.video'
        );
        expect(cameraVideoPrefix({ site_id: ' ', box_id: null })).toBe('avenars.unknown-site.unknown-box.camera.video');
    });
});
