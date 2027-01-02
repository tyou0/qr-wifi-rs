#!/usr/bin/env python3
"""Run the real installers in temporary destinations, including upgrade/failure paths."""
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = os.name == "nt"
MAC = platform.system() == "Darwin"


class CombinedInstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="qr-wifi-install-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.payload = self.base / "release with spaces"
        self.bin = self.payload / "bin"
        self.bin.mkdir(parents=True)
        self.destination = self.base / "installed with spaces"
        self.apps = self.base / "applications"
        self.suffix = ".exe" if WINDOWS else ""
        self.names = ("qr-wifi", "qr-wifi-tui", "qr-wifi-gui")
        for name in self.names:
            binary = self.bin / (name + self.suffix)
            binary.write_text("#!/bin/sh\nexit 0\n")
            binary.chmod(0o755)
        arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x86_64"
        os_name = "windows" if WINDOWS else "macos" if MAC else "linux"
        (self.payload / "platform.txt").write_text(f"{os_name}-{arch}\n")
        shutil.copy(ROOT / "src-tauri/icons/128x128.png", self.payload / "icon.png")
        if MAC:
            contents = self.payload / "QR Wi-Fi RS.app/Contents"
            (contents / "MacOS").mkdir(parents=True)
            (contents / "Info.plist").write_text("<plist></plist>")
            shutil.copy(self.bin / "qr-wifi-gui", contents / "MacOS/qr-wifi-gui")

    def run_installer(self, packaged=False, *, args=(), env=None):
        filename = "install.ps1" if WINDOWS else "install.sh"
        script = ROOT / "scripts" / filename
        if packaged:
            shutil.copy(script, self.payload / filename)
            script = self.payload / filename
        if WINDOWS:
            command = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script),
                       "-InstallDirectory", str(self.destination), "-ShortcutDirectory", str(self.apps), "-NoPathUpdate"]
            if not packaged:
                command += ["-PrebuiltDirectory", str(self.payload)]
        else:
            command = ["bash", str(script), "--prefix", str(self.destination), "--applications-dir", str(self.apps)]
            if not packaged:
                command += ["--prebuilt", str(self.payload)]
        return subprocess.run([*command, *args], capture_output=True, text=True, cwd=self.base,
                              stdin=subprocess.DEVNULL, env=env)

    def test_install_and_upgrade_from_extracted_archive(self):
        for attempt in range(2):
            result = self.run_installer(packaged=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            for name in self.names:
                installed = self.destination / "bin" / (name + self.suffix)
                self.assertEqual(installed.read_bytes(), (self.bin / (name + self.suffix)).read_bytes())
            (self.bin / ("qr-wifi" + self.suffix)).write_text(f"#!/bin/sh\n# update {attempt}\n")
        if WINDOWS:
            self.assertTrue((self.apps / "QR Wi-Fi RS.lnk").is_file())
        elif MAC:
            self.assertTrue((self.apps / "QR Wi-Fi RS.app/Contents/MacOS/qr-wifi-gui").is_file())
        else:
            launcher = self.destination / "share/applications/com.thetomyou.qrwifirs.desktop"
            self.assertIn(f'Exec="{self.destination}/bin/qr-wifi-gui"', launcher.read_text())
            if shutil.which("desktop-file-validate"):
                subprocess.run(["desktop-file-validate", str(launcher)], check=True)

    @unittest.skipIf(WINDOWS, "Linux Bash installer")
    def test_linux_packages_before_install(self):
        # Keep every package operation inside the fixture, even when running as root.
        tools = self.base / "tools"
        tools.mkdir()
        for name in ("bash", "dirname", "mkdir", "install", "sed"):
            (tools / name).symlink_to(shutil.which(name))

        def stub(name, body):
            path = tools / name
            path.write_text("#!/bin/sh\n" + body + "\n")
            path.chmod(0o755)

        stub("uname", 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi')
        stub("sudo", 'exec "$@"')
        (self.payload / "platform.txt").write_text("linux-x86_64\n")
        env = {**os.environ, "PATH": str(tools)}
        log = self.base / "packages"
        for manager, expected in (
            ("apt-get", "network-manager gstreamer1.0-plugins-good gstreamer1.0-pipewire"),
            ("pacman", "networkmanager gst-plugins-good gst-plugin-pipewire"),
        ):
            with self.subTest(manager=manager):
                stub("dpkg-query", 'case "$3" in network-manager|gstreamer*) exit 1;; *) echo installed;; esac')
                stub(manager, """
if [ "$1" = -Q ]; then
    case "$2" in networkmanager|gst-*) exit 1;; *) exit 0;; esac
fi
echo "$@" > packages
exit "${FAIL_INSTALL:-0}"
""")
                result = self.run_installer(packaged=True, env=env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)
                self.assertFalse(log.exists())
                self.assertFalse(self.destination.exists())
                result = self.run_installer(packaged=True, args=("--install-deps",),
                                            env={**env, "FAIL_INSTALL": "1"})
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.destination.exists())
                result = self.run_installer(packaged=True, args=("--install-deps",), env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(log.read_text().strip().endswith(expected))
                self.assertTrue((self.destination / "bin/qr-wifi-gui").exists())
                log.unlink()
                shutil.rmtree(self.destination)

    def test_missing_artifact_does_not_modify_installation(self):
        (self.bin / ("qr-wifi-tui" + self.suffix)).unlink()
        result = self.run_installer()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.destination.exists())

    def test_wrong_platform_rejected_before_installation(self):
        (self.payload / "platform.txt").write_text("unsupported-x86_64\n")
        result = self.run_installer()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.destination.exists())

    @unittest.skipUnless(WINDOWS or shutil.which("bash"), "packaging requires Bash")
    def test_package_contains_all_current_programs(self):
        # Package a complete fixture without compiling or touching real installs.
        scripts = self.payload / "scripts"
        scripts.mkdir()
        for name in ("package-suite.sh", "install.sh", "install.ps1"):
            shutil.copy(ROOT / "scripts" / name, scripts / name)
        icons = self.payload / "src-tauri/icons"
        icons.mkdir(parents=True)
        shutil.copy(self.payload / "icon.png", icons / "128x128.png")
        for name in ("README.md", "LICENSE"):
            shutil.copy(ROOT / name, self.payload / name)
        target = "windows-x86_64" if WINDOWS else "linux-x86_64"
        shell = "bash"
        if WINDOWS:
            # System32/bash.exe launches WSL, which has no distro on hosted runners.
            git = shutil.which("git")
            self.assertIsNotNone(git, "Packaging requires Git for Windows")
            shell = Path(git).resolve().parents[1] / "bin" / "bash.exe"
            self.assertTrue(shell.is_file(), f"Git Bash missing at {shell}")
        result = subprocess.run(
            [shell, "scripts/package-suite.sh", "1.2.3", target, "bin"],
            capture_output=True, text=True, cwd=self.payload,
            env={**os.environ, "COPYFILE_DISABLE": "1"},
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        package = f"qr-wifi-rs-1.2.3-{target}"
        with tarfile.open(self.payload / "dist" / (package + ".tar.gz")) as archive:
            binaries = {
                Path(member.name).name
                for member in archive.getmembers()
                if member.isfile() and member.name.startswith(package + "/bin/")
            }
        self.assertEqual(binaries, {name + self.suffix for name in self.names})


if __name__ == "__main__":
    unittest.main()
