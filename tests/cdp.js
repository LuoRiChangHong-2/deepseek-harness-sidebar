const fs = require('fs');
const path = require('path');

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener('open', () => resolve(this));
      this.ws.addEventListener('error', (e) => reject(new Error('WebSocket error')));
      this.ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`));
          else resolve(msg.result);
        } else if (msg.method) {
          this.events.push(msg);
          if (msg.method === 'Runtime.exceptionThrown') {
            const d = msg.params.exceptionDetails;
            console.error('[page exception]', d.text, d.exception && d.exception.description);
          }
          if (msg.method === 'Runtime.consoleAPICalled') {
            console.log('[page console]', msg.params.args.map(a => a.value || a.description || '').join(' '));
          }
        }
      });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, opts = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      ...opts
    });
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`Evaluation failed: ${desc}`);
    }
    return result.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return await res.json();
}

async function newTab(port, url) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  return await res.json();
}

async function connectToTarget(port, predicate) {
  const targets = await listTargets(port);
  const target = targets.find(predicate);
  if (!target) throw new Error('target not found');
  const cdp = await new CDP(target.webSocketDebuggerUrl).open();
  await cdp.send('Runtime.enable');
  return { cdp, target, targets };
}

async function connectToUrl(port, url) {
  return connectToTarget(port, (t) => t.type === 'page' && t.url === url);
}

async function closeTab(port, id) {
  try { await fetch(`http://127.0.0.1:${port}/json/close/${id}`); } catch {}
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = { CDP, listTargets, newTab, connectToTarget, connectToUrl, closeTab, sleep };