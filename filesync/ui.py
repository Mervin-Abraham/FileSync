"""Terminal UI helpers. Uses Rich when installed, plain print otherwise."""

from __future__ import annotations

from collections import deque
import threading

from filesync.metrics import TransferMetrics, render_file_progress_bar
from filesync.sizes import (
    ThroughputWindow,
    display_path,
    eta_seconds,
    format_duration,
    format_eta,
    format_size,
    format_speed,
)

try:
    from rich.console import Console
    from rich.panel import Panel
    from rich.rule import Rule
    from rich.table import Table
    from rich.text import Text

    _CONSOLE = Console()
    _RICH = True
except ImportError:
    _CONSOLE = None
    _RICH = False


def ask(prompt: str) -> str:
    if _RICH:
        return _CONSOLE.input(f"[cyan]{prompt}[/]")
    return input(prompt)


def header(title: str, subtitle: str = "") -> None:
    if _RICH:
        _CONSOLE.print()
        _CONSOLE.print(Rule(f"[bold cyan]{title}[/]", style="cyan"))
        if subtitle:
            _CONSOLE.print(f"  [dim]{subtitle}[/]")
        return
    print(f"\n{title}" + (f" — {subtitle}" if subtitle else ""))


def menu(title: str | None, options: list[tuple[str, ...]]) -> None:
    """Print a numbered (or keyed) menu without borders.

    Each option is ``(key, label)`` or ``(key, label, size, tag)``. When any option
    has a size or tag they are shown as their own aligned columns, so names, sizes
    and tags line up like a table. An empty key makes an unselectable, dim row.
    """
    wide = any(len(option) > 2 for option in options)

    def parts(option):
        key, label = option[0], option[1]
        size = option[2] if len(option) > 2 else ""
        tag = option[3] if len(option) > 3 else ""
        return key, label, size, tag

    if _RICH:
        # Text() cells are literal: names like "[TGx] Movie.mkv" must not be read as Rich markup.
        table = Table(
            show_header=False,
            box=None,
            padding=(0, 1),
            title=Text(title) if title else None,
            title_style="bold",
        )
        rows = [parts(option) for option in options]
        label_limit = None
        if wide:
            # Number, size and tag columns keep their full width; only the name column
            # gives way on a narrow terminal, and it is shortened (not squeezed to nothing).
            fixed = (
                max(len(f"{key})") if key else 0 for key, *_ in rows)
                + max(len(size) for _k, _l, size, _t in rows)
                + max(len(tag) for _k, _l, _s, tag in rows)
                + 2 * 4
            )
            label_limit = max(20, min(MAX_NAME_CHARS + 1, int(_CONSOLE.width) - fixed - 2))
        table.add_column("key", style="cyan", justify="right", no_wrap=True)
        table.add_column("label", no_wrap=wide, overflow="ellipsis")
        if wide:
            table.add_column("size", justify="right", no_wrap=True)
            table.add_column("tag", no_wrap=True, style="yellow")
        for key, label, size, tag in rows:
            if label_limit:
                label = _shorten(label, label_limit)
            style = "dim" if key == "" else None
            row = [Text(f"{key})" if key else ""), Text(label)]
            if wide:
                row += [Text(size), Text(tag)]
            table.add_row(*row, style=style)
        _CONSOLE.print()
        _CONSOLE.print(table)
        return
    if title:
        print(f"\n{title}")
    for option in options:
        key, label, size, tag = parts(option)
        lead = f"  {key}) " if key else "     "
        print(lead + label + (f"  {size}" if size else "") + (f"  {tag}" if tag else ""))


def hint(message: str) -> None:
    if _RICH:
        _CONSOLE.print(f"  [dim]{message}[/]")
        return
    print(f"  {message}")


def info(message: str) -> None:
    if _RICH:
        _CONSOLE.print(message)
        return
    print(message)


def success(message: str) -> None:
    if _RICH:
        _CONSOLE.print(f"[green]{message}[/]")
        return
    print(message)


def warn(message: str) -> None:
    if _RICH:
        _CONSOLE.print(f"[yellow]{message}[/]")
        return
    print(message)


