"""Typed error taxonomy (PRD §6.2) — single source of truth for all worker errors.

Every user-facing failure is one of these 9 typed classes. Each carries an
``error_code`` and a plain-English ``user_message`` (message + what-to-do-next) —
never a stack trace or raw stderr. The optional ``detail`` is for server-side
logging only and is NEVER surfaced to the client.

RATE_LIMITED is intentionally absent here: it is an admission-control decision
made on the web side before a job exists, not a worker pipeline error.
"""

from __future__ import annotations


class StemLoopsError(Exception):
    error_code: str = "INTERNAL_ERROR"
    user_message: str = "Something went wrong on our end. We've logged it — please try again."

    # Short machine-readable cause (e.g. 'poll_http_502', 'poll_budget_exhausted'), the same
    # string written to job_events.detail.reason. Server-side only: used as a Sentry tag,
    # never shown to the user. None when the raiser has nothing more specific than the code.
    failure_reason: str | None = None

    def __init__(self, detail: str | None = None, *, failure_reason: str | None = None):
        self.detail = detail
        if failure_reason is not None:
            self.failure_reason = failure_reason
        super().__init__(detail or self.user_message)


class DownloadBlockedError(StemLoopsError):
    error_code = "DOWNLOAD_BLOCKED"
    user_message = (
        "YouTube is temporarily blocking automated access for this video. "
        "Try again in a few minutes."
    )


class VideoGoneError(DownloadBlockedError):
    """YouTube itself says there is no such video (``title_lookup.video_is_gone``), so asking
    again gets the same answer. Same error_code as its parent, so what comes back to the user is
    decided by the same rule as before; only the sentence and the retries differ.
    apps/web/src/lib/jobs/retry-policy.ts knows this failure by the first sentence."""

    user_message = "We couldn't find that video on YouTube. Check the link, or try another one."


class DownloadTimeoutError(StemLoopsError):
    error_code = "DOWNLOAD_TIMEOUT"
    user_message = "We couldn't reach that video in time. Check the link and try again."


class FetchProxyFailedError(StemLoopsError):
    """QA-61: our outbound proxy refused or failed the fetch -- OUR fault, not YouTube's.

    Since 2026-11-18 23:04Z every link job failed with yt-dlp reporting
    ``Tunnel connection failed: 407 Proxy Authentication Required``: the residential-proxy
    credentials in ``PROXY_URL`` had lapsed. That was classed DOWNLOAD_BLOCKED, so users were
    told YouTube was blocking them (false), nothing reached Sentry (DOWNLOAD_BLOCKED is a
    user-fault code), and the credit-refund policy treated it as the user's problem.

    Its own code, ``FETCH_PROXY_FAILED``: listed in ``job_failure.OUR_FAULT_CODES`` (link
    jobs never hold a credit; the allowance unit / trial song they spent is given back,
    QA-64; see the comment there), reported to Sentry at error level once per process per cause (``fetch_alerts``), and
    shown with copy that says it was us. ``cause`` is ``proxy_auth`` (407 / bad
    credentials: not transient, never retried), ``proxy_connect`` (the proxy could not be
    reached or could not open the tunnel) or ``first_byte_stall`` (#320: the exit sent no
    media byte within ``FETCH_FIRST_BYTE_DEADLINE_SEC``; raised only on a NON-final attempt and
    retried on a fresh exit, so it is never a job's final error) or ``download_timeout`` (QK-1:
    media was arriving and our per-attempt wall-clock bound cut the run). ``detail`` is a fixed string: the proxy URL
    carries ``user:pass`` and must never reach a log, an event or the job row.
    """

    error_code = "FETCH_PROXY_FAILED"
    # No credit/refund wording here (review B-1): link jobs never spend a credit (credits are
    # upload-only, migrations 013/039). Whether the monthly song came back is NOT fixed copy:
    # job_failure.restore_allowance_if_owed appends "This didn't count toward your monthly
    # songs." (or the trial sentence) to the stored message only when it actually gave one
    # back (QA-64). An anonymous job, a pre-042 job or a rolled-over month gets no such line.
    # "Try again later", not "in a few minutes" (QA-65, review R-4): a credentials outage can
    # last hours, and a free user's retry that fails before the allowance restore applies
    # still costs a song; the copy must not invite a retry every few minutes.
    user_message = "Something went wrong on our end fetching this video. Try again later."

    def __init__(self, cause: str):
        self.cause = cause
        super().__init__(f"yt-dlp proxy failure: {cause}", failure_reason=cause)

    @property
    def retryable(self) -> bool:
        """A credential failure is not transient; a connect failure may be (fresh exit)."""
        return self.cause != "proxy_auth"


