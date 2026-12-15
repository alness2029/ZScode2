"""Tests for app.py. They use a fake Claude, so they need no login or internet.

    pip install flask pytest
    python -m pytest
"""

import io
import json
import sys
import threading
import zipfile

import pytest

import app as zscode


# ---------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------

@pytest.fixture(autouse=True)
def clean_state():
    yield
    zscode.REVIEWS.clear()
    zscode.PROJECTS.clear()
    zscode.FIXES.clear()


def review_output(findings=None, statuses=None, **extra):
    """What Claude returns for a review."""
    statuses = statuses or {}
    out = {
        "summary": "A small app.",
        "project_type": "web app",
        "languages": ["Python"],
        "criteria": [{"id": cid, "status": statuses.get(cid, "pass"), "note": ""} for cid in zscode.CRITERIA],
        "findings": findings or [],
        "ideas": [{"title": "Add tests", "pitch": "Cover login.", "impact": "high", "effort": "small", "category": "testing"}],
        "originality": {"verdict": "no_concerns", "explanation": "", "suspects": []},
        "prescan_verdicts": [],
        "vibe_signals": {"likelihood": "low", "signals": []},
        "learning_path": [],
    }
    out.update(extra)
    return out


def finding(severity="high", file="app.py", line=1, title="Problem", criterion="S3", category="security"):
    return {
        "severity": severity, "category": category, "criterion": criterion, "file": file, "line": line,
        "title": title, "explanation": "Why it matters.", "fix": "How to fix.", "fixed_code": "", "learn": "",
    }


def fix_output(content, path="a.py", summary="", findings=(0,)):
    return {"files": [{"path": path, "content": content, "summary": summary, "findings": list(findings)}], "skipped": [], "notes": ""}


@pytest.fixture
def fake_cli(monkeypatch):
    """Replace Claude. Call it with the answer Claude should give; it returns a list of the calls made."""

    def install(structured=None, messages=None):
        calls = []
        if messages is None:
            messages = [{"type": "result", "is_error": False, "structured_output": structured}]

        def fake_build_cmd(system_prompt, depth="", **options):
            calls.append({"system": system_prompt, "depth": depth, **options})
            return ["fake-claude"], None

        def fake_run_stream(cmd, prompt, folder, prompt_file=None):
            calls[-1]["prompt"] = prompt
            yield from messages

        monkeypatch.setattr(zscode, "build_cmd", fake_build_cmd)
        monkeypatch.setattr(zscode, "run_stream", fake_run_stream)
        return calls

    return install


def run(events):
    events = list(events)
    return events, events[-1]


def one_file(content, path="app.py"):
    return [{"path": path, "content": content}]


def titles(checks):
    return [c["title"] for c in checks]


# ---------------------------------------------------------------------
# Rubric and score
# ---------------------------------------------------------------------

def all_status(status):
    return [{"id": cid, "status": status, "note": ""} for cid in zscode.CRITERIA]


def category(score, cid):
    return next(c for c in score["categories"] if c["id"] == cid)


def test_everything_passing_scores_100_and_an_a():
    s = zscode.score_report(all_status("pass"), [])
    assert s["overall"] == 100 and s["grade"] == "A" and s["cap_reason"] is None
    assert all(c["score"] == 10 for c in s["categories"])


def test_everything_failing_scores_0():
    s = zscode.score_report(all_status("fail"), [])
    assert s["overall"] == 0 and s["grade"] == "F"


def test_partial_is_half_a_point():
    s = zscode.score_report(all_status("partial"), [])
    assert s["overall"] == 50 and s["grade"] == "D"


def test_critical_finding_caps_at_54():
    s = zscode.score_report(all_status("pass"), [finding("critical")])
    assert s["overall"] == 54 and s["raw_overall"] == 100 and s["grade"] == "D"
    assert "critical" in s["cap_reason"]


def test_high_finding_caps_at_69():
    s = zscode.score_report(all_status("pass"), [finding("high")])
    assert s["overall"] == 69 and s["grade"] == "C"


