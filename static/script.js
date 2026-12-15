// Everything the ZScode page does, in this order:
//   1. Helpers for building the page and talking to the server
//   2. Choosing code to review
//   3. Running a review
//   4. Showing a report (one layout per mode)
//   5. Cards shared by the layouts
//   6. Fixes
//   7. Follow-up chat
//   8. The rubric tab and page setup

/* ===== 1. Helpers ===== */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

// h("p.muted.small", { title: "x" }, "text", child, [more, children]) makes an element.
// Text is always added as a text node, so code under review can't inject HTML.
function h(spec, ...rest) {
  const [tag, ...classes] = spec.split(".");
  const el = document.createElement(tag);
  if (classes.length) el.className = classes.join(" ");

  const attrs = rest[0]?.constructor === Object ? rest.shift() : {};
  for (const [name, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name === "checked") el.checked = true;
    else el.setAttribute(name, value === true ? "" : value);
  }
  el.append(...rest.flat(Infinity).filter(kid => kid != null && kid !== false));
  return el;
}

const card = (title, ...body) => h("div.card", h("h2", title), body);
const button = (label, onclick) => h("button.btn.small", { type: "button", onclick }, label);
const linkButton = (label, href) => h("a.btn.small", { href }, label);
const kilo = chars => (chars < 1000 ? `${chars} characters` : `${(chars / 1000).toFixed(1)}k characters`);

function table(headings, rows) {
  const head = h("tr", headings.map(text => h("th", text)));
  return h("div.scroll", h("table", h("thead", head), h("tbody", rows)));
}

function copyButton(label, getText) {
  const btn = button(label, async () => {
    await navigator.clipboard.writeText(await getText());
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = label), 1400);
  });
  return btn;
}

function codeBlock(code) {
  const copy = copyButton("Copy", () => code);
  copy.classList.add("copy");
  return h("pre.code", h("code", code), copy);
}

function showError(message) {
  const el = $("#error");
  el.textContent = message;
  el.hidden = false;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function post(url, data, signal) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    signal,
  });
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({}));
    throw new Error(error || `Server error ${res.status}`);
  }
  return res;
}

const postJSON = async (url, data) => (await post(url, data)).json();

// The server sends one JSON object per line while Claude works.
async function postStream(url, data, onEvent, signal) {
  const res = await post(url, data, signal);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
  }
}

/* ===== 2. Choosing code to review ===== */

const MAX_FILE = 300_000;
const MAX_TOTAL = 400_000;
const SKIP_DIRS =
  /(^|\/)(node_modules|\.git|\.next|\.nuxt|dist|build|out|coverage|__pycache__|\.venv|venv|env|\.idea|\.vscode|target|bin|obj)\//;
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|bmp|svgz|pdf|zip|gz|tar|7z|rar|exe|dll|so|dylib|class|jar|pyc|woff2?|ttf|otf|eot|mp[34]|wav|ogg|mov|avi|db|sqlite3?|lock|bin|pkl)$/i;

let files = []; // [{ path, content }]
let source = "paste"; // or "upload"
let sampleLoaded = false;
let current = null; // the report on screen
let controller = null; // cancels the running review

function setSource(name) {
  source = name;
  localStorage.setItem("source", name);
  $$(".source-btn").forEach(b => b.classList.toggle("active", b.dataset.source === name));
  $("#src-upload").hidden = name !== "upload";
  $("#src-paste").hidden = name !== "paste";
}

function renderFiles(note) {
  if (!files.length) sampleLoaded = false;
  const items = files.map((f, i) => {
    const remove = () => {
      files.splice(i, 1);
      renderFiles();
    };
    return h(
      "li",
      f.path,
      h("span.muted", ` ${f.content.split("\n").length} lines`),
      h("button", { type: "button", "aria-label": `Remove ${f.path}`, onclick: remove }, "×"),
    );
  });
  $("#file-list").replaceChildren(...items);

  const total = files.reduce((n, f) => n + f.content.length, 0);
  const info = [
    files.length > 0 && `${files.length} file(s), ${kilo(total)}`,
    total > MAX_TOTAL && "over the 400k limit, so some files will be skipped",
    note,
  ];
  $("#file-total").textContent = info.filter(Boolean).join(" · ");
}

