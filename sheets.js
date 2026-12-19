/* ==========================================================================
   SHEETS & SESSION HISTORY MODULE (sheets.js)
   ==========================================================================
   Handles:
   - Private Apps Script URL + Passcode (stored ONLY in browser localStorage)
   - Shared CORS-safe POST helper used by both Sheets and Google Tasks
   - Strict 1-at-a-time request queue (prevents Sheets + Tasks collisions)
   - Automatic retry on transient background/network hiccups
   - Auto-retry when returning to the tab or reconnecting to Wi-Fi
   - Local Pomodoro session history (localStorage) + 1-click CSV export
   ========================================================================== */

(function () {
  "use strict";

  const HISTORY_STORAGE_KEY = "pomodoro_clock_history_v1";
  const SYNC_CONFIG_KEY = "pomodoro_clock_sync_config_v1";

  function delay(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function formatLocalDate(timestamp) {
    const d = new Date(timestamp);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function formatLocalClock(timestamp) {
    const d = new Date(timestamp);
    const hours = String(d.getHours()).padStart(2, "0");
    const mins = String(d.getMinutes()).padStart(2, "0");
    const secs = String(d.getSeconds()).padStart(2, "0");
    return `${hours}:${mins}:${secs}`;
  }

  function generateSessionId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function secondsToMinutesRounded(seconds) {
    return Math.round((Math.max(0, seconds) / 60) * 10) / 10;
  }

  function csvEscape(value) {
    const str = String(value == null ? "" : value);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  class PomodoroSheets {
    constructor({ getAutoSync = () => true, onConfigSaved = null, onHistoryChange = null } = {}) {
      this.getAutoSync = getAutoSync;
      this.onConfigSaved = onConfigSaved;
      this.onHistoryChange = onHistoryChange;
      this.history = this._loadHistory();
      this.syncConfig = this._loadSyncConfig();
      this.isUploading = false;
      this.el = {};

      // Serial request queue so Sheets & Tasks never hit Apps Script simultaneously
      this._requestQueue = Promise.resolve();
      this._bindRecoveryListeners();
    }

    _bindRecoveryListeners() {
      const retryPendingIfReady = () => {
        if (document.hidden) return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        if (!this.getAutoSync() || !this.isConfigured() || this.isUploading) return;
        const hasPending = this.history.some((item) => !item.synced);
        if (hasPending) {
          window.setTimeout(() => {
            this.uploadPending({ silentIfNone: true, isAuto: true });
          }, 900);
        }
      };

      document.addEventListener("visibilitychange", retryPendingIfReady);
      window.addEventListener("online", retryPendingIfReady);
    }

    // ----------------------------------------------------------------------
    // Shared Private Apps Script Helpers (also used by tasks.js)
    // ----------------------------------------------------------------------
    getHistory() {
      return this.history.slice();
    }

    _notifyHistoryChange() {
      if (typeof this.onHistoryChange === "function") {
        this.onHistoryChange(this.getHistory());
      }
    }

    getSyncConfig() {
      const url = (this.el.urlInput ? this.el.urlInput.value : this.syncConfig.scriptUrl).trim();
      const passcode = this.el.passcodeInput ? this.el.passcodeInput.value : this.syncConfig.passcode;
      return { scriptUrl: url, passcode };
    }

    isConfigured() {
      const cfg = this.getSyncConfig();
      return Boolean(cfg.scriptUrl && cfg.passcode);
    }

    // Enqueues every request so only ONE POST talks to Apps Script at a time
    post(action, extraPayload = {}, overrideConfig = null, options = {}) {
      const maxRetries =
        typeof options.retries === "number" ? options.retries : 2;

      const task = () =>
        this._postWithRetry(action, extraPayload, overrideConfig, maxRetries);

      const next = this._requestQueue.then(task, task);
      // Keep the queue alive even if a single request rejects, with a short gap
      this._requestQueue = next.then(
        () => delay(350),
        () => delay(350)
      );
      return next;
    }

    async _postWithRetry(action, extraPayload, overrideConfig, maxRetries) {
      const retryDelays = [1500, 3500];
      let lastError = null;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          return await this._postOnce(action, extraPayload, overrideConfig);
        } catch (err) {
          lastError = err;
          // Only retry transient network/reachability errors (not bad passcode/URL)
          if (!err || !err.isTransient || attempt >= maxRetries) {
            throw err;
          }
          const waitMs = retryDelays[attempt] || 3500;
          await delay(waitMs);
        }
      }

      throw lastError;
    }

    async _postOnce(action, extraPayload = {}, overrideConfig = null) {
      const cfg = overrideConfig || this.getSyncConfig();
      const cleanUrl = String(cfg.scriptUrl || "").trim();
      const passcode = String(cfg.passcode || "");

      if (!cleanUrl) {
        throw new Error("Paste your Google Apps Script Web App URL in Settings first.");
      }
      if (!cleanUrl.startsWith("https://script.google.com/macros/s/") || !cleanUrl.endsWith("/exec")) {
        throw new Error(
          "That link does not look right. Copy the Web App URL ending in /exec from Apps Script -> Deploy."
        );
      }
      if (!passcode) {
        throw new Error("Enter your Secret Passcode in Settings first.");
      }

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        const offlineErr = new Error(
          "Device appears offline. Your data is saved in browser memory and will upload when reconnected."
        );
        offlineErr.isTransient = true;
        throw offlineErr;
      }

      const payload = Object.assign({ action, passcode }, extraPayload);

      let response;
      try {
        response = await fetch(cleanUrl, {
          method: "POST",
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(payload),
          redirect: "follow",
        });
      } catch (_networkErr) {
        const netErr = new Error(
          "Could not reach Google. Check your internet connection, and verify Apps Script 'Who has access' is set to 'Anyone'."
        );
        netErr.isTransient = true;
        throw netErr;
      }

      const rawText = await response.text();
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (_parseErr) {
        const parseErr = new Error(
          "Google returned an HTML page instead of JSON. In Apps Script -> Deploy -> Manage deployments, set 'Who has access' to 'Anyone' and redeploy."
        );
        // Temporary 5xx/429 HTML pages from Google are transient and worth retrying
        if (response.status >= 500 || response.status === 429) {
          parseErr.isTransient = true;
        }
        throw parseErr;
      }

      if (!data || data.ok !== true) {
        if (data && data.error === "INVALID_PASSCODE") {
          throw new Error(
            "Wrong passcode. Make sure it matches SECRET_PASSCODE inside your Google Apps Script."
          );
        }
        if (data && data.error === "TASKS_NOT_ENABLED") {
          throw new Error(
            "Google Tasks API is not enabled in Apps Script yet. Open Apps Script -> click '+' next to Services -> add 'Tasks API' -> Redeploy."
          );
        }
        throw new Error((data && data.message) || "Google Apps Script rejected the request.");
      }

      return data;
    }

    // ----------------------------------------------------------------------
    // LocalStorage Persistence
    // ----------------------------------------------------------------------
    _loadHistory() {
      try {
        const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (_err) {
        return [];
      }
    }

    _saveHistory() {
      try {
        window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(this.history));
      } catch (_err) {
        // Ignore storage quota or private-mode restrictions
      }
    }

    _loadSyncConfig() {
      try {
        const raw = window.localStorage.getItem(SYNC_CONFIG_KEY);
        if (!raw) return { scriptUrl: "", passcode: "" };
        const parsed = JSON.parse(raw);
        return {
          scriptUrl: typeof parsed.scriptUrl === "string" ? parsed.scriptUrl.trim() : "",
          passcode: typeof parsed.passcode === "string" ? parsed.passcode : "",
        };
      } catch (_err) {
        return { scriptUrl: "", passcode: "" };
      }
    }

    _saveSyncConfig() {
      try {
        window.localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(this.syncConfig));
      } catch (_err) {
        // Ignore storage quota or private-mode restrictions
      }
    }

    // ----------------------------------------------------------------------
    // UI Binding (Settings -> Google Sync Card)
    // ----------------------------------------------------------------------
    bindUI(elements) {
      this.el = elements || {};

      if (this.el.urlInput) this.el.urlInput.value = this.syncConfig.scriptUrl;
      if (this.el.passcodeInput) this.el.passcodeInput.value = this.syncConfig.passcode;

      if (this.el.passcodeToggle && this.el.passcodeInput && this.el.passcodeEyeIcon) {
        this.el.passcodeToggle.addEventListener("click", () => {
          const showing = this.el.passcodeInput.type === "text";
          this.el.passcodeInput.type = showing ? "password" : "text";
          this.el.passcodeEyeIcon.textContent = showing ? "visibility" : "visibility_off";
          this.el.passcodeToggle.setAttribute(
            "aria-label",
            showing ? "Show passcode" : "Hide passcode"
          );
        });
      }

      if (this.el.saveBtn) {
        this.el.saveBtn.addEventListener("click", () => this.handleSaveAndTest());
      }
      if (this.el.uploadBtn) {
        this.el.uploadBtn.addEventListener("click", () =>
          this.uploadPending({ silentIfNone: false, isAuto: false })
        );
      }
      if (this.el.csvBtn) {
        this.el.csvBtn.addEventListener("click", () => this.downloadCsv());
      }
      if (this.el.clearBtn) {
        this.el.clearBtn.addEventListener("click", () => this.clearLocalHistory());
      }

      this.renderSummary();
    }

    setStatus(message, tone = "neutral") {
      if (!this.el.statusNote) return;
      this.el.statusNote.textContent = message || "";
      this.el.statusNote.classList.remove("is-ok", "is-error");
      if (tone === "ok") this.el.statusNote.classList.add("is-ok");
      if (tone === "error") this.el.statusNote.classList.add("is-error");
    }

    renderSummary() {
      const total = this.history.length;
      const pending = this.history.filter((item) => !item.synced).length;

      if (this.el.countBadge) {
        this.el.countBadge.textContent = `${total} saved · ${pending} pending`;
      }

      if (this.el.recentWrap && this.el.recentList) {
        if (total === 0) {
          this.el.recentWrap.hidden = true;
          this.el.recentList.innerHTML = "";
        } else {
          this.el.recentWrap.hidden = false;
          this.el.recentList.innerHTML = "";
          const recent = this.history.slice(-5).reverse();
          recent.forEach((item) => {
            const li = document.createElement("li");
            li.className = "recent-session-item";

            const mainSpan = document.createElement("span");
            mainSpan.className = "recent-session-main";
            const taskSuffix = item.task ? ` · ${item.task}` : "";
            mainSpan.textContent = `${item.date} ${item.startTime.slice(0, 5)} · ${item.type} (${item.durationMinutes}m)${taskSuffix}`;

            const badge = document.createElement("span");
            badge.className = `recent-session-state ${item.synced ? "is-synced" : "is-pending"}`;
            badge.textContent = item.synced ? "Synced" : "Local";

            li.appendChild(mainSpan);
            li.appendChild(badge);
            this.el.recentList.appendChild(li);
          });
        }
      }
    }

    // ----------------------------------------------------------------------
    // Record & Sync Sessions
    // ----------------------------------------------------------------------
    recordSession({
      finishedSession,
      startedAt,
      endedAt,
      plannedSeconds,
      actualSeconds,
      taskTitle = "",
    }) {
      const now = Date.now();
      const entry = {
        id: generateSessionId(),
        date: formatLocalDate(endedAt || now),
        startTime: formatLocalClock(startedAt || now),
        endTime: formatLocalClock(endedAt || now),
        type: finishedSession === "break" ? "Break" : "Focus",
        durationMinutes: secondsToMinutesRounded(actualSeconds),
        plannedMinutes: secondsToMinutesRounded(plannedSeconds),
        task: String(taskTitle || "").trim(),
        synced: false,
      };

      this.history.push(entry);
      this._saveHistory();
      this.renderSummary();
      this._notifyHistoryChange();

      if (this.getAutoSync() && this.isConfigured()) {
        this.uploadPending({ silentIfNone: true, isAuto: true });
      } else {
        this.setStatus(
          `Saved ${entry.type} session (${entry.durationMinutes} min) to browser memory.`,
          "ok"
        );
      }

      return entry;
    }

    async uploadPending({ silentIfNone = false, isAuto = false } = {}) {
      if (this.isUploading) return;

      const cfg = this.getSyncConfig();
      if (!cfg.scriptUrl || !cfg.passcode) {
        if (!silentIfNone) {
          this.setStatus(
            "Enter your Google Apps Script URL and Secret Passcode first, then click Test & Save.",
            "error"
          );
        }
        return;
      }

      const pending = this.history.filter((item) => !item.synced);
      if (pending.length === 0) {
        if (!silentIfNone) {
          this.setStatus(
            this.history.length === 0
              ? "No sessions recorded yet. Finish a Pomodoro (or click Log Now) first."
              : `All ${this.history.length} saved sessions are already uploaded to your Google Sheet.`,
            "ok"
          );
        }
        return;
      }

      // If browser tab is hidden/sleeping during auto-upload, wait until tab returns
      if (isAuto && document.hidden) {
        this.setStatus(
          `Saved ${pending.length} session(s) locally — will upload automatically when tab is active.`,
          "neutral"
        );
        return;
      }

      this.isUploading = true;
      if (this.el.uploadBtn) this.el.uploadBtn.disabled = true;
      this.setStatus(`Uploading ${pending.length} session(s) to Google Sheet...`);

      try {
        const result = await this.post("append", { sessions: pending }, cfg);

        const uploadedIds = new Set(pending.map((item) => item.id));
        this.history = this.history.map((item) =>
          uploadedIds.has(item.id) ? Object.assign({}, item, { synced: true }) : item
        );
        this._saveHistory();
        this.renderSummary();

        const added = typeof result.added === "number" ? result.added : pending.length;
        const skipped = typeof result.skipped === "number" ? result.skipped : 0;
        const extra = skipped > 0 ? ` (${skipped} already in sheet)` : "";
        this.setStatus(`Uploaded ${added} session(s) to your Google Sheet.${extra}`, "ok");
      } catch (err) {
        if (isAuto && err && err.isTransient) {
          this.setStatus(
            "Saved locally — will retry uploading to Google Sheet automatically.",
            "neutral"
          );
        } else {
          this.setStatus(err.message || "Upload failed.", "error");
        }
      } finally {
        this.isUploading = false;
        if (this.el.uploadBtn) this.el.uploadBtn.disabled = false;
      }
    }

    async handleSaveAndTest() {
      const cfg = this.getSyncConfig();
      this.syncConfig = cfg;
      this._saveSyncConfig();

      if (!cfg.scriptUrl && !cfg.passcode) {
        this.setStatus("Cleared saved Google Sync settings from this browser.", "ok");
        if (typeof this.onConfigSaved === "function") {
          this.onConfigSaved(false);
        }
        return;
      }

      if (!cfg.scriptUrl || !cfg.passcode) {
        this.setStatus(
          "Saved locally. Enter both the Script URL and Secret Passcode to test.",
          "error"
        );
        return;
      }

      if (this.el.saveBtn) this.el.saveBtn.disabled = true;
      this.setStatus("Testing connection to Google Sheets & Google Tasks...");

      try {
        const result = await this.post("ping", {}, cfg, { retries: 1 });
        const tasksReady = Boolean(result.tasksEnabled);
        const msg = tasksReady
          ? result.message || "Connected to Google Sheets & Google Tasks!"
          : (result.message || "Connected to Google Sheet!") +
            " (Tip: Enable 'Tasks API' under Services in Apps Script to sync Google Tasks too.)";
        this.setStatus(msg, "ok");
        if (typeof this.onConfigSaved === "function") {
          this.onConfigSaved(true, { tasksEnabled: tasksReady });
        }
      } catch (err) {
        this.setStatus(err.message || "Connection test failed.", "error");
      } finally {
        if (this.el.saveBtn) this.el.saveBtn.disabled = false;
      }
    }

    downloadCsv() {
      if (this.history.length === 0) {
        this.setStatus("No sessions saved yet to export.", "error");
        return;
      }

      const headers = [
        "Session ID",
        "Date",
        "Start Time",
        "End Time",
        "Type",
        "Duration (min)",
        "Planned (min)",
        "Task Note",
        "Synced",
      ];
      const rows = [headers.map(csvEscape).join(",")];
      this.history.forEach((item) => {
        rows.push(
          [
            item.id,
            item.date,
            item.startTime,
            item.endTime,
            item.type,
            item.durationMinutes,
            item.plannedMinutes,
            item.task || "",
            item.synced ? "Yes" : "No",
          ]
            .map(csvEscape)
            .join(",")
        );
      });

      const csvText = "\uFEFF" + rows.join("\r\n");
      const blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `pomodoro-history-${formatLocalDate(Date.now())}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
      this.setStatus(`Downloaded CSV with ${this.history.length} session(s).`, "ok");
    }

    clearLocalHistory() {
      if (this.history.length === 0) {
        this.setStatus("Browser history is already empty.");
        return;
      }
      const pending = this.history.filter((item) => !item.synced).length;
      const warning =
        pending > 0
          ? `Clear ${this.history.length} saved session(s) from this browser? (${pending} have not been uploaded to Google Sheets yet.)`
          : `Clear all ${this.history.length} saved session(s) from this browser? Your Google Sheet rows will stay untouched.`;

      if (!window.confirm(warning)) return;

      this.history = [];
      this._saveHistory();
      this.renderSummary();
      this._notifyHistoryChange();
      this.setStatus("Local browser history cleared.", "ok");
    }
  }

  window.PomodoroSheets = PomodoroSheets;
})();
