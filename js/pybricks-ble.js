import {
  EVENT,
  NUS_RX_UUID,
  NUS_SERVICE_UUID,
  NUS_TX_UUID,
  PYBRICKS_COMMAND_EVENT_UUID,
  PYBRICKS_HUB_CAPABILITIES_UUID,
  PYBRICKS_SERVICE_UUID,
  buildStartUserProgramPacket,
  buildStopUserProgramPacket,
  buildWriteStdinPacket,
  buildWriteUserProgramMetaPacket,
  buildWriteUserRamPacket,
  clampPower,
  encodeDriveCommand,
  encodeModeCommand,
  encodePingCommand,
  encodeStopCommand,
  packMultiMpy6,
  parseHubCapabilities,
  parseStatusReport,
} from './protocol.js';

const DEFAULT_MIN_INTERVAL_MS = 45;
const DEFAULT_HEARTBEAT_MS = 250;
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toDataView(value) {
  if (value instanceof DataView) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return new DataView(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new DataView(value);
  }
  return new DataView(new ArrayBuffer(0));
}

export class PybricksBleClient {
  constructor(options = {}) {
    this.bluetooth = options.bluetooth ?? (typeof navigator !== 'undefined' ? navigator.bluetooth : null);
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.stopWaitMs = options.stopWaitMs ?? 200;

    this.onStatus = options.onStatus ?? (() => {});
    this.onStdout = options.onStdout ?? (() => {});
    this.onConnectionChange = options.onConnectionChange ?? (() => {});
    this.onError = options.onError ?? (() => {});

    this.device = null;
    this.server = null;
    this.characteristic = null;
    this.notifyCharacteristic = null;
    this.transport = null; // 'pybricks' | 'nus' | null
    this.capabilities = {
      maxWriteSize: 20,
      flags: 0,
      maxUserProgramSize: 0,
      numOfSlots: 0,
      supportsMultiMpy6: false,
    };
    this.hubStatus = {
      rawFlags: 0,
      programRunning: false,
      lowBattery: false,
      batteryShutdown: false,
    };

    this._connected = false;
    this._uploading = false;
    this._inFlightPromise = null;
    this._writeQueue = [];
    this._desiredDrive = { left: 0, right: 0 };
    this._lastSentDrive = { left: 0, right: 0 };
    this._driveDirty = false;
    this._lastSendTime = 0;
    this._lastPingTime = 0;
    this._flushTimer = null;
    this._heartbeatTimer = null;

    this._handleDisconnected = this._handleDisconnected.bind(this);
    this._handleNotification = this._handleNotification.bind(this);
  }

  static isSupported(bluetoothObj) {
    const bt = bluetoothObj ?? (typeof navigator !== 'undefined' ? navigator.bluetooth : null);
    return Boolean(bt && typeof bt.requestDevice === 'function');
  }

  get connected() {
    return this._connected;
  }

  get uploading() {
    return this._uploading;
  }

  get deviceName() {
    return this.device?.name || 'Pybricks Hub';
  }

