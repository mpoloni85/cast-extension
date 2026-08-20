/**
 * extension.js — Chromecast Sink GNOME Shell Extension
 *
 * Adds a Quick Settings toggle to start/stop chromecast-sink as a
 * systemd user service (or as a direct subprocess when systemd is
 * disabled in preferences).
 *
 * Compatible with GNOME Shell 45 – 50 (ESM module format).
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const SERVICE_NAME = 'chromecast-sink.service';
const POLL_INTERVAL_MS = 3000;   // how often to re-check service state
const ICON_ACTIVE   = 'audio-speakers-symbolic';
const ICON_INACTIVE = 'audio-volume-muted-symbolic';
const ICON_BUSY     = 'emblem-synchronizing-symbolic';

// Preferred sound IDs (freedesktop sound theme names). These are used
// with `canberra-gtk-play -i <id>` or fall back to playing the file
// from `/usr/share/sounds/freedesktop/stereo/`.
const SOUND_CONNECT = 'device-added';
const SOUND_DISCONNECT = 'device-removed';

// ─── Helper: async Gio.Subprocess wrapper ────────────────────────────────────

/**
 * Run a command and return { ok, stdout, stderr }.
 * Never throws — errors become ok=false with the message in stderr.
 */
async function runCommand(argv) {
    try {
        const proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
        );
        const [, stdoutBytes, stderrBytes] = await proc.communicate_async(null, null);
        const ok = proc.get_exit_status() === 0;
        const stdout = stdoutBytes ? new TextDecoder().decode(stdoutBytes.get_data()) : '';
        const stderr = stderrBytes ? new TextDecoder().decode(stderrBytes.get_data()) : '';
        return {ok, stdout: stdout.trim(), stderr: stderr.trim()};
    } catch (e) {
        return {ok: false, stdout: '', stderr: String(e)};
    }
}

/** Fire-and-forget — does not await the result. */
function spawnCommand(argv) {
    try {
        Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
    } catch (e) {
        logError(e, `[chromecast-sink] spawnCommand failed: ${argv.join(' ')}`);
    }
}

// Play a system sound (non-blocking). Tries `canberra-gtk-play` first,
// then falls back to `paplay` on a known freedesktop path if available.
function playSystemSound(soundId) {
    // Try canberra-gtk-play
    try {
        Gio.Subprocess.new(['canberra-gtk-play', '-i', soundId], Gio.SubprocessFlags.NONE);
        return;
    } catch (e) {
        // ignore and try fallback
    }

    // Fallback to freedesktop sound file
    try {
        const path = `/usr/share/sounds/freedesktop/stereo/${soundId}.oga`;
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            Gio.Subprocess.new(['paplay', path], Gio.SubprocessFlags.NONE);
            return;
        }
    } catch (e) { /* ignore */ }
}

// ─── Service state machine ───────────────────────────────────────────────────

/**
 * Thin wrapper around systemctl --user / direct process management.
 * Returns one of: 'active' | 'activating' | 'deactivating' | 'inactive' | 'failed' | 'unknown'
 */
class ServiceManager {
    constructor(settings) {
        this._settings = settings;
        this._directProc = null; // Gio.Subprocess when not using systemd
        this._signalId = null;
        this._unitPath = null;
        this._subscribers = [];
        this._supportsDbus = false;
        this._lastState = null;
    }

    get _useSystemd() {
        return this._settings.get_boolean('use-systemd');
    }

    get _binaryPath() {
        const stored = this._settings.get_string('binary-path').trim();
        if (stored) return stored;
        // auto-detect
        for (const candidate of [
            `${GLib.get_home_dir()}/.local/bin/chromecast-sink`,
            '/usr/local/bin/chromecast-sink',
            '/usr/bin/chromecast-sink',
        ]) {
            if (GLib.file_test(candidate, GLib.FileTest.IS_EXECUTABLE))
                return candidate;
        }
        return 'chromecast-sink'; // fallback: rely on PATH
    }

    get _deviceArgs() {
        const name = this._settings.get_string('device-name').trim();
        return name ? ['--device', name] : [];
    }

    async getState() {
        if (this._useSystemd) {
            // If we have a cached state (from DBus watch), prefer it to avoid
            // spawning a process on every read.
            if (this._lastState !== null)
                return this._lastState;

            const {ok, stdout} = await runCommand([
                'systemctl', '--user', 'is-active', SERVICE_NAME,
            ]);
            return stdout || (ok ? 'active' : 'inactive');
        } else {
            // Direct process mode
            if (!this._directProc) return 'inactive';
            if (this._directProc.get_if_exited()) {
                this._directProc = null;
                return 'inactive';
            }
            return 'active';
        }
    }

