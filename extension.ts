/**
 * Countdown Timers — extension.ts  (v2)
 *
 * Input formats
 * ─────────────
 *   Duration  :  [D ]HH:MM[:SS]    e.g. "0:25", "1:30:00", "1 2:30:00"
 *   Target    :  @HH:MM[:SS]       e.g. "@14:30", "@08:00:00"
 *
 * Panel popup layout
 * ──────────────────
 *   ┌─ [input field] [label field] [Add] ─────────────────────┐
 *   │  (error line, hidden unless there's a parse error)       │
 *   ├──────────────────────────────────────────────────────────┤
 *   │  HH:MM:SS  LabelName            ⏸️  ✕   ← active timers  │
 *   │  …                                                       │
 *   ├──────────────────────────────────────────────────────────┤
 *   │  SAVED TIMERS                                            │
 *   │  ▶️ Pomodoro (0:25:00)                          ✕         │
 *   │  ▶️ Short break (0:05:00)                       ✕         │
 *   └──────────────────────────────────────────────────────────┘
 */

import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

/* ── Helpers ── */

function nowSec() {
    return Math.floor(Date.now() / 1000);
}

function formatRemaining(totalSeconds: number) {
    totalSeconds = Math.max(0, Math.floor(totalSeconds));
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const hh = String(hours).padStart(2, '0');
    const mm = String(minutes).padStart(2, '0');
    const ss = String(seconds).padStart(2, '0');

    return days > 0
        ? `${days}d ${hh}:${mm}:${ss}`
        : `${hh}:${mm}:${ss}`;
}

function remainingFor(t: { paused: any; remaining: any; finished: any; endEpoch: number; }) {
    if (t.paused) return Math.max(0, t.remaining ?? 0);
    if (t.finished) return 0;

    return Math.max(0, t.endEpoch - nowSec());
}

