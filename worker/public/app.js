// TeamChat web client — plain JS, no build step.
import { linkify, renderMarkdown, setMentionNames } from "./markdown.js";
import { qrSvg } from "./qr.js";
const $ = (id) => document.getElementById(id);
const state = {
  token: localStorage.getItem("token"),
  user: JSON.parse(localStorage.getItem("user") || "null"),
  channels: [],
  workspaces: [],
  workspaceId: localStorage.getItem("workspaceId"),
  role: "member", // your role in the current workspace: owner, admin or member
  incidents: new Map(), // incident id -> summary, for the incident cards in the open channel
  current: null, // { id, name, kind }
  ws: null,
  reconnectDelay: 1000,
  typing: new Map(), // userName -> timeout
  pendingFile: null,
};

// Opened from a notification ("#open=<workspace>:<channel>"): start in that workspace and channel.
{
  const m = location.hash.match(/open=([\w-]+):([\w-]+)/);
  if (m) {
    state.workspaceId = m[1];
    localStorage.setItem(`lastChannel:${m[1]}`, m[2]);
    history.replaceState(null, "", location.pathname + location.search);
  }
}

// ---------- API ----------
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (opts.json) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.json);
  }
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.token) clearSession(); // signed out elsewhere, or the session expired
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { data });
  return data;
}

// The server's own name (APP_NAME) comes with the web app manifest, which phones also read it from.
fetch("/manifest.webmanifest")
  .then((r) => r.json())
  .then(({ name }) => {
    if (!name) return;
    document.title = name;
    $("app-name").textContent = name;
  })
  .catch(() => {}); // keeps the default name

// ---------- Auth ----------
// Invite links look like https://…/#invite=CODE. The code is in the #fragment and is only ever sent in a
// request body, so it doesn't reach server logs.
function inviteFromUrl() {
  const m = location.hash.match(/invite=([A-Za-z0-9_-]{20,})/);
  return m ? m[1] : null;
}
function clearInviteFromUrl() {
  history.replaceState(null, "", location.pathname + location.search);
}

let signupMode = false;
let firstUser = false; // nobody has an account yet: the first one becomes the owner, no invite needed
function setSignupMode(on) {
  signupMode = on;
  document.querySelectorAll(".signup-only").forEach((el) => el.classList.toggle("hidden", !on));
  $("auth-form").querySelector(".invite-field").classList.toggle("hidden", !on || firstUser);
  $("auth-submit").textContent = on ? (firstUser ? "Create owner account" : "Create account") : "Sign in";
  $("auth-subtitle").textContent = on
    ? firstUser
      ? "Create the first account. You'll own this TeamChat and invite your team."
      : "Create your account with your invite"
    : "Sign in to your team";
  $("auth-toggle").textContent = on ? "Have an account? Sign in" : "Have an invite? Create an account";
  askForCode(false);
}
/** Shows the field for the second step, once the server has asked for a code. */
function askForCode(on) {
  const field = $("code-field");
  const input = field.querySelector("input");
  if (on === !field.classList.contains("hidden")) return on && input.select();
  field.classList.toggle("hidden", !on);
  input.required = on;
  input.value = "";
  if (on) input.focus();
}
$("auth-toggle").onclick = () => setSignupMode(!signupMode);

async function showAuth() {
  $("auth").classList.remove("hidden");
  const invite = inviteFromUrl();
  try {
    firstUser = (await api("/api/auth/config")).signup === "first-user";
  } catch {
    firstUser = false;
  }
  if (invite) {
    $("invite-input").value = invite;
    try {
      const { invite: info } = await api("/api/invites/lookup", { method: "POST", json: { code: invite } });
      $("invite-banner").textContent =
        info.role === "owner"
          ? `This is the setup link for ${info.workspace}. Create the first account: you'll own this TeamChat and invite your team.`
          : `You're invited to join ${info.workspace} as ${info.role === "admin" ? "an admin" : "a member"}. Create an account, or sign in if you already have one.`;
    } catch (err) {
      $("invite-banner").textContent = err.message;
    }
    $("invite-banner").classList.remove("hidden");
  }
  setSignupMode(firstUser || !!invite);
}
$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const hadCode = !!f.get("code");
  $("auth-error").textContent = "";
  try {
    const data = await api(signupMode ? "/api/auth/signup" : "/api/auth/login", {
      method: "POST",
      json: Object.fromEntries(f),
    });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem("token", data.token);
    localStorage.setItem("user", JSON.stringify(data.user));
    if (signupMode) clearInviteFromUrl(); // the invite was used to sign up
    askForCode(false);
    if (data.recoveryCodesLeft !== undefined) {
      const n = data.recoveryCodesLeft;
      ui.toast(`Recovery code used. ${n} left.${n < 3 ? " Make new ones under Two-step sign-in." : ""}`);
    }
    start();
  } catch (err) {
    if (err.data?.twoStep) askForCode(true);
    // The first time, the field that appears says enough.
    $("auth-error").textContent = err.data?.twoStep && !hadCode ? "" : err.message;
  }
};
function clearSession() {
  localStorage.removeItem("token");
  localStorage.removeItem("user");
  state.token = null;
  state.ws?.close();
  location.reload();
}
async function signOut() {
  await webPushUnsubscribe().catch(() => {});
  try {
    await api("/api/auth/logout", { method: "POST" }); // revokes the token on the server, not just here
  } catch {
    /* already invalid */
  }
  clearSession();
}
$("sign-out").onclick = signOut;

// ---------- Small UI kit: toasts, confirm and prompt dialogs ----------
const ui = {
  toast(text, kind = "") {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = text;
    $("toasts").append(el);
    setTimeout(() => el.remove(), kind === "error" ? 6000 : 3500);
  },

  /**
   * Shows a dialog with fields and resolves with their values, or null if cancelled.
   * fields: [{ name, label, placeholder, value, type: "text" | "checkbox", hint }]
   */
  form({ title, text, fields = [], submit = "OK", danger = false }) {
    return new Promise((resolve) => {
      const dlg = $("ui-dialog");
      const form = $("ui-form");
      form.replaceChildren();
      const head = document.createElement("div");
      head.className = "settings-head";
      const h = document.createElement("h3");
      h.textContent = title;
      head.append(h);
      form.append(head);
      if (text) {
        const p = document.createElement("p");
        p.className = "muted";
        p.style.margin = "0";
        p.textContent = text;
        form.append(p);
      }
      for (const f of fields) {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.name = f.name;
        if (f.type === "checkbox") {
          label.className = "check";
          input.type = "checkbox";
          input.checked = !!f.value;
          label.append(input, f.label);
        } else {
          input.type = f.type === "password" ? "password" : "text";
          if (f.autocomplete) input.autocomplete = f.autocomplete;
          input.value = f.value ?? "";
          input.placeholder = f.placeholder ?? "";
          input.required = f.required ?? true;
          input.autocomplete ||= "off";
          label.append(f.label, input);
        }
        form.append(label);
        if (f.hint) {
          const hint = document.createElement("span");
          hint.className = "muted small";
          hint.style.marginTop = "-6px";
          hint.textContent = f.hint;
          form.append(hint);
        }
      }
      const err = document.createElement("p");
      err.className = "error";
      const actions = document.createElement("div");
      actions.className = "dialog-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "btn secondary";
      cancel.textContent = "Cancel";
      const ok = document.createElement("button");
      ok.type = "submit";
      ok.className = `btn${danger ? " danger" : ""}`;
      ok.textContent = submit;
      actions.append(cancel, ok);
      form.append(err, actions);

      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        dlg.close();
        resolve(v);
      };
      cancel.onclick = () => finish(null);
      dlg.onclose = () => finish(null);
      form.onsubmit = (e) => {
        e.preventDefault();
        const values = {};
        for (const f of fields) {
          const input = form.elements[f.name];
          values[f.name] = f.type === "checkbox" ? input.checked : f.type === "password" ? input.value : input.value.trim();
        }
        finish(values);
      };
      dlg.showModal();
      form.querySelector("input[type=text], input[type=password]")?.focus();
      if (!fields.length) ok.focus();
    });
  },

  async confirm(title, text, { submit = "OK", danger = false } = {}) {
    return (await ui.form({ title, text, submit, danger })) !== null;
  },
};

/** Runs an async action and shows any error as a toast instead of an alert box. */
async function attempt(fn) {
  try {
    return await fn();
  } catch (err) {
    ui.toast(err.message, "error");
  }
}

function initials(name) {
  return (name || "?").trim().split(/\s+/).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? "").join("") || "?";
}

function svgIcon(id) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "i");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

// Popup menus (workspace switcher, account menu): one open at a time, closed by any outside click or Esc.
function toggleMenu(menu, button) {
  const open = menu.classList.contains("hidden");
  document.querySelectorAll(".menu-pop").forEach((m) => m.classList.add("hidden"));
  menu.classList.toggle("hidden", !open);
  button.setAttribute("aria-expanded", String(open));
}
document.addEventListener("click", (e) => {
  if (!e.target.closest(".menu-pop, #ws-button, #me-button")) document.querySelectorAll(".menu-pop").forEach((m) => m.classList.add("hidden"));
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.querySelectorAll(".menu-pop").forEach((m) => m.classList.add("hidden"));
});
$("me-button").onclick = () => toggleMenu($("me-menu"), $("me-button"));
$("ws-button").onclick = () => toggleMenu($("ws-menu"), $("ws-button"));
$("me-menu").addEventListener("click", () => $("me-menu").classList.add("hidden"));

// ---------- Workspaces ----------
async function loadWorkspaces() {
  const { workspaces, canCreateWorkspaces } = await api("/api/workspaces");
  state.workspaces = workspaces;
  state.canCreateWorkspaces = canCreateWorkspaces !== false;
  if (!workspaces.some((w) => w.id === state.workspaceId)) state.workspaceId = workspaces[0]?.id ?? null;
  renderWorkspaceMenu();
}

