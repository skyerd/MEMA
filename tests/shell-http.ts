export async function shellCsrfToken(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/shell/session`, {
    headers: { accept: "application/json" }
  });
  const body = (await response.json()) as { csrfToken?: string };
  if (!response.ok || !body.csrfToken) throw new Error("Unable to initialize shell session");
  return body.csrfToken;
}

export async function postShellJson(
  baseUrl: string,
  pathname: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  const csrfToken = await shellCsrfToken(baseUrl);
  return fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: baseUrl,
      "x-mema-csrf": csrfToken,
      ...headers
    },
    body: JSON.stringify(body)
  });
}
