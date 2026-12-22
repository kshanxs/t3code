#!/usr/bin/env python3
"""Writes each T3 Code thread's context breakdown to ~/.t3-context/<threadId>.json.

The web client reads that file through the environment's own `projects.readFile`. T3's database is
opened read-only. A Claude breakdown comes from a non-persisted fork of the session that receives
control requests only, so no prompt is sent and the original session is not written to.
"""
import argparse
import glob
import json
import os
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone

HOME = os.path.expanduser("~")
OUT_DIR = os.path.join(HOME, ".t3-context")
DB = os.path.join(HOME, ".t3", "userdata", "statev2.sqlite")
CLAUDE_PROJECTS = os.path.join(HOME, ".claude", "projects")
P = "orchestration_v2_projection_"
VERSION = 1
POLL_SECONDS = 5
QUIET_SECONDS = 3
PROBE_TIMEOUT_SECONDS = 45
RETRY_SECONDS = 600
MAX_SUBAGENTS = 50
# What T3's Claude sessions run with. Claude picks its tool set by entrypoint, so without these a
# background service measures a smaller set than the thread really sends.
SESSION_ENV = {"CLAUDE_CODE_ENTRYPOINT": "t3-code", "MCP_CONNECTION_NONBLOCKING": "0"}
INPUT_KEYS = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")


def log(*parts):
    print(datetime.now().strftime("%H:%M:%S"), *parts, flush=True)


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read_tail_usage(path):
    """The newest request's total tokens and model, read from the end of a Claude log."""
    size = os.path.getsize(path)
    span = 256 * 1024
    while True:
        with open(path, "rb") as f:
            f.seek(max(0, size - span))
            lines = f.read().split(b"\n")
        if span < size:
            lines = lines[1:]
        for line in reversed(lines):
            if b'"usage"' not in line:
                continue
            try:
                message = json.loads(line).get("message")
            except ValueError:
                continue
            usage = message.get("usage") if isinstance(message, dict) else None
            used = sum(usage.get(k) or 0 for k in INPUT_KEYS) if usage else 0
            if used:
                return used + (usage.get("output_tokens") or 0), message.get("model")
        if span >= size:
            return None, None
        span *= 8


class ClaudeLogs:
    """Finds Claude logs by file name. A miss rescans the folder at most once a minute."""

    def __init__(self, pattern):
        self.pattern = pattern
        self.paths = {}
        self.scanned = 0.0

    def find(self, name):
        path = self.paths.get(name)
        if path and os.path.exists(path):
            return path
        if time.time() - self.scanned > 60:
            self.scanned = time.time()
            self.paths = {
                os.path.basename(p)[:-6]: p
                for p in glob.glob(os.path.join(CLAUDE_PROJECTS, self.pattern), recursive=True)
            }
        return self.paths.get(name)


def read_session_facts(path):
    """The folder and model a session runs in, and the size of the T3 tools it was last sent."""
    cwd = model = shape = None
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if '"api-request-shape"' in line[:200]:
                shape = line
            elif cwd is None or '"assistant"' in line:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                cwd = entry.get("cwd") or cwd
                message = entry.get("message")
                if not entry.get("isSidechain") and isinstance(message, dict):
                    name = message.get("model")
                    if name and not name.startswith("<"):
                        model = name
    t3_chars = builtin_chars = 0
    if shape:
        try:
            tools = json.loads(shape)["shape"]["tools"]
        except (ValueError, KeyError, TypeError):
            tools = []
        for tool in tools:
            if not isinstance(tool, dict) or tool.get("defer_loading"):
                continue
            chars = len(json.dumps(tool))
            if tool.get("name", "").startswith("mcp__t3-code__"):
                t3_chars += chars
            elif not tool.get("name", "").startswith("mcp__"):
                builtin_chars += chars
    return cwd, model, t3_chars, builtin_chars


def probe_claude(claude, session_id, cwd, model):
    process = subprocess.Popen(
        [claude, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
         "--resume", session_id, "--fork-session", "--no-session-persistence", "--model", model,
         "--settings", '{"disableAllHooks":true}'],
        cwd=cwd, env={**os.environ, **SESSION_ENV}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        text=True, start_new_session=True)

    def stop():
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass

    timer = threading.Timer(PROBE_TIMEOUT_SECONDS, stop)
    timer.start()
    try:
        for index, subtype in enumerate(("initialize", "get_context_usage")):
            request = {"type": "control_request", "request_id": str(index), "request": {"subtype": subtype}}
            process.stdin.write(json.dumps(request) + "\n")
        process.stdin.flush()
        for line in process.stdout:
            try:
                response = json.loads(line).get("response") or {}
            except (ValueError, AttributeError):
                continue
            if response.get("request_id") == "1":
                return response.get("response")
    except BrokenPipeError:
        pass
    finally:
        timer.cancel()
        stop()
        process.wait()
    return None


