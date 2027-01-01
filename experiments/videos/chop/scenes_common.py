"""Evidence loading and pieces shared by the three videos."""
import json
from pathlib import Path

from engine import BG, INK, RED, SOFT, _kw, font, width  # noqa: F401

EV = Path(__file__).parent / "evidence"
STATE = json.loads((EV / "state.json").read_text())
PIN, DATED = STATE["pinned"], STATE["dated"]
DEMO = json.loads((EV / "demo.json").read_text())
STEPS, GAS = DEMO["steps"], DEMO["gas"]
TESTS = json.loads((EV / "tests.json").read_text())
EX = json.loads((EV / "excerpts.json").read_text())


def short(h, head=6, tail=4):
    return h if len(h) <= head + tail + 3 else f"{h[:head]}…{h[-tail:]}"


def title(s, line, sub):
    """Opening card: the name is cut in two and the halves slide back into line."""
    from PIL import Image, ImageDraw

    from engine import SS

    k = s.p(0, 0.1, 0.9)
    size, x, y = 190, 66, 120
    w = int(width("chop", size, "bold") + 24)
    layer = Image.new("RGB", (w * SS, 230 * SS), BG)
    ImageDraw.Draw(layer).text((6 * SS, 0), "chop", fill=INK, **_kw("bold", size))
    cut = 118 * SS
    off = int((1 - k) * 90 * SS)
    s.img.paste(layer.crop((0, 0, layer.width, cut)), (x * SS + off, y * SS))
    s.img.paste(layer.crop((0, cut, layer.width, layer.height)), (x * SS, y * SS + cut))
    c = s.p(0, 0, 0.5)
    s.line(x, y + 118, x + (w + 60) * c, y + 118, RED, 3, 1 - s.p(0, 0.9, 0.5))
    s.text(72, 368, line, 40, "bold", a=s.p(0, 0.5), max_w=1136)
    s.para(72, 426, sub, 25, c=SOFT, a=s.p(0, 0.8), max_w=1000)
