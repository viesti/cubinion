// Embedded Pybricks Robot Inventor Hub script and in-browser @pybricks/mpy-cross-v6 compiler.

export const MPY_CROSS_CDN_SOURCES = Object.freeze([
  {
    moduleUrl: 'https://esm.sh/@pybricks/mpy-cross-v6@2.0.0',
    wasmUrl: 'https://esm.sh/@pybricks/mpy-cross-v6@2.0.0/build/mpy-cross-v6.wasm',
  },
  {
    moduleUrl: 'https://cdn.jsdelivr.net/npm/@pybricks/mpy-cross-v6@2.0.0/+esm',
    wasmUrl: 'https://cdn.jsdelivr.net/npm/@pybricks/mpy-cross-v6@2.0.0/build/mpy-cross-v6.wasm',
  },
]);

export const HUB_PROGRAM_SOURCE = `from pybricks.hubs import InventorHub
from pybricks.pupdevices import Motor
from pybricks.parameters import Color, Direction, Port
from pybricks.tools import StopWatch, wait
from uselect import POLLIN, poll
from usys import stdin

try:
    from pybricks.tools import read_input_byte
except ImportError:
    read_input_byte = None

MAX_SPEED = 900
WATCHDOG_MS = 800
LOOP_WAIT_MS = 15
MAX_BYTES_PER_TICK = 64
MAX_LINE_LEN = 64
MODE_DC = 0
MODE_SPEED = 1


def clamp_power(value):
    if value > 100:
        return 100
    if value < -100:
        return -100
    return int(value)


def parse_command(line_bytes):
    if not line_bytes:
        return None
    try:
        text = str(line_bytes, "utf-8").strip()
    except Exception:
        return None

    if not text:
        return None

    head = text[0]
    if head == "S" and len(text) == 1:
        return ("stop",)
    if head == "P" and len(text) == 1:
        return ("ping",)
    if head == "M" and len(text) == 2:
        if text[1] == "0":
            return ("mode", MODE_DC)
        if text[1] == "1":
            return ("mode", MODE_SPEED)
        return None
    if head == "D":
        parts = text[1:].split(",")
        if len(parts) != 2:
            return None
        try:
            left_val = clamp_power(int(parts[0]))
            right_val = clamp_power(int(parts[1]))
        except ValueError:
            return None
        return ("drive", left_val, right_val)

    return None


def make_byte_reader():
    if read_input_byte is not None:
        return read_input_byte

    poller = poll()
    poller.register(stdin, POLLIN)

    def _poll_read_byte():
        events = poller.poll(0)
        if not events:
            return None
        readable = False
        for item in events:
            if item[1] & POLLIN:
                readable = True
                break
        if not readable:
            return None
        ch = stdin.buffer.read(1)
        if not ch:
            return None
        return ch[0]

    return _poll_read_byte


def read_lines_nonblocking(line_buf, read_byte_fn, max_bytes=MAX_BYTES_PER_TICK):
    lines = []
    bytes_read = 0
    while bytes_read < max_bytes:
        byte = read_byte_fn()
        if byte is None:
            break
        bytes_read += 1
        if byte == 10:  # '\\n'
            if line_buf:
                lines.append(bytes(line_buf))
                line_buf = bytearray()
        elif byte != 13:  # ignore '\\r'
            if len(line_buf) < MAX_LINE_LEN:
                line_buf.append(byte)
            else:
                line_buf = bytearray()
    return (lines, line_buf)


def _apply_one(motor, value, mode):
    if value == 0:
        motor.brake()
    elif mode == MODE_SPEED:
        motor.run(int(value * MAX_SPEED / 100))
    else:
        motor.dc(value)


def apply_motors(left_motor, right_motor, left_val, right_val, mode):
    _apply_one(left_motor, left_val, mode)
    _apply_one(right_motor, right_val, mode)


def _quantize_bar(value):
    if value > 50:
        return 2
    if value > 0:
        return 1
    if value < -50:
        return -2
    if value < 0:
        return -1
    return 0


def _draw_column(display, col, level):
    if level == 0:
        display.pixel(2, col, 40)
    elif level == 1:
        display.pixel(1, col, 100)
    elif level == 2:
        display.pixel(1, col, 70)
        display.pixel(0, col, 100)
    elif level == -1:
        display.pixel(3, col, 100)
    elif level == -2:
        display.pixel(3, col, 70)
        display.pixel(4, col, 100)


def update_matrix(hub, left_val, right_val, active, prev_state=None):
    state = (_quantize_bar(left_val), _quantize_bar(right_val), bool(active))
    if prev_state == state:
        return state

    display = hub.display
    display.off()
    _draw_column(display, 0, state[0])
    _draw_column(display, 4, state[1])
    display.pixel(2, 2, 100 if state[2] else 30)
    return state


def main():
    hub = InventorHub()
    left_motor = Motor(Port.C, positive_direction=Direction.COUNTERCLOCKWISE)
    right_motor = Motor(Port.A, positive_direction=Direction.CLOCKWISE)

    read_byte_fn = make_byte_reader()
    watch = StopWatch()
    line_buf = bytearray()

    left_val = 0
    right_val = 0
    mode = MODE_DC
    emergency_stopped = False
    first_cmd_logged = False

    hub.light.on(Color.BLUE)
    matrix_state = update_matrix(hub, 0, 0, False, None)
    print("READY:CUBINION:C,A")

    while True:
        lines, line_buf = read_lines_nonblocking(line_buf, read_byte_fn)

        drive_updated = False
        for raw_line in lines:
            cmd = parse_command(raw_line)
            if cmd is None:
                continue

            kind = cmd[0]
            watch.reset()

            if kind == "drive":
                left_val = cmd[1]
                right_val = cmd[2]
                emergency_stopped = False
                drive_updated = True
                if not first_cmd_logged:
                    first_cmd_logged = True
                    print("CMD:OK")
            elif kind == "stop":
                left_val = 0
                right_val = 0
                emergency_stopped = True
                drive_updated = False
                apply_motors(left_motor, right_motor, 0, 0, mode)
                hub.light.on(Color.RED)
            elif kind == "mode":
                mode = cmd[1]
                drive_updated = True
                print("MODE:" + str(mode))
            elif kind == "ping":
                pass

        if drive_updated:
            apply_motors(left_motor, right_motor, left_val, right_val, mode)
            if left_val != 0 or right_val != 0:
                hub.light.on(Color.GREEN)
            else:
                hub.light.on(Color.BLUE)

        if (left_val != 0 or right_val != 0) and watch.time() > WATCHDOG_MS:
            left_val = 0
            right_val = 0
            left_motor.stop()
            right_motor.stop()
            hub.light.on(Color.BLUE)
        elif emergency_stopped and watch.time() > 1000:
            emergency_stopped = False
            hub.light.on(Color.BLUE)

        is_active = left_val != 0 or right_val != 0
        matrix_state = update_matrix(hub, left_val, right_val, is_active, matrix_state)
        wait(LOOP_WAIT_MS)


if __name__ == "__main__":
    main()
`;

