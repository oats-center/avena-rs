import { sveltekit } from '@sveltejs/kit/vite';
// @ts-ignore The project has no Node type definitions.
import { execSync } from 'node:child_process';
// @ts-ignore
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

/** Version and commit of this build, written into the download bundle's calibration.json. */
function appBuild() {
	let version = null;
	let commit = null;
	try {
		version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? null;
	} catch {
		// No version.
	}
	try {
		commit = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
	} catch {
		// Not built from a git checkout.
	}
	return { version, commit };
}

export default defineConfig({
	plugins: [sveltekit()],
	define: { __APP_BUILD__: JSON.stringify(appBuild()) }
});