    // Start DBus-based monitoring for the unit. When the unit's
    // ActiveState changes, the provided callback is invoked with the
    // new state string. Returns true if DBus monitoring was set up.
    async startWatching() {
        if (!this._useSystemd) return false;

        try {
            // Obtain the Manager proxy asynchronously.
            const manager = await new Promise((resolve, reject) => {
                try {
                    Gio.DBusProxy.new_for_bus_async(
                        Gio.BusType.SESSION,
                        Gio.DBusProxyFlags.NONE,
                        null,
                        'org.freedesktop.systemd1',
                        '/org/freedesktop/systemd1',
                        'org.freedesktop.systemd1.Manager',
                        null,
                        (source, res) => {
                            try {
                                const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                                resolve(proxy);
                            } catch (e) { reject(e); }
                        },
                    );
                } catch (e) { reject(e); }
            });

            // Ask systemd for the unit object path asynchronously.
            const res = await new Promise((resolve, reject) => {
                try {
                    manager.call_async(
                        'GetUnit',
                        GLib.Variant.new('(s)', [SERVICE_NAME]),
                        Gio.DBusCallFlags.NONE,
                        -1,
                        null,
                        (obj, r) => {
                            try { resolve(manager.call_finish(r)); } catch (e) { reject(e); }
                        },
                    );
                } catch (e) { reject(e); }
            });

            const [unitPath] = res.deep_unpack();
            this._unitPath = unitPath;

            // Subscribe to PropertiesChanged signals for the unit object.
            this._signalId = Gio.DBus.session.signal_subscribe(
                'org.freedesktop.systemd1',
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                this._unitPath,
                null,
                Gio.DBusSignalFlags.NONE,
                (conn, sender_name, object_path, interface_name, signal_name, parameters) => {
                    try {
                        const [iface, changed, invalidated] = parameters.deep_unpack();
                        if (changed && changed['ActiveState']) {
                            const v = changed['ActiveState'];
                            const state = v.deep_unpack ? v.deep_unpack() : v.unpack();
                            this._lastState = state;
                            for (const cb of this._subscribers)
                                cb(state);
                        }
                    } catch (e) { logError(e, '[chromecast-sink] DBus signal handler'); }
                },
            );

            // Seed initial state via systemctl (fast) and mark DBus as active.
            (async () => {
                const {ok, stdout} = await runCommand(['systemctl', '--user', 'is-active', SERVICE_NAME]);
                this._lastState = stdout || (ok ? 'active' : 'inactive');
                for (const cb of this._subscribers) cb(this._lastState);
            })();

            this._supportsDbus = true;
            return true;
        } catch (e) {
            // If any DBus interaction fails, fall back to polling mode.
            logError(e, '[chromecast-sink] startWatching failed');
            this._supportsDbus = false;
            return false;
        }
    }

    stopWatching() {
        try {
            if (this._signalId) {
                Gio.DBus.session.signal_unsubscribe(this._signalId);
                this._signalId = null;
            }
        } catch (e) { logError(e, '[chromecast-sink] stopWatching'); }
        this._subscribers = [];
        this._supportsDbus = false;
        this._unitPath = null;
        this._lastState = null;
    }

    subscribe(cb) {
        if (!cb) return;
        this._subscribers.push(cb);
        if (this._lastState !== null) cb(this._lastState);
    }

    unsubscribe(cb) {
        if (!cb) return;
        const idx = this._subscribers.indexOf(cb);
        if (idx !== -1) this._subscribers.splice(idx, 1);
    }

    async start() {
        if (this._useSystemd) {
            return runCommand(['systemctl', '--user', 'start', SERVICE_NAME]);
        } else {
            if (this._directProc && !this._directProc.get_if_exited())
                return {ok: true};
            try {
                this._directProc = Gio.Subprocess.new(
                    [this._binaryPath, ...this._deviceArgs],
                    Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
                );
                return {ok: true};
            } catch (e) {
                return {ok: false, stderr: String(e)};
            }
        }
    }

