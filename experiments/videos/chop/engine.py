"""Small Pillow + ffmpeg video engine. Captions drive all timing."""
import subprocess
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H, FPS, SS = 1280, 720, 24, 2  # SS: supersampling factor
BAND = 612  # y where the caption band starts
FFMPEG, FFPROBE = "ffmpeg", "ffprobe"

BG, PANEL, INK, SOFT, RULE = "#E9EEF2", "#FFFFFF", "#13212C", "#4A5B68", "#B9C5CE"
RED, TEAL, GOLD = "#C93A17", "#0A6F74", "#A66A00"

FD = Path("/usr/share/fonts/truetype")
FONTS = {
    "sans": FD / "liberation/LiberationSans-Regular.ttf",
    "bold": FD / "liberation/LiberationSans-Bold.ttf",
    "mono": FD / "jetbrains-mono/JetBrainsMono-Regular.ttf",
    "monob": FD / "jetbrains-mono/JetBrainsMono-Bold.ttf",
}


class LayoutError(Exception):
    pass


@lru_cache(None)
def font(name, size):
    f = ImageFont.truetype(str(FONTS[name]), int(size * SS))
    if name.startswith("mono"):
        f = _NoLiga(f)
    return f


class _NoLiga:
    """JetBrains Mono ligatures would alter how code reads; switch them off."""

    def __init__(self, f):
        self.f = f

    def kw(self):
        return {"font": self.f, "features": ["-liga", "-calt"]}


def _kw(name, size):
    f = font(name, size)
    return f.kw() if isinstance(f, _NoLiga) else {"font": f}


_probe = ImageDraw.Draw(Image.new("RGB", (8, 8)))


@lru_cache(None)
def width(s, size, name="sans"):
    return _probe.textlength(s, **_kw(name, size)) / SS


def rgb(c):
    return tuple(int(c[i : i + 2], 16) for i in (1, 3, 5)) if isinstance(c, str) else c


def mix(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(rgb(a), rgb(b)))


def ease(x):
    x = max(0.0, min(1.0, x))
    return 1 - (1 - x) ** 3


def wrap(s, size, name, max_w):
    out, cur = [], ""
    for word in s.split():
        nxt = f"{cur} {word}".strip()
        if width(nxt, size, name) > max_w and cur:
            out.append(cur)
            cur = word
        else:
            cur = nxt
    return out + [cur]


def balanced(s):
    """Caption lines of similar length, so no line holds a single stray word."""
    lines = wrap(s, 28, "sans", 1136)
    if len(lines) == 2:
        words = s.split()
        options = [(" ".join(words[:i]), " ".join(words[i:])) for i in range(1, len(words))]
        options = [o for o in options if width(o[0], 28) <= 1136]
        lines = list(min(options, key=lambda o: abs(width(o[0], 28) - width(o[1], 28))))
    return lines


def cap_seconds(text):
    """Reading time: 17 characters a second plus a beat, on whole frames."""
    return round(max(2.5, len(text) / 17 + 0.6) * FPS) / FPS


class Scene:
    def __init__(self, name, draw, captions):
        self.name, self.draw, self.captions = name, draw, captions
        self.durs = [cap_seconds(c) for c in captions]
        self.starts = [sum(self.durs[:i]) for i in range(len(self.durs))]
        self.dur = sum(self.durs)