def test_critical_cap_wins_over_high_cap():
    assert zscode.score_report(all_status("pass"), [finding("high"), finding("critical")])["overall"] == 54


def test_cap_never_raises_a_low_score():
    s = zscode.score_report(all_status("fail"), [finding("critical")])
    assert s["overall"] == 0 and s["cap_reason"] is None


def test_na_criteria_are_left_out_of_the_average():
    results = all_status("pass")
    results[0]["status"] = "na"  # S1
    assert category(zscode.score_report(results, []), "security")["score"] == 10


def test_category_with_nothing_applicable_is_dropped_from_the_weights():
    results = [{"id": cid, "status": "na" if zscode.CRITERIA[cid][0] == "testing" else "pass", "note": ""} for cid in zscode.CRITERIA]
    s = zscode.score_report(results, [])
    assert category(s, "testing")["score"] is None and s["overall"] == 100


def test_weighting_uses_category_weights():
    results = [{"id": cid, "status": "fail" if zscode.CRITERIA[cid][0] == "security" else "pass", "note": ""} for cid in zscode.CRITERIA]
    total = sum(c["weight"] for c in zscode.CATEGORIES)
    security = zscode.CATEGORIES[0]["weight"]
    assert zscode.score_report(results, [])["overall"] == round(100 * (total - security) / total, 1)


def test_missing_and_unknown_criteria_are_ignored():
    s = zscode.score_report([{"id": "S1", "status": "pass"}, {"id": "ZZ9", "status": "fail"}], [])
    assert s["overall"] == 100


def test_finding_counts():
    s = zscode.score_report(all_status("pass"), [finding("low"), finding("low"), finding("info", category="quality")])
    assert s["severity_counts"]["low"] == 2 and s["severity_counts"]["info"] == 1
    assert category(s, "quality")["finding_count"] == 1


def test_grade_boundaries():
    scores = (100, 85, 84.9, 70, 69.9, 55, 54.9, 40, 39.9, 0)
    assert [zscode.grade_for(x)[0] for x in scores] == ["A", "A", "B", "B", "C", "C", "D", "D", "F", "F"]


# ---------------------------------------------------------------------
# Automated checks
# ---------------------------------------------------------------------

def test_finds_and_masks_an_aws_key():
    key = "AKIA" + "ABCDEFGHIJKLMNOP"
    out = zscode.scan_secrets(one_file(f'KEY = "{key}"\n'))
    assert len(out) == 1 and out[0]["severity"] == "critical" and out[0]["line"] == 1
    assert key not in out[0]["detail"]  # never echo the full secret back


def test_literal_password_is_flagged_but_placeholders_are_not():
    assert titles(zscode.scan_secrets(one_file('db_password = "s3cretvalue"'))) == ["Hard-coded db_password"]
    for placeholder in ("changeme", "your-password-here", "xxxxxxxx", "<password>"):
        assert zscode.scan_secrets(one_file(f'password = "{placeholder}"')) == [], placeholder


def test_specific_secret_is_not_reported_twice_on_one_line():
    out = zscode.scan_secrets(one_file('api_key = "sk-ant-' + "a" * 30 + '"'))
    assert len(out) == 1 and "Anthropic" in out[0]["title"]


def test_eval_is_flagged_but_method_calls_named_eval_are_not():
    assert "eval / exec on dynamic code" in titles(zscode.scan_risky(one_file("x = eval(user_input)")))
    assert zscode.scan_risky(one_file("model.eval()")) == []


def test_sql_string_building_vs_parameterised():
    assert titles(zscode.scan_risky(one_file('db.execute(f"SELECT * FROM t WHERE id = {uid}")'))) == ["SQL built with string formatting"]
    assert zscode.scan_risky(one_file('db.execute("SELECT * FROM t WHERE id = ?", (uid,))')) == []


def test_clearing_innerhtml_is_fine_but_assigning_data_is_not():
    assert zscode.scan_risky(one_file('el.innerHTML = "";', "a.js")) == []
    assert titles(zscode.scan_risky(one_file("el.innerHTML = msg;", "a.js"))) == ["innerHTML / document.write"]