function renderWorkspaceMenu() {
  const current = state.workspaces.find((w) => w.id === state.workspaceId);
  $("ws-name").textContent = current?.name ?? "No workspace";
  $("ws-avatar").textContent = initials(current?.name ?? "?");
  $("ws-role").textContent = current ? current.role : "";
  const item = (content, onClick, cls = "") => {
    const b = document.createElement("button");
    b.className = cls;
    b.append(...content);
    b.onclick = () => {
      $("ws-menu").classList.add("hidden");
      onClick();
    };
    return b;
  };
  const items = state.workspaces.map((w) => {
    const av = document.createElement("span");
    av.className = "ws-avatar";
    av.textContent = initials(w.name);
    const role = document.createElement("span");
    role.className = "role";
    role.textContent = w.role;
    return item([av, w.name, role], () => attempt(() => switchWorkspace(w.id)), w.id === state.workspaceId ? "current" : "");
  });
  $("ws-menu").replaceChildren(
    ...items,
    document.createElement("hr"),
    item([svgIcon("i-users"), "Join with an invite link…"], joinWorkspaceDialog),
    ...(state.canCreateWorkspaces ? [item([svgIcon("i-plus"), "Create a workspace…"], createWorkspaceDialog)] : []),
  );
}

async function createWorkspaceDialog() {
  const v = await ui.form({
    title: "Create a workspace",
    text: "A separate team with its own channels and people. You'll be its owner.",
    fields: [{ name: "name", label: "Name", placeholder: "e.g. Acme Ops" }],
    submit: "Create",
  });
  if (!v) return;
  await attempt(async () => {
    const { workspace } = await api("/api/workspaces", { method: "POST", json: { name: v.name } });
    await loadWorkspaces();
    await switchWorkspace(workspace.id);
    ui.toast(`Created ${workspace.name}`, "ok");
  });
}

async function joinWorkspaceDialog() {
  const v = await ui.form({
    title: "Join a workspace",
    fields: [{ name: "link", label: "Invite link or code", placeholder: "https://…/#invite=…" }],
    submit: "Join",
  });
  const code = v?.link.match(/([A-Za-z0-9_-]{20,})\s*$/)?.[1];
  if (v && !code) return ui.toast("That doesn't look like an invite link", "error");
  if (code) await attempt(() => acceptInvite(code));
}

/** Member names, so "@Mia Chen" is highlighted as one mention (see markdown.js). */
async function loadMentionNames() {
  try {
    const { members } = await api(`/api/workspaces/${state.workspaceId}/members`);
    setMentionNames(members.map((m) => m.name));
  } catch {
    setMentionNames([]); // mentions still show, one word at a time
  }
}

async function switchWorkspace(id) {
  state.workspaceId = id;
  localStorage.setItem("workspaceId", id);
  state.current = null;
  state.ws?.close();
  state.ws = null;
  renderWorkspaceMenu();
  $("messages").replaceChildren();
  $("channel-title").textContent = "Select a channel";
  $("presence").textContent = "";
  await Promise.all([loadChannels(), loadMentionNames()]);
  const last = state.channels.find((c) => c.id === localStorage.getItem(`lastChannel:${id}`)) || state.channels[0];
  if (last) openChannel(last);
  maybeShowWelcome().catch(() => {});
}

async function acceptInvite(code) {
  const { workspace, alreadyMember } = await api("/api/invites/accept", { method: "POST", json: { invite: code } });
  await loadWorkspaces();
  await switchWorkspace(workspace.id);
  ui.toast(alreadyMember ? `You're already in ${workspace.name}` : `You joined ${workspace.name}`, "ok");
}

// ---------- Sidebar ----------
async function loadChannels() {
  const { channels, browse, workspace } = await api(`/api/channels?workspace=${encodeURIComponent(state.workspaceId)}`);
  state.channels = channels;
  state.role = workspace.role;
  $("me-role").textContent = workspace.role;
  $("open-tokens").classList.toggle("hidden", !(workspace.role === "owner" || workspace.role === "admin"));
  $("open-welcome").classList.toggle("hidden", !(workspace.role === "owner" || workspace.role === "admin"));
  const render = (el, items, onClick, prefix, extra) => {
    el.replaceChildren(
      ...items.map((c) => {
        const li = document.createElement("li");
        const p = document.createElement("span");
        p.className = "prefix";
        p.textContent = prefix(c);
        const n = document.createElement("span");
        n.className = "name";
        n.textContent = c.name;
        li.append(p, n);
        if (extra) li.append(extra(c));
        li.dataset.id = c.id;
        li.title = c.name;
        li.classList.toggle("active", state.current?.id === c.id);
        li.onclick = () => onClick(c);
        return li;
      }),
    );
  };
  const prefix = (c) => (c.notify === "all" ? "🔔" : c.kind === "private" ? "🔒" : "#");
  render($("channel-list"), channels.filter((c) => c.kind !== "dm"), openChannel, prefix);
  const dms = channels.filter((c) => c.kind === "dm");
  render($("dm-list"), dms, openChannel, () => "●");
  if (!dms.length) {
    const li = document.createElement("li");
    li.className = "empty-nav";
    li.textContent = "No conversations yet";
    li.style.cursor = "default";
    $("dm-list").replaceChildren(li);
  }
  render(
    $("browse-list"),
    browse,
    (c) =>
      attempt(async () => {
        await api(`/api/channels/${c.id}/join`, { method: "POST" });
        await loadChannels();
        openChannel(c);
      }),
    () => "#",
    () => {
      const j = document.createElement("span");
      j.className = "join";
      j.textContent = "Join";
      return j;
    },
  );
  $("browse-section").classList.toggle("hidden", !browse.length);
}

$("new-channel").onclick = async () => {
  const v = await ui.form({
    title: "Create a channel",
    fields: [
      { name: "name", label: "Name", placeholder: "e.g. deploys", hint: "Lowercase letters, numbers, - and _." },
      { name: "private", label: "Private: only people you add can see it", type: "checkbox" },
    ],
    submit: "Create",
  });
  if (!v) return;
  await attempt(async () => {
    const { channel } = await api("/api/channels", {
      method: "POST",
      json: { name: v.name, kind: v.private ? "private" : "public", workspaceId: state.workspaceId },
    });
    await loadChannels();
    openChannel(channel);
  });
};

$("new-dm").onclick = () =>
  attempt(async () => {
    const { users } = await api(`/api/users?workspace=${encodeURIComponent(state.workspaceId)}`);
    const others = users.filter((u) => u.id !== state.user.id);
    $("user-list").replaceChildren(
      ...(others.length
        ? others.map((u) => {
            const li = document.createElement("li");
            const av = document.createElement("span");
            av.className = "avatar";
            av.style.background = colorFor(u.name);
            av.textContent = initials(u.name);
            li.append(av, u.name);
            li.onclick = () =>
              attempt(async () => {
                $("dm-dialog").close();
                const { channel } = await api("/api/dms", { method: "POST", json: { userId: u.id, workspaceId: state.workspaceId } });
                await loadChannels();
                openChannel(channel);
              });
            return li;
          })
        : [Object.assign(document.createElement("p"), { className: "muted", textContent: "Nobody else is in this workspace yet. Invite people under People & invites." })]),
    );
    $("dm-dialog").showModal();
  });

$("menu").onclick = () => $("sidebar").classList.toggle("open");
$("scrim").onclick = () => $("sidebar").classList.remove("open");

// ---------- Channel + WebSocket ----------
function openChannel(channel) {
  state.current = channel;
  $("sidebar").classList.remove("open");
  $("channel-title").textContent = channel.kind === "dm" ? channel.name : `${channel.kind === "private" ? "🔒" : "#"} ${channel.name}`;
  document.querySelectorAll("nav li").forEach((li) => li.classList.toggle("active", li.dataset.id === channel.id));
  $("messages").replaceChildren();
  $("presence").textContent = "Connecting…";
  $("channel-settings").classList.toggle("hidden", channel.kind === "dm");
  $("input").placeholder = channel.kind === "dm" ? `Message ${channel.name}` : `Message #${channel.name}`;
  localStorage.setItem(`lastChannel:${state.workspaceId}`, channel.id);
  connect();
}

function setConnected(ok) {
  $("conn-banner").classList.toggle("hidden", ok);
}

async function connect() {
  state.ws?.close();
  const channelId = state.current.id;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const retry = () => {
    if (state.current?.id !== channelId) return;
    setConnected(false);
    setTimeout(() => state.current?.id === channelId && connect(), state.reconnectDelay);
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, 15000);
  };
  // Browsers can't send headers on a WebSocket, so ask for a one-minute ticket instead of putting the
  // session token in the URL (URLs end up in logs).
  let ticket;
  try {
    ({ ticket } = await api(`/api/channels/${channelId}/ws-ticket`, { method: "POST" }));
  } catch (err) {
    console.warn(err);
    return retry();
  }
  if (state.current?.id !== channelId) return; // switched channels while waiting
  const ws = new WebSocket(`${proto}://${location.host}/api/channels/${channelId}/ws?ticket=${encodeURIComponent(ticket)}`);
  state.ws = ws;
  ws.onopen = () => {
    state.reconnectDelay = 1000;
    setConnected(true);
  };
  ws.onmessage = (e) => handleFrame(JSON.parse(e.data));
  ws.onclose = (e) => {
    if (state.ws !== ws || state.current?.id !== channelId) return; // we switched channels on purpose
    if (e.code === 4003) {
      ui.toast(e.reason === "Signed out" ? "This device was signed out" : "You were removed from this workspace", "error");
      return setTimeout(() => location.reload(), 1500);
    }
    retry();
  };
}

// ---------- Message list: grouping, day dividers, streaming ----------
const GROUP_MS = 5 * 60_000;
const dayKey = (ts) => new Date(ts).toDateString();
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400_000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
}

