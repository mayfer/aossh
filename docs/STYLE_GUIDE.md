# aossh Visual Architecture & Component Style Guide

`aossh` intentionally separates **two distinct visual layers** so the host shell and the Presenter's rendered application are immediately distinguishable:

## 1. Outer `aossh` Wrapper Chrome (Minimalist BIOS Style)
- One single compact cobalt top bar (`#001f7a`), quiet deep-navy sidebar (`#001247`), and unified bottom command dock — flat color-block hierarchy with minimal/no borders and no bracket clutter.
- Shows **two live agent busy indicators** right in the top bar: **Worker** (`BUSY` / `IDLE`) and **Presenter** (`BUSY` / `PUBLISHING` / `IDLE`).
- Quick bottom **popover drawer** toggled directly from the bottom dock gives instant access to both **Worker Raw Stream** and **Presenter Chat (Isolated)** without leaving GUI view.

## 2. Built-in Presenter Components (Minimalist Editorial Web Design System)
All built-in Presenter components inside `.presenter-canvas` follow strict rules:
1. **No rounded corners (`border-radius: 0`):** Sections, cards, buttons, inputs, tables, tabs, checkboxes, logs, tags, and modals are razor-sharp `0px`. Only circular status dots (`7px`) and native radio buttons are round.
2. **Surface Contrast + Consistent Elevation Shadow Hierarchy (Borderless by Default):** Background color shifts and a single consistent bottom-right elevation ladder replace decorative borders:
   - *Inset wells* (inputs, logs, progress tracks): `#eef1f5` + `inset 0 1px 2px rgba(15, 23, 42, 0.07)`
   - *Section groups* (`.p-section`): `#f6f8fa` + `0 2px 6px rgba(15, 23, 42, 0.05), 2px 2px 0 rgba(15, 23, 42, 0.04)`
   - *Content cards* (`.p-card`): `#ffffff` + `0 4px 12px rgba(15, 23, 42, 0.07), 3px 3px 0 rgba(15, 23, 42, 0.06)`
   - *Controls* (`.p-btn`): flat surface fill + `0 1px 3px rgba(15, 23, 42, 0.08), 2px 2px 0 rgba(15, 23, 42, 0.08)`
   - *Modals* (`.p-modal-card`): `0 14px 34px rgba(15, 23, 42, 0.18), 5px 5px 0 rgba(15, 23, 42, 0.09)`
3. **Clear Groupings & Generous Whitespace:** Quiet `#eef1f5` paper canvas, `#f6f8fa` section containers, pure `#ffffff` cards, `24px` vertical stack rhythm, `20px–22px` card padding.
4. **Professional Typography:** `IBM Plex Sans` / `Inter` / system sans (`tabular-nums` on numbers, responsive compact monospace sizing on long metric strings/URLs so values never clip) and `IBM Plex Mono` / `JetBrains Mono` for code and logs.
5. **No Animating Hover States:** Zero hover transitions, zero hover transforms, zero bounce/lift animations.
6. **Subtle Color Scheme:** Slate-900 ink (`#111827`), muted slate-navy primary accent (`#1e3a5f`), and desaturated semantic tints.
