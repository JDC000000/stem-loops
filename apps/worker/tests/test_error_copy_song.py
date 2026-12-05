"""#586: the worker's stored ``user_message`` strings say "song", never "track".

The job page shows the stored sentence verbatim, and the rest of the product says "song"
(#561/#577). Each of the five sentences is pinned in full, so a regression of any single
noun fails here. Rows already stored keep their old text; this changes new rows only.
"""

from worker.errors import (
    ExtractionFailedError,
    SeparationFailedError,
    UploadFailedError,
    UploadTooLongError,
)


def test_separation_failed_says_song():
    assert (
        SeparationFailedError.user_message
        == "Stem separation failed for this song. Try a different song."
    )


def test_extraction_failed_says_song_twice():
    assert ExtractionFailedError.user_message == (
        "This song is too short or has no steady beat. Try a longer song with a clear beat."
    )


def test_upload_failed_says_add_the_song_again():
    assert UploadFailedError.user_message == (
        "We separated your stems but couldn't save them. Add the song again to retry."
    )


def test_upload_too_long_default_says_song():
    # Production default: no injected limit, the class-level sentence.
    assert UploadTooLongError().user_message == (
        "That song is too long. Trim it to a shorter length and upload it again."
    )


def test_upload_too_long_with_limit_says_song():
    assert UploadTooLongError(max_seconds=300.0).user_message == (
        "That song is too long. The maximum length is 5 minutes. Trim it and upload it again."
    )


def test_none_of_the_five_says_track():
    for msg in (
        SeparationFailedError.user_message,
        ExtractionFailedError.user_message,
        UploadFailedError.user_message,
        UploadTooLongError().user_message,
        UploadTooLongError(max_seconds=60.0).user_message,
    ):
        assert "track" not in msg.lower(), msg
