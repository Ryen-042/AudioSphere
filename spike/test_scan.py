"""Check the Numba scan against the repo's reference, then time both."""
import time

import torch
from inworld.voice_isolation import scan

import scan_numba

torch.manual_seed(0)


def make(batch, frames, channels, states=16):
    u = torch.randn(batch, frames, channels)
    delta = torch.nn.functional.softplus(torch.randn(batch, frames, channels))
    a = -torch.exp(torch.log(torch.arange(1, states + 1).float()).repeat(
        channels, 1) + 0.1 * torch.randn(channels, states))
    b = torch.randn(batch, frames, states)
    c = torch.randn(batch, frames, states)
    d = torch.randn(channels)
    z = torch.randn(batch, frames, channels)
    return u, delta, a, b, c, d, z


worst = 0.0
for (B, T, C) in [(1, 7, 5), (3, 130, 70), (2, 200, 1024)]:
    for gated in (False, True):
        for carry in (False, True):
            u, delta, a, b, c, d, z = make(B, T, C)
            zz = z if gated else None
            st = torch.randn(B, C, 16) if carry else None
            y0, h0 = scan.selective_scan_reference(u, delta, a, b, c, d, zz, st)
            y1, h1 = scan_numba.selective_scan(u, delta, a, b, c, d, zz, st)
            ey = (y0 - y1).abs().max().item() / (y0.abs().max().item() + 1e-9)
            eh = (h0 - h1).abs().max().item() / (h0.abs().max().item() + 1e-9)
            worst = max(worst, ey, eh)
            print(f"B{B} T{T} C{C} gated={gated} carry={carry}: "
                  f"rel err y={ey:.2e} h={eh:.2e}")
print(f"WORST relative error: {worst:.2e}")

# Timing at a realistic Mamba shape: 1024 inner channels, 16 states.
# Time-axis scan inside one 8 s chunk is 800 frames; band-axis scan is 46 frames.
for (B, T, C) in [(46, 800, 1024), (800, 46, 1024)]:
    u, delta, a, b, c, d, z = make(B, T, C)
    scan_numba.selective_scan(u[:1, :4], delta[:1, :4], a, b[:1, :4], c[:1, :4], d, z[:1, :4])
    t = time.time(); scan.selective_scan(u, delta, a, b, c, d, z); t_ref = time.time() - t
    t = time.time(); scan_numba.selective_scan(u, delta, a, b, c, d, z); t_nb = time.time() - t
    print(f"shape B{B} T{T} C{C}: torch {t_ref:.2f}s  numba {t_nb:.2f}s  "
          f"speedup {t_ref / t_nb:.1f}x")