class Stage:
    """Drawing surface for one frame; all coordinates are 1280x720."""

    def __init__(self, scene, t, windows=None):
        self.scene, self.t = scene, t
        self.img = Image.new("RGB", (W * SS, H * SS), BG)
        self.d = ImageDraw.Draw(self.img)
        self.boxes, self.panels = [], []
        self.windows = windows if windows is not None else set()

    # -- timing
    def p(self, beat, delay=0.0, dur=0.5):
        """Eased 0..1 progress of an animation starting `delay` s into caption `beat`."""
        a = self.scene.starts[beat] + delay
        self.windows.add((a, dur))
        return ease((self.t - a) / dur)

    # -- primitives
    def text(self, x, y, s, size=24, f="sans", c=INK, a=1.0, bg=BG, anchor="la", max_w=None):
        if a <= 0.01 or not s:
            return 0
        w = width(s, size, f)
        if max_w is not None and w > max_w + 0.5:
            raise LayoutError(f"{self.scene.name}: {s!r} is {w:.0f}px, limit {max_w}")
        self.d.text((x * SS, y * SS), s, fill=mix(bg, c, a), anchor=anchor, **_kw(f, size))
        b = self.d.textbbox((x * SS, y * SS), s, anchor=anchor, **_kw(f, size))
        self.boxes.append((*(v / SS for v in b), s))
        return w

    def para(self, x, y, s, size=24, f="sans", c=INK, a=1.0, bg=BG, max_w=1136, lead=1.35):
        lines = wrap(s, size, f, max_w)
        for i, ln in enumerate(lines):
            self.text(x, y + i * size * lead, ln, size, f, c, a, bg, max_w=max_w)
        return y + len(lines) * size * lead

    def rect(self, x, y, w, h, fill=None, outline=None, lw=1.5, a=1.0, bg=BG, r=4):
        if a <= 0.01 or w <= 0 or h <= 0:
            return
        self.panels.append((x, y, x + w, y + h))
        self.d.rounded_rectangle(
            [x * SS, y * SS, (x + w) * SS, (y + h) * SS], min(r, w / 2, h / 2) * SS,
            fill=mix(bg, fill, a) if fill else None,
            outline=mix(bg, outline, a) if outline else None, width=round(lw * SS))

    def line(self, x1, y1, x2, y2, c=INK, lw=2, a=1.0, bg=BG):
        if a > 0.01:
            self.d.line([x1 * SS, y1 * SS, x2 * SS, y2 * SS], fill=mix(bg, c, a), width=round(lw * SS))

    def dot(self, x, y, r, c=RED, a=1.0, bg=BG, outline=None):
        if a > 0.01:
            self.d.ellipse([(x - r) * SS, (y - r) * SS, (x + r) * SS, (y + r) * SS], fill=mix(bg, c, a),
                           outline=outline, width=2 * SS if outline else 0)

    def arrow(self, x1, y1, x2, y2, c=INK, a=1.0, lw=2, prog=1.0):
        """Axis-aligned arrow that grows with prog."""
        if a <= 0.01 or prog <= 0.01:
            return
        ex, ey = x1 + (x2 - x1) * prog, y1 + (y2 - y1) * prog
        self.line(x1, y1, ex, ey, c, lw, a)
        n = max(abs(x2 - x1), abs(y2 - y1))
        ux, uy = (x2 - x1) / n, (y2 - y1) / n
        k = 9
        pts = [(ex, ey), (ex - ux * k - uy * 5, ey - uy * k - ux * 5), (ex - ux * k + uy * 5, ey - uy * k + ux * 5)]
        self.d.polygon([(px * SS, py * SS) for px, py in pts], fill=mix(BG, c, a))

    # -- composites
    def heading(self, s, a=None):
        a = self.p(0, 0, 0.5) if a is None else a
        for i, ln in enumerate(wrap(s, 38, "bold", 1136)):
            self.text(72, 44 + i * 46, ln, 38, "bold", a=a, max_w=1136)

    def source(self, s, a=1.0):
        self.text(72, 578, s, 17, c=SOFT, a=a, max_w=1136)

    def code(self, x, y, w, ex, a=1.0, hot=(), hot_a=0.0, size=19):
        """Real source excerpt with its true line numbers; `hot` lines get marked."""
        lh = size * 1.6
        h = 50 + lh * len(ex["lines"]) + 14
        self.rect(x, y, w, h, PANEL, RULE, a=a)
        self.text(x + 18, y + 13, f"{ex['file']}:{ex['start']}", 18, "monob", TEAL, a, PANEL, max_w=w - 36)
        for i, ln in enumerate(ex["lines"]):
            n, ly = ex["start"] + i, y + 48 + i * lh
            row = PANEL
            if n in hot and hot_a > 0.01:
                row = mix(PANEL, "#FBE3DB", hot_a)
                self.rect(x + 2, ly - 3, w - 4, lh, row, r=0)
                self.rect(x + 2, ly - 3, 5, lh, RED, a=hot_a, bg=PANEL, r=0)
            self.text(x + 58, ly, str(n), size - 2, "mono", SOFT, a, row, "ra")
            self.text(x + 74, ly, ln, size, "mono", INK, a, row, max_w=w - 90)
        return y + h

    def term(self, x, y, w, h, a=1.0):
        self.rect(x, y, w, h, INK, a=a, r=6)

    def cmd(self, x, y, s, beat, delay=0.0, size=20, w=1096):
        """Type a shell command at a steady rate."""
        n = len(s)
        dur = min(1.6, n / 45)
        a = self.scene.starts[beat] + delay
        self.windows.add((a, dur))
        k = int(max(0, min(1, (self.t - a) / dur)) * n)
        if self.t < a:
            return
        if width("$ " + s, size, "mono") > w:
            raise LayoutError(f"{self.scene.name}: command too wide: {s}")
        self.text(x, y, "$", size, "monob", "#FF9A7D", bg=INK)
        if k:
            self.text(x + width("$ ", size, "mono"), y, s[:k], size, "mono", "#FFFFFF", bg=INK)