def error(message: str) -> None:
    if _RICH:
        _CONSOLE.print(f"[red]{message}[/]")
        return
    print(message)


def format_endpoint(endpoint) -> str:
    if endpoint.kind == "mtp":
        device = endpoint.device or "?"
        return f"Phone {device}  {endpoint.path}"
    return f"This PC  {endpoint.path}"


def recap(
    source,
    dest,
    ignored: list[str] | None = None,
    stats: dict | None = None,
    space=None,
    space_unknown: bool = False,
) -> None:
    src = format_endpoint(source)
    dst = format_endpoint(dest)
    ignored = ignored or []
    stats = stats or {}
    files = stats.get("files")
    nbytes = stats.get("bytes")
    ignored_files = stats.get("ignored") or 0
    copy_files = stats.get("copy_files")
    copy_bytes = stats.get("copy_bytes")
    already_files = stats.get("already_files") or 0
    already_bytes = stats.get("already_bytes") or 0
    resume_files = stats.get("resume_files") or 0
    resume_bytes = stats.get("resume_bytes") or 0

    def _job_line(count, size) -> str:
        parts = []
        if count is not None:
            parts.append(f"{count:,} files")
        if size:
            parts.append(format_size(size))
        return " · ".join(parts)

    job = _job_line(files, nbytes)
    to_copy = _job_line(copy_files, copy_bytes) if already_files or already_bytes or resume_files else ""
    resuming = (
        f"{resume_files:,} half-copied file{'s' if resume_files != 1 else ''} · "
        f"{format_size(resume_bytes)} already sent, will continue"
        if resume_files
        else ""
    )
    already = _job_line(already_files, already_bytes)
    space_line, space_ok = space_summary(space, space_unknown)
    file_items = set(stats.get("ignored_file_items") or [])

    def _skip_names() -> str:
        return ", ".join(item if item in file_items else f"{item}/" for item in ignored)

    if _RICH:
        body = Text()
        body.append("Source  ", style="dim")
        body.append(src + "\n", style="bold")
        body.append("Dest    ", style="dim")
        body.append(dst, style="bold")
        if job:
            body.append("\nFiles   ", style="dim")
            body.append(job, style="bold")
        if to_copy:
            body.append("\nTo copy ", style="dim")
            body.append(to_copy, style="bold cyan")
        if already:
            body.append("\nAlready ", style="dim")
            body.append(already, style="green")
        if resuming:
            body.append("\nResume  ", style="dim")
            body.append(resuming, style="green")
        if ignored:
            body.append("\nSkip    ", style="dim")
            skip = _skip_names()
            if ignored_files:
                skip += f"  ({ignored_files:,} files)"
            body.append(skip, style="yellow")
        if space_line:
            body.append("\nSpace   ", style="dim")
            body.append(space_line, style="green" if space_ok else "bold red")
        _CONSOLE.print()
        _CONSOLE.print(
            Panel(
                body,
                title="Ready to copy" if space_ok is not False else "Not enough space",
                border_style="red" if space_ok is False else "cyan",
                padding=(1, 2),
            )
        )
        return
    print("\nReady to copy")
    print(f"  Source: {src}")
    print(f"  Dest:   {dst}")
    if job:
        print(f"  Files:   {job}")
    if to_copy:
        print(f"  To copy: {to_copy}")
    if already:
        print(f"  Already: {already}")
    if resuming:
        print(f"  Resume:  {resuming}")
    if ignored:
        extra = f"  ({ignored_files:,} files)" if ignored_files else ""
        print("  Skip:   " + _skip_names() + extra)
    if space_line:
        print(f"  Space:  {space_line}")


def space_summary(space, unknown: bool = False) -> tuple[str, bool | None]:
    """One recap line about free space on the destination, and whether it passes (None = unknown)."""
    if space is None:
        if unknown:
            return "Could not read free space on the destination, so it was not checked", None
        return "", True
    free = format_size(space.free)
    total = format_size(space.total)
    if space.ok:
        return f"{free} free of {total}, {format_size(space.free_after)} left after copy", True
    return (
        f"Only {free} free of {total}. This copy needs {format_size(space.need)} and the destination "
        f"must keep {format_size(space.reserve)} (1%) free, so {format_size(space.shortfall)} too much",
        False,
    )


