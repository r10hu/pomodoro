/* ==========================================================================
   GOOGLE TASKS & STUDY MISC MODULE (tasks.js)
   ==========================================================================
   Handles:
   - Twitch-chat style right-side task panel (static, calm, dynamic-theme safe)
   - Pending & future tasks with scheduled date/time display
   - "Tasks" vs "Misc" (quick study distractions/ideas) list switcher
   - Toggle button to reveal Completed tasks (and restore if clicked)
   - Hover-to-complete action on every task row
   - Active "Working on..." task bar under the timer with a Check button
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

  function formatScheduleBadge(dueYmd, timeStr) {
    if (!dueYmd && !timeStr) {
      return { text: "", kind: "none" };
    }

    const today = getTodayYmd();
    const tomorrow = addDaysYmd(today, 1);
    const formattedTime = timeStr ? formatTime12h(timeStr) : "";

    if (!dueYmd && formattedTime) {
      return { text: formattedTime, kind: "today" };
    }

    let dateLabel = dueYmd;
    let kind = "future";

    if (dueYmd < today) {
      const parts = dueYmd.split("-").map(Number);
      const d = new Date(parts[0], parts[1] - 1, parts[2]);
      dateLabel = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      kind = "overdue";
    } else if (dueYmd === today) {
      dateLabel = formattedTime ? "" : "Today";
      kind = "today";
    } else if (dueYmd === tomorrow) {
      dateLabel = "Tmrw";
      kind = "future";
    } else {
      const parts = dueYmd.split("-").map(Number);
      const d = new Date(parts[0], parts[1] - 1, parts[2]);
      dateLabel = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      kind = "future";
    }

    const combined = [dateLabel, formattedTime].filter(Boolean).join(" · ");
    return { text: combined, kind };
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

  function sortPendingTasks(tasks) {
    return tasks.slice().sort((a, b) => {
      const aHasDate = Boolean(a.dueYmd || a.time);
      const bHasDate = Boolean(b.dueYmd || b.time);
      if (aHasDate && !bHasDate) return -1;
      if (!aHasDate && bHasDate) return 1;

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
          // If the user manually edits the text to something else, unlink from previous task ID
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
        this.el.refreshBtn.addEventListener("click", () => this.syncFromGoogle({ userInitiated: true }));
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

      // Auto-sync from Google Tasks on load if configured
      if (this.sheets && this.sheets.isConfigured()) {
        this.syncFromGoogle({ userInitiated: false });
      } else {
        this._setStatus("Local mode · Connect Google Sync in Settings to sync Google Tasks");
      }

      // Gentle background refresh every 3 minutes while page is visible
      this._refreshTimer = window.setInterval(() => {
        if (!document.hidden && this.sheets && this.sheets.isConfigured()) {
          this.syncFromGoogle({ userInitiated: false });
        }
      }, 3 * 60 * 1000);
    }

    switchTab(tab) {
      this.currentTab = tab === "misc" ? "misc" : "main";
      if (this.el.addInput) {
        this.el.addInput.placeholder =
          this.currentTab === "misc" ? "Quick misc task while studying..." : "Add a task...";
      }
      this.render();
    }

    _setStatus(message, tone = "neutral") {
      if (!this.el.statusBar) return;
      this.el.statusBar.textContent = message || "";
      this.el.statusBar.classList.remove("is-ok", "is-error");
      if (tone === "ok") this.el.statusBar.classList.add("is-ok");
      if (tone === "error") this.el.statusBar.classList.add("is-error");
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
          this._setStatus(
            "Open Settings -> Google Sync to connect your private Apps Script first.",
            "error"
          );
        }
        return;
      }

      this.isSyncing = true;
      if (this.el.refreshBtn) this.el.refreshBtn.classList.add("is-spinning");
      this._setStatus("Syncing with Google Tasks...");

      try {
        const res = await this.sheets.post("tasks_list", {});
        this.mode = "google";
        if (res.mainListId) this.listIds.main = res.mainListId;
        if (res.miscListId) this.listIds.misc = res.miscListId;

        const googleMain = (Array.isArray(res.main) ? res.main : []).map((t) =>
          normalizeTask(Object.assign({}, t, { source: "google", listId: res.mainListId || "@default" }), "main")
        );
        const googleMisc = (Array.isArray(res.misc) ? res.misc : []).map((t) =>
          normalizeTask(Object.assign({}, t, { source: "google", listId: res.miscListId || "" }), "misc")
        );

        // Keep any unsynced local-only tasks alongside Google Tasks so nothing is lost
        const localMain = this.data.main.filter((t) => t.source === "local");
        const localMisc = this.data.misc.filter((t) => t.source === "local");

        this.data.main = googleMain.concat(localMain);
        this.data.misc = googleMisc.concat(localMisc);
        this._saveLocalTasks();
        this.render();

        const nowLabel = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        this._setStatus(`Google Tasks synced · ${nowLabel}`, "ok");
      } catch (err) {
        this._setStatus(err.message || "Google Tasks sync failed.", "error");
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

      // Clear input immediately for snappy Twitch-chat feel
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
        this._setStatus(`Adding to Google Tasks (${bucket === "misc" ? "Misc" : "Tasks"})...`);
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
          this._setStatus("Added to Google Tasks ✓", "ok");
          return;
        } catch (err) {
          this._setStatus(
            `${err.message || "Sync failed"} — saved locally instead.`,
            "error"
          );
        }
      }

      // Local fallback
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

      // Optimistic UI update
      task.status = nextStatus;
      task.completedAt = nextStatus === "completed" ? new Date().toISOString() : "";

      if (nextStatus === "completed" && this.active.taskId === task.id) {
        this.clearActiveTask("Task completed ✓");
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
            nextStatus === "completed" ? "Marked completed in Google Tasks ✓" : "Restored to pending ✓",
            "ok"
          );
        } catch (err) {
          // Revert on error so UI stays honest
          task.status = prevStatus;
          this._saveLocalTasks();
          this.render();
          this._setStatus(err.message || "Could not update Google Task.", "error");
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
      if (!typed) {
        this._setMeta("Pick or type a task first");
        return;
      }

      // If linked to an existing task in Main or Misc, mark that task completed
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

      // Otherwise, log the freeform "Working on" text as a completed task!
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
          this.clearActiveTask("Completed & saved to Google Tasks ✓");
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
            if (found.loggedMinutes > 0) parts.push(`⏱ ${found.loggedMinutes}m logged`);
            parts.push(found.bucket === "misc" ? "Misc" : "Linked to Task");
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

      // Main clickable body (selects as active "Working on" task)
      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "task-chat-body";
      mainBtn.title = isDone
        ? "Completed task"
        : "Click to work on this task in the Pomodoro timer";

      const sched = formatScheduleBadge(task.dueYmd, task.time);
      const tag = document.createElement("span");
      tag.className = `task-time-tag is-${sched.kind}`;
      tag.textContent = sched.text || (task.bucket === "misc" ? "misc" : "•");
      mainBtn.appendChild(tag);

      const textWrap = document.createElement("span");
      textWrap.className = "task-chat-text";
      textWrap.textContent = task.title;
      mainBtn.appendChild(textWrap);

      if (task.loggedMinutes > 0) {
        const logPill = document.createElement("span");
        logPill.className = "task-logged-pill";
        logPill.textContent = `${task.loggedMinutes}m`;
        logPill.title = `Logged ${task.loggedMinutes} min (${task.loggedCount} Pomodoro${task.loggedCount === 1 ? "" : "s"})`;
        mainBtn.appendChild(logPill);
      }

      if (!isDone) {
        mainBtn.addEventListener("click", () => this.selectActiveTask(task));
      }

      // Hover action button (Mark completed / Restore)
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
            ? "No misc notes yet. Jot quick study distractions below."
            : "All clear! Add a task below or sync Google Tasks.";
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
