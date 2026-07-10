const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);

const MIN_SECONDS = 29.5; // small tolerance around the required 30-45s window
const MAX_SECONDS = 46;

/**
 * Reads audio duration (seconds) from a file on disk using ffprobe.
 */
function probeDuration(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, data) => {
      if (err) return reject(new Error('Could not read audio file. It may be corrupted or in an unsupported format.'));
      const duration = data && data.format && data.format.duration;
      if (!duration || Number.isNaN(Number(duration))) {
        return reject(new Error('Could not determine audio duration.'));
      }
      resolve(Number(duration));
    });
  });
}

/**
 * Throws a user-facing error if duration is outside the accepted 30-45s window.
 */
function assertValidDuration(seconds) {
  if (seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
    const rounded = Math.round(seconds * 10) / 10;
    const err = new Error(
      `Recording must be between 30 and 45 seconds. Yours is ${rounded}s.`
    );
    err.status = 400;
    throw err;
  }
}

/**
 * Transcodes any input audio file to a normalized mono, 16kHz, 16-bit PCM WAV file.
 * Normalizing up front means every downstream step (duration split, Azure call)
 * deals with one predictable format regardless of what the browser/user uploaded.
 */
function transcodeToWav(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .audioChannels(1)
      .audioFrequency(16000)
      .audioCodec('pcm_s16le')
      .format('wav')
      .on('error', (err) => reject(new Error('Failed to process audio: ' + err.message)))
      .on('end', () => resolve(outputPath))
      .save(outputPath);
  });
}

/**
 * Cuts a normalized WAV file into two roughly equal halves. Azure's short-audio
 * REST endpoint caps pronunciation assessment at ~30s per call, and our clips can be
 * up to 45s, so we split in two, score each half independently, and stitch the
 * word-level results back together on a single timeline (see scoring.js).
 */
function splitWavInHalf(inputPath, partAPath, partBPath, totalDurationSeconds) {
  const half = totalDurationSeconds / 2;

  const cut = (startSeconds, endSeconds, outPath) =>
    new Promise((resolve, reject) => {
      const cmd = ffmpeg(inputPath)
        .audioChannels(1)
        .audioFrequency(16000)
        .audioCodec('pcm_s16le')
        .format('wav')
        .setStartTime(startSeconds);
      if (endSeconds != null) {
        cmd.duration(endSeconds - startSeconds);
      }
      cmd
        .on('error', (err) => reject(new Error('Failed to split audio: ' + err.message)))
        .on('end', () => resolve(outPath))
        .save(outPath);
    });

  return Promise.all([
    cut(0, half, partAPath),
    cut(half, null, partBPath),
  ]).then(() => ({ partADuration: half, partBDuration: totalDurationSeconds - half }));
}

/**
 * Runs ffmpeg's `volumedetect` filter over the whole (normalized) clip to get
 * mean/peak volume in dBFS. This is a cheap, deterministic signal for two common
 * "it's not really a pronunciation problem" cases: clipping/distortion (peak too
 * close to 0dB) and very quiet/noisy recordings (mean volume too low). It does not
 * change the score - it only feeds human-readable warnings (see audioQuality.js) so
 * a learner isn't told "your pronunciation is bad" when the real issue is their mic.
 */
function detectVolume(filePath) {
  return new Promise((resolve, reject) => {
    let log = '';
    ffmpeg(filePath)
      .audioFilters('volumedetect')
      .format('null')
      .output(require('os').devNull)
      .on('stderr', (line) => {
        log += line + '\n';
      })
      .on('error', (err) => reject(new Error('Failed to analyze audio levels: ' + err.message)))
      .on('end', () => {
        const mean = log.match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
        const max = log.match(/max_volume:\s*(-?[\d.]+)\s*dB/);
        resolve({
          meanVolumeDb: mean ? parseFloat(mean[1]) : null,
          maxVolumeDb: max ? parseFloat(max[1]) : null,
        });
      })
      .run();
  });
}

module.exports = {
  probeDuration,
  assertValidDuration,
  transcodeToWav,
  splitWavInHalf,
  detectVolume,
  MIN_SECONDS,
  MAX_SECONDS,
};
