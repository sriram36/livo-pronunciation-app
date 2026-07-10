require('dotenv').config();

const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const OpenAI = require('openai');

const { probeDuration, assertValidDuration, transcodeToWav, splitWavInHalf, detectVolume } = require('./src/audioProcessing');
const { getAccessToken, assessChunk } = require('./src/azurePronunciation');
const { mergeChunks } = require('./src/scoring');
const { generateCoaching } = require('./src/coachingLLM');
const { buildAudioQualityNotes } = require('./src/audioQuality');

const PORT = process.env.PORT || 3000;
const AZURE_SPEECH_KEY = process.env.AZURE_SPEECH_KEY;
const AZURE_SPEECH_REGION = process.env.AZURE_SPEECH_REGION || 'centralindia';
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 20);

// Coaching-text provider: Azure AI Foundry ONLY. No other provider, no silent fallback -
// if these aren't all set, /api/analyze fails with a clear error instead of quietly
// substituting canned text (see the check inside the route handler below).
const AZURE_OPENAI_ENDPOINT = process.env.AZURE_OPENAI_ENDPOINT; // e.g. https://<resource>.openai.azure.com
const AZURE_OPENAI_API_KEY = process.env.AZURE_OPENAI_API_KEY;
const AZURE_OPENAI_DEPLOYMENT = process.env.AZURE_OPENAI_DEPLOYMENT; // e.g. gpt-5-mini
const AZURE_OPENAI_CONFIGURED = Boolean(AZURE_OPENAI_ENDPOINT && AZURE_OPENAI_API_KEY && AZURE_OPENAI_DEPLOYMENT);

// The GA "/openai/v1" surface is OpenAI-API-compatible - no api-version query param,
// no special Azure SDK/client class needed, just a different baseURL + api key.
const openai = AZURE_OPENAI_CONFIGURED
  ? new OpenAI({
      apiKey: AZURE_OPENAI_API_KEY,
      baseURL: `${AZURE_OPENAI_ENDPOINT.replace(/\/+$/, '')}/openai/v1`,
      timeout: 25000,
      maxRetries: 1,
    })
  : null;

const app = express();
app.set('trust proxy', 1);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
});

// Basic abuse/cost protection: each request triggers billed calls to two external
// AI APIs, so we rate-limit per IP in addition to the file-size cap above.
const analyzeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a few minutes and try again.' },
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    azureSpeechConfigured: Boolean(AZURE_SPEECH_KEY),
    azureOpenAIConfigured: AZURE_OPENAI_CONFIGURED,
  });
});

const ALLOWED_MIME_PREFIXES = ['audio/', 'video/webm']; // some browsers label webm audio as video/webm

function cleanupFiles(paths) {
  for (const p of paths) {
    if (!p) continue;
    fs.unlink(p, () => {}); // best-effort; never let cleanup failures surface to the user
  }
}

