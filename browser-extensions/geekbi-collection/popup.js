document.getElementById('open').addEventListener('click', async () => {
  try {
    const result = await chrome.runtime.sendMessage({scope:'geekbi-collection-v1', action:'openConsole'});
    if (!result?.ok) throw Error(result?.error || '无法打开控制台');
    window.close();
  } catch (error) { document.getElementById('status').textContent = error.message; }
});
