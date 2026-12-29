import { HUB_PROGRAM_SOURCE, compileHubProgram, loadHubProgramSource } from './hub-program.js';
import { computeDiffVector, computeMotorOutputs } from './protocol.js';
import { PybricksBleClient } from './pybricks-ble.js';
import { ThumbSlider } from './slider-control.js';

const STORAGE_KEY = 'cubinion_settings_v1';
const DEFAULT_SETTINGS = Object.freeze({
  autoUpload: true,
  springReturn: true,
  invertLeft: false,
  invertRight: false,
  maxPower: 100,
  deadzone: 6,
  mode: 0, // 0 = DC %, 1 = Speed deg/s
});

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      autoUpload: typeof parsed.autoUpload === 'boolean' ? parsed.autoUpload : DEFAULT_SETTINGS.autoUpload,
      springReturn: typeof parsed.springReturn === 'boolean' ? parsed.springReturn : DEFAULT_SETTINGS.springReturn,
      invertLeft: Boolean(parsed.invertLeft),
      invertRight: Boolean(parsed.invertRight),
      maxPower: Math.max(30, Math.min(100, Number(parsed.maxPower) || DEFAULT_SETTINGS.maxPower)),
      deadzone: Math.max(0, Math.min(15, Number(parsed.deadzone ?? DEFAULT_SETTINGS.deadzone))),
      mode: Number(parsed.mode) === 1 ? 1 : 0,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or private mode failures.
  }
}

const el = {
  leftSlider: document.getElementById('leftSlider'),
  rightSlider: document.getElementById('rightSlider'),
  leftReadout: document.getElementById('leftReadout'),
  rightReadout: document.getElementById('rightReadout'),
  statusPill: document.getElementById('statusPill'),
  statusText: document.getElementById('statusText'),
  progressStrip: document.getElementById('progressStrip'),
  progressBar: document.getElementById('progressBar'),
  connectBtn: document.getElementById('connectBtn'),
  connectBtnLabel: document.getElementById('connectBtnLabel'),
  programBtn: document.getElementById('programBtn'),
  settingsBtn: document.getElementById('settingsBtn'),
  hintBanner: document.getElementById('hintBanner'),
  wheelBarLeft: document.getElementById('wheelBarLeft'),
  wheelBarRight: document.getElementById('wheelBarRight'),
  vectorLine: document.getElementById('vectorLine'),
  vectorDot: document.getElementById('vectorDot'),
  statMode: document.getElementById('statMode'),
  statMax: document.getElementById('statMax'),
  statCmd: document.getElementById('statCmd'),
  estopBtn: document.getElementById('estopBtn'),
  settingsModal: document.getElementById('settingsModal'),
  closeModalBtn: document.getElementById('closeModalBtn'),
  tabDriveBtn: document.getElementById('tabDriveBtn'),
  tabHubBtn: document.getElementById('tabHubBtn'),
  tabDrivePanel: document.getElementById('tabDrivePanel'),
  tabHubPanel: document.getElementById('tabHubPanel'),
  optAutoUpload: document.getElementById('optAutoUpload'),
  optSpringReturn: document.getElementById('optSpringReturn'),
  optInvertLeft: document.getElementById('optInvertLeft'),
  optInvertRight: document.getElementById('optInvertRight'),
  optMaxPower: document.getElementById('optMaxPower'),
  optMaxPowerOut: document.getElementById('optMaxPowerOut'),
  optDeadzone: document.getElementById('optDeadzone'),
  optDeadzoneOut: document.getElementById('optDeadzoneOut'),
  modeDcBtn: document.getElementById('modeDcBtn'),
  modeSpeedBtn: document.getElementById('modeSpeedBtn'),
  manualUploadBtn: document.getElementById('manualUploadBtn'),
  uploadStatusLabel: document.getElementById('uploadStatusLabel'),
  modalProgressWrap: document.getElementById('modalProgressWrap'),
  modalProgressBar: document.getElementById('modalProgressBar'),
  hubCodeViewer: document.getElementById('hubCodeViewer'),
  copyCodeBtn: document.getElementById('copyCodeBtn'),
  downloadCodeBtn: document.getElementById('downloadCodeBtn'),
  clearLogBtn: document.getElementById('clearLogBtn'),
  hubLog: document.getElementById('hubLog'),
};