def test_yaml_safe_loader_is_not_flagged():
    assert zscode.scan_risky(one_file("yaml.load(s, Loader=yaml.SafeLoader)")) == []
    assert titles(zscode.scan_risky(one_file("yaml.load(s)"))) == ["Unsafe deserialisation"]


def test_originality_markers():
    out = zscode.scan_originality(one_file("# Copyright (c) 2020 Someone\n# adapted from https://stackoverflow.com/q/1\n"))
    expected = {"Licence or copyright notice", "Link to an outside code source", "Comment says code was copied or adapted"}
    assert expected <= set(titles(out))
    assert zscode.scan_originality(one_file("x = 1", "vendor/lib.js"))[0]["title"] == "Looks like vendored / third-party code"


def test_duplicate_blocks_across_files():
    block = "\n".join(f"total_value_{i} = compute_something(item_{i}, factor={i})" for i in range(8))
    out = zscode.find_duplicates([{"path": "a.py", "content": block}, {"path": "b.py", "content": "x = 1\n" + block}])
    assert len(out) == 1 and out[0]["file"] == "a.py" and "b.py lines 2–9" in out[0]["detail"]


def test_short_or_trivial_repeats_are_not_duplicates():
    assert zscode.find_duplicates([{"path": "a.py", "content": "}\n" * 50}]) == []


def test_sample_project_is_caught():
    files = [{"path": p.relative_to(zscode.SAMPLE).as_posix(), "content": p.read_text(encoding="utf-8")}
             for p in sorted(zscode.SAMPLE.rglob("*")) if p.is_file()]
    checks = zscode.run_all_checks(files)["checks"]
    expected = {"SQL built with string formatting", "eval / exec on dynamic code", "Debug mode on", "innerHTML / document.write"}
    assert expected <= set(titles(checks))
    assert checks[0]["severity"] == "critical"  # sorted most severe first


# ---------------------------------------------------------------------
# Projects
# ---------------------------------------------------------------------

@pytest.mark.parametrize("raw,expected", [
    ("app.py", "app.py"), ("src\\x.js", "src/x.js"), ("./a/b.py", "a/b.py"), ("../etc/passwd", None),
    ("a/../../b", None), ("/etc/passwd", None), ("C:/x.py", None), ("", None),
])
def test_safe_relpath(raw, expected):
    assert zscode.safe_relpath(raw) == expected


def test_make_changes_skips_unsafe_and_unchanged_paths():
    project = zscode.create_project({"type": "upload"}, [{"path": "a.py", "content": "x = 1\n"}])
    changes = zscode.make_changes(project, {"a.py": "x = 1\n", "../evil.py": "boom", "b.py": "new\n"})
    assert [(c["path"], c["status"]) for c in changes] == [("b.py", "added")]
    changes = zscode.make_changes(project, {"a.py": "x = 2\n"})
    assert changes[0]["status"] == "modified" and changes[0]["added"] == 1 and changes[0]["removed"] == 1


def test_apply_updates_the_project_in_memory():
    project = zscode.create_project({"type": "upload"}, [{"path": "a.py", "content": "x\n"}])
    assert zscode.apply_changes(project, zscode.make_changes(project, {"a.py": "y\n"})) == {"paths": ["a.py"]}
    assert project["files"][0]["content"] == "y\n"


def test_scratch_copy_round_trip(tmp_path):
    project = zscode.create_project({"type": "upload"}, [{"path": "src/a.py", "content": "x\n"}, {"path": "../bad", "content": "no"}])
    folder = tmp_path / "scratch"
    zscode.write_scratch_copy(project, folder)
    assert zscode.read_scratch_copy(folder) == {"src/a.py": "x\n"}
    assert not (tmp_path / "bad").exists()


def test_zip_contains_current_files():
    project = zscode.create_project({"type": "upload"}, [{"path": "a.py", "content": "x\n"}])
    assert zipfile.ZipFile(io.BytesIO(zscode.zip_files(project))).namelist() == ["a.py"]


