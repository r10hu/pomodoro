/* ==========================================================================
   GOOGLE TASKS & STUDY MISC MODULE (tasks.js)
   ==========================================================================
   Handles:
   - Top-left minimal Twitch-chat style task overlay (borderless, calm)
   - Format: Today / Tomorrow / Pending / Date with contrasting pastel labels
   - "Tasks" vs "Misc" (quick study distractions/ideas) list switcher
   - Toggle button to reveal Completed tasks (and undo/restore on click)
   - Hover-to-complete action on every task row
   - Active "Working on..." bar under the timer with a Check button
   - Two-way sync with Google Tasks via the user's private Apps Script
   - Automatic fallback to browser localStorage when offline or not synced yet
   - Appends clean time logs (⏱️ Logged: Xm (N Pomodoros)) to task notes
   ========================================================================== */

(function () {
  "use strict";

  const LOCAL_TASKS_KEY = "pomodoro_clock_tasks_v1";
  const ACTIVE_TASK_KEY = "pomodoro_clock_active_task_v1";

  const TIME_TAG_REGEX = /\[⏰\s*(\d{1,2}:\d{2})\]/;
  const LOG_LINE_REGEX = /⏱️\s*Logged:\s*([\d.]+)m\s*\((\d+)\s*Pomodoro(?:s)?\)/i;

  function makeLocalId() {
    return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  function getTodayYmd() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function addDaysYmd(ymd, days) {
    const parts = ymd.split("-").map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2] + days);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function extractDueYmd(dueRaw) {
    if (!dueRaw) return "";
    const match = String(dueRaw).match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : "";
  }

  function extractScheduledTime(notes, title) {
    const fromNotes = String(notes || "").match(TIME_TAG_REGEX);
    if (fromNotes) return fromNotes[1];
    const fromTitle = String(title || "").match(TIME_TAG_REGEX);
    if (fromTitle) return fromTitle[1];
    return "";
  }

  function extractLoggedStats(notes) {
    const match = String(notes || "").match(LOG_LINE_REGEX);
    if (!match) return { minutes: 0, count: 0 };
    return {
      minutes: Number(match[1]) || 0,
      count: Number(match[2]) || 0,
    };
  }

  function formatShortDate(ymd) {
    const parts = ymd.split("-").map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function formatTime12h(hhmm) {
    if (!hhmm || !hhmm.includes(":")) return "";
    const [hStr, mStr] = hhmm.split(":");
    const h = Number(hStr);
    const m = Number(mStr);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
    const suffix = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
  }

  // Strict Today / Tomorrow / Pending / Date format
  function formatScheduleBadge(dueYmd, timeStr) {
    const today = getTodayYmd();
    const tomorrow = addDaysYmd(today, 1);
    const formattedTime = timeStr ? formatTime12h(timeStr) : "";

    // Scheduled time only (no explicit date) -> Today <time>
    if (!dueYmd && formattedTime) {
      return {
        text: `Today ${formattedTime}`,
        kind: "today",
        tooltip: `Scheduled today at ${formattedTime}`,
        sortRank: 0,
      };
    }

    // No due date -> Pending
    if (!dueYmd) {
      return {
        text: "Pending",
        kind: "pending",
        tooltip: "Pending task",
        sortRank: 2,
      };
    }

    // Past due date -> Pending (overdue pastel rose)
    if (dueYmd < today) {
      const origDate = formatShortDate(dueYmd);
      return {
        text: formattedTime ? `Pending ${formattedTime}` : "Pending",
        kind: "overdue",
        tooltip: `Pending (was due ${origDate}${formattedTime ? " " + formattedTime : ""})`,
        sortRank: 2,
      };
    }

    // Today
    if (dueYmd === today) {
      return {
        text: formattedTime ? `Today ${formattedTime}` : "Today",
        kind: "today",
        tooltip: formattedTime ? `Today at ${formattedTime}` : "Due today",
        sortRank: 0,
      };
    }

    // Tomorrow
    if (dueYmd === tomorrow) {
      return {
        text: formattedTime ? `Tomorrow ${formattedTime}` : "Tomorrow",
        kind: "tomorrow",
        tooltip: formattedTime ? `Tomorrow at ${formattedTime}` : "Due tomorrow",
        sortRank: 1,
      };
    }

    // Future date (e.g., Dec 24)
    const shortDate = formatShortDate(dueYmd);
    return {
      text: formattedTime ? `${shortDate} ${formattedTime}` : shortDate,
      kind: "date",
      tooltip: `Scheduled for ${shortDate}${formattedTime ? " at " + formattedTime : ""}`,
      sortRank: 3,
    };
  }

  function mergeNotesWithLoggedTime(existingNotes, addedMinutes, incrementCount = 1) {
    const cleanExisting = String(existingNotes || "").trim();
    const roundedAdd = Math.round(Math.max(0.1, addedMinutes) * 10) / 10;
    const match = cleanExisting.match(LOG_LINE_REGEX);

    if (match) {
      const prevMin = Number(match[1]) || 0;
      const prevCount = Number(match[2]) || 0;
      const newMin = Math.round((prevMin + roundedAdd) * 10) / 10;
      const newCount = prevCount + incrementCount;
      const label = newCount === 1 ? "Pomodoro" : "Pomodoros";
      const updatedLine = `⏱️ Logged: ${newMin}m (${newCount} ${label})`;
      return cleanExisting.replace(LOG_LINE_REGEX, updatedLine);
    }

    const label = incrementCount === 1 ? "Pomodoro" : "Pomodoros";
    const newLine = `⏱️ Logged: ${roundedAdd}m (${incrementCount} ${label})`;
    return cleanExisting ? `${cleanExisting}\n${newLine}` : newLine;
  }

  function normalizeTask(raw, bucket = "main") {
    const dueYmd = extractDueYmd(raw.dueYmd || raw.due);
    const notes = String(raw.notes || "");
    const title = String(raw.title || "").trim();
    const time = raw.time || extractScheduledTime(notes, title);
    const logged = extractLoggedStats(notes);

    return {
      id: String(raw.id || makeLocalId()),
      bucket: bucket === "misc" ? "misc" : "main",
      listId: raw.listId || "",
      title: title || "(Untitled task)",
      notes,
      dueYmd,
      time,
      status: raw.status === "completed" ? "completed" : "needsAction",
      completedAt: raw.completed || raw.completedAt || "",
      loggedMinutes: logged.minutes,
      loggedCount: logged.count,
      source: raw.source || (String(raw.id || "").startsWith("local-") ? "local" : "google"),
    };
  }

  // Sort strictly in Today -> Tomorrow -> Pending -> Date order
  function sortPendingTasks(tasks) {
    return tasks.slice().sort((a, b) => {
      const sa = formatScheduleBadge(a.dueYmd, a.time);
      const sb = formatScheduleBadge(b.dueYmd, b.time);
      if (sa.sortRank !== sb.sortRank) return sa.sortRank - sb.sortRank;

      const aKey = `${a.dueYmd || "9999-99-99"} ${a.time || "99:99"}`;
      const bKey = `${b.dueYmd || "9999-99-99"} ${b.time || "99:99"}`;
      if (aKey !== bKey) return aKey.localeCompare(bKey);
      return 0;
    });
  }

  class PomodoroTasks {
    constructor({ sheets }) {
      this.sheets = sheets;
      this.currentTab = "main"; // "main" | "misc"
      this.showCompleted = false;
      this.isSyncing = false;
      this.mode = "local"; // "local" | "google"
      this.listIds = { main: "@default", misc: "" };

      this.data = this._loadLocalTasks();
      this.active = this._loadActiveTask();
      this.el = {};
      this._refreshTimer = null;
      this._statusTimeout = null;
    }

    // ----------------------------------------------------------------------
    // LocalStorage State
    // ----------------------------------------------------------------------
    _loadLocalTasks() {
      try {
        const raw = window.localStorage.getItem(LOCAL_TASKS_KEY);
        if (!raw) return { main: [], misc: [] };
        const parsed = JSON.parse(raw);
        return {
          main: Array.isArray(parsed.main)
            ? parsed.main.map((t) => normalizeTask(t, "main"))
            : [],
          misc: Array.isArray(parsed.misc)
            ? parsed.misc.map((t) => normalizeTask(t, "misc"))
            : [],
        };
      } catch (_err) {
        return { main: [], misc: [] };
      }
    }

    _saveLocalTasks() {
      try {
        window.localStorage.setItem(LOCAL_TASKS_KEY, JSON.stringify(this.data));
      } catch (_err) {
        // Ignore storage restrictions
      }
    }

    _loadActiveTask() {
      try {
        const raw = window.localStorage.getItem(ACTIVE_TASK_KEY);
        if (!raw) return { taskId: "", bucket: "main", listId: "", title: "" };
        const parsed = JSON.parse(raw);
        return {
          taskId: String(parsed.taskId || ""),
          bucket: parsed.bucket === "misc" ? "misc" : "main",
          listId: String(parsed.listId || ""),
          title: String(parsed.title || ""),
        };
      } catch (_err) {
        return { taskId: "", bucket: "main", listId: "", title: "" };
      }
    }

    _saveActiveTask() {
      try {
        window.localStorage.setItem(ACTIVE_TASK_KEY, JSON.stringify(this.active));
      } catch (_err) {
        // Ignore storage restrictions
      }
    }

    // ----------------------------------------------------------------------
    // Public API for app.js
    // ----------------------------------------------------------------------
    getCurrentTaskTitle() {
      return (this.el.activeInput ? this.el.activeInput.value : this.active.title || "").trim();
    }

    async logFocusTimeToActiveTask(actualSeconds) {
      const minutes = Math.round((Math.max(1, actualSeconds) / 60) * 10) / 10;
      if (!this.active.taskId) return;

      const list = this.data[this.active.bucket] || [];
      const found = list.find((t) => t.id === this.active.taskId);
      if (!found) return;

      found.notes = mergeNotesWithLoggedTime(found.notes, minutes, 1);
      const stats = extractLoggedStats(found.notes);
      found.loggedMinutes = stats.minutes;
      found.loggedCount = stats.count;
      this._saveLocalTasks();
      this.render();

      if (found.source === "google" && this.sheets && this.sheets.isConfigured()) {
        try {
          await this.sheets.post("tasks_log_time", {
            listId: found.listId || this.listIds[found.bucket] || "@default",
            taskId: found.id,
            minutes,
            pomodoros: 1,
          });
          this._setMeta(`Logged +${minutes}m to Google Task ✓`);
        } catch (err) {
          this._setStatus(err.message || "Saved locally; Google Task time log failed.", "error");
        }
      } else {
        this._setMeta(`Logged +${minutes}m locally ✓`);
      }
    }

    // ----------------------------------------------------------------------
    // UI Binding
    // ----------------------------------------------------------------------
    bindUI(elements) {
      this.el = elements || {};

      // Active "Working on" input + Complete button
      if (this.el.activeInput) {
        this.el.activeInput.value = this.active.title || "";
        this.el.activeInput.addEventListener("input", () => {
          const val = this.el.activeInput.value;
          if (this.active.taskId && val.trim() !== this.active.title.trim()) {
            this.active.taskId = "";
            this.active.listId = "";
          }
          this.active.title = val;
          this._saveActiveTask();
          this._updateActiveBarUI();
          this._highlightSelectedRow();
        });
      }

      if (this.el.activeCompleteBtn) {
        this.el.activeCompleteBtn.addEventListener("click", () => this.completeActiveTask());
      }

      // Tabs (Tasks | Misc)
      if (this.el.tabMain) {
        this.el.tabMain.addEventListener("click", () => this.switchTab("main"));
      }
      if (this.el.tabMisc) {
        this.el.tabMisc.addEventListener("click", () => this.switchTab("misc"));
      }

      // Reveal Completed button
      if (this.el.toggleCompletedBtn) {
        this.el.toggleCompletedBtn.addEventListener("click", () => {
          this.showCompleted = !this.showCompleted;
          this.render();
        });
      }

      // Refresh / Sync button
      if (this.el.refreshBtn) {
        this.el.refreshBtn.addEventListener("click", () =>
          this.syncFromGoogle({ userInitiated: true })
        );
      }

      // Schedule date/time toggle inside add bar
      if (this.el.scheduleToggleBtn && this.el.scheduleRow) {
        this.el.scheduleToggleBtn.addEventListener("click", () => {
          const opening = this.el.scheduleRow.hidden;
          this.el.scheduleRow.hidden = !opening;
          this.el.scheduleToggleBtn.classList.toggle("is-active", opening);
          this.el.scheduleToggleBtn.setAttribute("aria-expanded", String(opening));
          if (opening && this.el.addDate && !this.el.addDate.value) {
            this.el.addDate.value = getTodayYmd();
          }
        });
      }

      if (this.el.clearScheduleBtn) {
        this.el.clearScheduleBtn.addEventListener("click", () => {
          if (this.el.addDate) this.el.addDate.value = "";
          if (this.el.addTime) this.el.addTime.value = "";
          if (this.el.scheduleRow) this.el.scheduleRow.hidden = true;
          if (this.el.scheduleToggleBtn) {
            this.el.scheduleToggleBtn.classList.remove("is-active");
            this.el.scheduleToggleBtn.setAttribute("aria-expanded", "false");
          }
        });
      }

      // Add Task Form
      if (this.el.addForm) {
        this.el.addForm.addEventListener("submit", (event) => {
          event.preventDefault();
          this.handleAddSubmit();
        });
      }

      this.render();

      // Auto-sync from Google Tasks shortly after load (lets page/radio settle first)
      if (this.sheets && this.sheets.isConfigured()) {
        window.setTimeout(() => {
          if (!document.hidden) {
            this.syncFromGoogle({ userInitiated: false });
          }
        }, 1200);
      }

      // Gentle background refresh every 3 minutes while page is visible & online
      this._refreshTimer = window.setInterval(() => {
        const online = typeof navigator === "undefined" || navigator.onLine !== false;
        if (!document.hidden && online && this.sheets && this.sheets.isConfigured()) {
          this.syncFromGoogle({ userInitiated: false });
        }
      }, 3 * 60 * 1000);
    }

    switchTab(tab) {
      this.currentTab = tab === "misc" ? "misc" : "main";
      if (this.el.addInput) {
        this.el.addInput.placeholder =
          this.currentTab === "misc" ? "Add a misc note..." : "Add a task...";
      }
      this.render();
    }

    _setStatus(message, tone = "neutral", autoClearMs = 0) {
      if (!this.el.statusBar) return;
      window.clearTimeout(this._statusTimeout);
      this.el.statusBar.textContent = message || "";
      this.el.statusBar.classList.remove("is-ok", "is-error");
      if (tone === "ok") this.el.statusBar.classList.add("is-ok");
      if (tone === "error") this.el.statusBar.classList.add("is-error");

      if (message && autoClearMs > 0) {
        this._statusTimeout = window.setTimeout(() => {
          if (this.el.statusBar) {
            this.el.statusBar.textContent = "";
            this.el.statusBar.classList.remove("is-ok", "is-error");
          }
        }, autoClearMs);
      }
    }

    _setMeta(message) {
      if (!this.el.activeMeta) return;
      this.el.activeMeta.textContent = message || "";
      if (message) {
        window.clearTimeout(this._metaTimeout);
        this._metaTimeout = window.setTimeout(() => {
          this._updateActiveBarUI();
        }, 2600);
      }
    }

    // ----------------------------------------------------------------------
    // Google Tasks Sync Actions
    // ----------------------------------------------------------------------
    async syncFromGoogle({ userInitiated = false } = {}) {
      if (this.isSyncing) return;
      if (!this.sheets || !this.sheets.isConfigured()) {
        if (userInitiated) {
          this._setStatus("Connect Google Sync in Settings first.", "error", 4500);
        }
        return;
      }

      this.isSyncing = true;
      if (this.el.refreshBtn) this.el.refreshBtn.classList.add("is-spinning");
      if (userInitiated) this._setStatus("Syncing...");

      try {
        const res = await this.sheets.post("tasks_list", {});
        this.mode = "google";
        if (res.mainListId) this.listIds.main = res.mainListId;
        if (res.miscListId) this.listIds.misc = res.miscListId;

        const googleMain = (Array.isArray(res.main) ? res.main : []).map((t) =>
          normalizeTask(
            Object.assign({}, t, { source: "google", listId: res.mainListId || "@default" }),
            "main"
          )
        );
        const googleMisc = (Array.isArray(res.misc) ? res.misc : []).map((t) =>
          normalizeTask(
            Object.assign({}, t, { source: "google", listId: res.miscListId || "" }),
            "misc"
          )
        );

        const localMain = this.data.main.filter((t) => t.source === "local");
        const localMisc = this.data.misc.filter((t) => t.source === "local");

        this.data.main = googleMain.concat(localMain);
        this.data.misc = googleMisc.concat(localMisc);
        this._saveLocalTasks();
        this.render();

        if (userInitiated) {
          this._setStatus("Synced with Google Tasks ✓", "ok", 2500);
        } else {
          this._setStatus("");
        }
      } catch (err) {
        // Keep silent background refreshes quiet on temporary network hiccups
        if (userInitiated || !(err && err.isTransient)) {
          this._setStatus(err.message || "Google Tasks sync failed.", "error", 6000);
        }
      } finally {
        this.isSyncing = false;
        if (this.el.refreshBtn) this.el.refreshBtn.classList.remove("is-spinning");
      }
    }

    async handleAddSubmit() {
      if (!this.el.addInput) return;
      const title = this.el.addInput.value.trim();
      if (!title) return;

      const dueYmd = this.el.addDate ? this.el.addDate.value.trim() : "";
      const time = this.el.addTime ? this.el.addTime.value.trim() : "";
      const bucket = this.currentTab;
      const notes = time ? `[⏰ ${time}]` : "";

      this.el.addInput.value = "";
      if (this.el.addTime) this.el.addTime.value = "";
      if (this.el.scheduleRow && !this.el.scheduleRow.hidden) {
        this.el.scheduleRow.hidden = true;
        if (this.el.scheduleToggleBtn) {
          this.el.scheduleToggleBtn.classList.remove("is-active");
          this.el.scheduleToggleBtn.setAttribute("aria-expanded", "false");
        }
      }

      if (this.sheets && this.sheets.isConfigured()) {
        this._setStatus("Adding...");
        try {
          const res = await this.sheets.post("tasks_add", {
            bucket,
            title,
            dueDate: dueYmd,
            time,
            notes,
          });
          if (res.listId) this.listIds[bucket] = res.listId;
          const created = normalizeTask(
            Object.assign({}, res.task || { title, dueYmd, time, notes }, {
              source: "google",
              listId: res.listId || this.listIds[bucket] || "",
            }),
            bucket
          );
          this.data[bucket].unshift(created);
          this._saveLocalTasks();
          this.render();
          this._setStatus("Added ✓", "ok", 2000);
          return;
        } catch (err) {
          this._setStatus(
            `${err.message || "Sync failed"} — saved locally.`,
            "error",
            4500
          );
        }
      }

      const localTask = normalizeTask(
        {
          id: makeLocalId(),
          title,
          dueYmd,
          time,
          notes,
          status: "needsAction",
          source: "local",
        },
        bucket
      );
      this.data[bucket].unshift(localTask);
      this._saveLocalTasks();
      this.render();
    }

    async toggleTaskComplete(task) {
      if (!task) return;
      const nextStatus = task.status === "completed" ? "needsAction" : "completed";
      const prevStatus = task.status;

      task.status = nextStatus;
      task.completedAt = nextStatus === "completed" ? new Date().toISOString() : "";

      if (nextStatus === "completed" && this.active.taskId === task.id) {
        this.clearActiveTask("Completed ✓");
      }

      this._saveLocalTasks();
      this.render();

      if (task.source === "google" && this.sheets && this.sheets.isConfigured()) {
        try {
          await this.sheets.post("tasks_toggle", {
            listId: task.listId || this.listIds[task.bucket] || "@default",
            taskId: task.id,
            completed: nextStatus === "completed",
          });
          this._setStatus(
            nextStatus === "completed" ? "Completed ✓" : "Restored ✓",
            "ok",
            2000
          );
        } catch (err) {
          task.status = prevStatus;
          this._saveLocalTasks();
          this.render();
          this._setStatus(err.message || "Could not update Google Task.", "error", 4500);
        }
      }
    }

    selectActiveTask(task) {
      if (!task) return;
      this.active = {
        taskId: task.id,
        bucket: task.bucket,
        listId: task.listId || "",
        title: task.title,
      };
      this._saveActiveTask();
      if (this.el.activeInput) {
        this.el.activeInput.value = task.title;
      }
      this._updateActiveBarUI();
      this._highlightSelectedRow();
    }

    clearActiveTask(flashMessage = "") {
      this.active = { taskId: "", bucket: "main", listId: "", title: "" };
      this._saveActiveTask();
      if (this.el.activeInput) {
        this.el.activeInput.value = "";
      }
      this._updateActiveBarUI();
      this._highlightSelectedRow();
      if (flashMessage) this._setMeta(flashMessage);
    }

    async completeActiveTask() {
      const typed = this.getCurrentTaskTitle();
      if (!typed) return;

      if (this.active.taskId) {
        const list = this.data[this.active.bucket] || [];
        const found = list.find((t) => t.id === this.active.taskId);
        if (found) {
          if (found.status !== "completed") {
            await this.toggleTaskComplete(found);
          } else {
            this.clearActiveTask("Already completed ✓");
          }
          return;
        }
      }

      const localDone = normalizeTask(
        {
          id: makeLocalId(),
          title: typed,
          dueYmd: getTodayYmd(),
          status: "completed",
          completedAt: new Date().toISOString(),
          source: "local",
        },
        this.currentTab
      );

      if (this.sheets && this.sheets.isConfigured()) {
        try {
          const res = await this.sheets.post("tasks_add", {
            bucket: this.currentTab,
            title: typed,
            dueDate: getTodayYmd(),
            completed: true,
          });
          const created = normalizeTask(
            Object.assign({}, res.task || localDone, {
              status: "completed",
              source: "google",
              listId: res.listId || this.listIds[this.currentTab] || "",
            }),
            this.currentTab
          );
          this.data[this.currentTab].unshift(created);
          this._saveLocalTasks();
          this.clearActiveTask("Completed ✓");
          this.render();
          return;
        } catch (_err) {
          // Fall through to local save
        }
      }

      this.data[this.currentTab].unshift(localDone);
      this._saveLocalTasks();
      this.clearActiveTask("Completed ✓");
      this.render();
    }

    // ----------------------------------------------------------------------
    // Rendering
    // ----------------------------------------------------------------------
    _updateActiveBarUI() {
      const title = this.getCurrentTaskTitle();
      const hasTask = Boolean(title);

      if (this.el.activeCompleteBtn) {
        this.el.activeCompleteBtn.classList.toggle("is-ready", hasTask);
        this.el.activeCompleteBtn.disabled = !hasTask;
      }

      if (this.el.activeMeta) {
        if (this.active.taskId) {
          const list = this.data[this.active.bucket] || [];
          const found = list.find((t) => t.id === this.active.taskId);
          if (found) {
            const parts = [];
            const sched = formatScheduleBadge(found.dueYmd, found.time);
            if (sched.text) parts.push(sched.text);
            if (found.loggedMinutes > 0) parts.push(`⏱ ${found.loggedMinutes}m`);
            this.el.activeMeta.textContent = parts.join(" · ");
            return;
          }
        }
        this.el.activeMeta.textContent = "";
      }
    }

    _highlightSelectedRow() {
      if (!this.el.pendingList) return;
      const rows = this.el.pendingList.querySelectorAll(".task-chat-row");
      rows.forEach((row) => {
        row.classList.toggle("is-selected", row.dataset.taskId === this.active.taskId);
      });
    }

    _createTaskRow(task, isDone) {
      const li = document.createElement("li");
      li.className = "task-chat-row";
      li.dataset.taskId = task.id;
      if (isDone) li.classList.add("is-completed");
      if (!isDone && task.id === this.active.taskId) li.classList.add("is-selected");

      const sched = formatScheduleBadge(task.dueYmd, task.time);

      // Twitch-chat inline message button: <BoldPastelTag> <Task Title>
      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "task-chat-body";
      mainBtn.title = isDone
        ? "Completed task"
        : `${sched.tooltip} · Click to focus on this task`;

      const tag = document.createElement("span");
      tag.className = `task-time-tag is-${sched.kind}`;
      tag.textContent = sched.text;
      mainBtn.appendChild(tag);

      const textWrap = document.createElement("span");
      textWrap.className = "task-chat-text";
      textWrap.textContent = task.title;
      mainBtn.appendChild(textWrap);

      if (task.loggedMinutes > 0) {
        const logPill = document.createElement("span");
        logPill.className = "task-logged-pill";
        logPill.textContent = `· ${task.loggedMinutes}m`;
        logPill.title = `Logged ${task.loggedMinutes} min (${task.loggedCount} Pomodoro${task.loggedCount === 1 ? "" : "s"})`;
        mainBtn.appendChild(logPill);
      }

      if (!isDone) {
        mainBtn.addEventListener("click", () => this.selectActiveTask(task));
      }

      // Hover-only borderless complete / undo icon
      const actionsWrap = document.createElement("div");
      actionsWrap.className = "task-hover-actions";

      const checkBtn = document.createElement("button");
      checkBtn.type = "button";
      checkBtn.className = "task-hover-btn";
      checkBtn.title = isDone ? "Move back to pending" : "Mark as completed";
      checkBtn.setAttribute("aria-label", checkBtn.title);

      const icon = document.createElement("span");
      icon.className = "material-symbols-outlined";
      icon.textContent = isDone ? "undo" : "check";
      checkBtn.appendChild(icon);

      checkBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        this.toggleTaskComplete(task);
      });

      actionsWrap.appendChild(checkBtn);
      li.appendChild(mainBtn);
      li.appendChild(actionsWrap);
      return li;
    }

    render() {
      const mainPendingCount = this.data.main.filter((t) => t.status !== "completed").length;
      const miscPendingCount = this.data.misc.filter((t) => t.status !== "completed").length;

      if (this.el.mainCount) this.el.mainCount.textContent = String(mainPendingCount);
      if (this.el.miscCount) this.el.miscCount.textContent = String(miscPendingCount);

      if (this.el.tabMain && this.el.tabMisc) {
        const isMain = this.currentTab === "main";
        this.el.tabMain.classList.toggle("is-active", isMain);
        this.el.tabMisc.classList.toggle("is-active", !isMain);
        this.el.tabMain.setAttribute("aria-selected", String(isMain));
        this.el.tabMisc.setAttribute("aria-selected", String(!isMain));
      }

      const activeList = this.data[this.currentTab] || [];
      const pending = sortPendingTasks(activeList.filter((t) => t.status !== "completed"));
      const completed = activeList.filter((t) => t.status === "completed");

      if (this.el.toggleCompletedBtn) {
        this.el.toggleCompletedBtn.classList.toggle("is-active", this.showCompleted);
        this.el.toggleCompletedBtn.setAttribute("aria-pressed", String(this.showCompleted));
        this.el.toggleCompletedBtn.title = this.showCompleted
          ? "Hide completed tasks"
          : `Show completed tasks (${completed.length})`;
      }

      if (this.el.pendingList) {
        this.el.pendingList.innerHTML = "";
        pending.forEach((task) => {
          this.el.pendingList.appendChild(this._createTaskRow(task, false));
        });
      }

      if (this.el.emptyState) {
        this.el.emptyState.hidden = pending.length > 0;
        this.el.emptyState.textContent =
          this.currentTab === "misc"
            ? "No misc notes · hover to add"
            : "No pending tasks · hover to add";
      }

      if (this.el.completedSection && this.el.completedList && this.el.completedCount) {
        this.el.completedCount.textContent = String(completed.length);
        this.el.completedSection.hidden = !this.showCompleted || completed.length === 0;
        this.el.completedList.innerHTML = "";
        if (this.showCompleted && completed.length > 0) {
          completed.slice(0, 30).forEach((task) => {
            this.el.completedList.appendChild(this._createTaskRow(task, true));
          });
        }
      }

      this._updateActiveBarUI();
    }
  }

  window.PomodoroTasks = PomodoroTasks;
})();
