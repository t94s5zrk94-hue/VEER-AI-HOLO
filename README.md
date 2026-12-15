# Veer AI — 3D Hologram Companion

An interactive mobile-first 3D hologram AI companion built with React, Vite, Tailwind CSS, Three.js, and Express + WebSockets.

## Key Features
- **3D Aura Human Sculpture & 4x Pyramid Projection**: Sculpt any uploaded portrait into a live 3D Aura-style holographic human bust with real-time 3D jaw/lip-sync, natural eye blinking, head gestures, and drag-to-align eye/lip calibration.
- **Live Voice Conversation**: Real-time bidirectional voice streaming in Gujarati, Hindi, and English with custom voice matching and cloning support.
- **Workspace & Split-Pane Artifacts**: Multi-thread chat, Fast / Deep Think / Code Studio / Deep Research modes, collapsible thought process, persistent Projects with custom instructions & docs, and live HTML/SVG/Markdown artifact canvas.
- **Visual Studio & Live Data Hub**: Interactive infographics, diagrams, charts, real-time Google APIs (Search, Weather, AQI, Pollen, Solar, Books, Maps & Places), and sandboxed Self-Development rules & custom skills.
- **Installable PWA**: Works offline-ready on mobile and desktop browsers.

## Local Development

```bash
npm install
cp .env.example .env
# Add GEMINI_API_KEY (and optional Google API keys) to .env
npm run dev
```

## Production Build

```bash
npm run build
NODE_ENV=production npm start
```