function lastMessageEl(container, before = null) {
  let el = before ? before.previousElementSibling : container.lastElementChild;
  while (el && !el.classList.contains("msg")) {
    if (el.classList.contains("day-divider")) return null; // a new day always starts a new group
    el = el.previousElementSibling;
  }
  return el;
}

/** Same person, same day, within five minutes, and neither is an alert or notice: show without repeating the name. */
function continues(prevEl, m) {
  return (
    !!prevEl &&
    !m.alert &&
    m.userId !== "system" &&
    !prevEl.classList.contains("alert") &&
    !prevEl.classList.contains("notice") &&
    prevEl.dataset.userId === m.userId &&
    m.createdAt - Number(prevEl.dataset.createdAt) < GROUP_MS
  );
}

/** Appends a message (with a day divider when the day changes) and returns its element. */
function appendMessage(m) {
  const box = $("messages");
  box.querySelector(".empty-state")?.remove();
  const lastDivider = [...box.querySelectorAll(".day-divider")].pop();
  if (!lastDivider || lastDivider.dataset.day !== dayKey(m.createdAt)) {
    const div = document.createElement("div");
    div.className = "day-divider";
    div.dataset.day = dayKey(m.createdAt);
    div.textContent = dayLabel(m.createdAt);
    box.append(div);
  }
  const el = renderMessage(m, continues(lastMessageEl(box), m));
  box.append(el);
  return el;
}

function showEmptyState() {
  const ch = state.current;
  const box = $("messages");
  const div = document.createElement("div");
  div.className = "empty-state";
  const big = document.createElement("div");
  big.className = "big";
  big.append(svgIcon("i-chat"));
  const h = document.createElement("h3");
  h.textContent = ch?.kind === "dm" ? `This is the start of your conversation with ${ch.name}` : `Welcome to #${ch?.name ?? ""}`;
  const p = document.createElement("p");
  p.textContent =
    ch?.kind === "dm"
      ? "Messages here are only between the two of you."
      : "Say hello, share a file, or ask an AI teammate with @claude, @gemini or @llama. Admins can connect alerts with the ⚙ button.";
  div.append(big, h, p);
  box.replaceChildren(div);
}

// Streaming AI replies are re-rendered as Markdown at most once per frame.
const pendingRender = new Map();
function renderStreaming(id) {
  if (pendingRender.has(id)) return;
  pendingRender.set(
    id,
    requestAnimationFrame(() => {
      pendingRender.delete(id);
      const row = document.querySelector(`[data-msg-id="${id}"]`);
      const el = row?.querySelector(".text");
      if (el) el.innerHTML = renderMarkdown(row.dataset.raw ?? "");
      scrollToBottom();
    }),
  );
}

function handleFrame(f) {
  switch (f.type) {
    case "history":
      loadIncidents();
      $("messages").replaceChildren();
      if (!f.messages.length) showEmptyState();
      for (const m of f.messages) appendMessage(m);
      scrollToBottom(true);
      break;
    case "message": {
      const existing = document.querySelector(`[data-msg-id="${f.message.id}"]`);
      if (existing) {
        // The final AI message replaces its streaming placeholder in place.
        existing.replaceWith(renderMessage(f.message, existing.classList.contains("cont")));
      } else {
        appendMessage(f.message);
      }
      clearTyping(f.message.userName);
      scrollToBottom(f.message.userId === state.user.id);
      if (document.hidden && f.message.userId !== state.user.id) notifyDesktop(f.message);
      break;
    }
    case "ai_start": {
      if (document.querySelector(`[data-msg-id="${f.id}"]`)) break; // already showing this reply
      const el = appendMessage({ id: f.id, userId: f.userId ?? "ai", userName: f.userName, text: "", createdAt: f.createdAt });
      el.classList.add("streaming");
      scrollToBottom();
      break;
    }
    case "ai_delta": {
      const row = document.querySelector(`[data-msg-id="${f.id}"]`);
      if (row) {
        row.dataset.raw = (row.dataset.raw ?? "") + f.text;
        renderStreaming(f.id);
      }
      break;
    }
    case "incident":
      state.incidents.set(f.incident.id, f.incident);
      refreshIncidentBars(f.incident.id);
      break;
    case "ack": {
      const el = document.querySelector(`[data-msg-id="${f.id}"] .ack-area`);
      if (el) el.replaceWith(renderAck(f.id, f.ack));
      break;
    }
    case "typing":
      showTyping(f.userName);
      break;
    case "presence": {
      const others = f.online.filter((u) => u.userId !== state.user.id);
      const sub = $("presence");
      sub.replaceChildren();
      if (!f.online.length) break;
      const dot = document.createElement("span");
      dot.className = "online-dot";
      sub.append(dot, others.length ? `${others.map((u) => u.userName).join(", ")} ${others.length === 1 ? "is" : "are"} here` : "Only you are here right now");
      break;
    }
    case "error":
      ui.toast(f.error, "error");
  }
}

// ---------- Rendering ----------
function colorFor(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 42% 42%)`;
}

function filePath(key) {
  return `/api/files/${key.split("/").map(encodeURIComponent).join("/")}`;
}

// Images are fetched with the session header and shown from memory, so no token is ever in a URL.
async function loadImage(img, key) {
  try {
    const res = await fetch(filePath(key), { headers: { Authorization: `Bearer ${state.token}` } });
    if (!res.ok) throw new Error(res.status);
    img.src = URL.createObjectURL(await res.blob());
  } catch {
    img.alt = "Image unavailable";
  }
}

// Opening a file uses a two-minute signed link for that one file.
// Must match INLINE_FILE_TYPES in worker/src/index.ts: the server sends every other type as a
// download, so an <img> for it would show up broken (SVG, HEIC, ...).
const PREVIEW_IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)(;|$)/;

async function openFile(key) {
  const tab = window.open("", "_blank");
  try {
    const { url } = await api("/api/files/link", { method: "POST", json: { key } });
    if (tab) tab.location = url;
    else location.href = url;
  } catch (err) {
    tab?.close();
    ui.toast(err.message, "error");
  }
}

const SEVERITY_ICON = { critical: "🔴", warning: "🟠", info: "🔵", resolved: "✅" };

const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const fmtWhen = (ts) => new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** "Acknowledged by X" for a handled alert, or the Acknowledge button for an open one. */
function renderAck(messageId, ack) {
  const area = document.createElement("div");
  area.className = "ack-area";
  if (ack) {
    area.classList.add("acked");
    area.textContent = ack.by.startsWith("resolved ")
      ? `✓ ${ack.by[0].toUpperCase()}${ack.by.slice(1)} · ${fmtWhen(ack.at)}`
      : `✓ Acknowledged by ${ack.by} · ${fmtWhen(ack.at)}`;
    return area;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ack-btn";
  btn.textContent = "Acknowledge";
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      const r = await api(`/api/channels/${state.current.id}/messages/${messageId}/ack`, { method: "POST" });
      area.replaceWith(renderAck(messageId, r.ack));
    } catch (err) {
      btn.disabled = false;
      ui.toast(err.message, "error");
    }
  };
  area.append(btn);
  return area;
}

// Avatar colour per AI teammate: Claude (@ai/@claude), Gemini (@gemini), Workers AI (@llama).
const AI_COLORS = { ai: "#6b4fbb", "ai:gemini": "#1a73e8", "ai:llama": "#e8710a" };

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderMessage(m, cont = false) {
  const isAI = m.userId === "ai" || m.userId.startsWith("ai:");
  const isBot = m.userId.startsWith("bot:");
  const isNotice = m.userId === "system"; // private, unsaved notice (e.g. AI limit reached)
  const row = el("div", `msg${isAI ? " ai" : ""}${isNotice ? " notice" : ""}${m.alert ? ` alert sev-${m.alert.severity}` : ""}${cont ? " cont" : ""}`);
  row.dataset.msgId = m.id;
  row.dataset.userId = m.userId;
  row.dataset.createdAt = String(m.createdAt);
  row.dataset.raw = m.text ?? "";

  const avatar = el("div", "avatar");
  avatar.style.background = isAI ? (AI_COLORS[m.userId] ?? "#6b4fbb") : isBot || isNotice ? "#5b6670" : colorFor(m.userName);
  avatar.textContent = isAI ? "✦" : isBot ? "⚡" : isNotice ? "i" : initials(m.userName);

  const hoverTime = el("span", "hover-time", fmtTime(m.createdAt));
  const body = el("div", "body");

  if (m.alert) {
    const meta = el("div", "meta");
    meta.append(
      el("span", "badge", m.alert.severity),
      el("span", "alert-title", m.alert.title),
      el("time", "", `${m.userName} · ${fmtWhen(m.createdAt)}`),
    );
    const text = el("div", "text");
    text.innerHTML = linkify(m.text); // escapes everything first; see markdown.js
    body.append(meta, text);
    if (m.alert.severity === "critical" || m.alert.severity === "warning") body.append(renderAck(m.id, m.ack));
    if (m.alert.incidentId && (m.alert.severity === "critical" || m.alert.severity === "warning")) {
      body.append(renderIncidentBar(m.alert.incidentId));
    }
    row.append(avatar, body);
    return row;
  }

  const meta = el("div", "meta");
  const author = el("strong", "", isNotice ? "TeamChat" : m.userName);
  meta.append(author);
  if (!isAI && !isBot && !isNotice) {
    // People (not bots, AI or notices) have a profile: click their avatar or name to see it.
    for (const target of [avatar, author]) {
      target.classList.add("clickable");
      target.title = `View ${m.userName}'s profile`;
      target.tabIndex = 0;
      target.setAttribute("role", "button");
      target.onclick = () => attempt(() => showProfile(m.userId));
      target.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          target.onclick();
        }
      };
    }
  }
  if (isAI) meta.append(el("span", "tag", "AI"));
  if (isNotice) meta.append(el("span", "tag", "only you can see this"));
  meta.append(el("time", "", fmtTime(m.createdAt)));
  const text = el("div", "text");
  text.innerHTML = renderMarkdown(m.text ?? ""); // escapes everything first; see markdown.js
  body.append(meta, text);

  if (m.attachment) {
    const a = el("a", "file");
    a.href = "#";
    a.onclick = (e) => {
      e.preventDefault();
      openFile(m.attachment.key);
    };
    if (PREVIEW_IMAGE_TYPES.test(m.attachment.contentType)) {
      const img = document.createElement("img");
      img.alt = m.attachment.name;
      loadImage(img, m.attachment.key);
      a.append(img);
    } else {
      a.append("📄", el("span", "fname", m.attachment.name), el("span", "muted small", `${Math.max(1, Math.round(m.attachment.size / 1024))} KB`));
    }
    body.append(a);
  }
  row.append(avatar, hoverTime, body);
  return row;
}

