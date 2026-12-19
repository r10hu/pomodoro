/* ==========================================================================
   FOCUS STATS, HEATMAP & ANDROID WIDGET BRIDGE MODULE (stats.js)
   ==========================================================================
   Handles:
   - Today's Pomodoro count, Today's total focus time & Daily Focus Goal
   - Current Streak & Best Streak
   - Peak Focus Hour & 7-Day Daily Bar Chart
   - 12-Week Study Heatmap (84 days, interactive hover/tap details)
   - Time Spent on Tasks (Today / 7d / All Time)
   - Cross-device sync from Google Sheet (action: "stats") merged with local
   - Live sync to the native Android Home Screen Widget (when inside APK)
   ========================================================================== */

(function () {
  "use strict";

  const REMOTE_CACHE_KEY = "pomodoro_clock_remote_sessions_v1";
  const GOAL_MINUTES_KEY = "pomodoro_clock_daily_goal_min_v1";

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatYmd(dateObj) {
    return `${dateObj.getFullYear()}-${pad2(dateObj.getMonth() + 1)}-${pad2(dateObj.getDate())}`;
  }

  function getTodayYmd() {
    return formatYmd(new Date());
  }

  function addDaysYmd(ymd, delta) {
    const [y, m, d] = ymd.split("-").map(Number);
    return formatYmd(new Date(y, m - 1, d + delta));
  }

  function formatDuration(totalMinutes) {
    const mins = Math.round(Math.max(0, Number(totalMinutes) || 0));
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
  }

  function formatShortDate(ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  }

  function normalizeSessionRow(raw) {
    if (!raw) return null;
    const dateMatch = String(raw.date || "").match(/^(\d{4}-\d{2}-\d{2})/);
    if (!dateMatch) return null;
    const typeRaw = String(raw.type || "Focus").trim().toLowerCase();
    const type = typeRaw === "break" ? "Break" : "Focus";
    const mins = Number(raw.durationMinutes);
    if (!Number.isFinite(mins) || mins <= 0) return null;

    return {
      id: String(raw.id || `${dateMatch[1]}-${raw.startTime || ""}-${mins}`),
      date: dateMatch[1],
      startTime: String(raw.startTime || ""),
      type,
      durationMinutes: Math.round(mins * 10) / 10,
      task: String(raw.task || "").trim(),
    };
  }

  // Deduplicates local browser history + remote Google Sheet rows cleanly
  function mergeSessions(localRows, remoteRows) {
    const byKey = new Map();
    const ingest = (rows) => {
      (Array.isArray(rows) ? rows : []).forEach((r) => {
        const norm = normalizeSessionRow(r);
        if (!norm) return;
        byKey.set(norm.id, norm);
      });
    };
    ingest(remoteRows);
    ingest(localRows);
    return Array.from(byKey.values());
  }

  function computeAnalytics(sessions, dailyGoalMinutes) {
    const focusSessions = sessions.filter((s) => s.type === "Focus");
    const todayYmd = getTodayYmd();

    // Daily aggregation map: ymd -> { minutes, count }
    const byDay = new Map();
    const hourBuckets = new Array(24).fill(0);

    let todayCount = 0;
    let todayMinutes = 0;

    focusSessions.forEach((s) => {
      const cur = byDay.get(s.date) || { minutes: 0, count: 0 };
      cur.minutes += s.durationMinutes;
      cur.count += 1;
      byDay.set(s.date, cur);

      if (s.date === todayYmd) {
        todayCount += 1;
        todayMinutes += s.durationMinutes;
      }

      const hMatch = s.startTime.match(/^(\d{1,2}):/);
      if (hMatch) {
        const hr = Number(hMatch[1]);
        if (hr >= 0 && hr <= 23) {
          hourBuckets[hr] += s.durationMinutes;
        }
      }
    });

    todayMinutes = Math.round(todayMinutes * 10) / 10;

    // Peak focus hour
    let peakHour = -1;
    let peakVal = 0;
    for (let h = 0; h < 24; h++) {
      if (hourBuckets[h] > peakVal) {
        peakVal = hourBuckets[h];
        peakHour = h;
      }
    }
    const peakHourLabel = peakHour >= 0 ? `${pad2(peakHour)}:00` : "--:--";

    // Current streak (counts today if studied today, else starts from yesterday)
    let streak = 0;
    let cursor = byDay.has(todayYmd) ? todayYmd : addDaysYmd(todayYmd, -1);
    while (byDay.has(cursor) && byDay.get(cursor).minutes > 0) {
      streak += 1;
      cursor = addDaysYmd(cursor, -1);
    }

    // Best streak across all recorded days
    const sortedDays = Array.from(byDay.keys()).sort();
    let bestStreak = 0;
    let run = 0;
    let prevDay = "";
    sortedDays.forEach((d) => {
      if (byDay.get(d).minutes <= 0) return;
      if (prevDay && addDaysYmd(prevDay, 1) === d) {
        run += 1;
      } else {
        run = 1;
      }
      if (run > bestStreak) bestStreak = run;
      prevDay = d;
    });

    // Last 7 days daily bars
    const weekDays = [];
    let weekMinutes = 0;
    for (let offset = -6; offset <= 0; offset++) {
      const ymd = addDaysYmd(todayYmd, offset);
      const [y, m, d] = ymd.split("-").map(Number);
      const dayLabel = new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short" });
      const info = byDay.get(ymd) || { minutes: 0, count: 0 };
      const mins = Math.round(info.minutes * 10) / 10;
      weekMinutes += mins;
      weekDays.push({
        date: ymd,
        label: dayLabel.slice(0, 3),
        minutes: mins,
        count: info.count,
        isToday: offset === 0,
      });
    }
    weekMinutes = Math.round(weekMinutes * 10) / 10;

    // 12-week heatmap aligned to Sunday -> Saturday columns (84 cells ending this week)
    const todayDate = new Date();
    const todayDow = todayDate.getDay(); // 0=Sun..6=Sat
    const endOfGridOffset = 6 - todayDow;
    const totalCells = 12 * 7; // 84 days
    const startOffset = endOfGridOffset - (totalCells - 1);

    const heatmap = [];
    let maxDayMinutes = 0;
    for (let i = 0; i < totalCells; i++) {
      const offset = startOffset + i;
      const ymd = addDaysYmd(todayYmd, offset);
      const isFuture = ymd > todayYmd;
      const info = !isFuture ? (byDay.get(ymd) || { minutes: 0, count: 0 }) : { minutes: 0, count: 0 };
      const mins = Math.round(info.minutes * 10) / 10;
      if (mins > maxDayMinutes) maxDayMinutes = mins;
      heatmap.push({
        date: ymd,
        minutes: mins,
        count: info.count,
        isFuture,
        isToday: ymd === todayYmd,
      });
    }

    // Assign intensity level 0..4 relative to user's daily goal or max day
    const scaleTop = Math.max(dailyGoalMinutes || 180, maxDayMinutes, 60);
    heatmap.forEach((cell) => {
      if (cell.isFuture || cell.minutes <= 0) {
        cell.level = 0;
      } else {
        const ratio = cell.minutes / scaleTop;
        if (ratio >= 0.8) cell.level = 4;
        else if (ratio >= 0.5) cell.level = 3;
        else if (ratio >= 0.25) cell.level = 2;
        else cell.level = 1;
      }
    });

    // Task breakdowns for Today / 7d / All
    const weekStartYmd = addDaysYmd(todayYmd, -6);
    const buildTaskBreakdown = (filterFn) => {
      const map = new Map();
      let total = 0;
      focusSessions.forEach((s) => {
        if (!filterFn(s)) return;
        const name = s.task || "General Focus";
        const cur = map.get(name) || { name, minutes: 0, count: 0 };
        cur.minutes += s.durationMinutes;
        cur.count += 1;
        map.set(name, cur);
        total += s.durationMinutes;
      });
      return Array.from(map.values())
        .map((item) => ({
          name: item.name,
          minutes: Math.round(item.minutes * 10) / 10,
          count: item.count,
          pct: total > 0 ? Math.round((item.minutes / total) * 100) : 0,
        }))
        .sort((a, b) => b.minutes - a.minutes);
    };

    const tasksToday = buildTaskBreakdown((s) => s.date === todayYmd);
    const tasksWeek = buildTaskBreakdown((s) => s.date >= weekStartYmd && s.date <= todayYmd);
    const tasksAll = buildTaskBreakdown(() => true);

    return {
      todayYmd,
      todayCount,
      todayMinutes,
      dailyGoalMinutes,
      goalPct: Math.min(100, Math.round((todayMinutes / Math.max(15, dailyGoalMinutes)) * 100)),
      streak,
      bestStreak,
      peakHourLabel,
      weekMinutes,
      weekAvgMinutes: Math.round((weekMinutes / 7) * 10) / 10,
      weekDays,
      heatmap,
      tasksToday,
      tasksWeek,
      tasksAll,
      totalFocusSessions: focusSessions.length,
    };
  }

  function readCurrentThemeColors() {
    const cs = window.getComputedStyle(document.documentElement);
    const pick = (varName, fallback) => {
      const v = cs.getPropertyValue(varName).trim();
      return v && v.startsWith("#") ? v : fallback;
    };
    return {
      theme: document.documentElement.getAttribute("data-theme") || "dark",
      bgCard: pick("--bg-card", "#1a3338"),
      bgInput: pick("--bg-input", "#13282d"),
      textPrimary: pick("--text-primary", "#eef4f5"),
      textSecondary: pick("--text-secondary", "#9bb3b8"),
      accentMint: pick("--tag-today", "#98e6c3"),
      accentSky: pick("--tag-tomorrow", "#9ecbff"),
      accentLavender: pick("--tag-date", "#cbb8ff"),
      accentPeach: pick("--tag-pending", "#f7c894"),
      accentFocus: pick("--ring-progress-focus", "#b4afd0"),
    };
  }

  class PomodoroStats {
    constructor({ sheets }) {
      this.sheets = sheets;
      this.remoteSessions = this._loadRemoteCache();
      this.dailyGoalMinutes = this._loadDailyGoal();
      this.taskRange = "week"; // "today" | "week" | "all"
      this.isSyncing = false;
      this.el = {};
      this.lastAnalytics = null;
    }

    _loadRemoteCache() {
      try {
        const raw = window.localStorage.getItem(REMOTE_CACHE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (_err) {
        return [];
      }
    }

    _saveRemoteCache() {
      try {
        window.localStorage.setItem(REMOTE_CACHE_KEY, JSON.stringify(this.remoteSessions));
      } catch (_err) {
        // Ignore storage restrictions
      }
    }

    _loadDailyGoal() {
      try {
        const raw = Number(window.localStorage.getItem(GOAL_MINUTES_KEY));
        if (Number.isFinite(raw) && raw >= 15 && raw <= 960) return Math.round(raw);
      } catch (_err) {}
      return 180; // Default 3 hours/day
    }

    _saveDailyGoal(mins) {
      const clean = Math.max(15, Math.min(960, Math.round(Number(mins) || 180)));
      this.dailyGoalMinutes = clean;
      try {
        window.localStorage.setItem(GOAL_MINUTES_KEY, String(clean));
      } catch (_err) {}
    }

    bindUI(elements) {
      this.el = elements || {};

      if (this.el.openBtn) {
        this.el.openBtn.addEventListener("click", () => this.open());
      }
      if (this.el.closeBtn) {
        this.el.closeBtn.addEventListener("click", () => this.close());
      }
      if (this.el.refreshBtn) {
        this.el.refreshBtn.addEventListener("click", () =>
          this.syncFromSheet({ userInitiated: true })
        );
      }

      if (this.el.goalInput) {
        this.el.goalInput.value = String(this.dailyGoalMinutes);
        const commitGoal = () => {
          this._saveDailyGoal(this.el.goalInput.value);
          this.el.goalInput.value = String(this.dailyGoalMinutes);
          this.refreshViewAndWidget();
        };
        this.el.goalInput.addEventListener("change", commitGoal);
        this.el.goalInput.addEventListener("blur", commitGoal);
      }

      if (this.el.rangeButtons && this.el.rangeButtons.length) {
        this.el.rangeButtons.forEach((btn) => {
          btn.addEventListener("click", () => {
            this.taskRange = btn.dataset.range || "week";
            this.el.rangeButtons.forEach((b) =>
              b.classList.toggle("is-active", b === btn)
            );
            this._renderTaskBars();
          });
        });
      }

      document.addEventListener("keydown", (event) => {
        if (
          event.key === "Escape" &&
          this.el.overlay &&
          this.el.overlay.classList.contains("is-open")
        ) {
          this.close();
        }
      });

      this.refreshViewAndWidget();

      // Quietly fetch remote Google Sheet stats shortly after load (after tasks settle)
      if (this.sheets && this.sheets.isConfigured()) {
        window.setTimeout(() => {
          if (!document.hidden) {
            this.syncFromSheet({ userInitiated: false });
          }
        }, 2800);
      }
    }

    open() {
      if (!this.el.overlay) return;
      this.refreshViewAndWidget();
      this.el.overlay.classList.add("is-open");
      this.el.overlay.setAttribute("aria-hidden", "false");
      if (this.sheets && this.sheets.isConfigured()) {
        this.syncFromSheet({ userInitiated: false });
      }
    }

    close() {
      if (!this.el.overlay) return;
      this.el.overlay.classList.remove("is-open");
      this.el.overlay.setAttribute("aria-hidden", "true");
    }

    _setStatus(text, tone = "neutral") {
      if (!this.el.statusNote) return;
      this.el.statusNote.textContent = text || "";
      this.el.statusNote.classList.remove("is-ok", "is-error");
      if (tone === "ok") this.el.statusNote.classList.add("is-ok");
      if (tone === "error") this.el.statusNote.classList.add("is-error");
    }

    async syncFromSheet({ userInitiated = false } = {}) {
      if (this.isSyncing) return;
      if (!this.sheets || !this.sheets.isConfigured()) {
        if (userInitiated) {
          this._setStatus("Local browser history · Connect Google Sync in Settings to sync all devices.");
        }
        return;
      }

      this.isSyncing = true;
      if (this.el.refreshBtn) this.el.refreshBtn.classList.add("is-spinning");
      if (userInitiated) this._setStatus("Syncing stats from Google Sheet...");

      try {
        const res = await this.sheets.post("stats", {});
        if (Array.isArray(res.sessions)) {
          this.remoteSessions = res.sessions;
          this._saveRemoteCache();
        }
        this.refreshViewAndWidget();
        const t = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        this._setStatus(`Synced with Google Sheet · ${t}`, "ok");
      } catch (err) {
        if (userInitiated) {
          this._setStatus(
            err && err.message
              ? err.message
              : "Could not load Google Sheet stats (update your Apps Script to enable stats sync).",
            "error"
          );
        }
      } finally {
        this.isSyncing = false;
        if (this.el.refreshBtn) this.el.refreshBtn.classList.remove("is-spinning");
      }
    }

    refreshViewAndWidget() {
      const localRows = this.sheets ? this.sheets.getHistory() : [];
      const merged = mergeSessions(localRows, this.remoteSessions);
      const stats = computeAnalytics(merged, this.dailyGoalMinutes);
      this.lastAnalytics = stats;

      this._renderOverlay(stats);
      this.pushToAndroidWidget(stats);
    }

    pushToAndroidWidget(statsObj = null) {
      const stats = statsObj || this.lastAnalytics;
      if (!stats) return;

      const cfg = this.sheets ? this.sheets.getSyncConfig() : { scriptUrl: "", passcode: "" };
      const topTasks = (stats.tasksWeek.length > 0 ? stats.tasksWeek : stats.tasksAll).slice(0, 5);
      const payload = {
        updatedAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        todayYmd: stats.todayYmd,
        todayCount: stats.todayCount,
        todayMinutes: stats.todayMinutes,
        dailyGoalMinutes: stats.dailyGoalMinutes,
        goalPct: stats.goalPct,
        streak: stats.streak,
        bestStreak: stats.bestStreak,
        weekMinutes: stats.weekMinutes,
        peakHour: stats.peakHourLabel,
        heatmapLevels: stats.heatmap.map((c) => c.level),
        topTasks: topTasks.map((t) => ({
          name: t.name,
          minutes: t.minutes,
          pct: t.pct,
        })),
        theme: readCurrentThemeColors(),
      };

      const jsonPayload = JSON.stringify(payload);

      try {
        if (
          window.PomodoroAndroidWidget &&
          typeof window.PomodoroAndroidWidget.syncStats === "function"
        ) {
          window.PomodoroAndroidWidget.syncStats(
            jsonPayload,
            cfg.scriptUrl || "",
            cfg.passcode || ""
          );
          return;
        }
        const capPlugin =
          window.Capacitor &&
          window.Capacitor.Plugins &&
          window.Capacitor.Plugins.PomodoroWidget;
        if (capPlugin && typeof capPlugin.syncStats === "function") {
          capPlugin.syncStats({
            statsJson: jsonPayload,
            scriptUrl: cfg.scriptUrl || "",
            passcode: cfg.passcode || "",
          });
        }
      } catch (_err) {
        // Ignore on regular web browsers
      }
    }

    _renderOverlay(stats) {
      if (this.el.todayCount) {
        this.el.todayCount.textContent = String(stats.todayCount);
      }
      if (this.el.todaySub) {
        this.el.todaySub.textContent =
          stats.todayCount === 1 ? "1 focus session today" : `${stats.todayCount} focus sessions today`;
      }
      if (this.el.todayTime) {
        this.el.todayTime.textContent = formatDuration(stats.todayMinutes);
      }
      if (this.el.goalFill) {
        this.el.goalFill.style.width = `${stats.goalPct}%`;
      }
      if (this.el.goalPct) {
        this.el.goalPct.textContent = `${stats.goalPct}% of ${formatDuration(stats.dailyGoalMinutes)} goal`;
      }
      if (this.el.streakVal) {
        this.el.streakVal.textContent = `${stats.streak}d`;
      }
      if (this.el.bestStreak) {
        this.el.bestStreak.textContent = `Best: ${stats.bestStreak}d`;
      }
      if (this.el.peakHour) {
        this.el.peakHour.textContent = stats.peakHourLabel;
      }
      if (this.el.weekTotal) {
        this.el.weekTotal.textContent = `7-day: ${formatDuration(stats.weekMinutes)}`;
      }
      if (this.el.avgDay) {
        this.el.avgDay.textContent = `Avg: ${formatDuration(stats.weekAvgMinutes)} / day`;
      }

      this._renderHeatmap(stats.heatmap);
      this._renderWeekBars(stats.weekDays);
      this._renderTaskBars();
    }

    _renderHeatmap(cells) {
      if (!this.el.heatmapGrid) return;
      this.el.heatmapGrid.innerHTML = "";

      // Month headers across the 12 week columns
      if (this.el.heatmapMonths) {
        this.el.heatmapMonths.innerHTML = "";
        let lastMonth = -1;
        for (let col = 0; col < 12; col++) {
          const cell = cells[col * 7];
          const [y, m, d] = cell.date.split("-").map(Number);
          const span = document.createElement("span");
          if (m !== lastMonth) {
            span.textContent = new Date(y, m - 1, d).toLocaleDateString(undefined, {
              month: "short",
            });
            lastMonth = m;
          }
          this.el.heatmapMonths.appendChild(span);
        }
      }

      // CSS grid-auto-flow: column with 7 rows lays out Sun..Sat vertically per week
      cells.forEach((cell) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `hm-cell hm-l${cell.level}`;
        if (cell.isToday) btn.classList.add("is-today");
        if (cell.isFuture) btn.classList.add("is-future");

        const detail = cell.isFuture
          ? `${formatShortDate(cell.date)} · Upcoming`
          : `${formatShortDate(cell.date)} · ${formatDuration(cell.minutes)} (${cell.count} Pomodoro${cell.count === 1 ? "" : "s"})`;

        btn.title = detail;
        btn.setAttribute("aria-label", detail);

        const showDetail = () => {
          if (this.el.heatmapHover) this.el.heatmapHover.textContent = detail;
        };
        btn.addEventListener("mouseenter", showDetail);
        btn.addEventListener("focus", showDetail);
        btn.addEventListener("click", showDetail);

        this.el.heatmapGrid.appendChild(btn);
      });
    }

    _renderWeekBars(weekDays) {
      if (!this.el.weekBars) return;
      this.el.weekBars.innerHTML = "";
      const maxMin = Math.max(30, ...weekDays.map((d) => d.minutes));

      weekDays.forEach((day) => {
        const col = document.createElement("div");
        col.className = "week-bar-col";
        if (day.isToday) col.classList.add("is-today");

        const val = document.createElement("span");
        val.className = "week-bar-val";
        val.textContent = day.minutes > 0 ? formatDuration(day.minutes) : "";

        const track = document.createElement("div");
        track.className = "week-bar-track";

        const fill = document.createElement("div");
        fill.className = "week-bar-fill";
        const pct = day.minutes > 0 ? Math.max(8, Math.round((day.minutes / maxMin) * 100)) : 0;
        fill.style.height = `${pct}%`;
        track.appendChild(fill);

        const lbl = document.createElement("span");
        lbl.className = "week-bar-lbl";
        lbl.textContent = day.label;

        col.title = `${formatShortDate(day.date)}: ${formatDuration(day.minutes)} (${day.count} sessions)`;
        col.appendChild(val);
        col.appendChild(track);
        col.appendChild(lbl);
        this.el.weekBars.appendChild(col);
      });
    }

    _renderTaskBars() {
      if (!this.el.taskBars || !this.lastAnalytics) return;
      const list =
        this.taskRange === "today"
          ? this.lastAnalytics.tasksToday
          : this.taskRange === "all"
            ? this.lastAnalytics.tasksAll
            : this.lastAnalytics.tasksWeek;

      this.el.taskBars.innerHTML = "";
      if (this.el.taskEmpty) {
        this.el.taskEmpty.hidden = list.length > 0;
      }
      if (list.length === 0) return;

      const palette = ["mint", "sky", "lavender", "peach", "rose"];
      const topMax = Math.max(1, list[0].minutes);

      list.slice(0, 7).forEach((item, idx) => {
        const li = document.createElement("li");
        li.className = "stats-task-row";

        const topLine = document.createElement("div");
        topLine.className = "stats-task-row-head";

        const nameEl = document.createElement("span");
        nameEl.className = "stats-task-name";
        nameEl.textContent = item.name;

        const durEl = document.createElement("span");
        durEl.className = "stats-task-dur";
        durEl.textContent = `${formatDuration(item.minutes)} · ${item.pct}%`;

        topLine.appendChild(nameEl);
        topLine.appendChild(durEl);

        const track = document.createElement("div");
        track.className = "stats-task-track";

        const bar = document.createElement("div");
        bar.className = `stats-task-fill is-${palette[idx % palette.length]}`;
        bar.style.width = `${Math.max(5, Math.round((item.minutes / topMax) * 100))}%`;
        track.appendChild(bar);

        li.appendChild(topLine);
        li.appendChild(track);
        this.el.taskBars.appendChild(li);
      });
    }
  }

  window.PomodoroStats = PomodoroStats;
})();
