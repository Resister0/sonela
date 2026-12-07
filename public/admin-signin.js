// sonela.app/admin before you're signed in: /admin/admin.js answers with this file instead of the admin page's code,
// so that code only reaches the admin. After the email code the hub sets its sign-in cookie (src/admin.js) and the page
// reloads with the real script. It is a plain file on purpose (7 Dec 2026): sent as a function's source text, the
// Worker's bundler had put one of its own helpers into it that browsers don't have, and the page stayed empty.
(function () {
  async function signin() {
    const app = document.querySelector("#app");
    let cfg = {}; try { cfg = JSON.parse(app.dataset.cfg || "{}"); } catch { }
    const API = cfg.api || "/admin/echo";
    // a reload that came back here once already: the browser didn't keep the cookie, so don't loop
    const again = sessionStorage.getItem("sonela_adm_try") === "1";
    sessionStorage.removeItem("sonela_adm_try");
    const reload = () => { sessionStorage.setItem("sonela_adm_try", "1"); location.reload(); };
    // signed in before the cookie existed: the saved token gets one
    let t = ""; try { t = localStorage.getItem("echo_admin_token") || ""; } catch { }
    if (t && !again) {
      const r = await fetch("/admin/session", { method: "POST", headers: { authorization: "Bearer " + t } }).catch(() => null);
      if (r && r.ok) return reload();
      try { localStorage.removeItem("echo_admin_token"); } catch { }
    }
    app.innerHTML = `<div class="login"><h1>Sonela admin</h1><div class="sub">Sign in with your email - we'll send you a code.</div>
      <input id="em" type="email" placeholder="Email" autocomplete="email"><button id="go">Send code</button>
      <div id="step2" style="display:none"><input id="cd" inputmode="numeric" maxlength="6" placeholder="6-digit code" autocomplete="one-time-code"><button id="ok">Sign in</button></div>
      <div class="err" id="er"></div></div>`;
    const $ = (s) => app.querySelector(s);
    if (again) $("#er").textContent = "Signed in, but the browser didn't keep the sign-in cookie - allow cookies for sonela.app and try again.";
    const post = async (path, b) => {
      const r = await fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
      return [r, await r.json().catch(() => ({}))];
    };
    $("#go").onclick = async () => {
      const email = $("#em").value.trim(); if (!email) return;
      $("#go").disabled = true; $("#er").textContent = "";
      try { const [r, j] = await post("/auth/start", { email }); if (!r.ok) throw new Error(j.error || "Error " + r.status); } catch (e) { $("#er").textContent = e.message; $("#go").disabled = false; return; }
      $("#step2").style.display = ""; $("#er").textContent = "Check your email for the code."; $("#cd").focus();
    };
    $("#ok").onclick = async () => {
      try {
        const [r, j] = await post("/auth/verify", { email: $("#em").value.trim(), code: $("#cd").value });
        if (!r.ok || !j.token) throw new Error(j.error || "Error " + r.status);
        try { localStorage.setItem("echo_admin_token", j.token); } catch { }
        reload();
      } catch (e) { $("#er").textContent = e.message; }
    };
    $("#em").onkeydown = (e) => { if (e.key === "Enter") $("#go").click(); };
    $("#cd").onkeydown = (e) => { if (e.key === "Enter") $("#ok").click(); };
    $("#em").focus();
  }
  signin();
})();
