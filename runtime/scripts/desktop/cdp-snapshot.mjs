const port = process.argv[2] ?? "28888";
const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = pages.find((candidate) => candidate.type === "page");
if (page === undefined) throw new Error(`No CDP page is available on port ${port}.`);

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let requestId = 0;
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const receive = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      socket.removeEventListener("message", receive);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    };
    socket.addEventListener("message", receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const expression = `JSON.stringify({
  title: document.title,
  url: location.href,
  body: document.body.innerText.slice(0, 12000),
  controls: [...document.querySelectorAll('button, input, select, [role="button"], [role="menuitem"]')]
    .map((element, index) => ({
      index,
      tag: element.tagName,
      text: (element.innerText || element.value || '').trim(),
      aria: element.getAttribute('aria-label'),
      title: element.getAttribute('title'),
      role: element.getAttribute('role'),
      className: String(element.className || '')
    }))
    .filter((control) => control.text || control.aria || control.title)
})`;
const evaluated = await call("Runtime.evaluate", { expression, returnByValue: true });
process.stdout.write(`${evaluated.result.value}\n`);
socket.close();
