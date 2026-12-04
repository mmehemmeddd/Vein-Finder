import sys
import time
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
sys.path.insert(0, str(BACKEND_DIR))

import server  # noqa: E402


class VeinOptixServerTests(unittest.TestCase):
    def setUp(self) -> None:
        with server._state_lock:
            server._last_esp32_seen = None
            server._device_state.update(
                {
                    "laser_active": True,
                    "intensity": 72,
                    "mode": "clinical_green",
                    "scan_pos": 50,
                    "heart_rate": 74,
                }
            )
            server._device_state.pop("voltage_override", None)
            server._recalculate_telemetry(server._device_state)
        self.client = server.app.test_client()

    def test_static_frontend_assets(self) -> None:
        with self.client.get("/") as idx:
            self.assertEqual(idx.status_code, 200)
            self.assertIn("veinCanvas", idx.get_data(as_text=True))

        with self.client.get("/style.css") as css:
            self.assertEqual(css.status_code, 200)
            self.assertIn("#060a12", css.get_data(as_text=True))

        with self.client.get("/scanner_sim.js") as js:
            self.assertEqual(js.status_code, 200)
            js_text = js.get_data(as_text=True)
            for mode in ("clinical_green", "natural_skin", "thermal"):
                self.assertIn(mode, js_text)

    def test_initial_state_schema(self) -> None:
        resp = self.client.get("/api/state")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        expected_keys = {
            "laser_active",
            "intensity",
            "depth_mm",
            "mode",
            "scan_pos",
            "heart_rate",
            "voltage",
            "current_ma",
            "esp32_online",
        }
        self.assertEqual(set(data.keys()), expected_keys)
        self.assertFalse(data["esp32_online"])
        self.assertTrue(1.2 <= data["depth_mm"] <= 8.5)

    def test_control_updates_depth_and_current(self) -> None:
        high = self.client.post(
            "/api/control",
            json={"intensity": 100, "laser_active": True, "mode": "thermal", "scan_pos": 85},
        )
        self.assertEqual(high.status_code, 200)
        high_data = high.get_json()
        self.assertEqual(high_data["depth_mm"], 8.5)
        self.assertEqual(high_data["current_ma"], 472)
        self.assertEqual(high_data["mode"], "thermal")
        self.assertEqual(high_data["scan_pos"], 85)

        off = self.client.post(
            "/api/control",
            json={"intensity": 0, "laser_active": False},
        )
        self.assertEqual(off.status_code, 200)
        off_data = off.get_json()
        self.assertEqual(off_data["depth_mm"], 1.2)
        self.assertEqual(off_data["current_ma"], 0)

    def test_esp32_online_window_expires_after_4_seconds(self) -> None:
        esp_resp = self.client.post(
            "/api/control",
            json={"source": "esp32", "intensity": 60},
        )
        self.assertEqual(esp_resp.status_code, 200)
        self.assertTrue(esp_resp.get_json()["esp32_online"])

        # Simulate elapsed time past the 4-second ESP32 heartbeat timeout
        with server._state_lock:
            server._last_esp32_seen = time.monotonic() - 4.5

        after_timeout = self.client.get("/api/state").get_json()
        self.assertFalse(after_timeout["esp32_online"])


if __name__ == "__main__":
    unittest.main()
