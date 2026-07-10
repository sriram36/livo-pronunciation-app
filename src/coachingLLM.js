const SYSTEM_PROMPT = `You are an encouraging, precise English pronunciation coach for a language-learning app.
You will be given: a transcript of what a learner said, the app's overall pronunciation scores,
and a list of specific words the app's acoustic model already flagged as mispronounced, unclear,
or off in rhythm/stress, each with an issue type, an accuracy score (0-100), and sometimes the
specific phoneme (IPA) that scored worst. The flagged-word list may be empty - that means the
acoustic model found no issues, so write a genuinely encouraging summary reflecting that and
general tips for continued practice, rather than inventing problems.

Your job is ONLY to explain the existing findings you were given in clear, friendly, specific
plain English. Do not invent new errors, do not change any word's status, and do not claim a word
was flagged if it was not in the list you were given. If a phoneme (IPA symbol) is provided, you
may reference it, but always describe it in plain terms too (e.g. "the /\u0283/ sound, like the 'sh' in
'she'"). Keep every note to one short sentence. Be constructive and specific, never harsh.`;

function buildUserPrompt({ transcript, scores, flaggedWords }) {
  const wordLines = flaggedWords
    .map(
      (w) =>
        `- global_index=${w.globalIndex}, word="${w.word}", issueType=${w.issueType}, accuracyScore=${w.accuracyScore ?? 'n/a'}${
          w.weakPhoneme ? `, weakestPhoneme=/${w.weakPhoneme}/` : ''
        }`
    )
    .join('\n');

  return `Transcript: "${transcript}"

Overall scores (0-100): pronunciation=${scores.overall}, accuracy=${scores.accuracy}, fluency=${scores.fluency}, prosody=${scores.prosody}

Flagged words:
${wordLines || '(none \u2014 the speaker had no flagged words)'}

Return structured feedback for this attempt.`;
}

const RESPONSE_SCHEMA = {
  name: 'pronunciation_coaching',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      summary: {
        type: 'string',
        description: '2-3 sentence encouraging, specific holistic summary of this attempt.',
      },
      tips: {
        type: 'array',
        description: '3-4 short, specific, actionable improvement tips for next time.',
        items: { type: 'string' },
      },
      word_notes: {
        type: 'array',
        description: 'One note per flagged word, matched back by global_index.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            global_index: { type: 'integer' },
            note: { type: 'string', description: 'One short, specific, plain-English sentence.' },
          },
          required: ['global_index', 'note'],
        },
      },
    },
    required: ['summary', 'tips', 'word_notes'],
  },
};

// GPT-5-family (and o-series) models are reasoning models: they reject `temperature`
// entirely and use `reasoning_effort` instead. Detected by model/deployment name since
// that's what the caller actually knows; Azure's own convention is to name a deployment
// after its underlying model (e.g. "gpt-5-mini"), which is what makes this reliable.
const REASONING_MODEL_PATTERN = /gpt-5|\bo[13](-mini)?\b/i;

/**
 * Calls the Azure AI Foundry (or OpenAI-compatible) chat completions endpoint to turn
 * structured findings into plain-English coaching text. There is no fallback path:
 * if this call fails, it throws, and the caller's request fails with a clear error -
 * we do not silently substitute templated/canned text for a real model's output.
 */
async function generateCoaching(openai, { transcript, scores, flaggedWords, model }) {
  const isReasoningModel = REASONING_MODEL_PATTERN.test(model);

  const params = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildUserPrompt({ transcript, scores, flaggedWords }) },
    ],
    response_format: { type: 'json_schema', json_schema: RESPONSE_SCHEMA },
  };

  if (isReasoningModel) {
    // This task is bounded rephrasing, not multi-step reasoning - "low" keeps latency
    // and hidden reasoning-token cost down without hurting output quality here.
    params.reasoning_effort = 'low';
    params.max_completion_tokens = 900;
  } else {
    params.temperature = 0.4;
  }

  let completion;
  try {
    completion = await openai.chat.completions.create(params);
  } catch (err) {
    const e = new Error(`Azure OpenAI coaching call failed (deployment "${model}"): ${err.message}`);
    e.status = 502;
    throw e;
  }

  let parsed;
  try {
    parsed = JSON.parse(completion.choices[0].message.content);
  } catch (err) {
    const e = new Error('Azure OpenAI returned a response that could not be parsed as JSON.');
    e.status = 502;
    throw e;
  }

  const wordNotesByIndex = {};
  for (const n of parsed.word_notes || []) {
    wordNotesByIndex[n.global_index] = n.note;
  }
  return { summary: parsed.summary, tips: parsed.tips || [], wordNotesByIndex };
}

module.exports = { generateCoaching };
