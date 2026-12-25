import math
from pathlib import Path
from PIL import Image, ImageDraw
import numpy as np

OUT = Path(__file__).resolve().parents[1] / "icons"
OUT.mkdir(exist_ok=True)

def make_icon(size: int) -> Image.Image:
    s = 512
    x = np.linspace(0.0, 1.0, s, dtype=np.float32)[None, :]
    y = np.linspace(0.0, 1.0, s, dtype=np.float32)[:, None]
    t = np.clip(x * 0.55 + y * 0.45, 0.0, 1.0)
    c1 = np.array([93, 123, 255], dtype=np.float32)
    c2 = np.array([45, 66, 214], dtype=np.float32)
    rgb = (c1[None, None, :] * (1.0 - t[..., None]) + c2[None, None, :] * t[..., None]).astype(np.uint8)
    img = Image.fromarray(rgb, "RGB").convert("RGBA")
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle([20, 20, s - 20, s - 20], radius=118, fill=255)
    img.putalpha(mask)

    highlight = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    hd = ImageDraw.Draw(highlight)
    hd.ellipse([-120, -180, 390, 200], fill=(255, 255, 255, 30))
    highlight.putalpha(Image.composite(highlight.getchannel("A"), Image.new("L", (s, s), 0), mask))
    img = Image.alpha_composite(img, highlight)

    d = ImageDraw.Draw(img)
    cx, cy, R, r = 236, 236, 152, 44
    pts = []
    for i in range(8):
        ang = -math.pi / 2 + i * math.pi / 4
        rad = R if i % 2 == 0 else r
        pts.append((cx + math.cos(ang) * rad, cy + math.sin(ang) * rad))
    d.polygon(pts, fill=(255, 255, 255, 255))
    d.ellipse([368, 348, 432, 412], fill=(255, 255, 255, 240))
    return img.resize((size, size), Image.LANCZOS)

for size in (16, 32, 48, 128):
    make_icon(size).save(OUT / f"icon{size}.png")
print("icons generated:", sorted(p.name for p in OUT.glob("*.png")))