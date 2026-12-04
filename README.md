# VeinOptix NIR-630nm — Raw Optical Subcutaneous Sensor Feed

> **Team:** VenoTech  
> **Konsept:** Minimalist tam qara (`#000000`) `100vw x 100vh` optik NIR sensor görüntüsü (`<canvas id="nirFeed">`), telefon giroskopu (`/sensor`, 25 Hz) + `vision_engine.py` optik axın izləməsi və ESP32 Wi-Fi aparat nəzarəti.

---

## Layihə Strukturu

```text
veinoptix-sim-system/
├── backend/
│   ├── server.py                  # Flask REST API (/api/state, /api/control, /sensor, /api/vision/*)
│   ├── vision_engine.py           # Lucas-Kanade Optical Flow + 630nm Centroid + CLAHE/Frangi
│   └── requirements.txt           # flask, flask-cors, opencv-python, numpy
├── frontend/
│   ├── index.html                 # Tam ekran #000000 yalnız <canvas id="nirFeed"> + NIR-630nm | GAIN
│   ├── style.css                  # Minimalist tam ekran stil
│   ├── nir_optics.js              # Perlin/fBm damar şəbəkəsi, SSS bulanıqlığı, film grain, 2 rejim
│   └── sensor.html                # Telefon giroskopu (25 Hz, yalnız "Mərkəzlə" düyməsi)
├── esp32_firmware/
│   └── vein_esp32.ino             # ESP32 Wi-Fi firmware (GPIO 25/34/26)
└── tests/
    └── test_server.py             # Avtomatlaşdırılmış API və Computer Vision testləri
```

---

## Rejimlər & Optik Mühərrik (`frontend/nir_optics.js`)

- **Rejim 1 — `raw_nir` (Raw NIR Monochrome):** Tutqun ağ-boz dəri içində dərin kömür rəngli damar kölgələri, dəri qırışları, məsamələr, subsurface scattering və canlı CMOS sensor dənəvərliyi.
- **Rejim 2 — `green_projection` (Green Vein Projection):** Tünd qara-yaşıl fonda fosforlu yaşıl dərialtı damar konturları.
- **Nəbz animasiyası yoxdur:** Damarlar sabit subdermal kölgələr kimi görünür; skan zonası xaricində ekran tam `#000000` qaranlıqda qalır.
- **Mouse-suz hərəkət:** Skan şüası yalnız `/sensor` (25 Hz telefon giroskopu), kamera optik izləməsi və ya ESP32 koordinatları ilə hərəkət edir.

---

## Başlanğıc

```bash
pip install -r backend/requirements.txt
python backend/server.py
```

- **NIR Optik Ekran (`F11` Tam Ekran):** `http://127.0.0.1:5000`
- **Telefon Giroskopu (`25 Hz`, yalnız `"Mərkəzlə"` düyməsi):** `http://<KOMPÜTERİN_IP_ÜNVANI>:5000/sensor`

---

## ESP32 Aparat Bağlantısı (`esp32_firmware/vein_esp32.ino`)

| Pin | Funksiya | İzah |
| :--- | :--- | :--- |
| **GPIO 25** | PWM Çıxışı | 1W 630nm Qırmızı LED MOSFET/tranzistor PWM gücü (`0–255`) |
| **GPIO 34** | Potensiometr (ADC1) | Nüfuzetmə dərinliyi (`1.2mm – 8.5mm`) və `GAIN` (`0–100%`) |
| **GPIO 26** | Düymə (`INPUT_PULLUP`) | Qısa basış: `raw_nir` ↔ `green_projection`; 2s basış: LED ON/OFF |

---

## Testlərin İcrası

```bash
python -m unittest discover -s tests -v
```
