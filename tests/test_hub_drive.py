import importlib.util
import pathlib
import sys
import types
import unittest


def load_drive_module(read_input_byte_impl=None, poll_impl=None, stdin_buffer=None):
    pybricks = types.ModuleType("pybricks")
    hubs = types.ModuleType("pybricks.hubs")
    pupdevices = types.ModuleType("pybricks.pupdevices")
    parameters = types.ModuleType("pybricks.parameters")
    tools = types.ModuleType("pybricks.tools")
    usys = types.ModuleType("usys")
    uselect = types.ModuleType("uselect")

    hubs.InventorHub = object
    pupdevices.Motor = object

    class Color:
        BLUE = "BLUE"
        GREEN = "GREEN"
        RED = "RED"

    class Direction:
        CLOCKWISE = 1
        COUNTERCLOCKWISE = -1

    class Port:
        A = "A"
        C = "C"

    parameters.Color = Color
    parameters.Direction = Direction
    parameters.Port = Port

    tools.StopWatch = object
    tools.wait = lambda ms: None
    if read_input_byte_impl is not None:
        tools.read_input_byte = read_input_byte_impl

    usys.stdin = types.SimpleNamespace(buffer=stdin_buffer)
    uselect.POLLIN = 1
    uselect.poll = poll_impl if poll_impl is not None else (lambda: None)

    mocks = {
        "pybricks": pybricks,
        "pybricks.hubs": hubs,
        "pybricks.pupdevices": pupdevices,
        "pybricks.parameters": parameters,
        "pybricks.tools": tools,
        "usys": usys,
        "uselect": uselect,
    }
    saved = {name: sys.modules.get(name) for name in mocks}
    sys.modules.update(mocks)
    try:
        path = pathlib.Path(__file__).resolve().parent.parent / "hub" / "drive.py"
        spec = importlib.util.spec_from_file_location("hub_drive", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        for name, prev in saved.items():
            if prev is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev


class FakeMotor:
    def __init__(self):
        self.calls = []

    def dc(self, value):
        self.calls.append(("dc", value))

    def run(self, speed):
        self.calls.append(("run", speed))

    def brake(self):
        self.calls.append(("brake",))


class FakeDisplay:
    def __init__(self):
        self.off_calls = 0
        self.pixels = {}

    def off(self):
        self.off_calls += 1
        self.pixels = {}

    def pixel(self, row, col, brightness=100):
        self.pixels[(row, col)] = brightness


class FakeHub:
    def __init__(self):
        self.display = FakeDisplay()


class TestHubDrive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.drive = load_drive_module()

    def test_parse_command_valid_and_clamped(self):
        self.assertEqual(self.drive.parse_command(b"D50,-75"), ("drive", 50, -75))
        self.assertEqual(self.drive.parse_command(b"D150,-200\r\n"), ("drive", 100, -100))
        self.assertEqual(self.drive.parse_command(b"D0,0"), ("drive", 0, 0))
        self.assertEqual(self.drive.parse_command(b"S"), ("stop",))
        self.assertEqual(self.drive.parse_command(b"P"), ("ping",))
        self.assertEqual(self.drive.parse_command(b"M0"), ("mode", 0))
        self.assertEqual(self.drive.parse_command(b"M1"), ("mode", 1))

    def test_parse_command_ignores_malformed(self):
        for bad in [b"", b"   ", b"X1,2", b"D10", b"D10,20,30", b"Dabc,1", b"M2", b"S1", b"\xff"]:
            self.assertIsNone(self.drive.parse_command(bad), msg=f"Expected None for {bad!r}")

    def test_read_lines_nonblocking_behavior(self):
        buf = bytearray()
        # Empty buffer returns immediately
        lines0, buf = self.drive.read_lines_nonblocking(buf, lambda: None)
        self.assertEqual(lines0, [])
        self.assertEqual(buf, bytearray())

        # Partial line split across ticks
        seq1 = iter(b"D40,")
        lines1, buf = self.drive.read_lines_nonblocking(buf, lambda: next(seq1, None))
        self.assertEqual(lines1, [])
        self.assertEqual(bytes(buf), b"D40,")

        seq2 = iter(b"-20\r\nM1\n")
        lines2, buf = self.drive.read_lines_nonblocking(buf, lambda: next(seq2, None))
        self.assertEqual(lines2, [b"D40,-20", b"M1"])
        self.assertEqual(bytes(buf), b"")

        # Overflow > 64 bytes resets line_buf safely
        seq3 = iter(b"A" * 65 + b"S\n")
        lines3, buf = self.drive.read_lines_nonblocking(buf, lambda: next(seq3, None), max_bytes=128)
        self.assertEqual(lines3, [b"S"])
        self.assertEqual(bytes(buf), b"")

    def test_make_byte_reader_prefers_read_input_byte(self):
        def fake_read():
            return 65

        mod = load_drive_module(read_input_byte_impl=fake_read)
        reader = mod.make_byte_reader()
        self.assertIs(reader, fake_read)
        self.assertEqual(reader(), 65)

    def test_make_byte_reader_fallback_ignores_pollout_only(self):
        registered = []
        reads = []

        class FakePoller:
            def register(self, stream, mask=None):
                registered.append(mask)

            def poll(self, timeout):
                # Simulate POLLOUT (4) without POLLIN (1)
                return [(None, 4)]

        class FakeBuffer:
            def read(self, n):
                reads.append(n)
                return b"X"

        mod = load_drive_module(
            read_input_byte_impl=None,
            poll_impl=FakePoller,
            stdin_buffer=FakeBuffer(),
        )
        reader = mod.make_byte_reader()
        self.assertEqual(registered, [1])  # POLLIN explicitly passed
        self.assertIsNone(reader())
        self.assertEqual(reads, [])  # Never blocked on stdin.buffer.read

    def test_make_byte_reader_fallback_reads_on_pollin(self):
        class FakePoller:
            def register(self, stream, mask=None):
                pass

            def poll(self, timeout):
                return [(None, 1)]  # POLLIN

        class FakeBuffer:
            def read(self, n):
                return b"D"

        mod = load_drive_module(
            read_input_byte_impl=None,
            poll_impl=FakePoller,
            stdin_buffer=FakeBuffer(),
        )
        reader = mod.make_byte_reader()
        self.assertEqual(reader(), ord("D"))

    def test_apply_motors_dc_and_speed_modes(self):
        left = FakeMotor()
        right = FakeMotor()

        self.drive.apply_motors(left, right, 0, 75, self.drive.MODE_DC)
        self.assertEqual(left.calls, [("brake",)])
        self.assertEqual(right.calls, [("dc", 75)])

        left.calls.clear()
        right.calls.clear()
        self.drive.apply_motors(left, right, -50, 100, self.drive.MODE_SPEED)
        self.assertEqual(left.calls, [("run", -450)])
        self.assertEqual(right.calls, [("run", 900)])

    def test_update_matrix_bars_and_caching(self):
        hub = FakeHub()

        state1 = self.drive.update_matrix(hub, 80, -30, True, None)
        self.assertEqual(state1, (2, -1, True))
        self.assertEqual(hub.display.off_calls, 1)
        self.assertEqual(hub.display.pixels[(0, 0)], 100)
        self.assertEqual(hub.display.pixels[(1, 0)], 70)
        self.assertEqual(hub.display.pixels[(3, 4)], 100)
        self.assertEqual(hub.display.pixels[(2, 2)], 100)

        # Same quantized state should not redraw
        state2 = self.drive.update_matrix(hub, 90, -40, True, state1)
        self.assertEqual(state2, state1)
        self.assertEqual(hub.display.off_calls, 1)

        # Returning to idle lights neutral center pixels
        state3 = self.drive.update_matrix(hub, 0, 0, False, state2)
        self.assertEqual(state3, (0, 0, False))
        self.assertEqual(hub.display.off_calls, 2)
        self.assertEqual(hub.display.pixels[(2, 0)], 40)
        self.assertEqual(hub.display.pixels[(2, 4)], 40)
        self.assertEqual(hub.display.pixels[(2, 2)], 30)


if __name__ == "__main__":
    unittest.main()
