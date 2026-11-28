// Ticks a "time live" display (MM:SS, or HH:MM:SS past an hour) off
// `data-started-at` (unix milliseconds) entirely client-side — a live
// clock has no business round-tripping to the server every second.
// The element carries `phx-update="ignore"`, so it only ever mounts once
// per live session (see AgoraWeb.GatheringLive.New's Live Status Banner,
// which only renders this while @live? is true) and never needs to react
// to a changed data-started-at mid-session.
export const ElapsedTimer = {
  mounted() {
    this.startedAtMs = Number(this.el.dataset.startedAt) || null
    this.tick()
    this.interval = setInterval(() => this.tick(), 1000)
  },

  destroyed() {
    clearInterval(this.interval)
  },

  tick() {
    if (!this.startedAtMs) {
      this.el.textContent = "00:00"
      return
    }

    const elapsedSec = Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000))
    const pad = (n) => String(n).padStart(2, "0")
    const hours = Math.floor(elapsedSec / 3600)
    const minutes = Math.floor((elapsedSec % 3600) / 60)
    const seconds = elapsedSec % 60

    this.el.textContent =
      hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
  },
}
