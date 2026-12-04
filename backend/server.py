from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Any

from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS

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

_state_lock = threading.Lock()
_last_esp32_seen: float | None = None

_device_state: dict[str, Any] = {
    "laser_active": True,
    "intensity": 72,
    "depth_mm": 6.5,
    "mode": "clinical_green",
    "scan_pos": 50,
    "heart_rate": 74,
    "voltage": 4.20,
    "current_ma": 340,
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
    """Compute optical penetration depth (1.2-8.5 mm) and LED drive current."""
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

    # Slight supply sag under 630nm high-power LED load around 4.20V nominal Li-ion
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
    return {
        "laser_active": bool(_device_state["laser_active"]),
        "intensity": int(_device_state["intensity"]),
        "depth_mm": float(_device_state["depth_mm"]),
        "mode": str(_device_state["mode"]),
        "scan_pos": int(_device_state["scan_pos"]),
        "heart_rate": int(_device_state["heart_rate"]),
        "voltage": round(float(_device_state["voltage"]), 2),
        "current_ma": int(_device_state["current_ma"]),
        "esp32_online": esp32_online,
    }


with _state_lock:
    _recalculate_telemetry(_device_state)


@app.get("/")
def serve_index():
    return send_from_directory(FRONTEND_DIR, "index.html")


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
        if _is_esp32_request(payload):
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

            if "scan_pos" in payload:
                _device_state["scan_pos"] = int(
                    _clamp(round(float(payload["scan_pos"])), 0, 100)
                )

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


if __name__ == "__main__":
    host = os.environ.get("VEINOPTIX_HOST", "0.0.0.0")
    port = int(os.environ.get("VEINOPTIX_PORT", "5000"))
    app.run(host=host, port=port, debug=False, threaded=True)
