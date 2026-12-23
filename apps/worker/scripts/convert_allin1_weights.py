#!/usr/bin/env python3
"""Turn All-In-One checkpoints (.pth) into the .npz files worker/structure/parts.py reads.

    python apps/worker/scripts/convert_allin1_weights.py CHECKPOINT.pth [...] OUT_DIR

Checkpoints: huggingface.co/taejunkim/allinone, harmonix-fold0 to harmonix-fold7. Needs torch,
which the worker image does not have: run it on a laptop. Files are opened with torch's
weights-only reader, so a checkpoint cannot run code.
"""

import hashlib
import sys
from pathlib import Path

import numpy as np
import torch

UNUSED = ("beat_classifier.", "downbeat_classifier.")


def main() -> None:
    *sources, out_dir = map(Path, sys.argv[1:])
    if not sources:
        sys.exit(__doc__)
    out_dir.mkdir(parents=True, exist_ok=True)
    for src in sources:
        state = torch.load(src, map_location="cpu", weights_only=True)["state_dict"]
        kept = {
            k: v.numpy().astype(np.float32) for k, v in state.items() if not k.startswith(UNUSED)
        }
        dst = out_dir / f"{src.stem}.npz"
        np.savez(dst, **kept)
        digest = hashlib.sha256(src.read_bytes()).hexdigest()
        print(f"{dst}: {sum(v.size for v in kept.values())} values, source sha256 {digest}")


if __name__ == "__main__":
    main()
