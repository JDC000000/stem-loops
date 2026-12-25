"""Torch-free All-In-One music-structure inference: stems in, named song parts out.

Ported to NumPy from "All-In-One Metrical and Functional Structure Analysis with Neighborhood
Attentions on Demixed Audio" (Kim & Nam, WASPAA 2023), https://github.com/mir-aidj/all-in-one
(code MIT, (c) 2023 Taejun Kim). The spectrogram front end follows madmom's signal, STFT and
filterbank CODE (BSD-2-Clause, LICENSE-madmom); none of madmom's non-commercial model files are
used. Eval mode only: every dropout is the identity. The part-boundary, part-name and downbeat
heads are ported; the beats themselves come from extractor/beat_grid.py.

Why NumPy and not torch: the same reason as chord_providers/btc_model.py. The worker image
has no torch, and this network is tiny (24 channels, 11 blocks).

The model listens to four stems (bass, drums, other, vocals). Ours are six, so ``other`` here
is other + guitar + keys, which is what those four-stem inputs contain.
"""

from __future__ import annotations

import contextlib
import functools
import math
import os
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import numpy as np
import scipy.fft
from scipy.ndimage import maximum_filter1d
from scipy.special import erf, expit, softmax

from ..logger import log_structured

SAMPLE_RATE = 44100
HOP = 441
FPS = SAMPLE_RATE // HOP
FRAME = 2048
FMIN, FMAX, BANDS_PER_OCTAVE = 30.0, 17000.0, 12
NUM_BANDS = 81

DEPTH = 11
DIM = 24
HEADS = 2
HEAD_DIM = DIM // HEADS
KERNEL = 5
LN_EPS = 1e-5

INSTRUMENTS = ("bass", "drums", "other", "vocals")
# Which of our six stems make up each of the model's four inputs.
STEM_GROUPS: Mapping[str, tuple[str, ...]] = {
    "bass": ("bass",),
    "drums": ("drums",),
    "other": ("other", "guitar", "keys"),
    "vocals": ("vocals",),
}
# The function head's classes, in the checkpoint's order.
LABELS = (
    "start",
    "end",
    "intro",
    "outro",
    "break",
    "bridge",
    "inst",
    "solo",
    "verse",
    "chorus",
)

# Decoder constants (upstream Config.min_hops_per_beat and the 12 s peak-picking window).
_LOCAL_MAX_FRAMES = 4 * 24 + 1
_PEAK_WINDOW = 12 * FPS
# Frames handled at once by the spectrogram and the 25-neighbour attention, to bound memory.
_CHUNK = 4096


@dataclass(frozen=True)
class Part:
    """One detected part. ``probs`` is the mean probability of each of LABELS over it."""

    start_sec: float
    end_sec: float
    label: str
    probs: tuple[float, ...]


