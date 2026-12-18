/* ==========================================================================
   POMODORO TIMER ENGINE
   ==========================================================================
   Uses real system timestamps (Date.now()) so the clock stays accurate even
   when the browser tab is in the background.
   Also tracks exact start/end timestamps and active elapsed time for logging.
   ========================================================================== */

(function () {
  "use strict";

  class PomodoroTimer {
    constructor({
      focusSeconds = 50 * 60,
      breakSeconds = 10 * 60,
      autoMode = true,
      onUpdate = null,
      onSecondTick = null,
      onSessionComplete = null,
      onStateChange = null,
    } = {}) {
      this.focusSeconds = Math.max(1, focusSeconds);
      this.breakSeconds = Math.max(1, breakSeconds);
      this.autoMode = Boolean(autoMode);

      this.session = "focus"; // "focus" or "break"
      this.isRunning = false;
      this.remainingMs = this.focusSeconds * 1000;
      this.endTime = null;
      this.lastWholeSecond = Math.ceil(this.remainingMs / 1000);
      this.intervalId = null;

      // Session logging trackers (exclude paused time)
      this.sessionStartTimestamp = null;
      this.elapsedActiveMs = 0;
      this._runStartMs = null;

      this.onUpdate = onUpdate;
      this.onSecondTick = onSecondTick;
      this.onSessionComplete = onSessionComplete;
      this.onStateChange = onStateChange;
    }

    getTotalMs() {
      return (this.session === "focus" ? this.focusSeconds : this.breakSeconds) * 1000;
    }

    getRemainingSeconds() {
      return Math.ceil(this.remainingMs / 1000);
    }

    getElapsedActiveSeconds() {
      let totalMs = this.elapsedActiveMs;
      if (this.isRunning && this._runStartMs !== null) {
        totalMs += Math.max(0, Date.now() - this._runStartMs);
      }
      return Math.floor(totalMs / 1000);
    }

    // Progress ratio from 0 (start of session) to 1 (session finished)
    getProgress() {
      const total = this.getTotalMs();
      if (total <= 0) return 0;
      return Math.min(1, Math.max(0, (total - this.remainingMs) / total));
    }

    // Current audio/UI state: "focus", "break", or "pause"
    getPlaybackState() {
      if (!this.isRunning) return "pause";
      return this.session;
    }

    isMidSession() {
      return this.remainingMs < this.getTotalMs() && this.remainingMs > 0;
    }

    start() {
      if (this.isRunning) return;
      if (this.remainingMs <= 0) {
        this.remainingMs = this.getTotalMs();
        this._resetSessionTracker();
      }

      const now = Date.now();
      if (this.sessionStartTimestamp === null) {
        this.sessionStartTimestamp = now;
      }
      this._runStartMs = now;

      this.isRunning = true;
      this.endTime = now + this.remainingMs;
      this.lastWholeSecond = Math.ceil(this.remainingMs / 1000);

      this._startLoop();
      this._emitStateChange();
      this._emitUpdate();
    }

    pause() {
      if (!this.isRunning) return;
      const now = Date.now();
      if (this._runStartMs !== null) {
        this.elapsedActiveMs += Math.max(0, now - this._runStartMs);
        this._runStartMs = null;
      }

      this.remainingMs = Math.max(0, this.endTime - now);
      this.isRunning = false;
      this.endTime = null;

      this._stopLoop();
      this._emitStateChange();
      this._emitUpdate();
    }

    toggle() {
      if (this.isRunning) {
        this.pause();
      } else {
        this.start();
      }
    }

    reset() {
      this._stopLoop();
      this.isRunning = false;
      this.endTime = null;
      this.remainingMs = this.getTotalMs();
      this.lastWholeSecond = Math.ceil(this.remainingMs / 1000);
      this._resetSessionTracker();

      this._emitStateChange();
      this._emitUpdate();
    }

    skip() {
      this._stopLoop();
      this.isRunning = false;
      this.endTime = null;
      this.session = this.session === "focus" ? "break" : "focus";
      this.remainingMs = this.getTotalMs();
      this.lastWholeSecond = Math.ceil(this.remainingMs / 1000);
      this._resetSessionTracker();

      this._emitStateChange();
      this._emitUpdate();
    }

    // Finish early and record actual elapsed active time, then reset current session
    finishEarly() {
      const now = Date.now();
      if (this.isRunning && this._runStartMs !== null) {
        this.elapsedActiveMs += Math.max(0, now - this._runStartMs);
        this._runStartMs = null;
      }

      const actualSeconds = Math.round(this.elapsedActiveMs / 1000);
      if (actualSeconds < 1) {
        return null;
      }

      const finishedSession = this.session;
      const plannedSeconds =
        finishedSession === "focus" ? this.focusSeconds : this.breakSeconds;
      const startedAt = this.sessionStartTimestamp || now - actualSeconds * 1000;

      const meta = {
        session: finishedSession,
        startedAt,
        endedAt: now,
        plannedSeconds,
        actualSeconds,
        completedEarly: true,
      };

      this._stopLoop();
      this.isRunning = false;
      this.endTime = null;
      this.remainingMs = this.getTotalMs();
      this.lastWholeSecond = Math.ceil(this.remainingMs / 1000);
      this._resetSessionTracker();

      if (typeof this.onSessionComplete === "function") {
        this.onSessionComplete(finishedSession, meta);
      }

      this._emitStateChange();
      this._emitUpdate();
      return meta;
    }

    setAutoMode(enabled) {
      this.autoMode = Boolean(enabled);
    }

    setDurations(focusSeconds, breakSeconds) {
      const cleanFocus = Math.max(1, Math.round(focusSeconds));
      const cleanBreak = Math.max(1, Math.round(breakSeconds));
      this.focusSeconds = cleanFocus;
      this.breakSeconds = cleanBreak;

      // If paused, reflect the new session duration immediately on screen
      if (!this.isRunning) {
        this.remainingMs = this.getTotalMs();
        this.lastWholeSecond = Math.ceil(this.remainingMs / 1000);
        this._resetSessionTracker();
      } else if (this.remainingMs > this.getTotalMs()) {
        this.remainingMs = this.getTotalMs();
        this.endTime = Date.now() + this.remainingMs;
      }

      this._emitUpdate();
    }

    _resetSessionTracker() {
      this.sessionStartTimestamp = null;
      this.elapsedActiveMs = 0;
      this._runStartMs = null;
    }

    _startLoop() {
      this._stopLoop();
      // 100ms tick gives smooth progress-ring movement and crisp second transitions
      this.intervalId = window.setInterval(() => this._tick(), 100);
    }

    _stopLoop() {
      if (this.intervalId !== null) {
        window.clearInterval(this.intervalId);
        this.intervalId = null;
      }
    }

    _tick() {
      if (!this.isRunning || this.endTime === null) return;

      const now = Date.now();
      this.remainingMs = Math.max(0, this.endTime - now);
      const currentWholeSecond = Math.ceil(this.remainingMs / 1000);

      // Trigger the subtle clock-tick sound once per elapsed second
      if (currentWholeSecond < this.lastWholeSecond && this.remainingMs > 0) {
        this.lastWholeSecond = currentWholeSecond;
        if (typeof this.onSecondTick === "function") {
          this.onSecondTick();
        }
      }

      if (this.remainingMs <= 0) {
        this._handleSessionComplete();
        return;
      }

      this._emitUpdate();
    }

    _handleSessionComplete() {
      const now = Date.now();
      const finishedSession = this.session;
      const plannedSeconds =
        finishedSession === "focus" ? this.focusSeconds : this.breakSeconds;

      if (this._runStartMs !== null) {
        this.elapsedActiveMs += Math.max(0, now - this._runStartMs);
        this._runStartMs = null;
      }

      const actualSeconds = Math.max(
        1,
        Math.min(plannedSeconds, Math.round(this.elapsedActiveMs / 1000) || plannedSeconds)
      );
      const startedAt = this.sessionStartTimestamp || now - plannedSeconds * 1000;

      const meta = {
        session: finishedSession,
        startedAt,
        endedAt: now,
        plannedSeconds,
        actualSeconds,
        completedEarly: false,
      };

      if (typeof this.onSessionComplete === "function") {
        this.onSessionComplete(finishedSession, meta);
      }

      // Advance to the next session (Focus -> Break, Break -> Focus)
      this.session = finishedSession === "focus" ? "break" : "focus";
      this.remainingMs = this.getTotalMs();
      this.lastWholeSecond = Math.ceil(this.remainingMs / 1000);
      this._resetSessionTracker();

      if (this.autoMode) {
        // Keep running seamlessly in Auto mode
        const nextStart = Date.now();
        this.isRunning = true;
        this.endTime = nextStart + this.remainingMs;
        this.sessionStartTimestamp = nextStart;
        this._runStartMs = nextStart;
      } else {
        // Pause at the start of the next session in Manual mode
        this._stopLoop();
        this.isRunning = false;
        this.endTime = null;
      }

      this._emitStateChange();
      this._emitUpdate();
    }

    _emitUpdate() {
      if (typeof this.onUpdate === "function") {
        this.onUpdate({
          session: this.session,
          isRunning: this.isRunning,
          remainingSeconds: this.getRemainingSeconds(),
          progress: this.getProgress(),
          isMidSession: this.isMidSession(),
          elapsedActiveSeconds: this.getElapsedActiveSeconds(),
        });
      }
    }

    _emitStateChange() {
      if (typeof this.onStateChange === "function") {
        this.onStateChange({
          session: this.session,
          isRunning: this.isRunning,
          playbackState: this.getPlaybackState(),
        });
      }
    }
  }

  window.PomodoroTimer = PomodoroTimer;
})();
