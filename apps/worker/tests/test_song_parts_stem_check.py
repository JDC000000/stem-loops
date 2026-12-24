"""Part names checked against the stems: no vocals, a guitar or piano lead, a quiet groove."""

import numpy as np
import pytest

from worker.structure import parts, stem_check
from worker.structure.stem_check import checked_name, part_sound, window_power

SR = 2000
STEMS = ("vocals", "drums", "bass", "guitar", "keys", "other")
FULL = {"vocals": 0.3, "drums": 0.3, "bass": 0.3, "guitar": 0.1, "keys": 0.1, "other": 0.05}


def _song(*spans, sec=10):
    """Noise stems: each span is {stem: level}; a stem left out is silent."""
    rng = np.random.default_rng(0)
    n = sec * SR
    return {
        s: np.concatenate([rng.normal(0, 1, n) * span.get(s, 0) for span in spans]).astype(
            np.float32
        )
        for s in STEMS
    }


def _sound(third, song=FULL):
    stems = _song(song, song, third, song, song)
    return part_sound(window_power(stems, SR), 20, 30)


def test_a_sung_part_keeps_its_name_and_score():
    sound = _sound(FULL)
    assert sound.vocals == 1 and sound.lead is None
    for label in ("verse", "chorus", "bridge"):
        assert checked_name(label, 0.9, sound) == (label, 0.9)


@pytest.mark.parametrize(("sung", "label"), [(0.1, "instrumental"), (0.2, "verse")])
def test_a_few_words_do_not_make_a_part_sung(sung, label):
    sound = stem_check.PartSound(sung, has_vocals=True, drop_db=0, rhythm=0.5, lead=None)
    assert checked_name("verse", 0.9, sound)[0] == label


@pytest.mark.parametrize("stem", ["guitar", "keys"])
def test_a_guitar_or_piano_lead_with_no_vocals_is_a_solo(stem):
    sound = _sound({**FULL, "vocals": 0, stem: 0.4})
    assert sound.vocals == 0 and sound.lead == stem
    assert checked_name("verse", 0.9, sound) == ("solo", 0.5)
    assert checked_name("instrumental", 0.4, sound) == ("solo", 0.4)
    assert checked_name("solo", 0.9, sound) == ("solo", 0.9), "agreeing keeps the score"


def test_quiet_drums_and_bass_only_is_a_breakdown():
    sound = _sound({"drums": 0.2, "bass": 0.2})
    assert sound.drop_db > 3 and sound.rhythm > 0.99
    assert checked_name("verse", 0.9, sound) == ("breakdown", 0.5)
    assert checked_name("breakdown", 0.7, sound) == ("breakdown", 0.7)


def test_drums_and_bass_alone_is_a_breakdown_at_any_volume():
    sound = _sound({"drums": 0.4, "bass": 0.4})
    assert sound.drop_db < 3
    assert checked_name("chorus", 0.9, sound) == ("breakdown", 0.5)


def test_mostly_drums_and_bass_is_a_breakdown_only_when_quiet():
    mostly = {"drums": 1.0, "bass": 1.0, "other": 0.5}  # 0.89 of the energy
    loud = _sound({s: 0.3 * v for s, v in mostly.items()})
    quiet = _sound({s: 0.15 * v for s, v in mostly.items()})
    assert checked_name("verse", 0.9, loud) == ("instrumental", 0.5)
    assert checked_name("verse", 0.9, quiet) == ("breakdown", 0.5)


def test_a_sung_solo_or_breakdown_is_only_a_guess():
    for label in ("solo", "breakdown", "instrumental"):
        assert checked_name(label, 0.9, _sound(FULL)) == (label, 0.5)


def test_intro_and_outro_are_never_renamed():
    for label in ("intro", "outro"):
        assert checked_name(label, 0.9, _sound({"drums": 0.2, "bass": 0.2})) == (label, 0.9)