def category_of(entry):
    key = f'{entry.get("id", "")} {entry.get("name", "")}'.lower()
    if "system prompt" in key:
        return "system"
    if "memory" in key:
        return "memory"
    if "skill" in key:
        return "skills"
    if "agent" in key:
        return "subagents"
    if "tool" in key or "mcp" in key:
        return "tools"
    return "conversation"


def build_breakdown(result, t3_chars, builtin_chars):
    totals = dict.fromkeys(("system", "tools", "memory", "skills", "subagents", "conversation"), 0)
    deferred = system_tools = 0
    for entry in result["categories"]:
        kind, tokens = entry.get("kind"), entry.get("tokens") or 0
        if kind == "deferred":
            deferred += tokens
        elif kind == "used":
            totals[category_of(entry)] += tokens
            if entry.get("id") == "system_tools":
                system_tools = tokens
    # The fork does not load T3's own tools, so their tokens land in the conversation remainder.
    # Size them at the same characters per token as the built-in tools in the same request.
    if t3_chars and builtin_chars and system_tools:
        moved = min(totals["conversation"], round(t3_chars * system_tools / builtin_chars))
        totals["tools"] += moved
        totals["conversation"] -= moved
    return {
        "totalTokens": result["totalTokens"],
        "maxTokens": result.get("maxTokens"),
        "deferredToolTokens": deferred,
        "categories": totals,
    }


def write_json(thread_id, value):
    handle, temporary = tempfile.mkstemp(dir=OUT_DIR)
    with os.fdopen(handle, "w") as f:
        json.dump(value, f, separators=(",", ":"))
    os.replace(temporary, os.path.join(OUT_DIR, f"{thread_id}.json"))


def read_json(thread_id):
    try:
        with open(os.path.join(OUT_DIR, f"{thread_id}.json")) as f:
            value = json.load(f)
        return value if value.get("version") == VERSION else {}
    except (OSError, ValueError):
        return {}


