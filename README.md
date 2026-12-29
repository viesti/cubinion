# Cubinion · Pybricks Differential Drive Controller

Mobile-first Web Bluetooth controller for a **LEGO MINDSTORMS Robot Inventor Hub** running **Pybricks** firmware, driving two motors on **Port C (Left)** and **Port A (Right)** with independent multi-touch thumb sliders.

When you connect to the hub, the page automatically compiles the embedded MicroPython script (`hub/drive.py`) into ABI v6 `.mpy` bytecode using `@pybricks/mpy-cross-v6` (the same compiler used by [code.pybricks.com](https://code.pybricks.com/)), uploads it directly over Bluetooth Low Energy, and starts it on the hub.

<img width="1512" height="864" alt="image" src="https://github.com/user-attachments/assets/f813abce-3c4a-4013-bbbd-e8fa40420ab8" />

<img width="3072" height="4080" alt="robot" src="https://github.com/user-attachments/assets/d1da91ff-b3ee-4090-b7ae-bbb46cf4cbd0" />

## Hardware Setup

- **Hub:** LEGO MINDSTORMS Robot Inventor Hub (with Pybricks firmware installed via [code.pybricks.com](https://code.pybricks.com/)).
- **Port C:** Left drive motor (`Direction.COUNTERCLOCKWISE`).
- **Port A:** Right drive motor (`Direction.CLOCKWISE`).
- If either wheel drives backward, toggle **Invert Left Motor (Port C)** or **Invert Right Motor (Port A)** inside **Setup → Drive Settings**.

## Running Locally

```bash
npm start
```

This starts a zero-dependency Node server on port `8080`. Open:

- Desktop / same device: `http://localhost:8080`
- Mobile devices on LAN: **Web Bluetooth requires HTTPS on non-localhost origins**. Either host this static folder on an HTTPS host (e.g., GitHub Pages, Netlify, Cloudflare Pages) or pass TLS certs locally:

```bash
node server.js --port 8443 --cert cert.pem --key key.pem
```

### Mobile Browser Support

- **Android:** Chrome (full Web Bluetooth support).
- **iOS / iPadOS:** Safari does not support Web Bluetooth. Use the **Bluefy** browser from the App Store.

## How Automatic Upload Works

1. Click **Connect Hub** and pair with your Pybricks Hub.
2. On connection, the app reads **Hub Capabilities** (`c5f50003-8280-46da-89f4-6d8051e4aeef`) to inspect `maxWriteSize`, `maxUserProgramSize`, and multi-mpy v6 support.
3. The embedded `hub/drive.py` source (`js/hub-program.js`, kept identical to `hub/drive.py`) is compiled in-browser to MicroPython ABI v6 bytecode via `@pybricks/mpy-cross-v6` (loaded from CDN; cached for instant reconnects).
4. If the hub reports `USER_PROGRAM_RUNNING`, it stops the running program (`0x00`), then executes the Pybricks BLE upload sequence on `c5f50002-8280-46da-89f4-6d8051e4aeef`:
   - `WRITE_USER_PROGRAM_META(0)` (`0x03`) to clear metadata
   - Chunked `WRITE_USER_RAM(offset, data)` (`0x04`) respecting `maxWriteSize - 5`
   - `WRITE_USER_PROGRAM_META(totalSize)` (`0x03`) to commit
   - `START_USER_PROGRAM` (`0x01`) to execute immediately

You can disable auto-upload in **Setup → Drive Settings**, or use **Setup → Hub Program & Log** to manually upload, copy, or download `hub/drive.py` to flash via [code.pybricks.com](https://code.pybricks.com/).

## Control Protocol

All commands sent to the hub's `stdin` (`WRITE_STDIN`, opcode `0x06`) are printable ASCII lines terminated by `\n` (so byte `0x03` / Ctrl+C never occurs):

| Command | Meaning |
| --- | --- |
| `D<left>,<right>\n` | Set left (Port C) and right (Port A) targets (`-100..100`, clamped) |
| `S\n` | Immediate emergency stop (`brake()` both motors) |
| `M0\n` | Duty-cycle mode (`motor.dc(val)`, default) |
| `M1\n` | Closed-loop speed mode (`motor.run(val * 900 / 100)`) |
| `P\n` | Keepalive ping (resets watchdog) |

The hub includes an **800 ms watchdog** that automatically stops both motors if BLE commands stop arriving.

## Tests

```bash
npm test
python3 -m py_compile hub/drive.py && python3 -m unittest discover -s tests -p "test_*.py" -v
```
