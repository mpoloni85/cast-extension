/**
 * prefs.js — Preferences window for the Chromecast Sink extension.
 *
 * Uses Adw (libadwaita) widgets, the standard approach for GNOME Shell 45+.
 */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _}
    from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// ─── Helper: detect binary ───────────────────────────────────────────────────

function detectBinary() {
    for (const candidate of [
        `${GLib.get_home_dir()}/.local/bin/chromecast-sink`,
        '/usr/local/bin/chromecast-sink',
        '/usr/bin/chromecast-sink',
    ]) {
        if (GLib.file_test(candidate, GLib.FileTest.IS_EXECUTABLE))
            return candidate;
    }
    return '';
}

function createCopyButton(labelText) {
    return new Gtk.Button({
        label: labelText,
        icon_name: 'edit-copy-symbolic',
        valign: Gtk.Align.CENTER,
        css_classes: ['pill'],
    });
}

// ─── Preferences Page ────────────────────────────────────────────────────────

export default class ChromecastPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        // Let the window size follow the natural content height instead of
        // forcing a fixed dialog height that cuts off or wastes space.
        window.set_default_size(620, -1);
        window.set_title(_('Chromecast Sink'));

        // ── Page: General ───────────────────────────────────────────────────
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'audio-speakers-symbolic',
        });
        window.add(page);

        // ── Group: Device ────────────────────────────────────────────────────
        const deviceGroup = new Adw.PreferencesGroup({
            title: _('Device'),
            description: _(
                'Configure which Chromecast device to stream audio to.',
            ),
        });
        page.add(deviceGroup);

        // Device name entry
        const deviceRow = new Adw.EntryRow({
            title: _('Device name'),
        });
        deviceRow.text = settings.get_string('device-name');
        deviceRow.connect('changed', () =>
            settings.set_string('device-name', deviceRow.text));
        settings.connect('changed::device-name', () => {
            if (deviceRow.text !== settings.get_string('device-name'))
                deviceRow.text = settings.get_string('device-name');
        });
        deviceGroup.add(deviceRow);

        const deviceHint = new Adw.ActionRow({
            title: _('Leave empty to auto-discover or show a device picker on first run.'),
            css_classes: ['dim-label'],
        });
        deviceGroup.add(deviceHint);

        // ── Group: Service ───────────────────────────────────────────────────
        const serviceGroup = new Adw.PreferencesGroup({
            title: _('Service management'),
            description: _(
                'How the extension starts and stops chromecast-sink.',
            ),
        });
        page.add(serviceGroup);

        // Use systemd toggle
        const systemdRow = new Adw.SwitchRow({
            title: _('Use systemd user service'),
            subtitle: _(
                'Recommended. Manages chromecast-sink.service via systemctl --user.',
            ),
        });
        systemdRow.set_active(settings.get_boolean('use-systemd'));
        systemdRow.connect('notify::active', () =>
            settings.set_boolean('use-systemd', systemdRow.active));
        serviceGroup.add(systemdRow);

        // Auto-reconnect toggle
        const reconnectRow = new Adw.SwitchRow({
            title: _('Auto-reconnect on failure'),
            subtitle: _(
                'Only effective when Restart=on-failure is set in the systemd unit.',
            ),
        });
        reconnectRow.set_active(settings.get_boolean('auto-reconnect'));
        reconnectRow.connect('notify::active', () =>
            settings.set_boolean('auto-reconnect', reconnectRow.active));
        serviceGroup.add(reconnectRow);

        // Binary path entry
        const detected = detectBinary();
        const binaryRow = new Adw.EntryRow({
            title: _('chromecast-sink binary path'),
        });
        binaryRow.text = settings.get_string('binary-path');
        binaryRow.connect('changed', () =>
            settings.set_string('binary-path', binaryRow.text));
        serviceGroup.add(binaryRow);

        const binaryHint = new Adw.ActionRow({
            title: detected
                ? `${_('Auto-detected')}: ${detected}`
                : _('e.g. /home/user/.local/bin/chromecast-sink'),
            css_classes: ['dim-label'],
        });
        serviceGroup.add(binaryHint);

        // Browse button for binary
        const browseButton = new Gtk.Button({
            icon_name: 'document-open-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: _('Browse for binary…'),
        });
        browseButton.connect('clicked', async () => {
            const dialog = new Gtk.FileDialog({
                title: _('Select chromecast-sink binary'),
                modal: true,
            });
            try {
                const file = await dialog.open(window, null);
                if (file) {
                    binaryRow.text = file.get_path();
                    settings.set_string('binary-path', file.get_path());
                }
            } catch {}
        });
        binaryRow.add_suffix(browseButton);

        // ── Group: Notifications ─────────────────────────────────────────────
        const notifGroup = new Adw.PreferencesGroup({
            title: _('Notifications'),
        });
        page.add(notifGroup);

        const notifRow = new Adw.SwitchRow({
            title: _('Show notifications'),
            subtitle: _('Display a notification when casting starts or stops.'),
        });
        notifRow.set_active(settings.get_boolean('show-notification'));
        notifRow.connect('notify::active', () =>
            settings.set_boolean('show-notification', notifRow.active));
        notifGroup.add(notifRow);

        // ── Page: Setup Guide ────────────────────────────────────────────────
        const setupPage = new Adw.PreferencesPage({
            title: _('Setup'),
            icon_name: 'dialog-information-symbolic',
        });
        window.add(setupPage);

        const setupGroup = new Adw.PreferencesGroup({
            title: _('Systemd'),
            description: _(
                'Run these commands once to install the systemd user service.',
            ),
        });
        setupPage.add(setupGroup);

        // Service file content
        const homedir = GLib.get_home_dir();
        const binary = settings.get_string('binary-path').trim() || detected || `${homedir}/.local/bin/chromecast-sink`;
        const deviceName = settings.get_string('device-name').trim();
        const execStart = deviceName
            ? `${binary} --device "${deviceName}"`
            : binary;

        const serviceContent =
