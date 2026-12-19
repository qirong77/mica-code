#!/usr/bin/env python3
"""Regenerate the mica-code-app icons from resources/icon.svg.

macOS only: uses sips to rasterize the SVG and iconutil to build the .icns.
Pillow is used for supersampled downscaling and PNG re-encoding.

resources/icon.svg 是满幅形态（瓦片铺满 viewBox），也是全仓库唯一的品牌标志：官网、
config-web、README 直接引用同一份文件。这里只负责桌面端需要的位图：

  - macOS 的 .icns 使用满幅、不透明的方形底：macOS 26 起由系统统一套圆角容器，
    带透明圆角和外边距的旧式 ICNS 会被当成前景图案放进灰色底板；
  - .ico 与 resources/build 下的 icon.png 仍按经典网格补上 824/1024 的透明外边距，
    渲染时外扩 viewBox，不动物件本身；
  - 网页图标写进 src/renderer/public，由 Vite 复制进 renderer 产物：
    tab favicon 保留圆角瓦片；iOS 主屏（apple-touch-icon）与 PWA manifest 图标用
    不透明满幅方底（透明圆角会被系统垫底、在主屏上留出一圈缝）；
    maskable 图标再按 80% 安全区把云朵缩到 0.84，避免圆形/超椭圆裁掉耳朵与云边。

Usage:
    python3 scripts/generate-icons.py             # 全部图标
    python3 scripts/generate-icons.py --web-only  # 只重做网页图标（不需要 iconutil）
"""

import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SVG = os.path.join(ROOT, "resources", "icon.svg")
WEB_DIR = os.path.join(ROOT, "src", "renderer", "public")
SS = 4  # supersample factor: render 4x, then downscale with LANCZOS
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
ICNS_SIZES = (16, 32, 128, 256, 512)
# macOS 经典网格：圆角方块占画布 824/1024，四周留白。icon.svg 本身是满幅的，渲染
# 原生图标时把 viewBox 按这个比例外扩，等价于原来的透明外边距。
NATIVE_TILE_RATIO = 0.8046875
# Android maskable 安全区是直径 80% 的圆：云朵最远点约在半径 54/64 处，
# 缩到 0.84 后落进 51.2 的安全圆内。
MASKABLE_CONTENT_SCALE = 0.84
WEB_ICONS = (
    ("favicon-32.png", 32, "rounded"),
    ("apple-touch-icon.png", 180, "square"),
    ("icon-192.png", 192, "square"),
    ("icon-512.png", 512, "square"),
    ("icon-maskable-512.png", 512, "maskable"),
)


