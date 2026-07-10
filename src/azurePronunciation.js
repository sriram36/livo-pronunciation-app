const fs = require('fs');
const { fetchWithRetry } = require('./httpUtil');

/**
 * Exchanges the Azure Speech subscription key for a short-lived (10 min) bearer token.
 * Required by the Speech REST API; the key itself is never sent on the recognition call.
 */
async function getAccessToken(region, key) {
  const res = await fetchWithRetry(
    `https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`,
    {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': '0',
      },
    },
    { timeoutMs: 10000, retries: 1 }
  );
  if (!res.ok) {
    const err = new Error(`Azure Speech auth failed (${res.status}). Check AZURE_SPEECH_KEY / AZURE_SPEECH_REGION.`);
    err.status = res.status === 401 || res.status === 403 ? 500 : 502;
    throw err;
  }
  return res.text();
}

/**
 * Runs unscripted pronunciation assessment on a single WAV chunk (<=~30s).
 * "Unscripted" means we do NOT pass ReferenceText: Azure transcribes the audio itself
 * and scores pronunciation of whatever was actually said, which is what we need since
 * users upload free-form speech rather than reading a fixed script.
 *
 * Returns null if Azure reports no recognizable speech in the chunk (e.g. silence),
 * so the caller can gracefully continue with whatever the other chunk produced.
 */
async function assessChunk(wavFilePath, region, token) {
  const audioBuffer = fs.readFileSync(wavFilePath);

  const pronunciationParams = {
    // No ReferenceText: unscripted assessment, scored against whatever was recognized.
    GradingSystem: 'HundredMark',
    Granularity: 'Phoneme',
    Dimension: 'Comprehensive',
    EnableProsodyAssessment: 'True',
  };
  const paramsHeader = Buffer.from(JSON.stringify(pronunciationParams)).toString('base64');

  const url = `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed`;

  const res = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
        Accept: 'application/json',
        'Pronunciation-Assessment': paramsHeader,
      },
      body: audioBuffer,
    },
    { timeoutMs: 20000, retries: 1 }
  );

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`Azure pronunciation assessment failed (${res.status}): ${text.slice(0, 300)}`);
    err.status = 502;
    throw err;
  }

  const data = await res.json();

  if (data.RecognitionStatus !== 'Success' || !data.NBest || !data.NBest.length) {
    return null; // e.g. silence / no speech detected in this chunk
  }

  return data.NBest[0];
}

module.exports = { getAccessToken, assessChunk };
