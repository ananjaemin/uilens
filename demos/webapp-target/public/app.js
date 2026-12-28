// PulseBoard: a deterministic SaaS workspace. The URL fully describes the first
// paint, and every labelled element carries data-uilens-role / -states.

const VIEWS = ["board", "settings", "billing", "canvas", "empty"];
const MAX_NODES = 7;

// ---------------------------------------------------------------- state

const params = new URLSearchParams(location.search);
const redesign = params.get("version") === "v2";
if (redesign) document.documentElement.dataset.version = "v2";
const oneOf = (name, allowed) => (allowed.includes(params.get(name)) ? params.get(name) : allowed[0]);

const state = {
  seed: Math.abs(Number.parseInt(params.get("seed") ?? "1", 10)) || 0,
  view: oneOf("view", VIEWS),
  modal: oneOf("modal", ["0", "1"]) === "1",
  toast: oneOf("toast", ["0", "success", "error"]),
  loading: oneOf("loading", ["0", "inline", "global"]),
  error: oneOf("error", ["0", "1"]) === "1",
  theme: oneOf("theme", ["light", "slate", "indigo"]),
  density: oneOf("density", ["normal", "compact"]),
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createWorkspace(seed) {
  const rng = mulberry32(seed * 2654435761 + 17);
  const int = (min, max) => min + Math.floor(rng() * (max - min + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const chance = (p) => rng() < p;
  const shuffle = (list) => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = int(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };

  const titles = shuffle([
    "Fix duplicate webhook retries", "Draft onboarding checklist", "Rate-limit public API keys",
    "Move search to the new index", "Update invoice email copy", "Audit admin permissions",
    "Reduce cold start on exports", "Add keyboard shortcuts to board", "Review Q3 pricing page",
    "Handle expired invite links", "Backfill missing timezones", "Test restore from backup",
    "Support CSV column mapping", "Trim bundle on login screen", "Document the events schema",
    "Rotate staging credentials", "Improve empty search results", "Sync calendar holidays",
    "Localize date formats", "Alert on failed payouts", "Merge duplicate contacts",
    "Add retry to file uploads", "Clean up unused feature flags", "Verify SSO group mapping",
  ]);
  const people = shuffle(["Mara Lindqvist", "Theo Okafor", "Priya Raman", "Jonas Weil", "Ana Duarte", "Kenji Mori", "Lucia Ferro", "Sam Whitlock"]);
  const projects = shuffle(["Atlas", "Harbor", "Fieldnotes", "Relay", "Juniper", "Northwind Ops"]).slice(0, 3);
  const labels = [["Bug", "bad"], ["Feature", "info"], ["Chore", ""], ["Research", "warn"], ["Ready", "ok"]];
  const firstId = int(104, 780);

  // Kept small on purpose: a uilens lens reports at most 64 detections per frame.
  const tasks = titles.slice(0, int(6, 7)).map((title, i) => ({
    id: `PB-${firstId + i * 3}`,
    title,
    column: i % 3,
    label: chance(0.6) ? pick(labels) : null,
    owner: pick(people),
    comments: int(0, 14),
    done: i % 3 === 2 || chance(0.12),
    locked: chance(0.12),
  }));

  return {
    projects,
    project: projects[0],
    people,
    tasks,
    sprint: int(8, 41),
    selectedTask: chance(0.6) ? pick(tasks).id : null,
    menuTask: seed % 3 === 0 ? tasks[int(0, 2)].id : null,
    shareDisabled: chance(0.35),
    onlyMine: false,
    // Start filtered only when enough tasks match to keep the board populated.
    filter: pick(["Bug", "Feature", "All"].filter((name) => name === "All" || tasks.filter((t) => t.label?.[0] === name).length >= 4).map((name) => (name === "All" ? name : `${name}s`))),
    tab: int(0, 2),
    modalKind: pick(["task", "invite", "project"]),
    dialogWidth: int(43, 56) * 10,
    sidebarWidth: int(200, 236),
    toastPos: pick(["bottom-right", "top-right", "bottom-center"]),
    spinnerAngle: int(0, 23) * 15,
    unread: int(1, 24),
    switches: { digest: chance(0.7), mentions: chance(0.6), weekly: chance(0.4), beta: chance(0.5), autopay: chance(0.6) },
    plan: int(0, 2),
    seats: int(4, 38),
    usage: int(22, 94),
    invoices: Array.from({ length: int(4, 6) }, (_, i) => ({
      id: `INV-${int(2, 9)}${String(410 - i * 7)}`,
      month: ["Dec", "Nov", "Oct", "Sep", "Aug", "Jul"][i],
      amount: `$${int(48, 890)}.00`,
      status: i === 0 && chance(0.5) ? ["Due", "warn"] : chance(0.12) ? ["Failed", "bad"] : ["Paid", "ok"],
    })),
    nodeCount: int(5, MAX_NODES),
    nodesVisited: int(0, 3),
    hue: int(0, 359),
  };
}

const data = createWorkspace(state.seed);
const ui = {
  tab: data.tab,
  menu: state.modal || state.error || state.toast !== "0" || state.loading === "global" ? null : data.menuTask,
  fields: {},
  toastText: null,
};

// ---------------------------------------------------------------- markup helpers

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const mark = (role, ...states) =>
  `data-uilens-role="${role}" data-uilens-states="${states.filter(Boolean).join(",")}"`;

const ICONS = {
  board: "M3 3h4v10H3zM9 3h4v6H9z",
  settings: "M2 5h7M12 5h2M2 11h2M7 11h7M10.5 3.2v3.6M5.5 9.2v3.6",
  billing: "M2 4h12v8H2zM2 7h12M4.5 10h2",
  canvas: "M4 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM12 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5.3 4.8l5.3 2.6M10.7 8.8l-4.3 2.4",
  empty: "M2 9l2-6h8l2 6v4H2zM2 9h3.5l1 2h3l1-2H14",
  search: "M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5L14 14",
  bell: "M4 11V7a4 4 0 0 1 8 0v4l1 1H3zM6.8 14h2.4",
  help: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6.4 6.4a1.7 1.7 0 1 1 2.3 1.6c-.5.2-.7.5-.7 1M8 11.2v.1",
  theme: "M13 9.5A5.5 5.5 0 0 1 6.5 3 5.5 5.5 0 1 0 13 9.5z",
  plus: "M8 3v10M3 8h10",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  close: "M4 4l8 8M12 4l-8 8",
  check: "M3 8.5l3.2 3.2L13 4.8",
  alert: "M8 2l6.5 11.5h-13zM8 6.5v3M8 11.6v.1",
  copy: "M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3",
  trash: "M3 4.5h10M6 4.5v-2h4v2M4.5 4.5l.5 9h6l.5-9",
  filter: "M2 4h12M4.5 8h7M7 12h2",
  link: "M6.5 9.5l3-3M7 4.5l1.5-1.5a3 3 0 0 1 4.5 4.5L11.5 9M9 11.5L7.5 13A3 3 0 0 1 3 8.5L4.5 7",
  edit: "M3 13l.6-3L10.5 3 13 5.5 6 12.4z",
  prev: "M10 3.5L5.5 8l4.5 4.5",
  next: "M6 3.5L10.5 8 6 12.5",
};
const icon = (name, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${name === "more" ? 2.2 : 1.5}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;

const spinner = (label, size = 16) =>
  `<span class="spinner" role="progressbar" aria-label="${esc(label)}" ${mark("spinner")} style="--size:${size}px;--angle:${data.spinnerAngle}deg"><i></i></span>`;

function button(label, action, { kind = "", iconName, disabled = false, loading = false } = {}) {
  return `<button type="button" class="btn ${kind}" data-action="${action}" ${mark("button", disabled && "disabled", loading && "loading_inline")}
    ${disabled || loading ? "disabled" : ""} ${loading ? 'aria-busy="true"' : ""}>${loading ? spinner(`${label} in progress`, 15) : iconName ? icon(iconName, 14) : ""}<span>${esc(label)}</span></button>`;
}
const iconButton = (label, iconName, action, { cls = "", disabled = false, active = false, attrs = "" } = {}) =>
  `<button type="button" class="icon-btn ${cls}" aria-label="${esc(label)}" title="${esc(label)}" data-action="${action}" ${mark("icon_button", disabled && "disabled", active && "active_selected")} ${disabled ? "disabled" : ""} ${attrs}>${icon(iconName, cls.includes("small") ? 14 : 16)}</button>`;
const link = (label, action) =>
  `<a href="#" data-action="${action}" ${mark("link")}>${esc(label)}</a>`;
const chip = (label, tone = "") => `<span class="chip ${tone}" ${mark("badge_chip")}>${esc(label)}</span>`;
const checkbox = (label, action, checked, disabled = false) =>
  `<input type="checkbox" aria-label="${esc(label)}" data-action="${action}" ${mark("checkbox_toggle", checked && "active_selected", disabled && "disabled")} ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}>`;
const toggle = (label, name, disabled = false) => {
  const on = data.switches[name];
  return `<button type="button" class="switch" role="switch" aria-checked="${on}" aria-label="${esc(label)}" data-action="switch:${name}" ${mark("checkbox_toggle", on && "active_selected", disabled && "disabled")} ${disabled ? "disabled" : ""}></button>`;
};
function input(name, { value = "", placeholder = "", type = "text", label = "", disabled = false } = {}) {
  const current = ui.fields[name] ?? value;
  return `<input class="input" name="${name}" type="${type}" value="${esc(current)}" placeholder="${esc(placeholder)}" ${label ? `aria-label="${esc(label)}"` : ""} autocomplete="off" ${mark("text_input", disabled && "disabled")} ${disabled ? "disabled" : ""}>`;
}
const field = (label, name, options) => `<label class="field"><span>${esc(label)}</span>${input(name, options)}</label>`;
const menuItem = (label, iconName, action, { active = false, disabled = false } = {}) =>
  `<button type="button" role="menuitem" class="menu-item ${active ? "active" : ""}" data-action="${action}" ${mark("menu_item", active && "active_selected", disabled && "disabled")} ${active ? 'aria-current="page"' : ""} ${disabled ? "disabled" : ""}>${iconName}<span>${esc(label)}</span></button>`;
const tabs = (labels, disabledIndex = -1) =>
  `<div class="tabs" role="tablist">${labels
    .map((label, i) => {
      const selected = i === Math.min(ui.tab, labels.length - 1);
      return `<button type="button" role="tab" class="tab" aria-selected="${selected}" data-action="tab:${i}" ${mark("tab", selected && "active_selected", i === disabledIndex && "disabled")} ${i === disabledIndex ? "disabled" : ""}>${esc(label)}</button>`;
    })
    .join("")}</div>`;

function avatar(name, small = true) {
  const initials = name.split(" ").map((part) => part[0]).join("");
  const hue = (data.hue + name.charCodeAt(0) * 37) % 360;
  return `<span class="avatar ${small ? "small" : ""}" style="background:hsl(${hue} 42% 40%)" title="${esc(name)}">${initials}</span>`;
}

// ---------------------------------------------------------------- views

const NAV = [
  ["board", "Board", "board"],
  ["canvas", "Flow", "canvas"],
  ["empty", "Reports", "empty"],
  ["billing", "Billing", "billing"],
  ["settings", "Settings", "settings"],
];
const inlineLoading = () => state.loading === "inline";
// While a dialog is open its own submit button is the primary one.
const pageLoading = () => inlineLoading() && !state.modal;
const syncStatus = () => (inlineLoading() ? `<span class="row muted">${spinner("Syncing", 18)}Saving changes</span>` : "");

function taskCard(task) {
  const selected = data.selectedTask === task.id;
  return `<article class="card task ${selected ? "selected" : ""}" data-action="select:${task.id}" ${mark("card", selected && "active_selected")} data-uilens-text="${esc(task.title)}" ${selected ? 'aria-current="true"' : ""}>
    <div class="row">${checkbox(`Complete ${task.id}`, `check:${task.id}`, task.done, task.locked)}${link(task.id, `open:${task.id}`)}<span class="grow"></span>${iconButton(`Actions for ${task.id}`, "more", `menu:${task.id}`, { cls: "small", active: ui.menu === task.id, attrs: `aria-haspopup="menu" aria-expanded="${ui.menu === task.id}"` })}</div>
    <h3 class="${task.done ? "done" : ""}">${esc(task.title)}</h3>
    <div class="row">${task.label ? chip(...task.label) : ""}<span class="grow"></span><span class="muted num">${task.comments ? `${task.comments} notes` : ""}</span>${avatar(task.owner)}</div>
  </article>`;
}

function boardView() {
  const shown = data.tasks.filter(
    (task) =>
      (data.filter === "All" || data.filter === `${task.label?.[0]}s`) && (!data.onlyMine || task.owner === data.people[0]),
  );
  const columns = ["Backlog", "In progress", "Done"].map((name, index) => {
    const items = shown.filter((task) => task.column === index);
    return `<section class="column" aria-label="${name}"><div class="column-head"><h2>${name}</h2><span class="muted num">${items.length}</span><span class="grow"></span>${name === "Done" ? "" : iconButton(`Add to ${name}`, "plus", "modal:task", { cls: "small" })}</div>${items.map(taskCard).join("")}</section>`;
  });
  return `<div class="page-head"><h1>${esc(data.project)}</h1>${chip(`Sprint ${data.sprint}`, "info")}${syncStatus()}<span class="grow"></span>${button("Share", "share", { iconName: "link", disabled: data.shareDisabled })}${button("New task", "modal:task", { kind: "primary", iconName: "plus", loading: pageLoading() })}</div>
    ${tabs(["Board", "List", "Timeline", "Activity"], 3)}
    <div class="row wrap">${["All", "Bugs", "Features"]
      .map((name) => `<button type="button" class="chip" aria-pressed="${data.filter === name}" data-action="filter:${name}" ${mark("badge_chip", data.filter === name && "active_selected")}>${name}</button>`)
      .join("")}<label class="row" style="margin-left:6px">${checkbox("Only my tasks", "mine", data.onlyMine)}<span>Only my tasks</span></label></div>
    <div class="board">${columns.join("")}</div>`;
}

function settingsView() {
  const setting = (title, help, name, disabled) =>
    `<div class="setting"><div class="grow"><h3>${title}</h3><p class="muted">${help}</p></div>${toggle(title, name, disabled)}</div>`;
  return `<div class="page-head"><h1>Settings</h1>${syncStatus()}<span class="grow"></span>${button("Discard", "discard", { disabled: Object.keys(ui.fields).length === 0 })}${button("Save changes", "save", { kind: "primary", loading: pageLoading() })}</div>
    ${tabs(["General", "Members", "Security", "Audit log"], 3)}
    <div class="two-col">
      <div class="stack">
        <section class="card" ${mark("card")} data-uilens-text="Workspace profile"><h2>Workspace profile</h2><div class="form-grid">
          ${field("Workspace name", "ws-name", { value: `${data.project} team` })}
          ${field("Workspace URL", "ws-url", { value: `${data.project.toLowerCase().replace(/\W+/g, "-")}.example.com`, disabled: true })}
          ${field("Contact email", "ws-email", { type: "email", placeholder: "team@example.com" })}
          ${field("Default assignee", "ws-assignee", { value: data.people[0] })}
        </div></section>
        <section class="card" ${mark("card")} data-uilens-text="Notifications"><h2>Notifications</h2>
          ${setting("Daily digest", "One email each morning with open work.", "digest")}
          ${setting("Mentions", "Notify me when someone names me in a note.", "mentions")}
          ${setting("Weekly report", "Available on the Scale plan.", "weekly", true)}
        </section>
      </div>
      <div class="stack">
        <section class="card" ${mark("card")} data-uilens-text="API access"><div class="row"><h2>API access</h2>${chip("Live", "ok")}</div>
          <div class="row" style="margin-top:12px">${input("api-key", { value: `pb_demo_${"•".repeat(12)}`, label: "API key", disabled: true })}${iconButton("Copy API key", "copy", "copied", { cls: "outlined" })}${iconButton("Edit key name", "edit", "modal:project", { cls: "outlined" })}</div>
          <p style="margin-top:10px">${link("Read the API guide", "docs")}</p></section>
        <section class="card" ${mark("card")} data-uilens-text="Members"><div class="row"><h2>Members</h2>${chip(data.seats)}<span class="grow"></span>${button("Invite", "modal:invite", { iconName: "plus" })}</div>
          ${data.people.slice(0, 3).map((name, i) => `<div class="setting">${avatar(name)}<span class="grow">${esc(name)}</span>${chip(["Owner", "Admin", "Member"][i])}${iconButton(`Remove ${name}`, "trash", `remove:${i}`, { cls: "small", disabled: i === 0 || data.people.length <= 3 })}</div>`).join("")}</section>
        <section class="card" ${mark("card")} data-uilens-text="Early features"><div class="row"><div class="grow"><h2>Early features</h2><p class="muted">Try changes before release.</p></div>${toggle("Early features", "beta")}</div></section>
        <div>${button("Delete workspace", "modal:project", { kind: "danger" })}</div>
      </div>
    </div>`;
}

function billingView() {
  const plans = [["Starter", 0, "Up to 5 people"], ["Team", 12, "Unlimited boards"], ["Scale", 29, "SSO and audit log"]];
  return `<div class="page-head"><h1>Billing</h1>${data.invoices[0].status[0] === "Due" ? chip("Payment due", "warn") : chip("Up to date", "ok")}${syncStatus()}<span class="grow"></span>${button("Update payment", "save", { kind: "primary", loading: pageLoading() })}</div>
    ${tabs(["Overview", "Invoices", "Usage"])}
    <div class="plans">${plans
      .map(([name, price, blurb], i) => {
        const current = i === data.plan;
        return `<article class="card plan ${current ? "selected" : ""}" ${mark("card", current && "active_selected")} data-uilens-text="${name} plan" ${current ? 'aria-current="true"' : ""}><div class="row"><h2>${name}</h2>${current ? chip("Current", "info") : ""}</div><p class="price num">$${price} <small>per seat</small></p><p class="muted">${blurb}</p>${button(current ? "Your plan" : `Choose ${name}`, `plan:${i}`, { disabled: current })}</article>`;
      })
      .join("")}</div>
    <div class="two-col">
      <section class="card" ${mark("card")} data-uilens-text="Recent invoices"><div class="row" style="margin-bottom:8px"><h2>Recent invoices</h2><span class="grow"></span>${iconButton("Newer invoices", "prev", "page", { cls: "small", disabled: true })}${iconButton("Older invoices", "next", "page", { cls: "small" })}</div>
        ${data.invoices.map((inv) => `<div class="invoice"><span class="num">${inv.month} 2026</span><span class="num">${inv.amount}</span><span>${chip(...inv.status)}</span>${link(inv.id, `invoice:${inv.id}`)}</div>`).join("")}</section>
      <div class="stack">
        <section class="card" ${mark("card")} data-uilens-text="Payment method"><h2>Payment method</h2><div class="stack" style="margin-top:12px">${field("Name on card", "card-name", { value: data.people[1] })}<div class="row"><div class="grow">${input("card-number", { value: "•••• •••• •••• 4242", label: "Card number", disabled: true })}</div>${iconButton("Edit card", "edit", "modal:project", { cls: "outlined" })}</div>
          <div class="row"><span class="grow">Pay automatically</span>${toggle("Pay automatically", "autopay")}</div></div></section>
        <section class="card" ${mark("card")} data-uilens-text="Storage"><div class="row"><h2>Storage</h2><span class="grow"></span><span class="muted num">${data.usage}% of 50 GB</span></div><div class="meter" style="margin:10px 0"><i style="width:${data.usage}%"></i></div>${link("See what uses space", "docs")}</section>
      </div>
    </div>`;
}

function canvasView() {
  return `<div class="page-head"><h1>Release flow</h1>${chip(`${data.nodeCount} steps`, "info")}${syncStatus()}<span class="grow"></span>${iconButton("Clear progress", "trash", "flow-clear", { cls: "outlined" })}${button("Run flow", "flow-run", { kind: "primary", loading: pageLoading() })}</div>
    ${tabs(["Trail", "History", "Schedule"], 2)}
    <div class="flow">
      <div class="canvas-frame" id="flow-frame"></div>
      <div class="stack">
        <section class="card" ${mark("card")} data-uilens-text="Progress"><div class="row"><h2>Progress</h2>${chip(flow.visited === data.nodeCount ? "Complete" : "Open", flow.visited === data.nodeCount ? "ok" : "warn")}</div><p class="muted num" style="margin:8px 0">${flow.visited} of ${data.nodeCount} steps connected</p><div class="meter"><i style="width:${(flow.visited / data.nodeCount) * 100}%"></i></div></section>
        <section class="card" ${mark("card")} data-uilens-text="Flow options"><h2>Flow options</h2><div class="stack" style="margin-top:12px">${field("Flow name", "flow-name", { value: `${data.project} release` })}<label class="row">${checkbox("Notify the team", "switch:digest", data.switches.digest)}<span>Notify the team</span></label>${link("How flows work", "docs")}</div></section>
      </div>
    </div>`;
}

function emptyView() {
  return `<div class="page-head"><h1>Reports</h1>${syncStatus()}<span class="grow"></span>${button("Export", "export", { disabled: true })}</div>
    ${tabs(["Saved", "Shared", "Archived"])}
    <section class="empty empty-state" data-empty-state><svg class="empty-art" width="112" height="84" viewBox="0 0 112 84" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="10" y="10" width="92" height="64" rx="7"/><path d="M10 26h92M26 60V48M42 60V40M58 60v-8" stroke-linecap="round"/><path d="M74 44l12 12M86 44L74 56" stroke-linecap="round"/></svg>
      <h2>No reports yet</h2><p class="muted">Build a report from ${esc(data.project)} tasks to follow progress over time.</p>
      <div class="row wrap" style="justify-content:center">${button("Create report", "modal:project", { kind: "primary", iconName: "plus", loading: pageLoading() })}${link("Import from CSV", "docs")}</div></section>
    <div class="templates">${[["Cycle time", "Popular"], ["Open bugs", "New"], ["Team load", "Beta"]].map(([name, tag]) => `<article class="card" ${mark("card")} data-uilens-text="${name} template"><div class="row"><h3 class="grow">${name}</h3>${chip(tag)}</div><p class="muted" style="margin-top:6px">${link("Use template", "modal:project")}</p></article>`).join("")}</div>`;
}

const RENDER = { board: boardView, settings: settingsView, billing: billingView, canvas: canvasView, empty: emptyView };

// ---------------------------------------------------------------- layers

const MODALS = {
  task: () => ({
    title: "New task",
    help: `Add work to ${data.project}, sprint ${data.sprint}.`,
    submit: "Create task",
    body: `${field("Title", "task-title", { placeholder: "What needs doing?" })}<div class="form-grid" style="margin:0">${field("Assignee", "task-owner", { value: data.people[2] })}${field("Due date", "task-due", { placeholder: "YYYY-MM-DD" })}</div><label class="row">${checkbox("Notify the assignee", "switch:mentions", data.switches.mentions)}<span>Notify the assignee</span></label>`,
  }),
  invite: () => ({
    title: "Invite a teammate",
    help: "They get access as soon as they accept.",
    submit: "Send invite",
    body: `${field("Email", "invite-email", { type: "email", placeholder: "name@example.com" })}<div class="row wrap">${chip("Member", "info")}${chip(`${data.seats} seats used`)}</div>${field("Message", "invite-note", { value: "Join us on PulseBoard." })}<p>${link("Copy an invite link instead", "copied")}</p>`,
  }),
  project: () => ({
    title: "Edit details",
    help: "Changes apply to everyone in this workspace.",
    submit: "Save details",
    body: `${field("Name", "detail-name", { value: data.projects[1] })}${field("Owner", "detail-owner", { value: data.people[0], disabled: true })}<div class="row"><span class="grow">Visible to guests</span>${toggle("Visible to guests", "beta")}</div>`,
  }),
};

function layers() {
  const parts = [];
  if (ui.menu) {
    parts.push(`<div class="popover" role="menu" id="task-menu" data-layer="1">${menuItem("Edit task", icon("edit", 14), `open:${ui.menu}`)}${menuItem("Copy link", icon("link", 14), "copied")}${menuItem("Move to backlog", icon("board", 14), `backlog:${ui.menu}`)}${menuItem("Delete task", icon("trash", 14), "noop", { disabled: true })}</div>`);
  }
  if (state.loading === "global") {
    parts.push(`<div class="loading-overlay" role="status" data-layer="2" id="loading-overlay">${spinner("Loading workspace", 44)}<h2>Loading ${esc(data.project)}</h2><p class="muted">Fetching tasks and members</p></div>`);
  }
  if (state.toast !== "0") {
    const ok = state.toast === "success";
    const text = ui.toastText ?? (ok ? "Changes saved" : "Could not save changes");
    parts.push(`<div class="toast ${state.toast}" role="${ok ? "status" : "alert"}" data-layer="3" data-pos="${data.toastPos}" ${mark("toast")} data-uilens-text="${esc(text)}">${icon(ok ? "check" : "alert", 18)}<span class="grow">${esc(text)}</span>${link(ok ? "View" : "Retry", ok ? "toast-close" : "save")}${iconButton("Dismiss notification", "close", "toast-close", { cls: "small" })}</div>`);
  }
  if (state.modal) {
    const modal = MODALS[data.modalKind]();
    parts.push(`<div class="backdrop" data-layer="4"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title" data-uilens-dialog style="--dialog:${data.dialogWidth}px"><header><div class="grow"><h2 id="dialog-title">${modal.title}</h2><p class="muted">${esc(modal.help)}</p></div><button type="button" class="icon-btn" aria-label="Close dialog" data-action="modal-close" ${mark("modal_close")}>${icon("close")}</button></header><div class="body">${modal.body}</div><footer>${button("Cancel", "modal-close")}${button(modal.submit, "modal-submit", { kind: "primary", loading: inlineLoading() })}</footer></div></div>`);
  }
  return parts.join("");
}

function shell() {
  const nav = (short) => (short ? NAV.filter(([view]) => view !== "empty") : NAV)
    .map(([view, label, iconName]) => menuItem(label, icon(iconName), `view:${view}`, { active: state.view === view }))
    .join("");
  const brand = `<div class="brand"><span class="brand-mark">${icon("next", 13)}</span><span>PulseBoard</span></div>`;
  return `${state.error ? `<div class="banner" role="alert" data-error-banner>${icon("alert", 18)}<span class="grow">Some changes did not sync. Your work is saved on this device.</span>${button("Try again", "error-retry")}${iconButton("Dismiss error", "close", "error-close", { cls: "small" })}</div>` : ""}
  <div class="shell">
    <aside class="sidebar" style="--sidebar:${data.sidebarWidth}px">${brand}<div role="menu" aria-label="Workspace">${nav(false)}</div>
      <div class="side-label">Projects</div><div role="menu" aria-label="Projects">${data.projects.map((name, i) => menuItem(name, `<span class="swatch" style="background:hsl(${(data.hue + i * 110) % 360} 50% 55%)"></span>`, "view:board", { disabled: i === 2 })).join("")}</div></aside>
    <div class="main">
      <div class="topbar">${brand}<div class="search">${icon("search", 15)}${input("search", { type: "search", placeholder: "Search tasks", label: "Search tasks" })}</div><span class="spacer"></span>${chip(`${data.unread} new`, "info")}${iconButton("Notifications", "bell", "notifications")}${iconButton("Switch theme", "theme", "theme")}<span class="optional">${iconButton("Help", "help", "docs")}</span>${avatar(data.people[0], false)}</div>
      <main class="content">${RENDER[state.view]()}</main>
      <div class="bottom-nav" role="menu" aria-label="Workspace">${nav(true)}</div>
    </div>
  </div>`;
}

// ---------------------------------------------------------------- embedded canvas

const flow = { visited: Math.min(data.nodesVisited, data.nodeCount), points: [], canvas: null, radius: 23 };

function layoutFlow(width, height) {
  const rng = mulberry32(state.seed * 7919 + 5);
  for (let gap = flow.radius * 4; ; gap *= 0.92) {
    const points = [];
    for (let tries = 0; tries < 900 && points.length < data.nodeCount; tries++) {
      const margin = flow.radius + 14;
      const p = { x: margin + rng() * (width - margin * 2), y: margin + rng() * (height - margin * 2) };
      if (points.every((q) => Math.hypot(p.x - q.x, p.y - q.y) >= gap)) points.push(p);
    }
    if (points.length === data.nodeCount) return points;
  }
}

function drawFlow() {
  const { canvas, points, radius, visited } = flow;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  const css = getComputedStyle(document.documentElement);
  const color = (name) => css.getPropertyValue(name).trim();

  ctx.fillStyle = color("--sunken");
  ctx.fillRect(0, 0, rect.width, rect.height);
  ctx.fillStyle = color("--border-strong");
  for (let x = 14; x < rect.width; x += 24) for (let y = 14; y < rect.height; y += 24) ctx.fillRect(x, y, 1.5, 1.5);

  ctx.lineWidth = 4;
  ctx.lineCap = "round";
  ctx.strokeStyle = color("--ok");
  ctx.beginPath();
  points.slice(0, visited).forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.stroke();

  ctx.font = `650 17px Inter, -apple-system, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  points.forEach((p, i) => {
    const done = i < visited;
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = done ? color("--ok") : color("--surface");
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = done ? color("--ok") : color("--accent");
    ctx.stroke();
    ctx.fillStyle = done ? color("--surface") : color("--text");
    ctx.fillText(String(i + 1), p.x, p.y + 1);
  });
}

function mountFlow() {
  const frame = document.getElementById("flow-frame");
  if (!frame) return;
  flow.canvas = document.createElement("canvas");
  flow.canvas.setAttribute("aria-label", "Release flow. Select the numbered steps in order.");
  frame.append(flow.canvas);
  const { width, height } = flow.canvas.getBoundingClientRect();
  flow.points = layoutFlow(width, height);
  flow.canvas.addEventListener("click", (event) => {
    const next = flow.points[flow.visited];
    if (next && Math.hypot(event.offsetX - next.x, event.offsetY - next.y) <= flow.radius) {
      flow.visited += 1;
      render();
    }
  });
  drawFlow();
}

// ---------------------------------------------------------------- render + actions

const appRoot = document.getElementById("app");
const layerRoot = document.getElementById("layers");

function render() {
  const scrollTop = document.querySelector(".content")?.scrollTop ?? 0;
  const focused = document.activeElement;
  const focusKey = focused?.dataset?.action
    ? `[data-action="${CSS.escape(focused.dataset.action)}"]`
    : focused?.name ? `[name="${CSS.escape(focused.name)}"]` : null;

  document.documentElement.dataset.theme = state.theme;
  document.documentElement.dataset.density = state.density;
  appRoot.innerHTML = shell();
  layerRoot.innerHTML = layers();
  appRoot.inert = state.modal || state.loading === "global";
  document.querySelector(".content").scrollTop = scrollTop;

  const overlay = document.getElementById("loading-overlay");
  if (overlay) overlay.style.top = `${document.querySelector(".banner")?.offsetHeight ?? 0}px`;
  mountFlow();
  placeMenu();
  if (focusKey) document.querySelector(focusKey)?.focus({ preventScroll: true });

  const query = new URLSearchParams({
    seed: state.seed, view: state.view, modal: Number(state.modal), toast: state.toast,
    loading: state.loading, error: Number(state.error), theme: state.theme, density: state.density,
  });
  if (redesign) query.set("version", "v2");
  history.replaceState(null, "", `?${query}`);
}

function placeMenu() {
  const menu = document.getElementById("task-menu");
  if (!menu) return;
  const anchor = document.querySelector(`#app [data-action="menu:${ui.menu}"]`);
  if (!anchor || !anchor.offsetParent) return menu.remove();
  const box = anchor.getBoundingClientRect();
  const left = Math.min(Math.max(8, box.right - menu.offsetWidth), innerWidth - menu.offsetWidth - 8);
  const top = Math.min(box.bottom + 4, innerHeight - menu.offsetHeight - 8);
  Object.assign(menu.style, { left: `${left}px`, top: `${top}px` });
}

function notify(kind, text) {
  state.toast = kind;
  ui.toastText = text;
}

function runInline(done) {
  state.loading = "inline";
  render();
  setTimeout(() => {
    state.loading = "0";
    done();
    render();
  }, 900);
}

function submitModal() {
  if (data.modalKind === "task") {
    const title = ui.fields["task-title"]?.trim();
    if (!title) return notify("error", "Give the task a title");
    const last = data.tasks.at(-1);
    data.tasks.unshift({ ...last, id: `PB-${Number(last.id.slice(3)) + data.tasks.length * 3}`, title, column: 0, comments: 0, done: false, locked: false });
    data.filter = "All";
    data.onlyMine = false;
  }
  const message = { task: "Task created", invite: "Invite sent", project: "Details saved" }[data.modalKind];
  runInline(() => {
    state.modal = false;
    ui.fields = {};
    notify("success", message);
  });
}

const ACTIONS = {
  view: (view) => { state.view = view; ui.tab = 0; ui.menu = null; },
  tab: (index) => { ui.tab = Number(index); },
  filter: (name) => { data.filter = name; ui.menu = null; },
  mine: () => { data.onlyMine = !data.onlyMine; },
  select: (id) => { data.selectedTask = data.selectedTask === id ? null : id; },
  check: (id) => { const task = data.tasks.find((t) => t.id === id); task.done = !task.done; },
  menu: (id) => { ui.menu = ui.menu === id ? null : id; },
  backlog: (id) => { data.tasks.find((t) => t.id === id).column = 0; ui.menu = null; notify("success", "Moved to backlog"); },
  open: () => { ui.menu = null; data.modalKind = "project"; state.modal = true; },
  modal: (kind) => { ui.menu = null; data.modalKind = kind; state.modal = true; },
  "modal-close": () => { state.modal = false; },
  "modal-submit": submitModal,
  "toast-close": () => { state.toast = "0"; },
  "error-close": () => { state.error = false; },
  "error-retry": () => runInline(() => { state.error = false; notify("success", "Everything is synced"); }),
  save: () => runInline(() => { ui.fields = {}; notify("success", "Changes saved"); }),
  discard: () => { ui.fields = {}; },
  switch: (name) => { data.switches[name] = !data.switches[name]; },
  plan: (index) => { data.plan = Number(index); notify("success", "Plan updated"); },
  invoice: (id) => notify("success", `${id} downloaded`),
  remove: (index) => { data.people.splice(Number(index), 1); notify("success", "Member removed"); },
  share: () => notify("success", "Share link copied"),
  copied: () => { ui.menu = null; notify("success", "Copied to clipboard"); },
  docs: () => notify("error", "Help is offline in this demo"),
  page: () => notify("error", "No older invoices"),
  notifications: () => { data.unread = 0; notify("success", "All notifications read"); },
  theme: () => { const all = ["light", "slate", "indigo"]; state.theme = all[(all.indexOf(state.theme) + 1) % 3]; },
  "flow-clear": () => { flow.visited = 0; },
  "flow-run": () => runInline(() => { flow.visited = data.nodeCount; notify("success", "Flow finished"); }),
};

document.addEventListener("input", (event) => {
  if (event.target.name) ui.fields[event.target.name] = event.target.value;
});
document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-action]");
  if (target?.tagName === "A") event.preventDefault();
  if (!target) {
    if (ui.menu && !event.target.closest(".popover")) { ui.menu = null; render(); }
    return;
  }
  const [name, arg] = target.dataset.action.split(/:(.*)/s);
  ACTIONS[name]?.(arg);
  render();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (ui.menu) ui.menu = null;
  else if (state.modal) state.modal = false;
  else return;
  render();
});
addEventListener("resize", render);

// ---------------------------------------------------------------- ground truth

const rectOf = (node) => {
  const { left, top, right, bottom } = node.getBoundingClientRect();
  return [left, top, right, bottom];
};
const intersect = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const area = ([x1, y1, x2, y2]) => Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
const layerOf = (node) => Number(node.closest("[data-layer]")?.dataset.layer ?? 0);

function subtract(rect, hole) {
  const cut = intersect(rect, hole);
  if (area(cut) === 0) return [rect];
  return [
    [rect[0], rect[1], rect[2], cut[1]],
    [rect[0], cut[3], rect[2], rect[3]],
    [rect[0], cut[1], cut[0], cut[3]],
    [cut[2], cut[1], rect[2], cut[3]],
  ].filter((piece) => area(piece) > 0);
}

/** The visible part of a node as one box, or null when too little of it shows. */
function visibleBox(node, occluders) {
  const full = rectOf(node);
  let clipped = intersect(full, [0, 0, innerWidth, innerHeight]);
  for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflow !== "visible") clipped = intersect(clipped, rectOf(parent));
  }
  let pieces = area(clipped) > 0 ? [clipped] : [];
  for (const occluder of occluders) {
    if (occluder.layer > layerOf(node)) pieces = pieces.flatMap((piece) => subtract(piece, occluder.rect));
  }
  const shown = pieces.reduce((sum, piece) => sum + area(piece), 0);
  if (shown === 0 || shown < area(full) * 0.3) return null;
  const box = [
    Math.max(0, Math.round(Math.min(...pieces.map((p) => p[0])))),
    Math.max(0, Math.round(Math.min(...pieces.map((p) => p[1])))),
    Math.min(innerWidth, Math.round(Math.max(...pieces.map((p) => p[2])))),
    Math.min(innerHeight, Math.round(Math.max(...pieces.map((p) => p[3])))),
  ];
  return box[2] - box[0] >= 4 && box[3] - box[1] >= 4 ? box : null;
}

