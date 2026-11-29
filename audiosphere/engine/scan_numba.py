"""Compiled CPU selective scan for the voice isolator.

The library's CPU fallback runs the Mamba recurrence frame by frame in plain
PyTorch. This is the same recurrence compiled with Numba: about 2-5x faster on
the scan itself and ~1.5x end to end on a laptop CPU, matching the library's
reference scan to float32 rounding (relative error ~2e-7).

    h_t = exp(delta_t * a) * h_{t-1} + delta_t * b_t * u_t
    y_t = sum_n(c_t * h_t) + d * u_t          (times silu(z) when gated)
"""

import os

from audiosphere.paths import data_dir

# Must be set before numba is imported: the install dir may be read-only.
os.environ.setdefault("NUMBA_CACHE_DIR", str(data_dir() / "numba-cache"))

import numpy as np  # noqa: E402  (after the env var, deliberately)
import torch  # noqa: E402
from numba import njit, prange  # noqa: E402

CH_BLOCK = 32  # channels per parallel work item; keeps the state in cache


@njit(parallel=True, fastmath=True, cache=True)
def _scan(u, delta, a, b, c, d, z, gated, h0, carrying, y, last):
    batch, frames, channels = u.shape
    states = a.shape[1]
    blocks = (channels + CH_BLOCK - 1) // CH_BLOCK
    for item in prange(batch * blocks):
        row = item // blocks
        c0 = (item % blocks) * CH_BLOCK
        c1 = min(c0 + CH_BLOCK, channels)
        n_ch = c1 - c0
        h = np.zeros((n_ch, states), dtype=np.float32)
        if carrying:
            for k in range(n_ch):
                for n in range(states):
                    h[k, n] = h0[row, c0 + k, n]
        for t in range(frames):
            for k in range(n_ch):
                ch = c0 + k
                step = delta[row, t, ch]
                x = u[row, t, ch]
                drive = step * x
                acc = np.float32(0.0)
                for n in range(states):
                    hn = np.exp(step * a[ch, n]) * h[k, n] + drive * b[row, t, n]
                    h[k, n] = hn
                    acc += hn * c[row, t, n]
                out = acc + x * d[ch]
                if gated:
                    g = z[row, t, ch]
                    out = out * (g / (np.float32(1.0) + np.exp(-g)))
                y[row, t, ch] = out
        for k in range(n_ch):
            for n in range(states):
                last[row, c0 + k, n] = h[k, n]


def selective_scan(u, delta, a, b, c, d, z=None, state=None):
    """Same contract as ``inworld.voice_isolation.scan.selective_scan`` (CPU)."""
    u, delta, b, c = (t.float().contiguous() for t in (u, delta, b, c))
    a, d = a.float().contiguous(), d.float().contiguous()
    batch, frames, channels = u.shape
    y = torch.empty(batch, frames, channels, dtype=torch.float32)
    last = torch.empty(batch, channels, a.shape[-1], dtype=torch.float32)
    gated = z is not None
    gate = z.float().contiguous() if gated else u
    carrying = state is not None
    carried = state.float().contiguous() if carrying else last
    _scan(u.numpy(), delta.numpy(), a.numpy(), b.numpy(), c.numpy(), d.numpy(),
          gate.numpy(), gated, carried.numpy(), carrying, y.numpy(),
          last.numpy())
    return y, last


def install() -> None:
    """Routes CPU scans through the compiled kernel; other devices unchanged."""
    from inworld.voice_isolation import scan  # pylint: disable=import-outside-toplevel

    if getattr(scan.selective_scan, "_audiosphere", False):
        return
    original = scan.selective_scan

    def routed(u, delta, a, b, c, d, z=None, state=None):
        if u.device.type == "cpu":
            return selective_scan(u, delta, a, b, c, d, z, state)
        return original(u, delta, a, b, c, d, z, state)

    routed._audiosphere = True  # type: ignore[attr-defined]
    scan.selective_scan = routed
