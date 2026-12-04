/*
 * ============================================================================
 * VEINOPTIX CLINICAL OS v4.2 - ESP32 Hardware Controller Firmware
 * Team: VenoTech
 *
 * Pinout:
 *   - GPIO 25 : 1W 630nm Red LED Array MOSFET/Transistor Gate (PWM Output)
 *   - GPIO 34 : Potentiometer (ADC1 Input, 0-3.3V)
 *                 * Controls physical 1W LED PWM power AND screen penetration depth
 *                   (1.2 mm - 8.5 mm) + optical focus sharpness.
 *   - GPIO 26 : Clinical Mode / Power Push Button (INPUT_PULLUP -> Active LOW)
 *                 * Short press (< 2.0s) : Cycle 3 hospital scan modes
 *                   ("clinical_green" -> "bw_contrast" -> "dual_overlay")
 *                 * Long press  (>= 2.0s): Toggle optical emitter ON / OFF
 *
 * Streams JSON to http://<SERVER_IP>:5000/api/control every 100ms over Wi-Fi.
 * Compatible with both ESP32 Arduino Core 2.x and 3.x.
 * ============================================================================
 */

#include <WiFi.h>
#include <WiFiClient.h>
#include <HTTPClient.h>

// ===================== USER CONFIGURATION =====================
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* SERVER_IP     = "192.168.139.145";  // Computer LAN IP running server.py
const uint16_t SERVER_PORT = 5000;
// ==============================================================

// Hardware Pins
constexpr uint8_t PIN_LED_PWM = 25;
constexpr uint8_t PIN_POT_ADC = 34;
constexpr uint8_t PIN_BUTTON  = 26;

// PWM Settings
constexpr uint32_t PWM_FREQ_HZ         = 5000;
constexpr uint8_t  PWM_RESOLUTION_BITS = 8;    // 0 - 255
constexpr uint8_t  PWM_CHANNEL         = 0;    // ESP32 Core 2.x

// Timing Constants (100ms Wi-Fi control telemetry cadence)
constexpr unsigned long CONTROL_POST_INTERVAL_MS = 100;
constexpr unsigned long DEBOUNCE_MS              = 35;
constexpr unsigned long LONG_PRESS_MS            = 2000;
constexpr unsigned long WIFI_RETRY_INTERVAL_MS   = 5000;

// 3 Hospital Scan Modes
const char* MODES[] = {
  "clinical_green",
  "bw_contrast",
  "dual_overlay"
};
constexpr uint8_t MODE_COUNT = sizeof(MODES) / sizeof(MODES[0]);

// Controller State
bool     laserActive       = true;
uint8_t  modeIndex         = 0;
int      currentIntensity  = 72;
float    filteredAdc       = 2950.0f;

// Button Debounce & Press Tracking
bool          lastRawBtnState    = HIGH;
bool          stableBtnState     = HIGH;
unsigned long lastDebounceTime   = 0;
unsigned long buttonPressStartMs = 0;
bool          longPressTriggered = false;

// Network State
WiFiClient    wifiClient;
unsigned long lastControlPostMs  = 0;
unsigned long lastWifiAttemptMs  = 0;

void setupLedPwm() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && (ESP_ARDUINO_VERSION_MAJOR >= 3)
  ledcAttach(PIN_LED_PWM, PWM_FREQ_HZ, PWM_RESOLUTION_BITS);
#else
  ledcSetup(PWM_CHANNEL, PWM_FREQ_HZ, PWM_RESOLUTION_BITS);
  ledcAttachPin(PIN_LED_PWM, PWM_CHANNEL);
#endif
}

void writeLedPwm(uint8_t duty) {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && (ESP_ARDUINO_VERSION_MAJOR >= 3)
  ledcWrite(PIN_LED_PWM, duty);
#else
  ledcWrite(PWM_CHANNEL, duty);
#endif
}

void applyPhysicalLedOutput() {
  if (!laserActive) {
    writeLedPwm(0);
    return;
  }
  long duty = map(currentIntensity, 0, 100, 0, 255);
  duty = constrain(duty, 0, 255);
  writeLedPwm(static_cast<uint8_t>(duty));
}

