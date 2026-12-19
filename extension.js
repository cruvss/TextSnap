import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { captureArea } from './capture.js';
import { preprocessAndOCR } from './ocr.js';
import { scanCodes, extractSafeUrl } from './barcode.js';

const KEYBINDING = 'ocr-shortcut';
const PREVIEW_MAX_OCR = 80;
const PREVIEW_MAX_CODE = 100;

export default class TextSnapExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._isCapturing = false;
        this._cancellable = new Gio.Cancellable();

        Main.wm.addKeybinding(
            KEYBINDING,
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => {
                this._onShortcutActivated().catch(e => {
                    if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    console.error(`[TextSnap] ${e.message}`);
                    Main.notifyError('TextSnap', e.message);
                });
            },
        );
    }

    disable() {
        Main.wm.removeKeybinding(KEYBINDING);
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._isCapturing = false;
        this._settings = null;
    }

    async _onShortcutActivated() {
        if (this._isCapturing) return;
        this._isCapturing = true;

        let imagePath = null;
        try {
            imagePath = await captureArea();
            if (!imagePath || !this._settings) return;

            const barcodeEnabled = this._settings.get_boolean('barcode-enabled');
            const autoOpenUrl    = this._settings.get_boolean('barcode-auto-open-url');
            const lang           = this._settings.get_string('ocr-language');
            const psm            = this._settings.get_int('ocr-psm');
            const preprocess     = this._settings.get_boolean('preprocess-enabled');

            if (barcodeEnabled) {
                const scanResult = await scanCodes(imagePath, this._cancellable);
                if (!this._settings) return;

                if (scanResult.codes.length > 0) {
                    this._handleBarcodeResult(scanResult.codes, autoOpenUrl);
                    return;
                }
            }

            const text = await preprocessAndOCR(imagePath, lang, psm, preprocess, this._cancellable);
            if (!this._settings) return;

            if (!text) {
                const msg = barcodeEnabled
                    ? 'No text or code detected in selected area.'
                    : 'No text detected in selected area.';
                Main.notify('TextSnap', msg);
                return;
            }

            this._copyToClipboard(text);

            const lines   = text.split('\n').length;
            const chars   = text.length;
            const preview = this._truncate(text, PREVIEW_MAX_OCR);
            Main.notify(
                'TextSnap',
                `Copied ${lines} line(s), ${chars} chars:\n${preview}`,
            );
        } finally {
            if (imagePath) {
                this._deleteFile(imagePath);
            }
            this._isCapturing = false;
        }
    }

    _handleBarcodeResult(codes, autoOpenUrl) {
        const payload = codes.map(c => c.data).join('\n');
        this._copyToClipboard(payload);

        const urls = [...new Set(
            codes.filter(c => c.isUrl && c.url).map(c => c.url),
        )];

        let body;
        if (codes.length === 1) {
            const code = codes[0];
            const kind = code.isQr ? 'QR Code' : `Barcode (${code.type})`;
            body = `${kind} copied:\n${this._truncate(code.data, PREVIEW_MAX_CODE)}`;
        } else {
            body = `Copied ${codes.length} codes:\n${this._truncate(payload, PREVIEW_MAX_CODE)}`;
        }

        if (urls.length > 0) {
            this._notifyWithUrlActions('TextSnap', body, urls);
            if (autoOpenUrl) {
                this._openUrl(urls[0]);
            }
        } else {
            Main.notify('TextSnap', body);
        }
    }

    _notifyWithUrlActions(title, body, urls) {
        if (typeof MessageTray.getSystemSource !== 'function') {
            Main.notify(title, body);
            return;
        }

        const source = MessageTray.getSystemSource();
        const notification = new MessageTray.Notification({
            source,
            title,
            body,
            isTransient: true,
        });

        if (urls.length === 1) {
            const targetUrl = urls[0];
            notification.addAction('Open URL', () => {
                this._openUrl(targetUrl);
            });
            notification.connect('activated', () => {
                this._openUrl(targetUrl);
            });
        } else {
            for (const targetUrl of urls.slice(0, 3)) {
                notification.addAction(this._formatUrlActionLabel(targetUrl), () => {
                    this._openUrl(targetUrl);
                });
            }
        }

        source.addNotification(notification);
    }

    _formatUrlActionLabel(url) {
        try {
            const host = GLib.Uri.parse(url, GLib.UriFlags.NONE).get_host();
            if (host) {
                const shortHost = host.length > 24 ? `${host.slice(0, 23)}…` : host;
                return `Open ${shortHost}`;
            }
        } catch (_) { }
        return 'Open URL';
    }

    _openUrl(uri) {
        const safeUri = extractSafeUrl(uri);
        if (!safeUri) {
            console.warn('[TextSnap] Refused to open invalid or non-HTTP(S) URI');
            return;
        }

        try {
            const context = global.create_app_launch_context(0, -1);
            Gio.AppInfo.launch_default_for_uri_async(safeUri, context, null, (_src, res) => {
                try {
                    Gio.AppInfo.launch_default_for_uri_finish(res);
                } catch (e) {
                    console.error(`[TextSnap] Failed to open URL: ${e.message}`);
                    Main.notifyError('TextSnap', `Failed to open URL: ${e.message}`);
                }
            });
        } catch (e) {
            console.error(`[TextSnap] Failed to launch URL: ${e.message}`);
            Main.notifyError('TextSnap', `Failed to open URL: ${e.message}`);
        }
    }

    _copyToClipboard(text) {
        St.Clipboard.get_default().set_text(
            St.ClipboardType.CLIPBOARD,
            text,
        );
    }

    _truncate(text, maxLen) {
        return text.length > maxLen
            ? text.substring(0, maxLen) + '…'
            : text;
    }

    _deleteFile(path) {
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (_) { }
    }
}
