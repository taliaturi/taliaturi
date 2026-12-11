# Releasing

For maintainers: how the installers are built and how a version reaches installed copies.

## Installers

The Release workflow (`.github/workflows/release.yml`), started by hand from the repository's Actions tab, builds:

- **Windows**: `Taliaturi_<version>_x64-setup.exe`, which installs for the current user with no administrator
  rights. It is the only Windows installer, so that a computer never has Taliaturi installed twice in two ways, and
  updates install over it.
- **Linux**: an AppImage, which runs on most distributions and updates itself, and a `.deb` package for Debian and
  Ubuntu.
- **macOS**: a disk image with one application for Intel and Apple silicon.

None of them is signed with a certificate yet. Windows SmartScreen warns about the setup program, and macOS refuses
to open the application until it is allowed in System Settings → Privacy & Security ("Open Anyway"). The macOS
application carries an ad-hoc signature only, which Apple silicon needs to run it at all.

Started without "publish", the workflow keeps the installers as the run's artifacts for a week, to be tried.

A Windows installer can also be built locally with `npm run tauri build`, in
`src-tauri/target/release/bundle/nsis/`. Since installers are built with update files, set
`TAURI_SIGNING_PRIVATE_KEY` to the update key first. A local build takes about 20 minutes and a lot of memory
(`CARGO_BUILD_JOBS=2` keeps it beside other applications).

## Updates

Installed copies look for a newer version at startup (unless turned off in Settings) and from Settings or the
command palette, in `latest.json` of the latest release of
[taliaturi/taliaturi](https://github.com/taliaturi/taliaturi). On Linux, only the AppImage updates itself; a `.deb`
is updated by installing the new package.

Copies install only an update signed with the key whose public half is in `plugins.updater` of
`src-tauri/tauri.conf.json`. The private key is kept outside the repository, in `~/.tauri/taliaturi.key`, and in the
repository secret `TAURI_SIGNING_PRIVATE_KEY` for the workflow. Losing it means installed copies can no longer be
updated, so keep a copy somewhere safe.

## Publishing a version

1. Raise the version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, and push.
2. Actions → Release → Run workflow, with "publish" ticked and what changed written in English in "notes" (shown
   to users before they install). The three builds take about 20 minutes.
3. The workflow leaves a draft release `v<version>` with the installers, their signatures and `latest.json`. Check
   it, then publish it: installed copies see the new version from then on.

## Icon

The application's icon is drawn in `src-tauri/icons/source.svg`. After changing it,
`npx tauri icon src-tauri/icons/source.svg` writes every size and format; then remove the `android` and `ios` folders
it adds, which the application doesn't use.
