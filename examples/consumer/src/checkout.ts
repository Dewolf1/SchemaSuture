const API_BASE = "https://api.meridian.example.com";

export async function loadCustomerGreeting(userId: string): Promise<string> {
  const res = await fetch(`${API_BASE}/v1/users/${userId}`);
  const user = (await res.json()) as {
    id: string;
    fullName: string;
    email: string;
  };
  return `${user.fullName} <${user.email.toLowerCase()}>`;
}

export async function createStandardOrder(userId: string, totalCents: number): Promise<unknown> {
  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userId,
      totalCents,
      priority: "low",
      notes: "Leave at front desk"
    })
  });
  return res.json();
}

export async function cancelExistingOrder(orderId: string): Promise<boolean> {
  const res = await fetch(`${API_BASE}/v1/orders/${orderId}`, {
    method: "DELETE"
  });
  return res.status === 204;
}
