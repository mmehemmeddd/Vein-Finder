# VEINOPTIX CLINICAL OS v4.2 — NIR Optical Subcutaneous Vein Scanner

> **Team:** VenoTech  
> **Arxitektura:** Python Flask + OpenCV (`CLAHE 8x8` + `Frangi/Top-Hat` + Lucas-Kanade Optical Flow & 630nm Red-Spot Centroid Tracking) + High-DPI Clinical Console + Smartphone Gyroscope (`/sensor`) + ESP32 Hardware Integration  
> **Qeyd:** Skan sahəsinin mövqeyi (`scan_x`, `scan_y`) mouse ilə deyil, yalnız fiziki hərəkət (`GET /sensor` telefon giroskopu və ya `backend/vision_engine.py` optik izləməsi) ilə idarə olunur.

---

## Layihə Strukturu

```text
veinoptix-sim-system/
├── backend/
│   ├── server.py                  # Flask REST API (/api/state, /api/control, /sensor, /api/vision/*)
│   ├── vision_engine.py           # Lucas-Kanade Optical Flow + 630nm Centroid + CLAHE/Frangi
│   └── requirements.txt           # flask, flask-cors, opencv-python, numpy
├── frontend/
│   ├── index.html                 # 100vw x 100vh FDA Class II tipli Klinik Konsol
│   ├── style.css                  # Tibbi diaqnostika teması + tam ekran düzülüş
│   ├── scanner_sim.js             # Fotorealistik subdermal görüntü, PPG, TARGET LOCKED, Web Audio
│   └── sensor.html                # Telefonun DeviceOrientation giroskop linki (GET /sensor)
├── esp32_firmware/
│   └── vein_esp32.ino             # ESP32 Wi-Fi firmware (GPIO 25/34/26, 100ms telemetriya)
├── tests/
│   └── test_server.py             # Avtomatlaşdırılmış API + Computer Vision testləri
├── .gitignore
└── README.md
```

---

## Əsas Klinik İmkanlar

1. **Klinik Konsol (`100vw x 100vh`, F11 Tam Ekran):**
   - Üst klinik başlıq: `VEINOPTIX CLINICAL OS v4.2`, `OPTICAL HEAD: CALIBRATED`, `630nm / 850nm DUAL-NIR`, `SCAN-ID: #CLN-8042`, canlı saat, `ESP32 TELEMETRY: ACTIVE` və Web Audio səslərini açıb-bağlama düyməsi.
2. **Fotorealistik Subdermal Görüntü & Avtomatik Venipunktura (`TARGET LOCKED`):**
   - Təbii epidermal məsamə və işıq sınması teksturası, kənarlarda optik linza vinyeti və Gaussian fokus bulanıqlığı.
   - *Vena cephalica*, *Vena basilica* və *Vena mediana cubiti* anatomiyası (`1.4–3.8 mm` diametr, `1.5–8.0 mm` dərinlik).
   - Başlıq `1.5` saniyə sabit qaldıqda ən düz və qalın damar seqmentini kilidləyərək `TARGET LOCKED | Ø X.X mm | DEPTH: Y.Y mm | OPTIMAL ACCESS` nişangahını göstərir.
3. **Canlı PPG Dalğa Qrafiki (`74 BPM`, `SpO2 / Hb Contrast: 98%`):**
   - Real vaxtda axan yaşıl Fotopletizmoqram (PPG) dalğası və damarlardakı qan axını pulsasiyası ilə tam sinxronizasiya.
4. **3 Xəstəxana Skan Rejimi:**
   - `INVERSE GREEN (Standard Clinical)` (`clinical_green`)
   - `HIGH-CONTRAST B&W (Deep Vessel)` (`bw_contrast`)
   - `DUAL-WAVELENGTH OVERLAY` (`dual_overlay`)
5. **Fiziki Hərəkət (`GET /sensor` + `vision_engine.py`) & Web Audio Siqnalları:**
   - Mouse hərəkət/klik mövqeyi tam ləğv edilib.
   - Telefon giroskopu (`http://<SERVER_IP>:5000/sensor`) və ya kamera optik axını (`Lucas-Kanade` + `630nm Red-Spot Centroid`) ilə real vaxtda 2D hərəkət.
   - Web Audio API klinik "bip" siqnalları (işə düşmə, rejim dəyişmə, `TARGET LOCKED`).
6. **ZK-SJVA-4X Güc & Optik Termik Monitoru:**
   - `4.20 V`, dinamik `mA` cərəyanı və `LED Optical Temp: 36.8°C`.

---

## Başlanğıc

```bash
pip install -r backend/requirements.txt
python backend/server.py
```

- **Klinik Konsol (Brauzerdə `F11` tam ekran):** `http://127.0.0.1:5000`
- **Telefon Giroskop Linki:** `http://<KOMPÜTERİN_IP_ÜNVANI>:5000/sensor`

---

## ESP32 Aparat Bağlantısı (`esp32_firmware/vein_esp32.ino`)

| Pin | Funksiya | İzah |
| :--- | :--- | :--- |
| **GPIO 25** | PWM Çıxışı | 1W 630nm Qırmızı LED MOSFET/tranzistor gücü |
| **GPIO 34** | Potensiometr (ADC1) | Penetrasiya dərinliyi (`1.2mm - 8.5mm`) və fokus kəskinliyi |
| **GPIO 26** | Düymə (`INPUT_PULLUP`) | Qısa basış: 3 rejim arasında keçid; 2s basılı saxlama: ON/OFF |

ESP32 hər **100 ms**-dən bir Wi-Fi üzərindən `/api/control` ünvanına JSON göndərir.

---

## Testlərin İcrası

```bash
python -m unittest discover -s tests -v
```