function scrollToBottom(force = false) {
  const el = $("messages");
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 150;
  if (force || nearBottom) el.scrollTop = el.scrollHeight;
}

function showTyping(name) {
  clearTimeout(state.typing.get(name));
  state.typing.set(name, setTimeout(() => clearTyping(name), 3000));
  renderTyping();
}
function clearTyping(name) {
  clearTimeout(state.typing.get(name));
  state.typing.delete(name);
  renderTyping();
}
function renderTyping() {
  const names = [...state.typing.keys()];
  $("typing").textContent = names.length ? `${names.join(", ")} ${names.length > 1 ? "are" : "is"} typing…` : "";
}

function notifyDesktop(m) {
  if (Notification.permission !== "granted") return;
  if (m.alert) {
    new Notification(`${SEVERITY_ICON[m.alert.severity] ?? ""} ${m.alert.title}`, {
      body: m.text,
      tag: m.id,
      requireInteraction: m.alert.severity === "critical",
    });
    return;
  }
  const title = state.current.kind === "dm" ? m.userName : `#${state.current.name}`;
  new Notification(title, { body: state.current.kind === "dm" ? m.text : `${m.userName}: ${m.text}`, tag: m.id });
}

// ---------- Alerts & integrations panel ----------
function ago(ts) {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
}

function listItem(children, onDelete) {
  const li = document.createElement("li");
  li.append(...children);
  if (onDelete) {
    const del = document.createElement("button");
    del.textContent = "Delete";
    del.onclick = onDelete;
    li.append(del);
  }
  return li;
}

function span(text, cls) {
  const s = document.createElement("span");
  if (cls) s.className = cls;
  s.textContent = text;
  return s;
}

async function loadSettings() {
  const id = state.current.id;
  const [{ monitors }, { webhooks }, { heartbeats }] = await Promise.all([
    api(`/api/channels/${id}/monitors`),
    api(`/api/channels/${id}/webhooks`),
    api(`/api/channels/${id}/heartbeats`),
  ]);
  $("heartbeat-list").replaceChildren(
    ...heartbeats.map((hb) => {
      const detail = {
        new: "waiting for first check-in",
        up: `on time · last check-in ${ago(hb.lastPing)}`,
        late: `LATE · last check-in ${ago(hb.lastPing)}`,
        failed: `FAILED ${ago(hb.lastPing)}${hb.lastMessage ? ` · ${hb.lastMessage.slice(0, 60)}` : ""}`,
      }[hb.status];
      return listItem(
        [span("", `dot ${hb.status}`), span(`${hb.name} — every ${duration(hb.periodSec)}`, "grow"), span(detail, "muted small")],
        async () => {
          if (!(await ui.confirm(`Delete heartbeat "${hb.name}"?`, "The job's URL will stop working.", { submit: "Delete", danger: true }))) return;
          await api(`/api/heartbeats/${hb.id}`, { method: "DELETE" });
          loadSettings();
        },
      );
    }),
  );
  $("monitor-list").replaceChildren(
    ...monitors.map((mon) => {
      const dot = span("", `dot ${mon.status}`);
      const detail =
        mon.status === "down"
          ? `DOWN · ${mon.lastError ?? ""}`
          : mon.status === "up"
            ? `up · ${mon.lastLatency} ms · checked ${ago(mon.lastChecked)}`
            : "waiting for first check";
      return listItem([dot, span(`${mon.name} — ${mon.url}`, "grow"), span(detail, "muted small")], async () => {
        if (!(await ui.confirm(`Delete monitor "${mon.name}"?`, "It stops being checked right away.", { submit: "Delete", danger: true }))) return;
        await api(`/api/monitors/${mon.id}`, { method: "DELETE" });
        loadSettings();
      });
    }),
  );
  $("webhook-list").replaceChildren(
    ...webhooks.map((h) =>
      listItem([span(h.name, "grow"), span(`${h.type === "browser" ? "web page · " : ""}last used ${ago(h.lastUsed)}`, "muted small")], async () => {
        if (!(await ui.confirm(`Delete webhook "${h.name}"?`, "Systems using its URL will stop being able to post.", { submit: "Delete", danger: true }))) return;
        await api(`/api/webhooks/${h.id}`, { method: "DELETE" });
        loadSettings();
      }),
    ),
  );
}

$("channel-settings").onclick = async () => {
  const ch = state.channels.find((c) => c.id === state.current.id) || state.current;
  $("settings-title").textContent = `#${ch.name} · Alerts & integrations`;
  $("notify-all").checked = ch.notify === "all";
  $("new-hook").classList.add("hidden");
  $("new-heartbeat").classList.add("hidden");
  $("heartbeat-error").textContent = "";
  $("monitor-error").textContent = "";
  $("test-alert-status").textContent = "";
  const admin = state.role === "owner" || state.role === "admin";
  $("settings-dialog").classList.toggle("readonly", !admin);
  $("readonly-note").classList.toggle("hidden", admin);
  $("notify-all").disabled = !admin;
  $("settings-dialog").showModal();
  try {
    await loadSettings();
  } catch (err) {
    $("monitor-error").textContent = err.message;
  }
};
$("settings-close").onclick = () => $("settings-dialog").close();

$("notify-all").onchange = async (e) => {
  await api(`/api/channels/${state.current.id}/settings`, {
    method: "POST",
    json: { notify: e.target.checked ? "all" : "mentions" },
  });
  await loadChannels();
};

$("monitor-form").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const btn = form.querySelector("button");
  $("monitor-error").textContent = "";
  btn.disabled = true;
  btn.textContent = "Checking…";
  try {
    const { firstCheck } = await api(`/api/channels/${state.current.id}/monitors`, {
      method: "POST",
      json: Object.fromEntries(new FormData(form)),
    });
    form.reset();
    if (!firstCheck.ok) $("monitor-error").textContent = `Added, but the first check failed: ${firstCheck.error}`;
    await loadSettings();
  } catch (err) {
    $("monitor-error").textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Add monitor";
  }
};

$("webhook-form").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const { url, webhook } = await api(`/api/channels/${state.current.id}/webhooks`, {
    method: "POST",
    json: Object.fromEntries(new FormData(form)),
  });
  form.reset();
  state.newHookUrl = url;
  state.newHookSeverity = webhook.type === "browser" ? "warning" : "critical";
  $("new-hook-type").textContent =
    webhook.type === "browser"
      ? "It's for a web page: critical alerts arrive as warnings, and it can't resolve incidents."
      : "Keep it secret, and don't put it in a web page.";
  // One line, so it can't be broken by line wrapping when copied into a terminal.
  state.newHookCurl = `curl -X POST '${url}' -H 'Content-Type: application/json' -d '{"title":"Test alert","text":"Sent from the terminal","severity":"${state.newHookSeverity}"}'`;
  $("new-hook-url").textContent = url;
  $("new-hook-example").textContent = `Test command (use "Copy test command" rather than selecting it):\n${state.newHookCurl}`;
  $("hook-status").textContent = "";
  $("new-hook").classList.remove("hidden");
  await loadSettings();
};

async function copyText(text, statusEl) {
  try {
    await navigator.clipboard.writeText(text);
    statusEl.textContent = "Copied";
    statusEl.className = "small ok";
  } catch {
    statusEl.textContent = "Couldn't copy; select the text above instead";
    statusEl.className = "small error";
  }
}
$("copy-hook-url").onclick = () => copyText(state.newHookUrl, $("hook-status"));
$("copy-hook-curl").onclick = () => copyText(state.newHookCurl, $("hook-status"));
$("send-hook-test").onclick = async () => {
  const res = await fetch(state.newHookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Test alert", text: "Sent through the new webhook", severity: state.newHookSeverity }),
  });
  $("hook-status").textContent = res.ok ? "Sent. Check the channel and your phone." : `Failed (${res.status})`;
  $("hook-status").className = res.ok ? "small ok" : "small error";
  loadSettings();
};

function duration(sec) {
  if (sec % 604800 === 0) return `${sec / 604800} week${sec === 604800 ? "" : "s"}`;
  if (sec % 86400 === 0) return `${sec / 86400} day${sec === 86400 ? "" : "s"}`;
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  return `${Math.round(sec / 60)} min`;
}

// A crontab schedule matching the chosen period, for the example line.
function cronFor(sec) {
  return (
    { 300: "*/5 * * * *", 900: "*/15 * * * *", 1800: "*/30 * * * *", 3600: "0 * * * *", 21600: "0 */6 * * *", 43200: "0 */12 * * *", 86400: "0 3 * * *", 604800: "0 3 * * 0" }[sec] ||
    "0 3 * * *"
  );
}

