import os
from unittest.mock import MagicMock, patch

from chromecast_sink.notifications import play_system_sound
from chromecast_sink.orchestrator import Orchestrator


def test_play_system_sound_connect_uses_login_default():
    with patch.dict(os.environ, {}, clear=True), patch(
        "chromecast_sink.notifications.shutil.which",
        side_effect=lambda cmd: "/usr/bin/" + cmd if cmd in {"canberra-gtk-play", "paplay"} else None,
    ), patch("chromecast_sink.notifications.subprocess.run") as run:
        play_system_sound("connect")

    assert run.call_count == 1
    assert run.call_args[0][0][:2] == ["/usr/bin/canberra-gtk-play", "--id"]
    assert run.call_args[0][0][2] == "service-login"


def test_play_system_sound_disconnect_uses_logout_default():
    with patch.dict(os.environ, {}, clear=True), patch(
        "chromecast_sink.notifications.shutil.which",
        side_effect=lambda cmd: "/usr/bin/" + cmd if cmd in {"canberra-gtk-play", "paplay"} else None,
    ), patch("chromecast_sink.notifications.subprocess.run") as run:
        play_system_sound("disconnect")

    assert run.call_count == 1
    assert run.call_args[0][0][:2] == ["/usr/bin/canberra-gtk-play", "--id"]
    assert run.call_args[0][0][2] == "service-logout"


def test_cleanup_plays_disconnect_sound_before_teardown():
    orchestrator = Orchestrator()
    orchestrator._capture_thread = MagicMock()
    orchestrator._capture_thread.join = MagicMock(side_effect=lambda timeout: call_order.append(("capture_join", timeout)))
    orchestrator._cast_rtp_sender = MagicMock()
    orchestrator._cast_rtp_sender.stop = MagicMock(side_effect=lambda: call_order.append(("sender_stop",)))
    orchestrator._sink_info = object()
    orchestrator._discovery_result = MagicMock()
    orchestrator._discovery_result.stop = MagicMock(side_effect=lambda: call_order.append(("discovery_stop",)))
    call_order = []

    def fake_play(event):
        call_order.append(("sound", event))

    with patch("chromecast_sink.orchestrator.play_system_sound", side_effect=fake_play), patch(
        "chromecast_sink.orchestrator.destroy_virtual_sink",
        side_effect=lambda *_args, **_kwargs: call_order.append(("destroy", "sink")),
    ):
        orchestrator._cleanup()

    assert call_order[0] == ("sound", "disconnect")
    assert call_order[1][0] == "capture_join"


def test_run_stream_loop_retries_after_transient_failure():
    orchestrator = Orchestrator()
    attempts = []

    def fake_session():
        attempts.append("session")
        if len(attempts) == 1:
            raise RuntimeError("temporary failure")
        orchestrator._shutdown_event.set()

    with patch.object(orchestrator, "_run_single_session", side_effect=fake_session), patch(
        "chromecast_sink.orchestrator.time.sleep",
    ):
        orchestrator._run_stream_loop()

    assert len(attempts) == 2
