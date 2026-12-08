from __future__ import annotations

import os
import threading
import time
from typing import Any

import cv2
import numpy as np


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


class OpticalVisionEngine:
    """
    Computer Vision tracker and subcutaneous vein enhancer for VeinOptix Pro 630nm.

    Combines:
      1. Sparse Lucas-Kanade Optical Flow on epidermal skin texture.
      2. 630nm Red LED Spot Centroid Tracking (HSV + RGB redness fusion).
      3. CLAHE (8x8) + Multi-scale Black Top-Hat + 2D Hessian Frangi Vesselness filter.
    """

    def __init__(self, camera_index: int | None = None) -> None:
        env_cam = os.environ.get("VEINOPTIX_CAMERA_INDEX", "0")
        self.camera_index = camera_index if camera_index is not None else int(env_cam)

        self._lock = threading.Lock()
        self._running = False
        self._thread: threading.Thread | None = None

        # Lucas-Kanade state
        self._prev_gray: np.ndarray | None = None
        self._prev_pts: np.ndarray | None = None
        self._lk_frame_counter = 0

        # Red-spot centroid state
        self._prev_centroid: tuple[float, float] | None = None

        # Latest optical telemetry
        self._scan_x: float = 50.0
        self._scan_y: float = 50.0
        self._dx: float = 0.0
        self._dy: float = 0.0
        self._red_spot_detected: bool = False
        self._red_spot_norm: tuple[float, float] = (50.0, 50.0)
        self._tracking_mode: str = "standby"
        self._camera_online: bool = False
        self._vein_confidence: float = 0.0
        self._last_frame_ts: float | None = None
        self._last_external_ts: float | None = None

        # Processed CLAHE + Frangi/Top-Hat PNG bytes
        self._latest_vein_map_png: bytes | None = None

        # Prebuilt reusable OpenCV kernels & CLAHE
        self._clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8))
        self._morph_open_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        self._morph_close_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        self._tophat_kernels = [
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)) for k in (9, 15, 23)
        ]

    def start_background_capture(self) -> None:
        if self._running:
            return
        if os.environ.get("VEINOPTIX_DISABLE_CAMERA", "0") == "1":
            return
        self._running = True
        self._thread = threading.Thread(target=self._capture_loop, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._running = False
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=1.5)

    def reset_origin(self, x: float = 50.0, y: float = 50.0) -> tuple[float, float]:
        with self._lock:
            self._scan_x = _clamp(float(x), 0.0, 100.0)
            self._scan_y = _clamp(float(y), 0.0, 100.0)
            self._dx = 0.0
            self._dy = 0.0
            self._prev_centroid = None
            self._prev_pts = None
            self._prev_gray = None
            return round(self._scan_x, 2), round(self._scan_y, 2)

    def set_external_position(
        self,
        scan_x: float,
        scan_y: float,
        dx: float = 0.0,
        dy: float = 0.0,
        tracking_mode: str = "gyro",
    ) -> None:
        with self._lock:
            self._scan_x = _clamp(float(scan_x), 0.0, 100.0)
            self._scan_y = _clamp(float(scan_y), 0.0, 100.0)
            self._dx = float(dx)
            self._dy = float(dy)
            self._tracking_mode = tracking_mode
            self._last_external_ts = time.monotonic()

    def get_telemetry(self) -> dict[str, Any]:
        with self._lock:
            now = time.monotonic()
            cam_live = self._camera_online and (
                self._last_frame_ts is not None and (now - self._last_frame_ts) <= 3.0
            )
            gyro_live = (
                self._last_external_ts is not None and (now - self._last_external_ts) <= 4.0
            )
            active_mode = (
                self._tracking_mode
                if (cam_live or gyro_live)
                else "standby"
            )
            return {
                "scan_x": round(self._scan_x, 2),
                "scan_y": round(self._scan_y, 2),
                "dx": round(self._dx, 3),
                "dy": round(self._dy, 3),
                "red_spot_detected": self._red_spot_detected,
                "red_spot_x": round(self._red_spot_norm[0], 2),
                "red_spot_y": round(self._red_spot_norm[1], 2),
                "tracking_mode": active_mode,
                "camera_online": cam_live,
                "gyro_online": gyro_live,
                "vein_confidence": round(self._vein_confidence, 3),
            }

    def get_latest_vein_map_png(self) -> bytes | None:
        with self._lock:
            return self._latest_vein_map_png

    def _capture_loop(self) -> None:
        if hasattr(cv2, "setLogLevel"):
            cv2.setLogLevel(0)

        cap = cv2.VideoCapture(self.camera_index)
        if not cap or not cap.isOpened():
            if cap:
                cap.release()
            with self._lock:
                self._camera_online = False
                self._tracking_mode = "standby"
            return

        cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
        cap.set(cv2.CAP_PROP_FPS, 30)

        consecutive_failures = 0
        try:
            while self._running:
                ok, frame = cap.read()
                if not ok or frame is None:
                    consecutive_failures += 1
                    with self._lock:
                        self._camera_online = False
                    if consecutive_failures >= 15:
                        break
                    time.sleep(0.1)
                    continue

                consecutive_failures = 0
                self.process_frame(frame, is_live_camera=True)
                time.sleep(0.015)
        finally:
            cap.release()
            with self._lock:
                self._camera_online = False

    def _track_red_spot_centroid(
        self, bgr_frame: np.ndarray
    ) -> tuple[tuple[float, float] | None, np.ndarray]:
        """Locate 630nm red LED spot centroid while rejecting normal warm skin tones."""
        hsv = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2HSV)
        mask_low = cv2.inRange(hsv, np.array([0, 135, 135]), np.array([7, 255, 255]))
        mask_high = cv2.inRange(hsv, np.array([172, 135, 135]), np.array([180, 255, 255]))
        hsv_red = cv2.bitwise_or(mask_low, mask_high)

        b, g, r = cv2.split(bgr_frame)
        max_gb = np.maximum(g, b)
        red_excess = cv2.subtract(r, max_gb)
        _, rgb_red = cv2.threshold(red_excess, 65, 255, cv2.THRESH_BINARY)
        _, r_bright = cv2.threshold(r, 185, 255, cv2.THRESH_BINARY)
        rgb_red = cv2.bitwise_and(rgb_red, r_bright)

        combined = cv2.bitwise_or(hsv_red, rgb_red)
        combined = cv2.morphologyEx(combined, cv2.MORPH_OPEN, self._morph_open_kernel)
        combined = cv2.morphologyEx(combined, cv2.MORPH_CLOSE, self._morph_close_kernel)

        contours, _ = cv2.findContours(combined, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        best_centroid: tuple[float, float] | None = None
        best_area = 24.0

        for cnt in contours:
            area = cv2.contourArea(cnt)
            if area > best_area:
                moments = cv2.moments(cnt)
                if moments["m00"] > 1e-5:
                    best_area = area
                    best_centroid = (
                        float(moments["m10"] / moments["m00"]),
                        float(moments["m01"] / moments["m00"]),
                    )

        return best_centroid, combined

    def _track_lucas_kanade_flow(
        self, gray_frame: np.ndarray
    ) -> tuple[float, float, bool]:
        """Compute robust median skin-texture displacement via Lucas-Kanade optical flow."""
        h, w = gray_frame.shape[:2]
        lk_dx = 0.0
        lk_dy = 0.0
        flow_valid = False

        if self._prev_gray is not None and self._prev_pts is not None and len(self._prev_pts) >= 6:
            next_pts, status, _ = cv2.calcOpticalFlowPyrLK(
                self._prev_gray,
                gray_frame,
                self._prev_pts,
                None,
                winSize=(21, 21),
                maxLevel=3,
                criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 20, 0.03),
            )

            if next_pts is not None and status is not None:
                good_mask = status.reshape(-1) == 1
                p0 = self._prev_pts.reshape(-1, 2)[good_mask]
                p1 = next_pts.reshape(-1, 2)[good_mask]

                in_bounds = (
                    (p1[:, 0] >= 0)
                    & (p1[:, 0] < w)
                    & (p1[:, 1] >= 0)
                    & (p1[:, 1] < h)
                )
                p0 = p0[in_bounds]
                p1 = p1[in_bounds]

                if len(p1) >= 4:
                    deltas = p1 - p0
                    med_x = float(np.median(deltas[:, 0]))
                    med_y = float(np.median(deltas[:, 1]))

                    # MAD outlier rejection
                    mad_x = float(np.median(np.abs(deltas[:, 0] - med_x)))
                    mad_y = float(np.median(np.abs(deltas[:, 1] - med_y)))
                    inliers = (
                        (np.abs(deltas[:, 0] - med_x) <= max(2.5, 2.5 * mad_x))
                        & (np.abs(deltas[:, 1] - med_y) <= max(2.5, 2.5 * mad_y))
                    )
                    if np.any(inliers):
                        lk_dx = float(np.mean(deltas[inliers, 0]))
                        lk_dy = float(np.mean(deltas[inliers, 1]))
                        flow_valid = True
                        self._prev_pts = p1[inliers].reshape(-1, 1, 2)
                    else:
                        self._prev_pts = p1.reshape(-1, 1, 2)
                else:
                    self._prev_pts = None
            else:
                self._prev_pts = None

        self._lk_frame_counter += 1
        if (
            self._prev_pts is None
            or len(self._prev_pts) < 20
            or (self._lk_frame_counter % 15 == 0)
        ):
            features = cv2.goodFeaturesToTrack(
                gray_frame,
                maxCorners=90,
                qualityLevel=0.015,
                minDistance=12,
                blockSize=7,
            )
            if features is not None and len(features) > 0:
                self._prev_pts = features

        self._prev_gray = gray_frame.copy()
        return lk_dx, lk_dy, flow_valid

    def _compute_clahe_frangi_tophat(
        self, bgr_frame: np.ndarray
    ) -> tuple[np.ndarray, float]:
        """Extract subcutaneous veins using CLAHE (8x8) + multi-scale Top-Hat + 2D Frangi."""
        b, g, r = cv2.split(bgr_frame)
        # Hemoglobin contrast channel (weighted green + red/NIR)
        vascular_ch = cv2.addWeighted(g, 0.72, r, 0.28, 0)

        # Suppress harsh specular glare before enhancement
        glare_mask = (vascular_ch > 246).astype(np.uint8) * 255
        if np.count_nonzero(glare_mask) > 0 and np.count_nonzero(glare_mask) < vascular_ch.size * 0.25:
            vascular_ch = cv2.inpaint(vascular_ch, glare_mask, 3, cv2.INPAINT_TELEA)

        # 1. Local contrast enhancement: CLAHE (8x8)
        clahe_img = self._clahe.apply(vascular_ch)
        smoothed = cv2.GaussianBlur(clahe_img, (5, 5), 0.9)

        # 2. Multi-scale Black Top-Hat for dark vascular troughs
        tophat_acc = np.zeros_like(smoothed, dtype=np.float32)
        for kernel in self._tophat_kernels:
            th = cv2.morphologyEx(smoothed, cv2.MORPH_BLACKHAT, kernel).astype(np.float32)
            tophat_acc = np.maximum(tophat_acc, th)

        th_max = float(np.max(tophat_acc))
        tophat_norm = tophat_acc / th_max if th_max > 1e-5 else tophat_acc

        # 3. 2D Multi-scale Hessian Frangi Vesselness
        img_f = clahe_img.astype(np.float32) / 255.0
        frangi_acc = np.zeros_like(img_f, dtype=np.float32)
        beta = 0.5

        for sigma in (1.5, 2.5, 4.0):
            ksize = int(2 * round(3 * sigma) + 1)
            blurred = cv2.GaussianBlur(img_f, (ksize, ksize), sigma)
            scale = sigma * sigma

            lxx = cv2.Sobel(blurred, cv2.CV_32F, 2, 0, ksize=3) * scale
            lyy = cv2.Sobel(blurred, cv2.CV_32F, 0, 2, ksize=3) * scale
            lxy = cv2.Sobel(blurred, cv2.CV_32F, 1, 1, ksize=3) * scale

            diff = lxx - lyy
            disc = np.sqrt(diff * diff + 4.0 * lxy * lxy)
            mu1 = 0.5 * (lxx + lyy + disc)
            mu2 = 0.5 * (lxx + lyy - disc)

            swap = np.abs(mu1) > np.abs(mu2)
            lambda1 = np.where(swap, mu2, mu1)
            lambda2 = np.where(swap, mu1, mu2)

            rb = np.abs(lambda1) / (np.abs(lambda2) + 1e-6)
            s2 = lambda1 * lambda1 + lambda2 * lambda2
            c_val = max(float(np.percentile(np.sqrt(s2), 95)) * 0.5, 1e-4)

            vesselness = np.where(
                lambda2 > 0.0,
                np.exp(-(rb * rb) / (2.0 * beta * beta))
                * (1.0 - np.exp(-s2 / (2.0 * c_val * c_val))),
                0.0,
            )
            frangi_acc = np.maximum(frangi_acc, vesselness)

        fr_max = float(np.max(frangi_acc))
        frangi_norm = frangi_acc / fr_max if fr_max > 1e-5 else frangi_acc

        # Fuse Frangi vesselness + Black Top-Hat into organic tissue shadow map
        fused = np.clip(0.55 * frangi_norm + 0.45 * tophat_norm, 0.0, 1.0)
        vein_map_u8 = (fused * 255.0).astype(np.uint8)
        vein_map_u8 = cv2.GaussianBlur(vein_map_u8, (3, 3), 0.6)

        confidence = float(np.clip(np.percentile(fused, 97), 0.0, 1.0))
        return vein_map_u8, confidence

    def process_frame(
        self, bgr_frame: np.ndarray, is_live_camera: bool = True
    ) -> dict[str, Any]:
        """
        Process a camera frame through Lucas-Kanade Optical Flow, 630nm Red-Spot
        Centroid Tracking, and CLAHE (8x8) + Frangi/Top-Hat vessel extraction.
        """
        if bgr_frame is None or bgr_frame.size == 0:
            return self.get_telemetry()

        h, w = bgr_frame.shape[:2]
        gray = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2GRAY)

        centroid, _ = self._track_red_spot_centroid(bgr_frame)
        vein_map_u8, vein_conf = self._compute_clahe_frangi_tophat(bgr_frame)
        ok_png, png_buf = cv2.imencode(".png", vein_map_u8)

        with self._lock:
            lk_dx, lk_dy, flow_valid = self._track_lucas_kanade_flow(gray)

            red_dx = 0.0
            red_dy = 0.0
            red_valid = False
            if centroid is not None:
                cx, cy = centroid
                self._red_spot_detected = True
                self._red_spot_norm = (
                    _clamp((cx / max(1, w)) * 100.0, 0.0, 100.0),
                    _clamp((cy / max(1, h)) * 100.0, 0.0, 100.0),
                )
                if self._prev_centroid is not None:
                    red_dx = cx - self._prev_centroid[0]
                    red_dy = cy - self._prev_centroid[1]
                    red_valid = True
                self._prev_centroid = (cx, cy)
            else:
                self._red_spot_detected = False
                self._prev_centroid = None

            # Combine optical motion vectors (device motion relative to skin)
            # Skin moving left (-lk_dx) means handheld device moved right (+dx).
            dev_lk_dx = -lk_dx if flow_valid else 0.0
            dev_lk_dy = -lk_dy if flow_valid else 0.0

            lk_mag = float(np.hypot(dev_lk_dx, dev_lk_dy))
            red_mag = float(np.hypot(red_dx, red_dy))

            if flow_valid and red_valid:
                # If spot tracks across stationary background, blend centroid motion;
                # if camera moves with the LED over skin, optical flow leads.
                if red_mag > 0.8 and lk_mag < 0.6:
                    dx_px, dy_px = red_dx, red_dy
                    self._tracking_mode = "red_centroid"
                elif lk_mag > 0.6 and red_mag < 0.5:
                    dx_px, dy_px = dev_lk_dx, dev_lk_dy
                    self._tracking_mode = "lk_flow"
                else:
                    dx_px = 0.6 * dev_lk_dx + 0.4 * red_dx
                    dy_px = 0.6 * dev_lk_dy + 0.4 * red_dy
                    self._tracking_mode = "lk_flow+red_centroid"
            elif flow_valid:
                dx_px, dy_px = dev_lk_dx, dev_lk_dy
                self._tracking_mode = "lk_flow"
            elif red_valid:
                dx_px, dy_px = red_dx, red_dy
                self._tracking_mode = "red_centroid"
            else:
                dx_px, dy_px = 0.0, 0.0
                self._tracking_mode = "ready"

            # Micro-jitter deadband (0.35 px)
            if abs(dx_px) < 0.35:
                dx_px = 0.0
            if abs(dy_px) < 0.35:
                dy_px = 0.0

            # Convert pixel displacement vector to normalized forearm coordinates [0..100]
            scale_x = 100.0 / max(1, w)
            scale_y = 100.0 / max(1, h)
            self._dx = dx_px
            self._dy = dy_px
            self._scan_x = _clamp(self._scan_x + dx_px * scale_x * 1.35, 0.0, 100.0)
            self._scan_y = _clamp(self._scan_y + dy_px * scale_y * 1.35, 0.0, 100.0)

            self._vein_confidence = vein_conf
            self._camera_online = is_live_camera
            self._last_frame_ts = time.monotonic()
            if ok_png:
                self._latest_vein_map_png = png_buf.tobytes()

            return {
                "scan_x": round(self._scan_x, 2),
                "scan_y": round(self._scan_y, 2),
                "dx": round(self._dx, 3),
                "dy": round(self._dy, 3),
                "red_spot_detected": self._red_spot_detected,
                "red_spot_x": round(self._red_spot_norm[0], 2),
                "red_spot_y": round(self._red_spot_norm[1], 2),
                "tracking_mode": self._tracking_mode,
                "camera_online": self._camera_online,
                "vein_confidence": round(self._vein_confidence, 3),
            }
