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


class VeinOptixNirTests(unittest.TestCase):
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
            server._recalculate_telemetry(server._device_state)
        self.client = server.app.test_client()

    def test_minimalist_nir_and_sensor_pages(self) -> None:
        with self.client.get("/") as idx:
            self.assertEqual(idx.status_code, 200)
            html = idx.get_data(as_text=True)
            self.assertIn('id="nirFeed"', html)
            self.assertIn("NIR-630nm | GAIN:", html)
            self.assertIn("nir_optics.js", html)
            self.assertNotIn("TARGET LOCKED", html)
            self.assertNotIn("ppgCanvas", html)

        with self.client.get("/sensor") as sensor:
            self.assertEqual(sensor.status_code, 200)
            s_html = sensor.get_data(as_text=True)
            self.assertIn("Mərkəzlə", s_html)
            self.assertIn("40", s_html)  # 25 Hz = 40ms

        with self.client.get("/nir_optics.js") as js:
            self.assertEqual(js.status_code, 200)
            js_text = js.get_data(as_text=True)
            self.assertNotIn("addEventListener", js_text)
            self.assertIn("raw_nir", js_text)
            self.assertIn("green_projection", js_text)
            self.assertIn("perlin2D", js_text)

    def test_esp32_control_modes_pwm_and_4s_timeout(self) -> None:
        resp = self.client.post(
            "/api/control",
            json={
                "source": "esp32",
                "intensity": 100,
                "pwm_duty": 255,
                "laser_active": True,
                "mode": "green_projection",
                "scan_x": 62.0,
                "scan_y": 38.0,
            },
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["esp32_online"])
        self.assertEqual(data["mode"], "green_projection")
        self.assertEqual(data["pwm_duty"], 255)
        self.assertEqual(data["depth_mm"], 8.5)
        self.assertEqual(data["scan_x"], 62.0)
        self.assertEqual(data["scan_y"], 38.0)

        with server._state_lock:
            server._last_esp32_seen = time.monotonic() - 4.5

        timed_out = self.client.get("/api/state").get_json()
        self.assertFalse(timed_out["esp32_online"])

    def test_web_cannot_move_scan_coordinates(self) -> None:
        self.client.post(
            "/api/control",
            json={"source": "web", "scan_x": 99.0, "scan_y": 10.0, "intensity": 50},
        )
        state = self.client.get("/api/state").get_json()
        self.assertEqual(state["scan_x"], 50.0)
        self.assertEqual(state["scan_y"], 50.0)
        self.assertEqual(state["intensity"], 50)

    def test_gyro_sensor_and_reset(self) -> None:
        resp = self.client.post(
            "/api/sensor",
            json={"scan_x": 71.2, "scan_y": 28.4, "dx": 1.1, "dy": -0.7},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["gyro_online"])
        self.assertAlmostEqual(data["scan_x"], 71.2, places=1)
        self.assertAlmostEqual(data["scan_y"], 28.4, places=1)

        reset_resp = self.client.post("/api/vision/reset")
        self.assertEqual(reset_resp.status_code, 200)
        self.assertEqual(reset_resp.get_json()["scan_x"], 50.0)

    def test_vision_engine_lk_red_centroid_and_clahe_frangi(self) -> None:
        f1 = _make_synthetic_forearm_frame(120, 110)
        ok1, enc1 = cv2.imencode(".png", f1)
        self.assertTrue(ok1)
        r1 = self.client.post("/api/vision/frame", data=enc1.tobytes(), content_type="image/png")
        self.assertEqual(r1.status_code, 200)
        self.assertTrue(r1.get_json()["red_spot_detected"])

        f2 = _make_synthetic_forearm_frame(144, 122)
        ok2, enc2 = cv2.imencode(".png", f2)
        self.assertTrue(ok2)
        r2 = self.client.post("/api/vision/frame", data=enc2.tobytes(), content_type="image/png")
        self.assertEqual(r2.status_code, 200)
        d2 = r2.get_json()
        self.assertGreater(d2["dx"], 0.0)
        self.assertGreater(d2["dy"], 0.0)
        self.assertGreater(d2["scan_x"], 50.0)


if __name__ == "__main__":
    unittest.main()