  async connect() {
    if (!PybricksBleClient.isSupported(this.bluetooth)) {
      throw new Error('Web Bluetooth is not supported in this browser.');
    }

    const device = await this.bluetooth.requestDevice({
      filters: [{ services: [PYBRICKS_SERVICE_UUID] }, { services: [NUS_SERVICE_UUID] }],
      optionalServices: [PYBRICKS_SERVICE_UUID, NUS_SERVICE_UUID],
    });

    this.device = device;
    device.addEventListener?.('gattserverdisconnected', this._handleDisconnected);

    const server = await device.gatt.connect();
    this.server = server;

    let connectedTransport = null;
    try {
      const pybricksService = await server.getPrimaryService(PYBRICKS_SERVICE_UUID);
      const commandChar = await pybricksService.getCharacteristic(PYBRICKS_COMMAND_EVENT_UUID);

      this.characteristic = commandChar;
      this.notifyCharacteristic = commandChar;
      this.transport = 'pybricks';
      connectedTransport = 'pybricks';

      try {
        const capChar = await pybricksService.getCharacteristic(PYBRICKS_HUB_CAPABILITIES_UUID);
        const capValue = await capChar.readValue();
        this.capabilities = parseHubCapabilities(toDataView(capValue));
      } catch {
        this.capabilities = {
          maxWriteSize: 20,
          flags: 0,
          maxUserProgramSize: 0,
          numOfSlots: 0,
          supportsMultiMpy6: false,
        };
      }

      if (typeof commandChar.startNotifications === 'function') {
        commandChar.addEventListener?.('characteristicvaluechanged', this._handleNotification);
        await commandChar.startNotifications();
      }
    } catch {
      const nusService = await server.getPrimaryService(NUS_SERVICE_UUID);
      const rxChar = await nusService.getCharacteristic(NUS_RX_UUID);
      this.characteristic = rxChar;
      this.transport = 'nus';
      connectedTransport = 'nus';

      try {
        const txChar = await nusService.getCharacteristic(NUS_TX_UUID);
        this.notifyCharacteristic = txChar;
        if (typeof txChar.startNotifications === 'function') {
          txChar.addEventListener?.('characteristicvaluechanged', this._handleNotification);
          await txChar.startNotifications();
        }
      } catch {
        this.notifyCharacteristic = null;
      }
    }

    this._connected = true;
    this._lastSentDrive = { left: 0, right: 0 };
    this._desiredDrive = { left: 0, right: 0 };
    this._driveDirty = false;
    this._lastSendTime = 0;
    this._lastPingTime = Date.now();
    this._startHeartbeat();

    this.onConnectionChange({
      connected: true,
      transport: connectedTransport,
      deviceName: this.deviceName,
      capabilities: this.capabilities,
    });

    return {
      transport: connectedTransport,
      deviceName: this.deviceName,
      capabilities: this.capabilities,
    };
  }

  async disconnect() {
    this._clearTimers();
    this._writeQueue = [];
    this._driveDirty = false;
    this._uploading = false;

    const notifyChar = this.notifyCharacteristic;
    if (notifyChar) {
      try {
        notifyChar.removeEventListener?.('characteristicvaluechanged', this._handleNotification);
        await notifyChar.stopNotifications?.();
      } catch {
        // Ignore teardown errors when disconnecting.
      }
    }

    const device = this.device;
    if (device) {
      try {
        device.removeEventListener?.('gattserverdisconnected', this._handleDisconnected);
        if (device.gatt?.connected) {
          device.gatt.disconnect();
        }
      } catch {
        // Ignore teardown errors when disconnecting.
      }
    }

    const wasConnected = this._connected;
    this._resetState();
    if (wasConnected) {
      this.onConnectionChange({
        connected: false,
        transport: null,
        deviceName: null,
        capabilities: this.capabilities,
      });
    }
  }