    async stop() {
        if (this._useSystemd) {
            return runCommand(['systemctl', '--user', 'stop', SERVICE_NAME]);
        } else {
            if (this._directProc) {
                try { this._directProc.force_exit(); } catch {}
                this._directProc = null;
            }
            return {ok: true};
        }
    }

    destroy() {
        if (this._directProc) {
            try { this._directProc.force_exit(); } catch {}
            this._directProc = null;
        }
    }
}

// ─── Widget helpers (shared behaviour) ─────────────────────────────────────

function _initCommonWidget(widget, extension) {
    widget._ext = extension;
    widget._settings = extension.getSettings();
    widget._svc = extension._svc ?? new ServiceManager(widget._settings);
    widget._busy = false;
    widget._pollSource = null;
    // React to settings changes without reloading extension
    widget._settingsSignal = widget._settings.connect('changed', () => {
        try { widget._refreshState(); } catch (e) { logError(e, '[chromecast-sink] widget settings change'); }
    });
}

function _setupDbusOrPolling(widget) {
    if (widget._svc && widget._svc._supportsDbus) {
        widget._dbusCallback = widget._applyState.bind(widget);
        widget._svc.subscribe(widget._dbusCallback);
        if (widget._svc._lastState)
            widget._applyState(widget._svc._lastState);
    } else {
        // Start polling service state
        widget._startPolling();
    }
}

function _teardownCommonWidget(widget) {
    try {
        if (widget._pollSource !== null) {
            widget._stopPolling();
        }
        if (widget._settingsSignal)
            widget._settings.disconnect(widget._settingsSignal);
        if (widget._svc && widget._svc._supportsDbus && widget._dbusCallback) {
            widget._svc.unsubscribe(widget._dbusCallback);
            widget._dbusCallback = null;
        }
    } catch (e) { logError(e, '[chromecast-sink] widget teardown'); }
}

// ─── Quick Settings Toggle ───────────────────────────────────────────────────

const ChromecastToggle = GObject.registerClass(
class ChromecastToggle extends QuickSettings.QuickToggle {
    _init(extension) {
        super._init({
            title: _('Chromecast'),
            iconName: ICON_INACTIVE,
            toggleMode: true,
        });

        _initCommonWidget(this, extension);
        _setupDbusOrPolling(this);

        // Connect toggle activation
        this.connect('clicked', () => this._onClicked());
    }

    // ── Polling ──────────────────────────────────────────────────────────────

    _startPolling() {
        this._refreshState();
        this._pollSource = GLib.timeout_add(
            GLib.PRIORITY_LOW,
            POLL_INTERVAL_MS,
            () => {
                this._refreshState();
                return GLib.SOURCE_CONTINUE;
            },
        );
    }

    _stopPolling() {
        if (this._pollSource !== null) {
            GLib.source_remove(this._pollSource);
            this._pollSource = null;
        }
        if (this._svc && this._svc._supportsDbus && this._dbusCallback) {
            this._svc.unsubscribe(this._dbusCallback);
            this._dbusCallback = null;
        }
    }

    async _refreshState() {
        if (this._busy) return;
        try {
            const state = await this._svc.getState();
            this._applyState(state);
        } catch (e) {
            logError(e, '[chromecast-sink] _refreshState');
        }
    }

    _applyState(state) {
        switch (state) {
        case 'active':
            this.set({
                checked: true,
                iconName: ICON_ACTIVE,
                subtitle: _('Casting'),
            });
            break;
        case 'activating':
        case 'deactivating':
            this.set({
                iconName: ICON_BUSY,
                subtitle: state === 'activating' ? _('Starting…') : _('Stopping…'),
            });
            break;
        case 'failed':
            this.set({
                checked: false,
                iconName: ICON_INACTIVE,
                subtitle: _('Failed — check logs'),
            });
            break;
        default: // inactive / unknown
            this.set({
                checked: false,
                iconName: ICON_INACTIVE,
                subtitle: _('Off'),
            });
        }
    }

    // ── Toggle handler ───────────────────────────────────────────────────────

    async _onClicked() {
        if (this._busy) return;
        this._busy = true;

        try {
            const state = await this._svc.getState();
            const shouldStart = state !== 'active' && state !== 'activating';

            // Optimistic UI while the operation is in progress
            this.set({
                iconName: ICON_BUSY,
                subtitle: shouldStart ? _('Starting…') : _('Stopping…'),
            });

            const result = shouldStart
                ? await this._svc.start()
                : await this._svc.stop();

            if (!result.ok) {
                console.error(`[chromecast-sink] operation failed: ${result.stderr}`);
                if (this._settings.get_boolean('show-notification')) {
                    Main.notify(
                        _('Chromecast Sink'),
                        shouldStart
                            ? _('Failed to start — check that the systemd service is installed.')
                            : _('Failed to stop — check the journal.'),
                    );
                }
            } else if (this._settings.get_boolean('show-notification')) {
                Main.notify(
                    _('Chromecast Sink'),
                    shouldStart ? _('Casting started') : _('Casting stopped'),
                );
                    // Play a short system sound for connect/disconnect
                    try { playSystemSound(shouldStart ? SOUND_CONNECT : SOUND_DISCONNECT); } catch (e) {}
            }

            // Give systemd a moment to update state before polling
            await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_LOW, 800, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            }));

        } catch (e) {
            logError(e, '[chromecast-sink] _onClicked');
        } finally {
            this._busy = false;
            this._refreshState();
        }
    }

    // ── Cleanup ──────────────────────────────────────────────────────────────

    destroy() {
        _teardownCommonWidget(this);
        super.destroy();
    }
});

