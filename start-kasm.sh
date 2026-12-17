#!/usr/bin/env bash
set -e

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MISSING_PKGS=()
for cmd in ffmpeg fluxbox pulseaudio pactl pacat fc-cache wmctrl xdotool xclip feh pcmanfm mousepad lxterminal; do
  command -v "$cmd" >/dev/null 2>&1 || MISSING_PKGS+=("$cmd")
done
for pkg in fonts-noto-color-emoji fonts-noto-cjk; do
  dpkg -s "$pkg" >/dev/null 2>&1 || MISSING_PKGS+=("$pkg")
done

if [ ${#MISSING_PKGS[@]} -gt 0 ]; then
  echo "Installing missing system packages, apps, and fonts..."
  sudo apt-get update -qq
  sudo apt-get install -y \
    ffmpeg fluxbox pulseaudio pulseaudio-utils fontconfig \
    fonts-noto-color-emoji fonts-noto-cjk \
    wmctrl xdotool xclip feh pcmanfm mousepad lxterminal
  fc-cache -f >/dev/null 2>&1 || true
fi

if [ ! -x /usr/bin/Xkasmvnc ]; then
  echo "Installing KasmVNC..."
  DEB_URL=$(curl -fsSL https://api.github.com/repos/kasmtech/KasmVNC/releases/latest | grep -oE 'https://[^"]+kasmvncserver_noble_[^"]+_amd64\.deb' | head -n 1 || true)
  DEB_URL=${DEB_URL:-https://github.com/kasmtech/KasmVNC/releases/download/v1.4.0/kasmvncserver_noble_1.4.0_amd64.deb}
  curl -fsSL "$DEB_URL" -o /tmp/kasmvnc.deb
  sudo apt-get update -qq
  sudo apt-get install -y /tmp/kasmvnc.deb
  rm -f /tmp/kasmvnc.deb
fi

if ! command -v google-chrome-stable >/dev/null 2>&1; then
  echo "Installing Google Chrome Stable..."
  curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o /tmp/chrome.deb
  sudo apt-get update -qq
  sudo apt-get install -y /tmp/chrome.deb
  rm -f /tmp/chrome.deb
fi

# Clean Chrome managed policies (Memory Saver + clutter-free start, extensions stay unrestricted)
sudo mkdir -p /etc/opt/chrome/policies/managed
sudo tee /etc/opt/chrome/policies/managed/private-chromium.json >/dev/null << 'POLICY'
{
  "HighEfficiencyModeEnabled": true,
  "DefaultBrowserSettingEnabled": false,
  "PromotionalTabsEnabled": false,
  "MetricsReportingEnabled": false,
  "PasswordManagerEnabled": true,
  "BackgroundModeEnabled": false
}
POLICY

if [ "${1:-}" = "--install-only" ]; then
  echo "All Private Chromium VIP dependencies are installed."
  exit 0
fi

CHROME_BIN=$(command -v google-chrome-stable || command -v google-chrome)
if [ -z "$CHROME_BIN" ] || [ ! -x "$CHROME_BIN" ]; then
  echo "ERROR: Could not find Google Chrome binary."
  exit 1
fi

mkdir -p ~/.fluxbox "$HOME/Downloads" "$PWD/.local/private-browser"
touch ~/.fluxbox/init
sed -i '/session.screen0.toolbar.visible/d; /session.appsFile/d' ~/.fluxbox/init
printf 'session.appsFile: ~/.fluxbox/apps\nsession.screen0.toolbar.visible: false\n' >> ~/.fluxbox/init
cat << 'FBOX' > ~/.fluxbox/apps
[app] (class=.*[Cc]hrom.*)
  [Deco] {NONE}
  [Maximized] {yes}
[end]
FBOX

pkill -f "Xkasmvnc :20" 2>/dev/null || true
pkill -f "kasm-gateway.mjs" 2>/dev/null || true
pkill -f "kasm-profile" 2>/dev/null || true
rm -f /tmp/.X20-lock /tmp/.X11-unix/X20

PROFILE_DIR="$PWD/.local/private-browser/kasm-profile"
mkdir -p "$PROFILE_DIR"
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonCookie" "$PROFILE_DIR/SingletonSocket"

# PulseAudio virtual speaker + virtual microphone
pulseaudio --check 2>/dev/null || pulseaudio --start --exit-idle-time=-1 2>/dev/null || true
sleep 0.4
pactl unload-module module-suspend-on-idle >/dev/null 2>&1 || true

pactl list short sinks 2>/dev/null | grep -q virtual_speaker || \
  pactl load-module module-null-sink sink_name=virtual_speaker sink_properties=device.description=Virtual_Speaker >/dev/null 2>&1 || true
pactl set-default-sink virtual_speaker >/dev/null 2>&1 || true
pactl set-sink-mute virtual_speaker 0 >/dev/null 2>&1 || true
pactl set-sink-volume virtual_speaker 100% >/dev/null 2>&1 || true

pactl list short sinks 2>/dev/null | grep -q virtual_mic_sink || \
  pactl load-module module-null-sink sink_name=virtual_mic_sink sink_properties=device.description=Virtual_Mic_Sink >/dev/null 2>&1 || true
pactl list short sources 2>/dev/null | grep -q "virtual_mic\b" || \
  pactl load-module module-remap-source master=virtual_mic_sink.monitor source_name=virtual_mic source_properties=device.description=Private_Chromium_Mic >/dev/null 2>&1 || true
pactl set-default-source virtual_mic >/dev/null 2>&1 || true
pactl set-source-mute virtual_mic 0 >/dev/null 2>&1 || true

# Start KasmVNC with smart Video Mode and lossless text tuning
/usr/bin/Xkasmvnc :20 \
  -geometry 1366x768 \
  -depth 24 \
  -interface 127.0.0.1 \
  -PublicIP 127.0.0.1 \
  -websocketPort 6902 \
  -httpd /usr/share/kasmvnc/www \
  -sslOnly 0 \
  -disableBasicAuth \
  -SecurityTypes None \
  -RectThreads 0 \
  -DynamicQualityMin 5 \
  -DynamicQualityMax 9 \
  -TreatLossless 8 \
  -VideoArea 45 \
  -VideoTime 3 \
  -VideoOutTime 2 \
  -WebpVideoQuality 5 \
  -MaxVideoResolution 1920x1080 \
  -VideoScaling 2 \
  -FrameRate 30 \
  -FreeKeyMappings \
  -DLP_ClipDelay 0 \
  -nolisten tcp \
  -ac >/tmp/kasmvnc.log 2>&1 &
KASM_PID=$!

for i in $(seq 1 40); do
  [ -S /tmp/.X11-unix/X20 ] && break
  sleep 0.25
done
if [ ! -S /tmp/.X11-unix/X20 ]; then
  echo "ERROR: Xkasmvnc failed to start. Log:"
  cat /tmp/kasmvnc.log
  exit 1
fi

DISPLAY=:20 PULSE_SINK=virtual_speaker PULSE_SOURCE=virtual_mic fluxbox >/dev/null 2>&1 &
FLUX_PID=$!
sleep 0.5

# Restore saved static desktop wallpaper if present
for wp in "$PWD/.local/private-browser"/desktop-wallpaper.*; do
  if [ -f "$wp" ]; then
    DISPLAY=:20 feh --bg-fill "$wp" >/dev/null 2>&1 || true
    break
  fi
done

PUBLIC_PORT=6901 KASM_PORT=6902 DATA_DIR="$PWD/.local/private-browser" CHROME_BIN="$CHROME_BIN" PROFILE_DIR="$PROFILE_DIR" \
  node "$PWD/kasm-gateway.mjs" &
GW_PID=$!

sleep 0.6

cleanup() {
  echo ""
  echo "Shutting down Private Chromium..."
  kill "$CHROME_LOOP_PID" "$GW_PID" "$KASM_PID" "$FLUX_PID" 2>/dev/null || true
  pkill -f "kasm-profile" 2>/dev/null || true
  pkill -f "Xkasmvnc :20" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "Open port 6901 from your Codespaces Ports tab."
echo "Logs saved to /tmp/kasmvnc.log and /tmp/chromium.log. Press Ctrl+C to stop."

(
  while true; do
    rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonCookie" "$PROFILE_DIR/SingletonSocket"
    DISPLAY=:20 PULSE_SINK=virtual_speaker PULSE_SOURCE=virtual_mic "$CHROME_BIN" \
      --no-sandbox \
      --test-type \
      --disable-dev-shm-usage \
      --disable-gpu \
      --disable-smooth-scrolling \
      --start-maximized \
      --window-position=0,0 \
      --no-first-run \
      --no-default-browser-check \
      --disable-blink-features=AutomationControlled \
      --autoplay-policy=no-user-gesture-required \
      --user-data-dir="$PROFILE_DIR" \
      "http://127.0.0.1:6901/_newtab" >/tmp/chromium.log 2>&1 || true
    sleep 1
  done
) &
CHROME_LOOP_PID=$!

wait "$GW_PID"
