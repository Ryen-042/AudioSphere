"""Models people add to the models folder, and the text that describes them."""

import json

import pytest

from audiosphere.engine import benchmark, custom, methods

FACTS = {
    "device": "cpu", "clipSeconds": 20.0, "loadSeconds": 2.0, "secondsPerSecond": 2.0,
    "cpuSecondsPerSecond": 2.0, "sizeMb": 64, "reconstructionDb": -45.0,
    "vocalsShare": 0.4, "testedOn": "2026-11-24",
}
GOOD = {
    "name": "Tiny Vocals", "summary": "Splits songs.", "does": "Separates vocals.",
    "pros": ["Fast"], "cons": ["Rough"],
}


@pytest.fixture
def folder(tmp_path):
    for name in ("a.onnx", "b.ckpt", "c.ckpt", "c.yaml", "Kim_Vocal_2.onnx", "notes.txt"):
        (tmp_path / name).write_bytes(b"x")
    return tmp_path


def test_scan_lists_the_added_models_only(folder):
    found = {m.id: m for m in custom.scan(folder)}
    assert set(found) == {"custom:a.onnx", "custom:b.ckpt", "custom:c.ckpt"}
    assert found["custom:a.onnx"].problem is None
    assert "b.yaml" in found["custom:b.ckpt"].problem  # a .ckpt needs its settings file
    assert found["custom:c.ckpt"].problem is None
    for method in found.values():
        assert method.custom and method.cpu_seconds_per_second is None
        assert method.outputs == ("vocals", "music") and method.cons


@pytest.mark.parametrize("bad", [
    "a.onnx", "custom:../a.onnx", "custom:sub/a.onnx", "custom:notes.txt",
    "custom:missing.onnx", "custom:Kim_Vocal_2.onnx", "custom:",
])
def test_ids_that_are_not_an_added_model_file_are_refused(folder, bad):
    with pytest.raises(ValueError, match="Unknown isolation method"):
        custom.get(folder, bad)


def test_a_saved_description_and_speed_come_back(folder):
    custom.write(folder, "a.onnx", GOOD, FACTS)
    method = custom.get(folder, "custom:a.onnx")
    assert method.name == "Tiny Vocals" and method.pros == ("Fast",)
    assert method.cpu_seconds_per_second == 2.0
    assert method.describe()["cpuSecondsPerSecond"] == 2.0


def test_a_damaged_or_hand_edited_sidecar_falls_back_to_the_generic_text(folder):
    custom.sidecar(folder, "a.onnx").write_text("{not json")
    assert custom.get(folder, "custom:a.onnx").cpu_seconds_per_second is None
    bad = dict(GOOD, pros="not a list")
    custom.sidecar(folder, "a.onnx").write_text(
        json.dumps({"description": bad, "facts": {"cpuSecondsPerSecond": -3}}))
    method = custom.get(folder, "custom:a.onnx")
    assert method.name == "Custom – a" and method.cpu_seconds_per_second is None


@pytest.mark.parametrize("change", [
    {"name": 5}, {"name": ""}, {"name": "x" * 51}, {"does": "a\x07b"},
    {"pros": []}, {"pros": ["a"] * 5}, {"cons": "no"}, {"cons": [1]},
])
def test_descriptions_are_checked(change):
    with pytest.raises(ValueError):
        custom.clean_description({**GOOD, **change})
    with pytest.raises(ValueError):
        custom.clean_description("text")


def test_description_whitespace_is_tidied():
    assert custom.clean_description({**GOOD, "name": "  A \n  B "})["name"] == "A B"


def test_an_ai_reply_with_chatter_and_a_code_fence_is_accepted():
    reply = "Sure! Here you go:\n```json\n" + json.dumps(GOOD) + "\n```\nHope it helps."
    assert benchmark.parse_ai_reply(reply)["name"] == "Tiny Vocals"


@pytest.mark.parametrize("reply", ["no braces here", "{broken: json}", "{\"name\": \"x\"}"])
def test_an_unusable_ai_reply_says_why(reply):
    with pytest.raises(ValueError):
        benchmark.parse_ai_reply(reply)


@pytest.mark.parametrize("change", [
    {}, {"cpuSecondsPerSecond": 9.0, "secondsPerSecond": 9.0},
    {"cpuSecondsPerSecond": 4.0}, {"cpuSecondsPerSecond": None, "device": "cuda"},
    {"sizeMb": 900}, {"reconstructionDb": -5.0}, {"vocalsShare": 0.99},
])
def test_the_written_description_is_always_valid(change):
    facts = {**FACTS, **change}
    for name in ("m.onnx", "x" * 200 + ".ckpt"):
        described = benchmark.describe(name, facts)
        assert custom.clean_description(described) == described
        assert described["pros"] and described["cons"]


def test_the_description_reflects_what_was_measured():
    fast = benchmark.describe("m.onnx", FACTS)
    assert any("Faster than both" in p for p in fast["pros"])
    assert any("Small model file" in p for p in fast["pros"])
    slow = benchmark.describe("m.onnx", {**FACTS, "cpuSecondsPerSecond": 9.0, "sizeMb": 900})
    assert any("Slower" in c for c in slow["cons"]) and any("Large" in c for c in slow["cons"])


def test_the_ai_prompt_carries_the_measurements_and_the_reply_format():
    prompt = benchmark.ai_prompt("my_model.onnx", FACTS)
    for text in ("my_model.onnx", "2.0 seconds of processing", "64 MB", "-45.0 dB",
                 "40%", str(methods.METHODS["separate-best"].cpu_seconds_per_second),
                 '"pros"', "Do not invent"):
        assert text in prompt
