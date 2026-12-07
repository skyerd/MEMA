let csrfPromise;

async function csrfToken() {
  if (!csrfPromise) {
    csrfPromise = fetch("/api/shell/session", {
      headers: { accept: "application/json" },
      credentials: "same-origin"
    }).then(async (response) => {
      const body = await response.json().catch(() => null);
      if (!response.ok || typeof body?.csrfToken !== "string") {
        throw new Error("无法初始化本地写入会话，请刷新页面");
      }
      return body.csrfToken;
    });
  }
  try {
    return await csrfPromise;
  } catch (error) {
    csrfPromise = undefined;
    throw error;
  }
}

export async function shellFetch(url, options = {}) {
  const method = String(options.method ?? "GET").toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return fetch(url, { credentials: "same-origin", ...options });
  }
  const headers = new Headers(options.headers);
  headers.set("x-mema-csrf", await csrfToken());
  const response = await fetch(url, { ...options, credentials: "same-origin", headers });
  if (response.status === 403) {
    const body = await response.clone().json().catch(() => null);
    if (body?.code === "SHELL_CSRF_INVALID") csrfPromise = undefined;
  }
  return response;
}
