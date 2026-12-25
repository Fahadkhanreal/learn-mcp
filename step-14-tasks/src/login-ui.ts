function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderLoginPage(searchParams: URLSearchParams): Response {
  const redirectBack = `/api/auth/oauth2/authorize?${searchParams.toString()}`;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stockroom MCP — Sign In</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 48px auto; padding: 0 16px; color: #111; }
    h1 { font-size: 1.4rem; margin-bottom: 8px; }
    p { color: #555; font-size: 0.95rem; }
    label { display: block; margin-top: 12px; font-weight: 600; font-size: 0.9rem; }
    input { width: 100%; padding: 10px; margin-top: 4px; box-sizing: border-box; border: 1px solid #ccc; border-radius: 6px; }
    .row { display: flex; gap: 8px; margin-top: 16px; }
    button { flex: 1; padding: 10px; border: 0; border-radius: 6px; cursor: pointer; font-weight: 600; }
    .primary { background: #111; color: #fff; }
    .secondary { background: #eee; color: #111; }
    #err { color: #b91c1c; margin-top: 12px; font-size: 0.9rem; }
  </style>
</head>
<body>
  <h1>Sign in to Stockroom MCP</h1>
  <p>Sign in or create an account to connect your company workspace.</p>
  <form id="auth-form">
    <label>Name (for new accounts)
      <input id="name" type="text" placeholder="Fahad Khan" />
    </label>
    <label>Email
      <input id="email" type="email" required placeholder="you@company.com" />
    </label>
    <label>Password
      <input id="password" type="password" required minlength="8" placeholder="At least 8 characters" />
    </label>
    <div class="row">
      <button type="submit" class="primary">Sign In</button>
      <button type="button" id="signup-btn" class="secondary">Create Account</button>
    </div>
    <div id="err"></div>
  </form>
  <script>
    const redirectUrl = ${JSON.stringify(redirectBack)};
    const errEl = document.getElementById("err");

    async function submitAuth(endpoint, payload) {
      errEl.textContent = "";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        errEl.textContent = data.message || "Authentication failed.";
        return;
      }
      window.location.href = redirectUrl;
    }

    document.getElementById("auth-form").addEventListener("submit", (e) => {
      e.preventDefault();
      submitAuth("/api/auth/sign-in/email", {
        email: document.getElementById("email").value.trim(),
        password: document.getElementById("password").value,
      });
    });

    document.getElementById("signup-btn").addEventListener("click", () => {
      const email = document.getElementById("email").value.trim();
      const name = document.getElementById("name").value.trim() || email.split("@")[0];
      submitAuth("/api/auth/sign-up/email", {
        name,
        email,
        password: document.getElementById("password").value,
      });
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export function renderConsentPage(searchParams: URLSearchParams): Response {
  const clientId = escapeHtml(searchParams.get("client_id") ?? "MCP Client");
  const scope = escapeHtml(searchParams.get("scope") ?? "openid profile email");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stockroom MCP — Authorize</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 460px; margin: 48px auto; padding: 0 16px; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 20px; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; word-break: break-all; }
    .row { display: flex; gap: 10px; margin-top: 20px; }
    button { flex: 1; padding: 10px; border: 0; border-radius: 6px; cursor: pointer; font-weight: 600; }
    .approve { background: #111; color: #fff; }
    .deny { background: #fee2e2; color: #991b1b; }
    #err { color: #b91c1c; margin-top: 12px; font-size: 0.9rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize MCP Access</h1>
    <p>Client: <code>${clientId}</code></p>
    <p>Requested scopes: <code>${scope}</code></p>
    <div class="row">
      <button id="approve" class="approve">Allow Access</button>
      <button id="deny" class="deny">Deny</button>
    </div>
    <div id="err"></div>
  </div>
  <script>
    const oauthQuery = window.location.search.slice(1);
    const errEl = document.getElementById("err");

    async function sendConsent(accept) {
      errEl.textContent = "";
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: oauthQuery }),
      });
      const data = await res.json().catch(() => ({}));
      const nextUrl = data.url || data.redirect_uri;
      if (!res.ok || !nextUrl) {
        errEl.textContent = data.message || "Consent request failed.";
        return;
      }
      window.location.href = nextUrl;
    }

    document.getElementById("approve").addEventListener("click", () => sendConsent(true));
    document.getElementById("deny").addEventListener("click", () => sendConsent(false));
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
