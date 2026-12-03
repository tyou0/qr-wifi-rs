import {
  cameraCaptureDimensions,
  cameraErrorMessage,
  cameraVideoConstraints,
  hasCameraFrame,
  waitForCameraStartup,
} from "./scanner.mjs";
import { appendConsoleText, formatScannedQr } from "./console.mjs";
import { ScanSession } from "./scanner-state.mjs";
import { describePermission, missingPermissions } from "./permissions.mjs";

// QR Wi-Fi RS frontend. Vanilla JS — no framework, no bundler.
// All heavy lifting happens in Rust via Tauri commands (window.__TAURI__).

const tauri = window.__TAURI__ ?? {};
const invoke = (tauri.core?.invoke ?? tauri.invoke)?.bind(tauri.core ?? tauri);

if (!invoke) {
  document.body.innerHTML =
    '<p style="padding:2rem;font-family:sans-serif;color:#ff6b7a">' +
    "Tauri bridge unavailable. Run this UI through `cargo tauri dev`.</p>";
}

const $ = (selector) => {
  const el = document.querySelector(selector);
  if (!el) throw new Error(`Missing element: ${selector}`);
  return el;
};

const output = $("#output");
const outputViewport = $("#console-viewport");
const consoleSection = $("#console-section");
const toggleConsole = $("#toggle-console");
const status = $("#status");
const networkList = $("#network-list");
const networkSearch = $("#network-search");
const securityInput = $("#custom-security");
const passwordGroup = $("#password-group");
const permissionPanel = $("#permission-panel");
const permissionList = $("#permission-list");

const qrModal = $("#qr-modal");
const qrImage = $("#qr-image");
const modalDesc = $("#modal-desc");
const modalPayload = $("#modal-payload");
const modalOverlay = document.querySelector(".modal-overlay");

let allNetworks = [];
let scanStream = null;
let scanTimer = null;
let isDecoding = false;
let checkingPermissions = -1; // generation of the check in flight
let permissionPoll = null;
let shownPermissions = "";
let permissionCheck = 0; // bumped on hide, so stale checks are ignored
const scanSession = new ScanSession();
const scanCanvas = document.createElement("canvas");
const scanCtx = scanCanvas.getContext("2d", { willReadFrequently: true });
const MAX_CONSOLE_CHARS = 100_000;

function setStatus(message, kind = "idle") {
  status.textContent = message;
  status.title = message; // the pill truncates long messages
  status.dataset.kind = kind;
}
function print(text) {
  const placeholder = "Status and scan details will appear here.";
  if (output.textContent === placeholder) output.textContent = "";
  // textContent keeps QR-controlled SSIDs/passwords inert while preserving a
  // scrollable chronological record for studying decode and connection stages.
  output.textContent = appendConsoleText(output.textContent, text, MAX_CONSOLE_CHARS);
  outputViewport.scrollTop = outputViewport.scrollHeight;
}

async function showQr(result, description) {
  qrImage.src = `data:image/png;base64,${result.png_base64}`;
  modalDesc.textContent = description ?? result.payload;
  // Show the raw WIFI: payload string at the bottom of the modal.
  modalPayload.textContent = result.payload;
  qrModal.classList.remove("hidden");
}
function hideQr() {
  qrModal.classList.add("hidden");
}

$("#close-modal").addEventListener("click", hideQr);
modalOverlay.addEventListener("click", hideQr);
$("#copy-payload").addEventListener("click", async () => {
  const text = modalPayload.textContent ?? "";
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Payload copied", "success");
  } catch {
    setStatus("Could not copy payload", "error");
  }
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") hideQr();
});

$("#clear-output").addEventListener("click", () => {
  output.textContent = "Status and scan details will appear here.";
  outputViewport.scrollTop = 0;
});
function setConsoleOpen(open) {
  consoleSection.classList.toggle("collapsed", !open);
  toggleConsole.setAttribute("aria-expanded", String(open));
  toggleConsole.textContent = open ? "Hide" : "Show";
  if (open) outputViewport.scrollTop = outputViewport.scrollHeight;
}
toggleConsole.addEventListener("click", () => {
  setConsoleOpen(consoleSection.classList.toggle("collapsed") === false);
});

