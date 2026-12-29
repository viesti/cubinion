import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { HUB_PROGRAM_SOURCE, compileHubProgram } from '../js/hub-program.js';
import {
  CAPABILITY_FLAG,
  CMD,
  STATUS_FLAG,
  applyDeadzone,
  buildStartUserProgramPacket,
  buildStopUserProgramPacket,
  buildWriteStdinPacket,
  buildWriteUserProgramMetaPacket,
  buildWriteUserRamPacket,
  clampPower,
  computeDiffVector,
  computeMotorOutputs,
  encodeDriveCommand,
  encodeModeCommand,
  encodePingCommand,
  encodeStopCommand,
  packMultiMpy6,
  parseHubCapabilities,
  parseStatusReport,
} from '../js/protocol.js';
import { PybricksBleClient } from '../js/pybricks-ble.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

test('HUB_PROGRAM_SOURCE matches hub/drive.py verbatim', () => {
  const fileSource = fs.readFileSync(path.join(ROOT_DIR, 'hub', 'drive.py'), 'utf8');
  assert.equal(HUB_PROGRAM_SOURCE, fileSource);
});

test('clampPower and applyDeadzone handle edge cases cleanly', () => {
  assert.equal(clampPower(150), 100);
  assert.equal(clampPower(-180), -100);
  assert.equal(clampPower(-0), 0);
  assert.equal(clampPower(NaN), 0);
  assert.equal(clampPower(42.6), 43);

  assert.equal(applyDeadzone(0, 6), 0);
  assert.equal(applyDeadzone(5, 6), 0);
  assert.equal(applyDeadzone(-5, 6), 0);
  assert.equal(applyDeadzone(6, 6), 1);
  assert.equal(applyDeadzone(-6, 6), -1);
  assert.equal(applyDeadzone(100, 6), 100);
  assert.equal(applyDeadzone(-100, 6), -100);
  assert.equal(applyDeadzone(50, 0), 50);
});

test('computeMotorOutputs applies deadzone, maxPower scaling, and inversion', () => {
  const out = computeMotorOutputs(100, -100, {
    deadzone: 6,
    maxPower: 60,
    invertLeft: false,
    invertRight: true,
  });
  assert.deepEqual(out, { left: 60, right: 60 });

  const dead = computeMotorOutputs(3, -4, { deadzone: 6, maxPower: 100 });
  assert.deepEqual(dead, { left: 0, right: 0 });
});

test('computeDiffVector returns linear and angular components', () => {
  assert.deepEqual(computeDiffVector(80, 80), { linear: 80, angular: 0 });
  assert.deepEqual(computeDiffVector(100, -100), { linear: 0, angular: 100 });
  assert.deepEqual(computeDiffVector(-60, 20), { linear: -20, angular: -40 });
});

test('ASCII command encoders emit safe printable ASCII without 0x03', () => {
  const cmds = [
    encodeDriveCommand(-100, -100),
    encodeDriveCommand(150, -250),
    encodeStopCommand(),
    encodeModeCommand(0),
    encodeModeCommand(1),
    encodePingCommand(),
  ];

  assert.equal(cmds[0], 'D-100,-100\n');
  assert.equal(cmds[1], 'D100,-100\n');
  assert.equal(cmds[2], 'S\n');
  assert.equal(cmds[3], 'M0\n');
  assert.equal(cmds[4], 'M1\n');
  assert.equal(cmds[5], 'P\n');

  for (const cmd of cmds) {
    const packet = buildWriteStdinPacket(cmd);
    assert.equal(packet[0], CMD.WRITE_STDIN);
    assert.ok(packet.byteLength <= 20, `packet too large: ${packet.byteLength}`);
    assert.ok(!packet.includes(0x03), `packet contains 0x03: ${cmd}`);
  }
});

test('Pybricks binary command builders match protocol spec', () => {
  assert.deepEqual(Array.from(buildStopUserProgramPacket()), [CMD.STOP_USER_PROGRAM]);
  assert.deepEqual(Array.from(buildStartUserProgramPacket()), [CMD.START_USER_PROGRAM]);
  assert.deepEqual(Array.from(buildStartUserProgramPacket(2)), [CMD.START_USER_PROGRAM, 2]);

  const meta = buildWriteUserProgramMetaPacket(0x12345678);
  assert.equal(meta.byteLength, 5);
  assert.equal(meta[0], CMD.WRITE_USER_PROGRAM_META);
  assert.equal(new DataView(meta.buffer).getUint32(1, true), 0x12345678);

  const ram = buildWriteUserRamPacket(0x20, new Uint8Array([0xaa, 0xbb, 0xcc]));
  assert.equal(ram.byteLength, 8);
  assert.equal(ram[0], CMD.WRITE_USER_RAM);
  assert.equal(new DataView(ram.buffer).getUint32(1, true), 0x20);
  assert.deepEqual(Array.from(ram.subarray(5)), [0xaa, 0xbb, 0xcc]);
});

