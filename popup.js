// popup.js

let activeHostname = '';

const el = (id) => document.getElementById(id);

function setText(id, value) {
  const node = el(id);
  if (node) node.textContent = value;
}

function showToast(message, ms = 1800) {
  const toast = el('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.style.display = 'block';
  setTimeout(() => {
    toast.style.display = 'none';
    toast.textContent = 'Session Reset!';
  }, ms);
}

function setStatus(message) {
  setText('statusText', message);
}

function getActiveHostname() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (chrome.runtime.lastError || !tabs || !tabs.length) {
        resolve('');
        return;
      }

      try {
        const url = new URL(tabs[0].url || '');
        resolve(url.hostname || '');
      } catch (e) {
        resolve('');
      }
    });
  });
}

function sendRuntimeMessage(message, retries = 1) {
  return new Promise((resolve, reject) => {
    const attempt = (remaining) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          if (remaining > 0) {
            setTimeout(() => attempt(remaining - 1), 120);
            return;
          }
          reject(new Error(chrome.runtime.lastError.message || 'Runtime message failed'));
          return;
        }

        if (!response) {
          if (remaining > 0) {
            setTimeout(() => attempt(remaining - 1), 120);
            return;
          }
          reject(new Error('Empty runtime response'));
          return;
        }

        resolve(response);
      });
    };

    attempt(retries);
  });
}

function render(state) {
  const sessionId = state.sessionId || null;
  const mode = state.mode || null;
  const score = state.score;
  const fingerprintProfile = state.fingerprintProfile || null;
  const stats = state.stats || null;

  setText('sessionId', sessionId ? `${sessionId.substring(0, 32)}...` : 'N/A');

  if (mode) {
    setText('modeLabel', mode);
    const modeSelect = el('modeSelect');
    if (modeSelect) modeSelect.value = mode;
  }

  if (typeof score === 'number') {
    setText('linkabilityScore', `${score}/100`);
  }

  if (fingerprintProfile) {
    setText('fp-platform', fingerprintProfile.platform || '—');
    setText('fp-cpu', String(fingerprintProfile.hardwareConcurrency || '—'));
    const hasScreen = typeof fingerprintProfile.screenWidth === 'number' && typeof fingerprintProfile.screenHeight === 'number';
    setText('fp-screen', hasScreen ? `${fingerprintProfile.screenWidth}x${fingerprintProfile.screenHeight}` : '—');
    setText('fp-webgl', fingerprintProfile.webglVendor || '—');

    if (typeof fingerprintProfile.timezoneOffset === 'number') {
      const hours = -fingerprintProfile.timezoneOffset / 60;
      setText('fp-tz', `UTC${hours >= 0 ? '+' : ''}${hours}`);
    } else {
      setText('fp-tz', '—');
    }
  }

  if (stats) {
    setText('stat-req', String(stats.requestsSanitized || 0));
    setText('stat-stor', String(stats.storageKeysIsolated || 0));
    if (stats.sessionStartTime) {
      const ageMs = Date.now() - stats.sessionStartTime;
      const ageMin = Math.floor(ageMs / 60000);
      setText('stat-uptime', ageMin < 60 ? `${ageMin}m` : `${Math.floor(ageMin / 60)}h`);
    } else {
      setText('stat-uptime', '0m');
    }
  }

  setText('siteLabel', state.hostname || 'global');
  setText('modeScope', state.modeScope || 'GLOBAL');
  if (!state.lastFallbackReason || !state.lastFallbackAt) {
    setText('fallbackLabel', 'none');
  } else {
    const time = new Date(state.lastFallbackAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setText('fallbackLabel', `${state.lastFallbackReason} @ ${time}`);
  }
}

function setControlsBusy(isBusy) {
  const resetBtn = el('resetBtn');
  const applyModeBtn = el('applyModeBtn');
  if (resetBtn) {
    resetBtn.disabled = isBusy;
    resetBtn.textContent = isBusy ? 'Resetting...' : '⟳ RESET SESSION IDENTITY';
  }
  if (applyModeBtn) {
    applyModeBtn.disabled = isBusy;
  }
}

async function refreshAll() {
  setStatus('Syncing status...');
  try {
    const [statsResponse, sessionResponse] = await Promise.all([
      sendRuntimeMessage({ type: 'GET_STATS', hostname: activeHostname }, 1),
      sendRuntimeMessage({ type: 'GET_SESSION_ID', hostname: activeHostname }, 1),
    ]);

    render({
      sessionId: statsResponse.sessionId,
      fingerprintProfile: sessionResponse.fingerprintProfile,
      stats: statsResponse.stats,
      mode: statsResponse.protectionMode,
      score: statsResponse.linkabilityScore,
      hostname: sessionResponse.hostname || statsResponse.hostname,
      modeScope: sessionResponse.modeScope || statsResponse.modeScope,
      lastFallbackReason: sessionResponse.lastFallbackReason || statsResponse.lastFallbackReason,
      lastFallbackAt: sessionResponse.lastFallbackAt || statsResponse.lastFallbackAt,
    });

    setStatus('Protection Active');
  } catch (error) {
    setStatus('Background Unavailable');
    setText('sessionId', 'Unavailable');
  }
}

async function resetSession() {
  setControlsBusy(true);
  setStatus('Resetting session...');
  try {
    const response = await sendRuntimeMessage({ type: 'RESET_SESSION' }, 1);
    if (!response || !response.success) {
      throw new Error('Session reset failed');
    }

    await refreshAll();
    showToast('Session reset complete');
  } catch (error) {
    setStatus('Reset failed');
    showToast('Reset failed', 1800);
  } finally {
    setControlsBusy(false);
  }
}

async function applyMode() {
  const select = el('modeSelect');
  if (!select) return;

  const mode = select.value;
  setStatus('Applying mode...');
  try {
    const response = await sendRuntimeMessage({ type: 'SET_MODE', mode, hostname: activeHostname }, 1);
    if (!response || !response.success) {
      throw new Error('Mode apply failed');
    }

    render({
      mode: response.protectionMode || mode,
      hostname: response.hostname,
      modeScope: response.modeScope,
    });
    setStatus('Protection Active');
    showToast(`Mode: ${response.protectionMode || mode}`);
  } catch (error) {
    setStatus('Mode update failed');
    showToast('Mode update failed', 1800);
  }
}

async function initPopup() {
  activeHostname = await getActiveHostname();
  await refreshAll();

  const resetBtn = el('resetBtn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      resetSession();
    });
  }

  const applyModeBtn = el('applyModeBtn');
  if (applyModeBtn) {
    applyModeBtn.addEventListener('click', () => {
      applyMode();
    });
  }
}

initPopup();