def test_clean_files_renames_colliding_paths():
    files, _ = zscode.clean_files([
        {"path": "../x", "content": "a"}, {"path": "/abs", "content": "b"}, {"path": "", "content": "c"},
        {"path": "app.py", "content": "d"}, {"path": "app.py", "content": "e"},
        {"path": "Makefile", "content": "f"}, {"path": "Makefile", "content": "g"},
    ])
    assert [f["path"] for f in files] == [
        "pasted-code.txt", "pasted-code-2.txt", "pasted-code-3.txt", "app.py", "app-2.py", "Makefile", "Makefile-2",
    ]


def test_clean_files_skips_empty_binary_and_oversized(monkeypatch):
    monkeypatch.setattr(zscode, "MAX_TOTAL", 5)
    files, notes = zscode.clean_files([
        {"path": "a", "content": "  "}, {"path": "b", "content": "x\x00"},
        {"path": "c", "content": "1234"}, {"path": "d", "content": "56"},
    ])
    assert [f["path"] for f in files] == ["c"] and len(notes) == 2


# ---------------------------------------------------------------------
# Running Claude
# ---------------------------------------------------------------------

@pytest.fixture
def no_cli(monkeypatch):
    monkeypatch.setattr(zscode, "find_claude", lambda: "claude")


def test_read_only_runs_get_no_tools(no_cli):
    cmd, prompt_file = zscode.build_cmd("system", "fast")
    try:
        assert cmd[cmd.index("--tools") + 1] == ""
        assert "--allowedTools" not in cmd and "--restricted" in cmd and "--strict-mcp-config" in cmd
        assert cmd[cmd.index("--model") + 1] == "haiku"
        assert "--no-session-persistence" in cmd
        assert prompt_file.read_text(encoding="utf-8") == "system"
    finally:
        prompt_file.unlink()


def test_execute_profile_denies_inline_code_and_installs(no_cli):
    cmd, prompt_file = zscode.build_cmd("system", execute=True)
    prompt_file.unlink()
    denied = set(cmd[cmd.index("--disallowedTools") + 1:])
    for shell in ("Bash", "PowerShell"):
        for c in ("python -c*", "python3 -c*", "py -c*", "node -e*", "node --eval*", "node -p*", "node --print*",
                  "python3 -m pip*", "py -m venv*", "python3 -m http*", "pip*", "npm*", "curl*", "git*"):
            assert f"{shell}({c})" in denied, (shell, c)
    assert {"WebFetch", "WebSearch"} <= denied


def test_resume_keeps_the_session(no_cli):
    cmd, prompt_file = zscode.build_cmd("system", resume="abc", persist=True)
    prompt_file.unlink()
    assert cmd[cmd.index("--resume") + 1] == "abc" and "--no-session-persistence" not in cmd


NOISY_CLI = r"""
import sys, json
sys.stdin.read()
sys.stderr.write("E" * 2_000_000)   # far more than a pipe buffer holds
sys.stderr.flush()
print(json.dumps({"type": "result", "is_error": False, "structured_output": {"ok": True}}))
sys.exit(3)
"""


def test_run_stream_does_not_hang_when_the_cli_writes_lots_to_stderr(tmp_path):
    script = tmp_path / "fake_cli.py"
    script.write_text(NOISY_CLI)
    out = []
    t = threading.Thread(target=lambda: out.extend(zscode.run_stream([sys.executable, str(script)], "prompt", tmp_path)), daemon=True)
    t.start()
    t.join(timeout=20)
    assert not t.is_alive(), "run_stream hung reading stdout while stderr was full"
    assert out[0]["structured_output"] == {"ok": True}
    assert out[-1]["type"] == "_exit_error" and out[-1]["message"].startswith("E")


def test_run_stream_reports_a_cli_that_exits_without_reading(tmp_path):
    script = tmp_path / "dies.py"
    script.write_text("import sys; sys.stderr.write('not logged in'); sys.exit(1)")
    out = list(zscode.run_stream([sys.executable, str(script)], "x" * 1_000_000, tmp_path))
    assert out == [{"type": "_exit_error", "message": "not logged in"}]


