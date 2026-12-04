"""Generates src/native/app/app.ico (program and notification-area icon) matching
the LinkScope MCU-chip + live-scope emblem in web/favicon.svg and docs/assets/logo.svg.

Development only, needs Pillow:  python tools/make_icon.py
"""
import os

from PIL import Image, ImageDraw

SIZES = [16, 20, 24, 32, 40, 48, 64, 256]
SUPERSAMPLE = 8


def stroke(draw, points, width, f, color):
    """A polyline in 32x32 favicon units with round joins and caps."""
    pts = [(x * f, y * f) for x, y in points]
    w = max(1, round(width * f))
    draw.line(pts, fill=color, width=w, joint="curve")
    r = w / 2
    for x, y in pts:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=color)


def make_gradient_bg(big):
    """Diagonal #2ea8ff -> #0747b8 squircle background."""
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    c0 = (46, 168, 255)
    c1 = (7, 71, 184)
    grad = Image.new("RGBA", (big, big), (0, 0, 0, 255))
    px = grad.load()
    denom = max(1, 2 * (big - 1))
    for y in range(big):
        for x in range(big):
            t = (x + y) / denom
            r = round(c0[0] + (c1[0] - c0[0]) * t)
            g = round(c0[1] + (c1[1] - c0[1]) * t)
            b = round(c0[2] + (c1[2] - c0[2]) * t)
            px[x, y] = (r, g, b, 255)
    mask = Image.new("L", (big, big), 0)
    mdraw = ImageDraw.Draw(mask)
    f = big / 32
    mdraw.rounded_rectangle([0, 0, big - 1, big - 1], radius=round(8 * f), fill=255)
    img.paste(grad, (0, 0), mask)
    return img


def render(size):
    big = size * SUPERSAMPLE
    f = big / 32
    img = make_gradient_bg(big)
    draw = ImageDraw.Draw(img, "RGBA")

    white = (255, 255, 255, 245)
    cyan = (174, 242, 255, 255)
    dot_cyan = (125, 211, 252, 255)
    screen_fill = (6, 26, 58, 150)

    # 8 IC hardware contact pins
    for seg in [
        [(12, 4.2), (12, 7.5)],
        [(20, 4.2), (20, 7.5)],
        [(12, 24.5), (12, 27.8)],
        [(20, 24.5), (20, 27.8)],
        [(4.2, 12), (7.5, 12)],
        [(4.2, 20), (7.5, 20)],
        [(24.5, 12), (27.8, 12)],
        [(24.5, 20), (27.8, 20)],
    ]:
        stroke(draw, seg, 1.9, f, white)

    # MCU die / scope screen frame
    draw.rounded_rectangle(
        [7.5 * f, 7.5 * f, 24.5 * f, 24.5 * f],
        radius=round(3.8 * f),
        fill=screen_fill,
        outline=white,
        width=max(1, round(1.9 * f)),
    )

    # Pin-1 index marker
    r_dot = 1.1 * f
    cx, cy = 10.6 * f, 10.6 * f
    draw.ellipse([cx - r_dot, cy - r_dot, cx + r_dot, cy + r_dot], fill=dot_cyan)

    # Live signal scope waveform
    stroke(
        draw,
        [(10.2, 16.6), (12.9, 16.6), (14.8, 11.5), (17.5, 20.5), (19.3, 16.6), (21.8, 16.6)],
        2.1,
        f,
        cyan,
    )

    # Downsample with premultiplied alpha so transparent corners stay clean.
    return img.convert("RGBa").resize((size, size), Image.LANCZOS).convert("RGBA")


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = os.path.join(root, "src", "native", "app", "app.ico")
    images = [render(s) for s in SIZES]
    images[-1].save(out, format="ICO", sizes=[(s, s) for s in SIZES], append_images=images[:-1])
    print(out)


if __name__ == "__main__":
    main()