$("heartbeat-form").onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const f = new FormData(form);
  $("heartbeat-error").textContent = "";
  try {
    const periodSec = Number(f.get("periodSec"));
    const { url } = await api(`/api/channels/${state.current.id}/heartbeats`, {
      method: "POST",
      json: { name: f.get("name"), periodSec, graceSec: Number(f.get("graceSec")) },
    });
    form.reset();
    state.newBeatUrl = url;
    // Ping on success, report failure otherwise (the job's error output is sent along).
    state.newBeatCron = `${cronFor(periodSec)} if /path/to/your-job.sh > /tmp/job.log 2>&1; then curl -fsS -m 10 --retry 3 '${url}'; else curl -fsS -m 10 --retry 3 --data-binary @/tmp/job.log '${url}/fail'; fi`;
    $("new-heartbeat-url").textContent = url;
    $("new-heartbeat-example").textContent =
      `When the job succeeds, call:\n  curl -fsS -m 10 --retry 3 '${url}'\n\n` +
      `To report a failure right away (optional), call:\n  curl -fsS -m 10 --retry 3 --data-binary 'what went wrong' '${url}/fail'\n\n` +
      `Crontab example (use "Copy cron example"):\n${state.newBeatCron}`;
    $("heartbeat-status").textContent = "";
    $("new-heartbeat").classList.remove("hidden");
    await loadSettings();
  } catch (err) {
    $("heartbeat-error").textContent = err.message;
  }
};
$("copy-heartbeat-url").onclick = () => copyText(state.newBeatUrl, $("heartbeat-status"));
$("copy-heartbeat-cron").onclick = () => copyText(state.newBeatCron, $("heartbeat-status"));
$("send-heartbeat-ping").onclick = async () => {
  const res = await fetch(state.newBeatUrl, { method: "POST" });
  $("heartbeat-status").textContent = res.ok ? "Ping received. It now shows as on time." : `Failed (${res.status})`;
  $("heartbeat-status").className = res.ok ? "small ok" : "small error";
  loadSettings();
};

$("test-alert").onclick = async () => {
  const status = $("test-alert-status");
  status.textContent = "Sending…";
  status.className = "small muted";
  try {
    const r = await api(`/api/channels/${state.current.id}/test-alert`, { method: "POST" });
    status.textContent = `Sent. ${r.devices} phone${r.devices === 1 ? "" : "s"}, browser${r.devices === 1 ? "" : "s"} or alert route${r.devices === 1 ? "" : "s"} registered in this channel.`;
    status.className = "small ok";
  } catch (err) {
    status.textContent = err.message;
    status.className = "small error";
  }
};

// ---------- People & invites ----------
const ROLE_LABEL = { owner: "Owner", admin: "Admin", member: "Member" };

/** Shows a person's profile: name, role, email and when they joined. */
async function showProfile(userId) {
  const { profile: p } = await api(`/api/workspaces/${state.workspaceId}/members/${encodeURIComponent(userId)}`);
  $("profile-avatar").textContent = initials(p.name);
  $("profile-avatar").style.background = colorFor(p.name);
  $("profile-name").textContent = p.id === state.user.id ? `${p.name} (you)` : p.name;
  $("profile-role").textContent = ROLE_LABEL[p.role] ?? p.role;
  const rows = [];
  if (p.email) {
    const link = el("a", "", p.email);
    link.href = `mailto:${p.email}`;
    const copy = el("button", "link", "Copy");
    copy.type = "button";
    copy.onclick = () =>
      attempt(async () => {
        await navigator.clipboard.writeText(p.email);
        ui.toast("Email copied");
      });
    rows.push(["Email", [link, copy]]);
  }
  rows.push(["Member since", [new Date(p.joinedAt).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })]]);
  $("profile-fields").replaceChildren(
    ...rows.flatMap(([label, value]) => {
      const dd = document.createElement("dd");
      dd.append(...value);
      return [el("dt", "", label), dd];
    }),
  );
  $("profile-dialog").showModal();
}

async function loadPeople() {
  const ws = state.workspaces.find((w) => w.id === state.workspaceId);
  const admin = state.role === "owner" || state.role === "admin";
  const owner = state.role === "owner";
  $("people-title").textContent = `People in ${ws?.name ?? "this workspace"}`;
  $("people-dialog").classList.toggle("is-admin", admin);
  $("people-dialog").classList.toggle("is-owner", owner);
  $("member-error").textContent = "";

  const { members } = await api(`/api/workspaces/${state.workspaceId}/members`);
  setMentionNames(members.map((m) => m.name));
  $("member-list").replaceChildren(
    ...members.map((p) => {
      const li = document.createElement("li");
      li.append(span(p.id === state.user.id ? `${p.name} (you)` : p.name, "grow"));
      if (p.email) li.append(span(p.email, "muted small"));
      // Owners can set any role; admins can only remove members. Your own role is changed by another owner.
      const canEdit = p.id !== state.user.id && (owner || (admin && p.role === "member"));
      if (canEdit && owner) {
        const sel = document.createElement("select");
        for (const r of ["member", "admin", "owner"]) {
          const o = document.createElement("option");
          o.value = r;
          o.textContent = ROLE_LABEL[r];
          sel.append(o);
        }
        sel.value = p.role;
        sel.onchange = async () => {
          try {
            await api(`/api/workspaces/${state.workspaceId}/members/${p.id}`, { method: "POST", json: { role: sel.value } });
          } catch (err) {
            $("member-error").textContent = err.message;
          }
          loadPeople();
        };
        li.append(sel);
      } else {
        li.append(span(ROLE_LABEL[p.role], "role-badge"));
      }
      if (canEdit) {
        const del = document.createElement("button");
        del.textContent = "Remove";
        del.onclick = async () => {
          if (!(await ui.confirm(`Remove ${p.name}?`, "They lose access to this workspace's channels right away. Their messages stay.", { submit: "Remove", danger: true }))) return;
          try {
            await api(`/api/workspaces/${state.workspaceId}/members/${p.id}`, { method: "DELETE" });
          } catch (err) {
            $("member-error").textContent = err.message;
          }
          loadPeople();
        };
        li.append(del);
      }
      return li;
    }),
  );

  if (!admin) return;
  const { invites } = await api(`/api/workspaces/${state.workspaceId}/invites`);
  $("invite-list").replaceChildren(
    ...(invites.length
      ? invites.map((i) =>
          listItem(
            [
              span(`${ROLE_LABEL[i.role]} invite`, "grow"),
              span(`used ${i.uses}/${i.maxUses} · expires ${new Date(i.expiresAt).toLocaleDateString()} · by ${i.createdBy ?? "?"}`, "muted small"),
            ],
            async () => {
              if (!(await ui.confirm("Revoke this invite link?", "Nobody can use it after this.", { submit: "Revoke", danger: true }))) return;
              await api(`/api/invites/${i.id}`, { method: "DELETE" });
              loadPeople();
            },
          ),
        )
      : [listItem([span("No open invite links", "muted small")])]),
  );
  $("invite-list").querySelectorAll("li > button").forEach((b) => (b.textContent = "Revoke"));
}

$("open-people").onclick = async () => {
  $("new-invite").classList.add("hidden");
  $("invite-error").textContent = "";
  $("people-dialog").showModal();
  try {
    await loadPeople();
  } catch (err) {
    $("member-error").textContent = err.message;
  }
};
$("people-close").onclick = () => $("people-dialog").close();

$("invite-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $("invite-error").textContent = "";
  try {
    const { url } = await api(`/api/workspaces/${state.workspaceId}/invites`, {
      method: "POST",
      json: { role: f.get("role"), maxUses: Number(f.get("maxUses")), expiresInDays: Number(f.get("expiresInDays")) },
    });
    state.newInviteUrl = url;
    $("new-invite-url").textContent = url;
    $("invite-status").textContent = "";
    $("new-invite").classList.remove("hidden");
    loadPeople();
  } catch (err) {
    $("invite-error").textContent = err.message;
  }
};
$("copy-invite-url").onclick = () => copyText(state.newInviteUrl, $("invite-status"));

$("leave-workspace").onclick = async () => {
  if (!(await ui.confirm("Leave this workspace?", "You'll need a new invite to come back.", { submit: "Leave", danger: true }))) return;
  try {
    await api(`/api/workspaces/${state.workspaceId}/members/${state.user.id}`, { method: "DELETE" });
    $("people-dialog").close();
    localStorage.removeItem("workspaceId");
    location.reload();
  } catch (err) {
    $("member-error").textContent = err.message;
  }
};

// ---------- Signed-in devices ----------
async function loadSessions() {
  const { sessions } = await api("/api/auth/sessions");
  $("session-list").replaceChildren(
    ...sessions.map((x) => {
      const items = [
        span(`${x.device ?? "Unknown device"}${x.current ? " (this browser)" : ""}`, "grow"),
        span(`signed in ${new Date(x.createdAt).toLocaleDateString()} · last used ${ago(x.lastUsed)}`, "muted small"),
      ];
      const li = listItem(
        items,
        x.current
          ? null
          : async () => {
              await api(`/api/auth/sessions/${x.id}`, { method: "DELETE" });
              loadSessions();
            },
      );
      li.querySelector("button")?.replaceChildren("Sign out");
      return li;
    }),
  );
}
$("open-sessions").onclick = async () => {
  $("sessions-status").textContent = "";
  $("sessions-dialog").showModal();
  await loadSessions();
};
$("sessions-close").onclick = () => $("sessions-dialog").close();

$("change-password").onclick = async () => {
  let error = "";
  for (;;) {
    const v = await ui.form({
      title: "Change password",
      text: error || "Your other devices will be signed out.",
      fields: [
        { name: "current", label: "Current password", type: "password", autocomplete: "current-password" },
        { name: "password", label: "New password", type: "password", autocomplete: "new-password", hint: "At least 8 characters" },
        { name: "confirm", label: "New password again", type: "password", autocomplete: "new-password" },
      ],
      submit: "Change password",
    });
    if (!v) return;
    if (v.password !== v.confirm) {
      error = "The new passwords don't match.";
      continue;
    }
    try {
      const { revoked } = await api("/api/auth/password", { method: "POST", json: { current: v.current, password: v.password } });
      ui.toast(revoked ? `Password changed. Signed out ${revoked} other session${revoked === 1 ? "" : "s"}.` : "Password changed.");
      return;
    } catch (err) {
      error = err.message;
    }
  }
};

