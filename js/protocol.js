// Pybricks BLE protocol helpers, multi-mpy v6 packaging, and differential-drive math.

export const PYBRICKS_SERVICE_UUID = 'c5f50001-8280-46da-89f4-6d8051e4aeef';
export const PYBRICKS_COMMAND_EVENT_UUID = 'c5f50002-8280-46da-89f4-6d8051e4aeef';
export const PYBRICKS_HUB_CAPABILITIES_UUID = 'c5f50003-8280-46da-89f4-6d8051e4aeef';

export const NUS_SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_RX_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_TX_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

export const CMD = Object.freeze({
  STOP_USER_PROGRAM: 0x00,
  START_USER_PROGRAM: 0x01,
  WRITE_USER_PROGRAM_META: 0x03,
  WRITE_USER_RAM: 0x04,
  WRITE_STDIN: 0x06,
});

export const EVENT = Object.freeze({
  STATUS_REPORT: 0x00,
  WRITE_STDOUT: 0x01,
});

export const STATUS_FLAG = Object.freeze({
  BATTERY_LOW_WARNING: 1 << 0,
  BATTERY_LOW_SHUTDOWN: 1 << 1,
  USER_PROGRAM_RUNNING: 1 << 6,
});

export const CAPABILITY_FLAG = Object.freeze({
  HAS_REPL: 1 << 0,
  USER_PROG_FORMAT_MULTI_MPY_V6: 1 << 1,
  USER_PROG_FORMAT_MULTI_MPY_V6_1_NATIVE: 1 << 2,
});

const textEncoder = new TextEncoder();

export function clampPower(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return 0;
  }
  const rounded = Math.round(num);
  if (rounded > 100) return 100;
  if (rounded < -100) return -100;
  return rounded === 0 ? 0 : rounded;
}

export function applyDeadzone(value, deadzone = 6) {
  const clamped = clampPower(value);
  const dz = Math.max(0, Math.min(50, Number(deadzone) || 0));
  const abs = Math.abs(clamped);

  if (abs === 0 || abs < dz) {
    return 0;
  }
  if (dz === 0) {
    return clamped;
  }

  const normalized = (abs - dz) / (100 - dz);
  const scaled = Math.max(1, Math.min(100, Math.round(1 + normalized * 99)));
  return clamped < 0 ? -scaled : scaled;
}

export function computeMotorOutputs(
  leftRaw,
  rightRaw,
  { deadzone = 6, maxPower = 100, invertLeft = false, invertRight = false } = {},
) {
  const maxPct = Math.max(1, Math.min(100, Number(maxPower) || 100)) / 100;

  let left = applyDeadzone(leftRaw, deadzone);
  let right = applyDeadzone(rightRaw, deadzone);

  if (left !== 0) {
    left = clampPower(left * maxPct);
  }
  if (right !== 0) {
    right = clampPower(right * maxPct);
  }

  if (invertLeft && left !== 0) {
    left = -left;
  }
  if (invertRight && right !== 0) {
    right = -right;
  }

  return {
    left: left === 0 ? 0 : left,
    right: right === 0 ? 0 : right,
  };
}

export function computeDiffVector(left, right) {
  const l = clampPower(left);
  const r = clampPower(right);
  return {
    linear: (l + r) / 2,
    angular: (l - r) / 2,
  };
}

export function encodeDriveCommand(left, right) {
  const l = clampPower(left);
  const r = clampPower(right);
  return `D${l},${r}\n`;
}

export function encodeStopCommand() {
  return 'S\n';
}

export function encodeModeCommand(mode) {
  return Number(mode) === 1 ? 'M1\n' : 'M0\n';
}

export function encodePingCommand() {
  return 'P\n';
}

export function parseHubCapabilities(dataView) {
  if (!(dataView instanceof DataView) || dataView.byteLength < 10) {
    return {
      maxWriteSize: 20,
      flags: 0,
      maxUserProgramSize: 0,
      numOfSlots: 0,
      supportsMultiMpy6: false,
    };
  }

  const rawMaxWriteSize = dataView.getUint16(0, true);
  const flags = dataView.getUint32(2, true);
  const maxUserProgramSize = dataView.getUint32(6, true);
  const numOfSlots = dataView.byteLength >= 11 ? dataView.getUint8(10) : 0;

  return {
    maxWriteSize: Math.max(20, rawMaxWriteSize),
    flags,
    maxUserProgramSize,
    numOfSlots,
    supportsMultiMpy6:
      (flags &
        (CAPABILITY_FLAG.USER_PROG_FORMAT_MULTI_MPY_V6 |
          CAPABILITY_FLAG.USER_PROG_FORMAT_MULTI_MPY_V6_1_NATIVE)) !==
      0,
  };
}

export function packMultiMpy6(mpyBytes, moduleName = '__main__') {
  const body = mpyBytes instanceof Uint8Array ? mpyBytes : new Uint8Array(mpyBytes);
  const nameBytes = textEncoder.encode(moduleName);
  const totalLength = 4 + nameBytes.byteLength + 1 + body.byteLength;

  const packed = new Uint8Array(totalLength);
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  view.setUint32(0, body.byteLength, true);
  packed.set(nameBytes, 4);
  packed[4 + nameBytes.byteLength] = 0x00;
  packed.set(body, 4 + nameBytes.byteLength + 1);
  return packed;
}

export function buildStopUserProgramPacket() {
  return new Uint8Array([CMD.STOP_USER_PROGRAM]);
}

export function buildStartUserProgramPacket(slot = undefined) {
  if (slot === undefined || slot === null) {
    return new Uint8Array([CMD.START_USER_PROGRAM]);
  }
  return new Uint8Array([CMD.START_USER_PROGRAM, slot & 0xff]);
}

export function buildWriteUserProgramMetaPacket(size) {
  const packet = new Uint8Array(5);
  const view = new DataView(packet.buffer);
  view.setUint8(0, CMD.WRITE_USER_PROGRAM_META);
  view.setUint32(1, size >>> 0, true);
  return packet;
}

export function buildWriteUserRamPacket(offset, chunk) {
  const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
  const packet = new Uint8Array(5 + data.byteLength);
  const view = new DataView(packet.buffer);
  view.setUint8(0, CMD.WRITE_USER_RAM);
  view.setUint32(1, offset >>> 0, true);
  packet.set(data, 5);
  return packet;
}

export function buildWriteStdinPacket(text) {
  const encoded = text instanceof Uint8Array ? text : textEncoder.encode(String(text));
  const packet = new Uint8Array(1 + encoded.byteLength);
  packet[0] = CMD.WRITE_STDIN;
  packet.set(encoded, 1);
  return packet;
}

export function parseStatusReport(dataView) {
  if (!(dataView instanceof DataView) || dataView.byteLength < 5) {
    return {
      rawFlags: 0,
      programRunning: false,
      lowBattery: false,
      batteryShutdown: false,
    };
  }

  const rawFlags = dataView.getUint32(1, true);
  return {
    rawFlags,
    programRunning: (rawFlags & STATUS_FLAG.USER_PROGRAM_RUNNING) !== 0,
    lowBattery: (rawFlags & STATUS_FLAG.BATTERY_LOW_WARNING) !== 0,
    batteryShutdown: (rawFlags & STATUS_FLAG.BATTERY_LOW_SHUTDOWN) !== 0,
  };
}
