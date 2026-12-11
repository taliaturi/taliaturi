# Releasing

For maintainers: how the installer is built and how a version reaches installed copies.

## Installer

```
npm run tauri build
```

builds the release application and its Windows setup program in `src-tauri/target/release/bundle/`:
`nsis/Taliaturi_<version>_x64-setup.exe`, which installs for the current user with no administrator rights. It is
the only installer, so that a computer never has Taliaturi installed twice in two ways, and updates install over
it. The first build downloads the NSIS tools Tauri uses. The setup program is not signed: Windows SmartScreen warns
about it until a code-signing certificate is set in `bundle.windows` of `src-tauri/tauri.conf.json`.

Since installers are built with update files, a plain `npm run tauri build` needs the update key too: set
`TAURI_SIGNING_PRIVATE_KEY` to the key, or use `npm run release:build`.

## Updates

Installed copies look for a newer version at startup (unless turned off in Settings) and from Settings or the
command palette, in `latest.json` of the latest release of
[taliaturi/taliaturi](https://github.com/taliaturi/taliaturi).

Copies install only an update signed with the key whose public half is in `plugins.updater` of
`src-tauri/tauri.conf.json`. The private key is kept outside the repository, in `~/.tauri/taliaturi.key`. Losing it means installed copies can no longer be updated,
so keep a copy somewhere safe.

## Publishing a version

1. Raise the version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.
2. Write what changed, in English, in a file (shown to users before they install).
3. `npm run release:build -- notes.md` builds the signed installer and `latest.json` (about 20 minutes).
4. `npm run release:publish` uploads them as release `v<version>` with `gh`.

## Icon

The application's icon is drawn in `src-tauri/icons/source.svg`. After changing it,
`npx tauri icon src-tauri/icons/source.svg` writes every size and format; then remove the `android` and `ios` folders
it adds, which the application doesn't use.
