# ClearSpeak — Pronunciation Feedback

Upload 30–45 seconds of English speech and get a pronunciation score with word-level,
phoneme-aware feedback. Built for the Livo AI SWE assessment.

See `ARCHITECTURE.docx` for the full system design, model choices, scoring/highlighting
logic, DPDP compliance posture, and trade-offs.

## How it works, in one paragraph

The browser uploads an audio file to a small Node/Express server. The server validates
duration with `ffprobe`, transcodes to mono 16kHz WAV, splits it into two halves (Azure's
short-audio endpoint caps pronunciation assessment at ~30s), and sends each half to
**Azure AI Speech Pronunciation Assessment** in unscripted mode (no reference script —
it transcribes and scores whatever was actually said). The two halves are merged into one
timeline with word- and phoneme-level accuracy scores. A required call to a **GPT model
deployed in Azure AI Foundry** turns the structured findings into plain-English coaching
notes (text only — it never receives audio). There is no fallback provider and no
templated/canned text: if either Azure service is missing or fails, the request fails
with a clear error instead of silently degrading. Nothing is written to disk beyond
request-scoped temp files, which are deleted in a `finally` block whether the request
succeeds or fails.

## Requirements

- Node.js 18.18+ (uses native `fetch`; developed against Node 22)
- An **Azure AI Speech** resource (free F0 tier is enough for testing) — key + region
- A **GPT model deployed in Azure AI Foundry** (e.g. `gpt-5-mini`) — endpoint, key, and
  deployment name

Both are **required**. There is no other supported provider (no direct OpenAI, no
Anthropic) and no degraded/templated mode — if either is missing or misconfigured,
`/api/analyze` returns a clear 500 error rather than a partial or fake result.

## Run locally

```bash
npm install
cp .env.example .env
# edit .env: fill in AZURE_SPEECH_KEY (+ AZURE_SPEECH_REGION if not Central India) and
# AZURE_OPENAI_ENDPOINT / AZURE_OPENAI_API_KEY / AZURE_OPENAI_DEPLOYMENT. Both required.
npm start
# open http://localhost:3000
```

## Getting an Azure Speech key (2 minutes)

1. Go to [portal.azure.com](https://portal.azure.com) → **Create a resource** → search
   **"Speech"** → **Speech** (by Microsoft) → **Create**.
2. Region: **Central India** if available on your subscription (keeps audio processing
   in India — see the compliance doc); otherwise pick the nearest region that lists
   "pronunciation assessment" support.
3. Pricing tier: **F0 (free)** is enough to test this app.
4. After it deploys, open the resource → **Keys and Endpoint** → copy **Key 1** and the
   **Location/Region** value into `.env`.

## Getting an Azure AI Foundry GPT deployment (for coaching text)

1. In the [Azure AI Foundry portal](https://ai.azure.com), open (or create) a Foundry
   project, then go to **Models + endpoints** → **Deploy model** → **Deploy base model**.
2. Pick a model (e.g. `gpt-5-mini` or `gpt-4o-mini`) and deploy it — note the
   **deployment name** you give it, since that's what the API calls use, not the raw
   model name.
3. Check the **region** dropdown for your chosen model *before* deploying — GPT model
   availability varies a lot by region and changes over time, so confirm in your own
   portal rather than assuming; pick the nearest region that has it if an India region
   isn't listed for that specific model, and note the choice in the compliance doc.
4. Open the deployment → copy the **endpoint** (just the `https://<resource>.openai.azure.com`
   or `https://<resource>.services.ai.azure.com` part, no path needed) and the **key**.
5. Fill in `.env`: `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_DEPLOYMENT`
   (the deployment name from step 2).

**A note if you deploy a GPT-5-family model (gpt-5, gpt-5-mini, gpt-5-nano):** these are
*reasoning* models — they reject the `temperature` parameter and use `reasoning_effort`
instead. The app detects this from the deployment name and handles it automatically
(`src/coachingLLM.js`), pinning `reasoning_effort: 'low'` since this task (turning scores
into a few coaching sentences) doesn't need deep multi-step reasoning — higher effort
just adds latency and hidden reasoning-token cost for no real benefit here.

## Deploying (Render — used for the live demo)

1. Push this repo to GitHub.
2. On [render.com](https://render.com): **New** → **Web Service** → connect the repo.
   `render.yaml` in this repo pre-fills the build/start commands — Render will detect it.
3. Set the secret environment variables in the Render dashboard: `AZURE_SPEECH_KEY`,
   `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_DEPLOYMENT` (plus
   `AZURE_SPEECH_REGION` if not Central India). All required — the app returns a clear
   500 error on every request if any are missing, rather than degrading silently.
4. Deploy. Render gives you a public `https://<name>.onrender.com` URL.

Any other Node-friendly host (Fly.io, Railway, a VM, etc.) works the same way — this is a
plain Express app with no platform-specific code, and it deliberately avoids serverless
function time limits (see the architecture doc's trade-offs section for why).

## Project layout

```
server.js                 # Express app, request orchestration, cleanup
src/audioProcessing.js    # ffprobe duration check + ffmpeg transcode/split
src/azurePronunciation.js # Azure Speech REST client (token + recognition)
src/scoring.js            # merges chunk results, classifies word status
src/coachingLLM.js        # Azure AI Foundry call that writes plain-English notes
public/                   # static frontend (vanilla HTML/CSS/JS, no build step)
```

## Resilience (what happens when things go wrong)

- Every external call (Azure Speech token, Azure recognition x2, Azure OpenAI coaching)
  has a timeout and retries once on transient failures (429/5xx/network blips) before
  giving up.
- There is no fallback provider and no templated/canned text anywhere. If Azure Speech or
  Azure OpenAI is missing, misconfigured, or fails after its retry, the request fails with
  a clear error (400/500/502 as appropriate) instead of returning a partial or fake result.
- The browser gives up and shows a clear message after ~55s rather than spinning
  forever if the server hangs.
- `uncaughtException`/`unhandledRejection` handlers log and (for the former) restart
  the process, so one bad request can't quietly wedge the whole server.
- Non-blocking audio-quality checks (clipping, very quiet audio, low recognition
  confidence) surface as warnings above the score, so a bad mic isn't mistaken for
  bad pronunciation — these are informational only and never fail the request.

## Notes / known limitations (see architecture doc for the full list)

- Splitting audio at the literal midpoint can occasionally cut a word in half; a
  production version would split at a detected silence near the midpoint instead.
- Prosody sub-score is only meaningful for `en-US`; other English locales will show
  accuracy/fluency only.
- Multiple/overlapping speakers aren't detected - that needs a diarization step.
- Rate-limited to 20 analyses per IP per 15 minutes to bound API cost from the public
  demo URL.
