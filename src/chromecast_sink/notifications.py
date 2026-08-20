"""System notification helpers.

Provide a minimal helper to play the desktop/system sound used by GNOME
environments. This tries common utilities (`canberra-gtk-play`, `paplay`) and
silently no-ops if none are available. The sound may be configured using the
environment variables `CHROMECAST_SOUND_ID` (canberra sound id) or
`CHROMECAST_SOUND_FILE` (audio file path for paplay). If neither is set the
builtin defaults are used.
"""
from __future__ import annotations

import logging
import os
import shutil
import subprocess

logger = logging.getLogger(__name__)

# Default candidate commands and args to try in order for each lifecycle event.
_DEFAULT_CANDIDATES = {
    "connect": [
        ("canberra-gtk-play", ["--id", "service-login"]),
        ("canberra-gtk-play", ["--id", "device-added"]),
        ("paplay", ["/usr/share/sounds/freedesktop/stereo/service-login.oga"]),
        ("paplay", ["/usr/share/sounds/freedesktop/stereo/device-added.oga"]),
    ],
    "disconnect": [
        ("canberra-gtk-play", ["--id", "service-logout"]),
        ("canberra-gtk-play", ["--id", "device-removed"]),
        ("paplay", ["/usr/share/sounds/freedesktop/stereo/service-logout.oga"]),
        ("paplay", ["/usr/share/sounds/freedesktop/stereo/device-removed.oga"]),
    ],
}


def play_system_sound(event: str = "connect") -> None:
    """Attempt to play a GNOME/system notification sound.

    Preference order:
    - If `CHROMECAST_SOUND_ID` is set, try `canberra-gtk-play --id $ID`.
    - If `CHROMECAST_SOUND_FILE` is set, try `paplay $FILE`.
    - Otherwise fall back to the default candidates for the requested event.

    Supported events are `connect` and `disconnect`. This function is best-effort:
    it will try the available players and return quietly if none are available or
    playback fails.
    """
    event = event.lower()
    defaults = _DEFAULT_CANDIDATES.get(event, _DEFAULT_CANDIDATES["connect"])
    sound_id = os.environ.get("CHROMECAST_SOUND_ID")
    sound_file = os.environ.get("CHROMECAST_SOUND_FILE")

    candidates = []
    if sound_id:
        candidates.append(("canberra-gtk-play", ["--id", sound_id]))
    if sound_file:
        candidates.append(("paplay", [sound_file]))

    # Append defaults so env vars can override but not prevent falling back.
    candidates.extend(defaults)

    for cmd, args in candidates:
        path = shutil.which(cmd)
        if not path:
            continue
        try:
            subprocess.run([path, *args], check=True)
            logger.info("Played system sound using %s for %s event", cmd, event)
            return
        except Exception as exc:  # pragma: no cover - runtime environment
            logger.debug("Failed to play system sound with %s: %s", cmd, exc)

    logger.debug("No system sound command available; skipping sound playback")