// ---------- Two-step sign-in ----------
function twoStepView(view) {
  for (const v of ["off", "setup", "codes", "on"]) $(`two-step-${v}`).classList.toggle("hidden", v !== view);
}
async function loadTwoStep() {
  const { enabled, recoveryCodesLeft } = await api("/api/auth/two-step");
  $("two-step-left").textContent = `You have ${recoveryCodesLeft} recovery code${recoveryCodesLeft === 1 ? "" : "s"} left.`;
  twoStepView(enabled ? "on" : "off");
}
$("open-two-step").onclick = () =>
  attempt(async () => {
    await loadTwoStep();
    $("two-step-dialog").showModal();
  });
$("two-step-close").onclick = () => $("two-step-dialog").close();
$("two-step-dialog").addEventListener("close", () => {
  // Don't leave the secret or the codes in the page.
  $("two-step-qr").replaceChildren();
  $("two-step-key").textContent = "";
  $("two-step-code-list").textContent = "";
  $("two-step-copy-status").textContent = "";
  $("two-step-setup").reset();
});
$("two-step-start").onclick = () =>
  attempt(async () => {
    const v = await ui.form({
      title: "Turn on two-step sign-in",
      fields: [{ name: "password", label: "Your password", type: "password", autocomplete: "current-password" }],
      submit: "Continue",
    });
    if (!v) return;
    const { secret, uri } = await api("/api/auth/two-step/setup", { method: "POST", json: { password: v.password } });
    $("two-step-qr").replaceChildren(qrSvg(uri));
    $("two-step-key").textContent = secret.match(/.{1,4}/g).join(" ");
    $("two-step-error").textContent = "";
    twoStepView("setup");
    $("two-step-setup").elements.code.focus();
  });
$("two-step-setup").onsubmit = async (e) => {
  e.preventDefault();
  $("two-step-error").textContent = "";
  try {
    const { recoveryCodes } = await api("/api/auth/two-step/enable", { method: "POST", json: { code: e.target.elements.code.value } });
    $("two-step-code-list").textContent = recoveryCodes.join("\n");
    twoStepView("codes");
  } catch (err) {
    $("two-step-error").textContent = err.message;
  }
};
$("two-step-copy").onclick = () => copyText($("two-step-code-list").textContent, $("two-step-copy-status"));
$("two-step-stop").onclick = () =>
  attempt(async () => {
    const v = await ui.form({
      title: "Turn off two-step sign-in",
      text: "Signing in will only need your password again.",
      fields: [
        { name: "password", label: "Your password", type: "password", autocomplete: "current-password" },
        { name: "code", label: "Code from your authenticator app", placeholder: "6 digits, or a recovery code", autocomplete: "one-time-code" },
      ],
      submit: "Turn off",
      danger: true,
    });
    if (!v) return;
    await api("/api/auth/two-step/disable", { method: "POST", json: v });
    ui.toast("Two-step sign-in is off.");
    await loadTwoStep();
  });

$("revoke-others").onclick = async () => {
  const { revoked } = await api("/api/auth/sessions/revoke-others", { method: "POST" });
  $("sessions-status").textContent = `Signed out ${revoked} other session${revoked === 1 ? "" : "s"}.`;
  loadSessions();
};

// ---------- Composer ----------
const input = $("input");
let lastTypingSent = 0;
function updateSend() {
  $("send").disabled = !input.value.trim() && !state.pendingFile;
}
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
  updateSend();
  if (Date.now() - lastTypingSent > 2000 && state.ws?.readyState === 1) {
    state.ws.send(JSON.stringify({ type: "typing" }));
    lastTypingSent = Date.now();
  }
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
});

$("file-input").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !state.current) return;
  const pending = $("pending-file");
  pending.classList.remove("hidden");
  pending.textContent = `Uploading ${file.name}…`;
  try {
    const form = new FormData();
    form.append("file", file);
    const { attachment } = await api(`/api/channels/${state.current.id}/files`, { method: "POST", body: form });
    state.pendingFile = attachment;
    pending.textContent = `📎 ${attachment.name} · will be sent with your message`;
    updateSend();
    input.focus();
  } catch (err) {
    pending.classList.add("hidden");
    ui.toast(`Upload failed: ${err.message}`, "error");
  }
};

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text && !state.pendingFile) return;
  if (state.ws?.readyState !== 1) return ui.toast("Not connected yet. Try again in a moment.", "error");
  state.ws.send(JSON.stringify({ type: "send", text, attachment: state.pendingFile }));
  input.value = "";
  input.style.height = "auto";
  state.pendingFile = null;
  $("pending-file").classList.add("hidden");
  updateSend();
};

// ---------- Boot ----------
// A reset link from `npm run reset-owner-password`: "#reset=<64 hex>".
const resetToken = (location.hash.match(/reset=([0-9a-f]{64})/) || [])[1] || null;
if (resetToken) history.replaceState(null, "", location.pathname + location.search);

function showReset() {
  $("reset-dialog").showModal();
  $("reset-cancel").onclick = () => {
    $("reset-dialog").close();
    if (!state.token) showAuth();
  };
  $("reset-form").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    $("reset-error").textContent = "";
    if (f.password.value !== f.again.value) {
      $("reset-error").textContent = "The two passwords don't match.";
      return;
    }
    try {
      const data = await api("/api/auth/reset", { method: "POST", json: { token: resetToken, password: f.password.value } });
      if (data.twoStep) {
        // The password is changed, but signing in still needs a code.
        localStorage.removeItem("token");
        localStorage.removeItem("user");
        state.token = null;
        $("reset-dialog").close();
        ui.toast("Password changed. Sign in with it and a code from your authenticator app.");
        return showAuth();
      }
      localStorage.setItem("token", data.token);
      localStorage.setItem("user", JSON.stringify(data.user));
      location.reload();
    } catch (err) {
      $("reset-error").textContent = err.message;
    }
  };
}

async function start() {
  if (resetToken) return showReset();
  if (!state.token) return showAuth();
  $("auth").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("me-name").textContent = state.user.name;
  $("me-avatar").textContent = initials(state.user.name);
  $("me-avatar").style.background = colorFor(state.user.name);
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
  const invite = inviteFromUrl();
  if (invite) {
    // Signed in already and opened an invite link: ask first, so a link from a stranger can't add you
    // to their workspace without you noticing.
    clearInviteFromUrl();
    try {
      const { invite: info } = await api("/api/invites/lookup", { method: "POST", json: { code: invite } });
      const as = info.role === "admin" ? "an admin" : "a member";
      const join = await ui.confirm(`Join ${info.workspace}?`, `This invite link adds you to ${info.workspace} as ${as}, signed in as ${state.user.name}.`, {
        submit: "Join workspace",
      });
      if (join) {
        await acceptInvite(invite);
        return;
      }
    } catch (err) {
      ui.toast(err.message, "error");
    }
  }
  await loadWorkspaces();
  if (!state.workspaceId) {
    $("channel-title").textContent = "You're not in a workspace. Use the menu at the top left to join one with an invite link.";
    return;
  }
  await switchWorkspace(state.workspaceId);
}
start();

// ---------- API tokens (admins) ----------
const SCOPE_LABEL = { "incidents:read": "read incidents", "incidents:write": "act on incidents", "monitors:read": "read monitors" };

function timeAgo(t) {
  if (!t) return "never used";
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 2) return "used just now";
  if (m < 90) return `used ${m} min ago`;
  const h = Math.round(m / 60);
  return h < 36 ? `used ${h} h ago` : `used ${new Date(t).toLocaleDateString()}`;
}

async function loadTokens() {
  const { tokens } = await api(`/api/workspaces/${state.workspaceId}/tokens`);
  const names = new Map(state.channels.map((c) => [c.id, c.name]));
  $("token-list").replaceChildren(
    ...(tokens.length
      ? tokens.map((t) => {
          const li = listItem(
            [
              span(t.name, "grow"),
              span(
                [
                  t.scopes.map((s) => SCOPE_LABEL[s] ?? s).join(", "),
                  t.channelIds.length ? t.channelIds.map((id) => `#${names.get(id) ?? "hidden channel"}`).join(" ") : "no channels",
                  timeAgo(t.lastUsed),
                  t.expiresAt ? `expires ${new Date(t.expiresAt).toLocaleDateString()}` : "no expiry",
                  `by ${t.createdBy ?? "?"}`,
                ].join(" · "),
                "muted small",
              ),
            ],
            async () => {
              if (!(await ui.confirm(`Revoke "${t.name}"?`, "Anything using it stops working right away.", { submit: "Revoke", danger: true }))) return;
              await attempt(async () => {
                await api(`/api/tokens/${t.id}`, { method: "DELETE" });
                await loadTokens();
              });
            },
          );
          li.querySelector(":scope > button").textContent = "Revoke";
          return li;
        })
      : [listItem([span("No API tokens yet", "muted small")])]),
  );
}

$("open-tokens").onclick = async () => {
  $("me-menu").classList.add("hidden");
  $("new-token").classList.add("hidden");
  $("token-error").textContent = "";
  $("token-form").reset();
  const channels = state.channels.filter((c) => c.kind !== "dm");
  $("token-channels").replaceChildren(
    ...(channels.length
      ? channels.map((c) => {
          const label = el("label", "check");
          const box = document.createElement("input");
          box.type = "checkbox";
          box.name = "channel";
          box.value = c.id;
          box.defaultChecked = box.checked = c.notify === "all"; // alert channels by default
          label.append(box, ` ${c.notify === "all" ? "🔔" : c.kind === "private" ? "🔒" : "#"} ${c.name}`);
          return label;
        })
      : [span("You're not in any channels yet.", "muted small")]),
  );
  $("tokens-dialog").showModal();
  await attempt(loadTokens);
  await attempt(loadTriage);
};