// Tabs
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.getAttribute("data-tab");
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    $(`#tab-${tab}`).classList.add("active");
    if (tab !== "connect") {
      hidePermissions();
      stopScanning();
    }
  });
});

securityInput.addEventListener("change", () => {
  const open = securityInput.value === "nopass";
  passwordGroup.classList.toggle("hidden", open);
});

function fuzzyMatch(text, query) {
  const t = text.toLowerCase();
  let idx = 0;
  for (let i = 0; i < t.length && idx < query.length; i += 1) {
    if (t[i] === query[idx].toLowerCase()) idx += 1;
  }
  return idx === query.length;
}
const SECURITY_LABELS = { nopass: "Open" };
function networkRow(network) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "network-card";
  const name = document.createElement("span");
  name.className = "net-name";
  name.textContent = network.ssid;
  const meta = document.createElement("span");
  meta.className = "net-meta";
  if (network.active) {
    const badge = document.createElement("span");
    badge.className = "net-badge";
    badge.textContent = "Connected";
    meta.append(badge);
  }
  const security = document.createElement("span");
  security.textContent = SECURITY_LABELS[network.security] ?? network.security;
  meta.append(security);
  if (typeof network.signal === "number") {
    const bars = document.createElement("span");
    bars.className = "signal";
    bars.title = `Signal ${network.signal}%`;
    bars.dataset.level = String(Math.min(4, Math.max(1, Math.ceil(network.signal / 25))));
    for (let i = 0; i < 4; i += 1) bars.append(document.createElement("i"));
    meta.append(bars);
  }
  button.append(name, meta);
  return button;
}
function renderNetworks(networks) {
  networkList.innerHTML = "";
  if (networks.length === 0) {
    networkList.textContent = "No networks found.";
    return;
  }
  for (const network of networks) {
    const button = networkRow(network);
    button.addEventListener("click", async () => {
      setStatus(`Building QR for ${network.ssid}...`, "loading");
      try {
        const credentials = await invoke("get_credentials", { ssid: network.ssid });
        const result = await invoke("share_custom", { credentials });
        await showQr(result, `SSID: ${credentials.ssid} · ${credentials.security}${credentials.hidden ? " (Hidden)" : ""}`);
        print(`QR for ${network.ssid}.`);
        setStatus("Done", "success");
      } catch (error) {
        handleError(error);
      }
    });
    networkList.append(button);
  }
}
networkSearch.addEventListener("input", () => {
  const query = networkSearch.value.trim();
  renderNetworks(query ? allNetworks.filter((n) => fuzzyMatch(n.ssid, query)) : allNetworks);
});

$("#share-current").addEventListener("click", async () => {
  setStatus("Detecting current Wi-Fi...", "loading");
  try {
    const result = await invoke("share_current");
    await showQr(result);
    print(`QR for current network.`);
    setStatus("Done", "success");
  } catch (error) {
    handleError(error);
  }
});

async function refreshNetworks() {
  setStatus("Loading networks...", "loading");
  try {
    networkSearch.value = "";
    allNetworks = await invoke("list_networks");
    renderNetworks(allNetworks);
    setStatus(`${allNetworks.length} network(s) loaded`, "success");
  } catch (error) {
    handleError(error, true);
  }
}
$("#refresh-networks").addEventListener("click", refreshNetworks);

$("#custom-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setStatus("Generating custom QR...", "loading");
  const ssid = $("#custom-ssid").value.trim();
  const security = securityInput.value;
  const password = $("#custom-password").value;
  const hidden = $("#custom-hidden").checked;
  if (!ssid) {
    setStatus("SSID is required", "error");
    return;
  }
  const credentials = { ssid, security, hidden };
  if (security !== "nopass" && password) credentials.password = password;
  try {
    const result = await invoke("share_custom", { credentials });
    await showQr(result, `SSID: ${ssid} · ${security}${hidden ? " (Hidden)" : ""}`);
    print(`Custom QR for ${ssid}.`);
    setStatus("Done", "success");
  } catch (error) {
    handleError(error);
  }
});

