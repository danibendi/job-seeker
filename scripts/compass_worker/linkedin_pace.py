"""One LinkedIn sitting: how much it may read, when it pauses, when it backs off, what it records.

The reader is one person's own account, used to read job listings for her own
search. LinkedIn's terms forbid automated reading, and nothing here removes the
risk that LinkedIn restricts the account or makes the reader undetectable. The
aim is narrower: the reader opens a small number of pages at an uneven, human
pace, and stops at the first sign of trouble. Protecting the account comes
before collecting more roles, so every rule here errs towards reading less.

The app decides how many sittings a day may have and when (see
``src/lib/linkedin-pacing.ts``) and sends this sitting's allowance in the task
payload as ``linkedinPace``. The worker never reads more than the hard limits
below, whatever it is sent, and falls back to the defaults when it is sent
nothing.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import math
import random
import re
import time

from .browser import BrowserError

# One sitting when the app sends no allowance.
DEFAULT_RESULT_PAGES = 10
DEFAULT_JOB_PAGES = 20
DEFAULT_SECONDS = 30 * 60
# The most one sitting may ever read, whatever the task asks for.
HARD_RESULT_PAGES = 15
HARD_JOB_PAGES = 30
HARD_SECONDS = 45 * 60
# A page that takes longer than this to start arriving counts as slow.
SLOW_PAGE_SECONDS = 12.0
# The first slow page or server error could be chance. The second ends the sitting.
SLOW_PAGE_LIMIT = 2
SERVER_ERROR_LIMIT = 2
# LinkedIn answers a refused or throttled request with one of these.
REFUSAL_STATUSES = frozenset({403, 429, 999})
# The longest wait before a sitting opens its browser.
START_WAIT_SECONDS = 45.0
# The longest ordinary wait between one page and the next.
MAX_GAP_SECONDS = 9.0
RECORD_SCHEMA_VERSION = 1


def _whole(value, default: int, maximum: int) -> int:
    if type(value) is not int or value < 0:
        return default
    return min(value, maximum)


def _moment(value) -> float | None:
    """An ISO 8601 time with its offset, as seconds since 1970. None when it cannot be read."""
    if not isinstance(value, str) or not 10 <= len(value) <= 40:
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        # A time without its offset could mean any hour of the day.
        return None
    try:
        return parsed.timestamp()
    except (OverflowError, OSError, ValueError):
        return None


def _span(value, default: tuple[int, int], maximum: int) -> tuple[int, int]:
    if (not isinstance(value, (list, tuple)) or len(value) != 2
            or any(type(item) is not int or item < 0 for item in value) or value[0] > value[1]):
        return default
    return (min(value[0], maximum), min(value[1], maximum))


@dataclass(frozen=True)
class SittingAllowance:
    """How much one sitting may read."""

    result_pages: int = DEFAULT_RESULT_PAGES
    job_pages: int = DEFAULT_JOB_PAGES
    seconds: int = DEFAULT_SECONDS
    # How many longer breaks a sitting takes, and how long each lasts.
    long_pauses: tuple[int, int] = (1, 3)
    long_pause_seconds: tuple[int, int] = (60, 240)
    # The moment the app said this reading must have ended (seconds since
    # 1970), or None when the app named none. It only ever shortens a reading.
    deadline_at: float | None = None

    @classmethod
    def from_task(cls, task) -> "SittingAllowance":
        payload = task.get("payload") if isinstance(task, dict) else None
        pace = payload.get("linkedinPace") if isinstance(payload, dict) else None
        if not isinstance(pace, dict):
            return cls()
        return cls(
            result_pages=_whole(pace.get("maxResultPages"), DEFAULT_RESULT_PAGES, HARD_RESULT_PAGES),
            job_pages=_whole(pace.get("maxJobPages"), DEFAULT_JOB_PAGES, HARD_JOB_PAGES),
            seconds=_whole(pace.get("maxSeconds"), DEFAULT_SECONDS, HARD_SECONDS),
            long_pauses=_span(pace.get("longPauses"), (1, 3), 6),
            long_pause_seconds=_span(pace.get("longPauseSeconds"), (60, 240), 600),
            deadline_at=_moment(pace.get("deadlineAt")),
        )

    def limit(self, budgets) -> tuple[int, int, int]:
        """The task's own budgets, never above this sitting's allowance."""
        budgets = budgets if isinstance(budgets, dict) else {}

        def budget(name, default):
            value = budgets.get(name, default)
            return value if type(value) is int and value >= 0 else default

        return (min(budget("maxPages", 10), self.result_pages),
                min(budget("maxDetailFetches", 30), self.job_pages),
                min(budget("maxDurationSeconds", 1200), self.seconds))

    def record(self) -> dict:
        return {"resultPages": self.result_pages, "jobPages": self.job_pages, "seconds": self.seconds}


class Pacer:
    """The waits between one page and the next, and a few longer breaks.

    The browser side paces what happens on a page (settling, scrolling, reading,
    clicking). This paces the sitting: a short, uneven gap before the next page
    is opened, and now and then a break of a minute or more, as when a person
    looks away. Randomness, sleeping and the clock are passed in, so tests are
    exact and never wait.
    """

    def __init__(self, allowance: SittingAllowance | None = None, *, rng=None, sleep=time.sleep, clock=time.monotonic):
        self.allowance = allowance or SittingAllowance()
        self.rng = rng or random.Random()
        self.sleep, self.clock = sleep, clock
        self.actions = 0
        self.gaps: list[float] = []
        self.long_pauses: list[float] = []
        self.skipped_long_pauses = 0
        self.start_wait: float | None = None
        low, high = self.allowance.long_pauses
        # A short sitting takes no long break: there is not the time for one.
        self.long_pauses_left = self.rng.randint(low, high) if self.allowance.seconds >= 600 else 0
        self.next_long_pause = self._next_long_pause()

    def _next_long_pause(self):
        return self.actions + self.rng.randint(4, 12) if self.long_pauses_left > 0 else None

    def gap_seconds(self) -> float:
        # Mostly a couple of seconds, sometimes several: a skewed spread, not a fixed beat.
        return min(MAX_GAP_SECONDS, max(0.6, 2.2 * math.exp(0.55 * self.rng.gauss(0, 1))))

    def _rest(self, seconds: float, control) -> None:
        deadline = self.clock() + seconds
        while True:
            if control is not None and getattr(control, "cancelled", False):
                raise BrowserError("Compass lease lost")
            left = deadline - self.clock()
            if left <= 0:
                return
            self.sleep(min(1.0, left))

    def before_first_page(self, control, seconds_left: float) -> None:
        """A wait of up to 45 seconds before the sitting opens anything.

        The worker asks for work on a fixed beat, so without this every sitting
        would begin at about the same second of a minute. A short sitting, or
        one with little time left, starts at once.
        """
        # Drawn from a copy of the generator: the gaps that follow are the same with or without this wait.
        draw = self.rng
        if hasattr(self.rng, "getstate"):
            draw = random.Random()
            draw.setstate(self.rng.getstate())
        wait = draw.uniform(0, START_WAIT_SECONDS)
        if self.allowance.seconds >= 600 and wait + 300 <= seconds_left:
            self.start_wait = round(wait, 1)
            self._rest(wait, control)

    def between_pages(self, control, seconds_left: float) -> None:
        """Called after each page the sitting opens, before the next one."""
        self.actions += 1
        if self.next_long_pause is not None and self.actions >= self.next_long_pause:
            low, high = self.allowance.long_pause_seconds
            pause = self.rng.uniform(low, high)
            self.long_pauses_left -= 1
            self.next_long_pause = self._next_long_pause()
            # A break that would use up the rest of the sitting is not taken.
            if pause + 120 <= seconds_left:
                self.long_pauses.append(round(pause, 1))
                self._rest(pause, control)
                return
            self.skipped_long_pauses += 1
        gap = self.gap_seconds()
        if gap + 5 <= seconds_left:
            self.gaps.append(round(gap, 2))
            self._rest(gap, control)

    def record(self) -> dict:
        return {
            "startWaitSeconds": self.start_wait,
            "gaps": {"count": len(self.gaps), "totalSeconds": round(sum(self.gaps), 1),
                     "minSeconds": min(self.gaps, default=0), "maxSeconds": max(self.gaps, default=0)},
            "longPauses": {"count": len(self.long_pauses), "totalSeconds": round(sum(self.long_pauses), 1),
                           "skipped": self.skipped_long_pauses},
        }


class ResponseGuard:
    """Watches how LinkedIn answers and says when to back off.

    A refusal ends the sitting at once. A second slow page or a second server
    error ends it too. The reader never retries a page that was refused.

    Every answer of the reader says how many server errors LinkedIn's own
    hosts gave since the answer before it, over the whole session: while a
    command ran, between two commands, and up to the moment the tab closed.
    Each one is counted, so two errors end the reading whether they came in
    one command, in two, or between commands.
    """

    def __init__(self, *, slow_page_seconds: float = SLOW_PAGE_SECONDS):
        self.slow_page_seconds = slow_page_seconds
        self.pages = self.slow = self.refused = self.errors = 0

    def observe(self, response, *, ending: bool = False) -> str | None:
        """Takes one answer's response; returns why to stop, or None to go on.

        ``ending`` marks the reader's answers to the last question and to
        closing its tab. They are no page: only what LinkedIn answered since
        the answer before counts, and a refusal the reader has already named
        (it names a known refusal in every answer) is not counted twice.
        """
        if not isinstance(response, dict):
            return None
        status = response.get("status")
        commit = response.get("commitMs")
        self.pages += 1 if status is not None else 0
        refused_requests = response.get("refused") if type(response.get("refused")) is int else 0
        server_errors = response.get("serverErrors") if type(response.get("serverErrors")) is int else 0
        # The page's own answer is among the errors the reader counted. A
        # reader that counted none still has that one.
        own_error = type(status) is int and status >= 500 and status not in REFUSAL_STATUSES
        self.errors += max(server_errors, 1 if own_error else 0, 0)
        if status in REFUSAL_STATUSES or refused_requests > 0:
            if not ending or self.refused == 0:
                self.refused += 1
            return "refused"
        if not ending and ((isinstance(commit, (int, float)) and commit > self.slow_page_seconds * 1000)
                           or response.get("complete") is False):
            self.slow += 1
        if self.errors >= SERVER_ERROR_LIMIT:
            return "errors"
        if self.slow >= SLOW_PAGE_LIMIT:
            return "slow"
        return None

    def record(self) -> dict:
        return {"pages": self.pages, "slow": self.slow, "refused": self.refused, "errors": self.errors}


class SourceBackoff(Exception):
    """LinkedIn refused, slowed down or answered with errors: the sitting ends here."""

    def __init__(self, kind: str):
        self.kind = kind if kind in {"refused", "slow", "errors"} else "errors"
        super().__init__({
            "refused": "LinkedIn refused a page, so this reading stopped. It rests before it reads again.",
            "slow": "LinkedIn was answering slowly, so this reading stopped early.",
            "errors": "LinkedIn was answering with errors, so this reading stopped early.",
        }[self.kind])


SIGN_IN_TROUBLES = ("challenge", "different_account", "signed_out")
BACK_OFF_TROUBLES = ("refused", "slow", "errors")


def trouble_rank(trouble) -> int:
    """How bad a trouble is, from 0 (none). The worst trouble a reading met decides how it ended.

    Slow answers or errors end the reading; a refusal also starts a rest; a
    sign-out means the owner has to sign in again; a check or another account
    is the worst. The app ranks them the same way (``troubleRank``).
    """
    if trouble in ("challenge", "different_account"):
        return 4
    if trouble == "signed_out":
        return 3
    if trouble == "refused":
        return 2
    return 1 if trouble in ("slow", "errors") else 0


def fitting_trouble(stop_reason, trouble) -> str | None:
    """The kind of trouble that may be sent with a stop: one that fits it, or none.

    The app accepts only these pairs. A sign-in stop whose kind is unknown is
    sent as a check, and a back-off whose kind is unknown as a refusal: the
    more careful reading of each. No other stop names any trouble.
    """
    named = trouble if isinstance(trouble, str) else None
    if stop_reason == "authentication_required":
        return named if named in SIGN_IN_TROUBLES else "challenge"
    if stop_reason == "source_backoff":
        return named if named in BACK_OFF_TROUBLES else "refused"
    return None


_CHECK_PAGE = re.compile(r"checkpoint|challenge|captcha|verif", re.IGNORECASE)
_SIGN_IN_PAGE = re.compile(r"^/(?:login|signup|authwall|uas/login|m/login)", re.IGNORECASE)


def _text(value) -> str:
    return value if isinstance(value, str) else ""


def on_check_page(auth) -> bool:
    """Whether the page is LinkedIn asking for a check, by its address or title."""
    if not isinstance(auth, dict):
        return False
    return bool(_CHECK_PAGE.search(_text(auth.get("pathname"))) or _CHECK_PAGE.search(_text(auth.get("title"))))


def refused_outright(response, auth) -> bool:
    """LinkedIn refused the page or a request on it, and showed no check.

    A page the browser marked as a challenge (a check page, a captcha, a
    restriction notice) is sign-in trouble and needs the owner. A bare refusal
    is not a sign-out: the sitting ends and LinkedIn rests, with no new
    sign-in asked. After a refusal the browser does nothing more on the page,
    so what it could read of the account does not count against this.
    """
    status = response.get("status") if isinstance(response, dict) else None
    requests = response.get("refused") if isinstance(response, dict) else None
    challenged = bool(auth.get("challenge")) if isinstance(auth, dict) else False
    refused = status in REFUSAL_STATUSES or (type(requests) is int and requests > 0)
    return refused and not challenged


def trouble_from_auth(evidence) -> str:
    """What kind of sign-in trouble a page showed, from its sanitized evidence.

    A plain sign-in page is a sign-out. Anything else the browser marked as a
    challenge (a check page, a captcha, an unusual-activity notice) is a check.
    """
    if isinstance(evidence, dict):
        if evidence.get("challenge"):
            if _SIGN_IN_PAGE.search(_text(evidence.get("pathname"))) and not on_check_page(evidence):
                return "signed_out"
            return "challenge"
        if evidence.get("authenticated") and not evidence.get("identityMatched"):
            return "different_account"
    return "signed_out"


FINAL_CHECKS = ("not_needed", "clear", "trouble", "reader_gone", "unanswered")


def run_record(*, allowance: SittingAllowance, counters: dict, jobs_from_list: int, jobs_by_address: int,
               seconds: float, pacer: Pacer | None, guard: ResponseGuard | None, browser, stop_reason: str,
               trouble: str | None, left: dict | None = None, browser_opened: bool = False,
               browser_closed: bool = True, final_check: str | None = None,
               earlier_trouble: str | None = None) -> dict:
    """What one sitting did, in numbers only: no page content, no address, no account name.

    ``browser_opened`` says whether the reading started a browser at all, and
    ``browser_closed`` whether its stop was confirmed (the provider said the
    hosted browser stopped; the local reader's tab was confirmed gone and the
    reader ended normally). A reading that started none has nothing left open.
    ``final_check`` is how the worker's last question to the reader ended,
    kept up to the moment the reader closed its tab: the page was looked at,
    the look was answered and showed no trouble, and nothing was seen while
    the tab closed (``clear``); trouble was named (``trouble``); the reader
    had ended and so had nothing to add (``reader_gone``); or the reader, or
    the page it looked at, did not answer, so nothing can be said
    (``unanswered``); ``not_needed`` when no reader was started.
    ``stop_reason`` and ``trouble`` are the worst trouble the reading met.
    ``earlier_trouble`` is a milder one it met before that (a refusal before a
    check): the record names it as ``earlierTrouble``, and leaves the field
    out when there was none.
    """
    opened = browser_opened is True
    pace = getattr(browser, "pace", None) if browser is not None else None
    connection = getattr(browser, "connection", None) if browser is not None else None
    environment = getattr(browser, "environment", None) if browser is not None else None
    cloud = getattr(browser, "cloud", None) if browser is not None else None
    # Interpret every exit here, including failures before acknowledgement.
    # Provider shutdown is separate from confirmation of the reader's tab.
    if not opened:
        final_check = "not_needed"
    elif final_check not in FINAL_CHECKS or final_check == "not_needed":
        final_check = "unanswered"
    elif final_check == "clear":
        if getattr(browser, "tab_closed", browser_closed) is not True:
            final_check = "unanswered"
        elif fitting_trouble(stop_reason, trouble):
            final_check = "trouble"
    record = {
        "schemaVersion": RECORD_SCHEMA_VERSION,
        "resultPages": counters.get("pages", 0),
        "jobPages": counters.get("details", 0),
        "jobsFromList": jobs_from_list,
        "jobsByAddress": jobs_by_address,
        "seconds": max(0, round(seconds)),
        "allowance": allowance.record(),
        "stopReason": stop_reason,
        # Only a kind of trouble that fits the stop, and only as a word.
        "trouble": fitting_trouble(stop_reason, trouble),
        **({"earlierTrouble": earlier_trouble}
           if earlier_trouble in (*SIGN_IN_TROUBLES, *BACK_OFF_TROUBLES)
           and earlier_trouble != fitting_trouble(stop_reason, trouble) else {}),
        "browserOpened": opened,
        "browserClosed": True if not opened else browser_closed is True,
        "finalCheck": final_check,
        # What is still unread after this sitting: job pages, and searches with pages to go.
        "left": left if isinstance(left, dict) else None,
        "responses": guard.record() if guard else None,
        **(pacer.record() if pacer else {"startWaitSeconds": None, "gaps": None, "longPauses": None}),
        "onPage": pace if isinstance(pace, dict) else None,
        "connection": connection if isinstance(connection, dict) else None,
        "browser": environment if isinstance(environment, dict) else None,
        "startSeconds": getattr(cloud, "start_seconds", None),
    }
    return record
