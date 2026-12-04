from __future__ import annotations

import os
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
ESP32_TIMEOUT_SEC = 4.0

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
    "depth_mm": 6.5,
    "mode": "clinical_green",
    "heart_rate": 74,
    "spo2": 98,
    "voltage": 4.20,
    "current_ma": 340,
    "led_temp_c": 36.8,
}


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


def _recalculate_telemetry(state: dict[str, Any]) -> None:
    """Compute optical penetration depth (1.2-8.5 mm), LED current, and LED temperature."""
    intensity = int(_clamp(round(float(state["intensity"])), 0, 100))
    state["intensity"] = intensity

    ratio = intensity / 100.0
    state["depth_mm"] = round(
        DEPTH_MIN_MM + ratio * (DEPTH_MAX_MM - DEPTH_MIN_MM),
        1,
    )

    if state["laser_active"]:
        current_ma = int(round(ratio * MAX_LED_CURRENT_MA))
    else:
        current_ma = 0
    state["current_ma"] = current_ma

    # ZK-SJVA-4X Buck-Boost load voltage sag & 630nm LED optical thermal model
    if "voltage_override" not in state:
        state["voltage"] = round(4.25 - (current_ma / 1000.0) * 0.15, 2)

    # 34.4 C ambient/standby -> 36.8 C at 340 mA -> ~37.7 C at 472 mA
    state["led_temp_c"] = round(34.4 + (current_ma / MAX_LED_CURRENT_MA) * 3.33, 1)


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
        "depth_mm": float(_device_state["depth_mm"]),
        "mode": str(_device_state["mode"]),
        "scan_pos": int(round(vision_data["scan_y"])),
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
        "heart_rate": int(_device_state["heart_rate"]),
        "spo2": int(_device_state["spo2"]),
        "voltage": round(float(_device_state["voltage"]), 2),
        "current_ma": int(_device_state["current_ma"]),
        "led_temp_c": float(_device_state["led_temp_c"]),
        "esp32_online": esp32_online,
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

            if "mode" in payload:
                mode_val = str(payload["mode"]).strip()
                if not mode_val:
                    return jsonify({"error": "mode must be a non-empty string"}), 400
                _device_state["mode"] = mode_val

            if "heart_rate" in payload:
                _device_state["heart_rate"] = int(
                    _clamp(round(float(payload["heart_rate"])), 30, 220)
                )

            if "voltage" in payload:
                _device_state["voltage"] = round(
                    _clamp(float(payload["voltage"]), 0.0, 6.0), 2
                )
                _device_state["voltage_override"] = True
            elif "intensity" in payload or "laser_active" in payload:
                _device_state.pop("voltage_override", None)

        except (TypeError, ValueError) as exc:
            return jsonify({"error": f"Invalid control value: {exc}"}), 400

        _recalculate_telemetry(_device_state)
        return jsonify(_build_state_response()), 200


@app.post("/api/sensor")
def update_gyro_sensor():
    """Accept 2D scan coordinates from mounted smartphone DeviceOrientation gyroscope."""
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
