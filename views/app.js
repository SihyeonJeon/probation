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
      discovery.innerHTML = event.html;
    })).catch(() => { discovery.textContent = "The index request could not be completed."; })
    .finally(() => { clearInterval(timer); discovery.dataset.settled = "true"; });
}

const trial = document.querySelector("#browser-trial");
if (trial) {
  const timer = setInterval(() => {
    const elapsed = trial.querySelector("[data-started]");
    if (elapsed) elapsed.textContent = ((Date.now() - Number(elapsed.dataset.started)) / 1000).toFixed(1) + " s";
  }, 250);
  fetch("/api/demo", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ candidateId: trial.dataset.candidate, need: trial.dataset.need || undefined }),
  }).then(response => consume(response, event => {
    trial.innerHTML = event.html;
    if (event.url) history.replaceState(null, "", event.url);
  })).catch(() => { trial.textContent = "The trial could not be completed."; })
    .finally(() => clearInterval(timer));
}