`[Unit]
Description=Chromecast PipeWire Sink
After=pipewire.service pipewire-pulse.service
Wants=pipewire.service pipewire-pulse.service

[Service]
ExecStart=${execStart}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target`;

        const serviceText = new Gtk.TextView({
            editable: false,
            cursor_visible: false,
            hexpand: true,
            vexpand: false,
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            margin_top: 6,
            margin_bottom: 6,
            css_classes: ['monospace'],
        });
        const serviceTextBuffer = serviceText.get_buffer();
        serviceTextBuffer.set_text(serviceContent, -1);

        const serviceRow = new Adw.ActionRow({
            title: _('Create the service file'),
            subtitle: `${_('Save to:')} ~/.config/systemd/user/${SERVICE_NAME}\n\n${_('Run:')} systemctl --user daemon-reload && systemctl --user enable chromecast-sink.service`,
        });

        const copyServiceBtn = createCopyButton(_('Copy'));
        copyServiceBtn.connect('clicked', () => {
            const clipboard = Gdk.Display.get_default()?.get_clipboard();
            if (clipboard) {
                const contentProvider = Gdk.ContentProvider.new_for_value(serviceContent);
                clipboard.set_content(contentProvider);
                copyServiceBtn.set_label(_('Copied!'));
                GLib.timeout_add(GLib.PRIORITY_LOW, 2000, () => {
                    copyServiceBtn.set_label(_('Copy'));
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        serviceRow.add_suffix(copyServiceBtn);
        setupGroup.add(serviceRow);

        const serviceTextFrame = new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            min_content_height: 180,
            margin_top: 6,
            margin_bottom: 12,
        });
        serviceTextFrame.set_child(serviceText);
        setupGroup.add(serviceTextFrame);

        // Step 2: test
        const testGroup = new Adw.PreferencesGroup({
            title: _('Verify installation'),
        });
        setupPage.add(testGroup);

        const checkRow = new Adw.ActionRow({
            title: _('Check service status'),
            subtitle: 'systemctl --user status chromecast-sink.service',
        });
        const copyCheckBtn = createCopyButton(_('Copy'));
        copyCheckBtn.connect('clicked', () => {
            const cmd = 'systemctl --user status chromecast-sink.service';
            const clipboard = Gdk.Display.get_default()?.get_clipboard();
            if (clipboard) {
                clipboard.set_content(Gdk.ContentProvider.new_for_value(cmd));
                copyCheckBtn.set_label(_('Copied!'));
                GLib.timeout_add(GLib.PRIORITY_LOW, 2000, () => {
                    copyCheckBtn.set_label(_('Copy'));
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        checkRow.add_suffix(copyCheckBtn);
        testGroup.add(checkRow);

        const journalRow = new Adw.ActionRow({
            title: _('View logs'),
            subtitle: 'journalctl --user -u chromecast-sink.service -f',
        });
        const copyJournalBtn = createCopyButton(_('Copy'));
        copyJournalBtn.connect('clicked', () => {
            const cmd = 'journalctl --user -u chromecast-sink.service -f';
            const clipboard = Gdk.Display.get_default()?.get_clipboard();
            if (clipboard) {
                clipboard.set_content(Gdk.ContentProvider.new_for_value(cmd));
                copyJournalBtn.set_label(_('Copied!'));
                GLib.timeout_add(GLib.PRIORITY_LOW, 2000, () => {
                    copyJournalBtn.set_label(_('Copy'));
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        journalRow.add_suffix(copyJournalBtn);
        testGroup.add(journalRow);

        const extLogRow = new Adw.ActionRow({
            title: _('View extension logs'),
            subtitle: 'journalctl -f /usr/bin/gnome-shell',
        });
        const copyExtLogBtn = createCopyButton(_('Copy'));
        copyExtLogBtn.connect('clicked', () => {
            const cmd = 'journalctl -f /usr/bin/gnome-shell';
            const clipboard = Gdk.Display.get_default()?.get_clipboard();
            if (clipboard) {
                clipboard.set_content(Gdk.ContentProvider.new_for_value(cmd));
                copyExtLogBtn.set_label(_('Copied!'));
                GLib.timeout_add(GLib.PRIORITY_LOW, 2000, () => {
                    copyExtLogBtn.set_label(_('Copy'));
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        extLogRow.add_suffix(copyExtLogBtn);
        testGroup.add(extLogRow);

    }
}

const SERVICE_NAME = 'chromecast-sink.service';