def render(size, out, svg=SVG, opaque=False):
    big = size * SS
    tmp = os.path.join(tempfile.gettempdir(), "mica-icon-%d.png" % big)
    subprocess.run(
        ["sips", "-s", "format", "png", "-z", str(big), str(big), svg, "--out", tmp],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    image = Image.open(tmp).convert("RGBA").resize((size, size), Image.LANCZOS)
    if opaque:
        # 主屏图标不能带 alpha 通道：iOS 会把透明圆角垫成底色，看起来像图标缩了一圈。
        image = image.convert("RGB")
    os.remove(tmp)
    image.save(out, "PNG", optimize=True, compress_level=9)


def native_svg():
    """把 icon.svg 的 viewBox 外扩到 macOS 经典网格，落到临时文件供 sips 渲染。"""
    with open(SVG, encoding="utf-8") as handle:
        markup = handle.read()
    view_box = re.search(r'viewBox="([-\d.]+)[\s,]+([-\d.]+)[\s,]+([-\d.]+)[\s,]+([-\d.]+)"', markup)
    if not view_box:
        sys.exit("missing viewBox in %s" % SVG)
    x, y, width, height = (float(value) for value in view_box.groups())
    scale = 1 / NATIVE_TILE_RATIO
    box = (x - width * (scale - 1) / 2, y - height * (scale - 1) / 2, width * scale, height * scale)
    boxed = markup[: view_box.start()] + 'viewBox="%s"' % " ".join(str(round(v, 6)) for v in box) + markup[view_box.end() :]
    path = os.path.join(tempfile.gettempdir(), "mica-icon-native.svg")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(boxed)
    return path


def square_svg(maskable=False):
    """满幅不透明方底：给 .icns、iOS/PWA 图标用，圆角交给系统去裁。"""
    with open(SVG, encoding="utf-8") as handle:
        markup = handle.read()
    tile = re.search(r'<path\s+id="tile"[^>]*?/>', markup)
    if not tile:
        sys.exit("missing tile path in %s" % SVG)
    fill = re.search(r'fill="([^"]+)"', tile.group(0))
    if not fill:
        sys.exit("missing tile fill in %s" % SVG)
    square = '<rect width="128" height="128" fill="%s"/>' % fill.group(1)
    markup = markup[: tile.start()] + square + markup[tile.end() :]
    if maskable:
        cloud = '<g id="mica-cloud">'
        if cloud not in markup:
            sys.exit("missing mica-cloud group in %s" % SVG)
        markup = markup.replace(
            cloud,
            '<g id="mica-cloud" transform="translate(64 64) scale(%s) translate(-64 -64)">'
            % MASKABLE_CONTENT_SCALE,
            1,
        )
    path = os.path.join(
        tempfile.gettempdir(),
        "mica-icon-maskable.svg" if maskable else "mica-icon-square.svg",
    )
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(markup)
    return path


def report(path):
    print("%s (%d bytes)" % (os.path.relpath(path, ROOT), os.path.getsize(path)))


def write_ico(pngs, out):
    entries = [(size, open(path, "rb").read()) for size, path in pngs]
    offset = 6 + 16 * len(entries)
    directory = b""
    blobs = b""
    for size, data in entries:
        dim = 0 if size == 256 else size
        directory += struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
        blobs += data
    with open(out, "wb") as handle:
        handle.write(struct.pack("<HHH", 0, 1, len(entries)) + directory + blobs)
    report(out)


def main():
    if sys.platform != "darwin":
        sys.exit("generate-icons.py requires macOS (sips + iconutil)")
    if not shutil.which("sips") or not shutil.which("iconutil"):
        sys.exit("missing sips or iconutil in PATH")
    if not os.path.exists(SVG):
        sys.exit("missing %s" % SVG)

    web_only = "--web-only" in sys.argv[1:]
    square = square_svg()
    maskable = square_svg(True)

    if not web_only:
        native = native_svg()
        for target in ("resources/icon.png", "build/icon.png"):
            path = os.path.join(ROOT, target)
            render(1024, path, native)
            report(path)

    os.makedirs(WEB_DIR, exist_ok=True)
    for name, size, variant in WEB_ICONS:
        path = os.path.join(WEB_DIR, name)
        if variant == "rounded":
            render(size, path)
        elif variant == "maskable":
            render(size, path, maskable, opaque=True)
        else:
            render(size, path, square, opaque=True)
        report(path)

    if web_only:
        return

    with tempfile.TemporaryDirectory() as tmp:
        iconset = os.path.join(tmp, "icon.iconset")
        os.makedirs(iconset)
        for size in ICNS_SIZES:
            render(size, os.path.join(iconset, "icon_%dx%d.png" % (size, size)), square)
            render(size * 2, os.path.join(iconset, "icon_%dx%d@2x.png" % (size, size)), square)
        icns = os.path.join(ROOT, "build", "icon.icns")
        subprocess.run(
            ["iconutil", "-c", "icns", iconset, "-o", icns],
            check=True,
        )
        report(icns)

        pngs = []
        for size in ICO_SIZES:
            path = os.path.join(tmp, "ico-%d.png" % size)
            render(size, path, native)
            pngs.append((size, path))
        write_ico(pngs, os.path.join(ROOT, "build", "icon.ico"))


if __name__ == "__main__":
    main()
