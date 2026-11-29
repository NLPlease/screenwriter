// Sync settings and UI: the saved connection settings (localStorage, this device only), the
// small sync indicator, and the Sync dialog. The token is kept only in localStorage, sent only
// to api.github.com (by github-remote.js), never logged, and never shown again after entry
// (only its last four characters).

const SETTINGS_KEY = "screenwriter.sync";

export const DEFAULT_OWNER = "NLPlease";
export const DEFAULT_REPO = "screenwriter-scripts";

export function deviceNameFromUA(ua = "") {
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "Android phone" : "Android tablet";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows PC";
  if (/CrOS/i.test(ua)) return "Chromebook";
  if (/Linux/i.test(ua)) return "Linux PC";
  return "This device";
}

export function loadSettings(storage = globalThis.localStorage) {
  try {
    const raw = storage && storage.getItem(SETTINGS_KEY);
    const s = raw ? JSON.parse(raw) : {};
    return {
      owner: s.owner || DEFAULT_OWNER,
      repo: s.repo || DEFAULT_REPO,
      branch: s.branch || "main",
      deviceName: s.deviceName || deviceNameFromUA(globalThis.navigator ? navigator.userAgent : ""),
      token: s.token || "",
      boundTo: s.boundTo || "", // the owner/repo#branch this device's sync records belong to
    };
  } catch (err) {
    return { owner: DEFAULT_OWNER, repo: DEFAULT_REPO, branch: "main", deviceName: deviceNameFromUA(""), token: "" };
  }
}

