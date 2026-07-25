# Claude Design prompt — Junior's on-screen presence layer ("the hover system")

Paste everything below the line into claude.ai/design. Edit the bracketed bits to taste.

---

You are designing the **on-screen presence layer for Junior** — a personal AI that lives on my Mac. Think **JARVIS from Iron Man**, made real and tasteful: a quiet, always-present intelligence that overlays the whole screen, not an app I open. This is NOT Siri and must not look like Siri's orb — it is Junior's own identity.

## What Junior is (so the design has a soul, not just a widget)
- Junior is a **local-first AI butler** that runs on my own machine — private, always on, no cloud account. It listens for its wake word ("junior"), takes voice commands, and actually *does things*: plays music, controls the Mac, answers questions, runs web tasks, manages messages, watches my spending, gives me briefings.
- It's **ambient**: it's there while I work, watch, or code — never in the way, instantly available. Its whole value is *presence* — an assistant you have to open is like texting yourself.
- Its personality is **JARVIS-like**: calm, sharp, warm, competent. Speaks in clean English, briefly. Never robotic, never cutesy.

## What I want you to design: a persistent "presence layer" that floats over ANY app
A single always-on-top overlay system with two parts:

**1. The Junior mark (our own "orb", reinvented).**
A small, movable, living visual that sits over everything (any app, even fullscreen video) and shows Junior's state at a glance. It is Junior's *face*. Design it as an original identity — it can be an orb, a ring, a shard, a breathing glyph, a HUD reticle, whatever reads as "Junior, alive." Give it distinct, readable **states**:
- **Idle** — resting, alive but calm (a subtle breath/pulse). Unobtrusive.
- **Listening** — it heard the wake word; clearly "I'm listening to you now."
- **Thinking** — working on it.
- **Speaking / answering** — reacting to its own voice.
- **Result / alert** — it has something to show me.
- **Muted / off** — clearly dimmed.

**2. On-screen text overlays (the JARVIS HUD).**
When Junior hears me or does something, text appears *on the screen itself*, overlapping whatever app I'm in — not buried in a window I have to find. Design these floating, glanceable elements:
- **What it heard** — a live caption of my command as I speak it (so I know it understood).
- **What it's doing / did** — a short line or card: "Playing your Punjabi mix", "Muted the tab", "Battery 72%, charging". This is also my **debug trail** — I want to see what Junior did and why, at a glance.
- **Answers** — a clean floating card for a real answer (weather, a fact, a summary) that dismisses itself.
- Optional: a compact **transcript/history** I can pop open to see the last few turns.

## Requirements & feel
- **Reliable and premium** — this is the product's first impression. It must feel solid and intentional, "working great," never janky or toy-like.
- **Never in the way** — small footprint, dodges my work, auto-dismisses, fully hideable with one gesture/hotkey, draggable anywhere.
- **Over everything** — floats above all apps and fullscreen, without stealing focus from what I'm doing.
- **Light + dark**, adapts to any background it hovers over (bright app or dark video).
- **Motion is alive but restrained** — smooth, physical, purposeful; no flashing or gimmicks.
- **Junior's own identity** — a distinct color/motion language. [Tell it my vibe: e.g. "deep blue + white, glassy, techy but warm — Iron Man HUD energy, not Apple Siri."]

## Deliver
Design the full system: the mark in every state, the text/HUD overlays (caption, doing-card, answer-card, history), and how they compose on screen together over a real app in the background. Show idle, a live "junior, play my focus playlist" moment (listening → caption → doing-card), and an answer moment. Give me a few directions for the mark's identity so I can pick.