window.__UILENS_DOM_GT__ = () => {
  // Opaque surfaces only: the modal backdrop is translucent, so what it dims stays labelled.
  const occluders = [...document.querySelectorAll(".popover, .loading-overlay, .toast, .dialog")].map((node) => ({
    layer: layerOf(node),
    rect: rectOf(node),
  }));
  const dialog = document.querySelector("[data-uilens-dialog]");
  const shows = (selector) => {
    const node = document.querySelector(selector);
    return node !== null && visibleBox(node, occluders) !== null;
  };

  const elements = [];
  for (const node of document.querySelectorAll("[data-uilens-role]")) {
    const bbox = visibleBox(node, occluders);
    if (!bbox) continue;
    const states = node.dataset.uilensStates.split(",").filter(Boolean);
    if (dialog && !dialog.contains(node)) states.push("occluded_behind_modal");
    const text = node.dataset.uilensText ?? (node.getAttribute("aria-label") || node.value || node.placeholder || node.textContent);
    elements.push({ bbox, role: node.dataset.uilensRole, states, text: text.replace(/\s+/g, " ").trim().slice(0, 80) });
  }

  const flags = [
    ["modal_dimmed", dialog !== null],
    ["toast_visible", shows(".toast")],
    ["loading_global", shows(".loading-overlay")],
    ["error_banner", shows("[data-error-banner]")],
    ["embedded_canvas", shows("#flow-frame")],
    ["empty_state", shows("[data-empty-state]")],
  ];
  return { screen_states: flags.filter(([, on]) => on).map(([name]) => name), elements };
};

render();
document.documentElement.dataset.ready = "true";
