from __future__ import annotations

import os
import socket
import threading
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from flask import Flask, Response, jsonify, request, send_from_directory
from flask_cors import CORS

from vision_engine import OpticalVisionEngine

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"

DEPTH_MIN_MM = 1.2
DEPTH_MAX_MM = 8.5
MAX_LED_CURRENT_MA = 472
ESP32_TIMEOUT_SEC = 5.0

app = Flask(
    __name__,
    static_folder=str(FRONTEND_DIR),
    static_url_path="",
)
CORS(app)

vision_engine = OpticalVisionEngine()

_state_lock = threading.Lock()
_last_esp32_seen: float | None = None

_device_state: dict[str, Any] = {
    "laser_active": True,
    "intensity": 72,
    "pwm_duty": 184,
    "depth_mm": 6.5,
    "mode": "raw_nir",
    "voltage": 4.20,
    "current_ma": 340,
}


def _detect_lan_ip() -> str:
    """Best-effort detection of the host machine's active LAN Wi-Fi IP address."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("10.255.255.255", 1))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        sock.close()
    return "127.0.0.1"


_SERVER_LAN_IP = _detect_lan_ip()


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _coerce_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"true", "1", "yes", "on"}:
            return True
        if normalized in {"false", "0", "no", "off"}:
            return False
    raise ValueError(f"Invalid boolean value: {value!r}")


def _normalize_mode(mode_raw: str) -> str:
    m = mode_raw.strip().lower()
    if m in {"clinical_green", "green_projection", "green"}:
        return "clinical_green"
    if m in {"raw_nir", "raw", "nir"}:
        return "raw_nir"
    return m


def _recalculate_telemetry(state: dict[str, Any]) -> None:
    """Compute optical penetration depth (1.2-8.5 mm), PWM duty, and LED current."""
    intensity = int(_clamp(round(float(state["intensity"])), 0, 100))
    state["intensity"] = intensity

    ratio = intensity / 100.0
    state["depth_mm"] = round(
        DEPTH_MIN_MM + ratio * (DEPTH_MAX_MM - DEPTH_MIN_MM),
        1,
    )

    if state["laser_active"]:
        current_ma = int(round(ratio * MAX_LED_CURRENT_MA))
        state["current_ma"] = current_ma
        if "pwm_override" not in state:
            state["pwm_duty"] = int(round(ratio * 255))
    else:
        current_ma = 0
        state["current_ma"] = 0
        state["pwm_duty"] = 0

    if "voltage_override" not in state:
        state["voltage"] = round(4.25 - (current_ma / 1000.0) * 0.15, 2)


def _is_esp32_request(payload: dict[str, Any] | None = None) -> bool:
    """Identify telemetry/control requests coming from an ESP32 controller."""
    if payload:
        source = str(payload.get("source", "")).strip().lower()
        device = str(payload.get("device", "")).strip().lower()
        if source == "esp32" or device == "esp32" or payload.get("esp32") is True:
            return True

    device_header = request.headers.get("X-Device-Type", "").strip().lower()
    source_header = request.headers.get("X-Source", "").strip().lower()
    user_agent = request.headers.get("User-Agent", "").strip().lower()

    if device_header == "esp32" or source_header == "esp32":
        return True
    return any(token in user_agent for token in ("esp32", "esp8266", "esphttp", "arduino"))


def _build_state_response() -> dict[str, Any]:
    now = time.monotonic()
    esp32_online = (
        _last_esp32_seen is not None and (now - _last_esp32_seen) <= ESP32_TIMEOUT_SEC
    )
    vision_data = vision_engine.get_telemetry()
    return {
        "laser_active": bool(_device_state["laser_active"]),
        "intensity": int(_device_state["intensity"]),
        "pwm_duty": int(_device_state["pwm_duty"]),
        "depth_mm": float(_device_state["depth_mm"]),
        "mode": str(_device_state["mode"]),
        "scan_x": vision_data["scan_x"],
        "scan_y": vision_data["scan_y"],
        "dx": vision_data["dx"],
        "dy": vision_data["dy"],
        "red_spot_detected": vision_data["red_spot_detected"],
        "red_spot_x": vision_data["red_spot_x"],
        "red_spot_y": vision_data["red_spot_y"],
        "tracking_mode": vision_data["tracking_mode"],
        "camera_online": vision_data["camera_online"],
        "gyro_online": vision_data["gyro_online"],
        "vein_confidence": vision_data["vein_confidence"],
        "voltage": round(float(_device_state["voltage"]), 2),
        "current_ma": int(_device_state["current_ma"]),
        "esp32_online": esp32_online,
        "server_ip": _SERVER_LAN_IP,
    }


with _state_lock:
    _recalculate_telemetry(_device_state)


@app.get("/")
def serve_index():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.get("/sensor")
def serve_sensor():
    return send_from_directory(FRONTEND_DIR, "sensor.html")


@app.get("/static/<path:filename>")
def serve_static_alias(filename: str):
    return send_from_directory(FRONTEND_DIR, filename)


@app.get("/api/state")
def get_state():
    global _last_esp32_seen
    with _state_lock:
        if _is_esp32_request():
            _last_esp32_seen = time.monotonic()
        return jsonify(_build_state_response()), 200


@app.post("/api/control")
def update_control():
    global _last_esp32_seen
    payload = request.get_json(silent=True)
    if payload is None or not isinstance(payload, dict):
        return jsonify({"error": "JSON object payload required"}), 400

    with _state_lock:
        is_esp32 = _is_esp32_request(payload)
        if is_esp32:
            _last_esp32_seen = time.monotonic()

        try:
            if "laser_active" in payload:
                _device_state["laser_active"] = _coerce_bool(payload["laser_active"])

            if "intensity" in payload:
                _device_state["intensity"] = int(
                    _clamp(round(float(payload["intensity"])), 0, 100)
                )
                _device_state.pop("pwm_override", None)

            if "pwm_duty" in payload:
                pwm_val = int(_clamp(round(float(payload["pwm_duty"])), 0, 255))
                _device_state["pwm_duty"] = pwm_val
                _device_state["pwm_override"] = True
                if "intensity" not in payload and _device_state["laser_active"]:
                    _device_state["intensity"] = int(round((pwm_val / 255.0) * 100.0))

            if "mode" in payload:
                mode_val = _normalize_mode(str(payload["mode"]))
                if not mode_val:
                    return jsonify({"error": "mode must be a non-empty string"}), 400
                _device_state["mode"] = mode_val

            if "voltage" in payload:
                _device_state["voltage"] = round(
                    _clamp(float(payload["voltage"]), 0.0, 6.0), 2
                )
                _device_state["voltage_override"] = True
            elif "intensity" in payload or "laser_active" in payload:
                _device_state.pop("voltage_override", None)

            if is_esp32 and ("scan_x" in payload or "scan_y" in payload):
                cur = vision_engine.get_telemetry()
                sx = float(payload.get("scan_x", cur["scan_x"]))
                sy = float(payload.get("scan_y", cur["scan_y"]))
                vision_engine.set_external_position(sx, sy, tracking_mode="esp32")

        except (TypeError, ValueError) as exc:
            return jsonify({"error": f"Invalid control value: {exc}"}), 400

        _recalculate_telemetry(_device_state)
        return jsonify(_build_state_response()), 200


@app.post("/api/sensor")
def update_gyro_sensor():
    """Accept 25 Hz 2D scan coordinates from mounted smartphone DeviceOrientation gyroscope."""
    payload = request.get_json(silent=True)
    if payload is None or not isinstance(payload, dict):
        return jsonify({"error": "JSON object payload required"}), 400

    try:
        current = vision_engine.get_telemetry()
        scan_x = float(payload.get("scan_x", current["scan_x"]))
        scan_y = float(payload.get("scan_y", current["scan_y"]))
        dx = float(payload.get("dx", scan_x - current["scan_x"]))
        dy = float(payload.get("dy", scan_y - current["scan_y"]))
    except (TypeError, ValueError) as exc:
        return jsonify({"error": f"Invalid sensor coordinates: {exc}"}), 400

    vision_engine.set_external_position(
        scan_x=scan_x,
        scan_y=scan_y,
        dx=dx,
        dy=dy,
        tracking_mode="gyro",
    )
    with _state_lock:
        return jsonify(_build_state_response()), 200


@app.post("/api/vision/reset")
def reset_vision_origin():
    vision_engine.reset_origin(50.0, 50.0)
    with _state_lock:
        return jsonify(_build_state_response()), 200


@app.post("/api/vision/frame")
def ingest_vision_frame():
    raw_bytes: bytes | None = None
    if "frame" in request.files:
        raw_bytes = request.files["frame"].read()
    elif request.data:
        raw_bytes = request.data

    if not raw_bytes:
        return jsonify({"error": "Empty camera frame payload"}), 400

    buf = np.frombuffer(raw_bytes, dtype=np.uint8)
    bgr_frame = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if bgr_frame is None:
        return jsonify({"error": "Could not decode image frame"}), 400

    vision_engine.process_frame(bgr_frame, is_live_camera=True)
    with _state_lock:
        return jsonify(_build_state_response()), 200


@app.get("/api/vision/vein_map")
def get_vision_vein_map():
    png_bytes = vision_engine.get_latest_vein_map_png()
    if not png_bytes:
        return Response(status=204)
    return Response(
        png_bytes,
        status=200,
        mimetype="image/png",
        headers={"Cache-Control": "no-store"},
    )


if __name__ == "__main__":
    vision_engine.start_background_capture()
    host = os.environ.get("VEINOPTIX_HOST", "0.0.0.0")
    port = int(os.environ.get("VEINOPTIX_PORT", "5000"))
    try:
        app.run(host=host, port=port, debug=False, threaded=True)
    finally:
        vision_engine.stop()
