# JARVIS-Grade Answer / Card / Media / Task Panels — Research & Design Direction

Study of Siri/Spotlight, Raycast, Google Assistant, Rabbit R1, Humane Ai Pin, Vercel v0/AI SDK, Arc/Dia, and Perplexity, plus borrowable open-source components. Written for Junior's SwiftUI app + card system (weather single-source, live task card, notification toasts already exist).

---

## TL;DR — the 7 principles that recur everywhere

1. **One hero figure per panel.** Every premium answer surface leads with a single glanceable number/fact in large type; everything else is secondary. (Perplexity single-glance answers, Live Activities "most important data only," Rabbit's one-card-per-feature.)
2. **Hierarchy from color + space, not weight.** The best systems use only 1–2 font weights and a single accent color; borders are 1px hairlines, surfaces are sheets not floating panels. (Perplexity.)
3. **Stream, don't spin.** Progressive disclosure cuts *perceived* wait 55–70% even at identical total time; skeletons beat spinners by ~40%. A 2px cursor blinking at 500ms says "still arriving."
4. **Structured card = a tool call that renders itself.** The v0/AI SDK pattern: a tool yields a skeleton component, then returns the finished card. Answers assemble from typed components, not free text.
5. **Answer shape is fixed: line → card → chips.** Google Assistant's rule: a short simple response *first*, then at most one rich card, then ≤8 suggestion chips. Prevents wall-of-text.
6. **Translucent material + vibrant labels for overlays.** Apple snippets/Live Activities: semitranslucent background, app content on top, vibrant label colors for contrast — never opaque fills.
7. **Motion is content-driven, never decorative.** Springs on state change, no layout thrash per token, and a visible **Stop** control is table-stakes for anything that streams.

---

## 1. What makes answers feel *instant* and *premium*

### Progressive disclosure / perceived speed
- Streaming drops perceived wait **55–70%**; skeleton screens cut perceived load **~40%** vs. blank+spinner and kill the "is it broken?" reflex during the 0.5–2s pre-first-token gap. ([telerik](https://www.telerik.com/blogs/loading-ui-ux-patterns-ai-applications), [aiuxplayground](https://aiuxplayground.com/pattern/streaming/))
- **Cursor cue:** a 2px vertical bar blinking ~500ms while tokens arrive; remove it on completion.
- **Mandatory anti-patterns to avoid** (aiuxplayground): no stop/cancel control; layout thrash that jumps per token; fake progress before the model starts; blocking copy/share when partial text is already useful. → Reserve space for the card *before* filling it (skeleton with final dimensions), and always render a Stop affordance.
- **Don't stream trivial outputs** (single numbers, yes/no) — render those instantly as a finished card.

### Typography & hierarchy (Perplexity is the reference for restraint)
- Weights **400–500 only**; hierarchy comes from color + spacing. Type scale: **16px/1.5 body, 14px/1.43 UI labels, 12px/1.33 micro labels, 11px/1.5 badges**. ([designmd/perplexity](https://www.designmd.co/d/perplexity), [shadcn perplexity](https://www.shadcn.io/design/perplexity))
- **One accent** (Perplexity teal `#016a71`) on an off-white parchment canvas `#faf8f5`; hairline `1px #d1d1cd` card borders; surfaces sit *on* the canvas like sheets, not floating cards. "Any second chromatic color breaks the restraint." Reads as Google-Scholar-serious, not chatbot.
- Take-away for Junior (dark JARVIS aesthetic): keep the same discipline — one accent (your JC token accent), 1–2 weights, hairline separators, no gratuitous shadows.

### Single-glance figures & minimalism (the hardware lessons)
- **Rabbit rabbitOS 2**: whole UI rebuilt as a **deck of colorful cards**, one feature per card, browse by swipe/scroll-wheel; swipe-left dismisses. Familiar, tactile, one-thing-at-a-time. ([rabbit newsroom](https://www.rabbit.tech/newsroom/rabbitos-2-launch), [Yanko](https://www.yankodesign.com/2025/09/09/rabbit-r1s-os-update-features-a-new-interface-and-speech-to-vibe-coding-abilities/))
- **Humane Ai Pin / Cosmos**: screenless "Laser Ink" projection forces radical reduction — only date/time/weather/nearby, navigated by tilt/pinch; "Ai Bus" replaces apps with the *right experience surfaced instantly*. Lesson: the fewer pixels you're allowed, the more it teaches about what actually matters at a glance. ([PRNewswire](https://www.prnewswire.com/news-releases/humane-launches-ai-pin---marking-a-new-beginning-for-personal-ai-devices-301983548.html), [Dribbble Cosmos analysis](https://dribbble.com/shots/23033970-Humane-Cosmos-Analysis))
- **Apple Live Activities**: "glanceable, live status, not marketing"; only the most current, essential data; ≤4KB payload. ([Apple dev](https://developer.apple.com/news/?id=bkm73839), [WWDC23 Design dynamic Live Activities](https://developer.apple.com/videos/play/wwdc2023/10194/))

### Materials, depth, motion
- **Apple Snippets** (Siri/App Shortcuts results): use **semitranslucent material** with app elements on top (not opaque), **vibrant label colors** for contrast; results-snippet shows the outcome, confirmation-snippet asks before acting; use **Live Activities** (not snippets) for anything continuously updating. ([HIG Snippets](https://developer.apple.com/design/human-interface-guidelines/snippets), [WWDC22 Design App Shortcuts](https://developer.apple.com/videos/play/wwdc2022/10169/))
- **Spotlight rich results** (context for your Spotlight-like surfaces): inline rich answers for people/media/entities directly in the search surface; macOS 27 now launches full Siri conversations from the Spotlight prompt with context carried in. ([MacRumors iOS15 Spotlight](https://www.macrumors.com/guide/ios-15-spotlight/), [MacRumors macOS27 Siri](https://www.macrumors.com/2026/06/08/siri-conversations-macos-27-spotlight/))
- **Liquid Glass** (WWDC25 direction): translucent, refractive layered material — Junior's orb-as-overlay already lives in this world; keep cards on the same material language.

### Answer as woven output, not a sidebar (Dia/Arc)
- Dia turns the **URL/command bar into the conversational input** and weaves AI answers *through* the surface rather than parking them in a sidebar; tabs organize around tasks. For Junior this validates: the answer/card lives where the user asked, inline, not in a separate "assistant pane." ([TechRadar](https://www.techradar.com/computing/artificial-intelligence/ai-comes-to-the-url-with-a-new-web-browser-that-answers-you-back), [Slashdot](https://slashdot.org/story/25/06/14/0634217/arc-browsers-maker-releases-first-beta-of-its-new-ai-powered-browser-dia))

---

## 2. Open-source component code you can borrow (URLs)

**Raycast API — the single best model for a typed answer-card design system.** Its List/Detail/Grid/Metadata primitives are exactly your panel taxonomy. Copy the *data model* (accessories, metadata labels/tags/separators) into SwiftUI:
- User Interface overview: https://developers.raycast.com/api-reference/user-interface
- **Detail + Detail.Metadata** (Label/TagList/Separator/Link — the multi-row answer schema): https://developers.raycast.com/api-reference/user-interface/detail
- **List + List.Item accessories** (right-aligned text/tag/date/icon/tooltip — perfect for weather/health rows): https://developers.raycast.com/api-reference/user-interface/list
- **Grid** (media carousel/gallery items, aspect + fit/fill + inset): https://developers.raycast.com/api-reference/user-interface/grid
- Mirror of docs on GitHub: https://github.com/iannuttall/raycast-extensions/tree/main/docs/api-reference/user-interface

**Vercel AI SDK — generative UI (tool call → streaming component).** This is the v0 answer-rendering pattern; adopt it so each Junior tool returns a *card component*, not text:
- Blog (the canonical weather-card `render: async function*` → Spinner then `<Weather/>`): https://vercel.com/blog/ai-sdk-3-generative-ui
- Working RSC gen-UI example repo (MIT): https://github.com/vercel-labs/ai-sdk-preview-rsc-genui
- AI SDK docs: https://ai-sdk.dev/docs/introduction

**SwiftUI card / glass component libraries (drop-in for Junior's app):**
- 100+ SwiftUI components incl. glassmorphism (SPM, Swift 6, zero-dep): https://github.com/muhittincamdali/SwiftUI-Components
- Glassmorphism CardView: https://github.com/ImranSefat/SwiftUI-Glassmorphism-CardView · https://github.com/kefukar/SwiftUI-Glassmorphism-Cards
- Latest `.glassEffect` API demos: https://github.com/TheAppWizard/GlassmorphismSwiftUI · https://github.com/ailtonvivaz/GlassText
- Liquid Glass Kit (SwiftUI + CSS tokens for iOS/macOS 26): https://liquidglass-kit.dev/
- Glassmorphism topic feed: https://github.com/topics/glassmorphism?l=swift

**Reference designs to lift tokens from:**
- Perplexity design system tokens: https://www.designmd.co/d/perplexity · https://www.shadcn.io/design/perplexity
- Google Assistant rich responses (card/list/table/carousel/chips reference): https://developers.google.com/assistant/df-asdk/rich-responses

---

## 3. Panel-by-panel — how to make each JARVIS-grade

### A. Single-fact card ("It's 31°C", "₹4,210 spent this week")
**Model:** Perplexity single-glance + Live Activities "one essential figure."
- **Layout:** micro-label on top (12px, secondary color), **hero figure huge** (36–48pt, weight 500 max), one-line qualifier below (14px secondary). Optional single accent glyph. Hairline border, sheet material — no shadow stack.
- **Motion:** number **counts up** to value on appear (0.4s ease-out); card scales in with a light spring (response ~0.35, damping ~0.8). Never stream a single number — render final immediately (aiuxplayground: don't stream trivial outputs).
- **JARVIS touch:** derive the accent from the fact's semantics (spend = your warn token if over budget), and the count-up + hairline underline reading as an instrument gauge.

### B. Rich multi-row answer (weather / health)
**Model:** Raycast `Detail.Metadata` (Label + TagList + Separator) and `List.Item` accessories — this *is* the schema.
- **Structure:** hero row = the headline metric (temp / today's steps) in single-fact style; below it a `Metadata`-style stack of `Label` rows: **title left, colored value right** (`{ value, color }`), grouped by `Separator`s (e.g. "Now / Today / Air"). Use `TagList` chips for categorical facts (AQI "Good", "Rain likely"). ([Detail metadata API](https://developers.raycast.com/api-reference/user-interface/detail))
- **Weather specifics:** hero temp + condition glyph; secondary rows feels-like/wind/humidity as right-aligned colored accessories; a **sparkline** for the next-hours/temp trend (single accent stroke, no axes). Keep it single-source from your `weather.js getWeather`.
- **Health specifics:** one headline ring/number (e.g. sleep or steps), 2–3 sparkline rows, color-coded value chips; only deltas that changed today (matches your habit change-explainer).
- **Progressive:** render skeleton rows at final dimensions, then fill top-down as data resolves (no reflow). Stream via the tool→component pattern so the card *is* the tool's return.
- **Motion:** rows fade/slide in staggered ~40ms; sparkline draws left→right (stroke trim animation).

### C. Media carousel (now-playing, results, gallery)
**Model:** Raycast **Grid** (image-forward, aspect + fit/fill + inset) + Google Assistant carousel ("scan efficiently, tap/swipe"). ([Grid API](https://developers.raycast.com/api-reference/user-interface/grid), [GA rich responses](https://developers.google.com/assistant/df-asdk/rich-responses))
- **Layout:** horizontal snap scroll, **next card peeking** (~16px) to signal more; consistent aspect (square for music, 16:9 for video); title + subtitle under art (14/12).
- **Premium detail:** extract **dominant color from artwork** to tint the card/background (ties to your now-playing local-art work); focused card scales up slightly with parallax on the art; lazy-load images with a shimmer skeleton tile.
- **Follow-through:** per Google Assistant, put **suggestion chips below** the carousel to continue the conversation ("play", "more like this").
- **Motion:** snap with spring; de-focused cards at ~0.94 scale + reduced opacity so one card is clearly "current."

### D. Live task list (web-agent steps, multi-step task)
**Model:** Apple **Live Activities / Dynamic Island** (compact ↔ expanded, glanceable, essential-only, ≤4KB) + your existing step card w/ Approve/Deny. ([WWDC23](https://developer.apple.com/videos/play/wwdc2023/10194/))
- **Structure:** **current step is the hero** (big, animated), completed steps collapse to a thin checked list above, upcoming steps dimmed below. A single progress element (thin determinate bar or ring), not a spinner.
- **Generative pattern:** each agent step arrives as a typed row component (tool call → step card), matching the v0 render pattern — so steps *stream in* structurally, not as text.
- **Mandatory:** a visible **Stop/cancel** control (aiuxplayground: "table stakes"; users know mid-task it's wrong) — you already have Approve/Deny; add Stop to the running state. Don't block copy of partial results.
- **Glanceable variants:** a compact one-line form (current step + progress) for a corner/Dynamic-Island-style presentation; expand on tap. No layout thrash as steps update — reserve the row height.
- **Motion:** completed step checkmarks with a quick spring + strike settle; current-step subtle pulse on the accent.

### E. Notification toast
**Model:** Apple **Snippets** (translucent material, vibrant labels, result vs confirmation) + streaming accessibility rules.
- **Layout:** compact translucent pill/card, app-content-on-material (not opaque), one line + optional single action; vibrant label color for contrast over the blur. **Two modes:** *result* toast (informs) vs *confirmation* toast (one Approve action) — mirror Apple's snippet distinction and your auto-vs-ask rule.
- **Progressive disclosure:** toast is the teaser; **tap expands into the full card** (single-fact/rich answer). Don't dump the whole answer in the toast.
- **Accessibility/behavior:** announce via a **polite live region** (start/complete), not continuous updates that flood screen readers; auto-dismiss timed, swipe to dismiss, never steal focus. No layout jump when it appears (overlay, not inserted into flow).
- **Motion:** slide/scale in from edge with spring; gentle auto-dismiss fade; if it carries a live value, treat as a mini Live Activity rather than re-firing toasts.

---

## Concrete token starter set (synthesize Perplexity discipline into Junior's dark theme)
- **Weights:** 2 only (regular + medium). Never bold-for-hierarchy.
- **Type scale:** hero 36–48 / title 20 / body 16·1.5 / label 14·1.43 / micro 12·1.33 / badge 11.
- **Accent:** exactly one per card, semantic (info/warn/positive) — everything else neutral.
- **Borders:** 1px hairline separators; group with separators, not boxes-in-boxes.
- **Material:** translucent (Liquid Glass / `.ultraThinMaterial`) for overlays & toasts; vibrant labels on top.
- **Motion:** springs (response ~0.3–0.4, damping 0.8); count-up numbers; stroke-trim for sparklines; staggered ~40ms row entrances; always a Stop control on anything streaming.

---

## Sources
- Raycast API: [UI overview](https://developers.raycast.com/api-reference/user-interface) · [Detail/Metadata](https://developers.raycast.com/api-reference/user-interface/detail) · [List/accessories](https://developers.raycast.com/api-reference/user-interface/list) · [Grid](https://developers.raycast.com/api-reference/user-interface/grid) · [docs mirror](https://github.com/iannuttall/raycast-extensions)
- Vercel AI SDK gen-UI: [blog](https://vercel.com/blog/ai-sdk-3-generative-ui) · [RSC example repo](https://github.com/vercel-labs/ai-sdk-preview-rsc-genui) · [docs](https://ai-sdk.dev/docs/introduction)
- Apple: [Snippets HIG](https://developer.apple.com/design/human-interface-guidelines/snippets) · [Design App Shortcuts WWDC22](https://developer.apple.com/videos/play/wwdc2022/10169/) · [Live Activities](https://developer.apple.com/news/?id=bkm73839) · [Design dynamic Live Activities WWDC23](https://developer.apple.com/videos/play/wwdc2023/10194/) · [Spotlight iOS15](https://www.macrumors.com/guide/ios-15-spotlight/) · [Siri in Spotlight macOS27](https://www.macrumors.com/2026/06/08/siri-conversations-macos-27-spotlight/)
- Perplexity design: [designmd](https://www.designmd.co/d/perplexity) · [shadcn](https://www.shadcn.io/design/perplexity) · [Refero](https://styles.refero.design/style/81afaa5c-73ac-4ef4-9a99-296da325ea6c)
- Rabbit R1: [rabbitOS 2 newsroom](https://www.rabbit.tech/newsroom/rabbitos-2-launch) · [Yanko Design](https://www.yankodesign.com/2025/09/09/rabbit-r1s-os-update-features-a-new-interface-and-speech-to-vibe-coding-abilities/)
- Humane Ai Pin: [PRNewswire launch](https://www.prnewswire.com/news-releases/humane-launches-ai-pin---marking-a-new-beginning-for-personal-ai-devices-301983548.html) · [Cosmos analysis (Dribbble)](https://dribbble.com/shots/23033970-Humane-Cosmos-Analysis)
- Arc/Dia: [TechRadar](https://www.techradar.com/computing/artificial-intelligence/ai-comes-to-the-url-with-a-new-web-browser-that-answers-you-back) · [Slashdot](https://slashdot.org/story/25/06/14/0634217/arc-browsers-maker-releases-first-beta-of-its-new-ai-powered-browser-dia)
- Google Assistant rich responses: [developers.google.com](https://developers.google.com/assistant/df-asdk/rich-responses) · [Smart Displays design](https://developers.googleblog.com/designing-for-the-google-assistant-on-smart-displays/)
- Streaming/loading UX: [aiuxplayground streaming](https://aiuxplayground.com/pattern/streaming/) · [Telerik loading patterns](https://www.telerik.com/blogs/loading-ui-ux-patterns-ai-applications) · [thefrontkit streaming UI](https://thefrontkit.com/blogs/what-is-streaming-ui-in-ai-applications)
- SwiftUI/glass components: [SwiftUI-Components](https://github.com/muhittincamdali/SwiftUI-Components) · [Glassmorphism CardView](https://github.com/ImranSefat/SwiftUI-Glassmorphism-CardView) · [Liquid Glass Kit](https://liquidglass-kit.dev/) · [glassmorphism topic](https://github.com/topics/glassmorphism?l=swift)