"""Time a local or SSH-launched desktop-frame-probe. Requires PyAV (av)."""
import base64
import math
import subprocess
import sys
import threading
import time

import av


def report(label, samples):
    values = sorted(samples)
    quantiles = [values[math.ceil(len(values) * q) - 1] for q in (0.50, 0.95, 0.99)]
    print(f"{label} (ms, n={len(values)}) p50/p95/p99", *(round(x, 2) for x in quantiles))


def measure(process):
    def ping():
        start = time.perf_counter()
        process.stdin.write(b"ping\n")
        process.stdin.flush()
        if process.stdout.readline().strip() != b"ok":
            raise RuntimeError("Probe did not reply")
        return (time.perf_counter() - start) * 1000

    ping()  # Exclude process and connection startup.
    report("Idle round trip", [ping() for _ in range(25)])
    decoder = av.CodecContext.create("h264", "r")
    decoder.thread_count = 1
    sent, encode, total = [], [], []

    def send():
        start = time.perf_counter()
        for index in range(240):
            time.sleep(max(0, start + index / 60 - time.perf_counter()))
            sent.append(time.perf_counter())
            process.stdin.write(f"{index}\n".encode())
            process.stdin.flush()
        process.stdin.close()

    worker = threading.Thread(target=send, daemon=True)
    worker.start()
    for i in range(240):
        sequence, micros, data = process.stdout.readline().split()
        frames = decoder.decode(av.Packet(base64.b64decode(data)))
        elapsed = time.perf_counter() - sent[i]
        if int(sequence) != i or len(frames) != 1 or (frames[0].width, frames[0].height) != (1280, 720):
            raise RuntimeError(f"Missing or invalid frame at {i}")
        if i >= 20:
            encode.append(int(micros) / 1000)
            total.append(elapsed * 1000)
    worker.join()
    if process.wait(timeout=10):
        raise RuntimeError("Probe exited unsuccessfully")
    report("Encode", encode)
    report("Request through software decode", total)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Usage: python3 measure.py [ssh -T HOST] PROBE_BINARY")
    with subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        timer = threading.Timer(45, child.kill)
        timer.start()
        try:
            measure(child)
        finally:
            timer.cancel()
            if child.poll() is None:
                child.terminate()