def test_run_stream_removes_the_system_prompt_file(tmp_path):
    script = tmp_path / "ok.py"
    script.write_text("import sys; sys.stdin.read()")
    prompt_file = tmp_path / "system.txt"
    prompt_file.write_text("s")
    assert list(zscode.run_stream([sys.executable, str(script)], "p", tmp_path, prompt_file)) == []
    assert not prompt_file.exists()


def test_numbered_listing():
    out = zscode.numbered_listing([{"path": "a.py", "content": "\n".join(f"l{i}" for i in range(1, 11))}])
    assert out.startswith('<file path="a.py" language="py">\n 1| l1\n') and "10| l10\n</file>" in out


# ---------------------------------------------------------------------
# Reviews
# ---------------------------------------------------------------------

def test_review_builds_a_scored_report(fake_cli):
    calls = fake_cli(review_output(findings=[finding("low", line=2), finding("critical", line=1)]))
    events, last = run(zscode.run_review({"source": "paste", "mode": "programmer", "files": one_file("x = eval(input())\n")}))
    assert [e["stage"] for e in events if e["type"] == "stage"] == ["prescan", "review", "score"]
    r = last["data"]
    assert last["type"] == "report" and r["mode"] == "programmer" and r["round"] == 1
    assert [f["severity"] for f in r["findings"]] == ["critical", "low"]  # most severe first
    assert [f["index"] for f in r["findings"]] == [0, 1]
    assert r["score"]["overall"] == 54  # capped by the critical finding
    assert r["prescan"]["checks"][0]["verdict"] == "unsure"
    assert r["execution_gate"]["allowed"] is False  # pasted code is never run
    assert zscode.REVIEWS[r["id"]]["report"] is r
    assert "eval(input())" in calls[0]["prompt"] and calls[0]["schema"]["properties"]["vibe_signals"]


def test_rereview_round_links_to_the_previous_one(fake_cli):
    fake_cli(review_output(findings=[finding("high")]))
    _, first = run(zscode.run_review({"source": "upload", "mode": "novice", "files": one_file("x", "a.py")}))
    fake_cli(review_output())
    _, second = run(zscode.run_review({"project_id": first["data"]["project_id"], "mode": "novice"}))
    r = second["data"]
    assert r["round"] == 2 and r["previous"]["score"] == 69 and r["score"]["overall"] == 100
    assert [x["score"] for x in r["rounds"]] == [69, 100]


def test_review_reports_cli_errors(fake_cli):
    fake_cli(messages=[{"type": "_exit_error", "message": "Not logged in"}])
    _, last = run(zscode.run_review({"source": "paste", "files": one_file("x", "a.py")}))
    assert last == {"type": "error", "message": "Not logged in"}


def test_review_with_no_files(fake_cli):
    fake_cli(review_output())
    _, last = run(zscode.run_review({"source": "paste", "files": []}))
    assert last["type"] == "error"


def test_vibecoder_schema_asks_for_ship_verdict():
    s = zscode.review_schema("vibecoder")
    assert "ship_verdict" in s["properties"] and "vibe_signals" not in s["properties"]
    assert set(s["required"]) == set(s["properties"])


# ---------------------------------------------------------------------
# Running code while fixing (the execution gate)
# ---------------------------------------------------------------------

def gate_for(source_type, checks=(), originality=None):
    project = {"source": {"type": source_type}}
    report = {"prescan": {"checks": list(checks)}, "originality": originality or {}}
    return zscode.execution_gate(project, report)


def test_gate_allows_a_clean_upload():
    assert gate_for("upload") == {"allowed": True, "reasons": []}


def test_gate_refuses_pasted_and_sample_code():
    assert gate_for("paste")["allowed"] is False
    assert gate_for("sample")["allowed"] is False


