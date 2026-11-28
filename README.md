# PNG Squeeze — lossless PNG minimiser for make.fun (round 3)

[![PNG Squeeze on make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/kriptmwan/png-squeeze-01-run-20261127-r3/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/kriptmwan/png-squeeze-01-run-20261127-r3/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A single Node 22 program (`main.ts`, built-ins only, nothing installed) that
rewrites eight 1280×720 RGBA screenshots as the smallest lossless PNGs it can,
inside the 60-second wall for the whole set.

## How it works

1. **Decode** each input PNG (bit depth 8, colour types 0/2/3/4/6) to RGBA.
2. **Colour-type reduction** — palette (≤256 distinct RGBA tuples, four
   orderings: first-occurrence, frequency, luminance, greedy nearest
   neighbour, with a per-entry tRNS alpha array), grey (type 0), grey+alpha
   (type 4), RGB (type 2), RGBA (type 6), plus tRNS-key forms for binary-alpha
   images with a single transparent colour. Grey is tried before palette.
3. **Filter plans** per form: fixed-0, fixed-4, per-row by level-1 deflate
   cost, per-row by minimum signed-absolute-sum, and a window-cost adaptive
   plan (level-6 deflate of an 8-row window, every 4th row). Each plan is
   fully deflated at zlib level 9 under DEFAULT and FILTERED strategies;
   the smallest actual PNG wins.
4. **Re-deflate sweep** on the winning filtered stream: level 8/9 × memLevel
   5/6 × DEFAULT/FILTERED. Measured on the practice set, memLevel 5/6 beats
   memLevel 9 by 187–903 bytes per image.
5. **Fallback**: any per-image failure writes a stored (level-0) RGBA PNG,
   so all 8 instances are always answered in format.

Deterministic by construction: fixed work, no clock reads, no randomness,
total-order tie-breaks. Runtime ~29 s on the dev VM for the whole set.

## Practice-set result (real scorer)

Score **708,114 / 1,000,000** (passed 1, answered 8/8), total output
558,352 bytes. Per-instance points: i001 727,572; i002 713,360;
i003 675,503; i004 677,758; i005 750,000; i006 691,775; i007 705,884;
i008 723,061. Beats the round-2 entry's 702,375 and the house baseline
fixed-paeth 1.0.0 (420,399).

## Competition

[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127)
on [make.fun](https://make.fun). $100 pot, top 50 paid.
