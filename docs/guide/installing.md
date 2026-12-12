# Installing and updating

Download the installer for your system from the
[latest release](https://github.com/taliaturi/taliaturi/releases/latest).

## Windows

Run `Taliaturi_<version>_x64-setup.exe`. It installs for your user only and needs no administrator rights.

The installer is not signed with a certificate yet, so Windows SmartScreen may show "Windows protected your PC".
Choose **More info**, then **Run anyway**.

To uninstall, use **Settings → Apps → Installed apps → Taliaturi → Uninstall**.

## Linux (experimental)

Two packages are offered:

- **AppImage**: runs on most distributions without installing. Make the `.AppImage` file executable
  (`chmod +x` followed by its name) and run it. The AppImage updates itself.
- **.deb**: for Debian, Ubuntu and their derivatives (`sudo apt install ./` followed by the file's name). Update it by
  installing the newer package.

Saving connections needs a Secret Service provider, such as GNOME Keyring or KWallet, which most desktops run.

## macOS (experimental)

Open the `.dmg` and drag Taliaturi to Applications. It runs on Intel and Apple silicon Macs.

The application is not notarised by Apple yet, so the first time macOS refuses to open it. Open **System Settings →
Privacy & Security**, find the message about Taliaturi and choose **Open Anyway**.

On macOS, use **Cmd** wherever this guide says **Ctrl**.

## Updates

A few seconds after it starts, Taliaturi looks for a newer version. When there is one, it shows in the status bar at
the bottom of the window. Click it to read what changed, then **Install and restart**: the update is downloaded, its
signature checked, installed and the application restarted. If you have work that would be lost, it asks first.

You can also look for updates from **Settings**, from the command palette, or by clicking the version in the status
bar. Checking at startup can be turned off in **Settings → Updates**.

Taliaturi only installs updates signed by the project, so a tampered download is refused.
