# Web-task page — "my phone becomes my Mac" (Manvir, 2026-07-20)

The web-task page is a **remote interactive browser**: control the Mac's browser (or a screenless
Junior box's virtual-display browser) entirely from the phone. When Manvir has no Mac in front of
him, the phone IS the Mac. Everything Junior does on a web task surfaces here.

## Two modes (user-toggleable)

### MANUAL selection
- The **live browser is streamed to the phone in near-real-time** — a fast JPEG frame stream
  (a few FPS is plenty for interaction), not a static snapshot.
- **Tap-to-click**: user taps a point on the phone image → Junior clicks the SAME point on the
  Mac browser (normalized coord → real viewport pixel → `page.mouse.click`). Scrolling, typing,
  clicking — the whole page is operable from the phone.
- **Rich product cards**: as Junior finds products, they render on the phone as native cards —
  image, price, rating, **available colours/variants shown as swatches**, pros/cons — so Manvir
  browses and **picks himself**, in full colour, with all the info. ("Show me samples first,
  more on what I selected.")
- Higher data use (it's a real stream) — the honest trade for full control.

### AUTOPILOT
- Junior **drives** to a goal Manvir set; **low data** (no continuous stream).
- Junior only **stops to ask** at genuine decision points: *"these colours are available — which?"*,
  shows **samples first** and more detail on the one he picks.
- **Stuck → screenshot + "can you help?"**: when Junior can't figure a step, it sends ONE
  screenshot and asks. Manvir **taps where to look** → Junior takes it as a **HINT** (explore near
  here / this element matters), **not a literal obey**. Junior reasons from the hint and continues.
- This is the efficient default; manual is for when he wants hands-on browsing.

## The primitives it stands on (mostly already built — see webtask-remote-map research)
- Live browser handle: `shopSession.getLive(id).{ctx,page}` (Playwright).
- Frames: `page.screenshot()` served/pushed to the app (reuse the /media host + image cards).
- Tap→click: `page.mouse.click(x,y)` from a normalized coord; hint mode feeds the coord to the
  gemma web-agent + ground.js as a region prior.
- Product cards: `conversationalShop` productChoices → `type:'cards'` blocks (image/price/rating);
  extend with colours/variants from `readProductDetails` + `selectVariant`.
- App: a new `WebTaskView` (image + tap gesture + mode toggle + product panel + stuck-overlay),
  mounted like the LiveTaskHUD / Do screen.

## Build order (backbone first)
1. Backend remote session: frame endpoint/stream + `POST /webtask/tap {x,y,mode:'click'|'hint'}`
   + product-cards feed, over the existing shopSession live handle.
2. App WebTaskView: streamed image + tap gesture + autopilot/manual toggle.
3. Autopilot stuck→screenshot→hint loop wired into the web-agent's decision layer.
4. Colour/variant swatches in the product cards.

Honest scope note: "real-time web" = a responsive few-FPS JPEG stream (how remote-browser
products actually work), not 60fps video. Element-aware taps make it feel responsive at low FPS.