export function saveSettings(settings, storage = globalThis.localStorage) {
  storage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

// Plain-language text for a status: { label, detail, kind }.
export function describeStatus(status) {
  if (!status || status.state === "off") return { label: "Sync off", detail: "Scripts are saved on this device only; GitHub sync is not connected.", kind: "off" };
  const reason = status.error ? status.error.message : "";
  switch (status.state) {
    case "synced":
      return { label: "Synced", detail: status.lastSync ? `Last synced ${new Date(status.lastSync).toLocaleTimeString()}.` : "Synced.", kind: "ok" };
    case "syncing": {
      const p = status.progress;
      const of = p && p.total ? ` (${Math.min(p.done + 1, p.total)} of ${p.total})` : "";
      if (p && p.phase === "pull") return { label: "Getting changes from GitHub…", detail: `Checking GitHub for changes${of}.`, kind: "busy" };
      return { label: "Saving to GitHub…", detail: `Uploading changes${of}.`, kind: "busy" };
    }
    case "pending":
      return { label: `${status.pending} ${status.pending === 1 ? "change" : "changes"} waiting`, detail: "Saved on this device; will upload to GitHub shortly.", kind: "busy" };
    case "offline":
      return { label: "Offline: saved on this device", detail: `${status.pending} ${status.pending === 1 ? "change" : "changes"} will upload when the connection returns.`, kind: "warn" };
    case "error": {
      const short = status.error && status.error.kind === "auth" ? "token needs replacing" : status.error && status.error.kind === "rate" ? "rate limit, will retry" : "see details";
      return { label: `Sync problem: ${short}`, detail: `${reason} Scripts are still saved on this device.`, kind: "error" };
    }
    default:
      return { label: "Sync", detail: "", kind: "off" };
  }
}

export function createIndicator({ onClick } = {}) {
  const el = document.createElement(onClick ? "button" : "span");
  el.className = "sync-ind";
  if (onClick) {
    el.type = "button";
    el.addEventListener("click", onClick);
  }
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  const dot = document.createElement("span");
  dot.className = "sync-dot";
  dot.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.className = "sync-text";
  el.append(dot, text);
  return {
    el,
    update(status) {
      const d = describeStatus(status);
      el.dataset.kind = d.kind;
      text.textContent = d.label;
      el.title = onClick ? `${d.detail} Click for sync settings.` : d.detail;
    },
  };
}

// The Sync dialog. `ctl` supplies:
//   settings()              -> current settings (token included; only its last four are shown)
//   connected()             -> whether a synced store is active
//   status()                -> current status
//   onChange(fn)            -> unsubscribe
//   connect(settings)       -> Promise (check, then first sync; throws with a message)
//   syncNow()               -> Promise
//   disconnect()            -> Promise
//   saveDeviceName(name)
export function openSyncDialog(ctl) {
  return new Promise((resolve) => {
    const s = ctl.settings();
    const dlg = document.createElement("dialog");
    dlg.className = "dlg sync-dlg";
    const form = document.createElement("form");
    form.method = "dialog";
    form.noValidate = true;
    const h = document.createElement("h2");
    h.textContent = "Sync with GitHub";
    const body = document.createElement("div");
    body.className = "dlg-body";
    const intro = document.createElement("p");
    intro.className = "sync-intro";
    intro.textContent =
      "Scripts are always saved on this device first. When connected, each script is also kept as a file in a private GitHub repository, so your other devices get it too.";

    const grid = document.createElement("div");
    grid.className = "form-grid";
    const field = (label, input) => {
      const l = document.createElement("label");
      l.textContent = label;
      l.appendChild(input);
      grid.appendChild(l);
      return input;
    };
    const text = (value, extra = {}) => {
      const i = document.createElement("input");
      i.type = "text";
      i.value = value;
      i.autocomplete = "off";
      i.spellcheck = false;
      i.setAttribute("autocapitalize", "none");
      Object.assign(i, extra);
      return i;
    };
    const owner = field("GitHub owner", text(s.owner));
    const repo = field("Private repository", text(s.repo));
    const device = field("This device's name (used in conflict copy titles)", text(s.deviceName));
    const token = field("Personal access token", text("", { type: "password", autocomplete: "new-password", name: "sync-token" }));
    token.placeholder = s.token ? `Saved token ending in ${s.token.slice(-4)} (paste to replace)` : "Paste a fine-grained token";
    const help = document.createElement("p");
    help.className = "sync-help";
    help.textContent =
      'Use a fine-grained token limited to that one repository, with "Contents: Read and write" permission. It is stored only in this browser and sent only to api.github.com.';
    grid.appendChild(help);

    const statusLine = document.createElement("p");
    statusLine.className = "sync-state";
    statusLine.setAttribute("role", "status");
    statusLine.setAttribute("aria-live", "polite");

    body.append(intro, grid, statusLine);

    const row = document.createElement("div");
    row.className = "dlg-buttons";
    const mk = (label, cls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn ${cls}`.trim();
      b.textContent = label;
      row.appendChild(b);
      return b;
    };
    const disconnectBtn = mk("Disconnect", "danger");
    const syncBtn = mk("Sync now");
    const closeBtn = mk("Close");
    const connectBtn = mk("Connect", "primary");
    connectBtn.type = "submit";

    let busy = false;
    let message = "";
    let messageKind = "";
    const render = () => {
      const on = ctl.connected();
      disconnectBtn.hidden = !on;
      syncBtn.hidden = !on;
      connectBtn.textContent = on ? "Reconnect" : "Connect";
      for (const b of [disconnectBtn, syncBtn, connectBtn]) b.disabled = busy;
      for (const i of [owner, repo, token]) i.disabled = busy;
      const d = describeStatus(on ? ctl.status() : { state: "off" });
      statusLine.dataset.kind = messageKind || d.kind;
      statusLine.textContent = message || `${/[.…!?]$/.test(d.label) ? d.label : `${d.label}.`} ${d.detail}`;
    };
    const unsubscribe = ctl.onChange(() => {
      if (!messageKind || messageKind === "busy") {
        message = "";
        messageKind = "";
      }
      render();
    });
    render();

    const finish = () => {
      unsubscribe();
      device.removeEventListener("change", saveDevice);
      dlg.close();
      dlg.remove();
      resolve();
    };
    const saveDevice = () => {
      const name = device.value.trim();
      if (name) ctl.saveDeviceName(name);
    };
    device.addEventListener("change", saveDevice);

    const run = async (fn) => {
      busy = true;
      render();
      try {
        await fn();
      } catch (err) {
        message = err && err.message ? err.message : String(err);
        messageKind = "error";
      } finally {
        busy = false;
        render();
      }
    };

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (busy) return;
      const next = {
        owner: owner.value.trim(),
        repo: repo.value.trim(),
        branch: s.branch || "main",
        deviceName: device.value.trim() || s.deviceName,
        token: token.value.trim() || ctl.settings().token,
      };
      if (!next.owner || !next.repo) {
        message = "Enter the GitHub owner and repository.";
        messageKind = "error";
        render();
        return;
      }
      if (!next.token) {
        message = "Paste a personal access token first.";
        messageKind = "error";
        render();
        token.focus();
        return;
      }
      run(async () => {
        message = "Checking access to the repository…";
        messageKind = "busy";
        render();
        await ctl.connect(next);
        token.value = "";
        token.placeholder = `Saved token ending in ${next.token.slice(-4)} (paste to replace)`;
        const st = ctl.status();
        message = st.state === "synced" ? "Connected and synced." : "";
        messageKind = st.state === "synced" ? "ok" : "";
      });
    });
    syncBtn.addEventListener("click", () =>
      run(async () => {
        message = "";
        messageKind = "";
        await ctl.syncNow();
      })
    );
    disconnectBtn.addEventListener("click", () =>
      run(async () => {
        await ctl.disconnect();
        token.placeholder = "Paste a fine-grained token";
        message = "Disconnected. Scripts stay on this device; the token was forgotten.";
        messageKind = "ok";
      })
    );
    closeBtn.addEventListener("click", finish);
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      if (!busy) finish();
    });

    form.append(h, body, row);
    dlg.appendChild(form);
    document.body.appendChild(dlg);
    dlg.showModal();
    (s.token ? closeBtn : token).focus();
  });
}