function addFile(path, content) {
  path = path.replace(/\\/g, "/");
  const existing = files.find(f => f.path === path);
  if (existing) existing.content = content;
  else files.push({ path, content });
}

async function addUploads(uploads) {
  let skipped = 0;
  for (const { path, file } of uploads) {
    const unwanted = SKIP_DIRS.test(path) || BINARY_EXT.test(path) || file.size > MAX_FILE;
    const text = unwanted ? null : await file.text();
    if (text === null || text.includes("\0")) skipped++;
    else addFile(path, text);
  }
  renderFiles(skipped > 0 && `skipped ${skipped} (binary, too large or in a build folder)`);
}

function pickFiles(e) {
  addUploads([...e.target.files].map(file => ({ path: file.webkitRelativePath || file.name, file })));
}

async function dropFiles(e) {
  const entries = [...e.dataTransfer.items].map(item => item.webkitGetAsEntry()).filter(Boolean);
  const uploads = [];
  for (const entry of entries) uploads.push(...(await readEntry(entry, entry.name)));
  addUploads(uploads);
}

// Every file in a dropped file or folder.
async function readEntry(entry, path) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{ path, file }];
  }
  if (SKIP_DIRS.test(path + "/")) return [];
  const reader = entry.createReader();
  const found = [];
  for (;;) {
    // readEntries gives up to 100 entries per call, then an empty list at the end.
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return found;
    for (const child of batch) found.push(...(await readEntry(child, `${path}/${child.name}`)));
  }
}

function addPasted() {
  const code = $("#paste-code").value;
  if (!code.trim()) return;
  addFile($("#paste-name").value.trim() || `snippet-${files.length + 1}.txt`, code);
  $("#paste-code").value = "";
  $("#paste-name").value = "";
  renderFiles();
}

async function loadSample() {
  const sample = await (await fetch("/api/sample")).json();
  setSource("upload");
  files = sample.files;
  sampleLoaded = true;
  $("#note").value = sample.note;
  renderFiles();
}

/* ===== 3. Running a review ===== */

function startReview() {
  const submitted = [...files];
  const pasted = $("#paste-code").value;
  if (source === "paste" && pasted.trim())
    submitted.push({ path: $("#paste-name").value.trim() || "pasted-code.txt", content: pasted });
  if (!submitted.length) return showError("Paste some code or add files first.");

  $("#report").replaceChildren();
  runReview("Reviewing…", {
    source: sampleLoaded && source === "upload" ? "sample" : source,
    files: submitted,
    note: $("#note").value,
    mode: $("input[name=mode]:checked").value,
    depth: $("#depth").value,
  });
}

function rereview(report) {
  return runReview("Re-reviewing…", { project_id: report.project_id, mode: report.mode, depth: $("#depth").value });
}

async function runReview(title, request) {
  const started = Date.now();
  let message;
  const showMessage = text => {
    message = text;
    $("#progress-msg").textContent = `${message} · ${Math.round((Date.now() - started) / 1000)}s`;
  };
  const handlers = {
    stage: ev => {
      showStep(ev.stage);
      showMessage(ev.message);
    },
    progress: ev => showMessage(ev.chars ? `${ev.message} (${kilo(ev.chars)})` : ev.message),
    error: ev => showError(ev.message),
    report: ev => {
      history.replaceState(null, "", "#report=" + ev.data.id);
      showReport(ev.data);
    },
  };

  controller = new AbortController();
  $("#error").hidden = true;
  $("#progress-title").textContent = title;
  $("#progress").hidden = false;
  $("#run").disabled = true;
  showStep(null);
  showMessage("Starting");
  const timer = setInterval(() => showMessage(message), 1000);
  $("#progress").scrollIntoView({ behavior: "smooth", block: "center" });
  try {
    await postStream("/api/review", request, ev => handlers[ev.type]?.(ev), controller.signal);
  } catch (e) {
    showError(e.name === "AbortError" ? "Review cancelled." : "Request failed: " + e.message);
  } finally {
    clearInterval(timer);
    $("#progress").hidden = true;
    $("#run").disabled = false;
  }
}

function showStep(name) {
  const steps = $$(".steps li");
  const active = steps.findIndex(li => li.dataset.step === name);
  steps.forEach((li, i) => (li.className = i < active ? "done" : i === active ? "active" : ""));
}

