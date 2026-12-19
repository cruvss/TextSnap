import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';

try {
    Gio._promisify(
        Gio.Subprocess.prototype,
        'communicate_utf8_async',
        'communicate_utf8_finish',
    );
} catch (_) { }

const XML_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
};

const PYTHON_DECODER_SCRIPT = `
import json, sys
path = sys.argv[1]
try:
    import zxingcpp
    from PIL import Image
    with Image.open(path) as img:
        results = zxingcpp.read_barcodes(img)
    print(json.dumps({
        "decoder": "python3-zxing",
        "codes": [
            {"type": str(r.format).replace("BarcodeFormat.", ""), "data": r.text}
            for r in results if getattr(r, "valid", True) and r.text
        ],
    }))
    sys.exit(0)
except ImportError:
    pass
try:
    from pyzbar.pyzbar import decode
    from PIL import Image
    with Image.open(path) as img:
        results = decode(img)
    print(json.dumps({
        "decoder": "python3-pyzbar",
        "codes": [
            {"type": str(r.type), "data": r.data.decode("utf-8", errors="replace")}
            for r in results if r.data
        ],
    }))
    sys.exit(0)
except ImportError:
    pass
print(json.dumps({"decoder": None, "codes": []}))
`.trim();

let _pythonFallbackUnavailable = false;

function isCancelledError(err) {
    return Boolean(
        err &&
        typeof err.matches === 'function' &&
        err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)
    );
}

function throwIfCancelled(cancellable) {
    if (cancellable && cancellable.is_cancelled()) {
        cancellable.set_error_if_cancelled();
    }
}

function decodeXmlEntities(str) {
    return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity) => {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const cp = Number.parseInt(entity.slice(2), 16);
            return (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF)
                ? String.fromCodePoint(cp)
                : match;
        }
        if (entity.startsWith('#')) {
            const cp = Number.parseInt(entity.slice(1), 10);
            return (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF)
                ? String.fromCodePoint(cp)
                : match;
        }
        return XML_ENTITIES[entity] ?? match;
    });
}

/**
 * Parse `zbarimg --xml` output into `{ type, data }` entries.
 *
 * @param {string} xml Raw XML stdout from `zbarimg --xml`.
 * @returns {Array<{type: string, data: string}>}
 */