class Helper:
    def __init__(self, claude, days):
        self.claude = claude
        self.days = days
        self.logs = ClaudeLogs(os.path.join("*", "*.jsonl"))
        # A resumed thread can change session, so its older subagents sit in another session's folder.
        self.agent_logs = ClaudeLogs(os.path.join("*", "*", "subagents", "**", "agent-*.jsonl"))
        self.retry_at = {}
        self.subagent_logs = {}

    def query(self, sql, args=()):
        db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=5)
        try:
            return db.execute(sql, args).fetchall()
        finally:
            db.close()

    def threads(self):
        return self.query(f"""
            SELECT t.thread_id, p.driver, json_extract(p.payload_json, '$.nativeThreadRef.nativeId'),
              EXISTS (SELECT 1 FROM {P}provider_turns r
                      WHERE r.provider_thread_id = p.provider_thread_id AND r.status = 'running'),
              EXISTS (SELECT 1 FROM {P}subagents s WHERE s.thread_id = t.thread_id)
            FROM {P}threads t
            JOIN {P}provider_threads p ON p.provider_thread_id = t.active_provider_thread_id
            WHERE t.deleted_at IS NULL AND instr(t.thread_id, '/') = 0
              AND julianday(t.updated_at) > julianday('now') - ?
            ORDER BY t.updated_at DESC""", (self.days,))

    def subagent_usage(self, row):
        """(used, max) from T3 where it has them, otherwise from Claude's own subagent log."""
        native_id, thread_usage, turn_usage = row[4], row[5], row[6]
        for raw in (turn_usage, thread_usage):
            usage = json.loads(raw) if raw else None
            if usage and usage.get("usedTokens"):
                return usage["usedTokens"], usage.get("maxTokens")
        if row[3] == "claudeAgent" and native_id:
            path = self.agent_logs.find(f"agent-{native_id}")
            if path:
                stamp = os.stat(path).st_mtime_ns
                cached = self.subagent_logs.get(path)
                if not cached or cached[0] != stamp:
                    cached = self.subagent_logs[path] = (stamp, read_tail_usage(path)[0])
                return cached[1], None
        return None, None

    def subagents(self, thread_id, main_model, main_max):
        rows = self.query(f"""
            SELECT s.subagent_id, s.status,
              COALESCE(json_extract(s.payload_json, '$.title'), substr(json_extract(s.payload_json, '$.prompt'), 1, 80)),
              s.driver, json_extract(s.payload_json, '$.nativeTaskRef.nativeId'),
              (SELECT json_extract(p.payload_json, '$.contextUsage') FROM {P}provider_threads p
               WHERE p.provider_thread_id = COALESCE(s.provider_thread_id, c.active_provider_thread_id)),
              (SELECT json_extract(r.payload_json, '$.tokenUsage') FROM {P}provider_turns r
               WHERE r.provider_thread_id = COALESCE(s.provider_thread_id, c.active_provider_thread_id)
                 AND json_extract(r.payload_json, '$.tokenUsage.usedTokens') > 0
               ORDER BY r.ordinal DESC LIMIT 1),
              COALESCE(json_extract(s.payload_json, '$.executedModel'), json_extract(s.payload_json, '$.model'))
            FROM {P}subagents s LEFT JOIN {P}threads c ON c.thread_id = s.child_thread_id
            WHERE s.thread_id = ?
            ORDER BY s.started_at DESC, s.subagent_id""", (thread_id,))
        out = []
        for row in rows[:MAX_SUBAGENTS]:
            used, maximum = self.subagent_usage(row)
            # Claude's logs do not record the window; the parent's holds only for the same model.
            if used and maximum is None and row[3] == "claudeAgent" and row[7] and row[7] == main_model:
                maximum = main_max
            out.append({"id": row[0], "status": row[1], "title": row[2], "driver": row[3], "model": row[7],
                        "usedTokens": used, "maxTokens": maximum})
        return out, len(rows)

    def update(self, thread_id, driver, session_id, running, has_subagents):
        previous = read_json(thread_id)
        breakdown = previous.get("breakdown") if previous.get("sessionId") == session_id else None
        source = previous.get("sourceMtime") if breakdown else None
        model = previous.get("model") if breakdown else None
        session_log = self.logs.find(session_id) if driver == "claudeAgent" and session_id else None
        if not session_log and not has_subagents:
            return False
        if session_log:
            mtime = os.stat(session_log).st_mtime
            quiet = time.time() - mtime >= QUIET_SECONDS
            due = breakdown is None or (mtime != source and not running)
            if due and quiet and time.time() >= self.retry_at.get(thread_id, 0):
                started = time.time()
                cwd, model, t3_chars, builtin_chars = read_session_facts(session_log)
                result = probe_claude(self.claude, session_id, cwd, model) if cwd and model and os.path.isdir(cwd) else None
                if result and result.get("totalTokens"):
                    breakdown = {**build_breakdown(result, t3_chars, builtin_chars), "measuredAt": now_iso()}
                    source = mtime
                    log(thread_id[:8], "measured", breakdown["totalTokens"], f"in {time.time() - started:.1f}s")
                else:
                    self.retry_at[thread_id] = time.time() + RETRY_SECONDS
                    log(thread_id[:8], "no breakdown; will retry later")
        subagents, count = (
            self.subagents(thread_id, model, breakdown and breakdown["maxTokens"])
            if has_subagents else ([], 0))
        value = {"version": VERSION, "threadId": thread_id, "sessionId": session_id, "sourceMtime": source,
                 "model": model, "breakdown": breakdown, "subagents": subagents, "subagentCount": count}
        if value != previous and (breakdown or subagents):
            write_json(thread_id, value)
            return True
        return False

    def tick(self):
        for thread in self.threads():
            try:
                self.update(*thread)
            except (OSError, ValueError, KeyError, sqlite3.Error) as error:
                log(thread[0][:8], type(error).__name__, error)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="update every recent thread and exit")
    parser.add_argument("--days", type=int, default=14, help="only threads active in this many days")
    parser.add_argument("--claude", default="claude", help="path to the claude command")
    args = parser.parse_args()
    if not os.path.exists(DB):
        sys.exit(f"No T3 Code database at {DB}")
    os.makedirs(OUT_DIR, mode=0o700, exist_ok=True)
    helper = Helper(args.claude, args.days)
    while True:
        try:
            helper.tick()
        except sqlite3.Error as error:
            log("database", error)
        if args.once:
            return
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
