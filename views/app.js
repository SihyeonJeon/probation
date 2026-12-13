async function consume(response, receive) {
  if (!response.ok || !response.body) throw new Error("The request could not be completed.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) receive(JSON.parse(line));
    }
  }
}

const discovery = document.querySelector("#discovery");
if (discovery) {
  const waiting = discovery.querySelector("[data-wait] span");
  const started = Date.now();
  const timer = setInterval(() => { waiting.textContent = Math.floor((Date.now() - started) / 1000) + " s"; }, 250);
  fetch("/api/find?" + new URLSearchParams({ need: discovery.dataset.need, stream: "1" }))
    .then(response => consume(response, event => {
      clearInterval(timer);
      if (event.html) discovery.innerHTML = event.html;
      else if (waiting.isConnected) waiting.textContent = event.message;
    })).catch(() => { if (waiting.isConnected) waiting.textContent = "The index request could not be completed."; })
    .finally(() => { clearInterval(timer); discovery.dataset.settled = "true"; });
}

const trial = document.querySelector("#browser-trial");
function stageClock(container) {
  return setInterval(() => {
    const elapsed = container.querySelector("[data-started]");
    if (elapsed) elapsed.textContent = ((Date.now() - Number(elapsed.dataset.started)) / 1000).toFixed(1) + " s";
  }, 250);
}
if (trial) {
  const timer = stageClock(trial);
  fetch("/api/demo", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ offer: trial.dataset.offer }),
  }).then(response => consume(response, event => {
    trial.innerHTML = event.html;
    if (event.url) history.replaceState(null, "", event.url);
  })).catch(() => { trial.textContent = "The trial could not be completed."; })
    .finally(() => clearInterval(timer));
}

const sheet = document.querySelector("#sheet-content");
sheet?.addEventListener("submit", async event => {
  const form = event.target;
  if (!form.matches("form[data-recheck]")) return;
  event.preventDefault();
  const button = form.querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  const timer = stageClock(sheet);
  try {
    const response = await fetch(form.action, { method: "POST" });
    await consume(response, frame => {
      sheet.innerHTML = frame.html;
      if (frame.url) {
        location.assign(frame.url);
        document.getElementById("decision")?.scrollIntoView();
      }
    });
  } catch {
    location.reload();
  } finally {
    clearInterval(timer);
    button.disabled = false;
  }
});
if (location.pathname === "/inbox" && location.hash.startsWith("#review=")) {
  const review = location.hash.slice("#review=".length);
  history.replaceState(null, "", "/inbox");
  fetch("/inbox/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ review }) })
    .then(response => { if (response.ok) location.replace("/inbox"); })
    .catch(() => {});
}