# ------------------------------------------------------------------------------ spectrogram
def _filterbank() -> np.ndarray:
    """(FRAME / 2, 81) overlapping triangular filters on a semitone scale, each summing to 1."""
    bin_hz = np.fft.fftfreq(FRAME, 1.0 / SAMPLE_RATE)[: FRAME // 2]
    left = np.floor(np.log2(FMIN / 440.0) * BANDS_PER_OCTAVE)
    right = np.ceil(np.log2(FMAX / 440.0) * BANDS_PER_OCTAVE)
    hz = 440.0 * 2.0 ** (np.arange(left, right) / BANDS_PER_OCTAVE)
    hz = hz[(hz >= FMIN) & (hz <= FMAX)]
    idx = np.clip(bin_hz.searchsorted(hz), 1, len(bin_hz) - 1)
    idx = np.unique(idx - (hz - bin_hz[idx - 1] < bin_hz[idx] - hz))
    fb = np.zeros((len(bin_hz), len(idx) - 2), dtype=np.float32)
    for band, (start, center, stop) in enumerate(zip(idx, idx[1:], idx[2:], strict=False)):
        if stop - start < 2:
            center, stop = start, start + 1
        tri = np.concatenate(
            [
                np.linspace(0, 1, center - start, endpoint=False),
                np.linspace(1, 0, stop - center, endpoint=False),
            ]
        ).astype(np.float32)
        fb[start:stop, band] = tri / tri.sum()
    return fb


def log_spectrogram(y: np.ndarray) -> np.ndarray:
    """(frames, 81) log-filtered magnitude spectrogram of mono 44.1 kHz audio in [-1, 1]."""
    n_frames = math.ceil(len(y) / HOP)
    # Frames are centred on multiples of HOP, so half a frame of silence goes in front.
    padded = np.zeros((n_frames - 1) * HOP + FRAME if n_frames else 0, dtype=np.float32)
    body = y[: max(0, len(padded) - FRAME // 2)]
    padded[FRAME // 2 : FRAME // 2 + len(body)] = body
    window = np.hanning(FRAME).astype(np.float32)
    fb = _filterbank()
    out = np.empty((n_frames, fb.shape[1]), dtype=np.float32)
    for lo in range(0, n_frames, _CHUNK):
        n = min(_CHUNK, n_frames - lo)
        chunk = padded[lo * HOP : (lo + n - 1) * HOP + FRAME]
        frames = np.lib.stride_tricks.sliding_window_view(chunk, FRAME)[::HOP]
        mag = np.abs(scipy.fft.rfft(frames * window, axis=1)[:, : FRAME // 2])
        out[lo : lo + n] = np.log10(mag @ fb + 1.0)
    return out


def stem_spectrograms(stems: Mapping[str, np.ndarray]) -> np.ndarray:
    """(4, frames, 81) model input from our mono 44.1 kHz stems. A missing stem is silence."""
    n = max((len(y) for y in stems.values()), default=0)
    if n == 0:
        raise ValueError("no audio in any stem")
    specs = []
    for inst in INSTRUMENTS:
        total = np.zeros(n, dtype=np.float32)
        for name in STEM_GROUPS[inst]:
            y = stems.get(name)
            if y is not None:
                total[: len(y)] += y
        specs.append(log_spectrogram(total))
    return np.stack(specs)


# ------------------------------------------------------------------------------ network
class _Params:
    """A name-prefixed view of the weights."""

    def __init__(self, weights: Mapping[str, np.ndarray], prefix: str = ""):
        self._w, self._p = weights, prefix

    def at(self, name: str) -> _Params:
        return _Params(self._w, f"{self._p}{name}.")

    def __getitem__(self, name: str) -> np.ndarray:
        return self._w[self._p + name]


def _linear(x: np.ndarray, p: _Params) -> np.ndarray:
    return x @ p["weight"].T + p["bias"]


def _layer_norm(x: np.ndarray, p: _Params) -> np.ndarray:
    x = x - x.mean(-1, keepdims=True)
    return x / np.sqrt(np.square(x).mean(-1, keepdims=True) + LN_EPS) * p["weight"] + p["bias"]


def _elu(x: np.ndarray) -> np.ndarray:
    return np.where(x > 0, x, np.expm1(np.minimum(x, 0)))


@functools.cache
def _compiled_gelu() -> Callable | None:
    """The exact GELU as one compiled loop, or None when numba (a librosa dependency) cannot
    compile it here: the NumPy form then does the same work, slower."""
    try:
        import numba  # noqa: PLC0415 — slow to import, needed only when a song is heard

        @numba.njit(nogil=True)
        def run(x, out):
            for i in range(x.size):
                out[i] = 0.5 * x[i] * (1.0 + math.erf(x[i] * 0.7071067811865476))

        run(np.ones(1, np.float32), np.empty(1, np.float32))
        return run
    except Exception as exc:  # noqa: BLE001
        log_structured("WARN", "song_parts_gelu_not_compiled", error=str(exc)[:200])
        return None


def _gelu(x: np.ndarray) -> np.ndarray:
    run = _compiled_gelu()
    if run is None:
        return x * 0.5 * (1.0 + erf(x / np.float32(math.sqrt(2.0))))
    flat = np.ascontiguousarray(x).ravel()
    out = np.empty_like(flat)
    run(flat, out)
    return out.reshape(x.shape)


def _conv(x: np.ndarray, p: _Params, pad_time: int) -> np.ndarray:
    """Conv2d over (time, freq) for one instrument; x is (T, F, C_in), the result (T, F', C_out)."""
    w = p["weight"]  # (C_out, C_in, kt, kf)
    c_out, c_in, kt, kf = w.shape
    if pad_time:
        x = np.pad(x, ((pad_time, pad_time), (0, 0), (0, 0)))
    win = np.lib.stride_tricks.sliding_window_view(x, (kt, kf), axis=(0, 1))  # T, F', C_in, kt, kf
    t, f = win.shape[:2]
    kernel = w.reshape(c_out, -1).T
    out = np.empty((t, f, c_out), dtype=np.float32)
    for lo in range(0, t, _CHUNK):
        part = win[lo : lo + _CHUNK]
        out[lo : lo + _CHUNK] = part.reshape(-1, c_in * kt * kf).dot(kernel).reshape(-1, f, c_out)
    return out + p["bias"]


def _pool3(x: np.ndarray) -> np.ndarray:
    """Max over non-overlapping triples of frequency bins; a remainder is dropped."""
    t, f, c = x.shape
    return x[:, : f // 3 * 3].reshape(t, f // 3, 3, c).max(axis=2)


def _embed(spec: np.ndarray, p: _Params) -> np.ndarray:
    x = _elu(_pool3(_conv(spec[:, :, None], p.at("conv0"), pad_time=1)))
    x = _elu(_pool3(_conv(x, p.at("conv1"), pad_time=0)))
    x = _elu(_pool3(_conv(x, p.at("conv2"), pad_time=1)))
    return _layer_norm(x[:, 0], p.at("norm"))


def _neighbours(length: int, dilation: int) -> tuple[np.ndarray, np.ndarray]:
    """NATTEN 0.17 windows: KERNEL positions per query, ``dilation`` apart, centred on the query
    and SHIFTED (not padded) at the ends. Returns positions and relative-bias rows, (length, 5)."""
    i = np.arange(length)
    rank, residue = i // dilation, i % dilation
    class_len = (length - residue + dilation - 1) // dilation
    start = np.minimum(np.maximum(rank - (KERNEL - 1) // 2, 0), class_len - KERNEL)
    near = start[:, None] + np.arange(KERNEL)
    return near * dilation + residue[:, None], near - rank[:, None] + KERNEL - 1


def _qkv(x: np.ndarray, p: _Params) -> list[np.ndarray]:
    return [
        _linear(x, p.at(n)).reshape(*x.shape[:-1], HEADS, HEAD_DIM)
        for n in ("query", "key", "value")
    ]


def _attend_time(x: np.ndarray, p: _Params, dilation: int) -> np.ndarray:
    """Dilated attention along time; x is (T, DIM)."""
    q, k, v = _qkv(x, p.at("self"))
    idx, rel = _neighbours(len(x), dilation)
    rpb = p["self.rpb"]  # (heads, 9)
    scores = np.stack(
        [
            np.einsum("thc,thc->th", q, k[idx[:, j]]) / np.float32(math.sqrt(HEAD_DIM))
            + rpb[:, rel[:, j]].T
            for j in range(KERNEL)
        ]
    )
    attn = softmax(scores, axis=0)
    out = np.zeros_like(v)
    for j in range(KERNEL):
        out += attn[j][..., None] * v[idx[:, j]]
    return _linear(out.reshape(len(x), DIM), p.at("output.dense"))


def _attend_instruments(x: np.ndarray, p: _Params) -> np.ndarray:
    """5x5 attention over (instrument, time); x is (K, T, DIM) with both axes >= KERNEL."""
    q, k, v = _qkv(x, p.at("self"))
    n_inst, t = x.shape[:2]
    k_idx, k_rel = _neighbours(n_inst, 1)
    t_idx, t_rel = _neighbours(t, 1)
    rpb = p["self.rpb"]  # (heads, 9, 9)
    out = np.empty_like(v)
    for a in range(n_inst):
        for lo in range(0, t, _CHUNK):
            sl = slice(lo, lo + _CHUNK)
            rows, cols = k_idx[a][:, None, None], t_idx[sl].T[None]  # (5,1,1), (1,5,T)
            keys, vals = k[rows, cols], v[rows, cols]  # (5, 5, T, heads, dim)
            s = np.einsum("thc,ijthc->ijth", q[a, sl], keys) / np.float32(math.sqrt(HEAD_DIM))
            bias = rpb[:, k_rel[a][:, None, None], t_rel[sl].T[None]]  # (heads, 5, 5, T)
            attn = softmax(s + np.moveaxis(bias, 0, -1), axis=(0, 1))
            out[a, sl] = np.einsum("ijth,ijthc->thc", attn, vals)
    return _linear(out.reshape(n_inst, t, DIM), p.at("output.dense"))


def _mlp(x: np.ndarray, p: _Params) -> np.ndarray:
    h = _linear(_layer_norm(x, p.at("layernorm_after")), p.at("intermediate.dense"))
    return _linear(_gelu(h), p.at("output.dense"))


def _pad_to(x: np.ndarray, sizes: tuple[int, ...]) -> np.ndarray:
    extra = [(0, max(0, want - have)) for want, have in zip(sizes, x.shape, strict=False)]
    return np.pad(x, [*extra, (0, 0)]) if any(b for _, b in extra) else x


def _threads() -> int:
    """SONG_PARTS_THREADS: how many instruments are worked on at once (1 = one after another)."""
    raw = os.environ.get("SONG_PARTS_THREADS", "").strip()
    try:
        return max(1, min(len(INSTRUMENTS), int(raw))) if raw else len(INSTRUMENTS)
    except ValueError:
        log_structured("WARN", "env_int_invalid", name="SONG_PARTS_THREADS")
        return len(INSTRUMENTS)


def _block(x: np.ndarray, p: _Params, dilation: int, each: Callable = map) -> np.ndarray:
    """One encoder block; x is (K, T, DIM). ``each`` maps over the instruments, which do not
    depend on each other in the time layer."""
    t = x.shape[1]
    tp = p.at("timelayer")
    out = np.empty_like(x)

    def time_layer(a: int) -> None:
        # Padded to the wider of the two windows, as upstream does.
        h = _pad_to(_layer_norm(x[a], tp.at("layernorm_before")), (KERNEL * dilation * 2,))
        one = x[a] + _attend_time(h, tp.at("attention"), dilation)[:t]
        two = x[a] + _attend_time(h, tp.at("attention2"), dilation * 2)[:t]
        out[a] = (one + two) / 2 + _mlp(np.concatenate([one, two], axis=-1), tp)

    list(each(time_layer, range(len(x))))  # list: raises what a thread raised
    ip = p.at("instlayer")
    h = _pad_to(_layer_norm(out, ip.at("layernorm_before")), (KERNEL, KERNEL))
    out = out + _attend_instruments(h, ip.at("attention"))[: len(x), :t]
    return out + _mlp(out, ip)


def activations(spec: np.ndarray, weights: Mapping[str, np.ndarray]) -> tuple:
    """Logits of the boundary (T,), part-name (T, 10) and downbeat (T,) heads for (4, T, 81)."""
    p = _Params(weights)
    x = np.stack([_embed(s, p.at("embeddings")) for s in spec.astype(np.float32)])
    _compiled_gelu()  # compiled once, before the threads all ask for it
    threads = _threads()
    # NumPy releases the GIL in the heavy parts, so the threads do run at the same time.
    with ThreadPoolExecutor(threads) if threads > 1 else contextlib.nullcontext() as pool:
        for i in range(DEPTH):
            x = _block(x, p.at(f"encoder.layers.{i}"), 2**i, pool.map if pool else map)
    x = _layer_norm(x, p.at("norm"))
    x = np.moveaxis(x, 0, 1).reshape(x.shape[1], -1)
    return (
        _linear(x, p.at("section_classifier.classifier"))[:, 0],
        _linear(x, p.at("function_classifier.classifier")),
        _linear(x, p.at("downbeat_classifier.classifier"))[:, 0],
    )


# ------------------------------------------------------------------------------ decoding
def _window_mean(x: np.ndarray, width: int) -> tuple[np.ndarray, np.ndarray]:
    """Mean of the ``width`` values before and after each position (silence past the ends)."""
    c = np.concatenate([[0.0], np.cumsum(x, dtype=np.float64)])
    i = np.arange(len(x))
    past = c[i] - c[np.maximum(i - width, 0)]
    future = c[np.minimum(i + 1 + width, len(x))] - c[i + 1]
    return past / width, future / width


def decode_parts(section_logits: np.ndarray, label_logits: np.ndarray) -> list[Part]:
    """Contiguous parts covering the whole song, named by their mean label probability."""
    prob = expit(section_logits)
    peaks = np.where(maximum_filter1d(prob, _LOCAL_MAX_FRAMES, mode="nearest") == prob, prob, 0)
    is_top = maximum_filter1d(peaks, 2 * _PEAK_WINDOW + 1, mode="constant") == peaks
    past, future = _window_mean(peaks, _PEAK_WINDOW)
    cuts = np.flatnonzero(is_top & (peaks > 0) & (peaks - (past + future) / 2 > 0))
    edges = [0, *(int(c) for c in cuts if c > 0), len(prob)]
    label_prob = softmax(label_logits, axis=1)
    parts = []
    for lo, hi in zip(edges, edges[1:], strict=False):
        mean = label_prob[lo:hi].mean(axis=0)
        parts.append(
            Part(lo / FPS, hi / FPS, LABELS[int(mean.argmax())], tuple(float(v) for v in mean))
        )
    return parts


def listen(
    stems: Mapping[str, np.ndarray], folds: list[Mapping[str, np.ndarray]]
) -> tuple[list[Part], np.ndarray]:
    """The song's parts, and how likely each frame (``FPS`` a second) is a downbeat.

    ``folds`` are one or more trained weight sets; their logits are averaged.
    """
    if not folds:
        raise ValueError("no model weights")
    spec = stem_spectrograms(stems)
    outs = [activations(spec, w) for w in folds]
    section, label, downbeat = (np.mean(head, axis=0) for head in zip(*outs, strict=True))
    return decode_parts(section, label), expit(downbeat)
