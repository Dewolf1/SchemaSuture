interface RequestOptions {
  method: "GET" | "POST" | "DELETE";
  url: string;
  body?: Record<string, unknown>;
}

const apiClient = {
  async request(options: RequestOptions): Promise<Record<string, unknown>> {
    return options as unknown as Record<string, unknown>;
  }
};

export async function fetchProfileViaWrapper(userId: string): Promise<string> {
  const profile = await apiClient.request({
    method: "GET",
    url: `/v1/users/${userId}`
  });
  return String(profile.fullName);
}

// Intentionally dynamic URL: scanner should record this as unresolved rather than guessing.
export async function callDynamicEndpoint(resolvePath: () => string): Promise<Response> {
  return fetch(resolvePath());
}
