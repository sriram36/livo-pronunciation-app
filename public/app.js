(() => {
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const fileInfo = document.getElementById('fileInfo');
  const fileName = document.getElementById('fileName');
  const fileDuration = document.getElementById('fileDuration');
  const durationWarning = document.getElementById('durationWarning');
  const audioPreview = document.getElementById('audioPreview');
  const clearFileBtn = document.getElementById('clearFile');
  const consentCheckbox = document.getElementById('consentCheckbox');
  const analyzeBtn = document.getElementById('analyzeBtn');
  const uploadError = document.getElementById('uploadError');

  const uploadPanel = document.getElementById('uploadPanel');
  const loadingPanel = document.getElementById('loadingPanel');
  const loadingText = document.getElementById('loadingText');
  const resultsPanel = document.getElementById('resultsPanel');
  const errorPanel = document.getElementById('errorPanel');
  const errorText = document.getElementById('errorText');

  const audioNotesBox = document.getElementById('audioNotes');
  const audioNotesList = document.getElementById('audioNotesList');
  const scoreValue = document.getElementById('scoreValue');
  const scoreArc = document.getElementById('scoreArc');
  const summaryText = document.getElementById('summaryText');
  const subscores = document.getElementById('subscores');
  const transcriptText = document.getElementById('transcriptText');
  const wordDetail = document.getElementById('wordDetail');
  const wordDetailWord = document.getElementById('wordDetailWord');
  const wordDetailScore = document.getElementById('wordDetailScore');
  const wordDetailNote = document.getElementById('wordDetailNote');
  const tipsList = document.getElementById('tipsList');
  const issuesBlock = document.getElementById('issuesBlock');
  const issuesList = document.getElementById('issuesList');

  const MIN_DURATION = 30;
  const MAX_DURATION = 45;
  const DURATION_TOLERANCE = 1.0; // small client-side leniency; server re-validates authoritatively

  let selectedFile = null;
  let clientDurationOk = false;

  // ---------- Dropzone interactions ----------
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  ['dragenter', 'dragover'].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.add('dragover'); })
  );
  ['dragleave', 'drop'].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.remove('dragover'); })
  );
  dropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) handleFile(fileInput.files[0]);
  });

  clearFileBtn.addEventListener('click', resetFileSelection);

  function handleFile(file) {
    hideError();
    selectedFile = file;
    clientDurationOk = false;

    fileName.textContent = file.name;
    fileDuration.textContent = '';
    durationWarning.hidden = true;
    fileInfo.hidden = false;
    dropzone.hidden = true;

    const url = URL.createObjectURL(file);
    audioPreview.src = url;
    audioPreview.onloadedmetadata = () => {
      const d = audioPreview.duration;
      fileDuration.textContent = isFinite(d) ? `${d.toFixed(1)}s` : '';
      if (!isFinite(d)) {
        clientDurationOk = true; // can't read duration (some webm containers) - let the server decide
      } else if (d < MIN_DURATION - DURATION_TOLERANCE || d > MAX_DURATION + DURATION_TOLERANCE) {
        durationWarning.textContent = `This clip is ${d.toFixed(1)}s. Please upload a recording between ${MIN_DURATION} and ${MAX_DURATION} seconds.`;
        durationWarning.hidden = false;
        clientDurationOk = false;
      } else {
        clientDurationOk = true;
      }
      updateAnalyzeEnabled();
    };
    updateAnalyzeEnabled();
  }

  function resetFileSelection() {
    selectedFile = null;
    clientDurationOk = false;
    fileInput.value = '';
    fileInfo.hidden = true;
    dropzone.hidden = false;
    audioPreview.removeAttribute('src');
    updateAnalyzeEnabled();
  }

  consentCheckbox.addEventListener('change', updateAnalyzeEnabled);

  function updateAnalyzeEnabled() {
    analyzeBtn.disabled = !(selectedFile && clientDurationOk);
    if (consentCheckbox.checked) hideError();
  }

  function showError(message) {
    uploadError.textContent = message;
    uploadError.hidden = false;
  }
  function hideError() {
    uploadError.hidden = true;
  }

  // ---------- Analyze ----------
  analyzeBtn.addEventListener('click', analyze);

  async function analyze() {
    if (!selectedFile) return;
    if (!consentCheckbox.checked) {
      showError('Please check the consent box to proceed.');
      return;
    }
    hideError();
    uploadPanel.hidden = true;
    resultsPanel.hidden = true;
    errorPanel.hidden = true;
    loadingPanel.hidden = false;

    const messages = [
      'Uploading recording…',
      'Checking audio quality…',
      'Scoring pronunciation…',
      'Writing feedback…',
    ];
    let mi = 0;
    loadingText.textContent = messages[0];
    const loadingTimer = setInterval(() => {
      mi = Math.min(mi + 1, messages.length - 1);
      loadingText.textContent = messages[mi];
    }, 2500);

    try {
      const formData = new FormData();
      formData.append('audio', selectedFile);
      formData.append('consent', consentCheckbox.checked ? 'true' : 'false');

      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 55000);

      let res;
      try {
        res = await fetch('/api/analyze', { method: 'POST', body: formData, signal: controller.signal });
      } finally {
        clearTimeout(abortTimer);
      }
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status}).`);
      }

      clearInterval(loadingTimer);
      loadingPanel.hidden = true;
      renderResults(data);
      resultsPanel.hidden = false;
    } catch (err) {
      clearInterval(loadingTimer);
      loadingPanel.hidden = true;
      const message = err.name === 'AbortError'
        ? 'This is taking longer than expected. Please check your connection and try again.'
        : (err.message || 'Something went wrong. Please try again.');
      errorText.textContent = message;
      errorPanel.hidden = false;
    }
  }

  // ---------- Results rendering ----------
  function renderResults(data) {
    const notes = data.audioNotes || [];
    if (notes.length) {
      audioNotesList.innerHTML = '';
      notes.forEach((n) => {
        const li = document.createElement('li');
        li.textContent = n;
        audioNotesList.appendChild(li);
      });
      audioNotesBox.hidden = false;
    } else {
      audioNotesBox.hidden = true;
    }

    const score = Math.max(0, Math.min(100, Math.round(data.scores.overall)));
    scoreValue.textContent = score;
    const circumference = 326.7;
    scoreArc.style.stroke = colorForScore(score);
    requestAnimationFrame(() => {
      scoreArc.style.strokeDashoffset = String(circumference * (1 - score / 100));
    });

    summaryText.textContent = data.summary || '';

    subscores.innerHTML = '';
    const subLabels = [
      ['accuracy', 'Accuracy'],
      ['fluency', 'Fluency'],
      ['prosody', 'Rhythm & Stress'],
    ];
    for (const [key, label] of subLabels) {
      if (data.scores[key] == null) continue;
      const chip = document.createElement('span');
      chip.className = 'subscore-chip';
      chip.innerHTML = `${label}: <b>${Math.round(data.scores[key])}</b>`;
      subscores.appendChild(chip);
    }

    renderTranscript(data.words || []);

    tipsList.innerHTML = '';
    (data.tips || []).forEach((tip) => {
      const li = document.createElement('li');
      li.textContent = tip;
      tipsList.appendChild(li);
    });

    const flagged = (data.words || []).filter((w) => w.status !== 'good');
    if (flagged.length) {
      issuesBlock.hidden = false;
      issuesList.innerHTML = '';
      flagged.forEach((w) => {
        const li = document.createElement('li');
        li.innerHTML = `<span class="iw">${escapeHtml(w.word)}</span><span class="in">${labelForIssue(w.issueType)}${w.accuracyScore != null ? ' · ' + Math.round(w.accuracyScore) : ''}</span>`;
        issuesList.appendChild(li);
      });
    } else {
      issuesBlock.hidden = true;
    }

    wordDetail.hidden = true;
  }

  function renderTranscript(words) {
    transcriptText.innerHTML = '';
    words.forEach((w, idx) => {
      const span = document.createElement('span');
      span.className = `w w-${w.status}`;
      span.textContent = w.word;
      span.dataset.idx = String(idx);
      span.addEventListener('click', () => showWordDetail(w, span));
      transcriptText.appendChild(span);
      transcriptText.appendChild(document.createTextNode(' '));
    });
  }

  function showWordDetail(word, span) {
    document.querySelectorAll('.w.active').forEach((el) => el.classList.remove('active'));
    span.classList.add('active');

    if (word.status === 'good' && !word.note) {
      wordDetail.hidden = true;
      return;
    }
    wordDetailWord.textContent = word.word;
    wordDetailScore.textContent = word.accuracyScore != null ? `${Math.round(word.accuracyScore)}/100 · ${labelForIssue(word.issueType)}` : labelForIssue(word.issueType);
    wordDetailNote.textContent = word.note || 'No specific note for this word.';
    wordDetail.hidden = false;
  }

  function labelForIssue(issueType) {
    switch (issueType) {
      case 'mispronunciation': return 'Mispronounced';
      case 'unclear_articulation': return 'Unclear';
      case 'omission': return 'Skipped/slurred';
      case 'insertion': return 'Extra sound';
      case 'prosody': return 'Rhythm/stress';
      default: return 'Clear';
    }
  }

  function colorForScore(score) {
    if (score >= 80) return 'var(--teal)';
    if (score >= 60) return 'var(--amber)';
    return 'var(--coral)';
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ---------- Reset ----------
  document.getElementById('resetBtn').addEventListener('click', backToUpload);
  document.getElementById('errorResetBtn').addEventListener('click', backToUpload);

  function backToUpload() {
    resultsPanel.hidden = true;
    errorPanel.hidden = true;
    uploadPanel.hidden = false;
    resetFileSelection();
    consentCheckbox.checked = false;
    updateAnalyzeEnabled();
  }
})();
