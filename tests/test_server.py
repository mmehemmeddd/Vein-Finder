import os
import sys
import time
import unittest
from pathlib import Path

import cv2
import numpy as np

os.environ["VEINOPTIX_DISABLE_CAMERA"] = "1"

BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
sys.path.insert(0, str(BACKEND_DIR))

import server  # noqa: E402


def _make_synthetic_forearm_frame(spot_x: int, spot_y: int) -> np.ndarray:
    """Create a realistic BGR test frame with skin grain, dark vein trough, and 630nm red spot."""
    rng = np.random.default_rng(42)
    h, w = 240, 320
    frame = np.full((h, w, 3), (125, 148, 185), dtype=np.uint8)
    noise = rng.integers(-14, 15, size=(h, w, 1), dtype=np.int16)
    frame = np.clip(frame.astype(np.int16) + noise, 0, 255).astype(np.uint8)
    cv2.line(frame, (40, 40), (280, 200), (65, 72, 110), 9)
    frame = cv2.GaussianBlur(frame, (3, 3), 0.7)
    cv2.circle(frame, (spot_x, spot_y), 22, (20, 25, 245), -1)
    return frame


class VeinOptixDashboardTests(unittest.TestCase):
    def setUp(self) -> None:
        server.vision_engine.reset_origin(50.0, 50.0)
        with server._state_lock:
            server._last_esp32_seen = None
            server._device_state.update(
                {
                    "laser_active": True,
                    "intensity": 72,
                    "mode": "raw_nir",
                }
            )
            server._device_state.pop("pwm_override", None)
            server._device_state.pop("voltage_override", None)
            server._recalculate_telemetry(server._device_state)
        self.client = server.app.test_client()

    def test_dashboard_and_sensor_pages(self) -> None:
        with self.client.get("/") as idx:
            self.assertEqual(idx.status_code, 200)
            html = idx.get_data(as_text=True)
            self.assertIn('id="nirCanvas"', html)
            self.assertIn("VEINOPTIX-630 // CLINICAL NIR IMAGING UNIT", html)
            self.assertIn("WAITING FOR HARDWARE", html)
            self.assertIn("OPTICAL EMITTER: ON", html)
            self.assertIn("FREEZE IMAGE", html)
            self.assertIn("APERTURE", html)
            self.assertIn("CAPTURE FRAME (PNG)", html)
            self.assertIn("/sensor", html)
            self.assertNotIn("TARGET LOCKED", html)
            self.assertNotIn("BPM", html)
            self.assertNotIn("ppgCanvas", html)

        with self.client.get("/sensor") as sensor:
            self.assertEqual(sensor.status_code, 200)
            self.assertIn("Mərkəzlə", sensor.get_data(as_text=True))

        with self.client.get("/nir_optics.js") as js:
            self.assertEqual(js.status_code, 200)
            js_text = js.get_data(as_text=True)
            self.assertIn("mousemove", js_text)
            self.assertIn("mouseleave", js_text)
            self.assertIn("frozen", js_text)
            self.assertIn("apertureScale", js_text)
            self.assertIn("raw_nir", js_text)
            self.assertIn("clinical_green", js_text)
            self.assertIn("perlin2D", js_text)

    def test_esp32_control_modes_and_5s_timeout(self) -> None:
        resp = self.client.post(
            "/api/control",
            json={
                "source": "esp32",
                "intensity": 100,
                "pwm_duty": 255,
                "laser_active": True,
                "mode": "clinical_green",
            },
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["esp32_online"])
        self.assertEqual(data["mode"], "clinical_green")
        self.assertEqual(data["depth_mm"], 8.5)
        self.assertEqual(data["current_ma"], 472)
        self.assertIn("server_ip", data)

        # Within 4.2s, ESP32 should still be online (5s timeout window)
        with server._state_lock:
            server._last_esp32_seen = time.monotonic() - 4.2
        still_online = self.client.get("/api/state").get_json()
        self.assertTrue(still_online["esp32_online"])

        # Past 5s, ESP32 goes offline
        with server._state_lock:
            server._last_esp32_seen = time.monotonic() - 5.3
        timed_out = self.client.get("/api/state").get_json()
        self.assertFalse(timed_out["esp32_online"])

    def test_web_cannot_move_scan_coordinates(self) -> None:
        self.client.post(
            "/api/control",
            json={"source": "web", "scan_x": 92.0, "scan_y": 14.0, "intensity": 55},
        )
        state = self.client.get("/api/state").get_json()
        self.assertEqual(state["scan_x"], 50.0)
        self.assertEqual(state["scan_y"], 50.0)
        self.assertEqual(state["intensity"], 55)

    def test_gyro_sensor_and_vision_engine(self) -> None:
        resp = self.client.post(
            "/api/sensor",
            json={"scan_x": 68.5, "scan_y": 33.0, "dx": 1.0, "dy": -0.5},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["gyro_online"])
        self.assertAlmostEqual(data["scan_x"], 68.5, places=1)

        f1 = _make_synthetic_forearm_frame(120, 110)
        f2 = _make_synthetic_forearm_frame(144, 122)
        _, enc1 = cv2.imencode(".png", f1)
        _, enc2 = cv2.imencode(".png", f2)
        self.client.post("/api/vision/frame", data=enc1.tobytes(), content_type="image/png")
        r2 = self.client.post("/api/vision/frame", data=enc2.tobytes(), content_type="image/png")
        self.assertEqual(r2.status_code, 200)
        self.assertGreater(r2.get_json()["dx"], 0.0)


if __name__ == "__main__":
    unittest.main()