test('parseHubCapabilities decodes 10-byte and 11-byte payloads', () => {
  const buf11 = new ArrayBuffer(11);
  const view11 = new DataView(buf11);
  view11.setUint16(0, 128, true);
  view11.setUint32(2, CAPABILITY_FLAG.HAS_REPL | CAPABILITY_FLAG.USER_PROG_FORMAT_MULTI_MPY_V6, true);
  view11.setUint32(6, 32768, true);
  view11.setUint8(10, 5);

  const caps11 = parseHubCapabilities(view11);
  assert.equal(caps11.maxWriteSize, 128);
  assert.equal(caps11.maxUserProgramSize, 32768);
  assert.equal(caps11.numOfSlots, 5);
  assert.equal(caps11.supportsMultiMpy6, true);

  const buf10 = new ArrayBuffer(10);
  const view10 = new DataView(buf10);
  view10.setUint16(0, 12, true); // clamped to 20
  view10.setUint32(2, CAPABILITY_FLAG.USER_PROG_FORMAT_MULTI_MPY_V6_1_NATIVE, true);
  view10.setUint32(6, 16384, true);

  const caps10 = parseHubCapabilities(view10);
  assert.equal(caps10.maxWriteSize, 20);
  assert.equal(caps10.maxUserProgramSize, 16384);
  assert.equal(caps10.numOfSlots, 0);
  assert.equal(caps10.supportsMultiMpy6, true);
});

test('parseStatusReport decodes bit flags at offset 1', () => {
  const buf = new ArrayBuffer(5);
  const view = new DataView(buf);
  view.setUint8(0, 0x00);
  view.setUint32(
    1,
    STATUS_FLAG.BATTERY_LOW_WARNING | STATUS_FLAG.USER_PROGRAM_RUNNING,
    true,
  );

  const status = parseStatusReport(view);
  assert.equal(status.programRunning, true);
  assert.equal(status.lowBattery, true);
  assert.equal(status.batteryShutdown, false);
});

test('packMultiMpy6 emits [uint32_le len][__main__\\0][mpy bytes] with no padding', () => {
  const mpy = new Uint8Array([0x4d, 0x06, 0x00, 0x1f, 0x01, 0x02]);
  const packed = packMultiMpy6(mpy, '__main__');
  const expectedName = textEncoder.encode('__main__');

  assert.equal(packed.byteLength, 4 + expectedName.byteLength + 1 + mpy.byteLength);
  assert.equal(new DataView(packed.buffer).getUint32(0, true), mpy.byteLength);
  assert.equal(textDecoder.decode(packed.subarray(4, 4 + expectedName.byteLength)), '__main__');
  assert.equal(packed[4 + expectedName.byteLength], 0x00);
  assert.deepEqual(Array.from(packed.subarray(4 + expectedName.byteLength + 1)), Array.from(mpy));
});

test('compileHubProgram handles success and non-zero compiler errors', async () => {
  const fakeMpy = new Uint8Array([0x4d, 0x06, 0x00, 0x1f]);
  const okResult = await compileHubProgram('print(1)\n', {
    wasmUrl: 'https://example.invalid/mpy-cross-v6.wasm',
    compileFn: async (name, source, opts, wasmUrl) => {
      assert.equal(name, 'main.py');
      assert.equal(source, 'print(1)\n');
      assert.equal(opts, undefined);
      assert.equal(wasmUrl, 'https://example.invalid/mpy-cross-v6.wasm');
      return { status: 0, mpy: fakeMpy, out: [], err: [] };
    },
  });
  assert.equal(okResult.cached, false);
  assert.deepEqual(Array.from(okResult.mpy), Array.from(fakeMpy));

  await assert.rejects(
    () =>
      compileHubProgram('def broken(:\n', {
        compileFn: async () => ({ status: 1, mpy: undefined, out: [], err: ['SyntaxError'] }),
      }),
    /SyntaxError/,
  );
});