export function parseZbarXml(xml) {
    if (!xml) return [];

    const results = [];
    const symbolRe = /<symbol\b([^>]*)>([\s\S]*?)<\/symbol>/gi;
    let symMatch;

    while ((symMatch = symbolRe.exec(xml)) !== null) {
        const symAttrs = symMatch[1];
        const symBody = symMatch[2];

        const typeMatch = /\btype\s*=\s*(['"])(.*?)\1/i.exec(symAttrs);
        const type = typeMatch ? decodeXmlEntities(typeMatch[2]).trim() : 'UNKNOWN';

        const dataMatch = /<data\b([^>]*)>([\s\S]*?)<\/data>/i.exec(symBody);
        if (!dataMatch) continue;

        const dataAttrs = dataMatch[1];
        const rawInner = dataMatch[2];
        const isBase64 = /\bformat\s*=\s*(['"])base64\1/i.test(dataAttrs);

        let data = '';
        if (isBase64) {
            const b64 = rawInner.replace(/\s+/g, '');
            if (!b64) continue;
            const bytes = GLib.base64_decode(b64);
            data = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        } else if (rawInner.includes('<![CDATA[')) {
            const parts = [];
            const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
            let cdataMatch;
            while ((cdataMatch = cdataRe.exec(rawInner)) !== null) {
                parts.push(cdataMatch[1]);
            }
            data = parts.join('');
        } else {
            data = decodeXmlEntities(rawInner);
        }

        if (data.length > 0) {
            results.push({ type, data });
        }
    }

    return results;
}

/**
 * Validate and normalize an HTTP/HTTPS URL payload.
 * Rejects non-HTTP(S) schemes (e.g. javascript:, file:, data:), control chars,
 * embedded whitespace, and empty hosts.
 *
 * @param {string} text Candidate string.
 * @returns {string|null} Normalized safe URL or null.
 */
export function extractSafeUrl(text) {
    if (typeof text !== 'string') return null;

    const trimmed = text.trim();
    if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
        return null;
    }

    try {
        const uri = GLib.Uri.parse(trimmed, GLib.UriFlags.NONE);
        const scheme = (uri.get_scheme() || '').toLowerCase();
        if (scheme !== 'http' && scheme !== 'https') {
            return null;
        }

        const host = uri.get_host();
        if (!host || host.length === 0) {
            return null;
        }

        return uri.to_string();
    } catch (_) {
        return null;
    }
}

function isQrType(type) {
    return /^(qr[-_ ]?code|sq[-_ ]?code|micro[-_ ]?qr[-_ ]?code|rmqr[-_ ]?code)$/i.test(
        (type || '').trim()
    );
}

function normalizeResults(rawCodes) {
    const seen = new Set();
    const out = [];

    for (const item of rawCodes) {
        if (!item || typeof item.data !== 'string' || item.data.length === 0) continue;
        const type = item.type || 'UNKNOWN';
        const key = `${type}\0${item.data}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const url = extractSafeUrl(item.data);
        out.push({
            type,
            isQr: isQrType(type),
            data: item.data,
            url,
            isUrl: url !== null,
        });
    }

    return out;
}

/**
 * Prepare a retry PNG with white quiet-zone padding, optional 2x nearest-neighbor
 * upscaling for small crops, and automatic dark-mode inversion.
 */
function prepareRetryImage(inputPath, outputPath) {
    const src = GdkPixbuf.Pixbuf.new_from_file(inputPath);
    const w = src.get_width();
    const h = src.get_height();
    const scale = (w < 400 || h < 400) ? 2 : 1;
    const sw = w * scale;
    const sh = h * scale;
    const pad = 32;

    const inner = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, sw, sh);
    inner.fill(0xffffffff);
    src.composite(
        inner,
        0, 0, sw, sh,
        0, 0, scale, scale,
        GdkPixbuf.InterpType.NEAREST,
        255,
    );

    const rowstride = inner.get_rowstride();
    const nChan = inner.get_n_channels();
    const pixels = inner.get_pixels();

    let totalLum = 0;
    const totalPx = sw * sh;
    for (let y = 0; y < sh; y++) {
        const row = y * rowstride;
        for (let x = 0; x < sw; x++) {
            const off = row + x * nChan;
            totalLum += 0.299 * pixels[off] +
                        0.587 * pixels[off + 1] +
                        0.114 * pixels[off + 2];
        }
    }

    let finalInner = inner;
    if (totalPx > 0 && (totalLum / totalPx) < 128) {
        const inverted = new Uint8Array(pixels);
        for (let y = 0; y < sh; y++) {
            const row = y * rowstride;
            for (let x = 0; x < sw; x++) {
                const off = row + x * nChan;
                inverted[off] = 255 - inverted[off];
                inverted[off + 1] = 255 - inverted[off + 1];
                inverted[off + 2] = 255 - inverted[off + 2];
            }
        }
        finalInner = GdkPixbuf.Pixbuf.new_from_bytes(
            new GLib.Bytes(inverted),
            GdkPixbuf.Colorspace.RGB,
            false,
            8,
            sw,
            sh,
            rowstride,
        );
    }

    const padded = GdkPixbuf.Pixbuf.new(
        GdkPixbuf.Colorspace.RGB,
        false,
        8,
        sw + pad * 2,
        sh + pad * 2,
    );
    padded.fill(0xffffffff);
    finalInner.copy_area(0, 0, sw, sh, padded, pad, pad);
    padded.savev(outputPath, 'png', [], []);
}

async function runZbarImg(zbarPath, imagePath, cancellable) {
    const proc = Gio.Subprocess.new(
        [zbarPath, '--quiet', '--xml', imagePath],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    );

    const [stdout, stderr] = await proc.communicate_utf8_async(null, cancellable);
    if (proc.get_successful()) {
        return parseZbarXml(stdout || '');
    }

    if (proc.get_if_exited() && proc.get_exit_status() === 4) {
        return [];
    }

    const status = proc.get_if_exited() ? proc.get_exit_status() : `signal ${proc.get_term_sig()}`;
    throw new Error(`zbarimg exited ${status}: ${(stderr || '').trim()}`);
}

function findPythonBinary() {
    if (GLib.file_test('/usr/bin/python3', GLib.FileTest.IS_EXECUTABLE)) {
        return '/usr/bin/python3';
    }
    return GLib.find_program_in_path('python3');
}

async function runPythonFallback(imagePath, cancellable) {
    if (_pythonFallbackUnavailable) {
        return { available: false, decoder: null, codes: [] };
    }

    const pythonPath = findPythonBinary();
    if (!pythonPath) {
        _pythonFallbackUnavailable = true;
        return { available: false, decoder: null, codes: [] };
    }

    const proc = Gio.Subprocess.new(
        [pythonPath, '-c', PYTHON_DECODER_SCRIPT, imagePath],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    );

    const [stdout, stderr] = await proc.communicate_utf8_async(null, cancellable);
    if (!proc.get_successful()) {
        throw new Error(`python3 barcode helper exited ${proc.get_exit_status()}: ${(stderr || '').trim()}`);
    }

    const parsed = JSON.parse((stdout || '').trim() || '{}');
    if (!parsed.decoder) {
        _pythonFallbackUnavailable = true;
        return { available: false, decoder: null, codes: [] };
    }

    return {
        available: true,
        decoder: parsed.decoder,
        codes: normalizeResults(parsed.codes || []),
    };
}

/**
 * Synchronously check whether a primary CLI decoder (`zbarimg`) is available in PATH.
 *
 * @returns {boolean}
 */
export function isDecoderAvailable() {
    return GLib.find_program_in_path('zbarimg') !== null;
}

async function retryPreprocessed(imagePath, cancellable, scanFn) {
    throwIfCancelled(cancellable);
    const tmpFile = GLib.build_filenamev([
        GLib.get_user_runtime_dir(),
        `textsnap-qr-${GLib.get_monotonic_time()}.png`,
    ]);
    try {
        prepareRetryImage(imagePath, tmpFile);
        return await scanFn(tmpFile);
    } catch (retryErr) {
        if (isCancelledError(retryErr)) throw retryErr;
        console.warn(`[TextSnap] Barcode retry failed: ${retryErr.message}`);
        return [];
    } finally {
        try {
            Gio.File.new_for_path(tmpFile).delete(null);
        } catch (_) { }
    }
}

/**
 * Detect and decode QR codes and 1D barcodes from a PNG image.
 * Never throws when decoder binaries are missing so OCR fallback continues cleanly.
 *
 * @param {string} imagePath Path to PNG image.
 * @param {Gio.Cancellable|null} [cancellable=null] Optional cancellable.
 * @returns {Promise<{
 *   available: boolean,
 *   decoder: string|null,
 *   codes: Array<{type: string, isQr: boolean, data: string, url: string|null, isUrl: boolean}>
 * }>}
 */
export async function scanCodes(imagePath, cancellable = null) {
    throwIfCancelled(cancellable);

    if (!imagePath || !GLib.file_test(imagePath, GLib.FileTest.EXISTS)) {
        return { available: isDecoderAvailable(), decoder: null, codes: [] };
    }

    const zbarPath = GLib.find_program_in_path('zbarimg');
    if (zbarPath) {
        try {
            let rawCodes = await runZbarImg(zbarPath, imagePath, cancellable);
            if (rawCodes.length === 0) {
                rawCodes = await retryPreprocessed(
                    imagePath,
                    cancellable,
                    path => runZbarImg(zbarPath, path, cancellable),
                );
            }
            return {
                available: true,
                decoder: 'zbarimg',
                codes: normalizeResults(rawCodes),
            };
        } catch (err) {
            if (isCancelledError(err)) throw err;
            console.warn(`[TextSnap] zbarimg failed: ${err.message}`);
            return { available: true, decoder: 'zbarimg', codes: [] };
        }
    }

    try {
        const firstPy = await runPythonFallback(imagePath, cancellable);
        if (!firstPy.available || firstPy.codes.length > 0) {
            return firstPy;
        }

        let decoder = firstPy.decoder;
        const retryCodes = await retryPreprocessed(imagePath, cancellable, async path => {
            const res = await runPythonFallback(path, cancellable);
            if (res.decoder) decoder = res.decoder;
            return res.codes;
        });
        return {
            available: true,
            decoder,
            codes: retryCodes,
        };
    } catch (err) {
        if (isCancelledError(err)) throw err;
        console.warn(`[TextSnap] Barcode fallback failed: ${err.message}`);
        return { available: false, decoder: null, codes: [] };
    }
}
