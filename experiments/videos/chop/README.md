# Chop videos

Source for three silent, captioned videos about [evmts/chop](https://github.com/evmts/chop) at commit
`ea9360ce1f285c2147d48a23c9946cb9db4c3025` (24 December 2026). Facts were checked on 25 December 2026.

| Video | Story | Length |
|---|---|---|
| `state` | Built and tested, but not yet shipped | 85 s |
| `product` | Did my event really fire? A checked tutorial with a failing control | 86 s |
| `engineering` | One `eth_sendTransaction` call that emits two events, traced through eight files | 90 s |

All are 1280x720 at 24 fps, H.264, with no audio stream. Captions are drawn into the picture, embedded as a
`mov_text` track (off by default, because the picture already shows them), and saved as WebVTT in `captions/`.

## Render

Needs Python 3.10+, Pillow, `ffmpeg` and `ffprobe` on PATH, and the Liberation and JetBrains Mono fonts in
`/usr/share/fonts/truetype` (change `FD` in `engine.py` for another location).
Made with Python 3.13, Pillow 13.0.0 and ffmpeg 6.1.1. Encoding uses one thread.

```bash
pip install -r requirements.txt
python3 render.py --out /tmp/chop-videos              # all three, or name one: state product engineering
python3 render.py --out /tmp/chop-stills --stills     # one PNG per caption, for review
python3 check.py /tmp/chop-videos                     # verify the movies
python3 check.py --static                             # layout, captions and evidence only
```

Keep the output directory outside the repository; movies are not committed.

## Check the evidence

On-screen numbers, terminal output and code come from `evidence/`, and two scripts can regenerate or compare it.

```bash
git clone --bare --filter=blob:none https://github.com/evmts/chop chop.git
python3 collect.py chop.git --check                   # commit counts, file counts, methods, code excerpts

# in a chop checkout: bun install --frozen-lockfile --ignore-scripts && bun run build
python3 capture.py /path/to/chop --check              # reruns the tutorial on a loopback node
```

`capture.py` runs the same command strings the product video shows. Its variables hold the payloads.
Without `--check`, both scripts overwrite the evidence. The dated values (npm, tags) change over time.
`evidence/tests.json` was written by hand from the test run it names.

## Files

`engine.py` drawing, timing, captions, encoding. `scenes_*.py` one file per video. `scenes_common.py` shared title
and evidence loading. `render.py`, `check.py`, `collect.py`, `capture.py` as above. Caption length sets all timing,
so editing a caption retimes its scene.

## Sources

All checked 25 December 2026. Repository paths are at the commit above.

| Claim | Source |
|---|---|
| Commits by month, file counts by language | `git log` (author date) and `git ls-tree` at `fd3344d7`, `b9bccad7`, `9c9c902f`, `ea9360ce` |
| Intended users | `docs/prd.md`, section 3 |
| 69 RPC methods, 33 MCP tools | `src/procedures/router.ts` lines 81-157, `src/mcp/tools/` |
| No version tags | `git ls-remote --tags https://github.com/evmts/chop` |
| Package not published | https://registry.npmjs.org/@tevm%2fchop returned 404 |
| Release process | `.github/workflows/release.yml` |
| Foundry v1.11.0, 17 Dec 2026 | Commit date of the tag in https://github.com/foundry-rs/foundry |
| Hardhat 3.25.0, 9 Dec 2026 | https://registry.npmjs.org/hardhat |
| Ganache 7.9.2, 21 Dec 2023 | https://registry.npmjs.org/ganache |
| Limited opcode set, use Anvil for full Solidity, issue #30 | `README.md`, Local Devnet |
| Event emitter bytecode | `src/procedures/eth-events.test.ts` |
| Unit test result | `evidence/tests.json` |
| Gas figures | Receipts and `debug_traceTransaction`, in `evidence/demo.json` |

## Known limits

- Stars, forks, issue counts, the GitHub releases page and download statistics could not be read. The state video
  says so and gives no estimate.
- Gas figures describe Chop's built-in interpreter, not mainnet.
- `debug_traceTransaction` replays with the full gas limit instead of the limit minus intrinsic gas. For a call that
  ran out of gas it can therefore report success while the receipt reports failure. The two traced calls are unaffected.