app.post('/api/analyze', analyzeLimiter, upload.single('audio'), async (req, res) => {
  const tempFiles = [];

  try {
    if (req.body.consent !== 'true') {
      const err = new Error('Consent is required before audio can be processed.');
      err.status = 400;
      throw err;
    }
    if (!req.file) {
      const err = new Error('No audio file was received.');
      err.status = 400;
      throw err;
    }
    const mimetype = req.file.mimetype || '';
    if (!ALLOWED_MIME_PREFIXES.some((prefix) => mimetype.startsWith(prefix))) {
      const err = new Error('Unsupported file type. Please upload an audio file (mp3, wav, m4a, ogg, or webm).');
      err.status = 400;
      throw err;
    }
    if (!AZURE_SPEECH_KEY) {
      const err = new Error('Server is not configured with an Azure Speech key (AZURE_SPEECH_KEY).');
      err.status = 500;
      throw err;
    }
    if (!AZURE_OPENAI_CONFIGURED) {
      const err = new Error(
        'Server is not configured with Azure OpenAI / Foundry credentials (AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY, AZURE_OPENAI_DEPLOYMENT). Coaching notes require this - there is no fallback provider.'
      );
      err.status = 500;
      throw err;
    }

    // 1. Persist the upload to an ephemeral temp file (needed by ffmpeg). Everything
    //    under this request's tempFiles list is deleted in the `finally` block below,
    //    regardless of success or failure - nothing is written anywhere else.
    const workDir = os.tmpdir();
    const requestId = crypto.randomUUID();
    const originalPath = path.join(workDir, `${requestId}-original`);
    fs.writeFileSync(originalPath, req.file.buffer);
    tempFiles.push(originalPath);

    // 2. Validate duration server-side (authoritative check; the browser also checks
    //    this before upload, but that check is only a UX convenience, not a guarantee).
    const duration = await probeDuration(originalPath);
    assertValidDuration(duration);

    // 3. Normalize to mono 16kHz PCM WAV, then split into two halves so each call to
    //    Azure's short-audio endpoint stays under its ~30s pronunciation-assessment cap.
    const wavPath = path.join(workDir, `${requestId}.wav`);
    tempFiles.push(wavPath);
    await transcodeToWav(originalPath, wavPath);

    const partAPath = path.join(workDir, `${requestId}-a.wav`);
    const partBPath = path.join(workDir, `${requestId}-b.wav`);
    tempFiles.push(partAPath, partBPath);

    // Splitting and volume analysis both only need wavPath and don't depend on each
    // other, so they run concurrently rather than back to back.
    const [{ partADuration, partBDuration }, volumeInfo] = await Promise.all([
      splitWavInHalf(wavPath, partAPath, partBPath, duration),
      detectVolume(wavPath),
    ]);

    // 4. Score both halves with Azure AI Speech Pronunciation Assessment (unscripted).
    const token = await getAccessToken(AZURE_SPEECH_REGION, AZURE_SPEECH_KEY);
    const [nbestA, nbestB] = await Promise.all([
      assessChunk(partAPath, AZURE_SPEECH_REGION, token),
      assessChunk(partBPath, AZURE_SPEECH_REGION, token),
    ]);

    // Non-blocking audio-quality signals: clipping/too-quiet from ffmpeg, plus
    // Azure's own recognition confidence. These never fail the request - they only
    // add plain-English caveats so a noisy/distorted recording isn't silently scored
    // as if a low result were purely a pronunciation problem.
    const audioNotes = buildAudioQualityNotes(volumeInfo, [
      nbestA && nbestA.Confidence,
      nbestB && nbestB.Confidence,
    ]);

    const merged = mergeChunks([
      { nbest: nbestA, durationSeconds: partADuration, timeOffsetSeconds: 0 },
      { nbest: nbestB, durationSeconds: partBDuration, timeOffsetSeconds: partADuration },
    ]);

    // 5. LLM pass: turn the structured findings into specific plain-English coaching
    //    notes. This call never receives audio, only derived text/scores. Required -
    //    if it fails, the whole request fails with a clear error (no templated notes).
    const flaggedWords = merged.words
      .map((w, idx) => ({ ...w, globalIndex: idx }))
      .filter((w) => w.status !== 'good');

    const coaching = await generateCoaching(openai, {
      transcript: merged.transcript,
      scores: merged.scores,
      flaggedWords,
      model: AZURE_OPENAI_DEPLOYMENT,
    });

    const words = merged.words.map((w, idx) => ({
      word: w.word,
      start: w.start,
      end: w.end,
      status: w.status,
      issueType: w.issueType,
      accuracyScore: w.accuracyScore,
      weakPhoneme: w.weakPhoneme,
      // coaching.wordNotesByIndex covers flagged words; w.note is the deterministic,
      // data-grounded label from scoring.js (not a "fallback" - it's a real fact about
      // this word's accuracy score/error type), used only if the LLM omitted that index.
      note: coaching.wordNotesByIndex[idx] || w.note,
    }));

    res.json({
      transcript: merged.transcript,
      durationSeconds: Math.round(duration * 10) / 10,
      scores: merged.scores,
      summary: coaching.summary,
      tips: coaching.tips,
      words,
      audioNotes,
    });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) {
      console.error('Server Error:', err.message || err);
      res.status(status).json({ error: 'The server encountered an issue while processing your audio. Please try again later.' });
    } else {
      res.status(status).json({ error: err.message || 'Something went wrong while analyzing the recording.' });
    }
  } finally {
    cleanupFiles(tempFiles);
  }
});

// Express error handler (e.g. multer file-too-large errors land here)
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: `File is too large. Max size is ${MAX_UPLOAD_MB}MB.` });
  }
  console.error(err);
  res.status(500).json({ error: 'Unexpected server error.' });
});

app.listen(PORT, () => {
  console.log(`ClearSpeak listening on port ${PORT}`);
  if (!AZURE_SPEECH_KEY) console.warn('WARNING: AZURE_SPEECH_KEY is not set - /api/analyze will fail with a 500 on every request.');
  if (!AZURE_OPENAI_CONFIGURED) console.warn('WARNING: AZURE_OPENAI_ENDPOINT / AZURE_OPENAI_API_KEY / AZURE_OPENAI_DEPLOYMENT not fully set - /api/analyze will fail with a 500 on every request (no fallback provider).');
  else console.log(`Coaching provider: Azure AI Foundry (${AZURE_OPENAI_DEPLOYMENT})`);
});

// Safety nets: a rejected promise we forgot to catch, or a genuinely unexpected
// exception, should be logged (so it's fixable) without silently wedging the whole
// process for every other in-flight user. uncaughtException exits so the host
// (Render, etc.) restarts into a clean process rather than an unknown-state one.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception - restarting process:', err);
  process.exit(1);
});