def test_gate_refuses_code_with_originality_markers():
    check = {"kind": "originality", "file": "lib.js", "line": 1, "title": "Licence or copyright notice"}
    g = gate_for("upload", [check, check])
    assert g["allowed"] is False and len(g["reasons"]) == 1  # de-duplicated
    assert gate_for("upload", originality={"verdict": "needs_review"})["allowed"] is False
    suspect = {"file": "a.py", "line": 3, "likely_source": "a tutorial", "confidence": "medium"}
    assert gate_for("upload", originality={"suspects": [suspect]})["allowed"] is False
    assert gate_for("upload", originality={"suspects": [{**suspect, "confidence": "low"}]})["allowed"] is True


# ---------------------------------------------------------------------
# Fixes
# ---------------------------------------------------------------------

def reviewed_project(fake_cli, source="upload"):
    fake_cli(review_output(findings=[finding("high", line=1), finding("info", line=1)]))
    _, last = run(zscode.run_review({"source": source, "mode": "programmer", "files": one_file("x = 1\n", "a.py")}))
    return last["data"]


def test_execute_is_refused_server_side_for_pasted_code(fake_cli):
    r = reviewed_project(fake_cli, source="paste")
    calls = fake_cli({"file_summaries": [], "skipped": [], "checks": [], "notes": ""})
    _, last = run(zscode.run_fix({"review_id": r["id"], "execute": True, "trust_ack": True}))
    assert last["type"] == "error" and "isn't allowed" in last["message"]
    assert calls == []  # Claude was never started


def test_execute_needs_the_trust_tick(fake_cli):
    r = reviewed_project(fake_cli)
    calls = fake_cli({"file_summaries": [], "skipped": [], "checks": [], "notes": ""})
    _, last = run(zscode.run_fix({"review_id": r["id"], "execute": True}))
    assert last["type"] == "error" and "Confirm" in last["message"] and calls == []


def test_default_selection_skips_info_findings(fake_cli):
    r = reviewed_project(fake_cli)
    calls = fake_cli({"files": [], "skipped": [], "notes": ""})
    run(zscode.run_fix({"review_id": r["id"]}))
    assert '"severity": "high"' in calls[0]["prompt"] and '"severity": "info"' not in calls[0]["prompt"]


def test_read_only_fix_then_apply_and_patch(fake_cli):
    r = reviewed_project(fake_cli)
    answer = fix_output("x = 2\n", summary="Changed x.")
    answer["files"].append({"path": "../escape.py", "content": "boom", "summary": "", "findings": []})
    fake_cli(answer)
    _, last = run(zscode.run_fix({"review_id": r["id"], "findings": [0]}))
    assert last["type"] == "fix"
    fx = last["data"]
    assert [c["path"] for c in fx["changes"]] == ["a.py"]  # the escaping path was dropped
    assert fx["changes"][0]["summary"] == "Changed x." and "new_content" not in fx["changes"][0]
    assert "-x = 1\n+x = 2" in zscode.patch_text(fx["id"])
    assert zscode.apply_fix(fx["id"], ["a.py"])["paths"] == ["a.py"]
    assert zscode.PROJECTS[r["project_id"]]["files"][0]["content"] == "x = 2\n"


def test_apply_refuses_a_fix_made_before_the_file_changed(fake_cli):
    r = reviewed_project(fake_cli)
    fake_cli(fix_output("x = 2\n"))
    _, old = run(zscode.run_fix({"review_id": r["id"]}))
    fake_cli(fix_output("x = 3\n"))
    _, new = run(zscode.run_fix({"review_id": r["id"]}))
    zscode.apply_fix(new["data"]["id"], ["a.py"])
    with pytest.raises(ValueError, match="changed since"):
        zscode.apply_fix(old["data"]["id"], ["a.py"])
    assert zscode.PROJECTS[r["project_id"]]["files"][0]["content"] == "x = 3\n"


def test_apply_with_nothing_selected(fake_cli):
    r = reviewed_project(fake_cli)
    fake_cli(fix_output("y\n", findings=()))
    _, last = run(zscode.run_fix({"review_id": r["id"]}))
    with pytest.raises(ValueError, match="No changes selected"):
        zscode.apply_fix(last["data"]["id"], ["other.py"])