const compiledCache = new Map();
let cachedCompilerLoader = null;

export async function loadHubProgramSource(url = './hub/drive.py') {
  if (typeof fetch !== 'function') {
    return HUB_PROGRAM_SOURCE;
  }
  try {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      return HUB_PROGRAM_SOURCE;
    }
    const text = await response.text();
    return text.trim().length > 0 ? text : HUB_PROGRAM_SOURCE;
  } catch {
    return HUB_PROGRAM_SOURCE;
  }
}

async function loadRemoteCompiler() {
  if (cachedCompilerLoader) {
    return cachedCompilerLoader;
  }

  let lastError = null;
  for (const source of MPY_CROSS_CDN_SOURCES) {
    try {
      const mod = await import(source.moduleUrl);
      if (typeof mod?.compile === 'function') {
        cachedCompilerLoader = {
          compileFn: mod.compile,
          wasmUrl: source.wasmUrl,
        };
        return cachedCompilerLoader;
      }
      throw new Error('Loaded module does not export compile()');
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `Failed to load @pybricks/mpy-cross-v6 compiler from CDN: ${lastError?.message || 'Unknown error'}`,
  );
}

export async function compileHubProgram(pythonSource = HUB_PROGRAM_SOURCE, options = {}) {
  const source = String(pythonSource);
  const useCache = !options.compileFn && options.force !== true;

  if (useCache && compiledCache.has(source)) {
    return {
      mpy: compiledCache.get(source),
      cached: true,
    };
  }

  let compileFn = options.compileFn;
  let wasmUrl = options.wasmUrl;

  if (typeof compileFn !== 'function') {
    const remote = await loadRemoteCompiler();
    compileFn = remote.compileFn;
    wasmUrl = wasmUrl ?? remote.wasmUrl;
  }

  const result = await compileFn('main.py', source, undefined, wasmUrl);
  if (!result || result.status !== 0 || !result.mpy) {
    const stderr = Array.isArray(result?.err) ? result.err.join('\n').trim() : '';
    const detail = stderr || `mpy-cross exited with status ${result?.status ?? 'unknown'}`;
    throw new Error(`Hub program compilation failed: ${detail}`);
  }

  const mpy = result.mpy instanceof Uint8Array ? result.mpy : new Uint8Array(result.mpy);
  if (useCache) {
    compiledCache.set(source, mpy);
  }

  return {
    mpy,
    cached: false,
  };
}
