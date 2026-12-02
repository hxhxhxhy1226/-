"""Generates src/native/app/app.ico (program and notification-area icon) from the
shapes of web/favicon.svg.

Development only, needs Pillow:  python tools/make_icon.py
"""
import os

from PIL import Image, ImageDraw

BLUE = (10, 95, 204, 255)
WHITE = (255, 255, 255, 255)
SIZES = [16, 20, 24, 32, 40, 48, 64, 256]
SUPERSAMPLE = 8


def stroke(draw, points, width, f):
    """A polyline in favicon units (32 x 32) with round joins and caps."""
    pts = [(x * f, y * f) for x, y in points]
    draw.line(pts, fill=WHITE, width=round(width * f), joint="curve")
    r = width * f / 2
    for x, y in (pts[0], pts[-1]):
        draw.ellipse([x - r, y - r, x + r, y + r], fill=WHITE)


def render(size):
    big = size * SUPERSAMPLE
    f = big / 32
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([0, 0, big - 1, big - 1], radius=7 * f, fill=BLUE)
    stroke(draw, [(8, 10), (14, 16), (8, 22)], 3, f)
    stroke(draw, [(17, 22), (24, 22)], 3, f)
    # Downsample with premultiplied alpha so the transparent corners do not darken edges.
    return img.convert("RGBa").resize((size, size), Image.LANCZOS).convert("RGBA")


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = os.path.join(root, "src", "native", "app", "app.ico")
    images = [render(s) for s in SIZES]
    images[-1].save(out, format="ICO", sizes=[(s, s) for s in SIZES],
                    append_images=images[:-1])
    print(out)


if __name__ == "__main__":
    main()