def summary(counts: dict) -> None:
    copied = counts.get("copied", 0)
    skipped = counts.get("skipped", 0)
    failed = counts.get("failed", 0)
    ignored = counts.get("ignored", 0)
    copied_bytes = counts.get("copied_bytes", 0)
    skipped_bytes = counts.get("skipped_bytes", 0)
    failed_bytes = counts.get("failed_bytes", 0)
    if counts.get("stopped"):
        title = "Stopped"
    elif counts.get("error") or failed:
        title = "Stopped — partial copy"
    else:
        title = "Done"

    def _cell(n: int, nbytes: int = 0) -> str:
        if nbytes:
            return f"{n:,}   {format_size(nbytes)}"
        return f"{n:,}"

    if _RICH:
        table = Table(show_header=False, box=None, padding=(0, 2), title=title, title_style="bold")
        table.add_column("label")
        table.add_column("count", justify="right")
        table.add_row("[green]Copied[/]", f"[green]{_cell(copied, copied_bytes)}[/]")
        table.add_row("[dim]Skipped[/]", f"[dim]{_cell(skipped, skipped_bytes)}[/]")
        if ignored:
            table.add_row("[yellow]Ignored[/]", f"[yellow]{ignored:,}[/]")
        fail_style = "red" if failed else "dim"
        table.add_row(f"[{fail_style}]Failed[/]", f"[{fail_style}]{_cell(failed, failed_bytes)}[/]")
        elapsed = counts.get("elapsed_seconds")
        if elapsed:
            table.add_row("[dim]Elapsed[/]", f"[dim]{format_duration(elapsed)}[/]")
        _CONSOLE.print()
        _CONSOLE.print(table)
        return
    extra = f", Ignored: {ignored:,}" if ignored else ""
    print(
        f"{title}. Copied: {_cell(copied, copied_bytes)}, "
        f"Skipped: {_cell(skipped, skipped_bytes)}, Failed: {_cell(failed, failed_bytes)}{extra}"
    )


MAX_NAME_CHARS = 100
FILE_LIST_LIMIT = 15
SKIP_FILE_LIMIT = 30
WONT_COPY = "[won't copy]"


