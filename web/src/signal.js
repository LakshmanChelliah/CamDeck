export function connectSignal() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  let resolveWelcome;
  let rejectWelcome;
  const welcome = new Promise((resolve, reject) => {
    resolveWelcome = resolve;
    rejectWelcome = reject;
  });
  const welcomeTimer = setTimeout(() => rejectWelcome(new Error('Server did not answer.')), 8000);
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('Could not open the signaling socket.')), { once: true });
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.event === 'welcome') {
      clearTimeout(welcomeTimer);
      resolveWelcome(msg);
      return;
    }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.ok) resolve(msg.data);
      else {
        const error = new Error(msg.error || 'Request failed');
        error.retryAfterMs = msg.retryAfterMs;
        reject(error);
      }
      return;
    }
    if (msg.event) {
      for (const listener of listeners) listener(msg);
    }
  });

  ws.addEventListener('close', () => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('Disconnected'));
    }
    pending.clear();
    for (const listener of listeners) listener({ event: 'socketClosed' });
  });

  return {
    welcome,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async request(action, data = {}, timeoutMs = 15000) {
      await ready;
      const id = nextId;
      nextId += 1;
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${action} timed out`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
      });
      ws.send(JSON.stringify({ id, action, ...data }));
      return result;
    },
    close() { ws.close(); },
  };
}
