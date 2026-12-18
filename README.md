# dsh-profile-gist-sync

Back up this DSH profile's configuration to an **unlisted GitHub Gist**, pull
it back on another machine, and see accurately whether this machine, the shared
baseline, and the cloud agree. Overwrites of concurrent changes, executable
configuration, and plugin installs all require explicit confirmation.

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`)
plugin: a tab in **插件 / Plugins → 配置同步 / Config sync**, and a
`config_backup` tool for the agent.

页面位置：**左侧「插件」→ 顶部「配置同步」**。Agent 侧工具：`config_backup`。

## Install

```sh
dsh plugin --profile web add dsh-profile-gist-sync          # from npm
dsh plugin --profile web add github:Meta-Virgo/dsh-profile-gist-sync   # from source
```

Then restart DSH. No dependencies, no build step, no install scripts: the
package is plain ESM that Node runs as-is.

## The page

The first time there is no GitHub authorization, the page opens a single
**连接 GitHub / Connect GitHub** dialog. Clicking it opens GitHub's own
authorization page; approving once stores the authorization in this profile
and automatically continues the action that asked for it. Ordinary users do
not create, copy, or paste a Personal Access Token.

The verification URL is opened synchronously from the click handler (not from
an about:blank popup after an await), which works both in a normal browser and
inside DSH Desktop's external-link window-open handler. If the system browser
is unavailable, the dialog keeps a direct "Open GitHub authorization page" link
and the one-time code visible for manual entry.

If this profile has never remembered a Gist id, a successful authorization
also looks through the connected account's Gists for this plugin's backup file
and chooses the most recently updated profile backup automatically. The same
discovery runs on the next cloud check for a profile that already had a stored
authorization from an earlier release. A fresh machine therefore needs no Gist
id typing: connect GitHub, sync, confirm once.

Backup discovery recognizes any Gist containing `dsh-profile-backup.json`;
older releases used a different Gist description, so the description text is
not used as a filter. For users behind a browser/system proxy, GitHub requests
honor `HTTPS_PROXY` / `https_proxy` (with `NO_PROXY`) and the current Windows
system proxy; `api.github.com` and `github.com` Device Flow are reached through
the same transport.

Behind that dialog are three numbered steps, one button each:

1. **状态** — one line saying whether this machine is in sync, has unpushed
   changes (`local-ahead`), can pull cloud changes (`remote-ahead`), has changes
   on both sides (`diverged` with optional conflicts), or has no shared baseline
   yet (`unbased`). It also shows the connected GitHub account (with a
   Disconnect action), profile, file count, and last upload/sync. It checks the
   cloud by itself on open; 重新检查 does it again.
2. **上传** — 上传到云端 backs this machine up to the cloud. The Gist this
   profile already uses is updated, and the first upload creates one and
   remembers it. An identical cloud copy is not rewritten. If the cloud changed
   since the shared baseline, upload stops and offers an explicit overwrite
   button. 另存为本地文件 writes the same backup to a local file instead.
3. **同步** — 从云端同步 applies only remote changes when a baseline exists,
   so unrelated local edits survive. Conflicting local edits, a sync without a
   baseline, or executable/dynamic files in the incoming copy stop and show a
   confirmation button before anything is written. 撤销上次同步 is offered
   afterwards. The same card lists missing plugins and offers one install
   button (which sends an explicit confirmation). Local bundle-only declarations
   with no version/source are never installed by bare package name. A restored
   package is already declared in `package.json`; when DSH's plugin manager
   refuses to install such a declaration as `already-installed` while the files
   are still missing, the card repairs it through the manager's remove-then-
   install path and preserves its original selection.

The collapsed **更多选项 / More options** section contains only low-frequency
choices: the backup source Gist (automatic by default; paste a link only to
switch backups), whether to include local usage counters, restoring from a
local backup file, and viewing included/excluded files. Developer diagnostics
and manual-token instructions are no longer shown there. The Gist id, stored
GitHub authorization, and last upload/sync are remembered in
`<profile>/.dsh-config-sync/settings.json`; that file is never part of a backup.

## Using this on a second machine

1. Install the plugin there, then restart DSH.
2. Open **插件 → 配置同步** and press **连接 GitHub**; approve once with the
   GitHub account that owns the Gist (a secret Gist is readable through the API
   only by its owner).
3. The plugin finds the newest backup Gist for that account automatically.
   Press 从云端同步 and confirm once if asked.
4. What is still missing then appears in ③; press 安装缺的插件 once, then restart
   DSH.

Step 2 is the **Connect GitHub** dialog; step 4 is the missing-plugins card.
Neither requires a manual token checklist.

## What leaves this machine

Short version, for anyone deciding whether to install this:

- The only hosts ever contacted are `api.github.com` and GitHub's own Device
  Flow endpoints on `github.com` (`/login/device/code` and
  `/login/oauth/access_token`). The checks in `test/` fail if
  the plugin opens any other connection.
- Upload sends text configuration only — the files listed below. Credential
  stores, `.env*`, binaries, `node_modules`, the lockfile, and this machine's
  usage counters are excluded, and the UI names every exclusion instead of
  hiding it. High-confidence credential patterns (GitHub/API/npm tokens,
  private-key blocks, inline env/JSON/YAML credential assignments with
  secret-like keys) block export/upload with path and line information but
  never echo the value. Incoming files carrying
  such patterns are dropped and reported; a `package.json` carrying one refuses
  the whole document.
- A dependency whose spec only resolves on this machine — `link:`, `file:`,
  `portal:`, `workspace:`, or a bare path like `E:/x`, `/x`, or `./x` — is left
  out of `dependencies`, `optionalDependencies`, and `devDependencies` in the
  uploaded `package.json` and reported, because it would overwrite the other
  machine's own spec with a path that does not exist there. Nothing is invented
  in its place: the other machine keeps whatever it already has.
- The Gist is created `public: false`. **Unlisted, not private**: anyone with the
  link can read it, so the link is the secret.
- The normal path uses GitHub's OAuth Device Flow through the plugin's public
  OAuth App client id (`Ov23ctzytZwBSgsgxPD4`); no client secret is embedded.
  The issued user token is stored only in the hidden profile settings file,
  never in a backup. The settings page has no manual token field; API callers
  may still supply one per request only. Advanced deployments can use the host
  environment or a signed-in `gh` CLI. Invalid credentials open the Connect
  GitHub dialog instead of dumping PAT instructions. The agent tool does not
  accept a token argument at all.
- The Gist id lives in `<profile>/.dsh-config-sync/settings.json` — inside a
  hidden directory, which backups never carry, so syncing a machine never leaks
  the id of the machine it came from.
- Restoring is merge-style, idempotent, transactional, and reversible: only
  changed files are written (CRLF and formatting of unchanged manifests are
  preserved), every changed target is validated and snapshotted before the
  first byte is replaced, and a failed write rolls back what it applied. A
  partial rollback or undo keeps its journal so the operation can be retried.
- Installing missing plugins preserves the bundle selection the manifest had: a
  plugin the profile selected is installed enabled, and a dependency-only
  declaration is installed without being added to `dsh.profile.bundles`. DSH's
  plugin manager with HMR refuses `installBundle` for every package already
  recorded in `package.json` as `already-installed`, even when its files are
  absent, so a refusal for a still-missing package is repaired by removing the
  stale declaration (`removeBundle`) and installing the same spec again. The
  manager's `package.json` and `pnpm-lock.yaml` are snapshotted before that
  removal and restored if either step fails. Running the install twice is safe.

## What a backup carries

Text configuration from the profile directory: `package.json`,
`cordis.patch.yml`, `cordis.yml`, `.npmrc`, `pnpm-workspace.yaml`,
`data/*.json`, `suppliers/*`, and any other text file the profile holds. The
document format is `dsh-profile-backup` v0.2 — the same one the DSH plugin market
reads and writes, so a backup from here imports there and vice versa.

Lines are split on LF only, so lines that end in CRLF keep their `\r` and
round-trip byte-for-byte. A semantically identical `package.json` is reported
as `identical` and never rewritten just to change its formatting.

Never included, and always listed as excluded in the UI:

| Path | Why |
| --- | --- |
| `node_modules/`, `pnpm-lock.yaml` | reproducible from `package.json` |
| `.git/`, `*.bak*`, `*.backup*`, `*.orig*`, `*.before-restore*` | VCS state, repair leftovers, and manual backup copies |
| hidden directories (`.dsh-market/`, `.plugin-manager/`, `.dsh-config-sync/`) | logs, caches, this plugin's own undo snapshots |
| `data/auths/credentials.sqlite`, any other binary file | a credential store, and not portable |
| `.env`, `.env.*` | environment credential files |
| `data/usage.json` | this machine's counters — include with the checkbox when wanted |
| a machine-local `dependencies`, `optionalDependencies`, or `devDependencies` entry | `link:`, `file:`, `portal:`, `workspace:`, or a bare path — means nothing elsewhere |

The machine-local dependency is the one exclusion that changes a file rather than
dropping it whole: the entry is removed from the `package.json` in the document,
every other key in that manifest is left byte-for-byte as it was (including
`dsh.profile.bundles`, which keeps naming the plugin), and the caller is told the
package name, the dropped spec, and — when the target's own `package.json` can be
read — the name and version it would have installed. No `^1.0.0` or any other
version is invented: the point of dropping it is that the target machine's own
entry survives, not that a guess replaces it. This travels beside the document,
not inside it, because the document format is shared with the DSH plugin market
and gains no new keys.

A backup written elsewhere may still carry entries this plugin does not write
into a profile: the plugin market's exporter, for example, includes
`data/auths/credentials.sqlite`. Importing such a document is not refused — the
credential store, cached binaries, backup copies, oversized files, and hidden
directories are skipped, the rest of the configuration is restored, and the plan
lists exactly what was ignored and why. Only a path that escapes the profile, a
dependency directory, a duplicate path, a malformed entry, or a document with no
usable `package.json` is a hard refusal.

## Restore

Merge-style and reversible:

- Files in the backup are written; files only the local machine has stay.
  Unchanged files (including CRLF text) are never rewritten.
- `package.json` is **merged**: dependencies and `dsh.profile.bundles` are
  unioned, so plugins already installed on the target machine are kept. Where both
  sides declare the same dependency the incoming spec wins — which is exactly why
  a machine-local spec is dropped at export time rather than left to overwrite the
  target's own.
- Every changed existing path is copied into
  `<profile>/.dsh-config-sync/undo/<stamp>/` first, the journal is written
  before the first target, and each entry is marked `applying` (write-ahead)
  before its rename and `applied` afterwards. Failure during apply reverts
  applied entries in reverse; if that rollback or a later undo is interrupted,
  the journal stays and only remaining entries are retried. An interrupted
  `applying` record is resolved against the target's hash on recovery.
- Undo records each restored file's post-image SHA-256 and checks the current
  target before touching it. A file the user edited or replaced after the
  restore is protected: undo stops with `undo-conflict`, keeps the snapshot,
  and never overwrites an existing target or deletes a changed added file.
  Snapshots written by an older plugin version have no post-image hash; they
  are kept for manual recovery but automatic undo refuses to run blind.
- The same verified plan object is applied after confirmation; a stale plan is
  refused if a target's bytes changed or a new file appeared in the meantime.
- Three-way sync stores per-file SHA-256 digests of the last shared cloud state
  in `<profile>/.dsh-config-sync/settings.json` (never uploaded). Gist sync then:
  applies only remote-changed files and keeps unrelated local edits; stops on
  conflicting same-file edits; treats a Gist with no baseline as `unbased` and
  asks before overwriting either side. Upload performs an optimistic check by
  reading the remote copy immediately before an overwrite and skips a write
  when the cloud already matches. The `includeMachine` choice used for an upload or Gist
  restore is persisted with its baseline so later comparisons hash the same
  file set.
- Remote deletions are never applied implicitly (restore remains merge-style
  and never deletes local files). Their previous baseline entries are kept, so
  they stay visibly pending as `remoteDeleted` instead of being marked synced
  and then resurrected by a later upload.
- Upload, sync, settings save, restore, undo, plugin inventory/install, and the
  agent tool take one FIFO async lock per resolved profile path, so a network
  wait cannot interleave a stale Gist id or baseline write with another action.
- Executable/dynamic configuration — JS/TS/shell/Python/etc., anything under
  `suppliers/`, and YAML containing `!!js` or the YAML JS tag — needs
  `trustExecutable: true` on Gist/file restore after the plan is shown.
- Installed plugins are not part of a backup, so a restore leaves a manifest that
  names packages this machine may not have. ③ lists them after the sync and
  installs them one spec at a time; the same thing is available as
  `GET /api/plugins` and `POST /api/plugins/install { confirm: true }`. When the
  deployment publishes no `pluginManager` service, the page says it cannot
  check rather than showing an empty list. A bundle-only declaration with no
  version/source is reported as `missing-spec` and never installed by bare name.
  A manager with HMR may answer `already-installed` for a declaration whose
  files are absent; the page re-reads the inventory and, if the package is still
  missing, repairs it through `removeBundle` followed by `installBundle` with
  the original selection. Removal and installation are two manager calls; if
  either fails, the snapshotted `package.json` and `pnpm-lock.yaml` bytes are
  restored before the failure is reported, rather than assuming the package is
  installed.

## GitHub Gist

Upload updates the Gist this profile remembers, or creates an unlisted one and
remembers it the first time. Leave the source empty to discover the newest
backup automatically, or paste a Gist id/link in 更多选项 and save to switch to
a different backup. Changing the Gist clears the old baseline and timestamps.
Download checks `truncated`, reads
`dsh-profile-backup.json`, and validates the document (including path and
credential checks) before anything is written.

The immediate read-before-write detects changes already published before the
upload starts. GitHub rejects conditional headers (`If-Match`) on an unsafe
Gist `PATCH` with HTTP 400 ("not allowed ... unless supported by the endpoint"),
and the endpoint exposes no compare-and-swap primitive. Two devices PATCHing
inside the same network round-trip can therefore still race; this plugin cannot
provide a strictly linearizable cross-device lock through that API. Sync or
read first when another machine may be writing, and keep profile history in
mind when forcing an overwrite.

Connect GitHub uses the OAuth Device Flow: the page opens GitHub's verification
URL, shows the short one-time code, and polls the Host until the account owner
approves or denies. The Host keeps the device code and access token off the
browser channel; only the connected login name is shown. A successful
authorization is stored in the profile's hidden `settings.json` (mode `0600`)
and reused automatically, so later opens and restarts need no login. The UI no
longer exposes a manual token field; `DSH_GITHUB_TOKEN` / `GITHUB_TOKEN` and a
signed-in `gh` CLI remain host-side fallbacks for automation. A secret Gist is unlisted, **not private**:
anyone with the link can read it, and through the API only its owner can read
it at all.
The page ignores late responses from an older cloud check by request
generation and refreshes comparison state after upload, sync, undo, file
restore, and usage-mode changes.

## Agent tool

`config_backup` with `action`: `status`, `export`, `gist_upload`, `gist_read`,
`restore`, `undo`. Gist actions use the remembered cloud copy when `gistId` is
omitted, so "back this up" and "sync my configuration" work without an id.
Tokens come from the plugin's stored GitHub authorization, the host environment,
or `gh`; there is no token argument.
`confirm: true` is required to override remote changes on upload or local
conflicts on a Gist restore; `trustExecutable: true` is required to apply
executable/dynamic configuration listed in the plan.
`export` writes inside `<profile>/.dsh-config-sync/exports/`, and `restore`
reads only from inside the DSH home directory, so the tool cannot be used as a
file-system escape. `gist_upload` reports which dependencies were left out and
`status` says the same before anything is uploaded, so an agent can explain the
omission without reading the document.

## Checks

```sh
node test/run.mjs
```

Nine check files (364 checks), each a separate process, all offline: profiles are temporary
directories, the GitHub HTTP layer is stubbed (and refuses every host but
`api.github.com` plus the two Device Flow endpoints), and the only server any check talks to is its own loopback
port. They cover the document format and its exclusions, the machine-local
dependency drop and its report, the restore plan and undo, the union guarantee,
the missing-plugin computation and the install route against a stubbed plugin
manager (including the service-absent and service-throwing cases), the activation
contract, the route and tool surface, the first-run journey against the stubbed
GitHub, the token error's actionable text — and that the package still activates
after being packed with only the manifest's `files` list.

## Which profile this plugin works on

A DSH process does **not** necessarily carry `DSH_PROFILE_DIR`. DSH Desktop
starts its host as
`DeepSeek Harness.exe --expose-internals …/dsh-desktop-host/lib/index.js <checkout> <profile dir> …`
with no profile variables at all — the `DSH_*` values a shell tool sees are
injected per call, not inherited by the host. So the profile is resolved from,
in order, and every source is checked against the filesystem before it is used:

1. what the running host reports (`profileContext`) — the launcher owns the
   location, so this wins when present;
2. `DSH_PROFILE_DIR`, then `DSH_HOME` + `DSH_PROFILE` (a CLI-started DSH takes
   these as instructions, and a missing directory is reported as such);
3. the `<profile dir>` argument the desktop host is started with;
4. the profile that has this plugin installed — the one running it;
5. the only profile present.

If none of them answers, the page says so instead of backing up the wrong
directory. `/api/status` carries the source that answered as `profileSource`
(and the `config_backup` tool prints it in its `status` summary); the page
shows the profile name on the status card.

## If the plugin does not load

左侧「插件」→「已安装」shows one row per loaded entry, with its `fiberPhase` and,
when it fails, a one-line diagnostic. When this plugin fails, none of its routes
exist: the page then answers `操作失败。HTTP 404` and names the missing host half
itself.

Two failures seen while building this, both worth avoiding:

- **`Invalid effect`** — a `ctx.effect(...)` callback returned something other
  than a disposer, and Cordis rejects the *whole row* for it (so the routes and
  the `config_backup` tool both disappear). Work that owns no resource belongs in
  a plain call inside `apply`, not in an effect.
- **`no-profile`** — the host was started without `DSH_PROFILE_DIR` and the
  fallback chain could not name a profile. See above.

Toggling that entry off and on re-imports the module from disk, so a source fix
applies **without restarting DSH**. A restart is only needed when the row's own
name changed, because the bundle then has to be resolved again at boot.

## Route surface

One `prefix` route on the bare web server:

```
GET  /dsh-profile-gist-sync/api/status
GET  /dsh-profile-gist-sync/api/export[?include=machine]
POST /dsh-profile-gist-sync/api/settings  { gistId?, includeMachine? }
POST /dsh-profile-gist-sync/api/sync      { id?, token?, confirm?, trustExecutable? }
POST /dsh-profile-gist-sync/api/preview   { backup }
POST /dsh-profile-gist-sync/api/restore   { backup, confirm: true, trustExecutable? }
POST /dsh-profile-gist-sync/api/undo      {}
POST /dsh-profile-gist-sync/api/file/read { path }
POST /dsh-profile-gist-sync/api/gist/token  { token? }
POST /dsh-profile-gist-sync/api/gist/upload { id?, token?, includeMachine?, confirm? }
POST /dsh-profile-gist-sync/api/gist/read   { id?, token? }
GET  /dsh-profile-gist-sync/api/plugins
POST /dsh-profile-gist-sync/api/plugins/install { confirm: true }
```

`/api/gist/read` returns `comparison` (`state`, changed/conflict path lists and
counts against the stored baseline). `/api/sync` is a three-way smart restore:
only remote-changed files are considered, unrelated local changes stay put,
conflicts and an unbased overwrite return `409 conflict` unless `confirm: true`,
and changed executable/dynamic files return `409 trust-required` unless
`trustExecutable: true`. It is restricted to a Gist target and the document
still has to be a valid `dsh-profile-backup`.

`/api/plugins` answers what the profile declares and this machine lacks:

```jsonc
// the manager answered
{ "available": true, "reason": null, "checkedAt": "…",
  "sources": { "plugins": true, "bundles": true },
  "installed": ["@deepseek-ai/dsh-base"],
  "missing": [{ "name": "some-plugin", "spec": "^1.0.0", "kind": "dependency", "enabled": false,
                "installSpec": "some-plugin@^1.0.0", "resolvable": true,
                "note": null, "version": null }],
  "counts": { "declared": 2, "installed": 1, "missing": 1, "installable": 1, "unresolved": 0 } }

// no usable manager: no `missing` array at all, so a reader that ignores
// `available` breaks instead of reporting a clean bill of health
{ "available": false, "reason": "no-plugin-manager", "checkedAt": "…", "declared": 2 }
```

`reason` is `no-plugin-manager` or `plugin-manager-error`. `/api/plugins/install`
requires `{ "confirm": true }`, installs the resolvable entries one at a time,
and answers the same inventory plus what happened to each spec:

```jsonc
{ …the /api/plugins fields…,
  "results": [{ "name": "some-plugin", "spec": "^1.0.0", "installSpec": "some-plugin@^1.0.0",
                "outcome": "installed", "application": "restart-required", "version": "1.0.0",
                "message": null, "pendingBuilds": [] }],
  "outcomeCounts": { "installed": 1, "already-present": 0, "failed": 0, "skipped": 0 },
  "restart": true }
```

`outcome` is `installed`, `already-present`, `failed`, or `skipped`. `already-present`
is reported only when a fresh inventory confirms the package is present after an
`already-installed` answer; a package still absent gets the remove-then-install
repair instead. A dependency-only declaration is installed with `enabled: false`
and is not added to the bundle selection. The last outcome is a `link:`/
`workspace:` spec this machine cannot install, whose `message` carries the note
(`local-path`, `workspace-protocol`, `missing-spec`, `invalid-name`, or
`invalid-spec`). A `failed` row carries the manager's own diagnostic. Both routes
answer `200` when the service is absent — the degraded answer is a fact, not an
error — and `/api/gist/upload` additionally returns `dropped` and `droppedEntries`
describing the dependencies left out of the upload.

The prefix route explicitly requests `auth: 'required'`; every request must pass
the host's own gate when the host publishes one, and its Host must be present and
name loopback or an authority the deployment declared.

## Licence

MIT. `icon.svg` is the plugin's own mark; `assets/icon-256.png` is the raster
form the plugin market asks for, generated by `assets/make-icon.py`.
