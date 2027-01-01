"""Render the videos.

    python3 render.py --out DIR [state product engineering]
    python3 render.py --out DIR --stills [names]   # one PNG at the end of each caption
    python3 render.py --captions                   # rewrite captions/*.vtt only
"""
import argparse
import importlib
from pathlib import Path

import engine

HERE = Path(__file__).parent
NAMES = ["state", "product", "engineering"]


def load(name):
    return importlib.import_module(f"scenes_{name}").SCENES


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("names", nargs="*")
    ap.add_argument("--out", type=Path)
    ap.add_argument("--stills", action="store_true")
    ap.add_argument("--captions", action="store_true")
    a = ap.parse_args()
    for name in a.names or NAMES:
        scenes = load(name)
        n = engine.check_layout(scenes)
        path = HERE / "captions" / f"{name}.vtt"
        path.parent.mkdir(exist_ok=True)
        path.write_text(engine.vtt(scenes))
        print(f"{name}: {sum(s.dur for s in scenes):.2f}s, {n} text placements pass layout checks")
        if a.captions:
            continue
        a.out.mkdir(parents=True, exist_ok=True)
        if a.stills:
            for s in scenes:
                for i, (t, d) in enumerate(zip(s.starts, s.durs)):
                    engine.frame(s, t + d - 1 / engine.FPS)[0].save(a.out / f"{name}-{s.name}-{i}.png")
        else:
            total, drawn = engine.render(scenes, a.out / f"chop-{name}.mp4", path)
            print(f"  {total} frames, {drawn} drawn, wrote {a.out / f'chop-{name}.mp4'}")