def test_a_song_with_no_singer_keeps_the_models_names():
    band = {**FULL, "vocals": 0.0005}  # what separation leaves behind
    sound = _sound(band, song=band)
    assert not sound.has_vocals
    assert checked_name("chorus", 0.9, sound) == ("chorus", 0.9)


def test_silence_does_not_break_the_check():
    sound = part_sound(window_power(_song({}), SR), 0, 10)
    assert checked_name("verse", 0.9, sound) == ("verse", 0.9)


def test_check_names_changes_only_the_name_and_score():
    stems = _song(FULL, {**FULL, "vocals": 0, "guitar": 0.4}, FULL)
    before = [
        {"start_sec": s, "end_sec": s + 10, "label": n, "confidence": 0.9}
        for s, n in ((0, "verse"), (10, "bridge"), (20, "chorus"))
    ]
    after = parts.check_names(before, window_power(stems, SR))
    assert [p["label"] for p in after] == ["verse", "solo", "chorus"]
    assert after[1] == {**before[1], "label": "solo", "confidence": stem_check.GUESS_CONFIDENCE}


def test_a_part_that_starts_at_the_very_end_is_measured_on_the_last_window():
    power = {n: np.ones(40) for n in ("vocals", "drums", "bass", "guitar", "keys", "other")}
    sound = stem_check.part_sound(power, 19.99, 20.0)
    assert sound.vocals == 1.0 and sound.rhythm == pytest.approx(2 / 6)


def test_an_unsung_solo_with_no_lead_keeps_the_models_name_and_score():
    sound = stem_check.PartSound(0.0, has_vocals=True, drop_db=0, rhythm=0.5, lead=None)
    for label in ("solo", "instrumental", "breakdown"):
        assert stem_check.checked_name(label, 0.9, sound) == (label, 0.9)


def test_a_stem_30_db_under_its_loud_passages_is_not_heard():
    power = np.array([1.0] * 10 + [1e-3] * 10)
    assert stem_check._heard(power, power).tolist() == [True] * 10 + [False] * 10


def test_a_louder_keyboard_pad_or_other_stem_means_no_guitar_solo():
    sound = _sound({**FULL, "vocals": 0, "guitar": 0.4, "other": 1.5})
    assert sound.lead is None


def test_a_leads_usual_level_is_measured_only_where_it_plays():
    power = {n: np.full(40, 0.01) for n in STEMS}
    power["guitar"] = np.array([1e-9] * 25 + [1.0] * 15)
    assert part_sound(power, 15, 20).lead is None


@pytest.mark.parametrize(("drop_db", "silent"), [(-24, False), (-26, True)])
def test_silence_is_25_db_under_the_loud_passages(drop_db, silent):
    power = {"other": np.array([1.0] * 20 + [10 ** (drop_db / 10)] * 20)}
    assert stem_check.is_silent(power, 10, 20) is silent


def test_silence_is_judged_on_all_the_stems_together():
    power = {n: np.array([1.0] * 20 + [0.0] * 20) for n in STEMS}
    power["guitar"][20:] = 0.01  # 28 dB under the six together, 20 dB under any one
    assert stem_check.is_silent(power, 10, 20)
    power["guitar"][20:] = 1.0
    assert not stem_check.is_silent(power, 10, 20)


def test_one_loud_click_does_not_make_the_rest_silent():
    power = {"other": np.array([1000.0] + [1.0] * 19 + [0.1] * 20)}
    assert not stem_check.is_silent(power, 10, 20)


@pytest.mark.parametrize(("heard", "silent"), [(4, True), (5, False)])
def test_a_part_heard_in_a_fifth_of_it_is_still_silent(heard, silent):
    power = {"other": np.array([1.0] * (20 + heard) + [0.0] * (20 - heard))}
    assert stem_check.is_silent(power, 10, 20) is silent


