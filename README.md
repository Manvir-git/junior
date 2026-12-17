# Junior — a local-first AI agent

Junior is a personal AI agent that runs on local models and completes web tasks on real sites, without cloud inference.

## How it works
- **Understanding:** an LLM interprets the user's intent and removes the language barrier.
- **Execution:** a fully deterministic code layer carries out every step. Junior keeps a catalogue of how to interact with web elements, reads the DOM in real time, maps each element to the catalogue and resolves each step with semantic search.
- **Verification:** every action is checked against the page itself, so Junior can fail, but it cannot report success it did not achieve.
- **Barriers:** an autonomous handler deals with cookie banners, alerts, permission prompts, promotions and sign-up pop-ups that no plan can predict.

## Results
- Flipkart purchase task ("buy a laptop bag under 1000") reached the payment page unassisted in **10/10 runs** (5 cold, 5 warm); money confirmed once, never paid
- **Zero false completions** across about **13,000 steps** over four test rounds
- 1,000-site coverage sweep: new element types per batch fell from **54 to about 5**
- Placed and cancelled real Amazon and Flipkart orders through conversation, with payment and credential safety gates

## Open problems
- Recognising web elements with no mistakes (needs labelled data)
- Flexible planning beyond a fixed, given sequence of steps

*The source code is private while Junior is being developed as a product.*
