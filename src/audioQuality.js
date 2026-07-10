// Thresholds are heuristic, not scientifically calibrated - documented as such in the
// architecture doc. They are deliberately conservative (few false positives) since a
// wrong warning is worse than a missed one: the goal is to catch clearly bad audio,
// not to second-guess every recording.
const CLIPPING_MAX_VOLUME_DB = -1; // peak within 1dB of full scale suggests clipping
const TOO_QUIET_MEAN_VOLUME_DB = -35; // very low average level suggests noise/distance
const LOW_CONFIDENCE_THRESHOLD = 0.5; // Azure's own recognition confidence, 0-1

/**
 * Turns volume analysis + Azure's recognition confidence into plain-English,
 * non-blocking warnings. These never fail the request - a low-quality recording
 * still gets scored - but the learner is told the score may reflect audio quality
 * as much as pronunciation, which matters for the result to be genuinely useful.
 */
function buildAudioQualityNotes({ meanVolumeDb, maxVolumeDb }, confidences) {
  const notes = [];

  if (maxVolumeDb != null && maxVolumeDb > CLIPPING_MAX_VOLUME_DB) {
    notes.push(
      'Peak volume is very close to the maximum \u2014 this recording may be clipped or distorted, which can lower the score independent of actual pronunciation. Try recording a little further from the microphone.'
    );
  }

  if (meanVolumeDb != null && meanVolumeDb < TOO_QUIET_MEAN_VOLUME_DB) {
    notes.push(
      'Average volume is quite low \u2014 background noise or a quiet input signal may be affecting the score. Try recording somewhere quieter or closer to the microphone.'
    );
  }

  const validConfidences = (confidences || []).filter((c) => typeof c === 'number' && !Number.isNaN(c));
  if (validConfidences.length) {
    const avg = validConfidences.reduce((a, b) => a + b, 0) / validConfidences.length;
    if (avg < LOW_CONFIDENCE_THRESHOLD) {
      notes.push(
        'Speech-recognition confidence was low for this recording \u2014 background noise, distortion, or unclear audio may be affecting the score as much as pronunciation itself. If the speech wasn\u2019t in English, that would also produce a low score here, since this tool only scores English.'
      );
    }
  }

  return notes;
}

module.exports = { buildAudioQualityNotes };
