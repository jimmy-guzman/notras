#!/usr/bin/env bash
set -euo pipefail

tray_size=36

hero_width=1280
hero_height=360
hero_icon=200
hero_gap=56
hero_radius=28
hero_sans=/System/Library/Fonts/SFNS.ttf

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"

for tool in magick iconutil; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "icons: '$tool' not found"
    [ "$tool" = magick ] && echo "icons: install it with 'brew install imagemagick'"
    [ "$tool" = iconutil ] && echo "icons: iconutil ships with macOS, so this script only runs there"
    exit 1
  fi
done

out=src-tauri/icons
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

rasterize() {
  local svg=$1 sizes=$2 dir=$work/$3
  mkdir -p "$dir"
  pnpm exec tauri icon "$svg" -o "$dir" -p "$sizes" >/dev/null
}

palette() {
  awk -v scheme="$1" -v token="--$2:" '
    /@media \(prefers-color-scheme: light\)/ { light = 1 }
    $1 == token && light == (scheme == "light") {
      value = $2
      sub(/;$/, "", value)
      if (value !~ /^#[[:xdigit:]]+$/ || length(value) != 7) exit 1
      print value
      found++
    }
    END {
      if (found != 1) {
        print "icons: missing or invalid " scheme " " token > "/dev/stderr"
        exit 1
      }
    }
  ' src/themes/default.css
}

write_mark() {
  local scheme=$1 logical=$2 target=$3 background pink violet cyan
  # The tile and the two lines sit on whole pixels of the smallest sizes: at 32 a 26px tile
  # with 3px lines, which every larger size scales up, at 16 a 14px tile with 2px lines, and
  # the 36px tray a 32px tile with 3px lines. The values are those pixel rows in tile units.
  local viewbox="-16.5 -16.5 169 169" stroke=19.5 eye=9.75 eye_y=34 l1=77.75 l2=110.25
  if [ "$scheme" = tray ]; then
    # White on black so luminance becomes coverage below.
    background="#000000" pink="#ffffff" violet="#ffffff" cyan="#ffffff"
    viewbox="-27.0625 -27.0625 190.125 190.125" stroke=15.84 eye=8 eye_y=36 l1=75.92 l2=107.6
  else
    background=$(palette "$scheme" background)
    pink=$(palette "$scheme" primary)
    violet=$(palette "$scheme" syntax-keyword-import)
    cyan=$(palette "$scheme" info)
    if [ "$logical" -gt 0 ]; then
      viewbox="-36 -36 208 208"
      if [ "$logical" -le 24 ]; then viewbox="-28.5714 -28.5714 193.1429 193.1429" stroke=24.14 eye=12 eye_y=36 l1=80.07 l2=116.29; fi
    fi
  fi
  sed -e "s/var(--background)/$background/g" \
    -e "s/var(--pink)/$pink/g" \
    -e "s/var(--violet)/$violet/g" \
    -e "s/var(--cyan)/$cyan/g" \
    -e "s/var(--viewbox)/$viewbox/g" \
    -e "s/var(--stroke)/$stroke/g" \
    -e "s/var(--eye-y)/$eye_y/g" \
    -e "s/var(--eye)/$eye/g" \
    -e "s/var(--l1)/$l1/g" \
    -e "s/var(--l2)/$l2/g" assets/icon.svg > "$target"
  if grep -Fq 'var(' "$target"; then
    echo "icons: unresolved token in $target" >&2
    exit 1
  fi
}

write_hero() {
  local word=$work/hero-word.png tag=$work/hero-tag.png icon=$work/hero-icon.png
  local ww wh tw th group gx iy block by tx
  local hero_background hero_foreground hero_muted
  hero_background=$(palette dark background)
  hero_foreground=$(palette dark foreground)
  hero_muted=$(palette dark muted-foreground)
  if [ ! -f "$hero_sans" ]; then
    echo "icons: '$hero_sans' not found, so the hero cannot be drawn"
    exit 1
  fi
  magick -background none -fill "$hero_foreground" -font "$hero_sans" \
    -pointsize 86 -kerning -5 label:notras PNG32:"$word"
  magick -background none -fill "$hero_muted" -font "$hero_sans" \
    -pointsize 36 label:'write another note' PNG32:"$tag"
  ww=$(magick identify -format '%w' "$word")
  wh=$(magick identify -format '%h' "$word")
  tw=$(magick identify -format '%w' "$tag")
  th=$(magick identify -format '%h' "$tag")
  group=$((hero_icon + hero_gap + (ww > tw ? ww : tw)))
  gx=$(((hero_width - group) / 2))
  iy=$(((hero_height - hero_icon) / 2))
  block=$((wh + 10 + th))
  by=$(((hero_height - block) / 2))
  tx=$((gx + hero_icon + hero_gap))
  write_mark dark 0 "$work/mark.svg"
  rasterize "$work/mark.svg" "$hero_icon" hero
  cp "$work/hero/${hero_icon}x${hero_icon}.png" "$icon"
  magick -size ${hero_width}x${hero_height} xc:none -fill "$hero_background" \
    -draw "roundrectangle 0,0 $((hero_width - 1)),$((hero_height - 1)) $hero_radius,$hero_radius" \
    PNG32:"$icon" -geometry +${gx}+${iy} -compose Over -composite \
    PNG32:"$word" -geometry +${tx}+${by} -compose Over -composite \
    PNG32:"$tag" -geometry +${tx}+$((by + wh + 10)) -compose Over -composite \
    -strip PNG32:assets/hero.png
}

write_glass_icon() {
  local dir=$out/notras.icon mark=$work/glass-mark.svg
  local canvas=(-e 's/height="136"/height="1024"/' -e 's/width="136"/width="1024"/')
  rm -rf "$dir"
  mkdir -p "$dir/Assets"
  write_mark dark 0 "$mark"
  sed "${canvas[@]}" -e '/fill="url(#sunset)"/d' "$mark" > "$dir/Assets/face.svg"
  # The gradient spans the face here, as it does in src/components/mark.tsx.
  sed "${canvas[@]}" -e '/fill="url(#sunset)"/d' -e 's/y1="-16.5"/y1="24"/' -e 's/y2="152.5"/y2="120"/' \
    -e "s/$(palette dark background)/url(#sunset)/g" "$mark" > "$dir/Assets/face-dark.svg"
  # The system masks the icon to its own rounded square, so the tile fills the canvas.
  sed "${canvas[@]}" -e '/<g /,/<\/g>/d' \
    -e 's|<path d="[^"]*" fill="url(#sunset)" />|<rect x="-16.5" y="-16.5" width="169" height="169" fill="url(#sunset)" />|' \
    "$mark" > "$dir/Assets/tile.svg"
  if grep -Fq 'url(#sunset)' "$dir/Assets/face.svg" || ! grep -Fq 'y2="120"' "$dir/Assets/face-dark.svg" \
    || ! grep -Fq '<rect ' "$dir/Assets/tile.svg" || grep -Fq '<circle' "$dir/Assets/tile.svg"; then
    echo "icons: the glass layers no longer match assets/icon.svg" >&2
    exit 1
  fi
  # A document fill takes two colours and the sunset has three, so the tile is a layer. It hides
  # in the dark and tinted styles, where the system draws its own tile and the face takes the
  # sunset. Icon Composer reads a value from the plain key or from its -specializations list,
  # never both, so each list carries the base value as its first entry.
  cat > "$dir/icon.json" <<'JSON'
{
  "groups": [
    {
      "layers": [
        {
          "glass": true,
          "image-name-specializations": [
            { "value": "face.svg" },
            { "appearance": "dark", "value": "face-dark.svg" },
            { "appearance": "tinted", "value": "face-dark.svg" }
          ],
          "name": "face"
        }
      ],
      "shadow": { "kind": "neutral", "opacity": 0.5 },
      "specular": true,
      "translucency": { "enabled": false, "value": 0.5 }
    },
    {
      "layers": [
        {
          "glass": false,
          "hidden-specializations": [
            { "value": false },
            { "appearance": "dark", "value": true },
            { "appearance": "tinted", "value": true }
          ],
          "image-name": "tile.svg",
          "name": "tile"
        }
      ],
      "shadow": { "kind": "none", "opacity": 0 },
      "specular": false,
      "translucency": { "enabled": false, "value": 0.5 }
    }
  ],
  "supported-platforms": { "squares": "shared" }
}
JSON
}

png_for() {
  set -e
  local size=$1 scheme=${2:-dark} logical=${3:-$1} mark
  local final=$work/final-$scheme-$size-$logical.png
  if [ ! -f "$final" ]; then
    mark=$work/mark-$scheme-$size-$logical.svg
    write_mark "$scheme" "$logical" "$mark"
    rasterize "$mark" "$size" "mark-$scheme-$size-$logical"
    cp "$work/mark-$scheme-$size-$logical/${size}x${size}.png" "$final"
  fi
  echo "$final"
}

mkdir -p "$out" public

iconset=$work/notras.iconset
mkdir -p "$iconset"
add_iconset() { cp "$(png_for "$2" dark "${3:-$2}")" "$iconset/icon_$1.png"; }
# No 16x16 or 32x32: macOS 26 and later draw an icns that carries either one inside a grey
# plate at that size on a non-Retina screen. Without them it scales a larger image down.
add_iconset 16x16@2x 32 16
add_iconset 32x32@2x 64 32
add_iconset 128x128 128
add_iconset 128x128@2x 256 128
add_iconset 256x256 256
add_iconset 256x256@2x 512 256
add_iconset 512x512 512
add_iconset 512x512@2x 1024 512
iconutil -c icns "$iconset" -o "$out/icon.icns"

cp "$(png_for 32)" "$out/32x32.png"
cp "$(png_for 64)" "$out/64x64.png"
cp "$(png_for 128)" "$out/128x128.png"
cp "$(png_for 256)" "$out/128x128@2x.png"
cp "$(png_for 1024)" "$out/icon.png"

for size in 30 44 71 89 107 142 150 284 310; do
  cp "$(png_for $size)" "$out/Square${size}x${size}Logo.png"
done
cp "$(png_for 50)" "$out/StoreLogo.png"

magick "$(png_for 16)" "$(png_for 32)" "$(png_for 48)" "$(png_for 64)" \
  "$(png_for 128)" "$(png_for 256)" -strip "$out/icon.ico"

write_mark tray 18 "$work/tray.svg"
rasterize "$work/tray.svg" "$tray_size" tray
# Luminance becomes coverage so macOS tints the tile and leaves the eyes and lines clear.
magick "$work/tray/${tray_size}x${tray_size}.png" \
  -channel A -fx 'r*a' +channel -fill black -colorize 100 -strip PNG32:"$out/tray.png"

cp "$(png_for 32 dark 16)" public/favicon-dark.png
cp "$(png_for 32 light 16)" public/favicon-light.png
cp "$(png_for 180 dark)" public/apple-touch-icon.png

write_glass_icon

write_hero

echo "icons: desktop icons, glass icon, tray, favicons and README hero generated"
