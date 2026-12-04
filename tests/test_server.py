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
    # Warm skin base + deterministic micro-texture for Lucas-Kanade corner features
    frame = np.full((h, w, 3), (125, 148, 185), dtype=np.uint8)
    noise = rng.integers(-14, 15, size=(h, w, 1), dtype=np.int16)
    frame = np.clip(frame.astype(np.int16) + noise, 0, 255).astype(np.uint8)

    # Dark subdermal vein diagonal shadow
    cv2.line(frame, (40, 40), (280, 200), (65, 72, 110), 9)
    frame = cv2.GaussianBlur(frame, (3, 3), 0.7)

    # Bright 630nm red LED spot (BGR: low B, low G, high R)
    cv2.circle(frame, (spot_x, spot_y), 22, (20, 25, 245), -1)
    return frame


class VeinOptixClinicalTests(unittest.TestCase):
    def setUp(self) -> None:
        server.vision_engine.reset_origin(50.0, 50.0)
        with server._state_lock:
            server._last_esp32_seen = None
            server._device_state.update(
                {
                    "laser_active": True,
                    "intensity": 72,
                    "mode": "clinical_green",
                    "heart_rate": 74,
                    "spo2": 98,
                }
            )
            server._device_state.pop("voltage_override", None)
            server._recalculate_telemetry(server._device_state)
        self.client = server.app.test_client()

    def test_console_and_sensor_pages_served(self) -> None:
        with self.client.get("/") as idx:
            self.assertEqual(idx.status_code, 200)
            html = idx.get_data(as_text=True)
            self.assertIn("VEINOPTIX CLINICAL OS v4.2", html)
            self.assertIn("ppgCanvas", html)

        with self.client.get("/sensor") as sensor:
            self.assertEqual(sensor.status_code, 200)
            self.assertIn("DeviceOrientation", sensor.get_data(as_text=True))

        with self.client.get("/scanner_sim.js") as js:
            self.assertEqual(js.status_code, 200)
            js_text = js.get_data(as_text=True)
            self.assertNotIn("canvas.addEventListener", js_text)
            self.assertNotIn("addEventListener(\"mousemove\"", js_text)
            self.assertIn("TARGET LOCKED", js_text)
            for mode in ("clinical_green", "bw_contrast", "dual_overlay"):
                self.assertIn(mode, js_text)

    def test_initial_state_and_thermal_telemetry(self) -> None:
        resp = self.client.get("/api/state")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertIn("scan_x", data)
        self.assertIn("scan_y", data)
        self.assertIn("led_temp_c", data)
        self.assertIn("spo2", data)
        self.assertEqual(data["spo2"], 98)
        self.assertEqual(data["led_temp_c"], 36.8)
        self.assertFalse(data["esp32_online"])
        self.assertTrue(1.2 <= data["depth_mm"] <= 8.5)

    def test_esp32_control_and_4s_timeout(self) -> None:
        resp = self.client.post(
            "/api/control",
            json={
                "source": "esp32",
                "intensity": 100,
                "laser_active": True,
                "mode": "bw_contrast",
            },
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["esp32_online"])
        self.assertEqual(data["depth_mm"], 8.5)
        self.assertEqual(data["current_ma"], 472)
        self.assertEqual(data["mode"], "bw_contrast")

        with server._state_lock:
            server._last_esp32_seen = time.monotonic() - 4.5

        timed_out = self.client.get("/api/state").get_json()
        self.assertFalse(timed_out["esp32_online"])

    def test_gyro_sensor_and_reset_endpoints(self) -> None:
        resp = self.client.post(
            "/api/sensor",
            json={"scan_x": 64.5, "scan_y": 31.2, "dx": 1.2, "dy": -0.8},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["gyro_online"])
        self.assertEqual(data["tracking_mode"], "gyro")
        self.assertAlmostEqual(data["scan_x"], 64.5, places=1)
        self.assertAlmostEqual(data["scan_y"], 31.2, places=1)

        reset_resp = self.client.post("/api/vision/reset")
        self.assertEqual(reset_resp.status_code, 200)
        reset_data = reset_resp.get_json()
        self.assertEqual(reset_data["scan_x"], 50.0)
        self.assertEqual(reset_data["scan_y"], 50.0)

    def test_optical_vision_engine_lk_red_centroid_and_clahe_frangi(self) -> None:
        frame1 = _make_synthetic_forearm_frame(120, 110)
        ok1, enc1 = cv2.imencode(".png", frame1)
        self.assertTrue(ok1)

        r1 = self.client.post(
            "/api/vision/frame",
            data=enc1.tobytes(),
            content_type="image/png",
        )
        self.assertEqual(r1.status_code, 200)
        d1 = r1.get_json()
        self.assertTrue(d1["camera_online"])
        self.assertTrue(d1["red_spot_detected"])

        # Shift red spot +24px X, +12px Y to verify centroid displacement tracking
        frame2 = _make_synthetic_forearm_frame(144, 122)
        ok2, enc2 = cv2.imencode(".png", frame2)
        self.assertTrue(ok2)

        r2 = self.client.post(
            "/api/vision/frame",
            data=enc2.tobytes(),
            content_type="image/png",
        )
        self.assertEqual(r2.status_code, 200)
        d2 = r2.get_json()
        self.assertGreater(d2["dx"], 0.0)
        self.assertGreater(d2["dy"], 0.0)
        self.assertGreater(d2["scan_x"], 50.0)
        self.assertGreater(d2["scan_y"], 50.0)
        self.assertGreater(d2["vein_confidence"], 0.0)

        with self.client.get("/api/vision/vein_map") as map_resp:
            self.assertEqual(map_resp.status_code, 200)
            self.assertEqual(map_resp.mimetype, "image/png")


if __name__ == "__main__":
    unittest.main()