// Check OS permissions before opening the camera. While any is missing, show
// the checklist and poll so scanning starts as soon as the user grants them.
function permissionButton(label, command, kind) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary-btn";
  button.textContent = label;
  button.addEventListener("click", () => invoke(command, { kind }).catch(handleError));
  return button;
}
function permissionItem(permission) {
  const { name, detail, canPrompt } = describePermission(permission);
  const item = document.createElement("li");
  item.className = "permission-item";
  const text = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = name;
  const info = document.createElement("p");
  info.textContent = detail;
  text.append(title, info);
  const actions = document.createElement("div");
  actions.className = "permission-actions";
  if (canPrompt) actions.append(permissionButton("Allow", "request_permission", permission.kind));
  actions.append(permissionButton("Open Settings", "open_permission_settings", permission.kind));
  item.append(text, actions);
  return item;
}
function showPermissions(missing) {
  // Re-render only on change so a poll never swaps a button mid-click.
  const key = JSON.stringify(missing);
  if (key !== shownPermissions) {
    shownPermissions = key;
    permissionList.replaceChildren(...missing.map(permissionItem));
  }
  permissionPanel.classList.remove("hidden");
  permissionPoll ??= setInterval(() => void startScanning(true), 1000);
}
function hidePermissions() {
  permissionCheck += 1;
  clearInterval(permissionPoll);
  permissionPoll = null;
  shownPermissions = "";
  permissionPanel.classList.add("hidden");
}
async function startScanning(fromPoll = false) {
  if (checkingPermissions === permissionCheck || scanSession.phase !== "idle") return;
  const check = permissionCheck;
  checkingPermissions = check;
  let missing;
  try {
    missing = missingPermissions(await invoke("permission_status"));
  } catch (error) {
    if (check !== permissionCheck) return;
    hidePermissions();
    handleError(error);
    return;
  } finally {
    if (checkingPermissions === check) checkingPermissions = -1;
  }
  // The user left the tab (or a newer check took over) while this one ran.
  if (check !== permissionCheck) return;
  if (missing.length > 0) {
    if (!fromPoll) {
      print(`Permission needed: ${missing.map((p) => describePermission(p).name).join(", ")}.`);
      setStatus("Permission needed", "error");
    }
    showPermissions(missing);
    return;
  }
  if (permissionPoll) print("Permissions granted.");
  hidePermissions();
  await openCamera();
}

// Camera scanning: capture a frame, send the JPEG to Rust for QR decoding.
async function openCamera() {
  const token = scanSession.begin();
  if (token === null) return;

  const startButton = $("#scan-camera");
  startButton.disabled = true;
  startButton.classList.add("hidden");
  $("#stop-scan").classList.remove("hidden");
  print("Initializing camera...");
  setStatus("Accessing camera", "loading");
  let requestedStream = null;
  try {
    requestedStream = await waitForCameraStartup(
      navigator.mediaDevices.getUserMedia({
        audio: false,
        video: cameraVideoConstraints(),
      }),
      "Camera access",
      { onLateResolve: (stream) => stream.getTracks().forEach((track) => track.stop()) },
    );
    // Stop may have been pressed while the permission prompt was open. Never
    // adopt a stream that belongs to an invalidated session.
    if (!scanSession.activate(token)) {
      requestedStream.getTracks().forEach((track) => track.stop());
      return;
    }

    scanStream = requestedStream;
    const video = $("#scan-video");
    video.muted = true;
    video.srcObject = scanStream;
    // WebKitGTK may leave play() pending while the video is display:none.
    // Reveal it before awaiting playback so camera frames can start arriving.
    $("#scanner-container").classList.remove("hidden");
    print("Camera opened. Starting preview...");
    setStatus("Starting camera preview", "loading");
    await waitForCameraStartup(video.play(), "Camera preview");
    if (!scanSession.isScanning(token)) return;

    startButton.disabled = false;
    setStatus("Scanning for QR code", "loading");
    print("Point camera at a Wi-Fi QR code...");
    scheduleNextScan();
  } catch (error) {
    if (requestedStream && requestedStream !== scanStream) {
      requestedStream.getTracks().forEach((track) => track.stop());
    }
    if (!scanSession.isCurrent(token)) return;
    const message = cameraErrorMessage(error, {
      userAgent: navigator.userAgent,
      hasCameraApi: Boolean(navigator.mediaDevices?.getUserMedia),
    });
    handleError(message);
    stopScanning();
  }
}
function releaseScanner(enableStart = true) {
  if (scanTimer) {
    clearTimeout(scanTimer);
    scanTimer = null;
  }
  isDecoding = false;
  if (scanStream) {
    scanStream.getTracks().forEach((track) => track.stop());
    scanStream = null;
  }
  const video = $("#scan-video");
  if (video) video.srcObject = null;
  const start = document.querySelector("#scan-camera");
  const stop = document.querySelector("#stop-scan");
  const container = document.querySelector("#scanner-container");
  if (start) {
    start.disabled = !enableStart;
    start.classList.remove("hidden");
  }
  if (stop) stop.classList.add("hidden");
  if (container) container.classList.add("hidden");
}
function stopScanning() {
  // Camera acquisition/decode can be invalidated. A connection already handed
  // to the OS cannot be cancelled, so cancel() keeps that phase locked and only
  // suppresses stale UI until the side effect settles.
  const canStart = scanSession.cancel();
  releaseScanner(canStart);
}
function scheduleNextScan() {
  // Self-rescheduling: only queue the next capture once the previous decode
  // round-trip finishes, so frames never pile up or race.
  scanTimer = setTimeout(captureAndDecode, 400);
}