  async uploadAndStartProgram(mpyBytes, { onProgress = () => {} } = {}) {
    if (!this._connected || !this.characteristic) {
      throw new Error('Connect to a Pybricks hub before uploading.');
    }
    if (this.transport !== 'pybricks') {
      throw new Error('Automatic program upload requires the Pybricks BLE service.');
    }
    if (this._uploading) {
      throw new Error('An upload is already in progress.');
    }

    this._uploading = true;
    this._clearFlushTimer();
    this._writeQueue = [];
    this._driveDirty = false;
    this._desiredDrive = { left: 0, right: 0 };

    try {
      // Wait for any in-flight write to complete before taking exclusive control.
      if (this._inFlightPromise) {
        try {
          await this._inFlightPromise;
        } catch {
          // Proceed even if prior drive write errored.
        }
      }

      const rawBytes = mpyBytes instanceof Uint8Array ? mpyBytes : new Uint8Array(mpyBytes);
      const payload = this.capabilities.supportsMultiMpy6
        ? packMultiMpy6(rawBytes, '__main__')
        : rawBytes;

      if (
        this.capabilities.maxUserProgramSize > 0 &&
        payload.byteLength > this.capabilities.maxUserProgramSize
      ) {
        throw new Error(
          `Program is ${payload.byteLength} bytes, exceeding hub limit of ${this.capabilities.maxUserProgramSize} bytes.`,
        );
      }

      if (this.hubStatus.programRunning) {
        onProgress({ phase: 'stopping', sent: 0, total: payload.byteLength, percent: 0 });
        await this._writeRaw(buildStopUserProgramPacket());
        if (this.stopWaitMs > 0) {
          const deadline = Date.now() + this.stopWaitMs;
          while (this.hubStatus.programRunning && Date.now() < deadline) {
            await sleep(20);
          }
        }
      }

      // 1. Clear metadata to prevent running stale/partial RAM data.
      onProgress({ phase: 'uploading', sent: 0, total: payload.byteLength, percent: 0 });
      await this._writeRaw(buildWriteUserProgramMetaPacket(0));

      // 2. Stream program chunks into hub RAM respecting maxWriteSize - 5.
      const chunkSize = Math.max(1, (this.capabilities.maxWriteSize || 20) - 5);
      for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
        const chunk = payload.subarray(offset, offset + chunkSize);
        await this._writeRaw(buildWriteUserRamPacket(offset, chunk));
        const sent = Math.min(offset + chunk.byteLength, payload.byteLength);
        const percent = Math.round((sent / payload.byteLength) * 100);
        onProgress({ phase: 'uploading', sent, total: payload.byteLength, percent });
      }

      // 3. Commit final program length metadata.
      await this._writeRaw(buildWriteUserProgramMetaPacket(payload.byteLength));

      // 4. Start the uploaded user program.
      onProgress({ phase: 'starting', sent: payload.byteLength, total: payload.byteLength, percent: 100 });
      await this._writeRaw(buildStartUserProgramPacket());

      this._lastSentDrive = { left: 0, right: 0 };
      this._desiredDrive = { left: 0, right: 0 };
      this._lastSendTime = Date.now();
      this._lastPingTime = Date.now();

      onProgress({ phase: 'done', sent: payload.byteLength, total: payload.byteLength, percent: 100 });
      return { bytesSent: payload.byteLength, chunkSize };
    } finally {
      this._desiredDrive = { left: 0, right: 0 };
      this._driveDirty = false;
      this._uploading = false;
      this._flush();
    }
  }

  startUserProgram(slot = undefined) {
    if (!this._connected || this.transport !== 'pybricks') return;
    this._enqueueControl(buildStartUserProgramPacket(slot), true);
  }

  stopUserProgram() {
    if (!this._connected || this.transport !== 'pybricks') return;
    this._desiredDrive = { left: 0, right: 0 };
    this._driveDirty = false;
    this._enqueueControl(buildStopUserProgramPacket(), true);
  }

  setDrive(left, right) {
    const l = clampPower(left);
    const r = clampPower(right);
    this._desiredDrive = { left: l, right: r };
    this._driveDirty = true;

    if (!this._connected || this._uploading) {
      return;
    }

    const isZeroStop =
      l === 0 && r === 0 && (this._lastSentDrive.left !== 0 || this._lastSentDrive.right !== 0);
    this._flush(isZeroStop);
  }

  sendEmergencyStop() {
    this._desiredDrive = { left: 0, right: 0 };
    this._driveDirty = false;
    this._lastSentDrive = { left: 0, right: 0 };

    if (!this._connected || this._uploading) {
      return;
    }

    // Drop any queued stale drive/mode commands so stop goes out immediately.
    this._writeQueue = this._writeQueue.filter((item) => item.priority === 'control');
    const packet = this._wrapStdin(encodeStopCommand());
    this._writeQueue.unshift({ packet, priority: 'stop' });
    this._flush(true);
  }

  setMode(mode) {
    if (!this._connected) return;
    const packet = this._wrapStdin(encodeModeCommand(mode));
    this._enqueueControl(packet, false);
  }

  _wrapStdin(asciiCommand) {
    if (this.transport === 'pybricks') {
      return buildWriteStdinPacket(asciiCommand);
    }
    return textEncoder.encode(asciiCommand);
  }

  _enqueueControl(packet, highPriority = false) {
    const entry = { packet, priority: 'control' };
    if (highPriority) {
      this._writeQueue.unshift(entry);
    } else {
      this._writeQueue.push(entry);
    }
    this._flush(true);
  }

  _startHeartbeat() {
    this._clearHeartbeatTimer();
    if (!this.heartbeatMs || this.heartbeatMs <= 0) {
      return;
    }
    this._heartbeatTimer = setInterval(() => {
      if (!this._connected || this._uploading || this._inFlightPromise) {
        return;
      }
      const now = Date.now();
      if (now - this._lastSendTime < this.heartbeatMs) {
        return;
      }
      if (this._desiredDrive.left !== 0 || this._desiredDrive.right !== 0) {
        this._driveDirty = true;
        this._flush(true);
      } else if (
        (this.transport === 'nus' || this.hubStatus.programRunning) &&
        now - this._lastPingTime >= this.heartbeatMs
      ) {
        this._lastPingTime = now;
        this._writeQueue.push({
          packet: this._wrapStdin(encodePingCommand()),
          priority: 'ping',
        });
        this._flush(true);
      }
    }, Math.max(50, Math.floor(this.heartbeatMs / 2)));
    this._heartbeatTimer.unref?.();
  }

  _clearFlushTimer() {
    if (this._flushTimer !== null) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
  }

  _clearHeartbeatTimer() {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _clearTimers() {
    this._clearFlushTimer();
    this._clearHeartbeatTimer();
  }

  _flush(immediate = false) {
    if (!this._connected || !this.characteristic || this._uploading || this._inFlightPromise) {
      return;
    }

    let nextPacket = null;
    let sentDrive = null;

    if (this._writeQueue.length > 0) {
      nextPacket = this._writeQueue.shift().packet;
    } else if (this._driveDirty) {
      const now = Date.now();
      const isZeroStop =
        this._desiredDrive.left === 0 &&
        this._desiredDrive.right === 0 &&
        (this._lastSentDrive.left !== 0 || this._lastSentDrive.right !== 0);
      const waitMs = immediate || isZeroStop ? 0 : this.minIntervalMs - (now - this._lastSendTime);

      if (waitMs > 0) {
        if (this._flushTimer === null) {
          this._flushTimer = setTimeout(() => {
            this._flushTimer = null;
            this._flush();
          }, waitMs);
        }
        return;
      }

      sentDrive = { left: this._desiredDrive.left, right: this._desiredDrive.right };
      this._driveDirty = false;
      nextPacket = this._wrapStdin(encodeDriveCommand(sentDrive.left, sentDrive.right));
    }

    if (!nextPacket) {
      return;
    }

    this._lastSendTime = Date.now();
    this._lastPingTime = this._lastSendTime;
    if (sentDrive) {
      this._lastSentDrive = sentDrive;
    }

    const writePromise = this._writeRaw(nextPacket);
    this._inFlightPromise = writePromise;

    writePromise
      .catch((error) => {
        this.onError(error);
      })
      .finally(() => {
        if (this._inFlightPromise === writePromise) {
          this._inFlightPromise = null;
        }
        if (this._connected && !this._uploading) {
          this._flush();
        }
      });
  }

  async _writeRaw(packet) {
    const char = this.characteristic;
    if (!char) {
      throw new Error('BLE characteristic is not available.');
    }

    if (this.transport === 'pybricks' && typeof char.writeValueWithResponse === 'function') {
      return char.writeValueWithResponse(packet);
    }
    if (typeof char.writeValueWithResponse === 'function') {
      return char.writeValueWithResponse(packet);
    }
    if (typeof char.writeValueWithoutResponse === 'function') {
      return char.writeValueWithoutResponse(packet);
    }
    if (typeof char.writeValue === 'function') {
      return char.writeValue(packet);
    }
    throw new Error('BLE characteristic does not support write operations.');
  }

  _handleNotification(event) {
    const view = toDataView(event?.target?.value);
    if (view.byteLength === 0) {
      return;
    }

    if (this.transport === 'nus') {
      const text = textDecoder.decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      if (text) {
        this.onStdout(text);
      }
      return;
    }

    const eventType = view.getUint8(0);
    if (eventType === EVENT.STATUS_REPORT) {
      this.hubStatus = parseStatusReport(view);
      this.onStatus(this.hubStatus);
    } else if (eventType === EVENT.WRITE_STDOUT && view.byteLength > 1) {
      const payload = new Uint8Array(view.buffer, view.byteOffset + 1, view.byteLength - 1);
      const text = textDecoder.decode(payload);
      if (text) {
        this.onStdout(text);
      }
    }
  }

  _handleDisconnected() {
    this._clearTimers();
    this._resetState();
    this.onConnectionChange({
      connected: false,
      transport: null,
      deviceName: null,
      capabilities: this.capabilities,
    });
  }

  _resetState() {
    this.device = null;
    this.server = null;
    this.characteristic = null;
    this.notifyCharacteristic = null;
    this.transport = null;
    this._connected = false;
    this._uploading = false;
    this._inFlightPromise = null;
    this._writeQueue = [];
    this._driveDirty = false;
    this._desiredDrive = { left: 0, right: 0 };
    this._lastSentDrive = { left: 0, right: 0 };
    this.hubStatus = {
      rawFlags: 0,
      programRunning: false,
      lowBattery: false,
      batteryShutdown: false,
    };
  }
}
