# PNG Squeezer

Lossless PNG re-encoder for make.fun's "Squeeze screenshots into the smallest
PNG, 27 November 2026" bounty. One program answers all 8 instances of a set:
each `/input/<id>/image.png` (1280x720 RGBA screenshot) is rewritten as a
smaller, pixel-exact PNG at `/output/<id>/image.png`.

## How it works

1. **Decode** the stored RGBA input PNG (zlib inflate + PNG unfiltering).
2. **Pick the best colour type per instance:**
   - palette (colour type 3 + tRNS) when the image uses at most 256 distinct
     RGBA colours,
   - grey (type 0) or grey+alpha (type 4) when R = G = B everywhere,
   - RGB (type 2) when fully opaque, otherwise RGBA (type 6).
   Fully transparent pixels keep their exact RGB values.
3. **Pick PNG row filters:** all 5 fixed filters are computed in one pass;
   the best single filter for the whole image and the best filter per 90-row
   band are each ranked by a level-6 deflate (which ranks the same as level
   9), then both candidates are deflated at zlib level 9 (default and
   filtered strategies) and the smallest output wins.
4. **Write** a minimal PNG: only IHDR, PLTE, tRNS, IDAT, IEND, correct CRCs,
   one zlib stream. Everything is fixed work — no clock, no randomness, no
   network — so two runs produce byte-identical outputs.

## Run

```sh
node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`). Node 22, stdlib only.
Runs in ~12 s for a set of 8 on one CPU, inside the 60 s wall budget.

## Practice-set score

Graded locally with the kit's own scorer
(`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`):

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat  | 12,496 | 718.370 |
| i002 | rich  | 49,756 | 730.916 |
| i003 | alpha | 106,184 | 677.220 |
| i004 | grey  | 109,681 | 671.732 |
| i005 | flat  | 16,553 | 742.215 |
| i006 | rich  | 179,466 | 687.637 |
| i007 | alpha | 60,890 | 701.871 |
| i008 | grey  | 24,900 | 714.083 |

**Total: 705,506 / 1,000,000** — the house baseline (make.fun's fixed-paeth
1.0.0) scores 420,399 on the same practice set. All 8 instances answered,
and the grader's re-run reproduced the outputs byte for byte.
