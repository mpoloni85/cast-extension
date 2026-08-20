# chromecast-sink

Use Google Chromecast / Nest devices as a Linux speaker output.

Creates a PipeWire virtual sink that appears in your system's sound settings. Select it as your audio output and all sound is streamed to the Chromecast in real time over low-latency Cast Streaming (Opus over encrypted Cast RTP).

## Requirements

- **OS**: Linux with PipeWire (tested on Ubuntu 25.10, 26.04)
- **Python**: 3.11+
- **System packages**:
  ```bash
  sudo apt install libopus0 pulseaudio-utils pipewire
  ```

## Installation

```bash
git clone https://github.com/Nerahikada/chromecast-sink.git
cd chromecast-sink
pip install -e .
```

## Usage

```bash
# Stream to the only device found, or pick from a menu
chromecast-sink

# Specify device by name
chromecast-sink --device "Living Room speaker"
```

After starting, select **"Chromecast - \<device name\>"** as your audio output in Settings > Sound. Ctrl+C removes the virtual sink and disconnects.

## Release v1.0.0

This repository and GNOME Shell extension reach an initial stable release, v1.0.0. The extension provides a Quick Settings toggle to start/stop the `chromecast-sink` service (systemd user service preferred) and a preferences UI to configure the binary path and device.

## Installation

There are two parts you might want to install: the `chromecast-sink` Python tool (the audio streaming binary), and the GNOME Shell extension that manages it.

1) Install the Python tool (recommended in a virtualenv or system-wide):

```bash
git clone https://github.com/Nerahikada/chromecast-sink.git
cd chromecast-sink
pip install -e .
```

2) Install the GNOME Shell extension locally (for development or single-user installs):

- Copy the extension folder into `~/.local/share/gnome-shell/extensions/chromecast-sink@mpoloni/`.
- Restart GNOME Shell (Alt+F2 → r) or log out and back in.
- Enable the extension via `gnome-extensions enable chromecast-sink@mpoloni` or using the Extensions app.

You can also package and distribute the extension via the GNOME Extensions website; ensure `metadata.json` is updated with the appropriate `uuid` and `version` fields for releases.

3) Systemd user service setup (optional but recommended):

Create the service file at `~/.config/systemd/user/chromecast-sink.service` with contents similar to:

```ini
[Unit]
Description=Chromecast PipeWire Sink
After=pipewire.service pipewire-pulse.service
Wants=pipewire.service pipewire-pulse.service

[Service]
ExecStart=/home/youruser/.local/bin/chromecast-sink
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Then enable and start the service:

```bash
systemctl --user daemon-reload
systemctl --user enable --now chromecast-sink.service
systemctl --user status chromecast-sink.service
```

If you prefer not to use systemd, the extension can spawn the `chromecast-sink` binary directly (toggle `Use systemd user service` in the extension preferences), but systemd is recommended for stability.

## Diagnostics & Troubleshooting

- View GNOME Shell logs to see extension messages:

```bash
journalctl /usr/bin/gnome-shell -f
```

- Check the user systemd unit status and logs:

```bash
systemctl --user status chromecast-sink.service
journalctl --user -u chromecast-sink.service -f
```

- The extension provides a _Diagnostics_ button in Preferences that runs `gdbus` and `systemctl` checks and shows their output.

## Notes

- Ensure `canberra-gtk-play` or `paplay` is available if you want audible connect/disconnect sounds from the extension.
- If DBus async APIs are not available in your GJS version, the extension falls back to polling or uses shell tools for diagnostics; consult the GNOME Shell logs for `startWatching` errors.

## Scope

This tool does one thing: low-latency Cast Streaming to a single device.

If you want HTTP-based streaming instead — broader device compatibility and a virtual sink per discovered device, at the cost of several seconds of latency — use [p-cast](https://github.com/GenessyX/p-cast), which serves HLS segments over HTTP.

## Known Limitations

- **GNOME recording indicator**: a microphone icon appears in the top bar while casting (cosmetic only, audio works correctly)
- **No auto-reconnect**: if the Chromecast disconnects, the tool exits cleanly — restart to reconnect

## Credits

This project is based on and makes use of work from the `chromecast-sink` project by ねらひかだ. The original repository is available at https://github.com/Nerahikada/chromecast-sink and is acknowledged here with thanks to the original author.

## License

The original project is released under the MIT License. The full, unchanged license text is included in the repository root in the `LICENSE` file.
