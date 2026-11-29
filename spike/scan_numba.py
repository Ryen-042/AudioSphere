"""Prototype: CPU selective scan compiled with Numba.

Drop-in for inworld.voice_isolation.scan.selective_scan on CPU tensors.
Same recurrence as scan.selective_scan_reference:
    h_t = exp(delta_t * a) * h_{t-1} + delta_t * b_t * u_t
    y_t = sum_n(c_t * h_t) + d * u_t        (then * silu(z) if gated)
"""
import numba
import numpy as np
import torch
from numba import njit, prange

CH_BLOCK = 32  # channels per parallel work item; keeps h[CH_BLOCK, S] in cache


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
    """Same contract as scan.selective_scan (CPU tensors only)."""
    u, delta, b, c = (t.float().contiguous() for t in (u, delta, b, c))
    a, d = a.float().contiguous(), d.float().contiguous()
    batch, frames, channels = u.shape
    states = a.shape[-1]
    y = torch.empty(batch, frames, channels, dtype=torch.float32)
    last = torch.empty(batch, channels, states, dtype=torch.float32)
    gated = z is not None
    zz = z.float().contiguous() if gated else u
    carrying = state is not None
    h0 = state.float().contiguous() if carrying else last
    _scan(u.numpy(), delta.numpy(), a.numpy(), b.numpy(), c.numpy(),
          d.numpy(), zz.numpy(), gated, h0.numpy(), carrying, y.numpy(),
          last.numpy())
    return y, last