function showTriage(r) {
  $("triage-provider").value = r.provider;
  const names = { anthropic: "Claude", gemini: "Gemini", "workers-ai": "Llama on Workers AI" };
  $("triage-status").textContent = r.active
    ? `On: new incidents are triaged by ${names[r.active]}.`
    : r.provider === "off"
      ? "Off."
      : "Off: no AI key is set on the server for this choice (see the README).";
}
async function loadTriage() {
  showTriage(await api(`/api/workspaces/${state.workspaceId}/triage`));
}
$("triage-provider").onchange = () =>
  attempt(async () => showTriage(await api(`/api/workspaces/${state.workspaceId}/triage`, { method: "POST", json: { provider: $("triage-provider").value } })));
$("tokens-close").onclick = () => $("tokens-dialog").close();
$("copy-token").onclick = () => copyText(state.newTokenSecret, $("token-status"));

$("token-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $("token-error").textContent = "";
  try {
    const days = f.get("expiresInDays");
    const { secret } = await api(`/api/workspaces/${state.workspaceId}/tokens`, {
      method: "POST",
      json: { name: f.get("name"), scopes: f.getAll("scope"), channelIds: f.getAll("channel"), expiresInDays: days ? Number(days) : null },
    });
    state.newTokenSecret = secret;
    $("new-token-secret").textContent = secret;
    const snip = mcpSnippets(secret);
    state.mcpClaude = snip.claude;
    state.mcpCursor = snip.cursor;
    $("mcp-claude").textContent = snip.claude;
    $("mcp-cursor").textContent = snip.cursor;
    $("token-status").textContent = "";
    $("new-token").classList.remove("hidden");
    e.target.reset();
    await loadTokens();
  } catch (err) {
    $("token-error").textContent = err.message;
  }
};

// ---------- Incidents ----------
const INCIDENT_STATUS = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };

async function loadIncidents() {
  const channelId = state.current?.id;
  if (!channelId || state.current.kind === "dm") return;
  try {
    const { incidents } = await api(`/api/channels/${channelId}/incidents?status=all&limit=200`);
    if (state.current?.id !== channelId) return;
    state.incidents = new Map(incidents.map((i) => [i.id, i]));
    refreshIncidentBars();
  } catch {
    /* cards just show without status */
  }
}

function refreshIncidentBars(id) {
  const sel = id ? `.incident-bar[data-incident-id="${id}"]` : ".incident-bar";
  document.querySelectorAll(sel).forEach((bar) => bar.replaceWith(renderIncidentBar(bar.dataset.incidentId)));
}

function renderIncidentBar(incidentId) {
  const bar = el("div", "incident-bar");
  bar.dataset.incidentId = incidentId;
  const inc = state.incidents.get(incidentId);
  if (inc) {
    bar.append(el("span", `incident-status st-${inc.status}`, INCIDENT_STATUS[inc.status] ?? inc.status));
    if (inc.alertCount > 1) bar.append(el("span", "muted small", `${inc.alertCount} alerts`));
  }
  const btn = (label, fn) => {
    const b = el("button", "link small", label);
    b.type = "button";
    b.onclick = () => attempt(fn);
    return b;
  };
  bar.append(btn("Details", () => showIncident(incidentId)), btn("Agent brief", () => showBrief(incidentId)));
  if (inc && inc.status !== "resolved") {
    bar.append(
      btn("Post update", async () => {
        const v = await ui.form({ title: "Post an update", text: "Everyone in the channel sees it, and it's added to the incident's timeline.", fields: [{ name: "text", label: "Update", placeholder: "Rolled back the deploy; watching errors" }], submit: "Post" });
        if (v) await api(`/api/incidents/${incidentId}/updates`, { method: "POST", json: { text: v.text } });
      }),
      btn("Resolve", async () => {
        const v = await ui.form({ title: "Resolve this incident?", text: "This stops its reminders and tells the channel.", fields: [{ name: "note", label: "What fixed it (optional)", required: false }], submit: "Resolve" });
        if (v) await api(`/api/incidents/${incidentId}/resolve`, { method: "POST", json: { note: v.note } });
      }),
    );
  }
  return bar;
}

const EVENT_LABEL = { alert: "Alert", repeat: "Fired again", escalated: "Escalated to critical", recurred: "Came back after a quiet period", still_firing: "Still firing, not acknowledged", ack: "Acknowledged", update: "Update", triage: "AI triage", resolve: "Resolved" };

async function showIncident(incidentId) {
  const { incident: inc } = await api(`/api/incidents/${incidentId}`);
  $("incident-title").textContent = inc.title;
  $("incident-meta").textContent = [
    INCIDENT_STATUS[inc.status],
    inc.severity,
    `${inc.source.type}: ${inc.source.name}`,
    inc.alertCount > 1 ? `${inc.alertCount} alerts` : null,
    `opened ${fmtWhen(inc.openedAt)}`,
  ]
    .filter(Boolean)
    .join(" · ");
  $("incident-timeline").replaceChildren(
    ...inc.timeline.map((e) => {
      const li = el("li", `ev-${e.type}`);
      const head = el("div", "ev-head");
      head.append(el("strong", "", EVENT_LABEL[e.type] ?? e.type), el("span", "muted small", `${e.actor ? `${e.actor} · ` : ""}${fmtWhen(e.at)}`));
      li.append(head);
      if (e.text) {
        const t = el("div", "ev-text");
        if (e.type === "triage") {
          li.append(el("span", "tag", "AI"));
          t.innerHTML = renderMarkdown(e.text);
        } else t.innerHTML = linkify(e.text);
        li.append(t);
      }
      const ev = e.data?.evidence;
      if (ev) {
        const pre = el("pre", "ev-data");
        pre.textContent = Object.entries(ev)
          .filter(([, v]) => v !== null && v !== undefined && v !== "")
          .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
          .join("\n");
        li.append(pre);
      }
      if (e.data?.payload) {
        const d = el("details");
        d.append(el("summary", "small", "Raw payload (secrets redacted)"));
        const pre = el("pre", "ev-data", e.data.payload);
        d.append(pre);
        li.append(d);
      }
      return li;
    }),
  );
  $("incident-dialog").showModal();
}
$("incident-close").onclick = () => $("incident-dialog").close();

async function showBrief(incidentId) {
  const { brief } = await api(`/api/incidents/${incidentId}/brief`);
  state.brief = brief;
  $("brief-text").value = brief;
  $("brief-status").textContent = "";
  $("brief-dialog").showModal();
}
$("brief-close").onclick = () => $("brief-dialog").close();
$("copy-brief").onclick = () => copyText(state.brief, $("brief-status"));

/** Copy-paste setup for coding agents, shown with a new token. */
function mcpSnippets(secret) {
  const url = `${location.origin}/mcp`;
  return {
    claude: `claude mcp add --transport http teamchat ${url} --header "Authorization: Bearer ${secret}"`,
    cursor: JSON.stringify({ mcpServers: { teamchat: { url, headers: { Authorization: `Bearer ${secret}` } } } }, null, 2),
  };
}
$("copy-mcp-claude").onclick = () => copyText(state.mcpClaude, $("token-status"));
$("copy-mcp-cursor").onclick = () => copyText(state.mcpCursor, $("token-status"));


// ---------- Phone alerts: web push, ntfy and Telegram ----------
const webPushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((err) => console.warn("Service worker", err));
  // A notification was clicked while the app was open: go to its channel.
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "open" && typeof e.data.url === "string") {
      location.hash = new URL(e.data.url, location.origin).hash;
      openFromHash();
    }
  });
}

// ---------- Install app ----------
// Chrome and Edge offer to install the web app through an event. Safari on iPhone and iPad only has its own menu.
let installPrompt = null;
const isInstalled = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIos = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const showInstall = () => $("install-app").classList.toggle("hidden", isInstalled() || !(installPrompt || isIos));
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault(); // use the button in the account menu instead of the browser's own banner
  installPrompt = e;
  showInstall();
});
window.addEventListener("appinstalled", () => {
  installPrompt = null;
  $("install-app").classList.add("hidden");
});
$("install-app").onclick = async () => {
  if (!installPrompt) {
    await ui.confirm("Install the app", "In Safari, tap Share, then Add to Home Screen. Open it from there and turn on Phone alerts to get notifications.");
    return;
  }
  const prompt = installPrompt;
  installPrompt = null; // a prompt can only be used once; the browser sends another if you cancel
  await prompt.prompt();
  showInstall();
};
showInstall();

/** "#open=<workspace>:<channel>" (from a notification) opens that channel. */
function openFromHash() {
  const m = location.hash.match(/open=([\w-]*):([\w-]+)/);
  if (!m) return false;
  history.replaceState(null, "", location.pathname + location.search);
  const [, ws, ch] = m;
  if (ws) {
    localStorage.setItem(`lastChannel:${ws}`, ch);
    if (state.token && ws !== state.workspaceId && state.workspaces?.some?.((w) => w.id === ws)) {
      attempt(() => switchWorkspace(ws));
      return true;
    }
  }
  const c = state.channels?.find((x) => x.id === ch);
  if (c) openChannel(c);
  return true;
}
window.addEventListener("hashchange", openFromHash);

function b64urlToBytes(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function currentPushSub() {
  if (!webPushSupported) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function webPushSubscribe() {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notifications are blocked for this site. Allow them in the browser's site settings.");
  const { publicKey } = await api("/api/push/web/key");
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) });
  const j = sub.toJSON();
  await api("/api/push/web/subscribe", { method: "POST", json: { endpoint: j.endpoint, keys: j.keys } });
}