function parseInput(raw: any) {
    const s = String(raw ?? '').trim();
    const now = nowSec();

    const targetMatch = s.match(/^@(\d{1,2}):(\d{2})(?::(\d{2}))?$/);

    if (targetMatch) {
        const h = parseInt(targetMatch[1], 10);
        const m = parseInt(targetMatch[2], 10);
        const sec = targetMatch[3]
            ? parseInt(targetMatch[3], 10)
            : 0;

        if (h > 23 || m > 59 || sec > 59)
            return { ok: false, error: _('Invalid time — hours 0-23, minutes/seconds 0-59') };

        const gdt = GLib.DateTime.new_now_local();
        let epoch = GLib.DateTime.new_local(
            gdt.get_year(), gdt.get_month(), gdt.get_day_of_month(), h, m, sec,
        ).to_unix();

        if (epoch <= now) epoch += 86400;

        return { ok: true, type: 'target', endEpoch: epoch };
    }

    const durMatch = s.match(/^(?:(\d+)\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/);

    if (durMatch) {
        const days = durMatch[1]
            ? parseInt(durMatch[1], 10)
            : 0;
        const hours = parseInt(durMatch[2], 10);
        const minutes = parseInt(durMatch[3], 10);
        const seconds = durMatch[4]
            ? parseInt(durMatch[4], 10)
            : 0;

        if (minutes > 59 || seconds > 59)
            return { ok: false, error: _('Minutes and seconds must be 0-59') };

        const totalSec = days * 86400 + hours * 3600 + minutes * 60 + seconds;

        if (totalSec <= 0)
            return { ok: false, error: _('Duration must be greater than zero') };
        if (totalSec > 365 * 86400)
            return { ok: false, error: _('Duration too long (max 365 days)') };

        return { ok: true, type: 'duration', endEpoch: now + totalSec, duration: totalSec };
    }

    return {
        ok: false,
        error: _('Unrecognised format.\nDuration:    1 2:30:00  or  0:05\nTarget time: @14:30  or  @08:00:00'),
    };
}

/* ── ActiveTimerRow ── */
const ActiveTimerRow = GObject.registerClass(
    class ActiveTimerRow extends PopupMenu.PopupBaseMenuItem {
        _init(params: any = {}) {
            super._init({ reactive: false });

            const { timerObj, callbacks } = params;

            this._timer = timerObj;
            this._callbacks = callbacks;

            this._timeLabel = new St.Label({
                text: formatRemaining(remainingFor(timerObj)),
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'countdown-time-label',
            });
            this.add_child(this._timeLabel);

            this._nameLabel = null;
            if (timerObj.label) {
                this._nameLabel = new St.Label({
                    text: timerObj.label,
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'countdown-name-label',
                });
                this.add_child(this._nameLabel);
            }

            this.add_child(new St.Widget({ x_expand: true }));

            this._saveBtn = null;
            if (timerObj.sourceInput) {
                this._saveBtn = new St.Button({
                    label: '🔖',
                    style_class: 'countdown-btn countdown-btn-save',
                    y_align: Clutter.ActorAlign.CENTER,
                    accessible_name: _('Save timer'),
                });
                this._saveBtn.connect('clicked', () => callbacks.onSave(timerObj.id));
                this.add_child(this._saveBtn);
            }

            this._pauseBtn = new St.Button({
                style_class: 'countdown-btn',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._pauseBtn.connect('clicked', () => {
                if (this._timer.finished) callbacks.onRestart(this._timer.id);
                else if (this._timer.paused) callbacks.onPlay(this._timer.id);
                else callbacks.onPause(this._timer.id);
            });
            this.add_child(this._pauseBtn);

            const delBtn = new St.Button({
                label: '✕',
                style_class: 'countdown-btn countdown-btn-delete',
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: _('Delete timer'),
            });

            delBtn.connect('clicked', () => callbacks.onDelete(this._timer.id));
            this.add_child(delBtn);

            this.tick();
        }

        update(timerObj: { label: any; }) {
            // Handle label added/removed externally without recreating row
            if ((this._timer.label ?? null) !== (timerObj.label ?? null)) {
                if (this._nameLabel) {
                    this._nameLabel.destroy();
                    this._nameLabel = null;
                }
                // Rebuild is rare here, let parent sync handle it via recreate flag
                // For simplicity, just update text if label still exists
            }

            this._timer = timerObj;
            this.tick();
        }

        tick() {
            const t = this._timer;

            if (t.finished) {
                this._timeLabel.set_text(_('Finished!'));
                this._pauseBtn.set_label('↻');
                this._pauseBtn.set_accessible_name(_('Restart timer'));
            } else {
                this._timeLabel.set_text(formatRemaining(remainingFor(t)));
                this._pauseBtn.set_label(t.paused
                    ? '▶'
                    : '⏸');
                this._pauseBtn.set_accessible_name(t.paused
                    ? _('Resume timer')
                    : _('Pause timer'));
            }

            if (this._nameLabel && t.label)
                this._nameLabel.set_text(t.label);
        }
    });

/* ── SavedTimerRow ── */
const SavedTimerRow = GObject.registerClass(
    class SavedTimerRow extends PopupMenu.PopupBaseMenuItem {
        _init(preset: number, callbacks: string | undefined) {
            super._init({ reactive: true });
            this._preset = preset;

            this.add_child(new St.Label({
                text: '▶',
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'countdown-saved-play-icon',
            }));

            const nameBox = new St.BoxLayout({ orientation: Clutter.orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER, x_expand: true });

            nameBox.add_child(new St.Label({ text: preset.label, style_class: 'countdown-saved-label' }));

            const hintBox = new St.BoxLayout({ orientation: Clutter.orientation.HORIZONTAL });

            hintBox.add_child(new St.Label({ text: preset.input, style_class: 'countdown-saved-hint' }));
            const isTarget = preset.type === 'target';

            hintBox.add_child(new St.Label({
                text: '  ' + (isTarget
                    ? _('→ next occurrence')
                    : _('→ fixed duration')),
                style_class: isTarget
                    ? 'countdown-saved-badge countdown-saved-badge-target'
                    : 'countdown-saved-badge countdown-saved-badge-duration',
            }));
            nameBox.add_child(hintBox);
            this.add_child(nameBox);
            this.add_child(new St.Widget({ x_expand: true }));

            const delBtn = new St.Button({
                label: '✕',
                style_class: 'countdown-btn countdown-btn-delete',
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: _('Delete saved timer'),
            });

            // Critical: stop propagation so row activate does NOT fire on delete.
            // St.Button clicked is too late; intercept button-press.
            delBtn.connect('button-press-event', () => Clutter.EVENT_STOP);
            delBtn.connect('clicked', () => {
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    callbacks.onDelete(preset.id);

                    return GLib.SOURCE_REMOVE;
                });
            });
            this.add_child(delBtn);

            this.connect('activate', () => callbacks.onLaunch(preset));
        }
    });

/* ── CountdownIndicator ── */
const CountdownIndicator = GObject.registerClass(
    class CountdownIndicator extends PanelMenu.Button {
        _init(extension: number) {
            super._init(0.0, _('Countdown Timers'));
            this._ext = extension;

            this._panelBox = new St.BoxLayout({
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'countdown-panel-box',
            });
            this.add_child(this._panelBox);
            this._panelLabels = [];
            this._panelDividers = [];

            // Input row
            this._inputItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
            this._entry = new St.Entry({
                hint_text: _('e.g. 0:25 or @14:30'),
                can_focus: true, x_expand: true, style_class: 'countdown-entry',
            });
            this._entry.clutter_text.connect('activate', () => this._onAddTimer());
            this._inputItem.add_child(this._entry);

            this._nameEntry = new St.Entry({
                hint_text: _('Label (optional)'),
                can_focus: true, style_class: 'countdown-entry countdown-entry-name',
            });
            this._nameEntry.clutter_text.connect('activate', () => this._onAddTimer());
            this._inputItem.add_child(this._nameEntry);

            const addBtn = new St.Button({
                label: _('Add'), style_class: 'countdown-btn countdown-btn-add',
                y_align: Clutter.ActorAlign.CENTER,
            });

            addBtn.connect('clicked', () => this._onAddTimer());
            this._inputItem.add_child(addBtn);
            this.menu.addMenuItem(this._inputItem);

            // Error
            this._errorItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
            this._errorLabel = new St.Label({ text: '', style_class: 'countdown-error-label' });
            this._errorItem.add_child(this._errorLabel);
            this._errorItem.hide();
            this.menu.addMenuItem(this._errorItem);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            // Active
            this._activeSection = new PopupMenu.PopupMenuSection();
            this.menu.addMenuItem(this._activeSection);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            // Saved
            this._savedHeader = new PopupMenu.PopupBaseMenuItem({ reactive: false });
            this._savedHeader.add_child(new St.Label({
                text: _('SAVED TIMERS'), style_class: 'countdown-section-header',
            }));
            this._savedSection = new PopupMenu.PopupMenuSection();
            this.menu.addMenuItem(this._savedHeader);
            this.menu.addMenuItem(this._savedSection);

            this._showAllSignal = extension.settings.connect(
                'changed::show-all-in-panel',
                () => this._updatePanelDisplay(extension.getTimers()),
            );
            this._timersSignal = extension.settings.connect(
                'changed::timers-json', () => this._syncActiveRows(),
            );
            this._savedSignal = extension.settings.connect(
                'changed::saved-timers-json', () => this._rebuildSavedRows(),
            );

            this._activeRows = new Map();
            this._syncActiveRows();
            this._rebuildSavedRows();

            this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this._tick();

                return GLib.SOURCE_CONTINUE;
            });

            this.menu.connect('open-state-changed', (menu: any, open: any) => {
                if (open) {
                    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._entry.grab_key_focus();

                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
        }

        _getLabel(index: number, isDivider: boolean) {
            const pool = isDivider
                ? this._panelDividers
                : this._panelLabels;

            if (!pool[index]) {
                const label = new St.Label({
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: isDivider
                        ? 'countdown-panel-divider'
                        : 'countdown-panel-label',
                });

                pool[index] = label;
                this._panelBox.add_child(label);
            }

            return pool[index];
        }

        _updatePanelDisplay(timers: any[]) {
            const running = timers.filter((t: { paused: any; finished: any; }) => !t.paused && !t.finished);
            const showAll = this._ext.settings.get_boolean('show-all-in-panel');

            for (const l of this._panelLabels) l.hide();
            for (const d of this._panelDividers) d.hide();

            if (running.length === 0) {
                const idle = this._getLabel(0, false);

                idle.set_text('⏱');
                idle.show();

                return;
            }

            const sorted = [...running].sort((a, b) => a.endEpoch - b.endEpoch);
            const subset = showAll
                ? sorted
                : [sorted[0]];

            subset.forEach((t, i) => {
                if (i > 0) {
                    const div = this._getLabel(i - 1, true);

                    div.set_text(' · ');
                    div.show();
                }

                const label = this._getLabel(i, false);

                label.set_text((showAll && t.label)
                    ? `${t.label}: ${formatRemaining(remainingFor(t))}`
                    : formatRemaining(remainingFor(t)));
                label.show();
            });
        }

        _syncActiveRows() {
            const timers = this._ext.getTimers();
            const sorted = [...timers].sort((a, b) => {
                const rank = (t: { finished: any; paused: any; }) => t.finished
                    ? 2
                    : t.paused
                        ? 1
                        : 0;

                if (rank(a) !== rank(b)) return rank(a) - rank(b);

                return remainingFor(a) - remainingFor(b);
            });

            for (const [id, row] of this._activeRows) {
                if (!timers.some((t: { id: any; }) => t.id === id)) {
                    row.destroy();
                    this._activeRows.delete(id);
                }
            }

            this._activeSection.removeAll();

            if (sorted.length === 0) {
                this._activeSection.addMenuItem(
                    new PopupMenu.PopupMenuItem(_('No active timers'), { reactive: false }),
                );

                return;
            }

            for (const t of sorted) {
                let row = this._activeRows.get(t.id);

                if (!row) {
                    row = new ActiveTimerRow({
                        timerObj: t,
                        callbacks: {
                            onPause: (id: any) => this._ext.pauseTimer(id),
                            onPlay: (id: any) => this._ext.playTimer(id),
                            onRestart: (id: any) => this._ext.restartTimer(id),
                            onDelete: (id: any) => this._ext.deleteTimer(id),
                            onSave: (id: any) => this._ext.saveTimerById(id),
                        },
                    });
                    this._activeRows.set(t.id, row);
                } else {
                    row.update(t);
                }

                this._activeSection.addMenuItem(row);
            }
        }

        _rebuildSavedRows() {
            this._savedSection.removeAll();
            const presets = this._ext.getSavedTimers();

            if (presets.length === 0) {
                const hint = new PopupMenu.PopupBaseMenuItem({ reactive: false });

                hint.add_child(new St.Label({
                    text: _('No saved timers yet — start a timer and tap 🔖 to save it'),
                    style_class: 'countdown-saved-empty',
                }));
                this._savedSection.addMenuItem(hint);

                return;
            }

            for (const preset of presets) {
                const row = new SavedTimerRow(preset, {
                    onLaunch: (p: any) => this._ext.launchSavedTimer(p),
                    onDelete: (id: any) => this._ext.deleteSavedTimer(id),
                });

                this._savedSection.addMenuItem(row);
            }
        }

        _tick() {
            this._ext.checkFinished();
            const timers = this._ext.getTimers();

            for (const [id, row] of this._activeRows) {
                const t = timers.find((x: { id: any; }) => x.id === id);

                if (t) row.update(t);
            }

            this._updatePanelDisplay(timers);
        }

        _onAddTimer() {
            const raw = this._entry.get_text().trim();
            const label = this._nameEntry.get_text().trim().slice(0, 80) || null;
            const result = parseInput(raw);

            if (!result.ok) {
                this._errorLabel.set_text(result.error);
                this._errorItem.show();

                return;
            }

            this._errorItem.hide();
            this._entry.set_text('');
            this._nameEntry.set_text('');
            this._ext.addTimer(result.endEpoch, label, raw, result.type, result.duration);
        }

        destroy() {
            if (this._tickId) GLib.source_remove(this._tickId);
            this._tickId = null;
            for (const sig of [this._showAllSignal, this._timersSignal, this._savedSignal])
                if (sig) this._ext.settings.disconnect(sig);

            this._showAllSignal = this._timersSignal = this._savedSignal = null;
            super.destroy();
        }
    });

/* ── Main Extension class ── */
export default class CountdownTimersExtension extends Extension {
    enable() {
        this.settings = this.getSettings('org.gnome.shell.extensions.countdown-timers');
        this._indicator = new CountdownIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._notificationSource = null;
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
        this._notificationSource = null;
        this.settings = null;
    }

    getTimers() {
        const raw = this.settings?.get_string('timers-json');

        if (!raw) return [];
        try {
            const p = JSON.parse(raw);

            return Array.isArray(p)
                ? p
                : [];
        } catch { return []; }
    }

    _saveTimers(timers: any[]) {
        this.settings.set_string('timers-json', JSON.stringify(timers));
    }

    addTimer(endEpoch: number | undefined, label: any, sourceInput = null, sourceType = null, duration = null) {
        const now = nowSec();
        const timers = this.getTimers();
        const computedDuration = duration ?? Math.max(0, endEpoch - now);

        timers.push({
            id: GLib.uuid_string_random(),
            label: label || null,
            sourceInput: sourceInput || null,
            sourceType: sourceType || null,
            endEpoch,
            paused: false,
            remaining: computedDuration,
            finished: false,
            duration: computedDuration,
        });
        this._saveTimers(timers);
    }

    pauseTimer(id: any) {
        const timers = this.getTimers();
        const t = timers.find(x => x.id === id);

        if (t && !t.paused && !t.finished) {
            t.remaining = Math.max(0, t.endEpoch - nowSec());
            t.paused = true;
            this._saveTimers(timers);
        }
    }

    playTimer(id: any) {
        const timers = this.getTimers();
        const t = timers.find(x => x.id === id);

        if (t && t.paused) {
            t.endEpoch = nowSec() + t.remaining;
            t.paused = false;
            this._saveTimers(timers);
        }
    }

    deleteTimer(id: any) {
        this._saveTimers(this.getTimers().filter(x => x.id !== id));
    }

    restartTimer(id: any) {
        const timers = this.getTimers();
        const t = timers.find(x => x.id === id);

        if (!t || !t.finished)
            return;

        // Prefer re-parsing source — this correctly handles @target timers
        if (t.sourceInput) {
            const parsed = parseInput(t.sourceInput);

            if (parsed.ok) {
                t.endEpoch = parsed.endEpoch;
                t.remaining = Math.max(0, parsed.endEpoch - nowSec());
                t.duration = t.remaining;
                t.sourceType = parsed.type;
                t.finished = false;
                t.paused = false;
                this._saveTimers(timers);

                return;
            }
        }

        // Fallback: fixed duration restart
        const now = nowSec();
        const duration = Number.isFinite(t.duration)
            ? t.duration
            : Math.max(0, t.endEpoch - now);

        t.finished = false;
        t.paused = false;
        t.remaining = duration;
        t.endEpoch = now + duration;
        this._saveTimers(timers);
    }

    checkFinished() {
        const timers = this.getTimers();
        const now = nowSec();
        let changed = false;
        const finishedNow = [];

        for (const t of timers) {
            if (!t.finished && !t.paused && t.endEpoch <= now) {
                t.finished = true;
                t.remaining = 0;
                changed = true;
                finishedNow.push(t);
            }
        }

        if (changed) {
            this._saveTimers(timers);
            for (const t of finishedNow) {
                this._playAlarm();
                this._showNotification(t.label);
            }
        }
    }

    /* ── Saved presets ── */
    getSavedTimers() {
        const raw = this.settings?.get_string('saved-timers-json');

        if (!raw) return [];
        try {
            const p = JSON.parse(raw);

            return Array.isArray(p)
                ? p.filter(x => x && x.id && x.input && x.label)
                : [];
        } catch { return []; }
    }

    _saveSavedTimers(presets: any[]) {
        this.settings.set_string('saved-timers-json', JSON.stringify(presets));
    }

    saveTimerById(id: any) {
        const t = this.getTimers().find(x => x.id === id);

        if (!t || !t.sourceInput)
            return;
        const presets = this.getSavedTimers();
        const label = t.label || t.sourceInput;

        if (presets.some(p => p.input === t.sourceInput && p.label === label))
            return;
        presets.push({
            id: GLib.uuid_string_random(),
            label,
            input: t.sourceInput,
            type: t.sourceType || 'duration',
        });
        this._saveSavedTimers(presets);
    }

    addSavedTimer(label: string, input: string) {
        const result = parseInput(input);

        if (!result.ok) return false;
        const presets = this.getSavedTimers();

        if (presets.some(p => p.input === input.trim() && p.label === label))
            return false;
        presets.push({
            id: GLib.uuid_string_random(),
            label: label?.trim().slice(0, 80) || input.trim(),
            input: input.trim(),
            type: result.type,
        });
        this._saveSavedTimers(presets);

        return true;
    }

    launchSavedTimer(preset: { input: null | undefined; label: any; }) {
        const result = parseInput(preset.input);

        if (!result.ok) {
            console.warn(`CountdownTimers: saved preset "${preset.label}" has invalid input: ${preset.input}`);

            return;
        }

        this.addTimer(result.endEpoch, preset.label, preset.input, result.type, result.duration);
    }

    deleteSavedTimer(id: any) {
        this._saveSavedTimers(this.getSavedTimers().filter(x => x.id !== id));
    }

    /* ── Alarm ── */
    _spawnAsync(argv: any[]) {
        try {
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.SEARCH_PATH | Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);

            proc.wait_async(null, () => { try { proc.wait_finish(null); } catch { console.warn(''); } });

            return true;
        } catch { return false; }
    }

    _playAlarm() {
        try {
            const customPath = this.settings.get_string('alarm-sound-path').trim();

            if (customPath) {
                if (this._spawnAsync(['paplay', customPath]))
                    return;
                if (this._spawnAsync(['aplay', customPath]))
                    return;
                console.warn('CountdownTimers: could not play custom sound, falling back to default');
            }

            for (const cmd of [
                ['canberra-gtk-play', '-i', 'complete'],
                ['paplay', '/usr/share/sounds/freedesktop/stereo/complete.oga'],
                ['paplay', '/usr/share/sounds/freedesktop/stereo/bell.oga'],
            ]) {
                if (this._spawnAsync(cmd))
                    return;
            }

        } catch (e) {
            console.error('CountdownTimers: alarm failed:', e);
        }
    }

    /* ── Notification ── */
    _showNotification(label: any) {
        try {
            if (!this._notificationSource) {
                this._notificationSource = new MessageTray.Source({
                    title: _('Countdown Timers'),
                    iconName: 'alarm-symbolic',
                });
                Main.messageTray.add(this._notificationSource);
            }

            const notification = new MessageTray.Notification({
                source: this._notificationSource,
                title: _('Timer finished!'),
                body: label
                    ? `"${label}" has expired.`
                    : _('Your countdown has reached zero.'),
                urgency: MessageTray.Urgency.HIGH,
            });

            this._notificationSource.addNotification(notification);
        } catch (e) {
            console.warn('CountdownTimers: notification failed:', e);
        }
    }
}
