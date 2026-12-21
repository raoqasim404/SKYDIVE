# SKYDIVE

SKYDIVE is a native Windows desktop agent engineered for real-time voice perception, screen observation, and low-latency UI automation. Built on Tauri (Rust) and React 19, it integrates Windows COM UI Automation, DXGI graphics duplication, and WASAPI audio capture into a unified control loop driven by multimodal cloud models.

---

## Architectural Topology

```mermaid
graph TD
    subgraph Presentation Layer [React 19 / Vite UI]
        HUD[Floating Glass HUD Pill]
        Inspector[Studio Inspector & Telemetry]
        Review[Action Review Banner]
    end

    subgraph Native Win32 Core [Rust / Tauri v2 Engine]
        Capture[DXGI & WGC Screen Duplication]
        UIA[COM MTA UI Automation Walker]
        Input[DPI-Aware SendInput & Mouse Synth]
        Audio[WASAPI Audio & Whisper Worker]
        Vault[Windows DPAPI Secure Credential Vault]
        Firewall[Global Safety Hook Firewall]
    end

    subgraph External Interop [Bridges & MCP v2]
        CDP[Chrome/Edge CDP v2 Client]
        Ext[Loopback WebSocket Extension]
        MCP[20-Tool MCP Stdio Server]
    end

    HUD -->|IPC Commands| Capture
    HUD -->|Voice Stream| Audio
    Capture -->|Frame Buffers| UIA
    UIA -->|Accessibility Nodes| Input
    Input -->|Native Windows Events| Firewall
    Vault -->|Encrypted Keys| CDP
    CDP -->|DOM State| Ext
    MCP -->|Standard IO| NativeCore
```

---

## Technical Architecture & Core Subsystems

SKYDIVE bypasses generic web wrappers by implementing low-level OS primitives directly in Rust:

- **Perception & Capture (`src-tauri/src/win/capture.rs`)**: High-performance DXGI Desktop Duplication and Windows Graphics Capture pipelines delivering real-time frame buffers with hardware-accelerated area box-filtering.
- **UI Automation (`src-tauri/src/win/uia.rs`)**: Dedicated COM Multithreaded Apartment (MTA) traversal engine mapping structural accessibility trees without blocking the main event loop.
- **Input Synthesis (`src-tauri/src/win/input.rs`)**: Per-Monitor V2 DPI-aware `SendInput` coordinate mapping, supporting precise click targets, modifier chording, and auto-release safety guards.
- **Audio & Speech (`src-tauri/src/win/audio.rs`)**: WASAPI loopback capture coupled with a local Job-Object-scoped Whisper worker for sub-second acoustic transcription.
- **Security & Vault (`src-tauri/src/core/secrets.rs`)**: Zero plaintext persistence; all sensitive tokens and API keys are secured via the native Windows Data Protection API (DPAPI).

---

## Development & Bootstrap

Requirements: Windows 10/11 x64, Node.js LTS, pnpm, Rust MSVC Toolchain, and Visual Studio C++ Build Tools.

```powershell
# One-command bootstrap and installation
Set-ExecutionPolicy -Scope Process Bypass; .\install.ps1
```

Manual development workflow:

```powershell
pnpm install
pnpm typecheck
pnpm build
cargo test --manifest-path src-tauri/Cargo.toml
pnpm tauri:dev
```

---

## Authorship & Governance

Developed and maintained by **Rao Qasim** (`raoqasim404@gmail.com`). Licensed under the MIT License.