async function webPushUnsubscribe() {
  const sub = await currentPushSub();
  if (!sub) return;
  if (state.token) await api("/api/push/web/subscribe", { method: "DELETE", json: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe();
}

async function renderWebPush(serverEndpoints) {
  const btn = $("webpush-toggle");
  if (!webPushSupported) {
    btn.disabled = true;
    $("webpush-status").textContent = /iPhone|iPad/.test(navigator.userAgent)
      ? "Add TeamChat to the Home Screen and open it from there to turn this on."
      : "This browser doesn't support web push.";
    return;
  }
  const sub = await currentPushSub();
  const on = !!sub && serverEndpoints.includes(sub.endpoint);
  btn.disabled = false;
  btn.textContent = on ? "Turn off for this browser" : "Turn on for this browser";
  btn.dataset.on = on ? "1" : "";
  $("webpush-status").textContent = on ? "On for this browser." : Notification.permission === "denied" ? "Notifications are blocked for this site." : "";
}

const SEVERITY_TEXT = { warning: "critical and warning", critical: "critical only" };
async function loadRoutes() {
  const { routes, webPushEndpoints } = await api("/api/routes");
  await renderWebPush(webPushEndpoints);
  $("route-list").replaceChildren(
    ...(routes.length || webPushEndpoints.length
      ? [
          ...(webPushEndpoints.length ? [listItem([span(`Web push: ${webPushEndpoints.length} browser${webPushEndpoints.length > 1 ? "s" : ""}`, "grow")])] : []),
          ...routes.map((r) =>
            listItem(
              [
                span(r.label, "grow"),
                span(SEVERITY_TEXT[r.minSeverity], "muted small"),
                ...(r.lastError ? [span(`Last send failed: ${r.lastError}`, "error small")] : []),
              ],
              () =>
                attempt(async () => {
                  if (!(await ui.confirm(`Remove ${r.label}?`, "Alerts stop going there.", { submit: "Remove", danger: true }))) return;
                  await api(`/api/routes/${r.id}`, { method: "DELETE" });
                  await loadRoutes();
                }),
            ),
          ),
        ]
      : [listItem([span("Nothing set up yet. Without one of these, alerts reach you only in the app.", "muted small")])]),
  );
}

$("open-phone").onclick = async () => {
  $("me-menu").classList.add("hidden");
  $("phone-error").textContent = "";
  $("phone-test-status").textContent = "";
  $("phone-dialog").showModal();
  await attempt(loadRoutes);
};
$("phone-close").onclick = () => $("phone-dialog").close();

$("webpush-toggle").onclick = async () => {
  $("phone-error").textContent = "";
  try {
    if ($("webpush-toggle").dataset.on) await webPushUnsubscribe();
    else await webPushSubscribe();
  } catch (err) {
    $("phone-error").textContent = err.message;
  }
  await attempt(loadRoutes);
};

async function addRoute(form, kind) {
  $("phone-error").textContent = "";
  const data = Object.fromEntries(new FormData(form));
  try {
    await api("/api/routes", { method: "POST", json: { kind, ...data } });
    form.reset();
    ui.toast("Added. Send a test alert to check it.", "ok");
    await loadRoutes();
  } catch (err) {
    $("phone-error").textContent = err.message;
  }
}
$("ntfy-form").onsubmit = (e) => {
  e.preventDefault();
  addRoute(e.target, "ntfy");
};
$("telegram-form").onsubmit = (e) => {
  e.preventDefault();
  if (!e.target.chatId.value) {
    $("phone-error").textContent = "Send your bot a message, then press Find my chat.";
    return;
  }
  addRoute(e.target, "telegram");
};
$("telegram-find").onclick = async () => {
  $("phone-error").textContent = "";
  try {
    const { chats } = await api("/api/routes/telegram/chats", { method: "POST", json: { botToken: $("telegram-form").botToken.value } });
    if (!chats.length) throw new Error("No messages yet. Send your bot any message in Telegram, then try again.");
    $("telegram-chat").replaceChildren(...chats.map((c) => Object.assign(document.createElement("option"), { value: c.id, textContent: c.name })));
  } catch (err) {
    $("phone-error").textContent = err.message;
  }
};
$("phone-test").onclick = async () => {
  $("phone-test-status").textContent = "Sending…";
  try {
    const r = await api("/api/push/test", { method: "POST" });
    const sent = r.webPush.sent + r.routes.sent;
    const failed = r.webPush.failed + r.routes.failed;
    $("phone-test-status").textContent = sent || failed ? `Sent to ${sent}${failed ? `, ${failed} failed` : ""}.` : "Nothing to send to yet.";
    await loadRoutes();
  } catch (err) {
    $("phone-test-status").textContent = err.message;
  }
};


// ---------- First-run checklist (owners and admins) ----------
const welcomeKey = () => `welcomeDone:${state.workspaceId}`;
function safeGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}

async function maybeShowWelcome() {
  if (!(state.role === "owner" || state.role === "admin") || safeGet(welcomeKey())) return;
  const o = await api(`/api/workspaces/${state.workspaceId}/onboarding`);
  const set = o.sources.monitors + o.sources.heartbeats + o.sources.webhooks > 0 && o.phone.webPush + o.phone.routes + o.phone.appDevices > 0;
  if (set) return; // already set up (for example, before this checklist existed)
  if (!document.querySelector("dialog[open]")) openWelcome(o);
}

function renderWelcome(o) {
  const done = (id, ok) => $(id).classList.toggle("done", !!ok);
  const sources = o.sources.monitors + o.sources.heartbeats + o.sources.webhooks;
  done("step-monitor", sources > 0);
  $("welcome-monitor-status").textContent = sources
    ? `Watching: ${o.sources.monitors} monitor${o.sources.monitors === 1 ? "" : "s"}, ${o.sources.heartbeats} heartbeat${o.sources.heartbeats === 1 ? "" : "s"}, ${o.sources.webhooks} webhook${o.sources.webhooks === 1 ? "" : "s"}.`
    : "";
  const phone = o.phone.webPush + o.phone.routes + o.phone.appDevices;
  done("step-phone", phone > 0);
  $("welcome-phone-status").textContent = phone
    ? [o.phone.webPush && `${o.phone.webPush} browser${o.phone.webPush === 1 ? "" : "s"}`, o.phone.routes && `${o.phone.routes} route${o.phone.routes === 1 ? "" : "s"}`, o.phone.appDevices && `${o.phone.appDevices} app device${o.phone.appDevices === 1 ? "" : "s"}`].filter(Boolean).join(", ")
    : "";
  done("step-ai", o.ai.triage || o.tokens > 0);
  const names = { anthropic: "Claude", gemini: "Gemini", "workers-ai": "Llama on Workers AI" };
  $("welcome-ai-status").textContent = o.ai.triage
    ? `AI triage is on (${names[o.ai.triage]}): new incidents get a short AI first look, billed to that provider key.`
    : "AI triage is off: no AI key is set on the server. To turn it on, add ANTHROPIC_API_KEY (or GEMINI_API_KEY) as a secret on the Worker (Cloudflare dashboard → your Worker → Settings → Variables and Secrets, or `npx wrangler secret put ANTHROPIC_API_KEY`). Everything else works without it.";
  $("welcome-token-status").textContent = o.tokens ? `${o.tokens} token${o.tokens === 1 ? "" : "s"} active.` : "";
  state.welcomeAlertChannel = o.alertChannel;
}

async function refreshWelcome() {
  renderWelcome(await api(`/api/workspaces/${state.workspaceId}/onboarding`));
}

function openWelcome(o) {
  if (o) renderWelcome(o);
  $("welcome-dialog").showModal();
  if (!o) attempt(refreshWelcome);
}

async function ensureAlertChannel() {
  if (state.welcomeAlertChannel) return state.welcomeAlertChannel;
  const existing = state.channels.find((c) => c.name === "alerts" && c.kind !== "dm");
  const ch = existing ?? (await api("/api/channels", { method: "POST", json: { name: "alerts", kind: "private", workspaceId: state.workspaceId } })).channel;
  await api(`/api/channels/${ch.id}/settings`, { method: "POST", json: { notify: "all" } });
  await loadChannels();
  state.welcomeAlertChannel = ch;
  return ch;
}

$("open-welcome").onclick = () => {
  $("me-menu").classList.add("hidden");
  openWelcome();
};
$("welcome-close").onclick = () => $("welcome-dialog").close();
$("welcome-done").onclick = () => {
  try {
    localStorage.setItem(welcomeKey(), "1");
  } catch {
    /* storage blocked */
  }
  $("welcome-dialog").close();
};
$("welcome-monitor").onsubmit = async (e) => {
  e.preventDefault();
  const status = $("welcome-monitor-status");
  status.textContent = "Checking…";
  try {
    const ch = await ensureAlertChannel();
    const target = e.target.url.value.trim();
    const r = await api(`/api/channels/${ch.id}/monitors`, { method: "POST", json: { name: new URL(target).host, url: target } });
    e.target.reset();
    await refreshWelcome();
    const ok = r.firstCheck?.ok;
    status.textContent = `Watching ${target} in #${ch.name}${ok === true ? ": it's up." : ok === false ? `: the first check failed (${r.firstCheck.error || r.firstCheck.statusCode || "no answer"}). You'll get an alert if it stays down.` : "."}`;
  } catch (err) {
    status.textContent = err.message;
  }
};
$("welcome-phone").onclick = () => $("open-phone").onclick();
$("phone-dialog").addEventListener("close", () => {
  if ($("welcome-dialog").open) attempt(refreshWelcome);
});
$("welcome-token").onclick = () => $("open-tokens").onclick();
$("tokens-dialog").addEventListener("close", () => {
  if ($("welcome-dialog").open) attempt(refreshWelcome);
});
$("welcome-test").onclick = async () => {
  const status = $("welcome-test-status");
  status.textContent = "Sending…";
  try {
    const ch = await ensureAlertChannel();
    const r = await api(`/api/channels/${ch.id}/test-alert`, { method: "POST" });
    $("step-test").classList.add("done");
    status.textContent = r.devices ? `Sent to #${ch.name}. Check your phone, and tap Acknowledge.` : `Posted in #${ch.name}, but no phone, browser or route is set up yet (step 2).`;
  } catch (err) {
    status.textContent = err.message;
  }
};