def draw_caption(img, text):
    d = ImageDraw.Draw(img)
    d.rectangle([0, BAND * SS, W * SS, H * SS], fill=INK)
    lines = balanced(text)
    if len(lines) > 2:
        raise LayoutError(f"caption over two lines: {text}")
    y = BAND + (H - BAND - len(lines) * 37) / 2
    for i, ln in enumerate(lines):
        d.text((72 * SS, (y + i * 37 + 2) * SS), ln, fill="#FFFFFF", **_kw("sans", 28))


def frame(scene, t, windows=None):
    """Return (final 1280x720 image, stage)."""
    st = Stage(scene, t, windows)
    scene.draw(st)
    i = max(i for i, s in enumerate(scene.starts) if t >= s - 1e-6)
    draw_caption(st.img, scene.captions[i])
    return st.img.reduce(SS), st


def cues(scenes):
    t, out = 0.0, []
    for s in scenes:
        for c, d in zip(s.captions, s.durs):
            out.append((t, t + d, c))
            t += d
    return out


def stamp(t):
    ms = round(t * 1000)
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02}.{ms % 1000:03}"


def vtt(scenes):
    parts = ["WEBVTT\n"]
    for i, (a, b, c) in enumerate(cues(scenes), 1):
        parts.append(f"{i}\n{stamp(a)} --> {stamp(b)}\n" + "\n".join(balanced(c)) + "\n")
    return "\n".join(parts)


def check_layout(scenes):
    """At the end of every caption: text in the safe area, no overlaps, no text across a panel edge."""
    n = 0
    for s in scenes:
        for a, d in zip(s.starts, s.durs):
            _, st = frame(s, a + d - 1 / FPS)
            for i, (x1, y1, x2, y2, txt) in enumerate(st.boxes):
                n += 1
                if x1 < 40 or x2 > W - 40 or y1 < 24 or y2 > BAND - 6:
                    raise LayoutError(f"{s.name}: outside safe area: {txt!r} {(x1, y1, x2, y2)}")
                for u1, v1, u2, v2 in st.panels:
                    touch = min(x2, u2) - max(x1, u1) > 1 and min(y2, v2) - max(y1, v1) > 1
                    if touch and not (x1 >= u1 and x2 <= u2 and y1 >= v1 - 2 and y2 <= v2 + 2):
                        raise LayoutError(f"{s.name}: {txt!r} crosses a panel edge")
                for u1, v1, u2, v2, other in st.boxes[:i]:
                    if min(x2, u2) - max(x1, u1) > 1 and min(y2, v2) - max(y1, v1) > 1:
                        raise LayoutError(f"{s.name}: {txt!r} overlaps {other!r}")
    return n


def render(scenes, out, vtt_path):
    cmd = [FFMPEG, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
           "-r", str(FPS), "-i", "-", "-i", str(vtt_path), "-map", "0:v", "-map", "1:s", "-an",
           "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-threads", "1", "-pix_fmt", "yuv420p",
           "-c:s", "mov_text", "-metadata:s:s:0", "language=eng", "-disposition:s:0", "0",
           "-map_metadata", "-1", "-movflags", "+faststart", str(out)]
    ff = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    prev, drawn, total = None, 0, 0
    for s in scenes:
        windows, sig, img = set(), None, None
        for k in range(round(s.dur * FPS)):
            t = k / FPS
            beat = max(i for i, a in enumerate(s.starts) if t >= a - 1e-6)
            now = (beat, *(max(0.0, min(1.0, (t - a) / d)) for a, d in sorted(windows)))
            if now != sig or img is None:  # redraw only while something moves
                img, _ = frame(s, t, windows)
                sig = (beat, *(max(0.0, min(1.0, (t - a) / d)) for a, d in sorted(windows)))
                drawn += 1
            shown = img
            if prev is not None and k < 7:  # short dissolve; the caption band cuts cleanly
                shown = Image.blend(prev, img, ease((k + 1) / 8))
                shown.paste(img.crop((0, BAND, W, H)), (0, BAND))
            ff.stdin.write(shown.tobytes())
            total += 1
        prev = img
    ff.stdin.close()
    if ff.wait():
        raise SystemExit("ffmpeg failed")
    return total, drawn
