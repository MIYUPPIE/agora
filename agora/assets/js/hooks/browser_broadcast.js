import { Socket } from "phoenix"
import {
  COMPRESSOR_SETTINGS,
  GATE_DEFAULTS,
  HIGH_PASS_FREQUENCY_HZ,
  HIGH_PASS_Q,
  MAKEUP_GAIN,
} from "../audio/voice_processing.mjs"

// Requested on top of whatever the device/OS already does. echoCancellation
// and autoGainControl matter mainly on laptops without a headset;
// noiseSuppression is the browser's own ML noise suppressor and does most
// of the "denoise" work before the signal ever reaches our Web Audio graph.
const AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
  sampleRate: { ideal: 48000 },
}

const NOISE_GATE_WORKLET_URL = "/assets/js/audio/noise_gate_processor.js"

// Lets a broadcaster go live straight from this device's mic — no OBS,
// no external encoder. Captures audio with MediaRecorder and streams
// ~1s webm/opus chunks over a Phoenix Channel to
// Agora.Media.BrowserBroadcastBridge, which bridges them into the same
// RTMP ingest OBS would otherwise use (see that module's moduledoc).
//
// Before it ever hits MediaRecorder, the raw mic stream is run through a
// Web Audio processing chain (see buildProcessingChain): a high-pass filter
// for rumble/handling noise, the browser's own noise suppression (via
// AUDIO_CONSTRAINTS), a custom noise-gate AudioWorklet that pulls down
// residual hiss/keyboard/fan noise between words, and a compressor +
// makeup gain so loudness stays consistent for listeners. Any stage that
// isn't supported is skipped rather than blocking the broadcast — a raw,
// unprocessed mic feed is always better than no broadcast at all.
//
// The input device itself is selectable via [data-role="device-select"],
// both before going live (picks which mic the first getUserMedia call
// opens) and while live (switchDevice re-points just the Web Audio source
// node at a fresh getUserMedia stream from the new device — the processing
// chain's MediaStreamDestination, the MediaRecorder reading it, and the
// RTMP feed it's pushing never change, so switching mics mid-broadcast
// doesn't drop the stream).
export const BrowserBroadcast = {
  mounted() {
    this.gatheringId = this.el.dataset.gatheringId
    this.token = this.el.dataset.token
    this.selectedDeviceId = ""

    this.idleEl = this.el.querySelector('[data-role="idle"]')
    this.liveEl = this.el.querySelector('[data-role="live"]')
    this.unsupportedEl = this.el.querySelector('[data-role="unsupported"]')
    this.errorEl = this.el.querySelector('[data-role="error"]')
    this.startBtn = this.el.querySelector('[data-action="start"]')
    this.stopBtn = this.el.querySelector('[data-action="stop"]')
    this.deviceSelect = this.el.querySelector('[data-role="device-select"]')

    this.mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find(
      (type) => window.MediaRecorder && MediaRecorder.isTypeSupported(type)
    )

    if (!this.mimeType || !navigator.mediaDevices?.getUserMedia) {
      this.unsupportedEl.classList.remove("hidden")
      this.startBtn.disabled = true
    }

    this.startBtn.addEventListener("click", () => this.start())
    this.stopBtn.addEventListener("click", () => this.stop())
    this.deviceSelect.addEventListener("change", (e) => this.switchDevice(e.target.value))

    // Device labels only populate after mic permission is granted — this
    // first pass will likely show generic "Microphone N" entries (or one
    // blank entry) until start() re-runs it post-permission. Also covers
    // hot-plugging a new device (a USB mic connected mid-broadcast) since
    // it fires on every enumerateDevices-relevant change, not just once.
    this.refreshDeviceList()
    this.handleDeviceChange = () => this.refreshDeviceList()
    navigator.mediaDevices?.addEventListener?.("devicechange", this.handleDeviceChange)
  },

  destroyed() {
    navigator.mediaDevices?.removeEventListener?.("devicechange", this.handleDeviceChange)
    this.teardown()
  },

  micConstraints(deviceId) {
    return {
      audio: deviceId ? { ...AUDIO_CONSTRAINTS, deviceId: { exact: deviceId } } : AUDIO_CONSTRAINTS,
    }
  },

  async refreshDeviceList() {
    if (!navigator.mediaDevices?.enumerateDevices) return

    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [])
    const mics = devices.filter((d) => d.kind === "audioinput")

    this.deviceSelect.innerHTML = ""
    mics.forEach((mic, index) => {
      const option = document.createElement("option")
      option.value = mic.deviceId
      option.textContent = mic.label || `Microphone ${index + 1}`
      this.deviceSelect.appendChild(option)
    })

    this.deviceSelect.disabled = mics.length === 0
    if (this.selectedDeviceId) this.deviceSelect.value = this.selectedDeviceId
  },

  async start() {
    this.clearError()

    try {
      this.rawStream = await navigator.mediaDevices.getUserMedia(
        this.micConstraints(this.selectedDeviceId)
      )
    } catch (_err) {
      this.showError("Microphone permission is required to broadcast from this device.")
      return
    }

    this.refreshDeviceList()

    try {
      const processedStream = await this.buildProcessingChain()

      if (processedStream) {
        this.attachSource(this.rawStream)
        this.stream = processedStream
      } else {
        this.stream = this.rawStream
      }
    } catch (err) {
      console.warn(
        "BrowserBroadcast: voice processing setup failed, broadcasting the raw mic input instead.",
        err
      )
      this.stream = this.rawStream
    }

    this.socket = new Socket("/socket", { params: { token: this.token } })
    this.socket.connect()

    this.channel = this.socket.channel(`broadcast:${this.gatheringId}`, {})
    this.channel.on("broadcast_error", () => {
      this.showError("The broadcast connection dropped. Tap Go Live to try again.")
      this.teardown()
    })

    this.channel
      .join()
      .receive("ok", () => this.goLive())
      .receive("error", () => {
        this.showError("Couldn't start the broadcast. Try again in a moment.")
        this.teardown()
      })
  },

  goLive() {
    this.startRecorder()
    this.idleEl.classList.add("hidden")
    this.liveEl.classList.remove("hidden")
  },

  startRecorder() {
    this.recorder = new MediaRecorder(this.stream, {
      mimeType: this.mimeType,
      audioBitsPerSecond: 64_000,
    })

    this.recorder.ondataavailable = (event) => {
      if (event.data.size > 0 && this.channel) {
        event.data.arrayBuffer().then((buf) => this.channel.push("chunk", buf))
      }
    }

    // 1s timeslices: small enough that "Stop" feels immediate, large
    // enough to keep the per-chunk overhead (each chunk is its own
    // WebSocket binary frame) sensible at voice bitrates.
    this.recorder.start(1000)
  },

  stop() {
    this.teardown()
  },

  // Switches the live input device. Before going live this just records
  // the choice for start()'s first getUserMedia call. While live, it opens
  // a fresh getUserMedia stream on the new device and re-points the Web
  // Audio source at it (or, lacking a processing chain, restarts the
  // recorder directly on the new stream) — see moduledoc.
  async switchDevice(deviceId) {
    this.selectedDeviceId = deviceId

    if (!this.rawStream) return

    this.clearError()
    this.deviceSelect.disabled = true

    try {
      const newRawStream = await navigator.mediaDevices.getUserMedia(
        this.micConstraints(deviceId)
      )
      const oldRawStream = this.rawStream

      if (this.sourceNode) {
        this.sourceNode.disconnect()
        this.attachSource(newRawStream)
      } else {
        // No Web Audio processing chain (unsupported browser) — the
        // recorder reads straight off the mic stream, so it has to
        // restart on the new one directly. A brief gap here, unlike the
        // seamless swap above, since there's no chain buffering through it.
        this.recorder.ondataavailable = null
        if (this.recorder.state !== "inactive") this.recorder.stop()
        this.stream = newRawStream
        this.rawStream = newRawStream
        this.startRecorder()
      }

      oldRawStream.getTracks().forEach((track) => track.stop())
    } catch (_err) {
      this.showError("Couldn't switch to that microphone.")
    } finally {
      this.deviceSelect.disabled = false
      this.refreshDeviceList()
    }
  },

  // Builds: [source] -> highpass -> [noise gate worklet] -> compressor ->
  // makeup gain -> MediaStreamDestination, minus the source itself —
  // attachSource/1 connects that in separately so switchDevice can swap
  // just that one node without rebuilding everything downstream of it.
  // Returns the destination's stream (what MediaRecorder actually
  // records), or null if this browser has no AudioContext at all, in
  // which case the caller falls back to the raw mic stream directly.
  async buildProcessingChain() {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext
    if (!AudioContextCtor) return null

    const audioContext = new AudioContextCtor()
    await audioContext.resume().catch(() => {})

    const highpass = audioContext.createBiquadFilter()
    highpass.type = "highpass"
    highpass.frequency.value = HIGH_PASS_FREQUENCY_HZ
    highpass.Q.value = HIGH_PASS_Q

    const compressor = audioContext.createDynamicsCompressor()
    compressor.threshold.value = COMPRESSOR_SETTINGS.threshold
    compressor.knee.value = COMPRESSOR_SETTINGS.knee
    compressor.ratio.value = COMPRESSOR_SETTINGS.ratio
    compressor.attack.value = COMPRESSOR_SETTINGS.attack
    compressor.release.value = COMPRESSOR_SETTINGS.release

    const makeupGain = audioContext.createGain()
    makeupGain.gain.value = MAKEUP_GAIN

    const destination = audioContext.createMediaStreamDestination()
    destination.channelCount = 1
    destination.channelCountMode = "explicit"

    let gateNode = null
    try {
      await audioContext.audioWorklet.addModule(NOISE_GATE_WORKLET_URL)
      gateNode = new AudioWorkletNode(audioContext, "noise-gate-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        processorOptions: GATE_DEFAULTS,
      })
    } catch (err) {
      console.warn("BrowserBroadcast: noise gate worklet unavailable, skipping it.", err)
    }

    let lastNode = highpass
    if (gateNode) {
      highpass.connect(gateNode)
      lastNode = gateNode
    }
    lastNode.connect(compressor)
    compressor.connect(makeupGain)
    makeupGain.connect(destination)

    this.audioContext = audioContext
    this.firstNode = highpass
    return destination.stream
  },

  // Connects a raw mic stream into the already-built processing chain
  // (buildProcessingChain's this.firstNode) as its source node. Split out
  // from buildProcessingChain so switchDevice can call this alone to swap
  // sources without touching anything downstream.
  attachSource(rawStream) {
    this.sourceNode = this.audioContext.createMediaStreamSource(rawStream)
    this.sourceNode.connect(this.firstNode)
    this.rawStream = rawStream
  },

  teardown() {
    if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop()
    this.recorder = null

    if (this.audioContext) this.audioContext.close().catch(() => {})
    this.audioContext = null
    this.sourceNode = null
    this.firstNode = null

    if (this.rawStream) this.rawStream.getTracks().forEach((track) => track.stop())
    this.rawStream = null
    this.stream = null

    if (this.channel) this.channel.leave()
    this.channel = null

    if (this.socket) this.socket.disconnect()
    this.socket = null

    this.idleEl.classList.remove("hidden")
    this.liveEl.classList.add("hidden")
  },

  showError(message) {
    this.errorEl.textContent = message
    this.errorEl.classList.remove("hidden")
  },

  clearError() {
    this.errorEl.textContent = ""
    this.errorEl.classList.add("hidden")
  },
}
