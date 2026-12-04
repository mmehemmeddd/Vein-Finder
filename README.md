# VeinOptix Pro — 630nm NIR Subcutaneous Vein Visualization System

> **Team:** VenoTech  
> **Arxitektura:** 2-Sütunlu Tibbi Web Dashboard (`#090d16` / `#111827` / `#10b981`) + Perlin/fBm Real NIR Optik Vizuallaşdırma + Telefon Giroskopu (`/sensor`) + ESP32 Wi-Fi Aparat İnteqrasiyası

---

## Layihə Strukturu

```text
veinoptix-sim-system/
├── backend/
│   ├── server.py                  # Flask REST API (5s ESP32 status, /api/state, /api/control, /sensor)
│   ├── vision_engine.py           # Lucas-Kanade Optical Flow + 630nm Centroid + CLAHE/Frangi
│   └── requirements.txt           # flask, flask-cors, opencv-python, numpy
├── frontend/
│   ├── index.html                 # 72% Optik Pəncərə (<canvas id="nirCanvas">) + 28% İdarəetmə Paneli
│   ├── style.css                  # Qaranlıq tibbi-texniki dizayn (#090d16, #111827, #10b981)
│   ├── nir_optics.js              # Perlin/fBm real NIR görüntü mühərriki (nəbzsiz, mouse-suz)
│   └── sensor.html                # Telefonun giroskop səhifəsi (25 Hz, "Mərkəzlə" düyməsi)
├── esp32_firmware/
│   └── vein_esp32.ino             # ESP32 Wi-Fi firmware (GPIO 25/34/26)
└── tests/
    └── test_server.py             # Avtomatlaşdırılmış API və Computer Vision testləri
```

---

## Əsas Xüsusiyyətlər

- **Sol Sütun (72% — Real Optik Skaner Pəncərəsi):** Yalnız incə künc çərçivə işarələri olan `<canvas id="nirCanvas">`. Yumşaq kənarlı 1W LED işıq dairəsi, Perlin/fBm damar şaxələnməsi, `Subsurface Scattering`, dəri məsamələri, sensor dənəvərliyi (`film grain`), **sıfır nəbz animasiyası** və **sıfır mouse mövqe idarəsi**.
- **Sağ Sütun (28% — Aparat İdarəetmə & Telemetriya Paneli):**
  - *ESP32 Bağlantı Kartı:* Real vaxtda `ESP32: QOŞULUB` / `ESP32: GÖZLƏNİLİR` (5 saniyəlik taymer), Wi-Fi IP və `/sensor` keçidi.
  - *2 Optik Görünüş Rejimi:* `Raw NIR (Xam İnfraqırmızı)` və `Clinical Green (Yaşıl Proyeksiya)`.
  - *LED Gücü və Dərinlik Sürgüsü (10%–100%):* ESP32 potensiometri ilə sinxron, `Nüfuzetmə dərinliyi: X.X mm` (`1.2–8.5 mm`).
  - *Enerji & Optik Telemetriya:* `Dalğa Uzunluğu: 630 nm`, `Buck-Boost Çıxışı: 4.20 V`, dinamik `LED Cərəyanı: XXX mA`.
  - *Əməliyyat Düymələri:* `Skaneri Yandır / Söndür` və `Kadrı Yüklə (PNG)`.

---

## Başlanğıc

```bash
pip install -r backend/requirements.txt
python backend/server.py
```

- **Veb Dashboard:** `http://127.0.0.1:5000`
- **Telefon Giroskopu:** `http://<KOMPÜTERİN_IP_ÜNVANI>:5000/sensor`

---

## Testlərin İcrası

```bash
python -m unittest discover -s tests -v
```