# ---------------------------------------------------------------------
# The web server
# ---------------------------------------------------------------------

@pytest.fixture
def client():
    zscode.app.config["TESTING"] = True
    return zscode.app.test_client()


def read_events(response):
    return [json.loads(line) for line in response.get_data(as_text=True).splitlines() if line.strip()]


def test_page_and_rubric_load(client):
    assert client.get("/").status_code == 200
    assert client.get("/static/script.js").mimetype == "text/javascript"
    assert client.get("/static/style.css").status_code == 200
    assert len(client.get("/api/rubric").get_json()["categories"]) == 7


def test_other_hosts_are_refused(client):
    # A DNS-rebinding page would arrive with its own host name.
    assert client.get("/api/rubric", headers={"Host": "evil.example"}).status_code == 403
    assert client.get("/api/rubric", headers={"Host": "127.0.0.1:8000"}).status_code == 200


def test_foreign_origin_is_refused(client):
    assert client.post("/api/review", json={"depth": ""}, headers={"Origin": "https://evil.example"}).status_code == 403


def test_non_json_posts_are_refused(client):
    # Plain-form or text/plain POSTs are what a cross-site page can send without a CORS preflight.
    assert client.post("/api/review", data="{}", content_type="text/plain").status_code == 415
    assert client.post("/api/review", data={"a": "b"}).status_code == 415


def test_unknown_depth_is_refused(client):
    assert client.post("/api/review", json={"depth": "--dangerously-skip-permissions"}).status_code == 400


def test_sample(client):
    assert {f["path"] for f in client.get("/api/sample").get_json()["files"]} == {"app.py", "static/notes.js"}


def test_missing_things_404(client):
    for url in ("/api/report/nope.json", "/api/report/nope.md", "/api/fix/nope.patch", "/api/project/nope.zip"):
        assert client.get(url).status_code == 404


def test_review_fix_apply_flow(client, fake_cli):
    fake_cli(review_output(findings=[finding("high", title="SQL injection")]))
    events = read_events(client.post("/api/review", json={"source": "upload", "mode": "vibecoder", "files": one_file("x = 1\n", "a.py")}))
    report = events[-1]["data"]
    rid = report["id"]
    assert client.get(f"/api/report/{rid}.json").get_json()["id"] == rid
    md = client.get(f"/api/report/{rid}.md")
    assert "attachment" in md.headers["Content-Disposition"] and "SQL injection" in md.get_data(as_text=True)
    assert "## 1. [HIGH] SQL injection" in client.get(f"/api/report/{rid}/agent.md").get_data(as_text=True)

    fake_cli(fix_output("x = 2\n"))
    fx = read_events(client.post("/api/fix", json={"review_id": rid}))[-1]["data"]
    assert client.get(f"/api/fix/{fx['id']}.patch").get_data(as_text=True).startswith("--- a/a.py")
    assert client.post("/api/apply", json={"fix_id": fx["id"], "paths": ["a.py"]}).get_json() == {"paths": ["a.py"]}
    assert client.post("/api/apply", json={"fix_id": "gone", "paths": ["a.py"]}).status_code == 400
    assert client.get(f"/api/project/{report['project_id']}.zip").status_code == 200


def test_followup_needs_a_question(client):
    assert client.post("/api/followup", json={"review_id": "x", "question": "  "}).status_code == 400


def test_followup_streams_the_answer(client, fake_cli):
    fake_cli(review_output())
    rid = read_events(client.post("/api/review", json={"source": "paste", "files": one_file("x", "a.py")}))[-1]["data"]["id"]
    fake_cli(messages=[
        {"type": "system", "subtype": "init", "session_id": "s1"},
        {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hi"}}},
    ])
    events = read_events(client.post("/api/followup", json={"review_id": rid, "question": "why?"}))
    assert events == [{"type": "session", "value": "s1"}, {"type": "text", "value": "Hi"}]