test('PybricksBleClient coalesces rapid setDrive writes with single-flight locking', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;
  const writes = [];
  const pendingResolvers = [];

  const mockChar = {
    writeValueWithResponse(packet) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      writes.push(new Uint8Array(packet));
      return new Promise((resolve) => {
        pendingResolvers.push(() => {
          inFlight -= 1;
          resolve();
        });
      });
    },
  };

  const client = new PybricksBleClient({ minIntervalMs: 0, heartbeatMs: 0 });
  client.characteristic = mockChar;
  client.transport = 'pybricks';
  client._connected = true;

  client.setDrive(10, 10);
  client.setDrive(20, 20);
  client.setDrive(30, 30);
  client.setDrive(90, 90);

  assert.equal(writes.length, 1);
  assert.equal(maxConcurrent, 1);
  assert.equal(textDecoder.decode(writes[0].subarray(1)), 'D10,10\n');

  pendingResolvers.shift()();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(writes.length, 2);
  assert.equal(maxConcurrent, 1);
  assert.equal(textDecoder.decode(writes[1].subarray(1)), 'D90,90\n');

  pendingResolvers.shift()();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(inFlight, 0);
});

test('PybricksBleClient.uploadAndStartProgram executes exact BLE sequence without interleaving drive writes', async () => {
  const packets = [];
  const progressEvents = [];
  let clientRef = null;

  const mockChar = {
    async writeValueWithResponse(packet) {
      const copy = new Uint8Array(packet);
      packets.push(copy);
      // Simulate hub clearing programRunning after STOP_USER_PROGRAM
      if (copy[0] === CMD.STOP_USER_PROGRAM && clientRef) {
        clientRef.hubStatus.programRunning = false;
      }
      // Attempt a drive write mid-upload; must not interleave.
      if (copy[0] === CMD.WRITE_USER_RAM && clientRef) {
        clientRef.setDrive(50, 50);
      }
    },
  };

  const client = new PybricksBleClient({ minIntervalMs: 0, heartbeatMs: 0, stopWaitMs: 100 });
  clientRef = client;
  client.characteristic = mockChar;
  client.transport = 'pybricks';
  client._connected = true;
  client.hubStatus.programRunning = true;
  client.capabilities = {
    maxWriteSize: 20, // chunk size = 15
    flags: CAPABILITY_FLAG.USER_PROG_FORMAT_MULTI_MPY_V6,
    maxUserProgramSize: 1024,
    numOfSlots: 5,
    supportsMultiMpy6: true,
  };

  const fakeMpy = new Uint8Array(25);
  fakeMpy.fill(0x5a);
  const expectedPacked = packMultiMpy6(fakeMpy, '__main__');

  await client.uploadAndStartProgram(fakeMpy, {
    onProgress: (evt) => progressEvents.push(evt),
  });

  // 1: STOP_USER_PROGRAM
  assert.equal(packets[0][0], CMD.STOP_USER_PROGRAM);
  // 2: WRITE_USER_PROGRAM_META(0)
  assert.equal(packets[1][0], CMD.WRITE_USER_PROGRAM_META);
  assert.equal(new DataView(packets[1].buffer).getUint32(1, true), 0);

  // 3..N-2: chunked WRITE_USER_RAM packets
  const ramPackets = packets.slice(2, -2);
  assert.ok(ramPackets.length >= 2);
  const reconstructed = [];
  let expectedOffset = 0;
  for (const pkt of ramPackets) {
    assert.equal(pkt[0], CMD.WRITE_USER_RAM);
    const offset = new DataView(pkt.buffer).getUint32(1, true);
    assert.equal(offset, expectedOffset);
    const chunk = pkt.subarray(5);
    assert.ok(chunk.byteLength <= 15);
    reconstructed.push(...chunk);
    expectedOffset += chunk.byteLength;
  }
  assert.deepEqual(reconstructed, Array.from(expectedPacked));

  // N-1: WRITE_USER_PROGRAM_META(totalSize)
  const commitMeta = packets[packets.length - 2];
  assert.equal(commitMeta[0], CMD.WRITE_USER_PROGRAM_META);
  assert.equal(new DataView(commitMeta.buffer).getUint32(1, true), expectedPacked.byteLength);

  // N: START_USER_PROGRAM
  assert.deepEqual(Array.from(packets[packets.length - 1]), [CMD.START_USER_PROGRAM]);

  // Progress sequence includes stopping, uploading (100%), starting, done
  assert.ok(progressEvents.some((e) => e.phase === 'stopping'));
  assert.ok(progressEvents.some((e) => e.phase === 'uploading' && e.percent === 100));
  assert.ok(progressEvents.some((e) => e.phase === 'starting'));
  assert.equal(progressEvents[progressEvents.length - 1].phase, 'done');
});