// ─── Quick Settings Menu Item (indicator + toggle row) ───────────────────────

const ChromecastMenuToggle = GObject.registerClass(
class ChromecastMenuToggle extends QuickSettings.QuickMenuToggle {
    _init(extension) {
        super._init({
            title: _('Chromecast'),
            iconName: ICON_INACTIVE,
            toggleMode: true,
        });

        _initCommonWidget(this, extension);
        // Header inside the expanded menu
        this.menu.setHeader('audio-speakers-symbolic', _('Chromecast Sink'));

        // ── Menu items ──────────────────────────────────────────────────────

        this._statusItem = new PopupMenu.PopupMenuItem(_('Status: checking…'), {
            reactive: false,
            style_class: 'device-subtitle',
        });
        this.menu.addMenuItem(this._statusItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Open Prefs button
        const prefsItem = new PopupMenu.PopupMenuItem(_('Settings…'));
        prefsItem.connect('activate', () => extension.openPreferences());
        this.menu.addMenuItem(prefsItem);

        // Reload / restart button
        const restartItem = new PopupMenu.PopupMenuItem(_('Restart service'));
        restartItem.connect('activate', () => this._restartService());
        this.menu.addMenuItem(restartItem);

        _setupDbusOrPolling(this);
        this.connect('clicked', () => this._onClicked());
    }

    _startPolling() {
        this._refreshState();
        this._pollSource = GLib.timeout_add(GLib.PRIORITY_LOW, POLL_INTERVAL_MS, () => {
            this._refreshState();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPolling() {
        if (this._pollSource !== null) {
            GLib.source_remove(this._pollSource);
            this._pollSource = null;
        }
        if (this._svc && this._svc._supportsDbus && this._dbusCallback) {
            this._svc.unsubscribe(this._dbusCallback);
            this._dbusCallback = null;
        }
    }

    async _refreshState() {
        if (this._busy) return;
        try {
            const state = await this._svc.getState();
            this._applyState(state);
        } catch (e) {
            logError(e, '[chromecast-sink] _refreshState');
        }
    }

    _applyState(state) {
        const labels = {
            active:       _('Casting'),
            activating:   _('Starting…'),
            deactivating: _('Stopping…'),
            failed:       _('Failed — see journal'),
            inactive:     _('Idle'),
            unknown:      _('Unknown'),
        };
        const label = labels[state] ?? state;

        const isOn = state === 'active';
        const isBusy = state === 'activating' || state === 'deactivating';

        this.set({
            checked:  isOn,
            iconName: isBusy ? ICON_BUSY : (isOn ? ICON_ACTIVE : ICON_INACTIVE),
            subtitle: label,
        });
        this._statusItem.label.text = `${_('Status')}: ${label}`;
    }

    async _onClicked() {
        if (this._busy) return;
        this._busy = true;
        try {
            const state = await this._svc.getState();
            const shouldStart = state !== 'active' && state !== 'activating';
            this._applyState(shouldStart ? 'activating' : 'deactivating');

            const result = shouldStart
                ? await this._svc.start()
                : await this._svc.stop();

            if (!result.ok) {
                console.error(`[chromecast-sink] ${result.stderr}`);
                if (this._settings.get_boolean('show-notification'))
                    Main.notify(_('Chromecast Sink'), _('Operation failed — check the journal.'));
            } else if (this._settings.get_boolean('show-notification')) {
                Main.notify(_('Chromecast Sink'),
                    shouldStart ? _('Casting started') : _('Casting stopped'));
                    try { playSystemSound(shouldStart ? SOUND_CONNECT : SOUND_DISCONNECT); } catch (e) {}
            }

            await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_LOW, 800, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            }));
        } catch (e) {
            logError(e, '[chromecast-sink] _onClicked');
        } finally {
            this._busy = false;
            this._refreshState();
        }
    }

    async _restartService() {
        if (this._settings.get_boolean('use-systemd')) {
            const {ok, stderr} = await runCommand([
                'systemctl', '--user', 'restart', SERVICE_NAME,
            ]);
            if (!ok)
                Main.notify(_('Chromecast Sink'), `${_('Restart failed')}: ${stderr}`);
            else
                Main.notify(_('Chromecast Sink'), _('Service restarted'));
        } else {
            await this._svc.stop();
            await this._svc.start();
        }
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_LOW, 1000, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
        this._refreshState();
    }

    destroy() {
        _teardownCommonWidget(this);
        super.destroy();
    }
});

// ─── SystemIndicator (the panel icon) ────────────────────────────────────────

const ChromecastIndicator = GObject.registerClass(
class ChromecastIndicator extends QuickSettings.SystemIndicator {
    _init(extension) {
        super._init();

        // Small icon visible in the status bar only while active
        this._indicator = this._addIndicator();
        this._indicator.iconName = 'audio-speakers-symbolic';
        this._indicator.visible = false;

        // Build the toggle widget (rich menu variant)
        this._toggle = new ChromecastMenuToggle(extension);
        this.quickSettingsItems.push(this._toggle);

        // Mirror active state to the panel dot
        this._toggle.connect('notify::checked', () => {
            this._indicator.visible = this._toggle.checked;
        });
    }

    destroy() {
        this.quickSettingsItems.forEach(i => i.destroy());
        super.destroy();
    }
});

// ─── Extension entry point ───────────────────────────────────────────────────

export default class ChromecastSinkExtension extends Extension {
    enable() {
        // Create a single shared ServiceManager for the extension and pass
        // it to UI components via the extension instance. This avoids each
        // UI widget creating its own manager and duplicating polling.
        this._svc = new ServiceManager(this.getSettings());
        // Try to start DBus-based monitoring; widgets will subscribe when
        // they initialize and avoid polling if DBus is available.
        try {
            this._svc.startWatching().then((ok) => {
                if (ok) {
                    this._svc.subscribe(state => {
                        try {
                            this._indicator.quickSettingsItems.forEach(i => {
                                try { i._stopPolling && i._stopPolling(); } catch {}
                                i._applyState && i._applyState(state);
                            });
                        } catch (e) { logError(e, '[chromecast-sink] state update delivery'); }
                    });
                }
            }).catch(e => logError(e, '[chromecast-sink] startWatching async'));
        } catch (e) { logError(e, '[chromecast-sink] enable startWatching'); }
        this._indicator = new ChromecastIndicator(this);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);

        // Recreate ServiceManager when settings change (e.g. binary path,
        // systemd toggle). Widgets will refresh their view when signalled
        // by calling their _refreshState methods.
        this._settingsSignal = this.getSettings().connect('changed', () => {
            try {
                if (this._svc) { this._svc.stopWatching(); this._svc.destroy(); }
                this._svc = new ServiceManager(this.getSettings());
                this._svc.startWatching().then(ok => {
                    if (ok) {
                        this._svc.subscribe(state => {
                            try {
                                this._indicator.quickSettingsItems.forEach(i => {
                                    try { i._stopPolling && i._stopPolling(); } catch {}
                                    i._refreshState && i._refreshState();
                                });
                            } catch (e) { logError(e, '[chromecast-sink] settings change handler'); }
                        });
                    }
                }).catch(e => logError(e, '[chromecast-sink] startWatching async'));
            } catch (e) { logError(e, '[chromecast-sink] settings change handler'); }
        });
    }

    disable() {
        this._settingsSignal && this.getSettings().disconnect(this._settingsSignal);
        this._indicator?.destroy();
        this._indicator = null;
        if (this._svc) { this._svc.stopWatching(); this._svc.destroy(); this._svc = null; }
    }
}
