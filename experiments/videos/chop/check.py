"""Check rendered videos against the sources.

    python3 check.py DIR            # DIR holds chop-state.mp4, chop-product.mp4, chop-engineering.mp4
    python3 check.py --static       # layout, captions and evidence only, no movies needed
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

import engine
from render import HERE, NAMES, load


def run(*a):
    return subprocess.run(a, capture_output=True, check=True).stdout


def grab(movie, t):
    raw = run(engine.FFMPEG, "-loglevel", "error", "-ss", f"{t:.4f}", "-i", str(movie), "-frames:v", "1",
              "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-")
    return Image.frombytes("RGB", (engine.W, engine.H), raw)


def diff(a, b):
    return max(ImageStat.Stat(ImageChops.difference(a, b)).mean)


def static(name, scenes):
    n = engine.check_layout(scenes)
    vtt = (HERE / "captions" / f"{name}.vtt").read_text()
    assert vtt == engine.vtt(scenes), "sidecar is stale: run render.py --captions"
    cues = engine.cues(scenes)
    assert cues[0][0] == 0 and all(abs(a[1] - b[0]) < 1e-9 for a, b in zip(cues, cues[1:])), "caption gap"
    speed = max(len(c) / (b - a) for a, b, c in cues)
    assert speed <= 17.01, speed
    print(f"{name}: {n} text placements, {len(cues)} cues without gaps, at most {speed:.1f} characters/s")
    return cues


def movie(name, scenes, cues, path):
    info = json.loads(run(engine.FFPROBE, "-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json", str(path)))
    kinds = [s["codec_type"] for s in info["streams"]]
    assert kinds == ["video", "subtitle"], kinds  # so no audio
    v = info["streams"][0]
    assert (v["width"], v["height"], v["avg_frame_rate"], v["pix_fmt"]) == (1280, 720, "24/1", "yuv420p")
    end = cues[-1][1]
    dur = float(v["duration"])
    assert int(v["nb_read_packets"]) == round(end * engine.FPS) and abs(dur - end) < 0.05 and 45 <= dur <= 90, dur

    with tempfile.TemporaryDirectory(dir=path.parent) as td:  # embedded track equals sidecar
        srt = Path(td) / "embedded.vtt"
        run(engine.FFMPEG, "-loglevel", "error", "-i", str(path), "-map", "0:s", str(srt))
        got = [" ".join(b.split("\n")[1:]) for b in srt.read_text().strip().split("\n\n")[1:]]
    assert got == [c for *_, c in cues], "embedded captions differ"

    # Decode the last frame of each cue and compare it with a fresh drawing of that moment.
    worst, off = 0, 0.0
    for s in scenes:
        for a, d in zip(s.starts, s.durs):
            t = a + d - 1 / engine.FPS
            worst = max(worst, diff(grab(path, off + t), engine.frame(s, t)[0]))
        off += s.dur
    assert worst < 2.0, worst
    print(f"  {path.name}: {dur:.3f}s, 1280x720, 24 fps, no audio, {len(got)} embedded cues, "
          f"{len(cues)} decoded frames within {worst:.2f}/255 of source, {path.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    for name in NAMES:
        scenes = load(name)
        cues = static(name, scenes)
        if "--static" not in sys.argv:
            movie(name, scenes, cues, Path(sys.argv[1]) / f"chop-{name}.mp4")
    print("all checks passed")
