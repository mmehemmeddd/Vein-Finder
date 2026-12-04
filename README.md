# VeinOptix Pro 630nm — NIR Optical Subcutaneous Vein Scanner

> **Team:** VenoTech  
> **Arxitektura:** Python Flask REST API + High-DPI HTML5 Canvas Anatomik Damar Simulyasiyası + ESP32 Wi-Fi Aparat İnteqrasiyası  
> **Qeyd:** Sistemdə heç bir kamera (`webcam` / `OpenCV`) istifadə olunmur; bütün anatomik toxuma və dərialtı venoz şəbəkə real vaxtda procedural olaraq modelləşdirilir.

---

## Layihə Strukturu

```text
veinoptix-sim-system/
├── backend/
│   ├── server.py                  # Flask REST API + statik fayl serveri
│   └── requirements.txt           # flask, flask-cors
├── frontend/
│   ├── index.html                 # Tibbi diaqnostika cihazı interfeysi
│   ├── style.css                  # Qaranlıq laboratoriya + glassmorphism dizayn
│   └── scanner_sim.js             # Anatomik ön qol, damar şəbəkəsi və 630nm spotlight mühərriki
├── esp32_firmware/
│   └── vein_esp32_wifi.ino        # ESP32 Wi-Fi + potensiometr + düymə + MOSFET PWM firmware
├── tests/
│   └── test_server.py             # Avtomatlaşdırılmış REST API və telemetriya testləri
├── .gitignore
└── README.md
```

---

## Əsas İmkanlar

- **Hiper-Realistik Anatomik Ön Qol (Bilək → Dirsək İçi):**
  - 3D silindrik işıq-kölgə həcmi, epidermal məsamə teksturası və anatomik bükümlər.
  - Kubik Bezier əyriləri ilə qurulmuş əsas venalar (**V. Cephalica**, **V. Basilica**, **V. Mediana Cubiti**, **V. Mediana Antebrachii**), dərin əzələ venaları və incə kapilyar şaxələnmələr.
  - Dərinlik qatları (`1.2 mm – 8.5 mm`): işıq gücü artırıldıqca daha dərindəki nazik damarlar tədricən aydınlaşır.
  - `74 BPM` ürək ritmi ilə sinxronlaşan nəbz pulsasiyası və venoz qan axını animasiyası.
- **Yumşaq Kənarlı 630nm Optik Spotlight & 3 Görünüş Rejimi:**
  1. `clinical_green` — Skan zonasında tündləşmiş fon üzərində parlaq fosforlu yaşıl damarlar.
  2. `natural_skin` — Real dəri rəngi üzərində 630nm qırmızı LED parıltısı altında tünd mavi-bənövşəyi damar kölgələri.
  3. `thermal` — Qan axını intensivliyinə uyğun qırmızı–narıncı–sarı istilik xəritəsi.
- **Tam ESP32 Real Vaxt İdarəsi:**
  - Hər `200 ms`-dən bir `/api/state` sinxronizasiyası; ESP32 son 4 saniyə ərzində sorğu göndərdikdə interfeys avtomatik `ESP32 HARDWARE: ONLINE` rejiminə keçir.

---

## Başlanğıc (Kompüterdə İşə Salma)

1. Asılılıqları quraşdırın:
   ```bash
   pip install -r backend/requirements.txt
   ```
2. Serveri başladın:
   ```bash
   python backend/server.py
   ```
3. Brauzerdə açın:
   ```text
   http://127.0.0.1:5000
   ```

---

## REST API Endpoint-ləri

- **`GET /`** — Veb interfeysi (`frontend/index.html`) servis edir.
- **`GET /api/state`** — Cari cihaz vəziyyətini JSON olaraq qaytarır (`laser_active`, `intensity`, `depth_mm`, `mode`, `scan_pos`, `heart_rate`, `voltage`, `current_ma`, `esp32_online`).
- **`POST /api/control`** — Veb interfeys və ya ESP32-dən gələn `laser_active`, `intensity`, `mode`, `scan_pos` dəyərlərini yeniləyir; `depth_mm` (`1.2–8.5 mm`) və `current_ma` göstəricilərini avtomatik hesablayır.

---

## ESP32 Aparat Bağlantısı (`esp32_firmware/vein_esp32_wifi.ino`)

| ESP32 Pin | Funksiya | İzah |
| :--- | :--- | :--- |
| **GPIO 25** | PWM Çıxışı | 1W 630nm Qırmızı LED MOSFET/tranzistor sürücüsü (5 kHz, 8-bit) |
| **GPIO 34** | Analoq Giriş (ADC1) | Potensiometr — həm LED parlaqlığını, həm ekrandakı skan dərinliyini idarə edir |
| **GPIO 26** | Rəqəmsal Giriş (`INPUT_PULLUP`) | Qısa basış: 3 rejim arasında keçid; 2 san basılı saxlama: Skaner ON/OFF |

ESP32 kodunu yükləməzdən əvvəl `vein_esp32_wifi.ino` faylındakı `WIFI_SSID`, `WIFI_PASSWORD` və `SERVER_IP` dəyişənlərini öz şəbəkənizə uyğun yeniləyin.

---

## Testlərin İcrası

```bash
python -m unittest discover -s tests -v
```