function showReport(report) {
  current = report;
  $(`input[name=mode][value=${report.mode}]`).checked = true;
  const layouts = { vibecoder: vibecoderReport, novice: noviceReport, programmer: programmerReport };
  $("#report").replaceChildren(...layouts[report.mode](report).filter(Boolean));
  $("#report").scrollIntoView({ behavior: "smooth", block: "start" });
}

function reset() {
  current = null;
  $("#report").replaceChildren();
  history.replaceState(null, "", "#review");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/* ===== 4. Showing a report ===== */

const SEVERITY = {
  critical: { label: "Critical", icon: "◆", tone: "critical" },
  high: { label: "High", icon: "▲", tone: "serious" },
  medium: { label: "Medium", icon: "●", tone: "warning" },
  low: { label: "Low", icon: "○", tone: "neutral" },
  info: { label: "Info", icon: "·", tone: "neutral" },
};
const STATUS = {
  pass: { label: "Pass", icon: "✓", tone: "good" },
  partial: { label: "Partial", icon: "◐", tone: "warning" },
  fail: { label: "Fail", icon: "✕", tone: "critical" },
  na: { label: "N/A", icon: "–", tone: "neutral" },
};
const SHIP = {
  ready: { label: "Ready to share", tone: "good" },
  fix_first: { label: "Fix these before you share it", tone: "warning" },
  do_not_ship: { label: "Not safe to put online yet", tone: "critical" },
};
const ORIGINALITY = {
  no_concerns: { label: "No concerns", icon: "✓", tone: "good" },
  minor_concerns: { label: "Minor concerns", icon: "●", tone: "warning" },
  needs_review: { label: "Needs review", icon: "▲", tone: "serious" },
};
const GRADE_TONE = { A: "good", B: "good", C: "warning", D: "serious", F: "critical" };
const SOURCE_NAMES = { paste: "pasted code", sample: "sample project", upload: "uploaded files" };
const PRESCAN_VERDICT = { confirmed: "Confirmed", false_positive: "False positive", unsure: "Unsure" };

const symbol = ({ icon, tone }) => h(`span.${tone}`, { "aria-hidden": "true" }, icon);
const badge = kind => h("span.badge", symbol(kind), kind.label);
const place = f => f.file + (f.line ? `:${f.line}` : "");
const categoryNames = r => Object.fromEntries(r.score.categories.map(c => [c.id, c.name]));
const indexesOf = (r, severities) => r.findings.filter(f => severities.includes(f.severity)).map(f => f.index);

// A checkbox that adds or removes index from the selected set.
function selectBox(selected, index, attrs) {
  const box = h("input", { type: "checkbox", checked: selected.has(index), ...attrs });
  box.addEventListener("change", () => {
    if (box.checked) selected.add(index);
    else selected.delete(index);
  });
  return box;
}

function noviceReport(r) {
  const selected = new Set(indexesOf(r, ["critical", "high", "medium", "low"]));
  const names = categoryNames(r);
  const findings = r.findings.map(f =>
    h(
      "article.finding",
      h(
        "div.finding-head",
        badge(SEVERITY[f.severity]),
        h("h3", f.title),
        h("span.loc", `${place(f)} · ${f.criterion} · ${names[f.category]}`),
      ),
      h("p", f.explanation),
      h("p", h("strong", "How to fix it: "), f.fix),
      f.fixed_code && codeBlock(f.fixed_code),
      f.learn && h("p", h("strong", "Learn: "), f.learn),
      h("label.pick", selectBox(selected, f.index), "Fix this one for me"),
    ),
  );
  const topics = (r.learning_path || []).map(t => h("li", h("strong", t.topic), ": ", t.why, h("div.muted.small", t.how)));
  return [
    card(r.project_type || "Review", overview(r)),
    categoryScores(r),
    card(
      `What's wrong and how to fix it (${r.findings.length})`,
      findings.length ? findings : h("p.muted", "No problems found."),
    ),
    topics.length > 0 && card("What to learn next", h("ol.topics", topics)),
    fixPanel(r, {
      title: "Get help with the fixes",
      hint: "Writes fixes for the findings you ticked. You'll see each change, and why it was made, before anything is applied.",
      label: "Fix selected",
      getSelected: () => [...selected],
    }),
    ideasCard(r),
    originalityCard(r),
    checksCard(r),
    aiSignalsCard(r),
    chatCard(r),
  ];
}

function programmerReport(r) {
  const selected = new Set(indexesOf(r, ["critical", "high", "medium"]));
  const findings = table(["", "Severity", "Where", "Issue", ""]);
  const drawRows = () => $("tbody", findings).replaceChildren(...r.findings.flatMap(f => findingRows(f, selected)));
  const select = severities => () => {
    selected.clear();
    indexesOf(r, severities).forEach(i => selected.add(i));
    drawRows();
  };
  drawRows();

  return [
    card(r.project_type || "Review", overview(r, button("Re-review", () => rereview(r)))),
    card(
      `Findings (${r.findings.length})`,
      h(
        "div.buttons",
        h("span.muted.small", "Select"),
        button("Critical and high", select(["critical", "high"])),
        button("Medium and up", select(["critical", "high", "medium"])),
        button("All", select(Object.keys(SEVERITY))),
        button("None", select([])),
      ),
      r.findings.length ? findings : h("p.muted", "No findings."),
    ),
    fixPanel(r, {
      title: "Patches",
      hint: "Writes minimal diffs for the selected findings. You accept or reject them file by file.",
      label: "Generate patches",
      getSelected: () => [...selected],
    }),
    categoryScores(r),
    checksCard(r),
    originalityCard(r),
    ideasCard(r),
    h("details.card", h("summary", "Fix list for an AI coding agent"), agentInstructions(r)),
    aiSignalsCard(r),
    chatCard(r),
  ];
}

// A table row for one finding, plus a hidden row with its details.
function findingRows(f, selected) {
  const box = selectBox(selected, f.index, { "aria-label": `Select ${f.title}` });
  const detail = h(
    "tr",
    { hidden: true },
    h("td"),
    h(
      "td",
      { colspan: 4 },
      h("div", f.explanation),
      h("div.muted", "Fix: " + f.fix),
      f.fixed_code && codeBlock(f.fixed_code),
    ),
  );
  const row = h(
    "tr.selectable",
    h("td", box),
    h("td", badge(SEVERITY[f.severity])),
    h("td.loc", place(f)),
    h("td", h("strong", f.title), h("div.muted.small", `${f.criterion} · ${f.fix}`)),
    h("td", button("Details", () => (detail.hidden = !detail.hidden))),
  );
  return [row, detail];
}

function vibecoderReport(r) {
  const verdict = SHIP[r.ship_verdict?.verdict] || SHIP.fix_first;
  const problems = r.findings.filter(f => f.severity !== "info");
  const scores = h(
    "details.card",
    h("summary", "Scores, automated checks and originality"),
    categoryScores(r),
    checksCard(r),
    originalityCard(r),
    ideasCard(r),
  );
  const summary = h("div.card", h(`h2.verdict.${verdict.tone}`, verdict.label), h("p", r.ship_verdict?.reason), overview(r));
  if (!problems.length) return [summary, card("Nothing serious found"), scores, chatCard(r)];

  return [
    summary,
    fixPanel(r, {
      title: "Fix it for me",
      hint: `Fixes all ${problems.length} problems. You can then check the result and download the fixed project.`,
      label: "Fix everything",
      getSelected: () => problems.map(f => f.index),
      collapseDiffs: true,
    }),
    card(
      "Or give this to your AI agent",
      h("p.muted", "Paste it into Cursor, Copilot, Claude Code or whatever you build with."),
      agentInstructions(r),
    ),
    card(
      `What's wrong (${problems.length})`,
      problems.map(f =>
        h("article.finding", h("div.finding-head", badge(SEVERITY[f.severity]), h("h3", f.title)), h("p", f.explanation)),
      ),
    ),
    scores,
    chatCard(r),
  ];
}

/* ===== 5. Cards shared by the layouts ===== */

function overview(r, extraButton) {
  const s = r.score;
  const counts = Object.entries(SEVERITY)
    .filter(([id]) => s.severity_counts[id])
    .map(([id, kind]) => h("span", symbol(kind), ` ${s.severity_counts[id]} ${kind.label.toLowerCase()}`));
  const lines = r.files.reduce((n, f) => n + f.lines, 0).toLocaleString();
  const facts = [`${r.files.length} file(s)`, `${lines} lines`, r.languages.join(", "), SOURCE_NAMES[r.source.type], ...r.notes];
  return h(
    "div.overview",
    h(
      "div",
      h("div.score", Math.round(s.overall), h("small", "/100")),
      h("div", h(`strong.${GRADE_TONE[s.grade]}`, s.grade), " ", s.grade_meaning),
    ),
    h(
      "div",
      h("p", r.summary),
      s.cap_reason && h("p.muted.small", `${s.cap_reason} Without the cap it would be ${s.raw_overall}.`),
      h("div.counts", counts),
      h("p.muted.small", facts.filter(Boolean).join(" · ")),
      r.rounds.length > 1 && roundHistory(r),
      h("div.buttons", extraButton, linkButton("Download report", `/api/report/${r.id}.md`), button("New review", reset)),
    ),
  );
}

function roundHistory(r) {
  const items = r.rounds.map((round, i) => {
    const item = h(
      "li",
      { class: round.review_id === r.id && "current" },
      `Round ${i + 1}: ${Math.round(round.score)} (${round.grade}), ${round.findings} findings`,
    );
    if (i > 0) {
      const change = Math.round((round.score - r.rounds[i - 1].score) * 10) / 10;
      item.append(" ", change < 0 ? h("span.bad", change) : h("span.good", `+${change}`));
    }
    return item;
  });
  return h("ul.rounds", items);
}

function categoryScores(r) {
  const rows = r.score.categories.flatMap(c => {
    const criteria = h(
      "div.criteria",
      { hidden: true },
      c.criteria.map(k =>
        h("div.criterion", badge(STATUS[k.status]), h("div", h("strong", `${k.id} ${k.name}. `), h("span.muted", k.note))),
      ),
    );
    const toggle = () => {
      criteria.hidden = !criteria.hidden;
      row.setAttribute("aria-expanded", !criteria.hidden);
    };
    const row = h(
      "button.bar-row",
      { type: "button", "aria-expanded": "false", onclick: toggle },
      h("span", c.name, h("small.muted", ` ${c.weight}%`)),
      h("span.track", c.score != null && h("span.fill", { style: `width: ${c.score * 10}%` })),
      h("span.bar-value", c.score ?? "n/a"),
    );
    return [row, criteria];
  });
  return card(
    "Scores by category",
    h("p.muted.small", "Out of 10, with each category's share of the overall score. Click one to see its criteria."),
    rows,
  );
}

function agentInstructions(r) {
  const url = `/api/report/${r.id}/agent.md`;
  const text = fetch(url).then(res => res.text());
  const pre = h("pre.code.wrap", "Loading…");
  text.then(t => (pre.textContent = t));
  return [
    h(
      "div.buttons",
      copyButton("Copy instructions", () => text),
      linkButton("Download as FIXES_FOR_AGENT.md", `${url}?download=1`),
    ),
    pre,
  ];
}

function ideasCard(r) {
  if (!r.ideas.length) return null;
  const names = categoryNames(r);
  const ideas = r.ideas.map(i =>
    h(
      "article.finding",
      h("h3", i.title),
      h("p", i.pitch),
      h("p.muted.small", `${i.impact} impact · ${i.effort} effort · ${names[i.category] || i.category}`),
    ),
  );
  return card("Ideas to improve it", ideas);
}

function originalityCard(r) {
  const o = r.originality;
  const verdict = ORIGINALITY[o.verdict] || { label: "Not assessed", icon: "–", tone: "neutral" };
  const suspects = (o.suspects || []).map(s =>
    h("tr", h("td.loc", place(s)), h("td", s.likely_source), h("td", s.confidence), h("td", s.reason)),
  );
  const markers = r.prescan.checks
    .filter(c => c.kind === "originality")
    .map(c => h("li", h("span.loc", place(c)), ` ${c.title} `, c.snippet && h("code", c.snippet)));
  return card(
    "Originality",
    h("p", badge(verdict), " ", o.explanation),
    suspects.length > 0 && table(["Where", "Possible source", "Confidence", "Why"], suspects),
    markers.length > 0 && [h("h3", "Licence and attribution markers"), h("ul", markers)],
    h(
      "p.muted.small",
      "The reviewer can't search the internet, so this isn't a plagiarism-database check. It looks for code it " +
        "recognises, licence notices, credit comments and bundled libraries. Code flagged here is never run.",
    ),
  );
}

function checksCard(r) {
  const checks = r.prescan.checks.filter(c => c.kind !== "originality");
  if (!checks.length) return null;
  const rows = checks.map(c =>
    h(
      "tr",
      { class: c.verdict === "false_positive" && "dimmed" },
      h("td", badge(SEVERITY[c.severity])),
      h("td.loc", place(c)),
      h("td", c.title, h("div.muted.small", c.detail)),
      h("td.small", PRESCAN_VERDICT[c.verdict], h("div.muted", c.verdict_reason)),
    ),
  );
  return card(
    "Automated checks",
    h("p.muted.small", "Pattern matches found before the review, with the reviewer's verdict on each."),
    table(["Severity", "Where", "Check", "Verdict"], rows),
  );
}

function aiSignalsCard(r) {
  const v = r.vibe_signals;
  if (!v?.signals.length) return null;
  return card(
    "Signs of unreviewed AI generation",
    h("p", "Likelihood: ", h("strong", v.likelihood)),
    h("ul", v.signals.map(signal => h("li", signal))),
    h("p.muted.small", "Not part of the score. No tool can reliably tell AI-written code from human-written code."),
  );
}

/* ===== 6. Fixes ===== */

const ACTION_PREFIX = { run: "$ ", edit: "edited ", blocked: "" };

// Ask for fixes, show the diffs, apply the accepted ones.
function fixPanel(report, { title, hint, label, getSelected, collapseDiffs }) {
  const run = runOption(report.execution_gate);
  const log = h("div.log", { hidden: true });
  const result = h("div");
  const start = h("button.btn.primary", { type: "button", onclick: generate }, label);

  async function generate() {
    const findings = getSelected();
    if (!findings.length) return showError("Select at least one finding to fix.");
    if (run.wanted() && !run.trusted()) return showError("To run code, also tick “This is my own code”.");

    $("#error").hidden = true;
    start.disabled = true;
    result.replaceChildren();
    log.replaceChildren();
    log.hidden = false;

    const progress = h("div");
    const addLine = (text, tone) => {
      log.append(h("div", { class: tone }, text));
      log.scrollTop = log.scrollHeight;
    };
    const handlers = {
      stage: ev => addLine(ev.message),
      progress: ev => {
        if (!progress.isConnected) log.append(progress);
        progress.textContent = `${ev.message}… ${kilo(ev.chars)}`;
      },
      action: ev => addLine(ACTION_PREFIX[ev.kind] + ev.text, ev.kind === "blocked" && "bad"),
      error: ev => {
        addLine("Error: " + ev.message, "bad");
        showError(ev.message);
      },
      fix: ev => {
        addLine(`Done in ${ev.data.duration_s}s.`);
        result.replaceChildren(...fixResult(report, ev.data, collapseDiffs));
      },
    };
    const request = {
      review_id: report.id,
      findings,
      execute: run.wanted(),
      trust_ack: run.trusted(),
      depth: $("#depth").value,
    };
    try {
      await postStream("/api/fix", request, ev => handlers[ev.type]?.(ev));
    } catch (e) {
      showError("Request failed: " + e.message);
    } finally {
      start.disabled = false;
    }
  }

  return card(title, h("p.muted", hint), run.el, h("div.actions", start), log, result);
}

// The checkbox for running the project's own tests, or the reasons it isn't allowed.
function runOption(gate) {
  const runBox = h("input", { type: "checkbox", disabled: !gate.allowed });
  const trustBox = h("input", { type: "checkbox" });
  const trust = h(
    "div.trust",
    { hidden: true },
    h(
      "label",
      trustBox,
      h("span", h("strong", "This is my own code"), " (I wrote it or have read all of it), and I trust it to run on this computer."),
    ),
    h(
      "ul",
      h("li", "It runs in a temporary copy of the project."),
      h("li", "It can use python, node and pytest, but not package installs, downloads, git or network tools."),
      h("li", "This isn't a full sandbox: the code runs with your account's permissions."),
    ),
  );
  const refusal = h("div", h("p.small", "Not available for this project:"), h("ul", gate.reasons.map(reason => h("li", reason))));
  runBox.addEventListener("change", () => (trust.hidden = !runBox.checked));

  const el = h(
    "div.option",
    h(
      "label",
      runBox,
      h(
        "span",
        h("strong", "Run code to check the fixes"),
        h("div.muted.small", "Runs the project's own tests after fixing. Only for code you trust."),
      ),
    ),
    gate.allowed ? trust : refusal,
  );
  return { el, wanted: () => runBox.checked, trusted: () => trustBox.checked };
}

function fixResult(report, fix, collapseDiffs) {
  const out = [];
  if (fix.checks.length) out.push(h("h3", "Checks that were run"), h("ul", fix.checks.map(checkItem)));
  if (fix.notes) out.push(h("p", fix.notes));
  if (fix.skipped.length) {
    const titles = Object.fromEntries(report.findings.map(f => [f.index, f.title]));
    const skipped = fix.skipped.map(s => `${titles[s.finding] || "#" + s.finding} (${s.reason})`);
    out.push(h("p.muted.small", "Not fixed: " + skipped.join("; ")));
  }
  if (!fix.changes.length) return [...out, h("p.muted", "No file changes were proposed.")];

  const accepted = new Set(fix.changes.map(c => c.path));
  const status = h("div");

  async function apply(e, thenReview) {
    const btn = e.currentTarget; // the event loses this after the first await
    if (!accepted.size) return showError("Accept at least one file.");
    btn.disabled = true;
    try {
      const applied = await postJSON("/api/apply", { fix_id: fix.id, paths: [...accepted] });
      status.replaceChildren(
        h("p", `Applied to ${applied.paths.length} file(s).`),
        h(
          "div.buttons",
          linkButton("Download fixed project (.zip)", `/api/project/${report.project_id}.zip`),
          button("Re-review", () => rereview(report)),
        ),
      );
      if (thenReview) await rereview(report);
    } catch (err) {
      showError(err.message);
      btn.disabled = false;
    }
  }

  return [
    ...out,
    h("h3", `Proposed changes (${fix.changes.length})`),
    ...fix.changes.map(change => changeView(change, accepted, collapseDiffs)),
    h(
      "div.actions",
      h("button.btn.primary", { type: "button", onclick: e => apply(e, true) }, "Apply and re-check"),
      h("button.btn", { type: "button", onclick: e => apply(e, false) }, "Apply only"),
      h("a.btn", { href: `/api/fix/${fix.id}.patch` }, "Download .patch"),
    ),
    status,
  ];
}

function checkItem(check) {
  return h(
    "li",
    h("span", { class: check.passed ? "good" : "bad" }, check.passed ? "passed " : "failed "),
    h("code", check.command),
    check.note && h("span.muted", " " + check.note),
  );
}

function changeView(change, accepted, collapsed) {
  const box = h("input", {
    type: "checkbox",
    checked: true,
    onchange: () => (box.checked ? accepted.add(change.path) : accepted.delete(change.path)),
  });
  const diff = diffView(change.diff);
  return h(
    "div.change",
    h(
      "div.change-head",
      h("label.pick", box, "Accept"),
      h("span.path", change.path),
      h(
        "span.small",
        change.status === "added" && "new file ",
        h("span.good", `+${change.added}`),
        " ",
        h("span.bad", `−${change.removed}`),
      ),
    ),
    change.summary && h("p.change-summary", change.summary),
    collapsed ? h("details", h("summary.small", "Show the code changes"), diff) : diff,
  );
}

function diffView(text) {
  const lines = text.replace(/\n$/, "").split("\n");
  return h("div.diff", lines.map(line => h("div", { class: diffClass(line) }, line || " ")));
}

function diffClass(line) {
  if (/^(@@|\+\+\+|---)/.test(line)) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return null;
}

/* ===== 7. Follow-up chat ===== */

function chatCard(r) {
  let sessionId = null;
  const log = h("div.chat-log");
  const input = h("textarea.input", { placeholder: "Ask about a finding, a fix or the score" });
  const send = h("button.btn.primary", "Ask");

  async function ask(e) {
    e.preventDefault();
    const question = input.value.trim();
    if (!question || send.disabled) return;
    input.value = "";
    send.disabled = true;
    const answer = h("div.answer", h("p.muted", "Thinking…"));
    log.append(h("div.question", question), answer);

    let text = "";
    const onEvent = ev => {
      if (ev.type === "session") sessionId = ev.value;
      else if (ev.type === "error") answer.append(h("p.bad", ev.value));
      else if (ev.type === "text") {
        text += ev.value;
        answer.replaceChildren(...renderMarkdown(text));
      }
    };
    const request = { review_id: r.id, question, session_id: sessionId, depth: $("#depth").value };
    try {
      await postStream("/api/followup", request, onEvent);
    } catch (err) {
      answer.replaceChildren(h("p.bad", "Request failed: " + err.message));
    } finally {
      send.disabled = false;
      input.focus();
    }
  }

  const form = h("form.chat-form", { onsubmit: ask }, input, send);
  input.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  return card("Ask about this review", log, form);
}

// Only the Markdown that shows up in answers: code fences, `code` and **bold**.
function renderMarkdown(text) {
  return text.split(/```[\w+-]*\n?/).flatMap((part, i) => {
    if (i % 2) return codeBlock(part.replace(/\n$/, ""));
    const paragraphs = part.split(/\n{2,}/).filter(p => p.trim());
    return paragraphs.map(p => h("p", p.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map(inlineMarkdown)));
  });
}

function inlineMarkdown(token) {
  if (/^`[^`]+`$/.test(token)) return h("code", token.slice(1, -1));
  if (/^\*\*[^*]+\*\*$/.test(token)) return h("strong", token.slice(2, -2));
  return token;
}

/* ===== 8. The rubric tab and page setup ===== */

async function loadRubric() {
  if ($("#rubric-body").hasChildNodes()) return;
  const rubric = await (await fetch("/api/rubric")).json();
  $("#rubric-rules").replaceChildren(h("h3", "How the score is calculated"), h("ul", rubric.rules.map(rule => h("li", rule))));
  const categories = rubric.categories.map(c => {
    const criteria = c.criteria.map(k => h("tr", h("td.loc", k.id), h("td", h("strong", k.name)), h("td.muted", k.description)));
    const title = [c.name, h("small.muted", ` ${c.weight}% of the score`)];
    return card(title, h("p.muted", c.blurb), h("table.rubric", h("tbody", criteria)));
  });
  $("#rubric-body").replaceChildren(...categories);
}

function showView(name) {
  $$(".tab").forEach(tab => {
    const active = tab.dataset.view === name;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", active);
  });
  $$(".view").forEach(view => (view.hidden = view.id !== `view-${name}`));
  if (name === "rubric") loadRubric();
}

function openTab(name) {
  const hash = name === "review" && current ? `report=${current.id}` : name;
  history.replaceState(null, "", "#" + hash);
  showView(name);
}

// Show the tab or report named in the address bar.
async function route() {
  const hash = location.hash.slice(1);
  if (!hash.startsWith("report=")) return showView(hash === "rubric" ? "rubric" : "review");

  showView("review");
  const id = hash.slice("report=".length);
  if (current?.id === id) return;
  const res = await fetch(`/api/report/${encodeURIComponent(id)}.json`);
  if (res.ok) showReport(await res.json());
  else showError("That report is gone. Reports are only kept until the app is closed.");
}

$$(".tab").forEach(tab => tab.addEventListener("click", () => openTab(tab.dataset.view)));
$$(".source-btn").forEach(b => b.addEventListener("click", () => setSource(b.dataset.source)));
$$("input[name=mode]").forEach(radio => {
  if (radio.value === localStorage.getItem("mode")) radio.checked = true;
  radio.addEventListener("change", () => localStorage.setItem("mode", radio.value));
});

$("#pick-files").addEventListener("change", pickFiles);
$("#pick-folder").addEventListener("change", pickFiles);
$("#add-paste").addEventListener("click", addPasted);
$("#sample").addEventListener("click", loadSample);
$("#run").addEventListener("click", startReview);
$("#cancel").addEventListener("click", () => controller?.abort());

const drop = $("#drop");
for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
  drop.addEventListener(type, e => {
    e.preventDefault();
    drop.classList.toggle("over", type === "dragenter" || type === "dragover");
  });
}
drop.addEventListener("drop", dropFiles);

setSource(localStorage.getItem("source") === "upload" ? "upload" : "paste");
window.addEventListener("hashchange", route);
route();
