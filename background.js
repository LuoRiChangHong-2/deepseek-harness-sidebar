const DEFAULT_SETTINGS = {
  apiBase: 'https://api.deepseek.com',
  apiKey: '',
  model: 'deepseek-chat',
  systemPrompt: '',
  maxSteps: 8,
  extraHeaders: ''
};

function enableActionToOpenPanel() {
  if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  enableActionToOpenPanel();
  try {
    const stored = await chrome.storage.local.get('dsh_settings');
    if (!stored.dsh_settings) {
      await chrome.storage.local.set({ dsh_settings: DEFAULT_SETTINGS });
    }
  } catch (err) {
    console.warn('初始化设置失败', err);
  }
});

chrome.runtime.onStartup.addListener(enableActionToOpenPanel);
enableActionToOpenPanel();