async function captureAndDecode() {
  scanTimer = null;
  const token = scanSession.token;
  const video = $("#scan-video");
  if (!scanSession.isScanning(token)) return;
  if (!scanStream || video.paused || video.ended) {
    if (scanStream && scanSession.isScanning(token)) scheduleNextScan();
    return;
  }
  if (isDecoding || !hasCameraFrame(video)) {
    scheduleNextScan();
    return;
  }
  isDecoding = true;

  try {
    // Preserve native detail for QR detection. The old unconditional 360px
    // downscale discarded enough modules that ordinary camera-distance codes
    // became undecodable. Cap only large sources to bound IPC/decoder work.
    const { width: w, height: h } = cameraCaptureDimensions(
      video.videoWidth,
      video.videoHeight,
    );
    if (scanCanvas.width !== w || scanCanvas.height !== h) {
      scanCanvas.width = w;
      scanCanvas.height = h;
    }
    scanCtx.drawImage(video, 0, 0, w, h);
    const dataUrl = scanCanvas.toDataURL("image/jpeg", 0.92);
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx === -1) {
      if (scanSession.isScanning(token)) scheduleNextScan();
      return;
    }
    const base64 = dataUrl.slice(commaIdx + 1);
    if (!base64) {
      if (scanSession.isScanning(token)) scheduleNextScan();
      return;
    }

    let decoded;
    try {
      decoded = await invoke("decode_qr", { imageBase64: base64 });
    } catch (error) {
      const message = typeof error === "string" ? error : error?.message ?? String(error);
      if (message.includes("not a WIFI: payload")) {
        print("QR code scanned, but it is not a Wi-Fi network payload.");
        setStatus("Not a Wi-Fi QR code", "error");
      }
      if (scanSession.isScanning(token)) scheduleNextScan();
      return;
    }

    if (!scanSession.beginConnecting(token)) return;
    releaseScanner(false);
    print(formatScannedQr(decoded));
    setStatus(`Connecting to ${decoded.credentials.ssid}...`, "loading");
    const startButton = $("#scan-camera");
    let connectionError = null;
    try {
      await invoke("connect_network", { credentials: decoded.credentials });
    } catch (error) {
      connectionError = error;
    }

    const shouldReport = scanSession.settleConnection(token);
    startButton.disabled = false;
    if (!shouldReport) {
      setStatus("Ready", "idle");
      return;
    }
    if (connectionError === null) {
      print(`Connected to ${decoded.credentials.ssid}.`);
      setStatus("Connected", "success");
    } else {
      handleError(connectionError);
    }
  } catch {
    if (scanSession.isScanning(token)) scheduleNextScan();
  } finally {
    isDecoding = false;
  }
}
$("#scan-camera").addEventListener("click", () => startScanning());
$("#stop-scan").addEventListener("click", stopScanning);

function handleError(error, inList = false) {
  const message = typeof error === "string" ? error : error?.message ?? String(error);
  print(message);
  setStatus(message, "error");
  setConsoleOpen(true); // errors carry fix-it guidance the status pill truncates
  if (inList) networkList.textContent = message;
}

setStatus("Ready", "idle");
void refreshNetworks().catch(() => undefined);