const settings = loadSettings();
let hubSourceCode = HUB_PROGRAM_SOURCE;
let rawLeft = 0;
let rawRight = 0;
let stdoutStarted = false;
const logLines = [];

function appendLog(message) {
  const stamp = new Date().toLocaleTimeString([], { hour12: false });
  logLines.push(`[${stamp}] ${message}`);
  if (logLines.length > 80) {
    logLines.splice(0, logLines.length - 80);
  }
  el.hubLog.textContent = logLines.join('\n');
  el.hubLog.scrollTop = el.hubLog.scrollHeight;
}

function setStatus(state, text) {
  el.statusPill.dataset.state = state;
  el.statusText.textContent = text;
}

function setHint(text, tone = '') {
  el.hintBanner.textContent = text;
  if (tone) {
    el.hintBanner.dataset.tone = tone;
  } else {
    delete el.hintBanner.dataset.tone;
  }
}

function setProgress(percent, visible) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  el.progressStrip.hidden = !visible;
  el.progressBar.style.width = `${clamped}%`;
  el.modalProgressWrap.hidden = !visible;
  el.modalProgressBar.style.width = `${clamped}%`;
}

function formatReadout(value) {
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${value}%`;
}

function updateWheelBar(rectEl, value, forwardColor) {
  const maxHalfHeight = 25;
  const h = (Math.abs(value) / 100) * maxHalfHeight;
  if (value >= 0) {
    rectEl.setAttribute('y', String(70 - h));
    rectEl.setAttribute('height', String(h));
    rectEl.setAttribute('fill', forwardColor);
  } else {
    rectEl.setAttribute('y', '70');
    rectEl.setAttribute('height', String(h));
    rectEl.setAttribute('fill', '#f59e0b');
  }
}

function updateVisualizer(leftOut, rightOut) {
  el.leftReadout.textContent = formatReadout(leftOut);
  el.rightReadout.textContent = formatReadout(rightOut);

  updateWheelBar(el.wheelBarLeft, leftOut, '#10b981');
  updateWheelBar(el.wheelBarRight, rightOut, '#22d3ee');

  const { linear, angular } = computeDiffVector(leftOut, rightOut);
  const mag = Math.min(1, Math.hypot(linear, angular) / 100);
  const endX = 90 + (angular / 100) * 34;
  const endY = 70 - (linear / 100) * 42;

  el.vectorLine.setAttribute('x2', endX.toFixed(1));
  el.vectorLine.setAttribute('y2', endY.toFixed(1));
  el.vectorDot.setAttribute('cx', endX.toFixed(1));
  el.vectorDot.setAttribute('cy', endY.toFixed(1));

  if (mag < 0.02) {
    el.vectorDot.setAttribute('fill', '#475569');
    el.vectorLine.setAttribute('stroke', '#475569');
  } else if (linear < 0) {
    el.vectorDot.setAttribute('fill', '#f97316');
    el.vectorLine.setAttribute('stroke', '#f59e0b');
  } else {
    el.vectorDot.setAttribute('fill', '#22d3ee');
    el.vectorLine.setAttribute('stroke', '#10b981');
  }

  el.statMode.textContent = settings.mode === 1 ? 'SPD' : 'DC %';
  el.statMax.textContent = `MAX ${settings.maxPower}%`;
  el.statCmd.textContent = `D${leftOut},${rightOut}`;
}

function syncDrive({ sendBle = true } = {}) {
  const { left, right } = computeMotorOutputs(rawLeft, rawRight, {
    deadzone: settings.deadzone,
    maxPower: settings.maxPower,
    invertLeft: settings.invertLeft,
    invertRight: settings.invertRight,
  });
  updateVisualizer(left, right);
  if (sendBle) {
    ble.setDrive(left, right);
  }
}

const leftSlider = new ThumbSlider(el.leftSlider, {
  springReturn: settings.springReturn,
  deadzone: settings.deadzone,
  onChange(value) {
    rawLeft = value;
    syncDrive();
  },
});

const rightSlider = new ThumbSlider(el.rightSlider, {
  springReturn: settings.springReturn,
  deadzone: settings.deadzone,
  onChange(value) {
    rawRight = value;
    syncDrive();
  },
});

const ble = new PybricksBleClient({
  onConnectionChange({ connected, transport, deviceName, capabilities }) {
    el.connectBtn.classList.toggle('is-connected', connected);
    el.connectBtnLabel.textContent = connected ? 'Disconnect' : 'Connect Hub';
    el.programBtn.disabled = !connected || transport !== 'pybricks';
    el.manualUploadBtn.disabled = !connected || transport !== 'pybricks';

    if (!connected) {
      stdoutStarted = false;
      setProgress(0, false);
      el.programBtn.textContent = 'Run Hub';
      setStatus('disconnected', 'Disconnected');
      el.uploadStatusLabel.textContent = 'Auto-compiled with @pybricks/mpy-cross-v6 when connecting.';
      leftSlider.reset({ emit: false });
      rightSlider.reset({ emit: false });
      rawLeft = 0;
      rawRight = 0;
      syncDrive({ sendBle: false });

      if (PybricksBleClient.isSupported()) {
        setHint('Demo Mode — connect a Pybricks Hub via Chrome or Bluefy to auto-upload & drive live.');
      } else {
        setHint('Web Bluetooth unavailable — use Android Chrome or iOS Bluefy for live hub control.', 'warn');
      }
      appendLog('Hub disconnected.');
      return;
    }

    const fmt = capabilities.supportsMultiMpy6 ? 'multi-mpy v6' : 'raw';
    setStatus('ready', `${deviceName}`);
    appendLog(`Connected to ${deviceName} (${transport}, maxWrite=${capabilities.maxWriteSize}, ${fmt}).`);
  },
  onStatus(status) {
    if (!ble.connected || ble.uploading) return;
    el.programBtn.textContent = status.programRunning ? 'Stop Hub' : 'Run Hub';

    if (status.lowBattery || status.batteryShutdown) {
      setStatus('low-battery', status.batteryShutdown ? 'Battery Critical' : 'Low Battery');
    } else if (status.programRunning) {
      setStatus('running', `${ble.deviceName} · Running`);
    } else {
      setStatus('ready', `${ble.deviceName} · Ready`);
    }
  },
  onStdout(text) {
    const cleaned = text.trim();
    if (!cleaned) return;
    appendLog(`HUB: ${cleaned}`);
    if (cleaned.includes('READY:CUBINION')) {
      stdoutStarted = true;
      setHint('Hub ready (Ports C & A). Move sliders to drive.', 'ok');
      ble.setMode(settings.mode);
    }
  },
  onError(error) {
    appendLog(`BLE error: ${error?.message || error}`);
  },
});

async function uploadProgramToHub() {
  if (!ble.connected || ble.transport !== 'pybricks') {
    return;
  }

  try {
    setStatus('busy', 'Compiling…');
    el.uploadStatusLabel.textContent = 'Loading hub/drive.py and compiling with @pybricks/mpy-cross-v6…';
    setProgress(8, true);
    appendLog('Compiling hub/drive.py to MicroPython ABI v6 bytecode…');

    hubSourceCode = await loadHubProgramSource('./hub/drive.py');
    el.hubCodeViewer.textContent = hubSourceCode;

    const { mpy, cached } = await compileHubProgram(hubSourceCode);
    appendLog(`Compiled ${mpy.byteLength} bytes (${cached ? 'cached' : 'fresh'}). Uploading…`);

    const result = await ble.uploadAndStartProgram(mpy, {
      onProgress({ phase, percent, sent, total }) {
        if (phase === 'stopping') {
          setStatus('busy', 'Stopping hub…');
          el.uploadStatusLabel.textContent = 'Stopping running hub program…';
          setProgress(12, true);
        } else if (phase === 'uploading') {
          const barPct = 15 + Math.round(percent * 0.78);
          setStatus('busy', `Uploading ${percent}%`);
          el.uploadStatusLabel.textContent = `Uploading program… ${sent}/${total} bytes (${percent}%)`;
          setProgress(barPct, true);
        } else if (phase === 'starting') {
          setStatus('busy', 'Starting…');
          el.uploadStatusLabel.textContent = 'Starting drive.py on hub…';
          setProgress(96, true);
        } else if (phase === 'done') {
          setProgress(100, false);
        }
      },
    });

    el.uploadStatusLabel.textContent = `Uploaded ${result.bytesSent} bytes and started drive.py on hub.`;
    setStatus('running', `${ble.deviceName} · Running`);
    setHint('drive.py uploaded & starting on Ports C & A…', 'ok');
    appendLog(`Upload complete (${result.bytesSent} bytes). Waiting for READY signal…`);
  } catch (error) {
    setProgress(0, false);
    const msg = error?.message || String(error);
    el.uploadStatusLabel.textContent = `Upload failed: ${msg}`;
    setStatus('ready', `${ble.deviceName} · Ready`);
    setHint('Auto-upload failed — open Setup → Hub Program to copy drive.py or retry.', 'warn');
    appendLog(`Upload failed: ${msg}`);
  }
}

async function handleConnectToggle() {
  if (ble.connected) {
    emergencyStop();
    await ble.disconnect();
    return;
  }

  if (!PybricksBleClient.isSupported()) {
    setStatus('error', 'No Web Bluetooth');
    setHint('Web Bluetooth unavailable — use Android Chrome or iOS Bluefy.', 'warn');
    appendLog('Web Bluetooth API is unavailable in this browser.');
    openModal('hub');
    return;
  }

  try {
    setStatus('connecting', 'Connecting…');
    el.connectBtn.disabled = true;
    const info = await ble.connect();
    if (info.transport === 'pybricks' && settings.autoUpload) {
      await uploadProgramToHub();
    } else if (info.transport === 'pybricks') {
      setHint('Connected — press Run Hub to start drive.py, or Setup → Upload & Run.', 'ok');
    } else {
      setHint('Connected via Nordic UART. Ensure drive.py is running on hub.', 'ok');
      ble.setMode(settings.mode);
    }
  } catch (error) {
    const msg = error?.message || String(error);
    if (/cancel/i.test(msg)) {
      setStatus('disconnected', 'Disconnected');
      appendLog('Connection canceled by user.');
    } else {
      setStatus('error', 'Connect failed');
      setHint(`Connection failed: ${msg}`, 'warn');
      appendLog(`Connection failed: ${msg}`);
    }
  } finally {
    el.connectBtn.disabled = false;
  }
}

function emergencyStop() {
  rawLeft = 0;
  rawRight = 0;
  leftSlider.reset({ emit: false });
  rightSlider.reset({ emit: false });
  updateVisualizer(0, 0);
  ble.sendEmergencyStop();
  if (ble.connected && stdoutStarted) {
    appendLog('E-STOP sent (S).');
  }
}

function applySettingsToUi() {
  el.optAutoUpload.checked = settings.autoUpload;
  el.optSpringReturn.checked = settings.springReturn;
  el.optInvertLeft.checked = settings.invertLeft;
  el.optInvertRight.checked = settings.invertRight;
  el.optMaxPower.value = String(settings.maxPower);
  el.optMaxPowerOut.textContent = `${settings.maxPower}%`;
  el.optDeadzone.value = String(settings.deadzone);
  el.optDeadzoneOut.textContent = `${settings.deadzone}%`;
  el.modeDcBtn.classList.toggle('is-active', settings.mode === 0);
  el.modeSpeedBtn.classList.toggle('is-active', settings.mode === 1);

  leftSlider.setSpringReturn(settings.springReturn);
  rightSlider.setSpringReturn(settings.springReturn);
  leftSlider.setDeadzone(settings.deadzone);
  rightSlider.setDeadzone(settings.deadzone);

  syncDrive({ sendBle: false });
}

function openModal(tab = 'drive') {
  el.settingsModal.hidden = false;
  switchTab(tab);
}

function closeModal() {
  el.settingsModal.hidden = true;
}

function switchTab(tab) {
  const showHub = tab === 'hub';
  el.tabDriveBtn.classList.toggle('is-active', !showHub);
  el.tabDriveBtn.setAttribute('aria-selected', String(!showHub));
  el.tabHubBtn.classList.toggle('is-active', showHub);
  el.tabHubBtn.setAttribute('aria-selected', String(showHub));
  el.tabDrivePanel.hidden = showHub;
  el.tabHubPanel.hidden = !showHub;
}

// Event bindings
el.connectBtn.addEventListener('click', handleConnectToggle);
el.programBtn.addEventListener('click', () => {
  if (!ble.connected || ble.transport !== 'pybricks') return;
  if (ble.hubStatus.programRunning) {
    emergencyStop();
    ble.stopUserProgram();
  } else {
    ble.startUserProgram();
    ble.setMode(settings.mode);
  }
});
el.estopBtn.addEventListener('click', emergencyStop);
el.settingsBtn.addEventListener('click', () => openModal('drive'));
el.closeModalBtn.addEventListener('click', closeModal);
el.settingsModal.addEventListener('click', (event) => {
  if (event.target === el.settingsModal) {
    closeModal();
  }
});
el.tabDriveBtn.addEventListener('click', () => switchTab('drive'));
el.tabHubBtn.addEventListener('click', () => switchTab('hub'));

el.optAutoUpload.addEventListener('change', () => {
  settings.autoUpload = el.optAutoUpload.checked;
  saveSettings(settings);
});
el.optSpringReturn.addEventListener('change', () => {
  settings.springReturn = el.optSpringReturn.checked;
  leftSlider.setSpringReturn(settings.springReturn);
  rightSlider.setSpringReturn(settings.springReturn);
  saveSettings(settings);
});
el.optInvertLeft.addEventListener('change', () => {
  settings.invertLeft = el.optInvertLeft.checked;
  saveSettings(settings);
  syncDrive();
});
el.optInvertRight.addEventListener('change', () => {
  settings.invertRight = el.optInvertRight.checked;
  saveSettings(settings);
  syncDrive();
});
el.optMaxPower.addEventListener('input', () => {
  settings.maxPower = Number(el.optMaxPower.value);
  el.optMaxPowerOut.textContent = `${settings.maxPower}%`;
  saveSettings(settings);
  syncDrive();
});
el.optDeadzone.addEventListener('input', () => {
  settings.deadzone = Number(el.optDeadzone.value);
  el.optDeadzoneOut.textContent = `${settings.deadzone}%`;
  leftSlider.setDeadzone(settings.deadzone);
  rightSlider.setDeadzone(settings.deadzone);
  saveSettings(settings);
  syncDrive();
});

function selectMode(mode) {
  settings.mode = mode === 1 ? 1 : 0;
  el.modeDcBtn.classList.toggle('is-active', settings.mode === 0);
  el.modeSpeedBtn.classList.toggle('is-active', settings.mode === 1);
  saveSettings(settings);
  syncDrive({ sendBle: false });
  ble.setMode(settings.mode);
}
el.modeDcBtn.addEventListener('click', () => selectMode(0));
el.modeSpeedBtn.addEventListener('click', () => selectMode(1));

el.manualUploadBtn.addEventListener('click', uploadProgramToHub);
el.copyCodeBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(hubSourceCode);
    const prev = el.copyCodeBtn.textContent;
    el.copyCodeBtn.textContent = 'Copied!';
    setTimeout(() => {
      el.copyCodeBtn.textContent = prev;
    }, 1500);
  } catch {
    appendLog('Clipboard copy blocked — select code manually.');
  }
});
el.downloadCodeBtn.addEventListener('click', () => {
  const blob = new Blob([hubSourceCode], { type: 'text/x-python;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'drive.py';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});
el.clearLogBtn.addEventListener('click', () => {
  logLines.length = 0;
  el.hubLog.textContent = '';
});

// Safety auto-stop on page background / blur / close
function handleSafetyStop() {
  if (rawLeft !== 0 || rawRight !== 0) {
    emergencyStop();
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) handleSafetyStop();
});
window.addEventListener('blur', handleSafetyStop);
window.addEventListener('pagehide', handleSafetyStop);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el.settingsModal.hidden) {
    closeModal();
  }
});

// Initial setup
el.hubCodeViewer.textContent = hubSourceCode;
loadHubProgramSource('./hub/drive.py').then((source) => {
  hubSourceCode = source;
  el.hubCodeViewer.textContent = source;
});
applySettingsToUi();

if (!PybricksBleClient.isSupported()) {
  setHint('Web Bluetooth unavailable — use Android Chrome or iOS Bluefy for live hub control.', 'warn');
}
