const TICKS_PER_SECOND = 10_000_000; // Azure offsets/durations are in 100-nanosecond ticks

function ticksToSeconds(ticks) {
  return ticks != null ? ticks / TICKS_PER_SECOND : null;
}

/**
 * Picks the weakest-scoring phoneme in a word, if phoneme-level detail is present
 * and that phoneme's score is low enough to be worth calling out.
 */
function weakestPhoneme(word) {
  const phonemes = word.Phonemes || [];
  if (!phonemes.length) return null;
  let worst = null;
  for (const p of phonemes) {
    const score = p.PronunciationAssessment && typeof p.PronunciationAssessment.AccuracyScore === 'number'
      ? p.PronunciationAssessment.AccuracyScore
      : null;
    if (score == null) continue;
    if (!worst || score < worst.score) worst = { phoneme: p.Phoneme, score };
  }
  if (worst && worst.score < 60) return worst;
  return null;
}

const DEFAULT_NOTES = {
  mispronunciation: (weak) =>
    weak
      ? `This word wasn't fully clear \u2014 the /${weak.phoneme}/ sound needs work.`
      : "This word wasn't pronounced clearly.",
  unclear_articulation: () => 'Articulation was a little unclear here.',
  omission: () => 'This word seems to have been skipped or slurred into the next one.',
  insertion: () => 'An extra sound was detected around this word.',
  prosody: () => 'Rhythm, stress, or intonation was slightly off here.',
};

const PROSODY_ERROR_TYPES = new Set(['UnexpectedBreak', 'MissingBreak', 'Monotone']);

/**
 * Classifies a single Azure word result into the app's simplified status model:
 * "good" | "minor" | "issue", plus an issueType and a deterministic, data-grounded note
 * (derived directly from Azure's own accuracy score/error type - not AI-generated).
 * This is used only if the LLM's response happens to omit a note for this specific
 * word index; every request otherwise gets a real, LLM-written note per flagged word.
 */
function classifyWord(word) {
  const accuracyScore = typeof word.AccuracyScore === 'number' ? word.AccuracyScore : null;
  const errorType = word.ErrorType || 'None';
  const weak = weakestPhoneme(word);

  let status = 'good';
  let issueType = 'none';

  if (errorType === 'Mispronunciation') {
    status = 'issue';
    issueType = 'mispronunciation';
  } else if (errorType === 'Omission') {
    status = 'issue';
    issueType = 'omission';
  } else if (errorType === 'Insertion') {
    status = 'minor';
    issueType = 'insertion';
  } else if (PROSODY_ERROR_TYPES.has(errorType)) {
    status = 'minor';
    issueType = 'prosody';
  } else if (accuracyScore != null && accuracyScore < 60) {
    status = 'issue';
    issueType = 'unclear_articulation';
  } else if (accuracyScore != null && accuracyScore < 80) {
    status = 'minor';
    issueType = 'unclear_articulation';
  }

  const note = status === 'good' ? '' : DEFAULT_NOTES[issueType] ? DEFAULT_NOTES[issueType](weak) : '';

  return {
    word: word.Word,
    start: ticksToSeconds(word.Offset),
    end: ticksToSeconds((word.Offset || 0) + (word.Duration || 0)),
    accuracyScore,
    status,
    issueType,
    weakPhoneme: weak ? weak.phoneme : null,
    note,
  };
}

/**
 * Merges the (up to) two chunk results Azure returned into one timeline and one
 * set of aggregate scores, weighted by each chunk's audio duration.
 */
function mergeChunks(chunkResults) {
  // chunkResults: [{ nbest, durationSeconds, timeOffsetSeconds }, ...] - nbest may be null
  const usable = chunkResults.filter((c) => c.nbest);
  if (!usable.length) {
    const err = new Error('No clear speech was detected in the recording. Please try again in a quieter environment.');
    err.status = 422;
    throw err;
  }

  let transcriptParts = [];
  let words = [];
  let weightedAccuracy = 0;
  let weightedFluency = 0;
  let weightedProsody = 0;
  let weightedPron = 0;
  let totalWeight = 0;

  for (const chunk of usable) {
    const nb = chunk.nbest;
    const weight = chunk.durationSeconds || 1;
    totalWeight += weight;

    if (nb.Display) transcriptParts.push(nb.Display);
    else if (nb.Lexical) transcriptParts.push(nb.Lexical);

    weightedAccuracy += (nb.AccuracyScore || 0) * weight;
    weightedFluency += (nb.FluencyScore || 0) * weight;
    weightedProsody += (nb.ProsodyScore || 0) * weight;
    weightedPron += (nb.PronScore || 0) * weight;

    const chunkWords = (nb.Words || []).map((w) => {
      const classified = classifyWord(w);
      return {
        ...classified,
        start: classified.start != null ? classified.start + chunk.timeOffsetSeconds : null,
        end: classified.end != null ? classified.end + chunk.timeOffsetSeconds : null,
      };
    });
    words = words.concat(chunkWords);
  }

  const round = (n) => Math.round(n);

  return {
    transcript: transcriptParts.join(' ').replace(/\s+/g, ' ').trim(),
    words,
    scores: {
      overall: round(weightedPron / totalWeight),
      accuracy: round(weightedAccuracy / totalWeight),
      fluency: round(weightedFluency / totalWeight),
      prosody: round(weightedProsody / totalWeight),
    },
  };
}

module.exports = { mergeChunks, classifyWord, ticksToSeconds };
