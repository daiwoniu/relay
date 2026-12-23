const key = document.querySelector('#key');
const status = document.querySelector('#status');
async function refresh() {
  const { online, configured } = await chrome.runtime.sendMessage({ action: 'status' });
  status.textContent = online ? '已连接本机 Relay' : configured ? '等待本机 Relay 连接' : '尚未配对';
}
document.querySelector('form').addEventListener('submit', async event => {
  event.preventDefault();
  await chrome.storage.local.set({ key: key.value });
  key.value = '';
  await refresh();
});
document.querySelector('#disconnect').addEventListener('click', async () => {
  await chrome.storage.local.remove('key');
  await refresh();
});
void refresh();
setInterval(() => void refresh(), 1000);