class DownloadInvalidUrlError(StemLoopsError):
    error_code = "DOWNLOAD_INVALID_URL"
    user_message = (
        "That doesn't look like a YouTube link. Paste a full youtube.com or youtu.be link."
    )


class LiveStreamNotSupportedError(DownloadInvalidUrlError):
    """R2 addendum: a 24/7 live stream (e.g. lofi radio) has no fixed end — yt-dlp would
    otherwise try to download it indefinitely. Same error_code as its parent (still one of
    the 9 typed classes, no taxonomy expansion) with an accurate message: unlike a bad URL,
    the link IS a valid YouTube URL, it's just unsupported content."""

    user_message = "Live streams aren't supported. Paste a link to a regular (non-live) video."


class DownloadAgeRestrictedError(StemLoopsError):
    error_code = "DOWNLOAD_AGE_RESTRICTED"
    user_message = "This video is age-restricted, so we can't use it."


class DownloadPrivateError(StemLoopsError):
    error_code = "DOWNLOAD_PRIVATE"
    user_message = "This video is private or unavailable."


class VideoBlocklistedError(DownloadPrivateError):
    """SL21 blocklist hit (takedown / rightsholder / manual): refused before any fetch.
    Same error_code as DOWNLOAD_PRIVATE; the message is deliberately neutral."""

    user_message = "This video isn't available here. You can upload your own audio file instead."


class SeparationFailedError(StemLoopsError):
    error_code = "SEPARATION_FAILED"
    user_message = "Stem separation failed for this song. Try a different song."


class ExtractionFailedError(StemLoopsError):
    error_code = "EXTRACTION_FAILED"
    user_message = (
        "This song is too short or has no steady beat. Try a longer song with a clear beat."
    )


class UploadFailedError(StemLoopsError):
    error_code = "UPLOAD_FAILED"
    user_message = "We separated your stems but couldn't save them. Add the song again to retry."


class UploadInvalidError(StemLoopsError):
    error_code = "UPLOAD_INVALID"
    user_message = (
        "We couldn't read that file. Upload an audio or video file, "
        "such as mp3, wav, m4a, flac or mp4."
    )


class UploadTooLargeError(StemLoopsError):
    error_code = "UPLOAD_TOO_LARGE"
    user_message = "That file is too large. The maximum upload size is 200 MB."


def _human_limit(max_seconds: float) -> str:
    """``300.0`` -> ``"5 minutes"``; ``60.0`` -> ``"1 minute"``; ``30.0`` -> ``"30 seconds"``."""
    minutes = max_seconds / 60.0
    if minutes < 1:
        return f"{max_seconds:g} seconds"
    return f"{minutes:g} minute" + ("" if minutes == 1 else "s")


class UploadTooLongError(StemLoopsError):
    """Upload exceeds the worker's duration cap (``MAX_UPLOAD_DURATION_SEC``).

    NO LONGER RAISED FOR LENGTH (2026-11-14). Jon: a song over 5 minutes "should still be
    converted to a play along" -- both input paths now TRIM to the first
    ``MAX_UPLOAD_DURATION_SEC`` seconds instead of refusing (pipeline._prepare_upload_source,
    pipeline._trim_link_source). The class and its ``UPLOAD_TOO_LONG`` code stay defined:
    jobs failed before the change still carry the code, and the web error-copy map renders
    it. The message is built from the cap in force so a tuned env var never goes stale.
    """

    error_code = "UPLOAD_TOO_LONG"
    user_message = "That song is too long. Trim it to a shorter length and upload it again."
    # The with-a-limit wording. A subclass overrides only the SENTENCE; the number is always
    # formatted by _human_limit from the cap in force, so no subclass can reintroduce a
    # hard-coded figure here.
    limit_template = (
        "That song is too long. The maximum length is {limit}. Trim it and upload it again."
    )

    def __init__(self, detail: str | None = None, *, max_seconds: float | None = None):
        super().__init__(detail)
        self.max_seconds = max_seconds
        if max_seconds is not None:
            self.user_message = self.limit_template.format(limit=_human_limit(max_seconds))


