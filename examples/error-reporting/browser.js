// TeamChat error reporting for any website: uncaught errors and unhandled promise rejections.
// Paste into a <script> near the top of your page (or import it first in your bundle), with the
// URL of a webhook created with "Used by: a web page". Browser code can't keep a secret: anyone who
// opens your site can see this URL. TeamChat accepts only warnings and info from such a webhook, never
// "critical" or "resolved", and limits it to 20 alerts a minute. Never use a server's webhook here.
(function () {
  var WEBHOOK = "https://YOUR-TEAMCHAT/api/hooks/YOUR-BROWSER-WEBHOOK-SECRET";
  var SEVERITY = "warning"; // or "info"; a web page's webhook can't send "critical"
  var sent = {};
  var count = 0;

  function hash(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function report(name, message, stack, where) {
    var key = "err:" + hash(name + "|" + String(message).replace(/\b[0-9a-f]{8,}\b|\d+/gi, "#") + "|" + (where || ""));
    var now = Date.now();
    if (now - (sent[key] || 0) < 60000 || ++count > 20) return; // once a minute per error, 20 per page
    sent[key] = now;
    var body = JSON.stringify({
      title: ("Browser error: " + name + ": " + message).slice(0, 200),
      text: ["Page: " + location.href.split("?")[0], where ? "At: " + where : "", "Browser: " + navigator.userAgent, String(stack || "").split("\n").slice(0, 15).join("\n")]
        .filter(Boolean)
        .join("\n"),
      severity: SEVERITY,
      key: key,
      source: "teamchat-snippet",
      runtime: "browser",
    });
    // text/plain so the browser sends it without a CORS preflight.
    if (!(navigator.sendBeacon && navigator.sendBeacon(WEBHOOK, new Blob([body], { type: "text/plain" })))) {
      fetch(WEBHOOK, { method: "POST", mode: "no-cors", keepalive: true, headers: { "Content-Type": "text/plain" }, body: body }).catch(function () {});
    }
  }

  window.addEventListener("error", function (e) {
    if (!e.error && !e.message) return; // a failed <img> or <script> load, not a JavaScript error
    var err = e.error || {};
    report(err.name || "Error", err.message || e.message, err.stack, (e.filename || "") + ":" + (e.lineno || 0));
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason || {};
    report(r.name || "UnhandledRejection", r.message || String(e.reason), r.stack, "");
  });
})();
