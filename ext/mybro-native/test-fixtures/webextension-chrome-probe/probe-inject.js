// Probe injection payload: proves programmatic injection executed by
// beaconed marker plus a DOM side effect the page world could inspect.
(function () {
  try {
    document.documentElement.setAttribute("data-mybro-injected", "yes");
    fetch("http://127.0.0.1:18082/probe-beacon", {
      method: "POST",
      mode: "no-cors",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ kind: "inject-ran", href: location.href }),
    }).catch(function () {});
  } catch (error) { /* a throwing payload is still execution evidence */ }
})();