class LinkTooLongError(UploadTooLongError):
    """A LINKED video longer than the same duration ceiling the upload path enforces.

    Same ``error_code`` as its parent -- still one of the typed classes, no taxonomy
    expansion -- following the FetchPausedError / LiveStreamNotSupportedError /
    VideoBlocklistedError precedent above. Only the wording differs: there is nothing to
    "trim and upload again" when the input was a URL, so the message offers the two things
    the user can actually do.

    NO LONGER RAISED (2026-11-14): a long linked video is trimmed to its first
    ``MAX_UPLOAD_DURATION_SEC`` seconds (``pipeline._trim_link_source``), not refused. Kept,
    like its parent, for rows failed before the change and for the error-copy map.
    """

    user_message = (
        "That video is too long. Pick a shorter one, or trim the audio "
        "and upload the file instead."
    )
    limit_template = (
        "That video is too long. The maximum length is {limit}. "
        "Pick a shorter one, or trim the audio and upload the file instead."
    )


class InternalError(StemLoopsError):
    error_code = "INTERNAL_ERROR"
    user_message = "Something went wrong on our end. We've logged it — please try again."


class LinkUnmeasurableError(InternalError):
    """A fetched link track that could not be trimmed to, or shown to be within, the cap.

    Same ``error_code`` as its parent (no taxonomy expansion; the FetchPausedError precedent).
    Raised by ``pipeline._trim_link_source`` BEFORE the file is staged or handed to
    Replicate: if ffmpeg cannot cut the file, or the cut cannot be measured, we cannot show
    Replicate is handed at most ``MAX_UPLOAD_DURATION_SEC`` seconds, so nothing is handed on.
    """

    user_message = (
        "We couldn't read the audio in that video, so we didn't process it. "
        "Try another link, or upload the audio file instead."
    )


class FetchPausedError(InternalError):
    """SL21 kill switch (fetch_global / fetch_youtube) is engaged: no outbound fetch is made.

    QK-4 (2026-11-26): OUR decision, not the user's and not YouTube's. It was a
    DownloadBlockedError subclass (DOWNLOAD_BLOCKED: user-fault, no allowance restore, no
    Sentry), so a link job queued before the switch was engaged cost the user a monthly or
    trial song. It is now an ``InternalError`` (INTERNAL_ERROR, in
    ``job_failure.OUR_FAULT_CODES``): the song comes back and the failure is reported. Same
    precedent as LinkUnmeasurableError: no new code, so the web copy, retry policy and
    migration 042's restore need no change. The message keeps the drop-a-file path in front
    of the user. Raised before any fetch, so it never feeds the burst detector or the
    outage attribution (``downloader._attribute_block_to_outage`` matches the exact
    DownloadBlockedError type only)."""

    user_message = "YouTube links are paused right now. Upload the audio file instead."
    failure_reason = "fetch_paused"


class BlocklistUnavailableError(InternalError):
    """QK-4: the blocklist read (``fetch_gates.is_blocklisted``) failed, so the fetch is refused
    (fail-closed: a takedown can never be bypassed by a DB blip). The refusal is right; the
    FAULT is ours (our database), so INTERNAL_ERROR, not DOWNLOAD_BLOCKED: the song comes back
    and the failure reaches Sentry."""

    user_message = (
        "Something went wrong on our end checking this video. Try again in a few minutes."
    )
    failure_reason = "blocklist_read_failed"


class YoutubeInputDisabledError(InternalError):
    """QK-4: the worker's ``ALLOW_YOUTUBE_INPUT`` is not ``true`` but a link job reached it, i.e.
    the web accepted a link the worker refuses (a Fly/Vercel env split). Our configuration,
    never the user's: INTERNAL_ERROR (song returned, reported to Sentry once per process)."""

    user_message = "YouTube links aren't available right now. Upload the audio file instead."
    failure_reason = "youtube_input_disabled"


_ALL_ERROR_CLASSES = [
    DownloadBlockedError,
    DownloadTimeoutError,
    FetchProxyFailedError,
    DownloadInvalidUrlError,
    DownloadAgeRestrictedError,
    DownloadPrivateError,
    SeparationFailedError,
    ExtractionFailedError,
    UploadFailedError,
    UploadInvalidError,
    UploadTooLargeError,
    UploadTooLongError,
    InternalError,
]

ALL_ERROR_CODES = {cls.error_code for cls in _ALL_ERROR_CLASSES}
ERROR_CLASS_BY_CODE = {cls.error_code: cls for cls in _ALL_ERROR_CLASSES}
