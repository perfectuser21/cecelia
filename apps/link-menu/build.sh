#!/bin/bash
set -euo pipefail

if [[ $# != 2 || ! -f "$1" || "$2" != /* ]]; then
    echo "用法：bash build.sh Peers.json 输出目录绝对路径" >&2
    exit 1
fi

peers=$1
out=$2
src=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$out"
for name in LinkMenu.app LinkMenu.zip; do
    if [[ -e "$out/$name" || -L "$out/$name" ]]; then
        echo "已有 $out/$name，请换一个输出目录。" >&2
        exit 1
    fi
done

stage=$(mktemp -d "$out/.build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/LinkMenu.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$peers" "$app/Contents/Resources/Peers.json"

xcrun --sdk macosx swift "$src/Icon.swift" "$stage/Orbit.iconset"
iconutil -c icns "$stage/Orbit.iconset" -o "$app/Contents/Resources/Orbit.icns"

cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>CFBundleIdentifier</key><string>com.zenithjoy.LinkMenu</string>
    <key>CFBundleExecutable</key><string>LinkMenu</string>
    <key>CFBundleName</key><string>Orbit</string>
    <key>CFBundleDisplayName</key><string>Orbit</string>
    <key>CFBundleIconFile</key><string>Orbit.icns</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>1.3.0</string>
    <key>CFBundleVersion</key><string>7</string>
    <key>LSMinimumSystemVersion</key><string>13.0</string>
    <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST

for arch in arm64 x86_64; do
    xcrun --sdk macosx swiftc -O -swift-version 5 -parse-as-library \
        -target "$arch-apple-macosx13.0" "$src/Menu.swift" "$src/Probe.swift" "$src/Tunnel.swift" \
        -o "$stage/$arch"
done
xcrun lipo -create "$stage/arm64" "$stage/x86_64" -output "$app/Contents/MacOS/LinkMenu"
codesign --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
ditto -c -k --keepParent "$app" "$stage/LinkMenu.zip"
mv "$app" "$stage/LinkMenu.zip" "$out/"
printf '已生成 %s/LinkMenu.app 和 %s/LinkMenu.zip\n' "$out" "$out"
