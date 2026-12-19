#!/bin/bash
set -euo pipefail

EXT_UUID="textsnap@cruvss.github.io"
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
EXT_DEST_DIR="$HOME/.local/share/gnome-shell/extensions/$EXT_UUID"

MISSING_PKGS=()
if ! command -v tesseract &>/dev/null; then
    MISSING_PKGS+=(tesseract tesseract-langpack-eng)
fi
if ! command -v zbarimg &>/dev/null; then
    MISSING_PKGS+=(zbar)
fi
if ! command -v glib-compile-schemas &>/dev/null; then
    MISSING_PKGS+=(glib2-devel)
fi

if [ ${#MISSING_PKGS[@]} -gt 0 ]; then
    echo "Installing dependencies: ${MISSING_PKGS[*]}..."
    sudo dnf install -y "${MISSING_PKGS[@]}"
fi

TESSDATA_DIR="$HOME/.local/share/tessdata"
if [ ! -f "$TESSDATA_DIR/eng.traineddata" ]; then
    echo "Downloading tessdata_best English model..."
    mkdir -p "$TESSDATA_DIR"
    TMP_DATA="$(mktemp "$TESSDATA_DIR/eng.traineddata.XXXXXX")"
    if curl -fsSL "https://github.com/tesseract-ocr/tessdata_best/raw/main/eng.traineddata" -o "$TMP_DATA"; then
        mv "$TMP_DATA" "$TESSDATA_DIR/eng.traineddata"
    else
        rm -f "$TMP_DATA"
        echo "Warning: Failed to download tessdata_best; using system tessdata." >&2
    fi
fi

echo "Installing extension to $EXT_DEST_DIR..."
mkdir -p "$EXT_DEST_DIR/schemas"

cp "$REPO_DIR/metadata.json" "$EXT_DEST_DIR/"
cp "$REPO_DIR/extension.js" "$EXT_DEST_DIR/"
cp "$REPO_DIR/capture.js" "$EXT_DEST_DIR/"
cp "$REPO_DIR/ocr.js" "$EXT_DEST_DIR/"
cp "$REPO_DIR/barcode.js" "$EXT_DEST_DIR/"
cp "$REPO_DIR/prefs.js" "$EXT_DEST_DIR/"
cp "$REPO_DIR/schemas/"*.xml "$EXT_DEST_DIR/schemas/"

echo "Compiling schemas..."
glib-compile-schemas "$EXT_DEST_DIR/schemas/"

echo "Enabling extension..."
gnome-extensions enable "$EXT_UUID" 2>/dev/null || true

echo "Done! Please log out and back in to load the extension."