def _shorten(text: str, limit: int) -> str:
    """Shorten in the middle with an ellipsis, keeping the start and the ending (file extension)."""
    if limit < 8 or len(text) <= limit:
        return text
    tail = min(20, limit // 3)
    return text[: limit - tail - 1] + "…" + text[len(text) - tail :]


def _trim(name: str) -> str:
    """Names are shown at most 100 characters long."""
    return _shorten(name, MAX_NAME_CHARS)


def _folder_row(key: str, name: str, nbytes: int | None = None, tag: str = "") -> tuple[str, ...]:
    return (key, f"{_trim(name)}/", format_size(nbytes) if nbytes else "", tag)


def ordered_files(files: list[tuple[str, int]], limit: int = FILE_LIST_LIMIT) -> list[tuple[str, int]]:
    """The files that get listed: largest first, capped. Selection numbers follow this order."""
    ordered = sorted(files, key=lambda item: (-item[1], item[0].lower()))
    return ordered[:limit]


def file_rows(
    files: list[tuple[str, int]],
    limit: int = FILE_LIST_LIMIT,
    numbered_from: int | None = None,
    skipped: set[str] | None = None,
) -> list[tuple[str, ...]]:
    """Table rows for a folder's files: name, size and a won't-copy tag, largest first."""
    skipped = skipped or set()
    rows: list[tuple[str, ...]] = []
    for offset, (name, size) in enumerate(ordered_files(files, limit)):
        key = str(numbered_from + offset) if numbered_from else ""
        rows.append((key, _trim(name), format_size(size), WONT_COPY if name in skipped else ""))
    rest = sorted(files, key=lambda item: (-item[1], item[0].lower()))[limit:]
    if rest:
        rows.append(("", f"… and {len(rest):,} more", format_size(sum(size for _n, size in rest)), ""))
    return rows


def _files_summary(files: list[tuple[str, int]]) -> str:
    return f"{len(files):,} files here, {format_size(sum(size for _n, size in files))}"


def file_listing(
    files: list[tuple[str, int]],
    limit: int = FILE_LIST_LIMIT,
    numbered_from: int | None = None,
    skipped: set[str] | None = None,
) -> None:
    """Stand-alone table of a folder's files with sizes, largest first."""
    if not files:
        return
    hint(_files_summary(files))
    menu(None, file_rows(files, limit, numbered_from, skipped))


def folder_listing(
    path: str,
    dirs: list[str],
    file_count: int,
    at_root: bool = False,
    files: list[tuple[str, int]] | None = None,
    dir_sizes: dict[str, int] | None = None,
) -> None:
    back_label = "Back" if at_root else "Up one level"
    options: list[tuple[str, ...]] = [("0", "Use this folder"), ("b", back_label)]
    dir_sizes = dir_sizes or {}
    options.extend(_folder_row(str(index), name, dir_sizes.get(name)) for index, name in enumerate(dirs, 1))
    if files:
        options.extend(file_rows(files))
    menu(f"Folder  {path}", options)
    if files:
        hint(_files_summary(files))
    elif file_count:
        hint(f"{file_count:,} files here")


def ignore_listing(
    path: str,
    dirs: list[str],
    ignored_labels: set[str],
    at_root: bool,
    dir_sizes: dict[str, int] | None = None,
    files: list[tuple[str, int]] | None = None,
    skipped_files: set[str] | None = None,
    totals: tuple[int, int] | None = None,
) -> None:
    back_label = "Back" if at_root else "Up one level"
    options: list[tuple[str, ...]] = [("0", "Done — start copying"), ("b", back_label)]
    if not at_root:
        options.append(("s", "Skip this whole folder and go up"))
    dir_sizes = dir_sizes or {}
    for index, name in enumerate(dirs, 1):
        options.append(_folder_row(str(index), name, dir_sizes.get(name), WONT_COPY if name in ignored_labels else ""))
    if files:
        options.extend(file_rows(files, SKIP_FILE_LIMIT, numbered_from=len(dirs) + 1, skipped=skipped_files))
    menu(f"Skip folders  {path}", options)
    if files:
        hint(f"{_files_summary(files)}. Type a file's number to skip or unskip it.")
    if totals is not None:
        copy_total_line(*totals)


def copy_total_line(to_copy: int, total: int) -> None:
    """Running total while choosing what to skip: what will be copied out of the whole source."""
    skipping = max(0, total - to_copy)
    if skipping:
        text = f"To copy  {format_size(to_copy)} of {format_size(total)}  (skipping {format_size(skipping)})"
    else:
        text = f"To copy  {format_size(to_copy)}  (everything)"
    if _RICH:
        _CONSOLE.print(Text("  " + text, style="bold cyan"))
    else:
        print("  " + text)


def skip_folder_action(name: str, skipped: bool) -> None:
    title = f"{name}/  [won't copy]" if skipped else f"{name}/"
    skip_label = (
        "Copy this folder after all"
        if skipped
        else "Skip this folder and everything in it"
    )
    menu(title, [("1", "Look inside"), ("2", skip_label), ("b", "Back")])


def sync_progress(
    relpaths: list[str], total_bytes: int = 0, copy_bytes: int = 0, resumed_bytes: int = 0
) -> "TransferDashboard":
    return TransferDashboard(relpaths, total_bytes=total_bytes, copy_bytes=copy_bytes, resumed_bytes=resumed_bytes)


class TransferDashboard:
    """Live last-5 transfer log, sparklines, byte progress, and wall-clock ETA."""

    def __init__(self, relpaths: list[str], total_bytes: int = 0, copy_bytes: int = 0, resumed_bytes: int = 0):
        self._relpaths = relpaths
        self.total_files = len(relpaths)
        self.done_files = 0
        self.total_bytes = max(0, int(total_bytes or 0))
        self.copy_bytes = max(0, int(copy_bytes or 0))
        if not self.copy_bytes:
            self.copy_bytes = self.total_bytes
        # Half-copied files from an earlier run count as already sent.
        resumed_bytes = min(max(0, int(resumed_bytes or 0)), self.copy_bytes)
        self.remaining_bytes = self.copy_bytes - resumed_bytes
        self.copied_bytes = resumed_bytes
        self._paused = False
        self._log: deque[tuple[str, int, float, float]] = deque(maxlen=5)
        self._window = ThroughputWindow(5)
        self._metrics = TransferMetrics()
        self._active: dict[str, int] = {}
        self._inflight: dict[str, int] = {}
        self._live = None
        self._lock = threading.Lock()

    @property
    def files_remaining(self) -> int:
        return max(0, self.total_files - self.done_files)

    def _sample_metrics(self, transfer_bps: float = 0.0) -> None:
        self._metrics.record(
            copied_bytes=self.copied_bytes + sum(self._inflight.values()),
            files_done=self.done_files,
            total_files=self.total_files,
            transfer_bps=transfer_bps,
        )

    def __enter__(self):
        self._metrics.start()
        self._sample_metrics()
        if _RICH and _CONSOLE is not None and getattr(_CONSOLE, "is_terminal", False):
            from rich.live import Live

            self._live = Live(self._render(), console=_CONSOLE, refresh_per_second=8, transient=False)
            self._live.__enter__()
        return self

    def __exit__(self, exc_type, exc, tb):
        if self._live is not None:
            return self._live.__exit__(exc_type, exc, tb)
        return False

    def __iter__(self):
        return iter(self._relpaths)

    def update_file(self, relpath: str, size: int) -> None:
        with self._lock:
            self._active[relpath] = max(0, int(size or 0))
        self._refresh()

    def clear_active(self, relpath: str) -> None:
        """Drop a file from Active transfers without counting it as done (it will be retried)."""
        with self._lock:
            self._active.pop(relpath, None)
            self._inflight.pop(relpath, None)
        self._refresh()

    def update_progress(self, relpath: str, done_bytes: int) -> None:
        """Bytes written so far for a file still in flight (partial-file size)."""
        with self._lock:
            size = self._active.get(relpath)
            if size is None:
                return
            done = max(0, int(done_bytes or 0))
            self._inflight[relpath] = min(done, size) if size else done
            self._sample_metrics()
        self._refresh()

    def set_paused(self, paused: bool) -> None:
        self._paused = bool(paused)
        self._refresh()

    def record_copy(self, relpath: str, size: int, seconds: float, transferred: int | None = None) -> None:
        """``size`` is the whole file; ``transferred`` is what was actually sent this time (speed)."""
        size = max(0, int(size or 0))
        seconds = max(0.0, float(seconds or 0))
        sent = size if transferred is None else max(0, int(transferred))
        speed = sent / seconds if seconds > 0 else 0.0
        with self._lock:
            self._active.pop(relpath, None)
            self._inflight.pop(relpath, None)
            self._log.append((relpath, size, seconds, speed))
            self._window.add(sent, seconds)
            self.copied_bytes += size
            self.remaining_bytes = max(0, self.remaining_bytes - size)
            self.done_files += 1
            self._sample_metrics(transfer_bps=speed)
        self._refresh()
        if self._live is None:
            print(
                f"  {relpath}  {format_size(size)}  {format_duration(seconds)}  {format_speed(speed)}"
            )

    def record_skip(self, size: int, relpath: str = "") -> None:
        with self._lock:
            if relpath:
                self._active.pop(relpath, None)
                self._inflight.pop(relpath, None)
            self.done_files += 1
            self._sample_metrics()
        self._refresh()

    def record_fail(self, size: int = 0, relpath: str = "") -> None:
        with self._lock:
            if relpath:
                self._active.pop(relpath, None)
                self._inflight.pop(relpath, None)
            self.done_files += 1
            self._sample_metrics()
        self._refresh()

    def _refresh(self) -> None:
        if self._live is not None:
            self._live.update(self._render())

    def _path_width(self) -> int:
        if _CONSOLE is not None:
            return max(48, int(_CONSOLE.width) - 28)
        return 72

    def _show_path(self, relpath: str) -> str:
        return display_path(relpath, self._path_width())

    def _format_active_size(self, size: int) -> str:
        return format_size(size) if size > 0 else "—"

    def _render(self):
        from rich.console import Group
        from rich.progress_bar import ProgressBar
        from rich.table import Table
        from rich.text import Text

        with self._lock:
            log_rows = list(self._log)
            inflight = dict(self._inflight)
            copied_bytes = self.copied_bytes + sum(inflight.values())
            remaining_bytes = max(0, self.remaining_bytes - sum(inflight.values()))
            copy_bytes = self.copy_bytes
            done_files = self.done_files
            total_files = self.total_files
            active_items = sorted(self._active.items())
            live_speed = self._window.bytes_per_second()
            overall_speed = self._metrics.overall_bps() or live_speed
            speed_line = self._metrics.speed_sparkline()
            active_files = len(active_items)
            files_bar = render_file_progress_bar(
                done_files,
                total_files,
                active=active_files,
                width=self._metrics.spark_width,
            )
            files_remaining = max(0, total_files - done_files)

        active_table = Table(
            show_header=True,
            box=None,
            padding=(0, 1),
            expand=True,
            title=f"Active transfers ({active_files})" if active_files else "Active transfers",
            title_style="bold cyan",
        )
        active_table.add_column("File", overflow="ellipsis", no_wrap=True, min_width=40, ratio=1)
        active_table.add_column("Size", justify="right", no_wrap=True)
        if active_items:
            for relpath, size in active_items:
                done = inflight.get(relpath, 0)
                label = f"{format_size(done)} / {format_size(size)}" if done and size else self._format_active_size(size)
                active_table.add_row(self._show_path(relpath), label)
        elif done_files == 0:
            active_table.add_row("Starting…", "")
        else:
            active_table.add_row("—", "")

        table = Table(
            show_header=True,
            box=None,
            padding=(0, 1),
            expand=True,
            title="Last 5 transfers",
            title_style="bold",
        )
        table.add_column("File", overflow="ellipsis", no_wrap=True, min_width=40, ratio=1)
        table.add_column("Size", justify="right", no_wrap=True)
        table.add_column("Time", justify="right", no_wrap=True)
        table.add_column("Speed", justify="right", no_wrap=True)
        rows = log_rows
        if not rows:
            table.add_row("—", "", "", "")
        else:
            for relpath, size, seconds, speed in rows:
                table.add_row(
                    self._show_path(relpath),
                    format_size(size),
                    format_duration(seconds),
                    format_speed(speed),
                )

        remaining = remaining_bytes if copy_bytes else None
        eta = format_eta(eta_seconds(remaining or 0, overall_speed) if remaining is not None else None)
        byte_frac = (copied_bytes / copy_bytes) if copy_bytes else 0.0
        byte_frac = min(1.0, max(0.0, byte_frac))
        if copy_bytes:
            totals = f"{format_size(copied_bytes)} / {format_size(copy_bytes)} to copy"
            left = f"{format_size(remaining_bytes)} left"
        else:
            totals = format_size(copied_bytes)
            left = "left ?"

        files_left = f"{files_remaining:,} files left"
        files_meta = f"  {done_files:,} / {total_files:,} done"
        if active_files:
            files_meta += f"  ({active_files} active)"

        bar = ProgressBar(total=1.0, completed=byte_frac, width=28)
        meta = Text.assemble(
            ("  ", ""),
            (totals, "bold"),
            (f"  {format_speed(overall_speed)} overall", "cyan"),
            (f"  ETA {eta}", "cyan"),
            (f"  {left}", "dim"),
        )
        charts = Text.assemble(
            ("  Speed   ", "dim"),
            (speed_line, "cyan"),
            ("\n  Files   ", "dim"),
            (files_bar, "yellow"),
            (files_meta, "yellow"),
            (f"  {files_left}", "dim"),
        )
        if self._paused:
            status = Text("  Paused. Press p to resume, Ctrl+C to stop.", style="bold yellow")
        else:
            status = Text("  p pause   Ctrl+C stop", style="dim")
        return Group(active_table, Text(""), table, Text(""), bar, meta, charts, status)