def test_silence_is_judged_on_the_whole_mix_and_a_fifth_of_the_part():
    quiet = 10**-2.2  # 22 dB under the usual loud level
    # One loud click does not set the level the part is measured against.
    click = {"other": np.array([1.0] * 39 + [100.0] + [quiet] * 20)}
    assert stem_check.is_silent(click, 20, 30) is False
    # One stem alone at -20 dB is 27 dB under five stems playing together.
    full = {n: np.array([1.0] * 20 + [0.0] * 20) for n in ("drums", "bass", "other", "vocals")}
    full["guitar"] = np.array([1.0] * 20 + [0.01] * 20)
    assert stem_check.is_silent(full, 10, 20) is True
    # Music in a fifth of the part is still silence; in a quarter of it, it is a part.
    fifth = {"other": np.array([1.0] * 22 + [0.0] * 8)}
    assert stem_check.is_silent(fifth, 10, 15) is True
    quarter = {"other": np.array([1.0] * 23 + [0.0] * 9)}
    assert stem_check.is_silent(quarter, 10, 16) is False


@pytest.mark.parametrize("lead", ["guitar", None])
@pytest.mark.parametrize(
    ("label", "confidence", "song_vocals", "name"),
    [
        ("solo", 0.59, 0.24, "instrumental"),  # the tune of an instrumental song
        ("solo", 0.6, 0.24, "solo"),  # the model is sure
        ("solo", 0.59, 0.25, "solo"),  # a sung song
        ("instrumental", 0.9, 0.24, "instrumental"),
    ],
)
def test_a_weak_solo_in_a_song_with_little_singing_is_instrumental(
    lead, label, confidence, song_vocals, name
):
    sound = stem_check.PartSound(0.0, True, 0, 0.5, lead, song_vocals)
    found = checked_name(label, confidence, sound)
    kept = name == label
    assert found == (name, confidence if kept else stem_check.GUESS_CONFIDENCE)


def test_a_lead_makes_a_solo_only_in_a_sung_song():
    for song_vocals, name in ((0.24, "instrumental"), (0.25, "solo")):
        sound = stem_check.PartSound(0.0, True, 0, 0.5, "guitar", song_vocals)
        assert checked_name("verse", 0.9, sound) == (name, 0.5)


def test_the_share_of_the_song_that_is_sung_is_measured_over_the_whole_song():
    quiet = {**FULL, "vocals": 0}
    stems = _song(FULL, quiet, quiet, quiet, quiet)
    assert part_sound(window_power(stems, SR), 20, 30).song_vocals == pytest.approx(0.2)


def test_a_song_nobody_sings_in_follows_the_same_rule():
    for lead in ("guitar", None):
        sound = stem_check.PartSound(0.0, False, 0, 0.5, lead, 0.0)
        assert checked_name("solo", 0.59, sound) == ("instrumental", 0.5)
        assert checked_name("solo", 0.3, sound) == ("instrumental", 0.3)
        assert checked_name("solo", 0.6, sound) == ("solo", 0.6)
        assert checked_name("verse", 0.5, sound) == ("verse", 0.5)
        assert checked_name("verse", 0.9, sound) == ("verse", 0.9)
        assert checked_name("breakdown", 0.4, sound) == ("breakdown", 0.4)


def test_drums_and_bass_alone_is_a_breakdown_before_anything_else_in_a_song_with_little_singing():
    sound = stem_check.PartSound(0.0, True, 0, 0.96, None, 0.1)
    assert checked_name("solo", 0.4, sound) == ("breakdown", 0.4)


def test_a_weak_solo_someone_sings_in_keeps_its_name_in_a_song_with_little_singing():
    sound = stem_check.PartSound(0.5, True, 0, 0.5, "guitar", 0.2)
    assert checked_name("solo", 0.4, sound) == ("solo", 0.4)


def test_a_part_measured_without_the_song_share_is_treated_as_a_sung_song():
    sound = stem_check.PartSound(0.0, True, 0, 0.5, "guitar")
    assert checked_name("verse", 0.9, sound) == ("solo", 0.5)
