# Pool Assist plugin (the SWG Assist Model Bench)

The Model Bench as a plugin that njsPC loads, and can reload, without a restart. The design is in `upstream-drafts/pool-assist-plugin-design.md`
(C + A; P1 and P2 are built here).

- `src/` is the bench. It reaches njsPC only through the host API (`controller/plugins/HostApi.ts`), which it imports with `import type` only.
- `controller/plugins/PluginHost.ts` (in njsPC) loads it, guards it and reloads it. `controller/plugins/PoolAssist.ts` is the njsPC side of the API,
  and holds the status and reload routes.
- The bench's routes and data files are unchanged: `/state/autoSwg/bench*` and `/config/autoSwg/bench`, and `data/autoSwgBench*`.

## Build (on the PC or in CI, never on the Pi)

```
cd packages/pool-assist
npm install            # esbuild, once
npm run release        # type check, tests, then dist/pool-assist.js + dist/manifest.json marked tested
```

`npm run build` makes a dev build marked `tested: false`. njsPC refuses that build unless the reload is forced.
The build fails if the bundle would carry any njsPC code or any npm package.

## Deploy (commands come from the Deployment coordinator thread, on the user's yes)

First time only: this needs an njsPC build with the loader (the pool branch with this work merged), plus a token:
1. Add `"plugins": { "pool-assist": { "token": "<16+ random characters>" } }` to njsPC's `config.json`.
2. Copy `dist/pool-assist.js` and `dist/manifest.json` to `~/nodejs-poolController/plugins/pool-assist/current/` **before** njsPC restarts on the new build.
   With no bundle there, the bench routes answer 503 until a reload.

Every later bench change (no njsPC build, no restart):
1. `scp dist/pool-assist.js dist/manifest.json pi:~/nodejs-poolController/plugins/pool-assist/incoming/`
2. `curl -X POST -H "x-plugin-token: <token>" "http://<pi>:4200/app/plugins/pool-assist/reload"`
   - `?use=prev` rolls back to the build before.
   - `?use=current` starts the same build again (for example after the host stopped it for failures).
   - `&force=1` loads a build not marked tested.
3. `curl http://<pi>:4200/app/plugins/pool-assist` shows what is loaded: version, commit, failures, the event loop's delay and the slowest plugin call.

To turn the plugin off, set `"enabled": false` under `plugins.pool-assist` and restart or reload. SWG Assist does not depend on the plugin.

## What the host guards

| Guard | Behaviour |
|---|---|
| Bundle check | Manifest, sha256, API version and the tested mark are checked before the running build is touched. |
| `start()` | Has 10 s. A start that fails or times out is released. |
| Wrapped calls | Every route, event, History call, timer and https callback is wrapped. A throw is logged and counted, never thrown into njsPC. |
| Circuit breaker | 5 failures in 10 minutes stops the plugin until a reload. 3 failed starts in a row (across restarts) skip loading at start-up. |
| Stopped instances | Each instance gets its own API object, and it is dead after the instance stops. Old code that is still running cannot use njsPC or the data folder. |
| Event loop | The delay is watched all the time, and any plugin call over 250 ms is logged. |
| Reload | Needs the token. Code can't be uploaded over HTTP. |
| Memory | Old builds are dropped from Node's module cache and module tree, measured at +0.9 MB after 120 reloads. Status advises an njsPC restart if the heap grows by 40 MB. |
