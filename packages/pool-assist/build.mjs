// Builds the Pool Assist plugin: one CommonJS bundle and its manifest, in dist/ (copy both to <njsPC>/plugins/pool-assist/incoming/ and reload).
//   node build.mjs            a dev build (manifest tested: false; njsPC refuses it unless reloaded with force=1)
//   node build.mjs --tested   after the type check and the tests passed (npm run release does all three)
// The build fails when the bundle would carry any of njsPC's code: the plugin may only import njsPC's types.
import { build } from 'esbuild';
import { createHash } from 'crypto';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));
const tested = process.argv.includes('--tested');
const out = path.join(here, 'dist');
const js = path.join(out, 'pool-assist.js');
let commit;
try {
    commit = execSync('git rev-parse HEAD', { cwd: here }).toString().trim();
    if (execSync('git status --porcelain -- .', { cwd: here }).toString().trim()) commit += '-dirty';
}
catch (err) { commit = undefined; }
const builtAt = new Date().toISOString();
// the host API version this build is for: njsPC's own constant (controller/plugins/HostApi.ts)
const apiVersion = (fs.readFileSync(path.join(here, '..', '..', 'controller', 'plugins', 'HostApi.ts'), 'utf8').match(/API_VERSION = '([0-9]+\.[0-9]+)'/) || [])[1];
if (!apiVersion) throw new Error('could not read API_VERSION from controller/plugins/HostApi.ts');

// Anything outside the package that is not a Node built-in is njsPC (or a library njsPC has): refuse it.
const guard = {
    name: 'no-njspc',
    setup(b) {
        b.onResolve({ filter: /.*/ }, args => {
            if (args.kind === 'entry-point' || args.path.startsWith('node:')) return undefined;
            if (/^[a-z]/.test(args.path) && !args.path.startsWith('.')) {
                const builtins = ['fs', 'path', 'crypto', 'os', 'util', 'events', 'stream', 'zlib', 'url', 'worker_threads', 'perf_hooks', 'child_process'];
                if (builtins.includes(args.path)) return { path: args.path, external: true };
                return { errors: [{ text: `the plugin may not bundle the package "${args.path}" (from ${args.importer})` }] };
            }
            const full = path.resolve(args.resolveDir, args.path);
            if (!full.startsWith(path.join(here, 'src'))) return { errors: [{ text: `the plugin may not bundle njsPC code: ${args.path} (from ${args.importer}); import njsPC only with \`import type\`` }] };
            return undefined;
        });
    }
};

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
await build({
    entryPoints: [path.join(here, 'src', 'index.ts')],
    outfile: js,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: 'inline',
    logLevel: 'warning',
    plugins: [guard],
    define: {
        __POOL_ASSIST_VERSION__: JSON.stringify(pkg.version),
        __POOL_ASSIST_COMMIT__: JSON.stringify(commit || ''),
        __POOL_ASSIST_BUILT_AT__: JSON.stringify(builtAt),
        __POOL_ASSIST_API__: JSON.stringify(apiVersion)
    }
});
const sha256 = createHash('sha256').update(fs.readFileSync(js)).digest('hex');
const manifest = { name: 'pool-assist', version: pkg.version, apiVersion: apiVersion, commit: commit, builtAt: builtAt, sha256: sha256, tested: tested };
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`pool-assist ${pkg.version} ${commit ? commit.slice(0, 12) : ''} -> dist/pool-assist.js (${Math.round(fs.statSync(js).size / 1024)} KB) sha256 ${sha256.slice(0, 12)} tested=${tested}`);
