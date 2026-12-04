/*
 * ============================================================================
 * VeinOptix Pro 630nm - ESP32 Hardware Controller Firmware
 * Team: VenoTech
 *
 * Pinout:
 *   - GPIO 25 : 1W 630nm Red LED Array MOSFET/Transistor Gate (PWM Output)
 *   - GPIO 34 : Potentiometer Wiper (ADC1 Analog Input, 0-3.3V)
 *   - GPIO 26 : Multi-function Push Button (INPUT_PULLUP -> Active LOW to GND)
 *                 * Short press (< 2.0s) : Cycle 3 scanner display modes
 *                 * Long press  (>= 2.0s): Toggle optical scanner ON / OFF
 *
 * Compatible with both ESP32 Arduino Core 2.x and 3.x.
 * ============================================================================
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <string.h>

// ===================== USER CONFIGURATION =====================
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* SERVER_IP     = "192.168.1.100";   // Computer LAN IP running server.py
const uint16_t SERVER_PORT = 5000;
// ==============================================================

// Hardware Pins
constexpr uint8_t PIN_LED_PWM = 25;
constexpr uint8_t PIN_POT_ADC = 34;
constexpr uint8_t PIN_BUTTON  = 26;

// PWM Settings (1W 630nm LED MOSFET Driver)
constexpr uint32_t PWM_FREQ_HZ         = 5000;
constexpr uint8_t  PWM_RESOLUTION_BITS = 8;    // 0 - 255 duty cycle
constexpr uint8_t  PWM_CHANNEL         = 0;    // Used on ESP32 Core 2.x

// Timing Constants
constexpr unsigned long DEBOUNCE_MS            = 40;
constexpr unsigned long LONG_PRESS_MS          = 2000;
constexpr unsigned long POT_SEND_INTERVAL_MS   = 90;
constexpr unsigned long HEARTBEAT_INTERVAL_MS  = 1500;
constexpr unsigned long WIFI_RETRY_INTERVAL_MS = 5000;

// Scanner Display Modes (matches backend/frontend identifiers)
const char* MODES[] = {
  "clinical_green",
  "natural_skin",
  "thermal"
};
constexpr uint8_t MODE_COUNT = sizeof(MODES) / sizeof(MODES[0]);

// Controller State
bool     laserActive        = true;
uint8_t  modeIndex          = 0;
int      currentIntensity   = 72;
int      lastSentIntensity  = -1;
float    filteredAdc        = 2950.0f;

// Button Debounce & Press Tracking
bool          lastRawBtnState     = HIGH;
bool          stableBtnState      = HIGH;
unsigned long lastDebounceTime    = 0;
unsigned long buttonPressStartMs  = 0;
bool          longPressTriggered  = false;

// Network Timers
unsigned long lastPotSendMs       = 0;
unsigned long lastHeartbeatMs     = 0;
unsigned long lastWifiAttemptMs   = 0;
bool          pendingPotSync      = false;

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
  constexpr int SAMPLES = 12;
  for (int i = 0; i < SAMPLES; i++) {
    sum += analogRead(PIN_POT_ADC);
  }
  float rawAvg = static_cast<float>(sum) / SAMPLES;

  // Exponential moving average to eliminate potentiometer ADC noise
  filteredAdc = (0.78f * filteredAdc) + (0.22f * rawAvg);

  int pct = static_cast<int>((filteredAdc / 4095.0f) * 100.0f + 0.5f);
  return constrain(pct, 0, 100);
}

void syncStateFromServerResponse(const String& body) {
  if (body.length() == 0) return;

  if (body.indexOf("\"laser_active\":true") >= 0 || body.indexOf("\"laser_active\": true") >= 0) {
    laserActive = true;
  } else if (body.indexOf("\"laser_active\":false") >= 0 || body.indexOf("\"laser_active\": false") >= 0) {
    laserActive = false;
  }

  for (uint8_t i = 0; i < MODE_COUNT; i++) {
    String patternCompact = String("\"mode\":\"") + MODES[i] + "\"";
    String patternSpaced  = String("\"mode\": \"") + MODES[i] + "\"";
    if (body.indexOf(patternCompact) >= 0 || body.indexOf(patternSpaced) >= 0) {
      modeIndex = i;
      break;
    }
  }

  applyPhysicalLedOutput();
}

bool sendControlJson(const char* jsonPayload, bool syncResponseState = false) {
  if (WiFi.status() != WL_CONNECTED) {
    return false;
  }

  HTTPClient http;
  String url = String("http://") + SERVER_IP + ":" + String(SERVER_PORT) + "/api/control";
  http.setTimeout(1500);

  if (!http.begin(url)) {
    return false;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Type", "esp32");

  int httpCode = http.POST(String(jsonPayload));
  if (httpCode > 0) {
    if (httpCode == HTTP_CODE_OK && syncResponseState) {
      String responseBody = http.getString();
      syncStateFromServerResponse(responseBody);
    }
    http.end();
    lastHeartbeatMs = millis();
    return (httpCode >= 200 && httpCode < 300);
  }

  Serial.printf("[ESP32] HTTP POST failed, error: %s\n", http.errorToString(httpCode).c_str());
  http.end();
  return false;
}

void pushFullTelemetry(bool includeIntensity, bool includeMode, bool includeLaser) {
  char payload[192];
  int offset = snprintf(payload, sizeof(payload), "{\"source\":\"esp32\"");

  if (includeLaser) {
    offset += snprintf(
      payload + offset,
      sizeof(payload) - offset,
      ",\"laser_active\":%s",
      laserActive ? "true" : "false"
    );
  }

  if (includeIntensity) {
    offset += snprintf(
      payload + offset,
      sizeof(payload) - offset,
      ",\"intensity\":%d",
      currentIntensity
    );
  }

  if (includeMode) {
    offset += snprintf(
      payload + offset,
      sizeof(payload) - offset,
      ",\"mode\":\"%s\"",
      MODES[modeIndex]
    );
  }

  snprintf(payload + offset, sizeof(payload) - offset, "}");
  sendControlJson(payload, false);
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

  Serial.printf("[WiFi] Connecting to %s ...\n", WIFI_SSID);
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
        // Button pressed down
        buttonPressStartMs = now;
        longPressTriggered = false;
      } else {
        // Button released: short press cycles mode if long press did not trigger
        if (!longPressTriggered) {
          modeIndex = (modeIndex + 1) % MODE_COUNT;
          Serial.printf("[BTN] Short press -> Mode: %s\n", MODES[modeIndex]);
          pushFullTelemetry(false, true, false);
        }
      }
    }
  }

  // Long press >= 2 seconds toggles optical scanner ON / OFF immediately
  if (stableBtnState == LOW && !longPressTriggered && (now - buttonPressStartMs) >= LONG_PRESS_MS) {
    longPressTriggered = true;
    laserActive = !laserActive;
    applyPhysicalLedOutput();
    Serial.printf("[BTN] Long press (2s) -> Scanner %s\n", laserActive ? "ON" : "OFF");
    pushFullTelemetry(false, false, true);
  }
}

void handlePotentiometerInput() {
  int newIntensity = readSmoothedIntensity();

  // Deadband of >= 2% prevents ADC micro-jitter, while always reaching exact 0% and 100% endpoints
  bool hitEndpoint = (newIntensity == 0 && currentIntensity != 0) ||
                     (newIntensity == 100 && currentIntensity != 100);
  if (lastSentIntensity < 0 || hitEndpoint || abs(newIntensity - currentIntensity) >= 2) {
    currentIntensity = newIntensity;
    applyPhysicalLedOutput();
    pendingPotSync = true;
  }

  unsigned long now = millis();
  if (pendingPotSync && (now - lastPotSendMs) >= POT_SEND_INTERVAL_MS) {
    pendingPotSync = false;
    lastPotSendMs = now;
    lastSentIntensity = currentIntensity;
    Serial.printf("[POT] Intensity: %d%%\n", currentIntensity);
    pushFullTelemetry(true, false, false);
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=== VeinOptix Pro 630nm ESP32 Controller (VenoTech) ===");

  pinMode(PIN_BUTTON, INPUT_PULLUP);
  analogReadResolution(12); // 0 - 4095 on GPIO 34

  setupLedPwm();

  // Read initial physical potentiometer value on boot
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

  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\n[WiFi] Connected! ESP32 IP: %s\n", WiFi.localIP().toString().c_str());
    pushFullTelemetry(true, true, true);
    lastSentIntensity = currentIntensity;
  } else {
    Serial.println("\n[WiFi] Initial connect timed out; will keep retrying in background.");
  }
}

void loop() {
  ensureWifiConnected();
  handleButtonInput();
  handlePotentiometerInput();

  // Keep esp32_online = true on server (4s window) and sync any web-initiated toggles
  unsigned long now = millis();
  if ((now - lastHeartbeatMs) >= HEARTBEAT_INTERVAL_MS) {
    sendControlJson("{\"source\":\"esp32\"}", true);
  }

  delay(10);
}