int readSmoothedIntensity() {
  uint32_t sum = 0;
  constexpr int SAMPLES = 10;
  for (int i = 0; i < SAMPLES; i++) {
    sum += analogRead(PIN_POT_ADC);
  }
  float rawAvg = static_cast<float>(sum) / SAMPLES;
  filteredAdc = (0.76f * filteredAdc) + (0.24f * rawAvg);

  int pct = static_cast<int>((filteredAdc / 4095.0f) * 100.0f + 0.5f);
  return constrain(pct, 0, 100);
}

float computePenetrationMm(int intensityPct) {
  return 1.2f + (static_cast<float>(intensityPct) / 100.0f) * (8.5f - 1.2f);
}

void ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) {
    return;
  }
  unsigned long now = millis();
  if (now - lastWifiAttemptMs < WIFI_RETRY_INTERVAL_MS) {
    return;
  }
  lastWifiAttemptMs = now;
  Serial.printf("[WiFi] Connecting to %s...\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void handleButtonInput() {
  unsigned long now = millis();
  bool rawState = digitalRead(PIN_BUTTON);

  if (rawState != lastRawBtnState) {
    lastDebounceTime = now;
    lastRawBtnState = rawState;
  }

  if ((now - lastDebounceTime) >= DEBOUNCE_MS) {
    if (rawState != stableBtnState) {
      stableBtnState = rawState;
      if (stableBtnState == LOW) {
        buttonPressStartMs = now;
        longPressTriggered = false;
      } else if (!longPressTriggered) {
        // Short press cycles hospital scan mode
        modeIndex = (modeIndex + 1) % MODE_COUNT;
        Serial.printf("[BTN] Mode -> %s\n", MODES[modeIndex]);
      }
    }
  }

  // Long press >= 2 seconds toggles optical emitter ON / OFF
  if (stableBtnState == LOW && !longPressTriggered && (now - buttonPressStartMs) >= LONG_PRESS_MS) {
    longPressTriggered = true;
    laserActive = !laserActive;
    applyPhysicalLedOutput();
    Serial.printf("[BTN] Long press -> Emitter %s\n", laserActive ? "ON" : "OFF");
  }
}

void handlePotentiometerInput() {
  int newIntensity = readSmoothedIntensity();
  bool hitEndpoint = (newIntensity == 0 && currentIntensity != 0) ||
                     (newIntensity == 100 && currentIntensity != 100);

  if (hitEndpoint || abs(newIntensity - currentIntensity) >= 1) {
    currentIntensity = newIntensity;
    applyPhysicalLedOutput();
  }
}

void sendTelemetry100ms() {
  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  HTTPClient http;
  String url = String("http://") + SERVER_IP + ":" + String(SERVER_PORT) + "/api/control";
  http.setReuse(true);
  http.setTimeout(900);

  if (!http.begin(wifiClient, url)) {
    return;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Type", "esp32");

  char payload[192];
  snprintf(
    payload,
    sizeof(payload),
    "{\"source\":\"esp32\",\"laser_active\":%s,\"intensity\":%d,\"depth_mm\":%.1f,\"mode\":\"%s\"}",
    laserActive ? "true" : "false",
    currentIntensity,
    computePenetrationMm(currentIntensity),
    MODES[modeIndex]
  );

  int httpCode = http.POST(String(payload));
  if (httpCode <= 0) {
    Serial.printf("[ESP32] POST error: %s\n", http.errorToString(httpCode).c_str());
  }
  http.end();
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=== VEINOPTIX CLINICAL OS v4.2 - ESP32 Controller (VenoTech) ===");

  pinMode(PIN_BUTTON, INPUT_PULLUP);
  analogReadResolution(12);
  setupLedPwm();

  filteredAdc = static_cast<float>(analogRead(PIN_POT_ADC));
  currentIntensity = readSmoothedIntensity();
  applyPhysicalLedOutput();

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[WiFi] Connecting to %s", WIFI_SSID);

  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - startAttempt) < 10000) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[WiFi] Connected! IP: %s\n", WiFi.localIP().toString().c_str());
  }
}

void loop() {
  ensureWifiConnected();
  handleButtonInput();
  handlePotentiometerInput();

  unsigned long now = millis();
  if ((now - lastControlPostMs) >= CONTROL_POST_INTERVAL_MS) {
    lastControlPostMs = now;
    sendTelemetry100ms();
  }

  delay(5);
}
