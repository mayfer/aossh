# aossh Visual Architecture & Component Style Guide

`aossh` intentionally separates **two distinct visual layers** so the human can immediately distinguish the host shell from the Presenter's rendered application:

## 1. Outer `aossh` Wrapper Chrome (BIOS Setup Utility Style)
- Deep cobalt (`#001f7a`) and navy (`#001247`) structural bars, monospace uppercase labels, bracketed controls (`[ASYNC]`, `[SYNC]`, `[GUI]`, `[SPLIT]`, `[RAW]`, `[PRESENTER CHAT]`), high-contrast yellow/cyan highlights, and sharp `0px` frames.
- Houses host connection state, the **Worker / Presenter / UI Freshness** live busy telemetry strip, app navigation, the direct Presenter chat channel, and the isolated `TO: WORKER` / `TO: PRESENTER` command bar.

## 2. Built-in Presenter Components (Minimalist Web Design System)
All built-in Presenter components inside `.presenter-canvas` follow strict rules:
1. **No rounded corners (`border-radius: 0`):** Sections, cards, buttons, inputs, tables, tabs, checkboxes, logs, tags, and modals use sharp `0px` corners. Only circular status dots (`7px`) and native radio buttons are round.
2. **Consistent Elevation Shadow Ladder:** Every shadow follows one consistent bottom-right vector combining subtle ambient blur with crisp directional depth:
   - *Inset wells* (inputs, logs, progress tracks): `inset 0 1px 2px rgba(15, 23, 42, 0.06)`
   - *Section groups* (`.p-section`): `0 2px 6px rgba(15, 23, 42, 0.05), 2px 2px 0 rgba(15, 23, 42, 0.05)`
   - *Content cards* (`.p-card`): `0 4px 12px rgba(15, 23, 42, 0.07), 3px 3px 0 rgba(15, 23, 42, 0.07)`
   - *Interactive controls* (`.p-btn`): `2px 2px 0 rgba(15, 23, 42, 0.14)`
   - *Modals* (`.p-modal-card`): `0 12px 32px rgba(15, 23, 42, 0.18), 5px 5px 0 rgba(15, 23, 42, 0.10)`
3. **Clear Groupings & Generous Whitespace:** Quiet `#f3f4f6` paper canvas, `#fafbfc` section containers, pure `#ffffff` cards, generous `24px` vertical stack rhythm and `18px–22px` internal padding.
4. **Professional Typography:** `IBM Plex Sans` / `Inter` / system sans with `tabular-nums` on metrics and `IBM Plex Mono` / `JetBrains Mono` for code, IDs, and logs.
5. **No Animating Hover States:** Zero hover transitions, zero transforms, zero bounce/lift animations.
6. **Subtle Color Scheme:** Slate-900 ink (`#111827`), muted slate-navy primary accent (`#1e3a5f`), and desaturated semantic tones for success/warning/danger/info.
