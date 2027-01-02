# Changelog

## 0.2.8 — 2027-01-02

- Restores Windows release packaging by running the archive test with Git Bash. Windows users do not need WSL.
- Includes the Wi-Fi, scanner and installer changes listed for 0.2.7. Use the same upgrade steps below.

## 0.2.7 — 2027-01-02

- Linux now uses NetworkManager over D-Bus for Wi-Fi listing, sharing and joining. This fixes the `nmcli` error about `--rescan` and checks that a connection actually activates.
- Ubuntu and Arch installers check for missing Wi-Fi and camera packages before replacing the app. DEB and RPM packages declare the runtime dependencies.
- QR codes shared by Android phones can specify WPA3 as `SAE`. Windows also recognizes WPA3-only networks from generic WPA codes. Linux retries scans that began too early to find the network.
- Scanning short non-Wi-Fi text with multibyte characters no longer crashes the app.
- The desktop scanner handles mirrored and styled QR codes and keeps the camera preview responsive while decoding. The app checks macOS permissions before scanning.
- The desktop interface is more compact. The combined installer includes the standalone desktop app, CLI and TUI. The browser native host is no longer required.

### Upgrading

Close the app, extract the combined archive for your system, and run the included installer. On Linux, run `bash install.sh` and approve any missing packages. For unattended installations, use `bash install.sh --install-deps` with appropriate package installation privileges. NetworkManager must manage the wireless interface.
