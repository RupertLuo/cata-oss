import { writeFile } from "node:fs/promises";

const [port = "28888", output] = process.argv.slice(2);
if (!output) throw new Error("Usage: node cdp-screenshot.mjs <port> <output.png>");

const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = pages.find((candidate) => candidate.type === "page");
if (page === undefined) throw new Error(`No CDP page is available on port ${port}.`);

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

const screenshot = await new Promise((resolve, reject) => {
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== 1) return;
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result.data);
  });
  socket.send(JSON.stringify({
    id: 1,
    method: "Page.captureScreenshot",
    params: { captureBeyondViewport: false, format: "png", fromSurface: true },
  }));
});

await writeFile(output, Buffer.from(screenshot, "base64"));
socket.close();
