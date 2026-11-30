import json
import os
import threading
import time

import numpy as np
import pytest
import soundfile

from audiosphere.api import Api
from audiosphere.engine.project import Clip
from conftest import ramp


class FakeIsolator:
    """Stands in for the model: voice = input, background = silence."""

    def __init__(self, gate: threading.Event | None = None):
        self.gate = gate

    def run(self, source, voice_path, background_path, job, start=0.0,
            end=None):
        job.report(0.1, "Isolating")
        if self.gate is not None:
            while not self.gate.wait(0.02):
                job.report(0.5)  # raises once cancelled
        data, rate = soundfile.read(source.path, dtype="float32")
        data = data[round(start * rate):None if end is None else round(end * rate)]
        soundfile.write(voice_path, data * 0.5, rate, subtype="FLOAT")
        soundfile.write(background_path, np.zeros_like(data), rate,
                        subtype="FLOAT")
        return {"voice": voice_path, "background": background_path}


class FakeSeparator:
    """Stands in for the stem models: vocals = half the input, music = the rest."""

    def __init__(self):
        self.calls = []

    def load(self, model_file):
        pass

    def run(self, model_file, source, vocals_path, music_path, job, start=0.0,
            end=None):
        self.calls.append((model_file, start, end))
        job.report(0.5, "Separating")
        time.sleep(0.2)  # a real model takes time; a speed of 0 would mean "not measured"
        data, rate = soundfile.read(source.path, dtype="float32")
        data = data[round(start * rate):None if end is None else round(end * rate)]
        soundfile.write(vocals_path, data * 0.5, rate, subtype="FLOAT")
        soundfile.write(music_path, data * 0.5, rate, subtype="FLOAT")
        return {"voice": vocals_path, "background": music_path}


