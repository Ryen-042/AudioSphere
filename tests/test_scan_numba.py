"""The compiled CPU scan must match the library's own reference scan."""

import pytest
import torch
from inworld.voice_isolation import scan

from audiosphere.engine import scan_numba


def make(batch, frames, channels, states=16, seed=0):
    g = torch.Generator().manual_seed(seed)
    u = torch.randn(batch, frames, channels, generator=g)
    delta = torch.nn.functional.softplus(
        torch.randn(batch, frames, channels, generator=g))
    base = torch.log(torch.arange(1, states + 1).float()).repeat(channels, 1)
    a = -torch.exp(base + 0.1 * torch.randn(channels, states, generator=g))
    b = torch.randn(batch, frames, states, generator=g)
    c = torch.randn(batch, frames, states, generator=g)
    d = torch.randn(channels, generator=g)
    z = torch.randn(batch, frames, channels, generator=g)
    return u, delta, a, b, c, d, z


@pytest.mark.parametrize("shape", [(1, 7, 5), (3, 130, 70), (2, 200, 1024)])
@pytest.mark.parametrize("gated", [False, True])
@pytest.mark.parametrize("carry", [False, True])
def test_matches_reference(shape, gated, carry):
    u, delta, a, b, c, d, z = make(*shape)
    z = z if gated else None
    state = torch.randn(shape[0], shape[2], 16) if carry else None
    y0, h0 = scan.selective_scan_reference(u, delta, a, b, c, d, z, state)
    y1, h1 = scan_numba.selective_scan(u, delta, a, b, c, d, z, state)
    assert (y0 - y1).abs().max() / y0.abs().max() < 1e-5
    assert (h0 - h1).abs().max() / h0.abs().max() < 1e-5


def test_carried_state_continues_a_split_sequence():
    """Two halves with the state carried equal one whole run (streaming)."""
    u, delta, a, b, c, d, z = make(2, 100, 32)
    whole, last = scan_numba.selective_scan(u, delta, a, b, c, d, z)
    first, mid = scan_numba.selective_scan(u[:, :40], delta[:, :40], a,
                                           b[:, :40], c[:, :40], d, z[:, :40])
    rest, end = scan_numba.selective_scan(u[:, 40:], delta[:, 40:], a,
                                          b[:, 40:], c[:, 40:], d, z[:, 40:],
                                          mid)
    assert torch.allclose(torch.cat((first, rest), 1), whole, atol=1e-5)
    assert torch.allclose(end, last, atol=1e-5)


def test_install_routes_cpu_only_and_is_idempotent():
    scan_numba.install()
    first = scan.selective_scan
    scan_numba.install()
    assert scan.selective_scan is first
    u, delta, a, b, c, d, z = make(1, 10, 8)
    y, _ = scan.selective_scan(u, delta, a, b, c, d, z)
    expected, _ = scan.selective_scan_reference(u, delta, a, b, c, d, z)
    assert torch.allclose(y, expected, atol=1e-5)
