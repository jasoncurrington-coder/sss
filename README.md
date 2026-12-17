# Private Chromium VIP v2.1 (KasmVNC + Opus Audio + Customization Hub)

Isolated Google Chrome Stable inside your own private GitHub Codespace with KasmVNC dynamic WebP streaming, 160 kbps Stereo / 64 kbps Mono Opus audio, microphone passthrough, two-way file transfer, anime and monochrome themes, desktop and live wallpapers, mini desktop apps, and auto-boot.

## Setup

1. Create a brand new Private repository on GitHub (do NOT make it Public).
2. Unzip this archive and upload all 6 files (including the hidden `.devcontainer` folder) to the root of your Private repository.
3. Click Code -> Codespaces -> Create codespace on main.
4. Wait about 2 minutes on first boot while the devcontainer installs KasmVNC, Google Chrome Stable, FFmpeg, PulseAudio, Noto Emoji/CJK fonts, and the mini desktop tools.
5. Open the Ports tab at the bottom of Codespaces and click the globe icon next to Private Chromium (port 6901).

## Using the Floating Pill & Hub

- Drag the `::` grip on the pill to move it anywhere on screen (double-click to snap back to the corner).
- Sound + 160k/64k: Enables stereo 160 kbps or low-bandwidth mono 64 kbps Opus audio.
- Mic: Streams your device microphone into remote Chrome (`Private_Chromium_Mic`).
- Focus: Unminimizes and brings Chrome straight back to the front without closing tabs.
- Files: Download files from remote Chrome, click Upload, or drag-and-drop any file onto the browser tab to send it to `~/Downloads`.
- Hub -> Style: Switch between Kawaii Anime, Mature Anime (SFW), Snowy Mono, OLED Black, and Emerald themes, toggle client-side Ambient FX (0% Codespace CPU), set a static Kasm desktop wallpaper, or upload/link an MP4/WebM/GIF live wallpaper for your Chrome Start Page (`/_newtab`).
- Hub -> Apps: Toggle Windowed/Maximized to view your desktop wallpaper, open File Manager, Notepad, Terminal, or Restart Chrome.
- Hub -> Stream: Switch between Data Saver, Balanced, and Crisp Text presets, or hide KasmVNC's left sidebar.
- Hub -> Clip: Two-way clipboard bridge for phones, tablets, and Firefox.
- Hub -> Stats: Live CPU load, RAM usage, session timer, and optional Mini-HUD pin.

Manual restart command if ever needed:

```bash
bash start-kasm.sh
```
