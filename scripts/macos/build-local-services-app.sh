#!/bin/bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
    echo "此 App 只支持 macOS。" >&2
    exit 1
fi

TASKCENTER_ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
PCA_ROOT="${PCA_PROJECT_ROOT:-$(dirname "$TASKCENTER_ROOT")/ProjectContextAgent}"
APP_PATH="${LOCAL_SERVICES_APP_PATH:-$HOME/Applications/LocalApp.app}"
SOURCE_DIR="$TASKCENTER_ROOT/scripts/macos"
if [[ ! -x "$PCA_ROOT/scripts/mac-node.sh" || ! -f "$PCA_ROOT/scripts/pca-core.mjs" ]]; then
    echo "未找到 PCA 运维入口，请通过 PCA_PROJECT_ROOT 指定安装目录。" >&2
    exit 1
fi
PCA_ROOT="$(cd "$PCA_ROOT" && pwd -P)"
DESTINATION="$(dirname "$APP_PATH")"
mkdir -p "$DESTINATION"
STAGING="$(mktemp -d "$DESTINATION/.local-services.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT
APP="$STAGING/LocalApp.app"
ICONSET="$STAGING/LocalApp.iconset"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$ICONSET"

for size in 16 32 128 256 512; do
    double_size=$((size * 2))
    /usr/bin/sips -z "$size" "$size" "$SOURCE_DIR/localapp-icon.png" \
        --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
    /usr/bin/sips -z "$double_size" "$double_size" "$SOURCE_DIR/localapp-icon.png" \
        --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
/usr/bin/iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/LocalApp.icns"

/usr/bin/swiftc -target "$(uname -m)-apple-macosx13.0" -swift-version 5 -O \
    "$SOURCE_DIR/LocalServices.swift" "$SOURCE_DIR/LocalServicesApp.swift" \
    -o "$APP/Contents/MacOS/LocalServices"
PLIST="$APP/Contents/Info.plist"
/usr/bin/plutil -create xml1 "$PLIST"
/usr/bin/plutil -insert CFBundleIdentifier -string com.taskcenter.local-services "$PLIST"
/usr/bin/plutil -insert CFBundleExecutable -string LocalServices "$PLIST"
/usr/bin/plutil -insert CFBundleName -string LocalApp "$PLIST"
/usr/bin/plutil -insert CFBundleDisplayName -string LocalApp "$PLIST"
/usr/bin/plutil -insert CFBundleIconFile -string LocalApp.icns "$PLIST"
/usr/bin/plutil -insert CFBundlePackageType -string APPL "$PLIST"
/usr/bin/plutil -insert CFBundleVersion -string 2 "$PLIST"
/usr/bin/plutil -insert LSMinimumSystemVersion -string 13.0 "$PLIST"
/usr/bin/plutil -insert LSUIElement -bool YES "$PLIST"
/usr/bin/plutil -insert NSDocumentsFolderUsageDescription -string "读取项目目录并运行本机服务的启动命令。" "$PLIST"
/usr/bin/plutil -insert TaskCenterProjectRoot -string "$TASKCENTER_ROOT" "$PLIST"
/usr/bin/plutil -insert PCAProjectRoot -string "$PCA_ROOT" "$PLIST"
/usr/bin/codesign --force --sign - "$APP"
/usr/bin/codesign --verify --strict "$APP"

if [[ -e "$APP_PATH" || -L "$APP_PATH" ]]; then
    echo "安装位置已存在，请先退出 App，并保留旧版后再安装：$APP_PATH" >&2
    exit 1
fi
mv -n "$APP" "$APP_PATH"
if [[ -e "$APP" ]]; then
    echo "安装位置被占用：$APP_PATH" >&2
    exit 1
fi
echo "已安装：$APP_PATH"