def wait(api, job_id, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        state = api.get_job(job_id)
        if state["status"] not in ("running", "queued"):
            return state
        time.sleep(0.02)
    raise AssertionError("job did not finish")


@pytest.fixture
def api(tmp_path):
    return Api(isolator=FakeIsolator(), models_dir=tmp_path / "models")


@pytest.fixture
def imported(api, make_source):
    source = make_source(ramp(2.0), name="talk.wav")
    result = api._import_paths([source.path])
    return result["sources"][0]


def full_clip(info, **kw):
    return {"source": info["id"], "start": 0.0, "end": info["duration"],
            "gainDb": 0.0, **kw}


def test_import_reports_info_and_errors(api, make_source, tmp_path):
    good = make_source(ramp(1.0), name="a.wav")
    bad = tmp_path / "b.txt"
    bad.write_text("nope")
    result = api._import_paths([good.path, str(bad)])
    assert [s["name"] for s in result["sources"]] == ["a.wav"]
    assert result["sources"][0]["duration"] == pytest.approx(1.0, abs=1e-3)
    assert len(result["errors"]) == 1 and "b.txt" in result["errors"][0]


def test_importing_the_same_file_twice_reuses_the_source(api, make_source):
    source = make_source(ramp(1.0))
    first = api._import_paths([source.path])["sources"][0]
    second = api._import_paths([source.path])["sources"][0]
    assert first["id"] == second["id"]


def test_peaks_and_unknown_ids(api, imported):
    assert len(api.get_peaks(imported["id"])) == pytest.approx(400, abs=4)
    with pytest.raises(ValueError):
        api.get_peaks("s999")
    with pytest.raises(ValueError):
        api._start_export([{"source": "s999", "start": 0, "end": 1}], "wav",
                          "x.wav")


def test_export_job_writes_the_file(api, imported, tmp_path):
    out = str(tmp_path / "out.wav")
    job = api._start_export([full_clip(imported)], "wav", out)
    state = wait(api, job)
    assert state["status"] == "done" and state["result"] == {"path": out}
    assert state["progress"] == 1.0
    assert soundfile.info(out).duration == pytest.approx(2.0, abs=0.01)


def test_export_validates_before_starting(api, imported, tmp_path):
    with pytest.raises(ValueError):
        api._start_export([full_clip(imported, gainDb=99)], "wav",
                          str(tmp_path / "x.wav"))


def test_failed_export_reports_the_error(api, imported, tmp_path):
    job = api._start_export([full_clip(imported)], "wav",
                            str(tmp_path / "missing-dir" / "x.wav"))
    state = wait(api, job)
    assert state["status"] == "error" and state["error"]


def test_isolation_registers_voice_and_background(api, imported):
    state = wait(api, api.isolate(imported["id"]))
    assert state["status"] == "done"
    voice, background = state["result"]["voice"], state["result"]["background"]
    assert voice["name"] == "talk.wav (voice)"
    assert background["name"] == "talk.wav (background)"
    assert api.get_peaks(voice["id"])  # usable like any other source


def pcm(url):
    import http.client
    from urllib.parse import urlparse
    parts = urlparse(url)
    conn = http.client.HTTPConnection(parts.hostname, parts.port, timeout=30)
    conn.request("GET", parts.path)
    data = conn.getresponse().read()
    conn.close()
    return np.frombuffer(data[44:], dtype="<i2").astype(float)


def test_isolated_voice_remembers_its_origin(api, imported):
    assert imported["origin"] is None
    result = wait(api, api.isolate(imported["id"]))["result"]
    assert result["voice"]["origin"] == imported["id"]
    assert result["background"]["origin"] is None


def test_ab_preview_swaps_voice_for_original(api, imported):
    result = wait(api, api.isolate(imported["id"]))["result"]
    clips = [full_clip(result["voice"], gainDb=0.0)]
    processed = pcm(api.set_preview(clips, "processed"))
    original = pcm(api.set_preview(clips, "original"))
    assert len(processed) == len(original) > 90000
    # the fake isolator halves the level, so processed is half the original
    ratio = np.abs(processed).max() / np.abs(original).max()
    assert ratio == pytest.approx(0.5, abs=0.01)
    # a clip that was never isolated is unaffected by the mode
    plain = [full_clip(imported)]
    assert np.array_equal(pcm(api.set_preview(plain, "processed")),
                          pcm(api.set_preview(plain, "original")))


def test_voice_mix_blends_toward_the_original(api, imported):
    voice = wait(api, api.isolate(imported["id"]))["result"]["voice"]
    original = pcm(api.set_preview([full_clip(imported)], "processed"))

    def peak(wet, mode="processed"):
        clips = [full_clip(voice, wet=wet)]
        return np.abs(pcm(api.set_preview(clips, mode))).max() / np.abs(original).max()

    assert peak(1.0) == pytest.approx(0.5, abs=0.01)    # all voice (fake: half level)
    assert peak(0.5) == pytest.approx(0.75, abs=0.01)   # half voice, half original
    assert peak(0.0) == pytest.approx(1.0, abs=0.01)    # all original
    assert peak(0.5, "original") == pytest.approx(1.0, abs=0.01)  # A side ignores the mix
    # a clip that was never isolated has nothing to blend with
    assert np.array_equal(pcm(api.set_preview([full_clip(imported, wet=0.0)], "processed")),
                          original)


def test_preview_validates_its_input(api, imported):
    with pytest.raises(ValueError):
        api.set_preview([full_clip(imported)], "sideways")
    with pytest.raises(ValueError):
        api.set_preview([full_clip(imported, gainDb=99)], "processed")
    with pytest.raises(ValueError):
        api.set_preview([], "processed")


def test_origin_survives_a_project_round_trip(api, imported, tmp_path):
    result = wait(api, api.isolate(imported["id"]))["result"]
    clips = [full_clip(result["voice"])]
    path = str(tmp_path / "p.asproj")
    api._write_project(clips, path)
    fresh = Api(isolator=FakeIsolator())
    loaded = fresh._read_project(path)
    origins = {s["id"]: s["origin"] for s in loaded["sources"]}
    assert origins[result["voice"]["id"]] == imported["id"]
    assert origins[imported["id"]] is None
    # and A/B still works on the reopened project
    assert len(pcm(fresh.set_preview(loaded["clips"], "original"))) > 0


def test_a_dangling_origin_in_a_project_is_dropped(api, imported, tmp_path):
    path = str(tmp_path / "p.asproj")
    api._write_project([full_clip(imported)], path)
    document = json.loads(open(path, encoding="utf-8").read())
    document["sources"][0]["origin"] = "s999"
    open(path, "w", encoding="utf-8").write(json.dumps(document))
    loaded = Api(isolator=FakeIsolator())._read_project(path)
    assert loaded["sources"][0]["origin"] is None


def test_cancelling_a_job(make_source):
    gate = threading.Event()
    api = Api(isolator=FakeIsolator(gate))
    source = make_source(ramp(1.0))
    info = api._import_paths([source.path])["sources"][0]
    job = api.isolate(info["id"])
    time.sleep(0.1)
    api.cancel_job(job)
    assert wait(api, job)["status"] == "cancelled"


def test_project_round_trip(api, imported, make_source, tmp_path):
    other = api._import_paths([make_source(ramp(1.0), name="b.wav").path
                               ])["sources"][0]
    clips = [full_clip(imported, end=1.0, gainDb=-3.0), full_clip(other)]
    path = str(tmp_path / "p.asproj")
    api._write_project(clips, path)

    fresh = Api(isolator=FakeIsolator())
    loaded = fresh._read_project(path)
    assert loaded["clips"] == clips
    assert {s["id"]: s["name"] for s in loaded["sources"]} == {
        imported["id"]: "talk.wav", other["id"]: "b.wav"}
    # ids keep counting past the restored ones
    newer = fresh._import_paths([make_source(ramp(1.0), name="c.wav").path
                                 ])["sources"][0]
    assert newer["id"] not in (imported["id"], other["id"])


class Dialogs:
    """Stands in for the native window: answers file dialogs from a queue."""

    def __init__(self, *answers):
        self.answers = list(answers)

    def create_file_dialog(self, *args, **kwargs):
        return self.answers.pop(0)


def missing_project(api, imported, make_source, tmp_path, names):
    """A saved project whose files named ``names`` were then moved away."""
    infos = [
        api._import_paths([make_source(ramp(1.0), name=n).path])["sources"][0]
        for n in names
    ]
    path = str(tmp_path / "p.asproj")
    api._write_project([full_clip(imported)] + [full_clip(i) for i in infos],
                       path)
    moved = tmp_path / "moved"
    moved.mkdir()
    for n in names:
        (tmp_path / n).rename(moved / n)
    return path, moved


def test_project_with_missing_files_loads_nothing_and_lists_them(
        api, imported, tmp_path, make_source):
    path, _ = missing_project(api, imported, make_source, tmp_path,
                              ["victim.wav"])
    fresh = Api(isolator=FakeIsolator())
    keep = fresh._import_paths([make_source(ramp(1.0), name="keep.wav").path
                                ])["sources"][0]
    result = fresh._read_project(path)
    assert [m["name"] for m in result["missing"]] == ["victim.wav"]
    assert "sources" not in result
    assert fresh.get_peaks(keep["id"])  # registry untouched


def test_relink_finds_the_file_and_its_neighbours(api, imported, tmp_path,
                                                  make_source):
    path, moved = missing_project(api, imported, make_source, tmp_path,
                                  ["a.wav", "b.wav"])
    fresh = Api(isolator=FakeIsolator())
    fresh._attach(Dialogs(str(moved / "a.wav")))
    first = fresh._read_project(path)
    assert [m["name"] for m in first["missing"]] == ["a.wav", "b.wav"]
    result = fresh.relink(first["missing"][0]["id"])
    # b.wav sat beside a.wav, so one answer resolves both
    assert "missing" not in result and len(result["sources"]) == 3
    assert len(result["clips"]) == 3
    assert fresh.get_peaks(result["sources"][1]["id"])
    with pytest.raises(ValueError):  # nothing is pending any more
        fresh.relink(first["missing"][0]["id"])


def test_relink_cancelled_or_wrong_keeps_waiting(api, imported, tmp_path,
                                                 make_source):
    path, moved = missing_project(api, imported, make_source, tmp_path,
                                  ["a.wav"])
    fresh = Api(isolator=FakeIsolator())
    missing = fresh._read_project(path)["missing"]
    fresh._attach(
        Dialogs(None, str(tmp_path / "nope.wav"), str(moved / "a.wav")))
    assert fresh.relink(missing[0]["id"])["missing"] == missing  # cancelled
    assert fresh.relink(missing[0]["id"])["missing"] == missing  # not a file
    with pytest.raises(ValueError):
        fresh.relink("s999")
    assert "sources" in fresh.relink(missing[0]["id"])  # the right one


def test_relink_without_a_pending_project_is_refused(api):
    api._attach(Dialogs(None))
    with pytest.raises(ValueError):
        api.relink("s1")


@pytest.mark.parametrize("document", [
    {"version": 2, "sources": [], "clips": []},
    {"version": 1, "sources": "x", "clips": []},
    {"version": 1, "sources": [{"id": "../evil", "path": "x"}], "clips": []},
    {"version": 1, "sources": [], "clips": []},
    ["not", "a", "dict"],
])
def test_malformed_projects_are_refused(api, tmp_path, document):
    path = tmp_path / "p.asproj"
    path.write_text(json.dumps(document))
    with pytest.raises(ValueError):
        api._read_project(str(path))


def test_unreadable_project_file_is_refused(api, tmp_path):
    path = tmp_path / "p.asproj"
    path.write_text("{not json")
    with pytest.raises(ValueError):
        api._read_project(str(path))


class DropWindow:
    """Captures what the engine pushes to the page."""

    def __init__(self):
        self.scripts = []

    def evaluate_js(self, script):
        self.scripts.append(script)

    def detail(self):
        prefix = "{detail: "
        script = self.scripts[-1]
        return json.loads(script[script.index(prefix) + len(prefix):-3])


def drop(*paths):
    return {"dataTransfer": {"files": [{"name": p, "pywebviewFullPath": p} for p in paths]}}


def test_dropped_audio_is_imported_and_reported_to_the_page(api, make_source, tmp_path):
    window = DropWindow()
    api._attach(window)
    good = make_source(ramp(1.0), name="drop.wav").path
    junk = tmp_path / "notes.txt"
    junk.write_text("not audio")
    api._on_drop(drop(good, str(junk)))
    detail = window.detail()["imported"]
    assert [s["name"] for s in detail["sources"]] == ["drop.wav"]
    assert len(detail["errors"]) == 1 and "notes.txt" in detail["errors"][0]
    assert "audiosphere:drop" in window.scripts[-1]


def test_dropped_project_opens_unless_a_job_is_running(api, imported, tmp_path):
    path = str(tmp_path / "p.asproj")
    api._write_project([full_clip(imported)], path)
    window = DropWindow()
    fresh = Api(isolator=FakeIsolator(threading.Event()))  # its jobs wait on the gate
    fresh._attach(window)
    fresh._on_drop(drop(path))
    assert "sources" in window.detail()["opened"]

    job = fresh.isolate(window.detail()["opened"]["sources"][0]["id"])
    fresh._on_drop(drop(path))
    assert "Wait for the running tasks" in window.detail()["error"]
    fresh._isolator.gate.set()
    wait(fresh, job)


def test_drops_without_files_do_nothing(api):
    window = DropWindow()
    api._attach(window)
    for event in ({}, {"dataTransfer": {}}, {"dataTransfer": {"files": [{"name": "x"}]}}):
        api._on_drop(event)
    assert window.scripts == []


def test_generated_files_are_flagged_and_exportable_without_the_timeline(
        api, imported, tmp_path):
    assert imported["generated"] is False  # imports are not "generated"
    result = wait(api, api.isolate(imported["id"]))["result"]
    assert result["voice"]["generated"] and result["background"]["generated"]

    out = tmp_path / "voice-out.wav"
    asked = {}

    class Save:
        def create_file_dialog(self, kind, **kwargs):
            asked.update(kwargs)
            return str(out)

    api._attach(Save())
    job = wait(api, api.export_source(result["voice"]["id"], "wav"))
    assert job["status"] == "done"
    # a voice file's name loses the imported file's extension: "x.wav (voice)" -> "x (voice).wav"
    assert asked["save_filename"].endswith(" (voice).wav") and ".wav (" not in asked["save_filename"]
    data, _ = soundfile.read(str(out), dtype="float32")
    assert len(data) > 90000
    expected, _ = soundfile.read(api._source(result["voice"]["id"]).path, dtype="float32")
    assert np.abs(data[:len(expected)] - expected[:len(data)]).max() < 1e-3  # whole file, untouched

    with pytest.raises(ValueError):
        api.export_source("s999", "wav")
    with pytest.raises(ValueError):
        api.export_source(result["voice"]["id"], "xyz")


def test_a_library_file_can_be_auditioned_without_the_timeline(api, imported):
    samples = pcm(api.preview_source(imported["id"]))
    original, _ = soundfile.read(api._source(imported["id"]).path, dtype="float32")
    assert abs(len(samples) - len(original)) <= 2
    assert np.abs(samples[:1000] / 32768 - original[:1000]).max() < 1e-3
    # it does not disturb the timeline's own preview stream
    timeline = api.set_preview([full_clip(imported)], "processed")
    for _ in range(6):
        api.preview_source(imported["id"])
    assert len(pcm(timeline)) == len(samples)
    with pytest.raises(ValueError):
        api.preview_source("s999")


def test_isolating_a_part_keeps_ab_and_the_mix_aligned(api, imported):
    start, end = 0.5, 1.5
    job = wait(api, api.isolate_parts([{"source": imported["id"], "start": start, "end": end}]))
    assert job["status"] == "done"
    voice = job["result"]["parts"][0]["voice"]
    assert voice["duration"] == pytest.approx(end - start, abs=0.01)
    assert voice["origin"] == imported["id"] and "0:00.5" in voice["name"]

    original, rate = soundfile.read(api._source(imported["id"]).path, dtype="float32")
    piece = original[round(start * rate):round(end * rate)]
    clip = [full_clip(voice)]

    def stream(wet, mode="processed"):
        got = pcm(api.set_preview([{**clip[0], "wet": wet}], mode)) / 32768
        n = min(len(got), len(piece))
        return got[100:n - 100], piece[100:n - 100]  # skip the edges

    for wet, mode, factor in ((1.0, "processed", 0.5), (1.0, "original", 1.0),
                              (0.5, "processed", 0.75), (0.0, "processed", 1.0)):
        got, expected = stream(wet, mode)
        assert np.abs(got - expected * factor).max() < 2e-4, (wet, mode)


def test_part_origin_offsets_survive_a_project_round_trip(api, imported, tmp_path):
    job = wait(api, api.isolate_parts([{"source": imported["id"], "start": 0.25, "end": 0.75}]))
    voice = job["result"]["parts"][0]["voice"]
    path = str(tmp_path / "p.asproj")
    api._write_project([full_clip(voice, wet=0.5)], path)
    fresh = Api(isolator=FakeIsolator())
    loaded = fresh._read_project(path)
    original, rate = soundfile.read(fresh._source(imported["id"]).path, dtype="float32")
    got = pcm(fresh.set_preview(loaded["clips"], "original")) / 32768
    want = original[round(0.25 * rate):round(0.75 * rate)]
    n = min(len(got), len(want))
    assert np.abs(got[100:n - 100] - want[100:n - 100]).max() < 2e-4


def test_isolate_parts_validates_and_reports_progress_per_part(api, imported):
    with pytest.raises(ValueError):
        api.isolate_parts([{"source": "s999", "start": 0, "end": 1}])
    with pytest.raises(ValueError):
        api.isolate_parts([])
    two = [{"source": imported["id"], "start": 0, "end": 0.5},
           {"source": imported["id"], "start": 1, "end": 1.5}]
    job = wait(api, api.isolate_parts(two))
    assert job["status"] == "done" and len(job["result"]["parts"]) == 2


def test_combining_clips_renders_one_new_library_file(api, make_source, tmp_path):
    a = api._import_paths([make_source(ramp(1.0), name="a.wav").path])["sources"][0]
    b = api._import_paths([make_source(ramp(0.5) * -1, name="b.wav").path])["sources"][0]
    clips = [full_clip(a, gainDb=-6.0), {**full_clip(b), "start": 0.1, "end": 0.4}]
    job = wait(api, api.combine_clips(clips))
    assert job["status"] == "done"
    made = job["result"]["source"]
    assert made["name"] == "Combined 1" and made["generated"] is True
    assert made["duration"] == pytest.approx(1.0 + 0.3, abs=0.01)
    data, rate = soundfile.read(api._source(made["id"]).path, dtype="float32")
    first, _ = soundfile.read(api._source(a["id"]).path, dtype="float32")
    assert np.abs(data[300:rate - 400] - first[300:rate - 400] * 10 ** (-6 / 20)).max() < 1e-5
    other, _ = soundfile.read(api._source(b["id"]).path, dtype="float32")
    assert np.abs(data[rate + 400:rate + 1000] - other[round(0.1 * rate) + 400:round(0.1 * rate) + 1000]).max() < 1e-5
    with pytest.raises(ValueError):
        api.combine_clips([full_clip(a)])  # one clip is nothing to combine


def test_isolation_methods_describe_themselves(api):
    methods = {m["id"]: m for m in api.isolation_methods()}
    assert set(methods) == {"clean-voice", "separate-best", "separate-fast"}
    for method in methods.values():
        assert method["name"] and method["summary"] and method["does"]
        assert method["pros"] and method["cons"]
        assert method["cpuSecondsPerSecond"] > 0
        assert "model_file" not in method and "modelFile" not in method
    # best quality is the slower of the two stem separators
    assert (methods["separate-best"]["cpuSecondsPerSecond"] >
            methods["separate-fast"]["cpuSecondsPerSecond"])


def test_isolate_with_a_stem_model_names_and_routes_the_outputs(imported, make_source):
    separator = FakeSeparator()
    api = Api(isolator=FakeIsolator(), separator=separator)
    info = api._import_paths([make_source(ramp(2.0), name="song.wav").path])["sources"][0]
    job = wait(api, api.isolate(info["id"], "separate-best"))
    assert job["status"] == "done"
    assert separator.calls == [("vocals_mel_band_roformer.ckpt", 0.0, None)]
    assert job["result"]["voice"]["name"] == "song.wav (vocals)"
    assert job["result"]["background"]["name"] == "song.wav (music)"
    assert api._origin[job["result"]["voice"]["id"]] == info["id"]


def test_isolate_parts_with_a_stem_model_processes_only_that_range(make_source):
    separator = FakeSeparator()
    api = Api(isolator=FakeIsolator(), separator=separator)
    info = api._import_paths([make_source(ramp(2.0), name="song.wav").path])["sources"][0]
    job = wait(api, api.isolate_parts(
        [{"source": info["id"], "start": 0.5, "end": 1.25}], "separate-fast"))
    assert separator.calls == [("Kim_Vocal_2.onnx", 0.5, 1.25)]
    part = job["result"]["parts"][0]
    assert part["voice"]["name"].endswith("(vocals)")
    assert part["background"]["name"].endswith("(music)")
    assert part["voice"]["duration"] == pytest.approx(0.75, abs=0.01)
    assert part["voice"]["originOffset"] == pytest.approx(0.5)  # where it sits in the original
    assert info["originOffset"] == 0.0


def test_unknown_isolation_method_is_rejected(api, imported):
    with pytest.raises(ValueError, match="Unknown isolation method"):
        api.isolate(imported["id"], "magic")
    with pytest.raises(ValueError, match="Unknown isolation method"):
        api.isolate_parts([{"source": imported["id"], "start": 0, "end": 1}], "magic")


@pytest.fixture
def custom_api(tmp_path, make_source):
    """An Api with two added models, and a song 8 s long imported."""
    models = tmp_path / "models"
    models.mkdir()
    (models / "mine.onnx").write_bytes(b"x")
    (models / "lonely.ckpt").write_bytes(b"x")
    separator = FakeSeparator()
    api = Api(isolator=FakeIsolator(), separator=separator, models_dir=models)
    t = np.arange(8 * 44100) / 44100  # the rate the models work at
    tone = 0.4 * np.sin(2 * np.pi * 220 * t)
    song = make_source(np.stack([tone, tone], axis=1), rate=44100, name="song.wav")
    info = api._import_paths([song.path])["sources"][0]
    return api, separator, info, models


def test_added_models_are_listed_and_can_isolate(custom_api):
    api, separator, info, _ = custom_api
    listed = {m["id"]: m for m in api.isolation_methods()}
    assert listed["custom:mine.onnx"]["custom"]
    assert listed["custom:mine.onnx"]["cpuSecondsPerSecond"] is None
    assert listed["custom:lonely.ckpt"]["problem"]
    job = wait(api, api.isolate(info["id"], "custom:mine.onnx"))
    assert job["status"] == "done" and separator.calls == [("mine.onnx", 0.0, None)]
    assert job["result"]["voice"]["name"] == "song.wav (vocals)"
    with pytest.raises(ValueError, match="settings file"):
        api.isolate(info["id"], "custom:lonely.ckpt")


def test_benchmark_saves_facts_and_a_description(custom_api):
    api, separator, info, models = custom_api
    job = wait(api, api.benchmark_model(info["id"], "custom:mine.onnx"))
    assert job["status"] == "done", job
    method = {m["id"]: m for m in job["result"]["methods"]}["custom:mine.onnx"]
    assert method["cpuSecondsPerSecond"] > 0 and method["pros"] and method["cons"]
    facts = json.loads((models / "mine.onnx.json").read_text("utf-8"))["facts"]
    assert facts["clipSeconds"] == 8.0 and facts["reconstructionDb"] < -60
    assert facts["vocalsShare"] == 0.5
    assert separator.calls == [("mine.onnx", 0.0, 8.0)]
    assert "song" not in json.dumps(facts)  # nothing about the person's files is kept


def test_benchmark_refuses_what_cannot_be_tested(custom_api, make_source):
    api, _, info, _ = custom_api
    with pytest.raises(ValueError, match="models you added"):
        api.benchmark_model(info["id"], "separate-fast")
    with pytest.raises(ValueError, match="settings file"):
        api.benchmark_model(info["id"], "custom:lonely.ckpt")
    short = api._import_paths([make_source(ramp(2.0), name="short.wav").path])["sources"][0]
    job = wait(api, api.benchmark_model(short["id"], "custom:mine.onnx"))
    assert job["status"] == "error" and "at least" in job["error"]


def test_a_pasted_description_replaces_the_text_but_not_the_measurements(custom_api):
    api, _, info, _ = custom_api
    with pytest.raises(ValueError, match="Test the model first"):
        api.description_prompt("custom:mine.onnx")
    wait(api, api.benchmark_model(info["id"], "custom:mine.onnx"))
    assert "mine.onnx" in api.description_prompt("custom:mine.onnx")
    before = {m["id"]: m for m in api.isolation_methods()}["custom:mine.onnx"]
    reply = json.dumps({"name": "Mine", "summary": "s", "does": "d",
                        "pros": ["p"], "cons": ["c"]})
    after = {m["id"]: m for m in api.apply_description("custom:mine.onnx", reply)}["custom:mine.onnx"]
    assert after["name"] == "Mine" and after["pros"] == ["p"]
    assert after["cpuSecondsPerSecond"] == before["cpuSecondsPerSecond"]
    with pytest.raises(ValueError):
        api.apply_description("custom:mine.onnx", "nothing useful")
    assert {m["id"]: m for m in api.isolation_methods()}["custom:mine.onnx"]["name"] == "Mine"


def test_export_at_another_speed_is_shorter_and_bad_speeds_fail_early(api, imported, tmp_path):
    out = str(tmp_path / "fast.wav")
    state = wait(api, api._start_export([full_clip(imported)], "wav", out, 2.0))
    assert state["status"] == "done"
    assert soundfile.info(out).duration == pytest.approx(1.0, abs=0.06)
    with pytest.raises(ValueError, match="Speed must be"):
        api._start_export([full_clip(imported)], "wav", out, 5.0)


def test_layers_preview_checks_what_it_is_given(api, imported):
    source = imported["id"]
    url = api.preview_layers([{"source": source, "offset": 0}, {"source": source, "offset": 0.5}], 3.0)
    assert url.startswith("http://127.0.0.1:")
    for layers, duration in [
        ([], 3.0), ("x", 3.0), ([{"source": source}] * 7, 3.0), ([{"source": "s999"}], 3.0),
        ([{"source": 5}], 3.0), (["s1"], 3.0), ([{"source": source, "offset": -1}], 3.0),
        ([{"source": source, "offset": 4}], 3.0), ([{"source": source, "offset": True}], 3.0),
        ([{"source": source}], 0), ([{"source": source}], "3"), ([{"source": source}], 10 ** 6),
    ]:
        with pytest.raises(ValueError):
            api.preview_layers(layers, duration)


def test_a_file_can_be_removed_from_the_library_unless_others_come_from_it(api, imported):
    result = wait(api, api.isolate(imported["id"]))["result"]
    voice = result["voice"]["id"]
    with pytest.raises(ValueError, match="made from this file"):
        api.remove_source(imported["id"])
    api.remove_source(voice)
    with pytest.raises(ValueError):
        api.get_peaks(voice)
    api.remove_source(imported["id"])  # nothing depends on it any more
    assert set(api._sources) == {result["background"]["id"]}
    with pytest.raises(ValueError, match="Unknown"):
        api.remove_source(imported["id"])


def fresh_api():
    return Api(isolator=FakeIsolator())


def test_a_history_entry_is_a_project_that_keeps_updating(api, imported):
    assert api.history() == [] and api.recovery_info() is None
    api.autosave([full_clip(imported)])
    api.autosave([full_clip(imported), full_clip(imported)])  # same project: updated, not added
    [entry] = api.history()
    assert entry["title"] == "talk.wav" and entry["modified"] > 0 and entry["dirty"] and not entry["saved"]

    for expected in (2, 1, 1):  # opening it again and again never adds entries
        again = fresh_api()
        opened = again.open_history(entry["id"])
        assert len(opened["clips"]) == expected and opened["dirty"] is True
        again.autosave(opened["clips"][:1])
        assert [e["id"] for e in again.history()] == [entry["id"]]
    assert len(fresh_api().open_history(entry["id"])["clips"]) == 1  # the edits went into that entry


def test_a_new_project_gets_its_own_entry(api, imported, make_source):
    api.autosave([full_clip(imported)])
    assert api.new_project() is True
    assert api._sources == {} and api._dirty is False
    other = api._import_paths([make_source(ramp(1.0), name="other.wav").path])["sources"][0]
    api.autosave([full_clip(other)])
    assert [e["title"] for e in api.history()] == ["other.wav", "talk.wav"]


def test_saving_links_the_file_to_the_entry_and_reopening_continues_it(api, imported, tmp_path):
    path = str(tmp_path / "episode.asproj")
    api._attach(Dialogs(path))
    api.autosave([full_clip(imported)])
    api.save_project([full_clip(imported)])
    [entry] = api.history()  # saving did not add an entry
    assert entry["saved"] and entry["file"] == "episode" and not entry["dirty"]

    again = fresh_api()
    again._attach(Dialogs(path))
    opened = again.open_project()
    assert opened["dirty"] is False and "note" not in opened
    again.autosave(opened["clips"] + opened["clips"])  # editing continues the same entry
    assert [e["id"] for e in again.history()] == [entry["id"]]
    assert again.history()[0]["dirty"] and again.history()[0]["file"] == "episode"


def test_a_saved_file_with_newer_autosaved_edits_opens_those(api, imported, tmp_path):
    path = str(tmp_path / "episode.asproj")
    api._attach(Dialogs(path))
    api.save_project([full_clip(imported)])
    api.autosave([full_clip(imported), full_clip(imported)])  # edited after saving
    again = fresh_api()
    again._attach(Dialogs(path))
    opened = again.open_project()
    assert len(opened["clips"]) == 2 and opened["dirty"] is True and "newer" in opened["note"]
    assert len(again.history()) == 1


def test_a_saved_project_without_an_entry_gets_one_when_opened(api, imported, tmp_path):
    path = str(tmp_path / "plain.asproj")
    api._write_project([full_clip(imported)], path)
    again = fresh_api()
    again._attach(Dialogs(path))
    opened = again.open_project()
    assert opened["dirty"] is False
    assert [(e["title"], e["file"]) for e in again.history()] == [("talk.wav", "plain")]


def test_unsaved_work_is_offered_once_at_start_up(api, imported, tmp_path):
    api.autosave([full_clip(imported)])
    [entry] = api.history()
    first = fresh_api().recovery_info()
    assert first["id"] == entry["id"] and "offered" not in first
    assert fresh_api().recovery_info() is None  # already offered
    api.autosave([full_clip(imported)])  # edited again: offered again next time
    assert fresh_api().recovery_info()["id"] == entry["id"]
    api._attach(Dialogs(str(tmp_path / "x.asproj")))
    api.save_project([full_clip(imported)])  # saved: nothing unsaved to offer
    assert fresh_api().recovery_info() is None


def test_the_history_keeps_only_the_newest_projects(api, imported, make_source):
    api.set_prefs({"historyLimit": 5})
    for number in range(7):
        api.new_project()
        api._import_paths([make_source(ramp(0.5), name=f"n{number}.wav").path])
        api.autosave([full_clip(api._info(next(iter(api._sources.values()))))])
        time.sleep(0.02)
    assert [e["title"] for e in api.history()] == [f"n{n}.wav" for n in (6, 5, 4, 3, 2)]


def test_entries_can_be_deleted_one_at_a_time_or_all(api, imported):
    api.autosave([full_clip(imported)])
    [entry] = api.history()
    api.delete_history(entry["id"])
    api.delete_history(entry["id"])  # already gone: not an error
    assert api.history() == []
    api.autosave([full_clip(imported)])  # the project carries on in a new entry
    assert len(api.history()) == 1
    api.clear_history()
    assert api.history() == []
    for bad in ("../x", "", None, "20260101-000000-zzzzzz"):
        with pytest.raises(ValueError):
            api.open_history(bad)


def test_autosave_can_be_switched_off(api, imported):
    asked = []

    class Window:
        def create_confirmation_dialog(self, title, message):
            asked.append(title)
            return False

    api._attach(Window())
    api.set_dirty(True)
    assert api._on_closing() is True and asked == []  # autosave keeps the work: no question
    api.set_prefs({"autosave": False})
    api.autosave([full_clip(imported)])
    assert api.history() == []  # nothing is written
    assert api._on_closing() is False and asked == ["Unsaved changes"]  # the work would be lost: asks
    assert api.open_project() is None  # declined: the file dialog is never reached
    api.set_dirty(False)
    assert api._on_closing() is True


def test_the_old_single_recovery_file_becomes_a_history_entry(api, imported):
    from audiosphere.paths import recovery_file
    document = api._document([full_clip(imported)], api._sources_snapshot(), title="talk.wav", clean=False)
    recovery_file().write_text(json.dumps(document), encoding="utf-8")
    [entry] = api.history()
    assert entry["title"] == "talk.wav" and entry["dirty"] and not recovery_file().exists()


def test_preferences_have_defaults_and_refuse_bad_values(api):
    assert api.get_prefs() == {"autosave": True, "historyLimit": 20, "libraryWidth": 320,
                               "libraryHidden": False, "trackHeight": None, "exportFormat": "wav",
                               "exportSpeed": 1.0, "exportLoudness": None, "exportMono": False, "exportDetails": True,
                               "exportBitrate": None, "exportPreset": "custom",
                               "theme": "system", "isolateMethod": "", "silenceMin": 0.4, "silenceKeep": 0.15, "shortcuts": {}}
    assert api.set_prefs({"exportFormat": "mp3", "exportLoudness": -16, "exportBitrate": "64k"})["exportFormat"] == "mp3"
    for bad in ({"exportFormat": "aiff"}, {"exportLoudness": 5}, {"exportBitrate": "1k"}, {"exportSpeed": 9}, {"exportPreset": "x"}):
        with pytest.raises(ValueError):
            api.set_prefs(bad)
    assert api.set_prefs({"shortcuts": {"split": "Ctrl+K"}, "theme": "light"})["shortcuts"] == {"split": "Ctrl+K"}
    for bad in ({"theme": "pink"}, {"shortcuts": {"bad key": "S"}}, {"shortcuts": {"split": 5}}, {"silenceMin": 0}, {"isolateMethod": 3}):
        with pytest.raises(ValueError):
            api.set_prefs(bad)
    assert api.set_prefs({"libraryWidth": 400, "trackHeight": 250})["libraryWidth"] == 400
    assert api.set_prefs({"trackHeight": None})["trackHeight"] is None
    for bad in ({"libraryWidth": 10}, {"autosave": "yes"}, {"nope": 1}, {"historyLimit": True}, "x"):
        with pytest.raises(ValueError):
            api.set_prefs(bad)
    assert api.get_prefs()["libraryWidth"] == 400  # a refused request changes nothing


def test_files_made_by_isolate_remember_what_they_came_from(api, imported, tmp_path):
    result = wait(api, api.isolate(imported["id"]))["result"]
    assert result["voice"]["madeFrom"] == result["background"]["madeFrom"] == imported["id"]
    assert result["background"]["origin"] is None  # only the voice compares with its original
    path = str(tmp_path / "grouped.asproj")
    api._write_project([full_clip(imported)], path)
    reopened = Api(isolator=FakeIsolator())._read_project(path)
    made = {s["name"]: s["madeFrom"] for s in reopened["sources"]}
    assert made["talk.wav (background)"] == imported["id"]


def test_files_can_be_grouped_and_ungrouped_without_leaving_the_library(api, imported, make_source):
    other = api._import_paths([make_source(ramp(1.0), name="other.wav").path])["sources"][0]
    third = api._import_paths([make_source(ramp(1.0), name="third.wav").path])["sources"][0]
    api.set_group(other["id"], imported["id"])
    api.set_group(third["id"], other["id"])
    assert api._info(api._source(other["id"]))["madeFrom"] == imported["id"]
    with pytest.raises(ValueError, match="own members"):
        api.set_group(imported["id"], third["id"])  # would make a loop
    with pytest.raises(ValueError, match="own members"):
        api.set_group(imported["id"], imported["id"])
    with pytest.raises(ValueError, match="Unknown"):
        api.set_group(other["id"], "s99")
    api.set_group(other["id"], None)
    assert api._info(api._source(other["id"]))["madeFrom"] is None
    assert api._source(other["id"])  # still in the library
    api.set_group(other["id"], imported["id"])
    api.remove_source(imported["id"])  # the group's parent goes: its members stand alone
    assert api._info(api._source(other["id"]))["madeFrom"] is None


class SaveTo(Dialogs):
    """Answers the save dialog with a path (the export tests need nothing else)."""


def test_export_applies_the_options_and_reports_presets(api, imported, tmp_path):
    names = [p["id"] for p in api.export_presets()]
    assert names == ["podcast", "voice", "streaming", "archive"]
    assert all(set(p) >= {"name", "description", "format", "loudness", "mono", "bitrate"} for p in api.export_presets())
    out = str(tmp_path / "level.wav")
    api._attach(Dialogs(out))
    job = api.export_audio([full_clip(imported)], "wav", 1.0, {"loudness": -23, "mono": True})
    assert wait(api, job)["status"] == "done"
    data, _ = soundfile.read(out)
    assert data.ndim == 1  # mono
    for bad in ({"loudness": 5}, {"bitrate": "x"}, {"nope": 1}):
        with pytest.raises(ValueError):
            api.export_audio([full_clip(imported)], "wav", 1.0, bad)  # refused before any dialog


def test_the_loudness_can_be_measured_as_a_job(api, imported):
    state = wait(api, api.measure_loudness([full_clip(imported)]))
    assert state["status"] == "done"
    assert set(state["result"]) == {"integrated", "truePeak", "range"}
    assert all(isinstance(v, float) or v is None for v in state["result"].values())


def test_every_library_file_can_be_exported_into_a_folder(api, imported, make_source, tmp_path):
    other = api._import_paths([make_source(ramp(1.0), name="other.wav").path])["sources"][0]
    api._names[other["id"]] = "talk.mp3"  # the same name as talk.wav once the extension is gone
    folder = tmp_path / "out"
    folder.mkdir()
    (folder / "talk.wav").write_bytes(b"already here")
    api._attach(Dialogs(str(folder)))
    job = api.export_library([imported["id"], other["id"], imported["id"]], "wav")  # a repeat is ignored
    state = wait(api, job)
    assert state["status"] == "done" and state["result"]["done"] == 2 and state["result"]["failed"] == []
    assert sorted(p.name for p in folder.iterdir()) == ["talk (2).wav", "talk (3).wav", "talk.wav"]
    assert (folder / "talk.wav").read_bytes() == b"already here"  # never overwritten
    api._attach(Dialogs(None))
    assert api.export_library([imported["id"]], "wav") is None  # the dialog was cancelled
    for bad in ([], "x", ["s999"], ["s1"] * 0):
        with pytest.raises(ValueError):
            api.export_library(bad, "wav")


def test_library_names_become_valid_file_names(api, imported):
    api._names[imported["id"]] = 'Calling me home [0:00.0–0:30.9] (vocals)'
    assert api._file_stem(imported["id"]) == 'Calling me home [0_00.0–0_30.9] (vocals)'  # no colons in a file name
    api._names[imported["id"]] = 'a<b>c:d/e.mp3'
    assert api._file_stem(imported["id"]) == "a_b_c_d_e"
    api._names[imported["id"]] = "talk.wav (voice)"
    assert api._file_stem(imported["id"]) == "talk (voice)"


def test_compared_methods_name_their_results_by_method(api, imported):
    from audiosphere.engine import methods
    plain = wait(api, api.isolate(imported["id"]))["result"]
    assert plain["voice"]["name"] == "talk.wav (voice)"  # one method: names as before
    compared = wait(api, api.isolate(imported["id"], methods.CLEAN_VOICE, True))["result"]
    assert compared["voice"]["name"] == "talk.wav (voice \u00b7 Voice Isolator)"
    assert compared["background"]["name"] == "talk.wav (background \u00b7 Voice Isolator)"
    parts = wait(api, api.isolate_parts([{"source": imported["id"], "start": 0.0, "end": 1.0}], methods.CLEAN_VOICE, True))
    assert parts["result"]["parts"][0]["voice"]["name"].endswith("(voice \u00b7 Voice Isolator)")
    assert compared["voice"]["madeFrom"] == imported["id"]  # grouped under the file like any other result
    assert compared["voice"]["id"] != plain["voice"]["id"]  # a second result in the same second is a new file, not the first one


def test_every_method_has_a_short_name_for_comparing():
    from audiosphere.engine import methods
    assert [m.short for m in methods.METHODS.values()] == ["Voice Isolator", "RoFormer", "MDX-Net"]


DETAILS = {"title": "Episode 12", "artist": "The Host", "album": "Season 2", "albumArtist": "", "year": "2026",
           "track": "3", "genre": "Speech", "comment": ""}


def tagged_file(make_source, tmp_path, name="tagged.mp3", **details):
    """An mp3 with details and a cover, as a file on disk (to import)."""
    from audiosphere.engine import tags
    from audiosphere.engine.project import Clip
    from audiosphere.engine.render import render
    from tests.test_tags import picture
    src = make_source(ramp(1.0))
    path = str(tmp_path / name)
    render([Clip(src.id, 0.0, 1.0)], {src.id: src}, path, "mp3", tags={**DETAILS, **details},
           cover=tags.normalize_cover(picture(800, 600)))
    return path


def test_the_first_imported_file_gives_the_project_its_details(api, make_source, tmp_path):
    assert api.get_metadata() == {"fields": {k: "" for k in DETAILS}, "cover": None, "from": None}
    first = tagged_file(make_source, tmp_path, "first.mp3")
    second = tagged_file(make_source, tmp_path, "second.mp3", title="Another", artist="Someone")
    api._import_paths([first])
    meta = api.get_metadata()
    assert meta["fields"] == DETAILS and meta["from"] == "first.mp3"
    assert meta["cover"].startswith("data:image/jpeg;base64,")
    api._import_paths([second])  # the project already has details: not replaced
    assert api.get_metadata()["fields"]["title"] == "Episode 12"
    assert api.metadata_from(api._import_paths([second])["sources"][0]["id"])["fields"]["title"] == "Another"  # on request
    with pytest.raises(ValueError, match="no title"):
        api.metadata_from(api._import_paths([make_source(ramp(0.5), name="plain.wav").path])["sources"][0]["id"])


def test_details_can_be_edited_and_the_cover_chosen_or_removed(api, make_source, tmp_path):
    from tests.test_tags import picture
    api.set_metadata({"title": "Mine", "artist": "Me"})
    assert api.get_metadata()["fields"]["title"] == "Mine" and api.get_metadata()["fields"]["album"] == ""
    for bad in ({"nope": "x"}, {"title": 5}, {"title": "x" * 501}):
        with pytest.raises(ValueError):
            api.set_metadata(bad)
    image = tmp_path / "cover.png"
    image.write_bytes(picture(1800, 1800, "png"))
    api._attach(Dialogs(str(image)))
    assert api.choose_cover()["cover"].startswith("data:image/jpeg;base64,")
    api._attach(Dialogs(None))
    assert api.choose_cover()["cover"] is not None  # cancelling keeps it
    assert api.remove_cover()["cover"] is None
    notapicture = tmp_path / "x.png"
    notapicture.write_bytes(b"not a picture")
    api._attach(Dialogs(str(notapicture)))
    with pytest.raises(Exception, match="picture"):
        api.choose_cover()


def test_details_belong_to_the_project_and_travel_with_it(api, imported, make_source, tmp_path):
    api._import_paths([tagged_file(make_source, tmp_path)])
    path = str(tmp_path / "p.asproj")
    api._write_project([full_clip(imported)], path)
    again = Api(isolator=FakeIsolator())
    again._read_project(path)
    assert again.get_metadata() == api.get_metadata()  # fields, cover and origin
    api.autosave([full_clip(imported)])  # the history entry carries them too
    entry = Api(isolator=FakeIsolator())
    entry.open_history(entry.history()[0]["id"])
    assert entry.get_metadata()["fields"]["title"] == "Episode 12"
    assert api.new_project() and api.get_metadata()["cover"] is None and api.get_metadata()["fields"]["title"] == ""
    broken = json.loads((tmp_path / "p.asproj").read_text("utf-8"))
    broken["metadata"] = {"fields": {"bogus": 1}, "cover": "!!not base64!!", "from": 5}
    (tmp_path / "broken.asproj").write_text(json.dumps(broken), "utf-8")
    Api(isolator=FakeIsolator())._read_project(str(tmp_path / "broken.asproj"))  # a damaged part is left out, not an error


def test_export_writes_the_details_unless_told_not_to(api, imported, make_source, tmp_path):
    from audiosphere.engine import tags
    api._import_paths([tagged_file(make_source, tmp_path)])
    out = str(tmp_path / "with.mp3")
    api._attach(Dialogs(out))
    assert wait(api, api.export_audio([full_clip(imported)], "mp3"))["status"] == "done"
    assert tags.read_tags(out)["title"] == "Episode 12" and tags.read_cover(out) is not None
    out2 = str(tmp_path / "without.mp3")
    api._attach(Dialogs(out2))
    assert wait(api, api.export_audio([full_clip(imported)], "mp3", 1.0, {"details": False}))["status"] == "done"
    assert tags.read_tags(out2) == tags.empty_fields() and tags.read_cover(out2) is None
    with pytest.raises(ValueError):
        api.export_audio([full_clip(imported)], "mp3", 1.0, {"details": "yes"})


def test_a_library_file_exports_with_its_own_details_and_a_voice_with_its_originals(api, make_source, tmp_path):
    from audiosphere.engine import tags
    tagged = api._import_paths([tagged_file(make_source, tmp_path, title="Original title")])["sources"][0]
    plain = api._import_paths([make_source(ramp(1.0), name="plain.wav").path])["sources"][0]
    voice = wait(api, api.isolate(tagged["id"]))["result"]["voice"]
    folder = tmp_path / "out"
    folder.mkdir()
    api._attach(Dialogs(str(folder)))
    state = wait(api, api.export_library([tagged["id"], plain["id"], voice["id"]], "mp3"))
    assert state["status"] == "done" and state["result"]["failed"] == []
    found = {p.stem: tags.read_tags(str(p))["title"] for p in folder.glob("*.mp3")}
    assert found["tagged"] == "Original title" and found["plain"] == ""
    assert found["tagged (voice)"] == "Original title"  # made from it: its details
    single = str(tmp_path / "voice.mp3")
    api._attach(Dialogs(single))
    assert wait(api, api.export_source(voice["id"], "mp3"))["status"] == "done"
    assert tags.read_tags(single)["title"] == "Original title" and tags.read_cover(single) is not None


class Confirming(Dialogs):
    """File dialogs plus a yes/no question that records what was asked."""

    def __init__(self, answer, *files):
        super().__init__(*files)
        self.answer, self.asked = answer, []

    def create_confirmation_dialog(self, title, message):
        self.asked.append((title, message))
        return self.answer


def test_the_library_shows_what_an_imported_files_details_say(api, make_source, tmp_path):
    tagged = api._import_paths([tagged_file(make_source, tmp_path)])["sources"][0]
    plain = api._import_paths([make_source(ramp(0.5), name="plain.wav").path])["sources"][0]
    assert tagged["details"] == "Episode 12 — The Host" and plain["details"] is None
    voice = wait(api, api.isolate(tagged["id"]))["result"]["voice"]
    assert voice["details"] is None  # made by the app: the original's are shown for it


def test_an_imported_files_details_can_be_read_and_written_into_the_file(api, make_source, tmp_path):
    from audiosphere.engine import tags
    path = tagged_file(make_source, tmp_path)
    source = api._import_paths([path])["sources"][0]
    shown = api.file_details(source["id"])
    assert shown["fields"]["title"] == "Episode 12" and shown["cover"] and shown["writable"] and shown["reason"] is None

    window = Confirming(True)
    api._attach(window)
    new = {**DETAILS, "title": "Fixed title", "artist": "Right Artist"}
    done = api.write_file_details(source["id"], new, None)  # the cover is removed as well
    assert done["saved"] is True and window.asked[0][0] == "Change the file?" and path in window.asked[0][1]
    assert tags.read_tags(path)["title"] == "Fixed title" and tags.read_cover(path) is None
    assert done["file"]["fields"]["artist"] == "Right Artist" and done["file"]["cover"] is None
    assert api._tag_lines[source["id"]] == "Fixed title — Right Artist"  # the library line follows
    # the project's details came from this file, so they follow it
    assert done["metadata"]["fields"]["title"] == "Fixed title" and done["metadata"]["cover"] is None


def test_writing_into_a_file_asks_first_and_is_careful(api, make_source, tmp_path):
    from audiosphere.engine import tags
    from tests.test_tags import picture
    path = tagged_file(make_source, tmp_path)
    source = api._import_paths([path])["sources"][0]
    before = open(path, "rb").read()
    api._attach(Confirming(False))
    assert api.write_file_details(source["id"], {**DETAILS, "title": "No"}) == {"saved": False}
    assert open(path, "rb").read() == before  # declined: nothing changed
    api._attach(Confirming(True))
    for bad in ({"nope": 1}, {"title": 5}):
        with pytest.raises(ValueError):
            api.write_file_details(source["id"], bad)
    with pytest.raises(ValueError, match="not valid"):
        api.write_file_details(source["id"], DETAILS, "data:image/jpeg;base64,####")
    with pytest.raises(ValueError, match="not valid"):
        api.write_file_details(source["id"], DETAILS, "somewhere/else.jpg")
    import base64
    new_cover = "data:image/jpeg;base64," + base64.b64encode(tags.normalize_cover(picture(120, 90))).decode()
    api.write_file_details(source["id"], DETAILS, new_cover)
    assert tags.jpeg_size(tags.read_cover(path)) == (120, 90)
    voice = wait(api, api.isolate(source["id"]))["result"]["voice"]
    with pytest.raises(ValueError, match="made by AudioSphere"):
        api.file_details(voice["id"])
    with pytest.raises(ValueError, match="Only files you imported"):
        api.write_file_details(voice["id"], DETAILS)


def test_a_file_that_cannot_be_rewritten_says_why_and_a_running_task_blocks_it(api, imported, make_source, tmp_path):
    import shutil
    mp4 = tmp_path / "clip.mp4"
    shutil.copy(tagged_file(make_source, tmp_path, "t.mp3"), mp4)
    source = api._import_paths([str(mp4)])["sources"][0]
    shown = api.file_details(source["id"])
    assert shown["writable"] is False and "cannot be changed" in shown["reason"]
    api._attach(Confirming(True))
    with pytest.raises(ValueError, match="cannot be changed"):
        api.write_file_details(source["id"], DETAILS)
    # the details can still be used for exports, without touching the file
    assert api.use_file_details(source["id"], {**DETAILS, "title": "Only for export"})["fields"]["title"] == "Only for export"
    assert api.get_metadata()["from"] == "clip.mp4" and api.get_metadata()["cover"] is not None  # "keep": the file's own cover

    import threading
    release = threading.Event()
    api._jobs.start("export", lambda job: release.wait(5))
    try:
        with pytest.raises(ValueError, match="running tasks"):
            api.write_file_details(imported["id"], DETAILS)
    finally:
        release.set()


def test_a_picture_can_be_chosen_without_changing_anything_yet(api, tmp_path):
    from tests.test_tags import picture
    image = tmp_path / "cover.png"
    image.write_bytes(picture(900, 900, "png"))
    api._attach(Dialogs(str(image)))
    assert api.choose_picture().startswith("data:image/jpeg;base64,") and api.get_metadata()["cover"] is None
    api._attach(Dialogs(None))
    assert api.choose_picture() is None


def test_clip_names_are_checked(api, imported):
    from audiosphere.engine.project import parse_clips
    sources = api._sources_snapshot()
    assert parse_clips([full_clip(imported, name="Intro")], sources)
    for bad in (5, "x" * 121):
        with pytest.raises(ValueError):
            parse_clips([full_clip(imported, name=bad)], sources)


def test_markers_are_checked_sorted_and_saved_in_projects(api, imported, tmp_path):
    assert api.set_markers([{"time": 5, "name": " B "}, {"time": 1.23456, "name": "A"}, {"time": 5.004, "name": "dup"}]) == [
        {"time": 1.235, "name": "A"}, {"time": 5.0, "name": "B"}]
    for bad in ([{"time": -1, "name": "x"}], [{"time": 1, "name": 3}], "x", [{"time": float("nan"), "name": ""}],
                [{"time": 1, "name": "x"}] * 201):
        with pytest.raises(ValueError):
            api.set_markers(bad)
    assert len(api.get_markers()) == 2  # a refused request changes nothing
    document = api._document([full_clip(imported)], api._sources_snapshot())
    assert document["markers"] == api.get_markers()
    chapters = api._chapters({"chapters": True}, [Clip(imported["id"], 0.0, 2.0)], 2.0, None)
    assert chapters == [(0.6175, "A")]  # B is past the end of the timeline
    assert api._chapters({}, [Clip(imported["id"], 0.0, 2.0)], 1.0, None) == []


def test_the_project_follows_the_most_complete_file_until_the_person_edits(api, make_source, tmp_path):
    from audiosphere.engine import tags
    from audiosphere.engine.project import Clip
    from audiosphere.engine.render import render
    src = make_source(ramp(1.0))
    bare = str(tmp_path / "bare.mp3")
    render([Clip(src.id, 0.0, 1.0)], {src.id: src}, bare, "mp3", tags={"title": "Only a title"})
    api._import_paths([bare])
    assert api.get_metadata()["from"] == "bare.mp3" and api.get_metadata()["cover"] is None
    rich = tagged_file(make_source, tmp_path, "rich.mp3", comment="Notes")
    api._import_paths([rich])  # more details, and a cover: the project now follows it
    meta = api.get_metadata()
    assert meta["from"] == "rich.mp3" and meta["fields"]["comment"] == "Notes" and meta["cover"]
    api._import_paths([bare])  # fewer details: nothing changes
    assert api.get_metadata()["from"] == "rich.mp3"
    api.set_metadata({**meta["fields"], "title": "Mine"})  # the person's own edit is never replaced
    richer = tagged_file(make_source, tmp_path, "richer.mp3", comment="More", genre="Speech", year="2020")
    api._import_paths([richer])
    assert api.get_metadata()["fields"]["title"] == "Mine" and api.get_metadata()["from"] == "rich.mp3"


def test_a_project_saved_without_details_takes_those_of_its_files_when_opened(api, make_source, tmp_path):
    source = api._import_paths([tagged_file(make_source, tmp_path, "rich.mp3", comment="Notes")])["sources"][0]
    document = api._document([full_clip(source)], api._sources_snapshot())
    document["metadata"] = {"fields": {}, "cover": None, "from": None}  # as saved before details existed
    api._open_document(document, {})
    meta = api.get_metadata()
    assert meta["fields"]["comment"] == "Notes" and meta["cover"] and meta["from"] == "rich.mp3"
