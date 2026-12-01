// The panel's calls to chatServer: what went wrong, in the server's words when it said some.

/** A failed answer's reason: the server's `error`, else its status. */
export async function problem(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    if (body.error) return body.error;
  } catch {
    // not JSON
  }
  return `${response.status} ${response.statusText}`;
}
